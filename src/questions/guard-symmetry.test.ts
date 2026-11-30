import { describe, expect, test } from "bun:test";
import { QUESTION } from "./guard-symmetry";

const lines = (block: string): string[] => block.split("\n");

// Illustrative fixtures: invented code in the shapes the question targets, not lines seen in a repository.

describe("guard-symmetry question", () => {
  test("is a well-formed question", () => {
    expect(QUESTION.id).toBe("guard-symmetry");
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^\s*#/m);
    expect(QUESTION.text.endsWith("Answer from the code and cite the lines.")).toBe(true);
  });

  describe("rule A: a compound disabled expression and a guard over the same names", () => {
    const COMPOSER = `  const attachBlocked = preparing || (mutationPending && !optimistic);
  function acceptsFiles(): boolean {
    return canAttach && !attachBlocked;
  }
  function onDropFiles(files: File[]) {
    if (!disabled && acceptsFiles()) attach(files);
  }
  <button disabled={Boolean(disabled) || queuedEditRecovery || attachBlocked} onClick={pick} />`;

    test("fires when the prop and the handler guard share a name", () => {
      expect(QUESTION.applies(lines(COMPOSER), "src/Composer.tsx")).toBe(true);
    });

    test("fires in plain TS and JS files too", () => {
      const added = ["  if (isBusy && !canRetry) return;", "  el.innerHTML = `<button disabled={isBusy || !canRetry}>`;"];
      expect(QUESTION.applies(added, "src/view.ts")).toBe(true);
    });

    test.each([
      ["a single-name disabled prop", ["<button disabled={busy} onClick={go} />", "if (busy) return;"]],
      ["a compound disabled prop with no guard on its names", ["<button disabled={busy || !ready} />", "if (retries > 3) return;"]],
      ["a one-name disabled prop followed by more props", ["<button disabled={busy} onClick={() => go(a || b)} />", "if (a && b) return;"]],
      ["a guard with no disabled prop", ["if (busy && !ready) return;"]],
      ["only literals and wrappers shared", ["<button disabled={Boolean(a) || undefined} />", "if (Boolean(b) || null) return;"]],
    ])("stays off for %s", (_name, added) => {
      expect(QUESTION.applies(added, "src/Button.tsx")).toBe(false);
    });

    test("a commented-out guard does not count", () => {
      const added = ["// if (busy && !ready) return;", "<button disabled={busy || !ready} />"];
      expect(QUESTION.applies(added, "src/Button.tsx")).toBe(false);
    });

    test("does not apply to Go files, where disabled= is not a prop", () => {
      expect(QUESTION.applies(lines(COMPOSER), "internal/ui/composer.go")).toBe(false);
    });
  });

  describe("rule B: a silent stub beside a failing one", () => {
    const BRIDGE_TS = `    getLogin: async () => "",
    findIssues: async () => [],
    publishIssue: async () => { throw new Error("Open the desktop app."); },
    listRepos: async () => [],`;

    test("fires in TS when one stub returns empty and its neighbour throws", () => {
      expect(QUESTION.applies(lines(BRIDGE_TS), "src/lib/bridge.ts")).toBe(true);
    });

    test("fires for a rejecting stub", () => {
      const added = ["  list: () => [],", "  save: () => Promise.reject(new Error('read only')),"];
      expect(QUESTION.applies(added, "src/lib/fallback.js")).toBe(true);
    });

    test.each([
      ["only silent stubs", ["  a: async () => [],", "  b: async () => null,"]],
      ["only failing stubs", ["  a: async () => { throw new Error('no'); },", "  b: async () => { throw new Error('no'); },"]],
      [
        "a silent and a failing stub farther apart than the window",
        ["  a: async () => [],", ...Array.from({ length: 14 }, (_, i) => `  k${i}: ${i},`), "  b: async () => { throw new Error('no'); },"],
      ],
      [
        "a function with a real body that throws",
        ["  a: async () => [],", "  b: async (x) => {", "    log(x);", "    throw new Error('no');", "  },"],
      ],
    ])("stays off for %s", (_name, added) => {
      expect(QUESTION.applies(added, "src/lib/bridge.ts")).toBe(false);
    });

    const NOOP_GO = `func (noopStore) List(ctx context.Context) ([]Item, error) {
	return nil, nil
}

func (noopStore) Save(ctx context.Context, it Item) error {
	return errors.New("read only")
}`;

    test("fires in Go when one method's whole body is a nil return and its sibling returns an error", () => {
      expect(QUESTION.applies(lines(NOOP_GO), "internal/store/noop.go")).toBe(true);
    });

    test("fires for one-line Go stubs", () => {
      const added = ["func (n noop) Close() error { return nil }", "func (n noop) Open() error { return ErrNotSupported }"];
      expect(QUESTION.applies(added, "internal/n/noop.go")).toBe(true);
    });

    test.each([
      ["two nil stubs", ["func (n noop) Close() error {", "\treturn nil", "}", "func (n noop) Flush() error {", "\treturn nil", "}"]],
      [
        "a failing function with a real body",
        [
          "func (n noop) Close() error {",
          "\treturn nil",
          "}",
          "func (n noop) Open() error {",
          '\tlog.Print("x")',
          "\treturn ErrNotSupported",
          "}",
        ],
      ],
    ])("stays off in Go for %s", (_name, added) => {
      expect(QUESTION.applies(added, "internal/n/noop.go")).toBe(false);
    });
  });

  test("tests, mocks and non-source files never apply", () => {
    const added = ["  a: async () => [],", "  b: async () => { throw new Error('no'); },"];
    for (const f of [
      "src/bridge.test.ts",
      "src/__mocks__/bridge.ts",
      "src/bridge.stories.tsx",
      "internal/n/noop_test.go",
      "docs/bridge.md",
      "styles/a.css",
    ]) {
      expect(QUESTION.applies(added, f)).toBe(false);
    }
  });
});
