import { PassThrough, Writable, type Readable } from "node:stream";
import { Context, Service } from "@deepseek-ai/cordis";
import SubprocessRuntime, {
  SUBPROCESS_ERROR_CODES,
  SubprocessError,
  SubprocessExecutableNotFoundError,
  scrubbedParentEnv,
  type SubprocessCollectedOutputs,
  type SubprocessErrorCode,
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessOutputMode,
  type SubprocessOutputRead,
  type SubprocessOutputReader,
  type SubprocessSpawnSpec,
  type SubprocessTerminalActivity,
  type SubprocessTerminalEnvironment,
  type SubprocessTerminalForeground,
  type SubprocessTerminalHandle,
  type SubprocessTerminalSignal,
  type SubprocessTerminalSpawnSpec,
} from "@deepseek-ai/dsh-subprocess";
import { RustExecClient, RustExecError } from "./exec-client.ts";

const VALID_SUBPROCESS_CODES = new Set<string>(SUBPROCESS_ERROR_CODES);

function mapWireSubprocessError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof SubprocessError) return error;
  if (error instanceof RustExecError) {
    if (error.errno) {
      return Object.assign(new Error(error.message), { code: error.errno });
    }
    if (error.code === "SUBPROCESS_EXECUTABLE_NOT_FOUND") {
      return new SubprocessExecutableNotFoundError(error.message, { cause: error });
    }
    if (VALID_SUBPROCESS_CODES.has(error.code)) {
      return new SubprocessError(error.message, error.code as SubprocessErrorCode, { cause: error });
    }
    return new SubprocessError(`${fallbackMessage}: ${error.message}`, "SUBPROCESS_RUNNER_FAILED", {
      cause: error,
    });
  }
  if (error instanceof Error) return error;
  return new SubprocessError(`${fallbackMessage}: ${String(error)}`, "SUBPROCESS_RUNNER_FAILED");
}

function encodeOutputSpec(mode: SubprocessOutputMode): Record<string, unknown> {
  if (mode === "pipe") return { mode: "pipe" };
  if (mode === "inherit") return { mode: "inherit" };
  return {
    mode: "collect",
    maxBytes: mode.maxBytes,
    ...(mode.spill === undefined ? {} : { spillMaxBytes: mode.spill.maxBytes }),
  };
}

