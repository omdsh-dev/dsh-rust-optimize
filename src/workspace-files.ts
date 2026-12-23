/**
 * In-process Rust N-API acceleration for `@deepseek-ai/dsh-api-workspace-files`'s
 * `workspaceFiles.search()` RPC (`searchWorkspace`).
 *
 * Non-intrusively wraps `workspaceFiles.search` when the `workspaceFiles` service
 * is mounted (Web/Desktop profiles; silent no-op on `headless`/`sdk`), eliminating
 * `@vscode/ripgrep` subprocess spawns (including the second single-threaded
 * `--sort=path` respawn on >100k file trees), `readRipgrepLines` string churn,
 * and repeated JS ancestor-directory scanning while preserving 100% exact
 * shallow-first depth + UTF-16 ordering, literal exclusions, ignore/hidden flags,
 * truncation/incompleteness flags, and `RemoteError` contracts.
 *
 * @module dsh-rust-optimize/workspace-files
 */
import type { Context } from "@deepseek-ai/cordis";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { replaceMethod, unwrapTarget } from "./attached-tail.ts";
import {
  createNativeCancelToken,
  isNativeLoaded,
  nativeWorkspaceSearchAsync,
  type NativeWorkspaceSearchResult,
} from "./native.ts";

export const DEFAULT_WORKSPACE_SEARCH_MAX_RESULTS = 512;
export const DEFAULT_WORKSPACE_SEARCH_MAX_ENTRIES = 100_000;
export const DEFAULT_WORKSPACE_SEARCH_TIMEOUT_MS = 30_000;

export interface WorkspaceFilesOptimizeConfig {
  /** Enable or disable Rust `workspaceFiles.search` acceleration (default: `true`). */
  readonly enabled?: boolean;
  /** Cap on returned matches (defaults to upstream config or `512`). */
  readonly maxResults?: number;
  /** Cap on listed files before deterministic path-sorted prefix (defaults to upstream or `100_000`). */
  readonly maxEntries?: number;
  /** Search timeout deadline in milliseconds (defaults to upstream or `30_000`). */
  readonly timeoutMs?: number;
  /** Optional explicit search worker thread override (`1..=16`). */
  readonly threads?: number;
  /** Route through `ctx.rustExec` (`dsh-exec-agent`) even when local N-API is loaded. */
  readonly preferExecAgent?: boolean;
}

export const name = "workspace-files-rust";

export interface WorkspaceFileScopeLike {
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

export interface WorkspaceFileSearchRequestLike {
  readonly query: string;
  readonly excludedPaths: readonly string[];
  readonly includeHidden: boolean;
  readonly respectGitignore: boolean;
}

export interface WorkspaceFileSearchMatchLike {
  readonly path: string;
  readonly type: "file" | "directory" | "other";
}

export interface WorkspaceFileSearchResultLike {
  readonly matches: WorkspaceFileSearchMatchLike[];
  readonly truncated: boolean;
  readonly incomplete: boolean;
}

interface WorkspaceFilesServiceLike {
  search(
    scope: WorkspaceFileScopeLike,
    request: WorkspaceFileSearchRequestLike,
    signal: AbortSignal,
  ): Promise<WorkspaceFileSearchResultLike>;
  config?: {
    readonly search?: {
      readonly maxResults?: number;
      readonly maxEntries?: number;
      readonly timeoutMs?: number;
    };
  };
}

interface FileSystemLike {
  readonly sameHostFs?: boolean;
  resolve(path: string, options?: { signal?: AbortSignal }): Promise<unknown>;
  stat(target: unknown, signal?: AbortSignal): Promise<{ readonly type: string } | undefined>;
  processPath(target: unknown): string;
  processPathFromHostPath?(hostPath: string): string | undefined;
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

function isRemoteExecFs(fs: FileSystemLike, rustExec: RustExecServiceLike): boolean {
  if (rustExec.client?.isLocalAutoSpawn === false) return true;
  if (fs.sameHostFs === false) return true;
  if (
    typeof fs.processPathFromHostPath === "function" &&
    fs.processPathFromHostPath("/__dsh_host_probe__") === undefined
  ) {
    return true;
  }
  return false;
}

function resolveExecAgentForWorkspaceSearch(
  ctx: Context,
  fs: FileSystemLike,
  preferExecAgent?: boolean,
): RustExecServiceLike | undefined {
  const rustExec = ctx.get("rustExec" as never) as RustExecServiceLike | undefined;
  if (rustExec === undefined || typeof rustExec.call !== "function") return undefined;
  if (preferExecAgent === true || !isNativeLoaded() || isRemoteExecFs(fs, rustExec)) {
    return rustExec;
  }
  return undefined;
}

function readExecErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isWorkspaceFilesDisabledByEnv(): boolean {
  return process.env.DSH_RUST_OPTIMIZE_DISABLE_WORKSPACE_FILES === "1";
}

function workspaceSearchFailedError(message: string): RemoteError {
  return new RemoteError("workspace-file/search-failed" as never, message, {} as never);
}

/**
 * Execute one workspace file search over `dsh-exec-agent` (`search.workspaceFiles` RPC)
 * with exact timeout, cancellation, shallow-first sorting, and `RemoteError` parity.
 */
export async function executeExecWorkspaceSearch(
  rustExec: RustExecServiceLike,
  cwd: string,
  request: WorkspaceFileSearchRequestLike,
  limits: {
    readonly maxResults: number;
    readonly maxEntries: number;
    readonly timeoutMs: number;
    readonly threads?: number;
  },
  signal: AbortSignal,
): Promise<WorkspaceFileSearchResultLike | undefined> {
  const query = request.query.trim();
  if (query.length === 0) {
    throw new RemoteError("gateway/bad-request", "query must not be blank", {});
  }
  signal.throwIfAborted();

  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort(
      workspaceSearchFailedError(
        "Workspace file search timed out; narrow the workspace or increase search.timeoutMs",
      ),
    );
  }, limits.timeoutMs);
  const combined = AbortSignal.any([signal, timeout.signal]);

