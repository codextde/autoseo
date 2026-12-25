import "server-only";
import { and, eq, gt, gte, isNotNull, like, lte, sql } from "drizzle-orm";
import { db } from "@/server/db/client";
import { agentEvents, agents, jobs, users } from "@/server/db/schema";
import { getSetting } from "@/server/settings";
import { appUrl, sendMail } from "@/server/email";
import { simpleEmail } from "@/server/email/templates";
import { logAgentEvent } from "./core";

/** An agent offline this long while it is needed gets one alert per outage. */
export const OFFLINE_ALERT_AFTER_MS = 30 * 60_000;
const RECENTLY_SEEN_MS = 24 * 3600_000;
const ALERT_EVENT = "offline_alert";

/**
 * True around the daily tracking runs: the hourly tick at :07 starts every daily project right
 * after midnight UTC, so an agent missing between 23:30 and 01:30 UTC costs a day of answers.
 */
export function inNightlyRunWindow(now = new Date()): boolean {
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minutes >= 23 * 60 + 30 || minutes < 90;
}

async function answersWaitingForAgent(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.type, "ai.answer"), eq(jobs.status, "queued"), like(jobs.lastError, "Waiting for a local agent%")));
  return row?.n ?? 0;
}

/**
 * Mails instance admins (and the agent's owner) once per outage when an agent has been offline for
 * 30 minutes while it is needed: around the nightly run or while answer jobs wait for an agent.
 */
export async function alertLongOfflineAgents(now = new Date()): Promise<number> {
  const settings = await getSetting("agents");
  if (!settings.enabled) return 0;
  const offline = await db
    .select({ id: agents.id, name: agents.name, userId: agents.userId, offlineSince: agents.offlineSince, lastSeenAt: agents.lastSeenAt })
    .from(agents)
    .where(
      and(
        eq(agents.enabled, true),
        isNotNull(agents.firstCheckinAt),
        isNotNull(agents.offlineSince),
        lte(agents.offlineSince, new Date(now.getTime() - OFFLINE_ALERT_AFTER_MS)),
        gt(agents.lastSeenAt, new Date(now.getTime() - RECENTLY_SEEN_MS)),
      ),
    );
  if (!offline.length) return 0;
  const waiting = await answersWaitingForAgent();
  if (!waiting && !inNightlyRunWindow(now)) return 0;

  let sent = 0;
  for (const agent of offline) {
    const since = agent.offlineSince!;
    const [already] = await db
      .select({ id: agentEvents.id })
      .from(agentEvents)
      .where(and(eq(agentEvents.agentId, agent.id), eq(agentEvents.type, ALERT_EVENT), gte(agentEvents.createdAt, since)))
      .limit(1);
    if (already) continue;
    // Log first so a slow or failing mail server never causes a second alert for the same outage.
    await logAgentEvent(agent.id, ALERT_EVENT, "Offline for 30 minutes: admins were alerted", {
      level: "error",
      meta: { offlineSince: since, waitingAnswers: waiting },
    });
    const recipients = await alertRecipients(agent.userId);
    if (!recipients.length) continue;
    const lastSeen = agent.lastSeenAt ? agent.lastSeenAt.toISOString().replace("T", " ").slice(0, 16) : "unknown";
    const mail = await simpleEmail({
      subject: `Local agent "${agent.name}" is offline`,
      heading: `"${agent.name}" has been offline for ${Math.round((now.getTime() - since.getTime()) / 60_000)} minutes`,
      body:
        `Last check-in: ${lastSeen} UTC.\n` +
        (waiting
          ? `${waiting} AI answer jobs are waiting for a local agent. They run as soon as an agent is back and fail after 6 hours (weekly and monthly projects: 3 days).`
          : "The nightly tracking run starts shortly after midnight UTC and needs an online agent.") +
        "\n\nCheck that the machine is awake, online and that the agent service is running.",
      cta: { label: "Open the agent", url: appUrl(`/agents/${agent.id}`) },
    });
    for (const to of recipients) {
      const res = await sendMail({ to, ...mail }).catch((err: unknown) => ({ delivered: false, error: String(err) }));
      if (!res.delivered) console.error(`[agents] offline alert to ${to} not delivered`, "error" in res ? res.error : "");
    }
    sent++;
  }
  return sent;
}

async function alertRecipients(ownerId: string | null): Promise<string[]> {
  const admins = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.isInstanceAdmin, true), eq(users.status, "active")));
  const owner = ownerId
    ? await db
        .select({ email: users.email })
        .from(users)
        .where(and(eq(users.id, ownerId), eq(users.status, "active")))
    : [];
  return [...new Set([...admins, ...owner].map((u) => u.email.toLowerCase()))];
}
