/**
 * The workflow pin: the `@<ref>` in a caller's `uses: niway-dev/wachiman/.github/workflows/<name>.yml@<ref>`.
 * `wachiman upgrade` rewrites it and `wachiman doctor` reads it, both through the functions here.
 * Only an exact release tag (`v1.2.3`) or pre-release tag (`v2.0.0-beta.4`) is ever compared or rewritten. A major
 * tag (`v1`) is the default (docs/features/distribution.md): it already follows every release of its major version,
 * so it is current by definition and left alone. A commit SHA or a branch is reported and left alone.
 */

export const WORKFLOWS_DIR = ".github/workflows";

/** A `uses:` line (list item or not) that calls a Wachiman reusable workflow; group 1 is everything up to `@`, group 2 the ref. */
const USES = /^([ \t]*(?:-[ \t]+)?uses:[ \t]*["']?niway-dev\/wachiman\/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml@)([^\s"'#]+)/gm;

/** A SemVer 2.0.0 version without build metadata. `prerelease` is empty for a stable release. */
export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated identifiers after `-`; numeric ones are numbers. Empty for a stable release. */
  prerelease: readonly (string | number)[];
}

const NUMERIC = "0|[1-9]\\d*";
const IDENTIFIER = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const TAG = new RegExp(`^v?(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?$`);

/**
 * A release tag or version: `v1.2.3`, `1.2.3`, `v2.0.0-beta.4`. A `-dev-` build (scripts/dev-build.sh), a
 * numeric part with a leading zero, build metadata, a floating tag (`v1`, `latest`) and anything else is undefined.
 */
export function parseTag(ref: string): SemVer | undefined {
  if (/-dev-/.test(ref)) return undefined;
  const m = TAG.exec(ref);
  if (!m) return undefined;
  const numbers = [m[1], m[2], m[3]].map(Number);
  const prerelease = m[4] === undefined ? [] : m[4].split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id));
  if (![...numbers, ...prerelease.filter((id): id is number => typeof id === "number")].every(Number.isSafeInteger)) return undefined;
  return { major: numbers[0], minor: numbers[1], patch: numbers[2], prerelease };
}

export const isPrerelease = (v: SemVer): boolean => v.prerelease.length > 0;

/** `2.0.0-beta.4`, without the `v`. */
export const formatVersion = (v: SemVer): string =>
  `${v.major}.${v.minor}.${v.patch}${v.prerelease.length > 0 ? `-${v.prerelease.join(".")}` : ""}`;

/** `v2.0.0-beta.4`: the form of a git tag and of a workflow pin. */
export const formatTag = (v: SemVer): string => `v${formatVersion(v)}`;

/** Negative when `a` is older than `b`, zero when equal, positive when newer (SemVer 2.0.0, section 11). */
export function compareVersions(a: SemVer, b: SemVer): number {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core !== 0) return core;
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return b.prerelease.length - a.prerelease.length;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

export type PinKind = "tag" | "prerelease" | "major" | "sha" | "other";

/** The major version of a floating major tag (`v1` is 1), or undefined for any other ref. */
export function parseMajor(ref: string): number | undefined {
  const m = /^v(\d+)$/.exec(ref);
  return m ? Number(m[1]) : undefined;
}

export function classifyRef(ref: string): PinKind {
  const tag = parseTag(ref);
  if (tag) return isPrerelease(tag) ? "prerelease" : "tag";
  if (parseMajor(ref) !== undefined) return "major";
  if (/^[0-9a-f]{40}$/i.test(ref)) return "sha";
  return "other";
}

/** The pin lines of one file's text, in order. */
export function readPins(text: string): string[] {
  return [...text.matchAll(USES)].map((m) => m[2]);
}

export type PinOutcome =
  | { kind: "rewritten"; from: string }
  | { kind: "current" }
  | { kind: "newer"; from: string }
  | { kind: "major" | "sha" | "other"; from: string };

/**
 * Rewrites every release-tag or pre-release pin older than `target` (`v1.2.3`, `v2.0.0-beta.5`) and leaves the rest of the text
 * byte for byte: the replacement touches the ref only, so line endings and comments stay.
 */
export function rewritePins(text: string, target: string): { text: string; outcomes: PinOutcome[] } {
  const wanted = parseTag(target);
  if (!wanted) throw new Error(`rewritePins: ${target} is not a release version`);
  const outcomes: PinOutcome[] = [];
  const next = text.replace(USES, (whole, head: string, ref: string) => {
    const kind = classifyRef(ref);
    if (kind !== "tag" && kind !== "prerelease") return (outcomes.push({ kind, from: ref }), whole);
    const order = compareVersions(parseTag(ref)!, wanted);
    if (order === 0) return (outcomes.push({ kind: "current" }), whole);
    if (order > 0) return (outcomes.push({ kind: "newer", from: ref }), whole);
    outcomes.push({ kind: "rewritten", from: ref });
    return `${head}${target}`;
  });
  return { text: next, outcomes };
}

/** The slice of a file system the scan needs; `DoctorFs` has all of it. */
export interface PinFs {
  /** Names in a directory; empty when it cannot be listed. */
  list: (path: string) => string[];
  /** Like `list`, but throws when the directory exists and cannot be read; a missing one still throws ENOENT. */
  listStrict?: (path: string) => string[];
  read: (path: string) => string;
}

export interface FilePins {
  /** Repository-relative, with forward slashes. */
  file: string;
  refs: string[];
}

export interface WorkflowScan {
  files: FilePins[];
  /** Workflow files that exist but could not be read; their pins are unknown. */
  unreadable: string[];
  /** Set when `.github/workflows` exists but could not be listed. */
  unreadableDir?: string;
}

/** Workflow files at the top of `.github/workflows` that call a Wachiman reusable workflow. */
export function scanWorkflows(root: string, fs: PinFs): WorkflowScan {
  const dir = `${root.replace(/[\\/]+$/, "")}/${WORKFLOWS_DIR}`;
  const files: FilePins[] = [];
  const unreadable: string[] = [];
  let names: string[];
  try {
    names = (fs.listStrict ?? fs.list)(dir);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { files, unreadable };
    return { files, unreadable, unreadableDir: WORKFLOWS_DIR };
  }
  for (const name of names.filter((n) => /\.ya?ml$/.test(n)).sort()) {
    let text: string;
    try {
      text = fs.read(`${dir}/${name}`);
    } catch {
      unreadable.push(`${WORKFLOWS_DIR}/${name}`);
      continue;
    }
    const refs = readPins(text);
    if (refs.length > 0) files.push({ file: `${WORKFLOWS_DIR}/${name}`, refs });
  }
  return { files, unreadable };
}
