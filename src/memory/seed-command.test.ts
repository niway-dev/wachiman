import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import type { GhFn } from "../engine";
import { spawnGit, type GitRunner } from "../evidence";
import { repositoryKey } from "../history/store";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "../providers/types";
import { commit, emptyRepo, git, removeDirSync, removeTempRepos } from "../../test/support/temp-repo";
import { newCandidate, renderEntry } from "./candidates";
import { runMemory } from "./command";
import { githubSlug, parseSeedArgs, runSeedCommand, type SeedCommandDeps } from "./seed-command";
import { readSeedDrafts } from "./seed";
import { explicitConfig } from "../test-config";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const d of temps) removeDirSync(d);
});

const ADR = "docs/adr/0001-named-exports.md";
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"];
const draftOf = (i: number, evidence: unknown[] = [{ kind: "file", path: ADR }]) => ({
  kind: "convention",
  scope: i === 0 ? "src/**" : `src/${WORDS[i]}/**`,
  rule: `Route ${WORDS[i]}Client calls through ${WORDS[i]}Gate so ${WORDS[i]}Store sees one writer per ${WORDS[i]}Queue.`,
  why: `The ${WORDS[i]} layer ships alone.`,
  evidence,
});

class Fake implements ProviderAdapter {
  readonly name = "fake";
  requests: ProviderRequest[] = [];
  material: Record<string, string>[] = [];
  constructor(private reply: () => Partial<ProviderResult>) {}
  preflight() {}
  modelLabel() {
    return "Fake";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const m: Record<string, string> = {};
    for (const n of ["seed-files.md", "seed-threads.md"]) m[n] = readFileSync(join(request.addDirs[0], n), "utf8");
    this.material.push(m);
    return {
      costUsd: 0,
      turns: 1,
      durationMs: 1,
      terminalReason: "success",
      isError: false,
      raw: {},
      ...this.reply(),
    };
  }
}

const threadsReply = (nodes: unknown[]) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes,
          },
        },
      },
    },
  });
const human = (login: string, body = "We keep this out of the handler.") => ({
  databaseId: 1,
  author: { login, __typename: "User" },
  authorAssociation: "MEMBER",
  body,
});

function setup(
  reply: () => Partial<ProviderResult>,
  files: Record<string, string> = {},
  operator = "ana",
  origin = "https://github.com/acme/widgets.git",
) {
  const dir = emptyRepo();
  const sha = commit(
    dir,
    {
      "src/a.ts": "export const a = 1;\n",
      [ADR]: "# Use named exports\n",
      ...files,
    },
    "seed",
  );
  git(dir, "remote", "add", "origin", origin);
  const home = mkdtempSync(join(tmpdir(), "wachiman-seed-cmd-"));
  temps.push(home);
  const provider = new Fake(reply);
  const ghCalls: string[][] = [];
  const prs = [
    { number: 12, mergedAt: "2020-01-01T00:00:00Z" },
    { number: 99, mergedAt: "2999-01-01T00:00:00Z" },
  ];
  const gh: GhFn = (args) => {
    ghCalls.push(args);
    if (args[0] === "repo") return "acme/widgets\n";
    if (args[0] === "api" && args[1]?.includes("/commits/")) return `${args[1].split("/commits/")[1]}\n`;
    if (args[0] === "pr") return JSON.stringify(prs);
    return threadsReply([
      {
        isResolved: false,
        isOutdated: true,
        path: "src/a.ts",
        line: 1,
        comments: { nodes: [human("ana")] },
      },
    ]);
  };
  const deps: SeedCommandDeps = {
    git: spawnGit,
    gh,
    operator: () => operator,
    session: () => ({ provider, config: explicitConfig({}, () => {}) }),
    now: () => new Date("2026-12-05T10:00:00Z"),
  };
  const run = async (...argv: string[]) => {
    let stdout = "";
    let stderr = "";
    let code: number;
    try {
      code = await runSeedCommand(
        argv,
        dir,
        { WACHIMAN_HOME: home },
        {
          stdout: (t) => (stdout += t),
          stderr: (l) => (stderr += `${l}\n`),
          engineVersion: "0.0.0-test",
        },
        deps,
      );
    } catch (error) {
      code = error instanceof UsageError ? 2 : 1;
      stderr += (error as Error).message;
    }
    return { code, stdout, stderr };
  };
  const personal = join(home, "memory", "github.com", "acme", "widgets");
  return {
    dir,
    sha,
    home,
    deps,
    run,
    provider,
    ghCalls,
    personal,
    key: repositoryKey(dir).key,
  };
}

