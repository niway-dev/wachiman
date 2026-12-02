/** A process for the store tests: records one run the way an entry point does, prints a fixed review output on standard output, and exits. Arguments: a JSON object. */
import { openUsageStore } from "./store.ts";

const {
  repoDir,
  calls = 1,
  die = false,
  pauseMs = 0,
} = JSON.parse(process.argv[2] ?? "{}") as { repoDir: string; calls?: number; die?: boolean; pauseMs?: number };

const store = openUsageStore(process.env);
const run = store.beginRun({
  repoDir,
  configDir: repoDir,
  command: "local",
  targetKind: "branch",
  wachimanVersion: "1.0.0",
  provider: "claude-code",
  credential: "subscription",
});
for (let i = 0; i < calls; i++) {
  const call = store.beginCall(run, { operation: "review", label: `batch ${i + 1}/${calls}` });
  if (pauseMs > 0) await Bun.sleep(pauseMs);
  if (die && i === calls - 1) process.exit(0);
  store.endCall(call, {
    operation: "review",
    label: `batch ${i + 1}/${calls}`,
    model: "m",
    turns: 2,
    durationMs: 10,
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    costUsd: 0.25,
    terminalReason: "done",
  });
}
store.endRun(run, { stop: "done" });
store.close();
process.stdout.write("REVIEW OUTPUT\n");
