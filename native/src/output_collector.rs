//! Off-heap bounded tail ring buffer + non-blocking async spill writer for
//! `@deepseek-ai/dsh-subprocess-local`'s `OutputCollector`.
//!
//! Eliminates:
//! 1. Synchronous blocking `fs.writeSync()` inside stream `'data'` listeners on
//!    large `bash` / subprocess stdout floods,
//! 2. V8 `Buffer[]` array retention + O(N) `Array.shift()` + repeated `Buffer.concat()`.
//!
//! Preserves 100% exact upstream `OutputCollector` semantics:
//! - byte-exact bounded tail up to `maxBytes`,
//! - lazy spill creation on first overflow (`0600` + `O_EXCL` via `create_new(true)`),
//! - discarding and unlinking the spill file once `total > spillMaxBytes`,
//! - `readFrom(fromByte)`, `snapshot()`, `sealAsync()` / `finalizeAsync()`.

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::maybe_trim_after_large_op;

static SPILL_COUNTER: AtomicU64 = AtomicU64::new(0);
static RNG_STATE: AtomicU64 = AtomicU64::new(0);

/// Generate 6 pseudo-random bytes (12 lowercase hex chars) without pulling an
/// extra RNG crate; paired with `O_CREAT | O_EXCL` (`create_new(true)`) inside
/// the private 0700 spill directory.
fn random_hex_12() -> String {
    let mut seed = RNG_STATE.load(Ordering::Relaxed);
    if seed == 0 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15);
        seed = nanos ^ (u64::from(std::process::id()) << 32) ^ 0xA076_1D64_78BD_642F;
    }
    // SplitMix64 step
    let next = seed.wrapping_add(0x9E37_79B9_7F4A_7C15);
    RNG_STATE.store(next, Ordering::Relaxed);
    let mut z = next;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    format!("{:012x}", z & 0xFFFF_FFFF_FFFF)
}

struct SpillShared {
    pending_open: Option<PathBuf>,
    pending_write: Vec<u8>,
    scratch_buf: Vec<u8>,
    draining: bool,
    sealed: bool,
    discarded: bool,
    file: Option<File>,
    path: Option<PathBuf>,
    last_error: Option<String>,
    error_reported: bool,
}

impl SpillShared {
    fn new() -> Self {
        Self {
            pending_open: None,
            pending_write: Vec::new(),
            scratch_buf: Vec::new(),
            draining: false,
            sealed: false,
            discarded: false,
            file: None,
            path: None,
            last_error: None,
            error_reported: false,
        }
    }
}

struct SpillRuntime {
    state: Mutex<SpillShared>,
    idle_cv: Condvar,
}

