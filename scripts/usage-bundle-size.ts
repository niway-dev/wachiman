// Reports the size of the built usage store against the base branch's committed file, and fails when
// it grows by more than MAX_GROWTH_PCT. Run by the `usage` job in .github/workflows/ci.yml.
//
//   bun scripts/usage-bundle-size.ts --head FILE [--base FILE]
//
// Without --base (the base has no such file) it reports only the size. The report goes to stdout and,
// when set, to $GITHUB_STEP_SUMMARY.
import { appendFileSync, readFileSync, statSync } from "node:fs";

export const MAX_GROWTH_PCT = 20;

export function checkSize(headBytes: number, baseBytes: number | null): { failed: boolean; summary: string } {
  if (baseBytes === null || baseBytes === 0) {
    return { failed: false, summary: `Usage store bundle: ${headBytes} bytes (no base file to compare with).` };
  }
  const pct = ((headBytes - baseBytes) / baseBytes) * 100;
  const sign = pct >= 0 ? "+" : "";
  const failed = pct > MAX_GROWTH_PCT;
  const change = `${sign}${pct.toFixed(1)}%`;
  const verdict = failed ? `above the ${MAX_GROWTH_PCT}% limit` : `within the ${MAX_GROWTH_PCT}% limit`;
  return { failed, summary: `Usage store bundle: ${headBytes} bytes, base ${baseBytes} bytes (${change}), ${verdict}.` };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const head = value("--head");
  if (!head) {
    console.error("usage-bundle-size: --head FILE is required");
    process.exit(2);
  }
  const base = value("--base");
  const { failed, summary } = checkSize(statSync(head).size, base ? readFileSync(base).length : null);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  process.exit(failed ? 1 : 0);
}
