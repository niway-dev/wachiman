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
import { QUESTION as logErrorReturnSuccess } from "./log-error-return-success";
import { QUESTION as overlappingCalls } from "./overlapping-calls";
import { QUESTION as perItemWork } from "./per-item-work";
import { QUESTION as readErrorAsEmpty } from "./read-error-as-empty";
import { QUESTION as secretRedaction } from "./secret-redaction";
import { QUESTION as staleWriteBack } from "./stale-write-back";
import type { DataPathQuestion } from "./types";

export type { DataPathQuestion } from "./types";

/** The order here is the order of the prompt section and of the log line: never sort it. */
export const QUESTIONS: readonly DataPathQuestion[] = [
  destructiveStep,
  readErrorAsEmpty,
  overlappingCalls,
  boundedWait,
  staleWriteBack,
  secretRedaction,
  logErrorReturnSuccess,
];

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
 * The prompt section for the selected questions, with a leading blank line so it can follow
 * `FLOW_QUESTIONS` directly; an empty string when none was selected, which leaves the prompt as
 * it was before these questions existed.
 */
export function renderDataPathQuestions(questions: readonly DataPathQuestion[]): string {
  if (questions.length === 0) return "";
  const body = questions.map((q) => `### ${q.title}\n\n${q.text}`).join("\n\n");
  return `

## Risks this part's added lines show

The added lines of this part contain the patterns the questions below ask about. Answer each from
the code, reading the unchanged files it points to, and record the answer as one entry of
\`contracts\`, like the questions above. When an answer shows a defect, report it as a finding as
well. A question whose pattern turns out not to apply to this code needs no entry.

${body}`;
}
