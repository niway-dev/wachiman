import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toResultV1 } from "./formats";
import { parseLocalArgs } from "./local";
import { entryId } from "./memory/entries";
import { repositoryKey } from "./history/store";
import { A_BASE, A_HEAD, type BranchRepo, branchRepo, commit, emptyRepo, git } from "../test/support/temp-repo";
import { personalMemoryDir } from "./memory/personal";
import { recordChoice } from "./telemetry/consent";
import { readMemoryUse } from "./memory/hygiene";
import { beyondUsageLog, cli, local, removeLocalTemps, sha7, stubs, temp, type Variant } from "../test/support/local-cli";

// Removing every temp repo of the file can take longer than Bun's 5 s default hook timeout on a
// loaded CI runner (shard 1 hit "a beforeEach/afterEach hook timed out" here after 8.8 s).
afterAll(removeLocalTemps, 60_000);

describe("--history", () => {
  const A_FIXED = A_HEAD.replace("export const b = 20;", "export const b = 21;");
  const runFiles = (home: string) => {
    const root = join(home, ".wachiman", "history");
    if (!existsSync(root)) return [];
    return readdirSync(root).flatMap((key) => {
      const dir = join(root, key, "runs");
      return existsSync(dir) ? readdirSync(dir).map((n) => join(dir, n)) : [];
    });
  };
  const mode = (path: string) => statSync(path).mode & 0o777;

  test("without the flag, nothing under ~/.wachiman is created or read but the usage log", () => {
    const home = temp("wachiman-home-");
    const r = local("ok", [], { HOME: home });
    expect(r.code).toBe(0);
    expect(beyondUsageLog(join(home, ".wachiman"))).toEqual([]);

    const runs = join(home, ".wachiman", "history", "x", "runs");
    mkdirSync(runs, { recursive: true });
    const file = join(runs, "2026-11-01T10-00-00-000Z-aaaaaaa.json");
    writeFileSync(file, "{}");
    const old = new Date("2026-11-01T10:00:00Z");
    utimesSync(file, old, old);
    utimesSync(runs, old, old);
    const before = { file: statSync(file).mtimeMs, dir: statSync(runs).mtimeMs, listing: readdirSync(runs) };
    const again = local("ok", [], { HOME: home });
    expect(again.code).toBe(0);
    expect(statSync(file).mtimeMs).toBe(before.file);
    expect(statSync(runs).mtimeMs).toBe(before.dir);
    expect(readdirSync(runs)).toEqual(before.listing);
    expect(again.stdout).not.toContain("· id ");
    expect(again.stdout).not.toContain("Since the last run");
    expect(again.stderr).not.toContain("history:");
  }, 30_000);

  test("--history saves one run file, 0600, whose result is the JSON sink's output", () => {
    const r = local("ok", ["--history", "--format", "json", "--result-version", "1"]);
    expect(r.code).toBe(0);
    const files = runFiles(r.home);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/runs\/.+-[0-9a-f]{7}\.json$/);
    expect(mode(files[0])).toBe(0o600);
    expect(mode(join(r.home, ".wachiman", "history"))).toBe(0o700);
    const saved = JSON.parse(readFileSync(files[0], "utf8"));
    expect(saved.format).toBe("wachiman.history-run/1");
    // The history keeps the full /2 result; the JSON sink writes its /1 form for a committed change.
    expect(saved.result.format).toBe("wachiman.review-result/2");
    expect(toResultV1(saved.result)).toEqual(JSON.parse(r.stdout));
    expect(saved.tracking).toHaveLength(1);
    expect(saved.tracking[0].status).toBe("new");
  }, 30_000);

  test("WACHIMAN_HISTORY=1 is the same switch", () => {
    const r = local("ok", [], { WACHIMAN_HISTORY: "1" });
    expect(r.code).toBe(0);
    expect(runFiles(r.home)).toHaveLength(1);
    expect(r.stdout).toContain("· id ");
  }, 30_000);

  test("the prompts are byte-identical with and without --history", () => {
    const repo = branchRepo();
    const without = local("ok", [], {}, repo);
    const withHistory = local("ok", ["--history"], {}, repo);
    expect(without.read("prompt")).toBeDefined();
    // Each run's scratch directory has a random name; nothing else may differ.
    const scrub = (text: string) => text.replace(/(wachiman-review|wachiman-snapshot)-[A-Za-z0-9]+/g, "$1-X");
    expect(scrub(withHistory.read("prompt") as string)).toBe(scrub(without.read("prompt") as string));
    expect(
      withHistory
        .read("args")
        ?.split("\n")
        .filter((a) => !a.startsWith("/")),
    ).toEqual(
      without
        .read("args")
        ?.split("\n")
        .filter((a) => !a.startsWith("/")),
    );
  }, 30_000);

  test("--format json on stdout is unchanged with --history, and the block goes to stderr", () => {
    const repo = branchRepo();
    const without = local("ok", ["--format", "json", "--result-version", "1"], {}, repo);
    const withHistory = local("ok", ["--history", "--format", "json", "--result-version", "1"], {}, repo);
    const strip = (text: string) => {
      const r = JSON.parse(text);
      delete r.change.snapshot;
      delete r.execution.durationMs;
      for (const b of r.batches ?? []) delete b.durationMs;
      return r;
    };
    expect(strip(withHistory.stdout)).toEqual(strip(without.stdout));
    expect(withHistory.stdout).not.toContain("tracking");
    expect(withHistory.stderr).toContain("Since the last run: this is the first saved run of this repository.");
    expect(without.stderr).not.toContain("Since the last run");
  }, 30_000);

  test("--format json prints this run's labels and ids on stderr, before the settled block", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const first = local("ok", ["--history", "--format", "json"], { HOME: home }, repo);
    expect(first.stderr).toMatch(/This run \(history\):\n  new  src\/a\.ts:2  T  \(id [0-9a-f]{10}\)\n/);
    const second = local("ok", ["--history", "--format", "json"], { HOME: home }, repo);
    const id = (text: string) => text.match(/\(id ([0-9a-f]{10})\)/)?.[1];
    expect(second.stderr).toContain(`open since ${sha7(repo.head)}, 2 runs  src/a.ts:2  T  (id `);
    expect(id(second.stderr)).toBe(id(first.stderr));
    expect(second.stderr.indexOf("This run (history):")).toBeLessThan(second.stderr.indexOf("Since the last run"));
    expect(second.stdout).not.toContain("This run");
    expect(JSON.parse(second.stdout).format).toBe("wachiman.review-result/2");
  }, 30_000);

  test("--result-version 2 with --history prints an id on every finding, the one `history --verdict` accepts; /1 and a run without history carry none", async () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const two = local("ok", ["--history", "--format", "json", "--result-version", "2"], { HOME: home }, repo);
    expect(two.code).toBe(0);
    const findings = JSON.parse(two.stdout).findings as { id?: string }[];
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) expect(f.id).toMatch(/^[0-9a-f]{10}$/);
    const { validate } = await import("../test/support/json-schema");
    const v2 = JSON.parse(readFileSync(join(import.meta.dir, "../docs/formats/review-result.v2.schema.json"), "utf8"));
    expect(validate(v2, JSON.parse(two.stdout))).toEqual([]);
    // The same id the stderr block prints, and the one the verdict command accepts.
    expect(two.stderr).toContain(`(id ${findings[0].id})`);
    const whome = join(home, ".wachiman");
    const verdict = Bun.spawnSync(
      [process.execPath, cli, "history", "--repo-dir", repo.dir, "--verdict", findings[0].id!, "wrong", "--reason", "test"],
      {
        env: { PATH: process.env.PATH ?? "", HOME: home, WACHIMAN_HOME: whome, USER: "dev" },
        stdin: "ignore",
      },
    );
    expect(verdict.exitCode).toBe(0);
    expect(verdict.stdout.toString()).toContain(`Recorded: ${findings[0].id} is wrong.`);
    // A second run keeps the first id.
    const again = local("ok", ["--history", "--format", "json", "--result-version", "2"], { HOME: home }, repo);
    expect(JSON.parse(again.stdout).findings[0].id).toBe(findings[0].id);
    // /1 is unchanged, and without history there is no id.
    const one = local("ok", ["--history", "--format", "json", "--result-version", "1"], { HOME: home }, repo);
    expect(JSON.parse(one.stdout).findings.every((f: object) => !("id" in f))).toBe(true);
    const bare = local("ok", ["--format", "json", "--result-version", "2"], {}, repo);
    expect(JSON.parse(bare.stdout).findings.every((f: object) => !("id" in f))).toBe(true);
  }, 60_000);

  test("a second run labels the finding open since the first head, with its id", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const first = local("ok", ["--history"], { HOME: home }, repo);
    expect(first.stdout).toMatch(/src\/a\.ts:2  Should · 🟠🐛 Fix · bug: T \(confidence high\)  new · id [0-9a-f]{10}\n/);
    const second = local("ok", ["--history"], { HOME: home }, repo);
    expect(second.code).toBe(0);
    expect(second.stdout).toMatch(new RegExp(`open since ${sha7(repo.head)} · 2 runs · id [0-9a-f]{10}\\n`));
    expect(second.stdout).toContain(`Since the last run (${sha7(repo.head)}, `);
    expect(runFiles(home)).toHaveLength(2);
    const id = (text: string) => text.match(/· id ([0-9a-f]{10})/)?.[1];
    expect(id(second.stdout)).toBe(id(first.stdout));
  }, 30_000);

  test("a finding absent after its line changed is probably-fixed; unchanged, not-repeated", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    local("ok", ["--history"], { HOME: home }, repo);
    commit(repo.dir, { "src/a.ts": A_FIXED }, "fix");
    const fixed = local("none", ["--history"], { HOME: home }, repo);
    expect(fixed.code).toBe(0);
    expect(fixed.stdout).toMatch(/probably fixed  src\/a\.ts:2  T  \(id [0-9a-f]{10}\)/);
    expect(fixed.stdout).not.toContain("not repeated");

    const home2 = temp("wachiman-home-");
    const repo2 = branchRepo();
    local("ok", ["--history"], { HOME: home2 }, repo2);
    const same = local("none", ["--history"], { HOME: home2 }, repo2);
    expect(same.stdout).toMatch(/not repeated  src\/a\.ts:2  T  \(id [0-9a-f]{10}\)/);
    expect(same.stdout).not.toContain("probably fixed");
  }, 30_000);

  test("a scoped run and a quota stop leave the finding unknown", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    local("ok", ["--history"], { HOME: home }, repo);
    const scoped = local("none", ["--history", "src/b.ts"], { HOME: home }, repo);
    expect(scoped.code).toBe(0);
    expect(scoped.stdout).toMatch(/unknown +1 finding\(s\) in files this run did not review/);
    expect(scoped.stdout).not.toContain("probably fixed");
    expect(scoped.stdout).not.toContain("not repeated");

    const quota = local("quota", ["--history"], { HOME: home }, repo);
    expect(quota.stdout).toMatch(/unknown +1 finding\(s\) in files this run did not review/);
    expect(quota.stdout).not.toContain("probably fixed");
  }, 30_000);

  test("WACHIMAN_HISTORY_DAYS prunes old runs at save time, and a bad value exits 2 before any call", () => {
    const home = temp("wachiman-home-");
    const repo = branchRepo();
    const first = local("ok", ["--history"], { HOME: home }, repo);
    const [file] = runFiles(home);
    const old = JSON.parse(readFileSync(file, "utf8"));
    old.savedAt = new Date(Date.now() - 40 * 86_400_000).toISOString();
    writeFileSync(file, JSON.stringify(old));
    const second = local("ok", ["--history"], { HOME: home }, repo);
    expect(second.code).toBe(0);
    const files = runFiles(home);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(file);
    expect(first.code).toBe(0);

    const bad = local("ok", ["--history"], { HOME: home, WACHIMAN_HISTORY_DAYS: "x" }, repo);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("WACHIMAN_HISTORY_DAYS");
    expect(bad.calls()).toEqual([]);
    expect(runFiles(home)).toHaveLength(1);
  }, 30_000);

  test("Ctrl-C saves nothing", () => {
    const r = local("interrupt", ["--history"], { WACHIMAN_BATCH_LINES: "1" });
    expect(r.code).toBe(130);
    expect(runFiles(r.home)).toEqual([]);
  }, 30_000);

  test("a failure to save is a warning, and the report is still printed", () => {
    const home = temp("wachiman-home-");
    writeFileSync(join(home, ".wachiman"), "a file where the directory should go");
    const r = local("ok", ["--history"], { HOME: home });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("history: this run was not saved");
    expect(r.stdout).toContain("src/a.ts:2");
  }, 30_000);
});

