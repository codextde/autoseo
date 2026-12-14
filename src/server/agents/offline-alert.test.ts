import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { agentEvents, agents, jobs, users, workspaces } from "@/server/db/schema";
import { updateSetting } from "@/server/settings";

const sent: { to: string; subject: string }[] = [];
vi.mock("@/server/email", () => ({
  appUrl: (p: string) => `https://app.test${p}`,
  sendMail: async (m: { to: string; subject: string }) => {
    sent.push({ to: m.to, subject: m.subject });
    return { delivered: true, transport: "log" };
  },
}));

const { alertLongOfflineAgents, inNightlyRunWindow } = await import("./offline-alert");

const MIN = 60_000;

describe("inNightlyRunWindow", () => {
  it("covers 23:30 to 01:30 UTC", () => {
    expect(inNightlyRunWindow(new Date("2026-12-13T23:29:00Z"))).toBe(false);
    expect(inNightlyRunWindow(new Date("2026-12-13T23:30:00Z"))).toBe(true);
    expect(inNightlyRunWindow(new Date("2026-12-14T00:07:00Z"))).toBe(true);
    expect(inNightlyRunWindow(new Date("2026-12-14T01:29:00Z"))).toBe(true);
    expect(inNightlyRunWindow(new Date("2026-12-14T01:30:00Z"))).toBe(false);
    expect(inNightlyRunWindow(new Date("2026-12-14T12:00:00Z"))).toBe(false);
  });
});

describe("alertLongOfflineAgents", () => {
  const tag = `oa${Date.now().toString(36)}`;
  let workspaceId = "";
  let agentId = "";
  let adminEmail = "";
  const night = new Date("2026-12-14T00:40:00Z");
  const noon = new Date("2026-12-14T12:00:00Z");

  beforeAll(async () => {
    await updateSetting("agents", { enabled: true });
    adminEmail = `${tag}-admin@example.com`;
    await db.insert(users).values({ email: adminEmail, isInstanceAdmin: true });
    const [ws] = await db.insert(workspaces).values({ name: tag, slug: tag }).returning();
    workspaceId = ws!.id;
    const [agent] = await db
      .insert(agents)
      .values({ workspaceId, name: `${tag} Mac`, tokenHash: tag, tokenPrefix: tag, codexVersion: "1", firstCheckinAt: new Date("2026-12-01T00:00:00Z") })
      .returning();
    agentId = agent!.id;
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await db.delete(users).where(eq(users.email, adminEmail));
    await db.delete(jobs).where(eq(jobs.lastError, `Waiting for a local agent: ${tag}`));
  });

  beforeEach(async () => {
    sent.length = 0;
    await db.delete(agentEvents).where(eq(agentEvents.agentId, agentId));
  });

  const offlineFor = (now: Date, ms: number) =>
    db
      .update(agents)
      .set({ lastSeenAt: new Date(now.getTime() - ms - MIN), offlineSince: new Date(now.getTime() - ms) })
      .where(eq(agents.id, agentId));
  const mine = () => sent.filter((m) => m.subject.includes(tag) && m.to === adminEmail);

  it("alerts once per outage when the agent is offline for 30 minutes around the nightly run", async () => {
    await offlineFor(night, 31 * MIN);
    await alertLongOfflineAgents(night);
    expect(mine()).toHaveLength(1);
    await alertLongOfflineAgents(new Date(night.getTime() + MIN));
    expect(mine()).toHaveLength(1);
    const events = await db.select().from(agentEvents).where(and(eq(agentEvents.agentId, agentId), eq(agentEvents.type, "offline_alert")));
    expect(events).toHaveLength(1);
  });

  it("stays quiet before 30 minutes", async () => {
    await offlineFor(night, 20 * MIN);
    await alertLongOfflineAgents(night);
    expect(mine()).toHaveLength(0);
  });

  it("stays quiet during the day unless answer jobs wait for an agent", async () => {
    await offlineFor(noon, 2 * 3600_000);
    await alertLongOfflineAgents(noon);
    expect(mine()).toHaveLength(0);

    await db.insert(jobs).values({ type: "ai.answer", status: "queued", runAt: new Date(Date.now() + 3600_000), lastError: `Waiting for a local agent: ${tag}` });
    await alertLongOfflineAgents(noon);
    expect(mine()).toHaveLength(1);
  });
});
