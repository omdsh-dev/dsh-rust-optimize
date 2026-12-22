import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Context, Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";

export interface WireErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly errno?: string;
}

export class RustExecError extends Error {
  readonly code: string;
  readonly errno?: string;

  constructor(payload: WireErrorPayload) {
    super(payload.message);
    this.name = "RustExecError";
    this.code = payload.code;
    if (payload.errno !== undefined) this.errno = payload.errno;
  }
}

export interface AgentHello {
  readonly protocol: string;
  readonly pid: number;
  readonly platform: string;
  readonly arch: string;
  readonly cwd: string;
}

export interface RustExecClientOptions {
  /** `unix:/path/to/sock` or `tcp://host:port`. Required unless `autoSpawn` is true. */
  readonly endpoint?: string;
  /** Optional shared secret token verified during `hello` handshake. */
  readonly token?: string;
  /** Spawn a managed local `dsh-exec-agent` over a private Unix socket when no endpoint is supplied. */
  readonly autoSpawn?: boolean;
  /** Explicit path to the `dsh-exec-agent` binary. */
  readonly agentBin?: string;
  /** Startup / connection timeout in ms (default 10000). */
  readonly connectTimeoutMs?: number;
}

type EventHandler = (event: string, payload: Record<string, unknown>) => void;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export function resolveDefaultAgentBin(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const exe = process.platform === "win32" ? "dsh-exec-agent.exe" : "dsh-exec-agent";
  const candidates = [
    process.env.DSH_RUST_EXEC_BIN,
    resolve(here, "..", "bin", exe),
    resolve(here, "..", "exec-agent", "target", "release", exe),
    resolve(here, "..", "exec-agent", "target", "debug", exe),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return resolve(here, "..", "bin", exe);
}

/**
 * Multiplexed length-prefixed JSON RPC client for `dsh-exec-agent`.
 * One socket carries unlimited concurrent fs, subprocess, and PTY operations.
 */
export class RustExecClient {
  private socket: Socket | undefined;
  private child: ChildProcess | undefined;
  private helloInfo: AgentHello | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<EventHandler>();
  private readBuf: Buffer = Buffer.alloc(0);
  private closed = false;
  private readyPromise: Promise<AgentHello> | undefined;

  constructor(private readonly options: RustExecClientOptions) {}

  get info(): AgentHello | undefined {
    return this.helloInfo;
  }

  get isLocalAutoSpawn(): boolean {
    return !this.options.endpoint && this.options.autoSpawn === true;
  }

  /** Establish connection (spawning local agent if `autoSpawn: true`) and perform handshake. */
  connect(): Promise<AgentHello> {
    if (this.readyPromise !== undefined) return this.readyPromise;
    this.readyPromise = this.connectImpl();
    return this.readyPromise;
  }

  onEvent(handler: EventHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async call<T = unknown>(
    op: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new RustExecError({ code: "ABORTED", message: `${op} aborted` });
    }
    if (this.closed) {
      throw new RustExecError({ code: "CLOSED", message: "dsh-exec client is closed" });
    }
    await this.connect();
    if (signal?.aborted) {
      throw new RustExecError({ code: "ABORTED", message: `${op} aborted` });
    }
    return this.sendRpc<T>(op, params, signal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const err = new RustExecError({ code: "CLOSED", message: "dsh-exec client closed" });
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.emitLocalEvent("__client.closed", { reason: "closed" });
    if (this.socket !== undefined) {
      this.socket.destroy();
      this.socket = undefined;
    }
    if (this.child !== undefined) {
      const proc = this.child;
      this.child = undefined;
      if (proc.exitCode === null && !proc.killed) {
        proc.kill("SIGTERM");
        await new Promise<void>((res) => {
          const timer = setTimeout(() => {
            if (proc.exitCode === null) proc.kill("SIGKILL");
            res();
          }, 1500);
          proc.once("exit", () => {
            clearTimeout(timer);
            res();
          });
        });
      }
    }
  }

  private async connectImpl(): Promise<AgentHello> {
    const timeoutMs = this.options.connectTimeoutMs ?? 10_000;
    let endpoint = this.options.endpoint;
    const token = this.options.token ?? (this.options.autoSpawn ? randomUUID() : undefined);

    if (!endpoint) {
      if (!this.options.autoSpawn) {
        throw new Error(
          "dsh-rust-optimize/exec-client: either `endpoint` or `autoSpawn: true` must be configured",
        );
      }
      endpoint = await this.spawnLocalAgent(token, timeoutMs);
    }

    const sock = await this.openSocket(endpoint, timeoutMs);
    this.socket = sock;
    sock.on("data", (chunk: Buffer) => this.onData(chunk));
    sock.on("close", () => this.onSocketClose());
    sock.on("error", (err) => this.onSocketError(err));

    const hello = await this.sendRpc<AgentHello>(
      "hello",
      token ? { token } : {},
      undefined,
    );
    this.helloInfo = hello;
    return hello;
  }

  private async spawnLocalAgent(token: string | undefined, timeoutMs: number): Promise<string> {
    const bin = this.options.agentBin ?? resolveDefaultAgentBin();
    if (!existsSync(bin)) {
      throw new Error(
        `dsh-rust-optimize/exec-client: agent binary not found at "${bin}". Run "pnpm run build:exec" first.`,
      );
    }
    const sockPath = join(tmpdir(), `dsh-exec-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
    const args = ["--unix", sockPath];
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (token) env.DSH_EXEC_TOKEN = token;

    const proc = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    this.child = proc;

    return new Promise<string>((res, rej) => {
      let settled = false;
      const stderrLines: string[] = [];
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.kill("SIGKILL");
        rej(new Error(`dsh-exec-agent startup timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      if (proc.stderr) {
        const rlErr = createInterface({ input: proc.stderr });
        rlErr.on("line", (line) => {
          if (stderrLines.length < 20) stderrLines.push(line);
        });
      }
      if (proc.stdout) {
        const rlOut = createInterface({ input: proc.stdout });
        rlOut.on("line", (line) => {
          if (line.startsWith("READY ")) {
            const ep = line.slice("READY ".length).trim();
            finish(() => res(ep));
          }
        });
      }
      proc.once("error", (err) => finish(() => rej(err)));
      proc.once("exit", (code, sig) => {
        finish(() =>
          rej(
            new Error(
              `dsh-exec-agent exited early (code=${code}, signal=${sig}): ${stderrLines.join(" | ")}`,
            ),
          ),
        );
      });
    });
  }

  private openSocket(endpoint: string, timeoutMs: number): Promise<Socket> {
    return new Promise<Socket>((res, rej) => {
      let sock: Socket;
      if (endpoint.startsWith("unix:")) {
        sock = createConnection(endpoint.slice("unix:".length));
      } else if (endpoint.startsWith("tcp://")) {
        const parsed = new URL(endpoint);
        const port = Number(parsed.port);
        if (!Number.isInteger(port) || port <= 0) {
          rej(new Error(`invalid tcp endpoint: ${endpoint}`));
          return;
        }
        sock = createConnection({ host: parsed.hostname, port });
        sock.setNoDelay(true);
      } else {
        rej(new Error(`unsupported endpoint scheme (expected unix: or tcp://): ${endpoint}`));
        return;
      }

      const timer = setTimeout(() => {
        sock.destroy();
        rej(new Error(`connect to ${endpoint} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      sock.once("connect", () => {
        clearTimeout(timer);
        res(sock);
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        rej(err);
      });
    });
  }

  private sendRpc<T>(
    op: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      return Promise.reject(
        new RustExecError({ code: "DISCONNECTED", message: "dsh-exec socket is not connected" }),
      );
    }
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ id, op, params }), "utf8");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(payload.length, 0);

    return new Promise<T>((res, rej) => {
      const onAbort = () => {
        if (this.pending.delete(id)) {
          rej(new RustExecError({ code: "ABORTED", message: `${op} aborted` }));
        }
      };
      if (signal) {
        if (signal.aborted) {
          rej(new RustExecError({ code: "ABORTED", message: `${op} aborted` }));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          res(val as T);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          rej(err);
        },
      });

      sock.write(Buffer.concat([header, payload]), (err) => {
        if (err && this.pending.delete(id)) {
          signal?.removeEventListener("abort", onAbort);
          rej(err);
        }
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.readBuf = this.readBuf.length === 0 ? chunk : Buffer.concat([this.readBuf, chunk]);
    while (this.readBuf.length >= 4) {
      const len = this.readBuf.readUInt32BE(0);
      if (len === 0 || len > MAX_FRAME_BYTES) {
        this.onSocketError(new Error(`invalid incoming frame length: ${len}`));
        return;
      }
      if (this.readBuf.length < 4 + len) break;
      const body = this.readBuf.subarray(4, 4 + len);
      this.readBuf = this.readBuf.subarray(4 + len);
      this.dispatchFrame(body);
    }
  }

  private dispatchFrame(body: Buffer): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.kind === "response") {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (msg.ok === true) {
        pending.resolve(msg.result);
      } else {
        const errObj = msg.error as WireErrorPayload | undefined;
        pending.reject(
          new RustExecError(
            errObj ?? { code: "PROTOCOL_ERROR", message: "unknown remote error" },
          ),
        );
      }
    } else if (msg.kind === "event" && typeof msg.event === "string") {
      const payload = (msg.payload ?? {}) as Record<string, unknown>;
      this.emitLocalEvent(msg.event, payload);
    }
  }

  private emitLocalEvent(event: string, payload: Record<string, unknown>): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event, payload);
      } catch {
        // Isolate event listener errors from the socket dispatch loop.
      }
    }
  }

  private onSocketError(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private onSocketClose(): void {
    const err = new RustExecError({
      code: "DISCONNECTED",
      message: "dsh-exec connection closed",
    });
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.emitLocalEvent("__client.closed", { reason: "disconnected" });
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    rustExec: RustExecClientService;
  }
}

export const Config = z.object({
  endpoint: z
    .string()
    .description("Remote dsh-exec-agent endpoint (unix:/path or tcp://host:port)"),
  token: z.string().description("Optional shared bearer token for authentication"),
  autoSpawn: z
    .boolean()
    .default(true)
    .description("Auto-spawn local dsh-exec-agent when endpoint is omitted"),
  agentBin: z.string().description("Optional explicit path to dsh-exec-agent binary"),
  connectTimeoutMs: z.number().min(100).default(10_000),
});

export interface ClientPluginConfig {
  readonly endpoint?: string;
  readonly token?: string;
  readonly autoSpawn?: boolean;
  readonly agentBin?: string;
  readonly connectTimeoutMs?: number;
}

/** Cordis service providing `ctx.rustExec` to `dsh-rust-optimize/exec-fs` and `exec-subprocess`. */
export default class RustExecClientService extends Service {
  static Config = Config;
  readonly client: RustExecClient;

  constructor(ctx: Context, config: ClientPluginConfig = {}) {
    super(ctx, "rustExec");
    this.client = new RustExecClient(config);
  }

  get info(): AgentHello | undefined {
    return this.client.info;
  }

  connect(): Promise<AgentHello> {
    return this.client.connect();
  }

  onEvent(handler: EventHandler): () => void {
    return this.client.onEvent(handler);
  }

  call<T = unknown>(
    op: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return this.client.call<T>(op, params, signal);
  }

  close(): Promise<void> {
    return this.client.close();
  }

  protected async [Service.init](): Promise<void> {
    await this.client.connect();
    this.ctx.effect(() => async () => {
      await this.client.close();
    }, "dsh-rust-optimize.exec-client.close");
  }
}
