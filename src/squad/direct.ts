/**
 * Deterministic direct-dispatch task synthesis for the adaptive squad.
 *
 * When the context graph or deterministic gate already found a sharp, concrete structural hazard
 * (a guard-asymmetric sibling caller, an unheld receiver lock, an external state writer on a guarded
 * field, parser/regex code, an async gap before a destructive call, or a closed contract admitting a
 * race/window), the engine can construct the specialist's falsifiable task directly in code ($0) and
 * either bypass the $0.20 Lead LLM call (when no ambiguous multi-signal triage is needed) or pin
 * critical hazards so they cannot be crowded out by lower-priority signals.
 */
import type { Contract } from "../contracts";
import type { ContextGraph } from "../context-graph/build";
import type { FileKind, ReviewFile } from "../engine";
import { admitsWindow, DESTRUCTIVE_CALL, STRONG_TOKEN, type EscalationTier, type UnprovenClaim } from "./gate";
import type { LeadTask } from "./prompts";

export interface DirectTaskPlan {
  /** All deterministically synthesized tasks, highest priority first. */
  tasks: LeadTask[];
  /** High-precision tasks (guard asymmetry, unheld lock) that must never be crowded out even when Lead runs. */
  pinned: LeadTask[];
  /** True when the Lead call can be skipped ($0 routing) and `tasks` dispatched directly. */
  bypassLead: boolean;
}

export interface DirectTaskInput {
  tier: Exclude<EscalationTier, "light">;
  files: readonly ReviewFile[];
  graph?: ContextGraph | undefined;
  contracts: readonly Contract[];
  unproven: readonly UnprovenClaim[];
  kindOf: (path: string) => FileKind;
  maxTasks: number;
}

/** First added new-side line number in a unified diff patch matching `predicate`, or the first added line. */
function firstAddedLine(patch: string | undefined, predicate?: (line: string) => boolean): number {
  if (!patch) return 1;
  let lineNo = 0;
  let fallback = 0;
  for (const row of patch.split("\n")) {
    const hdr = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hdr) {
      lineNo = Number(hdr[1]) - 1;
      continue;
    }
    if (row.startsWith("+++") || row.startsWith("---")) continue;
    if (row.startsWith("-")) continue;
    lineNo++;
    if (row.startsWith("+")) {
      const content = row.slice(1);
      if (fallback === 0) fallback = lineNo;
      if (!predicate || predicate(content)) return lineNo;
    }
  }
  return fallback || 1;
}

const contractText = (c: Contract) =>
  [c.action, c.before_after, c.visible_effect, c.failure_mode, c.open_question].filter((t): t is string => typeof t === "string").join(" ");

/**
 * Builds deterministic specialist tasks from sharp structural signals and decides whether the Lead
 * LLM call can be bypassed altogether.
 */
