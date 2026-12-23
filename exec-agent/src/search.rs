use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use dsh_search_core::{
    build_bfs_pool, list_directory_sync, run_glob_sync, run_grep_sync, run_workspace_search_sync,
    FileReferenceIndex, GlobOptions, GrepOptions, ThreadPool, WorkspaceSearchOptions,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::protocol::WireError;

/// Maximum worker threads used by any search RPC inside `dsh-exec-agent`.
const MAX_SEARCH_THREADS: usize = 2;

/// Maximum number of cached `@file` BFS workspace indexes per connection.
const MAX_CACHED_FILE_REF_ROOTS: usize = 16;

const DEFAULT_FILE_REF_MAX_RESULTS: u32 = 20;
const DEFAULT_FILE_REF_MAX_ENTRIES: u32 = 50_000;

static BFS_POOL: OnceLock<Option<ThreadPool>> = OnceLock::new();

fn bfs_pool() -> Option<&'static ThreadPool> {
    BFS_POOL
        .get_or_init(|| build_bfs_pool(MAX_SEARCH_THREADS))
        .as_ref()
}

fn bound_threads(requested: Option<u32>) -> usize {
    requested.map_or(MAX_SEARCH_THREADS, |n| {
        (n as usize).clamp(1, MAX_SEARCH_THREADS)
    })
}

fn default_file_ref_max_results() -> u32 {
    DEFAULT_FILE_REF_MAX_RESULTS
}

fn default_file_ref_max_entries() -> u32 {
    DEFAULT_FILE_REF_MAX_ENTRIES
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileReferenceParams {
    cwd: String,
    #[serde(default)]
    query: String,
    #[serde(default = "default_file_ref_max_results")]
    max_results: u32,
    #[serde(default = "default_file_ref_max_entries")]
    max_entries: u32,
    #[serde(default)]
    excluded_directories: Vec<String>,
    #[serde(default)]
    invalidate: bool,
}

struct CachedFileRef {
    index: Arc<FileReferenceIndex>,
    last_used: u64,
}

struct FileRefCache {
    tick: u64,
    entries: HashMap<String, CachedFileRef>,
}

impl FileRefCache {
    fn new() -> Self {
        Self {
            tick: 0,
            entries: HashMap::new(),
        }
    }

    fn next_tick(&mut self) -> u64 {
        self.tick = self.tick.saturating_add(1);
        self.tick
    }

    fn remove(&mut self, cwd: &str) {
        self.entries.remove(cwd);
    }

    fn get_or_create(
        &mut self,
        cwd: &str,
        max_results: usize,
        max_entries: usize,
        excluded: &HashSet<String>,
        excluded_vec: &[String],
    ) -> (Arc<FileReferenceIndex>, bool) {
        let tick = self.next_tick();
        if let Some(entry) = self.entries.get_mut(cwd) {
            if entry.index.max_entries() == max_entries && entry.index.excluded() == excluded {
                entry.last_used = tick;
                let was_built = entry.index.has_index();
                return (Arc::clone(&entry.index), was_built);
            }
        }

        if self.entries.len() >= MAX_CACHED_FILE_REF_ROOTS && !self.entries.contains_key(cwd) {
            if let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&evict_key);
            }
        }

        let index = Arc::new(FileReferenceIndex::new(
            PathBuf::from(cwd),
            max_results,
            max_entries,
            excluded_vec.iter().cloned(),
        ));
        self.entries.insert(
            cwd.to_owned(),
            CachedFileRef {
                index: Arc::clone(&index),
                last_used: tick,
            },
        );
        (index, false)
    }
}

/// Per-connection search handler owning the bounded `@file` BFS LRU cache.
pub struct SearchManager {
    file_refs: Mutex<FileRefCache>,
}

impl SearchManager {
    pub fn new() -> Self {
        Self {
            file_refs: Mutex::new(FileRefCache::new()),
        }
    }

    pub fn handle_op(&self, op: &str, params: Value) -> Result<Value, WireError> {
        match op {
            "search.glob" => op_glob(params),
            "search.grep" => op_grep(params),
            "search.workspaceFiles" => op_workspace_files(params),
            "search.fileReference" => self.op_file_reference(params),
            _ => Err(WireError::new(
                "PROTOCOL_ERROR",
                format!("unknown search op: {op}"),
            )),
        }
    }

