import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import type { GitRunner } from "../evidence";
import type { InstallKind } from "../install-kind";
import {
  dataNotices,
  makeRun,
  parseRegistryView,
  parseUpgradeArgs,
  planCliUpgrade,
  runUpgrade,
  selectChannelTarget,
  type UpgradeDeps,
  type UpgradeOptions,
} from "./command";
import type { ReleaseMetadata } from "../update-check/metadata";
import { classifyRef, compareVersions, formatTag, formatVersion, isPrerelease, parseTag, rewritePins, type SemVer } from "./pin";

const scratch: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-upgrade-"));
  scratch.push(dir);
  return dir;
};
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

const caller = (ref: string, extra = "") =>
  `# header\r\nname: Wachiman\r\njobs:\r\n  review:\r\n    uses: niway-dev/wachiman/.github/workflows/review.yml@${ref} # keep\r\n${extra}    secrets: inherit\r\n`;

describe("rewritePins", () => {
  test("moves an older tag and keeps every other byte", () => {
    const text = caller("v1.2.0");
    const out = rewritePins(text, "v1.3.0");
    expect(out.text).toBe(text.replace("@v1.2.0", "@v1.3.0"));
    expect(out.outcomes).toEqual([{ kind: "rewritten", from: "v1.2.0" }]);
  });

  test("leaves a commit SHA, a branch, a major tag and a newer tag alone", () => {
    for (const [ref, kind] of [
      ["a".repeat(40), "sha"],
      ["main", "other"],
      ["v1", "major"],
      ["v2.0.0", "newer"],
      ["v2.0.0-beta.1", "newer"],
    ] as const) {
      const text = caller(ref);
      const out = rewritePins(text, "v1.3.0");
      expect(out.text).toBe(text);
      expect(out.outcomes[0].kind).toBe(kind);
    }
    expect(classifyRef("v1.3.0")).toBe("tag");
    expect(classifyRef("v1")).toBe("major");
    expect(classifyRef("v1.3")).toBe("other");
    expect(classifyRef("v2.0.0-beta.4")).toBe("prerelease");
    expect(classifyRef("v1.2.0-rc.1")).toBe("prerelease");
    expect(classifyRef("v2.0.0-beta.4-dev-abc1234")).toBe("other");
  });

  test("moves an older pre-release pin to a newer pre-release or to the stable release, and never downgrades", () => {
    const text = caller("v2.0.0-beta.4");
    expect(rewritePins(text, "v2.0.0-beta.5")).toEqual({
      text: text.replace("@v2.0.0-beta.4", "@v2.0.0-beta.5"),
      outcomes: [{ kind: "rewritten", from: "v2.0.0-beta.4" }],
    });
    expect(rewritePins(text, "v2.0.0").text).toBe(text.replace("@v2.0.0-beta.4", "@v2.0.0"));
    expect(rewritePins(caller("v2.0.0-beta.2"), "v2.0.0-beta.10").outcomes).toEqual([{ kind: "rewritten", from: "v2.0.0-beta.2" }]);
    expect(rewritePins(text, "v2.0.0-beta.4")).toEqual({ text, outcomes: [{ kind: "current" }] });
    expect(rewritePins(text, "v2.0.0-beta.3")).toEqual({ text, outcomes: [{ kind: "newer", from: "v2.0.0-beta.4" }] });
    for (const ref of ["v2.0.0", "v2.0.0-beta.10"]) {
      const held = caller(ref);
      expect(rewritePins(held, "v2.0.0-beta.9").text).toBe(held);
    }
    expect(rewritePins(caller("v1.9.0"), "v2.0.0-beta.1").outcomes).toEqual([{ kind: "rewritten", from: "v1.9.0" }]);
  });

  test("a pre-release target leaves @v1, a SHA and a branch alone", () => {
    for (const [ref, kind] of [
      ["v1", "major"],
      ["a".repeat(40), "sha"],
      ["main", "other"],
    ] as const) {
      const text = caller(ref);
      expect(rewritePins(text, "v2.0.0-beta.5")).toEqual({ text, outcomes: [{ kind, from: ref }] });
    }
  });

  test("an equal pin is current, and a different action is never touched", () => {
    const text = "    uses: actions/checkout@v4\n    uses: niway-dev/wachiman/.github/workflows/review.yml@v1.3.0\n";
    expect(rewritePins(text, "v1.3.0")).toEqual({ text, outcomes: [{ kind: "current" }] });
  });

  test("handles several pins in one file, including list items and quotes", () => {
    const text =
      '- uses: "niway-dev/wachiman/.github/workflows/review.yml@v1.0.0"\n  uses: niway-dev/wachiman/.github/workflows/review-platform.yml@v1.1.0\n';
    const out = rewritePins(text, "v1.4.0");
    expect(out.text).toBe(text.replace("@v1.0.0", "@v1.4.0").replace("@v1.1.0", "@v1.4.0"));
    expect(out.outcomes).toHaveLength(2);
  });
});

const v = (ref: string): SemVer => {
  const tag = parseTag(ref);
  if (!tag) throw new Error(`${ref} did not parse`);
  return tag;
};