impl SpillRuntime {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(SpillShared::new()),
            idle_cv: Condvar::new(),
        })
    }

    fn spawn_drain_if_needed(self: &Arc<Self>, guard: &mut SpillShared) {
        if !guard.draining {
            guard.draining = true;
            let rt = Arc::clone(self);
            crate::spawn_blocking_bg(move || {
                rt.drain_loop();
            });
        }
    }

    fn enqueue_open_and_write(self: &Arc<Self>, path: PathBuf, prior: &[u8], chunk: &[u8]) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        if guard.discarded || guard.sealed {
            return;
        }
        guard.pending_open = Some(path);
        guard.pending_write.reserve(prior.len() + chunk.len());
        guard.pending_write.extend_from_slice(prior);
        guard.pending_write.extend_from_slice(chunk);
        self.spawn_drain_if_needed(&mut guard);
    }

    fn enqueue_write(self: &Arc<Self>, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        if guard.discarded || guard.sealed {
            return;
        }
        guard.pending_write.extend_from_slice(chunk);
        self.spawn_drain_if_needed(&mut guard);
    }

    fn enqueue_discard(self: &Arc<Self>) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        guard.discarded = true;
        guard.pending_open = None;
        guard.pending_write.clear();
        self.spawn_drain_if_needed(&mut guard);
    }

    fn enqueue_seal(self: &Arc<Self>) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        guard.sealed = true;
        self.spawn_drain_if_needed(&mut guard);
    }

    fn drain_loop(&self) {
        loop {
            enum Action {
                Discard(Option<File>, Option<PathBuf>),
                Open(PathBuf),
                Write(File, Vec<u8>),
                Close(File),
                Done,
            }

            let action = {
                let Ok(mut guard) = self.state.lock() else {
                    return;
                };
                if guard.discarded {
                    guard.pending_open = None;
                    guard.pending_write.clear();
                    let file = guard.file.take();
                    let path = guard.path.take();
                    if file.is_some() || path.is_some() {
                        Action::Discard(file, path)
                    } else {
                        guard.draining = false;
                        self.idle_cv.notify_all();
                        Action::Done
                    }
                } else if let Some(path) = guard.pending_open.take() {
                    Action::Open(path)
                } else if !guard.pending_write.is_empty() {
                    if let Some(file) = guard.file.take() {
                        let mut buf = std::mem::take(&mut guard.scratch_buf);
                        buf.clear();
                        std::mem::swap(&mut buf, &mut guard.pending_write);
                        Action::Write(file, buf)
                    } else {
                        guard.pending_write.clear();
                        guard.draining = false;
                        self.idle_cv.notify_all();
                        Action::Done
                    }
                } else if guard.sealed {
                    if let Some(file) = guard.file.take() {
                        Action::Close(file)
                    } else {
                        guard.draining = false;
                        self.idle_cv.notify_all();
                        Action::Done
                    }
                } else {
                    guard.draining = false;
                    self.idle_cv.notify_all();
                    Action::Done
                }
            };

            match action {
                Action::Done => return,
                Action::Discard(file, path) => {
                    drop(file);
                    if let Some(p) = path {
                        let _ = fs::remove_file(p);
                    }
                }
                Action::Open(path) => match open_exclusive_private(&path) {
                    Ok(file) => {
                        if let Ok(mut guard) = self.state.lock() {
                            if guard.discarded {
                                drop(file);
                                let _ = fs::remove_file(&path);
                            } else {
                                guard.file = Some(file);
                                guard.path = Some(path);
                            }
                        }
                    }
                    Err(err) => {
                        self.record_failure(err);
                    }
                },
                Action::Write(mut file, mut buf) => {
                    let write_res = file.write_all(&buf);
                    buf.clear();
                    match write_res {
                        Ok(()) => {
                            if let Ok(mut guard) = self.state.lock() {
                                if buf.capacity() <= 4 * 1024 * 1024 {
                                    guard.scratch_buf = buf;
                                }
                                if guard.discarded {
                                    drop(file);
                                    if let Some(p) = guard.path.take() {
                                        let _ = fs::remove_file(p);
                                    }
                                } else {
                                    guard.file = Some(file);
                                }
                            }
                        }
                        Err(err) => {
                            drop(file);
                            self.discard_file_and_record_failure(err);
                        }
                    }
                }
                Action::Close(mut file) => {
                    if let Err(err) = file.flush() {
                        if let Ok(mut guard) = self.state.lock() {
                            guard.path = None;
                            if guard.last_error.is_none() {
                                guard.last_error = Some(err.to_string());
                            }
                        }
                    }
                    drop(file);
                }
            }
        }
    }

    fn record_failure(&self, err: std::io::Error) {
        if let Ok(mut guard) = self.state.lock() {
            guard.discarded = true;
            guard.pending_open = None;
            guard.pending_write.clear();
            guard.file = None;
            guard.path = None;
            if guard.last_error.is_none() {
                guard.last_error = Some(err.to_string());
            }
        }
    }

    fn discard_file_and_record_failure(&self, err: std::io::Error) {
        let path = {
            let Ok(mut guard) = self.state.lock() else {
                return;
            };
            guard.discarded = true;
            guard.pending_open = None;
            guard.pending_write.clear();
            guard.file = None;
            if guard.last_error.is_none() {
                guard.last_error = Some(err.to_string());
            }
            guard.path.take()
        };
        if let Some(p) = path {
            let _ = fs::remove_file(p);
        }
    }

    fn wait_idle(&self) {
        let Ok(mut guard) = self.state.lock() else {
            return;
        };
        while guard.draining
            || guard.pending_open.is_some()
            || !guard.pending_write.is_empty()
            || (guard.sealed && guard.file.is_some())
        {
            match self.idle_cv.wait(guard) {
                Ok(g) => guard = g,
                Err(_) => return,
            }
        }
    }
}

