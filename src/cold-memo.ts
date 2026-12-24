/**
 * Byte-bounded, TTL-evicted replacement for upstream `JsonlSessionPersistence.coldLogMemo`.
 *
 * Upstream keeps `COLD_LOG_MEMO_MAX_ENTRIES = 2` parsed `StoredLog` entries with no
 * byte ceiling and no expiry so an immediate cold-read handoff (`observe` -> `resume`)
 * parses an artifact once. On large 50k+ event sessions, two retained entries pin
 * 400-500+ MiB of parsed `SessionEvent[]` objects permanently in V8 old-space.
 *
 * `BoundedColdLogMemo` preserves the exact `Map<K, V>` contract and fast handoff
 * semantics while bounding retention by estimated V8 bytes, event count, and TTL,
 * and triggering a throttled native allocator trim after large entries expire.
 *
 * @module dsh-rust-optimize/cold-memo
 */
import { nativeTrimAllocator } from "./native.ts";

/** Default maximum estimated V8 heap bytes per ordinary memoized cold log (2 MiB). */
export const DEFAULT_COLD_MEMO_MAX_V8_BYTES = 2 * 1024 * 1024;

/** Default maximum event count per ordinary memoized cold log. */
export const DEFAULT_COLD_MEMO_MAX_V8_EVENTS = 1_000;

/** Default maximum ordinary entries kept concurrently in V8. */
export const DEFAULT_COLD_MEMO_MAX_V8_ENTRIES = 2;

/** Default TTL for ordinary cold log entries (30 seconds). */
export const DEFAULT_COLD_MEMO_TTL_MS = 30_000;

/** Default short handoff TTL for oversized cold logs (5 seconds, max 1 entry). */
export const DEFAULT_COLD_MEMO_LARGE_HANDOFF_TTL_MS = 5_000;

const TRIM_COOLDOWN_MS = 5_000;

/** Configuration for {@link BoundedColdLogMemo}. */
export interface BoundedColdLogMemoOptions {
  /** Maximum estimated V8 bytes for an ordinary cached log. */
  readonly maxV8Bytes?: number;
  /** Maximum event count for an ordinary cached log. */
  readonly maxV8Events?: number;
  /** Maximum concurrent ordinary entries kept in V8. */
  readonly maxV8Entries?: number;
  /** Idle TTL in ms for ordinary entries (`0` disables TTL). */
  readonly ttlMs?: number;
  /** Short handoff TTL in ms for oversized logs (`0` rejects oversized logs immediately). */
  readonly largeHandoffTtlMs?: number;
  /** Optional clock override for deterministic unit tests. */
  readonly now?: () => number;
  /** Optional trim callback override for deterministic unit tests. */
  readonly onTrim?: () => void;
}

/** Diagnostic counters exposed by {@link BoundedColdLogMemo.stats}. */
export interface ColdLogMemoStats {
  readonly entries: number;
  readonly largeEntries: number;
  readonly estimatedV8Bytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly expired: number;
  readonly rejectedLarge: number;
  readonly evictedLarge: number;
}

interface StoredLogLike {
  readonly events?: readonly unknown[];
  readonly recoveredTail?: readonly unknown[];
}

interface MemoEntryMeta {
  readonly estimatedBytes: number;
  readonly isLarge: boolean;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Estimate the V8 heap footprint (in bytes) of a parsed `SessionEvent[]` array
 * in O(1) time by sampling up to 32 evenly spaced events.
 *
 * V8 object overhead (hidden classes, property arrays, 2-byte strings, heap numbers)
 * typically expands compact JSON text by ~2.5x plus ~128 bytes per event envelope.
 *
 * @param events - parsed event array.
 * @returns conservative V8 heap byte estimate.
 */
export function estimateEventsV8Bytes(events: readonly unknown[] | undefined): number {
  if (!Array.isArray(events) || events.length === 0) return 0;
  const len = events.length;
  const sampleCount = Math.min(len, 32);
  let sampleJsonBytes = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const idx = sampleCount === len ? i : Math.floor((i * (len - 1)) / (sampleCount - 1));
    try {
      const text = JSON.stringify(events[idx]);
      sampleJsonBytes += text === undefined ? 64 : text.length;
    } catch {
      sampleJsonBytes += 512;
    }
  }
  const avgJsonBytes = sampleJsonBytes / sampleCount;
  return Math.round(len * (avgJsonBytes * 2.5 + 128));
}

