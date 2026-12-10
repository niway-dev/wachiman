/**
 * `memory seed --write-remote` (spec https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-12-05-memory-seed-design.md, decision 10; AC12, AC13):
 * temporary repositories whose `origin` is a local bare repository, a fake for the pull-request calls and a fake `gh`.
 * Nothing here touches a real remote, and no test passes a provider: the writing step makes no model call.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGit } from "../evidence";
import type { GhFn } from "../engine";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { newCandidate, withEvidence, type Candidate } from "./candidates";
import type { PullRequest, PullRequests } from "./propose";
import { resolveSeedCommit } from "./seed-collect";
import { writeRemote } from "./seed-remote";
import { SEED_FORMAT } from "./seed";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};

const ADR = "docs/adr/0001-named-exports.md";
const DATE = "2026-12-05";

function fakePulls(initial: PullRequest[] = []) {
  const prs = [...initial];
  const created: { head: string; base: string; title: string; body: string }[] = [];
  const pulls: PullRequests = {
    list: (head) => (head === "wachiman/memory" ? prs.map((p) => ({ ...p })) : []),
    createDraft: (input) => {
      created.push(input);
      prs.push({
        number: prs.length + 1,
        state: "OPEN",
        url: `https://example.test/pr/${prs.length + 1}`,
      });
      return `https://example.test/pr/${prs.length}`;
    },
  };
  return { pulls, prs, created };
}

const threadsReply = (outdated: boolean) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                isResolved: false,
                isOutdated: outdated,
                path: "src/a.ts",
                line: 1,
                comments: {
                  nodes: [
                    {
                      databaseId: 1,
                      author: { login: "ana", __typename: "User" },
                      authorAssociation: "MEMBER",
                      body: "Keep this out of the handler.",
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });

/** A repository with a committed ADR, a bare origin, and a gh fake that knows merged pull requests 12 (a fixed thread) and 13 (an open thread). */
function setup() {
  const bare = temp("wachiman-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const dir = emptyRepo("wachiman-remote-");
  const sha = commit(
    dir,
    {
      "src/a.ts": "export const a = 1;\n",
      "src/bravo/b.ts": "export const b = 1;\n",
      [ADR]: "# Use named exports\n",
    },
    "seed",
  );
  git(dir, "config", "user.name", "wachiman-test");
  git(dir, "config", "user.email", "wachiman-test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-q", "origin", "main");
  const home = temp("wachiman-home-");
  const ghCalls: string[][] = [];
  const gh: GhFn = (args) => {
    ghCalls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      const n = Number(args[2]);
      if (n === 12 || n === 13) return JSON.stringify({ number: n, mergedAt: "2020-01-01T00:00:00Z" });
      if (n === 99) return JSON.stringify({ number: n, mergedAt: "2999-01-01T00:00:00Z" });
      throw new Error("not found");
    }
    const pr = args.find((a) => a.startsWith("pr="));
    return threadsReply(pr === "pr=12");
  };
  const file = join(home, "drafts.json");
  const out: string[] = [];
  const err: string[] = [];
  const run = (fake = fakePulls(), operator: string | undefined = "ana") =>
    writeRemote(
      {
        file,
        repoDir: dir,
        repo: "acme/widgets",
        home,
        minEvidence: 2,
        date: DATE,
        operator,
      },
      { git: spawnGit, gh, propose: { pulls: fake.pulls } },
      { stdout: (t) => out.push(t), stderr: (l) => err.push(l) },
    );
  /** The drafts file the drafting job uploads. `mutate` tampers with it as an attacker who can change the artifact could. */
  const writeDrafts = (
    rules: {
      rule: string;
      scope?: string;
      evidence: { kind: string; path?: string; pr?: number }[];
    }[],
    mutate?: (d: { base: unknown; drafts: Candidate[] }) => void,
  ) => {
    const base = resolveSeedCommit(dir, sha, spawnGit);
    const drafts = rules.map((r) => {
      const ev = r.evidence.map((e) => ({
        date: DATE,
        source: "seed" as const,
        agent: false,
        seed: e.kind as never,
        ...(e.path ? { file: e.path } : { pr: e.pr }),
      }));
      return withEvidence(
        newCandidate(
          {
            kind: "convention",
            scope: r.scope ?? "src/**",
            rule: r.rule,
            why: "The layer ships alone.",
          },
          ev[0],
          DATE,
        ),
        ev.slice(1),
      );
    });
    const json = { format: SEED_FORMAT, base, drafts };
    mutate?.(json);
    writeFileSync(file, JSON.stringify(json));
    return { sha, base };
  };
  return { dir, bare, sha, home, run, writeDrafts, ghCalls, out, err };
}

