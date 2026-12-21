# AGENTS.md

Repository guide for AI coding agents and maintainers working on `dsh-rust-optimize`.

## 1. Architecture & Non-Negotiable Invariants

`dsh-rust-optimize` is an Apache-2.0 Rust N-API (`contract v5`) acceleration engine + 8 drop-in Cordis plugins for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness):

- **Session suite**: `./projcache`, `./persistence`, `./query`, `./history`
- **Tool & workspace suite**: `./search-tools` (`glob`/`grep`), `./subprocess` (`OutputCollector`), `./file-reference` (`@file`), `./workspace-files` (`workspaceFiles.search`)
- **Bridge & root**: `.` (`src/index.ts`), `./native` (`src/native.ts`)

Always enforce these invariants:
1. **Strict 1:1 upstream DSH parity**: Pure acceleration only—never alter tool input/output schemas, error codes (`SEARCH_*`, `ToolArgsError`, `RemoteError`), sorting order, overflow/truncation behavior, spill recovery files, or sandbox boundaries.
2. **100% lossless pure-Node fallback**: Every plugin must degrade seamlessly when the `.node` addon is missing, disabled (`DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1`), or fails contract verification.
3. **Contract-signature safety**: Any breaking or additive N-API export change MUST bump `NATIVE_CONTRACT_SIGNATURE` in `native/src/lib.rs` and `EXPECTED_NATIVE_CONTRACT_SIGNATURE` in `src/native.ts` together.
4. **Rust static discipline**: `native/Cargo.toml` denies `unwrap_used`, `expect_used`, `undocumented_unsafe_blocks`, `dbg_macro`, `todo`, `unimplemented`, and `unsafe_op_in_unsafe_fn`. Keep `cargo clippy --all-targets -- -D warnings` at zero warnings.
5. **Cross-platform hygiene**:
   - Dispose/close SQLite and file handles before removing temp dirs in tests (Windows `EBUSY`).
   - Always write/copy compiled `.node` binaries via a temp file + atomic `renameSync` (prevents macOS arm64 XNU vnode code-signature `SIGKILL`).
   - All 10 `lib/*.js` entrypoints must import cleanly under plain Node 22/24 without `tsx`.
6. **Never commit build artifacts**: Keep `lib/`, `native/target/`, and `native/*.node` untracked and covered by `.gitignore`.

## 2. Pre-PR & Pre-Release Verification Gate

Run all checks locally before opening a PR or cutting a release tag:

```bash
# 1. Rust formatting, clippy (0 warnings), and unit tests
(cd native && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test)

# 2. Build native addon + TypeScript bundles + typecheck
pnpm run build:native
pnpm run build
pnpm run typecheck

# 3. Plain-Node ESM smoke test across all 10 published entrypoints
node -e 'for (const e of ["index","native","projcache","persistence","query","history","search-tools","subprocess","file-reference","workspace-files"]) { await import(`./lib/${e}.js`); console.log("OK:", e); }'

# 4. Full Vitest suite across all 3 runtime modes
pnpm test
DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1 pnpm test
DSH_RUST_OPTIMIZE_NATIVE_PATH=/nonexistent/missing.node pnpm test

# 5. Package manifest check
pnpm pack --dry-run
git diff --check
```

## 3. Tag-Driven Release & Automatic npm Publishing

**Policy**: Never push a release tag (`v*`) or run `npm publish` unless explicitly instructed by the maintainer.

Releases are fully automated via [`.github/workflows/release-native.yml`](./.github/workflows/release-native.yml) whenever a SemVer tag `vX.Y.Z` (or prerelease `vX.Y.Z-rc.1`) is pushed.

### Standard Release Checklist

1. **Sync `main` and prepare the release commit**:
   - Bump `"version"` in `package.json` to `X.Y.Z`.
   - Bump `version` in `native/Cargo.toml` to `X.Y.Z` and refresh `native/Cargo.lock` (`(cd native && cargo check)`).
   - Move `[Unreleased]` notes under `## [X.Y.Z] - YYYY-MM-DD` in both `CHANGELOG.md` and `CHANGELOG_ZH.md`.
   - Run the full verification gate in Section 2.
2. **Push to `main` and verify 3-OS CI is green**:
   - Push the release commit (or merge the release PR) to `main`.
   - Confirm `.github/workflows/ci.yml` passes on `ubuntu-latest`, `macos-latest`, and `windows-latest`.
3. **Create and push the annotated SemVer tag**:
   ```bash
   git tag -a vX.Y.Z -m "dsh-rust-optimize vX.Y.Z"
   git push origin vX.Y.Z
   ```
4. **What CI does automatically on `v*` tag push** (`.github/workflows/release-native.yml`):
   1. `validate`: Verifies the tag is valid SemVer and matches `v${package.json.version}` (fails fast on mismatch). Routes prerelease versions (`*-*`) to npm dist-tag `next`, stable versions to `latest`.
   2. `build`: Compiles & tests prebuilt `.node` addons for all 5 platforms (`linux-x64` & `linux-arm64` inside `quay.io/pypa/manylinux_2_28_*` with an enforced `GLIBC <= 2.28` `readelf -V` check matching Node 22/24's glibc floor; `darwin-arm64` & `darwin-x64` with `MACOSX_DEPLOYMENT_TARGET=11.0`; `win32-x64` MSVC).
   3. `release`: Generates `SHA256SUMS.txt` and creates/updates the GitHub Release `vX.Y.Z` **before** npm publication so `postinstall` (`scripts/fetch-prebuilt.mjs`) immediately finds matching binaries.
   4. `publish-npm`: Builds & verifies all 10 `lib/*.js` entrypoints, checks if `dsh-rust-optimize@X.Y.Z` is already on npm (idempotent skip if present), and publishes with `npm publish --provenance --access public --tag <latest|next>`.

### npm Authentication Configuration (One-Time Setup)

- **Primary (Recommended): npm OIDC Trusted Publishing** (no long-lived token secret required):
  - In `https://www.npmjs.com/package/dsh-rust-optimize/access` → **Trusted Publisher** → **GitHub Actions**:
    - **Organization or user**: `omdsh-dev`
    - **Repository**: `dsh-rust-optimize`
    - **Workflow filename**: `release-native.yml`
    - **Environment**: *(leave blank)*
  - `publish-npm` grants `id-token: write`, ensures `npm >= 11.5.1`, and does not inject an empty `NODE_AUTH_TOKEN` into `.npmrc`.
- **Optional fallback**: If a `NPM_TOKEN` GitHub Actions repository secret is configured, `publish-npm` automatically uses it; once Trusted Publishing is active, delete `NPM_TOKEN` so publishes stay tokenless.
- **Manual re-run / repair**: Trigger `.github/workflows/release-native.yml` via `workflow_dispatch` with `tag: vX.Y.Z` (and optionally `skip_npm: true` to refresh only GitHub Release assets).
