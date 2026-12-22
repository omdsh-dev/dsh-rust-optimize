# Usage & Configuration Guide

English | [中文使用指南](./USAGE_ZH.md) · [README](../README.md)

This guide covers installing `dsh-rust-optimize`, enabling its eight Cordis plugins in your DeepSeek Harness (DSH) profile, tuning runtime flags (including dense sandboxed benchmark / RL rollout containers), and using the programmatic `dsh-rust-optimize/native` API.

---

## 1. Installation

### Option A — One-Command DSH Profile Bundle Install (Recommended, Zero Rust Toolchain)

Install directly into your DSH profile (e.g. `web`, `desktop`, `tui`):

```bash
dsh plugin --profile web add dsh-rust-optimize
```

This single command:
1. Verifies DSH compatibility (`engines.dsh`: `>=0.3.0-rc.1 <=0.3.0`).
2. Downloads and verifies the prebuilt native `.node` binary during `postinstall` (no Rust toolchain needed).
3. Automatically registers the package's built-in [`cordis.patch.yml`](../cordis.patch.yml), **activating all 8 Rust acceleration plugins (`projcache`, `persistence`, `query`, `history`, `search-tools`, `subprocess`, `file-reference`, `workspace-files`) out of the box** using DSH's cross-platform `dshHomePath(...)` helper — no manual path configuration required.

> For standalone Node / monorepo consumption, install with `pnpm add dsh-rust-optimize` (or `github:omdsh-dev/dsh-rust-optimize`).

