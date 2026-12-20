//! In-process ripgrep-compatible `glob` and `grep` acceleration for
//! `dsh-tool-fs-search` (`glob` / `grep` tools).
//!
//! Uses ripgrep's own official crates (`ignore`, `grep-regex`, `grep-searcher`)
//! on the bounded runtime thread pool so high-density benchmark / RL rollout
//! sandboxes avoid spawning `rg` subprocesses, avoid host-core thread storms,
//! and eliminate 20 MiB stdout pipe strings and NDJSON `JSON.parse()` churn
//! while preserving strict 1:1 tool input/output/error parity.

use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, SearcherBuilder, Sink, SinkMatch};
use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;

use crate::{effective_search_threads, maybe_trim_after_large_op};

/// Directory names excluded from `glob` discovery — exact match to
/// `GLOB_VCS_EXCLUDES` in `@deepseek-ai/dsh-tool-fs-search/glob`.
const GLOB_VCS_EXCLUDES: [&str; 6] = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];

/// Prefix-pruning glob byte cap matching `buildGlobCommand` (8 KiB).
const GLOB_PREFIX_PRUNE_BUDGET: usize = 8 * 1024;

/// Placeholder for non-UTF-8 lines matching `dsh-tool-fs-search/grep.ts:167`.
const NON_UTF8_LINE_PLACEHOLDER: &str = "(line is not valid UTF-8)";

/// Cooperative cancellation token passed from JS `AbortSignal` into in-process
/// Rust `glob` / `grep` traversals so timeouts and aborts halt workers promptly.
#[napi]
pub struct NativeCancelToken {
    flag: Arc<AtomicBool>,
}

impl Default for NativeCancelToken {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NativeCancelToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
    }

    #[napi]
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }
}

impl NativeCancelToken {
    pub(crate) fn shared_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }
}

#[napi(object)]
pub struct NativeGlobOptions {
    pub workdir: String,
    pub pattern: String,
    pub path: Option<String>,
    pub raw_output_max_bytes: f64,
    pub stderr_max_bytes: f64,
    pub threads: Option<u32>,
}

#[napi(object)]
pub struct NativeGlobResult {
    /// `"ok" | "invalid_pattern" | "overflow" | "aborted" | "failed"`
    pub status: String,
    pub paths: Vec<String>,
    pub incomplete: Option<String>,
    pub error_message: Option<String>,
    pub raw_bytes: f64,
}

#[napi(object)]
pub struct NativeGrepOptions {
    pub workdir: String,
    pub pattern: String,
    pub path: Option<String>,
    pub include: Option<String>,
    pub raw_output_max_bytes: f64,
    pub stderr_max_bytes: f64,
    pub threads: Option<u32>,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeGrepMatch {
    pub path: String,
    pub line_number: u32,
    pub line: String,
}

#[napi(object)]
pub struct NativeGrepResult {
    /// `"ok" | "invalid_pattern" | "overflow" | "aborted" | "failed"`
    pub status: String,
    pub matches: Vec<NativeGrepMatch>,
    pub incomplete: Option<String>,
    pub error_message: Option<String>,
    pub raw_bytes: f64,
}

/// Bounded diagnostic error collector matching `stderrMaxBytes` semantics.
struct StderrCollector {
    max_bytes: usize,
    buf: String,
    truncated: bool,
}

impl StderrCollector {
    fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            buf: String::new(),
            truncated: false,
        }
    }

    fn push_line(&mut self, msg: &str) {
        let trimmed = msg.trim();
        if trimmed.is_empty() {
            return;
        }
        if self.max_bytes == 0 {
            self.truncated = true;
            return;
        }
        let needed = if self.buf.is_empty() {
            trimmed.len()
        } else {
            trimmed.len() + 1
        };
        if self.buf.len().saturating_add(needed) <= self.max_bytes {
            if !self.buf.is_empty() {
                self.buf.push('\n');
            }
            self.buf.push_str(trimmed);
            return;
        }
        // Keep the tail excerpt up to `max_bytes` matching `OutputCollector`.
        self.truncated = true;
        if !self.buf.is_empty() {
            self.buf.push('\n');
        }
        self.buf.push_str(trimmed);
        if self.buf.len() > self.max_bytes {
            let mut cut = self.buf.len() - self.max_bytes;
            while cut < self.buf.len() && !self.buf.is_char_boundary(cut) {
                cut += 1;
            }
            self.buf.drain(..cut);
        }
    }

    fn is_empty(&self) -> bool {
        self.buf.is_empty() && !self.truncated
    }

    fn into_excerpt(self) -> String {
        let text = self.buf.trim();
        if text.is_empty() {
            return String::new();
        }
        if self.truncated {
            format!("{text} [stderr truncated]")
        } else {
            text.to_owned()
        }
    }
}

