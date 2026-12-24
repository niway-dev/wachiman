// Usage (WACHIMAN_EXP_GRAPH_PLUS=1 in the environment builds the experimental graph):
//   bun scripts/context-graph-preview.ts --repo <dir> --base <ref> --head <ref> [--lsp auto|on|off] [--bytes N] [--out file.json]
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_CONTEXT_GRAPH_BYTES } from "../src/config.ts";
import { previewContextGraph } from "../src/context-graph/preview.ts";

const FLAGS = ["--repo", "--base", "--head", "--lsp", "--bytes", "--out"];
const fail = (message: string): never => {
  console.error(
    `${message}\nusage: bun scripts/context-graph-preview.ts --repo <dir> --base <ref> --head <ref> [--lsp auto|on|off] [--bytes N] [--out file.json]`,
  );
  process.exit(2);
};

const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const flag = argv[i]!;
  const value = argv[i + 1];
  if (!FLAGS.includes(flag)) fail(`unknown flag ${flag}`);
  if (value === undefined) fail(`${flag} needs a value`);
  args.set(flag, value!);
}
for (const required of ["--repo", "--base", "--head"]) if (!args.has(required)) fail(`${required} is required`);
const lsp = args.get("--lsp") ?? "auto";
if (lsp !== "auto" && lsp !== "on" && lsp !== "off") fail(`--lsp must be auto, on or off, got "${lsp}"`);
const bytes = args.has("--bytes") ? Number(args.get("--bytes")) : DEFAULT_CONTEXT_GRAPH_BYTES;
if (!Number.isInteger(bytes) || bytes <= 0) fail(`--bytes must be a positive integer, got "${args.get("--bytes")}"`);

try {
  const out = await previewContextGraph({
    repoDir: resolve(args.get("--repo")!),
    base: args.get("--base")!,
    head: args.get("--head")!,
    lsp: lsp as "auto" | "on" | "off",
    budgetBytes: bytes,
    plus: ["1", "true"].includes(process.env.WACHIMAN_EXP_GRAPH_PLUS?.trim() ?? ""),
  });
  console.log(out.line);
  for (const reason of out.reasons) console.log(`context graph: ${reason}`);
  console.log(out.block || "(no block: the change touches no symbol the index knows)");
  if (args.has("--out") && out.json) writeFileSync(resolve(args.get("--out")!), out.json);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
