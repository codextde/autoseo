import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationHttpError } from "@/server/integrations/http";

const http = vi.hoisted(() => ({ httpJson: vi.fn() }));
const store = vi.hoisted(() => ({ getIntegration: vi.fn() }));
vi.mock("@/server/integrations/http", async (orig) => ({ ...(await orig<typeof import("@/server/integrations/http")>()), httpJson: http.httpJson }));
vi.mock("@/server/integrations/store", async (orig) => ({ ...(await orig<typeof import("@/server/integrations/store")>()), getIntegration: store.getIntegration }));
vi.mock("@/server/integrations/google/oauth", async (orig) => ({
  ...(await orig<typeof import("@/server/integrations/google/oauth")>()),
  getGoogleAccessToken: vi.fn(async () => "test-token"),
}));

import { gscQuery } from "@/server/integrations/google/gsc";
import { scPerformanceInput, searchConsolePerformance } from "./analytics";

const run = (args: Record<string, unknown>) =>
  searchConsolePerformance("prj_test", scPerformanceInput.parse({ scope: "generativeAi", dimension: "page", startDate: "2026-06-08", endDate: "2026-06-14", ...args }));
const bodies = () => http.httpJson.mock.calls.map((c) => (c[1] as { body: Record<string, unknown> }).body);

