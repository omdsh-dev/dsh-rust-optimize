import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { isNativeLoaded } from "../src/native.ts";
import {
  apply as applyWorkspaceFilesOptimize,
  executeNativeWorkspaceSearch,
  type WorkspaceFileSearchMatchLike,
  type WorkspaceFileSearchRequestLike,
} from "../src/workspace-files.ts";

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

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const VCS_NAMES = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];

function rgExclusion(path: string): string {
  const literal = path.replace(/[\\*?[\]{}!]/g, "\\$&");
  return `--glob=!${path.includes("/") ? "/" : ""}${literal}`;
}

function referenceWorkspaceSearchRg(
  cwd: string,
  req: WorkspaceFileSearchRequestLike,
  maxResults: number,
  maxEntries: number,
): { matches: WorkspaceFileSearchMatchLike[]; truncated: boolean; incomplete: boolean } {
  const args = [
    "--no-config",
    "--files",
    "--sort=path",
    "--null",
    "--path-separator=/",
    ...(req.includeHidden ? ["--hidden"] : []),
    ...(req.respectGitignore ? [] : ["--no-ignore"]),
    ...[...VCS_NAMES, ...req.excludedPaths].map(rgExclusion),
  ];
  let raw = "";
  try {
    raw = execFileSync(SYSTEM_RG!, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    if (e.status === 1) raw = "";
    else throw err;
  }
  const files = raw.split("\0").filter((p) => p.length > 0);
  const stopped = files.length > maxEntries;
  const bounded = files.slice(0, maxEntries);
  const needle = req.query.trim().toLowerCase();
  const byPath = req.query.trim().includes("/");
  const entries = new Map<string, WorkspaceFileSearchMatchLike>();
  const admit = (p: string, type: "file" | "directory"): void => {
    const name = p.slice(p.lastIndexOf("/") + 1);
    if ((byPath ? p : name).toLowerCase().includes(needle)) entries.set(p, { path: p, type });
  };
  for (const file of bounded) {
    admit(file, "file");
    let end = file.lastIndexOf("/");
    while (end !== -1) {
      admit(file.slice(0, end), "directory");
      end = file.lastIndexOf("/", end - 1);
    }
  }
  const matches = [...entries.values()].sort((a, b) => {
    const depth = a.path.split("/").length - b.path.split("/").length;
    return depth || (a.path < b.path ? -1 : 1);
  });
  return {
    matches: matches.slice(0, maxResults),
    truncated: matches.length > maxResults,
    incomplete: stopped,
  };
}

describe("Rust workspace-files search 1:1 differential parity", () => {
  it("matches upstream ripgrep workspaceSearch across hidden, gitignore, exclusions, ancestors, depth sort, and maxEntries cap", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-wssearch-parity-"));
    tempDirs.push(root);
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "src", "panel", "deep"), { recursive: true });
    await mkdir(join(root, "packages", "panel"), { recursive: true });
    await mkdir(join(root, "empty_panel"), { recursive: true });
    await mkdir(join(root, "vendor", "panel"), { recursive: true });
    await mkdir(join(root, ".secret"), { recursive: true });

    await writeFile(join(root, ".gitignore"), "ignored_panel.ts\n");
    await writeFile(join(root, ".git", "panel"), "git");
    await writeFile(join(root, "ignored_panel.ts"), "ignored");
    await writeFile(join(root, ".secret", "panel.ts"), "hidden");
    await writeFile(join(root, "vendor", "panel", "a.ts"), "excluded");
    await writeFile(join(root, "panel.ts"), "root");
    await writeFile(join(root, "src", "panel", "deep", "view.ts"), "deep");
    await writeFile(join(root, "src", "panel", "item.ts"), "mid");
    await writeFile(join(root, "packages", "panel", "index.ts"), "pkg");
    if (process.platform !== "win32") {
      await symlink(join(root, "panel.ts"), join(root, "panel-link.ts"));
    }

    const ac = new AbortController();
    const cases: Array<{ req: WorkspaceFileSearchRequestLike; maxResults: number; maxEntries: number }> = [
      {
        req: { query: "panel", excludedPaths: ["vendor"], includeHidden: false, respectGitignore: true },
        maxResults: 512,
        maxEntries: 100_000,
      },
      {
        req: { query: "panel", excludedPaths: ["vendor/panel"], includeHidden: true, respectGitignore: false },
        maxResults: 512,
        maxEntries: 100_000,
      },
      {
        req: { query: "src/panel", excludedPaths: [], includeHidden: false, respectGitignore: true },
        maxResults: 512,
        maxEntries: 100_000,
      },
      {
        req: { query: "panel", excludedPaths: ["vendor"], includeHidden: false, respectGitignore: true },
        maxResults: 2,
        maxEntries: 100_000,
      },
      {
        req: { query: "panel", excludedPaths: ["vendor"], includeHidden: false, respectGitignore: true },
        maxResults: 512,
        maxEntries: 2,
      },
    ];

    for (const c of cases) {
      const actual = await executeNativeWorkspaceSearch(
        root,
        c.req,
        { maxResults: c.maxResults, maxEntries: c.maxEntries, timeoutMs: 30_000 },
        ac.signal,
      );
      expect(actual).toBeDefined();
      if (SYSTEM_RG !== undefined) {
        const expected = referenceWorkspaceSearchRg(root, c.req, c.maxResults, c.maxEntries);
        expect(actual).toEqual(expected);
      } else {
        expect(actual!.matches.every((m) => !m.path.startsWith("empty_panel"))).toBe(true);
      }
    }

    // Blank query throws RemoteError gateway/bad-request
    await expect(
      executeNativeWorkspaceSearch(
        root,
        { query: "   ", excludedPaths: [], includeHidden: false, respectGitignore: true },
        { maxResults: 512, maxEntries: 100_000, timeoutMs: 30_000 },
        ac.signal,
      ),
    ).rejects.toBeInstanceOf(RemoteError);
  });

  it("Cordis plugin hooks workspaceFiles.search, delegates invalid roots to upstream, and restores on dispose", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-wsfiles-plugin-"));
    tempDirs.push(root);
    await writeFile(join(root, "target.ts"), "x");

    const ctx = new Context();
    let origCalled = 0;
    const svc = {
      async search(
        _scope: { sessionId: string; workspaceRoot: string },
        _req: WorkspaceFileSearchRequestLike,
        _signal: AbortSignal,
      ) {
        origCalled += 1;
        return {
          matches: [{ path: "from-upstream.ts", type: "file" as const }],
          truncated: false,
          incomplete: false,
        };
      },
    };
    const origFn = svc.search;
    ctx.provide("workspaceFiles" as never, svc);
    ctx.provide("fs" as never, {
      resolve: async (p: string) => ({ path: p }),
      stat: async (t: { path: string }) =>
        t.path === root ? { type: "directory" } : undefined,
      processPath: (t: { path: string }) => t.path,
    });

    const fork = ctx.plugin(applyWorkspaceFilesOptimize);
    await fork.await();

    expect(svc.search).not.toBe(origFn);
    const ac = new AbortController();

    // Missing root delegates to upstream for exact RemoteError handling
    await svc.search(
      { sessionId: "s1", workspaceRoot: "/nonexistent" },
      { query: "target", excludedPaths: [], includeHidden: false, respectGitignore: true },
      ac.signal,
    );
    expect(origCalled).toBe(1);

    // Valid root uses Rust when native loaded
    const res = await svc.search(
      { sessionId: "s1", workspaceRoot: root },
      { query: "target", excludedPaths: [], includeHidden: false, respectGitignore: true },
      ac.signal,
    );
    if (OUTER_NATIVE_AVAILABLE) {
      expect(origCalled).toBe(1);
      expect(res).toEqual({
        matches: [{ path: "target.ts", type: "file" }],
        truncated: false,
        incomplete: false,
      });
    } else {
      expect(origCalled).toBe(2);
      expect(res.matches[0]?.path).toBe("from-upstream.ts");
    }

    await fork.dispose();
    expect(svc.search).toBe(origFn);
  });
});
