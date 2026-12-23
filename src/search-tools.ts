/**
 * Transparent in-process Rust N-API acceleration for DSH's `glob` and `grep`
 * tools (`@deepseek-ai/dsh-tool-fs-search`).
 *
 * Intercepts local `glob` and `grep` executions through the global
 * `tools/execute` waterfall so a single Host plugin seamlessly covers:
 * - Host-plane profiles (`sdk`, `headless`),
 * - Preset-plane profiles (`sdk-preset`, `web`, `desktop`, including `standard` and `ptc`),
 * - Both Direct tool calls (preserving upstream `output.render`, `presentationMeta`,
 *   and `tools/post-execute` spill recovery files) and PTC structured calls.
 *
 * Remote `execHost` calls (`exec.host !== undefined`), invalid argument shapes,
 * and environments without a verified native `.node` addon delegate transparently
 * to `next()` with zero behavior change.
 *
 * @module dsh-rust-optimize/search-tools
 */
import type { Context } from "@deepseek-ai/cordis";
import { isAbsolute, relative, sep } from "node:path";
import {
  createNativeCancelToken,
  isNativeLoaded,
  nativeGlobAsync,
  nativeGrepAsync,
  type NativeGlobResult,
  type NativeGrepResult,
} from "./native.ts";

/** Default raw output budget matching `RAW_OUTPUT_MAX_BYTES` in `@deepseek-ai/dsh-tool-fs-search`. */
export const DEFAULT_RAW_OUTPUT_MAX_BYTES = 20_000_000;

/** Default stderr diagnostic tail cap matching `SEARCH_STDERR_MAX_BYTES`. */
export const DEFAULT_STDERR_MAX_BYTES = 65_536;

export interface SearchToolsConfig {
  /** Enable or disable in-process Rust `glob` / `grep` interception (default: `true`). */
  readonly enabled?: boolean;
  /** Cap on equivalent raw ripgrep stdout bytes (default: `20_000_000`). */
  readonly rawOutputMaxBytes?: number;
  /** Cap on retained stderr diagnostic excerpt bytes (default: `65_536`). */
  readonly stderrMaxBytes?: number;
  /** Optional explicit search worker thread count override (`1..=16`). */
  readonly threads?: number;
  /** Route through `ctx.rustExec` (`dsh-exec-agent`) even when local N-API is loaded. */
  readonly preferExecAgent?: boolean;
}

export const name = "search-tools-rust";

interface WorkingDirectoryLike {
  ensure(agent: unknown, signal: AbortSignal): Promise<string>;
}

interface ToolDispatchExecutionLike {
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: unknown;
  readonly host?: unknown;
  readonly signal: AbortSignal;
}

