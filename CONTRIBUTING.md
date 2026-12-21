# Contributing to `dsh-rust-optimize`

English | [中文](./CONTRIBUTING_ZH.md)

Thank you for considering contributing to `dsh-rust-optimize`! This repository provides the general-purpose Rust N-API (`contract v5`) acceleration engine and 8-plugin optimization suite for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

---

## 1. Scope & Engineering Principles

Before opening a PR, please check that your change fits the repository's core boundaries:

1. **Upstream-generic DSH performance only**: Keep this package free of deployment-specific or downstream bundle coupling. Any standard DSH installation should be able to adopt it cleanly.
2. **100% lossless pure-Node fallback**: Every native capability MUST have a behaviorally equivalent pure-Node fallback when the `.node` addon is missing, disabled (`DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1`), or fails contract verification.
3. **Contract-signature safety**: Any breaking or additive change to the N-API export surface MUST bump `NATIVE_CONTRACT_SIGNATURE` in [`native/src/lib.rs`](./native/src/lib.rs) and `EXPECTED_NATIVE_CONTRACT_SIGNATURE` in [`src/native.ts`](./src/native.ts) together so stale binaries are rejected safely before any native call.
4. **Consumer-friendly thread & memory bounds**: Default thread pools and caches must stay conservative for 4–8 core laptops while avoiding excess arena/thread bloat on high-core servers. Expose explicit env/config overrides instead of unbounded `num_cpus`.
5. **Plain Node.js compatibility (no `tsx` required)**: All 10 published `lib/*.js` entrypoints (`index`, `native`, `projcache`, `persistence`, `query`, `history`, `search-tools`, `subprocess`, `file-reference`, `workspace-files`) must load cleanly under plain Node.js 22/24 without `tsx`.
6. **Cross-platform parity**: Every PR must pass CI on Linux, macOS, and Windows (including Windows file-lock discipline: always dispose SQLite/file handles before deleting temp directories in tests).

---

## 2. Repository Layout

```text
native/src/
  lib.rs               # N-API exports, contract v5 signature, cgroup/rollout Tokio & Rayon pools, corpus/Zstd/window/trim
  cold_cache.rs        # Off-heap Zstd-compressed LRU cache
  search.rs            # Off-event-loop bundled rusqlite FTS5 search engine (DSH schema v8)
  projcache.rs         # Lazy Zstd SQLite + off-heap LRU projection cache store
  session_index.rs     # Shared SQLite store for session-index rows/files + zstd_frames/frame_meta
  search_tools.rs      # In-process ripgrep crates (`ignore` + `grep-regex` + `grep-searcher`) for `glob` / `grep`
  output_collector.rs  # Off-heap bounded tail ring buffer + coalesced background async spill writer
  file_reference.rs    # Off-heap level-parallel Rayon BFS & exact `@file` scorer
  workspace_search.rs  # In-process `ignore` walk & shallow-first workspace file search
src/
  native.ts            # Contract-verified N-API loader & TypeScript bindings
  projcache.ts         # Drop-in Cordis `sessionProjectionCache` service
  persistence.ts       # Incremental indexed JSONL `sessionPersistence` wrapper
  query.ts             # Filtered `sessionQuery` engine with Rust FTS5 + off-heap cold cache
  history.ts           # Windowed cold-history reader & session/list pruning
  search-tools.ts      # Global `tools/execute` interceptor for local `glob` / `grep`
  subprocess.ts        # Non-intrusive `ctx.subprocess.spawn` OutputCollector wrapper
  file-reference.ts    # Non-intrusive `ctx.fileReferences.list` wrapper
  workspace-files.ts   # Non-intrusive `ctx.workspaceFiles.search` wrapper
  store.ts             # Shared ref-counted NativeSessionIndexStore registry + pure-Node fallback
  frames.ts            # Zstd frame span index (shared Rust SQLite + pure-Node fallback)
scripts/
  build-native.mjs     # Cross-platform Cargo release builder (`--target`, `--out`, atomic rename)
  fetch-prebuilt.mjs   # SHA-256 & dlopen-verified postinstall binary downloader
tests/                 # Dual-mode (native + pure-Node fallback) & upstream parity Vitest suites
```

