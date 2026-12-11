import type { Database } from "bun:sqlite";
import type { MigrationStorage } from "reylo";

/** One select or pragma statement and nothing after it (docs/features/runtime-and-dependencies.md). */
const SINGLE_READ = /^\s*(?:select|pragma)\b[^;]*;?\s*$/i;

/** Shows a `bun:sqlite` database to Reylo's embedded runner in the shape of a Durable Object's storage (docs/features/runtime-and-dependencies.md). */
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
