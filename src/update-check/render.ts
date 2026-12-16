/**
 * The update notice: a left rail and no right border, so a URL is never broken and stays clickable at any width.
 * It takes `Paint` from `../wizard/tone` and nothing from `../wizard/style`: that module loads `chalk`, which only
 * `src/wizard/` may import (test/dependencies.test.ts). The caller loads the painter and hands it in.
 */
import { plain, type Paint } from "../wizard/tone";
import type { UpdateCandidate } from "./metadata";

export const SILENCE_HINT = "WACHIMAN_NO_UPDATE_CHECK=1 (or --no-update-check)";

export function formatUpdateNotice(
  candidate: UpdateCandidate,
  opts: { paint?: Paint; env?: Record<string, string | undefined>; upgradeCommand?: string } = {},
): string {
  const paint = opts.paint ?? plain;
  const dumb = opts.env?.TERM === "dumb";
  const rail = paint(dumb ? "|" : "│", "brand");
  const arrow = dumb ? "->" : "→";
  const { release } = candidate;
  const channel = candidate.channel === "next" || candidate.graduated ? ` ${paint(`(${candidate.channel})`, "muted")}` : "";

  const links: [label: string, url: string][] = [];
  if (release.benchmarkUrl !== undefined) links.push(["Benchmarks:", release.benchmarkUrl]);
  if (release.postUrl !== undefined) links.push(["Blog post:", release.postUrl]);
  const rich = links.length > 0;
  links.push(["Release:", release.releaseUrl]);
  const width = rich ? 13 : 10;
  const row = (label: string, text: string) => `${rail}   ${label.padEnd(width)}${text}`;

  const lines = [
    `${rail} ${paint("Wachiman update available:", "strong")} ${paint(`v${candidate.from}`, "muted")} ${paint(arrow, "muted")} ${paint(`v${candidate.to}`, "brand")}${channel}`,
  ];
  if (release.headline !== undefined) lines.push(`${rail} ${release.headline}`, rail);
  for (const [label, url] of links) lines.push(row(label, url));
  if (release.headline !== undefined || rich) lines.push(rail);
  lines.push(row("Upgrade:", paint(opts.upgradeCommand ?? "wachiman upgrade", "accent")));
  lines.push(row("Silence:", paint(SILENCE_HINT, "muted")));
  return `\n${lines.join("\n")}\n`;
}
