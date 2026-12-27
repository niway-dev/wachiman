/**
 * `WACHIMAN_EXP_SECOND_LOOK_DEPS` (experimental, model-agnostic): detects when a pull request adds, bumps, imports,
 * or introduces a new call to an external dependency, runs a $0 deterministic supply-chain pre-scan on newly added
 * packages, and builds the combined state-machine + pinned-dependency-source sections for the targeted second look.
 *
 * Strictly read-only and local: inspects diff text and local read-only package directories only. Never installs,
 * executes, or sends reviewed diff text to external endpoints.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { externalImports, goImports, pythonImports, rustImports, swiftImports, type LocalDeps } from "./deps/resolve-local";
import type { ReviewFile } from "./engine";
import { readHeadLines } from "./evidence";
import type { PathRule } from "./repo-settings";
import { splitSupporting } from "./supporting-files";

export interface DependencyChangeReport {
  hasDependencyChange: boolean;
  /** All external packages added, bumped, newly imported, or newly called by the diff. */
  packages: string[];
  /** Packages newly introduced in a manifest or lockfile (added in `+` and absent from `-`), eligible for safety pre-scan. */
  addedPackages: string[];
  /** Unpinned/URL/git dependency specs spotted directly in manifest `+` lines. */
  manifestWarnings: string[];
  signals: string[];
}

export interface DependencySafetyAlert {
  pkg: string;
  file: string;
  line: number;
  kind: "install-script" | "shell" | "network" | "secrets";
  snippet: string;
}

const MANIFEST_BASENAME_RE =
  /^(?:package\.json|pyproject\.toml|requirements(?:[-_.][\w.-]+)?\.txt|manifest\.json|Cargo\.toml|Cargo\.lock|go\.mod|Package\.swift|Package\.resolved)$/;

/** Ubiquitous UI, styling, logging and test packages ignored when checking calls to ALREADY-imported libraries (manifest changes still catch them). */
const NOISY_CALL_PACKAGES = new Set([
  "react",
  "react-dom",
  "preact",
  "vue",
  "svelte",
  "clsx",
  "classnames",
  "tailwind-merge",
  "class-variance-authority",
  "cva",
  "lucide-react",
  "chalk",
  "picocolors",
  "debug",
  "pino",
  "winston",
  "consola",
  "vitest",
  "jest",
  "bun",
]);

const BUILTIN_NODE = new Set<string>(builtinModules);
const MAX_SCAN_FILE_BYTES = 128 * 1024;
const MAX_SAFETY_ALERTS = 6;

function basenameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

function diffSideLines(patch: string | undefined, prefix: "+" | "-"): string {
  if (!patch) return "";
  const skip = prefix === "+" ? "+++" : "---";
  const out: string[] = [];
  for (const row of patch.split("\n")) {
    if (row.startsWith(prefix) && !row.startsWith(skip)) out.push(row.slice(1));
  }
  return out.join("\n");
}

const PKG_JSON_NON_DEP_KEYS = new Set([
  "version",
  "engines",
  "node",
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "homepage",
  "url",
  "bugs",
  "repository",
  "funding",
  "docs",
  "documentation",
  "author",
  "license",
  "main",
  "module",
  "types",
  "typings",
  "exports",
  "packagemanager",
  "schema",
  "$schema",
  "registry",
]);

const CARGO_NON_DEP_KEYS = new Set([
  "version",
  "edition",
  "resolver",
  "rust-version",
  "license",
  "license-file",
  "description",
  "homepage",
  "repository",
  "documentation",
  "readme",
  "authors",
  "keywords",
  "categories",
  "publish",
  "workspace",
  "default-run",
  "autobins",
  "autoexamples",
  "autotests",
  "autobenches",
  "package",
  "name",
  "path",
  "branch",
  "tag",
  "rev",
  "git",
  "features",
  "default-features",
  "optional",
  "registry",
  "opt-level",
  "debug",
  "lto",
  "codegen-units",
  "panic",
  "strip",
]);

const PKG_JSON_DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "resolutions",
] as const;

function packageJsonDepKeys(headDir: string | undefined, filename: string): Set<string> | undefined {
  if (!headDir) return undefined;
  const text = readOptionalText(join(headDir, filename));
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const keys = new Set<string>();
    for (const section of PKG_JSON_DEP_SECTIONS) {
      const obj = parsed[section];
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      for (const k of Object.keys(obj as Record<string, unknown>)) keys.add(k);
    }
    return keys;
  } catch {
    return undefined;
  }
}