describe("argument parsing", () => {
  test("reads the flags and refuses the rest", () => {
    expect(parseSeedArgs([])).toMatchObject({
      limitPrs: 100,
      force: false,
      format: "terminal",
    });
    expect(parseSeedArgs(["--at", "abc", "--limit-prs", "7", "--force", "--format", "json", "--output", "o.json"])).toMatchObject({
      at: "abc",
      limitPrs: 7,
      force: true,
      format: "json",
      output: "o.json",
    });
    expect(parseSeedArgs(["--at=abc", "--limit-prs=7", "--format=json", "--output=o.json"])).toMatchObject({
      at: "abc",
      limitPrs: 7,
      format: "json",
      output: "o.json",
    });
    for (const bad of [
      ["--force=1"],
      ["--limit-prs="],
      ["--limit-prs", "0"],
      ["--limit-prs", "x"],
      ["--format", "xml"],
      ["--at"],
      ["--nope"],
      ["word"],
    ])
      expect(() => parseSeedArgs(bad)).toThrow(UsageError);
  });
});

describe("memory seed with no memory (AC6)", () => {
  test("stores at most 10 drafts, each with evidence in the commit or the window, shows them in full, and leaves personal memory alone", async () => {
    const s = setup(() => ({
      structuredOutput: {
        drafts: [
          ...Array.from({ length: 12 }, (_, i) =>
            draftOf(i, i % 2 === 0 ? [{ kind: "file", path: ADR }] : [{ kind: "operator-instruction", pr: 12 }]),
          ),
        ],
      },
    }));
    const r = await s.run();
    expect(r.stderr).not.toContain("failed");
    expect(r.code).toBe(0);
    const drafts = readSeedDrafts(s.home, s.key);
    expect(drafts).toHaveLength(10);
    for (const d of drafts) {
      expect(r.stdout).toContain(d.id);
      expect(r.stdout).toContain(d.rule);
      for (const e of d.evidence) {
        if (e.seed === "file") expect(e.file).toBe(ADR);
        else expect(e.pr).toBe(12);
      }
    }
    expect(r.stdout).toContain("wachiman memory seed --accept <id>");
    expect(r.stdout).toContain("2 more valid drafts were not stored: the limit is 10.");
    expect(existsSync(s.personal)).toBe(false);
    let errs = "";
    const accepted = runMemory(
      ["seed", "--accept", drafts[0].id],
      s.dir,
      { stdout: () => {}, stderr: (l) => (errs += l) },
      { env: { WACHIMAN_HOME: s.home } },
    );
    expect(errs).toBe("");
    expect(accepted).toBe(0);
    expect(readFileSync(join(s.personal, "index.md"), "utf8")).toContain(drafts[0].id);
  });

  test("a rejected draft is shown with its reasons next to the valid ones", async () => {
    const s = setup(() => ({
      structuredOutput: {
        drafts: [
          draftOf(0),
          {
            ...draftOf(1),
            rule: "See #123 for the reason.",
            evidence: [{ kind: "file", path: "missing.md" }],
          },
        ],
      },
    }));
    const r = await s.run();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("1 rejected");
    expect(r.stdout).toContain("missing.md does not exist at the base commit");
    expect(r.stdout).toContain("pull request reference");
  });

  test("an operator-instruction stands when the operator commented, and is downgraded to an instruction (then needs two pull requests) when someone else did", async () => {
    const reply = () => ({
      structuredOutput: {
        drafts: [draftOf(0, [{ kind: "operator-instruction", pr: 12 }])],
      },
    });
    const mine = setup(reply, {}, "ana");
    expect((await mine.run()).code).toBe(0);
    expect(readSeedDrafts(mine.home, mine.key)[0].evidence[0].seed).toBe("operator-instruction");
    const other = setup(reply, {}, "someone-else");
    const r = await other.run();
    expect(r.stdout).toContain("1 rejected");
    expect(r.stdout).toContain("needs evidence from 2 different pull requests");
    expect(readSeedDrafts(other.home, other.key)).toEqual([]);
  });

  test("a failed --output write still shows the stored drafts and says so", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [draftOf(0)] } }));
    const r = await s.run("--output", join(s.home, "missing-dir", "out.txt"));
    expect(r.code).toBe(1);
    const stored = readSeedDrafts(s.home, s.key);
    expect(stored).toHaveLength(1);
    expect(r.stdout).toContain(stored[0].id);
    expect(r.stderr).toContain("could not write");
    expect(r.stderr).toContain("stored and shown above");
  });

  test("--format json emits the stable object and --output writes it to a file", async () => {
    const s = setup(() => ({
      structuredOutput: {
        drafts: [draftOf(0), { ...draftOf(1), rule: "x".repeat(300) }],
      },
    }));
    const out = join(s.home, "drafts.json");
    const r = await s.run("--format", "json", "--output", out);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("alpha");
    const body = JSON.parse(readFileSync(out, "utf8"));
    expect(body.format).toBe("wachiman.memory-seed/1");
    expect(body.drafts).toHaveLength(1);
    expect(body.drafts[0].id).toBe(readSeedDrafts(s.home, s.key)[0].id);
    expect(body.rejected).toHaveLength(1);
    expect(body.rejected[0].reasons.join(" ")).toContain("240");
    expect(body.gated).toBeUndefined();
    const direct = await s.run("--format", "json");
    expect(JSON.parse(direct.stdout).drafts).toHaveLength(1);
  });

  test("with 5 or more entries loaded it calls neither gh nor the model, in json too; --force drafts anyway", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [draftOf(0)] } }), {
      ".wachiman/memory/index.md": `# Memory\n\n${FIVE.map(entry).join("\n")}`,
    });
    const r = await s.run("--format", "json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).gated.message).toContain("5 entries");
    expect(s.ghCalls).toEqual([]);
    expect(s.provider.requests).toEqual([]);
    expect((await s.run("--force")).code).toBe(0);
    expect(s.provider.requests).toHaveLength(1);
  });

  test("a failed model call exits 1, says why and stores nothing", async () => {
    const s = setup(() => ({ isError: true, terminalReason: "budget" }));
    const r = await s.run();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("budget");
    expect(readSeedDrafts(s.home, s.key)).toEqual([]);
    expect(existsSync(s.personal)).toBe(false);
  });
});

