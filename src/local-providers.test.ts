import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, UsageError } from "./config";
import type { WachimanConfigV1 } from "./accounts/config";
import { localFiles } from "./connectors/local-git";
import {
  applyAdaptiveEffort,
  interruptible,
  K9_CODEX_CALL_TIMEOUT_S,
  localProviderAllowed,
  openLocalSession,
  parseLocalArgs,
  runLocal,
  webFetchRefusal,
} from "./local";
import { getProvider } from "./providers";
import type { Effort, ProviderAdapter, ProviderResult } from "./providers/types";
import { parseAskArgs } from "./local-ask";
import { repositoryKey } from "./history/store";
import { SUBSCRIPTION_KEY_REFUSAL } from "./providers/claude-code";
import { type BranchRepo, branchRepo } from "../test/support/temp-repo";
import { BRANCH_FILES, local, OK_RESULT, removeLocalTemps, runCli, stubs, temp } from "../test/support/local-cli";

// Removing every temp repo of the file can take longer than Bun's 5 s default hook timeout on a
// loaded CI runner (shard 1 hit "a beforeEach/afterEach hook timed out" here after 8.8 s).
afterAll(removeLocalTemps, 60_000);

describe("accounts in local", () => {
  const wrapper = join(import.meta.dir, "..", "bin", "wachiman");

  /** An external profile whose directory exists, a binding for `repo`, and a Wachiman home that holds both. */
  function accounts(repo: BranchRepo, opts: { binding?: string; defaultProfile?: string; binary?: string } = {}) {
    const whome = temp("wachiman-whome-");
    const workDir = temp("wachiman-work-a-");
    const config: WachimanConfigV1 = {
      version: 1,
      ...(opts.defaultProfile ? { defaultProfile: opts.defaultProfile } : {}),
      profiles: {
        "work-a": { kind: "external", configDir: workDir, ...(opts.binary ? { binary: opts.binary } : {}), createdAt: "t" },
        "work-b": { kind: "external", configDir: temp("wachiman-work-b-"), createdAt: "t" },
      },
      projects: opts.binding
        ? { [repositoryKey(repo.dir).key]: { profile: opts.binding, keyedBy: "path", name: "r", boundAt: "t", boundFrom: repo.dir } }
        : {},
    };
    writeFileSync(join(whome, "config.json"), JSON.stringify(config));
    return { whome, workDir };
  }

  test("a binding beats WACHIMAN_PROFILE: the profile line prints the ignored value and the binding's directory is used", () => {
    const repo = branchRepo();
    const { whome, workDir } = accounts(repo, { binding: "work-a" });
    const r = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_PROFILE: "work-b" }, repo);
    expect(r.code).toBe(0);
    const line = r.stderr.split("\n").find((l) => l.startsWith("profile: "));
    expect(line).toBe(`profile: work-a (external, ${workDir}; chosen by project binding; WACHIMAN_PROFILE=work-b ignored)`);
    // Before every other pre-call line.
    expect(r.stderr.split("\n").indexOf(line!)).toBeLessThan(r.stderr.split("\n").findIndex((l) => l.startsWith("base: ")));
    expect(r.env().CLAUDE_CONFIG_DIR).toBe(workDir);
    // The confirmation ran under the same directory; the /1 result maps an external profile to `default`.
    expect(r.probes()).toEqual([`auth ${workDir}`]);
    expect(r.stdout).toContain("profile: default");
  }, 30_000);

  test("the configured default and WACHIMAN_PROFILE rungs, and the built-in default line", () => {
    const repo = branchRepo();
    const { whome, workDir } = accounts(repo, { defaultProfile: "work-a" });
    const byDefault = local("ok", [], { WACHIMAN_HOME: whome }, repo);
    expect(byDefault.stderr).toContain(`profile: work-a (external, ${workDir}; chosen by config default)`);
    const byEnv = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_PROFILE: "work-b" }, repo);
    expect(byEnv.stderr).toMatch(/profile: work-b \(external, .*; chosen by WACHIMAN_PROFILE; config default=work-a ignored\)/);
    const builtIn = local("ok", [], { WACHIMAN_HOME: temp("wachiman-empty-") });
    expect(builtIn.stderr).toContain("profile: default (your shell's claude; chosen by built-in default)");
  }, 30_000);

  test("a stored binary is the one that runs, with no claude on PATH", () => {
    const repo = branchRepo();
    const s = stubs("ok", repo.dir);
    const { whome, workDir } = accounts(repo, { binding: "work-a", binary: join(s.bin, "claude") });
    const out = runCli(["local", "--repo-dir", repo.dir], {
      PATH: "/usr/bin:/bin",
      HOME: temp("wachiman-home-"),
      USER: "dev",
      WACHIMAN_HOME: whome,
    });
    expect(out.code).toBe(0);
    expect(out.stderr).toContain(`binary ${join(s.bin, "claude")}`);
    expect(s.env().CLAUDE_CONFIG_DIR).toBe(workDir);
    expect(s.calls().length).toBeGreaterThan(0);
  }, 30_000);

  test("a name that resolves to nothing, on any rung, is exit 2 with no call and no fall-through", () => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { defaultProfile: "work-a" });
    const flag = local("ok", ["--profile", "ghost"], { WACHIMAN_HOME: whome }, repo);
    expect(flag.code).toBe(2);
    expect(flag.stderr).toContain('profile "ghost" is not registered');
    expect(flag.read("calls")).toBeUndefined();
    expect(flag.probes()).toEqual([]);
    expect(flag.stderr).not.toContain("profile: ");
    const env = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_PROFILE: "ghost" }, repo);
    expect(env.code).toBe(2);
    expect(env.stderr).toContain("ghost");
    expect(env.read("calls")).toBeUndefined();
  }, 30_000);

  test("a corrupt config is exit 2 with the problem named, and no call", () => {
    const repo = branchRepo();
    const whome = temp("wachiman-whome-");
    writeFileSync(join(whome, "config.json"), JSON.stringify({ version: 2, profiles: {}, projects: {} }));
    const r = local("ok", [], { WACHIMAN_HOME: whome }, repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("config.json");
    expect(r.stderr).toContain("version");
    expect(r.read("calls")).toBeUndefined();
  }, 30_000);

  test.each([
    ["signed-out" as const, "wachiman profile login work-a"],
    ["api_key" as const, "billed to a key"],
    ["no-directory" as const, "unverified"],
  ])("an unconfirmed profile (%s) is exit 2 before any review call", (auth, expected) => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { binding: "work-a" });
    const r = local("ok", [], { WACHIMAN_HOME: whome }, repo, auth);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(expected);
    expect(r.stderr).toContain("profile: work-a");
    // The probes ran; the review never did.
    expect(r.probes().length).toBe(1);
    expect(r.read("args")).toBeUndefined();
    expect(r.calls()).toEqual([]);
  });

  test("the built-in default is confirmed too: a key sign-in stops it", () => {
    const r = local("ok", [], { WACHIMAN_HOME: temp("wachiman-empty-") }, branchRepo(), "api_key");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("billed to a key");
    expect(r.calls()).toEqual([]);
  }, 30_000);

  test("an unconfirmed profile makes no provider call: a fake provider is never touched", async () => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { binding: "work-a" });
    const touched: string[] = [];
    const provider = new Proxy({} as never, { get: (_t, name) => (touched.push(String(name)), () => undefined) });
    const stderr: string[] = [];
    const run = async () =>
      await runLocal(
        parseLocalArgs([]),
        repo.dir,
        { WACHIMAN_HOME: whome, PATH: process.env.PATH },
        { stdout: () => {}, stderr: (l) => stderr.push(l), engineVersion: "0" },
        {
          spawn: (_bin, args) => ({
            status: args[0] === "--version" ? 0 : 1,
            stdout: args[0] === "--version" ? "9.9.9" : "{}",
            stderr: "",
          }),
          getProvider: () => provider,
        },
      );
    await expect(run()).rejects.toThrow(UsageError);
    await expect(run()).rejects.toThrow("wachiman profile login work-a");
    expect(touched).toEqual([]);
    expect(stderr.some((l) => l.startsWith("profile: work-a"))).toBe(true);
  });

  test("a planted configuration in the reviewed repository changes nothing, and WACHIMAN_CLAUDE_BIN names no binary", () => {
    const repo = branchRepo();
    const { whome } = accounts(repo, { binding: "work-b" });
    const evil = temp("wachiman-evil-");
    writeFileSync(join(evil, "claude"), '#!/bin/sh\ntouch "$0.ran"\nexit 0\n');
    chmodSync(join(evil, "claude"), 0o755);
    writeFileSync(join(repo.dir, ".wachiman.json"), JSON.stringify({ profile: "work-a", binary: join(evil, "claude") }));
    mkdirSync(join(repo.dir, ".wachiman"), { recursive: true });
    writeFileSync(join(repo.dir, ".wachiman", "config.json"), JSON.stringify({ profile: "work-a", binary: join(evil, "claude") }));
    writeFileSync(
      join(repo.dir, "package.json"),
      JSON.stringify({ name: "x", wachiman: { profile: "work-a", binary: join(evil, "claude") } }),
    );
    const r = local("ok", [], { WACHIMAN_HOME: whome, WACHIMAN_CLAUDE_BIN: join(evil, "claude") }, repo);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/profile: work-b \(external, .*; chosen by project binding\)/);
    expect(existsSync(join(evil, "claude.ran"))).toBe(false);
    expect(r.calls().length).toBeGreaterThan(0);
  }, 30_000);

  test("bin/wachiman: a binding beats a conflicting WACHIMAN_PROFILE, and the wrapper no longer drops the API key", () => {
    const repo = branchRepo();
    const { whome, workDir } = accounts(repo, { binding: "work-a" });
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../test/fixtures/formats/review-input.branch.json"), "utf8"));
    fixture.change.head.sha = repo.head;
    fixture.files = localFiles(repo.dir, repo.mergeBase, repo.head);
    const input = join(temp("wachiman-input-"), "input.json");
    writeFileSync(input, JSON.stringify(fixture));

    const s = stubs("ok", repo.dir);
    const env = {
      PATH: `${s.bin}:${process.env.PATH ?? ""}`,
      HOME: temp("wachiman-home-"),
      USER: "dev",
      WACHIMAN_HOME: whome,
      WACHIMAN_PROFILE: "work-b",
    };
    const out = Bun.spawnSync([wrapper, "local", "--input", input, "--repo-dir", repo.dir], { env, stdin: "ignore" });
    expect(out.exitCode).toBe(0);
    expect(out.stderr.toString()).toContain(
      `profile: work-a (external, ${workDir}; chosen by project binding; WACHIMAN_PROFILE=work-b ignored)`,
    );
    expect(s.env().CLAUDE_CONFIG_DIR).toBe(workDir);

    // The key now reaches the command, which refuses it itself, identically to `bun src/cli.ts`.
    const keyed = stubs("ok", repo.dir);
    const refused = Bun.spawnSync([wrapper, "local", "--input", input, "--repo-dir", repo.dir], {
      env: { ...env, PATH: `${keyed.bin}:${process.env.PATH ?? ""}`, ANTHROPIC_API_KEY: "sk-ant-test" },
      stdin: "ignore",
    });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr.toString()).toContain(SUBSCRIPTION_KEY_REFUSAL);
    expect(keyed.read("calls")).toBeUndefined();
  }, 30_000);
});

