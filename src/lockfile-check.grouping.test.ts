import { describe, expect, test } from "bun:test";
import { lockfileFindings, LOCKFILE_MESSAGES, type LockfileKind } from "./lockfile-check";

/**
 * One graph, written once and rendered as both formats: a `package-lock.json` (entries keyed by their
 * `node_modules` path) and a `bun.lock` (entries keyed by the chain of package names). The tests name a
 * package by its path (`["a", "b"]` is `b` nested under `a`) and say which entries the diff adds.
 */
interface Pkg {
  /** Where it sits: `["x"]` at the top level, `["a", "x"]` nested under `a`. */
  path: string[];
  /** What it depends on, by name, or with a specification. */
  deps?: string[] | Record<string, string>;
  /** The npm entry's own `name`, or the bun ident's name, when it is an alias. */
  realName?: string;
  /** npm: `hasInstallScript`. bun: listed in `trustedDependencies`. */
  install?: boolean;
}

interface Graph {
  /** What the head's package.json declares. */
  declared: string[];
  /** What the lockfile's own workspace entry lists (the package.json's list unless a hand edit added more). */
  listed?: string[];
  packages: Pkg[];
}

const depsOf = (deps: Pkg["deps"]): Record<string, string> =>
  Array.isArray(deps) ? Object.fromEntries(deps.map((n) => [n, "^1.0.0"])) : (deps ?? {});
const asRecord = (names: string[]): Record<string, string> => Object.fromEntries(names.map((n) => [n, "^1.0.0"]));

const npmKey = (path: string[]) => path.map((n) => `node_modules/${n}`).join("/");
const bunKey = (path: string[]) => path.join("/");

function npmText(graph: Graph): string {
  const packages: Record<string, unknown> = { "": { name: "shop", dependencies: asRecord(graph.listed ?? graph.declared) } };
  for (const p of graph.packages) {
    const deps = depsOf(p.deps);
    packages[npmKey(p.path)] = {
      version: "1.0.0",
      ...(p.realName ? { name: p.realName } : {}),
      ...(Object.keys(deps).length > 0 ? { dependencies: deps } : {}),
      ...(p.install ? { hasInstallScript: true } : {}),
    };
  }
  return `${JSON.stringify({ name: "shop", lockfileVersion: 3, packages }, null, 2)}\n`;
}

function bunText(graph: Graph): string {
  const workspaces = { "": { name: "shop", dependencies: asRecord(graph.listed ?? graph.declared) } };
  const rows = graph.packages.map((p) => {
    const ident = `${p.realName ?? p.path[p.path.length - 1]}@1.0.0`;
    const deps = depsOf(p.deps);
    return `    ${JSON.stringify(bunKey(p.path))}: ${JSON.stringify([ident, "", Object.keys(deps).length > 0 ? { dependencies: deps } : {}, "sha512-x"])},`;
  });
  const trusted = graph.packages.filter((p) => p.install).map((p) => `    ${JSON.stringify(p.path[p.path.length - 1])},`);
  return [
    "{",
    '  "lockfileVersion": 1,',
    `  "workspaces": ${JSON.stringify(workspaces, null, 2).replace(/\n/g, "\n  ")},`,
    ...(trusted.length > 0 ? ['  "trustedDependencies": [', ...trusted, "  ],"] : []),
    '  "packages": {',
    ...rows,
    "  }",
    "}",
    "",
  ].join("\n");
}

