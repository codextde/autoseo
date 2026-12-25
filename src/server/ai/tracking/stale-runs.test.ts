import { afterAll, beforeAll, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db/client";
import { aiRuns, jobs, projects, workspaces } from "@/server/db/schema";
import { closeStaleRuns } from "./runs";

const tag = `sr${Date.now().toString(36)}`;
const old = new Date(Date.now() - 13 * 3600_000);
let workspaceId = "";
let waiting = "";
let dead = "";

beforeAll(async () => {
  const [ws] = await db.insert(workspaces).values({ name: tag, slug: tag }).returning();
  workspaceId = ws!.id;
  const [project] = await db.insert(projects).values({ workspaceId, name: tag, domain: `${tag}.test` }).returning();
  const runs = await db
    .insert(aiRuns)
    .values([1, 2].map(() => ({ projectId: project!.id, status: "running" as const, totalTasks: 2, doneTasks: 1, createdAt: old })))
    .returning();
  [waiting, dead] = runs.map((r) => r.id) as [string, string];
  await db.insert(jobs).values({ type: "ai.answer", payload: { runId: waiting }, runAt: new Date(Date.now() + 3600_000), dedupeKey: tag });
});

afterAll(async () => {
  await db.delete(jobs).where(eq(jobs.dedupeKey, tag));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
});

it("closes a stale run unless one of its answers still waits", async () => {
  await closeStaleRuns();
  const rows = await db.select({ id: aiRuns.id, status: aiRuns.status }).from(aiRuns).where(inArray(aiRuns.id, [waiting, dead]));
  expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [waiting]: "running", [dead]: "partial" });
});
