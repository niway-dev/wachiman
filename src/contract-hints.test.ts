import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addedLinesOf,
  collectEvidence,
  extractCalledSymbols,
  planEvidence,
  renderEvidenceSlice,
  type EvidenceDoc,
  type EvidenceIo,
  type SymbolSearch,
} from "./evidence";
import {
  buildBatchPrompt,
  buildBatchSharedPrefix,
  buildBatchTaskSuffix,
  MANIFEST_HINTS_PARAGRAPH,
  reviewChange,
  reviewOptionsOf,
  type CoreDeps,
  type ReviewContext,
  type ReviewFile,
  type ReviewInput,
  type ReviewOutput,
} from "./engine";
import { requestPromptText, type ProviderAdapter, type ProviderRequest, type ProviderResult } from "./providers/types";
import { explicitConfig } from "./test-config";

const FIXTURE = join(import.meta.dir, "..", "test", "fixtures", "contract-hints-off.txt");

/** A batch that saturates both caps: 18 candidate symbols (cap 12) with long, multi-byte excerpts (slice cap 6 KB). */
const SATURATING_NAMES = Array.from({ length: 16 }, (_, i) => `loadItem${String(i).padStart(2, "0")}`);
const SATURATING_PATCH = [
  "@@ -1,2 +1,30 @@",
  ...SATURATING_NAMES.map((n) => `+  const v_${n} = ${n}(input);`),
  "+  window.shopAPI.openCart(id);",
  "+  globalThis.bus.fireEvent(id);",
  '+  ipcRenderer.send("ping");',
  '+  ipcRenderer.invoke("cart:open", id);',
  "+  window.location.reload();",
  '+  import legacy from "undeclared-package";',
  '+  const helper = require("../script/helper");',
].join("\n");

