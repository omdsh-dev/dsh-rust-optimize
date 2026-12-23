/**
 * Contract-signature-verified Rust N-API acceleration bridge (contract v5) for
 * `dsh-rust-optimize`.
 *
 * Resolves the compiled `.node` addon from:
 * 1. `DSH_RUST_OPTIMIZE_NATIVE_PATH` (explicit override, when set),
 * 2. `<pkgRoot>/native/dsh_rust_optimize_native.node`,
 * 3. `<pkgRoot>/native/dsh_rust_optimize.<platform>-<arch>.node`.
 *
 * Returns `undefined` (triggering pure-JS fallbacks) whenever disabled via
 * `DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1` or `DSH_SESSION_OPTIMIZE_DISABLE_NATIVE=1`,
 * when no binary is present, or when the loaded binary's contract signature does
 * not match {@link EXPECTED_NATIVE_CONTRACT_SIGNATURE}.
 *
 * @module dsh-rust-optimize/native
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeCorpusEntry {
  readonly id: string;
  readonly size: number;
  readonly mtime: number;
}

export interface NativeFrameSpanRow {
  readonly start: number;
  readonly end: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export interface NativeFrameRangeInput {
  readonly start: number;
  readonly end: number;
}

export interface NativeWindowReadOptions {
  readonly hasTracker: boolean;
  readonly upperEnd?: number;
  readonly maxMessages: number;
  readonly turnWindowMinMessages?: number;
  readonly turnWindowMinTurns?: number;
  readonly floor?: number;
  readonly seenTailBoundary: boolean;
  readonly oldestSeq?: number;
  readonly count: number;
  readonly turns: number;
  readonly cutSeq?: number;
  readonly eventCount: number;
  readonly decodedBytes: number;
  readonly maxWindowEvents: number;
  readonly maxWindowBytes: number;
}

export interface NativeWindowReadResult {
  readonly status: "ok" | "exceeded" | "invalid";
  readonly satisfied: boolean;
  readonly seenTailBoundary: boolean;
  readonly oldestSeq?: number | null;
  readonly count: number;
  readonly turns: number;
  readonly cutSeq?: number | null;
  readonly eventCount: number;
  readonly decodedBytes: number;
  readonly eventsJson: string;
}

export interface NativeJsonlArrayResult {
  readonly headerJson: string;
  readonly eventsJson: string;
}

export interface NativeCachedJsonlResult {
  readonly headerJson: string;
  readonly eventsJson: string;
  readonly cacheHit: boolean;
}

export interface NativeColdCacheStats {
  readonly entries: number;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly maxBytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

export interface NativeColdCacheHandle {
  putAsync(sessionId: string, revision: string, payload: string): Promise<void>;
  getAsync(sessionId: string, revision: string): Promise<string | null>;
  getOrLoadJsonlAsync(
    sessionId: string,
    revision: string,
    path: string,
  ): Promise<NativeCachedJsonlResult | null>;
  invalidate(sessionId: string): boolean;
  clear(): void;
  stats(): NativeColdCacheStats;
}

export interface NativeHeaderInput {
  readonly id: string;
  readonly version: number;
  readonly createdAt: number;
  readonly cwd?: string;
  readonly parentSession?: string;
  readonly isSeeded: boolean;
  readonly inheritedEventCount: number;
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
}

export interface NativeSearchDocInput {
  readonly sessionId: string;
  readonly seq: number;
  readonly eventType: string;
  readonly time: number;
  readonly surface: string;
  readonly text: string;
}

export interface NativeJsonlIndexTarget {
  readonly sessionId: string;
  readonly path: string;
  readonly revision: string;
  readonly header: NativeHeaderInput;
}

export interface NativeExtractBatchResult {
  readonly batchId: number;
  readonly fallbackIds: string[];
}

export interface NativeIndexedPersistedRow {
  readonly id: string;
  readonly revision: string;
  readonly generation: number;
}

export interface NativeIndexedLiveRow {
  readonly id: string;
  readonly fingerprint: string;
  readonly persisted: number;
  readonly generation: number;
}

export interface NativeIndexedState {
  readonly persisted: NativeIndexedPersistedRow[];
  readonly live: NativeIndexedLiveRow[];
  readonly mainGeneration: number;
}

export interface NativePersistedUpsert {
  readonly header: NativeHeaderInput;
  readonly revision: string;
  readonly documents: NativeSearchDocInput[];
}

export interface NativeLiveUpsert {
  readonly header: NativeHeaderInput;
  readonly fingerprint: string;
  readonly persisted: boolean;
  readonly generation: number;
  readonly documents: NativeSearchDocInput[];
}

export interface NativeCommitReconcileInput {
  readonly batchId?: number;
  readonly persistedDeletes: string[];
  readonly fallbackPersistedUpserts: NativePersistedUpsert[];
  readonly nextMainGeneration: number;
  readonly updateMainGeneration: boolean;
  readonly liveDeletes: string[];
  readonly liveUpserts: NativeLiveUpsert[];
}

export interface NativeSqlParam {
  readonly stringValue?: string;
  readonly numberValue?: number;
}

export interface NativeSearchSessionsInput {
  readonly query: string;
  readonly whereSql: string;
  readonly whereParams: NativeSqlParam[];
  readonly limit: number;
  readonly offset: number;
  readonly persistenceVisible: boolean;
  readonly snippetChars: number;
}

export interface NativeSearchEventsInput {
  readonly sessionId: string;
  readonly query: string;
  readonly whereSql: string;
  readonly whereParams: NativeSqlParam[];
  readonly limit: number;
  readonly offset: number;
  readonly persistenceVisible: boolean;
  readonly snippetChars: number;
}

export interface NativeSearchRow {
  readonly sessionId: string;
  readonly version: number;
  readonly createdAt: number;
  readonly cwd?: string | null;
  readonly parentSession?: string | null;
  readonly seedLength?: number | null;
  readonly delegationDepth?: number | null;
  readonly agentPreset?: string | null;
  readonly live: boolean;
  readonly persisted: boolean;
  readonly seq: number;
  readonly eventType: string;
  readonly time: number;
  readonly surface: string;
  readonly snippet: string;
}

export interface NativeTargetObservation {
  readonly sessionId: string;
  readonly version: number;
  readonly createdAt: number;
  readonly cwd?: string | null;
  readonly parentSession?: string | null;
  readonly seedLength?: number | null;
  readonly delegationDepth?: number | null;
  readonly agentPreset?: string | null;
  readonly generation: string;
}

export interface NativeSessionSearchEngineHandle {
  openAsync(path: string, journalMode: string): Promise<number>;
  getIndexedStateAsync(): Promise<NativeIndexedState>;
  extractJsonlBatchAsync(targets: NativeJsonlIndexTarget[]): Promise<NativeExtractBatchResult>;
  discardBatch(batchId: number): void;
  commitReconcileAsync(input: NativeCommitReconcileInput): Promise<void>;
  searchSessionsAsync(input: NativeSearchSessionsInput): Promise<NativeSearchRow[]>;
  searchEventsAsync(input: NativeSearchEventsInput): Promise<NativeSearchRow[]>;
  targetObservationAsync(
    sessionId: string,
    persistenceVisible: boolean,
    persistenceEpoch: number,
  ): Promise<NativeTargetObservation | null>;
  closeAsync(): Promise<void>;
}

export interface NativeProjCacheRecord {
  readonly docVersion: number;
  readonly identityJson: string;
  readonly rowsJson: string;
}

export interface NativeProjCacheStats {
  readonly offHeapEntries: number;
  readonly offHeapBytes: number;
  readonly sqliteEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly diskReads: number;
}

export interface NativeProjCacheStoreHandle {
  getRecordSync(sessionId: string): NativeProjCacheRecord | null;
  putRecordSync(
    sessionId: string,
    docVersion: number,
    identityJson: string,
    rowsJson: string,
    mirrorJsonFile: boolean,
  ): void;
  putRecordAsync(
    sessionId: string,
    docVersion: number,
    identityJson: string,
    rowsJson: string,
    mirrorJsonFile: boolean,
  ): Promise<void>;
  stats(): NativeProjCacheStats;
  close(): void;
}

export interface NativeIndexRowWithIdentity {
  readonly recordJson?: string | null;
  readonly size: number;
  readonly mtime: number;
}

export interface NativeCorpusDiff {
  readonly walkedCount: number;
  readonly exactMatch: boolean;
  readonly changed: NativeCorpusEntry[];
  readonly removed: string[];
  readonly foundPendingIds: string[];
}

export interface NativeIndexUpsert {
  readonly sessionId: string;
  readonly recordJson?: string;
  readonly size: number;
  readonly mtime: number;
}

export interface NativeFrameMeta {
  readonly generation: number;
  readonly size: number;
  readonly mtime: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
}

export interface NativeSessionIndexStoreHandle {
  getRowAndIdentitySync(sessionId: string): NativeIndexRowWithIdentity | null;
  cachedRowCountSync(): number;
  diffCorpusAsync(
    corpusRoot: string,
    pendingIds?: readonly string[] | null,
  ): Promise<NativeCorpusDiff>;
  catalogRowsJsonAsync(includeSubagents: boolean): Promise<string>;
  upsertSingleSync(
    sessionId: string,
    recordJson?: string | null,
    size?: number | null,
    mtime?: number | null,
  ): void;
  applyDeltaSync(upserts: readonly NativeIndexUpsert[], removed: readonly string[]): void;
  replaceAllSync(entries: readonly NativeIndexUpsert[]): void;
  getFrameMetaSync(sessionId: string): NativeFrameMeta | null;
  getFrameSpansSync(sessionId: string, generation: number): NativeFrameSpanRow[];
  appendFrameSpansSync(
    sessionId: string,
    generation: number,
    size: number,
    mtime: number,
    lastSeq: number,
    added: readonly NativeFrameSpanRow[],
  ): void;
  replaceFrameSpansSync(
    sessionId: string,
    generation: number,
    size: number,
    mtime: number,
    firstSeq: number,
    lastSeq: number,
    rows: readonly NativeFrameSpanRow[],
  ): void;
  close(): void;
}

export interface NativeRuntimeProfile {
  readonly effectiveCpus: number;
  readonly rolloutMode: boolean;
  readonly tokioWorkers: number;
  readonly tokioMaxBlocking: number;
  readonly rayonThreads: number;
  readonly searchThreads: number;
}

export interface NativeCancelTokenHandle {
  cancel(): void;
  isCancelled(): boolean;
}

export interface NativeGlobOptions {
  readonly workdir: string;
  readonly pattern: string;
  readonly path?: string;
  readonly rawOutputMaxBytes: number;
  readonly stderrMaxBytes: number;
  readonly threads?: number;
}

export interface NativeGlobResult {
  readonly status: "ok" | "invalid_pattern" | "overflow" | "aborted" | "failed";
  readonly paths: string[];
  readonly incomplete?: string | null;
  readonly errorMessage?: string | null;
  readonly rawBytes: number;
}

export interface NativeGrepOptions {
  readonly workdir: string;
  readonly pattern: string;
  readonly path?: string;
  readonly include?: string;
  readonly rawOutputMaxBytes: number;
  readonly stderrMaxBytes: number;
  readonly threads?: number;
}

export interface NativeGrepMatch {
  readonly path: string;
  readonly lineNumber: number;
  readonly line: string;
}

export interface NativeGrepResult {
  readonly status: "ok" | "invalid_pattern" | "overflow" | "aborted" | "failed";
  readonly matches: NativeGrepMatch[];
  readonly incomplete?: string | null;
  readonly errorMessage?: string | null;
  readonly rawBytes: number;
}

export interface NativeCollectorReadResult {
  readonly text: string;
  readonly nextOffset: number;
  readonly lossy: boolean;
  readonly spillPath?: string | null;
}

export interface NativeCollectorSnapshot {
  readonly bytes: Buffer;
  readonly totalBytes: number;
}

export interface NativeCollectorFinalizeResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly spillPath?: string | null;
}

export interface NativeOutputCollectorHandle {
  push(chunk: Buffer): void;
  readFrom(fromByte: number): NativeCollectorReadResult;
  snapshot(): NativeCollectorSnapshot;
  takeSpillError(): string | null;
  sealAsync(): Promise<void>;
  sealSync(): void;
  finalize(): NativeCollectorFinalizeResult;
  finalizeAsync(): Promise<NativeCollectorFinalizeResult>;
}

export interface NativeFileReferenceCandidate {
  readonly path: string;
  readonly kind: "file" | "directory";
}

export interface NativeFileReferenceIndexHandle {
  hasIndex(): boolean;
  entryCount(): number;
  buildIndexAsync(cancelToken?: NativeCancelTokenHandle | null): Promise<number>;
  queryCached(query: string): NativeFileReferenceCandidate[];
  listDirectoryAsync(
    displayDirectory: string,
    fragment: string,
  ): Promise<NativeFileReferenceCandidate[]>;
  clear(): void;
}

export interface NativeWorkspaceSearchOptions {
  readonly cwd: string;
  readonly query: string;
  readonly excludedPaths: readonly string[];
  readonly includeHidden: boolean;
  readonly respectGitignore: boolean;
  readonly maxResults: number;
  readonly maxEntries: number;
  readonly threads?: number;
}

export interface NativeWorkspaceSearchMatch {
  readonly path: string;
  readonly kind: "file" | "directory";
}

export interface NativeWorkspaceSearchResult {
  readonly status: "ok" | "aborted" | "failed";
  readonly matches: NativeWorkspaceSearchMatch[];
  readonly truncated: boolean;
  readonly incomplete: boolean;
  readonly errorMessage?: string | null;
}

export interface NativeEncodedSqliteRow {
  readonly codec: number;
  readonly text?: string | null;
  readonly blob?: Buffer | null;
}

export interface NativeImageMeta {
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly orientation: number;
  readonly animated: boolean;
  readonly carriesMetadata: boolean;
  readonly depth: string;
  readonly space: string;
  readonly hasAlpha: boolean;
}

export interface NativeEncodedImage {
  readonly data: Buffer;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
}

export interface NativeWorkspaceRepoInfo {
  readonly root: string;
  readonly gitDir: string;
  readonly objectsDir: string;
}

export interface NativeCapturedFile {
  readonly kind: "absent" | "oversized" | "file";
  readonly sha1Path?: string | null;
  readonly binary: boolean;
  readonly size: number;
}

export interface NativeDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: string[];
}

export interface NativeCompareTextResult {
  readonly hunks: NativeDiffHunk[];
  readonly added: number;
  readonly deleted: number;
  readonly coarse: boolean;
}

export interface NativeWorktreeChangedEntry {
  readonly relPath: string;
  readonly added: number;
  readonly deleted: number;
  readonly binary: boolean;
  readonly oversized: boolean;
  readonly beforeKind: "absent" | "git_blob" | "capture" | "oversized";
  readonly beforeRef?: string | null;
  readonly afterKind: "absent" | "git_blob" | "capture" | "oversized";
  readonly afterRef?: string | null;
}

export interface NativeWorktreeDiffResult {
  readonly entries: NativeWorktreeChangedEntry[];
  readonly gitlinks: string[];
  readonly beforeHash: string;
  readonly afterHash: string;
}

export interface NativeWorktreeFileDiffResult {
  readonly kind: "text" | "binary" | "oversized";
  readonly beforeExists: boolean;
  readonly afterExists: boolean;
  readonly hunks: NativeDiffHunk[];
  readonly added: number;
  readonly deleted: number;
  readonly coarse: boolean;
}

/**
 * Contract signature that the compiled Rust N-API addon must return from
 * `nativeContractSignature()`. Any mismatch causes the loader to reject the
 * binary before any native call and fall back cleanly to the pure-JS path.
 */
