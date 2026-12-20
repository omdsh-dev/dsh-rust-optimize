import type { Context } from "@deepseek-ai/cordis";
import type { SessionListValue, SessionSummary } from "@deepseek-ai/dsh-api-session-controller";
import { SessionId } from "@deepseek-ai/dsh-session";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIST_PROJECTION_KEYS,
  apply as applyHistory,
  omitInactiveSubagents,
  pruneSessionList,
  type Config,
} from "../src/history.ts";
import { AsyncForgeRevisitScheduler, SkillListCache } from "../src/cold-rpc-cache.ts";

function makeSummary(
  id: string,
  values?: Record<string, unknown>,
  extra?: Partial<SessionSummary>,
): SessionSummary {
  return {
    sessionId: SessionId(id),
    updatedAt: 1_700_000_000_000,
    running: false,
    blank: false,
    agentAvailable: false,
    cwd: `/repo/${id}`,
    ...extra,
    ...(values === undefined
      ? {}
      : {
          projections: {
            kind: "cached" as const,
            asOfSeq: 42,
            values: values as NonNullable<SessionSummary["projections"]>["values"],
          },
        }),
  };
}

function mountHistory(
  listResult: SessionListValue,
  config: Config = {},
  projectionsResult: unknown = {
    kind: "sequenced",
    asOfSeq: 99,
    values: {
      title: "Full session",
      goal: { goal: { id: "g1", objective: "Keep full goal" }, roundsStarted: 1 },
      plan: { status: "active", content: "Detailed plan" },
      "better-goal-history": [{ id: "g0" }],
    },
  },
) {
  const controller = {
    follow: async function* () {
      yield {
        type: "snapshot",
        header: { id: SessionId("s-full") },
        cursor: 99,
        records: [],
        hasMore: false,
        projections: {
          asOfSeq: 99,
          values: {
            title: "Full session",
            goal: { goal: { id: "g1", objective: "Keep full goal" }, roundsStarted: 1 },
            plan: { status: "active", content: "Detailed plan" },
            "better-goal-history": [{ id: "g0" }],
          },
        },
      };
    },
    page: async () => ({ cursor: -1, records: [], hasMore: false }),
    projections: async () => projectionsResult,
    list: async () => listResult,
  };
  const services: Record<string, unknown> = {
    sessionController: controller,
    sessionPersistence: {},
    sessionProjections: {},
    sessions: { get: () => undefined },
  };
  const cleanups: Array<() => void> = [];
  const ctx = {
    get(name: string) {
      return services[name];
    },
    sessionController: controller,
    sessions: services.sessions,
    inject(deps: string[], cb: (branch: Context) => void) {
      if (deps.every((d) => services[d] !== undefined)) cb(ctx as unknown as Context);
    },
    effect(run: () => () => void) {
      cleanups.push(run());
    },
    on() {
      return () => {};
    },
    logger: { debug() {}, warn() {} },
  };

  applyHistory(ctx as unknown as Context, { activation: "on-prompt", ...config });
  return {
    controller,
    dispose() {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

describe("lazy session/list projection pruning", () => {
  it("preserves all session/list projections by default without pruning", async () => {
    const source: SessionListValue = {
      items: [
        makeSummary("s-default", {
          title: "Unpruned default",
          plan: { markdown: "Full plan" },
          goal: { objective: "Full goal" },
          forgeChangeRequests: [{ id: "pr-1" }],
        }),
      ],
    };

    const mounted = mountHistory(source);
    try {
      const result = await (
        mounted.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);
      expect(result).toBe(source);
      expect(result.items[0]?.projections?.values).toEqual(source.items[0]?.projections?.values);
    } finally {
      mounted.dispose();
    }
  });

  it("prunes non-whitelisted keys when lazySessionList is enabled while preserving DSH core, sidebar, and kagari keys", async () => {
    const source: SessionListValue = {
      items: [
        makeSummary(
          "s-rich",
          {
            title: "Refactor pipeline",
            sessionListMetadata: { blank: false, lastPromptAt: 1_700_000_005_000 },
            subagentCatalog: [{ id: "child-1", mode: "internal", createdAt: 1 }],
            subagent: { mode: "internal", seq: 0 },
            agentPreset: "kagari",
            tokenUsage: {
              uncachedInputTokens: 1200,
              outputTokens: 340,
              cacheReadTokens: 8000,
              cacheWriteTokens: 500,
            },
            agentTeam: { enabled: true, tasks: [] },
            subagentTiming: { settledMs: 1200 },
            turnOutline: [{ turn: 1, seq: 2 }],
            // Heavy/non-list keys that must be pruned:
            goal: { goal: { id: "g1", objective: "Big goal" }, roundsStarted: 2 },
            "better-goal-history": [{ id: "g0", objective: "Old goal" }],
            plan: { status: "active", markdown: "x".repeat(4096) },
            todos: [{ id: "t1", content: "Do thing" }],
            inbox: [{ text: "queued" }],
            permissions: { currentValue: "default" },
            forgeChangeRequests: [{ id: "pr-1" }],
            workingDirectory: "/repo/s-rich",
          },
          { running: true, agentAvailable: true, updatedAt: 1_700_000_010_000 },
        ),
        makeSummary(
          "s-partial",
          {
            title: "Only title + heavy",
            plan: { markdown: "drop me" },
          },
          { updatedAt: 1_700_000_002_000 },
        ),
        makeSummary(
          "s-only-heavy",
          {
            goal: { objective: "Only goal" },
            plan: { markdown: "Only plan" },
          },
          { updatedAt: 1_700_000_001_000 },
        ),
        makeSummary("s-no-projections", undefined, { updatedAt: 1_700_000_000_500 }),
      ],
    };

    const mounted = mountHistory(source, { lazySessionList: true });
    try {
      const result = await (
        mounted.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);

      // Row count, order, and non-projection metadata stay identical.
      expect(result.items).toHaveLength(4);
      expect(result.items.map((item) => item.sessionId)).toEqual([
        SessionId("s-rich"),
        SessionId("s-partial"),
        SessionId("s-only-heavy"),
        SessionId("s-no-projections"),
      ]);
      expect(result.items[0]?.running).toBe(true);
      expect(result.items[0]?.agentAvailable).toBe(true);
      expect(result.items[0]?.updatedAt).toBe(1_700_000_010_000);
      expect(result.items[0]?.cwd).toBe("/repo/s-rich");

      // Default whitelist keys preserved; heavy keys removed.
      expect(result.items[0]?.projections?.kind).toBe("cached");
      expect(result.items[0]?.projections?.asOfSeq).toBe(42);
      expect(Object.keys(result.items[0]?.projections?.values ?? {}).sort()).toEqual(
        [...DEFAULT_LIST_PROJECTION_KEYS].sort(),
      );

      // Missing whitelisted keys are NEVER synthesized.
      expect(result.items[1]?.projections?.values).toEqual({ title: "Only title + heavy" });
      expect(Object.keys(result.items[1]?.projections?.values ?? {})).toEqual(["title"]);

      // Rows whose projections drop to zero keys omit `projections` completely.
      expect("projections" in (result.items[2] ?? {})).toBe(false);
      expect(result.items[2]?.projections).toBeUndefined();

      // Rows without projections pass through unchanged.
      expect(result.items[3]?.projections).toBeUndefined();

      // Source payload was never mutated in place.
      expect(Object.keys(source.items[0]?.projections?.values ?? {})).toContain("plan");
      expect(Object.keys(source.items[2]?.projections?.values ?? {})).toContain("goal");
    } finally {
      mounted.dispose();
    }
  });

  it("honors custom listProjectionKeys including an explicit empty whitelist", async () => {
    const source: SessionListValue = {
      items: [
        makeSummary("s-1", {
          title: "Hello",
          agentPreset: "kagari",
          goal: { objective: "Keep when explicitly whitelisted" },
        }),
      ],
    };

    const custom = mountHistory(source, {
      lazySessionList: true,
      listProjectionKeys: ["title", "goal"],
    });
    try {
      const result = await (
        custom.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);
      expect(result.items[0]?.projections?.values).toEqual({
        title: "Hello",
        goal: { objective: "Keep when explicitly whitelisted" },
      });
    } finally {
      custom.dispose();
    }

    const empty = mountHistory(source, { lazySessionList: true, listProjectionKeys: [] });
    try {
      const result = await (
        empty.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);
      expect(result.items[0]?.projections).toBeUndefined();
      expect("projections" in (result.items[0] ?? {})).toBe(false);
    } finally {
      empty.dispose();
    }
  });

  it("bypasses pruning completely when lazySessionList is false", async () => {
    const source: SessionListValue = {
      items: [
        makeSummary("s-bypass", {
          title: "Unpruned",
          plan: { markdown: "Full plan" },
          goal: { objective: "Full goal" },
          "better-goal-history": [{ id: "g0" }],
        }),
      ],
    };

    const mounted = mountHistory(source, { lazySessionList: false });
    try {
      const result = await (
        mounted.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);
      expect(result).toBe(source);
      expect(result.items[0]?.projections?.values).toEqual(source.items[0]?.projections?.values);
    } finally {
      mounted.dispose();
    }
  });

  it("never alters single-session follow or projections endpoints", async () => {
    const source: SessionListValue = {
      items: [
        makeSummary("s-full", {
          title: "Full session",
          goal: { goal: { id: "g1" } },
          plan: { status: "active" },
          "better-goal-history": [{ id: "g0" }],
        }),
      ],
    };

    const mounted = mountHistory(source, { lazySessionList: true });
    try {
      const listResult = await (
        mounted.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);
      expect(listResult.items[0]?.projections?.values).toEqual({ title: "Full session" });

      const projResult = await (
        mounted.controller.projections as (
          req: { sessionId: SessionId },
          signal: AbortSignal,
        ) => Promise<{ values: Record<string, unknown> }>
      )({ sessionId: SessionId("s-full") }, new AbortController().signal);
      expect(projResult.values).toHaveProperty("goal");
      expect(projResult.values).toHaveProperty("plan");
      expect(projResult.values).toHaveProperty("better-goal-history");

      const frames: Array<{ projections?: { values: Record<string, unknown> } }> = [];
      for await (const frame of (
        mounted.controller.follow as (
          req: {
            address: {
              kind: "subagent";
              parentSessionId: SessionId;
              childSessionId: SessionId;
              mode: "internal";
            };
          },
          signal: AbortSignal,
        ) => AsyncIterable<{ projections?: { values: Record<string, unknown> } }>
      )(
        {
          address: {
            kind: "subagent",
            parentSessionId: SessionId("p"),
            childSessionId: SessionId("s-full"),
            mode: "internal",
          },
        },
        new AbortController().signal,
      )) {
        frames.push(frame);
      }
      expect(frames[0]?.projections?.values).toHaveProperty("goal");
      expect(frames[0]?.projections?.values).toHaveProperty("plan");
      expect(frames[0]?.projections?.values).toHaveProperty("better-goal-history");
    } finally {
      mounted.dispose();
    }
  });

  it("returns the original result reference when every row already contains only whitelisted keys", () => {
    const clean: SessionListValue = {
      items: [
        makeSummary("s-clean", {
          title: "Clean",
          sessionListMetadata: { blank: false, lastPromptAt: 123 },
        }),
      ],
    };
    const pruned = pruneSessionList(clean, new Set(DEFAULT_LIST_PROJECTION_KEYS));
    expect(pruned).toBe(clean);
  });

  it("omits only settled subagent children whose parent is present when omitInactiveSubagents is enabled", async () => {
    const source: SessionListValue = {
      items: [
        makeSummary("root-1", { title: "Root" }),
        makeSummary(
          "fork-1",
          { title: "Ordinary fork" },
          {
            parentSessionId: SessionId("root-1"),
            origin: "user" as SessionSummary["origin"],
          },
        ),
        makeSummary(
          "sub-settled",
          { title: "Old subagent", subagent: { mode: "internal", seq: 0 } },
          { parentSessionId: SessionId("root-1"), origin: "subagent", running: false },
        ),
        makeSummary(
          "sub-running",
          { title: "Active subagent", subagent: { mode: "internal", seq: 0 } },
          { parentSessionId: SessionId("root-1"), origin: "subagent", running: true },
        ),
        makeSummary(
          "sub-orphan",
          { title: "Orphan subagent", subagent: { mode: "internal", seq: 0 } },
          { parentSessionId: SessionId("missing-parent"), origin: "subagent", running: false },
        ),
      ],
    };

    const filtered = omitInactiveSubagents(source);
    expect(filtered.items.map((item) => item.sessionId)).toEqual([
      SessionId("root-1"),
      SessionId("fork-1"),
      SessionId("sub-running"),
      SessionId("sub-orphan"),
    ]);

    const mounted = mountHistory(source, { omitInactiveSubagents: true });
    try {
      const result = await (
        mounted.controller.list as (
          req: Record<string, unknown>,
          signal: AbortSignal,
        ) => Promise<SessionListValue>
      )({}, new AbortController().signal);
      expect(result.items.map((item) => item.sessionId)).toEqual([
        SessionId("root-1"),
        SessionId("fork-1"),
        SessionId("sub-running"),
        SessionId("sub-orphan"),
      ]);
    } finally {
      mounted.dispose();
    }
  });

  it("caches skills/list with fresh hits and stale-while-revalidate refresh", async () => {
    const cache = new SkillListCache<{ skills: number }>(100, 500);
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return { skills: calls };
    };
    const ac = new AbortController();
    try {
      const r1 = await cache.getOrFetch("scope:/repo\0kagari", ac.signal, fetcher, 1000);
      const r2 = await cache.getOrFetch("scope:/repo\0kagari", ac.signal, fetcher, 1050);
      expect(r1).toEqual({ skills: 1 });
      expect(r2).toEqual({ skills: 1 });
      expect(calls).toBe(1);

      // Stale hit returns immediately with cached value and triggers background refresh.
      const r3 = await cache.getOrFetch("scope:/repo\0kagari", ac.signal, fetcher, 1200);
      expect(r3).toEqual({ skills: 1 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toBe(2);
    } finally {
      cache.dispose();
    }
  });

  it("offloads forgePanel/revisit asynchronously and deduplicates within cooldown", async () => {
    const scheduler = new AsyncForgeRevisitScheduler(30_000);
    let runs = 0;
    try {
      const started1 = scheduler.schedule(
        "s-1",
        async () => {
          runs += 1;
        },
        10_000,
      );
      const started2 = scheduler.schedule(
        "s-1",
        async () => {
          runs += 1;
        },
        15_000,
      );
      expect(started1).toBe(true);
      expect(started2).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(runs).toBe(1);
    } finally {
      scheduler.dispose();
    }
  });

  it("returns a valid { ok: true, value: undefined } gateway envelope for offloaded forgePanel/revisit", async () => {
    const disposers: (() => void)[] = [];
    const bgCalls: Array<{ endpoint: string; payload: unknown }> = [];
    const gateway = {
      async invokeRpc(endpoint: string, payload: unknown) {
        bgCalls.push({ endpoint, payload });
        return { ok: true, value: undefined };
      },
    };
    const services: Record<string, unknown> = {
      typertGateway: gateway,
      sessionPersistence: {},
      sessions: { get: () => undefined },
    };
    const branch = {
      get: (key: string) => services[key],
      sessions: services.sessions,
      on: () => () => {},
      effect(fn: () => () => void) {
        const dispose = fn();
        disposers.push(dispose);
        return dispose;
      },
    };
    const fakeCtx = {
      inject(deps: readonly string[], callback: (b: unknown) => void) {
        if (deps.includes("typertGateway")) callback(branch);
      },
    } as unknown as Context;

    applyHistory(fakeCtx, { forgeRevisitCooldownMs: 30_000 });
    try {
      const payload = { args: { sessionId: "session-e7c3a5cf" } };
      const peer = { disposed: false, principal: { kind: "owner" } };
      const signal = new AbortController().signal;

      const first = await (
        gateway.invokeRpc as (
          endpoint: string,
          payload: unknown,
          signal: AbortSignal,
          peer: unknown,
        ) => Promise<unknown>
      )("forgePanel/revisit", payload, signal, peer);
      expect(first).toEqual({ ok: true, value: undefined });

      const second = await (
        gateway.invokeRpc as (
          endpoint: string,
          payload: unknown,
          signal: AbortSignal,
          peer: unknown,
        ) => Promise<unknown>
      )("forgePanel/revisit", payload, signal, peer);
      expect(second).toEqual({ ok: true, value: undefined });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bgCalls).toHaveLength(1);
      expect(bgCalls[0]).toEqual({ endpoint: "forgePanel/revisit", payload });
    } finally {
      for (const dispose of disposers) dispose();
    }
  });
});
