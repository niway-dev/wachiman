/** The first-run notice (spec, open question 3, and AC14): shown once per database, on the warning channel (standard error), and remembered in `meta.notice_shown_at`. */
import type { Database } from "bun:sqlite";
import { getMeta, setMeta } from "./generated/store.generated.js";

export const NOTICE =
  "Wachiman now keeps a local log of what each run costs, on this machine only. Nothing is sent. See docs/usage-log.md.";

const KEY = "notice_shown_at";

/** Records that the notice was shown and says whether this caller is the one to show it. The immediate transaction makes two processes that open a new database together agree on one. */
export function claimNotice(db: Database, now: Date): boolean {
  return db
    .transaction(() => {
      if (getMeta.runSync(db, { key: KEY })) return false;
      setMeta.runSync(db, { key: KEY, value: now.toISOString() });
      return true;
    })
    .immediate();
}
