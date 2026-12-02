/**
 * `wachiman upgrade`: update the CLI, then the workflow pin in this repository.
 *
 * Step 1 installs the latest release with the package manager that owns the global install, but only
 * when it can be identified positively: bun (under its global dir) or npm (under `npm prefix -g`).
 * pnpm, yarn, volta, a clone or a `wachiman-dev` build are refused, never guessed. Step 2 rewrites the pins in
 * `.github/workflows/*.yml` to that release and prints the git commands to commit them; it never
 * commits. Both the package manager and the registry lookup are injected, so no test touches
 * either. An exact pin is moved to the release. A caller on the major tag (`@v1`, the default of
 * ADR 0001) already follows every release of its major version, so it is reported as following and
 * left alone.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { UsageError } from "../config";
import { spawnGit, type GitRunner } from "../evidence";
import { parseFlags } from "../flags";
import { detectInstall, type InstallKind } from "../install-kind";
import { compareVersions, parseMajor, parseTag, rewritePins, scanWorkflows, type PinFs, type PinOutcome, type SemVer } from "./pin";

export interface UpgradeOptions {
  repoDir: string;
  check: boolean;
  repoOnly: boolean;
  /** `v1.2.3`, normalized. */
  to?: string;
}

export const upgradeUsage = "wachiman upgrade [--check] [--repo-only] [--to <version>] [--repo-dir <dir>]";

/** The arguments after `upgrade` (`--repo-dir` is already taken out and arrives as `repoDir`). */
export function parseUpgradeArgs(argv: string[], repoDir: string): UpgradeOptions | { help: true } {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const { positionals, values, booleans } = parseFlags(argv, { values: ["--to"], booleans: ["--check", "--repo-only"] }, "upgrade");
  if (positionals.length > 0) throw new UsageError(`upgrade takes no argument "${positionals[0]}".`);
  const check = booleans["--check"] === true;
  const repoOnly = booleans["--repo-only"] === true;
  if (check && (repoOnly || values["--to"] !== undefined)) throw new UsageError("--check cannot be used with --repo-only or --to.");
  let to: string | undefined;
  if (values["--to"] !== undefined) {
    const tag = parseTag(values["--to"]);
    if (!tag) throw new UsageError(`--to needs a release version such as v1.2.3, got "${values["--to"]}".`);
    to = `v${tag.join(".")}`;
  }
  return { repoDir, check, repoOnly, ...(to !== undefined ? { to } : {}) };
}

export interface UpgradeDeps {
  install?: InstallKind;
  /** The running CLI's version (`1.2.3`). */
  version: string;
  /** Runs a package manager with the terminal inherited; returns its exit status (null when it did not start). */
  run?: (command: string, args: string[]) => number | null;
  /** The latest published version (`1.2.3`), or undefined when it cannot be read. */
  latest?: () => string | undefined;
  /**
   * The `wachimanDataCollection` field of the release `spec` (`latest` or `1.2.3`) as the registry returns it, or
   * undefined. Not validated here: `dataNotices` ignores anything malformed. The default shares the one `npm view`
   * request with `latest`.
   */
  dataCollection?: (spec: string) => unknown;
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

/** What `npm view wachiman version wachimanDataCollection --json` printed: an object, or a bare version string when the field is absent. */
export interface RegistryView {
  version?: string;
  dataCollection?: unknown;
  /** The request itself failed (non-zero exit, timeout, unparseable output), as opposed to the field being absent. */
  lookupFailed?: true;
}

export function parseRegistryView(stdout: string): RegistryView {
  try {
    const body: unknown = JSON.parse(stdout);
    const object = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const version = typeof body === "string" ? body : object.version;
    return { ...(typeof version === "string" && parseTag(version) ? { version } : {}), dataCollection: object.wachimanDataCollection };
  } catch {
    return { lookupFailed: true };
  }
}

/** The one registry request: `npm view wachiman[@spec] version wachimanDataCollection --json`, asked once per spec. */
const viewed = new Map<string, RegistryView>();
const registryView = (spec: string) => {
  const cached = viewed.get(spec);
  if (cached) return cached;
  const name = spec === "latest" ? "wachiman" : `wachiman@${spec}`;
  const run = spawnSync("npm", ["view", name, "version", "wachimanDataCollection", "--json"], {
    encoding: "utf8",
    timeout: 30_000,
    ...spawnShell(process.platform),
  });
  const result = run.status === 0 ? parseRegistryView(String(run.stdout)) : { lookupFailed: true as const };
  viewed.set(spec, result);
  return result;
};

const defaultLatest = () => registryView("latest").version;
/** Throws when the request failed, so `noticesFor` can tell a failed lookup from an absent field. */
const defaultDataCollection = (spec: string) => {
  const view = registryView(spec);
  if (view.lookupFailed) throw new Error("the registry request failed");
  return view.dataCollection;
};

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
  return found.map((n) => `  v${n.version.join(".")}: ${n.text}`);
}

