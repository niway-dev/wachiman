/**
 * A contract that changes while something else may still hold the old one (docs/features/review-questions.md,
 * "State questions").
 *
 * Trigger, over one production source or schema file:
 * - a removed exported declaration or schema field that no added line repeats (changed, renamed or removed);
 * - an added union or enum member that is not a moved line;
 * - a status code that replaces another one;
 * - an environment key that is removed or renamed;
 * - a migration statement that drops, renames or retypes.
 */
import { CODE_FILE, codeLines } from "./source-lines";
import { isSource } from "./state-source";
import type { DataPathQuestion } from "./types";

const EXTENSIONS = new RegExp(`${CODE_FILE.source}|\\.(?:proto|graphql|gql|prisma|sql)$`, "i");

interface Language {
  files: RegExp;
  /** Lines that declare something another file can depend on. */
  declarations: RegExp[];
  /** Lines that add one more case to a closed set. */
  members: RegExp[];
}

const LANGUAGES: Language[] = [
  {
    files: /\.(?:[cm]?[jt]sx?|vue|svelte)$/i,
    declarations: [
      /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\s|interface\s|type\s+\w|enum\s)/,
      /^\s*export\s+const\s+\w+(?:\s*:[^=]{0,200})?\s*=\s*(?:async\s*)?(?:\(|function\b|\w+\s*=>)/,
      /^\s*public\s+(?:(?:async|static)\s+){0,2}\w+\s*\(/,
      /^\s*\w+\??\s*:\s*z\./,
    ],
    members: [/^\s*\|\s*["'][\w.:-]+["']\s*;?\s*$/, /^\s*[A-Z]\w*\s*=\s*(?:["'][\w.:-]*["']|\d+)\s*,\s*$/],
  },
  {
    files: /\.py$/i,
    declarations: [/^\s*(?:async\s+)?def\s+(?!_)\w+\s*\(/],
    members: [/^\s+[A-Z][A-Z0-9_]*\s*=\s*(?:auto\(\)|["'][\w.:-]*["'])\s*$/],
  },
  {
    files: /\.go$/i,
    declarations: [/^func\s+(?:\([^)]{0,80}\)\s*)?[A-Z]\w*\s*[([]/, /`[^`]{0,120}\bjson:"/],
    members: [/^\s*[A-Z]\w*\s+[A-Z]\w*\s*=\s*(?:"[\w.:-]*"|\d+)\s*$/],
  },
  {
    files: /\.(?:java|kt|cs)$/i,
    declarations: [
      /^\s*(?:public|protected)\s+(?:(?:static|final|abstract|synchronized|default)\s+){0,3}(?:[\w<>[\],.?]+\s+){0,4}\w+\s*[({]/,
      /^\s*(?:public\s+)?(?:record|interface|enum|class)\s+\w/,
    ],
    members: [/^\s*[A-Z][A-Z0-9_]+\s*(?:\([^()]{0,80}\))?\s*,\s*$/],
  },
  {
    files: /\.rb$/i,
    declarations: [/^\s*def\s+(?:self\.)?[a-z]\w*/, /^\s*(?:enum|attribute|attr_accessor|attr_reader)\s+:?\w/],
    members: [],
  },
  { files: /\.proto$/i, declarations: [/^\s*(?:(?:repeated|optional)\s+)?[\w.<>, ]{1,60}\s+\w+\s*=\s*\d+/, /^\s*rpc\s+\w/], members: [] },
  { files: /\.(?:graphql|gql)$/i, declarations: [/^\s*\w+\s*(?:\([^()]{0,200}\))?\s*:\s*[[\w]/], members: [] },
  { files: /\.prisma$/i, declarations: [/^\s*\w+\s+[A-Z]\w*[?[\]]*(?:\s|$)/], members: [] },
];

const MIGRATION = /\b(?:DROP\s+(?:COLUMN|TABLE)|RENAME\s+(?:COLUMN|TO)\b|ALTER\s+COLUMN|MODIFY\s+COLUMN)/i;
const STATUS =
  /\b(?:status|statusCode|status_code|sendStatus|WriteHeader|head)\b[\s:=(]{1,3}([1-5]\d\d)\b|\bhttp\.Status(\w+)|\bHttpStatus(?:Code)?\.(\w+)|\bstatus:\s*:(\w+)/g;
const ENV_KEY =
  /\bprocess\.env(?:\.|\[["'])(\w+)|\bos\.(?:getenv|environ\.get|Getenv|LookupEnv)\(\s*["'](\w+)|\bos\.environ\[["'](\w+)|\bSystem\.getenv\(\s*"(\w+)|\bENV(?:\.fetch\(|\[)\s*["'](\w+)/g;

const normalise = (line: string) =>
  line
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s?[{:;,]$/, "");

function captured(lines: readonly string[], pattern: RegExp): Set<string> {
  const out = new Set<string>();
  for (const line of lines) for (const m of line.matchAll(pattern)) out.add(m.slice(1).find((g) => g !== undefined)!);
  return out;
}

function applies(addedLines: string[], filename: string, removedLines: string[] = []): boolean {
  if (!isSource(filename, EXTENSIONS)) return false;
  const added = codeLines(addedLines);
  if (added.some((line) => MIGRATION.test(line))) return true;
  const removed = codeLines(removedLines);
  const language = LANGUAGES.find((l) => l.files.test(filename));
  if (language) {
    const addedSet = new Set(added.map(normalise));
    const removedSet = new Set(removed.map(normalise));
    const matches = (patterns: RegExp[], line: string) => patterns.some((p) => p.test(line));
    if (removed.some((line) => matches(language.declarations, line) && !addedSet.has(normalise(line)))) return true;
    if (added.some((line) => matches(language.members, line) && !removedSet.has(normalise(line)))) return true;
  }
  const oldStatus = captured(removed, STATUS);
  if (oldStatus.size > 0 && [...captured(added, STATUS)].some((code) => !oldStatus.has(code))) return true;
  const newKeys = captured(added, ENV_KEY);
  return [...captured(removed, ENV_KEY)].some((key) => !newKeys.has(key));
}

export const QUESTION: DataPathQuestion = {
  id: "contract-sibling",
  title: "Who still expects the old contract",
  text: "For each exported signature, return shape, status code, enum or union member, config key or schema field these lines change, add or remove: search the unchanged files for every consumer, sibling implementation (other providers, adapters, clients, handlers of the same interface), exhaustive switch or mapping, serialised data, and document or example that states the contract. Name each one that still has the old version and what it does with the new value. Report a finding only with that file and line.",
  applies,
  escalates: false,
};