During `postinstall`, [`scripts/fetch-prebuilt.mjs`](../scripts/fetch-prebuilt.mjs) automatically downloads the matching prebuilt `.node` addon from [GitHub Releases](https://github.com/omdsh-dev/dsh-rust-optimize/releases) for:
- `linux-x64` (glibc >= 2.28, `manylinux_2_28`), `linux-arm64` (glibc >= 2.28, `manylinux_2_28`)
- `darwin-arm64`, `darwin-x64`
- `win32-x64`

It verifies the SHA-256 checksum against `SHA256SUMS.txt` and validates `dlopen()` + the v5 contract signature before moving the binary into `native/`. If offline, on Linux musl, or on an unsupported target, `postinstall` exits 0 cleanly and falls back to pure Node.js.

To manually trigger a prebuilt download later:

```bash
pnpm run fetch:native
```

### Verify Native Acceleration Is Active

```bash
node -e 'import("dsh-rust-optimize/native").then(m => console.log({ loaded: m.isNativeLoaded(), sig: m.getNativeContractSignature() }))'
```

Expected output when native acceleration is loaded:

```js
{
  loaded: true,
  sig: 'dsh-rust-optimize-native:v5:corpus|frames|window|cold-cache|search|projcache|session-index|frame-store|trim|runtime-profile|search-tools|output-collector|file-reference|workspace-search'
}
```

### Option B — Build from Source

Requires **Node.js `>= 22`**, **pnpm `>= 10`**, and **Rust stable** (`cargo`, `rustfmt`, `clippy`):

```bash
DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1 pnpm install
pnpm run build:native   # compiles native/dsh_rust_optimize_native.node
pnpm run build          # emits .d.ts (tsc) + plain-Node ESM bundles (tsdown) -> lib/
pnpm run typecheck
pnpm test
```

---

## 2. DSH Profile Configuration (`cordis.patch.yml`)

### Default Behavior: Full 8-Plugin Suite Auto-Activated

When installed via `dsh plugin --profile <name> add dsh-rust-optimize`, the bundled [`cordis.patch.yml`](../cordis.patch.yml) **already mounts all 8 plugins automatically** — you do **not** need to edit your profile's `cordis.patch.yml` to get the full memory & speed improvements:

| Bundle Row ID | Plugin | What It Replaces / Adds |
| --- | --- | --- |
| `session-projection-cache-rust` | `dsh-rust-optimize/projcache` | Replaces `session-projection-cache` (lazy `O(1)` Zstd SQLite + 32 MiB off-heap LRU) |
| `session-persistence-rust` | `dsh-rust-optimize/persistence` | Replaces `session-persistence-jsonl` (incremental Rayon index on `session-index.next.sqlite`) |
| `session-query-rust` | `dsh-rust-optimize/query` | Replaces `session-query-sqlite` (lazy `openAt: first-search` Rust FTS5 + 64 MiB Zstd cold cache) |
| `session-history-rust` | `dsh-rust-optimize/history` | Adds reverse-windowed cold history, shared `zstd_frames` store, and fast cold metadata RPCs |
| `search-tools-rust` | `dsh-rust-optimize/search-tools` | Intercepts local `glob` / `grep` via global `tools/execute` (covers Host, Preset `standard`/`ptc`, Direct & PTC) |
| `subprocess-output-rust` | `dsh-rust-optimize/subprocess` | Wraps `ctx.subprocess.spawn` `OutputCollector` with an off-heap ring buffer + non-blocking async spill writer |
| `file-reference-rust` | `dsh-rust-optimize/file-reference` | Wraps `ctx.fileReferences.list` with off-heap level-parallel BFS + exact 1:1 scorer |
| `workspace-files-rust` | `dsh-rust-optimize/workspace-files` | Wraps `ctx.workspaceFiles.search` with in-process `ignore` traversal + deduplicated ancestor matching |

`session-persistence-rust` and `session-history-rust` both point to `dshHomePath('session-index.next.sqlite')` and automatically share a **single ref-counted Rust SQLite connection** (`NativeSessionIndexStore`). Optional host hooks (`history`, `file-reference`, `workspace-files`) stay silently idle on headless/SDK profiles where their target service is not mounted.

### Customizing Settings or Disabling an Individual Plugin

To tune a setting (for example, switching `projcache` to SQLite-only compact mode with `mirrorJsonFiles: false`, or disabling one specific plugin while keeping the others), add an override to your profile's `cordis.patch.yml` (loaded after installed bundles). Remember Cordis replaces a row's entire `config` block when overridden, so restate the keys you want to keep:

```yaml
# Example A: enable SQLite-only compact projection cache (reclaims ~98% disk space)
- id: session-projection-cache-rust
  config:
    writeEveryEvents: 200
    writeIntervalMs: 5000
    hotCacheSize: 64
    offHeapMaxBytes: 33554432
    mirrorJsonFiles: false

# Example B: disable full-text search SQLite while keeping the 64 MiB off-heap cold cache
# - id: session-query-rust
#   config:
#     path: ':memory:'
#     openAt: never
#     coldCacheMaxBytes: 67108864
```

### Manual Wiring (Without Auto-Bundle Patch)

If you wire plugins manually inside a custom Cordis composition instead of installing `dsh-rust-optimize` as a DSH bundle, copy the exact 4-plugin block from [`cordis.patch.yml`](../cordis.patch.yml):

```yaml
# 1. Lazy Rust/SQLite+Zstd projection cache
- id: session-projection-cache
  disabled: true
- insert:
    - id: session-projection-cache-rust
      name: "dsh-rust-optimize/projcache"
      config:
        writeEveryEvents: 200
        writeIntervalMs: 5000
        hotCacheSize: 64
        offHeapMaxBytes: 33554432

# 2. Incremental Rust-indexed JSONL session listing
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-rust
      name: "dsh-rust-optimize/persistence"
      config:
        root: !!js dshHomePath('sessions')
        corpusRoot: !!js dshHomePath('sessions')
        indexPath: !!js dshHomePath('session-index.next.sqlite')

# 3. Off-event-loop Rust FTS5 search + off-heap Zstd cold cache
- id: session-query-sqlite
  disabled: true
- insert:
    - id: session-query-rust
      name: "dsh-rust-optimize/query"
      config:
        path: !!js dshHomePath('session-search.sqlite')
        openAt: first-search
        coldCacheMaxBytes: 67108864

# 4. Reverse windowed cold history + shared zstd_frames store + fast cold RPCs
- insert:
    - id: session-history-rust
      name: "dsh-rust-optimize/history"
      config:
        cacheRoot: !!js dshHomePath('storages', 'session_projcache', 'sessions')
        indexPath: !!js dshHomePath('session-index.next.sqlite')
        openingMaxMessages: 200
        maxOpeningBytes: 524288
```

---

## 3. Recommended Runtime Flags (Linux, High-Core Hosts & RL Rollout Sandboxes)

To achieve the full **-68.5% steady-state RSS** measured on large Linux deployments, pair `dsh-rust-optimize` with plain Node 24 launch settings:

```bash
export MALLOC_ARENA_MAX=2                         # keeps glibc from retaining dozens of 64 MiB thread arenas
export NODE_OPTIONS="--max-old-space-size=2048"   # replaces oversized container defaults so V8 GC stays proactive
node apps/cli/lib/bin.js web                      # precompiled Node 24 ESM launch (zero tsx/esm overhead)
```

For **dense sandboxed Benchmark / RL Rollout fleets** (e.g. 32–256 concurrent DSH workers per host), enable the low-footprint rollout preset:

```bash
export DSH_RUST_OPTIMIZE_PROFILE=rollout          # caps Tokio to 1w/2b and Rayon/search to 1..2 threads
export DSH_RUST_OPTIMIZE_THREADS=1                # optional: zero-spawn 1-thread glob/grep fast path for maximum worker density
export MALLOC_ARENA_MAX=2
```

All 10 entrypoints of `dsh-rust-optimize` are pre-bundled for plain Node.js 22/24 ESM so no TypeScript loader (`tsx`) is required at runtime.

---

## 4. Configuration Reference

### `dsh-rust-optimize/projcache`

| Option | Default | Description |
| --- | --- | --- |
| `writeEveryEvents` | `200` | Dirty event count threshold for write-behind checkpoints |
| `writeIntervalMs` | `5000` | Maximum dirty interval (ms) before write-behind flush |
| `storageRoot` | `$DSH_HOME/storages` or `~/.dsh/storages` | Root directory containing `session_projcache/sessions/` |
| `cacheDbPath` | `<storageRoot>/session_projcache.rust.sqlite` | SQLite cache database path (or `:memory:`) |
| `hotCacheSize` | `64` | Maximum deserialized records retained in V8 heap |
| `offHeapMaxBytes` | `33554432` (32 MiB) | Bounded off-heap Rust LRU budget for Zstd-compressed rows |
| `mirrorJsonFiles` | `true` | Atomically mirror writes to `<id>.json` for full upstream compatibility |

### `dsh-rust-optimize/persistence`

| Option | Required | Description |
| --- | :---: | --- |
| `root` | Yes | JSONL session root passed to the wrapped upstream backend |
| `corpusRoot` | Yes | Session corpus directory walked by the incremental index (usually equals `root`) |
| `indexPath` | Yes | SQLite path for `session-index.next.sqlite` (shared with `history`) |
| `compression` | No | Optional upstream JSONL compression mode |
| `listConcurrency` | No | Optional upstream concurrency override during full rebuilds |

### `dsh-rust-optimize/query`

Extends upstream `@deepseek-ai/dsh-session-query-sqlite` `Config` with:

| Option | Default | Description |
| --- | --- | --- |
| `includeSubagents` | `false` | Whether `listSessions()` includes subagent sessions |
| `hideArchived` | `true` | Exclude archived session IDs reported by `workspaceRegistry` |
| `coldCacheMaxBytes` | `67108864` (64 MiB) | Bounded off-heap Rust Zstd cold-session cache budget (`0` disables) |

### `dsh-rust-optimize/history`

| Option | Default | Description |
| --- | --- | --- |
| `cacheRoot` | — | Path to `<storageRoot>/session_projcache/sessions` |
| `indexPath` | — | Shared `session-index.next.sqlite` path for `zstd_frames` spans |
| `openingMaxMessages` | `500` (bundle sets `200`) | Maximum messages loaded in the initial cold opening window |
| `maxOpeningBytes` | `0` (bundle sets `524288`) | Byte cap for the initial cold opening window (`0` = unlimited) |
| `maxWindowEvents` | `40000` | Hard cap on events decoded per windowed read |
| `maxWindowBytes` | `268435456` (256 MiB) | Hard cap on decompressed bytes per windowed read |
| `buildFramesOnOpen` | `false` | Whether to eagerly build `zstd_frames` spans on first open |
| `activation` | `"on-prompt"` | Cold-history Agent activation strategy (`"on-prompt"` or `"eager"`) |

### `dsh-rust-optimize/search-tools`

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Toggle in-process Rust `glob` / `grep` interception |
| `rawOutputMaxBytes` | `20000000` (20 MB) | Equivalent raw ripgrep stdout overflow cap |
| `stderrMaxBytes` | `65536` (64 KiB) | Retained diagnostic stderr excerpt cap |
| `threads` | cgroup-aware auto | Optional explicit worker thread override (`1..=16`) |

### `dsh-rust-optimize/subprocess`

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Toggle off-heap `NativeOutputCollector` wrapping on `ctx.subprocess.spawn` |
| `spillDir` | lazy `0700` tmpdir | Optional private directory override for overflow spill files |

### `dsh-rust-optimize/file-reference`

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Toggle off-heap Rust `@file` indexing on `ctx.fileReferences` |
| `maxResults` | upstream / `20` | Maximum ranked candidates returned per query |
| `maxEntries` | upstream / `50000` | Maximum indexed files and directories per workspace |
| `excludedDirectories` | upstream list | Directory basenames omitted from traversal |

### `dsh-rust-optimize/workspace-files`

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Toggle in-process Rust `workspaceFiles.search` acceleration |
| `maxResults` | upstream / `512` | Cap on returned matches |
| `maxEntries` | upstream / `100000` | Cap on listed files before deterministic path-sorted prefix |
| `timeoutMs` | upstream / `30000` | Search timeout deadline in milliseconds |
| `threads` | cgroup-aware auto | Optional explicit worker thread override (`1..=16`) |

### Opt-In Rust Remote Execution Plane (`exec-client` / `exec-fs` / `exec-subprocess`)

Use `exec.cordis.patch.yml` (Linux) when you want a shared Node.js DSH control plane to drive local or remote containers through the **842 KB / ~2.3 MB RSS** `dsh-exec-agent` binary with zero train–serve skew:

```bash
# 1. Build the Rust execution agent binary (outputs bin/dsh-exec-agent)
pnpm run build:exec

# 2. Local single-host headless test (auto-spawns dsh-exec-agent over private Unix socket)
dsh --profile headless --patch ./node_modules/dsh-rust-optimize/exec.cordis.patch.yml "your task"

# 3. Inside an RL / sandbox container (explicit Unix socket or authenticated TCP)
./bin/dsh-exec-agent --unix /run/dsh-exec/rollout-01.sock
# or across hosts:
DSH_EXEC_TOKEN="your-secret" ./bin/dsh-exec-agent --tcp 0.0.0.0:9440
```

| Plugin / Option | Default | Description |
| --- | --- | --- |
| `exec-client` → `endpoint` | — | Explicit `unix:/path/to/sock` or `tcp://host:port` target |
| `exec-client` → `token` | — | Optional shared secret verified in constant time during `hello` |
| `exec-client` → `autoSpawn` | `true` | Auto-spawn local `bin/dsh-exec-agent` when `endpoint` is omitted |
| `exec-client` → `agentBin` | `DSH_RUST_EXEC_BIN` / `bin/dsh-exec-agent` | Explicit path to the `dsh-exec-agent` binary |
| `exec-fs` → `cwd` | agent cwd | Default working directory in the remote execution world |
| `exec-fs` → `sameHostFs` | `true` if `autoSpawn`, else `false` | Enables `processPathFromHostPath` and local `watch()` when sharing the host filesystem |
| `exec-subprocess` | — | Implements `resolveExecutable`, `terminalEnvironment`, `spawn` (with in-container bounded `collect` + `0600` spill), and real Linux PTY `spawnTerminal` |

---

## 5. Environment Variables & Addon Resolution Order

| Variable | Effect |
| --- | --- |
| `DSH_RUST_OPTIMIZE_NATIVE_PATH` | Explicit path to a `.node` binary (checked first) |
| `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` | Force pure Node.js fallback mode (also honors `DSH_SESSION_OPTIMIZE_DISABLE_NATIVE=1`) |
| `DSH_RUST_OPTIMIZE_THREADS` | Override Rayon & search compute threads (clamped to `1..=16`; `1` enables zero-spawn search fast path) |
| `DSH_RUST_OPTIMIZE_PROFILE` | Set to `rollout` (or `sandbox` / `low-mem`) for minimal thread footprint (`1w / 2b / 1..2` compute) |
| `DSH_RUST_OPTIMIZE_DISABLE_SEARCH_TOOLS=1` | Disable `dsh-rust-optimize/search-tools` while keeping other plugins active |
| `DSH_RUST_OPTIMIZE_DISABLE_SUBPROCESS=1` | Disable `dsh-rust-optimize/subprocess` while keeping other plugins active |
| `DSH_RUST_OPTIMIZE_DISABLE_FILE_REFERENCE=1` | Disable `dsh-rust-optimize/file-reference` while keeping other plugins active |
| `DSH_RUST_OPTIMIZE_DISABLE_WORKSPACE_FILES=1` | Disable `dsh-rust-optimize/workspace-files` while keeping other plugins active |
| `DSH_RUST_OPTIMIZE_SKIP_DOWNLOAD=1` | Skip prebuilt `.node` download during `postinstall` |
| `DSH_RUST_OPTIMIZE_RELEASE_BASE_URL` | Custom mirror URL serving `dsh_rust_optimize.<platform>-<arch>.node` and `SHA256SUMS.txt` |
| `DSH_RUST_OPTIMIZE_RELEASE_REPO` | Override GitHub `<owner>/<repo>` for prebuilt downloads (default: `omdsh-dev/dsh-rust-optimize`) |
| `DSH_RUST_OPTIMIZE_RELEASE_TAG` | Override release tag (default: `v<package.json version>`) |
| `DSH_RUST_OPTIMIZE_QUIET=1` | Suppress informational download logs during `postinstall` |
| `DSH_RUST_EXEC_BIN` | Explicit path to `dsh-exec-agent` binary for `exec-client` `autoSpawn` |
| `DSH_EXEC_TOKEN` | Shared bearer token read by `dsh-exec-agent` when `--token` is not passed |

**Addon resolution order:**
1. `DSH_RUST_OPTIMIZE_NATIVE_PATH` (explicit override, when set)
2. `<packageRoot>/native/dsh_rust_optimize_native.node` (local `cargo` build)
3. `<packageRoot>/native/dsh_rust_optimize.<platform>-<arch>.node` (prebuilt release download)

---

## 6. Programmatic API (`dsh-rust-optimize/native`)

| Export | Description |
| --- | --- |
| `isNativeLoaded()` / `getNativeContractSignature()` | Inspect native addon status and verified contract signature |
| `createNativeProjCacheStore(sessionsDir, cacheDbPath, offHeapMaxBytes)` | Zstd-compressed SQLite + bounded off-heap LRU projection cache store |
| `createNativeSessionIndexStore(indexPath)` | Shared SQLite store (`rows`, `files`, `frames`, `frame_meta`) with parallel corpus diffing |
| `nativeScanCorpus(root)` | Parallel Rayon directory walker across workspace/session trees |
| `nativeScanZstdFrameSpans` / `nativeDecodeZstdFrames` / `nativeReadZstdJsonlArray` | Parallel Zstd multi-frame span indexing and batch decompression |
| `nativeReadWindowFrames(bytes, ranges, options)` | Streaming reverse Zstd frame decoder with exact `ReversePageTracker` stopping rules |
| `createNativeColdCache(maxBytes)` | Byte-budgeted off-heap Zstd LRU cache keyed by `(sessionId, revision)` |
| `createNativeSessionSearchEngine()` | Off-event-loop bundled `rusqlite` FTS5 (`unicode61`) search engine (DSH schema v8) |
| `nativeTrimAllocator()` | Linux glibc `malloc_trim(0)` wrapper (`false` on non-glibc or disabled native) |
| `nativeRuntimeProfile()` | Report cgroup-aware `effectiveCpus`, `rolloutMode`, and active Tokio/Rayon/search thread caps |
| `createNativeCancelToken()` | Cooperative cancellation handle (`AbortSignal` → Rust `AtomicBool`) for search/index ops |
| `nativeGlobAsync` / `nativeGrepAsync` | In-process ripgrep-compatible `glob` & `grep` off the Node.js event loop |
| `createNativeOutputCollector(...)` | Off-heap bounded tail ring buffer + coalesced background async spill writer |
| `createNativeFileReferenceIndex(...)` | Off-heap level-parallel BFS `@file` index + exact 1:1 scorer |
| `nativeWorkspaceSearchAsync(...)` | In-process workspace file + deduplicated ancestor directory search |

```ts
import {
  isNativeLoaded,
  nativeScanCorpus,
  nativeTrimAllocator,
  createNativeProjCacheStore,
  createNativeSessionIndexStore,
  createNativeSessionSearchEngine,
} from "dsh-rust-optimize/native";
```

---

## 7. Troubleshooting

- **`isNativeLoaded()` returns `false`**:
  - Check if `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` is set.
  - Check if your host uses Linux musl (e.g. Alpine): prebuilt binaries target glibc; compile locally with `pnpm run build:native` or keep the pure-Node fallback.
  - Re-run `pnpm run fetch:native` without `DSH_RUST_OPTIMIZE_QUIET=1` to inspect HTTP/checksum messages.
- **Switching from `mirrorJsonFiles: true` to `false` on an existing deployment**:
  - Existing warmed rows in `session_projcache.rust.sqlite` store their JSON file stamp. To keep those rows valid before removing old `session_projcache/sessions/*.json` files, run:
    ```sql
    UPDATE projcache SET file_size = -1, file_mtime_ms = -1.0;
    ```
  - Any uncached session will still fold seamlessly from its authoritative JSONL log on first open.