/**
 * Drop-in `Map` replacement for `JsonlSessionPersistence.coldLogMemo`.
 */
export class BoundedColdLogMemo<K, V> extends Map<K, V> {
  private readonly maxV8Bytes: number;
  private readonly maxV8Events: number;
  private readonly maxV8Entries: number;
  private readonly ttlMs: number;
  private readonly largeHandoffTtlMs: number;
  private readonly nowFn: () => number;
  private readonly trimFn: () => void;
  private readonly meta = new Map<K, MemoEntryMeta>();
  private lastTrimAt = 0;

  private hitCount = 0;
  private missCount = 0;
  private expiredCount = 0;
  private rejectedLargeCount = 0;
  private evictedLargeCount = 0;

  constructor(options: BoundedColdLogMemoOptions = {}) {
    super();
    this.maxV8Bytes = options.maxV8Bytes ?? DEFAULT_COLD_MEMO_MAX_V8_BYTES;
    this.maxV8Events = options.maxV8Events ?? DEFAULT_COLD_MEMO_MAX_V8_EVENTS;
    this.maxV8Entries = options.maxV8Entries ?? DEFAULT_COLD_MEMO_MAX_V8_ENTRIES;
    this.ttlMs = options.ttlMs ?? DEFAULT_COLD_MEMO_TTL_MS;
    this.largeHandoffTtlMs =
      options.largeHandoffTtlMs ?? DEFAULT_COLD_MEMO_LARGE_HANDOFF_TTL_MS;
    this.nowFn = options.now ?? Date.now;
    this.trimFn = options.onTrim ?? nativeTrimAllocator;
  }

  override get(key: K): V | undefined {
    const entryMeta = this.meta.get(key);
    if (entryMeta !== undefined && entryMeta.expiresAt > 0 && this.nowFn() >= entryMeta.expiresAt) {
      this.expireKey(key, entryMeta);
      this.missCount += 1;
      return undefined;
    }
    const val = super.get(key);
    if (val === undefined) {
      this.missCount += 1;
    } else {
      this.hitCount += 1;
    }
    return val;
  }

  override set(key: K, value: V): this {
    this.deleteEntry(key);

    const log = value as StoredLogLike | undefined;
    const eventCount = Array.isArray(log?.events) ? log.events.length : 0;
    const estimatedBytes =
      estimateEventsV8Bytes(log?.events) + estimateEventsV8Bytes(log?.recoveredTail);
    const isLarge = eventCount > this.maxV8Events || estimatedBytes > this.maxV8Bytes;

    if (isLarge) {
      if (this.largeHandoffTtlMs <= 0) {
        this.rejectedLargeCount += 1;
        this.scheduleTrim();
        return this;
      }
      // Keep at most ONE large handoff entry so rapid scans of multiple huge logs
      // never stack 2x 227 MiB in V8 simultaneously.
      for (const [existingKey, existingMeta] of this.meta) {
        if (existingMeta.isLarge) {
          this.deleteEntry(existingKey);
          this.evictedLargeCount += 1;
        }
      }
    }

    const ttl = isLarge ? this.largeHandoffTtlMs : this.ttlMs;
    const expiresAt = ttl > 0 ? this.nowFn() + ttl : 0;
    const entryMeta: MemoEntryMeta = { estimatedBytes, isLarge, expiresAt };
    if (ttl > 0) {
      const timer = setTimeout(() => {
        if (this.meta.get(key) === entryMeta) {
          this.expireKey(key, entryMeta);
        }
      }, ttl);
      timer.unref?.();
      entryMeta.timer = timer;
    }

    super.set(key, value);
    this.meta.set(key, entryMeta);

    // Enforce ordinary capacity separately from the single transient large handoff slot.
    let ordinaryCount = 0;
    for (const m of this.meta.values()) {
      if (!m.isLarge) ordinaryCount += 1;
    }
    if (ordinaryCount > this.maxV8Entries) {
      for (const [oldestKey, oldestMeta] of this.meta) {
        if (oldestKey === key || oldestMeta.isLarge) continue;
        this.deleteEntry(oldestKey);
        ordinaryCount -= 1;
        if (ordinaryCount <= this.maxV8Entries) break;
      }
    }

    return this;
  }

