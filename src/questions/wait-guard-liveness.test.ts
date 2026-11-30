import { describe, expect, test } from "bun:test";
import { QUESTION } from "./wait-guard-liveness";

const lines = (block: string): string[] => block.split("\n");

// Illustrative fixtures: invented code in the shapes the question targets, not lines seen in a repository.

describe("wait-guard-liveness question", () => {
  test("is a well-formed question", () => {
    expect(QUESTION.id).toBe("wait-guard-liveness");
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^\s*#/m);
    expect(QUESTION.text.endsWith("Answer from the code and cite the lines.")).toBe(true);
  });

  describe("fires", () => {
    test("TSX: an effect that returns until the config is known, with wait wording", () => {
      const added = lines(`    if (!navState?.key) return; // wait until navigation can accept routes
    if (config === null) return; // wait for the store's first load
    router.push(saved);`);
      expect(QUESTION.applies(added, "lib/RouteKeeper.tsx")).toBe(true);
    });

    test("TS: a negated readiness flag with no comment", () => {
      expect(QUESTION.applies(["  if (!configResolved) return;"], "src/keeper.ts")).toBe(true);
      expect(QUESTION.applies(["  if (ready === false) continue;"], "src/queue.ts")).toBe(true);
    });

    test("TS: wording in a comment line right above the guard", () => {
      const added = ["  // Not yet connected: the job runs when the socket opens.", "  if (!socket) return;"];
      expect(QUESTION.applies(added, "src/jobs.ts")).toBe(true);
    });

    test("TS: awaiting a readiness promise", () => {
      expect(QUESTION.applies(["  await this.ready;"], "src/client.ts")).toBe(true);
      expect(QUESTION.applies(["  await whenInitialized();"], "src/client.ts")).toBe(true);
    });

    test("Go: an exit guard on a negated readiness flag", () => {
      const added = lines(`	if !s.ready {
		return nil
	}`);
      expect(QUESTION.applies(added, "internal/svc/svc.go")).toBe(true);
    });

    test("Go: a bare receive from a readiness channel and a cond wait", () => {
      expect(QUESTION.applies(["\t<-s.ready"], "internal/svc/svc.go")).toBe(true);
      expect(QUESTION.applies(["\tfor !s.up {", "\t\ts.cond.Wait()", "\t}"], "internal/svc/svc.go")).toBe(true);
    });
  });

  describe("stays off", () => {
    test("a guard that opens JSX in parentheses is a spinner, not a wait", () => {
      expect(
        QUESTION.applies(["  if (!isReady) return (", "    <Spinner />", "  );", "  if (!loaded) return (<Spinner />);"], "src/View.tsx"),
      ).toBe(false);
    });

    test.each([
      ["a plain null guard with no wording", ["  if (!x) return;"]],
      ["a loading flag that renders a spinner", ["  if (!loaded) return <Spinner />;"]],
      ["the opposite flag: skip what is already resolved", ["  if (t.isResolved) continue;"]],
      [
        "wording that sits near a guard, not on it or right above it",
        ["  // wait until the user is done", "  const x = 1;", "  if (!x) return;"],
      ],
      ["a wait word in a doc comment alone", ["// We wait until the request ends."]],
      ["a select arm with a channel receive", ["\tselect {", "\tcase <-s.ready:", "\tcase <-ctx.Done():", "\t}"]],
    ])("TS/Go: %s", (_name, added) => {
      expect(QUESTION.applies(added, "src/a.tsx")).toBe(false);
      expect(QUESTION.applies(added, "internal/a.go")).toBe(false);
    });

    test("a Go guard whose body is not an exit stays off", () => {
      expect(QUESTION.applies(["\tif !s.ready {", '\t\ts.log.Print("not ready")', "\t}"], "internal/a.go")).toBe(false);
    });

    test("tests, stories and non-source files never apply", () => {
      const added = ["  if (!ready) return;", "  await this.ready;"];
      for (const f of ["src/a.test.ts", "src/a.stories.tsx", "src/__tests__/a.ts", "internal/a_test.go", "docs/a.md"]) {
        expect(QUESTION.applies(added, f)).toBe(false);
      }
    });
  });
});
