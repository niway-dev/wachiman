import { describe, expect, test } from "bun:test";
import { QUESTION } from "./crash-window";

const lines = (block: string): string[] => block.split("\n");

// Illustrative fixtures: invented code in the shapes the question targets, not lines seen in a repository.

describe("crash-window question", () => {
  test("is a well-formed question", () => {
    expect(QUESTION.id).toBe("crash-window");
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^\s*#/m);
    expect(QUESTION.text.endsWith("Answer from the code and cite the lines.")).toBe(true);
  });

  describe("rule A: the same save twice", () => {
    test("Go: two calls to one save function", () => {
      const added = lines(`	delete(s.leases, id)
	s.saveLocked()
	s.mu.Unlock()
	...
	s.parked[key] = p
	s.saveLocked()`);
      expect(QUESTION.applies(added, "internal/devices/service.go")).toBe(true);
    });

    test("TS: two persist calls in one flow", () => {
      const added = [
        "  await this.persistState();",
        "  await publishEvent(id);",
        "  this.state.done = true;",
        "  await this.persistState();",
      ];
      expect(QUESTION.applies(added, "src/queue.ts")).toBe(true);
    });

    test("the same save farther apart than the window stays off", () => {
      const added = ["  await saveDraft(d);", ...Array.from({ length: 30 }, (_, i) => `  work(${i});`), "  await saveDraft(d);"];
      expect(QUESTION.applies(added, "src/a.ts")).toBe(false);
    });

    test("different save-like functions called once each stay off", () => {
      expect(QUESTION.applies(["  await saveUser(u);", "  await persistSession(s);"], "src/a.ts")).toBe(false);
    });

    test("the declaration of the save is not a call", () => {
      const added = ["func (s *Service) saveLocked() {", "\ts.write()", "}", "func (s *Mirror) saveLocked() {", "\tm.write()", "}"];
      expect(QUESTION.applies(added, "internal/a.go")).toBe(false);
    });
  });

  describe("rule B: a save beside an outside effect", () => {
    test("Go: a save followed by a provider shutdown", () => {
      const added = lines(`	delete(s.parked, key)
	delete(s.owned, key)
	s.saveLocked()
	s.mu.Unlock()
	err := s.cfg.Provider.Shutdown(ctx, device)`);
      expect(QUESTION.applies(added, "internal/devices/service.go")).toBe(true);
    });

    test("TS: a publish before a checkpoint, either order", () => {
      const added = ["  await bus.publish(event);", "  await checkpoint(offset);"];
      expect(QUESTION.applies(added, "src/consumer.ts")).toBe(true);
    });

    test("an effect and a save farther apart than the window stay off", () => {
      const added = [
        "  await bus.publish(event);",
        ...Array.from({ length: 30 }, (_, i) => `  work(${i});`),
        "  await saveOffset(offset);",
      ];
      expect(QUESTION.applies(added, "src/consumer.ts")).toBe(false);
    });
  });

  describe("stays off", () => {
    test.each([
      ["one save and nothing else", ["  await saveSettings(s);"]],
      ["an outside effect with no save", ["  await instance.terminate();", "  await bus.publish(e);"]],
      ["a plain file write beside a kill (download-then-run)", ["  writeFileSync(archive, bytes);", "  child.kill();"]],
      ["file writes twice", ["  await writeFile(a, x);", "  await writeFile(b, y);"]],
      ["a spawn beside the end of a stream", ["  const p = spawn(cmd);", "  p.stdin.end();"]],
      ["comments naming the calls", ["// save, then shutdown", "// save again"]],
    ])("%s", (_name, added) => {
      expect(QUESTION.applies(added, "src/a.ts")).toBe(false);
    });

    test("tests, components and non-source files never apply", () => {
      const added = ["  await saveDraft(d);", "  await saveDraft(d);"];
      for (const f of ["src/a.test.ts", "src/Editor.tsx", "src/Editor.jsx", "src/__tests__/a.ts", "internal/a_test.go", "docs/a.md"]) {
        expect(QUESTION.applies(added, f)).toBe(false);
      }
    });
  });
});
