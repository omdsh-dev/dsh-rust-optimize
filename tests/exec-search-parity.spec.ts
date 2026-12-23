import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Context } from "@deepseek-ai/cordis";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { afterEach, describe, expect, it } from "vitest";
import RustExecClientService, {
  RustExecClient,
  resolveDefaultAgentBin,
} from "../src/exec-client.ts";
import RemoteRustFileSystem from "../src/exec-fs.ts";
import {
  DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
  ExecWorkspaceFileSearch,
  apply as applyFileReferenceOptimize,
  type FileReferenceCandidate,
} from "../src/file-reference.ts";
import {
  apply as applySearchTools,
  executeExecGlob,
  executeExecGrep,
} from "../src/search-tools.ts";
import {
  apply as applyWorkspaceFilesOptimize,
  executeExecWorkspaceSearch,
  type WorkspaceFileSearchRequestLike,
} from "../src/workspace-files.ts";

const agentAvailable = process.platform === "linux" && existsSync(resolveDefaultAgentBin());
const describeIfAgent = agentAvailable ? describe : describe.skip;

const OUTER_DISABLE_NATIVE = process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function restoreEnv(): void {
  if (OUTER_DISABLE_NATIVE === undefined) delete process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;
  else process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = OUTER_DISABLE_NATIVE;
}

