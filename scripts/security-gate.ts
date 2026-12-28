#!/usr/bin/env bun
/**
 * The security gate CI runs before the test shards (docs/features/development-toolchain.md): it rejects
 * content a reviewer cannot see or can misread, and settings that would hand secrets to untrusted code.
 *
 *   bun scripts/security-gate.ts                    every tracked file
 *   bun scripts/security-gate.ts --base <commit>    only the tracked files that differ from <commit>
 *   bun scripts/security-gate.ts --files <path>...  only these tracked files
 *
 * The index check (no symlink, no submodule) and the workflow check always cover the whole tree.
 * Exit 0: clean. Exit 1: problems, one per line. Exit 2: it could not run.
 *
 * A string that needs one of these characters writes it as an escape (`"\u200b"`), which is visible in a diff.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export interface Problem {
  path: string;
  line?: number;
  column?: number;
  message: string;
}

export interface IndexEntry {
  mode: string;
  path: string;
}

const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|py|yml|yaml|json|toml)$/i;
const CODE_DIR = /^bin\//;
/** Files whose job is to hold sample text, so real words in other languages are expected in them. */
const SAMPLE_FILE = /(\.test\.ts|\.fixture\.ts)$|(^|\/)fixtures\//;
/** The binary types this repository tracks. A NUL byte in any other file is a problem, not a reason to skip it. */
const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".wasm", ".sqlite"]);

