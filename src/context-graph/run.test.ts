import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { LanguageServerClient, LspLanguage } from "./lsp/client.ts";
import { resolverOf, runContextGraph } from "./run.ts";
import { GO_DIFF, GO_FILES, TS_DIFF, TS_FILES, writeRepo } from "./testing.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function gitRepo(files: Record<string, string>) {
  const repo = writeRepo(files);
  roots.push(repo.root);
  const run = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo.root });
  run("init", "-q");
  run("add", "-A");
  return repo.root;
}

const filesOfDiff = (diff: string) => {
  const [header, ...hunks] = diff.split(/^(?=@@)/m);
  const name = /^\+\+\+ b\/(.+)$/m.exec(header!)![1]!;
  return [{ filename: name, patch: hunks.join("") }];
};

function fakeClient(
  language: LspLanguage,
  answer: Awaited<ReturnType<LanguageServerClient["definition"]>> = null,
  gaveUp = false,
  implementations: Awaited<ReturnType<LanguageServerClient["implementation"]>> = null,
) {
  const calls: [string, number, number][] = [];
  const implementationCalls: [string, number, number][] = [];
  let shutdowns = 0;
  const client = {
    language,
    command: `/usr/bin/${language === "go" ? "gopls" : "typescript-language-server"}`,
    stats: { started: true, startMs: 42, requests: 0, timeouts: 0, errors: 0, gaveUp },
    didOpen: () => true,
    definition: async (file: string, line: number, character: number) => {
      calls.push([file, line, character]);
      return answer;
    },
    implementation: async (file: string, line: number, character: number) => {
      implementationCalls.push([file, line, character]);
      return implementations;
    },
    references: async () => null,
    shutdown: async () => {
      shutdowns++;
    },
  } satisfies LanguageServerClient;
  return { client, calls, implementationCalls, shutdowns: () => shutdowns };
}

