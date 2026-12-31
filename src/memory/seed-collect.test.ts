/**
 * What `memory seed` reads (spec AC9, AC10): files at one commit through git, merged pull requests
 * before that commit's date through `gh`, and the thread filter. Fakes only: no network.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { UsageError } from "../config";
import { GhTimeoutError, type GhFn } from "../engine";
import { spawnGit } from "../evidence";
import { commit, emptyRepo, git, removeTempRepos, write } from "../../test/support/temp-repo";
import {
  collectSeed,
  keepSeedThread,
  pullFactsOf,
  resolveSeedCommit,
  SEED_FILE_CAP,
  SEED_TOTAL_CAP,
  seedFilePaths,
  type SeedThread,
  type SeedThreadComment,
} from "./seed-collect";

afterAll(removeTempRepos);

const human = (author = "dev", body = "Please keep this out of the handler."): SeedThreadComment => ({
  author,
  bot: false,
  association: "MEMBER",
  body,
});
const bot = (author = "github-actions"): SeedThreadComment => ({ author, bot: true, association: "NONE", body: "A finding." });
const thread = (pr: number, comments: SeedThreadComment[], outdated = false): SeedThread => ({
  pr,
  path: "src/a.ts",
  outdated,
  resolved: false,
  comments,
});

describe("the thread filter (AC10)", () => {
  test("a thread of bot comments only is dropped", () => {
    expect(keepSeedThread(thread(1, [bot(), bot("other[bot]")]))).toBe(false);
  });
  test("a bot-rooted thread is kept only when a non-bot account replied", () => {
    expect(keepSeedThread(thread(1, [bot(), human()]))).toBe(true);
    expect(keepSeedThread(thread(1, [bot(), bot()]))).toBe(false);
    expect(keepSeedThread(thread(1, [bot()]))).toBe(false);
  });
  test("a human-rooted thread is kept, with or without replies", () => {
    expect(keepSeedThread(thread(1, [human()]))).toBe(true);
    expect(keepSeedThread(thread(1, [human(), bot()]))).toBe(true);
  });
  test("a thread with no comment is dropped", () => {
    expect(keepSeedThread(thread(1, []))).toBe(false);
  });
});

describe("per-pull-request facts", () => {
  test("a pull request is fixed when a kept thread is outdated, never by a dropped one", () => {
    const facts = pullFactsOf([thread(1, [bot(), human()], true), thread(2, [bot()], true), thread(3, [human()], false)], undefined);
    expect(facts.get(1)).toEqual({ fixed: true, operator: false });
    expect(facts.get(2)).toBeUndefined();
    expect(facts.get(3)).toEqual({ fixed: false, operator: false });
  });
  test("the operator is a comment by that login in a kept thread, compared without case", () => {
    const facts = pullFactsOf([thread(5, [bot(), human("Ana")]), thread(6, [human("bob")])], "ana");
    expect(facts.get(5)?.operator).toBe(true);
    expect(facts.get(6)?.operator).toBe(false);
    expect(pullFactsOf([thread(5, [human("Ana")])], undefined).get(5)?.operator).toBe(false);
  });
  test("a comma-separated operator list counts any exact login, never a substring", () => {
    const facts = pullFactsOf([thread(7, [human("Bob")]), thread(8, [human("bobby")])], "ana,Bob");
    expect(facts.get(7)?.operator).toBe(true);
    expect(facts.get(8)?.operator).toBe(false);
  });
});

describe("files at the commit (AC9)", () => {
  test("picks the named files from the commit's tree, never the working tree, and lists every path", () => {
    const dir = emptyRepo();
    const sha = commit(
      dir,
      {
        "docs/adr/0001-a.md": "# ADR one\n",
        "docs/adr/sub/0002-b.md": "# ADR two\n",
        "biome.json": "{}\n",
        "packages/x/tsconfig.base.json": "{}\n",
        ".github/CODEOWNERS": "* @team\n",
        "CONTRIBUTING.md": "Be kind.\n",
        "src/a.ts": "export const a = 1;\n",
        "docs/other.md": "not collected\n",
      },
      "first",
    );
    commit(dir, { "docs/adr/0003-late.md": "# later\n", "biome.json": '{ "changed": true }\n' }, "second");
    write(dir, { "CONTRIBUTING.md": "edited in the working tree\n" });
    const got = collectSeed(
      { repoDir: dir, sha, commitDate: "2999-01-01T00:00:00Z", repo: "o/r", limitPrs: 5 },
      { git: spawnGit, gh: () => "[]", operator: () => undefined },
    );
    expect(got.files.map((f) => f.path).sort()).toEqual([
      ".github/CODEOWNERS",
      "CONTRIBUTING.md",
      "biome.json",
      "docs/adr/0001-a.md",
      "docs/adr/sub/0002-b.md",
      "packages/x/tsconfig.base.json",
    ]);
    expect(got.files.find((f) => f.path === "CONTRIBUTING.md")?.content).toBe("Be kind.\n");
    expect(got.files.find((f) => f.path === "biome.json")?.content).toBe("{}\n");
    expect(got.basePaths.has("src/a.ts")).toBe(true);
    expect(got.basePaths.has("docs/adr/0003-late.md")).toBe(false);
    expect(
      seedFilePaths([
        "docs/adr/x.md",
        "README.md",
        "tsconfig.json",
        "a/b/eslint.config.mjs",
        ".eslintrc.cjs",
        ".prettierrc.json",
        "CODEOWNERS",
      ]),
    ).toEqual(["CODEOWNERS", ".eslintrc.cjs", ".prettierrc.json", "tsconfig.json", "a/b/eslint.config.mjs", "docs/adr/x.md"]);
  });

  test("a file over the cap is cut and says so; the total is capped", () => {
    const dir = emptyRepo();
    const big = "x".repeat(SEED_FILE_CAP + 500);
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) files[`docs/adr/${String(i).padStart(4, "0")}.md`] = big;
    files["CONTRIBUTING.md"] = "short\n";
    const sha = commit(dir, files, "adrs");
    const got = collectSeed(
      { repoDir: dir, sha, commitDate: "2999-01-01T00:00:00Z", repo: "o/r", limitPrs: 5 },
      { git: spawnGit, gh: () => "[]", operator: () => undefined },
    );
    expect(got.files.find((f) => f.path === "CONTRIBUTING.md")?.truncated).toBe(false);
    const adr = got.files.find((f) => f.path.startsWith("docs/adr/"))!;
    expect(adr.truncated).toBe(true);
    expect(adr.content.length).toBe(SEED_FILE_CAP);
    expect(got.files.reduce((n, f) => n + f.content.length, 0)).toBeLessThanOrEqual(SEED_TOTAL_CAP);
    expect(got.files.length).toBeLessThan(21);
    expect(got.notes.join(" ")).toContain("cap");
  });
});

describe("the window of merged pull requests (AC9)", () => {
  const THREADS = (nodes: unknown[]) =>
    JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } },
    });
  const node = (outdated: boolean, comments: { login: string | null; type?: string; body?: string }[]) => ({
    isResolved: false,
    isOutdated: outdated,
    path: "src/a.ts",
    line: 3,
    comments: {
      nodes: comments.map((c, i) => ({
        databaseId: i + 1,
        author: c.login === null ? null : { login: c.login, __typename: c.type ?? "User" },
        authorAssociation: "MEMBER",
        body: c.body ?? "text",
      })),
    },
  });

  function fakeGh(prs: { number: number; mergedAt: string }[], byPr: Record<number, unknown[]>) {
    const calls: string[][] = [];
    const gh: GhFn = (args) => {
      calls.push(args);
      if (args[0] === "pr") return JSON.stringify(prs);
      const prArg = args.find((a) => a.startsWith("pr="));
      return THREADS(byPr[Number(prArg?.slice(3))] ?? []);
    };
    return { gh, calls };
  }

  test("lists only pull requests merged before the commit's date, keeps the newest up to the limit, and reads their threads newest first", () => {
    const dir = emptyRepo();
    const sha = commit(dir, { "CONTRIBUTING.md": "x\n" }, "c");
    const { gh, calls } = fakeGh(
      [
        { number: 10, mergedAt: "2026-01-01T00:00:00Z" },
        { number: 11, mergedAt: "2026-02-01T00:00:00Z" },
        { number: 12, mergedAt: "2026-03-01T00:00:00Z" },
        { number: 13, mergedAt: "2026-04-01T00:00:00Z" },
        { number: 14, mergedAt: "2026-06-01T00:00:00Z" },
      ],
      {
        11: [node(true, [{ login: "github-actions", type: "Bot" }, { login: "ana" }])],
        12: [node(false, [{ login: "bot", type: "Bot" }])],
      },
    );
    const got = collectSeed(
      { repoDir: dir, sha, commitDate: "2026-04-01T00:00:00Z", repo: "o/r", limitPrs: 2 },
      { git: spawnGit, gh, operator: () => "ana" },
    );
    const list = calls.find((c) => c[0] === "pr")!;
    expect(list).toContain("--repo");
    expect(list[list.indexOf("--repo") + 1]).toBe("o/r");
    expect(list[list.indexOf("--search") + 1]).toBe("merged:<2026-04-01T00:00:00Z");
    expect(list[list.indexOf("--limit") + 1]).toBe("2");
    expect([...got.windowPulls].sort()).toEqual([11, 12]);
    const read = calls.filter((c) => c[0] === "api").map((c) => Number(c.find((a) => a.startsWith("pr="))?.slice(3)));
    expect(read).toEqual([12, 11]);
    expect(got.threads.map((t) => t.pr)).toEqual([11]);
    expect(got.pullFacts.get(11)).toEqual({ fixed: true, operator: true });
    expect(got.pullFacts.get(12)).toBeUndefined();
  });

  test("a read that runs past the time budget names the pull request, stops reading and keeps what was read", () => {
    const dir = emptyRepo();
    const sha = commit(dir, { "CONTRIBUTING.md": "x\n" }, "c");
    const asked: number[] = [];
    const gh: GhFn = (args) => {
      if (args[0] === "pr") return JSON.stringify([5, 6, 7].map((n) => ({ number: n, mergedAt: `2026-01-0${n}T00:00:00Z` })));
      const pr = Number(args.find((a) => a.startsWith("pr="))?.slice(3));
      asked.push(pr);
      if (pr === 6) throw new GhTimeoutError(args);
      return THREADS([node(false, [{ login: "ana" }])]);
    };
    const got = collectSeed(
      { repoDir: dir, sha, commitDate: "2026-04-01T00:00:00Z", repo: "o/r", limitPrs: 3 },
      { git: spawnGit, gh, operator: () => undefined },
    );
    expect(asked).toEqual([7, 6]);
    expect(got.threads.map((t) => t.pr)).toEqual([7]);
    expect(got.notes.join(" ")).toContain("#6");
    expect(got.notes.join(" ")).toContain("time budget");
  });

  test("a failed list of pull requests names the repository", () => {
    const dir = emptyRepo();
    const sha = commit(dir, { "CONTRIBUTING.md": "x\n" }, "c");
    const gh: GhFn = () => {
      throw new Error("gh pr list timed out");
    };
    expect(() =>
      collectSeed(
        { repoDir: dir, sha, commitDate: "2026-04-01T00:00:00Z", repo: "o/r", limitPrs: 3 },
        { git: spawnGit, gh, operator: () => undefined },
      ),
    ).toThrow("o/r");
  });

  test("a pull request whose threads cannot be read stays in the window and is warned about", () => {
    const dir = emptyRepo();
    const sha = commit(dir, { "CONTRIBUTING.md": "x\n" }, "c");
    const gh: GhFn = (args) => {
      if (args[0] === "pr") return JSON.stringify([{ number: 4, mergedAt: "2026-01-01T00:00:00Z" }]);
      throw new Error("boom");
    };
    const got = collectSeed(
      { repoDir: dir, sha, commitDate: "2026-04-01T00:00:00Z", repo: "o/r", limitPrs: 3 },
      { git: spawnGit, gh, operator: () => undefined },
    );
    expect([...got.windowPulls]).toEqual([4]);
    expect(got.notes.join(" ")).toContain("#4");
  });
});

describe("the base commit", () => {
  test("--at names a commit, with its committer date", () => {
    const dir = emptyRepo();
    const first = commit(dir, { "a.txt": "1\n" }, "first");
    commit(dir, { "a.txt": "2\n" }, "second");
    const got = resolveSeedCommit(dir, first, spawnGit);
    expect(got.sha).toBe(first);
    expect(got.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
  test("without --at it is the default branch head, as `wachiman local` finds the base", () => {
    const dir = emptyRepo();
    const first = commit(dir, { "a.txt": "1\n" }, "first");
    expect(resolveSeedCommit(dir, undefined, spawnGit).sha).toBe(first);
    git(dir, "checkout", "-q", "-b", "feat/x");
    commit(dir, { "a.txt": "2\n" }, "on a branch");
    expect(resolveSeedCommit(dir, undefined, spawnGit).sha).toBe(first);
  });
  test("a name that is not a commit, an option, and a repository with no default branch are usage errors", () => {
    const dir = emptyRepo();
    commit(dir, { "a.txt": "1\n" }, "first");
    expect(() => resolveSeedCommit(dir, "nope", spawnGit)).toThrow(UsageError);
    expect(() => resolveSeedCommit(dir, "--force", spawnGit)).toThrow(UsageError);
    git(dir, "branch", "-m", "trunk");
    expect(() => resolveSeedCommit(dir, undefined, spawnGit)).toThrow(/--at/);
  });
});
