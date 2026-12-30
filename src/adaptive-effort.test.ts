import { describe, expect, test } from "bun:test";
import { MEDIUM_MAX_LINES, resolveAdaptiveEffort, SMALL_MAX_FILES, SMALL_MAX_LINES } from "./adaptive-effort";
import { loadConfig } from "./config";
import type { ReviewFile } from "./engine";
import { applyAdaptiveEffort } from "./local";
import type { Effort, ProviderAdapter } from "./providers/types";

const file = (filename: string, additions: number, deletions = 0): ReviewFile => ({ filename, additions, deletions });

describe("resolveAdaptiveEffort", () => {
  test("a change with no production code is small: documents, tests and settings files do not count", () => {
    const r = resolveAdaptiveEffort([
      file("README.md", 400),
      file("src/widget.test.ts", 300),
      file("package.json", 90),
      file("bun.lock", 5000),
    ]);
    expect(r).toMatchObject({ tier: "small", effort: "low", verifierEffort: "low", productionFiles: 0, productionLines: 0 });
    expect(r.reason).toBe("small PR, 0 production lines");
  });

  test("up to the small limits of lines and files is small", () => {
    const r = resolveAdaptiveEffort([file("src/a.ts", SMALL_MAX_LINES - 10), file("src/b.ts", 5, 5)]);
    expect(r).toMatchObject({ tier: "small", effort: "low", verifierEffort: "low", productionLines: SMALL_MAX_LINES });
    expect(r.reason).toBe("small PR, 50 production lines");
  });

  test("one line over the small limit, or one file over the file limit, is medium", () => {
    expect(resolveAdaptiveEffort([file("src/a.ts", SMALL_MAX_LINES + 1)])).toMatchObject({
      tier: "medium",
      effort: "medium",
      verifierEffort: "medium",
    });
    const many = Array.from({ length: SMALL_MAX_FILES + 1 }, (_, i) => file(`src/m${i}.ts`, 1));
    const r = resolveAdaptiveEffort(many);
    expect(r).toMatchObject({ tier: "medium", effort: "medium", productionFiles: SMALL_MAX_FILES + 1 });
    expect(r.reason).toBe("medium PR, 4 production lines in 4 files");
  });

  test("a medium reason names the production lines", () => {
    expect(resolveAdaptiveEffort([file("src/a.ts", 100, 12)]).reason).toBe("medium PR, 112 production lines");
  });

  test("the medium limit is inclusive; one line over is large and the verifier steps down to medium", () => {
    expect(resolveAdaptiveEffort([file("src/a.ts", MEDIUM_MAX_LINES)]).tier).toBe("medium");
    expect(resolveAdaptiveEffort([file("src/a.ts", MEDIUM_MAX_LINES + 1)])).toMatchObject({
      tier: "large",
      effort: "high",
      verifierEffort: "medium",
    });
  });

  test("a sensitive path makes even a one-line change large", () => {
    const r = resolveAdaptiveEffort([file("src/auth/session.ts", 1)]);
    expect(r).toMatchObject({ tier: "large", effort: "high", verifierEffort: "medium" });
    expect(r.signals.length).toBeGreaterThan(0);
    expect(r.reason).toContain("large PR, sensitive:");
    expect(r.reason).toContain("1 production line");
  });

  test("a critical or high paths rule of the repository makes the change large", () => {
    const rules = [{ match: "src/ledger/**", severity: "critical" as const, reason: "money moves here" }];
    expect(resolveAdaptiveEffort([file("src/ledger/post.ts", 2)], rules).tier).toBe("large");
    expect(resolveAdaptiveEffort([file("src/ledger/post.ts", 2)]).tier).toBe("small");
  });

  test("a workflow file counts as production code and a generated file does not", () => {
    expect(resolveAdaptiveEffort([file(".github/workflows/release.yml", 60)])).toMatchObject({ tier: "medium", productionLines: 60 });
    expect(resolveAdaptiveEffort([file("src/gen/client_generated.ts", 900)]).tier).toBe("small");
  });
});

describe("applyAdaptiveEffort", () => {
  const adapter = () => {
    const seen: Effort[] = [];
    const provider = { setEffort: (e: Effort) => void seen.push(e) } as unknown as ProviderAdapter;
    return { provider, seen };
  };
  const autoConfig = (env: Record<string, string> = {}) =>
    loadConfig({ WACHIMAN_PROVIDER: "antigravity", WACHIMAN_EFFORT: "auto", ...env }, () => {}, { local: true });

  test("leaves a config that did not ask for auto untouched and logs nothing", () => {
    const config = loadConfig({}, () => {}, { local: true });
    const { provider, seen } = adapter();
    const lines: string[] = [];
    expect(applyAdaptiveEffort(config, [file("src/a.ts", 5)], undefined, { provider }, (l) => lines.push(l))).toBe(config);
    expect(seen).toEqual([]);
    expect(lines).toEqual([]);
  });

  test("sets the resolved effort on the provider, the verifier and the K9 providers, and logs it", () => {
    const config = autoConfig({ WACHIMAN_VERIFY: "1" });
    const main = adapter();
    const verifier = adapter();
    const k9 = adapter();
    const lines: string[] = [];
    const next = applyAdaptiveEffort(
      config,
      [file("src/a.ts", 100, 12)],
      undefined,
      {
        provider: main.provider,
        verifier: verifier.provider,
        k9Providers: new Map([["outside", { provider: k9.provider, model: "m" }]]) as never,
      },
      (l) => lines.push(l),
    );
    expect(next.effort).toBe("medium");
    expect(next.verifierEffort).toBe("medium");
    expect(next.effortAuto).toBeUndefined();
    expect(main.seen).toEqual(["medium"]);
    expect(verifier.seen).toEqual(["medium"]);
    expect(k9.seen).toEqual(["medium"]);
    expect(lines).toEqual(["effort: medium (auto: medium PR, 112 production lines); verifier effort: medium"]);
  });

  test("a large change reviews at high and verifies at medium; a small one stays low", () => {
    const large = applyAdaptiveEffort(autoConfig(), [file("src/a.ts", 400)], undefined, { provider: adapter().provider }, () => {});
    expect(large).toMatchObject({ effort: "high", verifierEffort: "medium" });
    const small = applyAdaptiveEffort(autoConfig(), [file("src/a.ts", 4)], undefined, { provider: adapter().provider }, () => {});
    expect(small).toMatchObject({ effort: "low", verifierEffort: "low" });
  });

  test("an effort WACHIMAN_VERIFIER_EFFORT named is kept", () => {
    const next = applyAdaptiveEffort(
      autoConfig({ WACHIMAN_VERIFIER_EFFORT: "xhigh" }),
      [file("src/a.ts", 4)],
      undefined,
      { provider: adapter().provider },
      () => {},
    );
    expect(next).toMatchObject({ effort: "low", verifierEffort: "xhigh" });
  });
});
