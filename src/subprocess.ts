/**
 * Non-intrusive off-heap Rust `OutputCollector` wrapper for
 * `@deepseek-ai/dsh-subprocess-local` (`ctx.subprocess`).
 *
 * Preserves 100% of upstream `LocalSubprocessRuntime` process-tree containment
 * (Linux systemd-run scopes, Windows Job objects, POSIX PGIDs, `node-pty`,
 * `resolveExecutable`, control channels, and host-exit teardown) while
 * replacing `SubprocessCollect` stream buffering with `NativeOutputCollector`:
 * - off-heap fixed ring buffer (eliminates V8 `Buffer[]`, `Array.shift()`, and
 *   repeated `Buffer.concat()`),
 * - non-blocking background spill file writer (eliminates synchronous
 *   `fs.writeSync()` inside stream `'data'` listeners during large `bash`
 *   test/build output floods).
 *
 * Falls back transparently to untouched `ctx.subprocess.spawn()` whenever the
 * native `.node` binary is unavailable or disabled.
 *
 * @module dsh-rust-optimize/subprocess
 */
import type { Context } from "@deepseek-ai/cordis";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { replaceMethod, unwrapTarget } from "./attached-tail.ts";
import {
  createNativeOutputCollector,
  isNativeLoaded,
  type NativeOutputCollectorHandle,
} from "./native.ts";

export interface SubprocessOptimizeConfig {
  /** Enable or disable Rust off-heap subprocess output collection (default: `true`). */
  readonly enabled?: boolean;
  /** Optional explicit private spill directory override (defaults to lazy `0700` temp dir). */
  readonly spillDir?: string;
}

export const name = "subprocess-output-rust";

interface SubprocessCollectSpec {
  readonly maxBytes: number;
  readonly spill?: { readonly maxBytes: number };
}

type SubprocessOutputMode = "pipe" | "inherit" | SubprocessCollectSpec;

interface SubprocessSpawnSpecLike {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdio: {
    readonly stdin: unknown;
    readonly stdout: SubprocessOutputMode;
    readonly stderr: SubprocessOutputMode;
    readonly control?: unknown;
  };
  readonly graceMs: number;
  readonly signal?: AbortSignal;
}

interface SubprocessCollectedStreamLike {
  readFrom(fromByte: number): {
    text: string;
    nextOffset: number;
    lossy: boolean;
    spillPath?: string;
  };
  snapshot(): { bytes: Buffer; totalBytes: number };
  finalize(): { text: string; truncated: boolean; spillPath?: string };
}

interface SubprocessHandleLike {
  readonly stdin?: unknown;
  readonly stdout?: Readable;
  readonly stderr?: Readable;
  readonly control?: unknown;
  readonly collected: {
    readonly stdout?: SubprocessCollectedStreamLike;
    readonly stderr?: SubprocessCollectedStreamLike;
  };
  readonly done: Promise<{ exitCode: number | null; signal: string | null }>;
  terminate(): void;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
}

interface SubprocessServiceLike {
  spawn(spec: SubprocessSpawnSpecLike): SubprocessHandleLike;
}

function isSubprocessOptimizeDisabledByEnv(): boolean {
  return process.env.DSH_RUST_OPTIMIZE_DISABLE_SUBPROCESS === "1";
}

function isCollectMode(mode: SubprocessOutputMode): mode is SubprocessCollectSpec {
  return typeof mode === "object" && mode !== null && typeof mode.maxBytes === "number";
}

let defaultSpillDir: string | undefined;
let exitCleanupRegistered = false;

function getPrivateSpillDir(overrideDir?: string): string {
  if (overrideDir !== undefined && overrideDir.length > 0) return overrideDir;
  if (defaultSpillDir === undefined) {
    defaultSpillDir = mkdtempSync(join(tmpdir(), "dsh-subprocess-"));
    if (!exitCleanupRegistered) {
      exitCleanupRegistered = true;
      process.once("exit", () => {
        if (defaultSpillDir === undefined) return;
        try {
          rmdirSync(defaultSpillDir);
        } catch {
          // Keep directory when completed spill files exist or already removed.
        }
      });
    }
  }
  return defaultSpillDir;
}

/**
 * Adapter implementing the exact `OutputCollector` contract over `NativeOutputCollectorHandle`.
 */
export class NativeCollectedStreamAdapter implements SubprocessCollectedStreamLike {
  private spillFailureReported = false;

  constructor(
    readonly native: NativeOutputCollectorHandle,
    private readonly label: string,
    private readonly onSpillFailure?: (error: Error, label: string) => void,
  ) {}

  push(chunk: Buffer): void {
    this.native.push(chunk);
    this.flushSpillFailure();
  }

  flushSpillFailure(): void {
    if (this.spillFailureReported) return;
    const errMsg = this.native.takeSpillError();
    if (errMsg !== null) {
      this.spillFailureReported = true;
      if (this.onSpillFailure !== undefined) {
        try {
          this.onSpillFailure(new Error(errMsg), this.label);
        } catch (reporterErr) {
          process.stderr.write(
            `dsh-rust-optimize/subprocess: spill failure reporter threw: ${String(reporterErr)}\n`,
          );
        }
      }
    }
  }

  readFrom(fromByte: number): {
    text: string;
    nextOffset: number;
    lossy: boolean;
    spillPath?: string;
  } {
    const res = this.native.readFrom(fromByte);
    this.flushSpillFailure();
    return {
      text: res.text,
      nextOffset: res.nextOffset,
      lossy: res.lossy,
      ...(res.spillPath !== null && res.spillPath !== undefined
        ? { spillPath: res.spillPath }
        : {}),
    };
  }

