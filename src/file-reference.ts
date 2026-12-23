/**
 * Off-heap parallel Rust N-API acceleration for `@deepseek-ai/dsh-file-reference-local`
 * (`ctx.fileReferences`, `@file` autocomplete).
 *
 * Non-intrusively wraps `fileReferences.list` when the `fileReferences` service
 * is mounted (Web/Desktop/SDK profiles; silent no-op on `headless` where the
 * service is absent), preserving upstream `FILE_REFERENCE_PROMPT`, Typert
 * `@Remote('list')` metadata, stale-while-revalidate caching, exact BFS entry
 * selection, exact scoring tiers, and UTF-16 code-unit tie-breaks while moving
 * all 50,000 indexed paths off the V8 heap into Rust.
 *
 * @module dsh-rust-optimize/file-reference
 */
import type { Context } from "@deepseek-ai/cordis";
import { replaceMethod, unwrapTarget } from "./attached-tail.ts";
import {
  createNativeCancelToken,
  createNativeFileReferenceIndex,
  isNativeLoaded,
  type NativeCancelTokenHandle,
  type NativeFileReferenceIndexHandle,
} from "./native.ts";

/** Default maximum candidates returned per query (matches upstream). */
export const DEFAULT_FILE_SEARCH_MAX_RESULTS = 20;

/** Default maximum indexed files and directories per workspace (matches upstream). */
export const DEFAULT_FILE_SEARCH_MAX_ENTRIES = 50_000;

/** Default excluded directory basenames (exact match to upstream). */
export const DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES: readonly string[] = [
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
];

export interface FileReferenceCandidate {
  readonly path: string;
  readonly kind: "file" | "directory";
}

export interface FileReferenceOptimizeConfig {
  /** Enable or disable Rust `@file` index acceleration (default: `true`). */
  readonly enabled?: boolean;
  /** Maximum ranked candidates returned per query (defaults to upstream or `20`). */
  readonly maxResults?: number;
  /** Maximum indexed files and directories per workspace (defaults to upstream or `50_000`). */
  readonly maxEntries?: number;
  /** Directory basenames never traversed or offered. */
  readonly excludedDirectories?: readonly string[];
  /** Route through `ctx.rustExec` (`dsh-exec-agent`) even when local N-API is loaded. */
  readonly preferExecAgent?: boolean;
}

export const name = "file-reference-rust";

interface WorkingDirectoryLike {
  ensure(agent: unknown, signal: AbortSignal): Promise<string>;
}

interface AgentsLike {
  get?(sessionId: string): unknown;
}

interface FileReferenceServiceLike {
  list(agent: unknown, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]>;
  config?: {
    readonly maxResults?: number;
    readonly maxEntries?: number;
    readonly excludedDirectories?: readonly string[];
  };
}

interface RustExecServiceLike {
  readonly client?: {
    readonly isLocalAutoSpawn?: boolean;
  };
  call<T = unknown>(
    op: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>;
}

interface FsHostProbeLike {
  readonly sameHostFs?: boolean;
  processPathFromHostPath?(hostPath: string): string | undefined;
}

function isRemoteExecFs(ctx: Context, rustExec: RustExecServiceLike): boolean {
  if (rustExec.client?.isLocalAutoSpawn === false) return true;
  const fs = ctx.get("fs" as never) as FsHostProbeLike | undefined;
  if (fs === undefined) return false;
  if (fs.sameHostFs === false) return true;
  if (
    typeof fs.processPathFromHostPath === "function" &&
    fs.processPathFromHostPath("/__dsh_host_probe__") === undefined
  ) {
    return true;
  }
  return false;
}

function resolveExecAgentForFileReference(
  ctx: Context,
  preferExecAgent?: boolean,
): RustExecServiceLike | undefined {
  const rustExec = ctx.get("rustExec" as never) as RustExecServiceLike | undefined;
  if (rustExec === undefined || typeof rustExec.call !== "function") return undefined;
  if (preferExecAgent === true || !isNativeLoaded() || isRemoteExecFs(ctx, rustExec)) {
    return rustExec;
  }
  return undefined;
}

function readExecErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isFileReferenceDisabledByEnv(): boolean {
  return process.env.DSH_RUST_OPTIMIZE_DISABLE_FILE_REFERENCE === "1";
}

function errorReason(reason: unknown, fallback: string): Error {
  return reason instanceof Error ? reason : new Error(fallback, { cause: reason });
}

function waitForPromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(errorReason(signal.reason, "file search aborted"));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(errorReason(signal.reason, "file search aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(errorReason(error, "file search index failed"));
      },
    );
  });
}

