/**
 * docs/features/runtime-and-dependencies.md: `chalk` and `@clack/prompts` are for the terminal screens only.
 * The review engine and the providers handle the API key and run in GitHub Actions without a
 * `node_modules`, so they must never import either package, directly or through another module.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SRC = join(ROOT, "src");
/** The approved UI packages, and the packages they pull in. */
const UI_PACKAGE = /^(chalk|@clack\/[\w-]+|sisteransi|fast-wrap-ansi|fast-string-width|fast-string-truncated-width)(\/|$)/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "fixtures" ? [] : sourceFiles(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

/** Every module specifier a file loads, with how: a static import, or a dynamic import()/require(). */
function specifiers(file: string): { spec: string; kind: "static" | "dynamic" }[] {
  return specifiersOf(readFileSync(file, "utf8"));
}

function specifiersOf(source: string): { spec: string; kind: "static" | "dynamic" }[] {
  const text = source
    // Comments are not imports.
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const found: { spec: string; kind: "static" | "dynamic" }[] = [];
  for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']/gm)) {
    if (!m[2]) found.push({ spec: m[3], kind: "static" });
  }
  for (const m of text.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) found.push({ spec: m[1], kind: "dynamic" });
  return found;
}

function resolveLocal(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  return [`${base}.ts`, join(base, "index.ts"), base].find((p) => existsSync(p) && statSync(p).isFile());
}

/** Files reachable from `roots` through static imports only (what loads when the root loads). */
function staticClosure(roots: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { spec, kind } of specifiers(file)) {
      if (kind === "static" && spec.startsWith(".")) {
        const next = resolveLocal(file, spec);
        if (next) queue.push(next);
      }
    }
  }
  return seen;
}

const rel = (p: string) => relative(ROOT, p);

