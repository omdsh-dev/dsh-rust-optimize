//! Zero-fork Rust Git worktree snapshot, diff, capture, and ignore-check engine
//! for `@deepseek-ai/dsh-workspace-changes` (`dsh-rust-optimize/workspace-changes`).
//!
//! Eliminates per-turn `git rev-parse`, `git add --all`, `git write-tree`,
//! `git diff-tree`, `git ls-files`, `git check-ignore`, `git ls-tree`, and
//! `git cat-file` subprocess spawns by:
//! 1. Direct parent-walk `.git` directory / linked-worktree `gitdir:` + `commondir` discovery,
//! 2. Zero-copy `.git/index` parsing via `gix-index` with racy-clean detection so
//!    unmodified tracked files are recorded by OID with zero file reads,
//! 3. `ignore::WalkBuilder` worktree scanning respecting `.gitignore`, `info/exclude`,
//!    global gitignore, hidden files, `exclude_rel`, and nested git repo (gitlink) boundaries,
//! 4. Off-heap snapshot storage keyed by integer `snapshot_id` with O(1) unchanged-file skip,
//!    exact-content rename pairing (`-M`), and loose/packfile blob reading via `gix-odb`,
//! 5. Myers line diffing via `similar` with 3-line unified hunks and deadline-bounded
//!    coarse whole-file fallback matching upstream `compare.ts`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write as FmtWrite;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use gix_index::entry::{Mode as IndexMode, Stage as IndexStage};
use gix_index::hash::{Kind as HashKind, ObjectId};
use gix_odb::pack::Find as OdbFind;
use gix_odb::Header as OdbHeader;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{Match, WalkBuilder};
use napi_derive::napi;
use sha1::{Digest, Sha1};
use similar::{Algorithm, ChangeTag, TextDiff};

use crate::maybe_trim_after_large_op;

/// Bytes inspected for a NUL byte before classifying content as binary (matches git).
const BINARY_PROBE_BYTES: usize = 8000;
/// Context lines around each unified-diff change (matches upstream `compare.ts`).
const CONTEXT_LINES: usize = 3;
/// Minimum internal cap for worktree snapshot captures (16 MiB) so small user-configured
/// `max_file_bytes` values still yield exact git-style summary line counts while refusing
/// oversized comparisons in `read_worktree_diff_async`, yet gigantic artifacts cannot OOM.
const MIN_SNAPSHOT_CAPTURE_BYTES: usize = 16 * 1024 * 1024;

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeWorkspaceRepoInfo {
    pub root: String,
    pub git_dir: String,
    pub objects_dir: String,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeCapturedFile {
    /// `"absent" | "oversized" | "file"`
    pub kind: String,
    pub sha1_path: Option<String>,
    pub binary: bool,
    pub size: f64,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeDiffHunk {
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<String>,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeCompareTextResult {
    pub hunks: Vec<NativeDiffHunk>,
    pub added: u32,
    pub deleted: u32,
    pub coarse: bool,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeWorktreeChangedEntry {
    pub rel_path: String,
    pub added: u32,
    pub deleted: u32,
    pub binary: bool,
    pub oversized: bool,
    /// `"absent" | "git_blob" | "capture" | "oversized"`
    pub before_kind: String,
    pub before_ref: Option<String>,
    /// `"absent" | "git_blob" | "capture" | "oversized"`
    pub after_kind: String,
    pub after_ref: Option<String>,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeWorktreeDiffResult {
    pub entries: Vec<NativeWorktreeChangedEntry>,
    pub gitlinks: Vec<String>,
    /// 40-char lowercase hex SHA-1 digest of the turn-start snapshot tree state.
    pub before_hash: String,
    /// 40-char lowercase hex SHA-1 digest of the turn-end snapshot tree state.
    pub after_hash: String,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeWorktreeFileDiffResult {
    /// `"text" | "binary" | "oversized"`
    pub kind: String,
    pub before_exists: bool,
    pub after_exists: bool,
    pub hunks: Vec<NativeDiffHunk>,
    pub added: u32,
    pub deleted: u32,
    pub coarse: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStatKey {
    size: u64,
    mtime_sec: i64,
    mtime_nsec: u32,
    ino: u64,
}

#[derive(Debug, Clone)]
enum SnapshotFileRef {
    GitBlob { oid_hex: String },
    Capture { sha1_path: String, binary: bool },
    Oversized,
}

#[derive(Debug, Clone)]
struct SnapshotEntry {
    stat: FileStatKey,
    /// 20-byte Git blob SHA-1 (`sha1("blob <len>\0" + bytes)`), when available.
    git_oid: Option<[u8; 20]>,
    file_ref: SnapshotFileRef,
}

#[derive(Debug)]
struct WorktreeSnapshot {
    files: BTreeMap<String, SnapshotEntry>,
    gitlinks: BTreeSet<String>,
    digest: String,
}

#[derive(Default)]
struct SnapshotStore {
    next_id: u32,
    snapshots: HashMap<u32, Arc<WorktreeSnapshot>>,
}

impl SnapshotStore {
    fn insert(&mut self, snapshot: WorktreeSnapshot) -> u32 {
        loop {
            self.next_id = self.next_id.wrapping_add(1);
            if self.next_id == 0 {
                self.next_id = 1;
            }
            if !self.snapshots.contains_key(&self.next_id) {
                let id = self.next_id;
                self.snapshots.insert(id, Arc::new(snapshot));
                return id;
            }
        }
    }

    fn get(&self, id: u32) -> Option<Arc<WorktreeSnapshot>> {
        self.snapshots.get(&id).cloned()
    }

    fn remove(&mut self, id: u32) -> Option<Arc<WorktreeSnapshot>> {
        self.snapshots.remove(&id)
    }
}

static SNAPSHOT_STORE: OnceLock<Mutex<SnapshotStore>> = OnceLock::new();

fn snapshot_store() -> &'static Mutex<SnapshotStore> {
    SNAPSHOT_STORE.get_or_init(|| Mutex::new(SnapshotStore::default()))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn sha1_raw_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    hex_encode(&digest)
}

fn git_blob_oid(bytes: &[u8]) -> [u8; 20] {
    let mut hasher = Sha1::new();
    let header = format!("blob {}\0", bytes.len());
    hasher.update(header.as_bytes());
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = [0u8; 20];
    out.copy_from_slice(&digest);
    out
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(BINARY_PROBE_BYTES)].contains(&0)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp);
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn resolve_git_common_dir(git_dir: &Path) -> PathBuf {
    let commondir_file = git_dir.join("commondir");
    if let Ok(raw) = fs::read_to_string(&commondir_file) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let candidate = Path::new(trimmed);
            let joined = if candidate.is_absolute() {
                candidate.to_path_buf()
            } else {
                git_dir.join(candidate)
            };
            return canonicalize_clean(&joined).unwrap_or_else(|_| normalize_lexical(&joined));
        }
    }
    git_dir.to_path_buf()
}

fn canonicalize_clean(path: &Path) -> std::io::Result<PathBuf> {
    let canon = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let s = canon.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{rest}")));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(rest));
        }
    }
    Ok(canon)
}

fn normalize_rel_posix(path: &Path, root: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    if rel.as_os_str().is_empty() {
        return None;
    }
    let s = rel.to_string_lossy();
    if std::path::MAIN_SEPARATOR == '/' {
        Some(s.into_owned())
    } else {
        Some(s.replace('\\', "/"))
    }
}

fn extract_stat_key(meta: &fs::Metadata) -> FileStatKey {
    let size = meta.len();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        FileStatKey {
            size,
            mtime_sec: meta.mtime(),
            mtime_nsec: meta.mtime_nsec().clamp(0, 999_999_999) as u32,
            ino: meta.ino(),
        }
    }
    #[cfg(not(unix))]
    {
        let (mtime_sec, mtime_nsec) = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or((0, 0), |d| (d.as_secs() as i64, d.subsec_nanos()));
        FileStatKey {
            size,
            mtime_sec,
            mtime_nsec,
            ino: 0,
        }
    }
}

