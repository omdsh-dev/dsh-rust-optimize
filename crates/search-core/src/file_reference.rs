//! Parallel BFS workspace index and exact 1:1 scorer for
//! `@deepseek-ai/dsh-file-reference-local` (`@file` completion).
//!
//! Preserves 100% exact upstream semantics:
//! - Level-by-level parallel BFS merged in exact deterministic UTF-16 order
//!   (produces the exact same entry set as single-threaded BFS even at `maxEntries`),
//! - Hardcoded `excludedDirectories` basenames (no `.gitignore`),
//! - Symlinks skipped everywhere (including ancestor checks in `list_directory_sync`),
//! - Exact score tiers (`1000 / 900 / 700 / 500 / 300 + max(0, 100 - gap) + 25 dir bonus`),
//! - Exact tie-break: `score desc`, `directory before file`, `utf16_len asc` (non-empty query),
//!   and UTF-16 code-unit lexicographic order (`a < b ? -1 : a > b ? 1 : 0`).

use std::cmp::Ordering as CmpOrdering;
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Compare two strings in exact JavaScript UTF-16 code-unit order (`a < b ? -1 : a > b ? 1 : 0`).
pub fn cmp_utf16(a: &str, b: &str) -> CmpOrdering {
    if a.is_ascii() && b.is_ascii() {
        return a.as_bytes().cmp(b.as_bytes());
    }
    let mut ia = a.encode_utf16();
    let mut ib = b.encode_utf16();
    loop {
        match (ia.next(), ib.next()) {
            (Some(ca), Some(cb)) => {
                if ca != cb {
                    return ca.cmp(&cb);
                }
            }
            (None, Some(_)) => return CmpOrdering::Less,
            (Some(_), None) => return CmpOrdering::Greater,
            (None, None) => return CmpOrdering::Equal,
        }
    }
}

