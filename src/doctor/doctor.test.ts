import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { repositoryKey } from "../history/store";
import { fakeToolchain, signedIn, type RecordedCall, type Tools } from "../../test/support/fake-toolchain";
import { emptyRepo, git, removeTempRepos, write } from "../../test/support/temp-repo";
import { buildDoctorReport, parseDoctorArgs, runDoctor, type DoctorDeps } from "./run";
import { redactReport, renderJson, renderText } from "./render";
import { realDoctorFs, tierOf, type DoctorReport, type DoctorRow } from "./checks";

const scratch: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  scratch.forEach((d) => rmSync(d, { recursive: true, force: true }));
  removeTempRepos();
});

const ROWS = [
  "wachiman",
  "bun",
  "git",
  "tar",
  "ripgrep",
  "lsp",
  "config",
  "providers",
  "profile",
  "auth",
  "environment",
  "project",
  "settings",
  "workflow-pin",
  "history",
  "skills",
  "isolation",
];

interface Machine {
  home: string;
  userHome: string;
  env: Record<string, string>;
  deps: DoctorDeps;
  calls: RecordedCall[];
  report: (opts?: Partial<Parameters<typeof buildDoctorReport>[0]>, env?: Record<string, string>) => ReturnType<typeof buildDoctorReport>;
}

/** A machine fixture: temp Wachiman and user homes and a fake toolchain; no real claude, git, bun or tar is started. */
function machine(tools: Tools = {}, extra: Partial<DoctorDeps> = {}): Machine {
  const home = join(temp("wachiman-doctor-"), ".wachiman");
  const userHome = temp("wachiman-doctor-user-");
  const env = { PATH: "/usr/bin", HOME: userHome, USER: "me", WACHIMAN_HOME: home };
  const { spawn, calls } = fakeToolchain(tools);
  const deps: DoctorDeps = {
    spawn,
    install: { kind: "source", root: "/opt/wachiman" },
    version: "1.9.0",
    platform: "darwin",
    arch: "arm64",
    userHome,
    which: () => null,
    runtime: { version: "1.5.0", path: "/opt/bun/bin/bun" },
    // The fake machine has an `rg` on PATH only as an absolute `/usr/bin/rg`; nothing else exists.
    fs: { ...realDoctorFs, exists: (p) => p === "/usr/bin/rg" || realDoctorFs.exists(p) },
    ...extra,
  };
  const m: Machine = {
    home,
    userHome,
    env,
    deps,
    calls,
    report: (opts = {}, e = {}) =>
      buildDoctorReport(
        { repoDir: temp("wachiman-cwd-"), allProfiles: false, json: true, redactPaths: false, ...opts },
        { ...env, ...e },
        deps,
      ),
  };
  return m;
}

const row = (report: { checks: DoctorRow[] }, id: string) => report.checks.find((r) => r.id === id)!;
const seed = (m: Machine, config: object) => {
  mkdirSync(m.home, { recursive: true });
  writeFileSync(join(m.home, "config.json"), JSON.stringify({ version: 1, profiles: {}, projects: {}, ...config }));
};