describe("parseTag and compareVersions", () => {
  test("reads stable and pre-release tags with or without the v", () => {
    expect(parseTag("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseTag("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseTag("v2.0.0-beta.4")).toEqual({ major: 2, minor: 0, patch: 0, prerelease: ["beta", 4] });
    expect(parseTag("2.0.0-beta.10")?.prerelease).toEqual(["beta", 10]);
    expect(parseTag("v1.0.0-rc.1")?.prerelease).toEqual(["rc", 1]);
    expect(parseTag("v1.0.0-0a.0")?.prerelease).toEqual(["0a", 0]);
  });

  test("rejects -dev- builds, leading zeros, build metadata, floating tags and malformed input", () => {
    for (const bad of [
      "1.15.0-dev-abc1234",
      "v2.0.0-beta.4-dev-abc1234",
      "v1.2.3-beta.01",
      "v01.2.3",
      "v1.02.3",
      "v1.2.3+build.5",
      "v2.0.0-beta.4+sha",
      "latest",
      "next",
      "v1",
      "v1.3",
      "v1.2.3-",
      "v1.2.3-beta.",
      "v1.2.3-.beta",
      "v1.2.3-be ta",
      "v1.2..3",
      "",
    ])
      expect(parseTag(bad)).toBeUndefined();
  });

  test("formats a version and a tag back to what was parsed", () => {
    expect(formatVersion(v("v2.0.0-beta.4"))).toBe("2.0.0-beta.4");
    expect(formatTag(v("2.0.0-beta.4"))).toBe("v2.0.0-beta.4");
    expect(formatTag(v("1.2.3"))).toBe("v1.2.3");
    expect(isPrerelease(v("2.0.0-beta.4"))).toBe(true);
    expect(isPrerelease(v("2.0.0"))).toBe(false);
  });

  test("orders by SemVer 2.0.0 precedence, not lexically", () => {
    const ascending = [
      "1.9.0",
      "1.10.0",
      "2.0.0-alpha",
      "2.0.0-alpha.1",
      "2.0.0-alpha.beta",
      "2.0.0-beta",
      "2.0.0-beta.2",
      "2.0.0-beta.10",
      "2.0.0-beta.11",
      "2.0.0-rc.1",
      "2.0.0",
      "2.0.1-beta.1",
      "2.0.1",
    ].map(v);
    for (let i = 0; i < ascending.length; i++)
      for (let j = 0; j < ascending.length; j++) expect(Math.sign(compareVersions(ascending[i], ascending[j]))).toBe(Math.sign(i - j));
  });

  test("a numeric identifier is older than a string one, and a longer list is newer than its prefix", () => {
    expect(compareVersions(v("1.0.0-1"), v("1.0.0-alpha"))).toBeLessThan(0);
    expect(compareVersions(v("1.0.0-alpha.1"), v("1.0.0-alpha"))).toBeGreaterThan(0);
    expect(compareVersions(v("2.0.0-beta.5"), v("2.0.0"))).toBeLessThan(0);
  });
});

describe("parseUpgradeArgs", () => {
  test("normalizes --to and refuses a bad version or --check with the others", () => {
    expect(parseUpgradeArgs(["--to", "1.2.3"], "/r")).toMatchObject({ to: "v1.2.3", check: false, repoOnly: false, next: false });
    expect(() => parseUpgradeArgs(["--to", "latest"], "/r")).toThrow(UsageError);
    expect(() => parseUpgradeArgs(["--check", "--repo-only"], "/r")).toThrow(UsageError);
    expect(() => parseUpgradeArgs(["now"], "/r")).toThrow(UsageError);
    expect(parseUpgradeArgs(["--help"], "/r")).toEqual({ help: true });
  });

  test("--next stands alone or with --check, and --to takes a pre-release", () => {
    expect(parseUpgradeArgs(["--next"], "/r")).toMatchObject({ next: true, check: false });
    expect(parseUpgradeArgs(["--check", "--next"], "/r")).toMatchObject({ next: true, check: true });
    expect(() => parseUpgradeArgs(["--next", "--to", "v2.0.0-beta.5"], "/r")).toThrow(UsageError);
    expect(() => parseUpgradeArgs(["--next", "--repo-only"], "/r")).toThrow(UsageError);
    expect(parseUpgradeArgs(["--to", "v2.0.0-beta.5"], "/r")).toMatchObject({ to: "v2.0.0-beta.5" });
    expect(parseUpgradeArgs(["--to", "2.0.0-beta.5"], "/r")).toMatchObject({ to: "v2.0.0-beta.5" });
    expect(() => parseUpgradeArgs(["--to", "v2.0.0-beta.4-dev-abc1234"], "/r")).toThrow(UsageError);
    expect(() => parseUpgradeArgs(["--to", "v2.0.0-beta.01"], "/r")).toThrow(UsageError);
  });
});

describe("planCliUpgrade", () => {
  test("picks bun or npm from the package root, and refuses a clone and an executable", () => {
    const at = (root: string): InstallKind => ({ kind: "npm", root });
    expect(planCliUpgrade(at("/Users/me/.bun/install/global/node_modules/wachiman"))).toMatchObject({
      command: "bun",
      args: ["add", "-g", "wachiman@latest"],
    });
    expect(planCliUpgrade(at("/usr/local/lib/node_modules/wachiman"), "latest", {}, () => "/usr/local")).toMatchObject({
      command: "npm",
      args: ["install", "-g", "wachiman@latest"],
    });
    expect(planCliUpgrade({ kind: "source", root: "/code/wachiman" }).kind).toBe("refused");
    expect(planCliUpgrade({ kind: "exe", version: "1.0.0" }).kind).toBe("refused");
  });
});

describe("planCliUpgrade, installs it cannot identify", () => {
  const at = (root: string): InstallKind => ({ kind: "npm", root });
  test("pnpm, yarn and volta globals are refused with the path, even though npm exists", () => {
    for (const root of [
      "/Users/me/Library/pnpm/global/5/node_modules/wachiman",
      "/Users/me/.config/yarn/global/node_modules/wachiman",
      "/Users/me/.yarn/global/node_modules/wachiman",
      "/Users/me/.volta/tools/image/packages/wachiman/lib/node_modules/wachiman",
    ]) {
      const plan = planCliUpgrade(at(root), "latest", {}, () => "/usr/local");
      expect(plan.kind).toBe("refused");
      expect(plan.kind === "refused" && plan.reason).toContain(`(${root})`);
      expect(plan.kind === "refused" && plan.reason).toContain("wachiman upgrade --repo-only");
    }
  });

  test("a real npm prefix, with a similar sibling directory not matching and a prefix that cannot be read refusing", () => {
    const root = "/Users/me/.nvm/versions/node/v22.1.0/lib/node_modules/wachiman";
    expect(planCliUpgrade(at(root), "latest", {}, () => "/Users/me/.nvm/versions/node/v22.1.0")).toMatchObject({ command: "npm" });
    expect(planCliUpgrade(at(root), "latest", {}, () => "/Users/me/.nvm/versions/node/v22.1")).toMatchObject({ kind: "refused" });
    expect(planCliUpgrade(at(root), "latest", {}, () => undefined).kind).toBe("refused");
  });

  test("runUpgrade runs no installer for a pnpm global, exits 0, and keeps the pins unless --to is given", () => {
    const a = caller("v1.0.0");
    const r = rig({ "a.yml": a });
    const pnpm = { install: at("/Users/me/Library/pnpm/global/5/node_modules/wachiman") };
    expect(r.go({}, pnpm)).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("does not drive");
    expect(r.go({ to: "v1.1.0" }, pnpm)).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toContain("@v1.1.0");
  });
});

describe("makeRun", () => {
  test("asks for a shell on win32 only, so npm.cmd and bun.cmd resolve", () => {
    const seen: Record<string, unknown>[] = [];
    const spawn = (_c: string, _a: string[], o: Record<string, unknown>) => (seen.push(o), { status: 0 });
    expect(makeRun("win32", spawn)("npm", ["install"])).toBe(0);
    makeRun("darwin", spawn)("npm", ["install"]);
    makeRun("linux", spawn)("bun", ["add"]);
    expect(seen[0]).toMatchObject({ shell: true, stdio: "inherit" });
    expect(seen[1]).not.toHaveProperty("shell");
    expect(seen[2]).not.toHaveProperty("shell");
  });
});

interface Rig {
  repo: string;
  out: string[];
  err: string[];
  runs: string[];
  latestCalls: number;
  go: (opts: Partial<UpgradeOptions>, deps?: Partial<UpgradeDeps>) => number;
  read: (file: string) => string;
}

function rig(files: Record<string, string>, { inRepo = true }: { inRepo?: boolean } = {}): Rig {
  const repo = temp();
  mkdirSync(join(repo, ".github/workflows"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, ".github/workflows", name), text);
  const git: GitRunner = () => ({ status: inRepo ? 0 : 128, stdout: inRepo ? `${repo}\n` : "", stderr: "" }) as ReturnType<GitRunner>;
  const r: Rig = {
    repo,
    out: [],
    err: [],
    runs: [],
    latestCalls: 0,
    read: (file) => readFileSync(join(repo, ".github/workflows", file), "utf8"),
    go: (opts, deps = {}) =>
      runUpgrade(
        { repoDir: repo, check: false, repoOnly: false, next: false, ...opts },
        { stdout: (t) => r.out.push(t), stderr: (l) => r.err.push(l) },
        {
          version: "1.2.0",
          install: { kind: "npm", root: "/usr/lib/node_modules/wachiman" },
          git,
          run: (c, a) => (r.runs.push([c, ...a].join(" ")), 0),
          latest: () => (r.latestCalls++, "1.3.0"),
          npmPrefix: () => "/usr",
          dataCollection: () => undefined,
          ...deps,
        },
      ),
  };
  return r;
}

describe("runUpgrade", () => {
  test("upgrades the CLI with npm, rewrites the pins in several files, and prints the commit commands", () => {
    const a = caller("v1.2.0");
    const r = rig({
      "a.yml": a,
      "b.yaml": caller("v1.1.0"),
      "ci.yml": "name: ci\non: push\n",
      "c.yml": caller("v1.2.0").replace("review.yml", "review-platform.yml"),
    });
    expect(r.go({})).toBe(0);
    expect(r.runs).toEqual(["npm install -g wachiman@latest"]);
    expect(r.read("a.yml")).toBe(a.replace("@v1.2.0", "@v1.3.0"));
    expect(r.read("b.yaml")).toContain("review.yml@v1.3.0");
    expect(r.read("c.yml")).toContain("review-platform.yml@v1.3.0");
    expect(r.read("ci.yml")).toBe("name: ci\non: push\n");
    const text = r.out.join("");
    expect(text).toContain("git add .github/workflows/a.yml .github/workflows/b.yaml .github/workflows/c.yml");
    expect(text).toContain('git commit -m "chore: pin Wachiman to v1.3.0"');
  });

  test("a bun global install runs bun", () => {
    const r = rig({ "a.yml": caller("v1.2.0") });
    r.go({}, { install: { kind: "npm", root: "/Users/me/.bun/install/global/node_modules/wachiman" } });
    expect(r.runs).toEqual(["bun add -g wachiman@latest"]);
  });

  test("a custom $BUN_INSTALL home runs bun, with either slash style", () => {
    const at = (root: string): InstallKind => ({ kind: "npm", root });
    expect(
      planCliUpgrade(at("/opt/bunhome/install/global/node_modules/wachiman"), "latest", { BUN_INSTALL: "/opt/bunhome" }),
    ).toMatchObject({ command: "bun" });
    expect(
      planCliUpgrade(at("D:\\tools\\bun\\install\\global\\node_modules\\wachiman"), "latest", { BUN_INSTALL: "D:\\tools\\bun\\" }),
    ).toMatchObject({ command: "bun" });
    expect(planCliUpgrade(at("/opt/bunhome/install/global/node_modules/wachiman"), "latest", {}, () => "/opt/bunhome")).toMatchObject({
      command: "npm",
    });
    expect(planCliUpgrade(at("/usr/lib/node_modules/wachiman"), "latest", { BUN_INSTALL: "/opt/bunhome" }, () => "/usr")).toMatchObject({
      command: "npm",
    });
  });

  test("--check reports both versions, installs nothing and writes nothing", () => {
    const a = caller("v1.2.0");
    const r = rig({ "a.yml": a });
    expect(r.go({ check: true })).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("Installed: v1.2.0");
    expect(r.out.join("")).toContain("Latest:    v1.3.0");
    expect(rig({}).go({ check: true }, { latest: () => undefined })).toBe(1);
  });

  test("a caller on the major tag is current: it is reported as following, not as something to fix", () => {
    const a = caller("v1");
    const r = rig({ "a.yml": a });
    expect(r.go({ repoOnly: true })).toBe(0);
    expect(r.read("a.yml")).toBe(a);
    const said = r.out.join("");
    expect(said).toContain("a.yml follows v1");
    expect(said).toContain("every stable 1.x release");
    expect(said).not.toContain("Left as it was");
    expect(said).not.toContain("by hand");
    expect(r.err).toEqual([]);
  });

  test("a file with two jobs on the major tag is reported once", () => {
    const r = rig({ "a.yml": caller("v1") + caller("v1") });
    expect(r.go({ repoOnly: true })).toBe(0);
    expect(r.out.join("").split("a.yml follows v1").length - 1).toBe(1);
  });

  test("a caller on the major tag is only mentioned when a newer major version exists", () => {
    const a = caller("v1");
    const r = rig({ "a.yml": a });
    expect(r.go({ repoOnly: true, to: "v2.0.0" })).toBe(0);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("a.yml: follows v1; v2.0.0 is a new major version, edit the line by hand to move to it");
  });

  test("--repo-only pins the installed version and never runs a package manager or asks the registry", () => {
    const r = rig({ "a.yml": caller("v1.0.0") });
    expect(r.go({ repoOnly: true })).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.latestCalls).toBe(0);
    expect(r.read("a.yml")).toContain("review.yml@v1.2.0");
  });

  test("a clone is not upgraded and its pins stay unless --to is given", () => {
    const a = caller("v1.0.0");
    const r = rig({ "a.yml": a });
    const source = { install: { kind: "source", root: "/code/wachiman" } as InstallKind };
    expect(r.go({}, source)).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("git pull");
    expect(r.out.join("")).toContain("--repo-only");
    expect(r.go({ to: "v1.1.0" }, source)).toBe(0);
    expect(r.read("a.yml")).toContain("@v1.1.0");
  });

  test("a development build is refused even when it looks like an npm install", () => {
    const a = caller("v1.0.0");
    const r = rig({ "a.yml": a });
    const npm = {
      install: { kind: "npm", root: "/home/u/.local/share/wachiman-dev/prefix/lib/node_modules/wachiman" } as InstallKind,
      version: "1.15.0-dev-abc1234",
    };
    expect(r.go({}, npm)).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.latestCalls).toBe(0);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("a development build: update it with scripts/dev-build.sh");
  });

  test("a failed install exits 1 and leaves the pins alone", () => {
    const a = caller("v1.0.0");
    const r = rig({ "a.yml": a });
    expect(r.go({}, { run: () => 1 })).toBe(1);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("The repository pin was not touched: installing v1.3.0 failed.");
    expect(r.out.join("")).not.toContain("no new version");
  });

  test("a failed install with --to does not move the pins and says why; --repo-only --to still does", () => {
    const a = caller("v1.0.0");
    const r = rig({ "a.yml": a });
    expect(r.go({ to: "v9.9.9" }, { run: () => 1 })).toBe(1);
    expect(r.read("a.yml")).toBe(a);
    expect(r.out.join("")).toContain("installing v9.9.9 failed");
    expect(r.go({ to: "v1.3.0", repoOnly: true }, { run: () => 1 })).toBe(0);
    expect(r.read("a.yml")).toContain("@v1.3.0");
  });

  test("--check says an unparsable installed version cannot be compared", () => {
    const r = rig({});
    expect(r.go({ check: true }, { version: "dev" })).toBe(0);
    const text = r.out.join("");
    expect(text).toContain("cannot be compared");
    expect(text).not.toContain("up to date");
  });

  test("an unreadable workflow file is named on stderr and makes the exit code 1, while readable files are still pinned", () => {
    const r = rig({ "a.yml": caller("v1.0.0"), "b.yml": caller("v1.0.0") });
    const fs = {
      list: (p: string) => readdirSync(p),
      read: (p: string) => {
        if (p.endsWith("b.yml")) throw new Error("EACCES");
        return readFileSync(p, "utf8");
      },
      write: (p: string, t: string) => writeFileSync(p, t),
    };
    expect(r.go({}, { fs })).toBe(1);
    expect(r.read("a.yml")).toContain("@v1.3.0");
    expect(r.read("b.yml")).toContain("@v1.0.0");
    expect(r.err.join("\n")).toContain(".github/workflows/b.yml");
  });

  test("a write that fails partway still reports what was rewritten and exits 1", () => {
    const r = rig({ "a.yml": caller("v1.0.0"), "b.yml": caller("v1.0.0") });
    const fs = {
      list: (p: string) => readdirSync(p),
      read: (p: string) => readFileSync(p, "utf8"),
      write: (p: string, t: string) => {
        if (p.endsWith("b.yml")) throw new Error("EROFS");
        writeFileSync(p, t);
      },
    };
    expect(r.go({}, { fs })).toBe(1);
    expect(r.read("a.yml")).toContain("@v1.3.0");
    expect(r.read("b.yml")).toContain("@v1.0.0");
    expect(r.out.join("")).toContain(".github/workflows/a.yml");
    expect(r.err.join("\n")).toContain("b.yml: EROFS");
  });

  test("an unreadable workflows directory is reported and exits 1", () => {
    const r = rig({ "a.yml": caller("v1.0.0") });
    const fs = {
      list: () => [],
      listStrict: () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
      read: (p: string) => readFileSync(p, "utf8"),
      write: () => {},
    };
    expect(r.go({}, { fs })).toBe(1);
    expect(r.err.join("\n")).toContain(".github/workflows");
  });

  test("a missing workflows directory is not an error", () => {
    const r = rig({});
    rmSync(join(r.repo, ".github"), { recursive: true, force: true });
    expect(r.go({})).toBe(0);
  });

  test("no registry answer and no --to changes nothing", () => {
    const r = rig({ "a.yml": caller("v1.0.0") });
    expect(r.go({}, { latest: () => undefined })).toBe(1);
    expect(r.runs).toEqual([]);
  });

  test("an up-to-date CLI installs nothing and still moves the pins", () => {
    const r = rig({ "a.yml": caller("v1.0.0") });
    expect(r.go({}, { latest: () => "1.2.0" })).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toContain("@v1.2.0");
  });

  test("--to older than the npm-installed CLI installs nothing and only moves the pins", () => {
    const r = rig({ "a.yml": caller("v1.0.0") });
    expect(r.go({ to: "v1.1.0" })).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out.join("")).toContain("nothing to install");
    expect(r.read("a.yml")).toContain("@v1.1.0");
  });

  test("a pin that crosses a major version asks for the release notes; a minor move does not", () => {
    const r = rig({ "a.yml": caller("v1.2.0") });
    expect(r.go({}, { latest: () => "2.0.0" })).toBe(0);
    expect(r.read("a.yml")).toContain("@v2.0.0");
    expect(r.out.join("")).toContain("crosses a major version (v1.2.0 to v2.0.0): read the release notes before committing");
    const minor = rig({ "a.yml": caller("v1.0.0") });
    minor.go({});
    expect(minor.out.join("")).not.toContain("major version");
  });

  test("a pre-release pin moves with an upgrade, and is named in the commit commands", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({}, { version: "2.0.0-beta.4", next: () => "2.0.0-beta.5", latest: () => "1.20.0" })).toBe(0);
    expect(r.runs).toEqual(["npm install -g wachiman@next"]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.5");
    expect(r.out.join("")).toContain('git commit -m "chore: pin Wachiman to v2.0.0-beta.5"');
  });

  test("a SHA, a branch and a newer pin are reported and left alone", () => {
    const files = { "a.yml": caller("a".repeat(40)), "b.yml": caller("main"), "c.yml": caller("v9.0.0") };
    const r = rig(files);
    expect(r.go({})).toBe(0);
    for (const [name, text] of Object.entries(files)) expect(r.read(name)).toBe(text);
    const text = r.out.join("");
    expect(text).toContain("No pin needed a change");
    expect(text).toContain("never downgraded");
    expect(text).toContain("not a release tag");
    expect(text).toContain("the commit aaaaaaaaaaaa");
    expect(text).not.toContain("git commit");
  });

  test("outside a git repository the pins are skipped with the reason", () => {
    const r = rig({ "a.yml": caller("v1.0.0") }, { inRepo: false });
    expect(r.go({})).toBe(0);
    expect(r.out.join("")).toContain("is not a git repository");
    expect(r.read("a.yml")).toContain("@v1.0.0");
  });
});