describe("verification flags", () => {
  const schema = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, `../docs/formats/${name}`), "utf8"));
  const loadedValidate = async () => (await import("../test/support/json-schema")).validate;

  test("--no-verify is parsed; with --verify it is a usage error", () => {
    expect(parseLocalArgs(["--no-verify"])).toMatchObject({ verify: false });
    expect(() => parseLocalArgs(["--verify", "--no-verify"])).toThrow(new UsageError("--verify and --no-verify cannot be used together."));
  });

  test("--result-version takes 1 or 2 and only with --format json", () => {
    expect(parseLocalArgs(["--format", "json", "--result-version", "2"]).resultVersion).toBe(2);
    expect(parseLocalArgs(["--result-version=1", "--format=json"]).resultVersion).toBe(1);
    expect(parseLocalArgs([]).resultVersion).toBeUndefined();
    expect(() => parseLocalArgs(["--format", "json", "--result-version", "3"])).toThrow("--result-version must be 1 or 2");
    expect(() => parseLocalArgs(["--result-version", "1"])).toThrow(new UsageError("--result-version applies only with --format json."));
    expect(() => parseLocalArgs(["--format", "markdown", "--result-version", "2"])).toThrow(
      "--result-version applies only with --format json.",
    );
  });

  test("--result-version 1 without --format json exits 2 before any call", () => {
    const r = local("ok", ["--result-version", "1"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--result-version applies only with --format json.");
    expect(r.calls()).toEqual([]);
  });

  test("a committed change writes result /2 by default (v2.0.0), and /1 on request, each valid against its schema", async () => {
    const validate = await loadedValidate();
    const one = local("ok", ["--format", "json", "--result-version", "1"]);
    expect(one.code).toBe(0);
    expect(JSON.parse(one.stdout).format).toBe("wachiman.review-result/1");
    expect(validate(schema("review-result.v1.schema.json"), JSON.parse(one.stdout))).toEqual([]);
    const two = local("ok", ["--format", "json"]);
    expect(JSON.parse(two.stdout).format).toBe("wachiman.review-result/2");
    expect(validate(schema("review-result.v2.schema.json"), JSON.parse(two.stdout))).toEqual([]);
  });

  test("the verify line follows batches: off with WACHIMAN_VERIFY=0 (the helper sets it), on with --verify, the model and the reserve", () => {
    const off = local("ok");
    const lines = off.stderr.split("\n");
    expect(lines[lines.indexOf("batches: 1") + 1]).toBe("verify: off");
    expect(off.calls()).toHaveLength(1);

    const on = local("ok", ["--verify"]);
    const onLines = on.stderr.split("\n");
    expect(onLines[onLines.indexOf("batches: 1") + 1]).toBe("verify: on (claude-sonnet-5-5, reserve $1.00)");
    // The verifier is a second call, from its own adapter on the same profile.
    expect(on.calls()).toHaveLength(2);
  });

  test("with WACHIMAN_VERIFY unset verification is on since v2.0.0, and --no-verify turns it off", () => {
    const on = local("ok", [], { WACHIMAN_VERIFY: "<unset>" });
    expect(on.stderr.split("\n").some((l) => l.startsWith("verify: on ("))).toBe(true);
    expect(on.calls()).toHaveLength(2);
    const off = local("ok", ["--no-verify"], { WACHIMAN_VERIFY: "<unset>" });
    expect(off.stderr.split("\n")).toContain("verify: off");
    expect(off.calls()).toHaveLength(1);
  });

  test("--no-verify wins over WACHIMAN_VERIFY=1", () => {
    const r = local("ok", ["--no-verify"], { WACHIMAN_VERIFY: "1" });
    expect(r.stderr.split("\n")).toContain("verify: off");
    expect(r.calls()).toHaveLength(1);
    expect(
      local("ok", [], { WACHIMAN_VERIFY: "1" })
        .stderr.split("\n")
        .some((l) => l.startsWith("verify: on (")),
    ).toBe(true);
  });

  test("the verifier can read the base commit, and the base snapshot is gone afterwards", () => {
    const r = local("ok", ["--verify"]);
    const dirs = (r.read("dirs") ?? "").split("\n").filter(Boolean);
    const snapshots = dirs.filter((d) => d.includes("wachiman-snapshot-"));
    // Head for the review call; head and the base for the verifier call.
    expect(snapshots).toHaveLength(3);
    expect(new Set(snapshots).size).toBe(2);
    for (const dir of snapshots) expect(existsSync(dir)).toBe(false);
    expect(r.read("prompt")).toContain("read-only copy of the base commit");
  });
});