function isCargoDepSection(header: string): boolean {
  return /(?:^|\.)(?:dev-|build-)?dependencies(?:\.|$)/i.test(header);
}

function extractCargoTomlChanges(patch: string | undefined): { all: string[]; added: string[]; warnings: string[] } {
  if (!patch) return { all: [], added: [], warnings: [] };
  const all = new Set<string>();
  const addedNames = new Set<string>();
  const removedNames = new Set<string>();
  const warnings: string[] = [];
  let section: string | undefined;

  for (const row of patch.split("\n")) {
    if (row.startsWith("@@")) {
      section = undefined;
      continue;
    }
    if (row.startsWith("+++") || row.startsWith("---")) continue;
    const prefix = row[0];
    const body = prefix === "+" || prefix === "-" || prefix === " " ? row.slice(1) : row;
    const secMatch = body.match(/^\s*\[+([^\]]+)\]+/);
    if (secMatch) {
      section = secMatch[1]!.trim();
      const depSub = section.match(/(?:^|\.)(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/i);
      if (depSub && prefix === "+") {
        all.add(depSub[1]!);
        addedNames.add(depSub[1]!);
      } else if (depSub && prefix === "-") {
        removedNames.add(depSub[1]!);
      }
      continue;
    }
    if (section !== undefined && !isCargoDepSection(section)) continue;

    // Inside `[dependencies.<crate>]`: changes to `version`/`git` belong to `<crate>`, not a package named `version`.
    const depSub = section?.match(/(?:^|\.)(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/i);
    if (depSub) {
      if (prefix === "+" && /^\s*(?:version|git|path|rev|tag|branch)\s*=/.test(body)) {
        all.add(depSub[1]!);
        const gitM = body.match(/^\s*git\s*=\s*"([^"]+)"/);
        if (gitM) warnings.push(`Cargo.toml: git dependency \`${depSub[1]}\` (${gitM[1]})`);
      }
      continue;
    }

    const m = body.match(/^\s*([a-z0-9_-]+)\s*=\s*(?:"[\^~>=<\d*]|\{[^}]*(?:version|git|path)\s*=)/i);
    if (!m) continue;
    const key = m[1]!;
    if (CARGO_NON_DEP_KEYS.has(key.toLowerCase())) continue;
    if (prefix === "+") {
      all.add(key);
      addedNames.add(key);
      const gitM = body.match(/git\s*=\s*"([^"]+)"/);
      if (gitM) warnings.push(`Cargo.toml: git dependency \`${key}\` (${gitM[1]})`);
    } else if (prefix === "-") {
      removedNames.add(key);
    }
  }

  return { all: [...all], added: [...addedNames].filter((k) => !removedNames.has(k)), warnings: warnings.slice(0, 4) };
}

function extractManifestPackages(filename: string, text: string, allowedPkgJsonKeys?: ReadonlySet<string>): string[] {
  const base = basenameOf(filename);
  const found = new Set<string>();
  if (base === "package.json") {
    for (const m of text.matchAll(/"(@?[a-z0-9._-]+(?:\/[a-z0-9._-]+)?)"\s*:\s*"(?:[\^~>=<\d*]|latest|git\+|https?:|file:|github:)/gi)) {
      const name = m[1]!;
      if (PKG_JSON_NON_DEP_KEYS.has(name.toLowerCase())) continue;
      if (allowedPkgJsonKeys && !allowedPkgJsonKeys.has(name)) continue;
      found.add(name);
    }
  } else if (base === "go.mod") {
    for (const m of text.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z0-9.-]+\/\S+)\s+v\S+/gim)) found.add(m[1]!);
  } else if (base === "pyproject.toml" || base === "manifest.json" || base.startsWith("requirements")) {
    for (const m of text.matchAll(
      /(?:^|["'])\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:==|>=|<=|~=|!=|>|<|@\s*(?:git\+|https?:))/gm,
    )) {
      found.add(m[1]!);
    }
  } else if (base === "Package.swift") {
    for (const m of text.matchAll(/"identity"\s*:\s*"([^"]+)"|url:\s*"[^"]*\/([^/"\s]+?)(?:\.git)?"/g)) {
      const name = m[1] ?? m[2];
      if (name) found.add(name);
    }
  }
  return [...found];
}