interface ToolExecutionResultLike {
  readonly isError: boolean;
  readonly value?: unknown;
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly error?: {
    readonly message: string;
    readonly info?: { readonly name: string; readonly code?: string };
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

function resolveExecAgentForSearch(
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

type SearchErrorCode =
  | "SEARCH_INVALID_PATTERN"
  | "SEARCH_FAILED"
  | "SEARCH_RAW_OUTPUT_OVERFLOW"
  | "SEARCH_ABORTED";

function isSearchToolsDisabledByEnv(): boolean {
  return process.env.DSH_RUST_OPTIMIZE_DISABLE_SEARCH_TOOLS === "1";
}

/** Exact equivalent of `toWorkdirRelative` in `@deepseek-ai/dsh-tool-fs-search/search-core`. */
export function toWorkdirRelative(path: string, workdir: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(workdir, path);
  if (rel.length === 0) return ".";
  if (rel === ".." || rel.startsWith(`..${sep}`)) return path;
  return rel;
}

function searchErrorResult(code: SearchErrorCode, message: string): ToolExecutionResultLike {
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${message}` }],
    error: {
      message,
      info: { name: "SearchError", code },
    },
  };
}

interface ParsedGlobArgs {
  readonly pattern: string;
  readonly path?: string;
}

/**
 * Validate `glob` args identically to upstream `parseGlobArgs`.
 * Returns `undefined` for invalid shapes so `next()` runs upstream's exact `ToolArgsError`.
 */
export function tryParseGlobArgs(args: unknown): ParsedGlobArgs | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const { pattern, path } = args as { pattern?: unknown; path?: unknown };
  if (typeof pattern !== "string" || pattern.trim().length === 0) return undefined;
  if (path !== undefined && (typeof path !== "string" || path.trim().length === 0)) {
    return undefined;
  }
  return path === undefined ? { pattern } : { pattern, path };
}

interface ParsedGrepArgs {
  readonly pattern: string;
  readonly path?: string;
  readonly include?: string;
}

function isValidIncludeGlob(include: string): boolean {
  if (include.trim().length === 0) return false;
  if (include.startsWith("!")) return false;
  let braceDepth = 0;
  for (const char of include) {
    if (char === "{") braceDepth += 1;
    else if (char === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (char === "," && braceDepth === 0) return false;
  }
  return true;
}

/**
 * Validate `grep` args identically to upstream `parseGrepArgs`.
 * Returns `undefined` for invalid shapes so `next()` runs upstream's exact `ToolArgsError`.
 */
export function tryParseGrepArgs(args: unknown): ParsedGrepArgs | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const { pattern, path, include } = args as {
    pattern?: unknown;
    path?: unknown;
    include?: unknown;
  };
  if (typeof pattern !== "string" || pattern.length === 0) return undefined;
  if (path !== undefined && (typeof path !== "string" || path.trim().length === 0)) {
    return undefined;
  }
  let normalizedInclude: string | undefined;
  if (include !== undefined) {
    if (typeof include !== "string") return undefined;
    if (include !== "") {
      if (!isValidIncludeGlob(include)) return undefined;
      normalizedInclude = include;
    }
  }
  return {
    pattern,
    ...(path !== undefined ? { path } : {}),
    ...(normalizedInclude !== undefined ? { include: normalizedInclude } : {}),
  };
}

async function resolveWorkdir(
  ctx: Context,
  exec: ToolDispatchExecutionLike,
): Promise<string> {
  if (exec.agent === undefined) return process.cwd();
  const workingDirectory = ctx.get("workingDirectory" as never) as
    | WorkingDirectoryLike
    | undefined;
  if (workingDirectory === undefined || typeof workingDirectory.ensure !== "function") {
    return process.cwd();
  }
  return workingDirectory.ensure(exec.agent, exec.signal);
}

function formatGlobResult(
  res: NativeGlobResult,
  input: ParsedGlobArgs,
  workdir: string,
  rawOutputMaxBytes: number,
  aborted: boolean,
): ToolExecutionResultLike {
  if (aborted || res.status === "aborted") {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "glob was aborted before completion (tool timeout or caller cancellation)",
    );
  }
  if (res.status === "invalid_pattern") {
    return searchErrorResult(
      "SEARCH_INVALID_PATTERN",
      `glob pattern rejected by ripgrep: ${res.errorMessage ?? input.pattern}`,
    );
  }
  if (res.status === "overflow") {
    return searchErrorResult(
      "SEARCH_RAW_OUTPUT_OVERFLOW",
      `glob produced ${res.rawBytes} bytes of raw output, over the ${rawOutputMaxBytes}-byte cap; narrow pattern, path, or include and retry`,
    );
  }
  if (res.status === "failed") {
    const detail = res.errorMessage ? `: ${res.errorMessage}` : "";
    return searchErrorResult("SEARCH_FAILED", `glob search failed (exit 2)${detail}`);
  }

  const root = input.path === undefined ? "." : toWorkdirRelative(input.path, workdir);
  return {
    isError: false,
    content: [],
    value: {
      root,
      paths: res.paths,
      ...(res.incomplete !== undefined && res.incomplete !== null
        ? { incomplete: res.incomplete }
        : {}),
    },
  };
}

function formatGrepResult(
  res: NativeGrepResult,
  input: ParsedGrepArgs,
  rawOutputMaxBytes: number,
  aborted: boolean,
): ToolExecutionResultLike {
  if (aborted || res.status === "aborted") {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "grep was aborted before completion (tool timeout or caller cancellation)",
    );
  }
  if (res.status === "invalid_pattern") {
    return searchErrorResult(
      "SEARCH_INVALID_PATTERN",
      `grep pattern rejected by ripgrep: ${res.errorMessage ?? input.pattern}`,
    );
  }
  if (res.status === "overflow") {
    return searchErrorResult(
      "SEARCH_RAW_OUTPUT_OVERFLOW",
      `grep produced ${res.rawBytes} bytes of raw output, over the ${rawOutputMaxBytes}-byte cap; narrow pattern, path, or include and retry`,
    );
  }
  if (res.status === "failed") {
    const detail = res.errorMessage ? `: ${res.errorMessage}` : "";
    return searchErrorResult("SEARCH_FAILED", `grep search failed (exit 2)${detail}`);
  }

  return {
    isError: false,
    content: [],
    value: {
      matches: res.matches,
      ...(res.incomplete !== undefined && res.incomplete !== null
        ? { incomplete: res.incomplete }
        : {}),
    },
  };
}

/**
 * Execute one `glob` call over `dsh-exec-agent` (`search.glob` RPC) without
 * spawning a subprocess inside the execution container.
 */
export async function executeExecGlob(
  ctx: Context,
  rustExec: RustExecServiceLike,
  exec: ToolDispatchExecutionLike,
  rawOutputMaxBytes: number,
  stderrMaxBytes: number,
  threads?: number,
): Promise<ToolExecutionResultLike | undefined> {
  const input = tryParseGlobArgs(exec.arguments);
  if (input === undefined) return undefined;

  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "glob was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  const workdir = await resolveWorkdir(ctx, exec);
  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "glob was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  try {
    const res = await rustExec.call<NativeGlobResult>(
      "search.glob",
      {
        workdir,
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        rawOutputMaxBytes,
        stderrMaxBytes,
        ...(threads !== undefined ? { threads } : {}),
      },
      exec.signal,
    );
    return formatGlobResult(res, input, workdir, rawOutputMaxBytes, exec.signal.aborted);
  } catch (err) {
    const code = readExecErrorCode(err);
    if (exec.signal.aborted || code === "ABORTED") {
      return searchErrorResult(
        "SEARCH_ABORTED",
        "glob was aborted before completion (tool timeout or caller cancellation)",
      );
    }
    if (code === "PROTOCOL_ERROR") return undefined;
    const detail = err instanceof Error ? `: ${err.message}` : "";
    return searchErrorResult("SEARCH_FAILED", `glob search failed${detail}`);
  }
}

/**
 * Execute one `grep` call over `dsh-exec-agent` (`search.grep` RPC) without
 * spawning a subprocess inside the execution container.
 */
export async function executeExecGrep(
  ctx: Context,
  rustExec: RustExecServiceLike,
  exec: ToolDispatchExecutionLike,
  rawOutputMaxBytes: number,
  stderrMaxBytes: number,
  threads?: number,
): Promise<ToolExecutionResultLike | undefined> {
  const input = tryParseGrepArgs(exec.arguments);
  if (input === undefined) return undefined;

  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "grep was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  const workdir = await resolveWorkdir(ctx, exec);
  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "grep was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  try {
    const res = await rustExec.call<NativeGrepResult>(
      "search.grep",
      {
        workdir,
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.include !== undefined ? { include: input.include } : {}),
        rawOutputMaxBytes,
        stderrMaxBytes,
        ...(threads !== undefined ? { threads } : {}),
      },
      exec.signal,
    );
    return formatGrepResult(res, input, rawOutputMaxBytes, exec.signal.aborted);
  } catch (err) {
    const code = readExecErrorCode(err);
    if (exec.signal.aborted || code === "ABORTED") {
      return searchErrorResult(
        "SEARCH_ABORTED",
        "grep was aborted before completion (tool timeout or caller cancellation)",
      );
    }
    if (code === "PROTOCOL_ERROR") return undefined;
    const detail = err instanceof Error ? `: ${err.message}` : "";
    return searchErrorResult("SEARCH_FAILED", `grep search failed${detail}`);
  }
}

/**
 * Execute one local `glob` call via Rust N-API, returning a `ToolExecutionResult`
 * ready for `ToolExecutionPipeline.normalizeDispatchResult`, or `undefined` to
 * delegate back to `next()`.
 */
export async function executeNativeGlob(
  ctx: Context,
  exec: ToolDispatchExecutionLike,
  rawOutputMaxBytes: number,
  stderrMaxBytes: number,
  threads?: number,
): Promise<ToolExecutionResultLike | undefined> {
  const input = tryParseGlobArgs(exec.arguments);
  if (input === undefined) return undefined;

  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "glob was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  const cancelToken = createNativeCancelToken();
  if (cancelToken === undefined) return undefined;

  const workdir = await resolveWorkdir(ctx, exec);
  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "glob was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  const onAbort = (): void => {
    cancelToken.cancel();
  };
  exec.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await nativeGlobAsync(
      {
        workdir,
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        rawOutputMaxBytes,
        stderrMaxBytes,
        ...(threads !== undefined ? { threads } : {}),
      },
      cancelToken,
    );
    if (res === undefined) return undefined;
    return formatGlobResult(res, input, workdir, rawOutputMaxBytes, exec.signal.aborted);
  } finally {
    exec.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Execute one local `grep` call via Rust N-API, returning a `ToolExecutionResult`
 * ready for `ToolExecutionPipeline.normalizeDispatchResult`, or `undefined` to
 * delegate back to `next()`.
 */
export async function executeNativeGrep(
  ctx: Context,
  exec: ToolDispatchExecutionLike,
  rawOutputMaxBytes: number,
  stderrMaxBytes: number,
  threads?: number,
): Promise<ToolExecutionResultLike | undefined> {
  const input = tryParseGrepArgs(exec.arguments);
  if (input === undefined) return undefined;

  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "grep was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  const cancelToken = createNativeCancelToken();
  if (cancelToken === undefined) return undefined;

  const workdir = await resolveWorkdir(ctx, exec);
  if (exec.signal.aborted) {
    return searchErrorResult(
      "SEARCH_ABORTED",
      "grep was aborted before completion (tool timeout or caller cancellation)",
    );
  }

  const onAbort = (): void => {
    cancelToken.cancel();
  };
  exec.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await nativeGrepAsync(
      {
        workdir,
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.include !== undefined ? { include: input.include } : {}),
        rawOutputMaxBytes,
        stderrMaxBytes,
        ...(threads !== undefined ? { threads } : {}),
      },
      cancelToken,
    );
    if (res === undefined) return undefined;
    return formatGrepResult(res, input, rawOutputMaxBytes, exec.signal.aborted);
  } finally {
    exec.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Mount global `tools/execute` interception for `glob` and `grep` across both
 * Host-plane and Preset-plane agents (including Direct and PTC calls).
 */
export function apply(ctx: Context, config: SearchToolsConfig = {}): void {
  if (config.enabled === false || isSearchToolsDisabledByEnv()) return;

  const rawOutputMaxBytes = config.rawOutputMaxBytes ?? DEFAULT_RAW_OUTPUT_MAX_BYTES;
  const stderrMaxBytes = config.stderrMaxBytes ?? DEFAULT_STDERR_MAX_BYTES;
  const threads = config.threads;
  const preferExecAgent = config.preferExecAgent;

  ctx.inject(["tools" as never], (branch: Context) => {
    const off = (
      branch as unknown as {
        on(
          event: "tools/execute",
          listener: (
            exec: ToolDispatchExecutionLike,
            next: () => Promise<ToolExecutionResultLike>,
          ) => Promise<ToolExecutionResultLike>,
        ): () => void;
      }
    ).on("tools/execute", async (exec, next) => {
      if (exec.name !== "glob" && exec.name !== "grep") return next();
      if (exec.host !== undefined) return next();

      const rustExec = resolveExecAgentForSearch(branch, preferExecAgent);
      if (rustExec !== undefined) {
        const handled =
          exec.name === "glob"
            ? await executeExecGlob(
                branch,
                rustExec,
                exec,
                rawOutputMaxBytes,
                stderrMaxBytes,
                threads,
              )
            : await executeExecGrep(
                branch,
                rustExec,
                exec,
                rawOutputMaxBytes,
                stderrMaxBytes,
                threads,
              );
        return handled ?? next();
      }

      if (!isNativeLoaded()) return next();

      const handled =
        exec.name === "glob"
          ? await executeNativeGlob(branch, exec, rawOutputMaxBytes, stderrMaxBytes, threads)
          : await executeNativeGrep(branch, exec, rawOutputMaxBytes, stderrMaxBytes, threads);
      return handled ?? next();
    });

    branch.effect(
      () => () => {
        off();
      },
      "dsh-rust-optimize: restore search-tools interception",
    );
  });
}

export default { name, apply };