const entry = (n: string) =>
  renderEntry(
    newCandidate(
      {
        kind: "convention",
        scope: "src/**",
        rule: `Rule ${n} about something distinct ${n}${n}.`,
        why: "Because.",
      },
      { date: "2026-11-18", source: "instruction", agent: false, pr: 1 },
      "2026-11-18",
    ),
  );
const FIVE = ["one", "two", "three", "four", "five"];

describe("drafts an earlier run left", () => {
  test("a run with valid drafts says it replaced the earlier unaccepted ones; a run with none keeps them and says when they were made", async () => {
    let drafts: unknown[] = [draftOf(0)];
    const s = setup(() => ({ structuredOutput: { drafts } }));
    const first = await s.run();
    expect(first.stdout).not.toContain("replace");
    expect(first.stdout).not.toContain("still stored");

    drafts = [draftOf(1)];
    const second = await s.run();
    expect(second.stdout).toMatch(/These drafts replace the 1 unaccepted draft that the run of \d{4}-\d{2}-\d{2} left\./);
    const stored = readSeedDrafts(s.home, s.key).map((d) => d.id);
    expect(stored).toHaveLength(1);

    drafts = [];
    const third = await s.run();
    expect(third.stdout).toMatch(/The 1 unaccepted draft made on \d{4}-\d{2}-\d{2} is still stored: this run had no valid draft/);
    expect(readSeedDrafts(s.home, s.key).map((d) => d.id)).toEqual(stored);
    const json = JSON.parse((await s.run("--format", "json")).stdout);
    expect(json.earlierDrafts).toMatchObject({ count: 1, outcome: "kept" });
  });
});

