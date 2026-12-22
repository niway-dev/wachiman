/**
 * The auto-sync hook of `local` and `ask`: loaded dynamically after the usage run closes, so Actions
 * and the engine never import the sync client. Every failure is caught and becomes at most one stderr line.
 */
export async function triggerAfterRunSync(env: Record<string, string | undefined>, warn: (line: string) => void): Promise<void> {
  try {
    const { autoSyncAfterRun } = await import("./push.ts");
    await autoSyncAfterRun(env, warn);
  } catch (error) {
    try {
      warn(`wachiman: ledger auto-sync failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // Never let a warning change a run.
    }
  }
}
