import { watch as fsWatch } from "node:fs";
import { isAbsolute, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import FileSystem, {
  FS_ERROR_CODES,
  FsError,
  type FsDeleteOutcome,
  type FsDirEntry,
  type FsEditOutcome,
  type FsEditRequest,
  type FsErrorCode,
  type FsInfo,
  type FsMoveOutcome,
  type FsPathInfo,
  type FsTarget,
  type FsVersion,
  type FsWriteBytesOutcome,
  type FsWriteIntent,
  type FsWriteOutcome,
} from "@deepseek-ai/dsh-fs";
import type { PatchHunk } from "@deepseek-ai/dsh-fs-patch";
import {
  writableRoots,
  type SandboxExecutionPolicy,
  type SandboxMode,
} from "@deepseek-ai/dsh-sandbox";
import {
  fileOperations,
  type FileOperationRequest,
  type FileOperationResults,
  type SharedFileOperations,
} from "@deepseek-ai/dsh-util-file-operations";
import z from "@deepseek-ai/schemastery";
import { RustExecClient, RustExecError } from "./exec-client.ts";

const VALID_FS_CODES = new Set<string>(FS_ERROR_CODES);
const DEFAULT_BASIS_MAX_BYTES = 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const READ_NUL_SAMPLE_BYTES = 8192;

interface SandboxPolicyLike {
  readonly defaultMode?: SandboxMode;
  readonly workspaceRoot?: string;
  readonly additionalWritableRoots?: readonly string[];
}

function toFsError(error: unknown, fallbackVerb: string): never {
  if (error instanceof FsError) throw error;
  if (error instanceof RustExecError) {
    if (error.code === "ABORTED") {
      throw new FsError(error.message, "FS_ABORTED", { cause: error });
    }
    if (VALID_FS_CODES.has(error.code)) {
      throw new FsError(error.message, error.code as FsErrorCode, { cause: error });
    }
    throw new FsError(`${fallbackVerb}: ${error.message}`, "FS_IO_ERROR", { cause: error });
  }
  if (error instanceof Error) {
    throw new FsError(`${fallbackVerb}: ${error.message}`, "FS_IO_ERROR", { cause: error });
  }
  throw new FsError(`${fallbackVerb}: ${String(error)}`, "FS_IO_ERROR");
}

function isPathUnder(root: string, candidate: string): boolean {
  const normRoot = root.replace(/\/+$/, "") || "/";
  const normCand = candidate.replace(/\/+$/, "") || "/";
  if (normRoot === "/") return normCand.startsWith("/");
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

/** Per-target async lock table preventing concurrent in-flight mutation races. */
class KeyMutex {
  private readonly chains = new Map<string, Promise<void>>();

  async run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ordered = Array.from(new Set(keys)).sort();
    const releases: (() => void)[] = [];
    for (const key of ordered) {
      const prev = this.chains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.chains.set(key, prev.then(() => next));
      await prev;
      releases.push(() => {
        release();
        if (this.chains.get(key) === next) this.chains.delete(key);
      });
    }
    try {
      return await fn();
    } finally {
      for (const rel of releases.reverse()) rel();
    }
  }
}

export const Config = z.object({
  cwd: z.string().description("Optional default working directory in the remote execution world"),
  basisMaxBytes: z.number().min(0).default(DEFAULT_BASIS_MAX_BYTES),
  sameHostFs: z
    .boolean()
    .description(
      "Whether the agent shares the harness host filesystem (enables processPathFromHostPath and local watch; defaults to true for autoSpawn, false for remote endpoints)",
    ),
});

export interface RemoteFsConfig {
  readonly cwd?: string;
  readonly basisMaxBytes?: number;
  readonly sameHostFs?: boolean;
}

/**
 * Cordis `ctx.fs` provider backed by `dsh-exec-agent`.
 * Delegates all core file semantics to `@deepseek-ai/dsh-util-file-operations` over
 * the Rust daemon so `tool-fs` and `tool-str-replace-editor` see 100% DSH-native
 * behavior, error codes, version guards, sandbox containment, and diff bases with
 * zero train-serve skew.
 */
export default class RemoteRustFileSystem extends FileSystem {
  static inject = ["rustExec"];
  static Config = Config;

  private readonly ops: SharedFileOperations;
  private readonly mutex = new KeyMutex();
  private readonly explicitSameHostFs: boolean | undefined;

  constructor(ctx: Context, config: RemoteFsConfig = {}) {
    super(ctx);
    this.explicitSameHostFs = config.sameHostFs;
    const basisMaxBytes = config.basisMaxBytes ?? DEFAULT_BASIS_MAX_BYTES;
    const run = async <R extends FileOperationRequest>(
      request: R,
      signal?: AbortSignal,
    ): Promise<FileOperationResults[R["op"]]> => {
      return this.runOp(this.ctx.rustExec.client, request, signal);
    };
    this.ops = fileOperations(run, {
      keyOf: (real) => real,
      pathOf: (target) => String(target.targetKey),
      cwd: config.cwd,
      basisMaxBytes,
    });
  }

  private get isSameHostFs(): boolean {
    if (this.explicitSameHostFs !== undefined) return this.explicitSameHostFs;
    return this.ctx.rustExec.client.isLocalAutoSpawn;
  }

  override get sandboxMode(): SandboxMode | undefined {
    const policy = this.ctx.get("sandboxPolicy" as never) as SandboxPolicyLike | undefined;
    return policy?.defaultMode;
  }

  private async checkSandboxFence(
    target: FsTarget,
    sandboxPolicy: SandboxExecutionPolicy | undefined,
  ): Promise<void> {
    const svc = this.ctx.get("sandboxPolicy" as never) as SandboxPolicyLike | undefined;
    const mode = sandboxPolicy?.mode ?? svc?.defaultMode;
    if (mode === undefined || mode === "danger-full-access") return;
    if (mode === "read-only") {
      throw new FsError(
        `cannot modify "${target.displayPath}": filesystem sandbox is read-only`,
        "FS_SANDBOX_DENIED",
      );
    }
    const wsRoot = sandboxPolicy?.workspaceRoot ?? svc?.workspaceRoot;
    if (!wsRoot) return;
    const roots = writableRoots({
      mode,
      workspaceRoot: wsRoot,
      additionalWritableRoots:
        sandboxPolicy?.additionalWritableRoots ?? svc?.additionalWritableRoots ?? [],
    });
    const canonical = String((await this.resolve(String(target.targetKey))).targetKey);
    const resolvedRoots = await Promise.all(
      roots.map((r) => this.resolve(r).then((t) => String(t.targetKey)).catch(() => r)),
    );
    if (!resolvedRoots.some((root) => isPathUnder(root, canonical))) {
      throw new FsError(
        `cannot modify "${target.displayPath}": outside writable workspace roots`,
        "FS_SANDBOX_DENIED",
      );
    }
  }

  private async runOp<R extends FileOperationRequest>(
    client: RustExecClient,
    request: R,
    signal?: AbortSignal,
  ): Promise<FileOperationResults[R["op"]]> {
    if (signal?.aborted) {
      throw new FsError(`${request.op} aborted`, "FS_ABORTED");
    }
    try {
      switch (request.op) {
        case "resolve":
          return (await client.call(
            "fs.resolve",
            { path: request.path, cwd: request.cwd },
            signal,
          )) as FileOperationResults[R["op"]];
        case "stat":
          return (await client.call(
            "fs.stat",
            { path: request.path },
            signal,
          )) as FileOperationResults[R["op"]];
        case "lstat":
          return (await client.call(
            "fs.lstat",
            { path: request.path, cwd: request.cwd },
            signal,
          )) as FileOperationResults[R["op"]];
        case "list":
          return (await client.call(
            "fs.list",
            { path: request.path, display: request.display },
            signal,
          )) as FileOperationResults[R["op"]];
        case "read":
          return (await client.call(
            "fs.read",
            { path: request.path, display: request.display },
            signal,
          )) as FileOperationResults[R["op"]];
        case "readRegular":
          return (await client.call(
            "fs.readRegular",
            {
              path: request.path,
              cwd: request.cwd,
              ...(request.streamMinSize === undefined
                ? {}
                : { streamMinSize: request.streamMinSize }),
            },
            signal,
          )) as FileOperationResults[R["op"]];
        case "bytes": {
          const out = await client.call<{ dataB64: string }>(
            "fs.bytes",
            { path: request.path, display: request.display, maxBytes: request.maxBytes },
            signal,
          );
          return new Uint8Array(Buffer.from(out.dataB64, "base64")) as FileOperationResults[R["op"]];
        }
        case "write": {
          const isBytes = request.content instanceof Uint8Array;
          return (await client.call(
            "fs.write",
            {
              path: request.path,
              display: request.display,
              ...(isBytes
                ? { contentB64: Buffer.from(request.content).toString("base64") }
                : { content: request.content }),
              expected: request.expected ?? null,
              basisMaxBytes: request.basisMaxBytes,
            },
            signal,
          )) as FileOperationResults[R["op"]];
        }
        case "edit":
          return (await client.call(
            "fs.edit",
            {
              path: request.path,
              display: request.display,
              edit: request.edit,
              expected: request.expected ?? null,
            },
            signal,
          )) as FileOperationResults[R["op"]];
        case "load":
          return (await client.call(
            "fs.load",
            {
              path: request.path,
              display: request.display,
              verb: request.verb,
              expected: request.expected ?? null,
              destination: request.destination ?? null,
            },
            signal,
          )) as FileOperationResults[R["op"]];
        case "store":
          return (await client.call(
            "fs.store",
            {
              path: request.path,
              display: request.display,
              verb: request.verb,
              content: request.content,
              crlf: request.crlf,
              version: request.version,
            },
            signal,
          )) as FileOperationResults[R["op"]];
        case "delete":
          return (await client.call(
            "fs.delete",
            {
              path: request.path,
              display: request.display,
              expected: request.expected ?? null,
              basisMaxBytes: request.basisMaxBytes,
            },
            signal,
          )) as FileOperationResults[R["op"]];
        case "move":
          return (await client.call(
            "fs.move",
            {
              source: request.source,
              sourceDisplay: request.sourceDisplay,
              sourceVersion: request.sourceVersion,
              destination: request.destination,
              destinationDisplay: request.destinationDisplay,
              content: request.content,
              crlf: request.crlf,
              expected: request.expected ?? null,
              basisMaxBytes: request.basisMaxBytes,
            },
            signal,
          )) as FileOperationResults[R["op"]];
        default:
          throw new FsError(`unsupported remote fs op: ${request.op}`, "FS_IO_ERROR");
      }
    } catch (error) {
      toFsError(error, request.op);
    }
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    if (!this.isSameHostFs) return undefined;
    return isAbsolute(hostPath) ? hostPath : undefined;
  }

  override async watch(
    target: FsTarget,
    changed: (error?: Error) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>> {
    if (!this.isSameHostFs) {
      return super.watch(target, changed, signal);
    }
    signal.throwIfAborted();
    const targetPath = String(target.targetKey);
    const info = await this.stat(target, signal);
    const watchPath = info !== undefined ? targetPath : dirname(targetPath);
    const watcher = fsWatch(watchPath, { persistent: false }, () => {
      changed();
    });
    watcher.on("error", (err) => {
      changed(err instanceof Error ? err : new Error(String(err)));
    });
    return async () => {
      watcher.close();
    };
  }

  override resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    return this.ops.resolve(path, opts);
  }

  override processPath(target: FsTarget): string {
    return this.ops.processPath(target);
  }

  override fileUrl(target: FsTarget): string {
    return pathToFileURL(String(target.targetKey)).href;
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const p = String(parent.targetKey).replace(/\/+$/, "") || "/";
    const c = String(child.targetKey).replace(/\/+$/, "") || "/";
    if (p === "/") return c.startsWith("/");
    return c === p || c.startsWith(`${p}/`);
  }

  override stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return this.ops.stat(target, signal);
  }

  override lstat(
    path: string,
    opts?: { cwd?: string },
    signal?: AbortSignal,
  ): Promise<FsPathInfo | undefined> {
    return this.ops.lstat(path, opts, signal);
  }

  override readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return this.ops.readText(target, signal);
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const info = await this.stat(target, signal);
    if (info === undefined) {
      throw new FsError(`cannot read "${target.displayPath}": not found`, "FS_NOT_FOUND");
    }
    if (info.type !== "file") {
      throw new FsError(
        `cannot read "${target.displayPath}": not a regular file`,
        "FS_NOT_REGULAR_FILE",
      );
    }
    const self = this;
    return (async function* (): AsyncIterable<string> {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let offset = 0;
      for (;;) {
        if (signal?.aborted) throw new FsError("read aborted", "FS_ABORTED");
        const chunk = await self.readByteRange(
          target,
          { offset, length: STREAM_CHUNK_BYTES },
          signal,
        );
        if (chunk.length === 0) break;
        if (offset < READ_NUL_SAMPLE_BYTES) {
          const limit = Math.min(chunk.length, READ_NUL_SAMPLE_BYTES - offset);
          for (let i = 0; i < limit; i++) {
            if (chunk[i] === 0) {
              throw new FsError(
                `cannot read "${target.displayPath}": binary file (NUL byte detected)`,
                "FS_NOT_TEXT",
              );
            }
          }
        }
        offset += chunk.length;
        try {
          const decoded = decoder.decode(chunk, { stream: true });
          if (decoded.length > 0) yield decoded;
        } catch (err) {
          throw new FsError(`cannot read "${target.displayPath}": invalid UTF-8`, "FS_NOT_TEXT", {
            cause: err,
          });
        }
        if (chunk.length < STREAM_CHUNK_BYTES) break;
      }
      try {
        const tail = decoder.decode();
        if (tail.length > 0) yield tail;
      } catch (err) {
        throw new FsError(`cannot read "${target.displayPath}": invalid UTF-8`, "FS_NOT_TEXT", {
          cause: err,
        });
      }
    })();
  }

  override readBytes(
    target: FsTarget,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<Uint8Array> {
    return this.ops.readBytes(target, signal, maxBytes);
  }

  override async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (signal?.aborted) throw new FsError("read aborted", "FS_ABORTED");
    try {
      const out = await this.ctx.rustExec.client.call<{ dataB64: string }>(
        "fs.readRange",
        {
          path: String(target.targetKey),
          display: target.displayPath,
          offset: range.offset,
          length: range.length,
        },
        signal,
      );
      return new Uint8Array(Buffer.from(out.dataB64, "base64"));
    } catch (error) {
      toFsError(error, "read");
    }
  }

  override listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return this.ops.listDir(target, signal);
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    await this.checkSandboxFence(target, sandboxPolicy);
    return this.mutex.run([String(target.targetKey)], () =>
      this.ops.writeText(target, content, expected, signal),
    );
  }

  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    await this.checkSandboxFence(target, sandboxPolicy);
    return this.mutex.run([String(target.targetKey)], () =>
      this.ops.writeBytes(target, data, expected, signal),
    );
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    await this.checkSandboxFence(target, sandboxPolicy);
    return this.mutex.run([String(target.targetKey)], () =>
      this.ops.editText(target, edit, expected, signal),
    );
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    await this.checkSandboxFence(target, sandboxPolicy);
    return this.mutex.run([String(target.targetKey)], () =>
      this.ops.patchText(target, hunks, expected, signal),
    );
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    await this.checkSandboxFence(target, sandboxPolicy);
    return this.mutex.run([String(target.targetKey)], () =>
      this.ops.deleteFile(target, expected, signal),
    );
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[];
      expectedSource?: { version: FsVersion };
      expectedDestination?: FsWriteIntent;
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    await this.checkSandboxFence(source, sandboxPolicy);
    await this.checkSandboxFence(destination, sandboxPolicy);
    return this.mutex.run([String(source.targetKey), String(destination.targetKey)], () =>
      this.ops.moveFile(source, destination, options, signal),
    );
  }
}
