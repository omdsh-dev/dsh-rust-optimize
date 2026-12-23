import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Context } from "@deepseek-ai/cordis";
import { brandString } from "@deepseek-ai/dsh-brand";
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader, type SessionId } from "@deepseek-ai/dsh-session";
import * as jsonlPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import type { JsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";
import { afterEach, describe, expect, it } from "vitest";
import * as nativeBridge from "../src/native.ts";
import { isNativeLoaded, nativeDecodeZstdFrames } from "../src/native.ts";
import RustSqlitePersistence, {
  SQLITE_COMPRESS_MIN_LENGTH,
  SQLITE_EVENT_CODEC_JSON,
  SQLITE_EVENT_CODEC_ZSTD,
  encodeSqliteRowWithRust,
  encodeSqliteRowsBatchWithRust,
  installFastJsonlPersistBatch,
  name as sqlitePluginName,
  type NativeEncodedSqliteRowLike,
  type SqliteStoredEnvelope,
} from "../src/persistence-sqlite.ts";

interface ZstdWriteExports {
  nativeCompressZstdFrameSync?: (
    bytes: Buffer,
    level?: number,
    checksum?: boolean,
  ) => Buffer | undefined;
  nativeCompressZstdFrameAsync?: (
    bytes: Buffer,
    level?: number,
    checksum?: boolean,
  ) => Promise<Buffer | undefined>;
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

const zstdWriteNative = nativeBridge as unknown as ZstdWriteExports;
const OUTER_DISABLE_RUST = process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;
const OUTER_DISABLE_SESSION = process.env.DSH_SESSION_OPTIMIZE_DISABLE_NATIVE;
const HAS_NATIVE_ZSTD_WRITE =
  isNativeLoaded() &&
  typeof zstdWriteNative.nativeCompressZstdFrameSync === "function" &&
  typeof zstdWriteNative.nativeCompressZstdFrameAsync === "function" &&
  typeof zstdWriteNative.nativeAppendZstdFrameAsync === "function" &&
  typeof zstdWriteNative.nativeEncodeSqlitePayloadsSync === "function";

const tempDirs: string[] = [];

function restoreEnv(): void {
  if (OUTER_DISABLE_RUST === undefined) delete process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE;
  else process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = OUTER_DISABLE_RUST;

  if (OUTER_DISABLE_SESSION === undefined) delete process.env.DSH_SESSION_OPTIMIZE_DISABLE_NATIVE;
  else process.env.DSH_SESSION_OPTIMIZE_DISABLE_NATIVE = OUTER_DISABLE_SESSION;
}

afterEach(async () => {
  restoreEnv();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Locate Zstandard frame byte ranges in a concatenated multi-frame buffer. */
function scanFrameRanges(buf: Buffer): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    expect(buf.readUInt32LE(offset)).toBe(0xfd2fb528);
    offset += 4;
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes;
    for (;;) {
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      offset += blockType === 0x01 ? 1 : blockSize;
      if (lastBlock) break;
    }
    if (checksum) offset += 4;
    ranges.push({ start, end: offset });
  }
  return ranges;
}

function makeHeader(id: string, cwd: string): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(id),
    createdAt: Date.now(),
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  };
}

