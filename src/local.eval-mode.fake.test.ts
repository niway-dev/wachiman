import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewOutput } from "./engine";
import { parseLocalArgs, runLocal, type LocalDeps, type LocalEvalMode, type LocalResultInfo } from "./local";
import type { UsageContext } from "./local-usage";
import { entryId } from "./memory/entries";
import { personalMemoryDir } from "./memory/personal";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { parseRepoSettings } from "./repo-settings";
import { repositoryKey } from "./history/store";
import { recordChoice } from "./telemetry/consent";
import { PINNED_ENV } from "./test-config";
import { branchRepo, commit, emptyRepo, git, removeTempRepos, type BranchRepo } from "../test/support/temp-repo";

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function okResult(request: ProviderRequest): ProviderResult {
  const prompt = requestPromptText(request);
  const files = [...(prompt.split("This part holds")[1] ?? "").matchAll(/^- (\S+) \+/gm)].map((m) => m[1]!);
  const structuredOutput: ReviewOutput = {
    files_reviewed: files,
    files_skipped: [],
    findings: [],
    contracts: [],
    thread_replies: [],
    summary: "ok",
  };
  return { costUsd: 0.01, costKnown: true, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, structuredOutput };
}

type Answer = (request: ProviderRequest) => ProviderResult;

class FakeProvider implements ProviderAdapter {
  readonly auth = "subscription";
  readonly requests: ProviderRequest[] = [];
  constructor(
    readonly name: string,
    private readonly answer: Answer = okResult,
  ) {}
  preflight() {}
  modelLabel() {
    return `${this.name} model`;
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    return this.answer(request);
  }
}

const okSpawn = () => ({
  status: 0,
  stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
  stderr: "",
  error: undefined,
});

interface RunOptions {
  repo?: BranchRepo;
  whome?: string;
  env?: Record<string, string>;
  args?: string[];
  evalMode?: LocalEvalMode;
  context?: UsageContext;
  deps?: Partial<LocalDeps>;
  answers?: Record<string, Answer>;
  makeProvider?: (name: string) => ProviderAdapter;
}

interface RunOutcome {
  code?: number;
  error?: unknown;
  stdout: string;
  stderr: string;
  built: { name: string; model: string; effort: string; provider: ProviderAdapter }[];
  providers: Record<string, FakeProvider>;
  prompts: string[];
  whome: string;
  repo: BranchRepo;
}

async function run(opts: RunOptions = {}): Promise<RunOutcome> {
  const repo = opts.repo ?? branchRepo();
  const home = temp("wachiman-eval-home-");
  const whome = opts.whome ?? join(home, ".wachiman");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    WACHIMAN_HOME: whome,
    ...PINNED_ENV,
    WACHIMAN_PROVIDER: "opencode",
    ...opts.env,
  };
  const built: RunOutcome["built"] = [];
  const providers: Record<string, FakeProvider> = {};
  const makeProvider =
    opts.makeProvider ??
    ((name: string) => {
      const provider = new FakeProvider(name, opts.answers?.[name] ?? okResult);
      providers[name] = provider;
      return provider;
    });
  const out: string[] = [];
  const err: string[] = [];
  const deps: LocalDeps = {
    ...opts.deps,
    spawn: okSpawn,
    getProvider: (name, options) => {
      const provider = opts.deps?.getProvider ? opts.deps.getProvider(name, options) : makeProvider(name);
      built.push({ name, model: options.model, effort: options.effort, provider });
      return provider;
    },
    ...(opts.evalMode !== undefined ? { evalMode: opts.evalMode } : {}),
  };
  try {
    const code = await runLocal(
      parseLocalArgs(opts.args ?? []),
      repo.dir,
      env,
      { stdout: (text) => void out.push(text), stderr: (line) => void err.push(line), engineVersion: "0" },
      deps,
      opts.context,
    );
    return {
      code,
      stdout: out.join(""),
      stderr: err.join("\n"),
      built,
      providers,
      prompts: built.flatMap((entry) =>
        entry.provider instanceof FakeProvider ? entry.provider.requests.map((request) => requestPromptText(request)) : [],
      ),
      whome,
      repo,
    };
  } catch (error) {
    return {
      error,
      stdout: out.join(""),
      stderr: err.join("\n"),
      built,
      providers,
      prompts: built.flatMap((entry) =>
        entry.provider instanceof FakeProvider ? entry.provider.requests.map((request) => requestPromptText(request)) : [],
      ),
      whome,
      repo,
    };
  }
}

