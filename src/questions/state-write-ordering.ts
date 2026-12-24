/**
 * State written in code that can stop half way (docs/features/review-questions.md, "State questions").
 *
 * Trigger, over one production source file's added lines: a write to shared or persisted state (a setter, a store,
 * database, cache or file write, a field or ref assignment) and, within WINDOW lines of it in the same function, a
 * sign that the function can be interrupted or runs twice (an await, a promise chain, error handling, a retry, a
 * subscription or callback). Constructor assignments do not count as writes.
 */
import { indentOf } from "./source-lines";
import { isSource, maskedCode } from "./state-source";
import type { DataPathQuestion } from "./types";

const WINDOW = 15;

const SETTER = /\bset(?!Timeout\b|Interval\b|Immediate\b|Attribute\b|Header\b|RequestHeader\b)[A-Z]\w*\s*\(/;
const STORE_WRITE =
  /\b\w*(?:db|store|repo|repository|cache|redis|session|state|client|collection|table|prisma|tx|dao|entityManager|storage|model)(?:\.\w+){0,3}\.(?:save\w*|insert\w*|update\w*|upsert\w*|delete\w*|remove\w*|create\w*|put\w*|set\w*|add|merge|destroy\w*|write\w*)\s*\(/i;
const ANY_RECEIVER_WRITE =
  /\.(?:saveAll|saveAndFlush|upsert|persist|commit|setItem|Store|update_all|update_columns?|update_attributes)\s*\(|\.(?:save|save!|update!|destroy!)(?![\w!])|\b(?:writeFile\w*|os\.WriteFile|File\.write|Files\.write\w*)\s*\(/;
const SQL_WRITE = /\b(?:INSERT\s+INTO|UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM)\b/;
/** A field, instance variable or ref assignment: `this.x =`, `self.x =`, `@x =`, `ref.current =`, `job.status =`. */
const FIELD_WRITE =
  /(?:\b(?:this|self)(?:\.\w+){1,4}|^\s*@\w+|\.current|^\s*(?!module\.|exports\.)[a-z]\w*(?:\.\w+){1,3})\s*(?:(?:[+\-*/|&]|\|\||&&|\?\?)?=(?![=>~])|\+\+|--)/;

const INTERRUPTIBLE =
  /\bawait\b|\.(?:then|catch|finally)\s*\(|\btry\b\s*[{(:]|\bcatch\b\s*[({]|\bexcept\b|\brescue\b|\bensure\b|\bfinally\b|\berr\s*!=\s*nil|\bretr(?:y|ies|ying)\b|\battempts?\b|\bbackoff\b|\.(?:on|once)\s*\(\s*"|\b(?:addEventListener|subscribe|callback|onMessage|onSuccess|onError|onSettled|onComplete|onClose)\b|\bgo\s+func\b|\brecover\(\)/i;

const FUNCTION_HEADER =
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\b|def\b|func\b)|^\s*(?:export\s+)?(?:const|let)\s+\w+\s*=\s*(?:async\s*)?\(|^\s*(?:(?:public|private|protected|static|async|override|final|synchronized)\s+)+(?:[\w<>[\],.?]+\s+){0,3}\w+\s*\(|^\s*(?:async\s+)?(?!(?:if|for|while|switch|catch|return|else|synchronized)\b)\w+\s*\([^;=()]*\)\s*(?::\s*[\w<>[\]|. ]+)?\{\s*$|^\s*constructor\s*\(/;
const CONSTRUCTOR =
  /^\s*(?:(?:public|private|protected)\s+)?(?:constructor\b|def\s+(?:__init__|initialize)\b)|^\s*(?:public|private|protected)\s+[A-Z]\w*\s*\(/;

function applies(addedLines: string[], filename: string): boolean {
  if (!isSource(filename)) return false;
  let constructing = false;
  let constructorIndent = 0;
  let lastWrite = -Infinity;
  let lastCue = -Infinity;
  for (const [i, line] of maskedCode(addedLines).entries()) {
    if (line === "") continue;
    if (FUNCTION_HEADER.test(line) || CONSTRUCTOR.test(line)) {
      const isConstructor = CONSTRUCTOR.test(line);
      // A callback declared inside a function belongs to it; only a header at the margin or a sibling one starts over.
      if (isConstructor || indentOf(line) <= constructorIndent || indentOf(line) === 0) lastWrite = lastCue = -Infinity;
      constructing = isConstructor;
      constructorIndent = indentOf(line);
    }
    const writes =
      SETTER.test(line) ||
      STORE_WRITE.test(line) ||
      ANY_RECEIVER_WRITE.test(line) ||
      SQL_WRITE.test(addedLines[i]!) ||
      (!constructing && FIELD_WRITE.test(line));
    if (writes) lastWrite = i;
    if (INTERRUPTIBLE.test(line)) lastCue = i;
    if (i - lastWrite <= WINDOW && i - lastCue <= WINDOW) return true;
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "state-write-ordering",
  title: "State written around a wait, a failure or a second caller",
  text: "For each write of shared or persisted state these lines add or change (a setter, a store, database or cache write, a field or ref), read the whole function and check: what stays written on an early return or a thrown error; what a failure between two writes leaves half done, and whether a retry repeats a write; what a second concurrent call or a late callback overwrites; and which reader sees the old value, or the new one before it is true. Report a finding only with the interleaving or failure and the line that reads the wrong value.",
  applies,
  escalates: false,
};
