import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
  NativeWorkspaceFileSearch,
  apply as applyFileReferenceOptimize,
  type FileReferenceCandidate,
} from "../src/file-reference.ts";
import { isNativeLoaded } from "../src/native.ts";

const OUTER_NATIVE_AVAILABLE = isNativeLoaded();
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * Verbatim reference implementation of upstream `@deepseek-ai/dsh-file-reference-local`
 * BFS + scoring + tie-breaking for strict 1:1 differential parity testing.
 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function subsequenceScoreRef(target: string, query: string): number | undefined {
  let targetIndex = 0;
  let gap = 0;
  for (const ch of query) {
    const found = target.indexOf(ch, targetIndex);
    if (found < 0) return undefined;
    gap += found - targetIndex;
    targetIndex = found + 1;
  }
  return Math.max(0, 100 - gap);
}

function scoreCandidateRef(candidate: FileReferenceCandidate, query: string): number | undefined {
  if (query === "") return 0;
  const path = candidate.path.toLowerCase();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const needle = query.toLowerCase();
  const b = candidate.kind === "directory" ? 25 : 0;
  if (name === needle) return 1000 + b;
  if (name.startsWith(needle)) return 900 + b;
  if (name.includes(needle)) return 700 + b;
  if (path.includes(needle)) return 500 + b;
  const sub = subsequenceScoreRef(path, needle);
  return sub === undefined ? undefined : 300 + sub + b;
}

function rankCandidatesRef(
  candidates: readonly FileReferenceCandidate[],
  query: string,
  limit: number,
): FileReferenceCandidate[] {
  const ranked: Array<{ candidate: FileReferenceCandidate; score: number }> = [];
  for (const candidate of candidates) {
    const score = scoreCandidateRef(candidate, query);
    if (score !== undefined) ranked.push({ candidate, score });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      (a.candidate.kind === "directory" ? 0 : 1) - (b.candidate.kind === "directory" ? 0 : 1) ||
      (query === "" ? 0 : a.candidate.path.length - b.candidate.path.length) ||
      compareText(a.candidate.path, b.candidate.path),
  );
  return ranked.slice(0, limit).map((r) => r.candidate);
}