fn open_exclusive_private(path: &PathBuf) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

#[napi(object)]
pub struct NativeCollectorReadResult {
    pub text: String,
    pub next_offset: f64,
    pub lossy: bool,
    pub spill_path: Option<String>,
}

#[napi(object)]
pub struct NativeCollectorSnapshot {
    pub bytes: Buffer,
    pub total_bytes: f64,
}

#[napi(object)]
pub struct NativeCollectorFinalizeResult {
    pub text: String,
    pub truncated: bool,
    pub spill_path: Option<String>,
}

struct CollectorInner {
    max_bytes: usize,
    label: String,
    spill_dir: Option<PathBuf>,
    spill_max_bytes: u64,
    spill_disabled: bool,
    spill_started: bool,
    advertised_spill_path: Option<String>,
    ring: VecDeque<u8>,
    total: u64,
    dropped: bool,
    spill_rt: Option<Arc<SpillRuntime>>,
}

impl CollectorInner {
    fn ring_bytes_vec(&self) -> Vec<u8> {
        let (a, b) = self.ring.as_slices();
        let mut out = Vec::with_capacity(a.len() + b.len());
        out.extend_from_slice(a);
        out.extend_from_slice(b);
        out
    }

    fn ring_slice_from(&self, offset_in_ring: usize) -> Vec<u8> {
        let len = self.ring.len();
        if offset_in_ring >= len {
            return Vec::new();
        }
        let (a, b) = self.ring.as_slices();
        if offset_in_ring < a.len() {
            let mut out = Vec::with_capacity(len - offset_in_ring);
            out.extend_from_slice(&a[offset_in_ring..]);
            out.extend_from_slice(b);
            out
        } else {
            let b_off = offset_in_ring - a.len();
            b[b_off..].to_vec()
        }
    }

    fn current_spill_path(&mut self) -> Option<String> {
        if let Some(ref rt) = self.spill_rt {
            if let Ok(guard) = rt.state.lock() {
                if guard.discarded {
                    self.spill_disabled = true;
                    self.advertised_spill_path = None;
                    return None;
                }
                if guard.sealed {
                    return guard.path.as_ref().map(|p| p.to_string_lossy().into_owned());
                }
            }
        }
        self.advertised_spill_path.clone()
    }

    fn push_slice(&mut self, chunk: &[u8]) {
        self.total = self.total.saturating_add(chunk.len() as u64);
        let overflows = self.ring.len().saturating_add(chunk.len()) > self.max_bytes;

        if !self.spill_disabled && (overflows || self.spill_started) {
            if self.total > self.spill_max_bytes {
                self.spill_disabled = true;
                self.advertised_spill_path = None;
                if let Some(ref rt) = self.spill_rt {
                    rt.enqueue_discard();
                }
            } else if let Some(ref spill_dir) = self.spill_dir {
                let rt = self
                    .spill_rt
                    .get_or_insert_with(SpillRuntime::new)
                    .clone();
                // Check if a background write already failed.
                let already_failed = rt
                    .state
                    .lock()
                    .map(|g| g.discarded)
                    .unwrap_or(false);
                if already_failed {
                    self.spill_disabled = true;
                    self.advertised_spill_path = None;
                } else if !self.spill_started {
                    let count = SPILL_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
                    let filename = format!(
                        "dsh-subprocess-{}-{}-{}-{}.log",
                        std::process::id(),
                        count,
                        random_hex_12(),
                        self.label
                    );
                    let path = spill_dir.join(filename);
                    let prior = self.ring_bytes_vec();
                    self.spill_started = true;
                    self.advertised_spill_path = Some(path.to_string_lossy().into_owned());
                    rt.enqueue_open_and_write(path, &prior, chunk);
                } else {
                    rt.enqueue_write(chunk);
                }
            }
        }

        // Maintain exact bounded tail of at most `max_bytes`.
        if self.max_bytes == 0 {
            if !chunk.is_empty() {
                self.dropped = true;
            }
            return;
        }
        if chunk.len() >= self.max_bytes {
            self.ring.clear();
            let keep_from = chunk.len() - self.max_bytes;
            self.ring.extend(&chunk[keep_from..]);
            if self.total > self.max_bytes as u64 {
                self.dropped = true;
            }
            return;
        }
        let new_len = self.ring.len() + chunk.len();
        if new_len > self.max_bytes {
            let excess = new_len - self.max_bytes;
            self.ring.drain(..excess);
            self.dropped = true;
        }
        self.ring.extend(chunk);
    }

