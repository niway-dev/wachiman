/**
 * Which npm dist-tag a CLI upgrade follows. It lives apart from `command.ts` so `src/update-check/` can pick the
 * same target as `wachiman upgrade` without importing the command (and the package-manager code behind it).
 */
import { compareVersions, isPrerelease, parseTag, type SemVer } from "./pin";

export type UpgradeChannel = "latest" | "next";

/** The release an upgrade moves to, and the npm dist-tag it is installed from. */
export interface ChannelTarget {
  channel: UpgradeChannel;
  /** `2.0.0-beta.5`, without the `v`. */
  version: string;
  /** A pre-release install is moving to a stable release. */
  graduated: boolean;
}

const stableVersion = (version: string | undefined): SemVer | undefined => {
  const v = version === undefined ? undefined : parseTag(version);
  return v !== undefined && !isPrerelease(v) ? v : undefined;
};

/**
 * Which dist-tag an upgrade follows. Without `useNext` it is `latest`. With it, `next` is followed unless the stable
 * `latest` is at least as new as `next`, or is the stable release of the pre-release line installed (`2.0.0` for
 * `2.0.0-beta.4`) even while `next` has moved on to another line: that is how a beta tester graduates to `2.0.0`
 * and is never left on `next`. Whatever cannot be read or parsed is skipped; undefined when no release is left.
 */
export function selectChannelTarget(
  installed: SemVer | undefined,
  latest: string | undefined,
  next: string | undefined,
  useNext: boolean,
): ChannelTarget | undefined {
  const stable = stableVersion(latest);
  if (!useNext) return stable !== undefined ? { channel: "latest", version: latest!, graduated: false } : undefined;
  const nextV = next === undefined ? undefined : parseTag(next);
  const graduated = installed !== undefined && isPrerelease(installed);
  const sameLine =
    installed !== undefined &&
    graduated &&
    stable !== undefined &&
    compareVersions(stable, installed) > 0 &&
    stable.major === installed.major &&
    stable.minor === installed.minor &&
    stable.patch === installed.patch;
  if (stable !== undefined && (sameLine || (nextV !== undefined && compareVersions(stable, nextV) >= 0)))
    return { channel: "latest", version: latest!, graduated };
  if (nextV !== undefined) return { channel: "next", version: next!, graduated: false };
  // `next` could not be read: only graduate when a newer stable release already superseded this pre-release.
  if (graduated && stable !== undefined && installed !== undefined && compareVersions(stable, installed) > 0)
    return { channel: "latest", version: latest!, graduated: true };
  return undefined;
}