export const EXPECTED_NATIVE_CONTRACT_SIGNATURE =
  "dsh-rust-optimize-native:v6:corpus|frames|window|cold-cache|search|projcache|session-index|frame-store|trim|runtime-profile|search-tools|output-collector|file-reference|workspace-search|zstd-write|image-ops|workspace-changes";

interface NativeBinding {
  nativeContractSignature(): string;
  trimAllocator(): boolean;
  nativeRuntimeProfile(): NativeRuntimeProfile;
  scanCorpusAsync(root: string): Promise<NativeCorpusEntry[]>;
  scanZstdFrameSpansAsync(
    bytes: Buffer,
    baseOffset: number,
    skipFirstFrame: boolean,
    expectedFirstSeq?: number | null,
  ): Promise<NativeFrameSpanRow[] | null>;
  decodeZstdFramesAsync(
    bytes: Buffer,
    ranges: readonly NativeFrameRangeInput[],
  ): Promise<Buffer[]>;
  readWindowFramesAsync(
    bytes: Buffer,
    ranges: readonly NativeFrameRangeInput[],
    options: NativeWindowReadOptions,
  ): Promise<NativeWindowReadResult>;
  readZstdJsonlArrayAsync(path: string): Promise<NativeJsonlArrayResult | null>;
  nativeGlobAsync(
    options: NativeGlobOptions,
    cancelToken?: NativeCancelTokenHandle | null,
  ): Promise<NativeGlobResult>;
  nativeGrepAsync(
    options: NativeGrepOptions,
    cancelToken?: NativeCancelTokenHandle | null,
  ): Promise<NativeGrepResult>;
  nativeWorkspaceSearchAsync(
    options: NativeWorkspaceSearchOptions,
    cancelToken?: NativeCancelTokenHandle | null,
  ): Promise<NativeWorkspaceSearchResult>;
  nativeCompressZstdFrameSync(
    bytes: Buffer,
    level?: number | null,
    checksum?: boolean | null,
  ): Buffer;
  nativeCompressZstdFrameAsync(
    bytes: Buffer,
    level?: number | null,
    checksum?: boolean | null,
  ): Promise<Buffer>;
  nativeAppendZstdFrameAsync(
    path: string,
    utf8Bytes: Buffer,
    level?: number | null,
    checksum?: boolean | null,
  ): Promise<number>;
  nativeEncodeSqlitePayloadsSync(
    jsonTexts: readonly string[],
    minLength?: number | null,
    level?: number | null,
  ): NativeEncodedSqliteRow[];
  nativeProbeImageAsync(data: Buffer): Promise<NativeImageMeta>;
  nativeDetectImageAsync(
    data: Buffer,
    maxPixels?: number | null,
    maxDimension?: number | null,
  ): Promise<NativeImageMeta>;
  nativeNormalizeImageAsync(
    data: Buffer,
    maxPixels: number,
    maxDimension: number,
    maxBytes: number,
    qualities: readonly number[],
  ): Promise<NativeEncodedImage>;
  nativeEncodeRequestImageAsync(
    data: Buffer,
    targetWidth: number,
    targetHeight: number,
    maxImageBytes: number,
    imageTargetBytes: number,
    minShrinkFactor: number,
    byteHeadroom: number,
    qualities: readonly number[],
    byWidth: boolean,
  ): Promise<NativeEncodedImage>;
  locateGitWorkspace(cwd: string): NativeWorkspaceRepoInfo | null;
  captureFileSync(
    path: string,
    capturesDir: string,
    maxFileBytes: number,
  ): NativeCapturedFile | null;
  compareTextSync(
    before: string | null | undefined,
    after: string | null | undefined,
    timeoutMs: number,
  ): NativeCompareTextResult;
  snapshotWorktreeAsync(
    root: string,
    gitDir: string,
    objectsDir: string,
    capturesDir: string,
    excludeRel: string | null | undefined,
    maxFileBytes: number,
  ): Promise<number>;
  diffWorktreeSnapshotsAsync(
    beforeId: number,
    afterId: number,
    objectsDir: string,
    maxFileBytes: number,
    diffTimeoutMs: number,
  ): Promise<NativeWorktreeDiffResult>;
  readWorktreeDiffAsync(
    objectsDir: string,
    beforeKind: string,
    beforeRef: string | null | undefined,
    afterKind: string,
    afterRef: string | null | undefined,
    maxFileBytes: number,
    diffTimeoutMs: number,
  ): Promise<NativeWorktreeFileDiffResult>;
  checkIgnoredPathsSync(root: string, gitDir: string, relPaths: readonly string[]): string[];
  releaseWorkspaceSnapshot(snapshotId: number): boolean;
  NativeCancelToken: new () => NativeCancelTokenHandle;
  NativeFileReferenceIndex: new (
    root: string,
    maxResults: number,
    maxEntries: number,
    excludedDirectories: readonly string[],
  ) => NativeFileReferenceIndexHandle;
  NativeOutputCollector: new (
    maxBytes: number,
    label: string,
    spillDir?: string | null,
    spillMaxBytes?: number | null,
  ) => NativeOutputCollectorHandle;
  NativeColdCache: new (maxBytes: number) => NativeColdCacheHandle;
  NativeSessionSearchEngine: new () => NativeSessionSearchEngineHandle;
  NativeProjCacheStore: new (
    sessionsDir: string,
    cacheDbPath: string,
    offHeapMaxBytes: number,
  ) => NativeProjCacheStoreHandle;
  NativeSessionIndexStore: new (indexPath: string) => NativeSessionIndexStoreHandle;
}