/// Build a small bounded Rayon thread pool for parallel BFS scans without touching
/// Rayon's global thread pool.
pub fn build_bfs_pool(threads: usize) -> Option<rayon::ThreadPool> {
    let clamped = threads.clamp(1, 16);
    if clamped <= 1 {
        return None;
    }
    rayon::ThreadPoolBuilder::new()
        .num_threads(clamped)
        .thread_name(|i| format!("dsh-bfs-{i}"))
        .build()
        .ok()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileReferenceCandidate {
    pub path: String,
    /// `"file" | "directory"`
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct IndexedEntry {
    path: String,
    path_lower: String,
    name_lower_start: usize,
    is_dir: bool,
    has_dot_segment: bool,
    utf16_len: usize,
}

impl IndexedEntry {
    pub fn new(path: String, is_dir: bool) -> Self {
        let has_dot_segment = path.split('/').any(|seg| seg.starts_with('.'));
        let utf16_len = if path.is_ascii() {
            path.len()
        } else {
            path.encode_utf16().count()
        };
        let path_lower = path.to_lowercase();
        let name_lower_start = path_lower.rfind('/').map_or(0, |idx| idx + 1);
        Self {
            path,
            path_lower,
            name_lower_start,
            is_dir,
            has_dot_segment,
            utf16_len,
        }
    }

    /// Relative POSIX path of the indexed entry.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Whether the indexed entry is a directory.
    pub fn is_dir(&self) -> bool {
        self.is_dir
    }

    #[inline]
    fn name_lower(&self) -> &str {
        &self.path_lower[self.name_lower_start..]
    }

    fn to_candidate(&self) -> FileReferenceCandidate {
        FileReferenceCandidate {
            path: self.path.clone(),
            kind: if self.is_dir {
                "directory".to_owned()
            } else {
                "file".to_owned()
            },
        }
    }
}

/// Exact equivalent of JS `subsequenceScore(target, query)`:
/// iterates Unicode code points of `query`, finds each in `target` via UTF-16
/// code-unit offset matching, and returns `max(0, 100 - gap)`.
fn subsequence_score(target: &str, query: &str) -> Option<i32> {
    if target.is_ascii() && query.is_ascii() {
        let t_bytes = target.as_bytes();
        let mut t_idx = 0usize;
        let mut gap = 0usize;
        for &qb in query.as_bytes() {
            let rel = t_bytes[t_idx..].iter().position(|&b| b == qb)?;
            gap = gap.saturating_add(rel);
            t_idx += rel + 1;
        }
        return Some((100i32 - i32::try_from(gap).unwrap_or(i32::MAX)).max(0));
    }

    // Non-ASCII exact UTF-16 code-unit offset parity with JS `String.prototype.indexOf`.
    let target_u16: Vec<u16> = target.encode_utf16().collect();
    let mut t_idx = 0usize;
    let mut gap = 0usize;
    let mut buf = [0u16; 2];
    for ch in query.chars() {
        let units = ch.encode_utf16(&mut buf);
        let found_rel = if units.len() == 1 {
            let u = units[0];
            target_u16[t_idx..].iter().position(|&x| x == u)?
        } else {
            target_u16[t_idx..]
                .windows(2)
                .position(|w| w[0] == units[0] && w[1] == units[1])?
        };
        gap = gap.saturating_add(found_rel);
        // JS: `targetIndex = found + 1` (matches `search.ts` verbatim).
        t_idx += found_rel + 1;
    }
    Some((100i32 - i32::try_from(gap).unwrap_or(i32::MAX)).max(0))
}

/// Exact equivalent of `scoreCandidate` in `dsh-file-reference-local/src/search.ts`.
fn score_entry(entry: &IndexedEntry, needle: &str) -> Option<i32> {
    if needle.is_empty() {
        return Some(0);
    }
    let dir_bonus = if entry.is_dir { 25 } else { 0 };
    let name = entry.name_lower();
    if name == needle {
        return Some(1_000 + dir_bonus);
    }
    if name.starts_with(needle) {
        return Some(900 + dir_bonus);
    }
    if name.contains(needle) {
        return Some(700 + dir_bonus);
    }
    if entry.path_lower.contains(needle) {
        return Some(500 + dir_bonus);
    }
    let sub = subsequence_score(&entry.path_lower, needle)?;
    Some(300 + sub + dir_bonus)
}

/// Rank indexed entries against `query` using exact upstream scoring tiers and tie-breaks.
pub fn rank_indexed_entries(
    entries: &[IndexedEntry],
    query: &str,
    limit: usize,
    filter_hidden: bool,
) -> Vec<FileReferenceCandidate> {
    if limit == 0 || entries.is_empty() {
        return Vec::new();
    }
    let include_hidden = !filter_hidden || query.starts_with('.') || query.contains("/.");
    let needle = query.to_lowercase();
    let empty_query = query.is_empty();

    let mut ranked: Vec<(i32, usize)> = Vec::new();
    for (idx, entry) in entries.iter().enumerate() {
        if !include_hidden && entry.has_dot_segment {
            continue;
        }
        if let Some(score) = score_entry(entry, &needle) {
            ranked.push((score, idx));
        }
    }

    let cmp_ranked = |a: &(i32, usize), b: &(i32, usize)| -> CmpOrdering {
        b.0.cmp(&a.0).then_with(|| {
            let ea = &entries[a.1];
            let eb = &entries[b.1];
            let ka = u8::from(!ea.is_dir);
            let kb = u8::from(!eb.is_dir);
            ka.cmp(&kb)
                .then_with(|| {
                    if empty_query {
                        CmpOrdering::Equal
                    } else {
                        ea.utf16_len.cmp(&eb.utf16_len)
                    }
                })
                .then_with(|| cmp_utf16(&ea.path, &eb.path))
        })
    };

    if ranked.len() > limit {
        ranked.select_nth_unstable_by(limit, cmp_ranked);
        ranked.truncate(limit);
    }
    ranked.sort_unstable_by(cmp_ranked);

    ranked
        .into_iter()
        .map(|(_, idx)| entries[idx].to_candidate())
        .collect()
}

struct DirChild {
    name: String,
    is_dir: bool,
    is_file: bool,
}

fn read_sorted_dir_children(dir: &Path, fail_on_error: bool) -> std::io::Result<Vec<DirChild>> {
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(err) => {
            if fail_on_error {
                return Err(err);
            }
            return Ok(Vec::new());
        }
    };
    let mut children = Vec::new();
    for entry_res in rd {
        let Ok(entry) = entry_res else {
            continue;
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        // Skip symlinks (matches `entry.isDirectory()` / `entry.isFile()` on `Dirent`).
        if ft.is_symlink() {
            continue;
        }
        let is_dir = ft.is_dir();
        let is_file = ft.is_file();
        if !is_dir && !is_file {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        children.push(DirChild {
            name,
            is_dir,
            is_file,
        });
    }
    children.sort_unstable_by(|a, b| cmp_utf16(&a.name, &b.name));
    Ok(children)
}

/// Level-by-level parallel BFS producing the exact same deterministic entry set
/// and ordering as upstream single-threaded `WorkspaceFileSearch.scanWorkspace`.
pub fn scan_workspace_bfs(
    root: &Path,
    max_entries: usize,
    excluded: &HashSet<String>,
    cancel_flag: Option<&AtomicBool>,
    pool: Option<&rayon::ThreadPool>,
) -> std::result::Result<Vec<IndexedEntry>, String> {
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return Err("file search aborted".to_owned());
    }

    let mut indexed: Vec<IndexedEntry> = Vec::with_capacity(max_entries.min(4096));
    let mut frontier: Vec<(PathBuf, String)> = vec![(root.to_path_buf(), String::new())];
    let mut depth = 0usize;

    while !frontier.is_empty() && indexed.len() < max_entries {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return Err("file search aborted".to_owned());
        }

        let level_results: Vec<std::io::Result<Vec<DirChild>>> = if depth == 0 {
            vec![read_sorted_dir_children(&frontier[0].0, true)]
        } else if frontier.len() <= 2 {
            frontier
                .iter()
                .map(|(abs, _)| read_sorted_dir_children(abs, false))
                .collect()
        } else if let Some(tp) = pool {
            tp.install(|| {
                frontier
                    .par_iter()
                    .map(|(abs, _)| {
                        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                            return Ok(Vec::new());
                        }
                        read_sorted_dir_children(abs, false)
                    })
                    .collect()
            })
        } else {
            frontier
                .iter()
                .map(|(abs, _)| read_sorted_dir_children(abs, false))
                .collect()
        };

        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return Err("file search aborted".to_owned());
        }

        let mut next_frontier: Vec<(PathBuf, String)> = Vec::new();
        for ((abs_dir, rel_dir), children_res) in frontier.into_iter().zip(level_results) {
            let children =
                children_res.map_err(|e| format!("failed to read workspace root: {e}"))?;
            for child in children {
                if indexed.len() >= max_entries {
                    break;
                }
                if child.is_dir {
                    if excluded.contains(&child.name) {
                        continue;
                    }
                    let rel_path = if rel_dir.is_empty() {
                        child.name.clone()
                    } else {
                        format!("{rel_dir}/{}", child.name)
                    };
                    let child_abs = abs_dir.join(&child.name);
                    indexed.push(IndexedEntry::new(rel_path.clone(), true));
                    next_frontier.push((child_abs, rel_path));
                } else if child.is_file {
                    let rel_path = if rel_dir.is_empty() {
                        child.name
                    } else {
                        format!("{rel_dir}/{}", child.name)
                    };
                    indexed.push(IndexedEntry::new(rel_path, false));
                }
            }
            if indexed.len() >= max_entries {
                break;
            }
        }
        frontier = next_frontier;
        depth += 1;
    }

    Ok(indexed)
}