const remoteLog = (bare: string) => git(bare, "log", "--format=%s", "refs/heads/wachiman/memory").trim().split("\n");

describe("memory seed --write-remote (AC12)", () => {
  test("two valid drafts make one draft pull request with two commits, and its body says seed drafts awaiting review with each evidence line", () => {
    const s = setup();
    s.writeDrafts([
      {
        rule: "Route alphaClient calls through alphaGate so alphaStore sees one writer per alphaQueue.",
        evidence: [{ kind: "file", path: ADR }],
      },
      {
        rule: "Name the bravoStore export so bravoClient imports stay greppable across bravoQueue moves.",
        scope: "src/bravo/**",
        evidence: [
          { kind: "fixed", pr: 12 },
          { kind: "file", path: "src/a.ts" },
        ],
      },
    ]);
    const fake = fakePulls();
    expect(s.run(fake)).toBe(0);
    expect(s.err.join("\n")).toBe("");
    const subjects = remoteLog(s.bare);
    expect(subjects).toHaveLength(3);
    expect(subjects.slice(0, 2).every((l) => l.startsWith("chore(wachiman): memory "))).toBe(true);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0].head).toBe("wachiman/memory");
    const body = fake.created[0].body;
    expect(body).toContain("seed drafts awaiting review");
    expect(body).toContain(`${DATE} seed from a file, file ${ADR}`);
    expect(body).toContain(`${DATE} seed from a fixed finding, pull request 12`);
    expect(git(s.bare, "show", "refs/heads/wachiman/memory:.wachiman/memory/index.md")).toContain("alphaGate");
  });

  test("an existing memory branch and open pull request get the commits added, and no second pull request is opened", () => {
    const s = setup();
    s.writeDrafts([
      {
        rule: "Route alphaClient calls through alphaGate so alphaStore sees one writer per alphaQueue.",
        evidence: [{ kind: "file", path: ADR }],
      },
    ]);
    const fake = fakePulls();
    expect(s.run(fake)).toBe(0);
    s.writeDrafts([
      {
        rule: "Name the bravoStore export so bravoClient imports stay greppable across bravoQueue moves.",
        scope: "src/bravo/**",
        evidence: [{ kind: "file", path: "src/a.ts" }],
      },
    ]);
    expect(s.run(fake)).toBe(0);
    expect(fake.created).toHaveLength(1);
    expect(remoteLog(s.bare)).toHaveLength(3);
    const index = git(s.bare, "show", "refs/heads/wachiman/memory:.wachiman/memory/index.md");
    expect(index).toContain("alphaGate");
    expect(index).toContain("bravoStore");
  });

  test("a draft pull request that cannot be opened exits 1, keeps the entry on the branch and names the repository setting", () => {
    const s = setup();
    s.writeDrafts([
      {
        rule: "Route alphaClient calls through alphaGate so alphaStore sees one writer per alphaQueue.",
        evidence: [{ kind: "file", path: ADR }],
      },
    ]);
    const fake = fakePulls();
    fake.pulls.createDraft = () => {
      throw new Error("GitHub Actions is not permitted to create or approve pull requests");
    };
    expect(s.run(fake)).toBe(1);
    expect(remoteLog(s.bare)).toHaveLength(2);
    expect(s.err.join("\n")).toContain("Allow GitHub Actions to create and approve pull requests");
  });

  test("re-reads a cited pull request with one `gh pr view` and one `gh api graphql` threads read, and nothing else", () => {
    const s = setup();
    s.writeDrafts([
      {
        rule: "Name the bravoStore export so bravoClient imports stay greppable across bravoQueue moves.",
        evidence: [
          { kind: "fixed", pr: 12 },
          { kind: "file", path: ADR },
        ],
      },
    ]);
    expect(s.run()).toBe(0);
    expect(s.ghCalls.map((c) => c.slice(0, 2).join(" "))).toEqual(["pr view", "api graphql"]);
    expect(s.ghCalls[0]?.[2]).toBe("12");
    expect(s.ghCalls[1]).toContain("pr=12");
  });
});

