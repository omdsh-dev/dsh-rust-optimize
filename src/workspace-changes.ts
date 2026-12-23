/**
 * Zero-fork Rust N-API drop-in replacement for `@deepseek-ai/dsh-workspace-changes`.
 *
 * Summarizes the files each top-level turn changed from off-heap Rust Git
 * working-tree snapshots (`gix-index` + `gix-odb` + `ignore` + `similar`) taken
 * at turn start and turn end, plus whole-file content-addressed captures taken
 * around each file-tool edit for paths Git does not cover, and serves each
 * listed file's before-and-after comparison on demand through `ctx.workspaceChanges`.
 *
 * Outside a Git repository, directory discovery is a pure parent-stat walk with
 * zero subprocess forks, and the summary lists file-tool edits only.
 *
 * @module dsh-rust-optimize/workspace-changes
 */
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { FsTarget } from "@deepseek-ai/dsh-fs";
import type { Session, SessionEvent, SessionId } from "@deepseek-ai/dsh-session";
import type {
  WorkspaceChangedFile,
  WorkspaceChanges,
  WorkspaceChangesSummary,
  WorkspaceDiffHunk,
  WorkspaceFileDiff,
} from "@deepseek-ai/dsh-workspace-changes";
import z from "@deepseek-ai/schemastery";
import {
  isNativeLoaded,
  nativeCaptureFileSync,
  nativeCheckIgnoredPathsSync,
  nativeCompareTextSync,
  nativeDiffWorktreeSnapshotsAsync,
  nativeLocateGitWorkspace,
  nativeReadWorktreeDiffAsync,
  nativeReleaseWorkspaceSnapshot,
  nativeSnapshotWorktreeAsync,
  type NativeCapturedFile,
  type NativeWorkspaceRepoInfo,
} from "./native.ts";

export type {
  WorkspaceChangedFile,
  WorkspaceChanges,
  WorkspaceChangesSummary,
  WorkspaceDiffHunk,
  WorkspaceFileDiff,
};

/** Stable Loader identity matching `@deepseek-ai/dsh-workspace-changes`. */
export const name = "workspace-changes";

/** Only `fs` is required; native Rust eliminates `subprocess` Git forks. */
export const inject = ["fs"];

/** Snapshot, capture, and comparison bounds. Invalid values fail plugin load. */
export interface Config {
  /** Milliseconds one git command may run before the turn's record is abandoned. */
  timeoutMs: number;
  /** Bytes of git output retained per command; a larger diff listing abandons the record. */
  outputMaxBytes: number;
  /** Maximum files carried by one summary; `total` still reports the complete count. */
  maxFiles: number;
  /**
   * Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison.
   * A larger file gets no comparison; one captured around a file-tool edit is also listed without counts.
   */
  maxFileBytes: number;
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number;
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().default(3_000),
  outputMaxBytes: z.number().default(8 * 1024 * 1024),
  maxFiles: z.number().default(500),
  maxFileBytes: z.number().default(2 * 1024 * 1024),
  diffTimeoutMs: z.number().default(100),
});

interface WorkingDirectoryServiceLike {
  get?(session: Session): string | undefined;
}

interface TurnStoppingEventLike {
  readonly agent: { readonly session: Session };
  readonly turn: number;
}

interface ToolPreExecuteLike {
  readonly agent?: { readonly session?: Session };
  readonly host?: unknown;
}

/** Slash-separated form of a native relative path. */
function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/** Whether `path` is `root` or lies under it. */
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Symlink-resolved path. A path that does not exist yet is resolved through
 * its nearest existing ancestor so files created through symlinked directories
 * keep the same canonical spelling before and after creation.
 */
async function canonicalPath(path: string): Promise<string> {
  const missing: string[] = [];
  let head = path;
  while (true) {
    try {
      return join(await realpath(head), ...missing);
    } catch {
      const parent = dirname(head);
      if (parent === head || dirname(parent) === parent) return path;
      missing.unshift(basename(head));
      head = parent;
    }
  }
}

/** Canonical spellings of host temporary directories excluded outside the workspace. */
async function temporaryRoots(
  candidates: readonly string[] = ["/tmp", tmpdir()],
): Promise<string[]> {
  const roots = new Set<string>();
  for (const root of candidates) {
    roots.add(root);
    roots.add(await canonicalPath(root));
  }
  return [...roots];
}