describe("search console generative AI scope", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-07-01T12:00:00Z") });
    store.getIntegration.mockResolvedValue({ status: "connected", config: { siteUrl: "sc-domain:example.com" } });
    http.httpJson.mockImplementation(async (_url: string, o: { body: { dimensions: string[] } }) => {
      if (o.body.dimensions[0] === "date")
        return {
          rows: [
            { keys: ["2026-06-02"], clicks: 1, impressions: 50, ctr: 0.02 },
            { keys: ["2026-06-09"], clicks: 2, impressions: 60, ctr: 0.0333 },
            { keys: ["2026-06-10"], clicks: 1, impressions: 40, ctr: 0.025 },
          ],
        };
      if (o.body.dimensions[0] === "country") return { rows: [{ keys: ["deu"], clicks: 3, impressions: 100, ctr: 0.03 }] };
      return {
        rows: [
          { keys: ["https://example.com/a"], clicks: 0, impressions: 30, ctr: 0 },
          { keys: ["https://example.com/b"], clicks: 3, impressions: 90, ctr: 0.0333 },
        ],
      };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("requests scope generativeAi and takes totals from the property-level date rows", async () => {
    const r = await run({});
    expect(bodies()).toHaveLength(2);
    for (const b of bodies()) expect(b).toMatchObject({ scope: "generativeAi", type: "web" });
    expect(bodies()[0]).toMatchObject({ startDate: "2026-06-01", endDate: "2026-06-14", dimensions: ["date"] });
    expect(bodies()[1]).toMatchObject({ startDate: "2026-06-08", endDate: "2026-06-14", dimensions: ["page"] });
    expect(r).toMatchObject({
      scope: "generativeAi",
      dataStatus: "ok",
      totals: { clicks: 3, impressions: 100, ctr: 3 },
      previousTotals: { clicks: 1, impressions: 50, ctr: 2 },
      changes: { clicksPct: 200, impressionsPct: 100 },
    });
    expect(r.rows[0]).toEqual({ page: "https://example.com/b", clicks: 3, impressions: 90, ctr: 3.33 });
    expect(r.totals).not.toHaveProperty("position");
  });

  it("supports dates, countries and an exact page filter", async () => {
    expect((await run({ dimension: "date" })).rows).toHaveLength(2);
    expect((await run({ dimension: "country" })).rows[0]).toMatchObject({ country: "DE" });
    http.httpJson.mockClear();
    await run({ page: "https://example.com/b" });
    for (const b of bodies())
      expect(b.dimensionFilterGroups).toEqual([{ groupType: "and", filters: [{ dimension: "page", operator: "equals", expression: "https://example.com/b" }] }]);
  });

  it("flags results that reach the row cap as truncated", async () => {
    expect(await run({})).toMatchObject({ truncated: false });
    const pages = Array.from({ length: 25_000 }, (_, n) => ({ keys: [`https://example.com/${n}`], clicks: 0, impressions: 1, ctr: 0 }));
    http.httpJson.mockImplementation(async (_url: string, o: { body: { dimensions: string[] } }) =>
      o.body.dimensions[0] === "date" ? { rows: [{ keys: ["2026-06-09"], clicks: 0, impressions: 30_000, ctr: 0 }] } : { rows: pages },
    );
    const r = await run({});
    expect(r).toMatchObject({ truncated: true, totals: { impressions: 30_000 } });
    expect((r as { notes: string[] }).notes.join(" ")).toMatch(/incomplete/);
  });

  it("reports missing data as no_data", async () => {
    http.httpJson.mockResolvedValue({});
    const r = await run({});
    expect(r).toMatchObject({ dataStatus: "no_data", rows: [], totals: { ctr: null } });
  });

  it("treats a period with only zero rows as no_data, but keeps single zero days", async () => {
    const days = (impressions: number[]) =>
      http.httpJson.mockImplementation(async (_url: string, o: { body: { dimensions: string[] } }) =>
        o.body.dimensions[0] === "date" ? { rows: impressions.map((n, i) => ({ keys: [`2026-06-${String(i + 1).padStart(2, "0")}`], clicks: 0, impressions: n, ctr: 0 })) } : {},
      );
    // Google fills days without impressions with zeros: 7 previous days, then 7 current days.
    days([5, 5, 5, 5, 5, 5, 5, 0, 0, 0, 0, 0, 0, 0]);
    for (const dimension of ["page", "date"]) expect(await run({ dimension })).toMatchObject({ dataStatus: "no_data", totals: { impressions: 0, ctr: null } });

    days([0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0]);
    const r = await run({ dimension: "date" });
    expect(r).toMatchObject({ dataStatus: "ok", totals: { impressions: 4 }, changes: { clicksPct: null, impressionsPct: null } });
    expect(r.rows).toHaveLength(7);
  });

  it("does not compare with a period that starts before the first day of data", async () => {
    const r = await run({ startDate: "2026-05-18", endDate: "2026-05-24" });
    expect(bodies()[0]).toMatchObject({ startDate: "2026-05-18" });
    expect(r).toMatchObject({ previousTotals: null, changes: { clicksPct: null, impressionsPct: null } });
  });

  it.each([
    [{ dimension: "query" }, /queries/],
    [{ source: "bing" }, /google/],
    [{ maxPosition: 10 }, /positions/],
    [{ countries: ["DE"] }, /not available/],
    [{ startDate: "2026-05-01", endDate: "2026-05-10" }, /2026-05-18/],
  ])("rejects unsupported input %j without calling Google", async (args, message) => {
    await expect(run(args)).rejects.toMatchObject({ code: "validation_error", message: expect.stringMatching(message) });
    expect(http.httpJson).not.toHaveBeenCalled();
  });

  it("surfaces Google errors and a missing connection as errors, not as empty data", async () => {
    http.httpJson.mockRejectedValue(new IntegrationHttpError("Forbidden", 403, "{}"));
    await expect(run({})).rejects.toMatchObject({ code: "upstream_error" });
    store.getIntegration.mockResolvedValue(null);
    await expect(run({})).rejects.toMatchObject({ code: "not_connected" });
  });

  it("leaves requests without a scope unchanged", async () => {
    await gscQuery("t", "sc-domain:example.com", { startDate: "2026-06-08", endDate: "2026-06-14" });
    expect(bodies()[0]).not.toHaveProperty("scope");
    expect(scPerformanceInput.parse({}).scope).toBe("overall");
  });
});