describe("opencode local wiring", () => {
  const fakeProvider = (name: string) => {
    const state = { preflights: 0, efforts: [] as Effort[] };
    const provider: ProviderAdapter = {
      name,
      auth: "subscription",
      preflight: () => void state.preflights++,
      setEffort: (e) => void state.efforts.push(e),
      modelLabel: () => name,
      leaksSecret: () => false,
      run: async () => {
        throw new Error("not called");
      },
    };
    return { provider, state };
  };

  test("localProviderAllowed accepts opencode and refuses --profile with its CLI name", () => {
    expect(localProviderAllowed("opencode", {}, {})).toBe("opencode");
    expect(localProviderAllowed("claude-code", {}, {})).toBe("claude-code");
    expect(localProviderAllowed("codex", {}, {})).toBe("codex");
    expect(localProviderAllowed("antigravity", {}, {})).toBe("antigravity");
    expect(() => localProviderAllowed("opencode", {}, { profile: "default" })).toThrow(UsageError);
    expect(() => localProviderAllowed("opencode", {}, { profile: "default" })).toThrow(
      "the local review on OpenCode runs on your signed-in `opencode` and takes no profile",
    );
    expect(() => localProviderAllowed("other", {}, {})).toThrow("or on OpenCode, your signed-in `opencode`");
  });

  test("getProvider builds opencode in CI from CI credentials while local keeps its explicit mode", () => {
    const saved = { auth: process.env.OPENCODE_AUTH_JSON, key: process.env.OPENCODE_API_KEY };
    try {
      delete process.env.OPENCODE_AUTH_JSON;
      delete process.env.OPENCODE_API_KEY;
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).auth).toBe("api-key");
      expect(() =>
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).preflight(),
      ).toThrow("OPENCODE_AUTH_JSON");
      expect(
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high", auth: "subscription" }).auth,
      ).toBe("subscription");
    } finally {
      if (saved.auth === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved.auth;
      if (saved.key === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved.key;
    }
  });

  test("openLocalSession opens opencode in api-key mode only when WACHIMAN_OPENCODE_AUTH=api-key, without the unused-key note", () => {
    const repo = branchRepo();
    const stderr: string[] = [];
    const seen: { name: string; auth?: string; model: string; effort: string }[] = [];
    const fake = fakeProvider("opencode");
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_OPENCODE_AUTH: "api-key",
        OPENCODE_API_KEY: "opencode-secret-key-1234567890",
      },
      stderr: (line) => stderr.push(line),
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, auth: options.auth, model: options.model, effort: options.effort });
          return fake.provider;
        },
      },
    });
    expect(seen).toEqual([{ name: "opencode", auth: "api-key", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" }]);
    expect(session.provider.name).toBe("opencode");
    expect(session.profileNote).toContain("OPENCODE_API_KEY");
    expect(stderr).toContain("provider: opencode, on OPENCODE_API_KEY (WACHIMAN_OPENCODE_AUTH=api-key)");
    expect(stderr).not.toContain("note: OPENCODE_API_KEY is set and is not used: the local review runs on your signed-in `opencode`.");
  });

  test("ask's shared opener ignores review roles but keeps opencode api-key mode", () => {
    const repo = branchRepo();
    const seen: { auth?: string }[] = [];
    const fake = fakeProvider("opencode");
    const session = openLocalSession({
      verify: false,
      reviewRoles: false,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_OPENCODE_AUTH: "api-key",
        OPENCODE_API_KEY: "opencode-secret-key-1234567890",
      },
      stderr: () => {},
      deps: {
        getProvider: (_name, options) => {
          seen.push({ auth: options.auth });
          return fake.provider;
        },
      },
    });
    expect(seen).toEqual([{ auth: "api-key" }]);
    expect(session.provider.name).toBe("opencode");
  });

  test("openLocalSession opens opencode in subscription mode, notes an unused key, and preflights the provider", () => {
    const repo = branchRepo();
    const stderr: string[] = [];
    const seen: { name: string; auth?: string; model: string; effort: string }[] = [];
    const fake = fakeProvider("opencode");
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "0", OPENCODE_API_KEY: "opencode-secret-key-1234567890" },
      stderr: (line) => stderr.push(line),
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, auth: options.auth, model: options.model, effort: options.effort });
          return fake.provider;
        },
      },
    });
    expect(seen).toEqual([{ name: "opencode", auth: "subscription", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" }]);
    expect(fake.state.preflights).toBe(1);
    expect(session.provider.name).toBe("opencode");
    expect(session.verifier).toBeUndefined();
    expect(session.profile).toEqual({ kind: "default" });
    expect(session.profileNote).toBe("your signed-in `opencode` (its sign-in only: no API key is read from the environment)");
    expect(stderr).toContain("note: OPENCODE_API_KEY is set and is not used: the local review runs on your signed-in `opencode`.");
    expect(stderr).toContain("provider: opencode, on your signed-in `opencode`");
  });

  test("openLocalSession defaults verify on with the OpenCode Go verifier model and preflights both adapters", () => {
    const repo = branchRepo();
    const seen: { model: string; effort: string }[] = [];
    const main = fakeProvider("opencode");
    const verifier = fakeProvider("opencode");
    let first = true;
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode" },
      stderr: () => {},
      deps: {
        getProvider: (_name, options) => {
          seen.push({ model: options.model, effort: options.effort });
          const next = first ? main : verifier;
          first = false;
          return next.provider;
        },
      },
    });
    expect(seen).toEqual([
      { model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
      { model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
    ]);
    expect(main.state.preflights).toBe(1);
    expect(verifier.state.preflights).toBe(1);
    expect(session.config.verify).toBe(true);
    expect(session.verifier?.name).toBe("opencode");
  });

  test("openLocalSession accepts a qualified OpenCode Go verifier model and refuses bare Claude or OpenAI ones before any provider is built", () => {
    const repo = branchRepo();
    for (const bad of ["claude-sonnet-5-5", "claude-opus-5-5", "sonnet", "gpt-6.1-sol", "o3"]) {
      const touched: string[] = [];
      expect(() =>
        openLocalSession({
          verify: undefined,
          repoDir: repo.dir,
          env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "1", WACHIMAN_VERIFIER_MODEL: bad },
          stderr: () => {},
          deps: {
            getProvider: (name) => {
              touched.push(`${name}:${bad}`);
              return fakeProvider(name).provider;
            },
          },
        }),
      ).toThrow("--verify on OpenCode needs WACHIMAN_VERIFIER_MODEL set to an OpenCode model");
      expect(touched).toEqual([]);
    }
    const seen: string[] = [];
    const main = fakeProvider("opencode");
    const verifier = fakeProvider("opencode");
    let first = true;
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_MODEL: "opencode-go/claude-haiku-5-5" },
      stderr: () => {},
      deps: {
        getProvider: (_name, options) => {
          seen.push(options.model);
          const next = first ? main : verifier;
          first = false;
          return next.provider;
        },
      },
    });
    expect(seen).toEqual(["opencode-go/deepseek-v4.1-flash", "opencode-go/claude-haiku-5-5"]);
    expect(session.verifier?.name).toBe("opencode");
  });

  test("a --profile on opencode is a usage error and builds no provider", () => {
    const repo = branchRepo();
    let built = 0;
    expect(() =>
      openLocalSession({
        profile: "default",
        verify: false,
        repoDir: repo.dir,
        env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "0" },
        stderr: () => {},
        deps: {
          getProvider: (name) => {
            built++;
            return fakeProvider(name).provider;
          },
        },
      }),
    ).toThrow("the local review on OpenCode runs on your signed-in `opencode` and takes no profile");
    expect(built).toBe(0);
  });

  test("applyAdaptiveEffort sets the resolved effort on the opencode adapter when effort is auto", () => {
    const real = getProvider("opencode", {
      model: "opencode-go/deepseek-v4.1-flash",
      dryRun: false,
      effort: "high",
      auth: "subscription",
    });
    const base = interruptible(real, { interrupted: false });
    const seen: Effort[] = [];
    const provider: ProviderAdapter = {
      ...base,
      setEffort: (effort) => {
        seen.push(effort);
        base.setEffort?.(effort);
      },
    };
    const config = loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "auto" }, () => {}, { local: true });
    const lines: string[] = [];
    const next = applyAdaptiveEffort(config, [{ filename: "src/a.ts", additions: 4, deletions: 0 }], undefined, { provider }, (line) =>
      lines.push(line),
    );
    expect(next).toMatchObject({ effort: "low" });
    expect(next.effortAuto).toBeUndefined();
    expect(seen).toEqual(["low"]);
    expect(lines).toEqual(["effort: low (auto: small PR, 4 production lines); verifier effort: low"]);
  });
});