describe("runContextGraph", () => {
  test("builds the outline of a Go change and logs the one line, with the language server off", async () => {
    const root = gitRepo(GO_FILES);
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      pr: "#7",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "off",
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.block).toContain('<context-graph pr="#7" head="abc1234">');
    expect(run.block).toContain("Redact");
    expect(run.line).toMatch(/^context graph: 1 symbol\(s\), index \d+ ms \(\d+ files\), graph \d+ ms, lsp off, \d+ bytes$/);
    expect(JSON.parse(run.json)).toMatchObject({ head: "abc1234", pr: "#7", lsp: "off", graph: { symbols: [{ name: "Redact" }] } });
  });

  test("indexes only the files of the language family the change touches", async () => {
    const both = { ...GO_FILES, ...TS_FILES };
    const goCount = Object.keys(GO_FILES).filter((f) => f.endsWith(".go")).length;
    const goOnly = await runContextGraph({
      repoDir: gitRepo(both),
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "off",
    });
    if ("skipped" in goOnly) throw new Error(goOnly.skipped);
    expect(goOnly.line).toContain(`(${goCount} files)`);
    const tsFiles = Object.keys(TS_FILES).filter((f) => /\.(ts|tsx|js)$/.test(f)).length;
    const tsOnly = await runContextGraph({
      repoDir: gitRepo(both),
      head: "abc1234",
      files: filesOfDiff(TS_DIFF),
      budgetBytes: 24_576,
      lsp: "off",
    });
    if ("skipped" in tsOnly) throw new Error(tsOnly.skipped);
    expect(tsOnly.line).toContain(`(${tsFiles} files)`);
  });

  test("indexes neither dependencies nor generated files, and says how many files it parsed", async () => {
    const extra = { "node_modules/dep/index.js": "export function dep() {}\n", "api/x.pb.go": "package api\n" };
    const plain = await runContextGraph({
      repoDir: gitRepo(GO_FILES),
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "off",
    });
    const noisy = await runContextGraph({
      repoDir: gitRepo({ ...GO_FILES, ...extra }),
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "off",
    });
    if ("skipped" in plain || "skipped" in noisy) throw new Error("skipped");
    const parsed = (line: string) => /\((\d+) files\)/.exec(line)![1];
    expect(parsed(noisy.line)).toBe(parsed(plain.line));
  });

  test("starts one server per language present, gives the graph a resolver, and shuts them down", async () => {
    const root = gitRepo({ ...GO_FILES, ...TS_FILES });
    const started: LspLanguage[] = [];
    const go = fakeClient("go");
    const ts = fakeClient("typescript");
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: [...filesOfDiff(GO_DIFF), ...filesOfDiff(TS_DIFF)],
      budgetBytes: 24_576,
      lsp: "on",
      startServer: async (language) => {
        started.push(language);
        return { client: language === "go" ? go.client : ts.client };
      },
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(started.sort()).toEqual(["go", "typescript"]);
    // Format: "answered <local> local + <external> external of <asked> ambiguous name(s)"; the counting itself is covered under resolverOf.
    expect(run.line).toContain(
      "lsp started gopls in 42 ms, answered 0 local + 0 external of 0 ambiguous name(s); started typescript-language-server in 42 ms, answered 0 local + 0 external of 0 ambiguous name(s)",
    );
    expect(go.shutdowns()).toBe(1);
    expect(ts.shutdowns()).toBe(1);
  });

  test("a server that gave up after timeouts is named in the line", async () => {
    const root = gitRepo(GO_FILES);
    const go = fakeClient("go", null, true);
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "on",
      startServer: async () => ({ client: go.client }),
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.line).toContain(
      "lsp started gopls in 42 ms, answered 0 local + 0 external of 0 ambiguous name(s), gave up after 3 timeouts",
    );
    expect(JSON.parse(run.json).lsp).toContain("gave up after 3 timeouts");
  });

  test("a server that is not found is named in the line, and no server starts for a language the change does not touch", async () => {
    const root = gitRepo(GO_FILES);
    const started: LspLanguage[] = [];
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "on",
      startServer: async (language) => {
        started.push(language);
        return { client: null, reason: "gopls not found on PATH" };
      },
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(started).toEqual(["go"]);
    expect(run.line).toContain("lsp not found: gopls not found on PATH");
  });

  test("auto starts nothing outside the local review, and the line says why", async () => {
    const root = gitRepo(GO_FILES);
    const started: LspLanguage[] = [];
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "auto",
      startServer: async (language) => {
        started.push(language);
        return { client: fakeClient(language).client };
      },
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(started).toEqual([]);
    expect(run.line).toContain("lsp off (auto: not a local review)");
    expect(JSON.parse(run.json).lsp).toBe("off (auto: not a local review)");
  });

  test("auto starts the servers in the local review", async () => {
    const root = gitRepo(GO_FILES);
    const started: LspLanguage[] = [];
    await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "auto",
      local: true,
      startServer: async (language) => {
        started.push(language);
        return { client: fakeClient(language).client };
      },
    });
    expect(started).toEqual(["go"]);
  });

  test("off starts nothing, in the local review too", async () => {
    const root = gitRepo(GO_FILES);
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "off",
      local: true,
      startServer: async () => {
        throw new Error("started");
      },
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.line).toContain("lsp off,");
  });

  test("a trimmed outline says so in the line", async () => {
    const root = gitRepo(GO_FILES);
    const run = await runContextGraph({ repoDir: root, head: "h", files: filesOfDiff(GO_DIFF), budgetBytes: 300, lsp: "off" });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.line).toMatch(/, truncated$/);
  });

  test("coveredFiles names the files whose symbols and uses the block carries, and none once the budget cut the uses", async () => {
    const root = gitRepo(GO_FILES);
    const full = await runContextGraph({ repoDir: root, head: "h", files: filesOfDiff(GO_DIFF), budgetBytes: 24_576, lsp: "off" });
    if ("skipped" in full) throw new Error(full.skipped);
    expect([...full.coveredFiles]).toEqual(["pkg/store/store.go"]);
    const tight = await runContextGraph({ repoDir: root, head: "h", files: filesOfDiff(GO_DIFF), budgetBytes: 300, lsp: "off" });
    if ("skipped" in tight) throw new Error(tight.skipped);
    expect(tight.block).toContain("changed:");
    expect(tight.block).not.toContain("  uses:");
    expect(tight.coveredFiles.size).toBe(0);
  });

  test("a file the index has no grammar for, or with no changed symbol, is never covered", async () => {
    const root = gitRepo({ ...GO_FILES, "README.md": "hello\n", "tool.py": "def f():\n    return 1\n" });
    const files = [
      ...filesOfDiff(GO_DIFF),
      { filename: "README.md", patch: "@@ -1 +1 @@\n-hi\n+hello" },
      { filename: "tool.py", patch: "@@ -1,2 +1,2 @@\n def f():\n-    return 0\n+    return 1" },
    ];
    const run = await runContextGraph({ repoDir: root, head: "h", files, budgetBytes: 24_576, lsp: "off" });
    if ("skipped" in run) throw new Error(run.skipped);
    expect([...run.coveredFiles]).toEqual(["pkg/store/store.go"]);
  });

  test("a change with no symbol the index knows gives an empty block", async () => {
    const root = gitRepo({ ...GO_FILES, "README.md": "hello\n" });
    const files = [{ filename: "README.md", patch: "@@ -1 +1 @@\n-hi\n+hello" }];
    const run = await runContextGraph({ repoDir: root, head: "h", files, budgetBytes: 24_576, lsp: "off" });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.block).toBe("");
    expect(run.line).toContain("0 symbol(s)");
  });

  test("a directory that git cannot list is skipped with the reason, never thrown", async () => {
    const repo = writeRepo({ "a.go": "package a\n" });
    roots.push(repo.root);
    const run = await runContextGraph({ repoDir: repo.root, head: "h", files: [], budgetBytes: 100, lsp: "off" });
    expect(run).toEqual({ skipped: expect.stringContaining("git ls-files failed") });
  });

  test("a server is shut down even when the build throws", async () => {
    const root = gitRepo(GO_FILES);
    const go = fakeClient("go");
    let serverUp = false;
    const run = await runContextGraph({
      repoDir: root,
      head: "h",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 100,
      lsp: "on",
      now: () => {
        if (serverUp) throw new Error("clock broke");
        return Date.now();
      },
      startServer: async () => {
        serverUp = true;
        return { client: go.client };
      },
    });
    expect(run).toEqual({ skipped: "clock broke" });
    expect(go.shutdowns()).toBe(1);
  });
});

