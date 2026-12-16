/**
 * `wachiman upgrade`: update the CLI, then the workflow pin in this repository.
 *
 * Step 1 installs the latest release with the package manager that owns the global install, but only
 * when it can be identified positively: bun (under its global dir) or npm (under `npm prefix -g`).
 * pnpm, yarn, volta, a clone or a `wachiman-dev` build are refused, never guessed. Step 2 rewrites the pins in
 * `.github/workflows/*.yml` to that release and prints the git commands to commit them; it never
 * commits. Both the package manager and the registry lookup are injected, so no test touches
 * either. An exact pin is moved to the release. A caller on the major tag (`@v1`, the default of
 * docs/features/distribution.md) already follows every release of its major version, so it is reported as following and
 * left alone.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { UsageError } from "../config";
import { spawnGit, type GitRunner } from "../evidence";
import { parseFlags } from "../flags";
import { detectInstall, type InstallKind } from "../install-kind";
import {
  compareVersions,
  formatTag,
  isPrerelease,
  parseMajor,
  parseTag,
  rewritePins,
  scanWorkflows,
  type PinFs,
  type PinOutcome,
  type SemVer,
} from "./pin";
import { selectChannelTarget } from "./channel";
import { wachimanHome } from "../accounts/config";
import { clearNotifiedCache } from "../update-check/cache";
import { parseReleaseMetadata, type ReleaseMetadata } from "../update-check/metadata";

export { selectChannelTarget, type ChannelTarget, type UpgradeChannel } from "./channel";

export interface UpgradeOptions {
  repoDir: string;
  check: boolean;
  repoOnly: boolean;
  /** Follow the `next` dist-tag (pre-releases), unless a stable `latest` has overtaken it. */
  next: boolean;
  /** `v1.2.3` or `v2.0.0-beta.4`, normalized. */
  to?: string;
}

export const upgradeUsage = "wachiman upgrade [--check] [--next] [--repo-only] [--to <version>] [--repo-dir <dir>]";

/** The arguments after `upgrade` (`--repo-dir` is already taken out and arrives as `repoDir`). */
export function parseUpgradeArgs(argv: string[], repoDir: string): UpgradeOptions | { help: true } {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const { positionals, values, booleans } = parseFlags(
    argv,
    { values: ["--to"], booleans: ["--check", "--next", "--repo-only"] },
    "upgrade",
  );
  if (positionals.length > 0) throw new UsageError(`upgrade takes no argument "${positionals[0]}".`);
  const check = booleans["--check"] === true;
  const repoOnly = booleans["--repo-only"] === true;
  const next = booleans["--next"] === true;
  if (check && (repoOnly || values["--to"] !== undefined)) throw new UsageError("--check cannot be used with --repo-only or --to.");
  if (next && (repoOnly || values["--to"] !== undefined)) throw new UsageError("--next cannot be used with --repo-only or --to.");
  let to: string | undefined;
  if (values["--to"] !== undefined) {
    const tag = parseTag(values["--to"]);
    if (!tag) throw new UsageError(`--to needs a release version such as v1.2.3 or v2.0.0-beta.4, got "${values["--to"]}".`);
    to = formatTag(tag);
  }
  return { repoDir, check, repoOnly, next, ...(to !== undefined ? { to } : {}) };
}

export interface UpgradeDeps {
  install?: InstallKind;
  /** The running CLI's version (`1.2.3`). */
  version: string;
  /** Runs a package manager with the terminal inherited; returns its exit status (null when it did not start). */
  run?: (command: string, args: string[]) => number | null;
  /** The latest published version (`1.2.3`), or undefined when it cannot be read. */
  latest?: () => string | undefined;
  /** The version published under the `next` dist-tag (`2.0.0-beta.5`), or undefined when it cannot be read. Asked only when a pre-release is followed. */
  next?: () => string | undefined;
  /**
   * The `wachimanDataCollection` field of the release `spec` (`latest` or `1.2.3`) as the registry returns it, or
   * undefined. Not validated here: `dataNotices` ignores anything malformed. The default shares the one `npm view`
   * request with `latest`.
   */
  dataCollection?: (spec: string) => unknown;
  /**
   * The `wachimanRelease` metadata of the release `spec` (`latest`, `next` or `1.2.3`), already validated, or
   * undefined when it cannot be read. The default shares the one `npm view` request with `latest` and `next`.
   */
  releaseMeta?: (spec: string) => ReleaseMetadata | undefined;
  /** Called after the CLI was installed. The default forgets the last update notice (`~/.wachiman/update-check.json`). */
  onUpgraded?: () => void;
  git?: GitRunner;
  fs?: PinFs & { write: (path: string, text: string) => void };
  /** `process.env`, for `BUN_INSTALL`. */
  env?: Record<string, string | undefined>;
  /** npm's global prefix (`npm prefix -g`), or undefined when it cannot be read. Called only when the install is not bun's. */
  npmPrefix?: () => string | undefined;
}

