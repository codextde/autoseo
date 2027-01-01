import "server-only";
import { PROVIDERS } from "@/lib/integrations-catalog";
import { getGoogleAccessToken, googleApiErrorMessage } from "@/server/integrations/google/oauth";
import { gscCountryToAlpha2, gscQueryAll, type GscFilter, type GscRow } from "@/server/integrations/google/gsc";
import { getIntegration } from "@/server/integrations/store";
import { pctChange, type AnalyticsPeriod } from "../period";

/**
 * Search Console performance in Google's generative AI features (AI Overviews + AI Mode), read live
 * with `scope: "generativeAi"`. Never written to the synced `analytics_sc_*` tables: those hold overall
 * figures, which already include generative AI, so the two must not be mixed or added up.
 */

/** First day Google has generative AI data for. */
export const GENERATIVE_AI_START = "2026-05-18";

export type GenerativeAiDimension = "page" | "country" | "date";
export type GenerativeAiRow = { key: string; clicks: number; impressions: number; ctr: number | null };
export type GenerativeAiTotals = { clicks: number; impressions: number; ctr: number | null };

export type GenerativeAiResult =
  | {
      status: "ok";
      siteUrl: string;
      /** no_data = no generative AI impressions reported for the period: Google returned no rows, or only date rows with zeros. */
      dataStatus: "ok" | "no_data";
      totals: GenerativeAiTotals;
      /** Null when the previous period starts before GENERATIVE_AI_START and so cannot be compared. */
      previousTotals: GenerativeAiTotals | null;
      clicksPct: number | null;
      impressionsPct: number | null;
      rows: GenerativeAiRow[];
      /** True when the row cap was reached, so page or country rows may be incomplete. Totals are not affected. */
      truncated: boolean;
    }
  | { status: "gsc_not_connected" | "validation_error" | "error"; message: string };

const MAX_ROWS = 25_000;

function sum(rows: GscRow[]): GenerativeAiTotals {
  const clicks = rows.reduce((a, r) => a + r.clicks, 0);
  const impressions = rows.reduce((a, r) => a + r.impressions, 0);
  return { clicks, impressions, ctr: impressions > 0 ? (clicks / impressions) * 100 : null };
}

export async function getGenerativeAiPerformance(
  projectId: string,
  period: Pick<AnalyticsPeriod, "from" | "to" | "prevFrom" | "prevTo">,
  opts: { dimension: GenerativeAiDimension; page?: string },
): Promise<GenerativeAiResult> {
  if (period.to < GENERATIVE_AI_START)
    return { status: "validation_error", message: `Google has generative AI data from ${GENERATIVE_AI_START} onwards. Choose a later period.` };

  const row = await getIntegration(projectId, PROVIDERS.gsc);
  const siteUrl = typeof row?.config.siteUrl === "string" ? row.config.siteUrl : "";
  if (!row || row.status === "pending" || !siteUrl)
    return { status: "gsc_not_connected", message: "Connect Google Search Console and choose a property." };

  const comparable = period.prevFrom >= GENERATIVE_AI_START;
  const filters: GscFilter[] | undefined = opts.page ? [{ dimension: "page", expression: opts.page }] : undefined;
  const base = { type: "web", scope: "generativeAi", filters } as const;

  let days: GscRow[];
  let dimRows: GscRow[];
  try {
    const token = await getGoogleAccessToken(projectId, "gsc");
    // Totals come from the date rows: page rows are aggregated per page and can add up to more than the property total.
    days = await gscQueryAll(token, siteUrl, { ...base, startDate: comparable ? period.prevFrom : period.from, endDate: period.to, dimensions: ["date"] }, MAX_ROWS);
    dimRows =
      opts.dimension === "date"
        ? []
        : await gscQueryAll(token, siteUrl, { ...base, startDate: period.from, endDate: period.to, dimensions: [opts.dimension] }, MAX_ROWS);
  } catch (err) {
    return { status: "error", message: googleApiErrorMessage(err, "gsc") };
  }

  const current = days.filter((r) => (r.keys?.[0] ?? "") >= period.from);
  const totals = sum(current);
  const previousTotals = comparable ? sum(days.filter((r) => (r.keys?.[0] ?? "") <= period.prevTo)) : null;
  const rows = (opts.dimension === "date" ? current : dimRows).map((r) => {
    const raw = r.keys?.[0] ?? "";
    return {
      key: opts.dimension === "country" ? gscCountryToAlpha2(raw) || raw.toUpperCase() : raw,
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.impressions > 0 ? (r.clicks / r.impressions) * 100 : null,
    };
  });
  rows.sort((a, b) => (opts.dimension === "date" ? a.key.localeCompare(b.key) : b.impressions - a.impressions || b.clicks - a.clicks));

  return {
    status: "ok",
    siteUrl,
    dataStatus: [...current, ...dimRows].some((r) => r.impressions > 0) ? "ok" : "no_data",
    totals,
    previousTotals,
    clicksPct: pctChange(totals.clicks, previousTotals?.clicks),
    impressionsPct: pctChange(totals.impressions, previousTotals?.impressions),
    rows,
    truncated: dimRows.length >= MAX_ROWS,
  };
}