fn write_content_addressed_capture(captures_dir: &Path, bytes: &[u8]) -> std::io::Result<String> {
    let sha1_hex = sha1_raw_hex(bytes);
    fs::create_dir_all(captures_dir)?;
    let dest = captures_dir.join(&sha1_hex);
    match OpenOptions::new().write(true).create_new(true).open(&dest) {
        Ok(mut f) => {
            f.write_all(bytes)?;
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err),
    }
    Ok(dest.to_string_lossy().into_owned())
}

fn locate_git_workspace_inner(cwd: &Path) -> Option<NativeWorkspaceRepoInfo> {
    let mut dir = canonicalize_clean(cwd).ok()?;
    loop {
        let dot_git = dir.join(".git");
        if let Ok(meta) = fs::metadata(&dot_git) {
            if meta.is_dir() && dot_git.join("HEAD").exists() {
                let git_dir = canonicalize_clean(&dot_git).unwrap_or(dot_git);
                let common_dir = resolve_git_common_dir(&git_dir);
                let objects_dir = common_dir.join("objects");
                let objects_dir = canonicalize_clean(&objects_dir).unwrap_or(objects_dir);
                let root = canonicalize_clean(&dir).unwrap_or(dir);
                return Some(NativeWorkspaceRepoInfo {
                    root: root.to_string_lossy().into_owned(),
                    git_dir: git_dir.to_string_lossy().into_owned(),
                    objects_dir: objects_dir.to_string_lossy().into_owned(),
                });
            }
            if meta.is_file() {
                if let Ok(content) = fs::read_to_string(&dot_git) {
                    let trimmed = content.trim();
                    if let Some(raw_gitdir) = trimmed.strip_prefix("gitdir:") {
                        let raw_path = Path::new(raw_gitdir.trim());
                        let resolved = if raw_path.is_absolute() {
                            raw_path.to_path_buf()
                        } else {
                            dir.join(raw_path)
                        };
                        let git_dir = canonicalize_clean(&resolved)
                            .unwrap_or_else(|_| normalize_lexical(&resolved));
                        if git_dir.join("HEAD").exists() {
                            let common_dir = resolve_git_common_dir(&git_dir);
                            let objects_dir = common_dir.join("objects");
                            let objects_dir =
                                canonicalize_clean(&objects_dir).unwrap_or(objects_dir);
                            let root = canonicalize_clean(&dir).unwrap_or(dir);
                            return Some(NativeWorkspaceRepoInfo {
                                root: root.to_string_lossy().into_owned(),
                                git_dir: git_dir.to_string_lossy().into_owned(),
                                objects_dir: objects_dir.to_string_lossy().into_owned(),
                            });
                        }
                    }
                }
            }
        }
        if !dir.pop() {
            return None;
        }
    }
}

/// Walk upwards from `cwd` to locate a Git repository or linked worktree without
/// spawning a subprocess. Returns `null` when `cwd` is outside any repository.
#[napi]
pub fn locate_git_workspace(cwd: String) -> Option<NativeWorkspaceRepoInfo> {
    locate_git_workspace_inner(Path::new(&cwd))
}

fn capture_file_inner(
    path: &Path,
    captures_dir: &Path,
    max_file_bytes: usize,
) -> std::io::Result<Option<NativeCapturedFile>> {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(Some(NativeCapturedFile {
                kind: "absent".to_owned(),
                sha1_path: None,
                binary: false,
                size: 0.0,
            }));
        }
        Err(err) if err.kind() == ErrorKind::IsADirectory => {
            return Ok(None);
        }
        Err(err)
            if err.kind() == ErrorKind::PermissionDenied
                && fs::metadata(path).is_ok_and(|m| m.is_dir()) =>
        {
            return Ok(None);
        }
        Err(err) => return Err(err),
    };
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Ok(None);
    }

    let cap_plus_one = (max_file_bytes as u64).saturating_add(1);
    let mut buf = Vec::with_capacity((meta.len().min(cap_plus_one)) as usize);
    file.take(cap_plus_one).read_to_end(&mut buf)?;
    if buf.len() > max_file_bytes {
        return Ok(Some(NativeCapturedFile {
            kind: "oversized".to_owned(),
            sha1_path: None,
            binary: false,
            size: meta.len() as f64,
        }));
    }

    let binary = is_binary_bytes(&buf);
    let sha1_path = write_content_addressed_capture(captures_dir, &buf)?;
    Ok(Some(NativeCapturedFile {
        kind: "file".to_owned(),
        sha1_path: Some(sha1_path),
        binary,
        size: buf.len() as f64,
    }))
}

/// Capture the current content of `path` into content-addressed `<captures_dir>/<sha1>`.
/// Returns `null` when `path` is neither absent nor a regular file (e.g. a directory).
#[napi]
pub fn capture_file_sync(
    path: String,
    captures_dir: String,
    max_file_bytes: f64,
) -> napi::Result<Option<NativeCapturedFile>> {
    let max_bytes = if max_file_bytes.is_finite() && max_file_bytes >= 0.0 {
        max_file_bytes as usize
    } else {
        0
    };
    capture_file_inner(Path::new(&path), Path::new(&captures_dir), max_bytes)
        .map_err(|err| napi::Error::from_reason(format!("capture_file_sync failed: {err}")))
}

fn terminated_text(text: &str) -> String {
    if text.is_empty() || text.ends_with('\n') {
        text.to_owned()
    } else {
        let mut out = String::with_capacity(text.len() + 1);
        out.push_str(text);
        out.push('\n');
        out
    }
}

fn split_terminated_lines(terminated: &str) -> Vec<&str> {
    if terminated.is_empty() {
        Vec::new()
    } else {
        let body = terminated.strip_suffix('\n').unwrap_or(terminated);
        body.split('\n').collect()
    }
}

fn build_coarse_result(old_terminated: &str, new_terminated: &str) -> NativeCompareTextResult {
    let old_lines = split_terminated_lines(old_terminated);
    let new_lines = split_terminated_lines(new_terminated);
    let mut lines = Vec::with_capacity(old_lines.len() + new_lines.len());
    for l in &old_lines {
        let mut s = String::with_capacity(l.len() + 1);
        s.push('-');
        s.push_str(l);
        lines.push(s);
    }
    for l in &new_lines {
        let mut s = String::with_capacity(l.len() + 1);
        s.push('+');
        s.push_str(l);
        lines.push(s);
    }
    let deleted = old_lines.len() as u32;
    let added = new_lines.len() as u32;
    NativeCompareTextResult {
        hunks: vec![NativeDiffHunk {
            old_start: 1,
            old_lines: deleted,
            new_start: 1,
            new_lines: added,
            lines,
        }],
        added,
        deleted,
        coarse: true,
    }
}

fn compare_text_inner(
    before: Option<&str>,
    after: Option<&str>,
    timeout_ms: u32,
) -> NativeCompareTextResult {
    let old_text = terminated_text(before.unwrap_or(""));
    let new_text = terminated_text(after.unwrap_or(""));
    if old_text == new_text {
        return NativeCompareTextResult {
            hunks: Vec::new(),
            added: 0,
            deleted: 0,
            coarse: false,
        };
    }
    if timeout_ms == 0 {
        return build_coarse_result(&old_text, &new_text);
    }

    let deadline = Instant::now() + Duration::from_millis(u64::from(timeout_ms));
    let diff = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .deadline(deadline)
        .diff_lines(&old_text, &new_text);

    if Instant::now() >= deadline {
        return build_coarse_result(&old_text, &new_text);
    }

    let groups = diff.grouped_ops(CONTEXT_LINES);
    let mut hunks = Vec::with_capacity(groups.len());
    let mut added: u32 = 0;
    let mut deleted: u32 = 0;

    for group in groups {
        let (Some(first), Some(last)) = (group.first(), group.last()) else {
            continue;
        };
        let old_start_0 = first.old_range().start;
        let old_end_0 = last.old_range().end;
        let new_start_0 = first.new_range().start;
        let new_end_0 = last.new_range().end;
        let mut body = Vec::new();
        for op in group {
            for change in diff.iter_changes(&op) {
                let prefix = match change.tag() {
                    ChangeTag::Delete => {
                        deleted = deleted.saturating_add(1);
                        '-'
                    }
                    ChangeTag::Insert => {
                        added = added.saturating_add(1);
                        '+'
                    }
                    ChangeTag::Equal => ' ',
                };
                let raw = change.value();
                let line = raw.strip_suffix('\n').unwrap_or(raw);
                let mut formatted = String::with_capacity(line.len() + 1);
                formatted.push(prefix);
                formatted.push_str(line);
                body.push(formatted);
            }
        }
        hunks.push(NativeDiffHunk {
            old_start: (old_start_0 + 1) as u32,
            old_lines: old_end_0.saturating_sub(old_start_0) as u32,
            new_start: (new_start_0 + 1) as u32,
            new_lines: new_end_0.saturating_sub(new_start_0) as u32,
            lines: body,
        });
    }

    NativeCompareTextResult {
        hunks,
        added,
        deleted,
        coarse: false,
    }
}

