import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TS_LSP_VERSION, TS_VERSION } from "../src/context-graph/lsp/install";

// Textual, like ranker-workflow.test.ts: no YAML dependency (docs/architecture.md ("Dependencies need the owner")).
const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const KEY = `ts-lsp-\${{ runner.os }}-${TS_LSP_VERSION}-${TS_VERSION}`;

for (const file of ["review.yml", "review-platform.yml", "wachiman-platform.yml"]) {
  describe(`${file}: the opt-in TypeScript language server`, () => {
    const text = read(`.github/workflows/${file}`);
    const steps = text.split(/\n {6}- name: /).slice(1);
    const named = (name: string) => steps.filter((s) => s.startsWith(name));

    test("context_lsp is a string input that defaults to auto", () => {
      expect(text).toMatch(/\n {6}context_lsp:\n(?: {8}.*\n)*? {8}type: string\n {8}default: "auto"\n/);
    });

    test("the install runs only when context_lsp is on, in both jobs", () => {
      for (const name of ["Restore TypeScript LSP cache", "Install TypeScript LSP", "Save TypeScript LSP cache"]) {
        const found = named(name);
        expect(found).toHaveLength(2);
        for (const s of found) expect(s).toMatch(/\n {8}if: inputs\.context_lsp == 'on'/);
      }
    });

    test("the cache is saved right after a good install, never in a post-job hook", () => {
      // `actions/cache@` saves in a post-job hook, after the review ran; only restore and save are used.
      expect(text).not.toMatch(/uses: actions\/cache@/);
      for (const s of named("Save TypeScript LSP cache")) {
        expect(s).toContain("steps.lsp.outputs.installed == 'true'");
        expect(s).toContain("steps.lsp-cache.outputs.cache-hit != 'true'");
      }
    });

    test("the cache key carries the pinned versions", () => {
      for (const name of ["Restore TypeScript LSP cache", "Save TypeScript LSP cache"]) {
        for (const s of named(name)) expect(s).toContain(`key: ${KEY}`);
      }
    });

    test("WACHIMAN_CONTEXT_LSP goes only to the two steps that review", () => {
      const carrying = steps.filter((s) => s.includes("WACHIMAN_CONTEXT_LSP")).map((s) => s.split("\n")[0]);
      expect(carrying).toEqual(["Review the pull request", "Review or answer"]);
      for (const s of steps.filter((s) => /^(Review the pull request|Review or answer)/.test(s))) {
        expect(s).toContain("WACHIMAN_CONTEXT_LSP: ${{ inputs.context_lsp }}");
      }
    });
  });
}