  snapshot(): { bytes: Buffer; totalBytes: number } {
    return this.native.snapshot();
  }

  finalize(): { text: string; truncated: boolean; spillPath?: string } {
    const res = this.native.finalize();
    this.flushSpillFailure();
    return {
      text: res.text,
      truncated: res.truncated,
      ...(res.spillPath !== null && res.spillPath !== undefined
        ? { spillPath: res.spillPath }
        : {}),
    };
  }

  async sealAsync(): Promise<void> {
    await this.native.sealAsync();
    this.flushSpillFailure();
  }
}

function attachCollector(
  mode: SubprocessOutputMode,
  stream: Readable | undefined,
  label: string,
  spillDirOverride: string | undefined,
  onSpillFailure: (error: Error, label: string) => void,
): NativeCollectedStreamAdapter | undefined {
  if (!isCollectMode(mode) || stream === undefined) return undefined;
  const spillDir = mode.spill !== undefined ? getPrivateSpillDir(spillDirOverride) : undefined;
  const native = createNativeOutputCollector(
    mode.maxBytes,
    label,
    spillDir,
    mode.spill?.maxBytes,
  );
  if (native === undefined) return undefined;
  const adapter = new NativeCollectedStreamAdapter(native, label, onSpillFailure);
  stream.on("data", (chunk: Buffer | string) => {
    adapter.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  return adapter;
}

/**
 * Wrap one `ctx.subprocess.spawn(spec)` invocation so `SubprocessCollect`
 * streams use off-heap `NativeOutputCollector` with async background spill.
 */
export function spawnWithNativeCollector(
  origSpawn: (spec: SubprocessSpawnSpecLike) => SubprocessHandleLike,
  spec: SubprocessSpawnSpecLike,
  spillDirOverride: string | undefined,
  onSpillFailure: (error: Error, label: string) => void,
): SubprocessHandleLike {
  if (!isNativeLoaded()) return origSpawn(spec);

  const outCollect = isCollectMode(spec.stdio.stdout);
  const errCollect = isCollectMode(spec.stdio.stderr);
  if (!outCollect && !errCollect) return origSpawn(spec);

  const pipedSpec: SubprocessSpawnSpecLike = {
    ...spec,
    stdio: {
      ...spec.stdio,
      stdout: outCollect ? "pipe" : spec.stdio.stdout,
      stderr: errCollect ? "pipe" : spec.stdio.stderr,
    },
  };

  const origHandle = origSpawn(pipedSpec);
  const stdoutAdapter = attachCollector(
    spec.stdio.stdout,
    origHandle.stdout,
    "stdout",
    spillDirOverride,
    onSpillFailure,
  );
  const stderrAdapter = attachCollector(
    spec.stdio.stderr,
    origHandle.stderr,
    "stderr",
    spillDirOverride,
    onSpillFailure,
  );

  // Seal async spill writers and destroy any force-drained pipes before `done` settles.
  const sealAll = async (): Promise<void> => {
    if (stdoutAdapter !== undefined) origHandle.stdout?.destroy();
    if (stderrAdapter !== undefined) origHandle.stderr?.destroy();
    await Promise.all([stdoutAdapter?.sealAsync(), stderrAdapter?.sealAsync()]);
  };

  const wrappedDone = origHandle.done.then(
    async (outcome) => {
      await sealAll();
      return outcome;
    },
    async (error: unknown) => {
      await sealAll().catch(() => {});
      throw error;
    },
  );

  return {
    stdin: origHandle.stdin,
    stdout: outCollect ? undefined : origHandle.stdout,
    stderr: errCollect ? undefined : origHandle.stderr,
    control: origHandle.control,
    collected: {
      ...(stdoutAdapter !== undefined
        ? { stdout: stdoutAdapter }
        : origHandle.collected.stdout !== undefined
          ? { stdout: origHandle.collected.stdout }
          : {}),
      ...(stderrAdapter !== undefined
        ? { stderr: stderrAdapter }
        : origHandle.collected.stderr !== undefined
          ? { stderr: origHandle.collected.stderr }
          : {}),
    },
    done: wrappedDone,
    terminate: () => origHandle.terminate(),
    waitForExit: (signal?: AbortSignal) => origHandle.waitForExit(signal),
  };
}

/**
 * Mount the non-intrusive off-heap `OutputCollector` wrapper on `ctx.subprocess`.
 */
export function apply(ctx: Context, config: SubprocessOptimizeConfig = {}): void {
  if (config.enabled === false || isSubprocessOptimizeDisabledByEnv()) return;

  ctx.inject(["subprocess" as never], (branch: Context) => {
    const subprocess = branch.get("subprocess" as never) as SubprocessServiceLike | undefined;
    if (subprocess === undefined || typeof subprocess.spawn !== "function") return;

    const target = unwrapTarget(subprocess);
    const origSpawn = target.spawn.bind(subprocess);
    const onSpillFailure = (error: Error, label: string): void => {
      branch.logger.error(
        `subprocess-output-rust could not write the complete ${label} stream to its spill file; the result keeps only the in-memory tail and reports no full-output path.`,
        error,
      );
    };

    const restore = replaceMethod(target, "spawn", function (spec: SubprocessSpawnSpecLike) {
      return spawnWithNativeCollector(origSpawn, spec, config.spillDir, onSpillFailure);
    });

    branch.effect(
      () => () => {
        restore();
      },
      "dsh-rust-optimize: restore subprocess output collector",
    );
  });
}

export default { name, apply };
