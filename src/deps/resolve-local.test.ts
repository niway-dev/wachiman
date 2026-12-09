import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { escapeModulePath, externalImports, goImports, goModCacheOf, MAX_DEP_DIRS, resolveLocalDeps } from "./resolve-local.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A directory tree from `path -> text`. A `null` text makes a directory; a `{ link }` makes a symlink. */
function tree(files: Record<string, string | null | { link: string }>): string {
  const root = mkdtempSync(join(tmpdir(), "wachiman-deps-"));
  roots.push(root);
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    if (body === null) mkdirSync(full, { recursive: true });
    else if (typeof body === "object") symlinkSync(body.link, full);
    else writeFileSync(full, body);
  }
  return root;
}

const pkg = (name: string, version: string) => JSON.stringify({ name, version });

describe("externalImports (TypeScript and JavaScript)", () => {
  test("reads package names from static, re-export, require and dynamic imports", () => {
    const text = [
      `import { a } from "lexical";`,
      `import type { B } from 'zod';`,
      `export { c } from "react-dom/client";`,
      `const d = require("left-pad");`,
      `const e = await import("p-limit");`,
    ].join("\n");
    expect(externalImports("src/a.ts", text).sort()).toEqual(["left-pad", "lexical", "p-limit", "react-dom", "zod"]);
  });

  test("keeps the whole scope of a scoped package and drops its subpath", () => {
    expect(externalImports("a.ts", `import x from "@org/pkg/sub/deep";`)).toEqual(["@org/pkg"]);
  });

  test("skips relative, absolute, node builtin, bun and private (#) specifiers", () => {
    const text = [
      `import a from "./local";`,
      `import b from "../up";`,
      `import c from "/abs/path";`,
      `import d from "node:fs";`,
      `import e from "fs";`,
      `import f from "bun:test";`,
      `import g from "#internal/x";`,
    ].join("\n");
    expect(externalImports("a.ts", text)).toEqual([]);
  });
});

describe("goImports", () => {
  test("reads single-line, aliased and block imports, and skips standard-library paths", () => {
    const text = [
      `package main`,
      `import "fmt"`,
      `import alias "github.com/acme/tool"`,
      `import (`,
      `  "encoding/json"`,
      `  _ "github.com/Foo/Bar/sub"`,
      `)`,
    ].join("\n");
    expect(goImports(text).sort()).toEqual(["github.com/Foo/Bar/sub", "github.com/acme/tool"]);
  });
});

describe("escapeModulePath", () => {
  test("escapes uppercase letters as ! and the lowercase letter, as the Go module cache does", () => {
    expect(escapeModulePath("github.com/Azure/go-autorest")).toBe("github.com/!azure/go-autorest");
    expect(escapeModulePath("github.com/acme/tool")).toBe("github.com/acme/tool");
  });
});

describe("goModCacheOf", () => {
  test("uses GOMODCACHE, else the first GOPATH entry, else HOME/go", () => {
    expect(goModCacheOf({ GOMODCACHE: "/cache" })).toBe("/cache");
    expect(goModCacheOf({ GOPATH: "/gp1:/gp2" })).toBe("/gp1/pkg/mod");
    expect(goModCacheOf({ HOME: "/home/u" })).toBe("/home/u/go/pkg/mod");
  });
});

