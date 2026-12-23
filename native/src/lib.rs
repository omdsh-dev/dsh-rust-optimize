//! Rust N-API v4 acceleration engine for `dsh-rust-optimize`.
//!
//! Offloads filesystem corpus walks, Zstandard multi-frame scanning/decoding,
//! reverse history window pagination, off-heap compressed cold-session caching,
//! SQLite FTS5 session search, lazy Zstd-compressed projection-cache lookups,
//! in-process ripgrep-compatible `glob`/`grep` search, and off-heap subprocess
//! output collection onto cgroup-aware bounded Tokio/Rayon thread pools so the
//! Node.js event loop and V8 heap stay lean across 10k+ sessions and dense
//! benchmark / RL rollout sandboxes.

use std::cell::RefCell;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rayon::prelude::*;
use serde::Deserialize;

mod cold_cache;
mod file_reference;
mod image_ops;
mod output_collector;
mod projcache;
mod search;
mod search_tools;
mod session_index;
mod window;
mod workspace_changes;
mod workspace_search;
mod zstd_write;

pub use cold_cache::{
    read_zstd_jsonl_array_async, CachedJsonlResult, ColdCacheStats, JsonlArrayResult,
    NativeColdCache,
};
pub use file_reference::{NativeFileReferenceCandidate, NativeFileReferenceIndex};
pub use image_ops::{
    native_detect_image_async, native_encode_request_image_async, native_normalize_image_async,
    native_probe_image_async, NativeEncodedImage, NativeImageMeta,
};
pub use output_collector::{
    NativeCollectorFinalizeResult, NativeCollectorReadResult, NativeCollectorSnapshot,
    NativeOutputCollector,
};
pub use projcache::{NativeProjCacheRecord, NativeProjCacheStats, NativeProjCacheStore};
pub use search::{
    NativeCommitReconcileInput, NativeExtractBatchResult, NativeHeaderInput, NativeIndexedLiveRow,
    NativeIndexedPersistedRow, NativeIndexedState, NativeJsonlIndexTarget, NativeLiveUpsert,
    NativePersistedUpsert, NativeSearchDocInput, NativeSearchEventsInput, NativeSearchRow,
    NativeSearchSessionsInput, NativeSessionSearchEngine, NativeSqlParam, NativeTargetObservation,
};
pub use search_tools::{
    native_glob_async, native_grep_async, NativeCancelToken, NativeGlobOptions, NativeGlobResult,
    NativeGrepMatch, NativeGrepOptions, NativeGrepResult,
};
pub use session_index::{
    NativeCorpusDiff, NativeFrameMeta, NativeIndexRowWithIdentity, NativeIndexUpsert,
    NativeSessionIndexStore,
};
pub use window::{read_window_frames_async, WindowReadOptions, WindowReadResult};
pub use workspace_changes::{
    capture_file_sync, check_ignored_paths_sync, compare_text_sync, diff_worktree_snapshots_async,
    locate_git_workspace, read_worktree_diff_async, release_workspace_snapshot,
    snapshot_worktree_async, NativeCapturedFile, NativeCompareTextResult, NativeDiffHunk,
    NativeWorkspaceRepoInfo, NativeWorktreeChangedEntry, NativeWorktreeDiffResult,
    NativeWorktreeFileDiffResult,
};
pub use workspace_search::{
    native_workspace_search_async, NativeWorkspaceSearchMatch, NativeWorkspaceSearchOptions,
    NativeWorkspaceSearchResult,
};
pub use zstd_write::{
    native_append_zstd_frame_async, native_compress_zstd_frame_async,
    native_compress_zstd_frame_sync, native_encode_sqlite_payloads_sync, NativeEncodedSqliteRow,
};

const ZSTD_MAGIC: u32 = 0xFD2F_B528;
const MIN_TOKIO_WORKERS: usize = 1;
const MAX_TOKIO_WORKERS: usize = 2;
const MIN_TOKIO_BLOCKING: usize = 2;
const MAX_TOKIO_BLOCKING: usize = 4;
const MIN_POOL_THREADS: usize = 1;
const DEFAULT_MAX_POOL_THREADS: usize = 4;
const ROLLOUT_MAX_POOL_THREADS: usize = 2;
const MIN_OVERRIDE_POOL_THREADS: usize = 1;
const MAX_OVERRIDE_POOL_THREADS: usize = 16;
const AUTO_TRIM_BYTES_THRESHOLD: usize = 4 * 1024 * 1024;
const AUTO_TRIM_MIN_INTERVAL_MS: u64 = 2_000;