  override delete(key: K): boolean {
    return this.deleteEntry(key);
  }

  override clear(): void {
    let hadLarge = false;
    for (const entryMeta of this.meta.values()) {
      if (entryMeta.timer !== undefined) clearTimeout(entryMeta.timer);
      if (entryMeta.isLarge) hadLarge = true;
    }
    this.meta.clear();
    super.clear();
    if (hadLarge) this.scheduleTrim();
  }

  /** Clear all entries and cancel pending expiry timers. */
  dispose(): void {
    this.clear();
  }

  /** Diagnostic snapshot of current retention and eviction counters. */
  stats(): ColdLogMemoStats {
    let estimatedV8Bytes = 0;
    let largeEntries = 0;
    for (const m of this.meta.values()) {
      estimatedV8Bytes += m.estimatedBytes;
      if (m.isLarge) largeEntries += 1;
    }
    return {
      entries: this.size,
      largeEntries,
      estimatedV8Bytes,
      hits: this.hitCount,
      misses: this.missCount,
      expired: this.expiredCount,
      rejectedLarge: this.rejectedLargeCount,
      evictedLarge: this.evictedLargeCount,
    };
  }

  private deleteEntry(key: K): boolean {
    const entryMeta = this.meta.get(key);
    if (entryMeta !== undefined) {
      if (entryMeta.timer !== undefined) clearTimeout(entryMeta.timer);
      this.meta.delete(key);
    }
    return super.delete(key);
  }

  private expireKey(key: K, entryMeta: MemoEntryMeta): void {
    this.deleteEntry(key);
    this.expiredCount += 1;
    if (entryMeta.isLarge) {
      this.evictedLargeCount += 1;
      this.scheduleTrim();
    }
  }

  private scheduleTrim(): void {
    const now = this.nowFn();
    if (now - this.lastTrimAt < TRIM_COOLDOWN_MS) return;
    this.lastTrimAt = now;
    try {
      this.trimFn();
    } catch {
      // Best-effort allocator trim.
    }
  }
}

/**
 * Install a {@link BoundedColdLogMemo} onto an upstream `JsonlSessionPersistence`
 * instance, migrating any existing entries and returning a disposer that cancels
 * all timers and restores the original `Map`.
 */
export function installBoundedColdLogMemo<K = string, V = unknown>(
  inner: object,
  options?: BoundedColdLogMemoOptions,
): { memo: BoundedColdLogMemo<K, V>; dispose: () => void } {
  const target = inner as { coldLogMemo?: Map<K, V> };
  const original = target.coldLogMemo;
  const memo = new BoundedColdLogMemo<K, V>(options);
  if (original instanceof Map) {
    for (const [k, v] of original) {
      memo.set(k, v);
    }
    original.clear();
  }
  target.coldLogMemo = memo;
  return {
    memo,
    dispose: () => {
      memo.dispose();
      if (target.coldLogMemo === memo) {
        target.coldLogMemo = original ?? new Map<K, V>();
      }
    },
  };
}