/// Compare two whole-file texts line by line using Myers diff with 3 context lines
/// and a deadline that degrades to a single coarse whole-file replacement hunk.
#[napi]
pub fn compare_text_sync(
    before: Option<String>,
    after: Option<String>,
    timeout_ms: u32,
) -> NativeCompareTextResult {
    compare_text_inner(before.as_deref(), after.as_deref(), timeout_ms)
}

#[derive(Debug, Clone)]
struct IndexTrackedEntry {
    oid_bytes: [u8; 20],
    oid_hex: String,
    size: u32,
    mtime_sec: u32,
    mtime_nsec: u32,
    unconflicted: bool,
}

struct ParsedIndex {
    index_ts_sec: i64,
    index_ts_nsec: u32,
    tracked_files: HashMap<String, IndexTrackedEntry>,
    all_tracked_paths: HashSet<String>,
    gitlinks: BTreeSet<String>,
}

fn load_git_index(git_dir: &Path) -> std::io::Result<ParsedIndex> {
    let index_path = git_dir.join("index");
    if !index_path.exists() {
        return Ok(ParsedIndex {
            index_ts_sec: 0,
            index_ts_nsec: 0,
            tracked_files: HashMap::new(),
            all_tracked_paths: HashSet::new(),
            gitlinks: BTreeSet::new(),
        });
    }

    let opts = gix_index::decode::Options {
        thread_limit: Some(1),
        ..Default::default()
    };
    let index_file = gix_index::File::at(&index_path, HashKind::Sha1, true, opts)
        .map_err(|err| std::io::Error::other(format!("failed to parse git index: {err}")))?;

    let ts = index_file.timestamp();
    let index_ts_sec = ts.unix_seconds();
    let index_ts_nsec = ts.nanoseconds();
    let backing = index_file.path_backing();

    let mut tracked_files = HashMap::with_capacity(index_file.entries().len());
    let mut all_tracked_paths = HashSet::with_capacity(index_file.entries().len());
    let mut gitlinks = BTreeSet::new();

    for entry in index_file.entries() {
        let path_bytes: &[u8] = entry.path_in(backing).as_ref();
        let rel = String::from_utf8_lossy(path_bytes).into_owned();
        if entry.mode == IndexMode::COMMIT {
            gitlinks.insert(rel.clone());
            all_tracked_paths.insert(rel);
            continue;
        }
        all_tracked_paths.insert(rel.clone());
        if entry.mode == IndexMode::FILE || entry.mode == IndexMode::FILE_EXECUTABLE {
            let oid_slice = entry.id.as_slice();
            if oid_slice.len() == 20 {
                let mut oid_bytes = [0u8; 20];
                oid_bytes.copy_from_slice(oid_slice);
                let unconflicted = entry.stage() == IndexStage::Unconflicted;
                // Prefer stage 0 when multiple conflict stages exist for the same path.
                let should_insert = !tracked_files.contains_key(&rel) || unconflicted;
                if should_insert {
                    tracked_files.insert(
                        rel,
                        IndexTrackedEntry {
                            oid_bytes,
                            oid_hex: hex_encode(&oid_bytes),
                            size: entry.stat.size,
                            mtime_sec: entry.stat.mtime.secs,
                            mtime_nsec: entry.stat.mtime.nsecs,
                            unconflicted,
                        },
                    );
                }
            }
        }
    }

    Ok(ParsedIndex {
        index_ts_sec,
        index_ts_nsec,
        tracked_files,
        all_tracked_paths,
        gitlinks,
    })
}

fn is_index_stat_clean(
    stat: FileStatKey,
    entry: &IndexTrackedEntry,
    index_ts_sec: i64,
    index_ts_nsec: u32,
) -> bool {
    if !entry.unconflicted {
        return false;
    }
    if stat.size > u64::from(u32::MAX) || stat.size != u64::from(entry.size) {
        return false;
    }
    if (stat.mtime_sec as u32) != entry.mtime_sec {
        return false;
    }
    if entry.mtime_nsec != 0 && stat.mtime_nsec != entry.mtime_nsec {
        return false;
    }
    // Racy-clean guard: if file mtime >= index mtime, it could have changed in the same
    // timestamp quantum as `.git/index` and must be verified by reading its content.
    if stat.mtime_sec > index_ts_sec {
        return false;
    }
    if stat.mtime_sec == index_ts_sec && (entry.mtime_nsec == 0 || stat.mtime_nsec >= index_ts_nsec)
    {
        return false;
    }
    true
}

fn snapshot_single_file(
    abs_path: &Path,
    meta: &fs::Metadata,
    tracked: Option<&IndexTrackedEntry>,
    index_ts_sec: i64,
    index_ts_nsec: u32,
    captures_dir: &Path,
    snapshot_capture_cap: usize,
) -> std::io::Result<SnapshotEntry> {
    let stat = extract_stat_key(meta);
    if let Some(entry) = tracked {
        if is_index_stat_clean(stat, entry, index_ts_sec, index_ts_nsec) {
            return Ok(SnapshotEntry {
                stat,
                git_oid: Some(entry.oid_bytes),
                file_ref: SnapshotFileRef::GitBlob {
                    oid_hex: entry.oid_hex.clone(),
                },
            });
        }
    }

    if stat.size > snapshot_capture_cap as u64 {
        return Ok(SnapshotEntry {
            stat,
            git_oid: None,
            file_ref: SnapshotFileRef::Oversized,
        });
    }

    let file = File::open(abs_path)?;
    let cap_plus_one = (snapshot_capture_cap as u64).saturating_add(1);
    let mut buf = Vec::with_capacity((stat.size.min(cap_plus_one)) as usize);
    file.take(cap_plus_one).read_to_end(&mut buf)?;
    if buf.len() > snapshot_capture_cap {
        return Ok(SnapshotEntry {
            stat,
            git_oid: None,
            file_ref: SnapshotFileRef::Oversized,
        });
    }

    let blob_oid = git_blob_oid(&buf);
    if let Some(entry) = tracked {
        if entry.unconflicted && blob_oid == entry.oid_bytes {
            return Ok(SnapshotEntry {
                stat,
                git_oid: Some(entry.oid_bytes),
                file_ref: SnapshotFileRef::GitBlob {
                    oid_hex: entry.oid_hex.clone(),
                },
            });
        }
    }

    let binary = is_binary_bytes(&buf);
    let sha1_path = write_content_addressed_capture(captures_dir, &buf)?;
    Ok(SnapshotEntry {
        stat,
        git_oid: Some(blob_oid),
        file_ref: SnapshotFileRef::Capture { sha1_path, binary },
    })
}