describe("resolveLocalDeps: TypeScript node_modules", () => {
  test("resolves an unscoped package to its directory under the checkout's node_modules, with its version", () => {
    const local = tree({ "node_modules/lexical/package.json": pkg("lexical", "0.49.0") });
    const head = tree({ "src/editor.ts": `import { createEditor } from "lexical";\n` });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["src/editor.ts"], goModCache: "/none" });
    expect(deps.entries).toEqual([{ name: "lexical", version: "0.49.0", dir: join(local, "node_modules/lexical") }]);
    expect(deps.dirs).toEqual([join(local, "node_modules/lexical")]);
  });

  test("resolves a scoped package under its scope directory", () => {
    const local = tree({ "node_modules/@org/pkg/package.json": pkg("@org/pkg", "2.1.0") });
    const head = tree({ "a.ts": `import x from "@org/pkg/sub";\n` });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["a.ts"], goModCache: "/none" });
    expect(deps.entries).toEqual([{ name: "@org/pkg", version: "2.1.0", dir: join(local, "node_modules/@org/pkg") }]);
  });

  test("walks up from the changed file to the nearest node_modules, and prefers the nearest one", () => {
    const local = tree({
      "node_modules/shared/package.json": pkg("shared", "1.0.0"),
      "packages/a/node_modules/shared/package.json": pkg("shared", "9.9.9"),
      "packages/a/node_modules/only-here/package.json": pkg("only-here", "3.0.0"),
      "node_modules/only-here/package.json": pkg("only-here", "0.0.1"),
      "packages/a/src/x.ts": "",
    });
    const head = tree({ "packages/a/src/x.ts": `import "shared";\nimport "only-here";\n` });
    const deps = resolveLocalDeps({
      localRepoDir: local,
      headDir: head,
      files: ["packages/a/src/x.ts"],
      goModCache: "/none",
    });
    expect(deps.entries.map((e) => [e.name, e.version, e.dir])).toEqual([
      ["only-here", "3.0.0", join(local, "packages/a/node_modules/only-here")],
      ["shared", "9.9.9", join(local, "packages/a/node_modules/shared")],
    ]);
  });

  test("follows a pnpm-style symlink to the real directory", () => {
    const local = tree({
      "node_modules/.pnpm/zod@3.22.4/node_modules/zod/package.json": pkg("zod", "3.22.4"),
      "node_modules/zod": { link: join(".pnpm", "zod@3.22.4", "node_modules", "zod") },
    });
    const head = tree({ "a.ts": `import { z } from "zod";\n` });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["a.ts"], goModCache: "/none" });
    expect(deps.dirs).toEqual([join(local, "node_modules/.pnpm/zod@3.22.4/node_modules/zod")]);
    expect(deps.entries[0]!.version).toBe("3.22.4");
  });

  test("skips a package whose node_modules entry is not a directory", () => {
    const local = tree({ "node_modules/broken": { link: "/definitely/not/here" } });
    const head = tree({ "a.ts": `import "broken";\n` });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["a.ts"], goModCache: "/none" });
    expect(deps.dirs).toEqual([]);
  });
});

describe("resolveLocalDeps: Go module cache", () => {
  test("maps a root go.mod require to GOMODCACHE/<escaped module>@<version>", () => {
    const local = tree({ "go.mod": `module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/Foo/Bar v1.2.3\n)\n` });
    const cache = tree({ "github.com/!foo/!bar@v1.2.3/go.mod": "module github.com/Foo/Bar\n" });
    const head = tree({
      "go.mod": `module example.com/app\n\nrequire github.com/Foo/Bar v1.2.3\n`,
      "main.go": `package main\n\nimport _ "github.com/Foo/Bar/sub"\n`,
    });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["main.go"], goModCache: cache });
    expect(deps.entries).toEqual([{ name: "github.com/Foo/Bar", version: "v1.2.3", dir: join(cache, "github.com/!foo/!bar@v1.2.3") }]);
  });

  test("uses the nearest enclosing go.mod of a changed file, not the root one", () => {
    const local = tree({ "go.mod": `module example.com/app\n\nrequire github.com/acme/tool v1.0.0\n` });
    const cache = tree({
      "github.com/acme/tool@v1.0.0/x.go": "",
      "github.com/acme/tool@v2.0.0/x.go": "",
    });
    const head = tree({
      "go.mod": `module example.com/app\n\nrequire github.com/acme/tool v1.0.0\n`,
      "svc/go.mod": `module example.com/app/svc\n\nrequire github.com/acme/tool v2.0.0\n`,
      "svc/handler.go": `package svc\n\nimport "github.com/acme/tool"\n`,
    });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["svc/handler.go"], goModCache: cache });
    expect(deps.entries.map((e) => [e.name, e.version])).toEqual([["github.com/acme/tool", "v2.0.0"]]);
  });

  test("skips a module that is not in the cache, and a module with a replace directive", () => {
    const local = tree({});
    const cache = tree({ "github.com/forked/mod@v1.0.0/x.go": "" });
    const head = tree({
      "go.mod": `module example.com/app\n\nrequire (\n\tgithub.com/missing/mod v1.0.0\n\tgithub.com/forked/mod v1.0.0\n)\n\nreplace github.com/forked/mod => ../forked\n`,
      "main.go": `package main\n\nimport (\n\t_ "github.com/missing/mod"\n\t_ "github.com/forked/mod"\n)\n`,
    });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["main.go"], goModCache: cache });
    expect(deps.dirs).toEqual([]);
  });
});

