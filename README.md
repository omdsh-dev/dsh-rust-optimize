<div align="center">
  <h1>dsh-rust-optimize</h1>
  <p><b>Cut DeepSeek Harness (DSH) memory by up to 68%, accelerate search, git snapshots, image attachments &amp; persistence hot paths with an in-process Rust N-API v6 engine, and scale RL rollouts to 2.3 MB/container with a zero-skew Rust execution plane.</b></p>

  <p>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/omdsh-dev/dsh-rust-optimize/actions/workflows/ci.yml/badge.svg" /></a>
    <a href="https://www.npmjs.com/package/dsh-rust-optimize"><img alt="npm" src="https://img.shields.io/npm/v/dsh-rust-optimize" /></a>
    <a href="https://github.com/omdsh-dev/dsh-rust-optimize/releases"><img alt="Release" src="https://img.shields.io/github/v/release/omdsh-dev/dsh-rust-optimize" /></a>
    <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" /></a>
    <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22-339933.svg" />
    <img alt="Rust N-API" src="https://img.shields.io/badge/Rust-N--API%20v6-dea584.svg" />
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

### 4. Rust Remote Execution Plane (`dsh-exec-agent` for RL & Isolated Sandboxes)

Measured on Linux x64, Node.js 24 LTS, release binary (`842 KB`, bounded `<= 7` threads) over a multiplexed Unix socket (`0600`) with **100% bit-for-bit `headless` tool parity** (`write`, `read`, `edit`, `bash`):

| Workload / Footprint | Stock Local Node DSH | With `dsh-exec-agent` (Unix Socket) | Speedup / Savings |
| --- | ---: | ---: | ---: |
| **Per-Container Execution Footprint (`VmRSS`)** | ~267 MB (`headless` Node) | **2.27–2.52 MB** (10 containers = **22 MB**) | **~105× smaller / container** |
| **`fs.readText` (200× avg)** | 144 µs | **86 µs** | **1.67× faster** |
| **`fs.writeText` + `fs.editText` (50× avg)** | 0.94 ms | **0.43 ms** | **2.19× faster** |
| **`subprocess.spawn` (`sh -c "echo ok"`, 30× avg)** | 4.53 ms | **1.26 ms** | **3.60× faster** |
| **10 MiB stdout Flood Collect (`maxBytes: 4096`)** | 15.7 ms | **11.4 ms** (stays in-container) | **1.38× faster, zero wire bloat** |
| **Real Linux PTY Spawn + `echo` Roundtrip** | 33.6 ms (`node-pty`) | **12.4 ms** (pure Rust `openpty`) | **2.71× faster** |
| **4-Turn Real `dsh --profile headless` (`write`/`read`/`edit`/`bash`)** | 267.4 MB peak / 1,418 ms | **258.7 MB peak / 1,419 ms** | **Bit-for-bit identical output** |

---

## What It Accelerates

**10 auto-activated in-process N-API v6 plugins** (`cordis.patch.yml`) + **opt-in `persistence-sqlite`** + **3 out-of-process Rust execution plane plugins** (`exec.cordis.patch.yml`, now with built-in 0-fork `search.*` RPCs):

| Bottleneck in Stock DSH | Plugin Export | How Rust Solves It |
| --- | --- | --- |
| **Slow boot & 1+ GB startup heap** from eager `loadAll()` across thousands of checkpoint files | `dsh-rust-optimize/projcache` | Lazy `O(1)` reads over Zstd-compressed SQLite + 32 MiB off-heap Rust LRU + 64-entry V8 hot LRU |
| **Sidebar stalls, 11k-row V8 `Map`s & per-append libuv Zstd overhead** | `dsh-rust-optimize/persistence` | Parallel Rayon corpus diffing + Rust `NativeSessionIndexStore` + reusable thread-local Rust Zstd `CCtx` atomic appends + periodic Linux `malloc_trim(0)` |
| **Main-thread synchronous `zstdCompressSync` on DSH 0.3.0 SQLite persistence** *(opt-in)* | `dsh-rust-optimize/persistence-sqlite` | Wraps `@deepseek-ai/dsh-session-persistence-sqlite` with batch thread-local Rust Zstd row encoding + periodic allocator trim |
| **UI freezes on global search** and repeated cold-log decompression | `dsh-rust-optimize/query` | Off-event-loop bundled `rusqlite` FTS5 (`unicode61`, schema v8) + bounded off-heap Zstd `NativeColdCache` |
| **Hangs when opening 200-turn cold sessions** from whole-log decode | `dsh-rust-optimize/history` | Streaming reverse Zstd window paging + shared Rust `zstd_frames` store + cold metadata RPC fast paths |
| **`glob` / `grep` subprocess spawns, 20 MiB stdout pipes & NDJSON `JSON.parse`** | `dsh-rust-optimize/search-tools` | In-process ripgrep crates (`ignore` + `grep-regex` + `grep-searcher`) via global `tools/execute`; automatically routes over 1 RPC to `dsh-exec-agent` when running against a remote execution plane |
| **Blocking `fs.writeSync` & `Buffer.concat` on large `bash` stdout floods** | `dsh-rust-optimize/subprocess` | Non-intrusive `ctx.subprocess.spawn` wrapper with off-heap fixed ring buffer + coalesced background async spill writer |
| **Single-threaded JS BFS & 50k-path sorting on every `@file` keystroke** | `dsh-rust-optimize/file-reference` | Off-heap level-parallel Rayon BFS + pre-lowercased index + exact 1:1 upstream scoring & UTF-16 tie-break (plus `exec-agent` RPC routing for remote containers) |
| **Double `rg --files` spawns & repeated ancestor scans in `workspaceFiles.search`** | `dsh-rust-optimize/workspace-files` | In-process `ignore` walk + deduplicated ancestor inference + deterministic shallow-first top-K sort (plus `exec-agent` RPC routing for remote containers) |
| **3–4 `git` subprocess spawns & `.git/index` copies on every turn** | `dsh-rust-optimize/workspace-changes` | Pure-Rust zero-fork Git worktree snapshots (`gix-index` + `gix-odb` + `ignore`) + Myers unified diff (`similar`) + SHA-1 capture fallback for non-git dirs |
| **30–80 MB resident `libvips` / `sharp` memory & glibc arena fragmentation** | `dsh-rust-optimize/attachment-image` | Drop-in `AttachmentStore` using pure Rust (`image` + SIMD `fast_image_resize` + static `webp`), eliminating `sharp` and `libvips-cpp.so` from Node.js memory completely |
| **~200 MB Node RSS per RL sandbox container & train–serve skew risk** *(opt-in)* | `dsh-rust-optimize/exec-client` + `/exec-fs` + `/exec-subprocess` | Replaces `ctx.fs` & `ctx.subprocess` (including real Linux PTY `spawnTerminal` and built-in 0-fork `search.*` RPCs) over Unix socket / TCP+Token to a **2.7 MB binary / 2.3–4.5 MB RSS** Rust `dsh-exec-agent` while keeping official DSH `agent-loop`, prompts, and tools unmodified |

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/architecture-light.svg" />
    <img alt="dsh-rust-optimize dual-plane architecture diagram" src="./docs/assets/architecture-light.svg" width="100%" />
  </picture>
</p>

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