/**
 * Validate that a loaded module matches both the expected N-API contract
 * signature and every required export before any native call is dispatched.
 * @param candidate - module object returned by `require()` (or test double).
 * @returns true when the candidate satisfies the current native contract.
 */
export function isMatchingNativeBinding(candidate: unknown): candidate is NativeBinding {
  if (candidate === null || typeof candidate !== "object") return false;
  const loaded = candidate as Partial<NativeBinding>;
  if (typeof loaded.nativeContractSignature !== "function") return false;
  try {
    if (loaded.nativeContractSignature() !== EXPECTED_NATIVE_CONTRACT_SIGNATURE) return false;
  } catch {
    return false;
  }
  return (
    typeof loaded.trimAllocator === "function" &&
    typeof loaded.nativeRuntimeProfile === "function" &&
    typeof loaded.scanCorpusAsync === "function" &&
    typeof loaded.scanZstdFrameSpansAsync === "function" &&
    typeof loaded.decodeZstdFramesAsync === "function" &&
    typeof loaded.readWindowFramesAsync === "function" &&
    typeof loaded.readZstdJsonlArrayAsync === "function" &&
    typeof loaded.nativeGlobAsync === "function" &&
    typeof loaded.nativeGrepAsync === "function" &&
    typeof loaded.nativeWorkspaceSearchAsync === "function" &&
    typeof loaded.nativeCompressZstdFrameSync === "function" &&
    typeof loaded.nativeCompressZstdFrameAsync === "function" &&
    typeof loaded.nativeAppendZstdFrameAsync === "function" &&
    typeof loaded.nativeEncodeSqlitePayloadsSync === "function" &&
    typeof loaded.nativeProbeImageAsync === "function" &&
    typeof loaded.nativeDetectImageAsync === "function" &&
    typeof loaded.nativeNormalizeImageAsync === "function" &&
    typeof loaded.nativeEncodeRequestImageAsync === "function" &&
    typeof loaded.locateGitWorkspace === "function" &&
    typeof loaded.captureFileSync === "function" &&
    typeof loaded.compareTextSync === "function" &&
    typeof loaded.snapshotWorktreeAsync === "function" &&
    typeof loaded.diffWorktreeSnapshotsAsync === "function" &&
    typeof loaded.readWorktreeDiffAsync === "function" &&
    typeof loaded.checkIgnoredPathsSync === "function" &&
    typeof loaded.releaseWorkspaceSnapshot === "function" &&
    typeof loaded.NativeCancelToken === "function" &&
    typeof loaded.NativeFileReferenceIndex === "function" &&
    typeof loaded.NativeOutputCollector === "function" &&
    typeof loaded.NativeColdCache === "function" &&
    typeof loaded.NativeSessionSearchEngine === "function" &&
    typeof loaded.NativeProjCacheStore === "function" &&
    typeof loaded.NativeSessionIndexStore === "function"
  );
}

