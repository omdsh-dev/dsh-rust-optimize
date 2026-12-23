//! Pure-Rust search core shared between `dsh-rust-optimize-native` (N-API) and
//! `dsh-exec-agent` (out-of-process RPC daemon).
//!
//! Provides ripgrep-compatible `glob` / `grep`, workspace file & inferred-ancestor
//! search, and parallel BFS `@file` indexing + ranking with zero N-API dependencies.

pub mod file_reference;
pub mod glob_grep;
pub mod workspace_search;

pub use file_reference::{
    build_bfs_pool, cmp_utf16, list_directory_sync, rank_indexed_entries, scan_workspace_bfs,
    FileReferenceCandidate, FileReferenceIndex, IndexedEntry,
};
pub use glob_grep::{
    run_glob_sync, run_grep_sync, GlobOptions, GlobResult, GrepMatch, GrepOptions, GrepResult,
    DEFAULT_RAW_OUTPUT_MAX_BYTES, DEFAULT_STDERR_MAX_BYTES, NON_UTF8_LINE_PLACEHOLDER,
};
pub use rayon::ThreadPool;
pub use workspace_search::{
    run_workspace_search_sync, WorkspaceSearchMatch, WorkspaceSearchOptions, WorkspaceSearchResult,
    DEFAULT_WORKSPACE_MAX_ENTRIES, DEFAULT_WORKSPACE_MAX_RESULTS,
};
