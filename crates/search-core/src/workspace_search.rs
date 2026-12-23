//! Workspace file & inferred-ancestor search matching
//! `@deepseek-ai/dsh-api-workspace-files`'s `searchWorkspace()` (`workspaceFiles/search`).
//!
//! Preserves 100% exact upstream semantics:
//! - Always excludes VCS dirs (`.git`, `.svn`, `.hg`, `.bzr`, `.jj`, `.sl`) + literal
//!   `excludedPaths` (root-relative `/` anchor when containing `/`),
//! - Respects `includeHidden` and `respectGitignore`, never follows symlinks,
//! - Two-phase cap: single parallel walk first; if files exceed `maxEntries`,
//!   deterministic path-sorted prefix of `maxEntries` files (`incomplete = true`),
//! - Infers ancestor directories from listed files (no empty dirs),
//! - Case-insensitive substring match on basename (no `/`) or full relative path (with `/`),
//! - Sorted by depth (`path.split('/').length`) ascending, then UTF-16 code-unit order.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};

use crate::file_reference::cmp_utf16;

/// Default maximum returned matches matching `@deepseek-ai/dsh-api-workspace-files`.
pub const DEFAULT_WORKSPACE_MAX_RESULTS: u32 = 512;

/// Default maximum listed files before deterministic path-sorted prefix fallback.
pub const DEFAULT_WORKSPACE_MAX_ENTRIES: u32 = 100_000;

const VCS_NAMES: [&str; 6] = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];

fn default_true() -> bool {
    true
}

fn default_max_results() -> u32 {
    DEFAULT_WORKSPACE_MAX_RESULTS
}