/**
 * Off-heap Rust-backed equivalent of upstream `WorkspaceFileSearch` with exact
 * stale-while-revalidate caching and cooperative cancellation.
 */
export class NativeWorkspaceFileSearch {
  private readonly native: NativeFileReferenceIndexHandle;
  private settledAt: number | undefined;
  private generation: { token: NativeCancelTokenHandle; promise: Promise<number> } | undefined;
  private invalidations = 0;
  private disposed = false;

  constructor(
    readonly root: string,
    maxResults: number,
    maxEntries: number,
    excludedDirectories: readonly string[],
    nativeHandle?: NativeFileReferenceIndexHandle,
  ) {
    const handle =
      nativeHandle ??
      createNativeFileReferenceIndex(root, maxResults, maxEntries, excludedDirectories);
    if (handle === undefined) {
      throw new Error("file-reference-rust: native addon unavailable");
    }
    this.native = handle;
  }

  async list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted();
    if (this.disposed) return [];

    const query = rawQuery.replaceAll("\\", "/");
    const slash = query.lastIndexOf("/");
    if (query === "" || slash >= 0) {
      const directory = slash < 0 ? "" : query.slice(0, slash + 1);
      const fragment = slash < 0 ? "" : query.slice(slash + 1);
      const rows = await waitForPromise(
        this.native.listDirectoryAsync(directory, fragment),
        signal,
      );
      return rows.map((r) => ({ path: r.path, kind: r.kind }));
    }

    await this.ensureReady(signal);
    if (this.disposed) return [];
    const rows = this.native.queryCached(query);
    return rows.map((r) => ({ path: r.path, kind: r.kind }));
  }

  invalidate(): void {
    this.invalidations += 1;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation?.token.cancel();
    this.generation = undefined;
    this.settledAt = undefined;
    this.native.clear();
  }

  private async ensureReady(signal: AbortSignal): Promise<void> {
    if (this.settledAt === undefined) {
      await waitForPromise(this.startBuild(), signal);
      return;
    }
    if (this.settledAt < this.invalidations) {
      // Stale-while-revalidate: answer immediately from the existing off-heap index
      // while a single shared background rebuild swaps in fresh entries.
      void this.startBuild().catch(() => {});
    }
  }

  private startBuild(): Promise<number> {
    if (this.generation !== undefined) return this.generation.promise;
    const token = createNativeCancelToken();
    if (token === undefined) {
      return Promise.reject(new Error("file-reference-rust: native addon unavailable"));
    }
    const startedAt = this.invalidations;
    const gen: { token: NativeCancelTokenHandle; promise: Promise<number> } = {
      token,
      promise: Promise.resolve(0),
    };
    gen.promise = this.native.buildIndexAsync(token).then(
      (count) => {
        if (this.disposed) return count;
        if (this.generation === gen) this.generation = undefined;
        this.settledAt = startedAt;
        return count;
      },
      (error: unknown) => {
        if (this.generation === gen) this.generation = undefined;
        throw error;
      },
    );
    this.generation = gen;
    return gen.promise;
  }
}

/**
 * `dsh-exec-agent`-backed equivalent of `WorkspaceFileSearch` using the daemon's
 * per-connection cached BFS index (`search.fileReference` RPC).
 */
export class ExecWorkspaceFileSearch {
  private dirty = false;
  private disposed = false;

  constructor(
    private readonly rustExec: RustExecServiceLike,
    readonly root: string,
    private readonly maxResults: number,
    private readonly maxEntries: number,
    private readonly excludedDirectories: readonly string[],
  ) {}

  async list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted();
    if (this.disposed) return [];
    const invalidate = this.dirty;
    if (invalidate) this.dirty = false;
    try {
      const res = await this.rustExec.call<{
        readonly candidates: ReadonlyArray<{
          readonly path: string;
          readonly kind: "file" | "directory";
        }>;
      }>(
        "search.fileReference",
        {
          cwd: this.root,
          query: rawQuery,
          maxResults: this.maxResults,
          maxEntries: this.maxEntries,
          excludedDirectories: [...this.excludedDirectories],
          ...(invalidate ? { invalidate: true } : {}),
        },
        signal,
      );
      if (this.disposed) return [];
      return res.candidates.map((r) => ({ path: r.path, kind: r.kind }));
    } catch (err) {
      if (invalidate) this.dirty = true;
      throw err;
    }
  }

  invalidate(): void {
    this.dirty = true;
  }

  dispose(): void {
    this.disposed = true;
  }
}

