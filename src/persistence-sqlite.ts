/**
 * Opt-in Rust-accelerated SQLite Session persistence wrapper and reusable
 * hot-write Zstandard helpers for both `session-persistence-sqlite` and
 * `session-persistence-jsonl`.
 *
 * - `RustSqlitePersistence` wraps `@deepseek-ai/dsh-session-persistence-sqlite`
 *   in an isolated Cordis slot (`ctx.isolate("sessionPersistence")`), preserving
 *   100% of upstream configuration and service semantics while accelerating
 *   SQLite Zstd row batch encoding via thread-local Rust `CCtx` and scheduling
 *   periodic glibc heap trims (`nativeTrimAllocator()`).
 * - `installFastJsonlPersistBatch` accelerates hot materialized `.jsonl.zstd`
 *   event batch appends through `nativeAppendZstdFrameAsync` (single off-event-loop
 *   compress + append + fsync + rollback-on-error native op).
 * - `encodeSqliteRowWithRust` provides synchronous single-row SQLite encoding
 *   matching `@deepseek-ai/dsh-session-persistence-sqlite`'s `encodeRow`
 *   byte-for-byte with transparent `node:zlib` fallback when native is disabled.
 *
 * @module dsh-rust-optimize/persistence-sqlite
 */
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
} from "@deepseek-ai/dsh-session";
import { sessionFormatCatalog } from "@deepseek-ai/dsh-session-format-catalog";
import SessionPersistence, {
  type SessionAccess,
  type SessionDeletionReservation,
  type SessionHandle,
  type SessionPersistenceCapabilities,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions,
  type SessionPersistenceReserveDeletionOptions,
  type SessionPersistenceSnapshot,
  type SessionPersistenceStatOptions,
} from "@deepseek-ai/dsh-session-persistence";
import type {
  JsonlCompression,
  JsonlSessionPersistence,
} from "@deepseek-ai/dsh-session-persistence-jsonl";
import * as sqlitePersistence from "@deepseek-ai/dsh-session-persistence-sqlite";
import * as nativeBridge from "./native.ts";
import { isNativeLoaded, nativeTrimAllocator } from "./native.ts";

/** Cordis plugin loader label for the Rust-accelerated SQLite persistence wrapper. */
export const name = "session-persistence-sqlite-rust";

/** Stored `events.codec` for JSON text; mirrors `session-persistence-sqlite/src/row.ts`. */
export const SQLITE_EVENT_CODEC_JSON = 0;

/** Stored `events.codec` for one Zstandard frame of JSON text; mirrors `session-persistence-sqlite/src/row.ts`. */
export const SQLITE_EVENT_CODEC_ZSTD = 1;

/** JSON text length threshold above which SQLite rows attempt Zstandard compression. */
export const SQLITE_COMPRESS_MIN_LENGTH = 1024;

/** Default Zstandard compression level used for hot JSONL and SQLite writes. */
export const DEFAULT_HOT_WRITE_ZSTD_LEVEL = 3;

const SQLITE_CODEC_GROUP_EVENTS = 256;
const LOG_PATH_CACHE_MAX_ENTRIES = 1024;
const ZSTD_FALLBACK_OPTIONS = {
  params: {
    [zlibConstants.ZSTD_c_compressionLevel]: DEFAULT_HOT_WRITE_ZSTD_LEVEL,
    [zlibConstants.ZSTD_c_checksumFlag]: 1,
  },
};

/** Recovery mode accepted by `@deepseek-ai/dsh-session-persistence-sqlite`. */
export type SqliteRecoveryMode = "replace" | "report";

/** Physical `data` encoding for SQLite event rows. */
export type SqliteEventCompression = "zstd" | "none";

/** Byte measurements returned by `compactStorage()`. */
export interface SqliteStorageCompaction {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly checkpointPending: boolean;
}

/** Stored event envelope fields required to encode one SQLite `events` row. */
export interface SqliteStoredEnvelope {
  readonly seq: number;
  readonly type: string;
  readonly time: number;
  readonly data: unknown;
  readonly ignorable?: true;
  readonly sourceEventSeqs?: readonly number[];
  readonly surfaceOp?:
    | "append"
    | { readonly op: "replace"; readonly startSeq: number; readonly endSeq: number };
}

