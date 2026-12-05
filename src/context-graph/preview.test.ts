import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { previewContextGraph } from "./preview.ts";
import { GO_FILES, writeRepo } from "./testing.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const PREVIEW_SCRIPT = join(import.meta.dir, "../../scripts/context-graph-preview.ts");

/** A repository with `main` holding the Go fixture and `feature` changing Redact. */
function branchRepo() {
  const repo = writeRepo(GO_FILES);
  roots.push(repo.root);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo.root });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  const path = join(repo.root, "pkg/store/store.go");
  const text = readFileSync(path, "utf8").replace("text = capText(text, len(k))", "text = capText(text, len(k)+1)");
  Bun.write(path, text);
  return { root: repo.root, commit: () => (git("add", "-A"), git("commit", "-q", "-m", "change")) };
}

describe("previewContextGraph", () => {
  test("builds the graph of a local range the way the review reads it, with no provider", async () => {
    const repo = branchRepo();
    await Bun.sleep(10);
    repo.commit();
    const out = await previewContextGraph({ repoDir: repo.root, base: "main", head: "feature", lsp: "off", budgetBytes: 24_576 });
    expect(out.files).toEqual(["pkg/store/store.go"]);
    expect(out.line).toMatch(/^context graph: 1 symbol\(s\)/);
    expect(out.block).toContain("<context-graph");
    expect(out.block).toContain("Redact");
    expect(JSON.parse(out.json!)).toMatchObject({ graph: { symbols: [{ name: "Redact" }] } });
  });

  test("the script prints the log line, then the block, and writes the JSON to --out", async () => {
    const repo = branchRepo();
    repo.commit();
    const out = join(repo.root, "..", `preview-${Date.now()}.json`);
    const run = Bun.spawnSync(
      ["bun", PREVIEW_SCRIPT, "--repo", repo.root, "--base", "main", "--head", "feature", "--lsp", "off", "--out", out],
      { env: { ...process.env, WACHIMAN_CONTEXT_GRAPH: "" } },
    );
    expect(run.exitCode).toBe(0);
    const text = run.stdout.toString();
    expect(text.indexOf("context graph: ")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("context graph: ")).toBeLessThan(text.indexOf("<context-graph"));
    expect(existsSync(out)).toBe(true);
    expect(JSON.parse(readFileSync(out, "utf8")).graph.symbols[0].name).toBe("Redact");
    rmSync(out, { force: true });
  });

  test("a usage error exits 2 and names the missing flag", () => {
    const run = Bun.spawnSync(["bun", PREVIEW_SCRIPT, "--repo", "."]);
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain("--base");
  });
});