function makeUserEvent(seq: number, text: string): SessionEvent {
  return {
    seq,
    type: "user/message",
    surfaceOp: "append",
    time: 1_700_000_000_000 + seq,
    data: {
      id: `msg-${seq}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "user" },
    },
  } as unknown as SessionEvent;
}

describe("Rust hot-write Zstd primitives & parity", () => {
  it("nativeCompressZstdFrameSync and Async match node:zlib zstdDecompressSync with checksum bit", async () => {
    if (!HAS_NATIVE_ZSTD_WRITE) return;

    const payload = Buffer.from(
      JSON.stringify({
        seq: 42,
        type: "assistant/message",
        text: "Rust thread-local CCtx frame compression parity ".repeat(64),
      }) + "\n",
      "utf8",
    );

    const syncFrame = zstdWriteNative.nativeCompressZstdFrameSync!(payload);
    expect(syncFrame).toBeDefined();
    expect(syncFrame!.readUInt32LE(0)).toBe(0xfd2fb528);
    // Bit 2 of Frame_Header_Descriptor is Content_Checksum_flag (default true).
    expect(syncFrame![4]! & 0x04).toBe(0x04);
    expect(zstdDecompressSync(syncFrame!).equals(payload)).toBe(true);

    // Flipping a bit in the trailing 4-byte checksum must fail node:zlib decompression.
    const corrupted = Buffer.from(syncFrame!);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
    expect(() => zstdDecompressSync(corrupted)).toThrow();

    // Explicit checksum = false clears the descriptor bit and still round-trips.
    const noCsumFrame = zstdWriteNative.nativeCompressZstdFrameSync!(payload, 1, false);
    expect(noCsumFrame).toBeDefined();
    expect(noCsumFrame![4]! & 0x04).toBe(0);
    expect(zstdDecompressSync(noCsumFrame!).equals(payload)).toBe(true);

    // Async path on Tokio blocking pool matches identically.
    const asyncFrame = await zstdWriteNative.nativeCompressZstdFrameAsync!(payload, 3, true);
    expect(asyncFrame).toBeDefined();
    expect(asyncFrame![4]! & 0x04).toBe(0x04);
    expect(zstdDecompressSync(asyncFrame!).equals(payload)).toBe(true);
  });

  it("nativeAppendZstdFrameAsync concatenates multi-frame logs readable by node:zlib and nativeDecodeZstdFrames, and rejects missing files", async () => {
    if (!HAS_NATIVE_ZSTD_WRITE) return;

    const dir = await mkdtemp(join(tmpdir(), "dsh-ropt-zstd-append-"));
    tempDirs.push(dir);

    const missingPath = join(dir, "does-not-exist.jsonl.zstd");
    await expect(
      zstdWriteNative.nativeAppendZstdFrameAsync!(missingPath, Buffer.from('{"seq":0}\n'), 3, true),
    ).rejects.toThrow();
    await expect(stat(missingPath)).rejects.toThrow();

    const logFile = join(dir, "session.v4.jsonl.zstd");
    const headerLine = '{"type":"session","version":4,"id":"s-append"}\n';
    const headerFrame = zstdCompressSync(Buffer.from(headerLine, "utf8"), {
      params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
    });
    await writeFile(logFile, headerFrame);

    const batch1 = '{"seq":0,"type":"user/message"}\n{"seq":1,"type":"assistant/message"}\n';
    const batch2 = '{"seq":2,"type":"turn/end"}\n';

    const len1 = await zstdWriteNative.nativeAppendZstdFrameAsync!(
      logFile,
      Buffer.from(batch1, "utf8"),
      3,
      true,
    );
    const len2 = await zstdWriteNative.nativeAppendZstdFrameAsync!(
      logFile,
      Buffer.from(batch2, "utf8"),
      3,
      true,
    );

    const raw = await readFile(logFile);
    expect(len1).toBeGreaterThan(headerFrame.length);
    expect(len2).toBe(raw.length);

    // 1. Whole concatenated stream decompresses cleanly via node:zlib.
    expect(zstdDecompressSync(raw).toString("utf8")).toBe(headerLine + batch1 + batch2);

    // 2. Individual frame ranges all carry checksums and decode cleanly via nativeDecodeZstdFrames.
    const ranges = scanFrameRanges(raw);
    expect(ranges).toHaveLength(3);
    for (const range of ranges) {
      expect(raw[range.start + 4]! & 0x04).toBe(0x04);
    }
    const decodedFrames = await nativeDecodeZstdFrames(raw, ranges);
    expect(decodedFrames).toBeDefined();
    expect(decodedFrames!.map((buf) => buf.toString("utf8"))).toEqual([headerLine, batch1, batch2]);
  });

  it("nativeEncodeSqlitePayloadsSync enforces min_length, incompressibility fallback, and checksummed Zstd frames", () => {
    if (!HAS_NATIVE_ZSTD_WRITE) return;

    const shortText = JSON.stringify({ content: "below threshold" });
    expect(shortText.length).toBeLessThan(SQLITE_COMPRESS_MIN_LENGTH);

    // High-entropy multi-width UTF-8 string (>=1024 bytes, flat histogram across ~200 byte values)
    // that Zstd cannot shrink smaller than UTF-8.
    let state = 0x9e3779b97f4a7c15n;
    const mask64 = (1n << 64n) - 1n;
    let noisy = "";
    while (Buffer.byteLength(noisy, "utf8") < 1100) {
      state = (state ^ ((state << 13n) & mask64)) & mask64;
      state = (state ^ (state >> 7n)) & mask64;
      state = (state ^ ((state << 17n) & mask64)) & mask64;
      const pick = Number(state & 0xffn);
      const hi = Number((state >> 8n) & 0xffffffffn);
      if (pick < 120) {
        const c = 0x20 + (pick % 93);
        noisy += String.fromCodePoint(c === 0x22 || c === 0x5c ? 0x7e : c);
      } else if (pick < 200) {
        noisy += String.fromCodePoint(0x0080 + (hi % (0x07ff - 0x0080)));
      } else if (pick < 240) {
        noisy += String.fromCodePoint(0x1000 + (hi % (0xcfff - 0x1000)));
      } else {
        noisy += String.fromCodePoint(0x10000 + (hi % (0x10ffff - 0x10000)));
      }
    }
    const incompressibleText = JSON.stringify({ blob: noisy });
    expect(Buffer.byteLength(incompressibleText, "utf8")).toBeGreaterThanOrEqual(
      SQLITE_COMPRESS_MIN_LENGTH,
    );

    const compressibleText = JSON.stringify({
      content: "compressible repeated payload line\n".repeat(120),
    });
    expect(compressibleText.length).toBeGreaterThanOrEqual(SQLITE_COMPRESS_MIN_LENGTH);

    const rows = zstdWriteNative.nativeEncodeSqlitePayloadsSync!(
      [shortText, incompressibleText, compressibleText],
      SQLITE_COMPRESS_MIN_LENGTH,
      3,
    );
    expect(rows).toBeDefined();
    expect(rows).toHaveLength(3);

    // Short payload stays codec 0
    expect(rows![0]!.codec).toBe(SQLITE_EVENT_CODEC_JSON);
    expect(rows![0]!.text).toBe(shortText);
    expect(rows![0]!.blob ?? null).toBeNull();

    // Incompressible payload stays codec 0
    expect(rows![1]!.codec).toBe(SQLITE_EVENT_CODEC_JSON);
    expect(rows![1]!.text).toBe(incompressibleText);
    expect(rows![1]!.blob ?? null).toBeNull();

    // Compressible payload >= 1024 becomes codec 1 with valid checksummed Zstd frame
    expect(rows![2]!.codec).toBe(SQLITE_EVENT_CODEC_ZSTD);
    expect(rows![2]!.text ?? null).toBeNull();
    const blob = rows![2]!.blob!;
    expect(Buffer.isBuffer(blob)).toBe(true);
    expect(blob.length).toBeLessThan(Buffer.byteLength(compressibleText, "utf8"));
    expect(blob[4]! & 0x04).toBe(0x04);
    expect(zstdDecompressSync(blob).toString("utf8")).toBe(compressibleText);
  });

  it("encodeSqliteRowWithRust and encodeSqliteRowsBatchWithRust match SQLite row encoding semantics", () => {
    const smallEvent: SqliteStoredEnvelope = {
      seq: 0,
      type: "user/message",
      time: 1000,
      data: { content: "hi" },
      ignorable: true,
      sourceEventSeqs: [0],
      surfaceOp: "append",
    };
    const largeEvent: SqliteStoredEnvelope = {
      seq: 1,
      type: "assistant/message",
      time: 2000,
      data: { content: "repeated assistant response segment ".repeat(80) },
      surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 },
    };

    const rowSmall = encodeSqliteRowWithRust(smallEvent, "zstd");
    expect(rowSmall).toEqual({
      seq: 0,
      type: "user/message",
      time: 1000,
      codec: SQLITE_EVENT_CODEC_JSON,
      data: JSON.stringify(smallEvent.data),
      surface_op: "append",
      source_seqs: "[0]",
      ignorable: 1,
    });

    const rowLargeZstd = encodeSqliteRowWithRust(largeEvent, "zstd");
    expect(rowLargeZstd.codec).toBe(SQLITE_EVENT_CODEC_ZSTD);
    expect(rowLargeZstd.data).toBeInstanceOf(Uint8Array);
    expect(zstdDecompressSync(rowLargeZstd.data as Uint8Array).toString("utf8")).toBe(
      JSON.stringify(largeEvent.data),
    );
    expect(rowLargeZstd.surface_op).toBe(JSON.stringify({ op: "replace", startSeq: 0, endSeq: 1 }));
    expect(rowLargeZstd.source_seqs).toBeNull();
    expect(rowLargeZstd.ignorable).toBeNull();

    const rowLargeNone = encodeSqliteRowWithRust(largeEvent, "none");
    expect(rowLargeNone.codec).toBe(SQLITE_EVENT_CODEC_JSON);
    expect(rowLargeNone.data).toBe(JSON.stringify(largeEvent.data));

    const batchRows = encodeSqliteRowsBatchWithRust([smallEvent, largeEvent], "zstd");
    expect(batchRows).toHaveLength(2);
    expect(batchRows[0]!.codec).toBe(SQLITE_EVENT_CODEC_JSON);
    expect(batchRows[1]!.codec).toBe(SQLITE_EVENT_CODEC_ZSTD);
    expect(zstdDecompressSync(batchRows[1]!.data as Uint8Array).toString("utf8")).toBe(
      JSON.stringify(largeEvent.data),
    );
  });
});

describe("RustSqlitePersistence & installFastJsonlPersistBatch integration", () => {
  it("RustSqlitePersistence supports full Cordis lifecycle (create/append/flush/open/list/stat)", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-sqlite-plugin-"));
    tempDirs.push(root);
    const workdir = join(root, "workspace");

    expect(sqlitePluginName).toBe("session-persistence-sqlite-rust");

    const ctx = new Context();
    const fork = ctx.plugin(RustSqlitePersistence, {
      root,
      compression: "zstd",
      listConcurrency: 2,
      recovery: "replace",
      coldAfterDays: 0,
    });
    await fork.await();

    try {
      const persistence = ctx.get("sessionPersistence") as RustSqlitePersistence;
      expect(persistence).toBeDefined();

      const header = makeHeader("sqlite-rust-sess-1", workdir);
      const writeHandle = await persistence.create(header);
      const ev0 = makeUserEvent(0, "short prompt");
      const ev1 = makeUserEvent(1, "long compressible payload ".repeat(120));
      await writeHandle.append([ev0, ev1]);
      await writeHandle.flush();
      await writeHandle.close();

      await persistence.flush();

      const snap = await persistence.stat(header.id);
      expect(snap).toBeDefined();
      expect(snap!.header.id).toBe(header.id);

      const listed = await persistence.list();
      expect(listed.map((entry) => entry.header.id)).toContain(header.id);

      const readHandle = await persistence.open(header.id, "read");
      const readResult = await readHandle.read();
      await readHandle.close();
      expect(readResult.events).toHaveLength(2);
      expect(readResult.events[0]!.seq).toBe(0);
      expect(readResult.events[1]!.seq).toBe(1);
    } finally {
      await fork.dispose();
    }
  });

  it("installFastJsonlPersistBatch accelerates live materialized appends on JsonlSessionPersistence", async () => {
    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-jsonl-fast-append-"));
    tempDirs.push(root);
    const workdir = join(root, "workspace");

    const ctx = new Context();
    const fork = ctx.plugin(jsonlPersistence, { root, compression: "zstd" });
    await fork.await();

    try {
      const inner = ctx.get("sessionPersistence") as JsonlSessionPersistence;
      const nativeAppends: Array<{ sessionId: string; eventCount: number; newFileSize: number }> =
        [];
      const restore = installFastJsonlPersistBatch(inner, {
        compression: "zstd",
        onNativeAppend: (info) => {
          nativeAppends.push({
            sessionId: info.sessionId,
            eventCount: info.eventCount,
            newFileSize: info.newFileSize,
          });
        },
      });

      const header = makeHeader("jsonl-fast-1", workdir);
      const handle = await inner.create(header);
      // Batch 1 materializes the file (must delegate to upstream materialize).
      await handle.append([makeUserEvent(0, "initial materializing event")]);
      await handle.flush();
      expect(nativeAppends).toHaveLength(0);

      // Batch 2 & 3 append to the materialized .jsonl.zstd file (hot fast path when native loaded).
      await handle.append([
        makeUserEvent(1, "second batch event A"),
        makeUserEvent(2, "second batch event B ".repeat(40)),
      ]);
      await handle.flush();

      await handle.append([makeUserEvent(3, "third batch event")]);
      await handle.flush();
      await handle.close();

      if (HAS_NATIVE_ZSTD_WRITE) {
        expect(nativeAppends).toHaveLength(2);
        expect(nativeAppends[0]!.sessionId).toBe(header.id);
        expect(nativeAppends[0]!.eventCount).toBe(2);
        expect(nativeAppends[1]!.eventCount).toBe(1);
        expect(nativeAppends[1]!.newFileSize).toBeGreaterThan(nativeAppends[0]!.newFileSize);
      }

      // Authoritative upstream reader must validate every frame and event cleanly.
      const readHandle = await inner.open(header.id, "read");
      const readRes = await readHandle.read();
      await readHandle.close();
      expect(readRes.events).toHaveLength(4);
      expect(readRes.events.map((e) => e.seq)).toEqual([0, 1, 2, 3]);

      restore();
    } finally {
      await fork.dispose();
    }
  });

  it("falls back cleanly under DSH_RUST_OPTIMIZE_DISABLE_NATIVE=1", async () => {
    process.env.DSH_RUST_OPTIMIZE_DISABLE_NATIVE = "1";
    expect(isNativeLoaded()).toBe(false);

    if (typeof zstdWriteNative.nativeCompressZstdFrameSync === "function") {
      expect(zstdWriteNative.nativeCompressZstdFrameSync(Buffer.from("hello"))).toBeUndefined();
    }
    if (typeof zstdWriteNative.nativeCompressZstdFrameAsync === "function") {
      await expect(
        zstdWriteNative.nativeCompressZstdFrameAsync(Buffer.from("hello")),
      ).resolves.toBeUndefined();
    }
    if (typeof zstdWriteNative.nativeAppendZstdFrameAsync === "function") {
      await expect(
        zstdWriteNative.nativeAppendZstdFrameAsync("/nonexistent.jsonl.zstd", Buffer.from("x")),
      ).resolves.toBeUndefined();
    }
    if (typeof zstdWriteNative.nativeEncodeSqlitePayloadsSync === "function") {
      expect(zstdWriteNative.nativeEncodeSqlitePayloadsSync(['{"a":1}'])).toBeUndefined();
    }

    // Pure-JS zlib fallback in encodeSqliteRowWithRust still compresses >= 1024 byte rows cleanly.
    const bigEvent: SqliteStoredEnvelope = {
      seq: 5,
      type: "assistant/message",
      time: 5000,
      data: { content: "fallback zlib compression check ".repeat(64) },
    };
    const row = encodeSqliteRowWithRust(bigEvent, "zstd");
    expect(row.codec).toBe(SQLITE_EVENT_CODEC_ZSTD);
    expect(zstdDecompressSync(row.data as Uint8Array).toString("utf8")).toBe(
      JSON.stringify(bigEvent.data),
    );

    // RustSqlitePersistence & installFastJsonlPersistBatch still work end-to-end with native disabled.
    const root = await mkdtemp(join(tmpdir(), "dsh-ropt-fallback-"));
    tempDirs.push(root);
    const workdir = join(root, "workspace");

    const ctx = new Context();
    const fork = ctx.plugin(RustSqlitePersistence, {
      root,
      compression: "zstd",
      coldAfterDays: 0,
    });
    await fork.await();
    try {
      const persistence = ctx.get("sessionPersistence") as RustSqlitePersistence;
      const header = makeHeader("fallback-sqlite-1", workdir);
      const handle = await persistence.create(header);
      await handle.append([makeUserEvent(0, "works without native ".repeat(80))]);
      await handle.flush();
      await handle.close();

      const reader = await persistence.open(header.id, "read");
      const { events } = await reader.read();
      await reader.close();
      expect(events).toHaveLength(1);
      expect(events[0]!.seq).toBe(0);
    } finally {
      await fork.dispose();
    }
  });
});