fn default_max_entries() -> u32 {
    DEFAULT_WORKSPACE_MAX_ENTRIES
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchOptions {
    pub cwd: String,
    pub query: String,
    #[serde(default)]
    pub excluded_paths: Vec<String>,
    #[serde(default)]
    pub include_hidden: bool,
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    #[serde(default = "default_max_results")]
    pub max_results: u32,
    #[serde(default = "default_max_entries")]
    pub max_entries: u32,
    #[serde(default)]
    pub threads: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchMatch {
    pub path: String,
    /// `"file" | "directory"`
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchResult {
    /// `"ok" | "aborted" | "failed"`
    pub status: String,
    pub matches: Vec<WorkspaceSearchMatch>,
    pub truncated: bool,
    pub incomplete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

/// Escape literal glob metacharacters matching `exclusion()` in
/// `dsh-api-workspace-files/src/search.ts`.
fn escape_literal_exclusion(path: &str) -> String {
    let mut escaped = String::with_capacity(path.len() + 4);
    escaped.push('!');
    if path.contains('/') {
        escaped.push('/');
    }
    for ch in path.chars() {
        if matches!(ch, '\\' | '*' | '?' | '[' | ']' | '{' | '}' | '!') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

fn build_workspace_overrides(
    cwd: &Path,
    excluded_paths: &[String],
) -> std::result::Result<ignore::overrides::Override, String> {
    let mut builder = OverrideBuilder::new(cwd);
    for vcs in VCS_NAMES {
        let pattern = escape_literal_exclusion(vcs);
        builder
            .add(&pattern)
            .map_err(|e| format!("failed to add VCS exclusion '{vcs}': {e}"))?;
    }
    for raw in excluded_paths {
        if raw.is_empty() {
            continue;
        }
        let pattern = escape_literal_exclusion(raw);
        builder
            .add(&pattern)
            .map_err(|e| format!("failed to add exclusion '{raw}': {e}"))?;
    }
    builder
        .build()
        .map_err(|e| format!("failed to build workspace overrides: {e}"))
}

fn normalize_rel_slash(entry_path: &Path, root: &Path) -> Option<String> {
    let rel = entry_path.strip_prefix(root).ok()?;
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

struct ListedFiles {
    files: Vec<String>,
    stopped: bool,
    had_errors: bool,
    aborted: bool,
}

fn list_files_unsorted(
    cwd: &Path,
    overrides: ignore::overrides::Override,
    include_hidden: bool,
    respect_gitignore: bool,
    max_entries: usize,
    threads: usize,
    cancel_flag: Option<&AtomicBool>,
) -> ListedFiles {
    let mut wb = WalkBuilder::new(cwd);
    wb.standard_filters(respect_gitignore)
        .hidden(!include_hidden)
        .follow_links(false)
        .overrides(overrides)
        .threads(threads);

    let files = Mutex::new(Vec::with_capacity(max_entries.min(4096)));
    let count = AtomicUsize::new(0);
    let stopped = AtomicBool::new(false);
    let had_errors = AtomicBool::new(false);
    let aborted = AtomicBool::new(false);

    if threads <= 1 {
        let mut local = Vec::with_capacity(max_entries.min(4096));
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
                    let Some(rel) = normalize_rel_slash(dent.path(), cwd) else {
                        continue;
                    };
                    if local.len() >= max_entries {
                        stopped.store(true, Ordering::Relaxed);
                        break;
                    }
                    local.push(rel);
                }
                Err(_) => {
                    had_errors.store(true, Ordering::Relaxed);
                }
            }
        }
        return ListedFiles {
            files: local,
            stopped: stopped.load(Ordering::Relaxed),
            had_errors: had_errors.load(Ordering::Relaxed),
            aborted: aborted.load(Ordering::Relaxed),
        };
    }

    struct FlushVec<'a> {
        local: Vec<String>,
        shared: &'a Mutex<Vec<String>>,
    }
    impl Drop for FlushVec<'_> {
        fn drop(&mut self) {
            if !self.local.is_empty() {
                if let Ok(mut guard) = self.shared.lock() {
                    guard.append(&mut self.local);
                }
            }
        }
    }

    wb.build_parallel().run(|| {
        let mut flusher = FlushVec {
            local: Vec::new(),
            shared: &files,
        };
        let count_ref = &count;
        let stopped_ref = &stopped;
        let had_errors_ref = &had_errors;
        let aborted_ref = &aborted;

        Box::new(move |dent_res| {
            if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
                aborted_ref.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            if stopped_ref.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            match dent_res {
                Ok(dent) => {
                    if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                        return WalkState::Continue;
                    }
                    let Some(rel) = normalize_rel_slash(dent.path(), cwd) else {
                        return WalkState::Continue;
                    };
                    let prev = count_ref.fetch_add(1, Ordering::Relaxed);
                    if prev >= max_entries {
                        stopped_ref.store(true, Ordering::Relaxed);
                        return WalkState::Quit;
                    }
                    flusher.local.push(rel);
                    if flusher.local.len() >= 1024 {
                        if let Ok(mut guard) = flusher.shared.lock() {
                            guard.append(&mut flusher.local);
                        }
                    }
                }
                Err(_) => {
                    had_errors_ref.store(true, Ordering::Relaxed);
                }
            }
            WalkState::Continue
        })
    });

    ListedFiles {
        files: files.into_inner().unwrap_or_default(),
        stopped: stopped.load(Ordering::Relaxed),
        had_errors: had_errors.load(Ordering::Relaxed),
        aborted: aborted.load(Ordering::Relaxed),
    }
}

fn list_files_sorted_prefix(
    cwd: &Path,
    overrides: ignore::overrides::Override,
    include_hidden: bool,
    respect_gitignore: bool,
    max_entries: usize,
    cancel_flag: Option<&AtomicBool>,
) -> ListedFiles {
    let mut wb = WalkBuilder::new(cwd);
    wb.standard_filters(respect_gitignore)
        .hidden(!include_hidden)
        .follow_links(false)
        .overrides(overrides)
        .sort_by_file_path(Path::cmp);

    let mut files = Vec::with_capacity(max_entries.min(4096));
    let mut stopped = false;
    let mut had_errors = false;
    let mut aborted = false;

    for dent_res in wb.build() {
        if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            aborted = true;
            break;
        }
        match dent_res {
            Ok(dent) => {
                if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let Some(rel) = normalize_rel_slash(dent.path(), cwd) else {
                    continue;
                };
                if files.len() >= max_entries {
                    stopped = true;
                    break;
                }
                files.push(rel);
            }
            Err(_) => {
                had_errors = true;
            }
        }
    }

    ListedFiles {
        files,
        stopped,
        had_errors,
        aborted,
    }
}