/// Match `^[\w .-]+$` on a single glob directory prefix segment.
fn is_simple_dir_segment(part: &str) -> bool {
    if part.is_empty() || part == "." || part == ".." || GLOB_VCS_EXCLUDES.contains(&part) {
        return false;
    }
    part.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b' ' || b == b'.' || b == b'-')
}

/// Build the exact `OverrideBuilder` sequence matching `buildGlobCommand()` in
/// `@deepseek-ai/dsh-tool-fs-search/glob`.
fn build_glob_overrides(
    walk_root: &Path,
    pattern: &str,
    has_explicit_path: bool,
) -> std::result::Result<ignore::overrides::Override, String> {
    let mut builder = OverrideBuilder::new(walk_root);

    // Optional directory prefix pruning (mirrors `glob.ts:103-112`).
    if !has_explicit_path {
        let segments: Vec<&str> = pattern.split('/').collect();
        if segments.len() > 1 {
            let dirs = &segments[..segments.len() - 1];
            if dirs.iter().all(|part| is_simple_dir_segment(part)) {
                let mut seen = Vec::with_capacity(dirs.len());
                for &d in dirs {
                    if !seen.contains(&d) {
                        seen.push(d);
                    }
                }
                let dir_glob = format!("{{{}}}/", seen.join(","));
                let flag_bytes = "--glob=".len() + dir_glob.len() + "--glob=!**".len() + 2;
                if flag_bytes <= GLOB_PREFIX_PRUNE_BUDGET {
                    builder
                        .add("!**")
                        .map_err(|e| format!("error parsing glob '!**': {e}"))?;
                    builder
                        .add(&dir_glob)
                        .map_err(|e| format!("error parsing glob '{dir_glob}': {e}"))?;
                }
            }
        }
    }

    builder
        .add(pattern)
        .map_err(|e| format!("error parsing glob '{pattern}': {e}"))?;

    for name in GLOB_VCS_EXCLUDES {
        let bare = format!("!**/{name}");
        let contents = format!("!**/{name}/**");
        builder
            .add(&bare)
            .map_err(|e| format!("error parsing glob '{bare}': {e}"))?;
        builder
            .add(&contents)
            .map_err(|e| format!("error parsing glob '{contents}': {e}"))?;
    }

    builder
        .build()
        .map_err(|e| format!("error parsing glob '{pattern}': {e}"))
}

/// Lexically compute `path.relative(from, to)` matching Node's `node:path.relative`
/// for absolute paths (without touching the filesystem).
fn lexical_relative(from: &Path, to: &Path) -> Option<PathBuf> {
    let from_comps: Vec<Component<'_>> = normalize_lexical(from);
    let to_comps: Vec<Component<'_>> = normalize_lexical(to);

    // Require matching prefix / root.
    let mut i = 0usize;
    while i < from_comps.len() && i < to_comps.len() && from_comps[i] == to_comps[i] {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let mut out = PathBuf::new();
    for _ in i..from_comps.len() {
        out.push("..");
    }
    for comp in &to_comps[i..] {
        out.push(comp.as_os_str());
    }
    Some(out)
}

fn normalize_lexical(path: &Path) -> Vec<Component<'_>> {
    let mut out: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.last(), Some(Component::Normal(_))) {
                    out.pop();
                } else {
                    out.push(comp);
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// Exact equivalent of `toWorkdirRelative(path, workdir)` in `search-core.ts:356-362`.
fn to_workdir_relative(raw: &Path, workdir: &Path) -> String {
    if !raw.is_absolute() {
        return raw.to_string_lossy().into_owned();
    }
    let Some(rel) = lexical_relative(workdir, raw) else {
        return raw.to_string_lossy().into_owned();
    };
    let rel_str = rel.to_string_lossy();
    if rel_str.is_empty() {
        return ".".to_owned();
    }
    let parent_prefix = format!("..{}", std::path::MAIN_SEPARATOR);
    if rel_str == ".." || rel_str.starts_with(&parent_prefix) {
        return raw.to_string_lossy().into_owned();
    }
    rel_str.into_owned()
}

/// Format an entry path exactly as `rg` prints it, then apply `toWorkdirRelative`.
fn format_entry_paths(
    entry_path: &Path,
    walk_root: &Path,
    workdir: &Path,
    explicit_path: Option<&str>,
) -> (String, String) {
    let raw_rg_path = match explicit_path {
        None => match entry_path.strip_prefix(walk_root) {
            Ok(rel) if !rel.as_os_str().is_empty() => rel.to_path_buf(),
            _ => entry_path.to_path_buf(),
        },
        Some(raw_target) => {
            if entry_path == walk_root {
                PathBuf::from(raw_target)
            } else if let Ok(suffix) = entry_path.strip_prefix(walk_root) {
                if suffix.as_os_str().is_empty() {
                    PathBuf::from(raw_target)
                } else if raw_target == "." {
                    suffix.to_path_buf()
                } else {
                    Path::new(raw_target).join(suffix)
                }
            } else {
                entry_path.to_path_buf()
            }
        }
    };
    let raw_str = raw_rg_path.to_string_lossy().into_owned();
    let display = to_workdir_relative(&raw_rg_path, workdir);
    (raw_str, display)
}

fn entry_mtime_nanos(meta: &std::fs::Metadata) -> i128 {
    let Ok(modified) = meta.modified() else {
        return 0;
    };
    match modified.duration_since(UNIX_EPOCH) {
        Ok(dur) => i128::from(dur.as_secs()) * 1_000_000_000 + i128::from(dur.subsec_nanos()),
        Err(err) => {
            let dur = err.duration();
            -(i128::from(dur.as_secs()) * 1_000_000_000 + i128::from(dur.subsec_nanos()))
        }
    }
}

fn resolve_walk_root(workdir: &Path, explicit_path: Option<&str>) -> PathBuf {
    match explicit_path {
        None => workdir.to_path_buf(),
        Some(p) => {
            let candidate = Path::new(p);
            if candidate.is_absolute() {
                candidate.to_path_buf()
            } else {
                workdir.join(candidate)
            }
        }
    }
}

fn resolve_search_threads(requested: Option<u32>) -> usize {
    match requested {
        Some(n) if n > 0 => (n as usize).clamp(1, 16),
        _ => effective_search_threads(),
    }
}

/// RAII worker-local accumulator that flushes its thread-local vectors into the
/// shared mutexes automatically when each `ignore` parallel walker thread ends.
struct LocalFlushGuard<'a, T> {
    local: Vec<T>,
    shared: &'a Mutex<Vec<T>>,
}

