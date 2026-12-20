import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it } from "vitest";
import { isNativeLoaded, nativeRuntimeProfile } from "../src/native.ts";
import {
  apply as applySearchTools,
  executeNativeGlob,
  executeNativeGrep,
  toWorkdirRelative,
  tryParseGlobArgs,
  tryParseGrepArgs,
} from "../src/search-tools.ts";

const OUTER_DISABLE_RUST = process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;
const OUTER_DISABLE_SEARCH = process.env.DSH_RUST_OPTIMIZE_DISABLE_SEARCH_TOOLS;
const OUTER_NATIVE_AVAILABLE = isNativeLoaded();

const tempDirs: string[] = [];

function detectSystemRg(): string | undefined {
  for (const candidate of ["rg", "/opt/homebrew/bin/rg", "/usr/local/bin/rg"]) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // try next
    }
  }
  return undefined;
}

const SYSTEM_RG = detectSystemRg();

function restoreEnv(): void {
  if (OUTER_DISABLE_RUST === undefined) delete process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;
  else process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = OUTER_DISABLE_RUST;
  if (OUTER_DISABLE_SEARCH === undefined) delete process.env.DSH_RUST_OPTIMIZE_DISABLE_SEARCH_TOOLS;
  else process.env.DSH_RUST_OPTIMIZE_DISABLE_SEARCH_TOOLS = OUTER_DISABLE_SEARCH;
}