describe("cross-provider local roles (AC1-AC5)", () => {
  const roleStub = (name: string, fail = false) => {
    const state = { preflights: 0, efforts: [] as Effort[] };
    const provider: ProviderAdapter = {
      name,
      auth: "subscription",
      preflight: () => {
        state.preflights++;
        if (fail) throw new Error(`${name} is not signed in`);
      },
      setEffort: (effort) => void state.efforts.push(effort),
      modelLabel: () => `${name} model`,
      leaksSecret: () => false,
      run: async () => {
        throw new Error("not called");
      },
    };
    return { provider, state };
  };
  const claudeSpawn = (_binary: string, args: string[]) => ({
    status: 0,
    stdout: args[0] === "--version" ? "2.1.0" : JSON.stringify({ authMethod: "claude.ai" }),
    stderr: "",
  });

  test("opencode primary with a claude-code verifier resolves the Claude account once and allows --profile", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string; effort: string; auth?: string }[] = [];
    const stderr: string[] = [];
    let spawns = 0;
    const session = openLocalSession({
      profile: "default",
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFIER_PROVIDER: "claude-code",
        WACHIMAN_HOME: temp("wachiman-home-"),
      },
      stderr: (line) => void stderr.push(line),
      deps: {
        spawn: (_binary, args) => {
          spawns++;
          return claudeSpawn(_binary, args);
        },
        getProvider: (name, options) => {
          seen.push({ name, model: options.model, effort: options.effort, auth: options.auth });
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "medium", auth: "subscription" },
      { name: "claude-code", model: "claude-sonnet-5-5", effort: "medium", auth: "subscription" },
    ]);
    expect(spawns).toBe(2);
    expect(session.verifier?.name).toBe("claude-code");
    expect(session.config.verify).toBe(true);
    expect(stderr).toContain("roles: verifier on claude-code (claude-sonnet-5-5)");
  });

  test("opencode primary with a claude-code verifier refuses ANTHROPIC_API_KEY before building any adapter", () => {
    const repo = branchRepo();
    let built = 0;
    expect(() =>
      openLocalSession({
        verify: undefined,
        repoDir: repo.dir,
        reviewRoles: true,
        env: {
          WACHIMAN_PROVIDER: "opencode",
          WACHIMAN_VERIFIER_PROVIDER: "claude-code",
          ANTHROPIC_API_KEY: "sk-ant-test",
        },
        stderr: () => {},
        deps: {
          getProvider: (name) => {
            built++;
            return roleStub(name).provider;
          },
        },
      }),
    ).toThrow(SUBSCRIPTION_KEY_REFUSAL);
    expect(built).toBe(0);
  });

  test("auxiliary preflight failures degrade per the table in warn mode and exit 2 in fail mode", () => {
    const repo = branchRepo();
    const baseEnv = {
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_VERIFY: "1",
      WACHIMAN_VERIFIER_PROVIDER: "codex",
      WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
      WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity",
      WACHIMAN_SQUAD_SPECIALIST_MODEL: "gemini-4-neon",
      WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
    };
    const stderr: string[] = [];
    const failing = new Set(["codex", "antigravity"]);
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      reviewRoles: true,
      env: baseEnv,
      stderr: (line) => void stderr.push(line),
      deps: { getProvider: (name) => roleStub(name, failing.has(name)).provider },
    });
    expect(session.verifier?.name).toBe("opencode");
    expect(session.config.verifierProvider).toBeUndefined();
    expect(session.config.verifierModel).toBe("opencode-go/deepseek-v4.1-flash");
    expect(session.squadSpecialist).toBeUndefined();
    expect(session.k9Providers?.size).toBe(0);
    expect(stderr).toContain("warning: verifier on codex is unavailable (codex is not signed in); running the verifier on opencode.");
    expect(stderr).toContain(
      "warning: squad specialist on antigravity is unavailable (antigravity is not signed in); specialists run on opencode.",
    );
    expect(stderr).toContain("warning: k9 unit outside on codex is unavailable (codex is not signed in); it runs on opencode.");
    expect(stderr.join("\n")).not.toContain("roles:");

    for (const env of [
      { ...baseEnv, WACHIMAN_VERIFIER_PROVIDER: "codex", WACHIMAN_K9_PROVIDERS: undefined },
      { ...baseEnv, WACHIMAN_VERIFIER_PROVIDER: undefined, WACHIMAN_K9_PROVIDERS: undefined },
      { ...baseEnv, WACHIMAN_VERIFIER_PROVIDER: undefined, WACHIMAN_SQUAD_SPECIALIST_PROVIDER: undefined },
    ]) {
      expect(() =>
        openLocalSession({
          verify: undefined,
          repoDir: repo.dir,
          reviewRoles: true,
          env: {
            ...Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
            WACHIMAN_ON_PROVIDER_UNAVAILABLE: "fail",
          },
          stderr: () => {},
          deps: { getProvider: (name) => roleStub(name, failing.has(name)).provider },
        }),
      ).toThrow(UsageError);
    }
  });

  test("a same-provider verifier preflight failure is not degraded", () => {
    const repo = branchRepo();
    const stderr: string[] = [];
    let built = 0;
    let failure: unknown;
    try {
      openLocalSession({
        verify: true,
        repoDir: repo.dir,
        env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFY: "1" },
        stderr: (line) => void stderr.push(line),
        deps: {
          getProvider: (name) => {
            built++;
            return roleStub(name, built === 2).provider;
          },
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(UsageError);
    expect((failure as Error).message).toContain("opencode is not signed in");
    expect(built).toBe(2);
    expect(stderr.join("\n")).not.toContain("warning: verifier");
  });

  test("ignoring cross-provider roles keeps verify and the verifier model on the primary", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string }[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_PROVIDER: "claude-code" },
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model });
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
    ]);
    expect(session.verifier?.name).toBe("opencode");
  });

  test("without reviewRoles the auxiliary roles are ignored with one note", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const stderr: string[] = [];
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity",
        WACHIMAN_K9_PROVIDERS: "outside=codex:gpt-6.1-sol",
      },
      stderr: (line) => void stderr.push(line),
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual(["opencode"]);
    expect(stderr).toContain("note: cross-provider review roles are not used here: they run only in wachiman local.");
    expect(session.verifier).toBeUndefined();
    expect(session.squadSpecialist).toBeUndefined();
    expect(session.k9Providers).toBeUndefined();
  });

  test("applyAdaptiveEffort updates the squad specialist effort unless it was explicit", () => {
    const config = loadConfig(
      { WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "auto", WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex" },
      () => {},
      { local: true },
    );
    const provider = roleStub("opencode");
    const specialist = roleStub("codex");
    const next = applyAdaptiveEffort(
      config,
      [{ filename: "src/a.ts", additions: 4, deletions: 0 }],
      undefined,
      { provider: provider.provider, squadSpecialist: { provider: specialist.provider, model: "gpt-6.1-sol" } },
      () => {},
    );
    expect(next.squadSpecialist?.effort).toBe("low");
    expect(specialist.state.efforts).toEqual(["low"]);

    const explicit = loadConfig(
      {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_EFFORT: "auto",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
        WACHIMAN_SQUAD_SPECIALIST_EFFORT: "high",
      },
      () => {},
      { local: true },
    );
    const explicitProvider = roleStub("opencode");
    const explicitSpecialist = roleStub("codex");
    const explicitNext = applyAdaptiveEffort(
      explicit,
      [{ filename: "src/a.ts", additions: 4, deletions: 0 }],
      undefined,
      { provider: explicitProvider.provider, squadSpecialist: { provider: explicitSpecialist.provider, model: "gpt-6.1-sol" } },
      () => {},
    );
    expect(explicitNext.squadSpecialist?.effort).toBe("high");
    expect(explicitSpecialist.state.efforts).toEqual([]);
  });

  test("K9_CODEX_CALL_TIMEOUT_S applies only to codex K9 units", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_CALL_TIMEOUT_S: "1000",
        WACHIMAN_K9_PROVIDERS: "outside=opencode:opencode-go/deepseek-v4.1-flash#high,twice=codex:gpt-6.1-sol",
      },
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(session.k9Providers?.get("outside")?.limits).toMatchObject({
      model: "opencode-go/deepseek-v4.1-flash#high",
      callTimeoutS: 1000,
    });
    expect(session.k9Providers?.get("twice")?.limits.callTimeoutS).toBe(K9_CODEX_CALL_TIMEOUT_S);
    expect(seen).toEqual(["opencode", "opencode", "codex"]);
  });

  test("a role model that does not fit its provider is refused before building any adapter", () => {
    const repo = branchRepo();
    let built = 0;
    expect(() =>
      openLocalSession({
        verify: false,
        repoDir: repo.dir,
        reviewRoles: true,
        env: {
          WACHIMAN_PROVIDER: "opencode",
          WACHIMAN_VERIFY: "0",
          WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "opencode",
          WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-sonnet-5-5",
        },
        stderr: () => {},
        deps: {
          getProvider: (name) => {
            built++;
            return roleStub(name).provider;
          },
        },
      }),
    ).toThrow(/WACHIMAN_SQUAD_SPECIALIST_MODEL/);
    expect(built).toBe(0);
  });

  test("claude-code roles accept explicit model ids outside the cost-table families", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string }[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFIER_PROVIDER: "claude-code",
        WACHIMAN_VERIFIER_MODEL: "claude-fable-5-1",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "claude-code",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-fable-5-2",
        WACHIMAN_K9_PROVIDERS: "outside=claude-code:claude-fable-5-3",
        WACHIMAN_HOME: temp("wachiman-home-"),
      },
      stderr: () => {},
      deps: {
        spawn: (_binary, args) => claudeSpawn(_binary, args),
        getProvider: (name, options) => {
          seen.push({ name, model: options.model });
          return roleStub(name).provider;
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
      { name: "claude-code", model: "claude-fable-5-1" },
      { name: "claude-code", model: "claude-fable-5-2" },
      { name: "claude-code", model: "claude-fable-5-3" },
    ]);
    expect(session.verifier?.name).toBe("claude-code");
    expect(session.squadSpecialist?.model).toBe("claude-fable-5-2");
    expect(session.k9Providers?.get("outside")?.limits.model).toBe("claude-fable-5-3");
  });

  test("a same-provider verifier model keeps the old permissive check", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      reviewRoles: true,
      env: { WACHIMAN_PROVIDER: "opencode", WACHIMAN_VERIFIER_MODEL: "openrouter/foo" },
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push(options.model);
          return roleStub(name).provider;
        },
      },
    });
    expect(session.verifier?.name).toBe("opencode");
    expect(seen).toEqual(["opencode-go/deepseek-v4.1-flash", "openrouter/foo"]);
  });

  test("a squad specialist is not opened when K9 lenses skip the squad without the experiment flag", () => {
    const repo = branchRepo();
    const seen: string[] = [];
    const skipped = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
      },
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(skipped.squadSpecialist).toBeUndefined();
    expect(seen).toEqual(["opencode"]);
    const ranSeen: string[] = [];
    const ran = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      reviewRoles: true,
      env: {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_LENSES: "all",
        WACHIMAN_EXP_SQUAD_WITH_LENSES: "1",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "codex",
      },
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          ranSeen.push(name);
          return roleStub(name).provider;
        },
      },
    });
    expect(ran.squadSpecialist?.model).toBe("gpt-6.1-sol");
    expect(ranSeen).toEqual(["opencode", "codex"]);
  });
});

