//! In-process Rust acceleration for `@deepseek-ai/dsh-api-workspace-files`'s
//! `searchWorkspace()` (`workspaceFiles/search` RPC).
//!
//! Eliminates:
//! 1. Spawning `@vscode/ripgrep` (and killing + respawning a second single-threaded
//!    `rg --files --sort=path` when exceeding `maxEntries`),
//! 2. `readRipgrepLines` JS string chunk concatenation & splitting,
//! 3. Re-evaluating `.toLowerCase().includes(needle)` on ancestor directories for
//!    every single child file inside JS `Map`s.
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
use std::sync::{Arc, Mutex};

use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;

use crate::file_reference::cmp_utf16;
use crate::search_tools::NativeCancelToken;
use crate::{effective_search_threads, maybe_trim_after_large_op};

const VCS_NAMES: [&str; 6] = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];

#[napi(object)]
pub struct NativeWorkspaceSearchOptions {
    pub cwd: String,
    pub query: String,
    pub excluded_paths: Vec<String>,
    pub include_hidden: bool,
    pub respect_gitignore: bool,
    pub max_results: u32,
    pub max_entries: u32,
    pub threads: Option<u32>,
}

#[napi(object)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeWorkspaceSearchMatch {
    pub path: String,
    /// `"file" | "directory"`
    pub kind: String,
}

#[napi(object)]
pub struct NativeWorkspaceSearchResult {
    /// `"ok" | "aborted" | "failed"`
    pub status: String,
    pub matches: Vec<NativeWorkspaceSearchMatch>,
    pub truncated: bool,
    pub incomplete: bool,
    pub error_message: Option<String>,
}

/// Escape literal glob metacharacters matching `exclusion()` in
/// `dsh-api-workspace-files/src/search.ts:42-45`.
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
    cancel_flag: Option<&Arc<AtomicBool>>,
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
    cancel_flag: Option<&Arc<AtomicBool>>,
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

fn run_workspace_search_sync(
    options: &NativeWorkspaceSearchOptions,
    cancel_flag: Option<&Arc<AtomicBool>>,
) -> NativeWorkspaceSearchResult {
    if cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return NativeWorkspaceSearchResult {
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
    let threads = match options.threads {
        Some(n) if n > 0 => (n as usize).clamp(1, 16),
        _ => effective_search_threads(),
    };

    let overrides = match build_workspace_overrides(&cwd, &options.excluded_paths) {
        Ok(ov) => ov,
        Err(msg) => {
            return NativeWorkspaceSearchResult {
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
        threads,
        cancel_flag,
    );
    if listed.aborted || cancel_flag.is_some_and(|f| f.load(Ordering::Relaxed)) {
        return NativeWorkspaceSearchResult {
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
                return NativeWorkspaceSearchResult {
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
            return NativeWorkspaceSearchResult {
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
    let mut approx_bytes = 0usize;

    for file_path in &listed.files {
        approx_bytes = approx_bytes.saturating_add(file_path.len() + 32);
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

    let out: Vec<NativeWorkspaceSearchMatch> = matches
        .into_iter()
        .map(|(_, path, is_dir)| NativeWorkspaceSearchMatch {
            path,
            kind: if is_dir {
                "directory".to_owned()
            } else {
                "file".to_owned()
            },
        })
        .collect();

    maybe_trim_after_large_op(approx_bytes);

    NativeWorkspaceSearchResult {
        status: "ok".to_owned(),
        matches: out,
        truncated,
        incomplete: listed.stopped || listed.had_errors,
        error_message: None,
    }
}

/// Run in-process Rust workspace file & inferred-ancestor search off the event loop.
#[napi]
pub async fn native_workspace_search_async(
    options: NativeWorkspaceSearchOptions,
    cancel_token: Option<&NativeCancelToken>,
) -> napi::Result<NativeWorkspaceSearchResult> {
    let cancel_flag = cancel_token.map(NativeCancelToken::shared_flag);
    napi::tokio::task::spawn_blocking(move || {
        run_workspace_search_sync(&options, cancel_flag.as_ref())
    })
    .await
    .map_err(|e| napi::Error::from_reason(format!("native_workspace_search_async join error: {e}")))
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
            "dsh-ropt-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn workspace_search_infers_ancestors_sorts_shallow_first_and_respects_flags() -> std::io::Result<()> {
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
            &NativeWorkspaceSearchOptions {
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
                NativeWorkspaceSearchMatch {
                    path: "widget_root.ts".to_owned(),
                    kind: "file".to_owned(),
                },
                NativeWorkspaceSearchMatch {
                    path: "src/widget".to_owned(),
                    kind: "directory".to_owned(),
                },
                NativeWorkspaceSearchMatch {
                    path: "src/widget/sub/widget.ts".to_owned(),
                    kind: "file".to_owned(),
                },
            ]
        );

        // Two-pass cap triggers deterministic sorted prefix + incomplete=true
        let capped = run_workspace_search_sync(
            &NativeWorkspaceSearchOptions {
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
        );
        let _ = fs::remove_dir_all(&root);
        assert_eq!(capped.status, "ok");
        assert!(capped.incomplete);
        Ok(())
    }
}
