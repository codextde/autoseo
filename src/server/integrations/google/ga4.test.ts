import { afterEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({ httpJson: vi.fn() }));
vi.mock("../http", async (orig) => ({ ...(await orig<typeof import("../http")>()), httpJson: http.httpJson }));

import { ga4RunReport } from "./ga4";

describe("ga4RunReport", () => {
  afterEach(() => vi.clearAllMocks());

  it("sends only startDate and endDate in dateRanges", async () => {
    http.httpJson.mockResolvedValue({ rows: [], rowCount: 0 });
    // Report ranges carry extra fields such as `warnings`, which the Data API rejects as unknown.
    const range = { startDate: "2026-06-01", endDate: "2026-06-28", warnings: ["Range was clamped."] };
    await ga4RunReport("test-token", "properties/123", { dateRanges: [range], metrics: ["sessions"] });
    const { body } = http.httpJson.mock.calls[0]![1] as { body: { dateRanges: unknown } };
    expect(body.dateRanges).toEqual([{ startDate: "2026-06-01", endDate: "2026-06-28" }]);
  });
});
