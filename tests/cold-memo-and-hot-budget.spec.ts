import { describe, expect, it } from "vitest";
import {
  BoundedColdLogMemo,
  estimateEventsV8Bytes,
  installBoundedColdLogMemo,
} from "../src/cold-memo.ts";

function makeFakeLog(eventCount: number, payloadChars = 64) {
  const payload = "x".repeat(payloadChars);
  const events = Array.from({ length: eventCount }, (_, i) => ({
    seq: i,
    type: "assistant/message",
    time: 1_700_000_000_000 + i,
    data: { text: payload },
  }));
  return { status: "current", events, revision: `rev-${eventCount}` };
}

describe("P0: BoundedColdLogMemo", () => {
  it("keeps small cold logs up to maxV8Entries and expires them after ttlMs", () => {
    let now = 10_000;
    const memo = new BoundedColdLogMemo<string, ReturnType<typeof makeFakeLog>>({
      maxV8Bytes: 2 * 1024 * 1024,
      maxV8Events: 1000,
      maxV8Entries: 2,
      ttlMs: 5_000,
      largeHandoffTtlMs: 1_000,
      now: () => now,
      onTrim: () => {},
    });

    const a = makeFakeLog(10);
    const b = makeFakeLog(10);
    const c = makeFakeLog(10);

    memo.set("s-a", a);
    memo.set("s-b", b);
    expect(memo.size).toBe(2);
    expect(memo.get("s-a")).toBe(a);
    expect(memo.get("s-b")).toBe(b);

    // Adding a 3rd ordinary entry evicts the oldest ordinary entry.
    memo.set("s-c", c);
    expect(memo.size).toBe(2);
    expect(memo.get("s-a")).toBeUndefined();
    expect(memo.get("s-c")).toBe(c);

    // Advancing clock past ttlMs expires remaining entries lazily on get().
    now += 5_001;
    expect(memo.get("s-b")).toBeUndefined();
    expect(memo.get("s-c")).toBeUndefined();
    expect(memo.stats().expired).toBe(2);
    memo.dispose();
  });

  it("never stacks 2 oversized logs in V8 and evicts the single large handoff after largeHandoffTtlMs", () => {
    let now = 100_000;
    let trims = 0;
    const memo = new BoundedColdLogMemo<string, ReturnType<typeof makeFakeLog>>({
      maxV8Bytes: 256 * 1024,
      maxV8Events: 500,
      maxV8Entries: 2,
      ttlMs: 30_000,
      largeHandoffTtlMs: 2_000,
      now: () => now,
      onTrim: () => {
        trims += 1;
      },
    });

    const small = makeFakeLog(20);
    const huge1 = makeFakeLog(600, 1024);
    const huge2 = makeFakeLog(600, 1024);

    memo.set("small", small);
    memo.set("huge-1", huge1);
    expect(memo.get("huge-1")).toBe(huge1);
    expect(memo.stats().largeEntries).toBe(1);

    // Storing a second oversized log evicts huge-1 immediately (never 2x 227 MiB!).
    memo.set("huge-2", huge2);
    expect(memo.get("huge-1")).toBeUndefined();
    expect(memo.get("huge-2")).toBe(huge2);
    expect(memo.get("small")).toBe(small);
    expect(memo.stats().largeEntries).toBe(1);
    expect(memo.stats().evictedLarge).toBe(1);

    // After short handoff TTL, huge-2 expires and triggers allocator trim; small stays alive.
    now += 2_001;
    expect(memo.get("huge-2")).toBeUndefined();
    expect(memo.get("small")).toBe(small);
    expect(memo.stats().largeEntries).toBe(0);
    expect(trims).toBe(1);
    memo.dispose();
  });

  it("rejects oversized logs immediately when largeHandoffTtlMs is 0", () => {
    let trims = 0;
    const memo = new BoundedColdLogMemo<string, ReturnType<typeof makeFakeLog>>({
      maxV8Bytes: 100 * 1024,
      maxV8Events: 100,
      largeHandoffTtlMs: 0,
      onTrim: () => {
        trims += 1;
      },
    });

    memo.set("huge", makeFakeLog(200, 512));
    expect(memo.size).toBe(0);
    expect(memo.get("huge")).toBeUndefined();
    expect(memo.stats().rejectedLarge).toBe(1);
    expect(trims).toBe(1);
    memo.dispose();
  });

  it("installs onto a JsonlSessionPersistence-like target and restores cleanly on dispose", () => {
    const orig = new Map<string, ReturnType<typeof makeFakeLog>>();
    orig.set("s-1", makeFakeLog(5));
    const inner = { coldLogMemo: orig };

    const { memo, dispose } = installBoundedColdLogMemo<string, ReturnType<typeof makeFakeLog>>(
      inner,
      { maxV8Events: 50, largeHandoffTtlMs: 0, onTrim: () => {} },
    );

    expect(inner.coldLogMemo).toBe(memo);
    expect(inner.coldLogMemo instanceof Map).toBe(true);
    expect(inner.coldLogMemo.get("s-1")?.events).toHaveLength(5);

    inner.coldLogMemo.set("s-huge", makeFakeLog(120, 512));
    expect(inner.coldLogMemo.has("s-huge")).toBe(false);

    dispose();
    expect(inner.coldLogMemo).toBe(orig);
    expect(memo.size).toBe(0);
  });

  it("estimates V8 bytes proportionally to event count and payload size", () => {
    const smallEst = estimateEventsV8Bytes(makeFakeLog(10, 32).events);
    const largeEst = estimateEventsV8Bytes(makeFakeLog(500, 2048).events);
    expect(smallEst).toBeGreaterThan(0);
    expect(largeEst).toBeGreaterThan(2 * 1024 * 1024);
  });
});