fn compute_snapshot_digest(files: &BTreeMap<String, SnapshotEntry>) -> String {
    let mut hasher = Sha1::new();
    for (rel, entry) in files {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        match (&entry.git_oid, &entry.file_ref) {
            (Some(oid), _) => {
                hasher.update(b"O");
                hasher.update(oid);
            }
            (None, SnapshotFileRef::Oversized) => {
                hasher.update(b"X");
                hasher.update(entry.stat.size.to_le_bytes());
                hasher.update(entry.stat.mtime_sec.to_le_bytes());
                hasher.update(entry.stat.mtime_nsec.to_le_bytes());
                hasher.update(entry.stat.ino.to_le_bytes());
            }
            (None, SnapshotFileRef::Capture { sha1_path, .. }) => {
                hasher.update(b"C");
                hasher.update(sha1_path.as_bytes());
            }
            (None, SnapshotFileRef::GitBlob { oid_hex }) => {
                hasher.update(b"G");
                hasher.update(oid_hex.as_bytes());
            }
        }
        hasher.update(b"\n");
    }
    hex_encode(&hasher.finalize())
}

fn snapshot_worktree_sync(
    root: &Path,
    git_dir: &Path,
    captures_dir: &Path,
    exclude_rel: Option<&str>,
    max_file_bytes: usize,
) -> std::io::Result<WorktreeSnapshot> {
    let parsed_index = load_git_index(git_dir)?;
    let snapshot_capture_cap = max_file_bytes.max(MIN_SNAPSHOT_CAPTURE_BYTES);

    let exclude_normalized = exclude_rel.map(|s| s.trim_matches('/').to_owned());
    let exclude_prefix = exclude_normalized
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| format!("{s}/"));

    let index_gitlinks = parsed_index.gitlinks.clone();
    let discovered_gitlinks: Arc<Mutex<BTreeSet<String>>> = Arc::new(Mutex::new(BTreeSet::new()));
    let discovered_ref = Arc::clone(&discovered_gitlinks);
    let root_owned = root.to_path_buf();

    let mut wb = WalkBuilder::new(root);
    wb.standard_filters(false)
        .hidden(false)
        .parents(true)
        .ignore(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .follow_links(false);

    // Ensure linked-worktree `<commondir>/info/exclude` is always honored.
    let common_dir = resolve_git_common_dir(git_dir);
    let common_exclude = common_dir.join("info").join("exclude");
    if common_exclude.is_file() {
        let _ = wb.add_ignore(&common_exclude);
    }

    wb.filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }
        if entry.file_name() == ".git" {
            return false;
        }
        let Some(rel) = normalize_rel_posix(entry.path(), &root_owned) else {
            return true;
        };
        if let Some(ref excl) = exclude_normalized {
            if !excl.is_empty() && rel == *excl {
                return false;
            }
        }
        if let Some(ref prefix) = exclude_prefix {
            if rel.starts_with(prefix) {
                return false;
            }
        }
        if entry.file_type().is_some_and(|ft| ft.is_dir()) {
            if index_gitlinks.contains(&rel) {
                return false;
            }
            if fs::symlink_metadata(entry.path().join(".git")).is_ok() {
                if let Ok(mut guard) = discovered_ref.lock() {
                    guard.insert(rel);
                }
                return false;
            }
        }
        true
    });

    let mut files: BTreeMap<String, SnapshotEntry> = BTreeMap::new();

    for dent_res in wb.build() {
        let Ok(dent) = dent_res else {
            continue;
        };
        if dent.depth() == 0 {
            continue;
        }
        if !dent.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let Some(rel) = normalize_rel_posix(dent.path(), root) else {
            continue;
        };
        let Ok(meta) = dent.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let tracked = parsed_index.tracked_files.get(&rel);
        if let Ok(snap_entry) = snapshot_single_file(
            dent.path(),
            &meta,
            tracked,
            parsed_index.index_ts_sec,
            parsed_index.index_ts_nsec,
            captures_dir,
            snapshot_capture_cap,
        ) {
            files.insert(rel, snap_entry);
        }
    }

    // Tracked files in `.git/index` matching a `.gitignore` pattern are skipped by
    // `WalkBuilder` but ARE still tracked by git; include any that still exist on disk.
    for (rel, tracked) in &parsed_index.tracked_files {
        if files.contains_key(rel) {
            continue;
        }
        let abs = root.join(rel);
        let Ok(meta) = fs::symlink_metadata(&abs) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if let Ok(snap_entry) = snapshot_single_file(
            &abs,
            &meta,
            Some(tracked),
            parsed_index.index_ts_sec,
            parsed_index.index_ts_nsec,
            captures_dir,
            snapshot_capture_cap,
        ) {
            files.insert(rel.clone(), snap_entry);
        }
    }

    let mut gitlinks = parsed_index.gitlinks;
    if let Ok(guard) = discovered_gitlinks.lock() {
        for link in guard.iter() {
            gitlinks.insert(link.clone());
        }
    }

    let digest = compute_snapshot_digest(&files);
    Ok(WorktreeSnapshot {
        files,
        gitlinks,
        digest,
    })
}

/// Snapshot a Git working tree into off-heap Rust memory and return its `snapshot_id`.
#[napi]
pub async fn snapshot_worktree_async(
    root: String,
    git_dir: String,
    _objects_dir: String,
    captures_dir: String,
    exclude_rel: Option<String>,
    max_file_bytes: f64,
) -> napi::Result<u32> {
    let max_bytes = if max_file_bytes.is_finite() && max_file_bytes >= 0.0 {
        max_file_bytes as usize
    } else {
        0
    };
    let snapshot = napi::tokio::task::spawn_blocking(move || {
        snapshot_worktree_sync(
            Path::new(&root),
            Path::new(&git_dir),
            Path::new(&captures_dir),
            exclude_rel.as_deref(),
            max_bytes,
        )
    })
    .await
    .map_err(|err| napi::Error::from_reason(format!("snapshot_worktree_async join error: {err}")))?
    .map_err(|err| napi::Error::from_reason(format!("snapshot_worktree_async failed: {err}")))?;

    let id = snapshot_store()
        .lock()
        .map_err(|_| napi::Error::from_reason("snapshot store lock poisoned"))?
        .insert(snapshot);
    Ok(id)
}

enum LoadedSide {
    Absent,
    Oversized,
    Binary,
    Text(String),
}

fn load_git_blob_side(
    odb: &gix_odb::Handle,
    oid_hex: &str,
    max_bytes: usize,
) -> std::io::Result<LoadedSide> {
    let oid = ObjectId::from_hex(oid_hex.as_bytes())
        .map_err(|err| std::io::Error::other(format!("invalid git blob oid '{oid_hex}': {err}")))?;

    if let Some(header) = OdbHeader::try_header(odb, &oid)
        .map_err(|err| std::io::Error::other(format!("odb header failed for {oid_hex}: {err}")))?
    {
        if header.size() > max_bytes as u64 {
            return Ok(LoadedSide::Oversized);
        }
    } else {
        return Ok(LoadedSide::Absent);
    }

    let mut buf = Vec::new();
    let Some((data, _loc)) = OdbFind::try_find(odb, &oid, &mut buf)
        .map_err(|err| std::io::Error::other(format!("odb find failed for {oid_hex}: {err}")))?
    else {
        return Ok(LoadedSide::Absent);
    };

    if data.data.len() > max_bytes {
        return Ok(LoadedSide::Oversized);
    }
    if is_binary_bytes(data.data) {
        return Ok(LoadedSide::Binary);
    }
    Ok(LoadedSide::Text(
        String::from_utf8_lossy(data.data).into_owned(),
    ))
}

fn load_capture_side(path: &Path, max_bytes: usize) -> std::io::Result<LoadedSide> {
    let meta = fs::metadata(path)?;
    if meta.len() > max_bytes as u64 {
        return Ok(LoadedSide::Oversized);
    }
    let bytes = fs::read(path)?;
    if bytes.len() > max_bytes {
        return Ok(LoadedSide::Oversized);
    }
    if is_binary_bytes(&bytes) {
        return Ok(LoadedSide::Binary);
    }
    Ok(LoadedSide::Text(
        String::from_utf8_lossy(&bytes).into_owned(),
    ))
}