function detectUnpinnedManifestSpecs(filename: string, added: string, allowedPkgJsonKeys?: ReadonlySet<string>): string[] {
  const base = basenameOf(filename);
  const warnings: string[] = [];
  if (base === "package.json") {
    for (const m of added.matchAll(
      /"(@?[a-z0-9._-]+(?:\/[a-z0-9._-]+)?)"\s*:\s*"(\*|latest|git\+[^"]+|https?:\/\/[^"]+|github:[^"]+)"/gi,
    )) {
      const name = m[1]!;
      if (PKG_JSON_NON_DEP_KEYS.has(name.toLowerCase())) continue;
      if (allowedPkgJsonKeys && !allowedPkgJsonKeys.has(name)) continue;
      warnings.push(`${filename}: unpinned or remote spec for \`${name}\` ("${m[2]}")`);
    }
  } else if (base === "pyproject.toml" || base.startsWith("requirements")) {
    for (const m of added.matchAll(/([A-Za-z0-9._-]+)\s*@\s*((?:git\+|https?:\/\/)\S+)/gi)) {
      warnings.push(`${filename}: direct URL dependency \`${m[1]}\` (${m[2].replace(/["',]+$/, "")})`);
    }
  }
  return warnings.slice(0, 4);
}

function extractLockfileChanges(filename: string, patch: string | undefined): { all: string[]; added: string[] } {
  if (!patch) return { all: [], added: [] };
  const base = basenameOf(filename);
  const nameRe = base === "Cargo.lock" ? /^\s*name\s*=\s*"([^"]+)"/ : /"identity"\s*:\s*"([^"]+)"/;
  const bumpRe = base === "Cargo.lock" ? /^\s*(?:version|checksum|source)\s*=/ : /"(?:version|revision|branch)"\s*:/;
  const touched = new Set<string>();
  const addedNames = new Set<string>();
  const removedNames = new Set<string>();
  let currentPkg: string | undefined;

  for (const row of patch.split("\n")) {
    if (row.startsWith("@@")) {
      currentPkg = undefined;
      continue;
    }
    if (row.startsWith("+++") || row.startsWith("---")) continue;
    const prefix = row[0];
    const body = prefix === "+" || prefix === "-" || prefix === " " ? row.slice(1) : row;
    const nameMatch = body.match(nameRe);
    if (nameMatch) {
      const pkg = nameMatch[1]!;
      if (prefix === "-") {
        removedNames.add(pkg);
      } else {
        currentPkg = pkg;
        if (prefix === "+") {
          touched.add(pkg);
          addedNames.add(pkg);
        }
      }
      continue;
    }
    if (prefix === "+" && currentPkg && bumpRe.test(body)) touched.add(currentPkg);
  }

  const added = [...addedNames].filter((p) => !removedNames.has(p));
  return { all: [...touched], added };
}

interface FirstPartyContext {
  goModule?: string;
  pythonRoots: Set<string>;
  swiftTargets: Set<string>;
  rustManifestCrates?: Set<string>;
}

function readOptionalText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function collectPythonRoots(dir: string, out: Set<string>) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) out.add(entry.name);
      else if (entry.name.endsWith(".py")) out.add(entry.name.slice(0, -3));
    }
  } catch {
    // ignore missing or unreadable dir
  }
}

function collectRustDeclaredCrates(headDir: string): Set<string> | undefined {
  const lock = readOptionalText(join(headDir, "Cargo.lock"));
  const toml = readOptionalText(join(headDir, "Cargo.toml"));
  if (!lock && !toml) return undefined;
  const crates = new Set<string>();
  if (lock) {
    for (const m of lock.matchAll(/^\s*name\s*=\s*"([^"]+)"/gm)) {
      crates.add(m[1]!);
      crates.add(m[1]!.replace(/-/g, "_"));
    }
  }
  if (toml) {
    for (const m of toml.matchAll(/^\s*([a-z0-9_-]+)\s*=\s*(?:"[\^~>=<\d*]|\{)/gim)) {
      crates.add(m[1]!);
      crates.add(m[1]!.replace(/-/g, "_"));
    }
  }
  return crates;
}

function buildFirstPartyContext(headDir: string | undefined): FirstPartyContext {
  const pythonRoots = new Set<string>();
  const swiftTargets = new Set<string>();
  if (!headDir) return { pythonRoots, swiftTargets };

  const goMod = readOptionalText(join(headDir, "go.mod"));
  const goModule = goMod?.match(/^\s*module\s+(\S+)/m)?.[1];
  collectPythonRoots(headDir, pythonRoots);
  collectPythonRoots(join(headDir, "src"), pythonRoots);

  for (const dir of [join(headDir, "Sources"), join(headDir, "Tests")]) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) swiftTargets.add(entry.name);
      }
    } catch {
      // ignore missing Sources/Tests dir
    }
  }

  return { goModule, pythonRoots, swiftTargets, rustManifestCrates: collectRustDeclaredCrates(headDir) };
}

