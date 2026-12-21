<div align="center">
  <h1>dsh-rust-optimize</h1>
  <p><b>Cut DeepSeek Harness (DSH) memory by up to 68% and eliminate cold-session &amp; sidebar stalls with a drop-in Rust N-API v3 engine — prebuilt for 5 platforms, zero Rust toolchain required.</b></p>

  <p>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml/badge.svg" /></a>
    <a href="https://www.npmjs.com/package/dsh-rust-optimize"><img alt="npm" src="https://img.shields.io/npm/v/dsh-rust-optimize" /></a>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/releases"><img alt="Release" src="https://img.shields.io/github/v/release/omdsh-dev/dsh-rust-optimize" /></a>
    <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" /></a>
    <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22-339933.svg" />
    <img alt="Rust N-API" src="https://img.shields.io/badge/Rust-N--API%20v3-dea584.svg" />
    <img alt="Platforms" src="https://img.shields.io/badge/prebuilt-linux%20%7C%20macOS%20%7C%20win-blue.svg" />
  </p>

  <p>
    English · <a href="./README_ZH.md">中文文档</a> · <a href="./docs/USAGE.md"><b>Usage Guide</b></a> · <a href="./CHANGELOG.md">Changelog</a> · <a href="./CONTRIBUTING.md">Contributing</a> · <a href="./SECURITY.md">Security</a>
  </p>
</div>

---

## Performance & Memory Benchmarks

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/benchmarks-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/benchmarks-light.svg" />
    <img alt="dsh-rust-optimize performance and memory benchmarks" src="./docs/assets/benchmarks-light.svg" width="100%" />
  </picture>
</p>

### 1. Real-World Large-Corpus Deployment (11,600+ Persisted Sessions)

Measured on a live DeepSeek Harness Web instance with **11,600+ persisted sessions** and a full plugin stack (Linux x64, Node.js 24 LTS):

| Metric | Stock JS / `tsx` Baseline | With `dsh-rust-optimize` + Plain Node 24 | Impact |
| --- | ---: | ---: | ---: |
| **Steady-State Memory (`VmRSS`)** | 2,083 MB | **657–668 MB** | **-68.5% (~1.4 GB saved)** |
| **Startup Peak Memory (`VmHWM`)** | 5,268 MB | **1,600 MB** | **-69.6% (-3.6 GB peak)** |
| **Projection Cache Disk Footprint** | 698 MB (11.8k JSON files) | **15 MB** (Zstd SQLite) | **~46× smaller** |
| **Session Index Handles & Heap** | 2 SQLite FDs + 11k-row V8 `Map`s | **1 shared Rust handle (0 V8 `Map`s)** | **Zero duplicate handles** |
| **Background Native Threads** | Unbounded / high glibc arenas | **Adaptive 2–4 compute threads** | **Laptop-friendly** |

### 2. Isolated Micro-Benchmark (`session_projcache`: 2,000 v7 Checkpoint Files, ~95 MiB)

Linux x86_64, Node.js 24, release build (~48.5 KiB per JSON checkpoint):

| Operation | Lazy `NativeProjCacheStore` | Eager `loadAll()` Baseline | Speedup / Savings |
| --- | ---: | ---: | ---: |
| **Startup / Open** | **2.52 ms** | 176.84 ms | **70× faster (`O(1)` vs `O(N)`)** |
| **Startup V8 Heap Delta** | **~0 MiB** | +98.9 MiB (+189.4 MiB RSS) | **Eliminates boot heap spike** |
| **Cold Point Read (disk → Zstd → SQLite)** | **0.179 ms / read** | — | Sub-0.2 ms on demand |
| **Warm Off-Heap Rust LRU Hit** | **0.015 ms / read** | — | 15 µs, zero disk I/O |
| **Warm SQLite Zstd Hit (after restart)** | **0.017 ms / read** | — | 17 µs, zero JSON reads |
| **Off-Heap Footprint (50 × 48.5 KiB rows)** | **16 KB** (Zstd) | ~2.4 MB raw JSON | **~150× smaller** |

### 3. Sandboxed Benchmark / RL Rollout & Workspace Search Benchmarks

Measured with strict 1:1 upstream parity (Node.js 24, release LTO addon, Apple Silicon):