describe("doctor on a healthy machine", () => {
  test("every row is present, in order, the auth row says the network is unobserved, and the exit code is 0", () => {
    const m = machine();
    const report = m.report();
    expect(report.format).toBe("wachiman.doctor/1");
    expect(report.checks.map((r) => r.id)).toEqual(ROWS);
    expect(report.version).toBe("1.9.0");
    expect(report.install).toBe("source");
    expect(report.platform).toBe("darwin-arm64");
    expect(report.tier).toBe("supported");
    expect(report.profile).toEqual({ name: "default", kind: "default", rung: "builtIn" });
    expect(row(report, "auth")).toMatchObject({
      level: "required",
      status: "ok",
      detail: { networkObserved: "unknown", authMethod: "claude.ai" },
    });
    expect(report.failedRequired).toBe(0);
    expect(report.exitCode).toBe(0);
    for (const r of report.checks) if (r.level === "required") expect(r.status).not.toBe("fail");
  });

  test("the account e-mail and the raw auth JSON never reach the report", () => {
    const m = machine();
    const text = renderJson(m.report());
    expect(text).not.toContain("me@example.com");
    expect(text).not.toContain("loggedIn");
  });

  test("a subprocess runs with the allowlisted environment, never with the API key, and git never runs in the repository", () => {
    const m = machine();
    const repo = emptyRepo();
    const report = m.report({ repoDir: repo }, { ANTHROPIC_API_KEY: "sk-ant-secret", GH_TOKEN: "ghp_secret" });
    expect(row(report, "environment").status).toBe("fail");
    for (const call of m.calls) {
      expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(call.env.GH_TOKEN).toBeUndefined();
      expect(call.cwd).not.toBe(repo);
    }
    expect(JSON.stringify(report)).not.toContain("sk-ant-secret");
  });

  test("no Wachiman network request: fetch is stubbed to throw while doctor runs", () => {
    const real = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("network used");
    }) as unknown as typeof fetch;
    try {
      expect(machine().report().exitCode).toBe(0);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("required checks that fail turn the exit code to 1", () => {
  test("ANTHROPIC_API_KEY set: the environment row fails with the reason, and only the presence is reported", () => {
    const report = machine().report({}, { ANTHROPIC_API_KEY: "sk-ant-secret" });
    expect(row(report, "environment")).toMatchObject({ status: "fail", level: "required" });
    expect(row(report, "environment").evidence).toContain("ANTHROPIC_API_KEY");
    expect(row(report, "environment").evidence).toContain("refused");
    expect(report.failedRequired).toBe(1);
    expect(report.exitCode).toBe(1);
  });

  test("the ripgrep row reports the version found, and warns without failing when there is none or it is too old", () => {
    expect(row(machine().report(), "ripgrep")).toMatchObject({
      status: "ok",
      level: "optional",
      detail: { version: "15.2.0", source: "path" },
    });
    const missing = machine({ rg: null }).report();
    expect(row(missing, "ripgrep")).toMatchObject({ status: "warn", level: "optional" });
    expect(row(missing, "ripgrep").evidence).toContain("git grep");
    expect(row(missing, "ripgrep").fix).toContain("wachiman setup");
    expect(row(machine({ rg: "ripgrep 14.1.1 (rev abc)" }).report(), "ripgrep").status).toBe("warn");
    // The reason a candidate was ignored is in the row, so the user can fix the override.
    const relative = machine({ rg: null }).report({}, { WACHIMAN_RIPGREP: "relative/rg" });
    expect(row(relative, "ripgrep").evidence).toContain("must be an absolute path");
    expect(row(missing, "ripgrep").evidence).not.toContain("(");
    // Only an optional row: a machine with no ripgrep still passes.
    expect(missing.failedRequired).toBe(0);
    expect(missing.exitCode).toBe(0);
  });

  test("the lsp row sits right after ripgrep, reports where the servers are, and warns without failing when TypeScript has none", () => {
    const missing = machine().report();
    const ids = missing.checks.map((r) => r.id);
    expect(ids.indexOf("lsp")).toBe(ids.indexOf("ripgrep") + 1);
    expect(row(missing, "lsp")).toMatchObject({
      status: "warn",
      level: "optional",
      fix: "wachiman lsp install",
      detail: { typescript: null, go: null },
    });
    expect(row(missing, "lsp").evidence).toContain("tree-sitter only");
    expect(missing.failedRequired).toBe(0);
    expect(missing.exitCode).toBe(0);

    const onPath = machine({}, { which: (binary) => `/usr/local/bin/${binary}` }).report();
    expect(row(onPath, "lsp")).toMatchObject({ status: "ok", detail: { typescript: "path", go: "path" } });
    expect(row(onPath, "lsp").evidence).toContain(
      "typescript-language-server (path): /usr/local/bin/typescript-language-server; gopls: /usr/local/bin/gopls",
    );

    // A server only in the managed directory under the Wachiman home counts, and is reported as managed.
    const m = machine();
    const managed = join(m.home, "tools", "lsp", "node_modules", ".bin", "typescript-language-server");
    const base = m.deps.fs!;
    m.deps.fs = { ...base, exists: (p) => p === managed || base.exists(p) };
    expect(row(m.report(), "lsp")).toMatchObject({ status: "ok", detail: { typescript: "managed", go: null } });
  });

  test("a missing tar, an old bun and an old git each fail their own row", () => {
    expect(row(machine({ tar: null }).report(), "tar").status).toBe("fail");
    expect(machine({ tar: null }).report().exitCode).toBe(1);
    const old = machine({ git: "git version 2.20.1" }, { runtime: { version: "1.4.4", path: "/opt/bun/bin/bun" } }).report();
    expect(row(old, "bun")).toMatchObject({ status: "fail" });
    expect(row(old, "git")).toMatchObject({ status: "fail" });
    expect(old.failedRequired).toBe(2);
    expect(row(machine({ git: "git version 2.39.5 (Apple Git-154)" }).report(), "git").status).toBe("ok");
  });

  test("the bun row reports the Bun running Wachiman, so an older bun on PATH does not fail it", () => {
    const m = machine({ bun: "1.4.2" }, { runtime: { version: "1.5.0", path: "/pkg/node_modules/bun/bin/bun.exe" } });
    const report = m.report();
    expect(row(report, "bun")).toMatchObject({ status: "ok", detail: { version: "1.5.0", path: "/pkg/node_modules/bun/bin/bun.exe" } });
    expect(row(report, "bun").evidence).toContain("the Bun running Wachiman");
    expect(m.calls.some((c) => c.binary === "bun")).toBe(false);
    expect(report.exitCode).toBe(0);
  });

  test("outside Bun the bun row falls back to the bun on PATH", () => {
    const old = machine({ bun: "1.4.2" }, { runtime: { version: undefined, path: "/usr/bin/node" } }).report();
    expect(row(old, "bun")).toMatchObject({ status: "fail", detail: { version: "1.4.2" } });
  });

  test("a compiled executable skips the bun row and is not counted", () => {
    const report = machine({ bun: null }, { install: { kind: "exe", version: "1.9.0" } }).report();
    expect(row(report, "bun").status).toBe("skip");
    expect(report.install).toBe("exe");
    expect(report.exitCode).toBe(0);
  });

  test("signed out, an API-key sign-in and a binary that cannot report its directory fail the auth row with the fix", () => {
    const dir = temp("claude-work-");
    const run = (auth: (d: string | undefined) => { status: number; stdout: string }) => {
      const m = machine({ auth });
      seed(m, { profiles: { "work-a": { kind: "external", configDir: dir, createdAt: "t" } } });
      return m.report({ profile: "work-a" });
    };
    const signedOut = run(() => ({ status: 1, stdout: JSON.stringify({ loggedIn: false }) }));
    expect(row(signedOut, "auth")).toMatchObject({ status: "fail", fix: expect.stringContaining("wachiman profile login work-a") });
    expect(signedOut.exitCode).toBe(1);
    const apiKey = run((d) => signedIn(d, { authMethod: "api_key" }));
    expect(row(apiKey, "auth")).toMatchObject({ status: "fail", detail: { authMethod: "api_key", networkObserved: "unknown" } });
    const unverified = run(() => signedIn(undefined));
    expect(row(unverified, "auth").status).toBe("fail");
    expect(row(unverified, "auth").evidence).toContain("unverified");
    expect(row(unverified, "profile").status).toBe("ok");
  });

  test("a binary that does not answer --version fails the profile row and skips auth", () => {
    const m = machine({ claudeVersion: null });
    const report = m.report();
    expect(row(report, "profile").status).toBe("fail");
    expect(row(report, "auth")).toMatchObject({ status: "skip", detail: { networkObserved: "unknown" } });
    expect(report.failedRequired).toBe(1);
  });
});

describe("settings row: the repository's .wachiman.yml", () => {
  const settingsRow = (m: Machine, repo: string, env: Record<string, string> = {}) => row(m.report({ repoDir: repo }, env), "settings");

  test("outside a git working tree the row is skipped", () => {
    expect(row(machine().report(), "settings").status).toBe("skip");
  });

  test("no file: ok, with the defaults named as the source of the model and the effort", () => {
    const r = settingsRow(machine(), emptyRepo());
    expect(r).toMatchObject({
      level: "optional",
      status: "ok",
      detail: {
        file: null,
        valid: true,
        effectiveModel: "claude-sonnet-5-5",
        modelFrom: "default",
        effectiveEffort: "high",
        effortFrom: "default",
      },
    });
    expect(r.evidence).toContain("no .wachiman.yml");
    expect(r.evidence).toContain("base commit");
  });

  test("a file with model and effort: they are reported and win over the defaults", () => {
    const repo = emptyRepo();
    write(repo, { ".wachiman.yml": "kind: monorepo\nmodel: claude-opus-5-5\neffort: medium\n" });
    const r = settingsRow(machine(), repo);
    expect(r).toMatchObject({
      status: "ok",
      detail: {
        kind: "monorepo",
        model: "claude-opus-5-5",
        effort: "medium",
        effectiveModel: "claude-opus-5-5",
        modelFrom: "file",
        effectiveEffort: "medium",
        effortFrom: "file",
      },
    });
    expect(r.evidence).toContain("from .wachiman.yml");
  });

  test("an uncommitted file is reported as applying once committed, since runs read the committed file", () => {
    const repo = emptyRepo();
    write(repo, { ".wachiman.yml": "effort: medium\n" });
    const pending = settingsRow(machine(), repo);
    expect(pending.evidence).toContain("has changes that are not committed");
    expect(pending.evidence).not.toContain("a run here would use");
    expect(pending.detail).toMatchObject({ uncommitted: true });
    git(repo, "add", ".wachiman.yml");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "settings");
    const committed = settingsRow(machine(), repo);
    expect(committed.evidence).toContain("a run here would use model claude-sonnet-5-5 (default), effort medium (from .wachiman.yml)");
    expect(committed.detail).toMatchObject({ uncommitted: false });
  });

  test("an explicit WACHIMAN_MODEL / WACHIMAN_EFFORT wins over the file and is reported as the environment", () => {
    const repo = emptyRepo();
    write(repo, { ".wachiman.yml": "model: claude-opus-5-5\neffort: medium\n" });
    const r = settingsRow(machine(), repo, { WACHIMAN_MODEL: "claude-haiku-5-5", WACHIMAN_EFFORT: "max" });
    expect(r.detail).toMatchObject({
      effectiveModel: "claude-haiku-5-5",
      modelFrom: "env",
      effectiveEffort: "max",
      effortFrom: "env",
      model: "claude-opus-5-5",
    });
  });

  test("an invalid file is a warning with the fix, and the exit code stays 0", () => {
    const repo = emptyRepo();
    write(repo, { ".wachiman.yml": "effort: turbo\n" });
    const m = machine();
    const report = m.report({ repoDir: repo });
    expect(row(report, "settings")).toMatchObject({ level: "optional", status: "warn", detail: { valid: false } });
    expect(row(report, "settings").evidence).toContain('got "turbo"');
    expect(row(report, "settings").fix).toContain("remove it");
    expect(row(report, "settings").evidence).toContain("the working copy of .wachiman.yml is invalid");
    expect(row(report, "settings").evidence).toContain("takes effect once committed and merged");
    expect(row(report, "settings").evidence).not.toContain("stops");
    expect(report.failedRequired).toBe(0);
    expect(report.exitCode).toBe(0);
  });

  test("the old .github/wachiman.yml is a warning whose fix is mv (it works whether the file is tracked or not), and nothing is moved", () => {
    const repo = emptyRepo();
    write(repo, { ".github/wachiman.yml": "kind: single\n" });
    const r = settingsRow(machine(), repo);
    expect(r).toMatchObject({ status: "warn", level: "optional", fix: "mv .github/wachiman.yml .wachiman.yml" });
    expect(r.evidence).toContain("never read");
    expect(existsSync(join(repo, ".github", "wachiman.yml"))).toBe(true);
    expect(existsSync(join(repo, ".wachiman.yml"))).toBe(false);
  });

  test("with both files the fix is to merge, since mv would overwrite the root file", () => {
    const repo = emptyRepo();
    write(repo, { ".github/wachiman.yml": "kind: single\n", ".wachiman.yml": "kind: monorepo\n" });
    expect(settingsRow(machine(), repo).fix).toContain("merge");
  });

  test("a subfolder of the working tree finds the file at the root", () => {
    const repo = emptyRepo();
    write(repo, { ".wachiman.yml": "effort: low\n", "pkg/a.txt": "x" });
    expect(row(machine().report({ repoDir: join(repo, "pkg") }), "settings").detail).toMatchObject({
      effectiveEffort: "low",
      effortFrom: "file",
    });
  });
});

describe("configuration, profile and project rows", () => {
  test("no config file is ok; a corrupt one fails naming the field and the profile rows are skipped", () => {
    const m = machine();
    expect(row(m.report(), "config")).toMatchObject({ status: "ok", evidence: expect.stringContaining("no profiles registered") });
    mkdirSync(m.home, { recursive: true });
    writeFileSync(join(m.home, "config.json"), JSON.stringify({ version: 2, profiles: {}, projects: {} }));
    const report = m.report();
    expect(row(report, "config")).toMatchObject({ status: "fail", evidence: expect.stringContaining("version") });
    expect(row(report, "profile").status).toBe("skip");
    expect(row(report, "auth").status).toBe("skip");
    expect(row(report, "isolation").status).toBe("skip");
    expect(report.failedRequired).toBe(1);
  });

  test("the profile row names the rung, a binding beats WACHIMAN_PROFILE, and the ignored value is not printed", () => {
    const m = machine();
    const dir = temp("claude-work-");
    const other = temp("claude-other-");
    const repo = emptyRepo();
    git(repo, "remote", "add", "origin", "https://user:pw@github.com/acme/app.git");
    const key = repositoryKey(repo).key;
    seed(m, {
      profiles: {
        "work-a": { kind: "external", configDir: dir, createdAt: "t" },
        "ignored-profile": { kind: "external", configDir: other, createdAt: "t" },
      },
      projects: {
        [key]: { profile: "work-a", keyedBy: "remote", remote: "ssh://github.com/acme/app", name: "app", boundAt: "t", boundFrom: repo },
      },
    });
    const report = m.report({ repoDir: repo }, { WACHIMAN_PROFILE: "ignored-profile" });
    expect(report.profile).toEqual({ name: "work-a", kind: "external", rung: "binding" });
    expect(row(report, "profile").evidence).toContain("project binding");
    expect(row(report, "auth").status).toBe("ok");
    expect(row(report, "project")).toMatchObject({ status: "ok", detail: { key, bound: true, profile: "work-a" } });
    expect(row(report, "environment").evidence).toContain("WACHIMAN_PROFILE");
    expect(row(report, "environment").evidence).toContain("ignored");
    expect(JSON.stringify(report)).not.toContain("ignored-profile");
    expect(JSON.stringify(report)).not.toContain("user:pw");
    expect(row(report, "isolation")).toMatchObject({ status: "warn", level: "optional" });
    expect(report.exitCode).toBe(0);
  });

  test("a repository without a binding is reported as not bound; outside a repository the project row is skipped", () => {
    const m = machine();
    const repo = emptyRepo();
    expect(row(m.report({ repoDir: repo }), "project")).toMatchObject({ status: "ok", detail: { bound: false } });
    expect(row(m.report(), "project").status).toBe("skip");
  });

  test("CLAUDE_CONFIG_DIR exported is a warning for the default profile only, and a warning never fails the run", () => {
    const m = machine();
    const warn = m.report({}, { CLAUDE_CONFIG_DIR: "/somewhere" });
    expect(row(warn, "environment").status).toBe("warn");
    expect(warn.exitCode).toBe(0);
    const dir = temp("claude-work-");
    seed(m, { profiles: { "work-a": { kind: "external", configDir: dir, createdAt: "t" } } });
    expect(row(m.report({ profile: "work-a" }, { CLAUDE_CONFIG_DIR: "/somewhere" }), "environment").status).toBe("ok");
  });

  test("a name that resolves to nothing fails the profile row (exit 1), not a usage error", () => {
    const report = machine().report({ profile: "ghost" });
    expect(row(report, "profile")).toMatchObject({ status: "fail", fix: expect.stringContaining("wachiman profile list") });
    expect(row(report, "auth").status).toBe("skip");
    expect(report.exitCode).toBe(1);
  });

  test("a managed profile is inspected (required): a populated one fails, a clean one passes", () => {
    const m = machine();
    const dir = join(m.home, "claude-scratch");
    mkdirSync(dir, { recursive: true });
    seed(m, { profiles: { scratch: { kind: "managed", configDir: dir, createdAt: "t" } } });
    const clean = m.report({ profile: "isolated:scratch" });
    expect(row(clean, "isolation")).toMatchObject({ status: "ok", level: "required" });
    writeFileSync(join(dir, "CLAUDE.md"), "rules");
    const populated = m.report({ profile: "isolated:scratch" });
    // The remediation appears once, in `fix`, not also inside the evidence (asserted before toMatchObject, which rewrites the received row).
    const { evidence, fix } = row(populated, "isolation");
    expect(evidence).not.toContain("use another profile name");
    expect(fix).toContain("use another profile name");
    expect(row(populated, "isolation")).toMatchObject({
      status: "fail",
      level: "required",
      evidence: expect.stringContaining("CLAUDE.md"),
    });
    expect(populated.exitCode).toBe(1);
  });

  test("a managed profile whose directory is missing skips the isolation row instead of claiming it holds only a sign-in", () => {
    const m = machine();
    const dir = join(m.home, "claude-gone");
    seed(m, { profiles: { gone: { kind: "managed", configDir: dir, createdAt: "t" } } });
    const report = m.report({ profile: "isolated:gone" });
    expect(row(report, "profile").status).toBe("fail");
    expect(row(report, "isolation").status).toBe("skip");
    expect(row(report, "isolation").evidence).not.toContain("holds only a sign-in");
    expect(report.exitCode).toBe(1);
  });

  test("the history row counts repositories and warns about a directory open to other users", () => {
    const m = machine();
    expect(row(m.report(), "history").status).toBe("skip");
    const history = join(m.home, "history");
    mkdirSync(join(history, "app-aaaaaaaa"), { recursive: true });
    mkdirSync(join(history, "lib-bbbbbbbb"));
    chmodSync(history, 0o700);
    expect(row(m.report(), "history")).toMatchObject({ status: "ok", detail: { repositories: 2 } });
    chmodSync(history, 0o755);
    expect(row(m.report(), "history").status).toBe("warn");
  });

  test("the skills row reports where the skills are installed", () => {
    const m = machine();
    expect(row(m.report(), "skills").status).toBe("skip");
    mkdirSync(join(m.userHome, ".claude", "skills", "wachiman-review"), { recursive: true });
    const report = m.report();
    expect(row(report, "skills")).toMatchObject({
      status: "ok",
      detail: { "wachiman-review": true, "wachiman-loop": false, "wachiman-audit": false, "wachiman-eval": false },
    });
  });
});

describe("providers row: local provider registry and role summary", () => {
  test("skips when no non-Claude provider is registered or active", () => {
    const report = machine().report();
    expect(row(report, "providers")).toMatchObject({ id: "providers", level: "optional", status: "skip" });
    expect(row(report, "providers").evidence).toContain("no non-Claude local providers");
    expect(report.exitCode).toBe(0);
  });

  test("opencode ok, missing binary, and not signed in are reported without failing the run", () => {
    const okM = machine({ opencodeVersion: "2.6.6", opencodeSignedIn: true });
    seed(okM, { providers: ["opencode"] });
    const ok = okM.report({}, { OPENCODE_API_KEY: "opencode-secret" });
    expect(row(ok, "providers")).toMatchObject({
      level: "optional",
      status: "ok",
      detail: { providers: "opencode", ok: 1, missing: 0, notSignedIn: 0 },
    });
    expect(row(ok, "providers").evidence).toContain("opencode 2.6.6, signed in");
    expect(ok.exitCode).toBe(0);
    const opencodeCalls = okM.calls.filter((c) => c.binary === "opencode");
    expect(opencodeCalls.map((c) => c.args)).toEqual([["--version"], ["auth", "list", "--standalone", "--format", "json"]]);
    for (const call of opencodeCalls) {
      expect(call.timeout).toBe(30_000);
      expect(call.env.OPENCODE_API_KEY).toBeUndefined();
      expect(call.cwd).not.toBe(tmpdir());
      expect(call.env.XDG_CONFIG_HOME).toBe(join(call.cwd, "xdg-config"));
      expect(existsSync(call.cwd)).toBe(false);
    }

    const missingM = machine({ opencodeVersion: null });
    seed(missingM, { providers: ["opencode"] });
    const missing = missingM.report();
    expect(row(missing, "providers")).toMatchObject({ status: "warn" });
    expect(row(missing, "providers").evidence).toContain("opencode: binary not found");
    expect(row(missing, "providers").fix).toContain("install the opencode CLI");
    expect(missing.exitCode).toBe(0);

    const outM = machine({ opencodeSignedIn: false });
    seed(outM, { providers: ["opencode"] });
    const out = outM.report();
    expect(row(out, "providers")).toMatchObject({ status: "warn" });
    expect(row(out, "providers").evidence).toContain("opencode 2.6.6, not signed in");
    expect(row(out, "providers").fix).toContain("opencode auth login");
    expect(out.exitCode).toBe(0);
  });

  test("opencode subscription mode rejects needs_auth, flat needs_auth and malformed connections, accepts connected and legacy entries, and uses the 30s auth probe timeout", () => {
    const rejected: unknown[] = [
      [{ id: "opencode-go", connections: [null] }],
      [{ id: "opencode-go", connections: ["bad"] }],
      [{ id: "opencode-go", connections: [[1]] }],
      [{ id: "opencode-go", connections: [{ status: "needs_auth" }] }],
      [{ id: "opencode-go", connections: [{ status: " needs_auth " }] }],
      [{ id: "opencode-go", connections: [{ status: { status: "needs_auth" } }] }],
      [{ id: "opencode-go", connections: [{ status: { status: " needs_auth " } }] }],
      [{ id: "opencode-go", connections: [{ status: null }] }],
      [{ id: "opencode-go", connections: [{ status: 42 }] }],
      [{ id: "opencode-go", connections: [{ status: { status: [] } }] }],
    ];
    for (const payload of rejected) {
      const m = machine({ opencodeVersion: "2.6.6", opencodeAuthList: payload });
      seed(m, { providers: ["opencode"] });
      const report = m.report();
      expect(row(report, "providers")).toMatchObject({ status: "warn" });
      expect(row(report, "providers").evidence).toContain("opencode 2.6.6, not signed in");
      expect(row(report, "providers").fix).toContain("opencode auth login");
      const opencodeCalls = m.calls.filter((c) => c.binary === "opencode");
      expect(opencodeCalls.map((c) => c.args)).toEqual([["--version"], ["auth", "list", "--standalone", "--format", "json"]]);
      expect(opencodeCalls.every((c) => c.timeout === 30_000)).toBe(true);
    }
    const accepted: unknown[] = [
      [{ id: "opencode-go", connections: [{ status: { status: "connected" } }] }],
      [{ id: "opencode-go", connections: [{ status: "connected" }] }],
      [{ id: "opencode-go", connections: [{}] }],
      [{ id: "opencode-go", connections: [{ email: "me@example.com" }] }],
    ];
    for (const payload of accepted) {
      const m = machine({ opencodeVersion: "2.6.6", opencodeAuthList: payload });
      seed(m, { providers: ["opencode"] });
      const report = m.report();
      expect(row(report, "providers")).toMatchObject({ status: "ok" });
      expect(row(report, "providers").evidence).toContain("opencode 2.6.6, signed in");
    }
  });

  test("opencode api-key mode requires OPENCODE_API_KEY and probes models --standalone with isolated scratch XDG homes", () => {
    const missing = machine({ opencodeVersion: "2.6.6" });
    seed(missing, { providers: ["opencode"] });
    const refused = missing.report({}, { WACHIMAN_OPENCODE_AUTH: "api-key" });
    expect(row(refused, "providers")).toMatchObject({ status: "warn" });
    expect(row(refused, "providers").evidence).toContain("opencode 2.6.6, OPENCODE_API_KEY is not set");
    expect(row(refused, "providers").fix).toContain("set OPENCODE_API_KEY or unset WACHIMAN_OPENCODE_AUTH");
    expect(missing.calls.filter((c) => c.binary === "opencode").map((c) => c.args)).toEqual([["--version"]]);

    const key = "opencode-secret-key-1234567890";
    const present = machine({ opencodeVersion: "2.6.6" });
    seed(present, { providers: ["opencode"] });
    const report = present.report({}, { WACHIMAN_OPENCODE_AUTH: "api-key", OPENCODE_API_KEY: key });
    expect(row(report, "providers")).toMatchObject({ status: "ok", detail: { providers: "opencode", ok: 1 } });
    expect(row(report, "providers").evidence).toContain("opencode 2.6.6, api-key");
    const calls = present.calls.filter((c) => c.binary === "opencode");
    expect(calls.map((c) => c.args)).toEqual([["--version"], ["models", "--standalone"]]);
    for (const call of calls) {
      expect(call.timeout).toBe(30_000);
      expect(call.cwd).not.toBe(tmpdir());
      expect(call.env.OPENCODE_API_KEY).toBe(key);
      expect(call.env.XDG_CONFIG_HOME).toBe(join(call.cwd, "xdg-config"));
      expect(call.env.XDG_DATA_HOME).toBe(join(call.cwd, "xdg-data"));
      expect(call.env.XDG_STATE_HOME).toBe(join(call.cwd, "xdg-state"));
      expect(call.env.XDG_CACHE_HOME).toBe(join(call.cwd, "xdg-cache"));
      expect(existsSync(call.cwd)).toBe(false);
    }
  });

  test("opencode-free probes free models zero-login with isolated HOME/XDG homes and names the opencode CLI when missing", () => {
    const okM = machine({ opencodeVersion: "2.6.6", opencodeModels: "opencode/deepseek-v4.1-flash-free\n" });
    const ok = okM.report({}, { WACHIMAN_PROVIDER: "opencode-free", OPENCODE_API_KEY: "should-not-leak" });
    expect(row(ok, "providers")).toMatchObject({
      level: "optional",
      status: "ok",
      detail: { providers: "opencode-free", ok: 1, missing: 0, notSignedIn: 0 },
    });
    expect(row(ok, "providers").evidence).toContain("opencode 2.6.6, free catalog available (zero-login)");
    const calls = okM.calls.filter((c) => c.binary === "opencode");
    expect(calls.map((c) => c.args)).toEqual([["--version"], ["models", "--standalone"]]);
    for (const call of calls) {
      expect(call.timeout).toBe(30_000);
      expect(call.env.OPENCODE_API_KEY).toBeUndefined();
      expect(call.env.HOME).toBe(join(call.cwd, "home"));
      expect(call.env.XDG_DATA_HOME).toBe(join(call.cwd, "xdg-data"));
      expect(existsSync(call.cwd)).toBe(false);
    }

    const missingM = machine({ opencodeVersion: null });
    const missing = missingM.report({}, { WACHIMAN_PROVIDER: "opencode-free" });
    expect(row(missing, "providers")).toMatchObject({ status: "warn" });
    expect(row(missing, "providers").evidence).toContain("opencode-free: binary not found");
    expect(row(missing, "providers").fix).toContain("install the opencode CLI");
    expect(row(missing, "providers").fix).not.toContain("install the opencode-free CLI");
  });

  test("opencode api-key mode reports not signed in when models --standalone fails or lists nothing", () => {
    const m = machine({ opencodeVersion: "2.6.6", opencodeModels: "" });
    seed(m, { providers: ["opencode"] });
    const report = m.report({}, { WACHIMAN_OPENCODE_AUTH: "api-key", OPENCODE_API_KEY: "opencode-secret-key-1234567890" });
    expect(row(report, "providers")).toMatchObject({ status: "warn" });
    expect(row(report, "providers").evidence).toContain("opencode 2.6.6, api-key could not list models");
    expect(row(report, "providers").fix).toContain("check OPENCODE_API_KEY");
  });

  test("Codex sign-in uses codex login status, reads no credential file, and keeps its probe isolated", () => {
    const m = machine({ codexVersion: "0.174.0", codexSignedIn: false });
    seed(m, { providers: ["codex"] });
    const base = m.deps.fs!;
    const reads: string[] = [];
    m.deps.fs = {
      ...base,
      read: (p) => {
        reads.push(p);
        return base.read(p);
      },
    };
    const missing = m.report();
    expect(row(missing, "providers")).toMatchObject({
      status: "warn",
      detail: { providers: "codex", ok: 0, missing: 0, notSignedIn: 1 },
    });
    expect(row(missing, "providers").evidence).toContain("codex 0.174.0, not signed in");
    expect(row(missing, "providers").fix).toContain("codex login");
    const codexCalls = m.calls.filter((c) => c.binary === "codex");
    expect(codexCalls.map((c) => c.args)).toEqual([["--version"], ["login", "status"]]);
    for (const call of codexCalls) {
      expect(call.env.CODEX_HOME).toBe(join(m.userHome, ".codex"));
      expect(call.env.OPENAI_API_KEY).toBeUndefined();
      expect(call.cwd).not.toBe(tmpdir());
      expect(existsSync(call.cwd)).toBe(false);
    }
    expect(reads.some((p) => p.endsWith("auth.json"))).toBe(false);

    const keyring = machine({ codexVersion: "0.174.0", codexSignedIn: true });
    seed(keyring, { providers: ["codex"] });
    const noFile = keyring.report();
    expect(row(noFile, "providers")).toMatchObject({
      status: "warn",
      detail: { providers: "codex", ok: 0, missing: 0, notSignedIn: 1 },
    });
    expect(row(noFile, "providers").evidence).toContain("codex 0.174.0, signed in but no auth.json to lend for a local run");
    expect(row(noFile, "providers").fix).toContain("codex login");

    const signed = machine({ codexVersion: "0.174.0", codexSignedIn: true });
    seed(signed, { providers: ["codex"] });
    mkdirSync(join(signed.userHome, ".codex"), { recursive: true });
    writeFileSync(join(signed.userHome, ".codex", "auth.json"), JSON.stringify({ token: "codex-secret-token" }));
    const present = signed.report();
    expect(row(present, "providers")).toMatchObject({ status: "ok", detail: { providers: "codex", ok: 1 } });
    expect(row(present, "providers").evidence).toContain("codex 0.174.0, signed in");
    expect(signed.calls.filter((c) => c.binary === "codex").map((c) => c.args)).toEqual([["--version"], ["login", "status"]]);
    expect(JSON.stringify(present)).not.toContain("codex-secret-token");
  });

  test("antigravity uses agy models as the sign-in probe and never passes API keys", () => {
    const m = machine({ antigravityVersion: "1.5.32", antigravitySignedIn: false });
    seed(m, { providers: ["antigravity"] });
    const out = m.report({}, { GEMINI_API_KEY: "gemini-secret", GOOGLE_API_KEY: "google-secret" });
    expect(row(out, "providers")).toMatchObject({ status: "warn", detail: { providers: "antigravity", notSignedIn: 1 } });
    expect(row(out, "providers").fix).toContain("sign in with `agy`");
    for (const call of m.calls.filter((c) => c.binary === "agy")) {
      expect(call.env.GEMINI_API_KEY).toBeUndefined();
      expect(call.env.GOOGLE_API_KEY).toBeUndefined();
    }
    const signed = machine({ antigravityVersion: "1.5.32", antigravitySignedIn: true });
    seed(signed, { providers: ["antigravity"] });
    expect(row(signed.report(), "providers")).toMatchObject({
      status: "ok",
      evidence: expect.stringContaining("antigravity 1.5.32, signed in"),
    });
  });

  test("an env verifier model alone suppresses the stored verifier role in the summary", () => {
    const m = machine({ opencodeVersion: "2.6.6", opencodeSignedIn: true });
    seed(m, {
      providers: ["opencode"],
      roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
    });
    const report = m.report({}, { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_MODEL: "opencode-go/glm-5.3" });
    const r = row(report, "providers");
    expect(r.evidence).toContain("verifier=opencode:opencode-go/glm-5.3 (env)");
    expect(r.evidence).not.toContain("verifier=opencode:opencode-go/deepseek-v4.1-flash (config.json)");
  });

  test("a stored verifier resolves under WACHIMAN_VERIFY=1 on a codex primary", () => {
    const m = machine({ codexVersion: "0.153.4", opencodeVersion: "2.6.6", opencodeSignedIn: true });
    mkdirSync(join(m.userHome, ".codex"), { recursive: true });
    writeFileSync(join(m.userHome, ".codex", "auth.json"), "{}");
    seed(m, {
      providers: ["opencode"],
      roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
    });
    const report = m.report({}, { WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFY: "1" });
    expect(row(report, "providers")).toMatchObject({
      status: "ok",
      detail: { providers: "opencode,codex", ok: 2 },
    });
    expect(row(report, "providers").evidence).toContain("verifier=opencode:opencode-go/deepseek-v4.1-flash (config.json)");
  });

  test("an invalid WACHIMAN_K9_PROVIDERS is reported in the row instead of throwing", () => {
    const report = machine().report({}, { WACHIMAN_K9_PROVIDERS: "outside=codex" });
    expect(row(report, "providers")).toMatchObject({ level: "optional", status: "warn" });
    expect(row(report, "providers").evidence).toContain("WACHIMAN_K9_PROVIDERS could not be read");
    expect(report.exitCode).toBe(0);
  });

  test("active env role overrides are probed and summarized with config role/fallback summary in additive JSON", () => {
    const m = machine({ opencodeVersion: "2.6.6", opencodeSignedIn: true });
    seed(m, {
      providers: ["opencode"],
      roles: {
        verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
        squadSpecialist: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
      },
      fallback: { provider: "opencode" },
    });
    const report = m.report({}, { WACHIMAN_VERIFIER_PROVIDER: "opencode" });
    const r = row(report, "providers");
    expect(r).toMatchObject({
      id: "providers",
      level: "optional",
      status: "ok",
      detail: {
        providers: "opencode",
        ok: 1,
        missing: 0,
        notSignedIn: 0,
        roles: expect.stringContaining("fallback=opencode (config.json)"),
      },
    });
    expect(r.evidence).toContain("verifier=opencode:opencode-go/deepseek-v4.1-flash (env)");
    expect(r.evidence).toContain("squadSpecialist=opencode:opencode-go/deepseek-v4.1-flash (config.json)");
    expect(r.evidence).toContain("fallback=opencode (config.json)");
    const json = JSON.parse(renderJson(report));
    expect(json.format).toBe("wachiman.doctor/1");
    expect(json.checks.find((c: DoctorRow) => c.id === "providers")).toMatchObject({
      id: "providers",
      level: "optional",
      status: "ok",
    });
  });
});

describe("--all-profiles", () => {
  test("repeats the profile, auth and isolation rows for every registered profile and managed directory", () => {
    const m = machine();
    const dir = temp("claude-work-");
    seed(m, { profiles: { "work-a": { kind: "external", configDir: dir, createdAt: "t" } } });
    mkdirSync(join(m.home, "claude-scratch"), { recursive: true });
    const report = m.report({ allProfiles: true });
    const per = (id: string) => report.checks.filter((r) => r.id === id).map((r) => r.detail?.profile);
    expect(per("profile")).toEqual(["work-a", "scratch"]);
    expect(per("auth")).toEqual(["work-a", "scratch"]);
    expect(per("isolation")).toEqual(["work-a", "scratch"]);
    expect(report.checks.filter((r) => r.id === "git").length).toBe(1);
  });

  test("--profile and --all-profiles together are a usage error", () => {
    expect(() => parseDoctorArgs(["--profile", "x", "--all-profiles"], "/r")).toThrow(UsageError);
    expect(parseDoctorArgs(["--json", "--redact-paths", "--profile=work-a"], "/r")).toEqual({
      repoDir: "/r",
      profile: "work-a",
      allProfiles: false,
      json: true,
      redactPaths: true,
    });
    expect(parseDoctorArgs(["--help"], "/r")).toEqual({ help: true });
    expect(() => parseDoctorArgs(["--nope"], "/r")).toThrow(UsageError);
    expect(() => parseDoctorArgs(["extra"], "/r")).toThrow(UsageError);
    expect(() => parseDoctorArgs(["--profile", "Not A Name"], "/r")).toThrow(UsageError);
  });
});

describe("--redact-paths", () => {
  test("complete paths and origin URLs become stable placeholders in both outputs; a home prefix replaced by ~ would not be redaction", () => {
    const m = machine();
    const dir = temp("claude-work-");
    const repo = emptyRepo();
    git(repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    const key = repositoryKey(repo).key;
    seed(m, {
      profiles: { "work-a": { kind: "external", configDir: dir, createdAt: "t" } },
      projects: {
        [key]: { profile: "work-a", keyedBy: "remote", remote: "ssh://github.com/acme/app", name: "app", boundAt: "t", boundFrom: repo },
      },
    });
    mkdirSync(join(m.home, "history", "app-aaaaaaaa"), { recursive: true });
    const plain = m.report({ repoDir: repo });
    const redacted = m.report({ repoDir: repo, redactPaths: true });
    const json = renderJson(redacted);
    const text = renderText(redacted);
    expect(JSON.stringify(plain)).toContain(dir);
    for (const secret of [dir, m.home, m.userHome, repo, "github.com/acme"]) {
      expect(json).not.toContain(secret);
      expect(text).not.toContain(secret);
    }
    expect(json).toMatch(/<home-path-\d+>/);
    // Stable: the placeholder of the profile directory is the same wherever that directory appears.
    const placeholder = row(redacted, "profile").evidence.match(/<external-path-\d+>/)![0];
    expect(row(redacted, "profile").detail?.directory).toBe(placeholder);
    expect(row(redacted, "auth").evidence).not.toContain(dir);
    expect(JSON.stringify(plain).split(dir).length).toBeGreaterThan(2);
  });
});

describe("--redact-paths with a space in the home", () => {
  test("a known root is replaced whole, so the rest of the path is not left behind", () => {
    const userHome = "/Users/Jane Doe";
    const home = `${userHome}/.wachiman`;
    const row = {
      id: "wachiman",
      level: "required",
      status: "ok",
      evidence: `config ${home}/config.json and ${userHome}/proj, plain /opt/x`,
      detail: { path: `${home}/config.json` },
    };
    const report = {
      format: "wachiman.doctor/1",
      version: "1",
      install: "source",
      platform: "x",
      tier: 0,
      checks: [row],
      failedRequired: 0,
      exitCode: 0,
    } as unknown as DoctorReport;
    const out = JSON.stringify(redactReport(report, { home, userHome }));
    expect(out).not.toContain("Doe");
    expect(out).not.toContain("config.json");
    expect(out).toContain("<home-path-1> and <home-path-2>");
    expect(out).toContain("<external-path-1>");
  });
});

describe("tiers and text output", () => {
  test("tiers follow the platform", () => {
    expect(tierOf("darwin", "arm64")).toBe("supported");
    expect(tierOf("darwin", "x64")).toBe("supported");
    expect(tierOf("linux", "x64")).toBe("supported");
    expect(tierOf("win32", "x64")).toBe("built-and-smoke-tested");
    expect(tierOf("linux", "arm64")).toBe("built-untested");
  });

  test("the text output has the header, the promise, Required and Optional sections, marks and the failure count", () => {
    const m = machine({ tar: null });
    const text = renderText(m.report());
    const lines = text.split("\n");
    expect(lines[0]).toBe("Wachiman 1.9.0 (source, /opt/wachiman, darwin-arm64, tier supported)");
    expect(text).toContain(
      "Local mode: no telemetry unless you opted in, and no GitHub requests by Wachiman; the code goes to the Claude account of the chosen profile. https://code.claude.com/docs/en/legal-and-compliance",
    );
    expect(text.indexOf("Required")).toBeLessThan(text.indexOf("Optional"));
    expect(text).toMatch(/✗ tar /);
    expect(text).toMatch(/✓ git /);
    expect(text).toMatch(/· skills /);
    expect(text).toContain("1 required check(s) failed.");
    expect(renderText(machine().report())).not.toContain("failed.");
  });

  test("--json prints exactly the report, and runDoctor returns its exit code", () => {
    const m = machine({ tar: null });
    const out: string[] = [];
    const code = runDoctor(
      { repoDir: temp("wachiman-cwd-"), allProfiles: false, json: true, redactPaths: false },
      m.env,
      { stdout: (t) => out.push(t), stderr: () => {} },
      m.deps,
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.exitCode).toBe(1);
    expect(parsed.checks.map((r: DoctorRow) => r.id)).toEqual(ROWS);
  });
});

describe("workflow-pin row", () => {
  const wf = (ref: string) => `jobs:\n  r:\n    uses: niway-dev/wachiman/.github/workflows/review.yml@${ref}\n`;
  const pinRow = (files: Record<string, string> | undefined) => {
    const m = machine();
    const repo = files ? emptyRepo() : temp("wachiman-nogit-");
    if (files) write(repo, Object.fromEntries(Object.entries(files).map(([n, t]) => [`.github/workflows/${n}`, t])));
    return row(m.report({ repoDir: repo }), "workflow-pin");
  };

  test("skips outside a repository and when no workflow calls Wachiman", () => {
    expect(pinRow(undefined)).toMatchObject({ level: "optional", status: "skip" });
    expect(pinRow({ "ci.yml": "name: ci\n" }).status).toBe("skip");
  });

  test("an older tag warns with the repo-only fix; equal and newer are ok", () => {
    expect(pinRow({ "w.yml": wf("v1.8.0") })).toMatchObject({ status: "warn", fix: "wachiman upgrade --repo-only" });
    expect(pinRow({ "w.yml": wf("v1.9.0") }).status).toBe("ok");
    expect(pinRow({ "w.yml": wf("v1.10.0") }).status).toBe("ok");
  });

  test("a caller on the major tag is ok: it follows every release of that major version", () => {
    expect(pinRow({ "w.yml": wf("v1") })).toMatchObject({ status: "ok", evidence: expect.stringContaining("follows v1") });
    expect(pinRow({ "w.yml": wf("v1"), "x.yml": wf("v1.0.0") }).status).toBe("warn");
  });

  test("a caller on an older major tag warns, and names no command that could fix it", () => {
    const m = machine({}, { version: "2.1.0" });
    const repo = emptyRepo();
    write(repo, { ".github/workflows/w.yml": wf("v1") });
    const r = row(m.report({ repoDir: repo }), "workflow-pin");
    expect(r.status).toBe("warn");
    expect(r.evidence).toContain("older major version");
    expect(r.evidence).toContain("edit the line by hand to move to v2");
    expect(r.fix).toBeUndefined();
  });

  describe("on a pre-release CLI", () => {
    const betaRow = (version: string, ref: string) => {
      const m = machine({}, { version });
      const repo = emptyRepo();
      write(repo, { ".github/workflows/w.yml": wf(ref) });
      return row(m.report({ repoDir: repo }), "workflow-pin");
    };

    test("an older pre-release pin warns with the repo-only fix; equal and newer are ok", () => {
      expect(betaRow("2.0.0-beta.10", "v2.0.0-beta.4")).toMatchObject({ status: "warn", fix: "wachiman upgrade --repo-only" });
      expect(betaRow("2.0.0-beta.10", "v2.0.0-beta.10").status).toBe("ok");
      expect(betaRow("2.0.0-beta.4", "v2.0.0-beta.10").status).toBe("ok");
      expect(betaRow("2.0.0-beta.4", "v2.0.0").status).toBe("ok");
    });

    test("an exact release tag older than the beta warns, and a beta pin older than the stable CLI warns", () => {
      expect(betaRow("2.0.0-beta.4", "v1.26.0")).toMatchObject({ status: "warn", fix: "wachiman upgrade --repo-only" });
      expect(betaRow("2.0.0", "v2.0.0-beta.4")).toMatchObject({ status: "warn", fix: "wachiman upgrade --repo-only" });
    });

    test("a caller on @v1 is told to pin the exact beta tag, never to move to v2", () => {
      const r = betaRow("2.0.0-beta.4", "v1");
      expect(r.status).toBe("warn");
      expect(r.evidence).toContain("edit the line by hand to pin @v2.0.0-beta.4");
      expect(r.evidence).toContain("does not exist until stable 2.0.0");
      expect(r.evidence).not.toContain("to move to v2");
      expect(r.fix).toBeUndefined();
    });

    test("a -dev- build is not a release version, so the row skips", () => {
      expect(betaRow("2.0.0-beta.4-dev-abc1234", "v1.0.0").status).toBe("skip");
    });
  });

  test("a SHA or branch alone is informational; beside an older tag the warning stays", () => {
    expect(pinRow({ "w.yml": wf("a".repeat(40)) }).status).toBe("skip");
    expect(pinRow({ "w.yml": wf("main") }).status).toBe("skip");
    expect(pinRow({ "w.yml": wf("main"), "x.yml": wf("v1.0.0") }).status).toBe("warn");
  });

  test("a workflow it cannot read is named in a warning", () => {
    const repo = emptyRepo();
    write(repo, { ".github/workflows/w.yml": wf("v1.9.0"), ".github/workflows/x.yml": wf("v1.9.0") });
    const m = machine(
      {},
      {
        fs: {
          ...realDoctorFs,
          read: (p: string) => {
            if (p.endsWith("x.yml")) throw new Error("EACCES");
            return readFileSync(p, "utf8");
          },
        },
      },
    );
    const r = row(m.report({ repoDir: repo }), "workflow-pin");
    expect(r.status).toBe("warn");
    expect(r.evidence).toContain(".github/workflows/x.yml");
  });

  test("it never fails the run", () => {
    const m = machine();
    const repo = emptyRepo();
    write(repo, { ".github/workflows/w.yml": wf("v0.1.0") });
    expect(m.report({ repoDir: repo }).exitCode).toBe(0);
  });
});
