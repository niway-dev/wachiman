#!/usr/bin/env bun
/**
 * Builds the usage store (`src/usage/store-entry.ts`, its `.sql` queries and Reylo's migration runner) into
 * one plain module, `src/usage/generated/store.generated.js` (ADR 0002, amendment 2026-12-02). The module is committed,
 * and CI rebuilds it and fails on any difference, so the output must not depend on the machine or the folder.
 *
 *   bun scripts/build-usage.ts                build src/usage/generated/store.generated.js
 *   bun scripts/build-usage.ts --check-types  type-check src/usage with TypeScript 7.1, which can read the `.sql` imports
 *
 * `bun check` cannot type a `.sql` import (TS2307), so the root tsconfig.json leaves `src/usage` out and
 * `src/usage/tsconfig.json` is checked here with `tsc --runExternalCode`, the flag that lets TypeScript run
 * Reylo's content mapper (ADR 0002, amendment 2026-12-02).
 *
 * Reylo reads each query's types from a SQLite database that has the migrations applied. This script makes a
 * throwaway one in a temp folder, points Reylo at it for this process only, and removes it, with Reylo's
 * `.cache`, afterwards. Reylo is a development dependency; the built file needs none of it to run.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import reylo from "reylo/esbuild";

const root = join(import.meta.dir, "..");
const usage = join(root, "src", "usage");
const migrations = join(usage, "schema", "migrations");
const out = join(usage, "generated");
const cache = join(usage, "schema", ".cache");

// Bun writes each bundled file's path, relative to the working directory, into the output as a comment.
process.chdir(root);

const scratch = mkdtempSync(join(tmpdir(), "wachiman-usage-build-"));
const analysisDb = join(scratch, "analysis.db");
try {
  const db = new Database(analysisDb);
  for (const name of readdirSync(migrations)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    db.run(readFileSync(join(migrations, name), "utf8"));
  db.close();

  // Reylo finds its project file and database through these two variables, read once when the plugin loads.
  process.env.REYLO_CONFIG = join(usage, ".reylo.yaml");
  process.env.DATABASE_URL = `sqlite:${analysisDb}`;

  if (process.argv.includes("--check-types")) {
    const tsc = Bun.spawnSync([join(root, "node_modules", "typescript", "bin", "tsc"), "-p", usage, "--noEmit", "--runExternalCode"], {
      env: { ...process.env },
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exitCode = tsc.exitCode;
  } else await build();
} finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(cache, { recursive: true, force: true });
}

async function build() {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(usage, "store-entry.ts")],
    outdir: scratch,
    naming: "store.js",
    target: "bun",
    minify: false,
    sourcemap: "none",
    plugins: [reylo()],
  });
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  writeFileSync(join(out, "store.generated.js"), readFileSync(join(scratch, "store.js")));
  // Reylo's runner is inside store.generated.js, and its MIT licence asks for the notice to travel with it.
  writeFileSync(join(out, "reylo.LICENSE"), readFileSync(join(root, "node_modules", "reylo", "LICENSE")));
  console.log(`built src/usage/generated/store.generated.js (${result.outputs[0]!.size} bytes)`);
}