let cachedOverrideKey: string | undefined;
let cachedBinding: NativeBinding | null | undefined;

function isNativeDisabledByEnv(): boolean {
  return (
    process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE === "1" ||
    process.env.DSH_SESSION_OPTIMIZE_DISABLE_NATIVE === "1"
  );
}

function candidateAddonPaths(overridePath: string): readonly string[] {
  if (overridePath.length > 0) {
    return [overridePath];
  }
  // Both `src/native.ts` and `lib/native.js` reside one directory beneath the package root.
  const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const nativeDir = join(pkgRoot, "native");
  return [
    join(nativeDir, "dsh_rust_optimize_native.node"),
    join(nativeDir, `dsh_rust_optimize.${process.platform}-${process.arch}.node`),
  ];
}

function loadBinding(): NativeBinding | undefined {
  if (isNativeDisabledByEnv()) return undefined;
  const overridePath = process.env.DSH_RUST_OPTIMIZE_NATIVE_PATH?.trim() ?? "";
  if (cachedBinding !== undefined && cachedOverrideKey === overridePath) {
    return cachedBinding ?? undefined;
  }

  const require = createRequire(import.meta.url);
  for (const addonPath of candidateAddonPaths(overridePath)) {
    try {
      const loaded: unknown = require(addonPath);
      if (isMatchingNativeBinding(loaded)) {
        cachedOverrideKey = overridePath;
        cachedBinding = loaded;
        return cachedBinding;
      }
    } catch {
      // Try next candidate path; fall back cleanly to pure JS if none match.
    }
  }

  cachedOverrideKey = overridePath;
  cachedBinding = null;
  return undefined;
}