impl<'a, T> LocalFlushGuard<'a, T> {
    fn new(shared: &'a Mutex<Vec<T>>) -> Self {
        Self {
            local: Vec::new(),
            shared,
        }
    }

    fn push(&mut self, item: T) {
        self.local.push(item);
    }

    fn flush_if_needed(&mut self, threshold: usize) {
        if self.local.len() >= threshold {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.local.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.shared.lock() {
            guard.append(&mut self.local);
        } else {
            self.local.clear();
        }
    }
}

impl<T> Drop for LocalFlushGuard<'_, T> {
    fn drop(&mut self) {
        self.flush();
    }
}

/// RAII worker-local error collector flushing into the shared `StderrCollector`.
struct LocalStderrGuard<'a> {
    local: Vec<String>,
    shared: &'a Mutex<StderrCollector>,
}

impl<'a> LocalStderrGuard<'a> {
    fn new(shared: &'a Mutex<StderrCollector>) -> Self {
        Self {
            local: Vec::new(),
            shared,
        }
    }

    fn push(&mut self, msg: String) {
        self.local.push(msg);
        if self.local.len() >= 32 {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.local.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.shared.lock() {
            for msg in self.local.drain(..) {
                guard.push_line(&msg);
            }
        } else {
            self.local.clear();
        }
    }
}

impl Drop for LocalStderrGuard<'_> {
    fn drop(&mut self) {
        self.flush();
    }
}

/// Check whether `target` (or its relative suffix under `workdir`) lies at or
/// inside any VCS metadata directory in `GLOB_VCS_EXCLUDES`.
fn is_inside_vcs_dir(walk_root: &Path, workdir: &Path) -> bool {
    let check_path = walk_root.strip_prefix(workdir).unwrap_or(walk_root);
    check_path.components().any(|comp| {
        matches!(
            comp,
            Component::Normal(seg) if seg.to_str().is_some_and(|s| GLOB_VCS_EXCLUDES.contains(&s))
        )
    })
}

