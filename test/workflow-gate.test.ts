import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Textual check, not a YAML parse: the repository has no YAML dependency (docs/architecture.md ("Dependencies need the owner")). Once the
// "gate" step can set skip=true, every later step of that job must carry the skip condition, or a
// skipped branch still pays for checkout, install or the push debounce sleep on a runner.
const root = join(import.meta.dir, "..");

describe("skip gate covers every later step", () => {
  for (const file of ["review.yml", "review-platform.yml", "wachiman-platform.yml"]) {
    test(`${file}: every step after the gate checks skip`, () => {
      const text = readFileSync(join(root, ".github/workflows", file), "utf8");
      const job = text.slice(text.indexOf("\n  review:"), text.indexOf("\n  threads:"));
      const steps = job.split(/\n {6}- /).slice(1);
      const gate = steps.findIndex((s) => /\n {8}id: gate\n/.test(`\n${s}`));
      expect(gate).toBeGreaterThan(-1);
      const after = steps.slice(gate + 1);
      expect(after.length).toBeGreaterThan(0);
      for (const step of after) {
        const name = step.match(/name: (.*)/)?.[1];
        expect({ name, gated: /\n {8}if: .*steps\.gate\.outputs\.skip != 'true'/.test(`\n${step}`) }).toEqual({
          name,
          gated: true,
        });
      }
    });

    test(`${file}: every step after the daily limit check checks reached`, () => {
      const text = readFileSync(join(root, ".github/workflows", file), "utf8");
      const job = text.slice(text.indexOf("\n  review:"), text.indexOf("\n  threads:"));
      const steps = job.split(/\n {6}- /).slice(1);
      const limit = steps.findIndex((s) => /\n {8}id: daily_limit\n/.test(`\n${s}`));
      expect(limit).toBeGreaterThan(-1);
      const after = steps.slice(limit + 1);
      expect(after.length).toBeGreaterThan(0);
      for (const step of after) {
        const name = step.match(/name: (.*)/)?.[1];
        expect({ name, gated: /\n {8}if: .*steps\.daily_limit\.outputs\.reached != 'true'/.test(`\n${step}`) }).toEqual({
          name,
          gated: true,
        });
      }
    });
  }

  test("templates/caller-workflow.yml: every step after the daily limit check checks reached", () => {
    const text = readFileSync(join(root, "templates/caller-workflow.yml"), "utf8");
    const job = text.slice(text.indexOf("\n  review:"), text.indexOf("\n  threads:"));
    const steps = job.split(/\n {6}- /).slice(1);
    const limit = steps.findIndex((s) => /\n {8}id: daily_limit\n/.test(`\n${s}`));
    expect(limit).toBeGreaterThan(-1);
    const after = steps.slice(limit + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const step of after) {
      const name = step.match(/name: (.*)/)?.[1];
      expect({ name, gated: /\n {8}if: .*steps\.daily_limit\.outputs\.reached != 'true'/.test(`\n${step}`) }).toEqual({
        name,
        gated: true,
      });
    }
  });
});