function isTemporaryPath(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInside(root, path));
}

function displayPathOf(absolute: string, cwd: string, root: string, home: string): string {
  if (isInside(cwd, absolute) || isInside(root, absolute)) return toPosix(relative(cwd, absolute));
  if (home !== "" && isInside(home, absolute)) return `~/${toPosix(relative(home, absolute))}`;
  return toPosix(absolute);
}

function durablePathOf(absolute: string, cwd: string): string {
  return isInside(cwd, absolute) ? toPosix(relative(cwd, absolute)) : absolute;
}

function compareDisplay(a: { display: string }, b: { display: string }): number {
  return a.display < b.display ? -1 : a.display > b.display ? 1 : 0;
}

function sameCapture(a: NativeCapturedFile, b: NativeCapturedFile): boolean {
  if (a.kind === "absent" || b.kind === "absent") return a.kind === b.kind;
  return a.kind === "file" && b.kind === "file" && a.sha1Path === b.sha1Path;
}

/** The original directory of a summarized Session: a top-level Session with a recorded directory. */
function eligible(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header;
  return origin === "subagent" || (delegationDepth ?? 0) > 0 ? undefined : cwd;
}

interface Paths {
  readonly cwd: string;
  readonly home: string;
  readonly temporaryRoots: readonly string[];
}

interface Baseline {
  readonly repo: NativeWorkspaceRepoInfo;
  readonly excludeRel: string | undefined;
  readonly snapshotId: number;
}

type DiffSideKind = "absent" | "git_blob" | "capture" | "oversized";

type FileSources =
  | { readonly refusal: "binary" | "oversized" }
  | {
      readonly refusal?: undefined;
      readonly objectsDir: string;
      readonly beforeKind: DiffSideKind;
      readonly beforeRef: string | undefined;
      readonly afterKind: DiffSideKind;
      readonly afterRef: string | undefined;
    };

interface TurnRecord {
  readonly summary: WorkspaceChangesSummary;
  readonly sources: readonly FileSources[];
}

interface TurnState {
  readonly turn: number;
  readonly cwd: string;
  paths: Paths | undefined;
  baseline: Baseline | null | "failed";
  readonly captures: Map<string, NativeCapturedFile>;
  lastToolResultSeq: number;
  attemptedAfterSeq: number;
  recordedAfterSeq: number;
}

function freshState(turn: number, cwd: string): TurnState {
  return {
    turn,
    cwd,
    paths: undefined,
    baseline: null,
    captures: new Map(),
    lastToolResultSeq: -1,
    attemptedAfterSeq: -1,
    recordedAfterSeq: -1,
  };
}

interface Listed {
  readonly file: WorkspaceChangedFile;
  readonly sources: FileSources;
}

interface Counts {
  readonly added: number;
  readonly deleted: number;
  readonly binary: boolean;
  readonly oversized?: boolean;
}

function changedFile(
  { cwd, home }: Paths,
  root: string,
  absolute: string,
  counts: Counts,
): WorkspaceChangedFile {
  return {
    path: durablePathOf(absolute, cwd),
    display: displayPathOf(absolute, cwd, root, home),
    added: counts.added,
    deleted: counts.deleted,
    ...(counts.binary ? { binary: true as const } : {}),
    ...(counts.oversized === true ? { oversized: true as const } : {}),
  };
}

interface RecorderEnvironment {
  readonly tempRoot: string;
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly diffTimeoutMs: number;
  readonly warn: (message: string) => void;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason.length > 0 ? reason : "This operation was aborted");
}

/**
 * Per-Session turn recorder powered by zero-fork Rust N-API snapshots and captures.
 */
class NativeTurnRecorder {
  private chain: Promise<void> = Promise.resolve();
  private state = freshState(0, "");
  private host: Pick<Paths, "home" | "temporaryRoots"> | undefined;
  private readonly repositories = new Map<string, NativeWorkspaceRepoInfo>();
  private scratch: Promise<string> | undefined;
  private readonly records = new Map<number, TurnRecord>();
  private readonly snapshotIds = new Set<number>();
  private readonly lifetime = new AbortController();

  constructor(
    private readonly session: Session,
    private cwd: string,
    private readonly env: RecorderEnvironment,
  ) {}

  moveTo(cwd: string): void {
    this.cwd = cwd;
  }