describe("data collection notices", () => {
  const field = { "1.3.0": "Sends the command name.", "1.2.5": "Older notice.", "1.4.0": "Too new." };

  test("dataNotices keeps releases after the installed one up to the target, oldest first", () => {
    expect(dataNotices(field, "1.2.0", "1.3.0")).toEqual(["  v1.2.5: Older notice.", "  v1.3.0: Sends the command name."]);
    expect(dataNotices(field, "1.3.0", "1.3.9")).toEqual([]);
    expect(dataNotices(field, "1.2.0", "1.2.4")).toEqual([]);
  });

  test("dataNotices ignores a missing or malformed field and bad entries", () => {
    for (const bad of [undefined, null, "text", 3, ["1.3.0"], {}]) expect(dataNotices(bad, "1.2.0", "1.3.0")).toEqual([]);
    expect(dataNotices({ "1.3.0": 5, nope: "x", "1.2.5": "  " }, "1.2.0", "1.3.0")).toEqual([]);
    expect(dataNotices(field, "not-a-version", "1.3.0")).toEqual([]);
  });

  test("the upgrade prints the heading and the pointer before the package manager runs", () => {
    const r = rig({});
    expect(r.go({}, { dataCollection: () => field })).toBe(0);
    const out = r.out.join("");
    expect(out).toContain("Data collection changes in this upgrade:");
    expect(out).toContain("v1.3.0: Sends the command name.");
    expect(out).not.toContain("Too new.");
    expect(out.indexOf("Data collection changes")).toBeLessThan(out.indexOf("Installing v1.3.0"));
    expect(out).toContain("https://github.com/niway-dev/wachiman/blob/main/docs/on-your-machine.md");
  });

  test("--check prints them only when an upgrade is available", () => {
    const r = rig({});
    expect(r.go({ check: true }, { dataCollection: () => field })).toBe(0);
    expect(r.out.join("")).toContain("Data collection changes in this upgrade:");
    const upToDate = rig({});
    upToDate.go({ check: true }, { latest: () => "1.2.0", dataCollection: () => field });
    expect(upToDate.out.join("")).not.toContain("Data collection");
  });

  test("nothing is printed for an absent, empty or malformed field", () => {
    for (const dataCollection of [() => undefined, () => ({}), () => "junk"]) {
      const r = rig({});
      expect(r.go({}, { dataCollection })).toBe(0);
      expect(r.out.join("")).not.toContain("Data collection");
      const c = rig({});
      expect(c.go({ check: true }, { dataCollection })).toBe(0);
      expect(c.out.join("")).toContain("Latest:    v1.3.0");
      expect(c.out.join("")).not.toContain("Data collection");
    }
  });

  test("a failed lookup prints one stderr line and the upgrade continues; an absent field prints none", () => {
    const boom = () => {
      throw new Error("boom");
    };
    const r = rig({});
    expect(r.go({}, { dataCollection: boom })).toBe(0);
    expect(r.err.filter((l) => l.includes("could not check the release for data collection changes"))).toHaveLength(1);
    expect(r.err.join("")).toContain("docs/on-your-machine.md");
    expect(r.out.join("")).toContain("The CLI is now v1.3.0");
    const c = rig({});
    expect(c.go({ check: true }, { dataCollection: boom })).toBe(0);
    expect(c.out.join("")).toContain("Latest:    v1.3.0");
    expect(c.err.join("")).toContain("could not check the release");
    const absent = rig({});
    absent.go({}, { dataCollection: () => undefined });
    expect(absent.err.join("")).not.toContain("could not check");
  });

  test("the notices come before the install, so a failed install still shows them", () => {
    const r = rig({});
    expect(r.go({}, { run: () => 1, dataCollection: () => field })).toBe(1);
    expect(r.out.join("")).toContain("Data collection");
  });
});