fn run_glob_sync_impl(
    options: &NativeGlobOptions,
    cancel_flag: Option<&Arc<AtomicBool>>,
) -> NativeGlobResult {
    let workdir = PathBuf::from(&options.workdir);
    let explicit_path = options.path.as_deref();
    let walk_root = resolve_walk_root(&workdir, explicit_path);
    let max_raw_bytes = options.raw_output_max_bytes.max(0.0) as usize;
    let stderr_max_bytes = options.stderr_max_bytes.max(0.0) as usize;

    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return NativeGlobResult {
            status: "aborted".to_owned(),
            paths: Vec::new(),
            incomplete: None,
            error_message: Some("glob was aborted before completion".to_owned()),
            raw_bytes: 0.0,
        };
    }

    let override_base = if walk_root.starts_with(&workdir) {
        workdir.as_path()
    } else {
        walk_root.as_path()
    };
    let overrides = match build_glob_overrides(override_base, &options.pattern, explicit_path.is_some())
    {
        Ok(ov) => ov,
        Err(msg) => {
            return NativeGlobResult {
                status: "invalid_pattern".to_owned(),
                paths: Vec::new(),
                incomplete: None,
                error_message: Some(msg),
                raw_bytes: 0.0,
            };
        }
    };

    // Match ripgrep's `!**/.git` + `!**/.git/**` when the explicit target itself
    // sits at or inside a VCS directory (as long as the target exists).
    if explicit_path.is_some() && is_inside_vcs_dir(&walk_root, &workdir) {
        if let Err(err) = std::fs::metadata(&walk_root) {
            return NativeGlobResult {
                status: "failed".to_owned(),
                paths: Vec::new(),
                incomplete: None,
                error_message: Some(format!("{}: {err}", walk_root.display())),
                raw_bytes: 0.0,
            };
        }
        return NativeGlobResult {
            status: "ok".to_owned(),
            paths: Vec::new(),
            incomplete: None,
            error_message: None,
            raw_bytes: 0.0,
        };
    }

    let threads = resolve_search_threads(options.threads);
    let mut wb = WalkBuilder::new(&walk_root);
    wb.standard_filters(false)
        .hidden(false)
        .parents(false)
        .ignore(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .follow_links(false)
        .overrides(overrides)
        .threads(threads);

    let entries: Mutex<Vec<(i128, String)>> = Mutex::new(Vec::new());
    let stderr = Mutex::new(StderrCollector::new(stderr_max_bytes));
    let raw_bytes = AtomicUsize::new(0);
    let overflowed = AtomicBool::new(false);
    let aborted = AtomicBool::new(false);

    if threads <= 1 {
        let mut local_entries = LocalFlushGuard::new(&entries);
        let mut local_errors = LocalStderrGuard::new(&stderr);
        for dent_res in wb.build() {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                aborted.store(true, Ordering::Relaxed);
                break;
            }
            match dent_res {
                Ok(dent) => {
                    if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                        continue;
                    }
                    let (raw, display) =
                        format_entry_paths(dent.path(), &walk_root, &workdir, explicit_path);
                    let added = raw.len().saturating_add(1);
                    let prev = raw_bytes.fetch_add(added, Ordering::Relaxed);
                    if prev.saturating_add(added) > max_raw_bytes {
                        overflowed.store(true, Ordering::Relaxed);
                        break;
                    }
                    let mtime = dent.metadata().map(|m| entry_mtime_nanos(&m)).unwrap_or(0);
                    local_entries.push((mtime, display));
                }
                Err(err) => local_errors.push(err.to_string()),
            }
        }
    } else {
        wb.build_parallel().run(|| {
            let mut local_entries = LocalFlushGuard::new(&entries);
            let mut local_errors = LocalStderrGuard::new(&stderr);
            let walk_root_ref = &walk_root;
            let workdir_ref = &workdir;
            let raw_bytes_ref = &raw_bytes;
            let overflowed_ref = &overflowed;
            let aborted_ref = &aborted;

            Box::new(move |dent_res| {
                if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                    aborted_ref.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                if overflowed_ref.load(Ordering::Relaxed) {
                    return WalkState::Quit;
                }

                match dent_res {
                    Ok(dent) => {
                        let is_file = dent.file_type().is_some_and(|ft| ft.is_file());
                        if !is_file {
                            return WalkState::Continue;
                        }
                        let (raw, display) = format_entry_paths(
                            dent.path(),
                            walk_root_ref,
                            workdir_ref,
                            explicit_path,
                        );
                        let added = raw.len().saturating_add(1);
                        let prev = raw_bytes_ref.fetch_add(added, Ordering::Relaxed);
                        if prev.saturating_add(added) > max_raw_bytes {
                            overflowed_ref.store(true, Ordering::Relaxed);
                            return WalkState::Quit;
                        }
                        let mtime = dent
                            .metadata()
                            .map(|m| entry_mtime_nanos(&m))
                            .unwrap_or(0);
                        local_entries.push((mtime, display));
                        local_entries.flush_if_needed(1024);
                    }
                    Err(err) => {
                        local_errors.push(err.to_string());
                    }
                }
                WalkState::Continue
            })
        });
    }

    let total_raw = raw_bytes.load(Ordering::Relaxed);
    maybe_trim_after_large_op(total_raw);

    if aborted.load(Ordering::Relaxed) || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return NativeGlobResult {
            status: "aborted".to_owned(),
            paths: Vec::new(),
            incomplete: None,
            error_message: Some("glob was aborted before completion".to_owned()),
            raw_bytes: total_raw as f64,
        };
    }

    if overflowed.load(Ordering::Relaxed) || total_raw > max_raw_bytes {
        return NativeGlobResult {
            status: "overflow".to_owned(),
            paths: Vec::new(),
            incomplete: None,
            error_message: Some(format!(
                "glob produced {total_raw} bytes of raw output, over the {max_raw_bytes}-byte cap"
            )),
            raw_bytes: total_raw as f64,
        };
    }

    let mut collected = entries.into_inner().unwrap_or_default();
    let stderr_collector = stderr
        .into_inner()
        .unwrap_or_else(|e| e.into_inner());
    let has_errors = !stderr_collector.is_empty();
    let stderr_text = stderr_collector.into_excerpt();

    if collected.is_empty() && has_errors {
        return NativeGlobResult {
            status: "failed".to_owned(),
            paths: Vec::new(),
            incomplete: None,
            error_message: Some(stderr_text),
            raw_bytes: total_raw as f64,
        };
    }

    // Match `rg --sort=modified` exact order: ascending modification time (oldest first),
    // with deterministic path order tie-break.
    collected.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let paths: Vec<String> = collected.into_iter().map(|(_, p)| p).collect();

    NativeGlobResult {
        status: "ok".to_owned(),
        paths,
        incomplete: if has_errors { Some(stderr_text) } else { None },
        error_message: None,
        raw_bytes: total_raw as f64,
    }
}

