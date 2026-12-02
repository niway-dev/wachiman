/**
 * The entry of the built usage store module (ADR 0002, amendment 2026-12-02). `scripts/build-usage.ts`
 * turns this file, its `.sql` queries and Reylo's migration runner into `generated/store.generated.js`, which is
 * what the package publishes and loads. Later units add the store logic here; this one only proves the
 * build. Nothing in `src/usage/` may read the environment: the caller passes every setting in.
 */
import type { Database } from "bun:sqlite";
import { migrate as migrateStorage } from "reylo";

export { default as getMeta } from "./queries/get_meta.sql";

/**
 * Runs the migrations the build embedded (`schema/migrations`, in the lock's order) on a `bun:sqlite`
 * database, and returns the names it ran. Reylo 0.9.0 embeds migrations only for a Durable Object's
 * storage, so the database is shown to its runner in that shape; the history table is Reylo's own.
 */
export function migrate(db: Database): string[] {
  return migrateStorage({
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const rows = /^\s*(select|pragma)\b/i.test(query)
          ? db.query(query).all(...(bindings as never[]))
          : (db.run(query, bindings as never[]), []);
        return { toArray: () => rows };
      },
    },
    transactionSync: (closure) => db.transaction(closure)(),
  });
}