const routine = (version: string): ReleaseMetadata => ({
  version,
  importance: "routine",
  releaseUrl: `https://github.com/niway-dev/wachiman/releases/tag/v${version}`,
});

describe("parseRegistryView", () => {
  test("reads an object with both fields", () => {
    expect(parseRegistryView('{"version":"1.3.0","wachimanDataCollection":{"1.3.0":"x"}}')).toEqual({
      version: "1.3.0",
      dataCollection: { "1.3.0": "x" },
      release: routine("1.3.0"),
    });
  });
  test("a bare version string (no field published) still gives the version", () => {
    expect(parseRegistryView('"1.3.0"')).toEqual({ version: "1.3.0", dataCollection: undefined, release: routine("1.3.0") });
  });
  test("an object without the field still gives the version", () => {
    expect(parseRegistryView('{"version":"1.3.0"}')).toEqual({ version: "1.3.0", dataCollection: undefined, release: routine("1.3.0") });
  });
  test("reads wachimanRelease, and degrades it when it describes another version", () => {
    const meta = { version: "1.3.0", importance: "notable", headline: "Faster", releaseUrl: "https://wachiman.dev/r" };
    expect(parseRegistryView(JSON.stringify({ version: "1.3.0", wachimanRelease: meta })).release).toMatchObject({
      importance: "notable",
      headline: "Faster",
    });
    expect(parseRegistryView(JSON.stringify({ version: "1.3.1", wachimanRelease: meta })).release).toEqual(routine("1.3.1"));
  });
  test("malformed JSON and non-release versions give no version", () => {
    expect(parseRegistryView("not json")).toEqual({ lookupFailed: true });
    expect(parseRegistryView("")).toEqual({ lookupFailed: true });
    expect(parseRegistryView('{"version":"1.3.0-beta.1"}').version).toBe("1.3.0-beta.1");
    expect(parseRegistryView('"2.0.0-beta.5"').version).toBe("2.0.0-beta.5");
    expect(parseRegistryView('{"version":"2.0.0-beta.4-dev-abc1234"}').version).toBeUndefined();
    expect(parseRegistryView('"latest"').version).toBeUndefined();
  });
});

