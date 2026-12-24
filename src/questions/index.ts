/**
 * The data-path questions and the rule that picks them per batch (see docs/features/review-questions.md).
 *
 * A question is asked of a batch only when one of the batch's files shows its pattern in the
 * lines the pull request adds, so a batch without the pattern pays nothing. The choice is made
 * by the engine from text, never by the model.
 */
import type { ReviewFile } from "../engine";
import { addedLinesOf, removedLinesOf } from "../evidence";
import { QUESTION as asyncLifecycle } from "./async-lifecycle";
import { QUESTION as authTrustBoundary } from "./auth-trust-boundary";
import { QUESTION as boundedWait } from "./bounded-wait";
import { QUESTION as contractSibling } from "./contract-sibling";
import { QUESTION as destructiveStep } from "./destructive-step";
import { QUESTION as effectiveConfiguration } from "./effective-configuration";
import { QUESTION as errorChannelPreservation } from "./error-channel-preservation";
import { QUESTION as hookDependencies } from "./hook-dependencies";
import { QUESTION as identicalBranches } from "./identical-branches";
import { QUESTION as logErrorReturnSuccess } from "./log-error-return-success";
import { QUESTION as outcomeAccounting } from "./outcome-accounting";
import { QUESTION as overlappingCalls } from "./overlapping-calls";
import { QUESTION as perItemWork } from "./per-item-work";
import { QUESTION as readErrorAsEmpty } from "./read-error-as-empty";
import { QUESTION as routeAuthSibling } from "./route-auth-sibling";
import { QUESTION as secretRedaction } from "./secret-redaction";
import { QUESTION as snapshotFreshness } from "./snapshot-freshness";
import { QUESTION as staleWriteBack } from "./stale-write-back";
import { QUESTION as stateWriteOrdering } from "./state-write-ordering";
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
 * The questions behind `WACHIMAN_EXP_OBLIGATIONS`, measured with the rest of that switch as one intervention
 * (docs/features/review-questions.md, "Obligations"). Asked only when the switch is on, after the registered ones and
 * before the `WACHIMAN_EXP_QUESTIONS` pair, in this order. None escalates the squad gate on its own.
 */
export const OBLIGATION_QUESTIONS: readonly DataPathQuestion[] = [
  effectiveConfiguration,
  outcomeAccounting,
  snapshotFreshness,
  errorChannelPreservation,
];

/**
 * The questions behind `WACHIMAN_EXP_STATE_QUESTIONS` (docs/features/review-questions.md, "State questions"), from the
 * most specific to the broadest. That order decides which ones a batch keeps when more than STATE_MAX fire. None
 * escalates the squad gate on its own.
 */
export const STATE_QUESTIONS: readonly DataPathQuestion[] = [
  identicalBranches,
  routeAuthSibling,
  hookDependencies,
  contractSibling,
  asyncLifecycle,
  stateWriteOrdering,
];
/** The most state questions one batch is asked. */
export const STATE_MAX = 3;
/** The most bytes the state questions, their locations and the note about the ones left out add to a prompt. */
export const STATE_SECTION_BYTES = 3_500;
/** Kept free for the note about the questions left out. */
const NOTE_BYTES = 300;
const MAX_LOCATIONS = 3;
const MAX_PATH = 160;

/** A path or `path:line` as it may appear in a prompt bullet: no line breaks, backticks or angle brackets. */
const promptPath = (text: string) => text.replace(/[\r\n`<>]/g, "");

interface ChangedLines {
  filename: string;
  lines: string[];
  removed: string[];
  patch?: string;
}

/** The head line number of each added line, in the order `addedLinesOf` returns them. */
function headLineNumbers(patch: string): number[] {
  const out: number[] = [];
  let next = 0;
  for (const row of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
    if (hunk) next = Number(hunk[1]);
    else if (row.startsWith("+")) out.push(next++);
    else if (!row.startsWith("-") && !row.startsWith("\\")) next++;
  }
  return out;
}

/** `question` with the places it was seen appended to its text, when it can name them. */
function located(question: DataPathQuestion, files: readonly ChangedLines[]): DataPathQuestion {
  if (!question.locate) return question;
  const places = files.flatMap((f) => {
    const found = question.locate!(f.lines, f.filename);
    if (found.length === 0) return [];
    const numbers = headLineNumbers(f.patch ?? "");
    return found.map((i) => `\`${promptPath(f.filename).slice(0, MAX_PATH)}:${numbers[i] ?? "?"}\``);
  });
  if (places.length === 0) return question;
  const more = places.length > MAX_LOCATIONS ? ` and ${places.length - MAX_LOCATIONS} more` : "";
  return { ...question, text: `${question.text}\nSeen at: ${places.slice(0, MAX_LOCATIONS).join(", ")}${more}.` };
}