fn load_snapshot_side(
    entry: Option<&SnapshotEntry>,
    odb: &mut Option<gix_odb::Handle>,
    objects_dir: &Path,
    max_bytes: usize,
) -> std::io::Result<LoadedSide> {
    let Some(entry) = entry else {
        return Ok(LoadedSide::Absent);
    };
    match &entry.file_ref {
        SnapshotFileRef::Oversized => Ok(LoadedSide::Oversized),
        SnapshotFileRef::Capture { sha1_path, binary } => {
            if *binary {
                return Ok(LoadedSide::Binary);
            }
            load_capture_side(Path::new(sha1_path), max_bytes)
        }
        SnapshotFileRef::GitBlob { oid_hex } => {
            let handle = match odb {
                Some(h) => h,
                None => {
                    let opened = gix_odb::at(objects_dir, HashKind::Sha1).map_err(|err| {
                        std::io::Error::other(format!(
                            "failed to open git odb at {}: {err}",
                            objects_dir.display()
                        ))
                    })?;
                    odb.insert(opened)
                }
            };
            load_git_blob_side(handle, oid_hex, max_bytes)
        }
    }
}

fn entry_kind_and_ref(entry: Option<&SnapshotEntry>) -> (String, Option<String>) {
    match entry {
        None => ("absent".to_owned(), None),
        Some(e) => match &e.file_ref {
            SnapshotFileRef::GitBlob { oid_hex } => ("git_blob".to_owned(), Some(oid_hex.clone())),
            SnapshotFileRef::Capture { sha1_path, .. } => {
                ("capture".to_owned(), Some(sha1_path.clone()))
            }
            SnapshotFileRef::Oversized => ("oversized".to_owned(), None),
        },
    }
}

fn entries_known_equal(a: &SnapshotEntry, b: &SnapshotEntry) -> bool {
    if let (Some(oa), Some(ob)) = (a.git_oid, b.git_oid) {
        return oa == ob;
    }
    match (&a.file_ref, &b.file_ref) {
        (SnapshotFileRef::GitBlob { oid_hex: x }, SnapshotFileRef::GitBlob { oid_hex: y }) => {
            x == y
        }
        (
            SnapshotFileRef::Capture { sha1_path: x, .. },
            SnapshotFileRef::Capture { sha1_path: y, .. },
        ) => x == y,
        (SnapshotFileRef::Oversized, SnapshotFileRef::Oversized) => a.stat == b.stat,
        _ => false,
    }
}

fn diff_worktree_snapshots_sync(
    before: &WorktreeSnapshot,
    after: &WorktreeSnapshot,
    objects_dir: &Path,
    max_file_bytes: usize,
    diff_timeout_ms: u32,
) -> std::io::Result<NativeWorktreeDiffResult> {
    let gitlinks: Vec<String> = before.gitlinks.union(&after.gitlinks).cloned().collect();

    if before.digest == after.digest {
        return Ok(NativeWorktreeDiffResult {
            entries: Vec::new(),
            gitlinks,
            before_hash: before.digest.clone(),
            after_hash: after.digest.clone(),
        });
    }

    let snapshot_read_cap = max_file_bytes.max(MIN_SNAPSHOT_CAPTURE_BYTES);

    let mut modified: Vec<(String, Option<&SnapshotEntry>, Option<&SnapshotEntry>)> = Vec::new();
    let mut deleted: Vec<(&String, &SnapshotEntry)> = Vec::new();
    let mut added: Vec<(&String, &SnapshotEntry)> = Vec::new();

    for (path, b_entry) in &before.files {
        match after.files.get(path) {
            Some(a_entry) => {
                if !entries_known_equal(b_entry, a_entry) {
                    modified.push((path.clone(), Some(b_entry), Some(a_entry)));
                }
            }
            None => {
                deleted.push((path, b_entry));
            }
        }
    }
    for (path, a_entry) in &after.files {
        if !before.files.contains_key(path) {
            added.push((path, a_entry));
        }
    }

    // Exact-content rename pairing (matches `git diff-tree -r -M` for exact blob matches).
    let mut deleted_by_oid: HashMap<[u8; 20], Vec<usize>> = HashMap::new();
    for (idx, (_path, entry)) in deleted.iter().enumerate() {
        if entry.stat.size > 0 {
            if let Some(oid) = entry.git_oid {
                deleted_by_oid.entry(oid).or_default().push(idx);
            }
        }
    }
    let mut matched_deleted = vec![false; deleted.len()];
    let mut matched_added = vec![false; added.len()];
    for (a_idx, (a_path, a_entry)) in added.iter().enumerate() {
        if a_entry.stat.size == 0 {
            continue;
        }
        let Some(oid) = a_entry.git_oid else {
            continue;
        };
        if let Some(candidates) = deleted_by_oid.get(&oid) {
            if let Some(&d_idx) = candidates.iter().find(|&&i| !matched_deleted[i]) {
                matched_deleted[d_idx] = true;
                matched_added[a_idx] = true;
                modified.push(((*a_path).clone(), Some(deleted[d_idx].1), Some(*a_entry)));
            }
        }
    }
    for (idx, (path, entry)) in deleted.into_iter().enumerate() {
        if !matched_deleted[idx] {
            modified.push((path.clone(), Some(entry), None));
        }
    }
    for (idx, (path, entry)) in added.into_iter().enumerate() {
        if !matched_added[idx] {
            modified.push((path.clone(), None, Some(entry)));
        }
    }

    modified.sort_by(|a, b| a.0.cmp(&b.0));

    let mut odb: Option<gix_odb::Handle> = None;
    let mut entries = Vec::with_capacity(modified.len());
    let mut approx_bytes = 0usize;

    for (rel_path, before_opt, after_opt) in modified {
        let (before_kind, before_ref) = entry_kind_and_ref(before_opt);
        let (after_kind, after_ref) = entry_kind_and_ref(after_opt);

        // Exact-content rename has identical before/after OIDs: 0 added, 0 deleted.
        let is_exact_rename = match (before_opt, after_opt) {
            (Some(b), Some(a)) => entries_known_equal(b, a),
            _ => false,
        };
        if is_exact_rename {
            let binary = match after_opt.map(|e| &e.file_ref) {
                Some(SnapshotFileRef::Capture { binary, .. }) => *binary,
                Some(SnapshotFileRef::GitBlob { .. }) => matches!(
                    load_snapshot_side(after_opt, &mut odb, objects_dir, snapshot_read_cap)?,
                    LoadedSide::Binary
                ),
                _ => false,
            };
            entries.push(NativeWorktreeChangedEntry {
                rel_path,
                added: 0,
                deleted: 0,
                binary,
                oversized: false,
                before_kind,
                before_ref,
                after_kind,
                after_ref,
            });
            continue;
        }

        let before_side = load_snapshot_side(before_opt, &mut odb, objects_dir, snapshot_read_cap)?;
        let after_side = load_snapshot_side(after_opt, &mut odb, objects_dir, snapshot_read_cap)?;

        match (before_side, after_side) {
            (LoadedSide::Oversized, _) | (_, LoadedSide::Oversized) => {
                entries.push(NativeWorktreeChangedEntry {
                    rel_path,
                    added: 0,
                    deleted: 0,
                    binary: false,
                    oversized: true,
                    before_kind,
                    before_ref,
                    after_kind,
                    after_ref,
                });
            }
            (LoadedSide::Binary, _) | (_, LoadedSide::Binary) => {
                entries.push(NativeWorktreeChangedEntry {
                    rel_path,
                    added: 0,
                    deleted: 0,
                    binary: true,
                    oversized: false,
                    before_kind,
                    before_ref,
                    after_kind,
                    after_ref,
                });
            }
            (b_side, a_side) => {
                let b_text = match b_side {
                    LoadedSide::Text(s) => {
                        approx_bytes = approx_bytes.saturating_add(s.len());
                        Some(s)
                    }
                    LoadedSide::Absent => None,
                    LoadedSide::Binary | LoadedSide::Oversized => None,
                };
                let a_text = match a_side {
                    LoadedSide::Text(s) => {
                        approx_bytes = approx_bytes.saturating_add(s.len());
                        Some(s)
                    }
                    LoadedSide::Absent => None,
                    LoadedSide::Binary | LoadedSide::Oversized => None,
                };
                let cmp = compare_text_inner(b_text.as_deref(), a_text.as_deref(), diff_timeout_ms);
                entries.push(NativeWorktreeChangedEntry {
                    rel_path,
                    added: cmp.added,
                    deleted: cmp.deleted,
                    binary: false,
                    oversized: false,
                    before_kind,
                    before_ref,
                    after_kind,
                    after_ref,
                });
            }
        }
    }

    maybe_trim_after_large_op(approx_bytes);

    Ok(NativeWorktreeDiffResult {
        entries,
        gitlinks,
        before_hash: before.digest.clone(),
        after_hash: after.digest.clone(),
    })
}