/** Encoded SQLite `events` table row matching `session-persistence-sqlite/src/row.ts`. */
export interface SqliteEventRow {
  readonly seq: number;
  readonly type: string;
  readonly time: number;
  readonly surface_op: string | null;
  readonly source_seqs: string | null;
  readonly ignorable: number | null;
  readonly codec: number;
  readonly data: string | Uint8Array;
}

/** Native batch-encoded SQLite payload shape returned by `nativeEncodeSqlitePayloadsSync`. */
export interface NativeEncodedSqliteRowLike {
  readonly codec: number;
  readonly text?: string | null;
  readonly blob?: Buffer | null;
}

interface ZstdWriteNativeAccess {
  nativeCompressZstdFrameSync?: (
    bytes: Buffer,
    level?: number,
    checksum?: boolean,
  ) => Buffer | undefined;
  nativeAppendZstdFrameAsync?: (
    path: string,
    utf8Bytes: Buffer,
    level?: number,
    checksum?: boolean,
  ) => Promise<number | undefined>;
  nativeEncodeSqlitePayloadsSync?: (
    jsonTexts: readonly string[],
    minLength?: number,
    level?: number,
  ) => NativeEncodedSqliteRowLike[] | undefined;
}

function getZstdWriteNative(): ZstdWriteNativeAccess {
  return nativeBridge as unknown as ZstdWriteNativeAccess;
}

/** Loader schema preserving 100% of upstream `session-persistence-sqlite` config keys. */
export const Config = Schema.object({
  root: Schema.string().required(),
  compression: Schema.union([Schema.const("zstd"), Schema.const("none")]).default("zstd"),
  listConcurrency: Schema.natural().min(1).default(3),
  recovery: Schema.union([Schema.const("replace"), Schema.const("report")]).default("replace"),
  coldAfterDays: Schema.natural().max(36500).default(30),
});

/** Loader config for {@link RustSqlitePersistence}. */
export interface RustSqlitePersistenceConfig {
  readonly root: string;
  readonly compression?: JsonlCompression;
  readonly listConcurrency?: number;
  readonly recovery?: SqliteRecoveryMode;
  readonly coldAfterDays?: number;
}

interface SqliteSessionPersistenceLike extends SessionPersistence {
  compactStorage(): Promise<SqliteStorageCompaction>;
}

interface SqliteStoreInternalLike {
  readonly compression?: SqliteEventCompression;
  readonly derived?: {
    rows(event: SessionEvent): unknown;
  };
  encodeBatch?: (
    batch: readonly SessionEvent[],
    signal?: AbortSignal,
  ) => Promise<Array<{ readonly row: SqliteEventRow; readonly derived: unknown }>>;
}

interface FastJsonlPersistBatchTarget {
  persistBatch(
    header: SessionHeader,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
    inheritedEventCount: SessionLogOffset,
  ): Promise<void>;
  resolveCurrentLog?(id: SessionId, signal?: AbortSignal): Promise<string | undefined>;
  readonly coldLogMemo?: Map<SessionId, unknown>;
}

/** Options for {@link installFastJsonlPersistBatch}. */
export interface FastJsonlPersistBatchOptions {
  /** Configured physical encoding for `inner`. Defaults to `"zstd"`. */
  readonly compression?: JsonlCompression;
  /** Zstandard compression level for appended frames. Defaults to `3`. */
  readonly level?: number;
  /** Cache resolved `.jsonl.zstd` log paths per `(sessionId, cwd)`. Defaults to `true`. */
  readonly cacheLogPaths?: boolean;
  /** Optional observer invoked after each native fast-path append (for diagnostics/tests). */
  readonly onNativeAppend?: (info: {
    readonly sessionId: string;
    readonly path: string;
    readonly eventCount: number;
    readonly uncompressedBytes: number;
    readonly newFileSize: number;
  }) => void;
}