const FILES: ReviewFile[] = [
  { filename: "src/renderer/app.ts", additions: 25, deletions: 0, patch: SATURATING_PATCH },
  { filename: "src/renderer/app.test.ts", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+expect(loadItem00(1)).toBe(2);" },
];

const LONG = `é日本語-${"ñ".repeat(80)}`;
const search: SymbolSearch = (symbol) => {
  if (symbol === "openCart" || symbol === "cart:open" || symbol === "ping") return { matches: [] };
  return {
    matches: [
      { file: "src/other/a.ts", line: 3, text: `  ${symbol}(${LONG});` },
      { file: "src/other/b.ts", line: 4, text: `  ${symbol}(${LONG});` },
      { file: "src/other/c.ts", line: 5, text: `  ${symbol}(${LONG});` },
    ],
  };
};
const io: EvidenceIo = {
  git: () => ({ status: 1, stdout: "" }),
  readLines: () => Array.from({ length: 9 }, (_, i) => `  line ${i} ${LONG} ${"x".repeat(200)}`),
  now: () => 0,
};

const CTX: ReviewContext = {
  describe: "pull request #7 in o/r",
  headSha: "abc1234",
  headDir: "/tmp/head",
  since: null,
  paths: [],
  dropped: 0,
  everyFile: "- src/renderer/app.ts +25 −0\n- src/renderer/app.test.ts +1 −0",
  meta: { title: "t", body: "b" },
  instructions: "",
};
const PART = { index: 1, total: 2 };

/** Every batch prompt the evidence step can reach, in the released layouts, for the saturating batch. */
function prompts(): string {
  const plan = planEvidence(
    FILES.map((f) => ({ filename: f.filename, addedLines: addedLinesOf(f.patch) })),
    {},
  );
  const { doc } = collectEvidence(plan, { repoDir: "/head", batchFiles: FILES.map((f) => f.filename) }, io, undefined, search);
  const slice = renderEvidenceSlice(doc, "/run/dir");
  const out: string[] = [`slice bytes: ${Buffer.byteLength(slice)}\n${slice}`];
  for (const expPrompt of [undefined, "v2" as const]) {
    const ctx = { ...CTX, ...(expPrompt ? { expPrompt } : {}) };
    out.push(`ordinary ${expPrompt ?? "v1"}:\n${buildBatchPrompt(ctx, FILES, false, PART, "/tmp/d", ctx.instructions, slice)}`);
    out.push(`split ${expPrompt ?? "v1"} prefix:\n${buildBatchSharedPrefix(ctx, FILES, "")}`);
    out.push(`split ${expPrompt ?? "v1"} suffix:\n${buildBatchTaskSuffix(ctx, FILES, false, PART, "/tmp/d", slice)}`);
  }
  return out.join("\n=====\n");
}

describe("contract hints switched off", () => {
  test("a batch that saturates the symbol and slice caps keeps every prompt byte for byte (frozen before the layer)", () => {
    const text = prompts();
    if (!existsSync(FIXTURE) || process.env.WACHI_UPDATE_GOLDEN === "1") writeFileSync(FIXTURE, text);
    expect(text).toBe(readFileSync(FIXTURE, "utf8"));
    // The fixture really saturates: the symbol cap and the slice cap both cut.
    expect(text).toContain("more symbol(s) not shown here");
    const slice = text.split("slice bytes: ")[1]!;
    expect(Number(slice.split("\n")[0])).toBeGreaterThan(3000);
    expect(Number(slice.split("\n")[0])).toBeLessThanOrEqual(6144);
  });
});

// ---------------------------------------------------------------------------------------------
// Switched on
// ---------------------------------------------------------------------------------------------

const apilix = [
  "  window.electronAPI.startFileDrag(path);",
  "  window.electronAPI?.onCartChange(cb);",
  "  globalThis.shopBridge.openCart(id);",
  '  ipcRenderer.invoke("save-file", data);',
  "  window.location.reload();",
  "  window.document.querySelector(sel);",
  "  window.localStorage.getItem(key);",
  "  window.console.log(x);",
  "  globalThis.JSON.parse(text);",
];

describe("contract hints: extraction", () => {
  const names = (lines: string[], contractHints: boolean) => extractCalledSymbols(lines, { contractHints }).map((s) => s.name);

  test("off: no bridge flag anywhere, and the result is what it was without the option", () => {
    expect(extractCalledSymbols(apilix, { contractHints: false })).toEqual(extractCalledSymbols(apilix));
    expect(extractCalledSymbols(apilix).some((s) => s.bridge)).toBe(false);
  });

  test("on: host-bridge methods and ipcRenderer channels are named and flagged", () => {
    const bridges = extractCalledSymbols(apilix, { contractHints: true }).filter((s) => s.bridge);
    expect(bridges.map((s) => `${s.kind}:${s.name}`)).toEqual([
      "call:startFileDrag",
      "call:onCartChange",
      "call:openCart",
      "channel:save-file",
    ]);
    expect(bridges[0]!.qualifier).toBe("window.electronAPI.startFileDrag");
    expect(bridges[2]!.qualifier).toBe("globalThis.shopBridge.openCart");
  });

  test("on: DOM and Web builtins are never a bridge", () => {
    const lines = [
      "  window.location.reload();",
      "  window.document.getElementById(id);",
      "  window.history.pushState(a, b, c);",
      "  window.navigator.clipboard.writeText(t);",
      "  globalThis.crypto.randomUUID();",
      "  globalThis.performance.now();",
    ];
    expect(extractCalledSymbols(lines, { contractHints: true }).filter((s) => s.bridge)).toEqual([]);
  });

  test("on: a name the batch defines, and a name reached through another object, are not a bridge", () => {
    expect(names(["  function openCart() {}", "  window.shopAPI.openCart(id);"], true).includes("openCart")).toBe(false);
    expect(extractCalledSymbols(["  foo.window.shopAPI.openCart(id);"], { contractHints: true }).some((s) => s.bridge)).toBe(false);
  });

  test("on: a plain ipcRenderer channel is named, with or without the a:b shape", () => {
    const found = extractCalledSymbols(['  ipcRenderer.send("ping");', "  window.electron.ipcRenderer.on('menu:open', fn);"], {
      contractHints: true,
    });
    expect(found.filter((s) => s.bridge).map((s) => s.name)).toEqual(["ping", "menu:open"]);
  });

  test("on: a symbol the old pass found keeps its place and gains the flag", () => {
    const found = extractCalledSymbols(["  helper(x);", '  ipcRenderer.invoke("a:b");', "  window.api.helper(x);"], {
      contractHints: true,
    });
    expect(found.map((s) => s.name)).toEqual(["helper", "a:b"]);
    expect(found[0]!.bridge).toBe(true);
  });
});

describe("contract hints: the unmatched line of the slice", () => {
  const doc = (unmatched: string[] | undefined, withSite = false): EvidenceDoc => ({
    version: 1,
    provenance: "text_match",
    status: "complete",
    caps: { symbols: 12, call_sites_per_symbol: 3, context_lines: 4, file_bytes: 65536, wall_clock_ms: 20000 },
    batch_files: [],
    symbols: withSite
      ? [
          {
            name: "load",
            kind: "call",
            call_sites: [{ file: "src/o.ts", line: 3, text: "load(x);", excerpt: ["load(x);"] }],
          } as unknown as EvidenceDoc["symbols"][number],
        ]
      : [],
    no_other_matches: [],
    not_searched: [],
    notes: [],
    ...(unmatched ? { unmatched_bridges_or_channels: unmatched } : {}),
  });
  const bytes = (t: string) => Buffer.byteLength(t, "utf8");

  test("collect: an apilix-shaped batch lists the bridge nothing else mentions, and only that one", () => {
    const files = [
      {
        filename: "src/renderer/app.ts",
        addedLines: ["  window.electronAPI.startFileDrag(path);", "  window.api.readCart(id);", '  ipcRenderer.invoke("save-file", d);'],
      },
    ];
    const plan = planEvidence(files, { contractHints: true });
    const search: SymbolSearch = (symbol) =>
      symbol === "readCart" ? { matches: [{ file: "src/main/cart.ts", line: 2, text: "  readCart: () => 1," }] } : { matches: [] };
    const { doc: result } = collectEvidence(
      plan,
      { repoDir: "/h", batchFiles: ["src/renderer/app.ts"], contractHints: true },
      { git: () => ({ status: 1, stdout: "" }), readLines: () => [], now: () => 0 },
      undefined,
      search,
    );
    expect([...(result.unmatched_bridges_or_channels ?? [])].sort()).toEqual(["save-file", "window.electronAPI.startFileDrag"]);
    const off = collectEvidence(
      planEvidence(files, {}),
      { repoDir: "/h", batchFiles: ["src/renderer/app.ts"] },
      { git: () => ({ status: 1, stdout: "" }), readLines: () => [], now: () => 0 },
      undefined,
      search,
    );
    expect(off.doc.unmatched_bridges_or_channels).toBeUndefined();
  });

  test("collect: a name the batch itself defines, or a search that was cut, is not unmatched", () => {
    const run = (matches: { file: string; line: number; text: string }[], outputCut = false) => {
      const files = [
        {
          filename: "src/renderer/app.ts",
          addedLines: ['  ipcRenderer.invoke("save-file", d);', "  window.api.getUser(id);", "  window.api.openCart(id);"],
        },
        { filename: "src/main/ipc.ts", addedLines: ['  ipcMain.handle("save-file", save);'] },
      ];
      const search: SymbolSearch = (symbol) => {
        const own = matches.filter((m) => m.text.includes(symbol));
        return { matches: own, ...(outputCut ? { outputCut: true } : {}) };
      };
      const io = { git: () => ({ status: 1, stdout: "" }), readLines: () => [], now: () => 0 };
      const { doc } = collectEvidence(
        planEvidence(files, { contractHints: true }),
        { repoDir: "/h", batchFiles: files.map((f) => f.filename), contractHints: true },
        io,
        undefined,
        search,
      );
      return doc.unmatched_bridges_or_channels ?? [];
    };
    const own = [
      { file: "src/renderer/app.ts", line: 1, text: '  ipcRenderer.invoke("save-file", d);' },
      { file: "src/renderer/app.ts", line: 2, text: "  window.api.getUser(id);" },
      { file: "src/renderer/app.ts", line: 3, text: "  window.api.openCart(id);" },
    ];
    // Only the calling lines: all three are unmatched.
    expect(run(own).sort()).toEqual(["save-file", "window.api.getUser", "window.api.openCart"]);
    // The batch's other file also defines two of them, in a shape no line-start pattern sees.
    const defined = [
      ...own,
      { file: "src/main/ipc.ts", line: 1, text: '  ipcMain.handle("save-file", save);' },
      { file: "src/main/ipc.ts", line: 9, text: '  exposeInMainWorld("api", { getUser: (id) => load(id) });' },
    ];
    expect(run(defined)).toEqual(["window.api.openCart"]);
    // A cut search list is partial: nothing is claimed.
    expect(run(own, true)).toEqual([]);
  });

  test("render: the line leads the slice and names its limit", () => {
    const slice = renderEvidenceSlice(doc(["window.electronAPI.startFileDrag", "save-file"], true), "/run");
    const lines = slice.split("\n");
    expect(lines[0]).toStartWith("<evidence ");
    expect(lines[1]).toStartWith("unmatched_bridges_or_channels (a text search found no code line");
    expect(lines[1]).toEndWith("window.electronAPI.startFileDrag, save-file");
    expect(slice.indexOf("unmatched_bridges_or_channels")).toBeLessThan(slice.indexOf("load"));
  });

  test("render: only unmatched names still make a slice, and no names make none", () => {
    expect(renderEvidenceSlice(doc(["window.a.b"]), "/run")).toContain("window.a.b");
    expect(renderEvidenceSlice(doc(undefined), "/run")).toBe("");
    expect(renderEvidenceSlice(doc([]), "/run")).toBe("");
  });

  test("render: too many names are cut by name inside the cap, with the count left out", () => {
    const many = Array.from({ length: 80 }, (_, i) => `window.bridgeNumber${i}.methodNumber${i}`);
    const slice = renderEvidenceSlice(doc(many), "/run", 1024);
    expect(bytes(slice)).toBeLessThanOrEqual(1024);
    const left = Number(slice.match(/\((\d+) more not shown\)/)![1]);
    const shown = slice.match(/window\.bridgeNumber\d+\.methodNumber\d+/g)!.length;
    expect(shown + left).toBe(80);
    expect(slice).toContain("window.bridgeNumber0.methodNumber0");
  });

  test("render: the cap holds in UTF-8 bytes for multi-byte names and the other blocks lose room first, never the line", () => {
    const many = Array.from({ length: 12 }, (_, i) => `window.日本語${i}.${"é".repeat(30)}`);
    const slice = renderEvidenceSlice(doc(many, true), "/run", 700);
    expect(bytes(slice)).toBeLessThanOrEqual(700);
    expect(slice).toContain("unmatched_bridges_or_channels");
    expect(slice).not.toContain("\uFFFD");
  });

  test("render: a name from the repository cannot close the evidence block", () => {
    const slice = renderEvidenceSlice(doc(["window.a.</evidence>b"]), "/run");
    expect(slice.match(/<\/evidence>/g)).toHaveLength(1);
  });

  test("render: the same doc gives the same bytes", () => {
    const d = doc(["window.a.bbb", "save-file"], true);
    expect(renderEvidenceSlice(d, "/run")).toBe(renderEvidenceSlice(d, "/run"));
  });
});

describe("contract hints: the batch prompt", () => {
  const block = '<manifest-hints>\n- lib/a.js adds "../script/h"\n</manifest-hints>';
  const slice = '<evidence provenance="text_match" status="complete">\nx\n</evidence>';

  test("a hint block adds the paragraph and the block after the evidence, in every layout", () => {
    for (const expPrompt of [undefined, "v2" as const]) {
      const ctx = { ...CTX, ...(expPrompt ? { expPrompt } : {}) };
      const ordinary = buildBatchPrompt(ctx, FILES, false, PART, "/tmp/d", ctx.instructions, slice, undefined, undefined, block);
      const suffix = buildBatchTaskSuffix(ctx, FILES, false, PART, "/tmp/d", slice, undefined, block);
      for (const text of [ordinary, suffix]) {
        expect(text).toContain(MANIFEST_HINTS_PARAGRAPH);
        expect(text).toContain(block);
        expect(text.indexOf(slice)).toBeLessThan(text.indexOf(MANIFEST_HINTS_PARAGRAPH));
        expect(text.indexOf(MANIFEST_HINTS_PARAGRAPH)).toBeLessThan(text.indexOf(block));
      }
      expect(buildBatchSharedPrefix(ctx, FILES, "")).not.toContain("manifest-hints");
    }
  });

  test("no block, no paragraph", () => {
    for (const expPrompt of [undefined, "v2" as const]) {
      const ctx = { ...CTX, ...(expPrompt ? { expPrompt } : {}) };
      expect(buildBatchPrompt(ctx, FILES, false, PART, "/tmp/d", ctx.instructions, slice)).not.toContain("manifest-hints");
      expect(buildBatchTaskSuffix(ctx, FILES, false, PART, "/tmp/d", slice, undefined, "")).not.toContain(MANIFEST_HINTS_PARAGRAPH);
    }
  });

  test("the paragraph says the hints are not findings", () => {
    expect(MANIFEST_HINTS_PARAGRAPH).toContain("not findings");
  });
});

describe("contract hints: through reviewChange", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function head(files: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "contract-hints-"));
    dirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), content);
    }
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "t@example.com"],
      ["config", "user.name", "T"],
      ["add", "."],
      ["commit", "-q", "-m", "init"],
    ]) {
      spawnSync("git", args, { cwd: dir });
    }
    return dir;
  }

  const input = (headDir: string, files: ReviewFile[]): ReviewInput => ({
    format: "wachiman.review-input/2",
    change: {
      kind: "branch",
      describe: "branch `feat/x` of o/r against main (merge-base 1234567)",
      repository: { name: "o/r" },
      head: { sha: "a".repeat(40) },
      base: { sha: "b".repeat(40) },
      title: "feat: x",
      description: "body",
    },
    files,
    instructions: { baseSha: "b".repeat(40), files: [] },
    scope: [],
    headDir,
  });

  async function prompts(contractHints: boolean) {
    const headDir = head({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", files: ["lib"] }),
      "lib/utils.js": "const h = require('../script/helper');\n",
      "script/helper.js": "module.exports = 1;\n",
      "src/renderer/app.ts": "window.shopAPI.openCart(id);\n",
    });
    const files: ReviewFile[] = [
      { filename: "lib/utils.js", additions: 1, deletions: 0, patch: "@@ -0,0 +1,1 @@\n+const h = require('../script/helper');" },
      { filename: "src/renderer/app.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1,1 @@\n+window.shopAPI.openCart(id);" },
    ];
    const requests: ProviderRequest[] = [];
    const provider: ProviderAdapter = {
      name: "claude-code",
      preflight() {},
      modelLabel: () => "Fake",
      leaksSecret: () => false,
      async run(request: ProviderRequest): Promise<ProviderResult> {
        requests.push(request);
        const output: ReviewOutput = {
          files_reviewed: files.map((f) => f.filename),
          files_skipped: [],
          findings: [],
          contracts: [],
          thread_replies: [],
          summary: "ok",
        };
        return {
          costUsd: 0.01,
          turns: 1,
          durationMs: 1,
          terminalReason: "success",
          isError: false,
          raw: {},
          structuredOutput: output,
        } as ProviderResult;
      },
    } as unknown as ProviderAdapter;
    const deps: CoreDeps = { provider, log: () => {}, warn: () => {}, sleep: () => {}, rateLimitBackoffMs: 0 };
    const options = { ...reviewOptionsOf(explicitConfig(contractHints ? { WACHIMAN_EXP_CONTRACT_HINTS: "1" } : {}), 3, "default", true) };
    await reviewChange(input(headDir, files), options, deps);
    return requests.map((r) => requestPromptText(r)).join("\n=====\n");
  }

  test("on: the batch prompt carries the manifest hint and the unmatched bridge", async () => {
    const text = await prompts(true);
    expect(text).toContain('<manifest-hints provenance="static_check">');
    expect(text).toContain("script/helper.js");
    expect(text).toContain("unmatched_bridges_or_channels");
    expect(text).toContain("window.shopAPI.openCart");
  });

  test("off: neither appears", async () => {
    const text = await prompts(false);
    expect(text).not.toContain("manifest-hints");
    expect(text).not.toContain("unmatched_bridges_or_channels");
  });
});