describe("the usage log and an interrupt", () => {
  const usageDb = (home: string) => new Database(join(home, "usage.sqlite"), { readonly: true });

  test("the drafting call is recorded as one seed run with its on-demand call", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }));
    const r = await s.run();
    expect(r.code).toBe(0);
    const db = usageDb(s.home);
    try {
      expect(db.query("SELECT command, state, target_kind FROM runs").all()).toEqual([
        { command: "seed", state: "complete", target_kind: "commit" },
      ]);
      expect(db.query("SELECT operation, label, state FROM calls").all()).toEqual([
        { operation: "on-demand", label: "memory seed", state: "complete" },
      ]);
    } finally {
      db.close();
    }
  });

  test("a gated run opens no usage log", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }), {
      ".wachiman/memory/index.md": `# Memory\n\n${FIVE.map(entry).join("\n")}`,
    });
    const r = await s.run();
    expect(r.code).toBe(0);
    expect(existsSync(join(s.home, "usage.sqlite"))).toBe(false);
  });

  test("an interrupt exits 130, stores nothing, leaves a failed interrupted run and removes the temporary directories", async () => {
    const dirs: string[] = [];
    const s = setup(() => ({}));
    const provider: ProviderAdapter = {
      name: "fake",
      preflight() {},
      modelLabel: () => "Fake",
      leaksSecret: () => false,
      async run(request) {
        dirs.push(request.addDirs[0], request.cwd);
        process.emit("SIGINT");
        throw new Error("the review was interrupted");
      },
    } as ProviderAdapter;
    let stderr = "";
    const code = await runSeedCommand(
      [],
      s.dir,
      { WACHIMAN_HOME: s.home },
      {
        stdout: () => {},
        stderr: (l) => (stderr += `${l}\n`),
        engineVersion: "0.0.0-test",
      },
      {
        git: spawnGit,
        gh: (args) => (args[0] === "pr" ? "[]" : "acme/widgets\n"),
        operator: () => "ana",
        session: () => ({ provider, config: explicitConfig({}, () => {}) }),
        now: () => new Date("2026-12-05T10:00:00Z"),
      },
    );
    expect(code).toBe(130);
    expect(stderr).toContain("Interrupted");
    expect(dirs).toHaveLength(2);
    for (const d of dirs) expect(existsSync(d)).toBe(false);
    expect(readSeedDrafts(s.home, s.key)).toEqual([]);
    const db = usageDb(s.home);
    try {
      expect(db.query("SELECT state, stop FROM runs").all()).toEqual([{ state: "failed", stop: "interrupted" }]);
    } finally {
      db.close();
    }
  });
});

