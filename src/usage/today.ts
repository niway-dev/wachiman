/** What `wachiman local` has spent today, for `WACHIMAN_LOCAL_DAILY_BUDGET_USD` (docs/features/spend-limits.md). Loaded only by `src/local-usage.ts`, so GitHub Actions never reaches it. */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { wachimanHome } from "../accounts/config.ts";

/** The start of the UTC day that contains `now`, as the ISO text the log stores in `started_at`. */
export const utcDayStart = (now: Date) => `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;

/**
 * The USD the usage log records for runs that started today (UTC), over every repository on this machine, or `undefined`
 * when the log cannot be read. It only reads: no migration, no new file, no lock held past the query. A call whose cost is
 * unknown adds nothing, as everywhere else in the log (docs/usage-log.md).
 */
export function todaySpendUsd(env: Record<string, string | undefined>, now: Date = new Date()): number | undefined {
  try {
    const path = join(wachimanHome(env), "usage.sqlite");
    if (!existsSync(path)) return 0;
    const db = new Database(path, { readonly: true });
    try {
      db.run("pragma busy_timeout = 1000");
      const row = db.query("select coalesce(sum(cost_usd), 0) as usd from runs where started_at >= ?").get(utcDayStart(now)) as {
        usd?: number;
      } | null;
      return typeof row?.usd === "number" ? row.usd : 0;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