/** @returns whether the compiled Rust N-API addon is currently loaded and verified. */
export function isNativeLoaded(): boolean {
  return loadBinding() !== undefined;
}

/** @returns the contract signature reported by the loaded native addon, or undefined if not loaded. */
export function getNativeContractSignature(): string | undefined {
  const binding = loadBinding();
  return binding?.nativeContractSignature();
}

/**
 * Walk a session corpus root off the Node.js event loop via the Rust addon.
 * @returns corpus entries, or undefined when the native addon is unavailable.
 */
export async function nativeScanCorpus(
  root: string,
): Promise<readonly NativeCorpusEntry[] | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.scanCorpusAsync(root);
}

/**
 * Scan and decode Zstandard frame sequence spans off the Node.js event loop via the Rust addon.
 * @returns `{ used: false }` when native is unavailable, or `{ used: true, rows }` with the validated spans (or `undefined` if torn/invalid).
 */
export async function nativeScanZstdFrameSpans(
  bytes: Buffer,
  baseOffset: number,
  skipFirstFrame: boolean,
  expectedFirstSeq?: number,
): Promise<
  | { readonly used: false }
  | { readonly used: true; readonly rows: NativeFrameSpanRow[] | undefined }
> {
  const binding = loadBinding();
  if (binding === undefined) return { used: false };
  const rows = await binding.scanZstdFrameSpansAsync(
    bytes,
    baseOffset,
    skipFirstFrame,
    expectedFirstSeq ?? null,
  );
  return { used: true, rows: rows ?? undefined };
}