/** npm and bun are `npm.cmd` and `bun.cmd` shims on Windows, which `spawn` finds only through a shell. */
export const spawnShell = (platform: NodeJS.Platform): { shell?: true } => (platform === "win32" ? { shell: true } : {});

type Spawn = (command: string, args: string[], options: Record<string, unknown>) => { status: number | null; stdout?: unknown };

export function makeRun(platform: NodeJS.Platform = process.platform, spawn: Spawn = spawnSync as unknown as Spawn) {
  return (command: string, args: string[]): number | null => spawn(command, args, { stdio: "inherit", ...spawnShell(platform) }).status;
}

const defaultRun = makeRun();

/** What `npm view wachiman version wachimanDataCollection wachimanRelease --json` printed: an object, or a bare version string when both fields are absent. */
export interface RegistryView {
  version?: string;
  dataCollection?: unknown;
  /** The release's `wachimanRelease`, validated against that version. */
  release?: ReleaseMetadata;
  /** The request itself failed (non-zero exit, timeout, unparseable output), as opposed to the field being absent. */
  lookupFailed?: true;
}

export function parseRegistryView(stdout: string): RegistryView {
  try {
    const body: unknown = JSON.parse(stdout);
    const object = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const version = typeof body === "string" ? body : object.version;
    const valid = typeof version === "string" && parseTag(version) ? version : undefined;
    return {
      ...(valid !== undefined ? { version: valid, release: parseReleaseMetadata(valid, object.wachimanRelease) } : {}),
      dataCollection: object.wachimanDataCollection,
    };
  } catch {
    return { lookupFailed: true };
  }
}

/** The one registry request: `npm view wachiman[@spec] version wachimanDataCollection wachimanRelease --json`, asked once per spec. */
const viewed = new Map<string, RegistryView>();
const registryView = (spec: string) => {
  const cached = viewed.get(spec);
  if (cached) return cached;
  const name = spec === "latest" ? "wachiman" : `wachiman@${spec}`;
  const run = spawnSync("npm", ["view", name, "version", "wachimanDataCollection", "wachimanRelease", "--json"], {
    encoding: "utf8",
    timeout: 30_000,
    ...spawnShell(process.platform),
  });
  const result = run.status === 0 ? parseRegistryView(String(run.stdout)) : { lookupFailed: true as const };
  viewed.set(spec, result);
  return result;
};

const defaultLatest = () => registryView("latest").version;
const defaultNext = () => registryView("next").version;
/** Throws when the request failed, so `noticesFor` can tell a failed lookup from an absent field. */
const defaultDataCollection = (spec: string) => {
  const view = registryView(spec);
  if (view.lookupFailed) throw new Error("the registry request failed");
  return view.dataCollection;
};

/** Not a failure: a lookup that fails or has no metadata simply shows no extra lines. */
const defaultReleaseMeta = (spec: string): ReleaseMetadata | undefined => {
  const view = registryView(spec);
  return view.lookupFailed ? undefined : view.release;
};

/** Forgets the last update notice, so the new CLI does not hear about the release it just installed. */
function forgetUpdateNotice(deps: UpgradeDeps): void {
  if (deps.onUpgraded !== undefined) return deps.onUpgraded();
  // Only the real package manager gets here with the real home; a test that injects `run` injects `onUpgraded` too.
  if (deps.run !== undefined) return;
  try {
    clearNotifiedCache(wachimanHome(deps.env ?? process.env));
  } catch {
    // An unusable WACHIMAN_HOME has nothing cached to forget.
  }
}

