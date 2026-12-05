/**
 * The `seed` evidence source (spec AC5, ADR 0075 decision 1): evidence lines, proposability, `memory add
 * --source seed` and `propose --from-personal`. No model, no network.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { repositoryKey } from "../history/store";
import { parseMemoryFile } from "./entries";
import {
  candidateProblem,
  evidenceLine,
  newCandidate,
  parseEvidenceLine,
  proposability,
  readCandidate,
  renderEntry,
  withEvidence,
  type Evidence,
  type SeedKind,
} from "./candidates";
import { checkMemory, runMemory } from "./command";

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

const FIELDS = { kind: "convention", scope: "src/**", rule: "Prefer named exports.", why: "Renames then show up in every importer." };
const DATE = "2026-11-18";
const seedPr = (seed: SeedKind, pr: number, extra: Partial<Evidence> = {}): Evidence => ({
  date: DATE,
  source: "seed",
  seed,
  pr,
  agent: false,
  ...extra,
});
const seedFile = (file: string): Evidence => ({ date: DATE, source: "seed", seed: "file", file, agent: false });

describe("seed evidence lines (AC5)", () => {
  const cases: [Evidence, string][] = [
    [seedFile("docs/adr/0056-x.md"), "2026-11-18 seed from a file, file docs/adr/0056-x.md"],
    [seedPr("fixed", 12), "2026-11-18 seed from a fixed finding, pull request 12"],
    [seedPr("rejected", 13), "2026-11-18 seed from a rejected finding, pull request 13"],
    [seedPr("operator-instruction", 14), "2026-11-18 seed from an operator instruction, pull request 14"],
    [seedPr("instruction", 15), "2026-11-18 seed from an instruction, pull request 15"],
    [seedPr("rejected", 16, { agent: true }), "2026-11-18 seed from a rejected finding, pull request 16, written by an agent"],
    [{ ...seedFile("a b/c.md"), agent: true }, "2026-11-18 seed from a file, file a b/c.md, written by an agent"],
  ];
  for (const [evidence, line] of cases) {
    test(`writes and reads back: ${line}`, () => {
      expect(evidenceLine(evidence)).toBe(line);
      expect(parseEvidenceLine(line)).toEqual(evidence);
    });
  }

  test("existing evidence lines keep parsing, and a seed line that names the wrong reference is not one this tool writes", () => {
    expect(parseEvidenceLine("2026-11-18 operator instruction, pull request 709")).toEqual({
      date: DATE,
      source: "instruction",
      agent: false,
      pr: 709,
    });
    expect(parseEvidenceLine("2026-11-18 finding fixed, branch feat/x")).toMatchObject({ source: "fixed", branch: "feat/x" });
    expect(parseEvidenceLine("2026-11-18 seed from a file, pull request 3")).toBeUndefined();
    expect(parseEvidenceLine("2026-11-18 seed from a fixed finding, file a.md")).toBeUndefined();
    expect(parseEvidenceLine("2026-11-18 seed from a fixed finding, branch b")).toBeUndefined();
    expect(parseEvidenceLine("2026-11-18 finding fixed, file a.md")).toBeUndefined();
  });

  test("an entry with seed evidence reads back through memory check's parser and the candidate stays valid", () => {
    const c = withEvidence(newCandidate(FIELDS, seedFile("docs/adr/0056-x.md"), DATE), [seedPr("fixed", 12)]);
    expect(candidateProblem(c)).toBeUndefined();
    const parsed = parseMemoryFile("index.md", renderEntry(c));
    expect(parsed.problems).toEqual([]);
    expect(checkMemory({ files: { "index.md": `# Memory\n\n${renderEntry(c)}` }, repoFiles: ["src/a.ts"], settings: undefined })).toEqual(
      [],
    );
    expect(parsed.entries[0].evidence).toEqual([
      "2026-11-18 seed from a file, file docs/adr/0056-x.md",
      "2026-11-18 seed from a fixed finding, pull request 12",
    ]);
  });
});

describe("seed proposability (AC5, ADR 0075 decision 1)", () => {
  const conv = (...evidence: Evidence[]) =>
    evidence.slice(1).reduce((c, e) => withEvidence(c, [e]), newCandidate(FIELDS, evidence[0], DATE));
  const exception = (...evidence: Evidence[]) =>
    evidence.slice(1).reduce((c, e) => withEvidence(c, [e]), newCandidate({ ...FIELDS, kind: "exception" }, evidence[0], DATE));

  test("a file, or an operator instruction, is enough alone", () => {
    expect(proposability(conv(seedFile("docs/adr/1.md")), 2).proposable).toBe(true);
    expect(proposability(conv(seedPr("operator-instruction", 5)), 2).proposable).toBe(true);
    expect(proposability(exception(seedFile("docs/adr/1.md")), 2).proposable).toBe(true);
  });

  test("fixed, rejected and a plain instruction need min_evidence different pull requests", () => {
    for (const kind of ["fixed", "rejected", "instruction"] as const) {
      expect(proposability(conv(seedPr(kind, 1)), 2)).toMatchObject({ proposable: false, distinct: 1 });
      expect(proposability(conv(seedPr(kind, 1), seedPr(kind, 1)), 2).proposable).toBe(false);
      expect(proposability(conv(seedPr(kind, 1), seedPr(kind, 2)), 2).proposable).toBe(true);
    }
    expect(proposability(conv(seedPr("rejected", 1), seedPr("instruction", 2)), 2).proposable).toBe(true);
  });

  test("a fix supports only a convention: a fixed-only exception is refused", () => {
    const q = proposability(exception(seedPr("fixed", 1), seedPr("fixed", 2)), 2);
    expect(q.proposable).toBe(false);
    expect(q.why).toContain("a fix supports only a convention");
    expect(proposability(exception(seedPr("fixed", 1), seedPr("rejected", 2)), 2).proposable).toBe(false);
    expect(proposability(exception(seedPr("rejected", 1), seedPr("rejected", 2)), 2).proposable).toBe(true);
  });
});

function setup(deps = {}) {
  const repo = branchRepo();
  const home = temp("wachiman-seed-ev-home-");
  const run = (...argv: string[]) => {
    let stdout = "";
    let stderr = "";
    let code: number;
    try {
      code = runMemory(
        argv,
        repo.dir,
        { stdout: (t) => (stdout += t), stderr: (l) => (stderr += `${l}\n`) },
        { env: { WACHIMAN_HOME: home }, now: () => new Date("2026-11-18T10:00:00Z"), deps },
      );
    } catch (error) {
      code = 2;
      stderr += (error as Error).message;
    }
    return { code, stdout, stderr };
  };
  return { repo, home, run, key: repositoryKey(repo.dir).key };
}

const ADD = [
  "add",
  "--kind",
  "convention",
  "--scope",
  "src/**",
  "--rule",
  "Prefer named exports.",
  "--why",
  "Renames then show in every importer.",
  "--source",
  "seed",
];
const ADD_INSTRUCTION = ["add", "--kind", "convention", "--scope", "src/**", "--rule", "Weak rule.", "--why", "Because."];

describe("memory add --source seed (AC5)", () => {
  test("repeatable --seed-file and --seed-pr write one evidence line per item", () => {
    const s = setup();
    const r = s.run(...ADD, "--seed-file", "docs/adr/0056-x.md", "--seed-pr", "12=fixed", "--seed-pr", "13=rejected");
    expect(r.code).toBe(0);
    const id = r.stdout.match(/candidate ([0-9a-f]{7}) saved/)![1];
    expect(r.stdout).toContain("proposable");
    const shown = s.run("show", id).stdout;
    expect(shown).toContain("  - 2026-11-18 seed from a file, file docs/adr/0056-x.md\n");
    expect(shown).toContain("  - 2026-11-18 seed from a fixed finding, pull request 12\n");
    expect(shown).toContain("  - 2026-11-18 seed from a rejected finding, pull request 13\n");
    expect(readCandidate(s.home, s.key, id)!.evidence).toHaveLength(3);
  });

  test("--file keeps meaning the entry-fields file, next to --seed-file", () => {
    const s = setup();
    const fields = join(temp("wachiman-seed-fields-"), "entry.json");
    writeFileSync(fields, JSON.stringify(FIELDS));
    const r = s.run("add", "--file", fields, "--source", "seed", "--seed-file", "docs/adr/1.md");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("saved: Prefer named exports.");
  });

  test("one rejected finding is saved but not proposable; two pull requests are", () => {
    const s = setup();
    const one = s.run(...ADD, "--seed-pr", "12=rejected");
    expect(one.code).toBe(0);
    expect(one.stdout).toContain("not proposable yet");
    const id = one.stdout.match(/candidate ([0-9a-f]{7}) saved/)![1];
    expect(s.run("propose", id, "--personal").code).toBe(1);
    expect(s.run(...ADD, "--seed-pr", "13=rejected").stdout).toContain("proposable: show it");
  });

  test("a fix cannot support an exception, bad items and missing items are usage errors", () => {
    const s = setup();
    const exception = ["add", "--kind", "exception", "--scope", "src/**", "--rule", "r", "--why", "w", "--source", "seed"];
    expect(s.run(...exception, "--seed-pr", "1=fixed").stderr).toContain("A fix supports only a convention");
    expect(s.run(...ADD, "--seed-pr", "1=maybe").code).toBe(2);
    expect(s.run(...ADD, "--seed-pr", "x=fixed").code).toBe(2);
    expect(s.run(...ADD, "--seed-pr", "0=fixed").code).toBe(2);
    expect(s.run(...ADD, "--seed-file", "/etc/passwd").code).toBe(2);
    expect(s.run(...ADD, "--seed-file", "../x.md").code).toBe(2);
    expect(s.run(...ADD).stderr).toContain("--source seed needs at least one");
    expect(s.run(...ADD, "--seed-file", "a.md", "--pr", "3").code).toBe(2);
    expect(s.run(...ADD, "--seed-file", "a.md", "--finding", "x").code).toBe(2);
    const plain = ["add", "--kind", "convention", "--scope", "src/**", "--rule", "r", "--why", "w", "--pr", "3"];
    expect(s.run(...plain, "--seed-file", "a.md").stderr).toContain("--source seed");
  });
});

describe("propose --from-personal with seed evidence (AC5)", () => {
  function world() {
    const bare = temp("wachiman-seed-origin-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    const pulls = { list: () => [], createDraft: () => "https://example.test/pr/1" };
    const s = setup({ teamMemory: () => false, pulls });
    git(s.repo.dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    git(s.repo.dir, "config", `url.${bare}.insteadOf`, "https://github.com/acme/widgets.git");
    git(s.repo.dir, "push", "-q", "origin", "main");
    for (const [k, v] of [
      ["user.name", "ana"],
      ["user.email", "ana@example.com"],
      ["commit.gpgsign", "false"],
    ])
      git(s.repo.dir, "config", k, v);
    return { ...s, bare };
  }
  const personalOf = (home: string) => readFileSync(join(home, "memory", "github.com", "acme", "widgets", "index.md"), "utf8");

  test("an entry whose seed evidence does not meet the rule is refused, and one that does is sent", () => {
    const w = world();
    // `propose` refuses a candidate below the rule, so the weak entry is recorded with an instruction and its evidence line is
    // then swapped for a single seed line, as an edited personal file would have it.
    const weak = w.run(...ADD_INSTRUCTION, "--pr", "1");
    const weakId = weak.stdout.match(/candidate ([0-9a-f]{7}) saved/)![1];
    expect(w.run("propose", weakId, "--personal").code).toBe(0);
    const text = personalOf(w.home);
    const swapped = text.replace(
      / {2}- 2026-11-18 operator instruction, pull request 1\n/,
      "  - 2026-11-18 seed from a rejected finding, pull request 1\n",
    );
    expect(swapped).not.toBe(text);
    writeFileSync(join(w.home, "memory", "github.com", "acme", "widgets", "index.md"), swapped);
    const refused = w.run("propose", "--from-personal");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`${weakId}`);
    expect(refused.stderr).toContain("not proposable");
    expect(git(w.bare, "branch", "--list", "wachiman/memory")).toBe("");
    // The same entry with a file at the base commit as its evidence is enough alone, so it is sent.
    const file = swapped.replace("seed from a rejected finding, pull request 1", "seed from a file, file docs/adr/0056-x.md");
    writeFileSync(join(w.home, "memory", "github.com", "acme", "widgets", "index.md"), file);
    const sent = w.run("propose", "--from-personal");
    expect(sent.stderr).toBe("");
    expect(sent.code).toBe(0);
    expect(git(w.bare, "show", "refs/heads/wachiman/memory:.wachiman/memory/index.md")).toContain(
      "seed from a file, file docs/adr/0056-x.md",
    );
  });
});