describe("memory seed --write-remote with nothing valid (AC13)", () => {
  test("an empty list opens no pull request, writes no branch, says so and exits 0", () => {
    const s = setup();
    s.writeDrafts([]);
    const fake = fakePulls();
    expect(s.run(fake)).toBe(0);
    expect(fake.created).toEqual([]);
    expect(git(s.bare, "branch", "--list", "wachiman/memory").trim()).toBe("");
    expect(s.out.join("")).toContain("no valid draft");
  });
});

describe("memory seed --write-remote re-checks the drafts file", () => {
  const rule = "Route alphaClient calls through alphaGate so alphaStore sees one writer per alphaQueue.";

  test("a draft whose text breaks hygiene is dropped with the reason, and a clean one beside it is still written", () => {
    const s = setup();
    s.writeDrafts(
      [
        { rule, evidence: [{ kind: "file", path: ADR }] },
        {
          rule: "Name the bravoStore export so bravoClient imports stay greppable across bravoQueue moves.",
          scope: "src/bravo/**",
          evidence: [{ kind: "file", path: "src/a.ts" }],
        },
      ],
      (j) => (j.drafts[0].rule = "See #123 for the reason this exists."),
    );
    const fake = fakePulls();
    expect(s.run(fake)).toBe(0);
    const text = s.out.join("");
    expect(text).toContain("dropped");
    expect(text).toContain("pull request reference");
    expect(remoteLog(s.bare)).toHaveLength(2);
    expect(fake.created[0].body).not.toContain("alphaGate");
  });

  test("a fixed claim on a pull request with no outdated kept thread is dropped", () => {
    const s = setup();
    s.writeDrafts([
      {
        rule,
        evidence: [
          { kind: "fixed", pr: 13 },
          { kind: "fixed", pr: 12 },
        ],
      },
    ]);
    const fake = fakePulls();
    expect(s.run(fake)).toBe(0);
    expect(s.out.join("")).toContain("pull request 13 has no fixed review thread");
    expect(fake.created).toEqual([]);
  });

  test("a file that is not at the base commit, and a pull request merged after it, are dropped", () => {
    const s = setup();
    s.writeDrafts([
      { rule, evidence: [{ kind: "file", path: "docs/missing.md" }] },
      {
        rule: "Name the bravoStore export so bravoClient imports stay greppable across bravoQueue moves.",
        scope: "src/bravo/**",
        evidence: [
          { kind: "rejected", pr: 99 },
          { kind: "rejected", pr: 12 },
        ],
      },
    ]);
    expect(s.run()).toBe(0);
    const text = s.out.join("");
    expect(text).toContain("docs/missing.md does not exist at the base commit");
    expect(text).toContain("pull request 99 is not a merged pull request");
  });

  test("a pull request gh cannot read is named on stderr, and its evidence is dropped", () => {
    const s = setup();
    s.writeDrafts([
      {
        rule,
        evidence: [
          { kind: "rejected", pr: 77 },
          { kind: "rejected", pr: 12 },
        ],
      },
    ]);
    expect(s.run()).toBe(0);
    expect(s.err.join("\n")).toContain("pull request 77 could not be read (not found)");
  });

  test("an operator-instruction claim whose thread the operator did not write counts as a plain instruction, which one pull request cannot carry", () => {
    const s = setup();
    s.writeDrafts([{ rule, evidence: [{ kind: "operator-instruction", pr: 12 }] }]);
    const fake = fakePulls();
    expect(s.run(fake, "someone-else")).toBe(0);
    expect(fake.created).toEqual([]);
    // Control: the same draft, with the operator who wrote the thread, carries as an operator instruction and is written.
    const control = fakePulls();
    expect(s.run(control, "ana")).toBe(0);
    expect(control.created).toHaveLength(1);
  });

  test("a file that is not this tool's drafts, or a base that is not a commit, is refused without writing", () => {
    const s = setup();
    writeFileSync(join(s.home, "drafts.json"), JSON.stringify({ format: "other", drafts: [] }));
    expect(s.run()).toBe(1);
    s.writeDrafts(
      [
        {
          rule: "Route alphaClient calls through alphaGate so alphaStore sees one writer per alphaQueue.",
          evidence: [{ kind: "file", path: ADR }],
        },
      ],
      (j) => (j.base = { sha: "--upload-pack=x", date: "x" }),
    );
    expect(s.run()).toBe(1);
    expect(git(s.bare, "branch", "--list", "wachiman/memory").trim()).toBe("");
    expect(readFileSync(join(s.home, "drafts.json"), "utf8")).toContain("upload-pack");
  });
});
