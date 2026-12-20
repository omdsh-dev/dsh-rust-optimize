# Changelog

English | [中文](./CHANGELOG_ZH.md)

All notable changes to `dsh-rust-optimize` are documented in this file.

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
