/**
 * A review question asked only of batches whose added lines show the pattern it targets.
 * The engine selects questions per batch with `applies`, so a batch without the pattern pays nothing.
 */

export interface QuestionFileInput {
  filename: string;
  addedLines: string[];
  patch?: string;
}

/**
 * One independently accountable sub-obligation of a data-path question.
 * Answering or finding a defect in one obligation never closes another obligation of the same question.
 */
export interface QuestionObligation {
  /** Stable kebab-case identifier, e.g. `secret-redaction:representation`. */
  id: string;
  /** Short heading for this obligation. */
  title: string;
  /** Concise, concrete check Patrol must answer independently. */
  check: string;
  /** Optional synthetic boundary witnesses built deterministically without executing PR code. */
  witnesses?: string[];
  /** Optional repository-relative file paths (or `path:line`) where this obligation fired. */
  locations?: string[];
  /** Optional keywords used by engine attribution to match Patrol's findings/contracts to this obligation. */
  keywords?: string[];
}

export interface DataPathQuestion {
  /** Kebab-case, stable: used in logs and tests. */
  id: string;
  /** One short line, used as the question's heading in the prompt. */
  title: string;
  /** The question itself: at most 120 words, plain prose, no markdown heading. */
  text: string;
  /**
   * True when this batch's added lines (without the leading "+") in `filename` show the pattern. `removedLines`
   * (without the leading "-") is read only by the questions behind `WACHIMAN_EXP_STATE_QUESTIONS`.
   */
  applies(addedLines: string[], filename: string, removedLines?: string[]): boolean;
  /**
   * Optional: the indices into `addedLines` where the pattern shows. Read only with `WACHIMAN_EXP_STATE_QUESTIONS`,
   * which names those places (`path:line`) under the question.
   */
  locate?(addedLines: string[], filename: string): number[];
  /**
   * Optional: split this question into independently checkable obligations for the batch's files. Read only with
   * `WACHIMAN_EXP_OBLIGATIONS`; `[]` keeps the whole `text`. Only applicable obligations are rendered, each with
   * optional synthetic witnesses.
   */
  obligations?(files: readonly QuestionFileInput[]): QuestionObligation[];
  /**
   * Whether firing this question escalates `assessEscalation` from `light` to `standard`.
   * Defaults to `true` when omitted; `false` keeps the question Patrol-guided so it does not
   * trigger a Squad Lead call on its own (open contracts and unproven ledger claims still escalate).
   */
  escalates?: boolean;
}