/** The headline and links of the release `spec`, as the lines `upgrade --check` prints. */
export function releaseLines(release: ReleaseMetadata | undefined): string[] {
  if (release === undefined) return [];
  return [
    ...(release.headline !== undefined ? [`  ${release.headline}`] : []),
    ...(release.benchmarkUrl !== undefined ? [`  Benchmarks: ${release.benchmarkUrl}`] : []),
    ...(release.postUrl !== undefined ? [`  Blog post:  ${release.postUrl}`] : []),
    `  Release:    ${release.releaseUrl}`,
  ];
}

/**
 * The notices of every release after `installed` up to `target`, oldest first. `field` maps a release version to a
 * one-line notice; anything that is not that is ignored, so a bad field never fails an upgrade.
 */
export function dataNotices(field: unknown, installed: string, target: string): string[] {
  const from = parseTag(installed);
  const to = parseTag(target);
  if (from === undefined || to === undefined || typeof field !== "object" || field === null || Array.isArray(field)) return [];
  const found: { version: SemVer; text: string }[] = [];
  for (const [key, text] of Object.entries(field)) {
    const version = parseTag(key);
    if (
      version &&
      typeof text === "string" &&
      text.trim() !== "" &&
      compareVersions(version, from) > 0 &&
      compareVersions(version, to) <= 0
    ) {
      found.push({ version, text: text.trim() });
    }
  }
  found.sort((a, b) => compareVersions(a.version, b.version));
  return found.map((n) => `  ${formatTag(n.version)}: ${n.text}`);
}

const NOTICES_URL = "https://github.com/niway-dev/wachiman/blob/main/docs/on-your-machine.md";

function releaseMetaFor(deps: UpgradeDeps, spec: string): ReleaseMetadata | undefined {
  try {
    return (deps.releaseMeta ?? defaultReleaseMeta)(spec);
  } catch {
    return undefined;
  }
}

/**
 * The notice text for the step from `installed` to `target`. An absent or empty field gives nothing; a failed lookup
 * gives one line on stderr. Neither fails the upgrade.
 */
function noticesFor(deps: UpgradeDeps, io: { stderr: (text: string) => void }, spec: string, installed: string, target: string): string {
  try {
    return noticeText(dataNotices((deps.dataCollection ?? defaultDataCollection)(spec), installed, target));
  } catch {
    io.stderr(`wachiman: could not check the release for data collection changes; see ${NOTICES_URL}`);
    return "";
  }
}

const noticeText = (lines: string[]) =>
  lines.length === 0 ? "" : `Data collection changes in this upgrade:\n${lines.join("\n")}\nSee ${NOTICES_URL}\n`;

/** `npm prefix -g`: the directory whose `lib/node_modules` (`node_modules` on Windows) holds npm's global packages. */
const defaultNpmPrefix = () => {
  const run = spawnSync("npm", ["prefix", "-g"], { encoding: "utf8", timeout: 30_000, ...spawnShell(process.platform) });
  const prefix = run.status === 0 ? String(run.stdout).trim() : "";
  return prefix === "" ? undefined : prefix;
};

const realFs = {
  listStrict: (path: string) => readdirSync(path),
  list: (path: string) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  read: (path: string) => readFileSync(path, "utf8"),
  write: (path: string, text: string) => writeFileSync(path, text),
};

/** The command that installs the latest release for this layout, or why it is not upgraded here. */
export type CliPlan = { kind: "command"; manager: "bun" | "npm"; command: string; args: string[] } | { kind: "refused"; reason: string };

/** A `wachiman-dev` build carries `-dev-<commit>` in its version (scripts/dev-build.sh). */
const isDevBuild = (version: string) => /-dev-/.test(version);

const slashes = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** True when `root` is `prefix` or below it, compared as given and after resolving symlinks (Homebrew, nvm). */
const under = (root: string, prefix: string) => {
  const inside = (r: string, p: string) => `${slashes(r)}/`.startsWith(`${slashes(p)}/`);
  return inside(root, prefix) || inside(real(root), real(prefix));
};