describe("selectChannelTarget", () => {
  const pick = (installed: string | undefined, latest: string | undefined, next: string | undefined, useNext = true) =>
    selectChannelTarget(installed === undefined ? undefined : v(installed), latest, next, useNext);

  test("without useNext it is latest (stable only), and nothing else is read", () => {
    expect(pick("1.2.0", "1.3.0", "2.0.0-beta.5", false)).toEqual({ channel: "latest", version: "1.3.0", graduated: false });
    expect(pick("1.2.0", "2.0.0-beta.5", "2.0.0-beta.5", false)).toBeUndefined();
    expect(pick("1.2.0", undefined, "2.0.0-beta.5", false)).toBeUndefined();
  });

  test("a pre-release install follows next while next is the newer line", () => {
    expect(pick("2.0.0-beta.4", "1.20.0", "2.0.0-beta.5")).toEqual({ channel: "next", version: "2.0.0-beta.5", graduated: false });
    expect(pick("2.0.0-beta.9", "1.20.0", "2.0.0-beta.10")?.channel).toBe("next");
    expect(pick("1.2.0", "1.3.0", "2.0.0-beta.1")?.channel).toBe("next");
  });

  test("it graduates to the stable release once latest is at least as new as next", () => {
    expect(pick("2.0.0-beta.4", "2.0.0", "2.0.0-beta.5")).toEqual({ channel: "latest", version: "2.0.0", graduated: true });
    expect(pick("2.0.0-beta.4", "2.0.0", "2.0.0")).toMatchObject({ channel: "latest", graduated: true });
    expect(pick("2.0.0-beta.4", "2.1.0", "2.0.0-beta.5")).toMatchObject({ channel: "latest", version: "2.1.0" });
  });

  test("it graduates to the stable release of the installed line even when next moved on", () => {
    expect(pick("2.0.0-beta.4", "2.0.0", "2.1.0-beta.1")).toEqual({ channel: "latest", version: "2.0.0", graduated: true });
    expect(pick("2.0.0-beta.4", "1.20.0", "2.1.0-beta.1")?.channel).toBe("next");
    expect(pick("2.0.0-beta.4", "2.0.1", "2.1.0-beta.1")?.channel).toBe("next");
  });

  test("a stable install on --next that is overtaken by latest is not marked as graduated", () => {
    expect(pick("1.2.0", "2.0.0", "2.0.0-beta.5")).toEqual({ channel: "latest", version: "2.0.0", graduated: false });
  });

  test("it handles partial lookups without masking a failed next check", () => {
    expect(pick("2.0.0-beta.4", "2.0.0", undefined)).toMatchObject({ channel: "latest", version: "2.0.0", graduated: true });
    expect(pick("2.0.0-beta.4", "2.1.0", undefined)).toMatchObject({ channel: "latest", version: "2.1.0", graduated: true });
    expect(pick("2.0.0-beta.4", undefined, "2.0.0-beta.5")).toMatchObject({ channel: "next" });
    expect(pick("2.0.0-beta.4", "not-a-version", "2.0.0-beta.5")).toMatchObject({ channel: "next" });
    expect(pick("2.0.0-beta.4", "1.20.0", undefined)).toBeUndefined();
    expect(pick("1.20.0", "1.20.0", undefined)).toBeUndefined();
    expect(pick("2.0.0-beta.4", undefined, undefined)).toBeUndefined();
    expect(pick(undefined, "1.3.0", "2.0.0-beta.1")?.channel).toBe("next");
  });
});