afterEach(async () => {
  restoreEnv();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => {});
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createAutoSpawnClient(): Promise<RustExecClient> {
  const client = new RustExecClient({ autoSpawn: true });
  await client.connect();
  cleanups.push(async () => {
    await client.close();
  });
  return client;
}

async function spawnTcpAgent(): Promise<{ endpoint: string; token: string }> {
  const bin = resolveDefaultAgentBin();
  const token = "exec-search-test-token";
  const proc = spawn(bin, ["--tcp", "127.0.0.1:0", "--token", token], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(async () => {
    proc.kill("SIGKILL");
  });

  const endpoint = await new Promise<string>((res, rej) => {
    const rl = createInterface({ input: proc.stdout! });
    rl.on("line", (line) => {
      if (line.startsWith("READY ")) res(line.slice("READY ".length).trim());
    });
    proc.once("exit", () => rej(new Error("dsh-exec-agent exited early")));
  });
  return { endpoint, token };
}

describeIfAgent("dsh-exec-agent 0-fork search RPCs and plugin routing parity", () => {
  it("handles search.glob and search.grep directly over dsh-exec-agent with full parity", async () => {
    const root = await makeTempDir("dsh-exec-search-gg-");
    await mkdir(join(root, ".git", "objects"), { recursive: true });
    await mkdir(join(root, ".svn"), { recursive: true });
    await mkdir(join(root, "src", "sub"), { recursive: true });
    await mkdir(join(root, "other"), { recursive: true });

    await writeFile(join(root, ".gitignore"), "ignored.ts\n");
    await writeFile(join(root, ".git", "config"), "git\n");
    await writeFile(join(root, ".git", "objects", "x.ts"), "needle git\n");
    await writeFile(join(root, ".svn", "entries.ts"), "needle svn\n");
    await writeFile(join(root, ".hidden.ts"), "needle hidden\n");
    await writeFile(join(root, "ignored.ts"), "needle ignored\n");
    await writeFile(join(root, "src", "a.ts"), "alpha\nneedle first\nneedle second\r\n");
    await writeFile(join(root, "src", "sub", "b.ts"), "b\n");
    await writeFile(join(root, "src", "app.js"), "needle js\n");
    await writeFile(join(root, "other", "c.ts"), "c\n");
    await writeFile(
      join(root, "src", "bin.ts"),
      Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]),
    );
    await writeFile(
      join(root, "src", "latin.ts"),
      Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x20, 0xff, 0xfe, 0x0a]),
    );

    const mtimes: Array<[string, number]> = [
      [join(root, "other", "c.ts"), 1_700_000_010],
      [join(root, ".hidden.ts"), 1_700_000_020],
      [join(root, "src", "sub", "b.ts"), 1_700_000_030],
      [join(root, "ignored.ts"), 1_700_000_040],
      [join(root, "src", "a.ts"), 1_700_000_050],
      [join(root, "src", "bin.ts"), 1_700_000_060],
      [join(root, "src", "latin.ts"), 1_700_000_070],
    ];
    for (const [p, sec] of mtimes) {
      await utimes(p, sec, sec);
    }

    const client = await createAutoSpawnClient();

    // 1. search.glob: VCS excluded, hidden+ignored included, ascending mtime order
    const globRes = await client.call<{
      status: string;
      paths: string[];
      rawBytes: number;
    }>("search.glob", {
      workdir: root,
      pattern: "**/*.ts",
      rawOutputMaxBytes: 20_000_000,
      stderrMaxBytes: 65_536,
    });
    expect(globRes.status).toBe("ok");
    expect(globRes.paths).toEqual([
      "other/c.ts",
      ".hidden.ts",
      "src/sub/b.ts",
      "ignored.ts",
      "src/a.ts",
      "src/bin.ts",
      "src/latin.ts",
    ]);

    // Prefix-pruned glob
    const pruned = await client.call<{ status: string; paths: string[] }>("search.glob", {
      workdir: root,
      pattern: "src/**/*.ts",
    });
    expect(pruned.status).toBe("ok");
    expect(pruned.paths).toEqual(["src/sub/b.ts", "src/a.ts", "src/bin.ts", "src/latin.ts"]);

    // Explicit .git target excluded
    const gitGlob = await client.call<{ status: string; paths: string[] }>("search.glob", {
      workdir: root,
      pattern: "*",
      path: ".git",
    });
    expect(gitGlob.status).toBe("ok");
    expect(gitGlob.paths).toEqual([]);

    // Invalid glob pattern
    const badGlob = await client.call<{ status: string }>("search.glob", {
      workdir: root,
      pattern: "[unclosed",
    });
    expect(badGlob.status).toBe("invalid_pattern");

    // Overflow cap
    const overflowGlob = await client.call<{ status: string }>("search.glob", {
      workdir: root,
      pattern: "**/*.ts",
      rawOutputMaxBytes: 8,
    });
    expect(overflowGlob.status).toBe("overflow");

    // 2. search.grep: respects .gitignore, skips hidden & binary, non-UTF-8 placeholder
    const grepRes = await client.call<{
      status: string;
      matches: Array<{ path: string; lineNumber: number; line: string }>;
    }>("search.grep", {
      workdir: root,
      pattern: "needle",
    });
    expect(grepRes.status).toBe("ok");
    const sortKey = (m: { path: string; lineNumber: number; line: string }) =>
      `${m.path}:${m.lineNumber}:${m.line}`;
    expect(grepRes.matches.map(sortKey).sort()).toEqual([
      "src/a.ts:2:needle first",
      "src/a.ts:3:needle second",
      "src/app.js:1:needle js",
      "src/latin.ts:1:(line is not valid UTF-8)",
    ]);

    // grep with include
    const grepTs = await client.call<{
      status: string;
      matches: Array<{ path: string; lineNumber: number; line: string }>;
    }>("search.grep", {
      workdir: root,
      pattern: "needle",
      include: "*.ts",
    });
    expect(grepTs.status).toBe("ok");
    expect(grepTs.matches.every((m) => m.path.endsWith(".ts"))).toBe(true);
    expect(grepTs.matches.some((m) => m.path === "src/bin.ts")).toBe(false);

    // Invalid regex
    const badRegex = await client.call<{ status: string }>("search.grep", {
      workdir: root,
      pattern: "(unclosed",
    });
    expect(badRegex.status).toBe("invalid_pattern");
  });

  it("handles search.workspaceFiles directly over dsh-exec-agent with ancestor inference, depth sort, and maxEntries cap", async () => {
    const root = await makeTempDir("dsh-exec-search-ws-");
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "src", "widget", "sub"), { recursive: true });
    await mkdir(join(root, "empty_widget"), { recursive: true });
    await mkdir(join(root, "vendor", "widget"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "ignored_widget.ts\n");
    await writeFile(join(root, ".git", "widget"), "git");
    await writeFile(join(root, "ignored_widget.ts"), "ignored");
    await writeFile(join(root, ".hidden_widget.ts"), "hidden");
    await writeFile(join(root, "vendor", "widget", "a.ts"), "excluded");
    await writeFile(join(root, "widget_root.ts"), "root");
    await writeFile(join(root, "src", "widget", "sub", "widget.ts"), "deep");

    const client = await createAutoSpawnClient();

    const res = await client.call<{
      status: string;
      matches: Array<{ path: string; kind: "file" | "directory" }>;
      truncated: boolean;
      incomplete: boolean;
    }>("search.workspaceFiles", {
      cwd: root,
      query: "widget",
      excludedPaths: ["vendor"],
      includeHidden: false,
      respectGitignore: true,
      maxResults: 512,
      maxEntries: 100_000,
    });
    expect(res).toEqual({
      status: "ok",
      matches: [
        { path: "widget_root.ts", kind: "file" },
        { path: "src/widget", kind: "directory" },
        { path: "src/widget/sub/widget.ts", kind: "file" },
      ],
      truncated: false,
      incomplete: false,
    });

    // maxResults truncation
    const trunc = await client.call<{
      status: string;
      matches: Array<{ path: string; kind: string }>;
      truncated: boolean;
      incomplete: boolean;
    }>("search.workspaceFiles", {
      cwd: root,
      query: "widget",
      excludedPaths: ["vendor"],
      includeHidden: false,
      respectGitignore: true,
      maxResults: 2,
      maxEntries: 100_000,
    });
    expect(trunc.status).toBe("ok");
    expect(trunc.truncated).toBe(true);
    expect(trunc.matches).toHaveLength(2);

    // maxEntries cap triggers deterministic 2-pass prefix with incomplete=true
    const capped = await client.call<{
      status: string;
      incomplete: boolean;
    }>("search.workspaceFiles", {
      cwd: root,
      query: "widget",
      excludedPaths: ["vendor"],
      includeHidden: true,
      respectGitignore: false,
      maxResults: 512,
      maxEntries: 1,
    });
    expect(capped.status).toBe("ok");
    expect(capped.incomplete).toBe(true);
  });

  it("handles search.fileReference with per-connection LRU BFS caching, directory listing, symlink filtering, and invalidation", async () => {
    const root = await makeTempDir("dsh-exec-search-fr-");
    await mkdir(join(root, "node_modules", "dep"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, ".hidden_dir"), { recursive: true });
    await mkdir(join(root, "src", "foo"), { recursive: true });
    await writeFile(join(root, "node_modules", "dep", "foo.ts"), "ignored");
    await writeFile(join(root, ".git", "foo"), "git");
    await writeFile(join(root, ".hidden_dir", "foo.ts"), "hidden");
    await writeFile(join(root, "src", "foo.ts"), "exact");
    await writeFile(join(root, "src", "foobar.ts"), "prefix");
    await writeFile(join(root, "src", "foo", "bar.ts"), "nested");
    await symlink(join(root, "src"), join(root, "src-link"));

    const client = await createAutoSpawnClient();

    // First bare query builds & caches BFS index
    const first = await client.call<{
      candidates: FileReferenceCandidate[];
      cached: boolean;
      entryCount: number;
    }>("search.fileReference", {
      cwd: root,
      query: "foo",
      maxResults: 20,
      maxEntries: 50_000,
      excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES],
    });
    expect(first.cached).toBe(false);
    expect(first.entryCount).toBeGreaterThan(0);
    expect(first.candidates[0]).toEqual({ path: "src/foo", kind: "directory" });
    expect(first.candidates[1]).toEqual({ path: "src/foo.ts", kind: "file" });
    expect(first.candidates[2]).toEqual({ path: "src/foobar.ts", kind: "file" });
    expect(first.candidates.every((c) => !c.path.startsWith(".hidden_dir"))).toBe(true);

    // Second bare query hits the cached BFS index in sub-ms
    const second = await client.call<{
      candidates: FileReferenceCandidate[];
      cached: boolean;
    }>("search.fileReference", {
      cwd: root,
      query: "foobar",
      maxResults: 20,
      maxEntries: 50_000,
      excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES],
    });
    expect(second.cached).toBe(true);
    expect(second.candidates[0]).toEqual({ path: "src/foobar.ts", kind: "file" });

    // Directory listing blocks symlink & path escape & excluded directories
    const dirList = await client.call<{ candidates: FileReferenceCandidate[] }>(
      "search.fileReference",
      {
        cwd: root,
        query: "src/",
        maxResults: 20,
        maxEntries: 50_000,
        excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES],
      },
    );
    expect(dirList.candidates).toEqual([
      { path: "src/foo", kind: "directory" },
      { path: "src/foo.ts", kind: "file" },
      { path: "src/foobar.ts", kind: "file" },
    ]);

    const linkList = await client.call<{ candidates: FileReferenceCandidate[] }>(
      "search.fileReference",
      {
        cwd: root,
        query: "src-link/",
        excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES],
      },
    );
    expect(linkList.candidates).toEqual([]);

    const escaped = await client.call<{ candidates: FileReferenceCandidate[] }>(
      "search.fileReference",
      {
        cwd: root,
        query: "../",
        excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES],
      },
    );
    expect(escaped.candidates).toEqual([]);

    // Invalidation picks up newly added file
    await writeFile(join(root, "src", "brand_new_foo.ts"), "new");
    const refreshed = await client.call<{
      candidates: FileReferenceCandidate[];
      cached: boolean;
    }>("search.fileReference", {
      cwd: root,
      query: "brand_new_foo",
      maxResults: 20,
      maxEntries: 50_000,
      excludedDirectories: [...DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES],
      invalidate: true,
    });
    expect(refreshed.cached).toBe(false);
    expect(refreshed.candidates).toEqual([{ path: "src/brand_new_foo.ts", kind: "file" }]);
  });

  it("routes search-tools, workspace-files, and file-reference plugins through remote TCP dsh-exec-agent automatically (even when native is loaded)", async () => {
    const root = await makeTempDir("dsh-exec-routing-remote-");
    await mkdir(join(root, "src", "alpha"), { recursive: true });
    await writeFile(join(root, "src", "alpha", "hello.ts"), "export const token = 'needle';\n");

    const { endpoint, token } = await spawnTcpAgent();

    const ctx = new Context();
    const execFiber = ctx.plugin(RustExecClientService, { endpoint, token, autoSpawn: false });
    const fsFiber = ctx.plugin(RemoteRustFileSystem, { cwd: root });
    await Promise.all([execFiber.await(), fsFiber.await()]);

    // Spy on rustExec.call to prove every plugin routed through dsh-exec-agent!
    const rpcCalls: string[] = [];
    const rustExecSvc = ctx.get("rustExec");
    if (rustExecSvc === undefined) throw new Error("expected rustExec to be mounted");
    expect(rustExecSvc.client.isLocalAutoSpawn).toBe(false);
    const origCall = rustExecSvc.call.bind(rustExecSvc);
    rustExecSvc.call = (async <T>(
      op: string,
      params?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> => {
      rpcCalls.push(op);
      return origCall<T>(op, params, signal);
    }) as typeof rustExecSvc.call;

    const agent = { id: "agent-remote" };
    let nextToolCalls = 0;
    let origWsSearchCalls = 0;
    let origFileRefCalls = 0;

    ctx.provide("tools" as never, {});
    ctx.provide("workingDirectory" as never, { ensure: async () => root });
    ctx.provide("agents" as never, { get: (id: string) => (id === "s-remote" ? agent : undefined) });

    const wsSvc = {
      async search(
        _scope: { sessionId: string; workspaceRoot: string },
        _req: WorkspaceFileSearchRequestLike,
        _signal: AbortSignal,
      ) {
        origWsSearchCalls += 1;
        return { matches: [], truncated: false, incomplete: false };
      },
    };
    ctx.provide("workspaceFiles" as never, wsSvc);

    const frSvc = {
      async list(_agent: unknown, _q: string, _signal: AbortSignal) {
        origFileRefCalls += 1;
        return [] as FileReferenceCandidate[];
      },
    };
    ctx.provide("fileReferences" as never, frSvc);

    // Mount all three plugins WITHOUT preferExecAgent — remote TCP rustExec must win automatically!
    const stFiber = ctx.plugin(applySearchTools);
    const wfFiber = ctx.plugin(applyWorkspaceFilesOptimize);
    const frFiber = ctx.plugin(applyFileReferenceOptimize);
    await Promise.all([stFiber.await(), wfFiber.await(), frFiber.await()]);

    cleanups.push(async () => {
      await frFiber.dispose();
      await wfFiber.dispose();
      await stFiber.dispose();
      await fsFiber.dispose();
      await execFiber.dispose();
    });

    const ac = new AbortController();
    const runWaterfall = (exec: Record<string, unknown>) =>
      (
        ctx as unknown as {
          waterfall(
            event: string,
            exec: unknown,
            next: () => Promise<unknown>,
          ): Promise<unknown>;
        }
      ).waterfall("tools/execute", exec, async () => {
        nextToolCalls += 1;
        return { isError: false, content: [], value: { fromNext: true } };
      });

    // 1. glob + grep via tools/execute waterfall
    const globRes = (await runWaterfall({
      name: "glob",
      arguments: { pattern: "**/*.ts" },
      agent,
      signal: ac.signal,
    })) as { isError: boolean; value: { root: string; paths: string[] } };
    expect(globRes.isError).toBe(false);
    expect(globRes.value).toEqual({ root: ".", paths: ["src/alpha/hello.ts"] });

    const grepRes = (await runWaterfall({
      name: "grep",
      arguments: { pattern: "needle" },
      agent,
      signal: ac.signal,
    })) as {
      isError: boolean;
      value: { matches: Array<{ path: string; lineNumber: number; line: string }> };
    };
    expect(grepRes.isError).toBe(false);
    expect(grepRes.value.matches).toEqual([
      { path: "src/alpha/hello.ts", lineNumber: 1, line: "export const token = 'needle';" },
    ]);
    expect(nextToolCalls).toBe(0);

    // 2. workspaceFiles.search
    const wsRes = await wsSvc.search(
      { sessionId: "s-remote", workspaceRoot: root },
      { query: "hello", excludedPaths: [], includeHidden: false, respectGitignore: true },
      ac.signal,
    );
    expect(origWsSearchCalls).toBe(0);
    expect(wsRes).toEqual({
      matches: [{ path: "src/alpha/hello.ts", type: "file" }],
      truncated: false,
      incomplete: false,
    });

    // 3. fileReferences.list + tool/result invalidation
    const frRes = await frSvc.list(agent, "hello", ac.signal);
    expect(origFileRefCalls).toBe(0);
    expect(frRes).toEqual([{ path: "src/alpha/hello.ts", kind: "file" }]);

    // Emit tool/result event and verify newly added file is discovered
    await writeFile(join(root, "src", "alpha", "fresh.ts"), "export const f = 1;\n");
    (
      ctx as unknown as {
        emit(event: string, session: { id: string }, ev: { type: string }): void;
      }
    ).emit("session/event", { id: "s-remote" }, { type: "tool/result" });
    const frFresh = await frSvc.list(agent, "fresh", ac.signal);
    expect(frFresh).toEqual([{ path: "src/alpha/fresh.ts", kind: "file" }]);

    expect(rpcCalls).toContain("search.glob");
    expect(rpcCalls).toContain("search.grep");
    expect(rpcCalls).toContain("search.workspaceFiles");
    expect(rpcCalls).toContain("search.fileReference");
  });

  it("routes local autoSpawn rustExec when native addon is unavailable, and honors direct helpers & aborts", async () => {
    process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = "1";

    const root = await makeTempDir("dsh-exec-routing-nonative-");
    await writeFile(join(root, "only.ts"), "export const v = 'findme';\n");

    const ctx = new Context();
    const execFiber = ctx.plugin(RustExecClientService, { autoSpawn: true });
    const fsFiber = ctx.plugin(RemoteRustFileSystem, { cwd: root, sameHostFs: true });
    await Promise.all([execFiber.await(), fsFiber.await()]);

    const rpcCalls: string[] = [];
    const rustExecSvc = ctx.get("rustExec");
    if (rustExecSvc === undefined) throw new Error("expected rustExec to be mounted");
    const origCall = rustExecSvc.call.bind(rustExecSvc);
    rustExecSvc.call = (async <T>(
      op: string,
      params?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> => {
      rpcCalls.push(op);
      return origCall<T>(op, params, signal);
    }) as typeof rustExecSvc.call;

    ctx.provide("tools" as never, {});
    ctx.provide("workingDirectory" as never, { ensure: async () => root });
    const wsSvc = {
      async search() {
        throw new Error("should not hit fallback when rustExec is mounted");
      },
    };
    const frSvc = {
      async list() {
        throw new Error("should not hit fallback when rustExec is mounted");
      },
    };
    ctx.provide("workspaceFiles" as never, wsSvc);
    ctx.provide("fileReferences" as never, frSvc);

    const stFiber = ctx.plugin(applySearchTools);
    const wfFiber = ctx.plugin(applyWorkspaceFilesOptimize);
    const frFiber = ctx.plugin(applyFileReferenceOptimize);
    await Promise.all([stFiber.await(), wfFiber.await(), frFiber.await()]);

    cleanups.push(async () => {
      await frFiber.dispose();
      await wfFiber.dispose();
      await stFiber.dispose();
      await fsFiber.dispose();
      await execFiber.dispose();
    });

    const ac = new AbortController();

    // Direct helper tests + abort semantics
    const abortedAc = new AbortController();
    abortedAc.abort(new Error("stop"));
    const abortedGlob = await executeExecGlob(
      ctx,
      rustExecSvc,
      { name: "glob", arguments: { pattern: "*" }, agent: {}, signal: abortedAc.signal },
      20_000_000,
      65_536,
    );
    expect(abortedGlob?.error?.info).toEqual({ name: "SearchError", code: "SEARCH_ABORTED" });

    const abortedGrep = await executeExecGrep(
      ctx,
      rustExecSvc,
      { name: "grep", arguments: { pattern: "x" }, agent: {}, signal: abortedAc.signal },
      20_000_000,
      65_536,
    );
    expect(abortedGrep?.error?.info).toEqual({ name: "SearchError", code: "SEARCH_ABORTED" });

    await expect(
      executeExecWorkspaceSearch(
        rustExecSvc,
        root,
        { query: "   ", excludedPaths: [], includeHidden: false, respectGitignore: true },
        { maxResults: 512, maxEntries: 100_000, timeoutMs: 30_000 },
        ac.signal,
      ),
    ).rejects.toBeInstanceOf(RemoteError);

    // Plugin routing with native disabled routes all 3 through local autoSpawn rustExec!
    const globRes = (await (
      ctx as unknown as {
        waterfall(e: string, x: unknown, n: () => Promise<unknown>): Promise<unknown>;
      }
    ).waterfall(
      "tools/execute",
      { name: "glob", arguments: { pattern: "*.ts" }, agent: {}, signal: ac.signal },
      async () => {
        throw new Error("should not hit next()");
      },
    )) as { isError: boolean; value: { paths: string[] } };
    expect(globRes.isError).toBe(false);
    expect(globRes.value.paths).toEqual(["only.ts"]);

    const wsRes = await (
      wsSvc.search as unknown as (
        s: { sessionId: string; workspaceRoot: string },
        r: WorkspaceFileSearchRequestLike,
        sig: AbortSignal,
      ) => Promise<{ matches: Array<{ path: string; type: string }> }>
    )(
      { sessionId: "s1", workspaceRoot: root },
      { query: "only", excludedPaths: [], includeHidden: false, respectGitignore: true },
      ac.signal,
    );
    expect(wsRes.matches).toEqual([{ path: "only.ts", type: "file" }]);

    const frRes = await (
      frSvc.list as unknown as (
        a: unknown,
        q: string,
        sig: AbortSignal,
      ) => Promise<FileReferenceCandidate[]>
    )({}, "only", ac.signal);
    expect(frRes).toEqual([{ path: "only.ts", kind: "file" }]);

    // ExecWorkspaceFileSearch dispose returns empty list
    const directFr = new ExecWorkspaceFileSearch(rustExecSvc, root, 20, 1000, []);
    expect(await directFr.list("only", ac.signal)).toEqual([{ path: "only.ts", kind: "file" }]);
    directFr.dispose();
    expect(await directFr.list("only", ac.signal)).toEqual([]);

    expect(rpcCalls).toContain("search.glob");
    expect(rpcCalls).toContain("search.workspaceFiles");
    expect(rpcCalls).toContain("search.fileReference");
  });
});