const installedPersistBatchTargets = new WeakSet<object>();

function encodeEnvelopeColumns(
  event: SqliteStoredEnvelope,
  codec: number,
  data: string | Uint8Array,
): SqliteEventRow {
  return {
    seq: event.seq,
    type: event.type,
    time: event.time,
    codec,
    data,
    surface_op:
      event.surfaceOp === undefined
        ? null
        : typeof event.surfaceOp === "string"
          ? event.surfaceOp
          : JSON.stringify(event.surfaceOp),
    source_seqs:
      event.sourceEventSeqs === undefined ? null : JSON.stringify(event.sourceEventSeqs),
    ignorable: event.ignorable === true ? 1 : null,
  };
}

/**
 * Synchronously encode one SQLite Session event row using the thread-local
 * Rust Zstandard `CCtx` when native is available, falling back seamlessly to
 * `node:zlib`'s `zstdCompressSync` otherwise.
 *
 * Output matches `@deepseek-ai/dsh-session-persistence-sqlite`'s `encodeRow`
 * byte-for-byte: level 3 + checksum flag 1, compressed iff `compression === "zstd"`,
 * `text.length >= 1024`, and `frame.length < utf8.length`.
 *
 * @param event - stored event envelope to encode.
 * @param compression - configured SQLite row compression (`"zstd"` or `"none"`).
 * @returns encoded SQLite `events` row ready for parameter binding.
 */
export function encodeSqliteRowWithRust(
  event: SqliteStoredEnvelope,
  compression: SqliteEventCompression,
): SqliteEventRow {
  const text = JSON.stringify(event.data);
  let codec = SQLITE_EVENT_CODEC_JSON;
  let data: string | Uint8Array = text;

  if (compression === "zstd" && text.length >= SQLITE_COMPRESS_MIN_LENGTH) {
    const utf8 = Buffer.from(text, "utf8");
    const nativeCompress = isNativeLoaded()
      ? getZstdWriteNative().nativeCompressZstdFrameSync
      : undefined;
    const frame =
      nativeCompress !== undefined
        ? nativeCompress(utf8, DEFAULT_HOT_WRITE_ZSTD_LEVEL, true)
        : undefined;
    const resolvedFrame = frame ?? zstdCompressSync(utf8, ZSTD_FALLBACK_OPTIONS);
    if (resolvedFrame.length < utf8.length) {
      codec = SQLITE_EVENT_CODEC_ZSTD;
      data = resolvedFrame;
    }
  }

  return encodeEnvelopeColumns(event, codec, data);
}

/**
 * Batch-encode SQLite event rows in a single Rust FFI call via
 * `nativeEncodeSqlitePayloadsSync` when `compression === "zstd"` and native is
 * loaded, falling back transparently to {@link encodeSqliteRowWithRust}.
 *
 * @param events - event envelopes in insertion order.
 * @param compression - configured SQLite row compression (`"zstd"` or `"none"`).
 * @returns encoded SQLite rows in matching order.
 */
export function encodeSqliteRowsBatchWithRust(
  events: readonly SqliteStoredEnvelope[],
  compression: SqliteEventCompression,
): SqliteEventRow[] {
  if (events.length === 0) return [];
  if (compression === "zstd" && isNativeLoaded()) {
    const batchFn = getZstdWriteNative().nativeEncodeSqlitePayloadsSync;
    if (batchFn !== undefined) {
      const jsonTexts = events.map((event) => JSON.stringify(event.data));
      const encoded = batchFn(jsonTexts, SQLITE_COMPRESS_MIN_LENGTH, DEFAULT_HOT_WRITE_ZSTD_LEVEL);
      if (encoded !== undefined && encoded.length === events.length) {
        const rows = new Array<SqliteEventRow>(events.length);
        for (let i = 0; i < events.length; i += 1) {
          const event = events[i]!;
          const payload = encoded[i]!;
          if (
            payload.codec === SQLITE_EVENT_CODEC_ZSTD &&
            payload.blob !== undefined &&
            payload.blob !== null
          ) {
            rows[i] = encodeEnvelopeColumns(event, SQLITE_EVENT_CODEC_ZSTD, payload.blob);
          } else {
            rows[i] = encodeEnvelopeColumns(
              event,
              SQLITE_EVENT_CODEC_JSON,
              payload.text ?? jsonTexts[i]!,
            );
          }
        }
        return rows;
      }
    }
  }
  return events.map((event) => encodeSqliteRowWithRust(event, compression));
}