/// Custom `grep_searcher::Sink` that preserves exact `dsh-tool-fs-search/grep.ts`
/// line formatting (strip `\r?\n`, non-UTF-8 placeholder) and enforces cooperative
/// cancellation + raw-output byte cap without allocating NDJSON strings.
struct GrepLineSink<'a> {
    display_path: &'a str,
    raw_path_len: usize,
    out: &'a mut Vec<NativeGrepMatch>,
    raw_bytes: &'a AtomicUsize,
    max_raw_bytes: usize,
    overflowed: &'a AtomicBool,
    aborted: &'a AtomicBool,
    cancel_flag: Option<&'a Arc<AtomicBool>>,
    file_started: bool,
}

impl Sink for GrepLineSink<'_> {
    type Error = std::io::Error;

    fn matched(
        &mut self,
        _searcher: &grep_searcher::Searcher,
        mat: &SinkMatch<'_>,
    ) -> std::result::Result<bool, Self::Error> {
        if self
            .cancel_flag
            .is_some_and(|f| f.load(Ordering::Relaxed))
        {
            self.aborted.store(true, Ordering::Relaxed);
            return Ok(false);
        }
        if self.overflowed.load(Ordering::Relaxed) {
            return Ok(false);
        }

        let mut bytes = mat.bytes();
        if bytes.ends_with(b"\n") {
            bytes = &bytes[..bytes.len() - 1];
        }
        if bytes.ends_with(b"\r") {
            bytes = &bytes[..bytes.len() - 1];
        }

        let line = match std::str::from_utf8(bytes) {
            Ok(s) => s.to_owned(),
            Err(_) => NON_UTF8_LINE_PLACEHOLDER.to_owned(),
        };

        // Account for equivalent `rg --json` transport size so `rawOutputMaxBytes`
        // enforces the exact same safety budget against pathological huge outputs.
        let mut added = 128usize
            .saturating_add(self.raw_path_len)
            .saturating_add(bytes.len());
        if !self.file_started {
            self.file_started = true;
            // Approximate `begin` + `end` framing records for this file.
            added = added.saturating_add(160).saturating_add(self.raw_path_len * 2);
        }
        let prev = self.raw_bytes.fetch_add(added, Ordering::Relaxed);
        if prev.saturating_add(added) > self.max_raw_bytes {
            self.overflowed.store(true, Ordering::Relaxed);
            return Ok(false);
        }

        let line_number = mat
            .line_number()
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0);
        self.out.push(NativeGrepMatch {
            path: self.display_path.to_owned(),
            line_number,
            line,
        });
        Ok(true)
    }
}

/// Check if a path is an explicit hidden/ignored file that ripgrep searches directly.
fn is_explicit_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file())
}

