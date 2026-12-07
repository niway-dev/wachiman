import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { parseRepoSettings } from "../repo-settings";
import { git } from "../../test/support/temp-repo";
import { checkMemory, runMemory, runMemoryWithAssists } from "./command";
import { entryId } from "./entries";

function entry(rule: string, scope: string, over: { why?: string } = {}) {
  const fields = { kind: "convention" as const, scope, rule, why: over.why ?? "because" };
  return `### ${entryId(fields)} ${rule}\n\n- kind: convention\n- scope: ${scope}\n- rule: ${rule}\n- why: ${fields.why}\n- evidence:\n  - 2026-11-18 instruction\n- added: 2026-11-18\n`;
}
const INDEX = (rows: [string, string][], body = "") =>
  `# Memory\n\n| Glob | File |\n| --- | --- |\n${rows.map(([g, f]) => `| \`${g}\` | \`${f}\` |`).join("\n")}\n\n${body}`;
const REPO = ["src/a.ts", "docs/adr/0001.md", "README.md"];
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n";
const check = (files: Record<string, string>, settings?: string) =>
  checkMemory({ files, repoFiles: REPO, settings: settings === undefined ? undefined : parseRepoSettings(settings) });

describe("checkMemory", () => {
  test("a healthy memory has no problems", () => {
    const files = { "index.md": INDEX([["src/**", "src.md"]], entry("repo wide", "**")), "src.md": entry("src rule", "src/**") };
    expect(check(files)).toEqual([]);
  });

  test("a malformed entry is reported with its file and line", () => {
    const bad = entry("rule", "src/**").replace("- kind: convention\n", "- kind: rule\n");
    const problems = check({ "index.md": INDEX([["src/**", "src.md"]]), "src.md": `# Src\n\n${bad}` });
    expect(problems).toContainEqual({
      file: "src.md",
      line: 5,
      message: 'kind must be "convention", "exception" or "invariant", got "rule"',
    });
  });

  describe("invariants", () => {
    const invariant = (holdsWhile: string | undefined) => {
      const fields = {
        kind: "invariant" as const,
        scope: "src/**",
        rule: "Call releaseLock() after takeLock().",
        why: "A leaked lock stalls the queue.",
        holdsWhile,
      };
      return `### ${entryId(fields)} Release the lock\n\n- kind: invariant\n- scope: src/**\n- rule: ${fields.rule}\n- why: ${fields.why}\n${holdsWhile ? `- holds while: ${holdsWhile}\n` : ""}- evidence:\n  - commit a1b2c3d4e5f6\n- added: 2026-12-06\n`;
    };
    const index = INDEX([["src/**", "src.md"]]);

    test("one whose holds while file exists is healthy", () => {
      expect(check({ "index.md": index, "src.md": invariant("src/a.ts") })).toEqual([]);
    });

    test("one whose holds while file is gone may be out of date", () => {
      const problems = check({ "index.md": index, "src.md": invariant("src/deleted.ts") });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ file: "src.md", line: 1 });
      expect(problems[0].message).toContain("`holds while` path `src/deleted.ts`");
      expect(problems[0].message).toContain("may be out of date");
    });

    test("one without holds while is reported", () => {
      const problems = check({ "index.md": index, "src.md": invariant(undefined) });
      expect(problems.map((p) => p.message)).toEqual(["an invariant needs `holds while`: the files its rule depends on"]);
    });

    test("a convention with a gone holds while path is not checked: only invariants are", () => {
      const fields = { kind: "convention" as const, scope: "src/**", rule: "r", why: "w", holdsWhile: "src/deleted.ts" };
      const text = `### ${entryId(fields)} r\n\n- kind: convention\n- scope: src/**\n- rule: r\n- why: w\n- holds while: src/deleted.ts\n- evidence:\n  - e\n- added: 2026-12-06\n`;
      expect(check({ "index.md": index, "src.md": text })).toEqual([]);
    });
  });

  test("an entry whose heading id does not match its digest is reported", () => {
    const wrong = entry("rule", "src/**").replace(/^### [0-9a-f]{7}/, "### 0000000");
    const problems = check({ "index.md": INDEX([["src/**", "src.md"]]), "src.md": wrong });
    expect(problems.some((p) => p.file === "src.md" && p.line === 1 && p.message.includes("does not match its digest"))).toBe(true);
  });

  test("an index glob and an entry scope that match no file are reported at their lines", () => {
    const problems = check({ "index.md": INDEX([["nowhere/**", "src.md"]]), "src.md": entry("rule", "gone/**") });
    expect(problems).toContainEqual({ file: "index.md", line: 5, message: "glob `nowhere/**` matches no file in the repository" });
    expect(problems).toContainEqual({ file: "src.md", line: 1, message: "scope `gone/**` of entry matches no file in the repository" });
  });

  test("an index row naming a file that is not there, and an area file the index does not list, are reported", () => {
    const problems = check({ "index.md": INDEX([["src/**", "missing.md"]]), "stray.md": "text\n" });
    expect(problems).toContainEqual({ file: "index.md", line: 5, message: "maps to `missing.md`, which is not in .wachiman/memory/" });
    expect(problems).toContainEqual({ file: "stray.md", line: 1, message: "is not listed in index.md, so no review loads it" });
  });

  test("a folder without index.md is reported", () => {
    expect(check({ "src.md": "x\n" })).toContainEqual({
      file: "index.md",
      line: 1,
      message: "is missing: without it no review loads any memory",
    });
  });

  test("the archive is checked for malformed entries but needs no index row", () => {
    const problems = check({ "index.md": INDEX([]), "archive.md": "### zzz bad\n" });
    expect(problems.map((p) => p.file)).toEqual(["archive.md"]);
  });

  test("an index over max_index_lines, and an area file that cannot fit beside the index, are budget overruns", () => {
    const over = check({ "index.md": lines(200) }, "memory:\n  max_index_lines: 150\n");
    expect(over).toContainEqual({ file: "index.md", line: 151, message: "has 200 lines, over memory.max_index_lines (150)" });
    const wide = check({ "index.md": INDEX([["src/**", "src.md"]]), "src.md": lines(395) }, "memory:\n  max_loaded_lines: 400\n");
    expect(wide.some((p) => p.file === "src.md" && p.message.includes("max_loaded_lines (400)"))).toBe(true);
  });
});

