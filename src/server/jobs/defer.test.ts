import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { jobs } from "@/server/db/schema";
import { claimJobs, deferJob, enqueueJob } from "./queue";

describe("deferJob", () => {
  const type = `test.defer.${Date.now().toString(36)}`;
  afterAll(async () => {
    await db.delete(jobs).where(eq(jobs.type, type));
  });

  it("puts a running job back in the queue without using up an attempt", async () => {
    const job = await enqueueJob(type, {}, { maxAttempts: 1 });
    const [claimed] = await claimJobs("test-worker", [type], 1);
    expect(claimed?.id).toBe(job!.id);
    expect(claimed?.attempts).toBe(1);

    const runAt = new Date(Date.now() + 5 * 60_000);
    await deferJob(claimed!, runAt, "Waiting for a local agent: offline");
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job!.id));
    expect(row).toMatchObject({ status: "queued", attempts: 0, lockedBy: null, lastError: "Waiting for a local agent: offline" });
    expect(row!.runAt.getTime()).toBe(runAt.getTime());
    expect(await claimJobs("test-worker", [type], 1)).toHaveLength(0);
  });

  it("leaves a job alone that is no longer running (cancelled meanwhile)", async () => {
    const job = await enqueueJob(type, {});
    const [claimed] = await claimJobs("test-worker", [type], 1);
    await db.update(jobs).set({ status: "cancelled" }).where(eq(jobs.id, job!.id));
    await deferJob(claimed!, new Date(Date.now() + 60_000), "Waiting for a local agent");
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job!.id));
    expect(row!.status).toBe("cancelled");
  });
});