describe("--no-memory", () => {
  const INDEX =
    "# Memory\n\n### 4c1e9a2 Prefer named exports\n\n- kind: convention\n- scope: src/**\n- rule: Prefer named exports in src.\n- why: Renames show up in every importer.\n- evidence:\n  - 2026-11-18 operator instruction, pull request 1\n- added: 2026-11-18\n";
  /** The same two commits twice: the base commit holds a memory folder, or it does not. */
  function repoWith(memory: boolean): BranchRepo {
    const dir = emptyRepo();
    commit(dir, { "src/a.ts": A_BASE, ...(memory ? { ".wachiman/memory/index.md": INDEX } : {}) }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    const head = commit(dir, { "src/a.ts": A_HEAD }, "edit a");
    return { dir, mergeBase: "", mainTip: "", head, subjects: ["edit a"] };
  }
  const scrub = (text: string) =>
    text
      .replace(/(wachiman-review|wachiman-snapshot)-[A-Za-z0-9]+/g, "$1-X")
      .replace(/wachiman-repo-[A-Za-z0-9]+/g, "REPO")
      .replace(/\b[0-9a-f]{7,40}\b/g, "SHA");

  test("parses, and is off by default", () => {
    expect(parseLocalArgs(["--no-memory"]).noMemory).toBe(true);
    expect(parseLocalArgs([]).noMemory).toBeUndefined();
  });

  test("the review of a repository with memory carries it; with --no-memory the prompt is identical to a repository without a memory folder", () => {
    const withMemory = local("ok", [], {}, repoWith(true));
    const skipped = local("ok", ["--no-memory"], {}, repoWith(true));
    const without = local("ok", [], {}, repoWith(false));
    expect([withMemory.code, skipped.code, without.code]).toEqual([0, 0, 0]);
    const prompt = (r: { read: (s: string) => string | undefined }) => scrub(r.read("prompt") as string);
    expect(prompt(withMemory)).toContain("Prefer named exports");
    expect(prompt(withMemory)).not.toBe(prompt(without));
    expect(prompt(skipped)).toBe(prompt(without));
    // The provider is called the same way too: same arguments apart from the scratch directories.
    const args = (r: { read: (s: string) => string | undefined }) =>
      r
        .read("args")
        ?.split("\n")
        .filter((a) => !a.startsWith("/"));
    expect(args(skipped)).toEqual(args(without));
  }, 60_000);

  test("the JSON result records no memory with --no-memory, and does with it", () => {
    const flags = ["--format", "json", "--result-version", "2"];
    expect(JSON.parse(local("ok", flags, {}, repoWith(true)).stdout).memory?.files?.[0]?.path).toBe(".wachiman/memory/index.md");
    const skipped = JSON.parse(local("ok", [...flags, "--no-memory"], {}, repoWith(true)).stdout);
    expect("memory" in skipped).toBe(false);
    expect("muted" in skipped).toBe(false);
  }, 60_000);

  test("personal memory is loaded by a laptop review, and --no-memory loads none of it", () => {
    const wachimanHome = temp("wachiman-home-");
    const withPersonal = () => {
      const repo = repoWith(false);
      git(repo.dir, "remote", "add", "origin", "https://github.com/acme/widgets.git");
      const folder = personalMemoryDir(wachimanHome, repo.dir)!;
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "index.md"), INDEX);
      return repo;
    };
    const env = { WACHIMAN_HOME: wachimanHome };
    const flags = ["--format", "json", "--result-version", "2"];
    const prompt = (r: { read: (s: string) => string | undefined }) => scrub(r.read("prompt") as string);

    const loaded = local("ok", flags, env, withPersonal());
    expect(JSON.parse(loaded.stdout).memory?.personalEntries).toEqual(["4c1e9a2"]);
    expect(prompt(loaded)).toContain("Prefer named exports");

    const skipped = local("ok", [...flags, "--no-memory"], env, withPersonal());
    expect("memory" in JSON.parse(skipped.stdout)).toBe(false);
    expect(prompt(skipped)).not.toContain("Prefer named exports");
    expect(prompt(skipped)).toBe(prompt(local("ok", flags, env, repoWith(false))));
  }, 90_000);

  test("says on stderr that memory is off, and only then", () => {
    expect(local("ok", ["--no-memory"], {}, repoWith(true)).stderr).toContain("memory: off (--no-memory)");
    expect(local("ok", [], {}, repoWith(true)).stderr).not.toContain("memory: off");
  }, 60_000);
});