/**
 * The state questions of one batch: at most STATE_MAX and at most STATE_SECTION_BYTES, the most specific first. The
 * last one kept says which ones were left out.
 */
function stateQuestionsFor(files: readonly ChangedLines[]): DataPathQuestion[] {
  const fired = STATE_QUESTIONS.filter((q) =>
    files.some((f) => (f.lines.length > 0 || f.removed.length > 0) && q.applies(f.lines, f.filename, f.removed)),
  );
  const kept: DataPathQuestion[] = [];
  const left: string[] = [];
  let bytes = 0;
  for (const candidate of fired) {
    const question = kept.length < STATE_MAX ? located(candidate, files) : candidate;
    const size = Buffer.byteLength(`\n\n### ${question.title}\n\n${question.text}`);
    if (kept.length < STATE_MAX && bytes + size <= STATE_SECTION_BYTES - NOTE_BYTES) {
      kept.push(question);
      bytes += size;
    } else left.push(question.id);
  }
  const last = kept.at(-1);
  if (last && left.length > 0) {
    const note = `Left out to keep this prompt short: ${left.length} more risk question${left.length === 1 ? "" : "s"} matched this part (${left.join(", ")}).`;
    kept[kept.length - 1] = { ...last, text: `${last.text}\n\n${note}` };
  }
  return kept;
}

/**
 * The questions that apply to at least one of `files`, each once, in registry order, then (with `obligations`) the
 * ones behind `WACHIMAN_EXP_OBLIGATIONS`, then (with `experimental`) the ones behind `WACHIMAN_EXP_QUESTIONS`, then
 * (with `state`) at most STATE_MAX of the ones behind `WACHIMAN_EXP_STATE_QUESTIONS`. A file with no patch (binary, or
 * too large for GitHub to send) has no changed lines and selects nothing.
 */
export function selectQuestions(files: ReviewFile[], experimental = false, obligations = false, state = false): DataPathQuestion[] {
  const changed: ChangedLines[] = files.map((f) => ({
    filename: f.filename,
    lines: addedLinesOf(f.patch),
    removed: state ? removedLinesOf(f.patch) : [],
    ...(f.patch !== undefined ? { patch: f.patch } : {}),
  }));
  const pool = [...QUESTIONS, ...(obligations ? OBLIGATION_QUESTIONS : []), ...(experimental ? EXPERIMENTAL_QUESTIONS : [])];
  const selected = pool.filter((q) => changed.some((f) => f.lines.length > 0 && q.applies(f.lines, f.filename)));
  return state ? [...selected, ...stateQuestionsFor(changed)] : selected;
}

/** What a question's `obligations()` reads of each file. */
function questionInputs(files: readonly ReviewFile[]): QuestionFileInput[] {
  return files.map((f) => ({
    filename: f.filename,
    addedLines: addedLinesOf(f.patch),
    ...(f.patch !== undefined ? { patch: f.patch } : {}),
  }));
}

/**
 * Expands selected questions into independently checkable obligations for `files`. With `split` off
 * (`WACHIMAN_EXP_OBLIGATIONS` off) or for a question without `obligations()`, each question yields one obligation
 * with its own `id`, `title` and `text`, which is what the engine recorded before obligations existed.
 */
export function resolveObligations(
  questions: readonly DataPathQuestion[],
  files: readonly ReviewFile[],
  split = false,
): ResolvedObligation[] {
  const inputs = split ? questionInputs(files) : [];
  const out: ResolvedObligation[] = [];
  for (const q of questions) {
    const parts = (split ? q.obligations?.(inputs) : undefined) ?? [];
    if (parts.length > 0) {
      for (const ob of parts) out.push({ ...ob, questionId: q.id, isSplit: true });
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
    const where = ob.locations?.length ? ` (${ob.locations.map(promptPath).join(", ")})` : "";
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
  const inputs = files ? questionInputs(files) : undefined;
  let hasSplitObligations = false;
  const body = questions
    .map((q) => {
      const split = inputs ? (q.obligations?.(inputs) ?? []) : [];
      if (split.length === 0) return `### ${q.title}\n\n${q.text}`;
      hasSplitObligations = true;
      const items = split.map((ob) => {
        const where = ob.locations?.length ? ` (${ob.locations.map(promptPath).join(", ")})` : "";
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