static LAST_AUTO_TRIM_MS: AtomicU64 = AtomicU64::new(0);
static TOKIO_HANDLE: OnceLock<napi::tokio::runtime::Handle> = OnceLock::new();

/// Spawn blocking background work from synchronous N-API methods without
/// requiring an active Tokio reactor on the calling V8 thread.
pub(crate) fn spawn_blocking_bg<F>(f: F)
where
    F: FnOnce() + Send + 'static,
{
    if let Some(handle) = TOKIO_HANDLE.get() {
        drop(handle.spawn_blocking(f));
    } else {
        let _ = std::thread::Builder::new()
            .name("dsh-ropt-bg".to_owned())
            .spawn(f);
    }
}

/// Contract signature checked by the TypeScript loader before dispatching any
/// native call. Bump whenever any N-API input/output struct or method changes
/// so stale `.node` binaries fall back cleanly to the pure-TS implementation.
pub const NATIVE_CONTRACT_SIGNATURE: &str =
    "dsh-rust-optimize-native:v6:corpus|frames|window|cold-cache|search|projcache|session-index|frame-store|trim|runtime-profile|search-tools|output-collector|file-reference|workspace-search|zstd-write|image-ops|workspace-changes";

/// Return the compiled addon's N-API contract signature.
#[napi]
pub fn native_contract_signature() -> &'static str {
    NATIVE_CONTRACT_SIGNATURE
}

/// Release unused top-of-heap memory back to the OS on Linux glibc (`malloc_trim(0)`).
/// Returns `true` when glibc released memory back to the OS, and `false` otherwise
/// (including on non-Linux or musl targets).
#[napi]
pub fn trim_allocator() -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // SAFETY: glibc malloc_trim(0) is thread-safe and releases unused top-of-heap memory back to the OS.
        unsafe { libc::malloc_trim(0) != 0 }
    }
    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    {
        false
    }
}