describe("the repository on GitHub", () => {
  test("an SSH host alias is resolved with gh repo view, and the pull requests are read from that repository", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [draftOf(0)] } }), {}, "ana", "git@work-alias:acme/widgets.git");
    const r = await s.run();
    expect(r.code).toBe(0);
    const view = s.ghCalls.find((c) => c[0] === "repo")!;
    expect(view.slice(0, 3)).toEqual(["repo", "view", "acme/widgets"]);
    const list = s.ghCalls.find((c) => c[0] === "pr")!;
    expect(list[list.indexOf("--repo") + 1]).toBe("acme/widgets");
  });

  test("a literal github.com remote needs no gh repo view", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }));
    await s.run();
    expect(s.ghCalls.some((c) => c[0] === "repo")).toBe(false);
  });

  test("a host alias that gh answers with a different repository is refused, and a different case of the same name is accepted", async () => {
    const answers = ["Acme/Widgets\n", "other/thing\n"];
    const results: unknown[] = [];
    for (const answer of answers) {
      const s = setup(() => ({ structuredOutput: { drafts: [] } }), {}, "ana", "git@work-alias:acme/widgets.git");
      const gh: GhFn = (args) =>
        args[0] === "repo" ? answer : args[1]?.includes("/commits/") ? (args[1].split("/commits/")[1] ?? "") : "[]";
      results.push(
        await runSeedCommand(
          [],
          s.dir,
          { WACHIMAN_HOME: s.home },
          { stdout: () => {}, stderr: () => {}, engineVersion: "0.0.0-test" },
          {
            git: spawnGit,
            gh,
            operator: () => undefined,
            session: () => ({ provider: s.provider, config: explicitConfig({}, () => {}) }),
          },
        ).catch((e: Error) => e),
      );
      if (answer.startsWith("other")) expect(s.provider.requests).toEqual([]);
    }
    expect(results[0]).toBe(0);
    expect(results[1]).toBeInstanceOf(UsageError);
    expect((results[1] as Error).message).toContain("other/thing");
  });

  test("a host alias whose same-named repository on gh's default host lacks the clone's first commit is refused before any read", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }), {}, "ana", "git@work-alias:acme/widgets.git");
    const calls: string[][] = [];
    const gh: GhFn = (args) => {
      calls.push(args);
      if (args[0] === "repo") return "acme/widgets\n";
      if (args[0] === "api" && args[1]?.includes("/commits/")) throw new Error("HTTP 422: No commit found");
      return "[]";
    };
    const code = await runSeedCommand(
      [],
      s.dir,
      { WACHIMAN_HOME: s.home },
      { stdout: () => {}, stderr: () => {}, engineVersion: "0.0.0-test" },
      {
        git: spawnGit,
        gh,
        operator: () => undefined,
        session: () => ({ provider: s.provider, config: explicitConfig({}, () => {}) }),
      },
    ).catch((e: Error) => e);
    expect(code).toBeInstanceOf(UsageError);
    expect((code as Error).message).toContain("first commit");
    expect(calls.some((c) => c[0] === "pr")).toBe(false);
    expect(s.provider.requests).toEqual([]);
  });

  test("a host gh cannot confirm is a usage error that names the host", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }), {}, "ana", "git@work-alias:acme/widgets.git");
    const failing: GhFn = (args) => {
      if (args[0] === "repo") throw new Error("not found");
      return "[]";
    };
    const code = await runSeedCommand(
      [],
      s.dir,
      { WACHIMAN_HOME: s.home },
      { stdout: () => {}, stderr: () => {}, engineVersion: "0.0.0-test" },
      {
        git: spawnGit,
        gh: failing,
        operator: () => undefined,
        session: () => ({
          provider: s.provider,
          config: explicitConfig({}, () => {}),
        }),
      },
    ).catch((e: Error) => e);
    expect(code).toBeInstanceOf(UsageError);
    expect((code as Error).message).toContain("work-alias");
    expect(s.provider.requests).toEqual([]);
  });
});

describe("memory seed --at (AC9)", () => {
  test("reads the files of that commit and only pull requests merged before its date", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }));
    commit(s.dir, { "docs/adr/0002-later.md": "# Added after the base commit\n" }, "later");
    const at = await s.run("--at", s.sha, "--limit-prs", "30");
    expect(at.code).toBe(0);
    const list = s.ghCalls.find((c) => c[0] === "pr")!;
    const date = spawnGit(["show", "-s", "--format=%cI", s.sha], {
      cwd: s.dir,
      timeoutMs: 10000,
    }).stdout.trim();
    expect(list[list.indexOf("--search") + 1]).toBe(`merged:<${new Date(date).toISOString().replace(/\.\d{3}Z$/, "Z")}`);
    expect(list[list.indexOf("--limit") + 1]).toBe("30");
    expect(s.ghCalls.some((c) => c.includes("pr=99"))).toBe(false);
    expect(s.provider.material[0]["seed-files.md"]).toContain(ADR);
    expect(s.provider.material[0]["seed-files.md"]).not.toContain("0002-later");
    await s.run();
    expect(s.provider.material[1]["seed-files.md"]).toContain("0002-later");
  });
});