/**
 * Wrap `inner.persistBatch` on a {@link JsonlSessionPersistence} instance to
 * accelerate hot materialized `.jsonl.zstd` batch appends through Rust's
 * single off-event-loop `nativeAppendZstdFrameAsync` (thread-local `CCtx`
 * compress + append + `fsync` + truncate-on-error rollback).
 *
 * Transparently delegates back to the original `persistBatch` whenever:
 * - `isMaterialized !== true` (lazy materialization creates directories & header),
 * - `compression !== "zstd"`,
 * - `events.length === 0`,
 * - native is disabled/unloaded or `nativeAppendZstdFrameAsync` is absent,
 * - `resolveCurrentLog` is unavailable, returns `undefined`, or does not end in `.jsonl.zstd`.
 *
 * @param inner - upstream `JsonlSessionPersistence` instance (or compatible target).
 * @param opts - compression mode, level, and optional diagnostics hook.
 * @returns disposer that restores the original `persistBatch` method.
 */
export function installFastJsonlPersistBatch(
  inner: JsonlSessionPersistence | FastJsonlPersistBatchTarget,
  opts?: FastJsonlPersistBatchOptions,
): () => void {
  const target = inner as FastJsonlPersistBatchTarget;
  if (typeof target.persistBatch !== "function") {
    return () => {};
  }
  if (installedPersistBatchTargets.has(target)) {
    return () => {};
  }

  const compression: JsonlCompression = opts?.compression ?? "zstd";
  const level = opts?.level ?? DEFAULT_HOT_WRITE_ZSTD_LEVEL;
  const useLogPathCache = opts?.cacheLogPaths ?? true;
  const originalPersistBatch = target.persistBatch.bind(target);
  const logPathCache = new Map<string, string>();
  installedPersistBatchTargets.add(target);

  const rememberPath = (cacheKey: string, logPath: string): void => {
    if (!useLogPathCache) return;
    if (logPathCache.size >= LOG_PATH_CACHE_MAX_ENTRIES && !logPathCache.has(cacheKey)) {
      const oldest = logPathCache.keys().next().value;
      if (oldest !== undefined) logPathCache.delete(oldest);
    }
    logPathCache.set(cacheKey, logPath);
  };

  target.persistBatch = async (
    header: SessionHeader,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
    inheritedEventCount: SessionLogOffset,
  ): Promise<void> => {
    if (!isMaterialized || compression !== "zstd" || events.length === 0 || !isNativeLoaded()) {
      return originalPersistBatch(header, events, isMaterialized, inheritedEventCount);
    }

    const appendFn = getZstdWriteNative().nativeAppendZstdFrameAsync;
    if (appendFn === undefined || typeof target.resolveCurrentLog !== "function") {
      return originalPersistBatch(header, events, isMaterialized, inheritedEventCount);
    }

    const cacheKey = `${header.id}\0${header.cwd ?? ""}`;
    let logPath = useLogPathCache ? logPathCache.get(cacheKey) : undefined;
    if (logPath === undefined) {
      try {
        logPath = await target.resolveCurrentLog(header.id);
      } catch {
        return originalPersistBatch(header, events, isMaterialized, inheritedEventCount);
      }
      if (logPath === undefined || !logPath.endsWith(".jsonl.zstd")) {
        return originalPersistBatch(header, events, isMaterialized, inheritedEventCount);
      }
      rememberPath(cacheKey, logPath);
    }

    let payload: Buffer;
    try {
      const lines = events
        .map((event) =>
          JSON.stringify(
            sessionFormatCatalog.encodeCurrentEvent(
              event as unknown as Parameters<typeof sessionFormatCatalog.encodeCurrentEvent>[0],
            ),
          ),
        )
        .join("\n");
      payload = Buffer.from(`${lines}\n`, "utf8");
    } catch {
      return originalPersistBatch(header, events, isMaterialized, inheritedEventCount);
    }

    // Mirror upstream `JsonlSessionPersistence.persistBatch`: invalidate any memoized cold read.
    target.coldLogMemo?.delete(header.id);

    try {
      const newFileSize = await appendFn(logPath, payload, level, true);
      if (newFileSize === undefined) {
        return originalPersistBatch(header, events, isMaterialized, inheritedEventCount);
      }
      opts?.onNativeAppend?.({
        sessionId: header.id,
        path: logPath,
        eventCount: events.length,
        uncompressedBytes: payload.length,
        newFileSize,
      });
    } catch (error: unknown) {
      logPathCache.delete(cacheKey);
      throw error;
    }
  };

  return () => {
    target.persistBatch = originalPersistBatch;
    logPathCache.clear();
    installedPersistBatchTargets.delete(target);
  };
}