    fn read_from(&mut self, from_byte: u64) -> NativeCollectorReadResult {
        let retained = self.ring.len() as u64;
        let window_start = self.total.saturating_sub(retained);
        let lossy = from_byte < window_start;
        let bytes = if lossy {
            self.ring_bytes_vec()
        } else {
            let rel = usize::try_from(from_byte.saturating_sub(window_start)).unwrap_or(usize::MAX);
            self.ring_slice_from(rel)
        };
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let spill_path = self.current_spill_path();
        NativeCollectorReadResult {
            text,
            next_offset: self.total as f64,
            lossy,
            spill_path,
        }
    }

    fn take_spill_error(&self) -> Option<String> {
        let rt = self.spill_rt.as_ref()?;
        let mut guard = rt.state.lock().ok()?;
        if guard.error_reported {
            return None;
        }
        let err = guard.last_error.clone()?;
        guard.error_reported = true;
        Some(err)
    }
}

/// Off-heap bounded tail collector with non-blocking background spill writer.
#[napi]
pub struct NativeOutputCollector {
    inner: Arc<Mutex<CollectorInner>>,
}

#[napi]
impl NativeOutputCollector {
    #[napi(constructor)]
    pub fn new(
        max_bytes: u32,
        label: String,
        spill_dir: Option<String>,
        spill_max_bytes: Option<f64>,
    ) -> Self {
        let max_b = max_bytes as usize;
        let spill_enabled = spill_dir.is_some() && spill_max_bytes.is_some();
        let cap_hint = max_b.min(64 * 1024);
        Self {
            inner: Arc::new(Mutex::new(CollectorInner {
                max_bytes: max_b,
                label,
                spill_dir: spill_dir.map(PathBuf::from),
                spill_max_bytes: spill_max_bytes.map(|v| v.max(0.0) as u64).unwrap_or(0),
                spill_disabled: !spill_enabled,
                spill_started: false,
                advertised_spill_path: None,
                ring: VecDeque::with_capacity(cap_hint),
                total: 0,
                dropped: false,
                spill_rt: None,
            })),
        }
    }

