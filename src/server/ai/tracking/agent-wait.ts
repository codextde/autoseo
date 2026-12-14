import "server-only";
import { getSetting } from "@/server/settings";
import { hasOnlineAgent, hasRecentlySeenAgent } from "@/server/agents/dispatch";
import { EngineUnavailableError } from "@/server/ai/engines/types";

/** How long an answer job waits for a local agent that went offline before it fails. */
export const AGENT_WAIT_MAX_MS = 6 * 3600_000;
/** Agents seen within this window count as "coming back"; older ones are treated as gone. */
const AGENT_RETURN_WINDOW_MS = 24 * 3600_000;
const MIN_DELAY_MS = 60_000;
const MAX_DELAY_MS = 15 * 60_000;
/** Answers are stored per UTC day: stop waiting early enough to answer on the day the job was queued. */
const DAY_END_MARGIN_MS = 15 * 60_000;

/**
 * When an answer job queued at `queuedAt` should look for an agent again, or null when it has waited
 * long enough. The delay grows with the time already waited (1 min up to 15 min).
 */
export function nextAgentCheck(queuedAt: Date, now = new Date()): Date | null {
  const start = queuedAt.getTime();
  const endOfDay = Date.UTC(queuedAt.getUTCFullYear(), queuedAt.getUTCMonth(), queuedAt.getUTCDate() + 1);
  const deadline = Math.min(start + AGENT_WAIT_MAX_MS, endOfDay - DAY_END_MARGIN_MS);
  const t = now.getTime();
  if (t >= deadline) return null;
  const delay = Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, (t - start) / 4));
  return new Date(Math.min(t + delay, deadline));
}

/** True for the errors an answer job gets while no local agent is online to run it or the simulation. */
export function isAgentMissingError(err: unknown): boolean {
  return err instanceof EngineUnavailableError && (err.code === "agent_offline" || err.code === "not_configured");
}

/**
 * The time to retry an answer job that failed because no local agent was online, or null when it
 * should fail now: other errors, agents disabled, an agent is online (the error is real), no agent
 * of the workspace was seen in the last day, or the wait window is over.
 */
export async function agentWaitUntil(err: unknown, opts: { workspaceId: string | null; queuedAt: Date; now?: Date }): Promise<Date | null> {
  if (!isAgentMissingError(err)) return null;
  const next = nextAgentCheck(opts.queuedAt, opts.now);
  if (!next) return null;
  if (!(await getSetting("agents")).enabled) return null;
  if (await hasOnlineAgent("any", { workspaceId: opts.workspaceId })) return null;
  if (!(await hasRecentlySeenAgent(opts.workspaceId, AGENT_RETURN_WINDOW_MS))) return null;
  return next;
}