describe("local provider registry and run-level quota fallback (AC6-AC8)", () => {
  const OK: ProviderResult = {
    structuredOutput: {
      files_reviewed: BRANCH_FILES,
      files_skipped: [],
      findings: [],
      contracts: [],
      thread_replies: [],
      summary: "ok",
    },
    costUsd: 0.01,
    costKnown: true,
    turns: 1,
    durationMs: 1,
    terminalReason: "success",
    isError: false,
    raw: {},
  };
  const QUOTA: ProviderResult = {
    costUsd: 0,
    costKnown: false,
    turns: 0,
    durationMs: 1,
    terminalReason: "error",
    isError: true,
    errorText: "usage limit reached",
    providerError: "billing",
    raw: {},
  };
  const adapter = (name: string, result: () => ProviderResult, auth: "subscription" | "api-key" = "subscription"): ProviderAdapter => ({
    name,
    auth,
    preflight: () => {},
    modelLabel: () => `${name} model`,
    leaksSecret: () => false,
    run: async () => result(),
  });
  const configHome = (config: Record<string, unknown>) => {
    const home = temp("wachiman-registry-");
    writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, profiles: {}, projects: {}, ...config }));
    return home;
  };
  const baseEnv = (home: string, extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    WACHIMAN_HOME: home,
    WACHIMAN_PROVIDER: "opencode",
    WACHIMAN_VERIFY: "0",
    WACHIMAN_ADAPTIVE_SQUAD: "0",
    WACHIMAN_CONTEXT_GRAPH: "0",
    WACHIMAN_BUDGET_USD: "3",
    WACHIMAN_BATCH_BUDGET_USD: "0.75",
    ...extra,
  });

  test("openLocalSession applies stored roles for an opencode primary and logs them", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } },
    });
    const seen: { name: string; model: string; effort: string }[] = [];
    const stderr: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home, { WACHIMAN_VERIFY: "1" }),
      stderr: (line) => void stderr.push(line),
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model, effort: options.effort });
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
      { name: "codex", model: "gpt-6.1-sol", effort: "low" },
    ]);
    expect(session.verifier?.name).toBe("codex");
    expect(session.config.verifierModelSource).toBe("home");
    expect(stderr).toContain("roles: verifier on codex (gpt-6.1-sol)");
  });

  test("a corrupt config.json stops a wachiman local session, while ask/seed sessions ignore it", () => {
    const repo = branchRepo();
    const corruptHome = temp("wachiman-registry-bad-");
    writeFileSync(join(corruptHome, "config.json"), JSON.stringify({ version: 1, profiles: {}, projects: {}, providers: "codex" }));
    expect(() =>
      openLocalSession({
        verify: false,
        reviewRoles: true,
        repoDir: repo.dir,
        env: baseEnv(corruptHome),
        stderr: () => {},
        deps: { getProvider: (name) => adapter(name, () => OK) },
      }),
    ).toThrow("providers");
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: baseEnv(corruptHome),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(session.provider.name).toBe("opencode");
  });

  test("without reviewRoles, a relative WACHIMAN_HOME does not stop an ask/seed session", () => {
    const repo = branchRepo();
    const session = openLocalSession({
      verify: false,
      repoDir: repo.dir,
      env: baseEnv("relative/home"),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(session.provider.name).toBe("opencode");
  });

  test("an unregistered stored role provider is a UsageError naming the field", () => {
    const repo = branchRepo();
    const unregistered = configHome({ fallback: { provider: "codex" } });
    const open = () =>
      openLocalSession({
        verify: false,
        reviewRoles: true,
        repoDir: repo.dir,
        env: baseEnv(unregistered),
        stderr: () => {},
        deps: { getProvider: (name) => adapter(name, () => OK) },
      });
    expect(open).toThrow(UsageError);
    expect(open).toThrow("fallback.provider");
  });

  test("without reviewRoles, stored roles are ignored with one note", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: {
        verifier: { provider: "codex", model: "gpt-6.1-sol" },
        squadSpecialist: { provider: "codex", model: "gpt-6.1-sol" },
      },
    });
    const seen: string[] = [];
    const stderr: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      repoDir: repo.dir,
      env: baseEnv(home, { WACHIMAN_VERIFY: "1", WACHIMAN_ADAPTIVE_SQUAD: "1" }),
      stderr: (line) => void stderr.push(line),
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual(["opencode", "opencode"]);
    expect(session.verifier?.name).toBe("opencode");
    expect(session.squadSpecialist).toBeUndefined();
    const note = "note: cross-provider review roles are not used here: they run only in wachiman local.";
    expect(stderr.filter((line) => line === note)).toHaveLength(1);
  });

  test("a dangling Claude profile reference does not block a non-Claude local run", () => {
    const repo = branchRepo();
    const home = configHome({ defaultProfile: "ghost" });
    const session = openLocalSession({
      verify: false,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(session.provider.name).toBe("opencode");
    expect(() =>
      openLocalSession({
        verify: false,
        reviewRoles: true,
        repoDir: repo.dir,
        env: baseEnv(home, { WACHIMAN_PROVIDER: "claude-code" }),
        stderr: () => {},
        deps: { getProvider: (name) => adapter(name, () => OK) },
      }),
    ).toThrow("config.json");
  });

  test("a custom Codex verifier model is accepted across providers", () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"] });
    const seen: { name: string; model: string }[] = [];
    const session = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home, {
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_VERIFIER_MODEL: "my-proxy-model",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
      }),
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model });
          return adapter(name, () => OK);
        },
      },
    });
    expect(session.verifier?.name).toBe("codex");
    expect(seen).toContainEqual({ name: "codex", model: "my-proxy-model" });
  });

  test("WACHIMAN_VERIFY=1 with a codex primary resolves the stored verifier, and defaults to gpt-6.1-sol without one", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["opencode"],
      roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
    });
    const env = baseEnv(home, { WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFY: "1" });
    const seen: string[] = [];
    const session = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env,
      stderr: () => {},
      deps: {
        getProvider: (name) => {
          seen.push(name);
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual(["codex", "opencode"]);
    expect(session.verifier?.name).toBe("opencode");
    expect(session.config).toMatchObject({ verify: true, verifierProvider: "opencode", verifierModelSource: "home" });
    const empty = configHome({});
    const defaulted = openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(empty, { WACHIMAN_PROVIDER: "codex", WACHIMAN_VERIFY: "1" }),
      stderr: () => {},
      deps: { getProvider: (name) => adapter(name, () => OK) },
    });
    expect(defaulted.verifier?.name).toBe("codex");
    expect(defaulted.config).toMatchObject({
      verify: true,
      verifierModel: "gpt-6.1-sol",
      verifierModelSource: "default",
    });
  });

  test("a stored K9 unit effort is used and is not overwritten by adaptive effort", () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { k9: { outside: { provider: "codex", model: "gpt-6.1-sol", effort: "low" } } },
    });
    const built: { name: string; effort: string }[] = [];
    const session = openLocalSession({
      verify: false,
      reviewRoles: true,
      repoDir: repo.dir,
      env: baseEnv(home),
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          built.push({ name, effort: options.effort });
          return adapter(name, () => OK);
        },
      },
    });
    expect(built).toEqual([
      { name: "opencode", effort: "medium" },
      { name: "codex", effort: "low" },
    ]);
    expect(session.k9Providers?.get("outside")?.effortExplicit).toBe(true);
    const pushed: Effort[] = [];
    const k9 = { ...adapter("codex", () => OK), setEffort: (effort: Effort) => void pushed.push(effort) };
    const auto = loadConfig({ WACHIMAN_PROVIDER: "opencode", WACHIMAN_EFFORT: "auto" }, () => {}, { local: true });
    const next = applyAdaptiveEffort(
      auto,
      [{ filename: "src/a.ts", additions: 4, deletions: 0 }],
      undefined,
      {
        provider: adapter("opencode", () => OK),
        k9Providers: new Map([
          [
            "outside",
            {
              provider: k9,
              limits: { maxTurns: 40, callTimeoutS: 60, model: "gpt-6.1-sol", trigger: undefined },
              effortExplicit: true as const,
            },
          ],
        ]),
      },
      () => {},
    );
    expect(next.effort).toBe("low");
    expect(pushed).toEqual([]);
  });

  test("runLocal reruns once on the configured fallback after a primary quota stop, with recomputed defaults", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const built: { name: string; model: string; effort: string }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_EFFORT: "medium" }),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name, options) => {
          built.push({ name, model: options.model, effort: options.effort });
          return adapter(name, () => (name === "opencode" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "medium" },
      { name: "codex", model: "gpt-6.1-sol", effort: "medium" },
    ]);
    expect(stderr.join("\n")).toMatch(/warning: opencode stopped at its usage limit .*fallback codex/);
    expect(stdout.join("")).not.toContain("stop: quota");
    expect(stdout.join("")).toContain("Wachiman");
  });

  test("fallback.model and fallback.effort override the recomputed defaults, and a quota fallback never reruns again", async () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      fallback: { provider: "codex", model: "gpt-6.1-sol", effort: "low" },
    });
    const built: { name: string; model: string; effort: string }[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_EFFORT: "high" }),
      { stdout: () => {}, stderr: (line) => void stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name, options) => {
          built.push({ name, model: options.model, effort: options.effort });
          return adapter(name, () => QUOTA);
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "high" },
      { name: "codex", model: "gpt-6.1-sol", effort: "low" },
    ]);
    expect(stderr.filter((line) => line.startsWith("warning: ") && line.includes("fallback codex"))).toHaveLength(1);
  });

  test("a fallback rerun accepts a stored role provider equal to the original primary", async () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" } },
      fallback: { provider: "codex" },
    });
    const built: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home),
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        getProvider: (name) => {
          built.push(name);
          return adapter(name, () => (name === "opencode" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual(["opencode", "codex"]);
  });

  test("a fallback rerun that cannot start returns the buffered partial primary review with a warning", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name) => {
          if (name === "codex") throw new Error("codex is not signed in");
          return adapter(name, () => QUOTA);
        },
      },
    );
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("stop: quota");
    const joined = stderr.join("\n");
    expect(joined).toMatch(/warning: the fallback codex could not run \(codex is not signed in\)/);
    expect(joined).toContain("returning the partial opencode review instead");
  });

  test("the primary's WACHIMAN_PRICE_PER_MTOK is not carried to the fallback model", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const prices: (string | undefined)[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_PRICE_PER_MTOK: "1,0.1,4" }),
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        getProvider: (name, options) => {
          prices.push(options.pricePerMTok);
          return adapter(name, () => (name === "opencode" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    expect(prices).toEqual(["1,0.1,4", undefined]);
  });

  test("an OpenCode price override is scoped to matching OpenCode base models and never reaches Codex or Antigravity roles", () => {
    const repo = branchRepo();
    const seen: { name: string; model: string; price: string | undefined }[] = [];
    openLocalSession({
      verify: undefined,
      reviewRoles: true,
      repoDir: repo.dir,
      env: {
        WACHIMAN_HOME: temp("wachiman-home-"),
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
        WACHIMAN_SQUAD_SPECIALIST_PROVIDER: "antigravity",
        WACHIMAN_SQUAD_SPECIALIST_MODEL: "gemini-4-neon",
        WACHIMAN_ADAPTIVE_SQUAD: "1",
      },
      stderr: () => {},
      deps: {
        getProvider: (name, options) => {
          seen.push({ name, model: options.model, price: options.pricePerMTok });
          return adapter(name, () => OK);
        },
      },
    });
    expect(seen).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "codex", model: "gpt-6.1-sol", price: undefined },
      { name: "antigravity", model: "gemini-4-neon", price: undefined },
    ]);
  });

  test("an OpenCode price override follows normalized OpenCode base models and unknown prices, not a different built-in model", () => {
    const repo = branchRepo();
    const verifierPrices = (verifierModel: string) => {
      const seen: { name: string; model: string; price: string | undefined }[] = [];
      openLocalSession({
        verify: undefined,
        reviewRoles: true,
        repoDir: repo.dir,
        env: {
          WACHIMAN_HOME: temp("wachiman-home-"),
          WACHIMAN_PROVIDER: "opencode",
          WACHIMAN_MODEL: "opencode-go/deepseek-v4.1-flash",
          WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
          WACHIMAN_VERIFY: "1",
          WACHIMAN_VERIFIER_MODEL: verifierModel,
        },
        stderr: () => {},
        deps: {
          getProvider: (name, options) => {
            seen.push({ name, model: options.model, price: options.pricePerMTok });
            return adapter(name, () => OK);
          },
        },
      });
      return seen;
    };
    expect(verifierPrices("deepseek-v4.1-flash#high")).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "opencode", model: "deepseek-v4.1-flash#high", price: "1,0.1,4" },
    ]);
    expect(verifierPrices("opencode-go/unknown-model")).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "opencode", model: "opencode-go/unknown-model", price: "1,0.1,4" },
    ]);
    expect(verifierPrices("opencode-go/deepseek-v4.1-flash-fast")).toEqual([
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash", price: "1,0.1,4" },
      { name: "opencode", model: "opencode-go/deepseek-v4.1-flash-fast", price: undefined },
    ]);
  });

  test("a Codex verifier on a priced built-in model ignores the primary's WACHIMAN_PRICE_PER_MTOK", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"] });
    const built: { model: string; pricePerMTok?: string }[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, {
        WACHIMAN_PROVIDER: "codex",
        WACHIMAN_MODEL: "gpt-6.2-sol",
        WACHIMAN_PRICE_PER_MTOK: "1,0.1,4",
        WACHIMAN_VERIFY: "1",
        WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
      }),
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        getProvider: (name, options) => {
          built.push({ model: options.model, pricePerMTok: options.pricePerMTok });
          return adapter(name, () => OK);
        },
      },
    );
    expect(code).toBe(0);
    const primary = built.find((b) => b.model === "gpt-6.2-sol");
    const verifier = built.find((b) => b.model === "gpt-6.1-sol");
    expect(primary).toBeDefined();
    expect(verifier).toBeDefined();
    expect(primary?.pricePerMTok).toBe("1,0.1,4");
    expect(verifier?.pricePerMTok).toBeUndefined();
  });

  test("a quota failover drops primary-scoped verifier and specialist models before loading the fallback", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["opencode"], fallback: { provider: "opencode" } });
    const env = baseEnv(home, {
      WACHIMAN_PROVIDER: "claude-code",
      WACHIMAN_VERIFIER_MODEL: "claude-haiku-5-5",
      WACHIMAN_SQUAD_SPECIALIST_MODEL: "claude-haiku-5-5",
      WACHIMAN_ADAPTIVE_SQUAD: "1",
    });
    delete env.WACHIMAN_VERIFY;
    const built: { name: string; model: string }[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      env,
      { stdout: () => {}, stderr: () => {}, engineVersion: "0" },
      {
        spawn: (_binary, args) => ({
          status: 0,
          stdout: args[0] === "--version" ? "2.1.0" : JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
          stderr: "",
        }),
        getProvider: (name, options) => {
          built.push({ name, model: options.model });
          return adapter(name, () => (name === "claude-code" ? QUOTA : OK));
        },
      },
    );
    expect(code).toBe(0);
    const fallback = built.filter((entry) => entry.name === "opencode");
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback.every((entry) => entry.model === "opencode-go/deepseek-v4.1-flash")).toBe(true);
  });

  test("a fallback rerun that exits non-zero without a report prints the buffered primary partial review", async () => {
    const repo = branchRepo();
    const home = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const stdout: string[] = [];
    const stderr: string[] = [];
    let spentCalls = 0;
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home, { WACHIMAN_LOCAL_DAILY_BUDGET_USD: "5" }),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        spentToday: async () => (++spentCalls === 1 ? 0 : 5),
        getProvider: (name) => adapter(name, () => (name === "opencode" ? QUOTA : OK)),
      },
    );
    expect(code).toBe(3);
    expect(stdout.join("")).toContain("stop: quota");
    expect(stderr.join("\n")).toContain("warning: the fallback codex produced no report (exit 3); printing the partial opencode review.");
  });

  test("without a configured fallback, a quota stop returns the partial review unchanged", async () => {
    const repo = branchRepo();
    const home = configHome({});
    const built: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs([]),
      repo.dir,
      baseEnv(home),
      { stdout: (text) => stdout.push(text), stderr: (line) => stderr.push(line), engineVersion: "0" },
      {
        getProvider: (name) => {
          built.push(name);
          return adapter(name, () => QUOTA);
        },
      },
    );
    expect(code).toBe(0);
    expect(built).toEqual(["opencode"]);
    expect(stdout.join("")).toContain("stop: quota");
    expect(stderr.join("\n")).not.toContain("fallback");
  });

  test("a run with roles on different credentials records mixed for status and spend labels", async () => {
    const repo = branchRepo();
    const home = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } },
    });
    const stderr: string[] = [];
    const code = await runLocal(
      parseLocalArgs(["--history", "--format", "json"]),
      repo.dir,
      baseEnv(home, {
        WACHIMAN_OPENCODE_AUTH: "api-key",
        OPENCODE_API_KEY: "opencode-secret-key-1234567890",
        WACHIMAN_VERIFY: "1",
      }),
      { stdout: () => {}, stderr: (line) => stderr.push(line), engineVersion: "0" },
      { getProvider: (name) => adapter(name, () => OK, name === "opencode" ? "api-key" : "subscription") },
    );
    expect(code).toBe(0);
    const keys = readdirSync(join(home, "history"));
    expect(keys).toHaveLength(1);
    const runsDir = join(home, "history", keys[0]!, "runs");
    const saved = readdirSync(runsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(runsDir, name), "utf8")) as { credential?: string });
    expect(saved[0]?.credential).toBe("mixed");
  });
});