export function planCliUpgrade(
  install: InstallKind,
  spec = "latest",
  env: Record<string, string | undefined> = {},
  npmPrefix: () => string | undefined = () => undefined,
): CliPlan {
  if (install.kind === "source") {
    return {
      kind: "refused",
      reason:
        "this is a clone or a development build (wachiman-dev); update a clone with `git pull` (then `bun install`), and rebuild a dev build with scripts/dev-build.sh",
    };
  }
  if (install.kind === "exe") return { kind: "refused", reason: "this is a standalone executable; download the newer one" };
  const custom = env.BUN_INSTALL ? `${slashes(env.BUN_INSTALL)}/install/global/` : undefined;
  const bun =
    /[\\/]\.bun[\\/]install[\\/]global[\\/]/.test(install.root) || (custom !== undefined && `${slashes(install.root)}/`.startsWith(custom));
  if (bun) return { kind: "command", manager: "bun", command: "bun", args: ["add", "-g", `wachiman@${spec}`] };
  const prefix = npmPrefix();
  if (prefix !== undefined && under(install.root, prefix))
    return { kind: "command", manager: "npm", command: "npm", args: ["install", "-g", `wachiman@${spec}`] };
  return {
    kind: "refused",
    reason: `Wachiman was installed with a package manager this command does not drive (${install.root}): update it with that tool, then run \`wachiman upgrade --repo-only\``,
  };
}

type Io = { stdout: (text: string) => void; stderr: (line: string) => void };

/** The package spec is the last argument of the install command, whichever package manager runs it. */
const withSpec = <P extends { args: string[] }>(plan: P, spec: string): P => ({
  ...plan,
  args: [...plan.args.slice(0, -1), `wachiman@${spec}`],
});