function configHome(config: Record<string, unknown>): string {
  const whome = temp("wachiman-eval-config-");
  writeFileSync(join(whome, "config.json"), JSON.stringify({ version: 1, profiles: {}, projects: {}, ...config }));
  return whome;
}

function repoWithBase(baseFiles: Record<string, string>, headFiles: Record<string, string> = { "src/a.ts": "export const a = 2;\n" }) {
  const dir = emptyRepo();
  const base = commit(dir, { "src/a.ts": "export const a = 1;\n", ...baseFiles }, "base");
  git(dir, "switch", "-q", "-c", "feat/x");
  const head = commit(dir, headFiles, "change");
  const repo: BranchRepo = { dir, mergeBase: base, mainTip: base, head, subjects: ["change"] };
  return repo;
}

const memoryId = (rule: string) => entryId({ kind: "convention", scope: "src/**", rule, why: "because" });
const memoryIndex = (id: string, rule: string) =>
  `# Memory\n\n### ${id} ${rule}\n\n- kind: convention\n- scope: src/**\n- rule: ${rule}\n- why: because\n- evidence:\n  - 2026-11-18 operator instruction, branch x\n- added: 2026-11-18\n`;

describe("evalMode seams with a fake provider", () => {
  test("invokes onResult exactly once with result, resolvedConfig, actualProviders and exitCode", async () => {
    const seen: LocalResultInfo[] = [];
    const r = await run({
      evalMode: {},
      args: ["--format", "json"],
      deps: { onResult: (info) => void seen.push(info) },
    });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.result.format).toBe("wachiman.review-result/2");
    expect(seen[0]!.resolvedConfig.onProviderUnavailable).toBe("fail");
    expect(seen[0]!.resolvedConfig.model).toBe(r.built[0]!.model);
    expect(seen[0]!.actualProviders).toEqual({ primary: "opencode" });
    expect(seen[0]!.exitCode).toBe(0);
    expect(JSON.parse(r.stdout).format).toBe("wachiman.review-result/2");
  });

  test("forces onProviderUnavailable to fail so an unavailable verifier stops instead of rebuilding on primary", async () => {
    const codex: ProviderAdapter = {
      name: "codex",
      auth: "subscription",
      preflight: () => {
        throw new Error("codex is not signed in");
      },
      modelLabel: () => "codex model",
      leaksSecret: () => false,
      run: async (request) => okResult(request),
    };
    const r = await run({
      evalMode: {},
      env: {
        WACHIMAN_VERIFY: "1",
        WACHIMAN_VERIFIER_PROVIDER: "codex",
        WACHIMAN_VERIFIER_MODEL: "gpt-6.1-sol",
        WACHIMAN_ON_PROVIDER_UNAVAILABLE: "warn",
      },
      deps: { getProvider: (name) => (name === "codex" ? codex : new FakeProvider(name)) },
    });
    expect(r.error).toBeInstanceOf(Error);
    expect((r.error as Error).message).toContain("verifier on codex is unavailable");
    expect(r.built.map((entry) => entry.name)).toEqual(["opencode", "codex"]);
  });

  test("ignores stored roles in config.json", async () => {
    const whome = configHome({
      providers: ["codex"],
      roles: { verifier: { provider: "codex", model: "gpt-6.1-sol" } },
    });
    const seen: LocalResultInfo[] = [];
    const r = await run({
      whome,
      evalMode: {},
      env: { WACHIMAN_VERIFY: "1" },
      deps: { onResult: (info) => void seen.push(info) },
    });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    expect(r.built.map((entry) => entry.name)).toEqual(["opencode", "opencode"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.resolvedConfig.verifierProvider).toBeUndefined();
    expect(seen[0]!.resolvedConfig.verifierModelSource).not.toBe("home");
    expect(seen[0]!.actualProviders).toEqual({ primary: "opencode", verifier: "opencode" });
  });

  test("suppresses quota failover from a stored fallback and skips the rerun", async () => {
    const whome = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const seen: LocalResultInfo[] = [];
    const r = await run({
      whome,
      evalMode: {},
      answers: { opencode: () => QUOTA },
      deps: { onResult: (info) => void seen.push(info) },
    });
    expect(r.error).toBeUndefined();
    expect(r.built.map((entry) => entry.name)).toEqual(["opencode"]);
    expect(r.stderr).not.toContain("fallback");
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.actualProviders.primary).toBe("opencode");
    expect(seen[0]!.exitCode).toBe(0);
  });

  test("without evalMode, onResult fires once for the final fallback attempt", async () => {
    const whome = configHome({ providers: ["codex"], fallback: { provider: "codex" } });
    const seen: LocalResultInfo[] = [];
    const r = await run({
      whome,
      answers: { opencode: () => QUOTA },
      deps: { onResult: (info) => void seen.push(info) },
    });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    expect(r.built.map((entry) => entry.name)).toEqual(["opencode", "codex"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.actualProviders.primary).toBe("codex");
  });

  test("suppresses reportRun telemetry and history writes even with WACHIMAN_HISTORY=1 or --history", async () => {
    const whome = temp("wachiman-eval-telemetry-");
    recordChoice(whome, "yes");
    const originalFetch = globalThis.fetch;
    const fetched: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      fetched.push(String(input));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      for (const extra of [{ env: { WACHIMAN_HISTORY: "1" } }, { args: ["--history"] }]) {
        const r = await run({ whome, evalMode: {}, ...extra });
        expect(r.error).toBeUndefined();
        expect(r.code).toBe(0);
        expect(fetched).toEqual([]);
        expect(existsSync(join(whome, "history"))).toBe(false);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("forces the per-user distributed-repo default off so workspaces.json is not read", async () => {
    const whome = temp("wachiman-eval-workspaces-");
    writeFileSync(join(whome, "workspaces.json"), "{ this is not valid json");
    const r = await run({ whome, evalMode: {} });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain("distributed-repo");
  });

  test("applies instructionsOverride none and custom files while preserving baseSha", async () => {
    const repo = repoWithBase({ "CLAUDE.md": "BASE_INSTRUCTION_RULE\n" });
    const none = await run({ repo, evalMode: { instructionsOverride: "none" }, args: ["--format", "json"] });
    expect(none.error).toBeUndefined();
    expect(none.code).toBe(0);
    expect(none.prompts[0]).not.toContain("BASE_INSTRUCTION_RULE");
    const noneOut = JSON.parse(none.stdout);
    expect(noneOut.instructionChanges.baseSha).toBe(repo.mergeBase);

    const custom = await run({
      repo,
      evalMode: {
        instructionsOverride: {
          files: [{ path: "CLAUDE.md", content: "CUSTOM_EVAL_RULE\n", truncated: false }],
        },
      },
      args: ["--format", "json"],
    });
    expect(custom.error).toBeUndefined();
    expect(custom.code).toBe(0);
    expect(custom.prompts[0]).toContain("CUSTOM_EVAL_RULE");
    expect(custom.prompts[0]).not.toContain("BASE_INSTRUCTION_RULE");
    expect(JSON.parse(custom.stdout).instructionChanges.baseSha).toBe(repo.mergeBase);
  });

  test("applies settingsOverride instead of .wachiman.yml from the merge-base", async () => {
    const repo = repoWithBase({
      ".wachiman.yml": `model: claude-sonnet-5-5\neffort: low\npaths:\n  - match: "src/**"\n    severity: medium\n    reason: BASE_RULE_SENTINEL\n`,
    });
    const seen: LocalResultInfo[] = [];
    const settings = parseRepoSettings(
      `model: claude-opus-5-5\neffort: high\npaths:\n  - match: "src/**"\n    severity: high\n    reason: OVERRIDE_RULE_SENTINEL\n`,
    );
    const r = await run({
      repo,
      evalMode: { settingsOverride: { settings } },
      env: { WACHIMAN_PROVIDER: "claude-code" },
      args: ["--format", "json"],
      deps: { onResult: (info) => void seen.push(info) },
    });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.resolvedConfig.model).toBe("claude-opus-5-5");
    expect(seen[0]!.resolvedConfig.effort).toBe("high");
    expect(seen[0]!.resolvedConfig.modelSource).toBe("file");
    expect(r.built[0]!.model).toBe("claude-opus-5-5");
    expect(r.prompts[0]).toContain("OVERRIDE_RULE_SENTINEL");
    expect(r.prompts[0]).not.toContain("BASE_RULE_SENTINEL");
  });

  test("applies memoryOverride off, base (skipping personal memory), and a custom MemorySource", async () => {
    const baseId = memoryId("BASE_REPO_MEMORY_RULE");
    const personalId = memoryId("PERSONAL_MEMORY_RULE");
    const repo = repoWithBase({ ".wachiman/memory/index.md": memoryIndex(baseId, "BASE_REPO_MEMORY_RULE") });
    git(repo.dir, "remote", "add", "origin", "https://github.com/acme/eval-memory.git");
    const whome = temp("wachiman-eval-memory-");
    const folder = personalMemoryDir(whome, repo.dir)!;
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.md"), memoryIndex(personalId, "PERSONAL_MEMORY_RULE"));

    const control = await run({ repo, whome, args: ["--format", "json"] });
    expect(control.error).toBeUndefined();
    expect(control.code).toBe(0);
    expect(control.prompts[0]).toContain("PERSONAL_MEMORY_RULE");
    expect(JSON.parse(control.stdout).memory.personalEntries).toEqual([personalId]);

    const off = await run({ repo, whome, evalMode: { memoryOverride: "off" }, args: ["--format", "json"] });
    expect(off.error).toBeUndefined();
    expect("memory" in JSON.parse(off.stdout)).toBe(false);
    expect(off.prompts[0]).not.toContain("BASE_REPO_MEMORY_RULE");
    expect(off.prompts[0]).not.toContain("PERSONAL_MEMORY_RULE");
    expect(off.stderr).toContain("memory: off (eval)");

    const base = await run({ repo, whome, evalMode: { memoryOverride: "base" }, args: ["--format", "json"] });
    expect(base.error).toBeUndefined();
    const baseOut = JSON.parse(base.stdout);
    expect(baseOut.memory.files[0].path).toBe(".wachiman/memory/index.md");
    expect(base.prompts[0]).toContain("BASE_REPO_MEMORY_RULE");
    expect(base.prompts[0]).not.toContain("PERSONAL_MEMORY_RULE");
    expect(baseOut.memory.personalEntries).toBeUndefined();

    const source = {
      list: () => ["index.md"],
      read: (name: string) =>
        name === "index.md" ? memoryIndex(memoryId("CUSTOM_SOURCE_MEMORY_RULE"), "CUSTOM_SOURCE_MEMORY_RULE") : null,
      settings: () => undefined,
    };
    const custom = await run({ repo, whome, evalMode: { memoryOverride: source }, args: ["--format", "json"] });
    expect(custom.error).toBeUndefined();
    const customOut = JSON.parse(custom.stdout);
    expect(customOut.memory.files[0].path).toBe(".wachiman/memory/index.md");
    expect(custom.prompts[0]).toContain("CUSTOM_SOURCE_MEMORY_RULE");
    expect(custom.prompts[0]).not.toContain("BASE_REPO_MEMORY_RULE");
    expect(custom.prompts[0]).not.toContain("PERSONAL_MEMORY_RULE");
  });

  test("attributes eval usage to the real repoDir while the review runs on the fixture", async () => {
    const realRepo = branchRepo();
    git(realRepo.dir, "remote", "add", "origin", "https://github.com/acme/eval-real.git");
    const fixtureRepo = branchRepo();
    git(fixtureRepo.dir, "remote", "add", "origin", "https://github.com/acme/eval-fixture.git");
    const whome = temp("wachiman-eval-usage-");
    const r = await run({
      repo: fixtureRepo,
      whome,
      evalMode: {},
      context: { command: "eval", repoDir: realRepo.dir },
      args: ["--format", "json"],
    });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    const db = new Database(join(whome, "usage.sqlite"), { readonly: true });
    try {
      const rows = db
        .query("select r.command as command, p.root as root, p.repo_key as repo_key from runs r join projects p on p.id = r.project_id")
        .all() as { command: string; root: string; repo_key: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]!.command).toBe("eval");
      expect(rows[0]!.repo_key).toBe(repositoryKey(realRepo.dir).key);
      expect(rows[0]!.repo_key).not.toBe(repositoryKey(fixtureRepo.dir).key);
    } finally {
      db.close();
    }
  });

  test("records eval command without context and propagates resolved refs with settingsOverride", async () => {
    const repo = branchRepo();
    const whome = temp("wachiman-eval-refs-");
    const settings = parseRepoSettings("effort: low\n");
    const r = await run({
      repo,
      whome,
      evalMode: { settingsOverride: { settings } },
      args: ["--commit", repo.head, "--format", "json"],
    });
    expect(r.error).toBeUndefined();
    expect(r.code).toBe(0);
    const db = new Database(join(whome, "usage.sqlite"), { readonly: true });
    try {
      const row = db.query("select command, target_kind as targetKind, commits from runs").get() as {
        command: string;
        targetKind: string;
        commits: number;
      };
      expect(row).toEqual({ command: "eval", targetKind: "commit", commits: 1 });
    } finally {
      db.close();
    }
  });
});
