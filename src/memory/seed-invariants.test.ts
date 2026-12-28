import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, UsageError } from "../config";
import { spawnGit } from "../evidence";
import type { ProviderAdapter, ProviderRequest, ProviderResult } from "../providers/types";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { parseMemoryFile } from "./entries";
import { inspectMemory } from "./inspect";
import { parseSeedArgs, runSeedCommand, type SeedCommandDeps } from "./seed-command";
import {
  concreteSymbols,
  focusedFixes,
  isProductionPath,
  mineFixCommits,
  MAX_INVARIANTS,
  runInvariantSeed,
  validateInvariantDrafts,
  type FixCommit,
  type InvariantContext,
} from "./seed-invariants";

const temps: string[] = [];
afterAll(() => {
  removeTempRepos();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const LOCK = `export function takeLock(id: string) {
  return id;
}
export function releaseLock(id: string) {
  return id;
}
export function runJob(id: string, work: () => void) {
  takeLock(id);
  work();
}
`;
const LOCK_FIXED = LOCK.replace("  work();\n", "  try {\n    work();\n  } finally {\n    releaseLock(id);\n  }\n");

/** `at` is a repository's tip after three focused fixes and a few commits that must not count; `later` is a fix made after it. */
function history() {
  const dir = emptyRepo();
  commit(dir, { "src/lock.ts": LOCK, "src/queue.ts": "export const queueSize = 0;\n", "README.md": "# demo\n" }, "initial import");
  const lockFix = commit(dir, { "src/lock.ts": LOCK_FIXED, "src/lock.test.ts": "// test\n" }, "fix: release the lock when the job throws");
  commit(dir, { "src/queue.ts": "export const queueSize = 1;\n" }, "chore: bump the queue");
  const docsFix = commit(dir, { "README.md": "# demo\n\nFix a typo.\n" }, "fix: typo bug in the readme");
  const bigFix = commit(
    dir,
    { "src/big.ts": Array.from({ length: 200 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n" },
    "fix: crash in everything",
  );
  const manyFiles = commit(
    dir,
    Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/m${i}.ts`, `export const m${i} = 1;\n`])),
    "fix: leak across modules",
  );
  const queueFix = commit(dir, { "src/queue.ts": "export const queueSize = 2; // drain on race\n" }, "Fix race in queue drain");
  const at = git(dir, "rev-parse", "HEAD").trim();
  const later = commit(dir, { "src/later.ts": "export const laterOnly = 1;\n" }, "fix: crash in later.ts");
  return { dir, at, lockFix, docsFix, bigFix, manyFiles, queueFix, later };
}

class Fake implements ProviderAdapter {
  readonly name = "fake";
  requests: ProviderRequest[] = [];
  material: string[] = [];
  constructor(private reply: (commits: string) => unknown) {}
  preflight() {}
  modelLabel() {
    return "Fake";
  }
  leaksSecret() {
    return false;
  }
  async run(request: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(request);
    const commits = readFileSync(join(request.addDirs[0], "fix-commits.md"), "utf8");
    this.material.push(commits);
    return {
      costUsd: 0,
      turns: 1,
      durationMs: 1,
      terminalReason: "success",
      isError: false,
      raw: {},
      structuredOutput: this.reply(commits) as never,
    };
  }
}

const goodDraft = (sha: string, over: Record<string, unknown> = {}) => ({
  title: "A job releases its lock even when it throws",
  scope: "src/**",
  rule: "Every path that calls `takeLock` must reach `releaseLock`, including when the work throws.",
  why: "A lock that is never released stalls every later job.",
  holdsWhile: "src/lock.ts",
  evidence: [sha.slice(0, 12)],
  ...over,
});

describe("what the seed reads: fix commits reachable from --at, never later ones", () => {
  test("mineFixCommits matches fix words and returns only commits at or before <at>", () => {
    const h = history();
    const mined = mineFixCommits(spawnGit, h.dir, h.at);
    const shas = mined.map((c) => c.sha);
    expect(shas).toEqual([h.queueFix, h.manyFiles, h.bigFix, h.docsFix, h.lockFix]);
    expect(shas).not.toContain(h.later);
    expect(
      mined
        .find((c) => c.sha === h.lockFix)
        ?.files.map((f) => f.path)
        .sort(),
    ).toEqual(["src/lock.test.ts", "src/lock.ts"]);
  });

  test("an earlier <at> hides every fix made after it, even one that is in the repository", () => {
    const h = history();
    const mined = mineFixCommits(spawnGit, h.dir, h.lockFix);
    expect(mined.map((c) => c.sha)).toEqual([h.lockFix]);
  });

  test("the commit at <at> is read, a commit one after it is not", () => {
    const h = history();
    expect(mineFixCommits(spawnGit, h.dir, h.queueFix).map((c) => c.sha)).toContain(h.queueFix);
    expect(mineFixCommits(spawnGit, h.dir, h.later).map((c) => c.sha)).toContain(h.later);
    expect(mineFixCommits(spawnGit, h.dir, h.at).map((c) => c.sha)).not.toContain(h.later);
  });

  test("only focused fixes are kept: 1 to 5 files, at most 120 changed lines, a production file", () => {
    const h = history();
    const focused = focusedFixes(mineFixCommits(spawnGit, h.dir, h.at)).map((c) => c.sha);
    expect(focused).toEqual([h.queueFix, h.lockFix]);
    // the readme fix is docs only, the 200-line fix is too big, the 7-file fix touches too many files
    expect(focused).not.toContain(h.docsFix);
    expect(focused).not.toContain(h.bigFix);
    expect(focused).not.toContain(h.manyFiles);
  });

  test("a binary file makes a commit unfocused", () => {
    const binary: FixCommit = {
      sha: "a".repeat(40),
      date: "",
      subject: "fix: icon",
      files: [{ path: "src/x.ts", added: Number.POSITIVE_INFINITY, deleted: 0 }],
    };
    expect(focusedFixes([binary])).toEqual([]);
  });

  test("tests, docs, lockfiles and generated paths are not production files", () => {
    for (const p of [
      "src/a.test.ts",
      "src/a.spec.js",
      "pkg/a_test.go",
      "test/x.ts",
      "docs/a.ts",
      "README.md",
      "bun.lock",
      "dist/a.js",
      "tests/test_a.py",
      "vendor/x.go",
    ])
      expect(isProductionPath(p)).toBe(false);
    for (const p of ["src/a.ts", "backend/internal/session_manager/refresh.go", "lib/contest.ts"]) expect(isProductionPath(p)).toBe(true);
  });
});

describe("concreteSymbols", () => {
  test("takes code spans and names with a case change, an underscore or a call, and not plain words", () => {
    expect(concreteSymbols("Always call `takeLock` before `releaseLock`.").sort()).toEqual(["releaseLock", "takeLock"]);
    expect(concreteSymbols("Check HasLiveChatController() first, and mark_copy_seen after.").sort()).toEqual([
      "HasLiveChatController",
      "mark_copy_seen",
    ]);
    expect(concreteSymbols("Handle errors correctly and write tests.")).toEqual([]);
    expect(concreteSymbols("Never ignore the `error` value.")).toEqual([]);
    expect(concreteSymbols("Names like Never and Chat are plain words.")).toEqual([]);
  });
});

describe("validateInvariantDrafts against the tree at <at>", () => {
  const SHOWN = "1".repeat(40);
  const LATER = "2".repeat(40);
  const ctx = (over: Partial<InvariantContext> = {}): InvariantContext => ({
    paths: new Set(["src/lock.ts", "src/queue.ts"]),
    read: (p) => (p === "src/lock.ts" ? LOCK : p === "src/queue.ts" ? "export const queueSize = 0;\n" : null),
    shown: [{ sha: SHOWN, date: "", subject: "fix: x", files: [] }],
    commit: (ref) =>
      SHOWN.startsWith(ref) ? { sha: SHOWN, reachable: true } : LATER.startsWith(ref) ? { sha: LATER, reachable: false } : undefined,
    loaded: [],
    date: "2026-12-06",
    ...over,
  });
  const draft = (over: Record<string, unknown> = {}) => goodDraft(SHOWN, over);
  const reasons = (d: unknown, c = ctx()) => validateInvariantDrafts({ drafts: [d] }, c).rejected.flatMap((r) => r.reasons);

  test("a concrete, checkable draft becomes a kind: invariant entry that reads back and passes memory check", () => {
    const out = validateInvariantDrafts({ drafts: [draft()] }, ctx());
    expect(out.rejected).toEqual([]);
    expect(out.entries).toHaveLength(1);
    const [e] = out.entries;
    expect(e).toMatchObject({
      kind: "invariant",
      scope: "src/**",
      holdsWhile: "src/lock.ts",
      evidence: [`commit ${SHOWN.slice(0, 12)}`],
      added: "2026-12-06",
    });
    const text = `# Invariants\n\n### ${e.id} ${e.title}\n\n- kind: invariant\n- scope: ${e.scope}\n- rule: ${e.rule}\n- why: ${e.why}\n- holds while: ${e.holdsWhile}\n- evidence:\n  - ${e.evidence[0]}\n- added: ${e.added}\n`;
    expect(parseMemoryFile("invariants.md", text).problems).toEqual([]);
    const index = "# Memory\n\n| Glob | File |\n| --- | --- |\n| `src/**` | `invariants.md` |\n";
    const checked = inspectMemory({
      files: { "index.md": index, "invariants.md": text },
      repoFiles: ["src/lock.ts", "src/queue.ts"],
      settings: undefined,
    });
    expect(checked.problems).toEqual([]);
  });

  test("a vague rule that names no symbol is rejected", () => {
    expect(reasons(draft({ rule: "Handle errors correctly in the job runner." }))[0]).toContain("names no concrete function, type or call");
  });

  test("a rule whose symbol is not in the scoped or holds-while files at <at> is rejected", () => {
    expect(
      reasons(draft({ rule: "Always call `flushCache` after `takeLock`.", holdsWhile: "src/queue.ts", scope: "src/queue.ts" }))[0],
    ).toContain("none of `flushCache`, `takeLock` appears");
  });

  test("a rule whose symbol is only in an unrelated file is rejected", () => {
    const c = ctx({ read: (p) => (p === "src/lock.ts" ? LOCK : "") });
    expect(reasons(draft({ scope: "src/queue.ts", holdsWhile: "src/queue.ts" }), c)[0]).toContain("appears");
  });

  test("evidence that <at> cannot reach is rejected, whether or not the model was shown it", () => {
    expect(reasons(draft({ evidence: [LATER.slice(0, 12)] }))).toEqual([
      `the evidence commit ${LATER.slice(0, 12)} is not reachable from the base commit`,
    ]);
  });

  test("evidence that does not exist, is not a hash, or is a reachable commit the model was not shown is rejected", () => {
    expect(reasons(draft({ evidence: ["f".repeat(12)] }))[0]).toContain("does not exist in this clone");
    expect(reasons(draft({ evidence: ["PR #12"] }))[0]).toContain("is not a commit hash");
    const other = "3".repeat(40);
    expect(reasons(draft({ evidence: [other.slice(0, 10)] }), ctx({ commit: () => ({ sha: other, reachable: true }) }))[0]).toContain(
      "not one of the fix commits the seed read",
    );
    expect(reasons(draft({ evidence: [] }))[0]).toContain("no evidence");
  });

  test("evidence given as `commit <sha>` is accepted", () => {
    expect(validateInvariantDrafts({ drafts: [draft({ evidence: [`commit ${SHOWN.slice(0, 8)}`] })] }, ctx()).entries).toHaveLength(1);
  });

  test("scope and holds while must exist at <at>", () => {
    expect(reasons(draft({ scope: "backend/**" }))[0]).toContain("scope `backend/**` matches no file");
    expect(reasons(draft({ holdsWhile: "src/gone.ts" }))[0]).toContain("holds-while path `src/gone.ts` does not exist");
    expect(reasons(draft({ scope: "!src/**" }))[0]).toContain("! glob");
    expect(reasons(draft({ holdsWhile: "" }))[0]).toContain("no holdsWhile");
  });

  test("a commit hash, a pull request number or a date in the rule goes stale and is rejected", () => {
    expect(reasons(draft({ why: "Fixed in PR #123 after the outage." }))[0]).toContain("pull request reference");
    expect(reasons(draft({ rule: "Call `releaseLock` after `takeLock` (see a1b2c3d4e5f6)." }))[0]).toContain("commit hash");
  });

  test("a duplicate of a committed entry or of an earlier draft is rejected", () => {
    const first = validateInvariantDrafts({ drafts: [draft()] }, ctx()).entries;
    expect(reasons(draft(), ctx({ loaded: first }))[0]).toContain("duplicates the loaded entry");
    const twice = validateInvariantDrafts({ drafts: [draft(), draft()] }, ctx());
    expect(twice.entries).toHaveLength(1);
    expect(twice.rejected[0].reasons[0]).toContain("duplicates a draft of this run");
  });

  test("the model cannot pick the kind, and an unsafe character is rejected", () => {
    const out = validateInvariantDrafts({ drafts: [draft({ kind: "exception" })] }, ctx());
    expect(out.entries[0].kind).toBe("invariant");
    expect(reasons(draft({ why: "stalls\u202e jobs" }))[0]).toContain("control or invisible character");
  });

  test("at most 15 are kept and the rest are counted", () => {
    const many = Array.from({ length: MAX_INVARIANTS + 3 }, (_, i) =>
      draft({
        rule: `Call \`takeLock${i}\` or \`releaseLock\` in order ${"x".repeat(i)}.`,
        why: `Reason ${"y".repeat(i * 7)} number ${i}.`,
      }),
    );
    const c = ctx({ read: () => LOCK + Array.from({ length: 30 }, (_, i) => `takeLock${i}`).join("\n") });
    const capped = validateInvariantDrafts({ drafts: many.map((d) => ({ ...d, scope: "src/lock.ts" })) }, c);
    expect(capped.entries).toHaveLength(MAX_INVARIANTS);
    expect(capped.overCap).toBe(3);
  });

  test("a reply that is not a list of drafts is malformed", () => {
    expect(validateInvariantDrafts({ nope: true }, ctx()).malformed).toBe(true);
    expect(validateInvariantDrafts("x", ctx()).malformed).toBe(true);
    expect(validateInvariantDrafts({ drafts: ["x"] }, ctx()).rejected[0].reasons).toEqual(["the draft is not an object"]);
  });
});

describe("runInvariantSeed on a real history with a fake provider", () => {
  const seams = (h: ReturnType<typeof history>, fake: Fake) => ({
    git: spawnGit,
    draft: async (commits: readonly FixCommit[], loaded: readonly unknown[]) => {
      expect(Array.isArray(loaded)).toBe(true);
      const { draftInvariants } = await import("./seed-invariants");
      return draftInvariants(
        {
          provider: fake,
          config: loadConfig({}, () => {}),
          repoDir: h.dir,
          sha: h.at,
          repository: "this repository",
          log: () => {},
          warn: () => {},
        },
        commits,
        [],
      );
    },
  });

  test("the model reads only the focused fix commits at or before <at>, with their patches, and none of the later or unfocused ones", async () => {
    const h = history();
    const fake = new Fake(() => ({ drafts: [] }));
    const run = await runInvariantSeed({ repoDir: h.dir, sha: h.at, date: "2026-12-06" }, seams(h, fake));
    expect(run).toMatchObject({ mined: 5, focused: 2, entries: [], malformed: false });
    const text = fake.material[0];
    expect(text).toContain(h.lockFix);
    expect(text).toContain(h.queueFix);
    expect(text).toContain("+    releaseLock(id);");
    for (const excluded of [h.later, h.docsFix, h.bigFix, h.manyFiles]) expect(text).not.toContain(excluded);
    expect(text).not.toContain("laterOnly");
    // the test file is listed as a changed file but its patch is not shown
    expect(text).toContain("- src/lock.test.ts");
    expect(text).not.toContain("diff --git a/src/lock.test.ts");
  });

  test("drafts from the fake provider become entries; one citing a later commit is rejected, the rest are kept", async () => {
    const h = history();
    const fake = new Fake(() => ({
      drafts: [
        goodDraft(h.lockFix),
        goodDraft(h.later, { rule: "Always call `releaseLock` after `takeLock` in `runJob`.", why: "Another reason entirely." }),
        goodDraft(h.lockFix, { rule: "Handle every failure correctly.", why: "Vague." }),
      ],
    }));
    const run = await runInvariantSeed({ repoDir: h.dir, sha: h.at, date: "2026-12-06" }, seams(h, fake));
    expect(run.entries).toHaveLength(1);
    expect(run.entries[0].evidence).toEqual([`commit ${h.lockFix.slice(0, 12)}`]);
    expect(run.rejected.map((r) => r.reasons[0])).toEqual([
      expect.stringContaining("is not reachable from the base commit"),
      expect.stringContaining("names no concrete function"),
    ]);
    expect(run.file).toContain("kind: invariant");
    expect(run.file).not.toContain(h.later.slice(0, 12));
    expect(run.indexRow).toBe("| src/** | invariants.md |");
    // every entry reads back from the file
    expect(parseMemoryFile("invariants.md", run.file).entries.map((e) => e.id)).toEqual(run.entries.map((e) => e.id));
  });

  test("with no focused fix commit, no model is called", async () => {
    const dir = emptyRepo();
    const at = commit(dir, { "src/a.ts": "export const a = 1;\n" }, "initial import");
    const fake = new Fake(() => ({ drafts: [] }));
    const run = await runInvariantSeed(
      { repoDir: dir, sha: at, date: "2026-12-06" },
      { git: spawnGit, draft: async () => fake.run({} as never) },
    );
    expect(run).toMatchObject({ mined: 0, focused: 0, entries: [], file: "" });
    expect(run.notes[0]).toContain("no model was called");
    expect(fake.requests).toEqual([]);
  });

  test("an entry already committed at <at> is not drafted again", async () => {
    const h = history();
    const seed = await runInvariantSeed(
      { repoDir: h.dir, sha: h.at, date: "2026-12-06" },
      seams(h, new Fake(() => ({ drafts: [goodDraft(h.lockFix)] }))),
    );
    expect(seed.entries).toHaveLength(1);
    const index = `# Memory\n\n| Glob | File |\n| --- | --- |\n| \`src/**\` | \`invariants.md\` |\n`;
    const at = commit(h.dir, { ".wachiman/memory/index.md": index, ".wachiman/memory/invariants.md": seed.file }, "docs: add invariants");
    const again = await runInvariantSeed(
      { repoDir: h.dir, sha: at, date: "2026-12-06" },
      seams({ ...h, at }, new Fake(() => ({ drafts: [goodDraft(h.lockFix)] }))),
    );
    expect(again.loaded).toBe(1);
    expect(again.entries).toEqual([]);
    expect(again.rejected[0].reasons[0]).toContain("duplicates the loaded entry");
  });
});

describe("wachiman memory seed --invariants", () => {
  test("parseSeedArgs takes the flag and refuses what does not fit it", () => {
    expect(parseSeedArgs(["--invariants", "--at", "abc"])).toMatchObject({ invariants: true, at: "abc" });
    expect(parseSeedArgs([])).toMatchObject({ invariants: false });
    expect(() => parseSeedArgs(["--invariants", "--force"])).toThrow(UsageError);
    expect(() => parseSeedArgs(["--invariants", "--limit-prs", "5"])).toThrow(UsageError);
    expect(() => parseSeedArgs(["--invariants", "--write-remote", "x.json"])).toThrow(UsageError);
    expect(() => parseSeedArgs(["--invariants=yes"])).toThrow(UsageError);
  });

  async function run(argv: string[], reply: (h: ReturnType<typeof history>) => unknown) {
    const h = history();
    const fake = new Fake(() => reply(h));
    const home = mkdtempSync(join(tmpdir(), "wachiman-inv-cmd-"));
    temps.push(home);
    let stdout = "";
    let stderr = "";
    const ghCalls: string[][] = [];
    const deps: SeedCommandDeps = {
      git: spawnGit,
      gh: (args) => {
        ghCalls.push(args);
        throw new Error("gh must not be called");
      },
      session: () => ({ provider: fake, config: loadConfig({}, () => {}) }),
      now: () => new Date("2026-12-06T10:00:00Z"),
    };
    const code = await runSeedCommand(
      argv.map((a) => (a === "AT" ? h.at : a)),
      h.dir,
      { WACHIMAN_HOME: home },
      { stdout: (t) => (stdout += t), stderr: (l) => (stderr += `${l}\n`), engineVersion: "0.0.0-test" },
      deps,
    );
    return { code, stdout, stderr, fake, h, ghCalls, home };
  }

  test("prints the entries and the index row, reads no GitHub, and writes nothing into the repository", async () => {
    const { code, stdout, ghCalls, h, fake } = await run(["--invariants", "--at", "AT"], (h) => ({ drafts: [goodDraft(h.lockFix)] }));
    expect(code).toBe(0);
    expect(ghCalls).toEqual([]);
    expect(fake.requests).toHaveLength(1);
    expect(stdout).toContain("2 focused; 1 invariant kept, 0 rejected");
    expect(stdout).toContain("kind: invariant");
    expect(stdout).toContain("index.md row: | src/** | invariants.md |");
    expect(git(h.dir, "status", "--porcelain").trim()).toBe("");
  });

  test("--output writes the memory file and --format json writes the stable object", async () => {
    const out = mkdtempSync(join(tmpdir(), "wachiman-inv-out-"));
    temps.push(out);
    const file = join(out, "invariants.md");
    const first = await run(["--invariants", "--at", "AT", "--output", file], (h) => ({ drafts: [goodDraft(h.lockFix)] }));
    expect(first.code).toBe(0);
    const text = readFileSync(file, "utf8");
    expect(text).toStartWith("# Invariants");
    expect(parseMemoryFile("invariants.md", text)).toMatchObject({ problems: [], entries: [{ kind: "invariant" }] });
    expect(first.stdout).not.toContain("### ");

    const json = await run(["--invariants", "--at", "AT", "--format", "json"], (h) => ({ drafts: [goodDraft(h.lockFix)] }));
    const parsed = JSON.parse(json.stdout);
    expect(parsed).toMatchObject({
      format: "wachiman.memory-invariants/1",
      mined: 5,
      focused: 2,
      entries: [{ kind: "invariant" }],
      rejected: [],
      malformed: false,
    });
    expect(parsed.base.sha).toBe(json.h.at);
  });

  test("a malformed model reply exits 1 and keeps nothing", async () => {
    const { code, stdout } = await run(["--invariants", "--at", "AT"], () => ({ not: "drafts" }));
    expect(code).toBe(1);
    expect(stdout).toContain("not a list of drafts");
  });

  test("the model's material for an earlier --at never mentions a later fix", async () => {
    const h = history();
    const fake = new Fake(() => ({ drafts: [] }));
    const home = mkdtempSync(join(tmpdir(), "wachiman-inv-cmd-"));
    temps.push(home);
    await runSeedCommand(
      ["--invariants", "--at", h.lockFix],
      h.dir,
      { WACHIMAN_HOME: home },
      { stdout: () => {}, stderr: () => {}, engineVersion: "0.0.0-test" },
      { git: spawnGit, session: () => ({ provider: fake, config: loadConfig({}, () => {}) }) },
    );
    expect(fake.material).toHaveLength(1);
    for (const later of [h.queueFix, h.later, h.docsFix, h.bigFix, h.manyFiles]) expect(fake.material[0]).not.toContain(later);
    expect(fake.material[0]).toContain(h.lockFix);
  });
});

describe("wachiman memory seed --invariants: tree-sitter assists (AC14, AC16)", () => {
  async function seed(h: ReturnType<typeof history>, draft: Record<string, unknown>, extra: string[] = []) {
    const home = mkdtempSync(join(tmpdir(), "wachiman-inv-assist-"));
    temps.push(home);
    let stdout = "";
    const code = await runSeedCommand(
      ["--invariants", "--at", h.at, ...extra],
      h.dir,
      { WACHIMAN_HOME: home },
      { stdout: (t) => (stdout += t), stderr: () => {}, engineVersion: "0.0.0-test" },
      {
        git: spawnGit,
        session: () => ({ provider: new Fake(() => ({ drafts: [draft] })), config: loadConfig({}, () => {}) }),
        now: () => new Date("2026-12-06T10:00:00Z"),
      },
    );
    return { code, stdout };
  }

  test("a checked-out <at> lists files outside the scope that define what the rule names, and keeps the scope", async () => {
    const h = history();
    git(h.dir, "checkout", "-q", h.at);
    const { code, stdout } = await seed(h, goodDraft(h.lockFix, { scope: "src/queue.ts" }));
    expect(code).toBe(0);
    expect(stdout).toContain("- scope: src/queue.ts");
    expect(stdout).toContain("scope counterexamples");
    expect(stdout).toContain("src/lock.ts defines `");
    expect(stdout).toContain("the scope is unchanged");
  });

  test("an <at> that is not checked out says so and lists no counterexample", async () => {
    const h = history();
    const { code, stdout } = await seed(h, goodDraft(h.lockFix, { scope: "src/queue.ts" }));
    expect(code).toBe(0);
    expect(stdout).toContain("is not checked out");
    expect(stdout).not.toContain("scope counterexamples");
  });

  test("--format json carries the assist next to the entries", async () => {
    const h = history();
    git(h.dir, "checkout", "-q", h.at);
    const { stdout } = await seed(h, goodDraft(h.lockFix, { scope: "src/queue.ts" }), ["--format", "json"]);
    const parsed = JSON.parse(stdout);
    const id = parsed.entries[0].id as string;
    expect(parsed.assist.scopeCounterexamples[id][0]).toMatchObject({ file: "src/lock.ts", role: "defines" });
    expect(parsed.entries[0].scope).toBe("src/queue.ts");
  });
});