describe("chalk and @clack/* stay in the terminal screens", () => {
  test("only files under src/wizard/ import them", () => {
    const offenders = sourceFiles(SRC)
      .filter((f) => !f.startsWith(join(SRC, "wizard") + "/"))
      .filter((f) => specifiers(f).some(({ spec }) => UI_PACKAGE.test(spec)))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  test("no module that sees the API key loads them: engine, providers and the review paths of the CLI", () => {
    const roots = sourceFiles(SRC).filter(
      (f) => /\/providers\//.test(f) || /\/(engine|review-core|threads|spend|verify|local|local-ask|ask)\.ts$/.test(f),
    );
    expect(roots.length).toBeGreaterThan(5);
    const loads = [...staticClosure(roots)].filter((f) =>
      specifiers(f).some(({ spec, kind }) => kind === "static" && UI_PACKAGE.test(spec)),
    );
    expect(loads.map(rel)).toEqual([]);
  });

  test("src/cli.ts reaches them only through a dynamic import, so GitHub Actions needs no node_modules", () => {
    const loads = [...staticClosure([join(SRC, "cli.ts")])].filter((f) =>
      specifiers(f).some(({ spec, kind }) => kind === "static" && UI_PACKAGE.test(spec)),
    );
    expect(loads.map(rel)).toEqual([]);
  });

  test("the scanner itself: static imports and re-exports count, type-only imports and comments do not, dynamic ones are marked", () => {
    const sample = [
      'import chalk from "chalk";',
      'import { intro } from "@clack/prompts";',
      'import type { X } from "chalk";',
      'export { y } from "sisteransi";',
      '// import z from "chalk";',
      'const m = await import("fast-wrap-ansi");',
    ].join("\n");
    expect(specifiersOf(sample)).toEqual([
      { spec: "chalk", kind: "static" },
      { spec: "@clack/prompts", kind: "static" },
      { spec: "sisteransi", kind: "static" },
      { spec: "fast-wrap-ansi", kind: "dynamic" },
    ]);
    expect(["chalk", "@clack/prompts", "sisteransi", "fast-wrap-ansi", "node:fs", "./x"].filter((s) => UI_PACKAGE.test(s))).toEqual([
      "chalk",
      "@clack/prompts",
      "sisteransi",
      "fast-wrap-ansi",
    ]);
  });
});

/** Approval rows in docs/features/runtime-and-dependencies.md and docs/features/context-graph.md: the vendored tree-sitter runtime and grammars are loaded by `src/syntax/` only. */
describe("vendored tree-sitter stays in src/syntax", () => {
  const VENDORED = /(^|\/)vendor\/tree-sitter(\/|$)/;

  test("only files under src/syntax/ import src/vendor/tree-sitter", () => {
    const offenders = sourceFiles(SRC)
      .filter((f) => !f.startsWith(join(SRC, "syntax") + "/") && !f.startsWith(join(SRC, "vendor") + "/"))
      .filter((f) => specifiers(f).some(({ spec }) => VENDORED.test(spec)))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  test("the scanner finds the vendored runtime by static and dynamic import", () => {
    const sample = [
      'import { Parser } from "../vendor/tree-sitter/web-tree-sitter.js";',
      'const m = await import("./vendor/tree-sitter/x.js");',
      'import { y } from "./syntax/parser.ts";',
    ].join("\n");
    expect(
      specifiersOf(sample)
        .filter(({ spec }) => VENDORED.test(spec))
        .map(({ spec }) => spec),
    ).toEqual(["../vendor/tree-sitter/web-tree-sitter.js", "./vendor/tree-sitter/x.js"]);
  });
});

/** docs/features/usage-log.md, contract "Actions never loads it" (AC9): GitHub Actions never opens the usage log, so nothing it loads may reach the store or SQLite. */
describe("the usage log stays out of GitHub Actions", () => {
  const USAGE_DIR = join(SRC, "usage") + "/";
  const reviewRoots = () => [join(SRC, "engine.ts"), ...sourceFiles(SRC).filter((f) => /\/providers\//.test(f))];
  const offenders = (roots: string[]) =>
    [...staticClosure(roots)]
      .filter((f) => f.startsWith(USAGE_DIR) || specifiers(f).some(({ spec, kind }) => kind === "static" && spec === "bun:sqlite"))
      .map(rel);

  test("the static closure of the engine and the providers has no file under src/usage/ and no bun:sqlite", () => {
    expect(reviewRoots().length).toBeGreaterThan(3);
    expect(offenders(reviewRoots())).toEqual([]);
  });

  test("nor has the static closure of the CLI, the local commands and the loop: the store loads by dynamic import", () => {
    const adminLoader = readFileSync(join(SRC, "usage-admin.ts"), "utf8");
    expect(adminLoader).toContain('"./usage/admin.ts"');
    expect(specifiers(join(SRC, "usage-admin.ts")).filter(({ spec }) => /usage\/admin/.test(spec))).toEqual([]);
    const roots = [join(SRC, "cli.ts"), join(SRC, "local.ts"), join(SRC, "local-ask.ts"), join(SRC, "loop", "command.ts")];
    // Why only src/usage/ here: usage log record, AC9.
    expect([...staticClosure(roots)].filter((f) => f.startsWith(USAGE_DIR)).map(rel)).toEqual([]);
    const loader = readFileSync(join(SRC, "local-usage.ts"), "utf8");
    expect(loader).toContain('"./usage/store.ts"');
    expect(specifiers(join(SRC, "local-usage.ts")).filter(({ spec }) => /usage\/store/.test(spec))).toEqual([]);
  });

  test("only the laptop entry points and the eval judge name the recorder: local.ts, local-ask.ts, memory/seed-command.ts and eval/judge.ts load local-usage, no other module sets `usage` on the engine's dependencies", () => {
    const users = sourceFiles(SRC)
      .filter((f) => !f.startsWith(USAGE_DIR) && f !== join(SRC, "local-usage.ts"))
      .filter((f) => specifiers(f).some(({ spec }) => /(^|\/)local-usage$/.test(spec)))
      .map(rel);
    expect(users.sort()).toEqual(["src/eval/judge.ts", "src/local-ask.ts", "src/local.ts", "src/memory/seed-command.ts"]);
    const setters = sourceFiles(SRC)
      .filter((f) => !f.startsWith(USAGE_DIR) && f !== join(SRC, "local-usage.ts"))
      .filter((f) => /\bopenUsageRun\b|\busage:\s*recorder\b|\.\.\.\(recorder \? \{ usage/.test(readFileSync(f, "utf8")))
      .map(rel);
    expect(setters.sort()).toEqual(["src/eval/judge.ts", "src/local-ask.ts", "src/local.ts", "src/memory/seed-command.ts"]);
  });

  test("only the CLI names usage-admin (import and forget), so no review path can reach it", () => {
    const users = sourceFiles(SRC)
      .filter((f) => !f.startsWith(USAGE_DIR) && !f.endsWith(".test.ts"))
      .filter((f) => specifiers(f).some(({ spec }) => /(^|\/)usage-admin$/.test(spec)))
      .map(rel);
    expect(users).toEqual(["src/cli.ts"]);
  });

  test("the scanner finds a src/usage/ file reached through a static import and ignores a type-only one", () => {
    expect(specifiersOf('import { x } from "./usage/store.ts";\nimport type { Y } from "./usage/types.ts";')).toEqual([
      { spec: "./usage/store.ts", kind: "static" },
    ]);
  });
});