    fn op_file_reference(&self, params: Value) -> Result<Value, WireError> {
        let req: FileReferenceParams = serde_json::from_value(params)
            .map_err(|e| WireError::new("INVALID_PARAMS", format!("invalid params: {e}")))?;

        if req.invalidate {
            if let Ok(mut cache) = self.file_refs.lock() {
                cache.remove(&req.cwd);
            }
        }

        let max_results = (req.max_results as usize).max(1);
        let max_entries = (req.max_entries as usize).max(1);
        let excluded: HashSet<String> = req.excluded_directories.iter().cloned().collect();
        let query = req.query.replace('\\', "/");

        if query.is_empty() || query.contains('/') {
            let (display_directory, fragment) = match query.rfind('/') {
                Some(idx) => (&query[..=idx], &query[idx + 1..]),
                None => ("", ""),
            };
            let candidates = list_directory_sync(
                Path::new(&req.cwd),
                display_directory,
                fragment,
                max_results,
                &excluded,
            );
            return Ok(json!({
                "candidates": candidates,
                "cached": false,
                "entryCount": 0,
            }));
        }

        let (index, was_cached) = {
            let mut cache = self
                .file_refs
                .lock()
                .map_err(|_| WireError::new("SEARCH_FAILED", "file reference cache lock error"))?;
            cache.get_or_create(
                &req.cwd,
                max_results,
                max_entries,
                &excluded,
                &req.excluded_directories,
            )
        };

        if !index.has_index() {
            if let Err(err) = index.build_index_sync(None, bfs_pool()) {
                if let Ok(mut cache) = self.file_refs.lock() {
                    cache.remove(&req.cwd);
                }
                return Err(WireError::new("SEARCH_FAILED", err));
            }
        }

        let candidates = index.query_cached_with_limit(&query, max_results);
        Ok(json!({
            "candidates": candidates,
            "cached": was_cached,
            "entryCount": index.entry_count(),
        }))
    }
}

fn op_glob(params: Value) -> Result<Value, WireError> {
    let opts: GlobOptions = serde_json::from_value(params)
        .map_err(|e| WireError::new("INVALID_PARAMS", format!("invalid params: {e}")))?;
    let threads = bound_threads(opts.threads);
    let res = run_glob_sync(&opts, None, threads);
    serde_json::to_value(res)
        .map_err(|e| WireError::new("SEARCH_FAILED", format!("serialize glob result: {e}")))
}

fn op_grep(params: Value) -> Result<Value, WireError> {
    let opts: GrepOptions = serde_json::from_value(params)
        .map_err(|e| WireError::new("INVALID_PARAMS", format!("invalid params: {e}")))?;
    let threads = bound_threads(opts.threads);
    let res = run_grep_sync(&opts, None, threads);
    serde_json::to_value(res)
        .map_err(|e| WireError::new("SEARCH_FAILED", format!("serialize grep result: {e}")))
}

fn op_workspace_files(params: Value) -> Result<Value, WireError> {
    let opts: WorkspaceSearchOptions = serde_json::from_value(params)
        .map_err(|e| WireError::new("INVALID_PARAMS", format!("invalid params: {e}")))?;
    let threads = bound_threads(opts.threads);
    let res = run_workspace_search_sync(&opts, None, threads);
    serde_json::to_value(res).map_err(|e| {
        WireError::new(
            "SEARCH_FAILED",
            format!("serialize workspace search result: {e}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> std::io::Result<PathBuf> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "dsh-exec-search-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn search_manager_caches_and_invalidates_file_reference_roots() -> std::io::Result<()> {
        let root = make_temp_dir("fileref-cache")?;
        fs::create_dir_all(root.join("src"))?;
        fs::write(root.join("src/alpha.ts"), "export const a = 1;\n")?;
        let cwd = root.to_string_lossy().into_owned();

        let mgr = SearchManager::new();
        let first = mgr
            .handle_op(
                "search.fileReference",
                json!({ "cwd": cwd, "query": "alpha", "excludedDirectories": [".git"] }),
            )
            .map_err(|e| std::io::Error::other(e.message))?;
        assert_eq!(first.get("cached").and_then(Value::as_bool), Some(false));
        assert_eq!(first.get("entryCount").and_then(Value::as_u64), Some(2));

        let second = mgr
            .handle_op(
                "search.fileReference",
                json!({ "cwd": cwd, "query": "alpha", "excludedDirectories": [".git"] }),
            )
            .map_err(|e| std::io::Error::other(e.message))?;
        assert_eq!(second.get("cached").and_then(Value::as_bool), Some(true));

        fs::write(root.join("src/beta.ts"), "export const b = 2;\n")?;
        let refreshed = mgr
            .handle_op(
                "search.fileReference",
                json!({
                    "cwd": cwd,
                    "query": "beta",
                    "excludedDirectories": [".git"],
                    "invalidate": true
                }),
            )
            .map_err(|e| std::io::Error::other(e.message))?;
        assert_eq!(
            refreshed.get("cached").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(refreshed.get("entryCount").and_then(Value::as_u64), Some(3));

        let _ = fs::remove_dir_all(&root);
        Ok(())
    }
}