/**
 * Optionally wrap `SqliteStore.encodeBatch` inside an upstream
 * `SqliteSessionPersistence` instance so large Zstd event batches run through
 * `encodeSqliteRowsBatchWithRust` (single Rust FFI call per 256-event chunk).
 */
function installFastSqliteEncodeBatch(
  inner: SqliteSessionPersistenceLike,
  configuredCompression: SqliteEventCompression,
): () => void {
  const sqlite = (inner as unknown as { sqlite?: SqliteStoreInternalLike }).sqlite;
  if (
    sqlite === undefined ||
    sqlite === null ||
    typeof sqlite.encodeBatch !== "function" ||
    typeof sqlite.derived?.rows !== "function"
  ) {
    return () => {};
  }

  const origEncodeBatch = sqlite.encodeBatch.bind(sqlite);
  const derived = sqlite.derived;
  sqlite.encodeBatch = async (batch: readonly SessionEvent[], signal?: AbortSignal) => {
    const activeCompression: SqliteEventCompression = sqlite.compression ?? configuredCompression;
    if (
      activeCompression !== "zstd" ||
      batch.length === 0 ||
      !isNativeLoaded() ||
      getZstdWriteNative().nativeEncodeSqlitePayloadsSync === undefined
    ) {
      return origEncodeBatch(batch, signal);
    }

    const encoded: Array<{ readonly row: SqliteEventRow; readonly derived: unknown }> = [];
    for (let start = 0; start < batch.length; start += SQLITE_CODEC_GROUP_EVENTS) {
      if (start > 0) {
        await yieldImmediate(undefined, { signal });
      }
      const chunk = batch.slice(start, start + SQLITE_CODEC_GROUP_EVENTS);
      const rows = encodeSqliteRowsBatchWithRust(
        chunk as unknown as readonly SqliteStoredEnvelope[],
        activeCompression,
      );
      for (let i = 0; i < chunk.length; i += 1) {
        encoded.push({ row: rows[i]!, derived: derived.rows(chunk[i]!) });
      }
    }
    return encoded;
  };

  return () => {
    sqlite.encodeBatch = origEncodeBatch;
  };
}

/**
 * Opt-in Cordis `SessionPersistence` wrapper around
 * `@deepseek-ai/dsh-session-persistence-sqlite` with Rust Zstd hot-write
 * acceleration and glibc arena trim scheduling.
 */
export default class RustSqlitePersistence extends SessionPersistence {
  /** Override the inherited loader schema so all upstream SQLite config keys validate. */
  static Config = Config;

  /** Ready promise for the isolated upstream `SqliteSessionPersistence` instance. */
  readonly innerReady: Promise<SqliteSessionPersistenceLike>;
  /** Resolved inner SQLite backend for synchronous capability queries. */
  private innerInstance?: SqliteSessionPersistenceLike;