describe("resolverOf", () => {
  test("passes the line and the UTF-16 column through and answers a single location", async () => {
    const go = fakeClient("go", [{ file: "pkg/x.go", line: 3, character: 5 }]);
    const resolver = resolverOf(new Map([["go", go.client]]));
    const text = 'x := "é😀" + capText';
    const col = text.indexOf("capText");
    expect(col).toBe(text.length - "capText".length);
    expect(await resolver.definition("pkg/store/store.go", 24, col)).toEqual({ kind: "local", loc: { file: "pkg/x.go", line: 3, col: 5 } });
    expect(go.calls).toEqual([["pkg/store/store.go", 24, col]]);
  });

  test("counts the names sent to a server and the ones it answered with a single location", async () => {
    const tally = new Map([["go" as LspLanguage, { asked: 0, resolved: 0, external: 0 }]]);
    const one = resolverOf(new Map([["go", fakeClient("go", [{ file: "x.go", line: 1, character: 0 }]).client]]), tally);
    await one.definition("a.go", 1, 0);
    await one.definition("a.go", 2, 0);
    await resolverOf(new Map([["go", fakeClient("go").client]]), tally).definition("a.go", 3, 0);
    expect(tally.get("go")).toEqual({ asked: 3, resolved: 2, external: 0 });
  });

  test("several locations, no location or no server for the language is no answer", async () => {
    const two = fakeClient("go", [
      { file: "a.go", line: 1, character: 0 },
      { file: "b.go", line: 1, character: 0 },
    ]);
    expect(await resolverOf(new Map([["go", two.client]])).definition("a.go", 1, 0)).toBeNull();
    expect(await resolverOf(new Map([["go", fakeClient("go").client]])).definition("a.go", 1, 0)).toBeNull();
    expect(await resolverOf(new Map([["go", two.client]])).definition("a.ts", 1, 0)).toBeNull();
  });
});