function isLocalRustModule(headDir: string, filename: string, crate: string): boolean {
  const fileDir = dirname(filename);
  const dirs = fileDir === "." ? ["src", "."] : [fileDir, "src"];
  for (const d of dirs) {
    if (existsSync(join(headDir, d, `${crate}.rs`)) || existsSync(join(headDir, d, crate, "mod.rs"))) return true;
  }
  return false;
}

function isFirstPartyImport(filename: string, pkg: string, headDir: string | undefined, fp: FirstPartyContext): boolean {
  if (/\.[cm]?[jt]sx?$/.test(filename)) return pkg.startsWith("@/") || pkg.startsWith("~/") || pkg === "~";
  if (filename.endsWith(".go")) return Boolean(fp.goModule && (pkg === fp.goModule || pkg.startsWith(`${fp.goModule}/`)));
  if (/\.pyi?$/.test(filename)) return fp.pythonRoots.has(pkg);
  if (filename.endsWith(".swift")) return fp.swiftTargets.has(pkg);
  if (filename.endsWith(".rs") && headDir) {
    if (isLocalRustModule(headDir, filename, pkg)) return true;
    if (fp.rustManifestCrates && !fp.rustManifestCrates.has(pkg) && !fp.rustManifestCrates.has(pkg.replace(/_/g, "-"))) {
      return true;
    }
  }
  return false;
}

function extractAddedGoImports(added: string, filename: string, headDir: string | undefined): string[] {
  const found = new Set<string>(goImports(added));
  // Imports added inside an existing `import ( ... )` block have no `import` keyword on the `+` line.
  const blockLineMatches: string[] = [];
  for (const m of added.matchAll(/^\s*(?:(?:[A-Za-z_][\w]*|_|\.)\s+)?"([a-z0-9.-]+\.[a-z0-9.-]+\/[^"\s]+)"\s*(?:\/\/.*)?$/gm)) {
    blockLineMatches.push(m[1]!);
  }
  if (blockLineMatches.length > 0) {
    const headImports = headDir ? new Set(goImports(readOptionalText(join(headDir, filename)) ?? "")) : null;
    for (const path of blockLineMatches) {
      if (!headImports || headImports.size === 0 || headImports.has(path)) found.add(path);
    }
  }
  return [...found];
}

function extractAddedCodeImports(filename: string, added: string, headDir: string | undefined, fp: FirstPartyContext): string[] {
  if (!added) return [];
  let raw: string[] = [];
  if (/\.[cm]?[jt]sx?$/.test(filename)) raw = externalImports(filename, added);
  else if (filename.endsWith(".go")) raw = extractAddedGoImports(added, filename, headDir);
  else if (/\.pyi?$/.test(filename)) raw = pythonImports(added);
  else if (filename.endsWith(".rs")) raw = rustImports(added);
  else if (filename.endsWith(".swift")) raw = swiftImports(added);
  return raw.filter((pkg) => !isFirstPartyImport(filename, pkg, headDir, fp));
}

// ---------------------------------------------------------------------------------------------
// Newly added calls to ALREADY-imported external libraries
// ---------------------------------------------------------------------------------------------

function normalizeTsPkg(specifier: string): string | null {
  if (/^[./#]/.test(specifier) || specifier.includes(":")) return null;
  if (specifier.startsWith("@/") || specifier.startsWith("~/") || specifier === "~") return null;
  const parts = specifier.split("/");
  const pkg = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  return pkg && !BUILTIN_NODE.has(pkg) ? pkg : null;
}

function addTsBindings(text: string, bindings: Map<string, string>) {
  for (const m of text.matchAll(/^\s*import\s+([^;\n]+?)\s+from\s+["']([^"'\n]+)["']/gm)) {
    const pkg = normalizeTsPkg(m[2]!);
    if (!pkg || NOISY_CALL_PACKAGES.has(pkg)) continue;
    const clause = m[1]!.replace(/\btype\s+/g, "").trim();
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (ns?.[1]) bindings.set(ns[1], pkg);
    const named = clause.match(/\{([^}]+)\}/);
    if (named?.[1]) {
      for (const item of named[1].split(",")) {
        const parts = item.trim().split(/\s+as\s+/);
        const local = (parts[1] ?? parts[0])?.trim();
        if (local && /^[A-Za-z_$][\w$]*$/.test(local)) bindings.set(local, pkg);
      }
    }
    const def = clause
      .replace(/\{[^}]*\}/, "")
      .replace(/\*\s+as\s+\w+/, "")
      .replace(/,/g, "")
      .trim();
    if (def && /^[A-Za-z_$][\w$]*$/.test(def)) bindings.set(def, pkg);
  }
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']([^"'\n]+)["']\s*\)/g)) {
    const pkg = normalizeTsPkg(m[2]!);
    if (pkg && !NOISY_CALL_PACKAGES.has(pkg)) bindings.set(m[1]!, pkg);
  }
}