/**
 * Batch-decompress Zstandard frame ranges in parallel off the Node.js event loop.
 * @returns decompressed buffers in matching order, or undefined when native is unavailable.
 */
export async function nativeDecodeZstdFrames(
  bytes: Buffer,
  ranges: readonly NativeFrameRangeInput[],
): Promise<Buffer[] | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.decodeZstdFramesAsync(bytes, ranges);
}

/**
 * Stream-decompress reversed Zstandard frame ranges in Rust, apply exact
 * `ReversePageTracker` stopping rules, and return only the required chronological
 * events serialized as a single JSON array string.
 * @returns native window result, or undefined when native is unavailable.
 */
export async function nativeReadWindowFrames(
  bytes: Buffer,
  ranges: readonly NativeFrameRangeInput[],
  options: NativeWindowReadOptions,
): Promise<NativeWindowReadResult | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.readWindowFramesAsync(bytes, ranges, options);
}

/**
 * Parallel-decompress a `.jsonl` or `.jsonl.zstd` file off the event loop into
 * `{ headerJson, eventsJson }`.
 * @returns `{ used: false }` when native is unavailable, or `{ used: true, result }`.
 */
export async function nativeReadZstdJsonlArray(
  path: string,
): Promise<
  | { readonly used: false }
  | { readonly used: true; readonly result: NativeJsonlArrayResult | undefined }
> {
  const binding = loadBinding();
  if (binding === undefined) return { used: false };
  const result = await binding.readZstdJsonlArrayAsync(path);
  return { used: true, result: result ?? undefined };
}

/**
 * Construct a bounded off-heap Zstandard-compressed LRU cache when native is available.
 * @param maxBytes - off-heap compressed byte budget.
 * @returns cache handle, or undefined when native is unavailable.
 */
export function createNativeColdCache(maxBytes: number): NativeColdCacheHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeColdCache(maxBytes);
}

/**
 * Construct an off-event-loop Rust SQLite FTS5 search engine when native is available.
 * @returns search engine handle, or undefined when native is unavailable.
 */
export function createNativeSessionSearchEngine(): NativeSessionSearchEngineHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeSessionSearchEngine();
}

/**
 * Construct a lazy Zstd-compressed SQLite + off-heap LRU projection cache store
 * when native is available.
 * @param sessionsDir - path to `<storageRoot>/session_projcache/sessions`.
 * @param cacheDbPath - path to SQLite cache database (`:memory:` or file path).
 * @param offHeapMaxBytes - off-heap Rust LRU byte budget.
 * @returns store handle, or undefined when native is unavailable.
 */