    /// Ingest one stream chunk without blocking on disk I/O.
    #[napi]
    pub fn push(&self, chunk: Buffer) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.push_slice(chunk.as_ref());
        }
    }

    /// Incremental UTF-8 read in whole-stream byte coordinates.
    #[napi]
    pub fn read_from(&self, from_byte: f64) -> NativeCollectorReadResult {
        let from_u64 = from_byte.max(0.0) as u64;
        if let Ok(mut guard) = self.inner.lock() {
            guard.read_from(from_u64)
        } else {
            NativeCollectorReadResult {
                text: String::new(),
                next_offset: 0.0,
                lossy: false,
                spill_path: None,
            }
        }
    }

    /// Copy the retained raw tail bytes and whole-stream byte count.
    #[napi]
    pub fn snapshot(&self) -> NativeCollectorSnapshot {
        if let Ok(guard) = self.inner.lock() {
            NativeCollectorSnapshot {
                bytes: Buffer::from(guard.ring_bytes_vec()),
                total_bytes: guard.total as f64,
            }
        } else {
            NativeCollectorSnapshot {
                bytes: Buffer::from(Vec::new()),
                total_bytes: 0.0,
            }
        }
    }

    /// Return the first background spill I/O error once (if any occurred).
    #[napi]
    pub fn take_spill_error(&self) -> Option<String> {
        self.inner.lock().ok().and_then(|g| g.take_spill_error())
    }

    /// Flush and close any open spill file off the event loop.
    #[napi]
    pub async fn seal_async(&self) -> napi::Result<()> {
        let rt_opt = {
            let guard = self
                .inner
                .lock()
                .map_err(|e| napi::Error::from_reason(format!("collector lock poisoned: {e}")))?;
            let total = guard.total;
            let rt = guard.spill_rt.clone();
            if let Some(ref r) = rt {
                r.enqueue_seal();
            }
            (rt, total)
        };
        if let Some(rt) = rt_opt.0 {
            napi::tokio::task::spawn_blocking(move || {
                rt.wait_idle();
            })
            .await
            .map_err(|e| napi::Error::from_reason(format!("seal_async join error: {e}")))?;
        }
        maybe_trim_after_large_op(usize::try_from(rt_opt.1).unwrap_or(usize::MAX));
        Ok(())
    }

    /// Synchronously flush and close any open spill file (for synchronous `finalize()` callers).
    #[napi]
    pub fn seal_sync(&self) {
        let rt_opt = self.inner.lock().ok().and_then(|g| {
            let rt = g.spill_rt.clone();
            if let Some(ref r) = rt {
                r.enqueue_seal();
            }
            rt
        });
        if let Some(rt) = rt_opt {
            rt.wait_idle();
        }
    }

    /// Seal synchronously and return the final collected output matching `OutputCollector.finalize()`.
    #[napi]
    pub fn finalize(&self) -> NativeCollectorFinalizeResult {
        self.seal_sync();
        if let Ok(mut guard) = self.inner.lock() {
            let bytes = guard.ring_bytes_vec();
            let text = String::from_utf8_lossy(&bytes).into_owned();
            let truncated = guard.dropped;
            let spill_path = guard.current_spill_path();
            NativeCollectorFinalizeResult {
                text,
                truncated,
                spill_path,
            }
        } else {
            NativeCollectorFinalizeResult {
                text: String::new(),
                truncated: false,
                spill_path: None,
            }
        }
    }

    /// Seal asynchronously off the event loop and return the final collected output.
    #[napi]
    pub async fn finalize_async(&self) -> napi::Result<NativeCollectorFinalizeResult> {
        self.seal_async().await?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| napi::Error::from_reason(format!("collector lock poisoned: {e}")))?;
        let bytes = guard.ring_bytes_vec();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let truncated = guard.dropped;
        let spill_path = guard.current_spill_path();
        Ok(NativeCollectorFinalizeResult {
            text,
            truncated,
            spill_path,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(prefix: &str) -> std::io::Result<PathBuf> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "dsh-ropt-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn ring_buffer_keeps_exact_tail_and_incremental_read_from() {
        let mut inner = CollectorInner {
            max_bytes: 8,
            label: "stdout".to_owned(),
            spill_dir: None,
            spill_max_bytes: 0,
            spill_disabled: true,
            spill_started: false,
            advertised_spill_path: None,
            ring: VecDeque::new(),
            total: 0,
            dropped: false,
            spill_rt: None,
        };

        inner.push_slice(b"hello");
        let r1 = inner.read_from(0);
        assert_eq!(r1.text, "hello");
        assert_eq!(r1.next_offset, 5.0);
        assert!(!r1.lossy);

        inner.push_slice(b" world!!");
        // total = 13, window = [5..13] = " world!!"
        let r2 = inner.read_from(5);
        assert_eq!(r2.text, " world!!");
        assert_eq!(r2.next_offset, 13.0);
        assert!(!r2.lossy);

        let r_lossy = inner.read_from(2);
        assert_eq!(r_lossy.text, " world!!");
        assert!(r_lossy.lossy);
        assert!(inner.dropped);
    }

    #[test]
    fn spill_runtime_creates_writes_seals_and_discards_on_cap() -> std::io::Result<()> {
        let dir = make_temp_dir("collector")?;
        let rt = SpillRuntime::new();
        let file_path = dir.join("test-spill.log");

        rt.enqueue_open_and_write(file_path.clone(), b"part1-", b"part2");
        rt.enqueue_seal();
        rt.wait_idle();

        let content = fs::read_to_string(&file_path)?;
        assert_eq!(content, "part1-part2");

        // Test discard deletes the file
        let rt2 = SpillRuntime::new();
        let file_path2 = dir.join("test-spill-2.log");
        rt2.enqueue_open_and_write(file_path2.clone(), b"", b"abc");
        rt2.wait_idle();
        assert!(file_path2.exists());
        rt2.enqueue_discard();
        rt2.wait_idle();
        assert!(!file_path2.exists());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