describe("memory seed in GitHub Actions", () => {
  test("opens the provider from the job's credentials, with no signed-in claude and no accounts file, and reads the operator from WACHIMAN_OPERATOR", async () => {
    const s = setup(() => ({
      structuredOutput: {
        drafts: [draftOf(0, [{ kind: "operator-instruction", pr: 12 }])],
      },
    }));
    const opened: { name: string; model: string }[] = [];
    const ghCalls: string[][] = [];
    let stdout = "";
    const code = await runSeedCommand(
      ["--force", "--format", "json", "--output", join(s.home, "drafts.json")],
      s.dir,
      {
        WACHIMAN_HOME: s.home,
        GITHUB_ACTIONS: "true",
        ANTHROPIC_API_KEY: "sk-test",
        WACHIMAN_OPERATOR: "Ana",
      },
      {
        stdout: (t) => (stdout += t),
        stderr: () => {},
        engineVersion: "0.0.0-test",
      },
      {
        git: spawnGit,
        gh: (args) => {
          ghCalls.push(args);
          return s.deps.gh!(args);
        },
        now: s.deps.now,
        local: {
          getProvider: ((name: string, options: { model: string }) => {
            opened.push({ name, model: options.model });
            return s.provider;
          }) as never,
        },
      },
    );
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0].name).toBe("claude-code");
    expect(existsSync(join(s.home, "usage.sqlite"))).toBe(false);
    expect(ghCalls.some((c) => c[0] === "api" && c[1] === "user")).toBe(false);
    const out = JSON.parse(readFileSync(join(s.home, "drafts.json"), "utf8"));
    expect(out.format).toBe("wachiman.memory-seed/1");
    expect(out.drafts[0].evidence[0].seed).toBe("operator-instruction");
  });
});

describe("memory seed --write-remote", () => {
  test("takes a file, and refuses the options that only the drafting step understands", () => {
    expect(parseSeedArgs(["--write-remote", "drafts.json"])).toMatchObject({
      writeRemote: "drafts.json",
    });
    expect(parseSeedArgs(["--write-remote=drafts.json"])).toMatchObject({
      writeRemote: "drafts.json",
    });
    for (const bad of [
      ["--write-remote"],
      ["--write-remote", "d.json", "--force"],
      ["--write-remote", "d.json", "--at", "abc"],
      ["--write-remote", "d.json", "--format", "json"],
      ["--write-remote", "d.json", "--output", "o.json"],
      ["--write-remote", "d.json", "--limit-prs", "5"],
      ["--write-remote", "d.json", "--profile", "work"],
    ])
      expect(() => parseSeedArgs(bad)).toThrow(UsageError);
  });

  test("with no valid draft it exits 0, says so, and opens no provider and makes no model call", async () => {
    const s = setup(() => ({ structuredOutput: { drafts: [] } }));
    const file = join(s.home, "drafts.json");
    writeFileSync(
      file,
      JSON.stringify({
        format: "wachiman.memory-seed/1",
        base: { sha: s.sha },
        drafts: [],
      }),
    );
    const r = await s.run("--write-remote", file);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("no valid draft");
    expect(s.provider.requests).toEqual([]);
  });

  test("githubSlug passes the injected git runner to repositoryKey", () => {
    const dir = emptyRepo();
    const calls: string[][] = [];
    const fakeGit: GitRunner = (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return { status: 0, stdout: `${dir}/.git\n`, stderr: "" };
      if (args[0] === "remote") return { status: 0, stdout: "https://github.com/acme/widgets.git\n", stderr: "" };
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(githubSlug("/no-such-checkout", () => "acme/widgets\n", fakeGit)).toBe("acme/widgets");
    expect(calls.map((a) => a[0])).toEqual(["rev-parse", "remote"]);
  });

  test("runSeedCommand passes the injected git runner to repositoryKey", async () => {
    const dir = tmpdir();
    const calls: string[][] = [];
    const spyGit: GitRunner = (args, opts) => {
      calls.push(args);
      return spawnGit(args, opts);
    };
    await expect(
      runSeedCommand(
        ["--write-remote", join(tmpdir(), "unused.json")],
        dir,
        { WACHIMAN_HOME: join(tmpdir(), "unused-home") },
        { stdout: () => {}, stderr: () => {}, engineVersion: "0.0.0-test" },
        { git: spyGit },
      ),
    ).rejects.toThrow(UsageError);
    expect(calls.some((a) => a[0] === "rev-parse" && a[1] === "--git-common-dir")).toBe(true);
  });
});