  start(turn: number): void {
    const cwd = this.cwd;
    const prevState = this.state;
    const state = freshState(turn, cwd);
    this.state = state;
    void this.enqueue(async () => {
      // Release the prior turn's baseline snapshot now that all queued work for it has settled.
      if (prevState.baseline !== null && prevState.baseline !== "failed") {
        this.releaseSnapshot(prevState.baseline.snapshotId);
      }
      try {
        this.host ??= {
          home: await canonicalPath(homedir()),
          temporaryRoots: await temporaryRoots(),
        };
        state.paths = { cwd: await realpath(cwd), ...this.host };
        const repo = this.locate(state.paths.cwd);
        if (repo === null) return;
        const scratch = await canonicalPath(await this.scratchDir());
        const capturesDir = join(scratch, "captures");
        const excludeRel = isInside(repo.root, scratch)
          ? toPosix(relative(repo.root, scratch))
          : undefined;
        const snapshotId = await nativeSnapshotWorktreeAsync(
          repo.root,
          repo.gitDir,
          repo.objectsDir,
          capturesDir,
          excludeRel,
          this.env.maxFileBytes,
        );
        if (snapshotId === undefined) {
          state.baseline = "failed";
          return;
        }
        if (this.lifetime.signal.aborted) {
          nativeReleaseWorkspaceSnapshot(snapshotId);
          return;
        }
        this.snapshotIds.add(snapshotId);
        state.baseline = { repo, excludeRel, snapshotId };
      } catch (error: unknown) {
        state.baseline = "failed";
        throw error;
      }
    });
  }

  capture(path: string): void {
    const state = this.state;
    void this.enqueue(async () => {
      if (state.paths === undefined) return;
      const absolute = await canonicalPath(path);
      if (state.captures.has(absolute)) return;
      const capturesDir = join(await this.scratchDir(), "captures");
      const cap = nativeCaptureFileSync(absolute, capturesDir, this.env.maxFileBytes);
      if (cap !== null && cap !== undefined) {
        state.captures.set(absolute, cap);
      }
    });
  }

  observe(event: SessionEvent<"tool/result">): void {
    const state = this.state;
    if (event.data.turn === state.turn) state.lastToolResultSeq = event.seq;
  }

  stopping(turn: number): Promise<void> {
    const state = this.state;
    if (turn !== state.turn) return Promise.resolve();
    return this.enqueue(() => this.record(state));
  }

  end(turn: number): void {
    const state = this.state;
    if (turn !== state.turn || state.attemptedAfterSeq >= state.lastToolResultSeq) return;
    void this.enqueue(() => this.record(state));
  }

  settled(): Promise<void> {
    return this.chain;
  }

  summary(seq: number): WorkspaceChangesSummary | undefined {
    return this.records.get(seq)?.summary;
  }

  async diff(seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined> {
    const record = this.records.get(seq);
    const file = record?.summary.files[index];
    const sources = record?.sources[index];
    if (file === undefined || sources === undefined) return undefined;
    const { path, display } = file;
    if (sources.refusal !== undefined) return { kind: sources.refusal, path, display };
    if (this.lifetime.signal.aborted) return undefined;
    if (signal.aborted) throw abortError(signal);

    const combined = AbortSignal.any([signal, this.lifetime.signal]);
    let onAbort: (() => void) | undefined;
    try {
      const result = await new Promise<Awaited<ReturnType<typeof nativeReadWorktreeDiffAsync>>>(
        (resolvePromise, rejectPromise) => {
          onAbort = () => {
            if (this.lifetime.signal.aborted) {
              resolvePromise(undefined);
            } else {
              rejectPromise(abortError(signal));
            }
          };
          if (combined.aborted) {
            onAbort();
            return;
          }
          combined.addEventListener("abort", onAbort, { once: true });
          nativeReadWorktreeDiffAsync(
            sources.objectsDir,
            sources.beforeKind,
            sources.beforeRef,
            sources.afterKind,
            sources.afterRef,
            this.env.maxFileBytes,
            this.env.diffTimeoutMs,
          ).then(resolvePromise, rejectPromise);
        },
      );
      if (this.lifetime.signal.aborted) return undefined;
      if (signal.aborted) throw abortError(signal);
      if (result === undefined) return undefined;
      if (result.kind === "oversized") return { kind: "oversized", path, display };
      if (result.kind === "binary") return { kind: "binary", path, display };
      return {
        kind: "text",
        path,
        display,
        before: result.beforeExists,
        after: result.afterExists,
        hunks: result.hunks.map(
          ({ oldStart, oldLines, newStart, newLines, lines }: WorkspaceDiffHunk) => ({
            oldStart,
            oldLines,
            newStart,
            newLines,
            lines,
          }),
        ),
        coarse: result.coarse,
      };
    } catch (error: unknown) {
      if (this.lifetime.signal.aborted) return undefined;
      throw error;
    } finally {
      if (onAbort !== undefined) combined.removeEventListener("abort", onAbort);
    }
  }

  async dispose(): Promise<void> {
    this.lifetime.abort();
    this.records.clear();
    await this.chain;
    for (const id of this.snapshotIds) {
      nativeReleaseWorkspaceSnapshot(id);
    }
    this.snapshotIds.clear();
    if (this.scratch !== undefined) {
      const dir = await this.scratch.catch(() => undefined);
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  }

  private releaseSnapshot(id: number): void {
    if (this.snapshotIds.delete(id)) {
      nativeReleaseWorkspaceSnapshot(id);
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.lifetime.signal.aborted) return;
      try {
        await task();
      } catch (error: unknown) {
        this.warnUnlessDisposed(error);
      }
    });
    this.chain = run;
    return run;
  }

