# Changelog

English | [中文](./CHANGELOG_ZH.md)

All notable changes to `dsh-rust-optimize` are documented in this file.

## [0.4.0] - 2026-12-21

### Added
- **In-process ripgrep `glob` / `grep` acceleration (`dsh-rust-optimize/search-tools`, contract `v5`)**: embeds ripgrep's official `ignore`, `grep-regex`, and `grep-searcher` crates via global `tools/execute` interception, transparently covering Host plane (`sdk`, `headless`), Preset plane (`sdk-preset`, `web`, `desktop`, including `standard` and `ptc`), Direct calls, and PTC structured calls while passing remote `execHost` calls to upstream untouched. Cuts peak V8 heap by 63.9% and 8-worker rollout fleet RSS by 37.0% with strict 1:1 parity.
- **Off-heap non-blocking `OutputCollector` (`dsh-rust-optimize/subprocess`)**: wraps `ctx.subprocess.spawn()` non-intrusively (preserving upstream systemd-run scopes, Windows Job objects, and PTY containment) with an off-heap fixed ring buffer and coalesced background async spill writer, reducing Event Loop max lag by 66.8% during 32 MiB stdout floods.
- **Off-heap parallel BFS `@file` completion (`dsh-rust-optimize/file-reference`)**: wraps `ctx.fileReferences.list` with level-parallel Rayon BFS and pre-lowercased off-heap indexing, keeping exact upstream BFS selection, scoring tiers, and UTF-16 tie-breaks while cutting V8 heap retention by 97.5% and speeding up per-keystroke ranking by 6.94× on 20k-file repos.
- **In-process workspace file search (`dsh-rust-optimize/workspace-files`)**: wraps `ctx.workspaceFiles.search` to eliminate ripgrep subprocess spawns (including double single-threaded `--sort=path` respawns above `maxEntries`) and repeated JS ancestor-directory scans (1.56×–2.18× faster).
- **Linux cgroup v1/v2 quota-aware runtime & Rollout low-footprint mode**: detects `/sys/fs/cgroup/cpu.max` and `cpu.cfs_quota_us` quotas, adds `DSH_RUST_OPTIMIZE_PROFILE=rollout` (`1` Tokio worker / `2` blocking / `1..2` compute threads), exposes `nativeRuntimeProfile()`, adds zero-spawn 1-thread search fast paths, and runs throttled `malloc_trim(0)` after large search/spill allocations (`>= 4 MiB`).
- **Automated tag-driven npm publishing with provenance**: extended `.github/workflows/release-native.yml` with tag/version validation and a post-release `publish-npm` job supporting npm OIDC Trusted Publishing (and optional `NPM_TOKEN`), publishing to npm automatically after all 5 platform binaries and `SHA256SUMS.txt` are live on GitHub Releases. Added repository `AGENTS.md` documenting engineering invariants and the release SOP.

### Fixed
- Return the `ConnectionRpcResult` envelope for offloaded `forgePanel/revisit` RPC calls in `dsh-rust-optimize/history`.
- Atomically rename compiled `.node` binaries via a temp file in `scripts/build-native.mjs` so macOS arm64 rebuilds always receive a fresh inode and never trigger XNU vnode code-signature invalidation (`SIGKILL`).

## [0.3.1] - 2026-12-20

### Changed
- Migrated canonical repository, prebuilt release download URLs, and package metadata to [`omdsh-dev/dsh-rust-optimize`](https://github.com/omdsh-dev/dsh-rust-optimize).
- Added open-source community & governance documentation (`CONTRIBUTING.md`, `CONTRIBUTING_ZH.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, `CHANGELOG_ZH.md`, bilingual GitHub Issue form, and PR template).

## [0.3.0] - 2026-12-19

### Added
- **Full DSH session optimization suite in one package**: exported `./persistence`, `./query`, and `./history` alongside `.`, `./native`, and `./projcache`, bundled via `tsdown` (`tsdown.config.mjs`) so all 6 entrypoints load under plain Node.js 22/24 without `tsx`.
- **Unified Rust `zstd_frames` store (contract `v3`)**: moved `frames` and `frame_meta` SQLite tables into `NativeSessionIndexStore` (`getFrameMetaSync`, `getFrameSpansSync`, `appendFrameSpansSync`, `replaceFrameSpansSync`) with ref-counted shared handle ownership across `persistence.ts` and `frames.ts` — eliminating the duplicate Node `DatabaseSync` connection on `session-index.next.sqlite`.

### Fixed
- Disposed `FrameIndex` and `HistoryWindow` SQLite handles before temp directory cleanup in `tests/window.spec.ts` to avoid Windows `EBUSY` unlink errors.
- Switched `tsdown.config.ts` to `tsdown.config.mjs` so git-dependency `pnpm prepare` succeeds when the pnpm store resides under a `node_modules` directory.

## [0.2.0] - 2026-12-19

### Added
- **5-platform prebuilt `.node` auto-release & `postinstall` fetcher**: added `.github/workflows/release-native.yml` (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64` + `SHA256SUMS.txt`) and `scripts/fetch-prebuilt.mjs` with SHA-256 verification, Linux musl skip, and `dlopen()` contract verification.
- **Rust `NativeSessionIndexStore` (contract `v2`)**: off-event-loop SQLite storage for `session-index.next.sqlite` (`diffCorpusAsync`, `catalogRowsJsonAsync`, `upsertSingleSync`, `applyDeltaSync`, `replaceAllSync`), eliminating 11k-row V8 `Map`s.
- **Linux glibc `nativeTrimAllocator()`**: safe `malloc_trim(0)` wrapper releasing unused top-of-heap memory back to the OS.
- **Consumer-friendly adaptive thread pools**: bounded Tokio (`(cpus / 2).clamp(1, 2)` workers, `cpus.clamp(2, 4)` blocking) and Rayon (`(cpus / 2).clamp(1, 4)` default, `DSH_RUST_OPTIMIZE_THREADS` `1..=16` override).

## [0.1.0] - 2026-12-19

### Added
- Initial standalone open-source release of `dsh-rust-optimize` (Apache-2.0) with Rust N-API v3 acceleration primitives (`nativeScanCorpus`, `nativeScanZstdFrameSpans`, `nativeDecodeZstdFrames`, `nativeReadWindowFrames`, `nativeReadZstdJsonlArray`, `NativeColdCache`, `NativeSessionSearchEngine`) and drop-in lazy `dsh-rust-optimize/projcache` (`RustSessionProjectionCache` + `NativeProjCacheStore`).
- 3-OS GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`) covering Rust clippy/tests and 3-mode Vitest parity (native, disabled, missing `.node`).
