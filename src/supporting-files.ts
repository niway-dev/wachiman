import type { ReviewFile } from "./engine";
import { matchPathRule, type PathRule } from "./repo-settings";

/**
 * Which files of a change are supporting context for `WACHIMAN_EXP_ONE_READER=code-first` (docs/features/patrol.md): tests and prose.
 * It is separate from `fileKind`, which orders batches and scores risk, and counts styles and messages as documentation. A mistake here
 * hides a file from the five questions, so whatever is not plainly a test or prose is code.
 */
const TESTS = [
  /(^|\/)(__tests__|__mocks__|__snapshots__|tests?|e2e|fixtures|testdata)\//,
  /(^|\/)[A-Za-z0-9]+Tests\//,
  // Not `openapi.spec.yaml`: a specification in a data format is a contract.
  /[._-](test|spec)s?\.(?!ya?ml$|json$|toml$|proto$)[^/]+$/,
  /(^|\/)test[_-][^/]*$/,
  /[a-z0-9]Tests?\.[a-z]+$/,
  /(^|\/)conftest\.py$/,
  /\.snap$/,
];
/** `.txt` is prose only under `docs/`: elsewhere it is `requirements.txt` or `CMakeLists.txt`. */
const PROSE = [/\.(md|mdx|rst|adoc)$/i, /(^|\/)docs\/.*\.txt$/];
/** Markdown that a program or an agent executes is code: prompts, skills, agent definitions and instructions. */
const PRODUCT_MARKDOWN = [
  /(^|\/)(prompts?|skills?|agents?|commands?|\.claude|\.agents|\.cursor|\.github)\//i,
  /(^|\/)(SKILL|CLAUDE|AGENTS|GEMINI)\.md$/i,
];

export function isSupportingPath(path: string): boolean {
  if (TESTS.some((r) => r.test(path))) return true;
  return PROSE.some((r) => r.test(path)) && !PRODUCT_MARKDOWN.some((r) => r.test(path));
}

/** A file one of the maintainer's path rules names is always code: they asked for it to be read. */
export const isSupporting = (f: ReviewFile, rules?: readonly PathRule[]): boolean =>
  isSupportingPath(f.filename) && !matchPathRule(f.filename, rules, f.previous_filename);

/** The most characters of supporting diff that stay in the prompt; above it, all of it goes to a file the reader opens when it needs it. */
export const SUPPORTING_DIFF_CHARS = 40_000;

export interface SupportingSplit {
  code: ReviewFile[];
  supporting: ReviewFile[];
  /** The supporting diff is not in the prompt but in `supporting.diff`. Never when there is no code: then it is the review. */
  spilled: boolean;
}

export function splitSupporting(files: readonly ReviewFile[], rules?: readonly PathRule[]): SupportingSplit {
  const supporting = files.filter((f) => isSupporting(f, rules));
  const code = files.filter((f) => !supporting.includes(f));
  const chars = supporting.reduce((n, f) => n + (f.patch?.length ?? 0), 0);
  return { code, supporting, spilled: code.length > 0 && chars > SUPPORTING_DIFF_CHARS };
}

const stemOf = (path: string) =>
  (path.split("/").pop() ?? "")
    .replace(/\..*$/, "")
    .replace(/^test[_-]|[_-](test|spec)s?$|Tests?$/g, "")
    .toLowerCase();

/** How much a supporting file belongs with a code file: the file it is named after first, then the directories they share. */
export function closeness(supporting: string, code: string): number {
  const a = supporting.split("/").slice(0, -1);
  const b = code.split("/").slice(0, -1);
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  return (stemOf(supporting) !== "" && stemOf(supporting) === stemOf(code) ? 100 : 0) + shared;
}
