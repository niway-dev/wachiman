import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { repositoryKey } from "../history/store";
import { newCandidate, renderEntry, type Evidence } from "./candidates";
import { UsageError } from "../config";
import { runMemory } from "./command";
import { parseMemoryFile, type MemoryEntry } from "./entries";
import {
  MAX_SEED_DRAFTS,
  SEED_GATE,
  readSeedDrafts,
  readSeedEntries,
  runSeedDrafting,
  seedDraftProblems,
  seedGate,
  seedStorePath,
  validateSeedDrafts,
  type SeedContext,
} from "./seed";

const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const DATE = "2026-12-05";
const FILE = "docs/adr/0056-memory.md";
const ev = (e: Partial<Evidence>): Evidence => ({ date: "2026-11-18", source: "instruction", agent: false, branch: "main", ...e });
const entryOf = (rule: string, scope = "src/**", kind = "convention"): MemoryEntry => {
  const c = newCandidate({ kind, scope, rule, why: "Because." }, ev({ source: "instruction", pr: 1 }), "2026-11-18");
  return parseMemoryFile("index.md", renderEntry(c)).entries[0];
};
const context = (loaded: MemoryEntry[] = []): SeedContext => ({
  basePaths: new Set([FILE, "src/a.ts", "biome.json"]),
  windowPulls: new Set([12, 13, 14]),
  loaded,
  minEvidence: 2,
  date: DATE,
});
const clean = {
  kind: "convention",
  scope: "src/**",
  rule: "Prefer named exports over default exports.",
  why: "A rename then shows in every importer.",
  evidence: [{ kind: "file", path: FILE }],
};