  try {
    const res = await rustExec.call<NativeWorkspaceSearchResult>(
      "search.workspaceFiles",
      {
        cwd,
        query,
        excludedPaths: [...request.excludedPaths],
        includeHidden: request.includeHidden,
        respectGitignore: request.respectGitignore,
        maxResults: limits.maxResults,
        maxEntries: limits.maxEntries,
        ...(limits.threads !== undefined ? { threads: limits.threads } : {}),
      },
      combined,
    );

    signal.throwIfAborted();
    timeout.signal.throwIfAborted();

    if (res.status === "aborted") {
      combined.throwIfAborted();
      throw workspaceSearchFailedError(res.errorMessage ?? "Workspace file search aborted");
    }
    if (res.status === "failed") {
      throw workspaceSearchFailedError(res.errorMessage ?? "Workspace file search failed");
    }

    return {
      matches: res.matches.map((m) => ({ path: m.path, type: m.kind })),
      truncated: res.truncated,
      incomplete: res.incomplete,
    };
  } catch (err) {
    signal.throwIfAborted();
    timeout.signal.throwIfAborted();
    if (err instanceof RemoteError) throw err;
    if (readExecErrorCode(err) === "PROTOCOL_ERROR") return undefined;
    throw workspaceSearchFailedError(
      err instanceof Error ? err.message : "Workspace file search failed",
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute one workspace file search in-process via Rust N-API with exact
 * timeout, cancellation, shallow-first sorting, and `RemoteError` parity.
 */
export async function executeNativeWorkspaceSearch(
  cwd: string,
  request: WorkspaceFileSearchRequestLike,
  limits: {
    readonly maxResults: number;
    readonly maxEntries: number;
    readonly timeoutMs: number;
    readonly threads?: number;
  },
  signal: AbortSignal,
): Promise<WorkspaceFileSearchResultLike | undefined> {
  const query = request.query.trim();
  if (query.length === 0) {
    throw new RemoteError("gateway/bad-request", "query must not be blank", {});
  }
  signal.throwIfAborted();

  const cancelToken = createNativeCancelToken();
  if (cancelToken === undefined) return undefined;

  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort(
      workspaceSearchFailedError(
        "Workspace file search timed out; narrow the workspace or increase search.timeoutMs",
      ),
    );
  }, limits.timeoutMs);
  const combined = AbortSignal.any([signal, timeout.signal]);
  const onAbort = (): void => {
    cancelToken.cancel();
  };
  combined.addEventListener("abort", onAbort, { once: true });

  try {
    const res = await nativeWorkspaceSearchAsync(
      {
        cwd,
        query,
        excludedPaths: request.excludedPaths,
        includeHidden: request.includeHidden,
        respectGitignore: request.respectGitignore,
        maxResults: limits.maxResults,
        maxEntries: limits.maxEntries,
        ...(limits.threads !== undefined ? { threads: limits.threads } : {}),
      },
      cancelToken,
    );
    if (res === undefined) return undefined;

    signal.throwIfAborted();
    timeout.signal.throwIfAborted();

    if (res.status === "aborted") {
      combined.throwIfAborted();
      throw workspaceSearchFailedError(res.errorMessage ?? "Workspace file search aborted");
    }
    if (res.status === "failed") {
      throw workspaceSearchFailedError(res.errorMessage ?? "Workspace file search failed");
    }

    return {
      matches: res.matches.map((m) => ({ path: m.path, type: m.kind })),
      truncated: res.truncated,
      incomplete: res.incomplete,
    };
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", onAbort);
  }
}

/**
 * Mount non-intrusive Rust acceleration on `ctx.workspaceFiles.search` when present.
 */
export function apply(ctx: Context, config: WorkspaceFilesOptimizeConfig = {}): void {
  if (config.enabled === false || isWorkspaceFilesDisabledByEnv()) return;

  ctx.inject(["workspaceFiles" as never, "fs" as never], (branch: Context) => {
    const workspaceFiles = branch.get("workspaceFiles" as never) as
      | WorkspaceFilesServiceLike
      | undefined;
    const fs = branch.get("fs" as never) as FileSystemLike | undefined;
    if (
      workspaceFiles === undefined ||
      typeof workspaceFiles.search !== "function" ||
      fs === undefined ||
      typeof fs.resolve !== "function" ||
      typeof fs.stat !== "function" ||
      typeof fs.processPath !== "function"
    ) {
      return;
    }

    const target = unwrapTarget(workspaceFiles);
    const origSearch = target.search.bind(workspaceFiles);

    const resolveLimits = () => {
      const upstream = target.config?.search;
      return {
        maxResults:
          config.maxResults ?? upstream?.maxResults ?? DEFAULT_WORKSPACE_SEARCH_MAX_RESULTS,
        maxEntries:
          config.maxEntries ?? upstream?.maxEntries ?? DEFAULT_WORKSPACE_SEARCH_MAX_ENTRIES,
        timeoutMs:
          config.timeoutMs ?? upstream?.timeoutMs ?? DEFAULT_WORKSPACE_SEARCH_TIMEOUT_MS,
        threads: config.threads,
      };
    };

    const restore = replaceMethod(
      target,
      "search",
      async function (
        workspaceFileScope: WorkspaceFileScopeLike,
        request: WorkspaceFileSearchRequestLike,
        signal: AbortSignal,
      ): Promise<WorkspaceFileSearchResultLike> {
        const rustExec = resolveExecAgentForWorkspaceSearch(branch, fs, config.preferExecAgent);
        if (rustExec === undefined && !isNativeLoaded()) {
          return origSearch(workspaceFileScope, request, signal);
        }
        const query = request.query.trim();
        if (query.length === 0) return origSearch(workspaceFileScope, request, signal);
        signal.throwIfAborted();

        const root = await fs.resolve(workspaceFileScope.workspaceRoot, { signal });
        const info = await fs.stat(root, signal);
        if (info === undefined || info.type !== "directory") {
          // Delegate validation errors to upstream for exact `RemoteError` codes/details.
          return origSearch(workspaceFileScope, request, signal);
        }

        const cwd = fs.processPath(root);
        const fast =
          rustExec !== undefined
            ? await executeExecWorkspaceSearch(rustExec, cwd, request, resolveLimits(), signal)
            : await executeNativeWorkspaceSearch(cwd, request, resolveLimits(), signal);
        return fast ?? origSearch(workspaceFileScope, request, signal);
      },
    );

    branch.effect(
      () => () => {
        restore();
      },
      "dsh-rust-optimize: restore workspaceFiles.search",
    );
  });
}

export default { name, apply };
