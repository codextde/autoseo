import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { agents, workspaces } from "@/server/db/schema";
import { updateSetting } from "@/server/settings";
import { EngineUnavailableError } from "@/server/ai/engines/types";
import { limitResetAt } from "../../../../agent/agent.mjs";
import { agentWaitUntil, isAgentMissingError, limitWaitUntil, nextAgentCheck } from "./agent-wait";

const at = (iso: string) => new Date(iso);
const MIN = 60_000;

describe("nextAgentCheck", () => {
  const queued = at("2026-12-13T00:07:00Z");

  it("checks again after a minute right after the job was queued", () => {
    expect(nextAgentCheck(queued, at("2026-12-13T00:07:01Z"))?.getTime()).toBe(at("2026-12-13T00:08:01Z").getTime());
  });

  it("grows the delay with the time waited, up to 15 minutes", () => {
    expect(nextAgentCheck(queued, at("2026-12-13T00:27:00Z"))?.getTime()).toBe(at("2026-12-13T00:32:00Z").getTime());
    expect(nextAgentCheck(queued, at("2026-12-13T03:07:00Z"))?.getTime()).toBe(at("2026-12-13T03:22:00Z").getTime());
  });

  it("stops after 6 hours and never schedules past that", () => {
    expect(nextAgentCheck(queued, at("2026-12-13T06:00:00Z"))?.getTime()).toBe(at("2026-12-13T06:07:00Z").getTime());
    expect(nextAgentCheck(queued, at("2026-12-13T06:07:00Z"))).toBeNull();
  });

  it("stops before the UTC day ends so the answer lands on the day it was queued", () => {
    const late = at("2026-12-13T22:00:00Z");
    expect(nextAgentCheck(late, at("2026-12-13T23:40:00Z"))?.getTime()).toBe(at("2026-12-13T23:45:00Z").getTime());
    expect(nextAgentCheck(late, at("2026-12-13T23:45:00Z"))).toBeNull();
    expect(nextAgentCheck(at("2026-12-13T23:50:00Z"), at("2026-12-13T23:50:01Z"))).toBeNull();
  });
});

describe("nextAgentCheck for weekly projects", () => {
  it("still waits when the agent is offline right after a usage limit reset days later", () => {
    const queued = at("2026-12-25T00:07:00Z");
    expect(nextAgentCheck(queued, at("2026-12-27T00:09:00Z"), "weekly")).toEqual(at("2026-12-27T01:09:00Z"));
    expect(nextAgentCheck(queued, at("2026-12-28T00:07:00Z"), "weekly")).toBeNull();
    expect(nextAgentCheck(queued, at("2026-12-27T00:09:00Z"), "daily")).toBeNull();
  });
});

describe("isAgentMissingError", () => {
  it("matches the errors of a missing agent only", () => {
    expect(isAgentMissingError(new EngineUnavailableError("ChatGPT: Needs an online local agent running Codex.", "not_configured"))).toBe(true);
    expect(isAgentMissingError(new EngineUnavailableError("No local Codex agent answered (none online or it timed out).", "agent_offline"))).toBe(true);
    expect(isAgentMissingError(new EngineUnavailableError("Grok is disabled.", "disabled"))).toBe(false);
    expect(isAgentMissingError(new EngineUnavailableError("Empty prompt.", "no_answer"))).toBe(false);
    expect(isAgentMissingError(new Error("fetch failed"))).toBe(false);
  });
});

const LIMIT = "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at";

describe("limitResetAt", () => {
  const now = new Date(2026, 11, 25, 14, 0);

  it("reads the reset time in the machine's time zone", () => {
    expect(limitResetAt(`${LIMIT} Dec 27th, 2026 1:07 AM.`, now)).toEqual(new Date(2026, 11, 27, 1, 7));
    expect(limitResetAt(`${LIMIT} 3:05 PM.`, now)).toEqual(new Date(2026, 11, 25, 15, 5));
    expect(limitResetAt(`${LIMIT} 1:05 AM.`, now)).toEqual(new Date(2026, 11, 26, 1, 5));
  });

  it("knows no time for other errors", () => {
    expect(limitResetAt("You've hit your usage limit.", now)).toBeNull();
    expect(limitResetAt("Server busy, try again at 3:05 PM.", now)).toBeNull();
  });
});