/**
 * Mount non-intrusive Rust acceleration on `ctx.fileReferences` when present.
 */
export function apply(ctx: Context, config: FileReferenceOptimizeConfig = {}): void {
  if (config.enabled === false || isFileReferenceDisabledByEnv()) return;

  ctx.inject(
    ["fileReferences" as never, "workingDirectory" as never],
    (branch: Context) => {
      const fileReferences = branch.get("fileReferences" as never) as
        | FileReferenceServiceLike
        | undefined;
      const workingDirectory = branch.get("workingDirectory" as never) as
        | WorkingDirectoryLike
        | undefined;
      if (
        fileReferences === undefined ||
        typeof fileReferences.list !== "function" ||
        workingDirectory === undefined ||
        typeof workingDirectory.ensure !== "function"
      ) {
        return;
      }

      const target = unwrapTarget(fileReferences);
      const origList = target.list.bind(fileReferences);
      const searches = new Map<
        unknown,
        {
          cwd: string;
          mode: "exec" | "native";
          exec?: RustExecServiceLike;
          search: NativeWorkspaceFileSearch | ExecWorkspaceFileSearch;
        }
      >();

      const resolveLimits = () => {
        const upstream = target.config;
        return {
          maxResults:
            config.maxResults ?? upstream?.maxResults ?? DEFAULT_FILE_SEARCH_MAX_RESULTS,
          maxEntries:
            config.maxEntries ?? upstream?.maxEntries ?? DEFAULT_FILE_SEARCH_MAX_ENTRIES,
          excludedDirectories:
            config.excludedDirectories ??
            upstream?.excludedDirectories ??
            DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
        };
      };

      const restore = replaceMethod(
        target,
        "list",
        async function (
          agent: unknown,
          query: string,
          signal: AbortSignal,
        ): Promise<FileReferenceCandidate[]> {
          const rustExec = resolveExecAgentForFileReference(branch, config.preferExecAgent);
          if (rustExec === undefined && !isNativeLoaded()) {
            return origList(agent, query, signal);
          }
          const cwd = await workingDirectory.ensure(agent, signal);
          const mode: "exec" | "native" = rustExec !== undefined ? "exec" : "native";
          const execIdentity = rustExec !== undefined ? unwrapTarget(rustExec) : undefined;
          let cached = searches.get(agent);
          if (
            cached === undefined ||
            cached.cwd !== cwd ||
            cached.mode !== mode ||
            (mode === "exec" && cached.exec !== execIdentity)
          ) {
            cached?.search.dispose();
            const limits = resolveLimits();
            cached =
              rustExec !== undefined
                ? {
                    cwd,
                    mode: "exec",
                    exec: execIdentity,
                    search: new ExecWorkspaceFileSearch(
                      rustExec,
                      cwd,
                      limits.maxResults,
                      limits.maxEntries,
                      limits.excludedDirectories,
                    ),
                  }
                : {
                    cwd,
                    mode: "native",
                    search: new NativeWorkspaceFileSearch(
                      cwd,
                      limits.maxResults,
                      limits.maxEntries,
                      limits.excludedDirectories,
                    ),
                  };
            searches.set(agent, cached);
          }
          try {
            return await cached.search.list(query, signal);
          } catch (err) {
            if (mode === "exec" && readExecErrorCode(err) === "PROTOCOL_ERROR") {
              return origList(agent, query, signal);
            }
            throw err;
          }
        },
      );

      const offDisposed = (
        branch as unknown as {
          on(event: string, listener: (payload: { agent?: unknown }) => void): () => void;
        }
      ).on("agent/disposed", ({ agent }) => {
        if (agent === undefined) return;
        searches.get(agent)?.search.dispose();
        searches.delete(agent);
      });

      const offSessionEvent = (
        branch as unknown as {
          on(
            event: string,
            listener: (session: { id?: string }, event: { type?: string }) => void,
          ): () => void;
        }
      ).on("session/event", (session, event) => {
        if (event.type !== "tool/result" || session.id === undefined) return;
        const agents = branch.get("agents" as never) as AgentsLike | undefined;
        const agent = agents?.get?.(session.id);
        if (agent !== undefined) searches.get(agent)?.search.invalidate();
      });

      branch.effect(
        () => () => {
          restore();
          offDisposed();
          offSessionEvent();
          for (const { search } of searches.values()) search.dispose();
          searches.clear();
        },
        "dsh-rust-optimize: restore fileReferences.list",
      );
    },
  );
}

export default { name, apply };
