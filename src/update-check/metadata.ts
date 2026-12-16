/**
 * The release metadata a maintainer publishes in `package.json` (`wachimanRelease`) and the choice of which
 * release a running CLI should hear about. Everything here is pure: the registry JSON is untrusted text that ends
 * up in the user's terminal, so every field is allowlisted, stripped of control characters, or dropped.
 * Why: docs/specs/2026-12-16-cli-update-notice-and-v2-upgrade-design.md, decisions 3 and 5.
 */
import { selectChannelTarget } from "../upgrade/channel";
import { compareVersions, isPrerelease, parseTag } from "../upgrade/pin";

export type ReleaseImportance = "routine" | "notable" | "major";

export interface ReleaseMetadata {
  /** The release this describes, without the `v`. */
  version: string;
  importance: ReleaseImportance;
  headline?: string;
  releaseUrl: string;
  benchmarkUrl?: string;
  postUrl?: string;
}

/** What one dist-tag points at. `release` is null when the cache holds no metadata for it. */
export interface ChannelSnapshot {
  version: string;
  release: ReleaseMetadata | null;
}

export interface UpdateCandidate {
  from: string;
  to: string;
  channel: "latest" | "next";
  /** A pre-release install moving to the stable release that replaced it. */
  graduated: boolean;
  release: ReleaseMetadata;
}

export const MAX_HEADLINE_LENGTH = 140;

/** The GitHub release page of a version; every release has one, so it is the fallback link. */
export const defaultReleaseUrl = (version: string): string => `https://github.com/niway-dev/wachiman/releases/tag/v${version}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Built from strings so the control characters are explicit and the source holds none of them.
const ESC = "\\u001b";
/** CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL|ST`), and any other two-character `ESC x` sequence. */
const ANSI = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)?|${ESC}[@-Z\\\\-_]`, "g");
/** C0, DEL, C1, and the bidirectional and zero-width controls that can reorder or hide text. */
const INVISIBLE = "\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff";
const CONTROL = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${INVISIBLE}]`, "g");
const HAS_CONTROL = new RegExp(`[\\u0000-\\u0020\\u007f-\\u009f${INVISIBLE}]`);

/** One printable line of at most 140 characters, or undefined when nothing printable is left. */
export function sanitizeHeadline(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(ANSI, "").replace(/\s+/g, " ").replace(CONTROL, "").replace(/\s+/g, " ").trim();
  if (text === "") return undefined;
  return Array.from(text).slice(0, MAX_HEADLINE_LENGTH).join("").trimEnd();
}

/**
 * An https link on `wachiman.dev` or under `github.com/niway-dev/wachiman/`, normalised; anything else is
 * undefined. No credentials, no port, no whitespace or control characters.
 */
export function validateReleaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || HAS_CONTROL.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return undefined;
  const host = url.hostname;
  const allowed =
    host === "wachiman.dev" || host === "www.wachiman.dev" || (host === "github.com" && url.pathname.startsWith("/niway-dev/wachiman/"));
  return allowed ? url.href : undefined;
}

const IMPORTANCE: readonly ReleaseImportance[] = ["routine", "notable", "major"];

/**
 * The metadata of release `pkgVersion` from the raw `wachimanRelease` value of its `package.json`. A value that
 * names another version is stale (release-please bumps the version and leaves the object behind), so it is ignored:
 * the release is routine, with no headline and the generated GitHub link.
 */
export function parseReleaseMetadata(pkgVersion: string, raw: unknown): ReleaseMetadata {
  const routine: ReleaseMetadata = { version: pkgVersion, importance: "routine", releaseUrl: defaultReleaseUrl(pkgVersion) };
  if (!isRecord(raw) || raw.version !== pkgVersion) return routine;
  const importance = IMPORTANCE.find((i) => i === raw.importance) ?? "routine";
  const headline = sanitizeHeadline(raw.headline);
  const benchmarkUrl = validateReleaseUrl(raw.benchmarkUrl);
  const postUrl = validateReleaseUrl(raw.postUrl);
  return {
    version: pkgVersion,
    importance,
    ...(headline !== undefined ? { headline } : {}),
    releaseUrl: validateReleaseUrl(raw.releaseUrl) ?? routine.releaseUrl,
    ...(benchmarkUrl !== undefined ? { benchmarkUrl } : {}),
    ...(postUrl !== undefined ? { postUrl } : {}),
  };
}

/**
 * The release `installedVersion` should be told about, by the same rule as `wachiman upgrade`: a stable install
 * follows `latest`; a pre-release follows `next` until a stable release overtakes it. Undefined when nothing newer
 * exists or a version cannot be read.
 */
export function pickUpdate(
  installedVersion: string,
  snapshots: { latest?: ChannelSnapshot | null; next?: ChannelSnapshot | null },
): UpdateCandidate | undefined {
  const installed = parseTag(installedVersion);
  if (installed === undefined) return undefined;
  const chosen = selectChannelTarget(installed, snapshots.latest?.version, snapshots.next?.version, isPrerelease(installed));
  const target = chosen === undefined ? undefined : parseTag(chosen.version);
  if (chosen === undefined || target === undefined || compareVersions(target, installed) <= 0) return undefined;
  const snapshot = chosen.channel === "latest" ? snapshots.latest : snapshots.next;
  return {
    from: installedVersion,
    to: chosen.version,
    channel: chosen.channel,
    graduated: chosen.graduated,
    release: snapshot?.release ?? parseReleaseMetadata(chosen.version, undefined),
  };
}

/** Only releases the maintainer marked `notable` or `major` interrupt a command; `upgrade --check` shows all. */
export const isNotableUpdate = (candidate: UpdateCandidate): boolean =>
  candidate.release.importance === "notable" || candidate.release.importance === "major";