| Workload | Stock DSH (`rg` / JS) | With `dsh-rust-optimize` | Speedup / Savings |
| --- | ---: | ---: | ---: |
| **8-Worker Rollout Fleet Peak RSS** (5k files, 5×`glob` + 5×`grep` each) | 749 MiB | **472 MiB** (`rollout 1t`) | **-37.0% RSS (-277 MiB)** |
| **8-Worker Rollout Peak V8 Heap / Worker** | 24.4 MiB | **8.8 MiB** | **-63.9% V8 heap** |
| **Single `glob` (`--sort=modified`, 5,000 files)** | 11.9 ms | **8.3 ms** | **1.43× faster** |
| **Single `grep` (5,000 matches, 1.98 MiB NDJSON)** | 55.2 ms (all cores) | **33.4 ms** (4 threads) | **1.65× faster** |
| **32 MiB Subprocess stdout Flood (Event Loop Max Lag)** | 3.76 ms | **1.25 ms** | **-66.8% lag (3.0× smoother)** |
| **`@file` Autocomplete Index (20,401 entries)** | 23.6 ms (+1.2 MiB V8) | **16.0 ms (+0.03 MiB V8)** | **1.47× faster, -97.5% V8 heap** |
| **`@file` Per-Keystroke Fuzzy Ranking (20,401 entries)** | 3.54 ms | **0.51 ms** | **6.94× faster (sub-ms)** |
| **`workspaceFiles.search` (20k files, over-cap two-pass)** | 40.7 ms | **18.7 ms** | **2.18× faster** |

---

## What It Accelerates

Eight drop-in Cordis plugins target both large-corpus session overhead and dense benchmark / RL rollout & workspace search hot paths:

| Bottleneck in Stock DSH | Plugin Export | How Rust Solves It |
| --- | --- | --- |
| **Slow boot & 1+ GB startup heap** from eager `loadAll()` across thousands of checkpoint files | `dsh-rust-optimize/projcache` | Lazy `O(1)` reads over Zstd-compressed SQLite + 32 MiB off-heap Rust LRU + 64-entry V8 hot LRU |
| **Sidebar stalls & 11k-row V8 `Map`s** during session listing refreshes | `dsh-rust-optimize/persistence` | Parallel Rayon corpus diffing + Rust `NativeSessionIndexStore` + periodic Linux `malloc_trim(0)` |
| **UI freezes on global search** and repeated cold-log decompression | `dsh-rust-optimize/query` | Off-event-loop bundled `rusqlite` FTS5 (`unicode61`, schema v8) + bounded off-heap Zstd `NativeColdCache` |
| **Hangs when opening 200-turn cold sessions** from whole-log decode | `dsh-rust-optimize/history` | Streaming reverse Zstd window paging + shared Rust `zstd_frames` store + cold metadata RPC fast paths |
| **`glob` / `grep` subprocess spawns, 20 MiB stdout pipes & NDJSON `JSON.parse`** | `dsh-rust-optimize/search-tools` | In-process ripgrep crates (`ignore` + `grep-regex` + `grep-searcher`) via global `tools/execute` (covers Host, Preset, Direct & PTC; remote `execHost` passes through) |
| **Blocking `fs.writeSync` & `Buffer.concat` on large `bash` stdout floods** | `dsh-rust-optimize/subprocess` | Non-intrusive `ctx.subprocess.spawn` wrapper with off-heap fixed ring buffer + coalesced background async spill writer |
| **Single-threaded JS BFS & 50k-path sorting on every `@file` keystroke** | `dsh-rust-optimize/file-reference` | Off-heap level-parallel Rayon BFS + pre-lowercased index + exact 1:1 upstream scoring & UTF-16 tie-break |
| **Double `rg --files` spawns & repeated ancestor scans in `workspaceFiles.search`** | `dsh-rust-optimize/workspace-files` | In-process `ignore` walk + deduplicated ancestor inference + deterministic shallow-first top-K sort |

---

## Architecture

```text
                         ┌────────────────────────────────────────────────┐
                         │  DSH Host Process (Node.js 22/24 / V8)         │
                         │                                                │
                         │  Session Suite:                                │
                         │  • /projcache       (lazy projection cache)    │
                         │  • /persistence     (incremental listing idx)  │
                         │  • /query           (FTS5 + cold cache query)  │
                         │  • /history         (windowed reads + fastRPC) │
  dsh-rust-optimize ────▶│  Tools & Workspace Suite:                      │
                         │  • /search-tools    (in-proc glob/grep)        │
                         │  • /subprocess      (off-heap ring + spill)    │
                         │  • /file-reference  (off-heap @file BFS/rank)  │
                         │  • /workspace-files (in-proc workspace search) │
                         │  • /native          (contract-verified bridge) │
                         └───────────────────────┬────────────────────────┘
                                                 │ N-API (contract v5; fallback → pure Node.js)
                         ┌───────────────────────▼────────────────────────┐
                         │  dsh-rust-optimize-native (.node)              │
                         │  • Cgroup-aware Tokio (1..2w) + Rayon (1..4)   │
                         │  • Rollout low-footprint preset + malloc_trim  │
                         │  • Ripgrep crates (ignore/grep-regex/searcher) │
                         │  • Off-heap Zstd LRU & subprocess ring buffers │
                         │  • Bundled SQLite (WAL + FTS5 + frame-store)   │
                         └───────────────────────┬────────────────────────┘
                                                 │ 100% upstream-compatible storage & I/O
                         ┌───────────────────────▼────────────────────────┐
                         │  JSONL/Zstd logs, session-index.next.sqlite,   │
                         │  session_projcache, workspace trees, spill     │
                         └────────────────────────────────────────────────┘
```