export function runUpgrade(opts: UpgradeOptions, io: Io, deps: UpgradeDeps): number {
  const install = deps.install ?? detectInstall(deps.version);
  const current = parseTag(deps.version);
  const useNext = opts.next || (current !== undefined && isPrerelease(current));
  const readLatest = deps.latest ?? defaultLatest;
  const readNext = deps.next ?? defaultNext;
  const chooseTarget = () => {
    const latest = readLatest();
    const next = useNext ? readNext() : undefined;
    return { latest, next, chosen: selectChannelTarget(current, latest, next, useNext) };
  };
  const shown = (version: string | undefined) => (version !== undefined && parseTag(version) ? `v${version}` : undefined);

  if (opts.check) {
    const { latest, next, chosen } = chooseTarget();
    io.stdout(`Installed: v${deps.version}\n`);
    if (chosen === undefined) {
      if (shown(latest) !== undefined) io.stdout(`Latest:    ${shown(latest)}\n`);
      io.stderr(
        useNext && shown(latest) !== undefined
          ? "wachiman: could not read the next version from the npm registry."
          : useNext
            ? "wachiman: could not read the next or latest version from the npm registry."
            : "wachiman: could not read the latest version from the npm registry.",
      );
      return 1;
    }
    if (useNext && shown(next) !== undefined) io.stdout(`Next:      ${shown(next)}\n`);
    if (shown(latest) !== undefined) io.stdout(`Latest:    ${shown(latest)}\n`);
    if (current === undefined) {
      io.stdout(`The installed version "${deps.version}" is not a release version, so it cannot be compared with v${chosen.version}.\n`);
      return 0;
    }
    const newer = compareVersions(parseTag(chosen.version)!, current) > 0;
    const command = `wachiman upgrade${opts.next && chosen.channel === "next" ? " --next" : ""}`;
    if (!newer) io.stdout("You are up to date.\n");
    else if (chosen.graduated)
      io.stdout(`Stable v${chosen.version} has replaced the pre-release you are on. Run \`${command}\` to move to it.\n`);
    else io.stdout(`Run \`${command}\` to update.\n`);
    if (newer) {
      // Every newer release is shown here, whatever its importance; the passive notice shows only notable ones.
      const lines = releaseLines(releaseMetaFor(deps, chosen.channel));
      if (lines.length > 0) io.stdout(`${lines.join("\n")}\n`);
      io.stdout(noticesFor(deps, io, chosen.channel, deps.version, chosen.version));
    }
    return 0;
  }

  // The version the pins move to; undefined means the repository step is skipped.
  let target: string | undefined = opts.to;
  let code = 0;

  if (opts.repoOnly) {
    target ??= current ? `v${deps.version}` : undefined;
    if (target === undefined) {
      io.stderr(`wachiman: the installed version "${deps.version}" is not a release version; pass --to vX.Y.Z.`);
      return 1;
    }
  } else {
    // dev-build.sh stamps `<version>-dev-<commit>` and installs with npm into a prefix of its own, so the
    // install kind looks like a normal npm install; the version is the reliable marker.
    const plan: CliPlan = isDevBuild(deps.version)
      ? { kind: "refused", reason: "a development build: update it with scripts/dev-build.sh" }
      : planCliUpgrade(
          install,
          opts.to === undefined ? "latest" : opts.to.slice(1),
          deps.env ?? process.env,
          deps.npmPrefix ?? defaultNpmPrefix,
        );
    if (plan.kind === "refused") {
      io.stdout(`The CLI is not upgraded: ${plan.reason}.\n`);
    } else {
      const picked = opts.to === undefined ? chooseTarget() : undefined;
      const chosen = picked?.chosen;
      const found = opts.to === undefined ? chosen?.version : opts.to.slice(1);
      if (found === undefined) {
        const missing = useNext && shown(picked?.latest) !== undefined ? "next" : useNext ? "next or latest" : "latest";
        io.stderr(
          `wachiman: could not read the ${missing} version from the npm registry; nothing changed. Pass --to vX.Y.Z to choose one.`,
        );
        return 1;
      }
      const channel = chosen?.channel ?? "latest";
      if (current !== undefined && compareVersions(parseTag(found)!, current) <= 0) {
        io.stdout(`The CLI is already on v${deps.version}${opts.to ? ` (newer than or equal to ${opts.to})` : ""}; nothing to install.\n`);
        target ??= opts.to ?? `v${deps.version}`;
      } else {
        const run = opts.to === undefined ? withSpec(plan, channel) : plan;
        if (chosen?.graduated)
          io.stdout(`Stable v${found} has replaced the pre-release v${deps.version}; moving from the next channel to latest.\n`);
        io.stdout(noticesFor(deps, io, opts.to === undefined ? channel : found, deps.version, found));
        const command = [run.command, ...run.args].join(" ");
        io.stdout(`Installing v${found} with ${run.manager}: ${command}\n`);
        const status = (deps.run ?? defaultRun)(run.command, run.args);
        if (status === 0) {
          target ??= `v${found}`;
          io.stdout(`The CLI is now v${found}.\n`);
          // The new CLI must not hear about the release it just installed. Only the real package manager gets here
          // with the real home; a test that injects `run` injects `onUpgraded` too, or touches nothing.
          forgetUpdateNotice(deps);
        } else {
          io.stderr(`wachiman: ${command} ${status === null ? "could not start" : `failed with exit ${status}`}; the CLI is unchanged.`);
          // The pins would name a release the CLI could not install (with --to it may not exist).
          if (opts.to !== undefined) {
            io.stdout(
              `The repository pin was not touched: installing ${opts.to} failed. Use \`wachiman upgrade --repo-only --to ${opts.to}\` to pin it without installing.\n`,
            );
          } else {
            io.stdout(
              `The repository pin was not touched: installing v${found} failed. After upgrading the CLI by other means, run \`wachiman upgrade --repo-only\`.\n`,
            );
          }
          return 1;
        }
      }
    }
    if (target === undefined) {
      io.stdout(
        `The repository pin was not touched: there is no new version to move it to. After upgrading the CLI by other means, run \`wachiman upgrade --repo-only\`, or pass --to vX.Y.Z.\n`,
      );
      return code;
    }
  }

  return repoStep(opts, target, io, deps) || code;
}