---

## 3. Local Development Setup

### Prerequisites

- **Node.js** `>= 22` (Node 24 LTS recommended)
- **pnpm** `>= 10` (CI uses pnpm 11)
- **Rust toolchain** (stable `rustc` / `cargo`, `rustfmt`, `clippy`)

### Install & Build

```bash
DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1 pnpm install
pnpm run build:native   # compiles native/dsh_rust_optimize_native.node
pnpm run build          # emits .d.ts + tsdown bundles into lib/
pnpm run typecheck      # strict TypeScript check across src/ and tests/
```

---

## 4. Required Pre-PR Checks

Run all of the following locally before opening a pull request:

```bash
# 1. Rust formatting, lints (zero warnings), and unit tests
(cd native && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)

# 2. Native + TypeScript build & typecheck
pnpm run build:native
pnpm run build
pnpm run typecheck

# 3. Plain-Node ESM import smoke test (no tsx)
node -e 'for (const e of ["index","native","projcache","persistence","query","history","search-tools","subprocess","file-reference","workspace-files"]) { await import(`./lib/${e}.js`); console.log("OK:", e); }'

# 4. Vitest parity across all 3 runtime modes
pnpm test
DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1 pnpm test
DSH_RUST_OPTIMIZE_NATIVE_PATH=/nonexistent/missing.node pnpm test

# 5. Package manifest hygiene
pnpm pack --dry-run
git diff --check
```

---

## 5. Pull Request Guidelines

- Keep PRs focused on a single concern (one optimization, bug fix, or contract extension per PR).
- Use Conventional Commits (`feat:`, `fix:`, `perf:`, `refactor:`, `test:`, `docs:`, `chore:`).
- For performance or memory changes, include real before/after benchmark numbers and test environment details in the PR description.
- Update [`CHANGELOG.md`](./CHANGELOG.md) and [`CHANGELOG_ZH.md`](./CHANGELOG_ZH.md) for user-visible changes.
- Never commit `.node` binaries, `native/target/`, `lib/`, or private environment data.

---

## 6. Release Process (Maintainers)

1. Update `"version"` in `package.json`, `native/Cargo.toml` (refresh `native/Cargo.lock` via `cargo check`), `CHANGELOG.md`, and `CHANGELOG_ZH.md` on `main`.
2. Verify CI (`.github/workflows/ci.yml`) is green on `main` across Ubuntu, macOS, and Windows.
3. Push an annotated SemVer tag `vX.Y.Z` (or prerelease `vX.Y.Z-rc.1`):
   ```bash
   git tag -a vX.Y.Z -m "dsh-rust-optimize vX.Y.Z"
   git push origin vX.Y.Z
   ```
4. [`.github/workflows/release-native.yml`](./.github/workflows/release-native.yml) automatically:
   - validates that the tag matches `v${package.json.version}`,
   - builds and tests prebuilt `.node` binaries for 5 targets (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`),
   - generates `SHA256SUMS.txt` and publishes the GitHub Release first (so `postinstall` finds binaries immediately),
   - publishes `dsh-rust-optimize@X.Y.Z` to npm with `--provenance --access public` via **npm OIDC Trusted Publishing** (with optional `NPM_TOKEN` fallback; prereleases route to dist-tag `next`, stable versions to `latest`, and already-published versions are skipped idempotently).

> **One-time npm Trusted Publisher setup**: on `npmjs.com` → `dsh-rust-optimize` → **Settings / Access** → **Trusted Publisher (GitHub Actions)**, add owner `omdsh-dev`, repository `dsh-rust-optimize`, and workflow filename `release-native.yml`. See also [`AGENTS.md`](./AGENTS.md).
