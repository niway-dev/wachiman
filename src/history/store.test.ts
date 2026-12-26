import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { REVIEW_RESULT_V2 } from "../formats";
import { spawnGit } from "../evidence";
import { emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import {
  appendVerdict,
  forget,
  historyRoot,
  historySettings,
  prune,
  readRuns,
  readVerdicts,
  repositoryKey,
  writeLoopFile,
  writeRun,
} from "./store";
import { HISTORY_RUN_FORMAT, type HistoryRun } from "./types";

const temps: string[] = [];
const home = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-hist-home-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  removeTempRepos();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;
const DAY = 86_400_000;

function run(savedAt: string, firstIds: string[] = ["aaaaaaaaaa"], key = "r-12345678"): HistoryRun {
  return {
    format: HISTORY_RUN_FORMAT,
    savedAt,
    engine: { version: "0.0.0" },
    repository: { key, name: "r", keyedBy: "remote", remote: "https://github.com/o/r", path: "/x" },
    result: {
      format: REVIEW_RESULT_V2,
      change: { head: { sha: "1a2b3c4d5e6f".padEnd(40, "0") } },
      coverage: { reviewed: [], expected: [], skipped: [] },
      findings: [],
    } as any,
    tracking: firstIds.map((id) => ({ id, status: "new", firstId: id, firstHead: "h", runs: 1, reopened: 0, titleKey: "t" })),
    settled: [],
    unknown: 0,
    unknownIds: [],
  };
}

describe("historySettings", () => {
  test("off by default, on with --history or WACHIMAN_HISTORY=1", () => {
    expect(historySettings({}, false).enabled).toBe(false);
    expect(historySettings({}, true).enabled).toBe(true);
    expect(historySettings({ WACHIMAN_HISTORY: "1" }, false).enabled).toBe(true);
    expect(historySettings({ WACHIMAN_HISTORY: "0" }, false).enabled).toBe(false);
  });

  test("days defaults to 30, accepts 0, refuses a non-integer or a negative", () => {
    expect(historySettings({}, true).days).toBe(30);
    expect(historySettings({ WACHIMAN_HISTORY_DAYS: "0" }, true).days).toBe(0);
    expect(historySettings({ WACHIMAN_HISTORY_DAYS: "7" }, true).days).toBe(7);
    for (const bad of ["x", "-1", "1.5"]) {
      expect(() => historySettings({ WACHIMAN_HISTORY_DAYS: bad }, true)).toThrow(UsageError);
      expect(() => historySettings({ WACHIMAN_HISTORY_DAYS: bad }, true)).toThrow("WACHIMAN_HISTORY_DAYS");
    }
  });
});

describe("repositoryKey", () => {
  test("basename plus 8 hex of the normalised origin URL, credentials stripped", () => {
    const a = emptyRepo();
    git(a, "remote", "add", "origin", "https://me:ghp_x@GitHub.com/o/r.git/");
    const b = emptyRepo();
    git(b, "remote", "add", "origin", "https://github.com/o/r");
    const ka = repositoryKey(a);
    expect(ka.key).toBe(repositoryKey(b).key);
    expect(ka.key).toMatch(/^r-[0-9a-f]{8}$/);
    expect(ka.keyedBy).toBe("remote");
    expect(ka.remote).toBe("https://github.com/o/r");
    expect(JSON.stringify(ka)).not.toContain("ghp_x");
  });

  test("ssh and alias remotes are normalised to host and path", () => {
    const a = emptyRepo();
    git(a, "remote", "add", "origin", "git@github-csdev:o/r.git");
    const b = emptyRepo();
    git(b, "remote", "add", "origin", "ssh://git@github-csdev/o/r.git");
    expect(repositoryKey(a).key).toBe(repositoryKey(b).key);
    expect(repositoryKey(a).remote).toBe("ssh://github-csdev/o/r");
  });

  test("a credential never survives, even when the URL cannot be parsed", () => {
    const dir = emptyRepo();
    const runner = (url: string) => (args: string[], opts: { cwd: string; timeoutMs: number }) =>
      args[0] === "remote" ? { status: 0, stdout: `${url}\n`, stderr: "" } : spawnGit(args, opts);
    // The secrets contain a hyphen on purpose: the serialised key embeds the random alphanumeric temp
    // directory path, which can contain a short plain string such as "pw" by chance, and a hyphen cannot occur there.
    for (const [url, secret] of [
      ["alice-x:pw-s3cret@github.com:a/b.git", "pw-s3cret"],
      ["https://tok-s3cret@host:99999/a/b.git", "tok-s3cret"],
      ["https://alice-x:tok-s3cret@/a/b", "tok-s3cret"],
    ]) {
      const k = repositoryKey(dir, runner(url) as any);
      expect(JSON.stringify(k)).not.toContain(secret);
      expect(JSON.stringify(k)).not.toContain("alice-x");
    }
    // Unparseable: the key still comes from the stripped text, and no remote is stored.
    expect(repositoryKey(dir, runner("https://tok-s3cret@host:99999/a/b.git") as any).remote).toBeUndefined();
    expect(repositoryKey(dir, runner("alice-x:pw-s3cret@github.com:a/b.git") as any).remote).toBe("ssh://github.com/a/b");
  });

  test("without origin, the common git directory's real path keys it", () => {
    const dir = emptyRepo();
    git(dir, "commit", "-q", "--allow-empty", "-m", "x");
    const wt = join(home(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "other", wt);
    const k = repositoryKey(dir);
    expect(k.keyedBy).toBe("path");
    expect(k.remote).toBeUndefined();
    expect(repositoryKey(wt).key).toBe(k.key);
  });
});

describe("writeRun / readRuns", () => {
  test("creates the directories 0700 and the file 0600, atomically", () => {
    // `h` is the Wachiman home (`~/.wachiman`), which the first save creates too.
    const h = join(home(), ".wachiman");
    const root = historyRoot(h);
    const path = writeRun(root, run("2026-11-05T10:00:00.000Z"));
    expect(path).toMatch(/runs\/2026-11-05T10-00-00-000Z-[0-9a-f]{6}-1a2b3c4\.json$/);
    for (const d of [h, root, join(root, "r-12345678"), join(root, "r-12345678", "runs")]) expect(mode(d)).toBe(0o700);
    expect(mode(path)).toBe(0o600);
    expect(readdirSync(join(root, "r-12345678", "runs")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    const runs = readRuns(root, "r-12345678", () => {});
    expect(runs).toHaveLength(1);
    expect(runs[0].format).toBe("wachiman.history-run/1");
  });

  test("a distributed-repo run keeps its siblings and privateContext; a run saved before them still loads", () => {
    const root = historyRoot(home());
    const siblings = [
      {
        member: "desktop-app",
        repo: "acme/desktop-app",
        visibility: "private",
        contracts: ["brand-palette"],
        byHand: false,
        rule: "pinned",
        ruleSource: "default",
        readAs: "pinned",
        sha: "a".repeat(40),
        paths: ["Assets/palette.json"],
        status: "read",
        droppedSymlinks: [],
        droppedSubmodules: [],
      },
    ];
    const withSiblings = run("2026-11-05T11:00:00.000Z");
    (withSiblings.result as any).siblings = siblings;
    (withSiblings.result as any).privateContext = { members: ["desktop-app"] };
    (withSiblings.result as any).removedSiblingReferences = 2;
    writeRun(root, withSiblings);
    // An older record: no distributed fields at all, and a run whose result is still /1.
    writeRun(root, run("2026-11-05T10:00:00.000Z"));
    const old = run("2026-11-05T09:00:00.000Z");
    (old.result as any).format = "wachiman.review-result/1";
    writeFileSync(join(root, "r-12345678", "runs", "2026-11-05T09-00-00-000Z-old.json"), JSON.stringify(old));

    const runs = readRuns(root, "r-12345678", (line) => {
      throw new Error(`unexpected warning: ${line}`);
    });
    expect(runs).toHaveLength(3);
    const [oldest, plain, distributed] = runs;
    expect(distributed.result.siblings).toEqual(siblings as any);
    expect(distributed.result.privateContext).toEqual({ members: ["desktop-app"] });
    expect(distributed.result.removedSiblingReferences).toBe(2);
    for (const r of [oldest, plain]) {
      expect(r.result.siblings).toBeUndefined();
      expect(r.result.privateContext).toBeUndefined();
    }
  });

  test("every save tightens the history root and the repository directories to 0700", () => {
    const h = join(home(), ".wachiman");
    const root = historyRoot(h);
    const dirs = [root, join(root, "r-12345678"), join(root, "r-12345678", "runs")];
    for (const d of dirs) mkdirSync(d, { recursive: true, mode: 0o755 });
    for (const d of dirs) chmodSync(d, 0o755);
    chmodSync(h, 0o755);
    writeRun(root, run("2026-11-05T10:00:00.000Z"));
    for (const d of dirs) expect(mode(d)).toBe(0o700);
    // Only the history is the tool's to tighten: ~/.wachiman itself, which holds other things, is not touched.
    expect(mode(h)).toBe(0o755);
  });

  test("runs come back in savedAt order", () => {
    const root = historyRoot(home());
    writeRun(root, run("2026-11-05T12:00:00.000Z", ["cccccccccc"]));
    writeRun(root, run("2026-11-05T10:00:00.000Z", ["aaaaaaaaaa"]));
    writeRun(root, run("2026-11-05T11:00:00.000Z", ["bbbbbbbbbb"]));
    expect(readRuns(root, "r-12345678", () => {}).map((r) => r.tracking[0].firstId)).toEqual(["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"]);
  });

  test("two runs in the same millisecond at one head keep two files", () => {
    const root = historyRoot(home());
    const first = writeRun(root, run("2026-11-05T10:00:00.000Z", ["aaaaaaaaaa"]));
    const second = writeRun(root, run("2026-11-05T10:00:00.000Z", ["bbbbbbbbbb"]));
    expect(second).not.toBe(first);
    expect(
      readRuns(root, "r-12345678", () => {})
        .map((r) => r.tracking[0].firstId)
        .sort(),
    ).toEqual(["aaaaaaaaaa", "bbbbbbbbbb"]);
  });

  test("a write that fails leaves no temporary file behind", () => {
    const root = historyRoot(home());
    const path = writeLoopFile(root, "r-12345678", "feat/x", { round: 1 });
    rmSync(path);
    // A directory with something in it cannot be renamed over, so the last step of the write fails.
    mkdirSync(join(path, "inside"), { recursive: true });
    expect(() => writeLoopFile(root, "r-12345678", "feat/x", { round: 2 })).toThrow();
    expect(readdirSync(join(root, "r-12345678", "loops")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  test("a run file that vanishes after the listing is skipped without a warning", () => {
    const root = historyRoot(home());
    writeRun(root, run("2026-11-05T10:00:00.000Z"));
    const dir = join(root, "r-12345678", "runs");
    // Listed by the directory read and gone when opened, as after another process's prune.
    symlinkSync(join(dir, "gone"), join(dir, "vanished.json"));
    const warnings: string[] = [];
    expect(readRuns(root, "r-12345678", (l) => warnings.push(l))).toHaveLength(1);
    expect(warnings).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.includes(".unreadable-"))).toEqual([]);
  });

  test("a file that is not JSON is moved aside with a warning and the rest is read", () => {
    const root = historyRoot(home());
    writeRun(root, run("2026-11-05T10:00:00.000Z"));
    const dir = join(root, "r-12345678", "runs");
    writeFileSync(join(dir, "a.json"), "not json");
    const warnings: string[] = [];
    expect(readRuns(root, "r-12345678", (l) => warnings.push(l))).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    const names = readdirSync(dir);
    expect(names.filter((n) => /^a\.json\.unreadable-\d+$/.test(n))).toHaveLength(1);
    expect(names).not.toContain("a.json");
    expect(readRuns(root, "r-12345678", (l) => warnings.push(l))).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  test("a file of another format version is skipped with a warning and left in place", () => {
    const root = historyRoot(home());
    writeRun(root, run("2026-11-05T10:00:00.000Z"));
    const dir = join(root, "r-12345678", "runs");
    const foreign = JSON.stringify({ ...run("2026-11-05T09:00:00.000Z"), format: "wachiman.history-run/2" });
    writeFileSync(join(dir, "b.json"), foreign);
    const warnings: string[] = [];
    expect(readRuns(root, "r-12345678", (l) => warnings.push(l))).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("wachiman.history-run/2");
    expect(readFileSync(join(dir, "b.json"), "utf8")).toBe(foreign);
    expect(readdirSync(dir).filter((n) => n.includes(".unreadable-"))).toEqual([]);
  });

  test("a run that embeds result /1 is read as /2: unverified findings, origin unknown", () => {
    const root = historyRoot(home());
    const old: any = run("2026-11-05T09:00:00.000Z");
    old.result = {
      ...old.result,
      format: "wachiman.review-result/1",
      findings: [{ path: "src/a.ts", line: 3, severity: "fix", topic: "bug", confidence: "high", title: "T", body: "B", anchor: "diff" }],
    };
    const dir = join(root, "r-12345678", "runs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "old.json"), JSON.stringify(old));
    const [read] = readRuns(root, "r-12345678", () => {});
    expect(read.result.format).toBe(REVIEW_RESULT_V2);
    expect(read.result.findings[0]).toMatchObject({
      anchor: "diff",
      origin: "unknown",
      tier: "Important",
      verification: { status: "unverified", checked: [] },
    });
  });

  test("a run that embeds a result version this engine does not know is skipped and left in place", () => {
    const root = historyRoot(home());
    const dir = join(root, "r-12345678", "runs");
    mkdirSync(dir, { recursive: true });
    const future = JSON.stringify({ ...run("2026-11-05T09:00:00.000Z"), result: { format: "wachiman.review-result/9" } });
    writeFileSync(join(dir, "future.json"), future);
    const warnings: string[] = [];
    expect(readRuns(root, "r-12345678", (l) => warnings.push(l))).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("wachiman.review-result/9");
    expect(readFileSync(join(dir, "future.json"), "utf8")).toBe(future);
    expect(readdirSync(dir).filter((n) => n.includes(".unreadable-"))).toEqual([]);
  });
});

describe("structurally invalid run files", () => {
  const broken = (mutate: (r: any) => void) => {
    const r: any = JSON.parse(JSON.stringify(run("2026-11-05T09:00:00.000Z")));
    mutate(r);
    return r;
  };
  test("a right-format file missing settled, head.sha or coverage is moved aside; a missing unknownIds defaults to []", () => {
    const root = historyRoot(home());
    writeRun(root, run("2026-11-05T10:00:00.000Z"));
    const dir = join(root, "r-12345678", "runs");
    const cases: Record<string, (r: any) => void> = {
      "settled.json": (r) => delete r.settled,
      "sha.json": (r) => delete r.result.change.head.sha,
      "coverage.json": (r) => delete r.result.coverage,
      "tracking.json": (r) => (r.tracking = [null]),
    };
    for (const [name, mutate] of Object.entries(cases)) writeFileSync(join(dir, name), JSON.stringify(broken(mutate)));
    const noIds = broken((r) => delete r.unknownIds);
    writeFileSync(join(dir, "ids.json"), JSON.stringify(noIds));
    const warnings: string[] = [];
    const runs = readRuns(root, "r-12345678", (l) => warnings.push(l));
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.savedAt.startsWith("2026-11-05T09"))!.unknownIds).toEqual([]);
    expect(warnings).toHaveLength(4);
    expect(readdirSync(dir).filter((n) => n.includes(".unreadable-"))).toHaveLength(4);
  });
});

describe("prune", () => {
  test("deletes runs older than the limit and the verdicts that no longer resolve", () => {
    const root = historyRoot(home());
    const now = new Date("2026-11-05T12:00:00.000Z");
    writeRun(root, run(new Date(now.getTime() - 31 * DAY).toISOString(), ["oldoldoldo"]));
    writeRun(root, run(new Date(now.getTime() - 1 * DAY).toISOString(), ["newnewnewn"]));
    appendVerdict(root, "r-12345678", { at: "t", firstId: "oldoldoldo", verdict: "wrong" });
    appendVerdict(root, "r-12345678", { at: "t", firstId: "newnewnewn", verdict: "correct" });
    const removed = prune(root, "r-12345678", 30, () => now);
    expect(removed.runs).toHaveLength(1);
    expect(removed.verdicts).toBe(1);
    expect(readRuns(root, "r-12345678", () => {})).toHaveLength(1);
    expect([...readVerdicts(root, "r-12345678").keys()]).toEqual(["newnewnewn"]);
    expect(mode(join(root, "r-12345678", "verdicts.jsonl"))).toBe(0o600);
  });

  test("an orphan verdict is dropped only when it is older than the limit or its time cannot be read", () => {
    const root = historyRoot(home());
    const now = new Date("2026-11-05T12:00:00.000Z");
    const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
    writeRun(root, run(ago(31), ["oldoldoldo"]));
    // A verdict of a run another worktree is saving now: no run here resolves its id yet.
    appendVerdict(root, "r-12345678", { at: ago(0), firstId: "recentrece", verdict: "wrong" });
    appendVerdict(root, "r-12345678", { at: ago(31), firstId: "stalestale", verdict: "wrong" });
    appendVerdict(root, "r-12345678", { at: "t", firstId: "nodatenoda", verdict: "wrong" });
    expect(prune(root, "r-12345678", 30, () => now).verdicts).toBe(2);
    expect([...readVerdicts(root, "r-12345678").keys()]).toEqual(["recentrece"]);
  });

  test("0 keeps everything", () => {
    const root = historyRoot(home());
    writeRun(root, run("2000-01-01T00:00:00.000Z"));
    expect(prune(root, "r-12345678", 0, () => new Date())).toEqual({ runs: [], verdicts: 0 });
    expect(readRuns(root, "r-12345678", () => {})).toHaveLength(1);
  });
});

describe("verdicts", () => {
  test("appends one JSON line, 0600, and the last line for an id wins", () => {
    const root = historyRoot(home());
    appendVerdict(root, "r-12345678", { at: "1", firstId: "aaaaaaaaaa", verdict: "wrong", reason: "x" });
    appendVerdict(root, "r-12345678", { at: "2", firstId: "aaaaaaaaaa", verdict: "correct" });
    const path = join(root, "r-12345678", "verdicts.jsonl");
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
    expect(mode(path)).toBe(0o600);
    expect(readVerdicts(root, "r-12345678").get("aaaaaaaaaa")?.verdict).toBe("correct");
  });
});

describe("forget", () => {
  test("removes one key's directory, or the whole history, and never a claude-* profile", () => {
    const h = join(home(), ".wachiman");
    const profile = join(h, "claude-isolated");
    mkdirSync(profile, { recursive: true });
    const root = historyRoot(h);
    writeRun(root, run("2026-11-05T10:00:00.000Z", ["aaaaaaaaaa"], "one-11111111"));
    writeRun(root, run("2026-11-05T10:00:00.000Z", ["bbbbbbbbbb"], "two-22222222"));
    expect(forget(root, "one-11111111")).toEqual([join(root, "one-11111111")]);
    expect(existsSync(join(root, "one-11111111"))).toBe(false);
    expect(existsSync(join(root, "two-22222222"))).toBe(true);
    expect(existsSync(profile)).toBe(true);
    expect(forget(root)).toEqual([root]);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(profile)).toBe(true);
    expect(forget(root)).toEqual([]);
    expect(() => forget(root, "../claude-isolated")).toThrow();
  });
});
