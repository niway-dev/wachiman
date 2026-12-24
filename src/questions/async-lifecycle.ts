/**
 * Cancellation, subscriptions, locks, threads and timers that are added or removed
 * (docs/features/review-questions.md, "State questions").
 *
 * Deliberately narrow: an await or a one-shot `setTimeout` is not a signal. A line that only moved (the same text is
 * added and removed) does not count.
 */
import { isSource, maskedCode } from "./state-source";
import type { DataPathQuestion } from "./types";

const SIGNAL = new RegExp(
  [
    String.raw`\bnew\s+AbortController\b|\.(?:abort|cancel|interrupt)\s*\(|\bcancel\(\)`,
    String.raw`\.(?:subscribe|unsubscribe)\s*\(|\b(?:addEventListener|removeEventListener)\s*\(`,
    String.raw`\b(?:setInterval|clearInterval|clearTimeout|scheduleAtFixedRate|scheduleWithFixedDelay)\s*\(`,
    String.raw`\bcontext\.With(?:Cancel|Timeout|Deadline)\w*\s*\(|\btime\.(?:NewTicker|NewTimer|AfterFunc|Tick)\b`,
    String.raw`\.(?:Lock|Unlock|RLock|RUnlock|lock|unlock|tryLock|acquire|release)\s*\(|\bsynchronized\s*[({]|\.synchronize\b`,
    String.raw`\basyncio\.(?:create_task|ensure_future|Lock|Semaphore)\b|\bthreading\.(?:Thread|Timer|Lock|RLock)\b`,
    String.raw`\bwith\s+(?:\w+\.)*\w*lock\w*\s*:`,
    String.raw`\bnew\s+(?:Thread|Timer|Worker)\b|\bExecutors\.\w+|\bThread\.new\b`,
  ].join("|"),
);
const GOROUTINE = /^\s*go\s+(?:func\b|[\w.]+\s*\()/;
/** `void f()` at the start of a line is a promise nobody awaits; in Java it would be a method, so JS and TS only. */
const FLOATING = /^\s*void\s+[\w$]+(?:\??\.[\w$]+)*\s*\(/;

function signals(lines: string[], filename: string): string[] {
  const go = filename.endsWith(".go");
  const js = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(filename);
  return maskedCode(lines)
    .filter((line) => SIGNAL.test(line) || (go && GOROUTINE.test(line)) || (js && FLOATING.test(line)))
    .map((line) => line.trim());
}

function applies(addedLines: string[], filename: string, removedLines: string[] = []): boolean {
  if (!isSource(filename)) return false;
  const added = signals(addedLines, filename);
  const removed = signals(removedLines, filename);
  const addedText = new Set(addedLines.map((l) => l.trim()));
  const removedText = new Set(removedLines.map((l) => l.trim()));
  return (
    added.some((line) => !removedText.has(line) && !removed.includes(line)) ||
    removed.some((line) => !addedText.has(line) && !added.includes(line))
  );
}

export const QUESTION: DataPathQuestion = {
  id: "async-lifecycle",
  title: "Who releases it, and what a late completion does",
  text: "For each cancellation, subscription, lock, goroutine or thread, timer or un-awaited promise these lines add or remove, check from the code: who cancels or releases it on every exit path (success, early return, error, teardown, a restart of the same operation); whether anything waits for it or reads its error; and what its completion does when it arrives after the caller has gone or after a newer run started. Report a finding only with the path that leaks, deadlocks or applies a stale result.",
  applies,
  escalates: false,
};