describe("resolverOf: implementations", () => {
  test("passes the position through and answers the places inside the repository, sorted by the server's order", async () => {
    const go = fakeClient("go", null, false, [
      { file: "pkg/a.go", line: 5, character: 2 },
      { file: "../go/src/io/io.go", line: 9, character: 1 },
      { file: "pkg/b.go", line: 8, character: 3 },
    ]);
    const resolver = resolverOf(new Map([["go", go.client]]));
    expect(await resolver.implementation!("pkg/store/store.go", 24, 7)).toEqual([
      { file: "pkg/a.go", line: 5, col: 2 },
      { file: "pkg/b.go", line: 8, col: 3 },
    ]);
    expect(go.implementationCalls).toEqual([["pkg/store/store.go", 24, 7]]);
  });

  test("no server for the language, a null answer or only external places is no answer", async () => {
    const external = fakeClient("go", null, false, [{ file: "/usr/lib/go/io.go", line: 1, character: 0 }]);
    expect(await resolverOf(new Map([["go", external.client]])).implementation!("a.go", 1, 0)).toBeNull();
    expect(await resolverOf(new Map([["go", fakeClient("go").client]])).implementation!("a.go", 1, 0)).toBeNull();
    expect(await resolverOf(new Map([["go", external.client]])).implementation!("a.ts", 1, 0)).toBeNull();
  });
});

describe("resolverOf: answers outside the repository", () => {
  test("a definition only outside the repository is external, and is counted", async () => {
    const tally = new Map([["go" as LspLanguage, { asked: 0, resolved: 0, external: 0 }]]);
    const go = fakeClient("go", [
      { file: "../../../usr/lib/go/src/os/exec/exec.go", line: 10, character: 2 },
      { file: "/usr/lib/go/src/bytes/buffer.go", line: 20, character: 1 },
    ]);
    const resolver = resolverOf(new Map([["go", go.client]]), tally);
    expect(await resolver.definition("pkg/store/store.go", 24, 3)).toEqual({ kind: "external" });
    expect(tally.get("go")).toEqual({ asked: 1, resolved: 0, external: 1 });
  });

  test("an outside location next to one local location is local, not external", async () => {
    const tally = new Map([["go" as LspLanguage, { asked: 0, resolved: 0, external: 0 }]]);
    const go = fakeClient("go", [
      { file: "../../../usr/lib/go/src/os/exec/exec.go", line: 10, character: 2 },
      { file: "pkg/y.go", line: 4, character: 2 },
    ]);
    const resolver = resolverOf(new Map([["go", go.client]]), tally);
    expect(await resolver.definition("pkg/store/store.go", 24, 3)).toEqual({ kind: "local", loc: { file: "pkg/y.go", line: 4, col: 2 } });
    expect(tally.get("go")).toEqual({ asked: 1, resolved: 1, external: 0 });
  });
});

describe("runContextGraph: the language server's line", () => {
  test("names the errors and the last error of the server", async () => {
    const root = gitRepo(GO_FILES);
    const go = fakeClient("go", null);
    Object.assign(go.client.stats, { errors: 1, lastError: "go.work requires go >= 1.27.4" });
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "on",
      startServer: async () => ({ client: go.client }),
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.line).toContain(
      "lsp started gopls in 42 ms, answered 0 local + 0 external of 0 ambiguous name(s), 1 errors, 0 timeouts (go.work requires go >= 1.27.4)",
    );
  });

  test("names the diagnostic of the server before any question is asked", async () => {
    const root = gitRepo(GO_FILES);
    const go = fakeClient("go", null);
    const diagnostic = "the checkout requires go 1.27.4, local go is 1.26.11 and no cached toolchain was found in GOMODCACHE";
    Object.assign(go.client.stats, { diagnostic });
    const run = await runContextGraph({
      repoDir: root,
      head: "abc1234",
      files: filesOfDiff(GO_DIFF),
      budgetBytes: 24_576,
      lsp: "on",
      startServer: async () => ({ client: go.client }),
    });
    if ("skipped" in run) throw new Error(run.skipped);
    expect(run.line).toContain(`(${diagnostic})`);
  });
});