  /**
   * @param ctx - owning Cordis plugin context.
   * @param config - upstream `session-persistence-sqlite` configuration.
   */
  constructor(ctx: Context, config: RustSqlitePersistenceConfig) {
    super(ctx);
    const configuredCompression: SqliteEventCompression = config.compression ?? "zstd";

    // Mount upstream SQLite persistence in an isolated service slot so this
    // wrapper owns the public `sessionPersistence` registration while forwarding
    // every lifecycle and storage operation cleanly.
    const isolated = ctx.isolate("sessionPersistence");
    const fiber = isolated.plugin(sqlitePersistence, {
      root: config.root,
      ...(config.compression === undefined ? {} : { compression: config.compression }),
      ...(config.listConcurrency === undefined ? {} : { listConcurrency: config.listConcurrency }),
      ...(config.recovery === undefined ? {} : { recovery: config.recovery }),
      ...(config.coldAfterDays === undefined ? {} : { coldAfterDays: config.coldAfterDays }),
    });

    let restoreEncodeBatch: (() => void) | undefined;
    this.innerReady = fiber.await().then(() => {
      const inner = isolated.get("sessionPersistence") as SqliteSessionPersistenceLike | undefined;
      if (inner === undefined) {
        throw new Error("session-persistence-sqlite-rust: upstream SQLite backend did not register");
      }
      restoreEncodeBatch = installFastSqliteEncodeBatch(inner, configuredCompression);
      this.innerInstance = inner;
      return inner;
    });

    ctx.effect(
      () => () => {
        restoreEncodeBatch?.();
        restoreEncodeBatch = undefined;
        void fiber.dispose().catch((error: unknown) => {
          console.error(
            "[session-persistence-sqlite-rust] inner SQLite backend dispose failed:",
            error instanceof Error ? error.message : String(error),
          );
        });
      },
      "session-persistence-sqlite-rust: inner SQLite backend",
    );

    // Release glibc startup and steady-state heap high-water marks back to the OS.
    const postBootTrim = setTimeout(() => {
      nativeTrimAllocator();
    }, 15_000);
    postBootTrim.unref?.();
    const periodicTrim = setInterval(() => {
      nativeTrimAllocator();
    }, 10 * 60_000);
    periodicTrim.unref?.();

    ctx.effect(
      () => () => {
        clearTimeout(postBootTrim);
        clearInterval(periodicTrim);
      },
      "session-persistence-sqlite-rust: allocator trim timers",
    );
  }

  /** @param header - new Session header. @param options - backend create options. */
  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions,
  ): Promise<SessionHandle> {
    return (await this.innerReady).create(header, options);
  }

  /** @param id - Session id. @param access - read or write. @param options - cancellation. */
  async open(
    id: SessionId,
    access: SessionAccess,
    options?: SessionPersistenceOpenOptions,
  ): Promise<SessionHandle> {
    return (await this.innerReady).open(id, access, options);
  }

  /** Flush pending durable work upstream. */
  async flush(): Promise<void> {
    await (await this.innerReady).flush();
  }

  /** @param id - Session id. @param options - cancellation. */
  async stat(
    id: SessionId,
    options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> {
    return (await this.innerReady).stat(id, options);
  }

  /** @param options - cancellation. */
  async list(
    options?: SessionPersistenceListOptions,
  ): Promise<readonly SessionPersistenceSnapshot[]> {
    return (await this.innerReady).list(options);
  }

  /** Reclaim unused SQLite pages and truncate the WAL via the upstream SQLite provider. */
  async compactStorage(): Promise<SqliteStorageCompaction> {
    return (await this.innerReady).compactStorage();
  }

  /** Report optional backend capabilities (SQLite persistence does not support deletion). */
  capabilities(): SessionPersistenceCapabilities {
    return this.innerInstance?.capabilities?.() ?? { delete: false };
  }

  /** Delegate deletion reservation to upstream SQLite backend (refuses with SESSION_DELETE_UNSUPPORTED). */
  async reserveDeletion(
    id: SessionId,
    options?: SessionPersistenceReserveDeletionOptions,
  ): Promise<SessionDeletionReservation> {
    return (await this.innerReady).reserveDeletion(id, options);
  }
}