describe("wachiman local --allow-web-fetch (spec 7B phase 2)", () => {
  test("is a boolean flag, off by default, and takes no value", () => {
    expect(parseLocalArgs([]).allowWebFetch).toBeUndefined();
    expect(parseLocalArgs(["--allow-web-fetch"]).allowWebFetch).toBe(true);
    expect(() => parseLocalArgs(["--allow-web-fetch=yes"])).toThrow(UsageError);
  });

  test("ask does not take it", () => {
    expect(() => parseAskArgs(["--allow-web-fetch", "why?"])).toThrow("Unknown option --allow-web-fetch");
  });

  test("is refused in CI, with the Codex provider, and nothing is refused without the flag", () => {
    expect(webFetchRefusal({}, "codex", { CI: "true" })).toBeUndefined();
    expect(webFetchRefusal({ allowWebFetch: true }, "claude-code", {})).toBeUndefined();
    expect(webFetchRefusal({ allowWebFetch: true }, "claude-code", { CI: "true" })).toBe(
      "--allow-web-fetch is local only: it is refused in CI.",
    );
    expect(webFetchRefusal({ allowWebFetch: true }, "claude-code", { GITHUB_ACTIONS: "true" })).toContain("refused in CI");
    expect(webFetchRefusal({ allowWebFetch: true }, "codex", {})).toContain("the codex adapter has no web fetch");
    expect(webFetchRefusal({ allowWebFetch: true }, "opencode", {})).toContain("the opencode adapter has no web fetch");
  });

  test("on: the banner names it, and every review call of the run may ask for WebFetch", () => {
    const r = local("ok", ["--allow-web-fetch"]);
    expect(r.code).toBe(0);
    expect(r.stderr.split("\n")).toContain("web fetch: enabled (--allow-web-fetch; read-only spec lookups, local only)");
    const args = (r.read("args") ?? "").split("\n");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,WebFetch");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep,WebFetch");
  }, 30_000);

  test("off: no banner, and the review's tool lists are the read-only ones", () => {
    const r = local("ok");
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("web fetch:");
    const args = (r.read("args") ?? "").split("\n");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep");
  }, 30_000);

  test("in CI it exits 2 before any model call", () => {
    const r = local("ok", ["--allow-web-fetch"], { CI: "true" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--allow-web-fetch is local only: it is refused in CI.");
    expect(r.calls()).toEqual([]);
  }, 30_000);
});

describe("opencode api-key mode (AC10-AC11)", () => {
  const ANSWER = JSON.stringify(JSON.parse(OK_RESULT).structured_output);
  const event = (text: string) => JSON.stringify({ type: "text", part: { text } });
  const stepStart = JSON.stringify({ type: "step_start", part: { type: "step" } });
  const finish = JSON.stringify({
    type: "step_finish",
    part: { reason: "stop", tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 50 } } },
  });
  const stream = (text: string) => [stepStart, event(text), finish].join("\n");

  test("WACHIMAN_OPENCODE_AUTH=api-key runs local with OPENCODE_API_KEY and isolated data/state, without auth list", () => {
    const repo = branchRepo();
    const s = stubs("ok", repo.dir);
    const log = join(s.bin, "opencode-apikey-log");
    writeFileSync(
      join(s.bin, "opencode"),
      `#!/bin/sh
if [ "$1" = "auth" ]; then echo "auth list must not run" >&2; exit 8; fi
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode/deepseek-v4.1-flash'; exit 0; fi
echo "$*" >> "${log}.args"
printf '%s' "$OPENCODE_API_KEY" > "${log}.key"
printf '%s' "$XDG_DATA_HOME" > "${log}.data"
printf '%s' "$XDG_STATE_HOME" > "${log}.state"
env | sort > "${log}.env"
cat > "${log}.stdin"
cat <<'JSON'
${stream(ANSWER)}
JSON
`,
    );
    chmodSync(join(s.bin, "opencode"), 0o755);
    const userData = temp("opencode-user-data-");
    const userState = temp("opencode-user-state-");
    const home = temp("wachiman-home-");
    const secret = "opencode-secret-key-" + "k".repeat(20);
    const out = runCli(["local", "--repo-dir", repo.dir, "--format", "json", "--history"], {
      PATH: `${s.bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      USER: "dev",
      WACHIMAN_VERIFY: "0",
      WACHIMAN_EXP_PROMPT: "v1",
      WACHIMAN_CONTEXT_GRAPH: "0",
      WACHIMAN_PROVIDER: "opencode",
      WACHIMAN_OPENCODE_AUTH: "api-key",
      OPENCODE_API_KEY: secret,
      XDG_DATA_HOME: userData,
      XDG_STATE_HOME: userState,
    });
    expect(out.code).toBe(0);
    expect(out.stderr).toContain("provider: opencode, on OPENCODE_API_KEY (WACHIMAN_OPENCODE_AUTH=api-key)");
    expect(out.stderr).not.toContain("OPENCODE_API_KEY is set and is not used");
    expect(readFileSync(`${log}.key`, "utf8")).toBe(secret);
    expect(readFileSync(`${log}.data`, "utf8")).not.toBe(userData);
    expect(readFileSync(`${log}.state`, "utf8")).not.toBe(userState);
    expect(readFileSync(`${log}.data`, "utf8")).not.toBe(readFileSync(`${log}.state`, "utf8"));
    expect(readFileSync(`${log}.args`, "utf8")).toContain("-m opencode-go/deepseek-v4.1-flash#low");
    expect(readFileSync(`${log}.stdin`, "utf8")).toContain("src/a.ts");
    expect(s.calls()).toEqual([]);
    expect(existsSync(s.canary)).toBe(false);
    expect(JSON.parse(out.stdout).findings.length).toBeGreaterThan(0);
    const historyDir = join(home, ".wachiman", "history");
    const historyKeys = readdirSync(historyDir);
    expect(historyKeys).toHaveLength(1);
    const runsDir = join(historyDir, historyKeys[0]!, "runs");
    const saved = readdirSync(runsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(runsDir, name), "utf8")) as { credential?: string });
    expect(saved).toHaveLength(1);
    expect(saved[0]?.credential).toBe("api-key");
  }, 60_000);
});
