import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MIN = 60_000;
const START = Date.UTC(2027, 0, 2, 0, 10);

const state = vi.hoisted(() => ({
  created: null as Record<string, unknown> | null,
  cancelled: [] as string[],
  apiKey: "",
  jobAt: (() => ({})) as (elapsedMs: number) => Record<string, unknown>,
}));

vi.mock("@/server/settings", () => ({
  getSetting: async (key: string) => (key === "agents" ? { enabled: true, jobTimeoutMinutes: 30, pollSeconds: 5 } : { openaiApiKey: state.apiKey }),
}));
vi.mock("@/server/db/client", () => ({
  db: {
    select: (fields?: unknown) => {
      const rows = () => (fields ? [{ n: 1, workspaceId: "ws_1" }] : [{ id: "ajb_1", ...state.jobAt(Date.now() - START) }]);
      const query = { from: () => query, where: () => query, limit: async () => rows(), then: (ok: (v: unknown) => unknown) => ok(rows()) };
      return query;
    },
  },
}));
vi.mock("./jobs", async (orig) => ({
  ...(await orig<typeof import("./jobs")>()),
  createAgentJob: async (input: Record<string, unknown>) => {
    state.created = input;
    return { id: "ajb_1" };
  },
  requestJobCancel: async (_id: string, _actor: unknown, reason: string) => void state.cancelled.push(reason),
}));
vi.mock("./notify", () => ({
  signal: async () => {},
  waitForSignal: (_match: unknown, ms: number) => new Promise((r) => setTimeout(r, ms)),
}));

import { dispatchAgentLlm } from "./dispatch";

const at = (ms: number) => new Date(START + ms);

/** A job that is picked up after `pickup` and ends with `status` after running for `run`. */
function job(pickup: number, run: number, status = "succeeded") {
  return (elapsed: number) => {
    const expiresAt = state.created?.expiresAt;
    if (elapsed < pickup) return { status: "queued", assignedAt: null, expiresAt };
    const assignedAt = at(pickup);
    return elapsed < pickup + run ? { status: "running", assignedAt, expiresAt } : { status, assignedAt, expiresAt, resultText: "answer", runtimeUsed: "codex" };
  };
}

async function dispatch(queueWaitMs?: number) {
  const done = dispatchAgentLlm({ purpose: "ai_tracking_answer", prompt: "q", webSearch: true, runtime: "codex", workspaceId: "ws_1", timeoutMs: 5 * MIN, queueWaitMs });
  await vi.advanceTimersByTimeAsync(30 * MIN);
  return done;
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  state.created = null;
  state.cancelled = [];
  state.apiKey = "";
});
afterEach(() => vi.useRealTimers());

describe("dispatchAgentLlm timeout", () => {
  it("background work: the wait for a slot does not count against the timeout", async () => {
    state.jobAt = job(3 * MIN, 4 * MIN);
    expect((await dispatch(15 * MIN))?.text).toBe("answer");
    expect(state.created?.timeoutMs).toBe(5 * MIN);
    expect(state.cancelled).toEqual([]);
  });

  it("background work: waits for the slot even when an API key is set", async () => {
    state.apiKey = "sk-test";
    state.jobAt = job(3 * MIN, 1 * MIN);
    expect((await dispatch(15 * MIN))?.text).toBe("answer");
  });

  it("interactive work: the timeout covers the wait and the run", async () => {
    state.jobAt = job(3 * MIN, 4 * MIN);
    expect(await dispatch()).toBeNull();
    expect(state.cancelled).toEqual(["The caller stopped waiting (timeout)"]);
  });

  it("background work: gives up when no slot gets free in time", async () => {
    state.jobAt = job(16 * MIN, 1 * MIN);
    expect(await dispatch(15 * MIN)).toBeNull();
    expect(state.cancelled).toHaveLength(1);
  });

  it("background work: stops a run that exceeds the timeout", async () => {
    state.jobAt = job(3 * MIN, 9 * MIN);
    expect(await dispatch(15 * MIN)).toBeNull();
    expect(state.cancelled).toEqual(["The caller stopped waiting (timeout)"]);
  });

  it("a timeout reported by the agent counts as no answer", async () => {
    state.jobAt = job(3 * MIN, 5 * MIN, "timeout");
    expect(await dispatch(15 * MIN)).toBeNull();
    expect(state.cancelled).toEqual([]);
  });
});