describe("seed hygiene on model output (AC7)", () => {
  test("a clean draft passes and becomes a candidate with seed evidence", () => {
    expect(seedDraftProblems(clean, context())).toEqual([]);
    const { drafts, rejected } = validateSeedDrafts({ drafts: [clean] }, context());
    expect(rejected).toEqual([]);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].evidence).toEqual([{ date: DATE, source: "seed", seed: "file", file: FILE, agent: false }]);
    expect(drafts[0].added).toBe(DATE);
  });

  const rejects: [string, Record<string, unknown>, string][] = [
    ["a rule over 240 characters", { rule: `Prefer ${"named ".repeat(40)}exports.` }, "240"],
    ["a pull request reference with a hash", { rule: "Keep this, see #123." }, "pull request"],
    ["a pull request reference in words", { why: "Fixed again in PR 45 last week." }, "pull request"],
    ["a pull request reference spelled out", { why: "Came up in pull request 45." }, "pull request"],
    ["a commit hash", { why: "Introduced in 3f9a2c1d by a refactor." }, "commit"],
    ["a date", { why: "Decided on 2026-03-04 in a review." }, "date"],
    ["a pull request reference in the title", { title: "Retry rule from PR 123" }, "title"],
    ["a date in holdsWhile", { holdsWhile: "Until 2026-03-04." }, "holds while"],
    ["a written date", { why: "Decided on March 4, 2026 in a review." }, "date"],
    ["a version pin", { rule: "Pin react to v18.2.0 everywhere." }, "version"],
    ["a bare version pin", { rule: "Use zod 3.22.4 for schemas." }, "version"],
    ["an at-version pin", { rule: "Install typescript@5.4 in CI." }, "version"],
    ["a line number with a colon", { why: "See src/a.ts:123 for the pattern." }, "line number"],
    ["a line number in words", { why: "The pattern is at line 12 of the file." }, "line number"],
    ["a line number as L12", { why: "The pattern is at L12 of the file." }, "line number"],
    ["a path exclusion in scope", { scope: "src/**, !src/gen/**" }, "scope"],
    ["empty evidence", { evidence: [] }, "evidence"],
    ["a file that is not at the base commit", { evidence: [{ kind: "file", path: "docs/adr/9999-missing.md" }] }, "9999-missing.md"],
    ["a pull request outside the window", { evidence: [{ kind: "operator-instruction", pr: 99 }] }, "99"],
    [
      "a fix-only exception",
      {
        kind: "exception",
        evidence: [
          { kind: "fixed", pr: 12 },
          { kind: "fixed", pr: 13 },
        ],
      },
      "a fix supports only a convention",
    ],
    [
      "an exception with a fixed item next to a rejected one",
      {
        kind: "exception",
        evidence: [
          { kind: "fixed", pr: 12 },
          { kind: "rejected", pr: 13 },
        ],
      },
      "a fix supports only a convention",
    ],
    ["evidence that does not meet the rule", { evidence: [{ kind: "rejected", pr: 12 }] }, "needs evidence from 2"],
    ["a missing rule", { rule: "  " }, "rule"],
    ["an unknown kind", { kind: "preference" }, "kind"],
  ];
  for (const [name, patch, reason] of rejects) {
    test(`rejects ${name}`, () => {
      const problems = seedDraftProblems({ ...clean, ...patch }, context());
      expect(problems.length).toBeGreaterThan(0);
      expect(problems.join("\n")).toContain(reason);
      const run = validateSeedDrafts([{ ...clean, ...patch }], context());
      expect(run.drafts).toEqual([]);
      expect(run.rejected[0].reasons).toEqual(problems);
    });
  }

  test("rejects a rule that duplicates a loaded entry, naming it", () => {
    const loaded = entryOf("Prefer named exports over default exports.");
    const problems = seedDraftProblems(clean, context([loaded]));
    expect(problems.join("\n")).toContain(`duplicates the loaded entry ${loaded.id}`);
    expect(seedDraftProblems(clean, context([entryOf(clean.rule, "docs/**")]))).toEqual([]);
    expect(seedDraftProblems(clean, context([entryOf(clean.rule, "src/**", "exception")]))).toEqual([]);
  });

  test("names the earlier draft, not a loaded entry, when two drafts of one run say the same", () => {
    const run = validateSeedDrafts([clean, { ...clean, title: "Same rule again" }], context());
    expect(run.drafts).toHaveLength(1);
    const reasons = run.rejected[0]?.reasons.join("\n") ?? "";
    expect(reasons).toContain(`duplicates draft ${run.drafts[0]!.id}`);
    expect(reasons).not.toContain("loaded entry");
  });

  test("a fixed finding supports a convention together with a second pull request", () => {
    const draft = {
      ...clean,
      evidence: [
        { kind: "fixed", pr: 12 },
        { kind: "rejected", pr: 13 },
      ],
    };
    expect(seedDraftProblems(draft, context())).toEqual([]);
  });

  test("does not mistake ordinary technical text for a pin, a hash, a date or a line number", () => {
    const text = [
      "Write UTF-8 files and serve them over HTTP/2.",
      "Keep the L1 and L2 cache hints out of the hot path.",
      "Read the port from the environment instead of localhost:3000.",
      "Use ES2022 syntax and the 2x asset names.",
      "A cafe, a decade, a defaced page and an effaced name are plain words.",
      "Run it at 10:30 on weekdays, 3 times, with 2.5 seconds of delay.",
      "Prefer the @types/node package and the user@example.com address.",
      "See the v2 API and the 1.0 milestone.",
    ];
    for (const sentence of text) {
      expect(seedDraftProblems({ ...clean, rule: sentence, why: sentence }, context()), sentence).toEqual([]);
    }
  });

  test("keeps at most 10 valid drafts, in order, and says how many it dropped", () => {
    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"];
    const many = words.map((w, i) => ({
      ...clean,
      rule: `Keep ${w} separate from ${words[(i + 1) % words.length]}-ish things.`,
    }));
    const run = validateSeedDrafts(many, context());
    expect(MAX_SEED_DRAFTS).toBe(10);
    expect(run.drafts).toHaveLength(10);
    expect(run.drafts.map((d) => d.rule)).toEqual(many.slice(0, 10).map((d) => d.rule));
    expect(run.overCap).toBe(2);
  });

  test("a draft that duplicates an earlier valid draft of the same run is rejected", () => {
    const run = validateSeedDrafts([clean, { ...clean }], context());
    expect(run.drafts).toHaveLength(1);
    expect(run.rejected).toHaveLength(1);
    expect(run.rejected[0].reasons.join("\n")).toContain("duplicates");
  });

  test("output that is not a list of drafts yields no draft and says so", () => {
    expect(validateSeedDrafts("nope", context())).toMatchObject({ drafts: [], malformed: true });
    expect(validateSeedDrafts({ drafts: "x" }, context())).toMatchObject({ drafts: [], malformed: true });
    expect(validateSeedDrafts([null, 3], context()).rejected).toHaveLength(2);
  });
});