/// Resolve `display_directory` strictly inside `root`, rejecting `..` escapes,
/// symlinks on any traversed segment, and non-directories (exact match to
/// `resolveDisplayDirectory` in `dsh-file-reference-local/src/search.ts`).
fn resolve_display_directory(root: &Path, display_directory: &str) -> Option<PathBuf> {
    let resolved_root = normalize_absolute(root);
    let candidate = if display_directory.is_empty() {
        resolved_root.clone()
    } else {
        normalize_absolute(&resolved_root.join(display_directory))
    };
    let rel = candidate.strip_prefix(&resolved_root).ok()?;
    let mut current = resolved_root;
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                current.push(seg);
                let meta = fs::symlink_metadata(&current).ok()?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return None;
                }
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(current)
}

fn normalize_absolute(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Live directory-scoped listing (`query === ''` or `query.includes('/')`).
pub fn list_directory_sync(
    root: &Path,
    display_directory: &str,
    fragment: &str,
    max_results: usize,
    excluded: &HashSet<String>,
) -> Vec<FileReferenceCandidate> {
    if display_directory
        .split('/')
        .any(|seg| !seg.is_empty() && excluded.contains(seg))
    {
        return Vec::new();
    }
    let Some(abs_dir) = resolve_display_directory(root, display_directory) else {
        return Vec::new();
    };
    let Ok(children) = read_sorted_dir_children(&abs_dir, false) else {
        return Vec::new();
    };
    let show_dot = fragment.starts_with('.');
    let mut entries = Vec::with_capacity(children.len());
    for child in children {
        if child.name.starts_with('.') && !show_dot {
            continue;
        }
        if child.is_dir {
            if excluded.contains(&child.name) {
                continue;
            }
            entries.push(IndexedEntry::new(
                format!("{display_directory}{}", child.name),
                true,
            ));
        } else if child.is_file {
            entries.push(IndexedEntry::new(
                format!("{display_directory}{}", child.name),
                false,
            ));
        }
    }
    rank_indexed_entries(&entries, fragment, max_results, false)
}

/// Cached in-memory workspace index for `@file` completion.
pub struct FileReferenceIndex {
    root: PathBuf,
    max_results: usize,
    max_entries: usize,
    excluded: Arc<HashSet<String>>,
    entries: RwLock<Option<Arc<Vec<IndexedEntry>>>>,
}

impl FileReferenceIndex {
    pub fn new(
        root: PathBuf,
        max_results: usize,
        max_entries: usize,
        excluded_directories: impl IntoIterator<Item = String>,
    ) -> Self {
        Self {
            root,
            max_results: max_results.max(1),
            max_entries: max_entries.max(1),
            excluded: Arc::new(excluded_directories.into_iter().collect()),
            entries: RwLock::new(None),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn max_results(&self) -> usize {
        self.max_results
    }

    pub fn max_entries(&self) -> usize {
        self.max_entries
    }

    pub fn excluded(&self) -> &HashSet<String> {
        &self.excluded
    }

    /// Return whether an initial index snapshot has been populated.
    pub fn has_index(&self) -> bool {
        self.entries.read().map(|g| g.is_some()).unwrap_or(false)
    }

    /// Return the current number of indexed entries (0 before initial build).
    pub fn entry_count(&self) -> usize {
        self.entries
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|v| v.len()))
            .unwrap_or(0)
    }

    /// Build or refresh the BFS index synchronously.
    pub fn build_index_sync(
        &self,
        cancel_flag: Option<&AtomicBool>,
        pool: Option<&rayon::ThreadPool>,
    ) -> std::result::Result<usize, String> {
        let built = scan_workspace_bfs(
            &self.root,
            self.max_entries,
            &self.excluded,
            cancel_flag,
            pool,
        )?;
        let count = built.len();
        if let Ok(mut guard) = self.entries.write() {
            *guard = Some(Arc::new(built));
        }
        Ok(count)
    }

    /// Rank candidates for a bare fuzzy query against the cached index.
    pub fn query_cached(&self, query: &str) -> Vec<FileReferenceCandidate> {
        self.query_cached_with_limit(query, self.max_results)
    }

    /// Rank candidates for a bare fuzzy query with an explicit result limit override.
    pub fn query_cached_with_limit(
        &self,
        query: &str,
        max_results: usize,
    ) -> Vec<FileReferenceCandidate> {
        let snapshot = self
            .entries
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(Arc::clone));
        let Some(entries) = snapshot else {
            return Vec::new();
        };
        rank_indexed_entries(&entries, query, max_results.max(1), true)
    }

    /// Live directory-scoped listing (`query === ''` or `query.includes('/')`).
    pub fn list_directory(
        &self,
        display_directory: &str,
        fragment: &str,
    ) -> Vec<FileReferenceCandidate> {
        self.list_directory_with_limit(display_directory, fragment, self.max_results)
    }

    /// Live directory-scoped listing with an explicit result limit override.
    pub fn list_directory_with_limit(
        &self,
        display_directory: &str,
        fragment: &str,
        max_results: usize,
    ) -> Vec<FileReferenceCandidate> {
        list_directory_sync(
            &self.root,
            display_directory,
            fragment,
            max_results.max(1),
            &self.excluded,
        )
    }

    /// Release the cached entry vector immediately.
    pub fn clear(&self) {
        if let Ok(mut guard) = self.entries.write() {
            *guard = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> std::io::Result<PathBuf> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "dsh-search-core-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn bfs_and_scoring_match_upstream_tiers_and_tie_breaks() -> std::io::Result<()> {
        let root = make_temp_dir("fileref")?;
        fs::create_dir_all(root.join("node_modules/pkg"))?;
        fs::create_dir_all(root.join("src/foo"))?;
        fs::create_dir_all(root.join(".hidden_dir"))?;
        fs::write(root.join("node_modules/pkg/foo.ts"), "ignored")?;
        fs::write(root.join("src/foo.ts"), "exact")?;
        fs::write(root.join("src/foobar.ts"), "prefix")?;
        fs::write(root.join("src/my_foo_file.ts"), "contains")?;
        fs::write(root.join("src/foo/bar.ts"), "path")?;
        fs::write(root.join(".hidden_dir/foo.ts"), "dot")?;

        let excluded: HashSet<String> = ["node_modules", ".git"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        let pool = build_bfs_pool(2);
        let entries = scan_workspace_bfs(&root, 50_000, &excluded, None, pool.as_ref())
            .map_err(std::io::Error::other)?;
        let _ = fs::remove_dir_all(&root);

        assert!(entries.iter().all(|e| !e.path().contains("node_modules")));

        // Bare query "foo": directory "src/foo" has exact name + 25 dir bonus = 1025, beats everything!
        let hits = rank_indexed_entries(&entries, "foo", 20, true);
        assert_eq!(hits[0].path, "src/foo");
        assert_eq!(hits[0].kind, "directory");
        assert_eq!(hits[1].path, "src/foo.ts");
        assert_eq!(hits[2].path, "src/foobar.ts");
        assert!(hits.iter().all(|h| !h.path.starts_with(".hidden_dir")));

        // Dot query surfaces hidden paths
        let dot_hits = rank_indexed_entries(&entries, ".hidden", 20, true);
        assert!(dot_hits.iter().any(|h| h.path == ".hidden_dir"));
        Ok(())
    }

    #[test]
    fn directory_listing_blocks_escape_and_excluded() -> std::io::Result<()> {
        let root = make_temp_dir("fileref-dir")?;
        fs::create_dir_all(root.join("src"))?;
        fs::create_dir_all(root.join("dist"))?;
        fs::write(root.join("src/a.ts"), "a")?;
        fs::write(root.join("src/.env"), "secret")?;
        fs::write(root.join("dist/a.js"), "b")?;

        let excluded: HashSet<String> = ["dist"].into_iter().map(str::to_owned).collect();
        let root_items = list_directory_sync(&root, "", "", 20, &excluded);
        assert_eq!(root_items.len(), 1);
        assert_eq!(root_items[0].path, "src");

        let src_items = list_directory_sync(&root, "src/", "", 20, &excluded);
        assert_eq!(src_items.len(), 1);
        assert_eq!(src_items[0].path, "src/a.ts");

        let src_dot = list_directory_sync(&root, "src/", ".", 20, &excluded);
        assert_eq!(src_dot.len(), 2);
        assert_eq!(src_dot[0].path, "src/.env");
        assert_eq!(src_dot[1].path, "src/a.ts");

        let escaped = list_directory_sync(&root, "../", "", 20, &excluded);
        assert!(escaped.is_empty());

        let excl = list_directory_sync(&root, "dist/", "", 20, &excluded);
        assert!(excl.is_empty());

        let _ = fs::remove_dir_all(&root);
        Ok(())
    }

    #[test]
    fn file_reference_index_caches_and_clears() -> std::io::Result<()> {
        let root = make_temp_dir("fileref-idx")?;
        fs::create_dir_all(root.join("src"))?;
        fs::write(root.join("src/main.rs"), "fn main() {}")?;

        let idx = FileReferenceIndex::new(root.clone(), 20, 1000, vec![".git".to_owned()]);
        assert!(!idx.has_index());
        assert_eq!(idx.entry_count(), 0);

        let count = idx
            .build_index_sync(None, None)
            .map_err(std::io::Error::other)?;
        assert_eq!(count, 2);
        assert!(idx.has_index());
        assert_eq!(idx.entry_count(), 2);

        let hits = idx.query_cached("main");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "src/main.rs");

        idx.clear();
        assert!(!idx.has_index());
        assert!(idx.query_cached("main").is_empty());

        let _ = fs::remove_dir_all(&root);
        Ok(())
    }
}