  private warnUnlessDisposed(error: unknown): void {
    if (!this.lifetime.signal.aborted) this.env.warn(`workspace-changes: ${String(error)}`);
  }

  private scratchDir(): Promise<string> {
    this.scratch ??= mkdtemp(join(this.env.tempRoot, "dsh-workspace-changes-"));
    return this.scratch;
  }

  private locate(cwd: string): NativeWorkspaceRepoInfo | null {
    const cached = this.repositories.get(cwd);
    if (cached !== undefined) return cached;
    const found = nativeLocateGitWorkspace(cwd);
    if (found === null || found === undefined) return null;
    this.repositories.set(cwd, found);
    return found;
  }

  private async record(state: TurnState): Promise<void> {
    const { paths, baseline } = state;
    if (paths === undefined || baseline === "failed" || state.lastToolResultSeq < 0) return;
    state.attemptedAfterSeq = state.lastToolResultSeq;

    const root = baseline?.repo.root ?? paths.cwd;
    const listed = new Map<string, Listed>();
    let snapshot: WorkspaceChangesSummary["snapshot"];
    let gitlinks = new Set<string>();

    if (baseline !== null) {
      const capturesDir = join(await this.scratchDir(), "captures");
      const afterId = await nativeSnapshotWorktreeAsync(
        baseline.repo.root,
        baseline.repo.gitDir,
        baseline.repo.objectsDir,
        capturesDir,
        baseline.excludeRel,
        this.env.maxFileBytes,
      );
      if (afterId === undefined) return;
      this.snapshotIds.add(afterId);
      try {
        const diffRes = await nativeDiffWorktreeSnapshotsAsync(
          baseline.snapshotId,
          afterId,
          baseline.repo.objectsDir,
          this.env.maxFileBytes,
          this.env.diffTimeoutMs,
        );
        if (diffRes === undefined) return;
        snapshot = { before: diffRes.beforeHash, after: diffRes.afterHash };
        gitlinks = new Set(diffRes.gitlinks);
        for (const entry of diffRes.entries) {
          const absolute = resolve(root, entry.relPath);
          const sources: FileSources = entry.oversized
            ? { refusal: "oversized" }
            : entry.binary
              ? { refusal: "binary" }
              : {
                  objectsDir: baseline.repo.objectsDir,
                  beforeKind: entry.beforeKind,
                  beforeRef: entry.beforeRef ?? undefined,
                  afterKind: entry.afterKind,
                  afterRef: entry.afterRef ?? undefined,
                };
          listed.set(absolute, {
            file: changedFile(paths, root, absolute, {
              added: entry.added,
              deleted: entry.deleted,
              binary: entry.binary,
              oversized: entry.oversized,
            }),
            sources,
          });
        }
      } finally {
        this.releaseSnapshot(afterId);
      }
    }

    // Captured paths the snapshots do not cover are compared from their copies.
    const captured = [...state.captures.keys()].filter((absolute) => !listed.has(absolute));
    const workTreePath = (absolute: string): string => toPosix(relative(root, absolute));
    let inWorkspace = captured.filter((absolute) => isInside(root, absolute));
    if (baseline !== null && inWorkspace.length > 0 && gitlinks.size > 0) {
      inWorkspace = inWorkspace.filter(
        (absolute) => ![...gitlinks].some((link) => isInside(resolve(root, link), absolute)),
      );
    }
    const uncoveredInWorkspace =
      baseline === null
        ? new Set(inWorkspace.map(workTreePath))
        : new Set(
            nativeCheckIgnoredPathsSync(
              baseline.repo.root,
              baseline.repo.gitDir,
              inWorkspace.map(workTreePath),
            ) ?? [],
          );

    for (const absolute of captured) {
      const uncovered = isInside(root, absolute)
        ? uncoveredInWorkspace.has(workTreePath(absolute))
        : !isTemporaryPath(absolute, paths.temporaryRoots);
      if (!uncovered) continue;
      const before = state.captures.get(absolute);
      if (before === undefined) continue;
      const capturesDir = join(await this.scratchDir(), "captures");
      const after = nativeCaptureFileSync(absolute, capturesDir, this.env.maxFileBytes);
      if (after === null || after === undefined || sameCapture(before, after)) continue;
      listed.set(absolute, await this.compared(paths, root, absolute, before, after));
    }

    if (this.lifetime.signal.aborted) return;
    const sorted = [...listed.values()].sort((a, b) => compareDisplay(a.file, b.file));
    if (sorted.length === 0 && state.recordedAfterSeq < 0) return;

    const event = this.session.append("workspace/changes", { turn: state.turn });
    const kept = sorted.slice(0, this.env.maxFiles);
    this.records.set(event.seq, {
      summary: {
        turn: state.turn,
        cwd: state.cwd,
        files: kept.map((entry) => entry.file),
        total: sorted.length,
        added: sorted.reduce((sum, entry) => sum + entry.file.added, 0),
        deleted: sorted.reduce((sum, entry) => sum + entry.file.deleted, 0),
        ...(snapshot === undefined ? {} : { snapshot }),
      },
      sources: kept.map((entry) => entry.sources),
    });
    state.recordedAfterSeq = event.seq;
  }