/// Diff two off-heap worktree snapshots and return changed entries (with content refs
/// for lazy `read_worktree_diff_async`) plus discovered gitlink paths.
#[napi]
pub async fn diff_worktree_snapshots_async(
    before_id: u32,
    after_id: u32,
    objects_dir: String,
    max_file_bytes: f64,
    diff_timeout_ms: u32,
) -> napi::Result<NativeWorktreeDiffResult> {
    let (before, after) = {
        let store = snapshot_store()
            .lock()
            .map_err(|_| napi::Error::from_reason("snapshot store lock poisoned"))?;
        let b = store.get(before_id).ok_or_else(|| {
            napi::Error::from_reason(format!("before snapshot {before_id} not found"))
        })?;
        let a = store.get(after_id).ok_or_else(|| {
            napi::Error::from_reason(format!("after snapshot {after_id} not found"))
        })?;
        (b, a)
    };
    let max_bytes = if max_file_bytes.is_finite() && max_file_bytes >= 0.0 {
        max_file_bytes as usize
    } else {
        0
    };

    napi::tokio::task::spawn_blocking(move || {
        diff_worktree_snapshots_sync(
            &before,
            &after,
            Path::new(&objects_dir),
            max_bytes,
            diff_timeout_ms,
        )
    })
    .await
    .map_err(|err| {
        napi::Error::from_reason(format!("diff_worktree_snapshots_async join error: {err}"))
    })?
    .map_err(|err| napi::Error::from_reason(format!("diff_worktree_snapshots_async failed: {err}")))
}

fn load_ref_side(
    kind: &str,
    ref_val: Option<&str>,
    odb: &mut Option<gix_odb::Handle>,
    objects_dir: &Path,
    max_bytes: usize,
) -> std::io::Result<LoadedSide> {
    match kind {
        "absent" => Ok(LoadedSide::Absent),
        "oversized" => Ok(LoadedSide::Oversized),
        "capture" => {
            let path = ref_val.ok_or_else(|| {
                std::io::Error::new(ErrorKind::InvalidInput, "missing capture path ref")
            })?;
            load_capture_side(Path::new(path), max_bytes)
        }
        "git_blob" => {
            let oid_hex = ref_val.ok_or_else(|| {
                std::io::Error::new(ErrorKind::InvalidInput, "missing git_blob oid ref")
            })?;
            let handle = match odb {
                Some(h) => h,
                None => {
                    let opened = gix_odb::at(objects_dir, HashKind::Sha1).map_err(|err| {
                        std::io::Error::other(format!(
                            "failed to open git odb at {}: {err}",
                            objects_dir.display()
                        ))
                    })?;
                    odb.insert(opened)
                }
            };
            load_git_blob_side(handle, oid_hex, max_bytes)
        }
        other => Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("unknown snapshot side kind '{other}'"),
        )),
    }
}

fn read_worktree_diff_sync(
    objects_dir: &Path,
    before_kind: &str,
    before_ref: Option<&str>,
    after_kind: &str,
    after_ref: Option<&str>,
    max_file_bytes: usize,
    diff_timeout_ms: u32,
) -> std::io::Result<NativeWorktreeFileDiffResult> {
    let mut odb: Option<gix_odb::Handle> = None;
    let before_side = load_ref_side(
        before_kind,
        before_ref,
        &mut odb,
        objects_dir,
        max_file_bytes,
    )?;
    let after_side = load_ref_side(after_kind, after_ref, &mut odb, objects_dir, max_file_bytes)?;

    match (before_side, after_side) {
        (LoadedSide::Oversized, _) | (_, LoadedSide::Oversized) => {
            Ok(NativeWorktreeFileDiffResult {
                kind: "oversized".to_owned(),
                before_exists: before_kind != "absent",
                after_exists: after_kind != "absent",
                hunks: Vec::new(),
                added: 0,
                deleted: 0,
                coarse: false,
            })
        }
        (LoadedSide::Binary, _) | (_, LoadedSide::Binary) => Ok(NativeWorktreeFileDiffResult {
            kind: "binary".to_owned(),
            before_exists: before_kind != "absent",
            after_exists: after_kind != "absent",
            hunks: Vec::new(),
            added: 0,
            deleted: 0,
            coarse: false,
        }),
        (b_side, a_side) => {
            let b_text = match b_side {
                LoadedSide::Text(s) => Some(s),
                _ => None,
            };
            let a_text = match a_side {
                LoadedSide::Text(s) => Some(s),
                _ => None,
            };
            let before_exists = b_text.is_some();
            let after_exists = a_text.is_some();
            let cmp = compare_text_inner(b_text.as_deref(), a_text.as_deref(), diff_timeout_ms);
            Ok(NativeWorktreeFileDiffResult {
                kind: "text".to_owned(),
                before_exists,
                after_exists,
                hunks: cmp.hunks,
                added: cmp.added,
                deleted: cmp.deleted,
                coarse: cmp.coarse,
            })
        }
    }
}

/// On-demand before/after file comparison from git blobs or content-addressed captures,
/// enforcing `max_file_bytes` and returning text hunks or binary/oversized classification.
#[napi]
pub async fn read_worktree_diff_async(
    objects_dir: String,
    before_kind: String,
    before_ref: Option<String>,
    after_kind: String,
    after_ref: Option<String>,
    max_file_bytes: f64,
    diff_timeout_ms: u32,
) -> napi::Result<NativeWorktreeFileDiffResult> {
    let max_bytes = if max_file_bytes.is_finite() && max_file_bytes >= 0.0 {
        max_file_bytes as usize
    } else {
        0
    };
    napi::tokio::task::spawn_blocking(move || {
        read_worktree_diff_sync(
            Path::new(&objects_dir),
            &before_kind,
            before_ref.as_deref(),
            &after_kind,
            after_ref.as_deref(),
            max_bytes,
            diff_timeout_ms,
        )
    })
    .await
    .map_err(|err| napi::Error::from_reason(format!("read_worktree_diff_async join error: {err}")))?
    .map_err(|err| napi::Error::from_reason(format!("read_worktree_diff_async failed: {err}")))
}