const NOTICES_URL = "https://github.com/niway-dev/wachiman/blob/main/docs/on-your-machine.md";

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

export function runUpgrade(opts: UpgradeOptions, io: Io, deps: UpgradeDeps): number {
  const install = deps.install ?? detectInstall(deps.version);
  const current = parseTag(deps.version);
  const latest = deps.latest ?? defaultLatest;

  if (opts.check) {
    const found = latest();
    io.stdout(`Installed: v${deps.version}\n`);
    if (found === undefined) {
      io.stderr("wachiman: could not read the latest version from the npm registry.");
      return 1;
    }
    if (current === undefined) {
      io.stdout(
        `Latest:    v${found}\nThe installed version "${deps.version}" is not a release version, so it cannot be compared with v${found}.\n`,
      );
      return 0;
    }
    const newer = compareVersions(parseTag(found)!, current) > 0;
    io.stdout(`Latest:    v${found}\n${newer ? "Run `wachiman upgrade` to update.\n" : "You are up to date.\n"}`);
    if (newer) io.stdout(noticesFor(deps, io, "latest", deps.version, found));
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
      const found = opts.to === undefined ? latest() : opts.to.slice(1);
      if (found === undefined) {
        io.stderr("wachiman: could not read the latest version from the npm registry; nothing changed. Pass --to vX.Y.Z to choose one.");
        return 1;
      }
      if (current !== undefined && compareVersions(parseTag(found)!, current) <= 0) {
        io.stdout(`The CLI is already on v${deps.version}${opts.to ? ` (newer than or equal to ${opts.to})` : ""}; nothing to install.\n`);
        target ??= `v${found}`;
      } else {
        io.stdout(noticesFor(deps, io, opts.to === undefined ? "latest" : found, deps.version, found));
        const shown = [plan.command, ...plan.args].join(" ");
        io.stdout(`Installing v${found} with ${plan.manager}: ${shown}\n`);
        const status = (deps.run ?? defaultRun)(plan.command, plan.args);
        if (status === 0) {
          target ??= `v${found}`;
          io.stdout(`The CLI is now v${found}.\n`);
        } else {
          io.stderr(`wachiman: ${shown} ${status === null ? "could not start" : `failed with exit ${status}`}; the CLI is unchanged.`);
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
  const targetMajor = parseTag(target)?.[0];
  for (const { file } of files) {
    const path = `${root}/${file}`;
    try {
      const result = rewritePins(fs.read(path), target);
      if (result.outcomes.some((o) => o.kind === "rewritten")) {
        fs.write(path, result.text);
        changed.push(file);
        for (const o of result.outcomes) {
          const major = o.kind === "rewritten" ? parseTag(o.from)?.[0] : undefined;
          if (major !== undefined && targetMajor !== undefined && major < targetMajor) crossedMajor ??= o.from;
        }
      }
      for (const o of result.outcomes) {
        const line = o.kind === "major" ? majorLine(file, o.from, target) : undefined;
        const why = leftReason(o, target);
        if (line?.followed === true) following.push(line.text);
        else if (line) left.push(line.text);
        else if (why !== undefined) left.push(`  ${file}: ${why}`);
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

/** What to say about a caller on a major tag: that it follows, or, when a newer major exists, that it needs an edit by hand. */
function majorLine(file: string, ref: string, target: string): { text: string; followed: boolean } {
  const major = parseMajor(ref)!;
  const newer = parseTag(target)?.[0] ?? 0;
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