async function referenceList(
  root: string,
  rawQuery: string,
  maxResults: number,
  maxEntries: number,
  excluded: ReadonlySet<string>,
): Promise<FileReferenceCandidate[]> {
  const query = rawQuery.replaceAll("\\", "/");
  const slash = query.lastIndexOf("/");
  if (query === "" || slash >= 0) {
    const displayDir = slash < 0 ? "" : query.slice(0, slash + 1);
    const fragment = slash < 0 ? "" : query.slice(slash + 1);
    if (displayDir.split("/").some((s) => excluded.has(s))) return [];
    const resolvedRoot = resolve(root);
    const abs = resolve(resolvedRoot, displayDir === "" ? "." : displayDir);
    const rel = relative(resolvedRoot, abs);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];
    let cur = resolvedRoot;
    for (const seg of rel.split(sep).filter(Boolean)) {
      cur = join(cur, seg);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return [];
      } catch {
        return [];
      }
    }
    const entries = (await readdir(abs, { withFileTypes: true })).sort((a, b) =>
      compareText(a.name, b.name),
    );
    const out: FileReferenceCandidate[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") && !fragment.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue;
        out.push({ path: `${displayDir}${entry.name}`, kind: "directory" });
      } else if (entry.isFile()) {
        out.push({ path: `${displayDir}${entry.name}`, kind: "file" });
      }
    }
    return rankCandidatesRef(out, fragment, maxResults);
  }

  // BFS
  const indexed: FileReferenceCandidate[] = [];
  const queue: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }];
  for (let i = 0; i < queue.length && indexed.length < maxEntries; i += 1) {
    const dir = queue[i]!;
    const entries = (await readdir(dir.abs, { withFileTypes: true })).sort((a, b) =>
      compareText(a.name, b.name),
    );
    for (const entry of entries) {
      const p = dir.rel === "" ? entry.name : `${dir.rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue;
        indexed.push({ path: p, kind: "directory" });
        queue.push({ abs: join(dir.abs, entry.name), rel: p });
      } else if (entry.isFile()) {
        indexed.push({ path: p, kind: "file" });
      }
      if (indexed.length >= maxEntries) break;
    }
  }
  const visible =
    query.startsWith(".") || query.includes("/.")
      ? indexed
      : indexed.filter((c) => !c.path.split("/").some((s) => s.startsWith(".")));
  return rankCandidatesRef(visible, query, maxResults);
}

describe("Rust file-reference (@file) 1:1 differential parity", () => {
  it("matches upstream BFS, scoring tiers, hidden/dot rules, symlinks, and UTF-16 tie-breaks identically", async () => {
    if (!OUTER_NATIVE_AVAILABLE) return;

    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-fileref-parity-"));
    tempDirs.push(root);
    await mkdir(join(root, "node_modules", "dep"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, ".config"), { recursive: true });
    await mkdir(join(root, "src", "alpha"), { recursive: true });
    await mkdir(join(root, "src", "beta", "deep"), { recursive: true });
    await mkdir(join(root, "lib"), { recursive: true });

    await writeFile(join(root, "node_modules", "dep", "alpha.ts"), "x");
    await writeFile(join(root, ".git", "alpha"), "x");
    await writeFile(join(root, ".config", "alpha.json"), "x");
    await writeFile(join(root, ".env"), "SECRET=1");
    await writeFile(join(root, "README.md"), "# doc");
    await writeFile(join(root, "src", "alpha.ts"), "x");
    await writeFile(join(root, "src", "alpha-utils.ts"), "x");
    await writeFile(join(root, "src", "my_alpha_helper.ts"), "x");
    await writeFile(join(root, "src", "alpha", "index.ts"), "x");
    await writeFile(join(root, "src", "beta", "deep", "a_l_p_h_a.ts"), "x");
    await writeFile(join(root, "lib", "alpha.rb"), "x");
    if (process.platform !== "win32") {
      await symlink(join(root, "src"), join(root, "src-link"));
      await symlink(join(root, "README.md"), join(root, "readme-link.md"));
    }

    const excludedSet = new Set(DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES);
    const rustSearch = new NativeWorkspaceFileSearch(
      root,
      20,
      50_000,
      DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
    );
    const ac = new AbortController();

    const queries = [
      "",
      "alpha",
      "alp",
      "src/",
      "src/al",
      "src\\al",
      ".",
      ".env",
      ".config/",
      "alpx",
      "abdi",
      "../",
      "node_modules/",
      "src-link/",
      "lib",
    ];

    for (const q of queries) {
      const actual = await rustSearch.list(q, ac.signal);
      const expected = await referenceList(root, q, 20, 50_000, excludedSet);
      expect(actual, `parity mismatch for query=${JSON.stringify(q)}`).toEqual(expected);
    }

    // Stale-while-revalidate after invalidation picks up newly created file on background refresh
    await writeFile(join(root, "src", "brand_new_alpha.ts"), "new");
    rustSearch.invalidate();
    // First query after invalidation answers immediately (stale) and kicks off background refresh
    await rustSearch.list("brand_new_alpha", ac.signal);
    // Allow background refresh to settle
    await new Promise((r) => setTimeout(r, 150));
    const refreshed = await rustSearch.list("brand_new_alpha", ac.signal);
    expect(refreshed).toEqual([{ path: "src/brand_new_alpha.ts", kind: "file" }]);

    rustSearch.dispose();
    expect(await rustSearch.list("alpha", ac.signal)).toEqual([]);
  });

  it("Cordis plugin hooks fileReferences.list, invalidates on tool/result, and restores on dispose", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-fileref-plugin-"));
    tempDirs.push(root);
    await writeFile(join(root, "hello.ts"), "x");

    const ctx = new Context();
    const agent = { id: "agent-1" };
    let origCalled = 0;
    const svc = {
      async list(_agent: unknown, _q: string, _signal: AbortSignal) {
        origCalled += 1;
        return [{ path: "from-upstream.ts", kind: "file" as const }];
      },
    };
    const origFn = svc.list;
    ctx.provide("fileReferences" as never, svc);
    ctx.provide("workingDirectory" as never, { ensure: async () => root });
    ctx.provide("agents" as never, { get: (id: string) => (id === "s1" ? agent : undefined) });

    const fork = ctx.plugin(applyFileReferenceOptimize);
    await fork.await();

    expect(svc.list).not.toBe(origFn);
    const ac = new AbortController();
    const res = await svc.list(agent, "hello", ac.signal);
    if (OUTER_NATIVE_AVAILABLE) {
      expect(origCalled).toBe(0);
      expect(res).toEqual([{ path: "hello.ts", kind: "file" }]);
    } else {
      expect(origCalled).toBe(1);
      expect(res).toEqual([{ path: "from-upstream.ts", kind: "file" }]);
    }

    await fork.dispose();
    expect(svc.list).toBe(origFn);
  });
});
