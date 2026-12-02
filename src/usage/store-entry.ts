/** The entry of the built usage store module, `generated/store.generated.js` (ADR 0002, amendment 2026-12-02). Nothing here reads the environment. */
import type { Database } from "bun:sqlite";
import { migrate as migrateStorage } from "reylo";
import { asMigrationStorage } from "./sqlite-storage.ts";

export { default as getMeta } from "./queries/get_meta.sql";

/** Runs the embedded migrations on a `bun:sqlite` database and returns the names it ran. */
export function migrate(db: Database): string[] {
  return migrateStorage(asMigrationStorage(db));
}