export function buildDirectTaskPlan(input: DirectTaskInput): DirectTaskPlan {
  const production = input.files.filter((f) => input.kindOf(f.filename) === "code");
  const prodNames = new Set(production.map((f) => f.filename));
  const pinned: LeadTask[] = [];
  const tasks: LeadTask[] = [];
  const seenKey = new Set<string>();

  const pushTask = (task: LeadTask, pin = false) => {
    const key = `${task.playbook}\0${task.start}\0${task.other_side}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    tasks.push(task);
    if (pin) pinned.push(task);
  };

  // 1. Guard-asymmetric sibling callers of a settling call -> pinned `settle` task.
  for (const sym of input.graph?.symbols ?? []) {
    if (!prodNames.has(sym.file)) continue;
    const asym = sym.siblingCallers.find((s) => s.guardAsymmetry && s.callee !== sym.name);
    if (!asym) continue;
    const startLine = asym.ownLine ?? sym.changedLines[0] ?? sym.startLine;
    const guardHint = asym.missingGuards && asym.missingGuards.length > 0 ? ` (${asym.missingGuards.slice(0, 2).join(", ")})` : "";
    pushTask(
      {
        start: `${sym.file}:${startLine}`,
        other_side: `${asym.file}:${asym.line}`,
        playbook: "settle",
        question: `Does ${sym.name} call ${asym.callee} at ${sym.file}:${startLine} without proving the guard${guardHint} that sibling ${asym.enclosingName ?? asym.file} checks at ${asym.file}:${asym.line}?`,
        hypothesis: `${sym.name} settles/deletes via ${asym.callee} at ${sym.file}:${startLine} without checking the precondition${guardHint} guarded at ${asym.file}:${asym.line}, allowing the record/resource to be cleared while work is unfinished or failed.`,
        open_also: asym.file === sym.file ? [] : [asym.file],
      },
      true,
    );
  }

  // 2. Unheld receiver lock on a shared mutated field -> pinned `between` task.
  for (const sym of input.graph?.symbols ?? []) {
    if (!prodNames.has(sym.file) || sym.kind !== "method" || !sym.receiver) continue;
    for (const field of sym.receiver.fields) {
      const lock = field.lock;
      if (!lock || lock.changedHolds !== null || lock.heldBy.length === 0 || lock.changedUses.length === 0) continue;
      const holder = lock.heldBy[0]!;
      const startLine = sym.changedLines[0] ?? sym.startLine;
      pushTask(
        {
          start: `${sym.file}:${startLine}`,
          other_side: `${sym.receiver.file}:${holder.line}`,
          playbook: "between",
          question: `Can ${sym.name} race with ${holder.method} when accessing ${lock.changedUses.slice(0, 3).join(", ")} without holding ${field.name}?`,
          hypothesis: `${sym.name} reads/writes ${lock.changedUses[0]} without acquiring ${field.name} while ${holder.method} mutates it under ${field.name}, causing a data race or stale read.`,
          open_also: sym.receiver.file === sym.file ? [] : [sym.receiver.file],
        },
        true,
      );
    }
  }

  // 3. External state writers (cross-file or module-level mutable globals) for a field/variable tested in changed guard lines -> `settle` task.
  for (const sym of input.graph?.symbols ?? []) {
    if (!prodNames.has(sym.file)) continue;
    const writer = sym.stateWriters.find((w) => w.file !== sym.file || w.moduleVar === true);
    if (!writer) continue;
    const startLine = sym.changedLines[0] ?? sym.startLine;
    pushTask({
      start: `${sym.file}:${startLine}`,
      other_side: `${writer.file}:${writer.writeLine}`,
      playbook: "settle",
      question: `Can ${writer.enclosingName} leave ${writer.field} in an intermediate state that makes the guard in ${sym.name} take the wrong branch?`,
      hypothesis: `${writer.enclosingName} (${writer.file}:${writer.writeLine}) writes or derives ${writer.field} before an operation finishes or publishes, causing ${sym.name}'s guard to misclassify in-flight state.`,
      open_also: writer.file === sym.file ? [] : [writer.file],
    });
  }

  // 4. Closed patrol contracts whose own wording admits a window, race or silent loss -> `between` task.
  for (const c of input.contracts) {
    if (c.status === "open" || !admitsWindow(contractText(c))) continue;
    const other = c.equivalent_path?.trim() || c.evidence?.[0]?.trim() || c.location;
    pushTask({
      start: c.location,
      other_side: other,
      playbook: "between",
      question: `Does the window/race admitted in "${c.action}" allow a concrete failing interleaving?`,
      hypothesis: `Patrol noted a window/race for "${c.action}" (${c.location}): trace concurrent operations or state changes across that window and verify whether data is lost, stale or mis-targeted.`,
      open_also: [],
    });
  }

  // 5. Parser / regex / pattern code -> `spec` playbook task.
  for (const file of production) {
    if (!file.patch) continue;
    const hasRegex = file.patch.split("\n").some((row) => row.startsWith("+") && !row.startsWith("+++") && STRONG_TOKEN.test(row.slice(1)));
    if (!hasRegex) continue;
    const line = firstAddedLine(file.patch, (l) => STRONG_TOKEN.test(l));
    pushTask({
      start: `${file.filename}:${line}`,
      other_side: `${file.filename}:${line}`,
      playbook: "spec",
      question: `Does the regex/parser logic in ${file.filename} mishandle multi-character delimiters, nesting, escaping, or boundary inputs required by its grammar/spec?`,
      hypothesis: `Pattern matching or helper predicates in ${file.filename} diverge on edge inputs (e.g. double delimiters containing single delimiters, nested/escaped tokens, trailing punctuation, or empty/Unicode inputs).`,
      open_also: [],
    });
  }

  // 6. Async await followed by a destructive/settling call -> `between` playbook task.
  for (const file of production) {
    if (!file.patch) continue;
    const added = file.patch
      .split("\n")
      .filter((row) => row.startsWith("+") && !row.startsWith("+++"))
      .map((row) => row.slice(1));
    const awaitIdx = added.findIndex((l) => /\bawait\b/.test(l));
    if (awaitIdx < 0) continue;
    if (!added.slice(awaitIdx).some((l) => DESTRUCTIVE_CALL.test(l))) continue;
    const awaitLine = firstAddedLine(file.patch, (l) => /\bawait\b/.test(l));
    const destroyLine = firstAddedLine(file.patch, (l) => DESTRUCTIVE_CALL.test(l));
    pushTask({
      start: `${file.filename}:${awaitLine}`,
      other_side: `${file.filename}:${destroyLine}`,
      playbook: "between",
      question: `Can state read before the await at ${file.filename}:${awaitLine} change or be rekeyed before the destructive call at ${file.filename}:${destroyLine}?`,
      hypothesis: `State/identity is read before an await and later passed to a destructive call (delete/remove/forget/clear); a concurrent update during the await makes the destructive call target the wrong or stale entry.`,
      open_also: [],
    });
  }

  const openContracts = input.contracts.filter((c) => c.status === "open").length;
  const severeUnproven = input.unproven.filter((u) => u.severity === "blocker" || u.severity === "fix").length;
  // Bypass the Lead LLM call ONLY for ultra-high-precision structural graph hazards (`pinned`: guard-asymmetric
  // sibling callers or unheld receiver locks) when no unresolved open contracts or severe unproven claims need Lead
  // synthesis. Broader lexical or heuristic signals (`STRONG_TOKEN`, `await + destructive`, plain `stateWriters`) stay
  // behind the intelligent Lead so clean PRs can exit with `escalate: false` ($0 specialists).
  const bypassLead = pinned.length > 0 && openContracts === 0 && severeUnproven === 0;

  return {
    tasks: tasks.slice(0, Math.max(1, input.maxTasks)),
    pinned: pinned.slice(0, Math.max(1, input.maxTasks)),
    bypassLead,
  };
}
