/**
 * The usage store is the one part of the package that is built ahead of time (ADR 0002, amendment
 * 2026-12-02): `scripts/build-usage.ts` turns `src/usage/store-entry.ts`, its `.sql` queries and Reylo's
 * migration runner into one plain module, `src/usage/generated/store.generated.js`. It runs beside a signed-in
 * session on a laptop, so this test checks the built file itself, on every run: it loads nothing but
 * `bun:sqlite` and Node built-ins, it never reads the environment, and it runs alone from an empty
 * folder with an unrelated `DATABASE_URL` set (AC13). No model, no network.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const built = join(root, "src", "usage", "generated", "store.generated.js");
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** Every module the file loads: static imports, dynamic `import()` and `require()` with a literal. */
function loadedModules(source: string): string[] {
  const found = new Set<string>();
  for (const { path } of new Bun.Transpiler({ loader: "js" }).scan(source).imports) found.add(path);
  for (const m of source.matchAll(/\b(?:import|require)\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) found.add(m[1]);
  return [...found];
}

describe("the built usage store module", () => {
  test("the build output exists (run `bun scripts/build-usage.ts`)", () => {
    expect(existsSync(built)).toBe(true);
  });

  test("it loads nothing but bun:sqlite and node:* built-ins", () => {
    const loaded = loadedModules(readFileSync(built, "utf8"));
    expect(loaded.filter((spec) => spec !== "bun:sqlite" && !spec.startsWith("node:"))).toEqual([]);
  });

  test("it never reads the environment and starts no thread or process", () => {
    const source = readFileSync(built, "utf8");
    for (const forbidden of ["process.env", "Bun.env", "DATABASE_URL", "worker_threads", "child_process"]) {
      expect({ forbidden, found: source.includes(forbidden) }).toEqual({ forbidden, found: false });
    }
  });

  test("a copy in an empty folder migrates and queries a database, with an unrelated DATABASE_URL set", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-store-"));
    scratch.push(dir);
    cpSync(built, join(dir, "store.generated.js"));
    writeFileSync(
      join(dir, "run.js"),
      [
        'import { Database } from "bun:sqlite";',
        'import { getMeta, migrate } from "./store.generated.js";',
        'const db = new Database(":memory:");',
        "const ran = migrate(db);",
        'db.run("insert into meta (key, value) values (?, ?)", ["schema", "1"]);',
        'const found = await getMeta.run(db, { key: "schema" });',
        'const missing = await getMeta.run(db, { key: "nothing" });',
        "console.log(JSON.stringify({ ran, found, missing }));",
        "",
      ].join("\n"),
    );
    const out = Bun.spawnSync([process.execPath, "run.js"], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: "postgres://nobody@127.0.0.1:1/x" },
    });
    expect(out.stderr.toString()).toBe("");
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString())).toEqual({
      ran: [expect.stringMatching(/^\d{14}_init\.sql$/)],
      found: { value: "1" },
      missing: null,
    });
  });
});