export function createNativeProjCacheStore(
  sessionsDir: string,
  cacheDbPath: string,
  offHeapMaxBytes: number,
): NativeProjCacheStoreHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeProjCacheStore(sessionsDir, cacheDbPath, offHeapMaxBytes);
}

/**
 * Construct an off-event-loop SQLite-backed session index store (`session-index.next.sqlite`)
 * when native is available.
 * @param indexPath - path to SQLite index database (`:memory:` or file path).
 * @returns store handle, or undefined when native is unavailable.
 */
export function createNativeSessionIndexStore(
  indexPath: string,
): NativeSessionIndexStoreHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeSessionIndexStore(indexPath);
}

/**
 * Release unused glibc top-of-heap memory back to the OS on Linux (`malloc_trim(0)`).
 * @returns true when memory was released to the OS; false on non-Linux/musl targets or when native is unavailable.
 */
export function nativeTrimAllocator(): boolean {
  const binding = loadBinding();
  if (binding === undefined) return false;
  return binding.trimAllocator();
}

/**
 * Report the active cgroup-aware thread sizing and rollout profile settings.
 * @returns runtime profile, or undefined when native is unavailable.
 */
export function nativeRuntimeProfile(): NativeRuntimeProfile | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeRuntimeProfile();
}

/**
 * Create a cooperative cancellation token for in-process Rust `glob` / `grep` calls.
 * @returns cancel token handle, or undefined when native is unavailable.
 */
export function createNativeCancelToken(): NativeCancelTokenHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeCancelToken();
}

/**
 * Run in-process ripgrep-compatible `glob` off the Node.js event loop via Rust.
 * @returns glob result, or undefined when native is unavailable.
 */
export async function nativeGlobAsync(
  options: NativeGlobOptions,
  cancelToken?: NativeCancelTokenHandle,
): Promise<NativeGlobResult | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeGlobAsync(options, cancelToken ?? null);
}

/**
 * Run in-process ripgrep-compatible `grep` off the Node.js event loop via Rust.
 * @returns grep result, or undefined when native is unavailable.
 */
export async function nativeGrepAsync(
  options: NativeGrepOptions,
  cancelToken?: NativeCancelTokenHandle,
): Promise<NativeGrepResult | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeGrepAsync(options, cancelToken ?? null);
}

/**
 * Construct an off-heap bounded tail + non-blocking async spill `NativeOutputCollector`
 * when native is available.
 * @returns collector handle, or undefined when native is unavailable.
 */
export function createNativeOutputCollector(
  maxBytes: number,
  label: string,
  spillDir?: string,
  spillMaxBytes?: number,
): NativeOutputCollectorHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeOutputCollector(
    maxBytes,
    label,
    spillDir ?? null,
    spillMaxBytes ?? null,
  );
}

/**
 * Construct an off-heap parallel BFS workspace index for `@file` completion
 * when native is available.
 * @returns index handle, or undefined when native is unavailable.
 */
export function createNativeFileReferenceIndex(
  root: string,
  maxResults: number,
  maxEntries: number,
  excludedDirectories: readonly string[],
): NativeFileReferenceIndexHandle | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return new binding.NativeFileReferenceIndex(
    root,
    maxResults,
    maxEntries,
    excludedDirectories,
  );
}

/**
 * Run in-process Rust workspace file & inferred-ancestor search off the event loop.
 * @returns workspace search result, or undefined when native is unavailable.
 */
export async function nativeWorkspaceSearchAsync(
  options: NativeWorkspaceSearchOptions,
  cancelToken?: NativeCancelTokenHandle,
): Promise<NativeWorkspaceSearchResult | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeWorkspaceSearchAsync(options, cancelToken ?? null);
}

/** Compress bytes into a checksummed Zstandard frame synchronously using a thread-local CCtx. */
export function nativeCompressZstdFrameSync(
  bytes: Buffer,
  level?: number,
  checksum?: boolean,
): Buffer | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeCompressZstdFrameSync(bytes, level ?? null, checksum ?? null);
}

/** Compress bytes into a checksummed Zstandard frame off the Node.js event loop. */
export async function nativeCompressZstdFrameAsync(
  bytes: Buffer,
  level?: number,
  checksum?: boolean,
): Promise<Buffer | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeCompressZstdFrameAsync(bytes, level ?? null, checksum ?? null);
}

/** Compress and atomically append a Zstandard frame with rollback-on-error off the event loop. */
export async function nativeAppendZstdFrameAsync(
  path: string,
  utf8Bytes: Buffer,
  level?: number,
  checksum?: boolean,
): Promise<number | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeAppendZstdFrameAsync(path, utf8Bytes, level ?? null, checksum ?? null);
}