function setup(committed: Record<string, string> = {}) {
  const dir = emptyRepo("wachiman-seed-");
  commit(dir, { "src/a.ts": "export const a = 1;\n", "src/api/x.ts": "export const x = 1;\n", ...committed }, "seed");
  git(dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
  const home = temp("wachiman-seed-home-");
  const run = (...argv: string[]) => {
    let stdout = "";
    let stderr = "";
    let code: number;
    try {
      code = runMemory(
        argv,
        dir,
        { stdout: (t) => (stdout += t), stderr: (l) => (stderr += `${l}\n`) },
        { env: { WACHIMAN_HOME: home }, now: () => new Date("2026-12-05T10:00:00Z") },
      );
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      code = 2;
      stderr += error.message;
    }
    return { code, stdout, stderr };
  };
  const personal = join(home, "memory", "github.com", "acme", "widgets");
  return { dir, home, run, key: repositoryKey(dir).key, personal };
}

const entryText = (rule: string) =>
  renderEntry(newCandidate({ kind: "convention", scope: "src/**", rule, why: "Because." }, ev({ pr: 1 }), "2026-11-18"));
const memoryFiles = (rules: { index?: string[]; area?: string[]; stray?: string[]; archive?: string[] }) => ({
  ".wachiman/memory/index.md": `# Memory\n\n| Area | File |\n| --- | --- |\n| src/api/** | api.md |\n\n${(rules.index ?? []).map(entryText).join("\n")}`,
  ...(rules.area ? { ".wachiman/memory/api.md": `# API\n\n${rules.area.map(entryText).join("\n")}` } : {}),
  ...(rules.stray ? { ".wachiman/memory/stray.md": `# Stray\n\n${rules.stray.map(entryText).join("\n")}` } : {}),
  ...(rules.archive ? { ".wachiman/memory/archive.md": `# Archive\n\n${rules.archive.map(entryText).join("\n")}` } : {}),
});
const rulesOf = (names: string[]) => names.map((n) => `Rule number ${n} about something distinct ${n}${n}.`);

describe("the entry-count gate (AC8)", () => {
  test("counts index.md, every area file the table names and personal memory, once each, and skips archive.md and unlisted files", () => {
    const s = setup(
      memoryFiles({ index: rulesOf(["one", "two"]), area: rulesOf(["three"]), stray: rulesOf(["four"]), archive: rulesOf(["five"]) }),
    );
    mkdirSync(s.personal, { recursive: true });
    writeFileSync(join(s.personal, "index.md"), `# Personal\n\n${[...rulesOf(["six"]), ...rulesOf(["one"])].map(entryText).join("\n")}`);
    const entries = readSeedEntries(s.dir, "HEAD", s.home);
    expect(entries).toHaveLength(4);
    expect(SEED_GATE).toBe(5);
  });

  test("with fewer than 5 entries the seed goes on; with 5 or more it stops, says why and offers --force", () => {
    const four = rulesOf(["one", "two", "three", "four"]);
    expect(
      seedGate(
        four.map((r) => entryOf(r)),
        false,
      ),
    ).toEqual({ stop: false });
    const five = seedGate(
      rulesOf(["one", "two", "three", "four", "five"]).map((r) => entryOf(r)),
      false,
    );
    expect(five.stop).toBe(true);
    expect(five.stop && five.message).toContain("5 entries");
    expect(five.stop && five.message).toContain("--force");
    expect(
      seedGate(
        rulesOf(["one", "two", "three", "four", "five"]).map((r) => entryOf(r)),
        true,
      ),
    ).toEqual({ stop: false });
  });

  test("an index of 5 entries stops the run before the collect and draft steps are called, and --force does not stop it", async () => {
    const s = setup(memoryFiles({ index: rulesOf(["one", "two", "three", "four", "five"]) }));
    let calls = 0;
    const seams = {
      collect: async () => (calls++, { basePaths: new Set<string>(), windowPulls: new Set<number>() }),
      draft: async () => (calls++, { drafts: [] }),
    };
    const base = { repoDir: s.dir, home: s.home, key: s.key, sha: "HEAD", minEvidence: 2, date: DATE };
    const stopped = await runSeedDrafting({ ...base, force: false }, seams);
    expect(stopped).toMatchObject({ gated: true });
    expect(calls).toBe(0);
    const forced = await runSeedDrafting({ ...base, force: true }, seams);
    expect(forced).toMatchObject({ gated: false });
    expect(calls).toBe(2);
  });

  test("memory seed with 5 entries loaded exits 0, says why and stores no drafts", () => {
    const s = setup(memoryFiles({ index: rulesOf(["one", "two", "three", "four", "five"]) }));
    const r = s.run("seed");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("5 entries");
    expect(r.stdout).toContain("--force");
    expect(existsSync(seedStorePath(s.home, s.key))).toBe(false);
  });
});

describe("drafts and acceptance (AC6, decision 5)", () => {
  const goodDrafts = () =>
    validateSeedDrafts([clean, { ...clean, rule: "Keep adapters thin and free of business rules.", scope: "src/api/**" }], context())
      .drafts;

  async function stored() {
    const s = setup();
    const result = await runSeedDrafting(
      { repoDir: s.dir, home: s.home, key: s.key, sha: "HEAD", minEvidence: 2, date: DATE, force: false },
      {
        collect: async () => ({ basePaths: new Set([FILE]), windowPulls: new Set([12]) }),
        draft: async () => ({ drafts: [clean, { ...clean, rule: "Keep adapters thin and free of business rules.", scope: "src/api/**" }] }),
      },
    );
    return { s, result };
  }

  test("drafting stores the valid drafts under the Wachiman home with stable ids and leaves personal memory alone", async () => {
    const { s, result } = await stored();
    expect(result).toMatchObject({ gated: false });
    const ids = goodDrafts().map((d) => d.id);
    expect(readSeedDrafts(s.home, s.key).map((d) => d.id)).toEqual(ids);
    expect(statSync(seedStorePath(s.home, s.key)).mode & 0o777).toBe(0o600);
    expect(existsSync(s.personal)).toBe(false);
    const again = await runSeedDrafting(
      { repoDir: s.dir, home: s.home, key: s.key, sha: "HEAD", minEvidence: 2, date: DATE, force: false },
      { collect: async () => ({ basePaths: new Set([FILE]), windowPulls: new Set([12]) }), draft: async () => ({ drafts: [clean] }) },
    );
    expect(again).toMatchObject({ gated: false });
    expect(readSeedDrafts(s.home, s.key).map((d) => d.id)).toEqual([ids[0]]);
  });

  test("--accept writes only the named drafts into personal memory, with their seed evidence", async () => {
    const { s } = await stored();
    const [first, second] = readSeedDrafts(s.home, s.key);
    const r = s.run("seed", "--accept", first.id);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const text = readFileSync(join(s.personal, "index.md"), "utf8");
    expect(text).toContain(`### ${first.id}`);
    expect(text).toContain(`seed from a file, file ${FILE}`);
    expect(text).not.toContain(second.id);
    expect(parseMemoryFile("index.md", text).problems).toEqual([]);
    const both = s.run("seed", "--accept", first.id, second.id);
    expect(both.stderr).toBe("");
    expect(readFileSync(join(s.personal, "index.md"), "utf8")).toContain(`### ${second.id}`);
  });

  test("--accept keeps the date of the run that made the drafts", async () => {
    const { s } = await stored();
    const file = seedStorePath(s.home, s.key);
    const made = JSON.parse(readFileSync(file, "utf8")).at;
    s.run("seed", "--accept", readSeedDrafts(s.home, s.key)[0].id);
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.at).toBe(made);
    expect(after.drafts.filter((d: { personal?: { at: string } }) => d.personal)[0].personal.at).toBe("2026-12-05T10:00:00.000Z");
  });

  test("a store that cannot be read stops the run before any collect or draft call and is left as it was", async () => {
    const s = setup();
    const file = seedStorePath(s.home, s.key);
    mkdirSync(join(s.home, "memory-seed"), { recursive: true });
    for (const text of ["{ not json", JSON.stringify({ format: "wachiman.memory-seed/2", at: "x", drafts: [] })]) {
      writeFileSync(file, text);
      let calls = 0;
      const seams = {
        collect: async () => (calls++, { basePaths: new Set([FILE]), windowPulls: new Set([12]) }),
        draft: async () => (calls++, { drafts: [clean] }),
      };
      await expect(
        runSeedDrafting({ repoDir: s.dir, home: s.home, key: s.key, sha: "HEAD", minEvidence: 2, date: DATE, force: false }, seams),
      ).rejects.toThrow("could not be used as seed drafts");
      expect(calls).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });

  test("there is no accept-all, no ids and no unknown id; personal memory stays unchanged", async () => {
    const { s } = await stored();
    const [first] = readSeedDrafts(s.home, s.key);
    const all = s.run("seed", "--accept", "all");
    expect(all.code).toBe(2);
    expect(all.stderr).toContain("no accept-all");
    const none = s.run("seed", "--accept");
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("needs the id of each draft");
    const unknown = s.run("seed", "--accept", first.id, "abcdef0");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("abcdef0");
    const nothex = s.run("seed", "--accept", "nothex!");
    expect(nothex.code).toBe(2);
    expect(nothex.stderr).toContain("is not a draft id");
    expect(existsSync(s.personal)).toBe(false);
  });

  test("a repository with no drafts says so", () => {
    const s = setup();
    const r = s.run("seed", "--accept", "abcdef0");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("No seed drafts");
  });
});

describe("evidence kinds are checked against the pull request's threads (decision 4)", () => {
  const facts = (m: Record<number, { fixed: boolean; operator: boolean }>) => new Map(Object.entries(m).map(([k, v]) => [Number(k), v]));
  const withFacts = (m: Record<number, { fixed: boolean; operator: boolean }>): SeedContext => ({ ...context(), pullFacts: facts(m) });
  const pr = (kind: string, n: number) => ({ kind, pr: n });

  test("a fixed item needs a fixed kept thread in that pull request", () => {
    const draft = { ...clean, evidence: [pr("fixed", 12), pr("fixed", 13)] };
    expect(seedDraftProblems(draft, withFacts({ 12: { fixed: true, operator: false }, 13: { fixed: true, operator: false } }))).toEqual([]);
    const problems = seedDraftProblems(draft, withFacts({ 12: { fixed: true, operator: false }, 13: { fixed: false, operator: false } }));
    expect(problems.join(" ")).toContain("pull request 13 has no fixed review thread");
    expect(seedDraftProblems(draft, withFacts({ 12: { fixed: true, operator: false } })).join(" ")).toContain("pull request 13");
  });

  test("an operator-instruction without the operator's comment is downgraded to an instruction, then proposability applies", () => {
    const draft = { ...clean, evidence: [pr("operator-instruction", 12)] };
    const ok = validateSeedDrafts([draft], withFacts({ 12: { fixed: false, operator: true } }));
    expect(ok.drafts[0].evidence.map((e) => e.seed)).toEqual(["operator-instruction"]);
    const down = validateSeedDrafts([draft], withFacts({ 12: { fixed: false, operator: false } }));
    expect(down.drafts).toEqual([]);
    expect(down.rejected[0].reasons.join(" ")).toContain("needs evidence from 2 different pull requests");
    const two = validateSeedDrafts(
      [{ ...clean, evidence: [pr("operator-instruction", 12), pr("operator-instruction", 13)] }],
      withFacts({ 12: { fixed: false, operator: false }, 13: { fixed: false, operator: false } }),
    );
    expect(two.drafts[0].evidence.map((e) => e.seed)).toEqual(["instruction", "instruction"]);
  });

  test("with no thread facts, an operator-instruction is not trusted: it counts as an instruction", () => {
    const { drafts, rejected } = validateSeedDrafts([{ ...clean, evidence: [pr("operator-instruction", 12)] }], context());
    expect(drafts).toEqual([]);
    expect(rejected[0].reasons.join(" ")).toContain("needs evidence from 2 different pull requests");
  });

  test("rejected drafts print no control character from the model's text", () => {
    const esc = "\u001b[2Jrule";
    const { rejected } = validateSeedDrafts(
      [{ ...clean, rule: `${esc} #12`, evidence: [{ kind: "file", path: `a${"\u001b"}b` }] }],
      context(),
    );
    expect(rejected).toHaveLength(1);
    const printed = [rejected[0].title, ...rejected[0].reasons].join("\n");
    expect(printed.includes("\u001b")).toBe(false);
    expect(printed).toContain("\uFFFD");
  });

  test("without facts the kinds are taken as given", () => {
    expect(seedDraftProblems({ ...clean, evidence: [pr("fixed", 12), pr("fixed", 13)] }, context())).toEqual([]);
  });

  test("instruction, rejected and operator-instruction items need a pull request with a kept thread", () => {
    const only12 = withFacts({ 12: { fixed: false, operator: true } });
    for (const kind of ["instruction", "rejected", "operator-instruction"]) {
      const problems = seedDraftProblems({ ...clean, evidence: [pr(kind, 13), pr(kind, 12)] }, only12);
      expect(problems.join(" ")).toContain("pull request 13 has no review thread left after the bot filter");
    }
  });
});