### Cgroup-Aware & Rollout-Ready Adaptive Threading

Most native modules blindly spawn `num_cpus` threads—spinning up laptop fans on 4-core machines and exploding threads/glibc arenas across dense Docker/K8s RL rollout containers. `dsh-rust-optimize` reads Linux **cgroup v1/v2 CPU quotas** (`/sys/fs/cgroup/cpu.max`, `cpu.cfs_quota_us`) and caps every pool conservatively:

| Pool | Default Formula | `DSH_RUST_OPTIMIZE_PROFILE=rollout` | 4-Core Laptop | 64–192 Core Server | Override |
| --- | --- | --- | ---: | ---: | --- |
| **Tokio async workers** | `(cpus / 2).clamp(1, 2)` | `1` | 2 | 2 (1 in rollout) | — |
| **Tokio blocking I/O** | `cpus.clamp(2, 4)` | `2` | 4 | 4 (2 in rollout) | — |
| **Rayon / Search compute** | `(cpus / 2).clamp(1, 4)` | `(cpus / 2).clamp(1, 2)` | 2 | 4 (2 in rollout) | `DSH_RUST_OPTIMIZE_THREADS` (`1..=16`) |

---

## Safety, Reliability & Zero-Risk Adoption

- **ABI Contract-Signature Guard**: Before any native call is dispatched, `src/native.ts` checks `nativeContractSignature()` (`v5`) and every required export symbol. Stale or mismatched `.node` binaries are rejected before touching native memory.
- **Supply-Chain Verified Prebuilt Binaries**: Every tagged GitHub Release compiles `.node` addons in GitHub Actions for **Linux x64/arm64 (glibc >= 2.28 via `manylinux_2_28`)**, **macOS arm64/x64 (>= 11.0)**, and **Windows x64**. `postinstall` verifies SHA-256 against `SHA256SUMS.txt` and validates `dlopen()` on a temp file before atomic rename.
- **100% Lossless Pure-Node Fallback**: Offline, on Linux musl, or with `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1`? Every plugin falls back cleanly to pure Node.js / upstream implementations (`node:sqlite` + lazy per-record reads, never calling `loadAll()`). Every PR is tested across all 3 runtime modes (native / disabled / missing `.node`) on Linux, macOS, and Windows.
- **Zero Lock-In & Authoritative Data Integrity**: Authoritative JSONL/Zstd session logs are never modified. Tool inputs, outputs, error codes, sorting, and spill files maintain strict 1:1 parity with upstream DSH. Projection caches mirror upstream v7 JSON by default (`mirrorJsonFiles: true`) and enforce strict `^[a-zA-Z0-9_-]+$` key validation plus private `0600`/`0700` file permissions on Unix.
- **Strict Rust Static Discipline**: Zero `unwrap()`, `expect()`, undocumented `unsafe`, `todo!()`, or `dbg!()` allowed (`#![deny(...)]` enforced via `cargo clippy --all-targets -- -D warnings`).

---

## Get Started

Install into your DSH profile in one command — `cordis.patch.yml` **automatically enables all 8 Rust acceleration plugins** (`projcache`, `persistence`, `query`, `history`, `search-tools`, `subprocess`, `file-reference`, `workspace-files`) out of the box with zero manual path editing (optional UI/workspace hooks stay silently idle on headless profiles), and `postinstall` automatically fetches & verifies the prebuilt native binary:

```bash
dsh plugin --profile web add dsh-rust-optimize
```

> Using `--profile desktop` or another profile? Replace `web` with your profile name (for Desktop, quit the app first). For monorepo/programmatic usage, run `pnpm add dsh-rust-optimize` (or install directly from GitHub via `github:omdsh-dev/dsh-rust-optimize`).

- 👉 **[Usage & Configuration Guide (`docs/USAGE.md`)](./docs/USAGE.md)** — Auto-activated bundle details, per-plugin overrides, Linux memory flags, all config options, environment variables, and programmatic API.
- 👉 **[Contributing Guide (`CONTRIBUTING.md`)](./CONTRIBUTING.md)** — Local Rust/TS build, pre-PR verification gates, and release workflow.
- 👉 **[Security Policy (`SECURITY.md`)](./SECURITY.md)** — Security boundaries and private vulnerability reporting.

## License

[Apache-2.0](./LICENSE)
