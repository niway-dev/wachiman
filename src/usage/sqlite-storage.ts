import type { Database } from "bun:sqlite";
import type { MigrationStorage } from "reylo";

/** One select or pragma statement and nothing after it: what the runner asks rows of. A migration's own text is never routed here. */
const SINGLE_READ = /^\s*(?:select|pragma)\b[^;]*;?\s*$/i;

/** Shows a `bun:sqlite` database to Reylo's embedded runner in the shape of a Durable Object's storage (ADR 0002, amendment 2026-12-02). */
export function asMigrationStorage(db: Database): MigrationStorage {
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const args = bindings as never[];
        const rows = SINGLE_READ.test(query) ? db.query(query).all(...args) : (db.run(query, args), []);
        return { toArray: () => rows };
      },
    },
    transactionSync: (closure) => db.transaction(closure)(),
  };
}