function buildChildEnv(
  explicit: NodeJS.ProcessEnv | Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { ...scrubbedParentEnv() };
  if (explicit !== undefined) {
    for (const [k, v] of Object.entries(explicit)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
  }
  return merged;
}

class RemoteCollectedReader implements SubprocessOutputReader {
  private finalText = "";
  private totalBytes = 0;
  private lossyFromZero = false;
  private spillPath: string | undefined;

  applySnapshot(snap: {
    text: string;
    nextOffset: number;
    lossy: boolean;
    spillPath?: string | null;
  }): void {
    this.finalText = snap.text;
    this.totalBytes = snap.nextOffset;
    this.lossyFromZero = snap.lossy;
    this.spillPath = typeof snap.spillPath === "string" ? snap.spillPath : undefined;
  }

  readFrom(fromByte: number): SubprocessOutputRead {
    const tailBytes = Buffer.from(this.finalText, "utf8");
    const tailStart = Math.max(0, this.totalBytes - tailBytes.length);
    if (fromByte < tailStart) {
      return {
        text: this.finalText,
        nextOffset: this.totalBytes,
        lossy: true,
        ...(this.spillPath === undefined ? {} : { spillPath: this.spillPath }),
      };
    }
    const skip = Math.min(tailBytes.length, Math.max(0, fromByte - tailStart));
    const slice = tailBytes.subarray(skip).toString("utf8");
    return {
      text: slice,
      nextOffset: this.totalBytes,
      lossy: fromByte === 0 ? this.lossyFromZero : false,
      ...(this.spillPath === undefined ? {} : { spillPath: this.spillPath }),
    };
  }
}

/**
 * Cordis `ctx.subprocess` provider backed by `dsh-exec-agent`.
 * Implements both ordinary managed subprocesses (`spawn`) with in-container
 * bounded `collect` + spill files AND real Linux PTY terminals (`spawnTerminal`),
 * so DSH's `tool-bash`, `tool-bash-persistent`, and `dsh-terminal-bash` run
 * completely unmodified over the remote Rust execution plane.
 */
export default class RemoteRustSubprocessRuntime extends SubprocessRuntime {
  static inject = ["rustExec"];

  private readonly activeProcs = new Set<{ terminate(): void; waitForExit(): Promise<boolean> }>();
  private readonly activePtys = new Set<{ terminate(): Promise<void> }>();

  constructor(ctx: Context) {
    super(ctx);
  }

  protected async [Service.init](): Promise<void> {
    this.ctx.effect(() => async () => {
      for (const proc of Array.from(this.activeProcs)) {
        proc.terminate();
      }
      await Promise.allSettled([
        ...Array.from(this.activeProcs).map((p) => p.waitForExit()),
        ...Array.from(this.activePtys).map((p) => p.terminate()),
      ]);
      this.activeProcs.clear();
      this.activePtys.clear();
    }, "dsh-rust-optimize.exec-subprocess.teardown");
  }

  override async resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      const res = await this.ctx.rustExec.client.call<{ path: string }>(
        "proc.resolveExecutable",
        { command, ...(env === undefined ? {} : { env }) },
        signal,
      );
      return res.path;
    } catch (error) {
      throw mapWireSubprocessError(error, `resolveExecutable("${command}")`);
    }
  }

  override async terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    try {
      const res = await this.ctx.rustExec.client.call<{
        platform: "posix" | "windows";
        defaultShell?: string | null;
      }>("pty.environment", {}, signal);
      return {
        platform: res.platform,
        ...(typeof res.defaultShell === "string" ? { defaultShell: res.defaultShell } : {}),
      };
    } catch (error) {
      throw mapWireSubprocessError(error, "terminalEnvironment");
    }
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (spec.signal?.aborted) {
      throw new SubprocessError("spawn aborted before start", "SUBPROCESS_SPAWN_FAILED");
    }
    if (!Array.isArray(spec.argv) || spec.argv.length === 0 || spec.argv[0] === "") {
      throw new SubprocessError(
        "argv must contain a non-empty executable",
        "SUBPROCESS_INVALID_ARGV",
      );
    }
    if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0) {
      throw new SubprocessError(
        "graceMs must be a positive finite number",
        "SUBPROCESS_SPAWN_FAILED",
      );
    }

    const client: RustExecClient = this.ctx.rustExec.client;
    let handleId: number | undefined;
    let terminated = false;

    const stdoutPipe = spec.stdio.stdout === "pipe" ? new PassThrough() : undefined;
    const stderrPipe = spec.stdio.stderr === "pipe" ? new PassThrough() : undefined;
    const stdoutCollector =
      typeof spec.stdio.stdout === "object" ? new RemoteCollectedReader() : undefined;
    const stderrCollector =
      typeof spec.stdio.stderr === "object" ? new RemoteCollectedReader() : undefined;

    const stdinPipe =
      spec.stdio.stdin === "pipe"
        ? new Writable({
            write(chunk, _enc, cb) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              void readyHandle
                .then((id) =>
                  client.call("proc.stdin", { handleId: id, dataB64: buf.toString("base64") }),
                )
                .then(() => cb(), (err) => cb(err as Error));
            },
            final(cb) {
              void readyHandle
                .then((id) => client.call("proc.stdinClose", { handleId: id }))
                .then(() => cb(), (err) => cb(err as Error));
            },
          })
        : undefined;

    let resolveExit!: (outcome: SubprocessOutcome) => void;
    let rejectExit!: (error: Error) => void;
    const done = new Promise<SubprocessOutcome>((res, rej) => {
      resolveExit = res;
      rejectExit = rej;
    });

    const earlyEvents = new Map<
      number,
      Array<{ event: string; payload: Record<string, unknown> }>
    >();
    let settled = false;

    const handleProcEvent = (event: string, payload: Record<string, unknown>): void => {
      if (settled) return;
      if (event === "proc.chunk") {
        const chunk = Buffer.from(String(payload.dataB64 ?? ""), "base64");
        if (payload.stream === "stdout") stdoutPipe?.write(chunk);
        else if (payload.stream === "stderr") stderrPipe?.write(chunk);
      } else if (event === "proc.streamEnd") {
        if (payload.stream === "stdout") stdoutPipe?.end();
        else if (payload.stream === "stderr") stderrPipe?.end();
      } else if (event === "proc.exit") {
        settled = true;
        offEvents();
        const activeId = handleId!;
        const outcome: SubprocessOutcome = {
          exitCode: typeof payload.exitCode === "number" ? payload.exitCode : null,
          signal: typeof payload.signal === "string" ? (payload.signal as NodeJS.Signals) : null,
        };
        const fetchCollected = async (): Promise<void> => {
          const tasks: Promise<void>[] = [];
          if (stdoutCollector !== undefined) {
            tasks.push(
              client
                .call<{
                  text: string;
                  nextOffset: number;
                  lossy: boolean;
                  spillPath?: string | null;
                }>("proc.readCollected", {
                  handleId: activeId,
                  stream: "stdout",
                  fromByte: 0,
                  consume: true,
                })
                .then((snap) => stdoutCollector.applySnapshot(snap))
                .catch(() => {}),
            );
          }
          if (stderrCollector !== undefined) {
            tasks.push(
              client
                .call<{
                  text: string;
                  nextOffset: number;
                  lossy: boolean;
                  spillPath?: string | null;
                }>("proc.readCollected", {
                  handleId: activeId,
                  stream: "stderr",
                  fromByte: 0,
                  consume: true,
                })
                .then((snap) => stderrCollector.applySnapshot(snap))
                .catch(() => {}),
            );
          }
          await Promise.all(tasks);
        };
        void fetchCollected().finally(() => {
          stdoutPipe?.end();
          stderrPipe?.end();
          resolveExit(outcome);
        });
      }
    };

    const offEvents = client.onEvent((event, payload) => {
      if (event === "__client.closed") {
        if (settled) return;
        settled = true;
        earlyEvents.clear();
        offEvents();
        stdoutPipe?.end();
        stderrPipe?.end();
        rejectExit(
          new SubprocessError(
            "dsh-exec-agent connection closed while subprocess was running",
            "SUBPROCESS_RUNNER_IPC_FAILED",
          ),
        );
        return;
      }
      if (event !== "proc.chunk" && event !== "proc.streamEnd" && event !== "proc.exit") {
        return;
      }
      const id = Number(payload.handleId);
      if (!Number.isFinite(id)) return;
      if (handleId === undefined) {
        let queue = earlyEvents.get(id);
        if (!queue) {
          queue = [];
          earlyEvents.set(id, queue);
        }
        queue.push({ event, payload });
        return;
      }
      if (id !== handleId) return;
      handleProcEvent(event, payload);
    });

    const stdinSpec =
      spec.stdio.stdin === "ignore"
        ? { mode: "ignore" }
        : spec.stdio.stdin === "pipe"
          ? { mode: "pipe" }
          : { mode: "data", data: spec.stdio.stdin.data };

    const readyHandle = client
      .call<{ handleId: number; pid: number }>("proc.spawn", {
        argv: [...spec.argv],
        cwd: spec.cwd,
        env: buildChildEnv(spec.env),
        graceMs: spec.graceMs,
        stdin: stdinSpec,
        stdout: encodeOutputSpec(spec.stdio.stdout),
        stderr: encodeOutputSpec(spec.stdio.stderr),
      })
      .then((res) => {
        handleId = res.handleId;
        const buffered = earlyEvents.get(handleId);
        earlyEvents.clear();
        if (buffered) {
          for (const item of buffered) {
            handleProcEvent(item.event, item.payload);
          }
        }
        if (terminated && !settled) {
          void client.call("proc.terminate", { handleId }).catch(() => {});
        }
        return res.handleId;
      })
      .catch((error) => {
        earlyEvents.clear();
        offEvents();
        if (!settled) {
          settled = true;
          stdoutPipe?.end();
          stderrPipe?.end();
          const mapped = mapWireSubprocessError(error, `spawn(${JSON.stringify(spec.argv[0])})`);
          rejectExit(mapped);
          throw mapped;
        }
        throw mapWireSubprocessError(error, `spawn(${JSON.stringify(spec.argv[0])})`);
      });

    void readyHandle.catch(() => {});

    const terminate = (): void => {
      if (terminated) return;
      terminated = true;
      if (handleId !== undefined) {
        void client.call("proc.terminate", { handleId }).catch(() => {});
      }
    };

    const onAbort = () => terminate();
    spec.signal?.addEventListener("abort", onAbort, { once: true });
    void done
      .finally(() => {
        spec.signal?.removeEventListener("abort", onAbort);
        this.activeProcs.delete(tracked);
      })
      .catch(() => {});

    const waitForExit = async (signal?: AbortSignal): Promise<boolean> => {
      if (signal?.aborted) return false;
      let id: number;
      try {
        id = await readyHandle;
      } catch {
        return true;
      }
      if (signal?.aborted) return false;
      try {
        const res = await client.call<{ exited: boolean }>(
          "proc.waitForExit",
          { handleId: id },
          signal,
        );
        return res.exited;
      } catch (err) {
        if (err instanceof RustExecError && err.code === "ABORTED") return false;
        throw err;
      }
    };

    const tracked = { terminate, waitForExit };
    this.activeProcs.add(tracked);

    const collected: SubprocessCollectedOutputs = {
      ...(stdoutCollector === undefined ? {} : { stdout: stdoutCollector }),
      ...(stderrCollector === undefined ? {} : { stderr: stderrCollector }),
    };

    return {
      stdin: stdinPipe,
      stdout: stdoutPipe as Readable | undefined,
      stderr: stderrPipe as Readable | undefined,
      control: undefined,
      collected,
      done,
      terminate,
      waitForExit,
    };
  }

  override async spawnTerminal(
    spec: SubprocessTerminalSpawnSpec,
  ): Promise<SubprocessTerminalHandle> {
    if (spec.signal?.aborted) {
      throw new SubprocessError("terminal spawn aborted", "SUBPROCESS_SPAWN_FAILED");
    }
    const client = this.ctx.rustExec.client;
    const output = new PassThrough();
    let handleId: number | undefined;
    let resolveDone!: (outcome: SubprocessOutcome) => void;
    const done = new Promise<SubprocessOutcome>((res) => {
      resolveDone = res;
    });

    const earlyEvents = new Map<
      number,
      Array<{ event: string; payload: Record<string, unknown> }>
    >();
    let exited = false;
    let registeredHandle: SubprocessTerminalHandle | undefined;

    const handlePtyEvent = (event: string, payload: Record<string, unknown>): void => {
      if (exited) return;
      if (event === "pty.output") {
        output.write(Buffer.from(String(payload.dataB64 ?? ""), "base64"));
      } else if (event === "pty.exit") {
        exited = true;
        offEvents();
        output.end();
        if (registeredHandle !== undefined) {
          this.activePtys.delete(registeredHandle);
        }
        resolveDone({
          exitCode: typeof payload.exitCode === "number" ? payload.exitCode : null,
          signal: typeof payload.signal === "string" ? (payload.signal as NodeJS.Signals) : null,
        });
      }
    };

    const offEvents = client.onEvent((event, payload) => {
      if (event === "__client.closed") {
        if (exited) return;
        exited = true;
        earlyEvents.clear();
        offEvents();
        output.end();
        if (registeredHandle !== undefined) {
          this.activePtys.delete(registeredHandle);
        }
        resolveDone({ exitCode: null, signal: "SIGKILL" });
        return;
      }
      if (event !== "pty.output" && event !== "pty.exit") return;
      const id = Number(payload.handleId);
      if (!Number.isFinite(id)) return;
      if (handleId === undefined) {
        let queue = earlyEvents.get(id);
        if (!queue) {
          queue = [];
          earlyEvents.set(id, queue);
        }
        queue.push({ event, payload });
        return;
      }
      if (id !== handleId) return;
      handlePtyEvent(event, payload);
    });

    let spawned: { handleId: number; pid: number };
    try {
      spawned = await client.call<{ handleId: number; pid: number }>(
        "pty.spawn",
        {
          argv: [...spec.argv],
          cwd: spec.cwd,
          env: buildChildEnv(spec.env),
          rows: spec.rows,
          cols: spec.cols,
          terminalType: spec.terminalType,
          graceMs: spec.graceMs,
        },
        spec.signal,
      );
    } catch (error) {
      earlyEvents.clear();
      offEvents();
      output.end();
      throw mapWireSubprocessError(error, `spawnTerminal(${JSON.stringify(spec.argv[0])})`);
    }

    const activeId = spawned.handleId;
    const handle: SubprocessTerminalHandle = {
      pid: spawned.pid,
      output,
      done,
      async write(data: string): Promise<void> {
        await client.call("pty.write", {
          handleId: activeId,
          dataB64: Buffer.from(data, "utf8").toString("base64"),
        });
      },
      async resize(cols: number, rows: number): Promise<void> {
        await client.call("pty.resize", { handleId: activeId, cols, rows });
      },
      async inspectForeground(): Promise<SubprocessTerminalForeground | undefined> {
        const res = await client.call<{ foreground: SubprocessTerminalForeground | null }>(
          "pty.inspectForeground",
          { handleId: activeId },
        );
        return res.foreground ?? undefined;
      },
      async inspectActivity(): Promise<SubprocessTerminalActivity> {
        return client.call<SubprocessTerminalActivity>("pty.inspectActivity", {
          handleId: activeId,
        });
      },
      async signalForeground(signal: SubprocessTerminalSignal): Promise<number> {
        const res = await client.call<{ pgid: number }>("pty.signalForeground", {
          handleId: activeId,
          signal,
        });
        return res.pgid;
      },
      async terminate(): Promise<void> {
        await client.call("pty.terminate", { handleId: activeId }).catch(() => {});
        await done;
      },
    };

    registeredHandle = handle;
    handleId = activeId;
    const buffered = earlyEvents.get(activeId);
    earlyEvents.clear();
    if (buffered) {
      for (const item of buffered) {
        handlePtyEvent(item.event, item.payload);
      }
    }
    if (!exited) {
      this.activePtys.add(handle);
    }
    return handle;
  }
}
