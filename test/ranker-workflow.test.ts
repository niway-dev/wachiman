import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Textual, like workflow-gate.test.ts: no YAML dependency (ADR 0002). The ranker's key is an optional
// secret and its switch an optional input, and both reach only the steps that run a review.
const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

for (const file of ["review.yml", "review-platform.yml", "wachiman-platform.yml"]) {
  describe(`${file}: the ranker`, () => {
    const text = read(`.github/workflows/${file}`);
    const steps = text.split(/\n {6}- name: /).slice(1);

    test("declares an optional secret and an optional input that defaults to empty", () => {
      expect(text).toMatch(/\n {6}TYPESAFE_API_KEY:\n(?: {8}.*\n)*? {8}required: false\n/);
      expect(text).toMatch(/\n {6}ranker:\n(?: {8}.*\n)*? {8}type: string\n {8}default: ""\n/);
    });

    test("TYPESAFE_API_KEY and WACHIMAN_RANKER go only to the two steps that review", () => {
      const carrying = steps.filter((s) => s.includes("TYPESAFE_API_KEY") || s.includes("WACHIMAN_RANKER")).map((s) => s.split("\n")[0]);
      expect(carrying).toEqual(["Review the pull request", "Review or answer"]);
      for (const s of steps.filter((s) => /^(Review the pull request|Review or answer)/.test(s))) {
        expect(s).toContain("TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}");
        expect(s).toContain("WACHIMAN_RANKER: ${{ inputs.ranker }}");
      }
    });

    test("no other place reads the secret", () => {
      expect(text.match(/secrets\.TYPESAFE_API_KEY/g)).toHaveLength(2);
    });
  });
}

describe("the caller templates", () => {
  for (const file of ["templates/caller-workflow.yml", "templates/wachiman-review-caller.yml"]) {
    test(`${file} documents the optional secret and input, commented out`, () => {
      const text = read(file);
      expect(text).toMatch(/^\s*#\s*TYPESAFE_API_KEY: \$\{\{ secrets\.TYPESAFE_API_KEY \}\}/m);
      expect(text).toMatch(/^\s*#\s*(WACHIMAN_RANKER|ranker): jev/m);
      expect(text).not.toMatch(/^[ \t]*(?!#)(TYPESAFE_API_KEY|WACHIMAN_RANKER|ranker):/m);
    });
  }
});