/// Throttled glibc heap trim after large search/spill allocations (>= 4 MiB)
/// so dense Linux containers release peak arenas back to the OS promptly.
pub(crate) fn maybe_trim_after_large_op(bytes_hint: usize) {
    if bytes_hint < AUTO_TRIM_BYTES_THRESHOLD {
        return;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let prev = LAST_AUTO_TRIM_MS.load(Ordering::Relaxed);
    if now_ms.saturating_sub(prev) < AUTO_TRIM_MIN_INTERVAL_MS {
        return;
    }
    if LAST_AUTO_TRIM_MS
        .compare_exchange(prev, now_ms, Ordering::Relaxed, Ordering::Relaxed)
        .is_ok()
    {
        let _ = trim_allocator();
    }
}

/// Parse Linux cgroup v2 `cpu.max` (`"<quota> <period>"` or `"max <period>"`).
#[cfg(any(target_os = "linux", test))]
fn parse_cgroup_v2_cpu_max(text: &str) -> Option<usize> {
    let mut parts = text.split_whitespace();
    let quota_str = parts.next()?;
    let period_str = parts.next()?;
    if quota_str == "max" {
        return None;
    }
    let quota: u64 = quota_str.parse().ok()?;
    let period: u64 = period_str.parse().ok()?;
    if quota == 0 || period == 0 {
        return None;
    }
    let cpus = quota.div_ceil(period).max(1);
    usize::try_from(cpus).ok()
}

/// Parse Linux cgroup v1 `cpu.cfs_quota_us` and `cpu.cfs_period_us`.
#[cfg(any(target_os = "linux", test))]
fn parse_cgroup_v1_quota(quota_text: &str, period_text: &str) -> Option<usize> {
    let quota: i64 = quota_text.trim().parse().ok()?;
    let period: i64 = period_text.trim().parse().ok()?;
    if quota <= 0 || period <= 0 {
        return None;
    }
    let cpus = (quota as u64).div_ceil(period as u64).max(1);
    usize::try_from(cpus).ok()
}

#[cfg(target_os = "linux")]
fn detect_cgroup_cpu_quota() -> Option<usize> {
    if let Ok(text) = fs::read_to_string("/sys/fs/cgroup/cpu.max") {
        if let Some(cpus) = parse_cgroup_v2_cpu_max(&text) {
            return Some(cpus);
        }
    }
    for base in ["/sys/fs/cgroup/cpu", "/sys/fs/cgroup/cpu,cpuacct"] {
        let q_path = format!("{base}/cpu.cfs_quota_us");
        let p_path = format!("{base}/cpu.cfs_period_us");
        if let (Ok(q), Ok(p)) = (fs::read_to_string(q_path), fs::read_to_string(p_path)) {
            if let Some(cpus) = parse_cgroup_v1_quota(&q, &p) {
                return Some(cpus);
            }
        }
    }
    None
}

#[cfg(not(target_os = "linux"))]
fn detect_cgroup_cpu_quota() -> Option<usize> {
    None
}

/// Effective CPU budget combining `available_parallelism()` with Linux cgroup
/// v1/v2 CPU quotas so containers on 64-192 core hosts never over-spawn threads.
pub(crate) fn detect_effective_cpus() -> usize {
    let host_cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    match detect_cgroup_cpu_quota() {
        Some(quota_cpus) => host_cpus.min(quota_cpus).max(1),
        None => host_cpus.max(1),
    }
}

#[inline]
fn is_rollout_profile(env_val: Option<&str>) -> bool {
    matches!(
        env_val.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("rollout" | "sandbox" | "low-mem")
    )
}

#[inline]
fn resolve_tokio_sizing(cpus: usize, rollout: bool) -> (usize, usize) {
    if rollout {
        return (1, 2);
    }
    let workers = (cpus / 2).clamp(MIN_TOKIO_WORKERS, MAX_TOKIO_WORKERS);
    let max_blocking = cpus.clamp(MIN_TOKIO_BLOCKING, MAX_TOKIO_BLOCKING);
    (workers, max_blocking)
}

#[inline]
fn resolve_rayon_threads(cpus: usize, env_override: Option<&str>, rollout: bool) -> usize {
    if let Some(raw) = env_override {
        if let Ok(parsed) = raw.trim().parse::<usize>() {
            return parsed.clamp(MIN_OVERRIDE_POOL_THREADS, MAX_OVERRIDE_POOL_THREADS);
        }
    }
    let cap = if rollout {
        ROLLOUT_MAX_POOL_THREADS
    } else {
        DEFAULT_MAX_POOL_THREADS
    };
    (cpus / 2).clamp(MIN_POOL_THREADS, cap)
}

pub(crate) fn effective_search_threads() -> usize {
    let cpus = detect_effective_cpus();
    let rollout = is_rollout_profile(std::env::var("DSH_RUST_OPTIMIZE_PROFILE").ok().as_deref());
    let env_override = std::env::var("DSH_RUST_OPTIMIZE_THREADS").ok();
    resolve_rayon_threads(cpus, env_override.as_deref(), rollout)
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct NativeRuntimeProfile {
    pub effective_cpus: u32,
    pub rollout_mode: bool,
    pub tokio_workers: u32,
    pub tokio_max_blocking: u32,
    pub rayon_threads: u32,
    pub search_threads: u32,
}

/// Report the active cgroup-aware thread sizing and rollout profile settings.
#[napi]
pub fn native_runtime_profile() -> NativeRuntimeProfile {
    let cpus = detect_effective_cpus();
    let rollout = is_rollout_profile(std::env::var("DSH_RUST_OPTIMIZE_PROFILE").ok().as_deref());
    let env_override = std::env::var("DSH_RUST_OPTIMIZE_THREADS").ok();
    let (tokio_workers, tokio_max_blocking) = resolve_tokio_sizing(cpus, rollout);
    let rayon_threads = resolve_rayon_threads(cpus, env_override.as_deref(), rollout);
    NativeRuntimeProfile {
        effective_cpus: cpus as u32,
        rollout_mode: rollout,
        tokio_workers: tokio_workers as u32,
        tokio_max_blocking: tokio_max_blocking as u32,
        rayon_threads: rayon_threads as u32,
        search_threads: rayon_threads as u32,
    }
}

#[napi_derive::module_init]
fn init_bounded_tokio_runtime() {
    let cpus = detect_effective_cpus();
    let rollout = is_rollout_profile(std::env::var("DSH_RUST_OPTIMIZE_PROFILE").ok().as_deref());
    let (workers, max_blocking) = resolve_tokio_sizing(cpus, rollout);
    if let Ok(rt) = napi::tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .max_blocking_threads(max_blocking)
        .thread_name("dsh-ropt-rt")
        .enable_all()
        .build()
    {
        let _ = TOKIO_HANDLE.set(rt.handle().clone());
        napi::bindgen_prelude::create_custom_tokio_runtime(rt);
    }
}

/// Initial per-frame scratch buffer capacity (64 KiB); grows automatically for larger frames.
const INITIAL_DECODE_BUF: usize = 64 * 1024;
/// Upper safety cap for a single decompressed frame (128 MiB) to guard against corrupt/bomb inputs.
const MAX_FRAME_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;

static POOL: OnceLock<std::result::Result<rayon::ThreadPool, String>> = OnceLock::new();

pub(crate) fn pool_ref() -> std::result::Result<&'static rayon::ThreadPool, String> {
    let entry = POOL.get_or_init(|| {
        let cpus = detect_effective_cpus();
        let rollout =
            is_rollout_profile(std::env::var("DSH_RUST_OPTIMIZE_PROFILE").ok().as_deref());
        let env_override = std::env::var("DSH_RUST_OPTIMIZE_THREADS").ok();
        let threads = resolve_rayon_threads(cpus, env_override.as_deref(), rollout);
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("dsh-ropt-ray-{i}"))
            .build()
            .map_err(|e| format!("failed to build rayon pool: {e}"))
    });
    match entry {
        Ok(p) => Ok(p),
        Err(msg) => Err(msg.clone()),
    }
}