  private async compared(
    paths: Paths,
    root: string,
    absolute: string,
    before: NativeCapturedFile,
    after: NativeCapturedFile,
  ): Promise<Listed> {
    const list = (counts: Counts, sources: FileSources): Listed => ({
      file: changedFile(paths, root, absolute, counts),
      sources,
    });
    if (before.kind === "oversized" || after.kind === "oversized") {
      return list({ added: 0, deleted: 0, binary: false, oversized: true }, { refusal: "oversized" });
    }
    if ((before.kind === "file" && before.binary) || (after.kind === "file" && after.binary)) {
      return list({ added: 0, deleted: 0, binary: true }, { refusal: "binary" });
    }
    const readSide = async (side: NativeCapturedFile): Promise<string | null> =>
      side.kind === "file" && side.sha1Path != null ? readFile(side.sha1Path, "utf8") : null;
    const [beforeText, afterText] = await Promise.all([readSide(before), readSide(after)]);
    const cmp = nativeCompareTextSync(beforeText, afterText, this.env.diffTimeoutMs);
    const added = cmp?.added ?? 0;
    const deleted = cmp?.deleted ?? 0;
    return list(
      { added, deleted, binary: false },
      {
        objectsDir: "",
        beforeKind: before.kind === "file" ? "capture" : "absent",
        beforeRef: before.sha1Path ?? undefined,
        afterKind: after.kind === "file" ? "capture" : "absent",
        afterRef: after.sha1Path ?? undefined,
      },
    );
  }
}

