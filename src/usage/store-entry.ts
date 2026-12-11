/** The entry of the built usage store module, `generated/store.generated.js` (docs/features/runtime-and-dependencies.md). Nothing here reads the environment. */
import type { Database } from "bun:sqlite";
import { migrate as migrateStorage } from "reylo";
import { asMigrationStorage } from "./sqlite-storage.ts";

export { default as countForgettable } from "./queries/count_forgettable.sql";
export { default as deleteMeta } from "./queries/delete_meta.sql";
export { default as deleteProjectRuns } from "./queries/delete_project_runs.sql";
export { default as deleteProjects } from "./queries/delete_projects.sql";
export { default as deleteRunFiles } from "./queries/delete_run_files.sql";
export { default as deleteRunFindings } from "./queries/delete_run_findings.sql";
export { default as deleteRunsBefore } from "./queries/delete_runs_before.sql";
export { default as failPendingCalls } from "./queries/fail_pending_calls.sql";
export { default as failRun } from "./queries/fail_run.sql";
export { default as getCallState } from "./queries/get_call_state.sql";
export { default as getMachine } from "./queries/get_machine.sql";
export { default as getMeta } from "./queries/get_meta.sql";
export { default as getProject } from "./queries/get_project.sql";
export { default as getRunState } from "./queries/get_run_state.sql";
export { default as insertMachine } from "./queries/insert_machine.sql";
export { default as insertProject } from "./queries/insert_project.sql";
export { default as insertRunFile } from "./queries/insert_run_file.sql";
export { default as insertRunFinding } from "./queries/insert_run_finding.sql";
export { default as listFailedRunsWithPendingCalls } from "./queries/list_failed_runs_with_pending_calls.sql";
export { default as listPendingRuns } from "./queries/list_pending_runs.sql";
export { default as recomputeRunTotals } from "./queries/recompute_run_totals.sql";
export { default as setMeta } from "./queries/set_meta.sql";
export { default as upsertCall } from "./queries/upsert_call.sql";
export { default as upsertRun } from "./queries/upsert_run.sql";

/** Runs the embedded migrations on a `bun:sqlite` database and returns the names it ran. */
export function migrate(db: Database): string[] {
  return migrateStorage(asMigrationStorage(db));
}