pub(crate) fn pool() -> napi::Result<&'static rayon::ThreadPool> {
    pool_ref().map_err(napi::Error::from_reason)
}

thread_local! {
    static CCTX: RefCell<zstd_safe::CCtx<'static>> = RefCell::new(zstd_safe::CCtx::create());
    static DCTX: RefCell<zstd_safe::DCtx<'static>> = RefCell::new(zstd_safe::DCtx::create());
    static SCRATCH: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(INITIAL_DECODE_BUF));
}

/// Compress bytes into a single Zstandard frame using a thread-local `CCtx`.
pub(crate) fn compress_zstd(input: &[u8], level: i32) -> Option<Vec<u8>> {
    let bound = zstd_safe::compress_bound(input.len());
    let mut out = Vec::with_capacity(bound);
    CCTX.with(|cell| {
        let mut cctx = cell.borrow_mut();
        cctx.compress(&mut out, input, level).ok()?;
        Some(out)
    })
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct CorpusEntry {
    pub id: String,
    pub size: f64,
    pub mtime: f64,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct FrameSpanRow {
    pub start: f64,
    pub end: f64,
    pub first_seq: f64,
    pub last_seq: f64,
}

#[napi(object)]
pub struct FrameRangeInput {
    pub start: f64,
    pub end: f64,
}

#[derive(Deserialize)]
struct SeqOnly {
    seq: i64,
}

/// Match `^session\..*\.jsonl(\.zstd)?$` without regex engine overhead.
#[inline]
fn is_session_artifact_name(name: &str) -> bool {
    if !name.starts_with("session.") {
        return false;
    }
    name.ends_with(".jsonl") || name.ends_with(".jsonl.zstd")
}

pub(crate) fn mtime_ms(meta: &fs::Metadata) -> Option<f64> {
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    // Preserve sub-millisecond precision matching Node.js `stats.mtimeMs` (f64).
    Some(dur.as_secs() as f64 * 1000.0 + f64::from(dur.subsec_nanos()) / 1_000_000.0)
}

pub(crate) fn scan_corpus_sync(root: &Path) -> Vec<CorpusEntry> {
    let Ok(workspace_rd) = fs::read_dir(root) else {
        return Vec::new();
    };

    // Collect all session directory paths across workspace directories first,
    // then stat their artifacts in parallel across the bounded Rayon pool.
    let mut session_dirs: Vec<(String, std::path::PathBuf)> = Vec::new();
    for ws_entry in workspace_rd.flatten() {
        let Ok(ft) = ws_entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let Ok(sess_rd) = fs::read_dir(ws_entry.path()) else {
            continue;
        };
        for sess_entry in sess_rd.flatten() {
            let Ok(sft) = sess_entry.file_type() else {
                continue;
            };
            if !sft.is_dir() {
                continue;
            }
            if let Ok(name) = sess_entry.file_name().into_string() {
                session_dirs.push((name, sess_entry.path()));
            }
        }
    }

    session_dirs
        .into_par_iter()
        .filter_map(|(session_name, session_path)| {
            let files = fs::read_dir(&session_path).ok()?;
            let mut best: Option<(f64, f64)> = None;
            for f_entry in files.flatten() {
                let Ok(fft) = f_entry.file_type() else {
                    continue;
                };
                if !fft.is_file() {
                    continue;
                }
                let Ok(fname) = f_entry.file_name().into_string() else {
                    continue;
                };
                if !is_session_artifact_name(&fname) {
                    continue;
                }
                let Ok(meta) = f_entry.metadata() else {
                    continue;
                };
                let Some(mtime) = mtime_ms(&meta) else {
                    continue;
                };
                let size = meta.len() as f64;
                if best.is_none_or(|(_, best_mtime)| mtime > best_mtime) {
                    best = Some((size, mtime));
                }
            }
            best.map(|(size, mtime)| CorpusEntry {
                id: session_name,
                size,
                mtime,
            })
        })
        .collect()
}

/// Walk a session corpus directory off the Node.js event loop using a bounded Rayon thread pool.
#[napi]
pub async fn scan_corpus_async(root: String) -> napi::Result<Vec<CorpusEntry>> {
    let pool = pool()?;
    napi::tokio::task::spawn_blocking(move || pool.install(|| scan_corpus_sync(Path::new(&root))))
        .await
        .map_err(|e| napi::Error::from_reason(format!("scan_corpus_async join error: {e}")))
}

/// Scan exact Zstandard frame byte ranges in `bytes`.
/// Returns `None` if a frame is truncated/torn or corrupt.
pub(crate) fn scan_zstd_frame_ranges(bytes: &[u8]) -> Option<Vec<(usize, usize)>> {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    while offset < bytes.len() {
        let rest = &bytes[offset..];
        if rest.len() < 4 {
            return None;
        }
        let magic = u32::from_le_bytes([rest[0], rest[1], rest[2], rest[3]]);
        if magic != ZSTD_MAGIC {
            return None;
        }
        let frame_size = zstd_safe::find_frame_compressed_size(rest).ok()?;
        if frame_size == 0 || offset.checked_add(frame_size)? > bytes.len() {
            return None;
        }
        frames.push((offset, offset + frame_size));
        offset += frame_size;
    }
    Some(frames)
}

/// Decompress one Zstandard frame into `out`, reusing a thread-local `DCtx`.
pub(crate) fn decompress_frame_into(frame: &[u8], out: &mut Vec<u8>) -> Option<()> {
    out.clear();
    let content_size = zstd_safe::get_frame_content_size(frame).ok().flatten();
    if let Some(sz) = content_size {
        let sz_usize = usize::try_from(sz).ok()?;
        if sz_usize > MAX_FRAME_DECOMPRESSED_BYTES {
            return None;
        }
        out.reserve(sz_usize);
        return DCTX.with(|cell| {
            let mut dctx = cell.borrow_mut();
            let written = dctx.decompress(out, frame).ok()?;
            if written != sz_usize {
                return None;
            }
            Some(())
        });
    }

    // Streaming path for frames without content-size header.
    DCTX.with(|cell| {
        let mut dctx = cell.borrow_mut();
        dctx.reset(zstd_safe::ResetDirective::SessionOnly).ok()?;
        let mut in_buf = zstd_safe::InBuffer::around(frame);
        let mut chunk = [0u8; 32 * 1024];
        loop {
            let mut out_buf = zstd_safe::OutBuffer::around(&mut chunk[..]);
            let remaining = dctx.decompress_stream(&mut out_buf, &mut in_buf).ok()?;
            let produced = out_buf.as_slice();
            if out.len().saturating_add(produced.len()) > MAX_FRAME_DECOMPRESSED_BYTES {
                return None;
            }
            out.extend_from_slice(produced);
            if remaining == 0 && in_buf.pos() >= frame.len() {
                break;
            }
            if produced.is_empty() && in_buf.pos() >= frame.len() {
                return None;
            }
        }
        Some(())
    })
}

/// Extract `(first_seq, last_seq)` from the first and last non-empty JSONL lines of a decompressed frame.
fn parse_frame_seq_bounds(plain: &[u8]) -> Option<(i64, i64)> {
    let mut start = 0usize;
    while start < plain.len() && plain[start] == b'\n' {
        start += 1;
    }
    if start >= plain.len() {
        return None;
    }
    let first_end = plain[start..]
        .iter()
        .position(|&b| b == b'\n')
        .map_or(plain.len(), |rel| start + rel);
    let first = serde_json::from_slice::<SeqOnly>(&plain[start..first_end])
        .ok()?
        .seq;

    let mut last_end = plain.len();
    while last_end > start && plain[last_end - 1] == b'\n' {
        last_end -= 1;
    }
    let last_start = plain[start..last_end]
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(start, |rel| start + rel + 1);
    let last = if last_start == start {
        first
    } else {
        serde_json::from_slice::<SeqOnly>(&plain[last_start..last_end])
            .ok()?
            .seq
    };
    Some((first, last))
}

fn scan_zstd_frame_spans_sync(
    bytes: &[u8],
    base_offset: f64,
    skip_first_frame: bool,
    expected_first_seq: Option<i64>,
) -> Option<Vec<FrameSpanRow>> {
    let all_frames = scan_zstd_frame_ranges(bytes)?;
    let target_frames = if skip_first_frame {
        if all_frames.len() <= 1 {
            return None;
        }
        &all_frames[1..]
    } else {
        if all_frames.is_empty() {
            return None;
        }
        &all_frames[..]
    };

    // Decompress & parse seq bounds for all frames in parallel.
    let parsed: Vec<Option<(usize, usize, i64, i64)>> = target_frames
        .par_iter()
        .map(|&(start, end)| {
            SCRATCH.with(|buf_cell| {
                let mut scratch = buf_cell.borrow_mut();
                decompress_frame_into(&bytes[start..end], &mut scratch)?;
                let (first_seq, last_seq) = parse_frame_seq_bounds(&scratch)?;
                Some((start, end, first_seq, last_seq))
            })
        })
        .collect();

    // Verify strict contiguous sequence numbering (identical to TS `FrameIndex`).
    let mut rows = Vec::with_capacity(parsed.len());
    let mut expected = expected_first_seq;
    for item in parsed {
        let (start, end, first_seq, last_seq) = item?;
        if let Some(exp) = expected {
            if first_seq != exp {
                return None;
            }
        }
        expected = last_seq.checked_add(1);
        rows.push(FrameSpanRow {
            start: base_offset + start as f64,
            end: base_offset + end as f64,
            first_seq: first_seq as f64,
            last_seq: last_seq as f64,
        });
    }
    Some(rows)
}

/// Scan and index all Zstandard frame `(start, end, firstSeq, lastSeq)` spans off the Node.js event loop.
/// Returns `null` if any frame is torn, corrupt, or non-contiguous.
#[napi]
pub async fn scan_zstd_frame_spans_async(
    bytes: Buffer,
    base_offset: f64,
    skip_first_frame: bool,
    expected_first_seq: Option<f64>,
) -> napi::Result<Option<Vec<FrameSpanRow>>> {
    let pool = pool()?;
    let expected_i64 = expected_first_seq.map(|v| v as i64);
    let owned: Vec<u8> = bytes.as_ref().to_vec();
    napi::tokio::task::spawn_blocking(move || {
        pool.install(|| {
            scan_zstd_frame_spans_sync(&owned, base_offset, skip_first_frame, expected_i64)
        })
    })
    .await
    .map_err(|e| napi::Error::from_reason(format!("scan_zstd_frame_spans_async join error: {e}")))
}

/// Batch-decompress independent Zstandard frame byte ranges in parallel off the Node.js event loop.
#[napi]
pub async fn decode_zstd_frames_async(
    bytes: Buffer,
    ranges: Vec<FrameRangeInput>,
) -> napi::Result<Vec<Buffer>> {
    let pool = pool()?;
    let owned: Vec<u8> = bytes.as_ref().to_vec();
    let parsed_ranges: Vec<(usize, usize)> = ranges
        .into_iter()
        .map(|r| (r.start as usize, r.end as usize))
        .collect();
    let decoded = napi::tokio::task::spawn_blocking(move || {
        pool.install(|| {
            parsed_ranges
                .par_iter()
                .map(|&(start, end)| {
                    if start >= end || end > owned.len() {
                        return None;
                    }
                    let mut out = Vec::new();
                    decompress_frame_into(&owned[start..end], &mut out)?;
                    Some(out)
                })
                .collect::<Option<Vec<Vec<u8>>>>()
        })
    })
    .await
    .map_err(|e| napi::Error::from_reason(format!("decode_zstd_frames_async join error: {e}")))?;

    match decoded {
        Some(chunks) => Ok(chunks.into_iter().map(Buffer::from).collect()),
        None => Err(napi::Error::from_reason("zstd frame batch decode failed")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adaptive_tokio_and_rayon_thread_sizing() {
        assert_eq!(resolve_tokio_sizing(1, false), (1, 2));
        assert_eq!(resolve_tokio_sizing(2, false), (1, 2));
        assert_eq!(resolve_tokio_sizing(4, false), (2, 4));
        assert_eq!(resolve_tokio_sizing(8, false), (2, 4));
        assert_eq!(resolve_tokio_sizing(192, false), (2, 4));
        assert_eq!(resolve_tokio_sizing(192, true), (1, 2));

        assert_eq!(resolve_rayon_threads(1, None, false), 1);
        assert_eq!(resolve_rayon_threads(2, None, false), 1);
        assert_eq!(resolve_rayon_threads(4, None, false), 2);
        assert_eq!(resolve_rayon_threads(8, None, false), 4);
        assert_eq!(resolve_rayon_threads(192, None, false), 4);
        assert_eq!(resolve_rayon_threads(192, None, true), 2);
        assert_eq!(resolve_rayon_threads(2, None, true), 1);

        // Env var override clamps to 1..=16 and ignores invalid strings
        assert_eq!(resolve_rayon_threads(4, Some("0"), false), 1);
        assert_eq!(resolve_rayon_threads(4, Some("6"), false), 6);
        assert_eq!(resolve_rayon_threads(4, Some(" 12 "), false), 12);
        assert_eq!(resolve_rayon_threads(4, Some("64"), false), 16);
        assert_eq!(resolve_rayon_threads(8, Some("not-a-number"), false), 4);
        assert_eq!(resolve_rayon_threads(4, Some(""), false), 2);

        // Cgroup v2 / v1 parsing
        assert_eq!(parse_cgroup_v2_cpu_max("max 100000\n"), None);
        assert_eq!(parse_cgroup_v2_cpu_max("200000 100000\n"), Some(2));
        assert_eq!(parse_cgroup_v2_cpu_max("150000 100000\n"), Some(2));
        assert_eq!(parse_cgroup_v2_cpu_max("50000 100000\n"), Some(1));
        assert_eq!(parse_cgroup_v1_quota("-1\n", "100000\n"), None);
        assert_eq!(parse_cgroup_v1_quota("400000\n", "100000\n"), Some(4));
        assert!(is_rollout_profile(Some("rollout")));
        assert!(is_rollout_profile(Some(" SANDBOX ")));
        assert!(!is_rollout_profile(Some("default")));
        assert!(!is_rollout_profile(None));
    }

    #[test]
    fn trim_allocator_is_safe_to_call() {
        let _trimmed: bool = trim_allocator();
    }
}