function addPythonBindings(text: string, bindings: Map<string, string>) {
  const ext = new Set(pythonImports(text));
  for (const m of text.matchAll(/^\s*import\s+([^\n#;]+)/gm)) {
    for (const part of m[1]!.split(",")) {
      const asM = part.trim().match(/^([A-Za-z_][\w]*)(?:\.[\w.]+)?(?:\s+as\s+([A-Za-z_][\w]*))?/);
      if (!asM) continue;
      const pkg = asM[1]!;
      const local = asM[2] ?? pkg;
      if (ext.has(pkg) && !NOISY_CALL_PACKAGES.has(pkg)) bindings.set(local, pkg);
    }
  }
  for (const m of text.matchAll(/^\s*from\s+([A-Za-z_][\w]*)(?:\.[\w.]+)?\s+import\s+([^\n#;]+)/gm)) {
    const pkg = m[1]!;
    if (!ext.has(pkg) || NOISY_CALL_PACKAGES.has(pkg)) continue;
    for (const part of m[2]!.replace(/[()]/g, "").split(",")) {
      const asM = part.trim().match(/^([A-Za-z_][\w]*)(?:\s+as\s+([A-Za-z_][\w]*))?/);
      if (!asM) continue;
      bindings.set(asM[2] ?? asM[1]!, pkg);
    }
  }
}

function addRustBindings(text: string, bindings: Map<string, string>) {
  const ext = new Set(rustImports(text));
  for (const crate of ext) {
    if (!NOISY_CALL_PACKAGES.has(crate)) bindings.set(crate, crate);
  }
  for (const m of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(?:::)?([a-z][a-z0-9_]*)::([^;\n]+);/gm)) {
    const crate = m[1]!;
    if (!ext.has(crate) || NOISY_CALL_PACKAGES.has(crate)) continue;
    const tail = m[2]!.trim();
    const brace = tail.match(/\{([^}]+)\}/);
    const items = brace ? brace[1]!.split(",") : [tail.split("::").pop() ?? ""];
    for (const raw of items) {
      const asM = raw.trim().match(/^([A-Za-z_][\w]*)(?:\s+as\s+([A-Za-z_][\w]*))?/);
      if (asM && asM[1] !== "self") bindings.set(asM[2] ?? asM[1]!, crate);
    }
  }
}

function addGoBindings(text: string, bindings: Map<string, string>) {
  const ext = new Set(goImports(text));
  for (const m of text.matchAll(/^\s*(?:import\s+)?(?:([A-Za-z_][\w]*)\s+)?"([^"]+)"/gm)) {
    const path = m[2]!;
    if (!ext.has(path)) continue;
    const seg =
      m[1] ??
      path
        .split("/")
        .pop()
        ?.replace(/^v\d+$/, "") ??
      "";
    const alias = seg || path.split("/").at(-2) || "";
    if (alias && alias !== "_" && !NOISY_CALL_PACKAGES.has(alias)) bindings.set(alias, path);
  }
}

/** Map local identifier -> external package name for imports already present in `fileText`. */
export function externalImportBindings(filename: string, fileText: string): Map<string, string> {
  const bindings = new Map<string, string>();
  if (/\.[cm]?[jt]sx?$/.test(filename)) addTsBindings(fileText, bindings);
  else if (/\.pyi?$/.test(filename)) addPythonBindings(fileText, bindings);
  else if (filename.endsWith(".rs")) addRustBindings(fileText, bindings);
  else if (filename.endsWith(".go")) addGoBindings(fileText, bindings);
  return bindings;
}

function calledExpressions(code: string): Set<string> {
  const out = new Set<string>();
  const clean = code.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
  for (const m of clean.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:\.|::)\s*([A-Za-z_$][\w$]*)\s*(?:<[^>()\n]{1,50}>)?\s*\(/g)) {
    out.add(`${m[1]}.${m[2]}`);
  }
  for (const m of clean.matchAll(/(?<![.\w:>])([A-Za-z_$][\w$]*)\s*(?:<[^>()\n]{1,50}>)?\s*\(/g)) {
    out.add(m[1]!);
  }
  return out;
}

/** Find external packages invoked via a NEW call in `+` lines (absent from `-` lines) using bindings already imported in the file. */
function detectNewCallsToImportedDeps(filename: string, patch: string | undefined, headDir: string, fp: FirstPartyContext): string[] {
  if (!patch) return [];
  const headLines = readHeadLines(headDir, filename);
  if (!headLines) return [];
  const bindings = externalImportBindings(filename, headLines.join("\n"));
  if (bindings.size === 0) return [];

  const addedCalls = calledExpressions(diffSideLines(patch, "+"));
  if (addedCalls.size === 0) return [];
  const removedCalls = calledExpressions(diffSideLines(patch, "-"));
  const hitPkgs = new Set<string>();

  for (const expr of addedCalls) {
    if (removedCalls.has(expr)) continue;
    const root = expr.split(".")[0]!;
    const pkg = bindings.get(root);
    if (pkg && !isFirstPartyImport(filename, pkg, headDir, fp)) hitPkgs.add(pkg);
  }
  return [...hitPkgs].sort();
}

/**
 * Pure $0 detector of dependency additions, version bumps, newly added external imports, and (when `headDir` is given)
 * newly added calls to already-imported external packages.
 *
 * Accepts `allFiles` (including lockfiles excluded from the model prompt by `DEFAULT_EXCLUDE`) so lockfile-only bumps
 * like `Cargo.lock` and `Package.resolved` are still caught without dumping lockfiles into the prompt.
 */
export function detectDependencyChanges(
  allFiles: readonly ReviewFile[],
  pathRules?: readonly PathRule[],
  headDir?: string,
  reviewableFiles?: readonly ReviewFile[],
): DependencyChangeReport {
  const packages = new Set<string>();
  const addedPackages = new Set<string>();
  const manifestWarnings: string[] = [];
  const signals: string[] = [];
  const seenSignal = new Set<string>();
  const addSignal = (s: string) => {
    if (seenSignal.has(s)) return;
    seenSignal.add(s);
    signals.push(s);
  };

  const fp = buildFirstPartyContext(headDir);

  // 1. Manifest & lockfile changes (read across ALL PR files, including lockfiles dropped from the review diff).
  for (const file of allFiles) {
    const base = basenameOf(file.filename);
    if (!MANIFEST_BASENAME_RE.test(base)) continue;
    const added = diffSideLines(file.patch, "+");
    if (base === "Cargo.lock" || base === "Package.resolved") {
      const lockChanges = extractLockfileChanges(file.filename, file.patch);
      for (const p of lockChanges.all) packages.add(p);
      for (const p of lockChanges.added) addedPackages.add(p);
      if (lockChanges.all.length > 0) {
        addSignal(`dependency manifest/lockfile change in ${file.filename} (${lockChanges.all.slice(0, 4).join(", ")})`);
      }
      continue;
    }
    if (base === "Cargo.toml") {
      const cargo = extractCargoTomlChanges(file.patch);
      for (const p of cargo.all) packages.add(p);
      for (const p of cargo.added) addedPackages.add(p);
      if (cargo.all.length > 0) {
        addSignal(`dependency manifest/lockfile change in ${file.filename} (${cargo.all.slice(0, 4).join(", ")})`);
      }
      manifestWarnings.push(...cargo.warnings.map((w) => w.replace(/^Cargo\.toml:/, `${file.filename}:`)));
      continue;
    }
    const allowedPkgJsonKeys = base === "package.json" ? packageJsonDepKeys(headDir, file.filename) : undefined;
    const removed = diffSideLines(file.patch, "-");
    const addedPkgs = extractManifestPackages(file.filename, added, allowedPkgJsonKeys);
    const removedSet = new Set(extractManifestPackages(file.filename, removed, allowedPkgJsonKeys));
    for (const p of addedPkgs) {
      packages.add(p);
      if (!removedSet.has(p)) addedPackages.add(p);
    }
    if (addedPkgs.length > 0) {
      addSignal(`dependency manifest/lockfile change in ${file.filename} (${addedPkgs.slice(0, 4).join(", ")})`);
    }
    manifestWarnings.push(...detectUnpinnedManifestSpecs(file.filename, added, allowedPkgJsonKeys));
  }

  // 2. Newly added external imports & newly added calls to already-imported libraries in production code files.
  const { code } = splitSupporting(reviewableFiles ?? allFiles, pathRules);
  for (const file of code) {
    const added = diffSideLines(file.patch, "+");
    const imports = extractAddedCodeImports(file.filename, added, headDir, fp);
    for (const imp of imports) packages.add(imp);
    if (imports.length > 0) {
      addSignal(`new external import in ${file.filename} (${imports.slice(0, 4).join(", ")})`);
    }
    if (headDir) {
      const called = detectNewCallsToImportedDeps(file.filename, file.patch, headDir, fp).filter((p) => !imports.includes(p));
      for (const p of called) packages.add(p);
      if (called.length > 0) {
        addSignal(`new external call in ${file.filename} (${called.slice(0, 4).join(", ")})`);
      }
    }
  }

  const pkgList = [...packages].sort();
  return {
    hasDependencyChange: pkgList.length > 0 || manifestWarnings.length > 0,
    packages: pkgList,
    addedPackages: [...addedPackages].sort(),
    manifestWarnings: manifestWarnings.slice(0, 6),
    signals: signals.slice(0, 8),
  };
}

// ---------------------------------------------------------------------------------------------
// Deterministic $0 supply-chain pre-scan for NEWLY ADDED packages only
// ---------------------------------------------------------------------------------------------

const SAFETY_PATTERNS: readonly { kind: DependencySafetyAlert["kind"]; re: RegExp }[] = [
  {
    kind: "shell",
    re: /\b(?:child_process|execSync|spawnSync|execFileSync|os\.system|subprocess\.(?:run|Popen|call|check_output)|Command::new)\b/,
  },
  { kind: "network", re: /\b(?:https?\.request|urllib\.request|reqwest::|curl\s+|wget\s+)\b|\bfetch\s*\(/ },
  { kind: "secrets", re: /\b(?:process\.env|os\.environ)\b|~\/\.ssh|\.aws\/credentials|\.npmrc/ },
];

const LIFECYCLE_KEYS = ["preinstall", "install", "postinstall", "prepare"] as const;

function readSafeFileInDir(rootDir: string, relPath: string): string | null {
  try {
    const realRoot = realpathSync(rootDir);
    const candidate = resolve(realRoot, relPath);
    if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${sep}`)) return null;
    const real = realpathSync(candidate);
    if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) return null;
    const st = lstatSync(real);
    if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
    return readFileSync(real, "utf8");
  } catch {
    return null;
  }
}

function scanFileForSafety(pkg: string, relFile: string, text: string, out: DependencySafetyAlert[]) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && out.length < MAX_SAFETY_ALERTS; i++) {
    const line = lines[i]!;
    for (const pat of SAFETY_PATTERNS) {
      if (!pat.re.test(line)) continue;
      out.push({ pkg, file: relFile, line: i + 1, kind: pat.kind, snippet: line.trim().slice(0, 140) });
      break;
    }
  }
}

function scanPackageDir(pkg: string, pkgDir: string, out: DependencySafetyAlert[]) {
  const pkgJsonText = readSafeFileInDir(pkgDir, "package.json");
  const filesToScan = new Set<string>(["setup.py", "build.rs", "index.js", "index.mjs", "index.cjs", "__init__.py", "src/lib.rs"]);

  if (pkgJsonText) {
    try {
      const parsed = JSON.parse(pkgJsonText) as { scripts?: Record<string, unknown>; main?: unknown; module?: unknown };
      const scripts = parsed.scripts ?? {};
      for (const key of LIFECYCLE_KEYS) {
        const val = scripts[key];
        if (typeof val !== "string" || val.trim() === "") continue;
        if (out.length < MAX_SAFETY_ALERTS) {
          out.push({
            pkg,
            file: `${pkg}/package.json`,
            line: 1,
            kind: "install-script",
            snippet: `"${key}": "${val.trim().slice(0, 120)}"`,
          });
        }
        const scriptFile = val.match(/(?:node|bun|sh|bash|python3?)\s+([^\s"'&|;]+)/)?.[1];
        if (scriptFile) filesToScan.add(scriptFile);
      }
      if (typeof parsed.main === "string") filesToScan.add(parsed.main);
      if (typeof parsed.module === "string") filesToScan.add(parsed.module);
    } catch {
      // invalid package.json ignored
    }
  }

  for (const rel of filesToScan) {
    if (out.length >= MAX_SAFETY_ALERTS) break;
    const text = readSafeFileInDir(pkgDir, rel);
    if (text) scanFileForSafety(pkg, `${pkg}/${rel}`, text, out);
  }
}

/**
 * Deterministic $0 supply-chain pre-scan that runs ONLY on newly added packages (`report.addedPackages`) whose local
 * read-only directory exists in `resolvedDeps`. Produces concise `file:line` pointers so the model never wastes turns
 * hunting for malware in clean libraries.
 */
export function scanNewDependencySafety(report: DependencyChangeReport, resolvedDeps?: LocalDeps): DependencySafetyAlert[] {
  if (report.addedPackages.length === 0 || !resolvedDeps || resolvedDeps.entries.length === 0) return [];
  const addedNorm = new Set(report.addedPackages.map((p) => p.toLowerCase().replace(/_/g, "-")));
  const alerts: DependencySafetyAlert[] = [];
  for (const entry of resolvedDeps.entries) {
    if (alerts.length >= MAX_SAFETY_ALERTS) break;
    const norm = entry.name.toLowerCase().replace(/_/g, "-");
    if (!addedNorm.has(norm) && !addedNorm.has(entry.name.toLowerCase())) continue;
    scanPackageDir(entry.name, entry.dir, alerts);
  }
  return alerts;
}

/** State-machine exits check always included in the combined second look (`WACHIMAN_EXP_SECOND_LOOK_DEPS=1`). */
export const SECOND_LOOK_STATES_CHECK = `3. **Check every state machine and its exits.** For every flag, pending/in-progress mark, lock, timer, reservation, cached value, subscription, or saved state that this change adds, writes, or relies on, verify every exit path by opening the code that handles it:
   - normal completion;
   - error or thrown exception;
   - cancellation or early return;
   - never answers / timeout;
   - owner destroyed, unmounted, or restarted;
   - a second event of the same kind arriving concurrently;
   - a dependency or context changing meanwhile (another user, session, item, or setting).
   A \`catch\`, \`finally\`, callback, or destructor counts only after you open it and confirm it is actually reached and clears the state.`;

/**
 * Conditional pinned-dependency verification check, included only when the PR adds/bumps/imports/calls a dependency.
 * Only appends a targeted safety sub-check when the $0 pre-scan or manifest check found concrete alerts.
 */
export function buildSecondLookDependencyCheck(
  report: DependencyChangeReport,
  resolvedDeps?: LocalDeps,
  safetyAlerts: readonly DependencySafetyAlert[] = scanNewDependencySafety(report, resolvedDeps),
): string {
  if (!report.hasDependencyChange) return "";
  const pkgSummary = report.packages.slice(0, 10).join(", ") || "manifest spec";
  const sourceBlock =
    resolvedDeps && resolvedDeps.entries.length > 0
      ? `\n${resolvedDeps.note}\nOpen those read-only library source directories directly — do not guess from memory.`
      : "\nNo local installed package source directory was found on disk for these packages. Verify every contract strictly from what the repository and its lockfiles/types show; if a failure depends on external library or live-service behaviour that is not present in readable code, report the unverified assumption with confidence `low` or `medium` rather than assuming it is safe.";

  const safetyLines = [
    ...report.manifestWarnings.map((w) => `     - [manifest] ${w}`),
    ...safetyAlerts.map((a) => `     - [${a.kind}] ${a.file}:${a.line} — ${a.snippet}`),
  ];
  const safetyBlock =
    safetyLines.length > 0
      ? `\n   - **Targeted new-dependency safety alerts (pre-scanned deterministically — inspect ONLY these locations, do not audit clean packages):**\n${safetyLines.join("\n")}\n     Confirm whether each flagged line is expected for this library or introduces unsafe/unexpected install, shell, network, or secret access that should not be integrated.`
      : "";

  return `4. **Verify external dependency contracts at the pinned version** (triggered by: ${pkgSummary}).${sourceBlock}
   - For every library call, option, returned value, and event in the changed code: verify what it returns when data is missing (e.g. \`null\` vs \`false\` vs empty), what it throws and when, what it keeps/caches/closes, whether options exist, and whether a version bump changed behaviour.
   - Cite the exact library file and line in \`body\` whenever you read it from the local package directory.
   - Anchor the finding on the repository's changed head line that relies on the wrong expectation.${safetyBlock}`;
}