describe("resolveLocalDeps: limits, skips and the prompt note", () => {
  test(`caps the resolved directories at MAX_DEP_DIRS (${MAX_DEP_DIRS}), most imported first`, () => {
    const names = Array.from({ length: 10 }, (_, i) => `dep${String(i).padStart(2, "0")}`);
    const local = tree(Object.fromEntries(names.map((n) => [`node_modules/${n}/package.json`, pkg(n, "1.0.0")])));
    // dep09 is imported by both files, so it ranks first; the rest tie and sort by name.
    const head = tree({
      "a.ts": names.map((n) => `import "${n}";`).join("\n") + `\nimport "dep09";\n`,
      "b.ts": `import "dep09";\n`,
    });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["a.ts", "b.ts"], goModCache: "/none" });
    expect(MAX_DEP_DIRS).toBe(8);
    expect(deps.dirs).toHaveLength(8);
    expect(deps.entries.map((e) => e.name)).toEqual(["dep09", ...names.slice(0, 7)]);
  });

  test("missing packages are skipped without an error and do not count against the cap", () => {
    const local = tree({ "node_modules/present/package.json": pkg("present", "1.0.0") });
    const head = tree({ "a.ts": `import "absent";\nimport "present";\n` });
    const deps = resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["a.ts"], goModCache: "/none" });
    expect(deps.entries.map((e) => e.name)).toEqual(["present"]);
  });

  test("a deleted changed file, a file outside the checkout and an unreadable file add nothing", () => {
    const local = tree({ "node_modules/lexical/package.json": pkg("lexical", "0.49.0") });
    // The checkout is `head/`; `outside.ts` sits beside it and imports a package that is installed.
    const root = tree({
      "head/kept.ts": `export const x = 1;\n`,
      "head/sub": null,
      "outside.ts": `import "lexical";\n`,
    });
    const deps = resolveLocalDeps({
      localRepoDir: local,
      headDir: join(root, "head"),
      files: ["gone.ts", "../outside.ts", "sub", "kept.ts"],
      goModCache: "/none",
    });
    expect(deps.entries).toEqual([]);
  });

  test("a module name that climbs out of node_modules or the cache is refused, even when the target exists", () => {
    const local = tree({ "package.json": pkg("root", "1.0.0"), "node_modules/x/package.json": pkg("x", "1.0.0") });
    const head = tree({ "a.ts": `import "@../..";\n` });
    expect(resolveLocalDeps({ localRepoDir: local, headDir: head, files: ["a.ts"], goModCache: "/none" }).entries).toEqual([]);
  });

  test("a Go require that climbs out of the module cache is refused, even when the target exists", () => {
    const root = tree({ "escape@v1.0.0/x.go": "", "cache/keep": "" });
    const head = tree({
      "go.mod": `module example.com/app\n\nrequire ../escape v1.0.0\n`,
      "main.go": `package main\n\nimport _ "../escape"\n`,
    });
    const deps = resolveLocalDeps({
      localRepoDir: tree({}),
      headDir: head,
      files: ["main.go"],
      goModCache: join(root, "cache"),
    });
    expect(deps.entries).toEqual([]);
  });

  test("the note lists each resolved path, is deterministic, and stays within about 2 KB", () => {
    const local = tree({ "node_modules/lexical/package.json": pkg("lexical", "0.49.0") });
    const head = tree({ "a.ts": `import "lexical";\n` });
    const args = { localRepoDir: local, headDir: head, files: ["a.ts"], goModCache: "/none" };
    const first = resolveLocalDeps(args);
    expect(resolveLocalDeps(args).note).toBe(first.note);
    expect(first.note).toContain(`lexical@0.49.0 -> ${join(local, "node_modules/lexical")}`);
    expect(first.note).toContain("Open their implementation");
    expect(Buffer.byteLength(first.note)).toBeLessThanOrEqual(2048);
  });

  test("the note is empty when nothing resolves, so the prompt does not change", () => {
    const deps = resolveLocalDeps({
      localRepoDir: tree({ "README.md": "" }),
      headDir: tree({ "a.ts": `import "nothing-here";\n` }),
      files: ["a.ts"],
      goModCache: "/none",
    });
    expect(deps).toEqual({ dirs: [], entries: [], note: "" });
  });
});