describe("limitWaitUntil", () => {
  const queuedAt = at("2026-12-25T00:07:00Z");
  const now = at("2026-12-25T09:00:00Z");
  const err = (reset: string) => new Error(`Local agent failed: ${LIMIT} x. [resets ${reset}]`);

  it("lets weekly and monthly answers wait for a reset within 3 days", () => {
    for (const frequency of ["weekly", "monthly"]) {
      expect(limitWaitUntil(err("2026-12-27T00:07:00.000Z"), { queuedAt, frequency, now })).toEqual(at("2026-12-27T00:09:00Z"));
      expect(limitWaitUntil(err("2026-12-28T00:07:00.000Z"), { queuedAt, frequency, now })).toBeNull();
    }
  });

  it("lets daily answers wait only until their UTC day ends", () => {
    expect(limitWaitUntil(err("2026-12-25T12:00:00.000Z"), { queuedAt, frequency: "daily", now })).toEqual(at("2026-12-25T12:02:00Z"));
    expect(limitWaitUntil(err("2026-12-27T00:07:00.000Z"), { queuedAt, frequency: "daily", now })).toBeNull();
  });

  it("does not hammer a limit that is still on after its reset time", () => {
    expect(limitWaitUntil(err("2026-12-25T08:59:00.000Z"), { queuedAt, frequency: "daily", now })).toEqual(at("2026-12-25T09:15:00Z"));
  });

  it("fails at once without a reset time", () => {
    expect(limitWaitUntil(new Error("Local agent failed: usage limit"), { queuedAt, frequency: "weekly", now })).toBeNull();
    expect(limitWaitUntil(new Error("boom"), { queuedAt, frequency: "weekly", now })).toBeNull();
  });
});

describe("agentWaitUntil", () => {
  const tag = `aw${Date.now().toString(36)}`;
  let workspaceId = "";
  let agentId = "";
  const missing = new EngineUnavailableError("ChatGPT: Needs an online local agent running Codex.", "not_configured");

  beforeAll(async () => {
    await updateSetting("agents", { enabled: true });
    const [ws] = await db.insert(workspaces).values({ name: tag, slug: tag }).returning();
    workspaceId = ws!.id;
    const [agent] = await db
      .insert(agents)
      .values({ workspaceId, name: `${tag} agent`, tokenHash: tag, tokenPrefix: tag, codexVersion: "1", firstCheckinAt: new Date() })
      .returning();
    agentId = agent!.id;
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  });

  const seen = (ms: number) => db.update(agents).set({ lastSeenAt: new Date(Date.now() - ms) }).where(eq(agents.id, agentId));

  it("waits while the workspace's agent is offline but was seen recently", async () => {
    await seen(20 * MIN);
    const until = await agentWaitUntil(missing, { workspaceId, queuedAt: new Date(Date.now() - 20 * MIN) });
    expect(until).not.toBeNull();
    expect(until!.getTime()).toBeGreaterThan(Date.now());
  });

  it("fails at once when an agent is online (the error is real)", async () => {
    await seen(0);
    expect(await agentWaitUntil(missing, { workspaceId, queuedAt: new Date() })).toBeNull();
  });

  it("fails at once when no agent of the workspace was seen for a day", async () => {
    await seen(25 * 3600_000);
    expect(await agentWaitUntil(missing, { workspaceId, queuedAt: new Date() })).toBeNull();
  });

  it("fails at once for other errors and after the wait window", async () => {
    await seen(20 * MIN);
    expect(await agentWaitUntil(new Error("boom"), { workspaceId, queuedAt: new Date() })).toBeNull();
    expect(await agentWaitUntil(missing, { workspaceId, queuedAt: new Date(Date.now() - 7 * 3600_000) })).toBeNull();
  });
});