afterEach(async () => {
  restoreEnv();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createMockCtx(workdir: string): Context {
  const ctx = new Context();
  ctx.provide("workingDirectory" as never, {
    ensure: async () => workdir,
  });
  return ctx;
}

describe("search-tools argument parsing & helpers", () => {
  it("matches upstream parseGlobArgs and parseGrepArgs validation", () => {
    expect(tryParseGlobArgs({ pattern: "**/*.ts" })).toEqual({ pattern: "**/*.ts" });
    expect(tryParseGlobArgs({ pattern: "*.ts", path: "src" })).toEqual({
      pattern: "*.ts",
      path: "src",
    });
    expect(tryParseGlobArgs({ pattern: "   " })).toBeUndefined();
    expect(tryParseGlobArgs({ pattern: "*.ts", path: "  " })).toBeUndefined();

    expect(tryParseGrepArgs({ pattern: " " })).toEqual({ pattern: " " });
    expect(tryParseGrepArgs({ pattern: "" })).toBeUndefined();
    expect(tryParseGrepArgs({ pattern: "foo", include: "" })).toEqual({ pattern: "foo" });
    expect(tryParseGrepArgs({ pattern: "foo", include: "*.{ts,tsx}" })).toEqual({
      pattern: "foo",
      include: "*.{ts,tsx}",
    });
    expect(tryParseGrepArgs({ pattern: "foo", include: "!*.ts" })).toBeUndefined();
    expect(tryParseGrepArgs({ pattern: "foo", include: "*.ts,*.js" })).toBeUndefined();
    expect(tryParseGrepArgs({ pattern: "foo", include: "   " })).toBeUndefined();
  });

  it("relativizes workdir-internal absolute paths and preserves external paths", () => {
    const workdir = join(tmpdir(), "dsh-workdir-test");
    const external = join(tmpdir(), "dsh-other-dir", "a.ts");
    expect(toWorkdirRelative(join("src", "a.ts"), workdir)).toBe(join("src", "a.ts"));
    expect(toWorkdirRelative(join(workdir, "src", "a.ts"), workdir)).toBe(join("src", "a.ts"));
    expect(toWorkdirRelative(workdir, workdir)).toBe(".");
    expect(toWorkdirRelative(external, workdir)).toBe(external);
  });
});

describe("Rust search-tools differential parity against ripgrep", () => {
  it("reports valid cgroup-aware runtime profile when native is loaded", () => {
    if (!OUTER_NATIVE_AVAILABLE) return;
    const profile = nativeRuntimeProfile();
    expect(profile).toBeDefined();
    expect(profile!.effectiveCpus).toBeGreaterThanOrEqual(1);
    expect(profile!.tokioWorkers).toBeGreaterThanOrEqual(1);
    expect(profile!.tokioMaxBlocking).toBeGreaterThanOrEqual(2);
    expect(profile!.rayonThreads).toBeGreaterThanOrEqual(1);
    expect(profile!.searchThreads).toBeGreaterThanOrEqual(1);
  });

  it("glob matches ripgrep --files --sort=modified --no-ignore --hidden + VCS excludes", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-glob-parity-"));
    tempDirs.push(root);
    await mkdir(join(root, ".git", "objects"), { recursive: true });
    await mkdir(join(root, ".svn"), { recursive: true });
    await mkdir(join(root, "src", "sub"), { recursive: true });
    await mkdir(join(root, "other"), { recursive: true });

    await writeFile(join(root, ".gitignore"), "ignored.ts\n");
    await writeFile(join(root, ".git", "config"), "git-config\n");
    await writeFile(join(root, ".git", "objects", "x.ts"), "vcs\n");
    await writeFile(join(root, ".svn", "entries.ts"), "svn\n");
    await writeFile(join(root, ".hidden.ts"), "hidden\n");
    await writeFile(join(root, "ignored.ts"), "ignored\n");
    await writeFile(join(root, "src", "a.ts"), "a\n");
    await writeFile(join(root, "src", "sub", "b.ts"), "b\n");
    await writeFile(join(root, "other", "c.ts"), "c\n");

    // Assign distinct deterministic mtimes so --sort=modified order is strict.
    const mtimes: Array<[string, number]> = [
      [join(root, "other", "c.ts"), 1_700_000_010],
      [join(root, ".hidden.ts"), 1_700_000_020],
      [join(root, "src", "sub", "b.ts"), 1_700_000_030],
      [join(root, "ignored.ts"), 1_700_000_040],
      [join(root, "src", "a.ts"), 1_700_000_050],
    ];
    for (const [filePath, sec] of mtimes) {
      await utimes(filePath, sec, sec);
    }

    const ctx = createMockCtx(root);
    const ac = new AbortController();

    // 1. Broad **/*.ts glob
    const res = await executeNativeGlob(
      ctx,
      { name: "glob", arguments: { pattern: "**/*.ts" }, agent: {}, signal: ac.signal },
      20_000_000,
      65_536,
    );
    expect(res?.isError).toBe(false);
    const val = res?.value as { root: string; paths: string[] };
    expect(val.root).toBe(".");

    if (SYSTEM_RG !== undefined) {
      const rgOut = execFileSync(
        SYSTEM_RG,
        [
          "--no-config",
          "--files",
          "--glob=**/*.ts",
          "--sort=modified",
          "--no-ignore",
          "--hidden",
          "--glob=!**/.git",
          "--glob=!**/.git/**",
          "--glob=!**/.svn",
          "--glob=!**/.svn/**",
          "--glob=!**/.hg",
          "--glob=!**/.hg/**",
          "--glob=!**/.bzr",
          "--glob=!**/.bzr/**",
          "--glob=!**/.jj",
          "--glob=!**/.jj/**",
          "--glob=!**/.sl",
          "--glob=!**/.sl/**",
        ],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const rgPaths = rgOut.split("\n").filter((l) => l.length > 0);
      expect(val.paths).toEqual(rgPaths);
    } else {
      expect(val.paths).toEqual([
        join("other", "c.ts"),
        ".hidden.ts",
        join("src", "sub", "b.ts"),
        "ignored.ts",
        join("src", "a.ts"),
      ]);
    }

    // 2. Prefix-pruned glob (`src/**/*.ts`)
    const pruned = await executeNativeGlob(
      ctx,
      { name: "glob", arguments: { pattern: "src/**/*.ts" }, agent: {}, signal: ac.signal },
      20_000_000,
      65_536,
    );
    expect(pruned?.isError).toBe(false);
    expect((pruned?.value as { paths: string[] }).paths).toEqual([
      join("src", "sub", "b.ts"),
      join("src", "a.ts"),
    ]);

    // 3. Explicit absolute path inside workdir -> relativized
    const absRes = await executeNativeGlob(
      ctx,
      {
        name: "glob",
        arguments: { pattern: "*.ts", path: join(root, "src") },
        agent: {},
        signal: ac.signal,
      },
      20_000_000,
      65_536,
    );
    expect(absRes?.isError).toBe(false);
    const absVal = absRes?.value as { root: string; paths: string[] };
    expect(absVal.root).toBe("src");
    expect(absVal.paths).toEqual([join("src", "sub", "b.ts"), join("src", "a.ts")]);

    // 4. Explicit .git target -> excluded even inside .git
    const gitRes = await executeNativeGlob(
      ctx,
      { name: "glob", arguments: { pattern: "*", path: ".git" }, agent: {}, signal: ac.signal },
      20_000_000,
      65_536,
    );
    expect(gitRes?.isError).toBe(false);
    expect((gitRes?.value as { paths: string[] }).paths).toEqual([]);

    // 5. Missing directory -> SEARCH_FAILED
    const missing = await executeNativeGlob(
      ctx,
      {
        name: "glob",
        arguments: { pattern: "*", path: "does-not-exist" },
        agent: {},
        signal: ac.signal,
      },
      20_000_000,
      65_536,
    );
    expect(missing?.isError).toBe(true);
    expect(missing?.error?.info).toEqual({ name: "SearchError", code: "SEARCH_FAILED" });

    // 6. Overflow -> SEARCH_RAW_OUTPUT_OVERFLOW
    const overflow = await executeNativeGlob(
      ctx,
      { name: "glob", arguments: { pattern: "**/*.ts" }, agent: {}, signal: ac.signal },
      8,
      65_536,
    );
    expect(overflow?.isError).toBe(true);
    expect(overflow?.error?.info).toEqual({
      name: "SearchError",
      code: "SEARCH_RAW_OUTPUT_OVERFLOW",
    });

    // 7. Invalid glob -> SEARCH_INVALID_PATTERN
    const badGlob = await executeNativeGlob(
      ctx,
      { name: "glob", arguments: { pattern: "[unclosed" }, agent: {}, signal: ac.signal },
      20_000_000,
      65_536,
    );
    expect(badGlob?.isError).toBe(true);
    expect(badGlob?.error?.info).toEqual({
      name: "SearchError",
      code: "SEARCH_INVALID_PATTERN",
    });

    // 8. Aborted signal -> SEARCH_ABORTED
    const abortedAc = new AbortController();
    abortedAc.abort(new Error("stop"));
    const aborted = await executeNativeGlob(
      ctx,
      { name: "glob", arguments: { pattern: "*" }, agent: {}, signal: abortedAc.signal },
      20_000_000,
      65_536,
    );
    expect(aborted?.isError).toBe(true);
    expect(aborted?.error?.info).toEqual({ name: "SearchError", code: "SEARCH_ABORTED" });
  });

  it("grep matches ripgrep --json semantics (gitignore, binary, non-UTF-8, include, errors)", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-grep-parity-"));
    tempDirs.push(root);
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "ignored.ts\n");
    await writeFile(join(root, "ignored.ts"), "needle ignored\n");
    await writeFile(join(root, ".hidden.ts"), "needle hidden\n");
    await writeFile(join(root, "src", "app.ts"), "alpha\nneedle first\nneedle second\r\n");
    await writeFile(join(root, "src", "app.js"), "needle js\n");
    await writeFile(join(root, "src", "bin.ts"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));
    await writeFile(join(root, "src", "latin.ts"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x20, 0xff, 0xfe, 0x0a]));

    const ctx = createMockCtx(root);
    const ac = new AbortController();

    const sortKey = (m: { path: string; lineNumber: number; line: string }): string =>
      `${m.path}:${m.lineNumber}:${m.line}`;

    // 1. Default grep (no `include`): respects .gitignore, skips hidden & binary files.
    const defaultRes = await executeNativeGrep(
      ctx,
      { name: "grep", arguments: { pattern: "needle" }, agent: {}, signal: ac.signal },
      20_000_000,
      65_536,
    );
    expect(defaultRes?.isError).toBe(false);
    const defaultMatches = (
      defaultRes?.value as { matches: Array<{ path: string; lineNumber: number; line: string }> }
    ).matches;
    expect(defaultMatches.map(sortKey).sort()).toEqual([
      `${join("src", "app.js")}:1:needle js`,
      `${join("src", "app.ts")}:2:needle first`,
      `${join("src", "app.ts")}:3:needle second`,
      `${join("src", "latin.ts")}:1:(line is not valid UTF-8)`,
    ]);

    // 2. Grep with `include: "*.ts"`: matches ripgrep's exact `--glob=*.ts` override semantics
    //    (whitelist globs take precedence over .gitignore/hidden, while excluding *.js and binary files).
    const res = await executeNativeGrep(
      ctx,
      {
        name: "grep",
        arguments: { pattern: "needle", include: "*.ts" },
        agent: {},
        signal: ac.signal,
      },
      20_000_000,
      65_536,
    );
    expect(res?.isError).toBe(false);
    const matches = (
      res?.value as { matches: Array<{ path: string; lineNumber: number; line: string }> }
    ).matches;

    if (SYSTEM_RG !== undefined) {
      const rgOut = execFileSync(
        SYSTEM_RG,
        ["--no-config", "--json", "--regexp=needle", "--glob=*.ts"],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const rgMatches: Array<{ path: string; lineNumber: number; line: string }> = [];
      for (const line of rgOut.split("\n")) {
        if (!line) continue;
        const parsed = JSON.parse(line) as {
          type: string;
          data?: {
            path?: { text?: string };
            line_number?: number;
            lines?: { text?: string; bytes?: string };
          };
        };
        if (parsed.type !== "match" || !parsed.data?.path?.text || !parsed.data.line_number) {
          continue;
        }
        const text =
          typeof parsed.data.lines?.text === "string"
            ? parsed.data.lines.text.replace(/\r?\n$/, "")
            : "(line is not valid UTF-8)";
        rgMatches.push({
          path: parsed.data.path.text,
          lineNumber: parsed.data.line_number,
          line: text,
        });
      }
      expect(matches.map(sortKey).sort()).toEqual(rgMatches.map(sortKey).sort());
    } else {
      expect(matches.map(sortKey).sort()).toEqual([
        ".hidden.ts:1:needle hidden",
        "ignored.ts:1:needle ignored",
        `${join("src", "app.ts")}:2:needle first`,
        `${join("src", "app.ts")}:3:needle second`,
        `${join("src", "latin.ts")}:1:(line is not valid UTF-8)`,
      ]);
    }

    // Invalid regex -> SEARCH_INVALID_PATTERN
    const badRegex = await executeNativeGrep(
      ctx,
      { name: "grep", arguments: { pattern: "(unclosed" }, agent: {}, signal: ac.signal },
      20_000_000,
      65_536,
    );
    expect(badRegex?.isError).toBe(true);
    expect(badRegex?.error?.info).toEqual({
      name: "SearchError",
      code: "SEARCH_INVALID_PATTERN",
    });

    // Overflow -> SEARCH_RAW_OUTPUT_OVERFLOW
    const overflow = await executeNativeGrep(
      ctx,
      { name: "grep", arguments: { pattern: "needle" }, agent: {}, signal: ac.signal },
      10,
      65_536,
    );
    expect(overflow?.isError).toBe(true);
    expect(overflow?.error?.info).toEqual({
      name: "SearchError",
      code: "SEARCH_RAW_OUTPUT_OVERFLOW",
    });
  });

  it("Cordis tools/execute hook intercepts local glob/grep and passes remote/non-search/disabled calls to next()", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-hook-"));
    tempDirs.push(root);
    await writeFile(join(root, "hello.ts"), "export const x = 1;\n");

    const ctx = new Context();
    ctx.provide("tools" as never, {});
    ctx.provide("workingDirectory" as never, { ensure: async () => root });
    const fork = ctx.plugin(applySearchTools);
    await fork.await();

    let nextCalls = 0;
    const runWaterfall = async (exec: Record<string, unknown>) => {
      return (
        ctx as unknown as {
          waterfall(
            event: string,
            exec: unknown,
            next: () => Promise<unknown>,
          ): Promise<unknown>;
        }
      ).waterfall("tools/execute", exec, async () => {
        nextCalls += 1;
        return { isError: false, content: [], value: { fromNext: true } };
      });
    };

    const ac = new AbortController();

    // Non-search tool passes through
    await runWaterfall({ name: "bash", arguments: { command: "ls" }, signal: ac.signal });
    expect(nextCalls).toBe(1);

    // Remote execHost passes through
    await runWaterfall({
      name: "glob",
      arguments: { pattern: "*.ts" },
      host: { id: "ssh-1" },
      signal: ac.signal,
    });
    expect(nextCalls).toBe(2);

    // Invalid args pass through so upstream emits ToolArgsError
    await runWaterfall({ name: "glob", arguments: { pattern: "   " }, signal: ac.signal });
    expect(nextCalls).toBe(3);

    // Valid local glob: intercepted when native loaded, passes through when disabled
    const res = (await runWaterfall({
      name: "glob",
      arguments: { pattern: "*.ts" },
      agent: {},
      signal: ac.signal,
    })) as { isError: boolean; value: { paths?: string[]; fromNext?: boolean } };

    if (OUTER_NATIVE_AVAILABLE) {
      expect(nextCalls).toBe(3);
      expect(res.isError).toBe(false);
      expect(res.value.paths).toEqual(["hello.ts"]);
    } else {
      expect(nextCalls).toBe(4);
      expect(res.value.fromNext).toBe(true);
    }

    await fork.dispose();
  });
});