describe("release announcements and the update-notice hook", () => {
  const notable = (version: string): ReleaseMetadata => ({
    version,
    importance: "notable",
    headline: "Reviews cost 30% less",
    releaseUrl: `https://github.com/niway-dev/wachiman/releases/tag/v${version}`,
    benchmarkUrl: "https://wachiman.dev/benchmarks",
    postUrl: "https://www.wachiman.dev/blog/v1-3",
  });

  test("--check prints the headline and the links of the release it would install, and asks for the channel's spec", () => {
    const specs: string[] = [];
    const r = rig({});
    expect(r.go({ check: true }, { releaseMeta: (spec) => (specs.push(spec), notable("1.3.0")) })).toBe(0);
    const text = r.out.join("");
    expect(specs).toEqual(["latest"]);
    expect(text).toContain("  Reviews cost 30% less");
    expect(text).toContain("  Benchmarks: https://wachiman.dev/benchmarks");
    expect(text).toContain("  Blog post:  https://www.wachiman.dev/blog/v1-3");
    expect(text).toContain("  Release:    https://github.com/niway-dev/wachiman/releases/tag/v1.3.0");
  });

  test("--check prints nothing about a release when the install is up to date or there is no metadata", () => {
    const current = rig({});
    current.go({ check: true }, { latest: () => "1.2.0", releaseMeta: () => notable("1.2.0") });
    expect(current.out.join("")).not.toContain("Reviews cost 30% less");
    const bare = rig({});
    bare.go({ check: true }, { releaseMeta: () => undefined });
    expect(bare.out.join("")).not.toContain("Release:");
  });

  test("onUpgraded runs once after a successful install, and not after a failed one", () => {
    const ok = rig({});
    let called = 0;
    expect(ok.go({}, { onUpgraded: () => called++ })).toBe(0);
    expect(called).toBe(1);
    const failed = rig({});
    failed.go({}, { run: () => 1, onUpgraded: () => called++ });
    expect(called).toBe(1);
  });

  test("--repo-only and --check never call onUpgraded", () => {
    let called = 0;
    rig({ "a.yml": caller("v1.2.0") }).go({ repoOnly: true }, { onUpgraded: () => called++ });
    rig({}).go({ check: true }, { onUpgraded: () => called++ });
    expect(called).toBe(0);
  });
});

