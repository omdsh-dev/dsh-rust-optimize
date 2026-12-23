import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { Session, SessionEvent, SessionId } from "@deepseek-ai/dsh-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isNativeLoaded } from "../src/native.ts";
import * as WorkspaceChanges from "../src/workspace-changes.ts";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups.length = 0;
  vi.restoreAllMocks();
});

const signal = new AbortController().signal;

async function scratchDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

async function createRepo(): Promise<string> {
  const cwd = await scratchDir("dsh-ropt-wc-repo-");
  git(cwd, "init", "-q", "-b", "main");
  await writeFile(join(cwd, "a.txt"), "l1\nl2\nl3\n");
  await writeFile(join(cwd, "b.txt"), "x\n");
  await writeFile(join(cwd, "same.txt"), "same\n");
  await writeFile(join(cwd, ".gitignore"), ".env*\nignored_dir/\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "init");
  return cwd;
}

interface MockSession {
  readonly id: SessionId;
  readonly header: {
    readonly cwd?: string;
    readonly origin?: string;
    readonly delegationDepth?: number;
  };
  append(type: string, data: unknown): { readonly seq: number; readonly type: string; readonly data: unknown };
  snapshotEvents(): ReadonlyArray<{ readonly seq: number; readonly type: string; readonly data: unknown }>;
}

function createMockSession(
  ctx: Context,
  id: string,
  header: { readonly cwd?: string; readonly origin?: string; readonly delegationDepth?: number },
): Session {
  const events: Array<{ readonly seq: number; readonly type: string; readonly data: unknown }> = [];
  let seq = 0;
  const session: MockSession = {
    id: brandString<SessionId>(id),
    header,
    append(type: string, data: unknown) {
      const event = { seq, type, data };
      seq += 1;
      events.push(event);
      ctx.emit("session/event", session as unknown as Session, event as unknown as SessionEvent);
      return event;
    },
    snapshotEvents() {
      return [...events];
    },
  };
  return session as unknown as Session;
}

interface BootOptions {
  readonly config?: Partial<WorkspaceChanges.Config>;
}

async function boot({ config = {} }: BootOptions = {}) {
  const ctx = new Context();
  cleanups.push(() => ctx.fiber.dispose());
  ctx.provide("fs" as never, {
    processPath: (target: { readonly path: string }) => target.path,
  });
  const fiber = await ctx.plugin(WorkspaceChanges, config as WorkspaceChanges.Config);
  return { ctx, fiber };
}

function startTurn(session: Session, turn: number): void {
  session.append("turn/start", { turn });
}

function endTurn(session: Session, turn: number, reason = "completed"): void {
  session.append("turn/end", { turn, reason } as never);
}

function toolResult(session: Session, turn: number, name: string): void {
  session.append(
    "tool/result",
    { turn, step: 1, callId: `c-${turn}-${name}`, name, isError: false } as never,
    {} as never,
  );
}

/** Wait until the recorder's internal promise chain settles via `tools/pre-execute`. */
async function settle(ctx: Context, session: Session): Promise<void> {
  await ctx.waterfall(
    "tools/pre-execute" as never,
    { agent: { session }, name: "noop", arguments: {} } as never,
    () => Promise.resolve(undefined as never),
  );
}

async function mutate(
  ctx: Context,
  session: Session,
  cwd: string,
  turn: number,
  intentEvent: "fs/write-intent" | "fs/edit-intent" | "fs/delete-intent",
  relOrAbsPath: string,
  writeFn: () => Promise<unknown>,
): Promise<void> {
  const actor = { agent: { session }, name: intentEvent, arguments: {} };
  await ctx.waterfall("tools/pre-execute" as never, actor as never, () =>
    Promise.resolve(undefined as never),
  );
  const absPath = resolve(cwd, relOrAbsPath);
  await ctx.waterfall(intentEvent as never, { path: absPath } as never, actor as never, () => undefined);
  await writeFn();
  toolResult(session, turn, intentEvent);
}

function summariesOf(ctx: Context, session: Session): WorkspaceChanges.WorkspaceChangesSummary[] {
  return session
    .snapshotEvents()
    .filter((event) => event.type === "workspace/changes")
    .map((event) => ctx.workspaceChanges.summary(session.id, event.seq))
    .filter((summary): summary is WorkspaceChanges.WorkspaceChangesSummary => summary !== undefined);
}

function latestSeq(session: Session): number {
  const event = session
    .snapshotEvents()
    .filter((e) => e.type === "workspace/changes")
    .at(-1);
  if (event === undefined) throw new Error("no workspace/changes event recorded");
  return event.seq;
}

describe("dsh-rust-optimize/workspace-changes parity", () => {
  it("validates positive-integer Config fields at load time", async () => {
    const ctx = new Context();
    cleanups.push(() => ctx.fiber.dispose());
    ctx.provide("fs" as never, {
      processPath: (target: { readonly path: string }) => target.path,
    });

    for (const [field, badValue] of [
      ["timeoutMs", 0],
      ["outputMaxBytes", -1],
      ["maxFiles", 0],
      ["maxFileBytes", 1.5],
      ["diffTimeoutMs", Number.NaN],
    ] as const) {
      await expect(
        ctx.plugin(WorkspaceChanges, { [field]: badValue } as unknown as WorkspaceChanges.Config),
      ).rejects.toThrow(`workspace-changes requires a positive integer ${field}`);
    }
  });

  it("records git repo changes, excludes prior uncommitted edits, respects gitignore + file-tool ignored edits, excludes gitlinks, and renders hunks after later overwrites", async () => {
    if (!isNativeLoaded()) return;

    const cwd = await createRepo();
    await writeFile(join(cwd, "long.txt"), `${"0123456789".repeat(10)}\n`);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "long");

    // Nested git repo (gitlink)
    const sub = join(cwd, "sub");
    await mkdir(sub);
    git(sub, "init", "-q", "-b", "main");
    await writeFile(join(sub, "inner.txt"), "inner\n");
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "inner");
    git(cwd, "add", "sub");
    git(cwd, "commit", "-q", "-m", "gitlink");

    // Prior uncommitted user work before turn 1
    await writeFile(join(cwd, "b.txt"), "x user\n");
    await writeFile(join(cwd, "prior-untracked.txt"), "user untracked\n");

    const objectsBefore = Number(git(cwd, "count-objects").split(" ")[0]);
    const { ctx } = await boot({ config: { maxFileBytes: 64 } });
    const session = createMockSession(ctx, "git-parity", { cwd });

    startTurn(session, 1);
    await settle(ctx, session);

    // File-tool edit on tracked file
    await mutate(ctx, session, cwd, 1, "fs/edit-intent", "a.txt", () =>
      writeFile(join(cwd, "a.txt"), "l1\nl2 model\nl3\nl4\n"),
    );
    // Direct / bash writes (untracked, deleted, renamed, binary, oversized)
    await writeFile(join(cwd, "new.txt"), "n1\nn2\n");
    await rm(join(cwd, "b.txt"));
    await rename(join(cwd, "same.txt"), join(cwd, "moved.txt"));
    await writeFile(join(cwd, "bin.dat"), Uint8Array.of(0, 1, 2, 255));
    await writeFile(join(cwd, "long.txt"), `${"0123456789".repeat(10)}\nmore\n`);
    // Ignored file written ONLY by shell stays out
    await mkdir(join(cwd, "ignored_dir"), { recursive: true });
    await writeFile(join(cwd, "ignored_dir", "shell-ignored.txt"), "secret\n");
    toolResult(session, 1, "bash");
    // Ignored file mutated via file tool IS tracked (multiple edits count once)
    await mutate(ctx, session, cwd, 1, "fs/write-intent", ".env", () =>
      writeFile(join(cwd, ".env"), "A=1\n"),
    );
    await mutate(ctx, session, cwd, 1, "fs/edit-intent", ".env", () =>
      writeFile(join(cwd, ".env"), "A=1\nB=2\n"),
    );
    // Nested git repo edit via file tool MUST stay out
    await mutate(ctx, session, cwd, 1, "fs/edit-intent", "sub/inner.txt", () =>
      writeFile(join(sub, "inner.txt"), "inner\nedited\n"),
    );

    endTurn(session, 1);
    await settle(ctx, session);

    const turn1Seq = latestSeq(session);
    const [summary1] = summariesOf(ctx, session);
    expect(summary1).toBeDefined();
    expect(summary1!.turn).toBe(1);
    expect(summary1!.cwd).toBe(cwd);
    expect(summary1!.snapshot?.before).toMatch(/^[0-9a-f]{40}$/);
    expect(summary1!.snapshot?.after).toMatch(/^[0-9a-f]{40}$/);
    expect(summary1!.files.map((f) => f.display)).toEqual([
      ".env",
      "a.txt",
      "b.txt",
      "bin.dat",
      "long.txt",
      "moved.txt",
      "new.txt",
    ]);
    expect(summary1!.files[0]).toEqual({ path: ".env", display: ".env", added: 2, deleted: 0 });
    expect(summary1!.files[1]).toEqual({ path: "a.txt", display: "a.txt", added: 2, deleted: 1 });
    expect(summary1!.files[3]).toEqual({ path: "bin.dat", display: "bin.dat", added: 0, deleted: 0, binary: true });
    expect(summary1!.files[4]).toEqual({ path: "long.txt", display: "long.txt", added: 1, deleted: 0 });

    // No loose objects added to the repository's own `.git/objects`
    expect(Number(git(cwd, "count-objects").split(" ")[0])).toBe(objectsBefore);

    // Turn 2 overwrites a.txt & .env — Turn 1's diff() must STILL render Turn 1's exact hunks!
    startTurn(session, 2);
    await settle(ctx, session);
    await mutate(ctx, session, cwd, 2, "fs/write-intent", "a.txt", () =>
      writeFile(join(cwd, "a.txt"), "completely replaced in turn 2\n"),
    );
    await mutate(ctx, session, cwd, 2, "fs/write-intent", ".env", () =>
      writeFile(join(cwd, ".env"), "OVERWRITTEN=9\n"),
    );
    endTurn(session, 2);
    await settle(ctx, session);

    const diff1 = (idx: number) => ctx.workspaceChanges.diff(session.id, turn1Seq, idx, signal);
    expect(await diff1(0)).toEqual({
      kind: "text",
      path: ".env",
      display: ".env",
      before: false,
      after: true,
      coarse: false,
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ["+A=1", "+B=2"] }],
    });
    expect(await diff1(1)).toEqual({
      kind: "text",
      path: "a.txt",
      display: "a.txt",
      before: true,
      after: true,
      coarse: false,
      hunks: [
        {
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 4,
          lines: [" l1", "-l2", "+l2 model", " l3", "+l4"],
        },
      ],
    });
    expect(await diff1(2)).toMatchObject({
      kind: "text",
      path: "b.txt",
      before: true,
      after: false,
      hunks: [{ lines: ["-x user"] }],
    });
    expect(await diff1(3)).toEqual({ kind: "binary", path: "bin.dat", display: "bin.dat" });
    expect(await diff1(4)).toEqual({ kind: "oversized", path: "long.txt", display: "long.txt" });
    expect(await diff1(5)).toEqual({
      kind: "text",
      path: "moved.txt",
      display: "moved.txt",
      before: true,
      after: true,
      coarse: false,
      hunks: [],
    });
    expect(await diff1(6)).toMatchObject({
      kind: "text",
      path: "new.txt",
      before: false,
      after: true,
      hunks: [{ lines: ["+n1", "+n2"] }],
    });
    expect(await diff1(7)).toBeUndefined();
  });

  it("uses zero-fork capture-only mode in non-git directories and excludes /tmp scratch files", async () => {
    if (!isNativeLoaded()) return;

    const cwd = await scratchDir("dsh-ropt-wc-plain-");
    await writeFile(join(cwd, "existing.txt"), "before\n");
    await writeFile(join(cwd, "shell.txt"), "shell\n");
    const outside = await mkdtemp(join(homedir(), ".dsh-ropt-wc-outside-"));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));

    const { ctx } = await boot();
    const session = createMockSession(ctx, "plain", { cwd });

    startTurn(session, 1);
    await settle(ctx, session);

    await mutate(ctx, session, cwd, 1, "fs/write-intent", "existing.txt", () =>
      writeFile(join(cwd, "existing.txt"), "after\nmore\n"),
    );
    await mutate(ctx, session, cwd, 1, "fs/edit-intent", "existing.txt", () =>
      writeFile(join(cwd, "existing.txt"), "after\nmore\nagain\n"),
    );
    // Pure shell write stays out in non-git directory
    await writeFile(join(cwd, "shell.txt"), "shell edited\n");
    toolResult(session, 1, "bash");
    // Temp file outside cwd stays out
    const scratchTmp = join(tmpdir(), `dsh-ropt-scratch-${process.pid}.txt`);
    cleanups.push(() => rm(scratchTmp, { force: true }));
    await mutate(ctx, session, cwd, 1, "fs/write-intent", scratchTmp, () =>
      writeFile(scratchTmp, "scratch\n"),
    );
    // Non-temp file under homedir outside cwd IS tracked with ~/ display
    const outsideFile = join(outside, "note.txt");
    await mutate(ctx, session, cwd, 1, "fs/write-intent", outsideFile, () =>
      writeFile(outsideFile, "one\ntwo\n"),
    );

    endTurn(session, 1);
    await settle(ctx, session);

    expect(summariesOf(ctx, session)).toEqual([
      {
        turn: 1,
        cwd,
        total: 2,
        added: 5,
        deleted: 1,
        files: [
          { path: "existing.txt", display: "existing.txt", added: 3, deleted: 1 },
          {
            path: join(await realpath(outside), "note.txt"),
            display: `~/${outside.slice(homedir().length + 1)}/note.txt`,
            added: 2,
            deleted: 0,
          },
        ],
      },
    ]);
    await expect(stat(join(cwd, ".git"))).rejects.toThrow();
  });

  it("does NOT capture when an fs/write-intent policy rejects", async () => {
    if (!isNativeLoaded()) return;

    const cwd = await scratchDir("dsh-ropt-wc-reject-");
    const { ctx } = await boot();

    // Downstream policy rejects writes to blocked.txt
    ctx.on("fs/write-intent", async (target, _actor, next) => {
      if ((target as unknown as { path: string }).path.endsWith("blocked.txt")) {
        throw new Error("policy denied");
      }
      return next();
    });

    const session = createMockSession(ctx, "reject", { cwd });
    startTurn(session, 1);
    await settle(ctx, session);

    const actor = { agent: { session }, name: "write", arguments: {} };
    await ctx.waterfall("tools/pre-execute" as never, actor as never, () =>
      Promise.resolve(undefined as never),
    );
    await expect(
      ctx.waterfall(
        "fs/write-intent" as never,
        { path: join(cwd, "blocked.txt") } as never,
        actor as never,
        () => undefined,
      ),
    ).rejects.toThrow("policy denied");

    // Even if blocked.txt is later written externally, it was never captured in non-git mode.
    await writeFile(join(cwd, "blocked.txt"), "sneaky\n");
    toolResult(session, 1, "write");
    endTurn(session, 1);
    await settle(ctx, session);

    expect(summariesOf(ctx, session)).toEqual([]);
  });

  it("deduplicates agent/turn-stopping and turn/end, and re-records when a late tool settles", async () => {
    if (!isNativeLoaded()) return;

    const cwd = await createRepo();
    const { ctx } = await boot();
    const session = createMockSession(ctx, "stopping", { cwd });
    const agent = { session };

    // Turn 1: stopping records, turn/end with no later tool does NOT duplicate
    startTurn(session, 1);
    await settle(ctx, session);
    await writeFile(join(cwd, "one.txt"), "1\n");
    toolResult(session, 1, "bash");
    await ctx.serial("agent/turn-stopping" as never, { agent, turn: 1, signal } as never);
    endTurn(session, 1);
    await settle(ctx, session);
    expect(summariesOf(ctx, session)).toHaveLength(1);
    expect(summariesOf(ctx, session)[0]).toMatchObject({ turn: 1, total: 1 });

    // Turn 2: stopping records, then late tool deletes the file, turn/end re-records empty summary
    startTurn(session, 2);
    await settle(ctx, session);
    await writeFile(join(cwd, "two.txt"), "2\n");
    toolResult(session, 2, "bash");
    await ctx.serial("agent/turn-stopping" as never, { agent, turn: 2, signal } as never);
    await rm(join(cwd, "two.txt"));
    toolResult(session, 2, "bash");
    endTurn(session, 2);
    await settle(ctx, session);
    const turn2 = summariesOf(ctx, session).filter((s) => s.turn === 2);
    expect(turn2.map((s) => s.files.map((f) => f.path))).toEqual([["two.txt"], []]);
    expect(turn2[1]).toMatchObject({ total: 0, added: 0, deleted: 0 });
  });

  it("caps listed files at maxFiles while keeping full total/added/deleted counts", async () => {
    if (!isNativeLoaded()) return;

    const cwd = await createRepo();
    const { ctx } = await boot({ config: { maxFiles: 2 } });
    const session = createMockSession(ctx, "capped", { cwd });

    startTurn(session, 1);
    await settle(ctx, session);
    await writeFile(join(cwd, "c.txt"), "c1\nc2\n");
    await writeFile(join(cwd, "d.txt"), "d1\n");
    await writeFile(join(cwd, "e.txt"), "e1\ne2\ne3\n");
    toolResult(session, 1, "bash");
    endTurn(session, 1);
    await settle(ctx, session);

    const [summary] = summariesOf(ctx, session);
    expect(summary).toMatchObject({ total: 3, added: 6, deleted: 0 });
    expect(summary!.files.map((f) => f.display)).toEqual(["c.txt", "d.txt"]);
    expect(await ctx.workspaceChanges.diff(session.id, latestSeq(session), 2, signal)).toBeUndefined();
  });

  it("cleans up scratch directory and memory on session disposal and handles abort vs disposal in diff()", async () => {
    if (!isNativeLoaded()) return;

    const cwd = await scratchDir("dsh-ropt-wc-dispose-");
    const tempRoot = await scratchDir("dsh-ropt-wc-tmproot-");
    const prevTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    for (const k of ["TMPDIR", "TMP", "TEMP"] as const) process.env[k] = tempRoot;
    cleanups.push(async () => {
      for (const k of ["TMPDIR", "TMP", "TEMP"] as const) {
        if (prevTmp[k] === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = prevTmp[k];
      }
    });

    const recorderDirs = async () =>
      (await readdir(tempRoot)).filter((n) => n.startsWith("dsh-workspace-changes-"));

    const { ctx } = await boot();
    const session = createMockSession(ctx, "dispose-check", { cwd });

    startTurn(session, 1);
    await settle(ctx, session);
    await mutate(ctx, session, cwd, 1, "fs/write-intent", "hello.txt", () =>
      writeFile(join(cwd, "hello.txt"), "hi\n"),
    );
    endTurn(session, 1);
    await settle(ctx, session);

    const seq = latestSeq(session);
    expect(ctx.workspaceChanges.summary(session.id, seq)).toBeDefined();
    expect((await recorderDirs()).length).toBe(1);

    // Caller abort rejects while session is live
    await expect(
      ctx.workspaceChanges.diff(session.id, seq, 0, AbortSignal.abort()),
    ).rejects.toThrow(/aborted/i);

    // Pending diff under disposal resolves to undefined and scratch dir is removed
    const pending = ctx.workspaceChanges.diff(session.id, seq, 0, signal);
    ctx.emit("session/disposed", session);
    expect(await pending).toBeUndefined();
    expect(ctx.workspaceChanges.summary(session.id, seq)).toBeUndefined();
    expect(await ctx.workspaceChanges.diff(session.id, seq, 0, signal)).toBeUndefined();
    await vi.waitFor(async () => {
      expect(await recorderDirs()).toEqual([]);
    });
  });

  it("behaves gracefully under DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1 without subprocess", async () => {
    const prev = process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;
    process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = "1";
    cleanups.push(async () => {
      if (prev === undefined) Reflect.deleteProperty(process.env, "DSH_RUST_OPTIMIZE_DISABLE_NATIVE");
      else process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = prev;
    });

    const { ctx } = await boot();
    const session = createMockSession(ctx, "disabled-native", { cwd: tmpdir() });
    startTurn(session, 1);
    endTurn(session, 1);

    expect(ctx.workspaceChanges.summary(session.id, 0)).toBeUndefined();
    expect(await ctx.workspaceChanges.diff(session.id, 0, 0, signal)).toBeUndefined();
  });
});