const SUSPECT = /[^\t\n\r -~]/gu;
/** Default_Ignorable covers zero-width characters, bidi marks, tag characters and invisible fillers. */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}]/u;
const CONTROL = /\p{Cc}/u;
const VARIATION_SELECTOR = /[\u{fe00}-\u{fe0f}\u{e0100}-\u{e01ef}]/u;
const EMOJI_BASE = /\p{Extended_Pictographic}$/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
/** Letters sample text may use. None of them can pass for an ASCII letter: no Cyrillic, Greek or fullwidth Latin. */
const SAMPLE_LETTER = /[\u{c0}-\u{ff}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function isCodeFile(path: string, text: string): boolean {
  return CODE_FILE.test(path) || CODE_DIR.test(path) || text.startsWith("#!");
}

/** What is wrong with one non-printable or non-ASCII character, or undefined when it is allowed there. */
function characterProblem(char: string, before: string, path: string, code: boolean): string | undefined {
  if (CONTROL.test(char)) return "control character";
  if (VARIATION_SELECTOR.test(char)) {
    // U+FE0F after an emoji only asks for its colour form; anywhere else a selector is invisible data.
    const emoji = char === "\u{fe0f}" && EMOJI_BASE.test(before);
    return !emoji ? "variation selector that does not follow an emoji" : undefined;
  }
  if (HIDDEN.test(char)) return "invisible or text-direction character";
  // U+2139 (the "information" emoji) is a letter to Unicode.
  if (!code || !LETTER_OR_MARK.test(char) || EMOJI_BASE.test(char)) return undefined;
  if (SAMPLE_FILE.test(path) && SAMPLE_LETTER.test(char)) return undefined;
  return "non-ASCII letter in code (it can pass for an ASCII one)";
}

export function scanText(path: string, text: string): Problem[] {
  const code = isCodeFile(path, text);
  const problems: Problem[] = [];
  let line = 1;
  let lineStart = 0;
  for (const match of text.matchAll(SUSPECT)) {
    const at = match.index;
    const message = characterProblem(match[0], text.slice(Math.max(0, at - 2), at), path, code);
    if (!message) continue;
    for (let next = text.indexOf("\n", lineStart); next !== -1 && next < at; next = text.indexOf("\n", lineStart)) {
      line++;
      lineStart = next + 1;
    }
    const hex = match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    problems.push({ path, line, column: at - lineStart + 1, message: `U+${hex} ${message}` });
  }
  return problems;
}

/** The variable that makes Claude Code load the reviewed head's CLAUDE.md as instructions (SECURITY.md). */
export const HEAD_MEMORY_VARIABLE = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD";
/** The files that explain the variable, test that it is never passed, or are this gate. */
const MAY_NAME_VARIABLE = new Set([
  "SECURITY.md",
  "docs/providers/claude-code.md",
  "scripts/security-gate.ts",
  "scripts/security-gate.test.ts",
  "src/providers/claude-code.test.ts",
  "test/provider-isolation.test.ts",
]);

export function scanVariable(path: string, text: string): Problem[] {
  if (MAY_NAME_VARIABLE.has(path) || !text.includes(HEAD_MEMORY_VARIABLE)) return [];
  const line = text.slice(0, text.indexOf(HEAD_MEMORY_VARIABLE)).split("\n").length;
  return [{ path, line, message: `${HEAD_MEMORY_VARIABLE} may be named only in the files that document or test it` }];
}

export function scanFile(path: string, bytes: Uint8Array): Problem[] {
  if (BINARY_EXTENSIONS.has(extname(path).toLowerCase()) && bytes.includes(0)) return [];
  let text: string;
  try {
    // ignoreBOM keeps a byte order mark in the text, so the scan sees it.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return [{ path, message: "not valid UTF-8, so it cannot be checked" }];
  }
  return [...scanText(path, text), ...scanVariable(path, text)];
}

/** Entries of `git ls-files -s -z`: `<mode> <object> <stage>\t<path>`. */
export function parseIndex(output: string): IndexEntry[] {
  return output
    .split("\0")
    .filter(Boolean)
    .map((record) => ({ mode: record.slice(0, record.indexOf(" ")), path: record.slice(record.indexOf("\t") + 1) }));
}

const isRegular = (entry: IndexEntry) => entry.mode === "100644" || entry.mode === "100755";

export function checkIndex(entries: IndexEntry[]): Problem[] {
  const kinds: Record<string, string> = { "120000": "symlink", "160000": "submodule" };
  return entries.flatMap((entry) => [
    ...(isRegular(entry) ? [] : [{ path: entry.path, message: `${kinds[entry.mode] ?? "not a regular file"} (mode ${entry.mode})` }]),
    ...scanText(entry.path, entry.path).map(({ path, message }) => ({ path, message: `file name has ${message}` })),
  ]);
}

const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const FORBIDDEN_TRIGGERS = ["pull_request_target", "workflow_run"];

/** The event names under `on:`, read as YAML so quoting or an escape cannot hide one. */
function triggersOf(parsed: unknown): string[] {
  const docs = Array.isArray(parsed) ? parsed : [parsed];
  const triggers: string[] = [];
  for (const doc of docs) {
    const on = (doc as { on?: unknown } | null)?.on;
    if (Array.isArray(on)) triggers.push(...on.map(String));
    else if (on && typeof on === "object") triggers.push(...Object.keys(on));
    else if (on !== undefined) triggers.push(String(on));
  }
  return triggers;
}

export function checkWorkflow(path: string, text: string): Problem[] {
  const problems: Problem[] = [];
  const reject = (trigger: string, line?: number) =>
    problems.push({ path, line, message: `${trigger} runs with this repository's secrets on untrusted input` });
  // The text as well as the parsed document: a use of the event anywhere outside a comment needs a look.
  text.split("\n").forEach((content, i) => {
    if (content.trimStart().startsWith("#")) return;
    for (const trigger of FORBIDDEN_TRIGGERS) if (new RegExp(`\\b${trigger}\\b`).test(content)) reject(trigger, i + 1);
  });
  try {
    const parsed = Bun.YAML.parse(text);
    const seen = new Set(triggersOf(parsed));
    if (problems.length === 0) for (const trigger of FORBIDDEN_TRIGGERS) if (seen.has(trigger)) reject(trigger);
    if (Array.isArray(parsed)) problems.push({ path, message: "multi-document YAML workflow is not allowed" });
  } catch {
    problems.push({ path, message: "not valid YAML, so its triggers cannot be checked" });
  }
  return problems;
}

/** `path:line:column: message`, in printable ASCII only: a hostile file name must not write to the CI log. */
export function format({ path, line, column, message }: Problem): string {
  const place = [path.replace(/[^ -~]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`), line, column].filter((p) => p !== undefined);
  return `${place.join(":")}: ${message}`;
}

function git(root: string, args: string[]): string {
  const out = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`git ${args[0]} failed: ${out.stderr?.trim() || out.error?.message}`);
  return out.stdout;
}

/** The paths to scan, or undefined for all of them. */
function selectedPaths(root: string, args: string[]): string[] | undefined {
  if (args.length === 0) return undefined;
  if (args[0] === "--files" && args.length > 1) return args.slice(1);
  if (args[0] === "--base" && args.length === 2) {
    const base = git(root, ["rev-parse", "--verify", "--end-of-options", `${args[1]}^{commit}`]).trim();
    return git(root, ["diff", "--name-only", "--no-renames", "-z", "--diff-filter=d", base, "--"]).split("\0").filter(Boolean);
  }
  throw new Error("usage: security-gate.ts [--base <commit> | --files <path>...]");
}

export function runGate(root: string, args: string[] = []): { problems: Problem[]; scanned: number } {
  const entries = parseIndex(git(root, ["ls-files", "-s", "-z"]));
  if (entries.length === 0) throw new Error("git lists no tracked file");
  // A symlink is reported by checkIndex and never followed. A file deleted but not staged has nothing to read.
  const readable = new Set(entries.filter((e) => isRegular(e) && existsSync(join(root, e.path))).map((e) => e.path));
  const selected = selectedPaths(root, args) ?? [...readable];
  const tracked = new Set(entries.map((e) => e.path));
  const unknown = selected.filter((path) => !tracked.has(path));
  if (unknown.length > 0) throw new Error(`not a tracked file: ${unknown.join(", ")}`);
  const paths = selected.filter((path) => readable.has(path));
  const problems = [
    ...checkIndex(entries),
    ...[...readable].filter((p) => WORKFLOW_FILE.test(p)).flatMap((p) => checkWorkflow(p, readFileSync(join(root, p), "utf8"))),
    ...paths.flatMap((p) => scanFile(p, readFileSync(join(root, p)))),
  ];
  return { problems, scanned: paths.length };
}

const MAX_PRINTED = 100;

function main(args: string[]): number {
  try {
    const { problems, scanned } = runGate(join(import.meta.dir, ".."), args);
    for (const problem of problems.slice(0, MAX_PRINTED)) console.error(format(problem));
    if (problems.length > MAX_PRINTED) console.error(`... and ${problems.length - MAX_PRINTED} more`);
    console.error(problems.length === 0 ? `security gate: ok (${scanned} files)` : `security gate: ${problems.length} problem(s)`);
    return problems.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`security gate: ${(error as Error).message}`);
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
