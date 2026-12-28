// See scripts/pipeline-bench/README.md ("How the stub answers").
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function stableEvidence(text: string): string {
  try {
    const doc = JSON.parse(text);
    if (doc?.caps) delete doc.caps.wall_clock_ms;
    if (Array.isArray(doc?.notes)) doc.notes = doc.notes.filter((n: string) => !/time box/i.test(n));
    return JSON.stringify(doc);
  } catch {
    return text;
  }
}

const filesOf = (list: string): string[] =>
  list
    .split("\n")
    .map((l) => l.replace(/^- /, "").replace(/ \+\d+ −\d+.*$/, ""))
    .filter(Boolean);

export function parseBatchFiles(prompt: string): string[] {
  const part = prompt.match(/This part holds exactly these files[^\n]*\n([\s\S]*?)\n\n/);
  if (part) return filesOf(part[1]);
  if (!prompt.includes("This part holds every file listed above")) return [];
  const every = prompt.match(/^Every file the review covers, for orientation[^\n]*\n([\s\S]*?)\n\n/m);
  return filesOf(every?.[1] ?? "");
}

export function parseHunkIds(prompt: string): { hasSection: boolean; ids: string[] } {
  const hasSection = /^## Hunk ledger$/m.test(prompt);
  if (!hasSection) return { hasSection, ids: [] };
  const list = prompt.match(/This batch has these hunks:\n\n([\s\S]*?)\n\n/)?.[1] ?? "";
  return { hasSection, ids: [...list.matchAll(/^- (H\d+):/gm)].map((m) => m[1]) };
}

export function createStubProvider() {
  const prompts: string[] = [];
  const evidences: string[] = [];
  let mismatches = 0;
  const provider = {
    name: "stub",
    preflight() {},
    modelLabel: () => "stub",
    leaksSecret: () => false,
    async run(req: { prompt: string }) {
      const dir = req.prompt.match(/(\S*wachiman-review-[A-Za-z0-9]+)\//)?.[1];
      let prompt = req.prompt;
      if (dir) {
        prompt = prompt.split(dir).join("<run-dir>");
        try {
          evidences.push(stableEvidence(readFileSync(join(dir, "evidence.json"), "utf8")));
        } catch {
          // No evidence file: this batch adds nothing to the evidence hash.
        }
      }
      prompts.push(prompt);
      const files = parseBatchFiles(req.prompt);
      const hunks = parseHunkIds(req.prompt);
      if ((files.length === 0 && req.prompt.trim() !== "") || (hunks.hasSection && hunks.ids.length === 0)) mismatches++;
      const structuredOutput: Record<string, unknown> = {
        files_reviewed: files,
        files_skipped: [],
        findings: [],
        contracts: [],
        thread_replies: [],
        summary: "stub",
      };
      if (hunks.ids.length > 0) {
        structuredOutput.hunk_ledger = hunks.ids.map((hunk) => ({
          hunk,
          claims: [{ claim: "stub", disposition: "trivial", evidence: [], why: "stub", if_true_severity: "", missing_evidence: "" }],
        }));
      }
      return { structuredOutput, costUsd: 0, turns: 1, durationMs: 0, terminalReason: "success", isError: false };
    },
  };
  return { provider, prompts, evidences, getMismatches: () => mismatches };
}