describe("wachiman memory check", () => {
  function repo(files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "memory-check-"));
    git(dir, "init", "-q");
    for (const [path, content] of Object.entries({ "src/a.ts": "a\n", ...files })) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return dir;
  }
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: (t: string) => void out.push(t), stderr: (l: string) => void err.push(l) } };
  };

  test("exits 0 on a healthy memory", () => {
    const dir = repo({ ".wachiman/memory/index.md": INDEX([["src/**", "src.md"]]), ".wachiman/memory/src.md": entry("r", "src/**") });
    const o = io();
    expect(runMemory(["check"], dir, o.io)).toBe(0);
    expect(o.out.join("")).toContain("memory ok");
  });

  test("exits non-zero and prints each problem as path:line: message", () => {
    const dir = repo({
      ".wachiman/memory/index.md": INDEX([["nowhere/**", "src.md"]]),
      ".wachiman/memory/src.md": entry("r", "src/**").replace("- why: because\n", ""),
    });
    const o = io();
    expect(runMemory(["check"], dir, o.io)).toBe(1);
    const text = o.err.join("\n");
    expect(text).toContain(".wachiman/memory/index.md:5: glob `nowhere/**` matches no file in the repository");
    expect(text).toContain(".wachiman/memory/src.md:1: missing why");
  });

  test("a repository with no memory folder has nothing to check", () => {
    const o = io();
    expect(runMemory(["check"], repo({}), o.io)).toBe(0);
    expect(o.out.join("")).toContain("no .wachiman/memory/");
  });

  test("an unknown subcommand is a usage error and --help prints the page", () => {
    expect(() => runMemory(["frobnicate"], "/tmp", io().io)).toThrow(UsageError);
    const o = io();
    expect(runMemory(["check", "--help"], "/tmp", o.io)).toBe(0);
    expect(o.out.join("")).toContain("wachiman memory check");
  });

  test("a broken .wachiman.yml is a usage error", () => {
    const dir = repo({ ".wachiman/memory/index.md": "x\n", ".wachiman.yml": "model: [unclosed\n" });
    expect(() => runMemory(["check"], dir, io().io)).toThrow(UsageError);
  });
});