fn run_grep_sync_impl(
    options: &NativeGrepOptions,
    cancel_flag: Option<&Arc<AtomicBool>>,
) -> NativeGrepResult {
    let workdir = PathBuf::from(&options.workdir);
    let explicit_path = options.path.as_deref();
    let walk_root = resolve_walk_root(&workdir, explicit_path);
    let max_raw_bytes = options.raw_output_max_bytes.max(0.0) as usize;
    let stderr_max_bytes = options.stderr_max_bytes.max(0.0) as usize;

    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return NativeGrepResult {
            status: "aborted".to_owned(),
            matches: Vec::new(),
            incomplete: None,
            error_message: Some("grep was aborted before completion".to_owned()),
            raw_bytes: 0.0,
        };
    }

    let matcher = match RegexMatcherBuilder::new().build(&options.pattern) {
        Ok(m) => m,
        Err(err) => {
            return NativeGrepResult {
                status: "invalid_pattern".to_owned(),
                matches: Vec::new(),
                incomplete: None,
                error_message: Some(format!("regex parse error:\n{err}")),
                raw_bytes: 0.0,
            };
        }
    };

    let threads = resolve_search_threads(options.threads);
    let mut wb = WalkBuilder::new(&walk_root);
    wb.standard_filters(true)
        .follow_links(false)
        .threads(threads);

    if let Some(include_glob) = options.include.as_deref() {
        let mut ov_builder = OverrideBuilder::new(&walk_root);
        if let Err(err) = ov_builder.add(include_glob) {
            return NativeGrepResult {
                status: "invalid_pattern".to_owned(),
                matches: Vec::new(),
                incomplete: None,
                error_message: Some(format!("error parsing glob '{include_glob}': {err}")),
                raw_bytes: 0.0,
            };
        }
        match ov_builder.build() {
            Ok(ov) => {
                wb.overrides(ov);
            }
            Err(err) => {
                return NativeGrepResult {
                    status: "invalid_pattern".to_owned(),
                    matches: Vec::new(),
                    incomplete: None,
                    error_message: Some(format!("error parsing glob '{include_glob}': {err}")),
                    raw_bytes: 0.0,
                };
            }
        }
    }

    let explicit_single_file = explicit_path.is_some() && is_explicit_file(&walk_root);

    let matches: Mutex<Vec<NativeGrepMatch>> = Mutex::new(Vec::new());
    let stderr = Mutex::new(StderrCollector::new(stderr_max_bytes));
    let raw_bytes = AtomicUsize::new(0);
    let overflowed = AtomicBool::new(false);
    let aborted = AtomicBool::new(false);

    if threads <= 1 {
        let mut local_errors = LocalStderrGuard::new(&stderr);
        let binary_detection = if explicit_single_file {
            BinaryDetection::convert(b'\x00')
        } else {
            BinaryDetection::quit(b'\x00')
        };
        let mut searcher = SearcherBuilder::new()
            .binary_detection(binary_detection)
            .line_number(true)
            .build();
        let mut file_matches: Vec<NativeGrepMatch> = Vec::new();
        for dent_res in wb.build() {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                aborted.store(true, Ordering::Relaxed);
                break;
            }
            if overflowed.load(Ordering::Relaxed) {
                break;
            }
            match dent_res {
                Ok(dent) => {
                    if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                        continue;
                    }
                    let (raw, display) =
                        format_entry_paths(dent.path(), &walk_root, &workdir, explicit_path);
                    file_matches.clear();
                    let mut sink = GrepLineSink {
                        display_path: &display,
                        raw_path_len: raw.len(),
                        out: &mut file_matches,
                        raw_bytes: &raw_bytes,
                        max_raw_bytes,
                        overflowed: &overflowed,
                        aborted: &aborted,
                        cancel_flag,
                        file_started: false,
                    };
                    if let Err(err) = searcher.search_path(&matcher, dent.path(), &mut sink) {
                        local_errors.push(format!("{}: {err}", dent.path().display()));
                    }
                    if aborted.load(Ordering::Relaxed) || overflowed.load(Ordering::Relaxed) {
                        break;
                    }
                    if !file_matches.is_empty() {
                        if let Ok(mut guard) = matches.lock() {
                            guard.append(&mut file_matches);
                        }
                    }
                }
                Err(err) => local_errors.push(err.to_string()),
            }
        }
    } else {
        wb.build_parallel().run(|| {
            let matcher_ref = &matcher;
            let walk_root_ref = &walk_root;
            let workdir_ref = &workdir;
            let matches_ref = &matches;
            let mut local_errors = LocalStderrGuard::new(&stderr);
            let raw_bytes_ref = &raw_bytes;
            let overflowed_ref = &overflowed;
            let aborted_ref = &aborted;

            let binary_detection = if explicit_single_file {
                BinaryDetection::convert(b'\x00')
            } else {
                BinaryDetection::quit(b'\x00')
            };
            let mut searcher = SearcherBuilder::new()
                .binary_detection(binary_detection)
                .line_number(true)
                .build();
            let mut file_matches: Vec<NativeGrepMatch> = Vec::new();

            Box::new(move |dent_res| {
                if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                    aborted_ref.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                if overflowed_ref.load(Ordering::Relaxed) {
                    return WalkState::Quit;
                }

                match dent_res {
                    Ok(dent) => {
                        let is_file = dent.file_type().is_some_and(|ft| ft.is_file());
                        if !is_file {
                            return WalkState::Continue;
                        }
                        let (raw, display) = format_entry_paths(
                            dent.path(),
                            walk_root_ref,
                            workdir_ref,
                            explicit_path,
                        );
                        file_matches.clear();
                        let mut sink = GrepLineSink {
                            display_path: &display,
                            raw_path_len: raw.len(),
                            out: &mut file_matches,
                            raw_bytes: raw_bytes_ref,
                            max_raw_bytes,
                            overflowed: overflowed_ref,
                            aborted: aborted_ref,
                            cancel_flag,
                            file_started: false,
                        };
                        if let Err(err) = searcher.search_path(matcher_ref, dent.path(), &mut sink) {
                            local_errors.push(format!("{}: {err}", dent.path().display()));
                        }
                        if aborted_ref.load(Ordering::Relaxed)
                            || overflowed_ref.load(Ordering::Relaxed)
                        {
                            return WalkState::Quit;
                        }
                        if !file_matches.is_empty() {
                            // Append the entire file's matches atomically so per-file
                            // grouping stays strictly contiguous (identical to `rg --json`).
                            if let Ok(mut guard) = matches_ref.lock() {
                                guard.append(&mut file_matches);
                            }
                        }
                    }
                    Err(err) => {
                        local_errors.push(err.to_string());
                    }
                }
                WalkState::Continue
            })
        });
    }

    let total_raw = raw_bytes.load(Ordering::Relaxed);
    maybe_trim_after_large_op(total_raw);

    if aborted.load(Ordering::Relaxed) || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return NativeGrepResult {
            status: "aborted".to_owned(),
            matches: Vec::new(),
            incomplete: None,
            error_message: Some("grep was aborted before completion".to_owned()),
            raw_bytes: total_raw as f64,
        };
    }

    if overflowed.load(Ordering::Relaxed) || total_raw > max_raw_bytes {
        return NativeGrepResult {
            status: "overflow".to_owned(),
            matches: Vec::new(),
            incomplete: None,
            error_message: Some(format!(
                "grep produced {total_raw} bytes of raw output, over the {max_raw_bytes}-byte cap"
            )),
            raw_bytes: total_raw as f64,
        };
    }

    let collected = matches.into_inner().unwrap_or_default();
    let stderr_collector = stderr
        .into_inner()
        .unwrap_or_else(|e| e.into_inner());
    let has_errors = !stderr_collector.is_empty();
    let stderr_text = stderr_collector.into_excerpt();

    if collected.is_empty() && has_errors {
        return NativeGrepResult {
            status: "failed".to_owned(),
            matches: Vec::new(),
            incomplete: None,
            error_message: Some(stderr_text),
            raw_bytes: total_raw as f64,
        };
    }

    NativeGrepResult {
        status: "ok".to_owned(),
        matches: collected,
        incomplete: if has_errors { Some(stderr_text) } else { None },
        error_message: None,
        raw_bytes: total_raw as f64,
    }
}