describe("runUpgrade on the next channel", () => {
  const beta = (extra: Partial<UpgradeDeps> = {}): Partial<UpgradeDeps> => ({
    version: "2.0.0-beta.4",
    latest: () => "1.20.0",
    next: () => "2.0.0-beta.5",
    ...extra,
  });

  test("a pre-release install installs wachiman@next with npm, and moves the pins to the beta", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({}, beta())).toBe(0);
    expect(r.runs).toEqual(["npm install -g wachiman@next"]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.5");
    expect(r.out.join("")).toContain("Installing v2.0.0-beta.5 with npm: npm install -g wachiman@next");
    expect(r.out.join("")).not.toContain("Stable");
  });

  test("a bun install runs bun add -g wachiman@next", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    r.go({}, beta({ install: { kind: "npm", root: "/Users/me/.bun/install/global/node_modules/wachiman" } }));
    expect(r.runs).toEqual(["bun add -g wachiman@next"]);
  });

  test("--next on a stable install follows next, and the registry is asked for next only then", () => {
    const r = rig({ "a.yml": caller("v1.2.0") });
    let asked = 0;
    expect(r.go({ next: true }, { latest: () => "1.3.0", next: () => (asked++, "2.0.0-beta.1") })).toBe(0);
    expect(r.runs).toEqual(["npm install -g wachiman@next"]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.1");
    const plain = rig({ "a.yml": caller("v1.2.0") });
    plain.go({}, { latest: () => "1.3.0", next: () => (asked++, "2.0.0-beta.1") });
    expect(plain.runs).toEqual(["npm install -g wachiman@latest"]);
    expect(asked).toBe(1);
  });

  test("it graduates from the beta to wachiman@latest when the stable release ships, and says so", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({}, beta({ latest: () => "2.0.0", next: () => "2.0.0-beta.5" }))).toBe(0);
    expect(r.runs).toEqual(["npm install -g wachiman@latest"]);
    expect(r.read("a.yml")).toContain("@v2.0.0");
    expect(r.out.join("")).toContain("Stable v2.0.0 has replaced the pre-release v2.0.0-beta.4");
  });

  test("an install already on the newest beta installs nothing and keeps the pin on it", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.3") });
    expect(r.go({}, beta({ next: () => "2.0.0-beta.4" }))).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.out.join("")).toContain("nothing to install");
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.4");
  });

  test("a failed next lookup while latest is older exits 1 instead of claiming up to date", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({}, beta({ next: () => undefined }))).toBe(1);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.4");
    expect(r.err.join("")).toContain("could not read the next version");

    const check = rig({});
    expect(check.go({ check: true }, beta({ next: () => undefined }))).toBe(1);
    expect(check.out.join("")).toContain("Latest:    v1.20.0");
    expect(check.out.join("")).not.toContain("You are up to date");
    expect(check.err.join("")).toContain("could not read the next version");
  });

  test("nothing readable exits 1 and changes nothing", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({}, beta({ latest: () => undefined, next: () => undefined }))).toBe(1);
    expect(r.runs).toEqual([]);
    expect(r.err.join("")).toContain("could not read");
  });

  test("--to a pre-release installs that exact version, and the channel is not asked", () => {
    const r = rig({ "a.yml": caller("v1.2.0") });
    expect(r.go({ to: "v2.0.0-beta.5" }, { next: () => assertNever() })).toBe(0);
    expect(r.runs).toEqual(["npm install -g wachiman@2.0.0-beta.5"]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.5");
    expect(r.out.join("")).toContain("This crosses a major version (v1.2.0 to v2.0.0-beta.5)");
  });

  test("--to an older beta than the install installs nothing and moves the pins", () => {
    const r = rig({ "a.yml": caller("v1.2.0") });
    expect(r.go({ to: "v2.0.0-beta.3" }, { version: "2.0.0-beta.4" })).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.3");
  });

  test("--check prints next and latest, and a pre-release install is told to run plain upgrade", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({ check: true }, beta())).toBe(0);
    const text = r.out.join("");
    expect(text).toContain("Installed: v2.0.0-beta.4");
    expect(text).toContain("Next:      v2.0.0-beta.5");
    expect(text).toContain("Latest:    v1.20.0");
    expect(text).toContain("Run `wachiman upgrade` to update.");
    expect(r.runs).toEqual([]);
    expect(r.read("a.yml")).toContain("@v2.0.0-beta.4");
  });

  test("--check --next from a stable install asks for --next, and a stable install without it never reads next", () => {
    const r = rig({});
    expect(r.go({ check: true, next: true }, { latest: () => "1.3.0", next: () => "2.0.0-beta.1" })).toBe(0);
    expect(r.out.join("")).toContain("Next:      v2.0.0-beta.1");
    expect(r.out.join("")).toContain("Run `wachiman upgrade --next` to update.");
    const plain = rig({});
    expect(plain.go({ check: true }, { next: () => assertNever() })).toBe(0);
    expect(plain.out.join("")).not.toContain("Next:");
  });

  test("--check reports the graduation to stable and is up to date on the newest beta", () => {
    const grad = rig({});
    grad.go({ check: true }, beta({ latest: () => "2.0.0" }));
    expect(grad.out.join("")).toContain("Stable v2.0.0 has replaced the pre-release you are on");
    const current = rig({});
    current.go({ check: true }, beta({ next: () => "2.0.0-beta.4" }));
    expect(current.out.join("")).toContain("You are up to date.");
  });

  test("--check reads the data-collection notices of the channel it would install", () => {
    const specs: string[] = [];
    const r = rig({});
    r.go({ check: true }, beta({ dataCollection: (spec) => (specs.push(spec), { "2.0.0-beta.5": "Sends a new field." }) }));
    expect(specs).toEqual(["next"]);
    expect(r.out.join("")).toContain("  v2.0.0-beta.5: Sends a new field.");
    const grad = rig({});
    const gradSpecs: string[] = [];
    grad.go({ check: true }, beta({ latest: () => "2.0.0", dataCollection: (spec) => (gradSpecs.push(spec), undefined) }));
    expect(gradSpecs).toEqual(["latest"]);
  });

  test("a -dev- build of a pre-release is not upgraded and reads nothing", () => {
    const r = rig({ "a.yml": caller("v2.0.0-beta.4") });
    expect(r.go({}, { version: "2.0.0-beta.4-dev-abc1234", next: () => assertNever() })).toBe(0);
    expect(r.runs).toEqual([]);
    expect(r.latestCalls).toBe(0);
    expect(r.out.join("")).toContain("a development build");
  });

  test("a caller on @v1 is told to pin the beta tag by hand, never to move to @v2", () => {
    const a = caller("v1");
    const r = rig({ "a.yml": a });
    expect(r.go({ repoOnly: true, to: "v2.0.0-beta.5" })).toBe(0);
    expect(r.read("a.yml")).toBe(a);
    const text = r.out.join("");
    expect(text).toContain("a.yml: follows v1; v2.0.0-beta.5 is a new major pre-release, edit the line by hand to pin @v2.0.0-beta.5");
    expect(text).not.toContain("@v2 ");
    expect(text).not.toContain("move to it");
  });

  test("an older beta pin crossing a major version from v1 asks for the release notes", () => {
    const r = rig({ "a.yml": caller("v1.9.0") });
    r.go({ repoOnly: true, to: "v2.0.0-beta.5" });
    expect(r.out.join("")).toContain("crosses a major version (v1.9.0 to v2.0.0-beta.5)");
  });

  test("the data-collection notices between two betas are read oldest first", () => {
    expect(
      dataNotices({ "2.0.0-beta.5": "b", "2.0.0-beta.10": "c", "2.0.0-beta.4": "old", "2.0.0": "d" }, "2.0.0-beta.4", "2.0.0-beta.10"),
    ).toEqual(["  v2.0.0-beta.5: b", "  v2.0.0-beta.10: c"]);
  });
});

const assertNever = (): never => {
  throw new Error("this must not be read");
};