describe("wachiman memory check: named symbols (AC15)", () => {
  const repoWith = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "memory-check-ast-"));
    git(dir, "init", "-q");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return dir;
  };
  const run = async (dir: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMemoryWithAssists(["check"], dir, { stdout: (t) => void out.push(t), stderr: (l) => void err.push(l) });
    return { code, out: out.join(""), err: err.join("\n") };
  };
  const files = (rule: string, source: Record<string, string> = { "src/a.ts": "export function flushStore() {\n  return 1;\n}\n" }) => ({
    ...source,
    ".wachiman/memory/index.md": INDEX([["src/**", "src.md"]]),
    ".wachiman/memory/src.md": entry(rule, "src/**"),
  });

  test("a missing symbol is a warning after the result and never changes the exit code", async () => {
    const r = await run(repoWith(files("Call `removedLongAgo` first.")));
    expect(r.code).toBe(0);
    expect(r.out).toContain("memory ok");
    expect(r.out).toContain("names `removedLongAgo`, which no parsed file defines or uses");
    expect(r.out).toContain("a found symbol does not make an entry valid");
  });

  test("a found symbol prints nothing while a missing one beside it does, and an entry without symbols prints nothing", async () => {
    const both = await run(repoWith(files("Call `flushStore` first, never `removedLongAgo`.")));
    expect(both.code).toBe(0);
    expect(both.out).toContain("names `removedLongAgo`");
    expect(both.out).not.toContain("`flushStore`");
    expect(both.out).not.toContain("is valid");
    const found = await run(repoWith(files("Call `flushStore` first.")));
    expect(found.out).not.toContain("warning:");
    const plain = await run(repoWith(files("Prefer small functions.")));
    expect(plain.out).not.toContain("symbol checks");
  });

  test("it reads the working tree, so an uncommitted symbol counts", async () => {
    const dir = repoWith(files("Call `flushStore` first, never `removedLongAgo`."));
    const r = await run(dir);
    // Nothing is committed in this repository: the warning proves the assist ran on the files on disk.
    expect(r.out).toContain("names `removedLongAgo`");
    expect(r.out).not.toContain("`flushStore`");
  });

  test("a repository in a language the index does not parse is told so, and still passes", async () => {
    const r = await run(repoWith(files("Call `run_job()` first.", { "src/a.py": "def run_job():\n    pass\n" })));
    expect(r.code).toBe(0);
    expect(r.out).toContain("not checked");
  });

  test("problems still exit 1 and are not hidden by the assist", async () => {
    const dir = repoWith({ ...files("Call `removedLongAgo` first."), ".wachiman/memory/index.md": INDEX([["nowhere/**", "src.md"]]) });
    const r = await run(dir);
    expect(r.code).toBe(1);
    expect(r.err).toContain("matches no file");
  });

  test("--help and other subcommands skip the assist", async () => {
    const out: string[] = [];
    const code = await runMemoryWithAssists(["check", "--help"], "/tmp", { stdout: (t) => void out.push(t), stderr: () => {} });
    expect(code).toBe(0);
    expect(out.join("")).toContain("wachiman memory check");
  });
});
