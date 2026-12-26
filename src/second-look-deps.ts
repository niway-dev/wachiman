/**
 * `WACHIMAN_EXP_SECOND_LOOK_DEPS` (experimental, model-agnostic): detects when a pull request adds, bumps, or starts
 * importing an external dependency, and builds the combined state-machine + pinned-dependency-source sections for the
 * targeted second look.
 *
 * Strictly read-only and local: inspects diff text and local read-only package directories only. Never installs,
 * executes, or sends reviewed diff text to external endpoints.
 */
import { externalImports, goImports, pythonImports, rustImports, swiftImports, type LocalDeps } from "./deps/resolve-local";
import type { ReviewFile } from "./engine";
import { splitSupporting } from "./supporting-files";
import type { PathRule } from "./repo-settings";

export interface DependencyChangeReport {
  hasDependencyChange: boolean;
  packages: string[];
  signals: string[];
}

const MANIFEST_BASENAME_RE =
  /^(?:package\.json|pyproject\.toml|requirements(?:[-_.][\w.-]+)?\.txt|manifest\.json|Cargo\.toml|Cargo\.lock|go\.mod|Package\.swift|Package\.resolved)$/;

function basenameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

function addedLinesText(patch: string | undefined): string {
  if (!patch) return "";
  const out: string[] = [];
  for (const row of patch.split("\n")) {
    if (row.startsWith("+") && !row.startsWith("+++")) out.push(row.slice(1));
  }
  return out.join("\n");
}

function extractManifestPackages(filename: string, added: string): string[] {
  const base = basenameOf(filename);
  const found = new Set<string>();
  if (base === "package.json") {
    for (const m of added.matchAll(/"(@?[a-z0-9._-]+(?:\/[a-z0-9._-]+)?)"\s*:\s*"[\^~>=<\d]/gi)) {
      const name = m[1]!;
      if (!/^(?:version|engines|node|bun|npm|pnpm|yarn)$/i.test(name)) found.add(name);
    }
  } else if (base === "go.mod") {
    for (const m of added.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z0-9.-]+\/\S+)\s+v\S+/gim)) found.add(m[1]!);
  } else if (base === "Cargo.toml") {
    for (const m of added.matchAll(/^\s*([a-z0-9_-]+)\s*=\s*(?:"[\^~>=<\d]|\{[^}]*version\s*=)/gim)) found.add(m[1]!);
  } else if (base === "Cargo.lock") {
    for (const m of added.matchAll(/^\s*name\s*=\s*"([^"]+)"/gm)) found.add(m[1]!);
  } else if (base === "pyproject.toml" || base === "manifest.json" || base.startsWith("requirements")) {
    for (const m of added.matchAll(/(?:^|["'])\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:==|>=|<=|~=|!=|>|<)\s*[0-9]/gm)) {
      found.add(m[1]!);
    }
  } else if (base === "Package.swift" || base === "Package.resolved") {
    for (const m of added.matchAll(/"identity"\s*:\s*"([^"]+)"|url:\s*"[^"]*\/([^/"\s]+?)(?:\.git)?"/g)) {
      const name = m[1] ?? m[2];
      if (name) found.add(name);
    }
  }
  return [...found];
}

function extractAddedCodeImports(filename: string, added: string): string[] {
  if (!added) return [];
  if (/\.[cm]?[jt]sx?$/.test(filename)) return externalImports(filename, added);
  if (filename.endsWith(".go")) return goImports(added);
  if (/\.pyi?$/.test(filename)) return pythonImports(added);
  if (filename.endsWith(".rs")) return rustImports(added);
  if (filename.endsWith(".swift")) return swiftImports(added);
  return [];
}

/**
 * Pure $0 detector of dependency additions, version bumps, or newly added external imports in a pull request.
 */
export function detectDependencyChanges(files: readonly ReviewFile[], pathRules?: readonly PathRule[]): DependencyChangeReport {
  const packages = new Set<string>();
  const signals: string[] = [];
  const seenSignal = new Set<string>();
  const addSignal = (s: string) => {
    if (seenSignal.has(s)) return;
    seenSignal.add(s);
    signals.push(s);
  };

  // 1. Manifest / lockfile changes (can appear even when excluded from supporting split).
  for (const file of files) {
    if (!MANIFEST_BASENAME_RE.test(basenameOf(file.filename))) continue;
    const added = addedLinesText(file.patch);
    const pkgs = extractManifestPackages(file.filename, added);
    for (const p of pkgs) packages.add(p);
    if (pkgs.length > 0) {
      addSignal(`dependency manifest change in ${file.filename} (${pkgs.slice(0, 4).join(", ")})`);
    }
  }

  // 2. Newly added external imports in production code lines.
  const { code } = splitSupporting(files, pathRules);
  for (const file of code) {
    const added = addedLinesText(file.patch);
    const imports = extractAddedCodeImports(file.filename, added);
    for (const imp of imports) packages.add(imp);
    if (imports.length > 0) {
      addSignal(`new external import in ${file.filename} (${imports.slice(0, 4).join(", ")})`);
    }
  }

  const pkgList = [...packages].sort();
  return {
    hasDependencyChange: pkgList.length > 0,
    packages: pkgList,
    signals: signals.slice(0, 6),
  };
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
 * Conditional pinned-dependency verification check, included only when the PR adds/bumps/imports a dependency.
 */
export function buildSecondLookDependencyCheck(report: DependencyChangeReport, resolvedDeps?: LocalDeps): string {
  if (!report.hasDependencyChange) return "";
  const pkgSummary = report.packages.slice(0, 10).join(", ");
  const sourceBlock =
    resolvedDeps && resolvedDeps.entries.length > 0
      ? `\n${resolvedDeps.note}\nOpen those read-only library source directories directly — do not guess from memory.`
      : "\nNo local installed package source directory was found on disk for these packages. Verify every contract strictly from what the repository and its lockfiles/types show; if a failure depends on external library or live-service behaviour that is not present in readable code, report the unverified assumption with confidence `low` or `medium` rather than assuming it is safe.";
  return `4. **Verify external dependency contracts at the pinned version** (triggered by: ${pkgSummary}).${sourceBlock}
   - For every library call, option, returned value, and event in the changed code: verify what it returns when data is missing (e.g. \`null\` vs \`false\` vs empty), what it throws and when, what it keeps/caches/closes, whether options exist, and whether a version bump changed behaviour.
   - Cite the exact library file and line in \`body\` whenever you read it from the local package directory.
   - Anchor the finding on the repository's changed head line that relies on the wrong expectation.`;
}