/// Run workspace file & inferred-ancestor search synchronously with caller-bounded threads.
pub fn run_workspace_search_sync(
    options: &WorkspaceSearchOptions,
    cancel_flag: Option<&AtomicBool>,
    threads: usize,
) -> WorkspaceSearchResult {
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return WorkspaceSearchResult {
            status: "aborted".to_owned(),
            matches: Vec::new(),
            truncated: false,
            incomplete: false,
            error_message: Some("workspace file search aborted".to_owned()),
        };
    }

    let cwd = PathBuf::from(&options.cwd);
    let max_entries = (options.max_entries as usize).max(1);
    let max_results = (options.max_results as usize).max(1);
    let effective_threads = threads.clamp(1, 16);

    let overrides = match build_workspace_overrides(&cwd, &options.excluded_paths) {
        Ok(ov) => ov,
        Err(msg) => {
            return WorkspaceSearchResult {
                status: "failed".to_owned(),
                matches: Vec::new(),
                truncated: false,
                incomplete: false,
                error_message: Some(msg),
            };
        }
    };

    // Pass 1: parallel unsorted walk.
    let mut listed = list_files_unsorted(
        &cwd,
        overrides,
        options.include_hidden,
        options.respect_gitignore,
        max_entries,
        effective_threads,
        cancel_flag,
    );
    if listed.aborted || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return WorkspaceSearchResult {
            status: "aborted".to_owned(),
            matches: Vec::new(),
            truncated: false,
            incomplete: false,
            error_message: Some("workspace file search aborted".to_owned()),
        };
    }

    // Pass 2 (only when file count exceeded `maxEntries`): deterministic path-sorted prefix.
    if listed.stopped {
        let overrides_sorted = match build_workspace_overrides(&cwd, &options.excluded_paths) {
            Ok(ov) => ov,
            Err(msg) => {
                return WorkspaceSearchResult {
                    status: "failed".to_owned(),
                    matches: Vec::new(),
                    truncated: false,
                    incomplete: false,
                    error_message: Some(msg),
                };
            }
        };
        listed = list_files_sorted_prefix(
            &cwd,
            overrides_sorted,
            options.include_hidden,
            options.respect_gitignore,
            max_entries,
            cancel_flag,
        );
        if listed.aborted || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
            return WorkspaceSearchResult {
                status: "aborted".to_owned(),
                matches: Vec::new(),
                truncated: false,
                incomplete: false,
                error_message: Some("workspace file search aborted".to_owned()),
            };
        }
    }

    let needle = options.query.to_lowercase();
    let by_path = options.query.contains('/');
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut matches: Vec<(usize, String, bool)> = Vec::new();

    for file_path in &listed.files {
        let file_haystack = if by_path {
            file_path.as_str()
        } else {
            match file_path.rfind('/') {
                Some(idx) => &file_path[idx + 1..],
                None => file_path.as_str(),
            }
        };
        if file_haystack.to_lowercase().contains(&needle) {
            let depth = file_path.bytes().filter(|&b| b == b'/').count();
            matches.push((depth, file_path.clone(), false));
        }

        // Infer ancestor directories (deduped via `seen_dirs` so each dir is
        // lowercased & tested at most once instead of once per descendant file).
        let mut end = file_path.rfind('/');
        while let Some(pos) = end {
            let dir_slice = &file_path[..pos];
            if !seen_dirs.insert(dir_slice.to_owned()) {
                // All shallower ancestors of this directory were already inserted.
                break;
            }
            let dir_haystack = if by_path {
                dir_slice
            } else {
                match dir_slice.rfind('/') {
                    Some(idx) => &dir_slice[idx + 1..],
                    None => dir_slice,
                }
            };
            if dir_haystack.to_lowercase().contains(&needle) {
                let depth = dir_slice.bytes().filter(|&b| b == b'/').count();
                matches.push((depth, dir_slice.to_owned(), true));
            }
            end = dir_slice.rfind('/');
        }
    }

    let truncated = matches.len() > max_results;
    let cmp_match = |a: &(usize, String, bool), b: &(usize, String, bool)| {
        a.0.cmp(&b.0).then_with(|| cmp_utf16(&a.1, &b.1))
    };
    if truncated {
        matches.select_nth_unstable_by(max_results, cmp_match);
        matches.truncate(max_results);
    }
    matches.sort_unstable_by(cmp_match);

    let out: Vec<WorkspaceSearchMatch> = matches
        .into_iter()
        .map(|(_, path, is_dir)| WorkspaceSearchMatch {
            path,
            kind: if is_dir {
                "directory".to_owned()
            } else {
                "file".to_owned()
            },
        })
        .collect();

    WorkspaceSearchResult {
        status: "ok".to_owned(),
        matches: out,
        truncated,
        incomplete: listed.stopped || listed.had_errors,
        error_message: None,
    }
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
            "dsh-search-core-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn workspace_search_infers_ancestors_sorts_shallow_first_and_respects_flags(
    ) -> std::io::Result<()> {
        let root = make_temp_dir("wssearch")?;
        fs::create_dir_all(root.join(".git"))?;
        fs::create_dir_all(root.join("src/widget/sub"))?;
        fs::create_dir_all(root.join("empty_widget"))?;
        fs::create_dir_all(root.join("excluded_dir"))?;
        fs::write(root.join(".gitignore"), "ignored_widget.ts\n")?;
        fs::write(root.join(".git/widget"), "git")?;
        fs::write(root.join("ignored_widget.ts"), "ignored")?;
        fs::write(root.join(".hidden_widget.ts"), "hidden")?;
        fs::write(root.join("excluded_dir/widget.ts"), "excl")?;
        fs::write(root.join("src/widget/sub/widget.ts"), "deep")?;
        fs::write(root.join("widget_root.ts"), "shallow")?;

        let res = run_workspace_search_sync(
            &WorkspaceSearchOptions {
                cwd: root.to_string_lossy().into_owned(),
                query: "widget".to_owned(),
                excluded_paths: vec!["excluded_dir".to_owned()],
                include_hidden: false,
                respect_gitignore: true,
                max_results: 512,
                max_entries: 100_000,
                threads: Some(2),
            },
            None,
            2,
        );

        assert_eq!(res.status, "ok");
        assert!(!res.truncated);
        assert!(!res.incomplete);
        // Depth 0: widget_root.ts
        // Depth 1: src/widget (inferred ancestor directory; empty_widget NOT present)
        // Depth 3: src/widget/sub/widget.ts
        assert_eq!(
            res.matches,
            vec![
                WorkspaceSearchMatch {
                    path: "widget_root.ts".to_owned(),
                    kind: "file".to_owned(),
                },
                WorkspaceSearchMatch {
                    path: "src/widget".to_owned(),
                    kind: "directory".to_owned(),
                },
                WorkspaceSearchMatch {
                    path: "src/widget/sub/widget.ts".to_owned(),
                    kind: "file".to_owned(),
                },
            ]
        );

        // Two-pass cap triggers deterministic sorted prefix + incomplete=true
        let capped = run_workspace_search_sync(
            &WorkspaceSearchOptions {
                cwd: root.to_string_lossy().into_owned(),
                query: "widget".to_owned(),
                excluded_paths: vec!["excluded_dir".to_owned()],
                include_hidden: true,
                respect_gitignore: false,
                max_results: 512,
                max_entries: 1,
                threads: Some(2),
            },
            None,
            2,
        );
        let _ = fs::remove_dir_all(&root);
        assert_eq!(capped.status, "ok");
        assert!(capped.incomplete);
        Ok(())
    }
}