function repoStep(opts: UpgradeOptions, target: string, io: Io, deps: UpgradeDeps): number {
  const fs = deps.fs ?? realFs;
  const top = (deps.git ?? spawnGit)(["rev-parse", "--show-toplevel"], { cwd: opts.repoDir, timeoutMs: 15_000 });
  const root = top.status === 0 && top.stdout.trim() !== "" ? top.stdout.trim() : undefined;
  if (root === undefined) {
    io.stdout(`The repository pin was not touched: ${opts.repoDir} is not a git repository.\n`);
    return 0;
  }
  const scan = scanWorkflows(root, fs);
  const files = scan.files;
  const unreadable = [...(scan.unreadableDir ? [`${scan.unreadableDir} (the directory could not be listed)`] : []), ...scan.unreadable];
  const warnUnreadable = () => {
    if (unreadable.length === 0) return 0;
    io.stderr(`wachiman: could not read, so their pins were not checked or changed:\n${unreadable.map((f) => `  ${f}`).join("\n")}`);
    return 1;
  };
  if (files.length === 0) {
    io.stdout(
      `No ${unreadable.length > 0 ? "readable " : ""}workflow in .github/workflows calls a Wachiman reusable workflow; nothing to pin.\n`,
    );
    return warnUnreadable();
  }
  const changed: string[] = [];
  const left: string[] = [];
  const following: string[] = [];
  const failed: string[] = [];
  let crossedMajor: string | undefined;
  const targetMajor = parseTag(target)?.major;
  for (const { file } of files) {
    const path = `${root}/${file}`;
    try {
      const result = rewritePins(fs.read(path), target);
      if (result.outcomes.some((o) => o.kind === "rewritten")) {
        fs.write(path, result.text);
        changed.push(file);
        for (const o of result.outcomes) {
          const major = o.kind === "rewritten" ? parseTag(o.from)?.major : undefined;
          if (major !== undefined && targetMajor !== undefined && major < targetMajor) crossedMajor ??= o.from;
        }
      }
      for (const o of result.outcomes) {
        const line = o.kind === "major" ? majorLine(file, o.from, target) : undefined;
        const why = leftReason(o, target);
        const list = line?.followed ? following : left;
        if (line && !list.includes(line.text)) list.push(line.text);
        else if (!line && why !== undefined) left.push(`  ${file}: ${why}`);
      }
    } catch (error) {
      failed.push(`  ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (changed.length > 0) {
    io.stdout(`Pinned Wachiman to ${target} in:\n${changed.map((f) => `  ${f}`).join("\n")}\n`);
    if (crossedMajor) io.stdout(`This crosses a major version (${crossedMajor} to ${target}): read the release notes before committing.\n`);
  } else {
    io.stdout(`No pin needed a change (target ${target}).\n`);
  }
  if (following.length > 0) io.stdout(`${following.join("\n")}\n`);
  if (left.length > 0) io.stdout(`Left as it was:\n${left.join("\n")}\n`);
  if (changed.length > 0) {
    io.stdout(
      `\nNothing is committed. To commit it:\n  git add ${changed.join(" ")}\n  git commit -m "chore: pin Wachiman to ${target}"\n`,
    );
  }
  if (failed.length > 0) io.stderr(`wachiman: could not rewrite, so these were not changed:\n${failed.join("\n")}`);
  return warnUnreadable() || (failed.length > 0 ? 1 : 0);
}

function majorLine(file: string, ref: string, target: string): { text: string; followed: boolean } {
  const major = parseMajor(ref)!;
  const targetTag = parseTag(target);
  const newer = targetTag?.major ?? 0;
  // A floating `v2` does not exist until stable 2.0.0, so a pre-release of a new major's `.0.0` is pinned exactly.
  if (major < newer && targetTag !== undefined && isPrerelease(targetTag) && targetTag.minor === 0 && targetTag.patch === 0)
    return {
      text: `  ${file}: follows ${ref}; ${target} is a new major pre-release, edit the line by hand to pin @${target}`,
      followed: false,
    };
  return major < newer
    ? { text: `  ${file}: follows ${ref}; ${target} is a new major version, edit the line by hand to move to it`, followed: false }
    : { text: `${file} follows ${ref}, which already receives every stable ${major}.x release; nothing to pin.`, followed: true };
}

function leftReason(o: PinOutcome, target: string): string | undefined {
  if (o.kind === "newer") return `pinned to ${o.from}, newer than ${target}; never downgraded`;
  if (o.kind === "sha") return `pinned to the commit ${o.from.slice(0, 12)}; update it by hand`;
  if (o.kind === "other") return `pinned to "${o.from}", which is not a release tag; update it by hand`;
  return undefined;
}
