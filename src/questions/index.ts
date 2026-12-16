/**
 * The data-path questions and the rule that picks them per batch (see docs/features/review-questions.md).
 *
 * A question is asked of a batch only when one of the batch's files shows its pattern in the
 * lines the pull request adds, so a batch without the pattern pays nothing. The choice is made
 * by the engine from text, never by the model.
 */
import type { ReviewFile } from "../engine";
import { addedLinesOf } from "../evidence";
import { QUESTION as authTrustBoundary } from "./auth-trust-boundary";
import { QUESTION as boundedWait } from "./bounded-wait";
import { QUESTION as destructiveStep } from "./destructive-step";
import { QUESTION as effectiveConfiguration } from "./effective-configuration";
import { QUESTION as errorChannelPreservation } from "./error-channel-preservation";
import { QUESTION as logErrorReturnSuccess } from "./log-error-return-success";
import { QUESTION as outcomeAccounting } from "./outcome-accounting";
import { QUESTION as overlappingCalls } from "./overlapping-calls";
import { QUESTION as perItemWork } from "./per-item-work";
import { QUESTION as readErrorAsEmpty } from "./read-error-as-empty";
import { QUESTION as secretRedaction } from "./secret-redaction";
import { QUESTION as snapshotFreshness } from "./snapshot-freshness";
import { QUESTION as staleWriteBack } from "./stale-write-back";
import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

export type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/** The order here is the order of the prompt section and of the log line: never sort it. */
export const QUESTIONS: readonly DataPathQuestion[] = [
  destructiveStep,
  readErrorAsEmpty,
  overlappingCalls,
  boundedWait,
  staleWriteBack,
  secretRedaction,
  logErrorReturnSuccess,
  effectiveConfiguration,
  outcomeAccounting,
  snapshotFreshness,
  errorChannelPreservation,
];

export interface ResolvedObligation extends QuestionObligation {
  questionId: string;
  /** True when produced by `question.obligations()`, false for the 1:1 unsplit fallback. */
  isSplit: boolean;
}

/**
 * The questions behind `WACHIMAN_EXP_QUESTIONS`, measured as one intervention (docs/features/review-questions.md).
 * They are asked only when the switch is on, after the registered ones, in this order. Off, they are never selected.
 */
export const EXPERIMENTAL_QUESTIONS: readonly DataPathQuestion[] = [authTrustBoundary, perItemWork];

/**
 * The questions that apply to at least one of `files`, each once, in registry order, then (with `experimental`) the
 * ones behind `WACHIMAN_EXP_QUESTIONS`. A file with no patch (binary, or too large for GitHub to send) has no added
 * lines and selects nothing.
 */
export function selectQuestions(files: ReviewFile[], experimental = false): DataPathQuestion[] {
  const added = files.map((f) => ({ filename: f.filename, lines: addedLinesOf(f.patch) }));
  const pool = experimental ? [...QUESTIONS, ...EXPERIMENTAL_QUESTIONS] : QUESTIONS;
  return pool.filter((q) => added.some((f) => f.lines.length > 0 && q.applies(f.lines, f.filename)));
}

/**
 * Expands selected questions into independently checkable obligations for `files`.
 * A question without `obligations()` yields one obligation using its own `id`, `title`, and `text`.
 */
export function resolveObligations(questions: readonly DataPathQuestion[], files: readonly ReviewFile[]): ResolvedObligation[] {
  const inputs: QuestionFileInput[] = files.map((f) => ({
    filename: f.filename,
    addedLines: addedLinesOf(f.patch),
    ...(f.patch !== undefined ? { patch: f.patch } : {}),
  }));
  const out: ResolvedObligation[] = [];
  for (const q of questions) {
    const split = q.obligations?.(inputs) ?? [];
    if (split.length > 0) {
      for (const ob of split) out.push({ ...ob, questionId: q.id, isSplit: true });
    } else {
      out.push({ questionId: q.id, id: q.id, title: q.title, check: q.text, isSplit: false });
    }
  }
  return out;
}

/** Compact one-line-per-obligation reminder for Patrol's hunk ledger section; empty when none split. */
export function renderLedgerObligations(obligations: readonly ResolvedObligation[]): string {
  const split = obligations.filter((ob) => ob.isSplit);
  if (split.length === 0) return "";
  const lines = split.map((ob) => {
    const where = ob.locations?.length ? ` (${ob.locations.join(", ")})` : "";
    return `- [${ob.id}] ${ob.title}${where}`;
  });
  return `Active obligations triggered by this batch's diff (account for each independently—a finding or safe dismissal for one does not settle another):\n${lines.join("\n")}`;
}

/**
 * The prompt section for the selected questions, with a leading blank line so it can follow
 * `FLOW_QUESTIONS` directly; an empty string when none was selected, which leaves the prompt as
 * it was before these questions existed.
 *
 * When `files` are provided and a question defines `obligations()`, each applicable sub-obligation
 * is rendered independently with its stable ID, locations, and any deterministic boundary witnesses.
 */
export function renderDataPathQuestions(questions: readonly DataPathQuestion[], files?: readonly ReviewFile[]): string {
  if (questions.length === 0) return "";
  const inputs: QuestionFileInput[] | undefined = files?.map((f) => ({
    filename: f.filename,
    addedLines: addedLinesOf(f.patch),
    ...(f.patch !== undefined ? { patch: f.patch } : {}),
  }));
  let hasSplitObligations = false;
  const body = questions
    .map((q) => {
      const split = inputs ? (q.obligations?.(inputs) ?? []) : [];
      if (split.length === 0) return `### ${q.title}\n\n${q.text}`;
      hasSplitObligations = true;
      const items = split.map((ob) => {
        const where = ob.locations?.length ? ` (${ob.locations.join(", ")})` : "";
        const witnessBlock =
          ob.witnesses && ob.witnesses.length > 0
            ? `\n  Boundary witness(es) to verify against the code:\n${ob.witnesses.map((w) => `  - ${w}`).join("\n")}`
            : "";
        return `- **[${ob.id}] ${ob.title}**${where}: ${ob.check}${witnessBlock}`;
      });
      return `### ${q.title}\n\nCheck each obligation below independently (answering or reporting a finding for one does not close another):\n\n${items.join("\n\n")}`;
    })
    .join("\n\n");
  if (!hasSplitObligations) {
    return `

## Risks this part's added lines show

The added lines of this part contain the patterns the questions below ask about. Answer each from
the code, reading the unchanged files it points to, and record the answer as one entry of
\`contracts\`, like the questions above. When an answer shows a defect, report it as a finding as
well. A question whose pattern turns out not to apply to this code needs no entry.

${body}`;
  }
  return `

## Risks this part's added lines show

The added lines of this part contain the patterns the questions below ask about. Answer each
applicable question or sub-obligation independently from the code, reading the unchanged files it
points to, and record one entry of \`contracts\` per applicable obligation (a finding or safe check
on one obligation never settles another). When an answer shows a defect, report it as a finding as
well. A question whose pattern turns out not to apply to this code needs no entry.

${body}`;
}
