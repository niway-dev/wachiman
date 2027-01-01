#!/usr/bin/env bun
/**
 * Builds the usage store into `src/usage/generated/store.generated.js`, or type-checks `src/usage` with
 * `--check-types`. How and why: docs/features/usage-store-build.md.
 *
 *   bun scripts/build-usage.ts [--check-types]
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

process.chdir(root); // docs/features/usage-store-build.md

const scratch = mkdtempSync(join(tmpdir(), "wachiman-usage-build-"));
const analysisDb = join(scratch, "analysis.db");
try {
  const db = new Database(analysisDb);
  for (const name of readdirSync(migrations)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    db.run(readFileSync(join(migrations, name), "utf8"));
  db.close();

  // Where Reylo finds its project file and its analysis database: docs/features/usage-store-build.md.
  process.env.REYLO_CONFIG = join(usage, ".reylo.yaml");
  process.env.DATABASE_URL = `sqlite:${analysisDb}`;

  if (process.argv.includes("--check-types")) {
    const tsc = Bun.spawnSync([join(root, "node_modules", "typescript", "bin", "tsc"), "-p", usage, "--noEmit", "--runExternalCode"], {
      env: { ...process.env },
    });
    process.exitCode = report(tsc.stdout.toString() + tsc.stderr.toString(), tsc.exitCode ?? 1);
  } else await build();
} finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(cache, { recursive: true, force: true });
}

/** Prints the diagnostics of the files `src/usage/tsconfig.json` includes and returns the exit code; the root `bun check` ratchet owns the rest (docs/features/usage-store-build.md). */
function report(output: string, exitCode: number): number {
  let ours = false;
  const kept: string[] = [];
  for (const line of output.split("\n")) {
    if (/^\S.*\(\d+,\d+\): /.test(line)) ours = line.startsWith("src/usage/") || line.startsWith("scripts/usage-schema-fixture.ts(");
    else if (!/^\s/.test(line)) ours = true;
    if (ours && line !== "") kept.push(line);
  }
  if (kept.length > 0) console.error(kept.join("\n"));
  return kept.length > 0 ? 1 : exitCode !== 0 && !/error TS/.test(output) ? exitCode : 0;
}

/**
 * The store migrates through Reylo's synchronous storage runner, which never loads the WebAssembly deploy engine
 * that a client `migrate()` uses. Reylo's default build of `#deploy-module` inlines that engine (about 1.2 MB), so
 * resolve it to the stand-in Reylo ships for Workers, which holds none (docs/features/usage-store-build.md).
 */
function noDeployEngine(): Bun.BunPlugin {
  return {
    name: "reylo-no-deploy-engine",
    setup(b) {
      b.onResolve({ filter: /^#deploy-module$/ }, () => ({
        path: join(root, "node_modules", "reylo", "src", "migrate-module-worker.js"),
      }));
    },
  };
}

async function build() {
  const result = await Bun.build({
    entrypoints: [join(usage, "store-entry.ts")],
    outdir: scratch,
    naming: "store.js",
    target: "bun",
    minify: false,
    sourcemap: "none",
    // Reylo types its plugin for esbuild only since 0.12; Bun.build runs the same esbuild-shaped plugin API.
    plugins: [reylo() as unknown as Bun.BunPlugin, noDeployEngine()],
  });
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  const store = readFileSync(join(scratch, "store.js"));
  const licence = readFileSync(join(root, "node_modules", "reylo", "LICENSE"));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "store.generated.js"), store);
  writeFileSync(join(out, "reylo.LICENSE"), licence);
  writeFileSync(join(out, "store.generated.d.ts"), 'export * from "../store-entry.ts";\n'); // docs/features/usage-store-build.md
  console.log(`built src/usage/generated/store.generated.js (${result.outputs[0]!.size} bytes)`);
}