/// Run in-process ripgrep-compatible `glob` off the Node.js event loop.
#[napi]
pub async fn native_glob_async(
    options: NativeGlobOptions,
    cancel_token: Option<&NativeCancelToken>,
) -> napi::Result<NativeGlobResult> {
    let cancel_flag = cancel_token.map(NativeCancelToken::shared_flag);
    napi::tokio::task::spawn_blocking(move || run_glob_sync_impl(&options, cancel_flag.as_ref()))
        .await
        .map_err(|e| napi::Error::from_reason(format!("native_glob_async join error: {e}")))
}

/// Run in-process ripgrep-compatible `grep` off the Node.js event loop.
#[napi]
pub async fn native_grep_async(
    options: NativeGrepOptions,
    cancel_token: Option<&NativeCancelToken>,
) -> napi::Result<NativeGrepResult> {
    let cancel_flag = cancel_token.map(NativeCancelToken::shared_flag);
    napi::tokio::task::spawn_blocking(move || run_grep_sync_impl(&options, cancel_flag.as_ref()))
        .await
        .map_err(|e| napi::Error::from_reason(format!("native_grep_async join error: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{Duration, SystemTime};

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
    fn glob_respects_vcs_excludes_hidden_ignored_and_mtime_order() -> std::io::Result<()> {
        let root = make_temp_dir("glob")?;
        fs::create_dir_all(root.join(".git"))?;
        fs::create_dir_all(root.join("src"))?;
        fs::write(root.join(".gitignore"), "ignored.ts\n")?;
        fs::write(root.join(".git/config"), "git")?;
        fs::write(root.join(".hidden.ts"), "hidden")?;
        fs::write(root.join("ignored.ts"), "ignored")?;
        fs::write(root.join("src/a.ts"), "a")?;
        std::thread::sleep(Duration::from_millis(20));
        fs::write(root.join("src/b.ts"), "b")?;

        let res = run_glob_sync_impl(
            &NativeGlobOptions {
                workdir: root.to_string_lossy().into_owned(),
                pattern: "**/*.ts".to_owned(),
                path: None,
                raw_output_max_bytes: 20_000_000.0,
                stderr_max_bytes: 65_536.0,
                threads: Some(2),
            },
            None,
        );
        let _ = fs::remove_dir_all(&root);

        assert_eq!(res.status, "ok");
        assert!(res.paths.contains(&".hidden.ts".to_owned()));
        assert!(res.paths.contains(&"ignored.ts".to_owned()));
        assert!(res.paths.iter().all(|p| !p.contains(".git")));
        let idx_a = res.paths.iter().position(|p| p.ends_with("a.ts"));
        let idx_b = res.paths.iter().position(|p| p.ends_with("b.ts"));
        assert!(idx_a < idx_b, "expected a.ts before b.ts in ascending mtime order");
        Ok(())
    }

    #[test]
    fn grep_respects_gitignore_binary_non_utf8_and_include() -> std::io::Result<()> {
        let root = make_temp_dir("grep")?;
        fs::create_dir_all(root.join(".git"))?;
        fs::write(root.join(".gitignore"), "ignored.txt\n")?;
        fs::write(root.join("ignored.txt"), "needle\n")?;
        fs::write(root.join("keep.ts"), "first\nneedle one\nneedle two\r\n")?;
        fs::write(root.join("other.js"), "needle js\n")?;
        fs::write(root.join("binary.ts"), b"needle\x00binary\n")?;
        fs::write(root.join("badutf8.ts"), b"needle \xff\xfe bad\n")?;

        let res = run_grep_sync_impl(
            &NativeGrepOptions {
                workdir: root.to_string_lossy().into_owned(),
                pattern: "needle".to_owned(),
                path: None,
                include: Some("*.ts".to_owned()),
                raw_output_max_bytes: 20_000_000.0,
                stderr_max_bytes: 65_536.0,
                threads: Some(2),
            },
            None,
        );
        let _ = fs::remove_dir_all(&root);

        assert_eq!(res.status, "ok");
        assert!(res.matches.iter().all(|m| !m.path.contains("ignored.txt")));
        assert!(res.matches.iter().all(|m| !m.path.contains("other.js")));
        assert!(res.matches.iter().all(|m| !m.path.contains("binary.ts")));
        assert!(res
            .matches
            .iter()
            .any(|m| m.path == "keep.ts" && m.line_number == 2 && m.line == "needle one"));
        assert!(res
            .matches
            .iter()
            .any(|m| m.path == "keep.ts" && m.line_number == 3 && m.line == "needle two"));
        assert!(res.matches.iter().any(|m| {
            m.path == "badutf8.ts" && m.line_number == 1 && m.line == NON_UTF8_LINE_PLACEHOLDER
        }));
        Ok(())
    }

    #[test]
    fn grep_rejects_invalid_regex_and_honors_cancel_token() -> std::io::Result<()> {
        let root = make_temp_dir("grep-err")?;
        fs::write(root.join("a.txt"), "hello\n")?;

        let invalid = run_grep_sync_impl(
            &NativeGrepOptions {
                workdir: root.to_string_lossy().into_owned(),
                pattern: "[unclosed".to_owned(),
                path: None,
                include: None,
                raw_output_max_bytes: 20_000_000.0,
                stderr_max_bytes: 65_536.0,
                threads: Some(1),
            },
            None,
        );
        assert_eq!(invalid.status, "invalid_pattern");

        let token = NativeCancelToken::new();
        token.cancel();
        let aborted = run_grep_sync_impl(
            &NativeGrepOptions {
                workdir: root.to_string_lossy().into_owned(),
                pattern: "hello".to_owned(),
                path: None,
                include: None,
                raw_output_max_bytes: 20_000_000.0,
                stderr_max_bytes: 65_536.0,
                threads: Some(1),
            },
            Some(&token.shared_flag()),
        );
        let _ = fs::remove_dir_all(&root);
        assert_eq!(aborted.status, "aborted");
        Ok(())
    }
}