describe("memory use", () => {
  const convention = (id: string, scope: string) =>
    `### ${id} Prefer named exports\n\n- kind: convention\n- scope: ${scope}\n- rule: Prefer named exports.\n- why: because\n- evidence:\n  - 2026-11-01 operator instruction, branch x\n- added: 2026-11-01\n`;
  function repoWithMemory(scope: string) {
    const dir = emptyRepo();
    const id = entryId({ kind: "convention", scope, rule: "Prefer named exports.", why: "because" });
    commit(dir, { ".wachiman/memory/index.md": `# Memory\n\n${convention(id, scope)}`, "src/a.ts": "export const a = 1;\n" }, "base");
    git(dir, "switch", "-q", "-c", "feat/x");
    commit(dir, { "src/a.ts": "export const a = 2;\n" }, "change a");
    return { repo: { dir } as BranchRepo, id };
  }

  test("a convention out of scope of the changed files is not in the prompt, and the terminal summary and the JSON count it (AC1, AC2)", () => {
    const { repo } = repoWithMemory("docs/**");
    const terminal = local("ok", [], {}, repo);
    expect(terminal.code).toBe(0);
    expect(terminal.read("prompt") ?? "").not.toContain("Prefer named exports");
    expect(terminal.stdout).toContain("ℹ️ **Memory**: 0 of 1 conventions in scope for the reviewed files.");
    const json = JSON.parse(local("ok", ["--format", "json", "--result-version", "2"], {}, repo).stdout);
    expect(json.memory.conventions).toEqual({ loaded: 1, inScope: 0 });
    const inScope = local("ok", [], {}, repoWithMemory("src/**").repo);
    expect(inScope.read("prompt") ?? "").toContain("Prefer named exports");
    expect(inScope.stdout).not.toContain("conventions in scope");
  }, 60_000);

  test("without history a review writes nothing under the Wachiman home but the usage log (docs/features/history.md)", () => {
    const { repo } = repoWithMemory("src/**");
    const home = temp("wachiman-home-");
    expect(local("ok", [], { HOME: home }, repo).code).toBe(0);
    expect(beyondUsageLog(join(home, ".wachiman"))).toEqual([]);
  }, 30_000);

  test("a review with history on records the conventions it used, under the Wachiman home, and nothing else", () => {
    const { repo, id } = repoWithMemory("src/**");
    const home = temp("wachiman-home-");
    const r = local("ok", ["--history"], { HOME: home }, repo);
    expect(r.code).toBe(0);
    const key = repositoryKey(repo.dir).key;
    const record = readMemoryUse(join(home, ".wachiman"), key);
    if (!record.known) throw new Error(record.reason);
    const used = record.used;
    expect(Object.keys(used)).toEqual([id]);
    expect(used[id]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }, 30_000);

  test("a convention whose scope the diff does not reach is not recorded as used, and no memory records nothing", () => {
    const { repo } = repoWithMemory("docs/**");
    const home = temp("wachiman-home-");
    expect(local("ok", ["--history"], { HOME: home }, repo).code).toBe(0);
    // The review loaded memory and used nothing: the record exists and is empty, which is not the same as no record.
    expect(readMemoryUse(join(home, ".wachiman"), repositoryKey(repo.dir).key)).toMatchObject({ known: true, used: {} });
    const plain = temp("wachiman-home-");
    expect(local("ok", [], { HOME: plain }).code).toBe(0);
    expect(beyondUsageLog(join(plain, ".wachiman"))).toEqual([]);
  }, 30_000);
});

describe("usage telemetry after a review (opt-in; src/telemetry/)", () => {
  // `local()` spawns synchronously, which would freeze a server in this process, so these runs are asynchronous.
  async function localAsync(env: Record<string, string>, repo: BranchRepo = branchRepo(), variant: Variant = "ok") {
    const s = stubs(variant, repo.dir);
    const child = Bun.spawn([process.execPath, cli, "local", "--repo-dir", repo.dir], {
      env: {
        PATH: `${s.bin}:${process.env.PATH ?? ""}`,
        HOME: temp("wachiman-home-"),
        USER: "dev",
        WACHIMAN_VERIFY: "0",
        WACHIMAN_EXP_PROMPT: "v1",
        WACHIMAN_CONTEXT_GRAPH: "0",
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = [await new Response(child.stdout).text(), await new Response(child.stderr).text(), await child.exited];
    return { stdout, stderr, code };
  }
  const consented = () => {
    const whome = temp("wachiman-whome-");
    recordChoice(whome, "yes");
    return whome;
  };

  test("a stored yes sends one summary; a hanging endpoint leaves the output and the exit code as they were", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => (bodies.push(await req.text()), new Response(null, { status: 204 })),
    });
    let hangRequests = 0;
    const hang = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hangRequests++, new Promise<Response>(() => {})) });
    try {
      const whome = consented();
      const repo = branchRepo();
      const off = await localAsync({ WACHIMAN_HOME: whome, WACHIMAN_TELEMETRY: "0" }, repo);
      const sent = await localAsync({ WACHIMAN_HOME: whome, WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/usage` }, repo);
      expect(bodies.length).toBe(1);
      const body = JSON.parse(bodies[0]);
      expect(body).toMatchObject({ format: "wachiman.telemetry/1", mode: "local", findings: { fix: 1 }, outcome: { state: "complete" } });
      expect(sent.code).toBe(off.code);
      expect(sent.stdout).toBe(off.stdout);
      const hung = await localAsync({ WACHIMAN_HOME: whome, WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${hang.port}/v1/usage` }, repo);
      expect(hung.code).toBe(off.code);
      expect(hung.stdout).toBe(off.stdout);
      expect(hung.stderr).not.toContain("telemetry");
      // The hung run really reached the endpoint, and finished anyway. How long the wait lasts is bounded in
      // src/telemetry/send.test.ts: comparing the wall-clock time of two whole runs here would depend on the runner.
      expect(hangRequests).toBe(1);
    } finally {
      server.stop(true);
      hang.stop(true);
    }
  }, 60_000);

  // The provider stub dies by SIGINT, so the run ends in the "Interrupted" branch before a report is built. The later
  // `!state.interrupted` guard (a SIGINT after the last call) has no seam to drive from outside the process.
  test("an interrupted run (the provider stub sends SIGINT to wachiman) sends nothing and exits 130", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => (bodies.push(await req.text()), new Response(null, { status: 204 })),
    });
    try {
      const r = await localAsync(
        { WACHIMAN_HOME: consented(), WACHIMAN_BATCH_LINES: "1", WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/usage` },
        branchRepo(),
        "interrupt",
      );
      expect(r.code).toBe(130);
      expect(bodies).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("without a stored yes, or with DO_NOT_TRACK, CI or GITHUB_ACTIONS set, no request is made", async () => {
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => (bodies.push(await req.text()), new Response(null, { status: 204 })),
    });
    try {
      const url = { WACHIMAN_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/usage` };
      await localAsync({ WACHIMAN_HOME: temp("wachiman-whome-"), ...url });
      for (const blocker of [{ DO_NOT_TRACK: "1" }, { CI: "true" }, { GITHUB_ACTIONS: "true" }] as Record<string, string>[])
        await localAsync({ WACHIMAN_HOME: consented(), ...url, ...blocker });
      expect(bodies).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 90_000);
});