fn load_dir_gitignore(dir: &Path) -> Gitignore {
    let gi_path = dir.join(".gitignore");
    if !gi_path.is_file() {
        return Gitignore::empty();
    }
    let mut builder = GitignoreBuilder::new(dir);
    let _ = builder.add(&gi_path);
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

fn load_repo_exclude_gitignore(root: &Path, git_dir: &Path) -> Gitignore {
    let common_dir = resolve_git_common_dir(git_dir);
    let exclude_path = common_dir.join("info").join("exclude");
    if !exclude_path.is_file() {
        return Gitignore::empty();
    }
    let mut builder = GitignoreBuilder::new(root);
    let _ = builder.add(&exclude_path);
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

fn check_ignored_paths_inner(root: &Path, git_dir: &Path, rel_paths: &[String]) -> Vec<String> {
    if rel_paths.is_empty() {
        return Vec::new();
    }

    let tracked = load_git_index(git_dir)
        .map(|idx| idx.all_tracked_paths)
        .unwrap_or_default();

    let exclude_gi = load_repo_exclude_gitignore(root, git_dir);
    let (global_gi, _) = GitignoreBuilder::new(root).build_global();
    let mut dir_cache: HashMap<PathBuf, Gitignore> = HashMap::new();

    let mut out = Vec::new();

    for rel in rel_paths {
        let normalized = rel.replace('\\', "/");
        if normalized.is_empty() || tracked.contains(&normalized) {
            continue;
        }

        let parts: Vec<&str> = normalized.split('/').filter(|p| !p.is_empty()).collect();
        if parts.is_empty() {
            continue;
        }

        // Check ancestor directories top-down, then the file itself.
        // Git never un-ignores a path inside an ignored parent directory.
        let mut ignored = false;
        let mut current = root.to_path_buf();
        for (idx, part) in parts.iter().enumerate() {
            current.push(part);
            let is_dir = idx + 1 < parts.len();

            // Collect enclosing directories from deepest (`current.parent()`) up to `root`.
            let mut match_result = Match::None;
            let mut ancestor = current.parent().map(Path::to_path_buf);
            while let Some(dir) = ancestor {
                if !dir.starts_with(root) {
                    break;
                }
                let gi = dir_cache
                    .entry(dir.clone())
                    .or_insert_with(|| load_dir_gitignore(&dir));
                let m = gi.matched(&current, is_dir);
                if !matches!(m, Match::None) {
                    match_result = m.map(|_| ());
                    break;
                }
                if dir == root {
                    break;
                }
                ancestor = dir.parent().map(Path::to_path_buf);
            }

            if matches!(match_result, Match::None) {
                let m = exclude_gi.matched(&current, is_dir);
                if !matches!(m, Match::None) {
                    match_result = m.map(|_| ());
                }
            }
            if matches!(match_result, Match::None) {
                let m = global_gi.matched(&current, is_dir);
                if !matches!(m, Match::None) {
                    match_result = m.map(|_| ());
                }
            }

            if matches!(match_result, Match::Ignore(_)) {
                ignored = true;
                break;
            }
        }

        if ignored {
            out.push(rel.clone());
        }
    }

    out
}

/// Return the subset of worktree-relative paths that Git ignores, excluding tracked
/// files in `.git/index` (matching `git check-ignore --stdin` with zero process forks).
#[napi]
pub fn check_ignored_paths_sync(
    root: String,
    git_dir: String,
    rel_paths: Vec<String>,
) -> Vec<String> {
    check_ignored_paths_inner(Path::new(&root), Path::new(&git_dir), &rel_paths)
}

/// Free an off-heap worktree snapshot stored in Rust memory.
#[napi]
pub fn release_workspace_snapshot(snapshot_id: u32) -> bool {
    let removed = match snapshot_store().lock() {
        Ok(mut guard) => guard.remove(snapshot_id),
        Err(_) => None,
    };
    if let Some(snap) = removed {
        let approx_bytes = snap.files.len().saturating_mul(128);
        drop(snap);
        maybe_trim_after_large_op(approx_bytes);
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(prefix: &str) -> std::io::Result<PathBuf> {
        let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "dsh-ropt-wc-{prefix}-{}-{seq}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        canonicalize_clean(&dir)
    }

    fn run_git(cwd: &Path, args: &[&str]) -> std::io::Result<()> {
        let status = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()?;
        if !status.success() {
            return Err(std::io::Error::other(format!(
                "git {:?} failed with {status}",
                args
            )));
        }
        Ok(())
    }

    #[test]
    fn locate_non_git_and_git_and_worktree() -> std::io::Result<()> {
        let plain = make_temp_dir("plain")?;
        assert!(locate_git_workspace_inner(&plain).is_none());

        let repo = make_temp_dir("repo")?;
        run_git(&repo, &["init", "-q", "-b", "main"])?;
        fs::write(repo.join("a.txt"), "hello\n")?;
        run_git(&repo, &["add", "-A"])?;
        run_git(&repo, &["commit", "-q", "-m", "init"])?;

        let sub = repo.join("nested/dir");
        fs::create_dir_all(&sub)?;
        let Some(info) = locate_git_workspace_inner(&sub) else {
            return Err(std::io::Error::other("expected git workspace"));
        };
        assert_eq!(PathBuf::from(&info.root), repo);
        assert_eq!(PathBuf::from(&info.git_dir), repo.join(".git"));
        assert_eq!(PathBuf::from(&info.objects_dir), repo.join(".git/objects"));

        // Linked worktree resolves commondir -> main repo objects
        let wt_parent = make_temp_dir("wt")?;
        let wt = wt_parent.join("linked");
        let wt_str = wt.to_string_lossy();
        let wt_arg = wt_str.strip_prefix(r"\\?\").unwrap_or(&wt_str);
        run_git(&repo, &["worktree", "add", "-q", "-b", "wt-branch", wt_arg])?;
        let Some(wt_info) = locate_git_workspace_inner(&wt) else {
            return Err(std::io::Error::other("expected worktree workspace"));
        };
        assert_eq!(PathBuf::from(&wt_info.root), wt);
        assert_eq!(
            PathBuf::from(&wt_info.objects_dir),
            repo.join(".git/objects")
        );

        let _ = fs::remove_dir_all(&plain);
        let _ = fs::remove_dir_all(&wt_parent);
        let _ = fs::remove_dir_all(&repo);
        Ok(())
    }

    #[test]
    fn capture_file_absent_regular_binary_oversized_and_dir() -> std::io::Result<()> {
        let dir = make_temp_dir("cap")?;
        let captures = dir.join("captures");

        // Absent
        let absent = capture_file_inner(&dir.join("missing.txt"), &captures, 64)?;
        assert_eq!(
            absent,
            Some(NativeCapturedFile {
                kind: "absent".to_owned(),
                sha1_path: None,
                binary: false,
                size: 0.0,
            })
        );

        // Directory returns None
        let sub = dir.join("adir");
        fs::create_dir_all(&sub)?;
        assert!(capture_file_inner(&sub, &captures, 64)?.is_none());

        // Text file
        let txt = dir.join("a.txt");
        fs::write(&txt, "line1\nline2\n")?;
        let Some(cap_txt) = capture_file_inner(&txt, &captures, 64)? else {
            return Err(std::io::Error::other("expected text capture"));
        };
        assert_eq!(cap_txt.kind, "file");
        assert!(!cap_txt.binary);
        assert_eq!(cap_txt.size, 12.0);
        assert!(cap_txt
            .sha1_path
            .as_deref()
            .is_some_and(|p| Path::new(p).is_file()));

        // Binary file
        let bin = dir.join("bin.dat");
        fs::write(&bin, [65u8, 0, 66, 255])?;
        let Some(cap_bin) = capture_file_inner(&bin, &captures, 64)? else {
            return Err(std::io::Error::other("expected binary capture"));
        };
        assert_eq!(cap_bin.kind, "file");
        assert!(cap_bin.binary);

        // Oversized file
        let big = dir.join("big.txt");
        fs::write(&big, "x".repeat(65))?;
        let Some(cap_big) = capture_file_inner(&big, &captures, 64)? else {
            return Err(std::io::Error::other("expected oversized capture"));
        };
        assert_eq!(cap_big.kind, "oversized");
        assert!(cap_big.sha1_path.is_none());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn compare_text_myers_hunks_and_coarse_fallback() {
        // Equal (including trailing newline normalization)
        let eq = compare_text_inner(Some("a\nb"), Some("a\nb\n"), 100);
        assert!(eq.hunks.is_empty());
        assert_eq!(eq.added, 0);
        assert_eq!(eq.deleted, 0);
        assert!(!eq.coarse);

        // Modified line with context
        let mod_res = compare_text_inner(Some("l1\nl2\nl3\n"), Some("l1\nl2 model\nl3\n"), 100);
        assert!(!mod_res.coarse);
        assert_eq!(mod_res.added, 1);
        assert_eq!(mod_res.deleted, 1);
        assert_eq!(
            mod_res.hunks,
            vec![NativeDiffHunk {
                old_start: 1,
                old_lines: 3,
                new_start: 1,
                new_lines: 3,
                lines: vec![
                    " l1".to_owned(),
                    "-l2".to_owned(),
                    "+l2 model".to_owned(),
                    " l3".to_owned(),
                ],
            }]
        );

        // Added from absent
        let add_res = compare_text_inner(None, Some("A=1\nB=2\n"), 100);
        assert_eq!(add_res.added, 2);
        assert_eq!(add_res.deleted, 0);
        assert_eq!(
            add_res.hunks,
            vec![NativeDiffHunk {
                old_start: 1,
                old_lines: 0,
                new_start: 1,
                new_lines: 2,
                lines: vec!["+A=1".to_owned(), "+B=2".to_owned()],
            }]
        );

        // Deleted to absent
        let del_res = compare_text_inner(Some("x\n"), None, 100);
        assert_eq!(del_res.added, 0);
        assert_eq!(del_res.deleted, 1);
        assert_eq!(
            del_res.hunks,
            vec![NativeDiffHunk {
                old_start: 1,
                old_lines: 1,
                new_start: 1,
                new_lines: 0,
                lines: vec!["-x".to_owned()],
            }]
        );

        // Coarse fallback on 0ms timeout
        let coarse = compare_text_inner(Some("a\nb\n"), Some("a\nc\n"), 0);
        assert!(coarse.coarse);
        assert_eq!(coarse.added, 2);
        assert_eq!(coarse.deleted, 2);
        assert_eq!(
            coarse.hunks,
            vec![NativeDiffHunk {
                old_start: 1,
                old_lines: 2,
                new_start: 1,
                new_lines: 2,
                lines: vec![
                    "-a".to_owned(),
                    "-b".to_owned(),
                    "+a".to_owned(),
                    "+c".to_owned(),
                ],
            }]
        );
    }

    #[test]
    fn worktree_snapshot_diff_fresh_init_dirty_untracked_deleted_binary_oversized_gitignore_gitlink(
    ) -> std::io::Result<()> {
        // Fresh git init (no index yet)
        let fresh = make_temp_dir("fresh")?;
        let fresh_cap = make_temp_dir("fresh-cap")?;
        run_git(&fresh, &["init", "-q", "-b", "main"])?;
        let s0 = snapshot_worktree_sync(&fresh, &fresh.join(".git"), &fresh_cap, None, 1024)?;
        fs::write(fresh.join("first.txt"), "one\n")?;
        let s1 = snapshot_worktree_sync(&fresh, &fresh.join(".git"), &fresh_cap, None, 1024)?;
        let fresh_diff =
            diff_worktree_snapshots_sync(&s0, &s1, &fresh.join(".git/objects"), 1024, 100)?;
        assert_eq!(fresh_diff.entries.len(), 1);
        assert_eq!(fresh_diff.entries[0].rel_path, "first.txt");
        assert_eq!(fresh_diff.entries[0].added, 1);
        let _ = fs::remove_dir_all(&fresh);
        let _ = fs::remove_dir_all(&fresh_cap);

        // Full repository scenario
        let repo = make_temp_dir("full")?;
        let captures = make_temp_dir("full-cap")?;
        run_git(&repo, &["init", "-q", "-b", "main"])?;
        fs::write(repo.join(".gitignore"), ".env*\nignored_dir/\n")?;
        fs::write(repo.join("committed.txt"), "l1\nl2\nl3\n")?;
        fs::write(repo.join("prior_dirty.txt"), "base\n")?;
        fs::write(repo.join("to_delete.txt"), "bye\n")?;
        fs::write(repo.join("to_rename.txt"), "keepme\n")?;
        fs::write(
            repo.join("long.txt"),
            format!("{}\n", "0123456789".repeat(10)),
        )?;
        run_git(&repo, &["add", "-A"])?;
        run_git(&repo, &["commit", "-q", "-m", "init"])?;

        // Nested git repo (gitlink)
        let sub = repo.join("subrepo");
        fs::create_dir_all(&sub)?;
        run_git(&sub, &["init", "-q", "-b", "main"])?;
        fs::write(sub.join("inner.txt"), "inner\n")?;
        run_git(&sub, &["add", "-A"])?;
        run_git(&sub, &["commit", "-q", "-m", "sub"])?;
        run_git(&repo, &["add", "subrepo"])?;
        run_git(&repo, &["commit", "-q", "-m", "add gitlink"])?;

        // Prior uncommitted edits before turn start (must NOT appear in turn diff)
        fs::write(repo.join("prior_dirty.txt"), "user edit\n")?;
        fs::write(repo.join("prior_untracked.txt"), "user untracked\n")?;

        let git_dir = repo.join(".git");
        let objects_dir = git_dir.join("objects");
        let before = snapshot_worktree_sync(&repo, &git_dir, &captures, None, 64)?;

        // Turn mutations
        fs::write(repo.join("committed.txt"), "l1\nl2 edited\nl3\nl4\n")?;
        fs::remove_file(repo.join("to_delete.txt"))?;
        fs::rename(repo.join("to_rename.txt"), repo.join("renamed.txt"))?;
        fs::write(repo.join("new_untracked.txt"), "n1\nn2\n")?;
        fs::write(repo.join("bin.dat"), [0u8, 1, 2, 255])?;
        fs::write(
            repo.join("long.txt"),
            format!("{}\nmore\n", "0123456789".repeat(10)),
        )?;
        // Ignored & gitlink edits should NOT appear in worktree diff
        fs::write(repo.join(".env"), "SECRET=1\n")?;
        fs::create_dir_all(repo.join("ignored_dir"))?;
        fs::write(repo.join("ignored_dir/x.txt"), "x\n")?;
        fs::write(sub.join("inner.txt"), "inner edited\n")?;

        let after = snapshot_worktree_sync(&repo, &git_dir, &captures, None, 64)?;
        let diff = diff_worktree_snapshots_sync(&before, &after, &objects_dir, 64, 100)?;

        assert_eq!(diff.before_hash.len(), 40);
        assert_eq!(diff.after_hash.len(), 40);
        assert_ne!(diff.before_hash, diff.after_hash);
        assert!(diff.gitlinks.contains(&"subrepo".to_owned()));

        let paths: Vec<&str> = diff.entries.iter().map(|e| e.rel_path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "bin.dat",
                "committed.txt",
                "long.txt",
                "new_untracked.txt",
                "renamed.txt",
                "to_delete.txt",
            ]
        );

        // Verify binary entry
        assert!(diff.entries[0].binary);
        // Verify committed.txt counts
        assert_eq!(diff.entries[1].added, 2);
        assert_eq!(diff.entries[1].deleted, 1);
        // Verify long.txt keeps counts in summary but returns oversized on diff read
        assert_eq!(diff.entries[2].added, 1);
        assert_eq!(diff.entries[2].deleted, 0);
        let long_diff = read_worktree_diff_sync(
            &objects_dir,
            &diff.entries[2].before_kind,
            diff.entries[2].before_ref.as_deref(),
            &diff.entries[2].after_kind,
            diff.entries[2].after_ref.as_deref(),
            64,
            100,
        )?;
        assert_eq!(long_diff.kind, "oversized");

        // Verify exact rename diff has empty hunks & both sides exist
        let ren = &diff.entries[4];
        assert_eq!(ren.added, 0);
        assert_eq!(ren.deleted, 0);
        let ren_diff = read_worktree_diff_sync(
            &objects_dir,
            &ren.before_kind,
            ren.before_ref.as_deref(),
            &ren.after_kind,
            ren.after_ref.as_deref(),
            64,
            100,
        )?;
        assert_eq!(ren_diff.kind, "text");
        assert!(ren_diff.before_exists);
        assert!(ren_diff.after_exists);
        assert!(ren_diff.hunks.is_empty());

        // Verify check_ignored_paths_sync
        let ignored = check_ignored_paths_inner(
            &repo,
            &git_dir,
            &[
                ".env".to_owned(),
                "ignored_dir/x.txt".to_owned(),
                "committed.txt".to_owned(),
                "new_untracked.txt".to_owned(),
            ],
        );
        assert_eq!(
            ignored,
            vec![".env".to_owned(), "ignored_dir/x.txt".to_owned()]
        );

        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&captures);
        Ok(())
    }
}