const lineOf = (text: string, needle: string) => text.split("\n").findIndex((l) => l.includes(needle)) + 1;
const ENTRY = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*[[{]/;
/** The line of each entry key from the line that opens `"packages"` on, found in one pass. */
function entryLinesOf(rows: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = rows.findIndex((r) => r.trim().startsWith('"packages"')) + 1; i < rows.length; i++) {
    const m = (rows[i] as string).match(ENTRY);
    if (m && !out.has(JSON.parse(m[1] as string))) out.set(JSON.parse(m[1] as string), i + 1);
  }
  return out;
}

interface Diff {
  /** Entries the diff adds, by path. */
  entries?: string[][];
  /** Names whose line in the workspace entry's dependency list the diff adds. */
  listed?: string[];
  /** Entries whose install-script marker the diff adds (npm: `hasInstallScript`; bun: the `trustedDependencies` line). */
  scripts?: string[][];
  /** Removed rows, as text (a bump). */
  removed?: string[];
}

function run(kind: LockfileKind, graph: Graph, diff: Diff) {
  const text = kind === "npm" ? npmText(graph) : bunText(graph);
  const key = kind === "npm" ? npmKey : bunKey;
  const rows = text.split("\n");
  const entries = entryLinesOf(rows);
  const entryLine = (path: string[]) => entries.get(key(path)) ?? 0;
  const lines = [
    ...(diff.entries ?? []).map(entryLine),
    ...(diff.listed ?? []).map((n) => rows.findIndex((r) => r.includes(`${JSON.stringify(n)}: "^`)) + 1),
    ...(diff.scripts ?? []).map((p) =>
      kind === "npm"
        ? rows.findIndex((r, i) => i >= entryLine(p) && r.includes('"hasInstallScript"')) + 1
        : rows.findIndex((r) => r === `    ${JSON.stringify(p[p.length - 1])},`) + 1,
    ),
  ].sort((a, b) => a - b);
  const patch = [...(diff.removed ?? []).map((r) => `-${r}`), ...lines.map((n) => `@@ -1,0 +${n},1 @@\n+${rows[n - 1]}`)].join("\n");
  const file = kind === "npm" ? "package-lock.json" : "bun.lock";
  const files: Record<string, string> = {
    [file]: text,
    "package.json": JSON.stringify({ name: "shop", dependencies: asRecord(graph.declared) }),
  };
  return { text, lines, entryLine, ...lockfileFindings([{ filename: file, patch }], (p) => files[p] ?? null) };
}

const KINDS: LockfileKind[] = ["npm", "bun"];
const titles = (findings: { title: string }[]) => findings.map((f) => f.title);

/** The apilix #12 shape: two roots the lockfile lists but package.json does not, one of them with twelve packages under it. */
const JWT = [
  "jws",
  "jwa",
  "safe-buffer",
  "buffer-equal-constant-time",
  "ecdsa-sig-formatter",
  ...["includes", "isboolean", "isinteger", "isnumber", "isplainobject", "isstring", "once"].map((n) => `lodash.${n}`),
];
const apilix: Graph = {
  declared: ["express"],
  listed: ["express", "bcryptjs", "jsonwebtoken"],
  packages: [
    { path: ["express"] },
    { path: ["bcryptjs"] },
    { path: ["jsonwebtoken"], deps: [...JWT.filter((n) => n.startsWith("lodash.")), "jws"] },
    { path: ["jws"], deps: ["jwa", "safe-buffer"] },
    { path: ["jwa"], deps: ["buffer-equal-constant-time", "ecdsa-sig-formatter", "safe-buffer"] },
    { path: ["ecdsa-sig-formatter"], deps: ["safe-buffer"] },
    ...["safe-buffer", "buffer-equal-constant-time", ...JWT.filter((n) => n.startsWith("lodash."))].map((n) => ({ path: [n] })),
  ],
};
const apilixDiff: Diff = {
  entries: apilix.packages.filter((p) => p.path[0] !== "express").map((p) => p.path),
  listed: ["bcryptjs", "jsonwebtoken"],
};

describe.each(KINDS)("lockfile grouping on %s", (kind) => {
  test("an apilix-shaped diff (2 manifest roots, 12 descendants) gives exactly 2 alerts, each naming its root", () => {
    const { findings, entryLine } = run(kind, apilix, apilixDiff);
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.manifestRoot.title, LOCKFILE_MESSAGES.manifestRoot.title]);
    expect(findings.map((f) => f.line)).toEqual([entryLine(["bcryptjs"]), entryLine(["jsonwebtoken"])].sort((a, b) => a - b));
    const jwt = findings.find((f) => f.line === entryLine(["jsonwebtoken"]));
    expect(jwt?.body).toContain("Root: `jsonwebtoken`");
    expect(jwt?.body).toContain("Workspace manifest: `package.json`");
    expect(jwt?.body).toContain("It brings in 12 other new packages");
    // The first names, in lockfile order, then the rest counted.
    expect(jwt?.body).toMatch(/\(?`[^`]+`, `[^`]+`, `[^`]+`, `[^`]+`, `[^`]+` and 7 more\./);
    expect(findings.find((f) => f.line === entryLine(["bcryptjs"]))?.body).not.toContain("brings in");
  });

  test("an orphan with a child is one alert, on the orphan, naming the child", () => {
    const graph: Graph = { declared: [], packages: [{ path: ["evil"], deps: ["evil-child"] }, { path: ["evil-child"] }] };
    const { findings, entryLine } = run(kind, graph, { entries: [["evil"], ["evil-child"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.line).toBe(entryLine(["evil"]));
    expect(findings[0]?.body).toContain("It brings in 1 other new package: `evil-child`.");
  });

  test("a two-package cycle with no incoming edge is one alert, on its lowest added line", () => {
    const graph: Graph = {
      declared: [],
      packages: [
        { path: ["a"], deps: ["b"] },
        { path: ["b"], deps: ["a"] },
      ],
    };
    const { findings, entryLine } = run(kind, graph, { entries: [["a"], ["b"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.line).toBe(Math.min(entryLine(["a"]), entryLine(["b"])));
    expect(findings[0]?.body).toContain("Together: `a`, `b`.");
  });

  test("a cycle reached from a manifest root is folded into the root", () => {
    const graph: Graph = {
      declared: [],
      listed: ["r"],
      packages: [
        { path: ["r"], deps: ["a"] },
        { path: ["a"], deps: ["b"] },
        { path: ["b"], deps: ["a"] },
      ],
    };
    const { findings } = run(kind, graph, { entries: [["r"], ["a"], ["b"]], listed: ["r"] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.manifestRoot.title]);
    expect(findings[0]?.body).toContain("It brings in 2 other new packages: `a`, `b`.");
  });

  test("a diamond: a descendant of two roots is listed under both and never alerts on its own", () => {
    const graph: Graph = {
      declared: [],
      listed: ["r1", "r2"],
      packages: [{ path: ["r1"], deps: ["shared"] }, { path: ["r2"], deps: ["shared"] }, { path: ["shared"] }],
    };
    const { findings, entryLine } = run(kind, graph, { entries: [["r1"], ["r2"], ["shared"]], listed: ["r1", "r2"] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.manifestRoot.title, LOCKFILE_MESSAGES.manifestRoot.title]);
    expect(findings.map((f) => f.line)).toEqual([entryLine(["r1"]), entryLine(["r2"])]);
    for (const f of findings) expect(f.body).toContain("`shared`");
  });

  test("a new descendant whose parent entry is unchanged and unreached still alerts on its own", () => {
    const graph: Graph = { declared: [], packages: [{ path: ["old-orphan"], deps: ["child"] }, { path: ["child"] }] };
    const { findings, entryLine } = run(kind, graph, { entries: [["child"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.line).toBe(entryLine(["child"]));
  });

  test("a root whose entry line is unchanged anchors on the line that lists it in the workspace entry", () => {
    const graph: Graph = { declared: [], listed: ["r"], packages: [{ path: ["r"], deps: ["child"] }, { path: ["child"] }] };
    const { findings, lines, text } = run(kind, graph, { entries: [["child"]], listed: ["r"] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.manifestRoot.title]);
    expect(findings[0]?.line).toBe(lineOf(text, '"r": "^'));
    expect(lines).toContain(findings[0]?.line as number);
    expect(findings[0]?.body).toContain("It brings in 1 other new package: `child`.");
  });

  test("a root whose entry and listing are both unchanged anchors on the workspace entry", () => {
    const graph: Graph = { declared: [], listed: ["r"], packages: [{ path: ["r"], deps: ["child"] }, { path: ["child"] }] };
    const { findings, text } = run(kind, graph, { entries: [["child"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.manifestRoot.title]);
    expect(findings[0]?.line).toBe(lineOf(text, '"": {'));
  });

  test("an install script on a descendant is not hidden by the grouping", () => {
    const graph: Graph = {
      declared: [],
      listed: ["r"],
      packages: [
        { path: ["r"], deps: ["child"] },
        { path: ["child"], install: true },
      ],
    };
    const { findings } = run(kind, graph, { entries: [["r"], ["child"]], listed: ["r"], scripts: [["child"]] });
    expect(titles(findings).sort()).toEqual(
      [
        LOCKFILE_MESSAGES.manifestRoot.title,
        kind === "npm" ? LOCKFILE_MESSAGES.installScript.title : LOCKFILE_MESSAGES.trusted.title,
      ].sort(),
    );
  });

  test("an orphan with an install script alerts twice: once for the package, once for the script", () => {
    const graph: Graph = { declared: [], packages: [{ path: ["evil"], install: true }] };
    const { findings } = run(kind, graph, { entries: [["evil"]], scripts: [["evil"]] });
    expect(titles(findings).sort()).toEqual(
      [LOCKFILE_MESSAGES.undeclared.title, kind === "npm" ? LOCKFILE_MESSAGES.installScript.title : LOCKFILE_MESSAGES.trusted.title].sort(),
    );
  });

  test("a nested copy of a name is reached through its parent, and a hoisted copy nobody resolves to still alerts", () => {
    const graph: Graph = {
      declared: ["a"],
      packages: [{ path: ["a"], deps: ["b"] }, { path: ["a", "b"] }, { path: ["b"] }],
    };
    // Name matching would call both `b` reached; resolution reaches only the one `a` would load.
    const { findings, entryLine } = run(kind, graph, { entries: [["a", "b"], ["b"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.line).toBe(entryLine(["b"]));
  });

  test("a hoisted copy is what a package without its own nested copy resolves to", () => {
    const graph: Graph = { declared: ["a"], packages: [{ path: ["a"], deps: ["b"] }, { path: ["b"] }, { path: ["x", "b"] }] };
    const { findings, entryLine } = run(kind, graph, { entries: [["b"], ["x", "b"]] });
    expect(findings.map((f) => f.line)).toEqual([entryLine(["x", "b"])]);
  });

  test("an injected package that reuses a common name stays alerting, though the real one is reached", () => {
    const graph: Graph = {
      declared: ["a"],
      packages: [
        { path: ["a"], deps: ["lodash"] },
        { path: ["lodash"] },
        { path: ["evil"], deps: ["lodash"] },
        { path: ["evil", "lodash"] },
      ],
    };
    const { findings, entryLine } = run(kind, graph, { entries: [["evil"], ["evil", "lodash"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.line).toBe(entryLine(["evil"]));
    expect(findings[0]?.body).toContain("`lodash`");
  });

  test("an alias is met only by the package it names", () => {
    const aliased = (realName: string): Graph => ({
      declared: ["a"],
      packages: [
        { path: ["a"], deps: { alias: "npm:real@1" } },
        { path: ["alias"], realName },
      ],
    });
    expect(run(kind, aliased("real"), { entries: [["alias"]] }).findings).toEqual([]);
    const swapped = run(kind, aliased("other"), { entries: [["alias"]] });
    expect(titles(swapped.findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
  });

  test("an edge that does not resolve keeps the package's own alert", () => {
    const graph: Graph = {
      declared: ["a", "other"],
      packages: [{ path: ["a"], deps: ["child"] }, { path: ["other"] }, { path: ["other", "child"] }],
    };
    // `a` asks for `child`, but the only copy sits under `other`, which `a` never looks into.
    const { findings, entryLine } = run(kind, graph, { entries: [["other", "child"]] });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.line).toBe(entryLine(["other", "child"]));
  });

  test("a version bump of an unreached package is still not new", () => {
    const graph: Graph = { declared: [], packages: [{ path: ["old"] }] };
    const key = kind === "npm" ? npmKey(["old"]) : bunKey(["old"]);
    const removed = kind === "npm" ? `    "${key}": {` : `    "${key}": ["old@0.9.0", "", {}, "sha512-old"],`;
    expect(run(kind, graph, { entries: [["old"]], removed: [removed] }).findings).toEqual([]);
  });

  test("a head with a very long chain of new packages is read without exhausting the stack", () => {
    const n = 20000;
    const packages: Pkg[] = Array.from({ length: n }, (_, i) => ({ path: [`p${i}`], ...(i + 1 < n ? { deps: [`p${i + 1}`] } : {}) }));
    const { findings } = run(kind, { declared: [], packages }, { entries: packages.map((p) => p.path) });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.body).toContain("It brings in 19999 other new packages");
  });

  test("many missing roots over one shared tail stay linear, and every root still alerts", () => {
    const n = 30000;
    const names = Array.from({ length: n }, (_, i) => `p${i}`);
    const packages: Pkg[] = names.map((name, i) => ({ path: [name], ...(i + 1 < n ? { deps: [names[i + 1] as string] } : {}) }));
    const started = performance.now();
    const { findings } = run(kind, { declared: [], listed: names, packages }, { entries: packages.map((p) => p.path) });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(findings).toHaveLength(n);
    expect(new Set(titles(findings))).toEqual(new Set([LOCKFILE_MESSAGES.manifestRoot.title]));
  });

  test("one huge cycle of new packages is one alert and does not overflow the argument stack", () => {
    const n = 150000;
    const packages: Pkg[] = Array.from({ length: n }, (_, i) => ({ path: [`c${i}`], deps: [`c${(i + 1) % n}`] }));
    const { findings } = run(kind, { declared: [], packages }, { entries: packages.map((p) => p.path) });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
    expect(findings[0]?.body).toContain("and 149995 more");
  });

  test("many separate orphans each alert, and the findings are returned whole", () => {
    const n = 150000;
    const packages: Pkg[] = Array.from({ length: n }, (_, i) => ({ path: [`o${i}`] }));
    const { findings } = run(kind, { declared: [], packages }, { entries: packages.map((p) => p.path) });
    expect(findings).toHaveLength(n);
  });

  test("an entry with a huge key and thousands of dependencies resolves nothing and costs little", () => {
    const deps = Array.from({ length: 5000 }, (_, i) => `d${i}`);
    const packages: Pkg[] = [{ path: Array.from({ length: 6600 }, () => "a"), deps }];
    const started = performance.now();
    const { findings } = run(kind, { declared: [], packages }, { entries: packages.map((p) => p.path) });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
  });

  test("a deep but plausible key with a flood of dependencies stops at the resolve budget", () => {
    // The last dependency is a real new entry; once the budget is spent it no longer resolves, so it keeps its own alert.
    const deps = [...Array.from({ length: 250000 }, (_, i) => `d${i}`), "target"];
    const packages: Pkg[] = [{ path: Array.from({ length: 40 }, () => "abcdef"), deps }, { path: ["target"] }];
    const started = performance.now();
    const { findings } = run(kind, { declared: [], packages }, { entries: packages.map((p) => p.path) });
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title, LOCKFILE_MESSAGES.undeclared.title]);
  }, 30_000);

  test("a dependency list within the resolve budget still groups what it reaches", () => {
    const deps = [...Array.from({ length: 1000 }, (_, i) => `d${i}`), "target"];
    const packages: Pkg[] = [{ path: Array.from({ length: 40 }, () => "abcdef"), deps }, { path: ["target"] }];
    const { findings } = run(kind, { declared: [], packages }, { entries: packages.map((p) => p.path) });
    expect(titles(findings)).toEqual([LOCKFILE_MESSAGES.undeclared.title]);
  });

  test("past the grouping budget, a root the diff does not touch stays quiet", () => {
    const n = 30000;
    const names = Array.from({ length: n }, (_, i) => `p${i}`);
    const packages: Pkg[] = names.map((name, i) => ({ path: [name], ...(i + 1 < n ? { deps: [names[i + 1] as string] } : {}) }));
    // Odd packages are old: their entries are not in the diff, and they are listed in the workspace entry already.
    const entries = packages.filter((_, i) => i % 2 === 0).map((p) => p.path);
    const { findings } = run(kind, { declared: [], listed: names, packages }, { entries });
    expect(findings.length).toBeGreaterThanOrEqual(n / 2);
    expect(findings.length).toBeLessThan(n / 2 + 1000);
  });

  test("the root workspace resolves from the top level, not from beneath the project's own name", () => {
    // A package named like the project has its own nested `x`; the root's `x` is the top-level one.
    const graph: Graph = { declared: ["x"], packages: [{ path: ["shop"] }, { path: ["shop", "x"] }, { path: ["x"] }] };
    expect(run(kind, graph, { entries: [["x"]] }).findings).toEqual([]);
  });

  test("no message says nothing in the lockfile depends on the package, or promises an install failure", () => {
    for (const message of Object.values(LOCKFILE_MESSAGES)) {
      expect(message.body).not.toMatch(/no other package in the lockfile|nothing (else )?(in the lockfile )?depends/i);
      expect(message.body).not.toMatch(/\bwill fail\b|breaks? the install/i);
    }
    expect(LOCKFILE_MESSAGES.manifestRoot.body).toContain("does not show that an install would fail");
  });
});