function tryDelegateUpstream(ctx: Context, config: Config): boolean {
  if (ctx.get("subprocess" as never) === undefined) return false;
  try {
    const req = createRequire(import.meta.url);
    const upstream = req("@deepseek-ai/dsh-workspace-changes") as {
      apply?: (c: Context, cfg: Config) => void;
    };
    if (typeof upstream.apply === "function") {
      upstream.apply(ctx, config);
      return true;
    }
  } catch {
    // Optional peer dependency not installed or not synchronously requireable.
  }
  return false;
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with `fs`.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of [
    ["timeoutMs", config.timeoutMs],
    ["outputMaxBytes", config.outputMaxBytes],
    ["maxFiles", config.maxFiles],
    ["maxFileBytes", config.maxFileBytes],
    ["diffTimeoutMs", config.diffTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`workspace-changes requires a positive integer ${field}`);
    }
  }

  if (!isNativeLoaded()) {
    if (tryDelegateUpstream(ctx, config)) return;
    ctx.logger.info(
      "workspace-changes: native addon unavailable; workspaceChanges service running in no-op mode",
    );
    const noopService: WorkspaceChanges = {
      summary: () => undefined,
      diff: () => Promise.resolve(undefined),
    };
    ctx.provide("workspaceChanges", noopService);
    return;
  }

  const recorders = new Map<Session, NativeTurnRecorder>();
  const mutations = new WeakMap<object, NativeTurnRecorder>();
  const byId = new Map<SessionId, NativeTurnRecorder>();

  const forget = (session: Session): Promise<void> => {
    const recorder = recorders.get(session);
    recorders.delete(session);
    byId.delete(session.id);
    return recorder?.dispose() ?? Promise.resolve();
  };

  ctx.effect(() => async () => {
    await Promise.all([...recorders.keys()].map(forget));
  });

  const service: WorkspaceChanges = {
    summary: (sessionId, seq) => byId.get(sessionId)?.summary(seq),
    diff: (sessionId, seq, index, signal) =>
      byId.get(sessionId)?.diff(seq, index, signal) ?? Promise.resolve(undefined),
  };
  ctx.provide("workspaceChanges", service);

  const recorderFor = (session: Session, original: string): NativeTurnRecorder => {
    let recorder = recorders.get(session);
    if (recorder === undefined) {
      const wdService = ctx.get("workingDirectory" as never) as
        | WorkingDirectoryServiceLike
        | undefined;
      const initialCwd = wdService?.get?.(session) ?? original;
      recorder = new NativeTurnRecorder(session, initialCwd, {
        tempRoot: tmpdir(),
        maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes,
        diffTimeoutMs: config.diffTimeoutMs,
        warn: (message) => {
          ctx.logger.warn(message);
        },
      });
      recorders.set(session, recorder);
      byId.set(session.id, recorder);
    }
    return recorder;
  };

  ctx.on("session/event", (session, event) => {
    const eventType = event.type as string;
    if (eventType === "turn/start") {
      const original = eligible(session);
      if (original !== undefined) {
        recorderFor(session, original).start((event.data as { readonly turn: number }).turn);
      }
      return;
    }
    if (eventType === "workspace-root/change") {
      const data = event.data as { readonly cwd: string };
      recorders.get(session)?.moveTo(data.cwd);
    } else if (eventType === "tool/result") {
      recorders.get(session)?.observe(event as SessionEvent<"tool/result">);
    } else if (eventType === "turn/end") {
      recorders.get(session)?.end((event.data as { readonly turn: number }).turn);
    }
  });

  ctx.on("session/disposed", (session) => {
    void forget(session);
  });

  ctx.on("agent/turn-stopping" as never, async ({ agent, turn }: TurnStoppingEventLike) => {
    await recorders.get(agent.session)?.stopping(turn);
  });

  const capture = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const recorder = actor === undefined ? undefined : mutations.get(actor);
    if (recorder === undefined) return;
    recorder.capture(ctx.fs.processPath(target));
    await recorder.settled();
  };

  ctx.on(
    "fs/write-intent",
    async (target, actor, next) => {
      const intent = await next();
      await capture(target, actor);
      return intent;
    },
    { prepend: true },
  );

  ctx.on(
    "fs/edit-intent",
    async (target, actor, next) => {
      const intent = await next();
      await capture(target, actor);
      return intent;
    },
    { prepend: true },
  );

  ctx.on(
    "fs/delete-intent",
    async (target, actor, next) => {
      const intent = await next();
      await capture(target, actor);
      return intent;
    },
    { prepend: true },
  );

  ctx.on("tools/pre-execute" as never, async (exec: ToolPreExecuteLike, next: () => unknown) => {
    const session = exec.agent?.session;
    // A call bound to a non-local host mutates that host's files, not the Session directory.
    const recorder =
      session === undefined || exec.host !== undefined ? undefined : recorders.get(session);
    if (recorder !== undefined) {
      mutations.set(exec, recorder);
      await recorder.settled();
    }
    return next();
  });
}

export default { name, inject, Config, apply };
