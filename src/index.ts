/**
 * `dsh-rust-optimize` — Rust N-API acceleration engine (contract v5) and drop-in
 * DSH optimization plugins (`projcache`, `persistence`, `query`, `history`,
 * `search-tools`, `subprocess`, `file-reference`, `workspace-files`).
 *
 * @module dsh-rust-optimize
 */
export * from "./native.ts";
export {
  ACCEPTED_PROJECTION_CACHE_DOC_VERSIONS,
  CURRENT_PROJECTION_CACHE_DOC_VERSION,
  Config,
  PROJECTION_CACHE_DOMAIN_NAME,
  RustSessionProjectionCache,
  type CachedSnapshotOptions,
  type CheckpointIdentity,
  type CheckpointRecord,
  type CheckpointRows,
  type ProjCacheRuntimeStats,
} from "./projcache.ts";
export { default } from "./projcache.ts";
export {
  default as IndexedJsonlPersistence,
  Config as PersistenceConfig,
  type IndexedJsonlPersistenceConfig,
} from "./persistence.ts";
export {
  default as OptimizedSessionQuery,
  Config as QueryConfig,
  DEFAULT_COLD_CACHE_MAX_BYTES,
} from "./query.ts";
export {
  DEFAULT_LIST_PROJECTION_KEYS,
  omitInactiveSubagents,
  pruneSessionList,
  type Activation,
  type Config as HistoryConfig,
} from "./history.ts";
export {
  FrameIndex,
  getFrameIndexBackend,
  hasOpenFrameIndex,
  type FrameRow,
} from "./frames.ts";
export {
  DEFAULT_RAW_OUTPUT_MAX_BYTES,
  DEFAULT_STDERR_MAX_BYTES,
  apply as applySearchTools,
  executeNativeGlob,
  executeNativeGrep,
  toWorkdirRelative,
  tryParseGlobArgs,
  tryParseGrepArgs,
  type SearchToolsConfig,
} from "./search-tools.ts";
export {
  NativeCollectedStreamAdapter,
  apply as applySubprocessOptimize,
  spawnWithNativeCollector,
  type SubprocessOptimizeConfig,
} from "./subprocess.ts";
export {
  DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
  DEFAULT_FILE_SEARCH_MAX_ENTRIES,
  DEFAULT_FILE_SEARCH_MAX_RESULTS,
  NativeWorkspaceFileSearch,
  apply as applyFileReferenceOptimize,
  type FileReferenceCandidate,
  type FileReferenceOptimizeConfig,
} from "./file-reference.ts";
export {
  DEFAULT_WORKSPACE_SEARCH_MAX_ENTRIES,
  DEFAULT_WORKSPACE_SEARCH_MAX_RESULTS,
  DEFAULT_WORKSPACE_SEARCH_TIMEOUT_MS,
  apply as applyWorkspaceFilesOptimize,
  executeNativeWorkspaceSearch,
  type WorkspaceFileScopeLike,
  type WorkspaceFileSearchMatchLike,
  type WorkspaceFileSearchRequestLike,
  type WorkspaceFileSearchResultLike,
  type WorkspaceFilesOptimizeConfig,
} from "./workspace-files.ts";
export {
  acquireNativeIndex,
  disposeState,
  openNativeIndex,
  releaseNativeIndex,
  statsFor,
  type ArtifactIdentity,
  type Row,
} from "./store.ts";
export {
  Config as ExecClientConfig,
  RustExecClient,
  RustExecError,
  default as RustExecClientService,
  resolveDefaultAgentBin,
  type AgentHello,
  type ClientPluginConfig,
  type RustExecClientOptions,
  type WireErrorPayload,
} from "./exec-client.ts";
export {
  Config as ExecFsConfig,
  default as RemoteRustFileSystem,
  type RemoteFsConfig,
} from "./exec-fs.ts";
export { default as RemoteRustSubprocessRuntime } from "./exec-subprocess.ts";
export {
  Config as WorkspaceChangesConfig,
  apply as applyWorkspaceChanges,
  name as workspaceChangesPluginName,
} from "./workspace-changes.ts";
export {
  RustAttachmentStore,
  default as AttachmentImageStore,
  type Config as AttachmentImageConfig,
} from "./attachment-image.ts";
export {
  Config as SqlitePersistenceConfig,
  default as RustSqlitePersistence,
  encodeSqliteRowWithRust,
  encodeSqliteRowsBatchWithRust,
  installFastJsonlPersistBatch,
  type RustSqlitePersistenceConfig,
} from "./persistence-sqlite.ts";