describe("the usage log of wachiman local (always on, never on stdout)", () => {
  const usageDb = (home: string) => new Database(join(home, ".wachiman", "usage.sqlite"), { readonly: true });

  test("a run with no history flag stores one complete run and its calls, and no history folder", () => {
    const home = temp("wachiman-home-");
    const r = local("ok", [], { HOME: home });
    expect(r.code).toBe(0);
    const db = usageDb(home);
    expect(db.query("SELECT COUNT(*) AS n FROM machines").get()).toEqual({ n: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
    const runs = db.query("SELECT * FROM runs").all() as Record<string, unknown>[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      command: "local",
      state: "complete",
      target_kind: "branch",
      head_sha: r.repo.head,
      commits: 2,
      files_changed: 5,
      credential: "subscription",
      provider: "claude-code",
    });
    expect(runs[0].base_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(runs[0].lines_added as number).toBeGreaterThan(0);
    expect(runs[0].model).toBeTruthy();
    expect(runs[0].wachiman_version).toBeTruthy();
    const calls = db.query("SELECT state, turns, terminal_reason, cost_known FROM calls").all() as { state: string }[];
    expect(calls.length).toBe(r.calls().length);
    expect(calls.every((c) => c.state === "complete")).toBe(true);
    expect(calls[0]).toMatchObject({ turns: 3, terminal_reason: "success", cost_known: 1 });
    db.close();
    expect(existsSync(join(home, ".wachiman", "history"))).toBe(false);
  }, 30_000);

  test("nothing in the database files holds code, a finding title, a finding body or the summary (AC12)", () => {
    const home = temp("wachiman-home-");
    const r = local("leaky", ["--format", "json"], { HOME: home });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("LEAK-TITLE-4471");
    const bytes = ["usage.sqlite", "usage.sqlite-wal"]
      .map((name) => join(home, ".wachiman", name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path).toString("latin1"))
      .join("");
    expect(bytes.length).toBeGreaterThan(0);
    for (const text of ["LEAK-TITLE-4471", "LEAK-BODY-4471", "LEAK-SUMMARY-4471", "leakedSnippet4471", "export const b = 20"]) {
      expect(bytes).not.toContain(text);
    }
  }, 30_000);

  test("a provider that throws leaves its calls failed with an unknown cost, and the run is failed with the stop it reached (AC4)", () => {
    const home = temp("wachiman-home-");
    expect(local("garbage", [], { HOME: home }).code).not.toBe(0);
    const db = usageDb(home);
    expect(db.query("SELECT state, stop, unknown_cost_calls FROM runs").all()).toEqual([
      { state: "failed", stop: "error", unknown_cost_calls: 2 },
    ]);
    expect(db.query("SELECT state, cost_known, cost_usd FROM calls").all()).toEqual([
      { state: "failed", cost_known: 0, cost_usd: null },
      { state: "failed", cost_known: 0, cost_usd: null },
    ]);
    db.close();
  }, 30_000);

  test("--format json on stdout is the same whether or not the log can write, and the warning goes to stderr", () => {
    const repo = branchRepo();
    const strip = (text: string) => {
      const r = JSON.parse(text);
      delete r.change.snapshot;
      delete r.execution.durationMs;
      for (const b of r.batches ?? []) delete b.durationMs;
      return JSON.stringify(r);
    };
    const working = local("ok", ["--format", "json"], {}, repo);
    const brokenHome = temp("wachiman-home-");
    mkdirSync(join(brokenHome, ".wachiman", "usage.sqlite"), { recursive: true });
    const broken = local("ok", ["--format", "json"], { HOME: brokenHome }, repo);
    expect(broken.code).toBe(working.code);
    expect(strip(broken.stdout)).toBe(strip(working.stdout));
    expect(broken.stderr).toContain("could not write the usage log");
    expect(broken.stdout).not.toContain("usage log");
    expect(working.stderr).not.toContain("usage log");
  }, 30_000);
});
