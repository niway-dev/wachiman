// Usage store bundle size guard: docs/features/runtime-and-dependencies.md ("The usage store build").
import { appendFileSync, readFileSync, statSync } from "node:fs";

export const MAX_GROWTH_PCT = 20;

export function checkSize(headBytes: number, baseBytes: number | null, allowGrowth = false): { failed: boolean; summary: string } {
  if (baseBytes === null || baseBytes === 0) {
    return { failed: false, summary: `Usage store bundle: ${headBytes} bytes (no base file to compare with).` };
  }
  const pct = ((headBytes - baseBytes) / baseBytes) * 100;
  const sign = pct >= 0 ? "+" : "";
  const over = pct > MAX_GROWTH_PCT;
  const failed = over && !allowGrowth;
  const change = `${sign}${pct.toFixed(1)}%`;
  const verdict = over
    ? `above the ${MAX_GROWTH_PCT}% limit${allowGrowth ? ", allowed by the override" : ""}`
    : `within the ${MAX_GROWTH_PCT}% limit`;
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
  const { failed, summary } = checkSize(statSync(head).size, base ? readFileSync(base).length : null, args.includes("--allow-growth"));
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  process.exit(failed ? 1 : 0);
}