/** Batch-encode SQLite event payload strings with a thread-local Zstd compressor. */
export function nativeEncodeSqlitePayloadsSync(
  jsonTexts: readonly string[],
  minLength?: number,
  level?: number,
): NativeEncodedSqliteRow[] | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeEncodeSqlitePayloadsSync(jsonTexts, minLength ?? null, level ?? null);
}

/** Header-only image container probe (PNG/JPEG/WebP/GIF + EXIF orientation/metadata). */
export async function nativeProbeImageAsync(data: Buffer): Promise<NativeImageMeta | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeProbeImageAsync(data);
}

/** Full image admission decode + pixel/dimension validation without sharp/libvips. */
export async function nativeDetectImageAsync(
  data: Buffer,
  maxPixels?: number,
  maxDimension?: number,
): Promise<NativeImageMeta | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeDetectImageAsync(data, maxPixels ?? null, maxDimension ?? null);
}

/** Normalize an image (EXIF orient, sRGB, Lanczos3 resize, WebP/JPEG ladder, strip metadata). */
export async function nativeNormalizeImageAsync(
  data: Buffer,
  maxPixels: number,
  maxDimension: number,
  maxBytes: number,
  qualities: readonly number[],
): Promise<NativeEncodedImage | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeNormalizeImageAsync(data, maxPixels, maxDimension, maxBytes, qualities);
}

/** Resize and shrink-to-fit a stored image for a model request target without sharp/libvips. */
export async function nativeEncodeRequestImageAsync(
  data: Buffer,
  targetWidth: number,
  targetHeight: number,
  maxImageBytes: number,
  imageTargetBytes: number,
  minShrinkFactor: number,
  byteHeadroom: number,
  qualities: readonly number[],
  byWidth: boolean,
): Promise<NativeEncodedImage | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.nativeEncodeRequestImageAsync(
    data,
    targetWidth,
    targetHeight,
    maxImageBytes,
    imageTargetBytes,
    minShrinkFactor,
    byteHeadroom,
    qualities,
    byWidth,
  );
}

/** Locate the enclosing Git repository/worktree root without spawning git. */
export function nativeLocateGitWorkspace(
  cwd: string,
): NativeWorkspaceRepoInfo | null | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.locateGitWorkspace(cwd);
}

/** Capture a bounded content-addressed SHA-1 copy of a file with 8000-byte binary probe. */
export function nativeCaptureFileSync(
  path: string,
  capturesDir: string,
  maxFileBytes: number,
): NativeCapturedFile | null | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.captureFileSync(path, capturesDir, maxFileBytes);
}

/** Compute Myers unified 3-context-line hunks with timeout coarse degradation. */
export function nativeCompareTextSync(
  before: string | null,
  after: string | null,
  timeoutMs: number,
): NativeCompareTextResult | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.compareTextSync(before, after, timeoutMs);
}

/** Snapshot a Git worktree off-heap without copying `.git/index` or spawning `git`. */
export async function nativeSnapshotWorktreeAsync(
  root: string,
  gitDir: string,
  objectsDir: string,
  capturesDir: string,
  excludeRel: string | null | undefined,
  maxFileBytes: number,
): Promise<number | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.snapshotWorktreeAsync(
    root,
    gitDir,
    objectsDir,
    capturesDir,
    excludeRel ?? null,
    maxFileBytes,
  );
}

/** Diff two off-heap Git worktree snapshots with O(1) unchanged-stat skip. */
export async function nativeDiffWorktreeSnapshotsAsync(
  beforeId: number,
  afterId: number,
  objectsDir: string,
  maxFileBytes: number,
  diffTimeoutMs: number,
): Promise<NativeWorktreeDiffResult | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.diffWorktreeSnapshotsAsync(
    beforeId,
    afterId,
    objectsDir,
    maxFileBytes,
    diffTimeoutMs,
  );
}

/** Render on-demand unified diff hunks from captured blobs or Git ODB objects. */
export async function nativeReadWorktreeDiffAsync(
  objectsDir: string,
  beforeKind: string,
  beforeRef: string | null | undefined,
  afterKind: string,
  afterRef: string | null | undefined,
  maxFileBytes: number,
  diffTimeoutMs: number,
): Promise<NativeWorktreeFileDiffResult | undefined> {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.readWorktreeDiffAsync(
    objectsDir,
    beforeKind,
    beforeRef ?? null,
    afterKind,
    afterRef ?? null,
    maxFileBytes,
    diffTimeoutMs,
  );
}

/** Check which repo-relative paths are ignored by `.gitignore` and untracked in `.git/index`. */
export function nativeCheckIgnoredPathsSync(
  root: string,
  gitDir: string,
  relPaths: readonly string[],
): string[] | undefined {
  const binding = loadBinding();
  if (binding === undefined) return undefined;
  return binding.checkIgnoredPathsSync(root, gitDir, relPaths);
}

/** Release an off-heap worktree snapshot held in Rust memory. */
export function nativeReleaseWorkspaceSnapshot(snapshotId: number): boolean {
  const binding = loadBinding();
  if (binding === undefined) return false;
  return binding.releaseWorkspaceSnapshot(snapshotId);
}
