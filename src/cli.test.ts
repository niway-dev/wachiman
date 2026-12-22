import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { applyRepoSettings } from "./repo-settings";
import {
  canAskOnTerminal,
  envWithLocalFlags,
  envWithMode,
  extractNoUpdateCheck,
  extractRepoDir,
  runCheckDailyLimit,
  runResetConfidence,
} from "./cli";
import { UsageError } from "./config";
import type { GhFn } from "./engine";

const cli = join(import.meta.dir, "cli.ts");
const run = (args: string[], env: Record<string, string> = {}) => {
  const out = Bun.spawnSync([process.execPath, cli, ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
};

describe("cli", () => {
  test("--help prints the short root help and exits 0", () => {
    const out = run(["--help"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("wachiman <command> [options]");
    expect(out.stdout).toContain("wachiman help ci");
    expect(out.stdout).not.toContain("wachiman review <pr>");
    expect(out.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(32);
  });

  test("bare wachiman prints the root help and exits 0", () => {
    const out = run([]);
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(run(["--help"]).stdout);
  });

  test("--version prints the package version", () => {
    const out = run(["--version"]);
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toBe(require("../package.json").version);
  });

  test("usage errors exit 2", () => {
    expect(run(["review"]).code).toBe(2);
    expect(run(["review", "abc"]).code).toBe(2);
    expect(run(["frobnicate", "1"]).code).toBe(2);
    expect(run(["review", "1"]).code).toBe(2); // GH_TOKEN is not set
    expect(run(["comment", "1"], { GH_TOKEN: "x", GITHUB_REPOSITORY: "o/r" }).code).toBe(2); // no REQUEST
  });

  test("threads is a command: it needs a pull request number and takes no paths", () => {
    expect(run(["help", "ci"]).stdout).toContain("wachiman threads <pr>");
    expect(run(["threads"]).code).toBe(2);
    expect(run(["threads", "abc"]).code).toBe(2);
    expect(run(["threads", "7", "a.ts"]).code).toBe(2);
    expect(run(["threads", "7"]).code).toBe(2); // GH_TOKEN is not set
  });

  test("a trigger that is not an event action is a usage error", () => {
    expect(run(["review", "1"], { WACHIMAN_TRIGGER: "Not An Action" }).code).toBe(2);
  });

  test("an unknown provider is a usage error naming the accepted values", () => {
    const out = run(["review", "1"], { WACHIMAN_PROVIDER: "other" });
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("claude-code");
  });

  test("a missing agent binary is an engine error, before anything is posted", () => {
    const out = run(["review", "1"], {
      GH_TOKEN: "x",
      GITHUB_REPOSITORY: "o/r",
      WACHIMAN_DRY_RUN: "1",
      PATH: "/nonexistent",
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("did not run");
  });

  test("OpenCode CI shares one preflight cache across the primary, verifier and base-settings rebuilds", () => {
    const bin = mkdtempSync(join(tmpdir(), "wachiman-opencode-bin-"));
    const log = join(bin, "opencode-calls");
    const base = "b".repeat(40);
    const settings = "model: opencode-go/deepseek-v4.1-pro\nverifier_model: opencode-go/deepseek-v4.1-flash-fast\n";
    const script = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    script(
      "opencode",
      `echo "$*" >> "${log}"
case "$1" in
  --version) echo "2.6.6"; exit 0;;
  models) printf '%s\\n' 'opencode-go/deepseek-v4.1-flash' 'opencode-go/deepseek-v4.1-pro' 'opencode-go/deepseek-v4.1-flash-fast'; exit 0;;
  auth) echo "api-key mode must not probe auth list" >&2; exit 1;;
esac
exit 9`,
    );
    const encoded = Buffer.from(settings, "utf8").toString("base64");
    script(
      "gh",
      `case "$*" in
  "api repos/o/r/pulls/1 --jq .base.sha") printf '%s\\n' "${base}"; exit 0;;
  "api repos/o/r/contents/.wachiman.yml?ref=${base}") printf '%s\\n' '{"type":"file","encoding":"base64","content":"${encoded}"}'; exit 0;;
esac
echo "gh stopped after the base settings read" >&2
exit 1`,
    );
    try {
      const out = run(["review", "1"], {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        GH_TOKEN: "x",
        GITHUB_REPOSITORY: "o/r",
        WACHIMAN_PROVIDER: "opencode",
        WACHIMAN_DRY_RUN: "1",
        OPENCODE_API_KEY: "opencode-test-key-1234567890",
      });
      expect(out.code).not.toBe(0);
      const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      expect(calls.filter((line) => line === "--version")).toHaveLength(1);
      expect(calls.filter((line) => line === "models --standalone")).toHaveLength(1);
      expect(calls.some((line) => line.startsWith("auth "))).toBe(false);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("a GitHub-mode review with a temporary HOME creates nothing under it", () => {
    const home = mkdtempSync(join(tmpdir(), "wachiman-gh-home-"));
    const bin = mkdtempSync(join(tmpdir(), "wachiman-gh-bin-"));
    try {
      // A `claude` that answers the version probe, and a `gh` that fails: `review()` starts and stops.
      writeFileSync(join(bin, "claude"), '#!/bin/sh\necho "9.9.9 (Claude Code)"\n');
      writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
      for (const name of ["claude", "gh"]) chmodSync(join(bin, name), 0o755);
      const env = {
        GH_TOKEN: "x",
        GITHUB_REPOSITORY: "o/r",
        WACHIMAN_DRY_RUN: "1",
        WACHIMAN_HISTORY: "1",
        WACHIMAN_HISTORY_DAYS: "x",
        HOME: home,
      };
      const started = run(["review", "1"], { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` });
      expect(started.code).toBe(1);
      expect(started.stderr).not.toContain("WACHIMAN_HISTORY");
      const missing = run(["review", "1"], { ...env, PATH: "/nonexistent" });
      expect(missing.code).toBe(1);
      // The variable is ignored outside `local`: no history, no `~/.wachiman`. (macOS may add
      // `Library` for its own reasons; only ours is asserted.)
      expect(readdirSync(home)).not.toContain(".wachiman");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("exit code 3: the spend ledger stopped the run", () => {
  /** `gh`, `claude` and `curl` as shell scripts: a one-file pull request, a probe that logs model calls, a scripted ledger. */
  function world() {
    const bin = mkdtempSync(join(tmpdir(), "wachiman-ledger-bin-"));
    const modelCalls = join(bin, "model-called");
    const script = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    script("claude", `case "$*" in *--version*) echo "9.9.9 (Claude Code)";; *) touch "${modelCalls}";; esac`);
    script(
      "gh",
      [
        `echo "$*" >> "${bin}/gh-calls"`,
        'case "$*" in',
        `  "pr view"*) printf '%s\\n' '{"headRefOid":"head1234567","title":"t","body":"b","author":{"login":"u"}}';;`,
        `  *pulls/1/files*) printf '%s\\n' '{"filename":"a.ts","additions":1,"deletions":0,"patch":"@@ -0,0 +1 @@\\n+x"}';;`,
        "  *pulls/1/reviews*|*pulls/1/comments*) ;;",
        // What the engine reads before it asks the ledger: the base commit and the repository's instructions (none: 404).
        // `SETTINGS_FILE` set: the base commit has a `.wachiman.yml` with those contents; otherwise it has none.
        `  *contents/.wachiman.yml*) [ -n "$SETTINGS_FILE" ] && printf '{"type":"file","encoding":"base64","content":"%s"}\\n' "$(printf '%s\\n' "$SETTINGS_FILE" | base64 | tr -d '\\n')" && exit 0; echo 'gh: Not Found (HTTP 404)' >&2; exit 1;;`,
        "  *contents*) echo 'gh: Not Found (HTTP 404)' >&2; exit 1;;",
        `  "api repos/o/r/pulls/1 "*) printf '%s\\n' bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb;;`,
        "  *) exit 1;;",
        "esac",
      ].join("\n"),
    );
    script(
      "curl",
      [
        '[ -n "$CURL_EXIT" ] && exit "$CURL_EXIT"',
        "for last; do :; done",
        'case "$last" in',
        `  https://tokens.test/*) printf '{"value":"jwt"}\\n200';;`,
        `  *) printf '%s\\n%s' "$LEDGER_BODY" "$LEDGER_STATUS";;`,
        "esac",
      ].join("\n"),
    );
    const env = (extra: Record<string, string>) => ({
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GH_TOKEN: "x",
      GITHUB_REPOSITORY: "o/r",
      WACHIMAN_DRY_RUN: "1",
      WACHIMAN_TRIGGER: "opened",
      WACHIMAN_LEDGER_URL: "https://ledger.test",
      GITHUB_ACTIONS: "true",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://tokens.test/token?api=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer",
      ...extra,
    });
    /** How many times the run asked GitHub for the base commit's `.wachiman.yml`. */
    const settingsReads = () =>
      (existsSync(join(bin, "gh-calls")) ? readFileSync(join(bin, "gh-calls"), "utf8") : "")
        .split("\n")
        .filter((l) => l.includes("contents/.wachiman.yml?ref=bbbb")).length;
    return { bin, env, modelCalled: () => existsSync(modelCalls), settingsReads };
  }

  const LIMIT = JSON.stringify({ reason: "limit", accountSpentUsd: 6.12, accountLimitUsd: 6, day: "2026-11-06" });

  test("a limit exits 3 in fail mode (the default) and 0 in notice mode; neither calls the model", () => {
    const w = world();
    try {
      const failed = run(["review", "1"], w.env({ LEDGER_STATUS: "402", LEDGER_BODY: LIMIT }));
      expect(failed.code).toBe(3);
      expect(failed.stderr).toContain("wachiman: spend limit reached:");
      expect(failed.stdout).toContain("Spend limit reached");
      const quiet = run(["review", "1"], w.env({ LEDGER_STATUS: "402", LEDGER_BODY: LIMIT, WACHIMAN_LIMIT_MODE: "notice" }));
      expect(quiet.code).toBe(0);
      expect(quiet.stdout).toContain("Spend limit reached");
      expect(w.modelCalled()).toBe(false);
    } finally {
      rmSync(w.bin, { recursive: true, force: true });
    }
  });

  test("an unreachable ledger reviews by default and exits 3 before any model call with ledger_unavailable: stop", () => {
    const w = world();
    try {
      const stopped = run(["review", "1"], w.env({ CURL_EXIT: "7", WACHIMAN_LEDGER_UNAVAILABLE: "stop" }));
      expect(stopped.code).toBe(3);
      expect(stopped.stderr).toContain("wachiman: ledger:");
      expect(w.modelCalled()).toBe(false);
      const running = run(["review", "1"], w.env({ CURL_EXIT: "7" }));
      expect(running.code).not.toBe(3);
      expect(running.stderr).not.toContain("wachiman: ledger:");
    } finally {
      rmSync(w.bin, { recursive: true, force: true });
    }
  });

  test("an address that is not the ledger (a 404) exits 3 whatever ledger_unavailable says, and names ledger_url", () => {
    const w = world();
    try {
      for (const unavailable of ["run", "stop"]) {
        const out = run(
          ["review", "1"],
          w.env({ LEDGER_STATUS: "404", LEDGER_BODY: "Not Found", WACHIMAN_LEDGER_UNAVAILABLE: unavailable }),
        );
        expect(out.code).toBe(3);
        expect(out.stderr).toContain("`ledger_url` does not look like the spend ledger");
        expect(out.stderr).toContain("HTTP 404");
      }
      expect(w.modelCalled()).toBe(false);
    } finally {
      rmSync(w.bin, { recursive: true, force: true });
    }
  });

  test("a cleartext ledger url is a usage error (exit 2)", () => {
    const out = run(["review", "1"], { GH_TOKEN: "x", GITHUB_REPOSITORY: "o/r", WACHIMAN_LEDGER_URL: "http://ledger.example" });
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("WACHIMAN_LEDGER_URL must start with https://");
  });

  test("an unlinked repository and a job without an OIDC token exit 3 whatever ledger_unavailable says", () => {
    const w = world();
    try {
      for (const unavailable of ["run", "stop"]) {
        const unlinked = run(
          ["review", "1"],
          w.env({ LEDGER_STATUS: "403", LEDGER_BODY: JSON.stringify({ reason: "not_linked" }), WACHIMAN_LEDGER_UNAVAILABLE: unavailable }),
        );
        expect(unlinked.code).toBe(3);
        expect(unlinked.stderr).toContain("not linked");
        const bare = run(
          ["review", "1"],
          w.env({ ACTIONS_ID_TOKEN_REQUEST_URL: "", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "", WACHIMAN_LEDGER_UNAVAILABLE: unavailable }),
        );
        expect(bare.code).toBe(3);
        expect(bare.stderr).toContain("wachiman-platform.yml");
      }
      expect(w.modelCalled()).toBe(false);
    } finally {
      rmSync(w.bin, { recursive: true, force: true });
    }
  });

  test("a laptop with the URL set (no GITHUB_ACTIONS, no OIDC variables) reaches the model and is not stopped by the ledger (exit is not 3; the fake claude returns no review)", () => {
    const w = world();
    try {
      const laptop = run(
        ["review", "1"],
        w.env({
          GITHUB_ACTIONS: "",
          ACTIONS_ID_TOKEN_REQUEST_URL: "",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "",
          LEDGER_STATUS: "402",
          LEDGER_BODY: LIMIT,
        }),
      );
      expect(laptop.code).not.toBe(3);
      expect(laptop.stderr.match(/not a GitHub Actions run/g)).toHaveLength(1);
      expect(w.modelCalled()).toBe(true);
    } finally {
      rmSync(w.bin, { recursive: true, force: true });
    }
  });

  test("the missing-settings notice: printed for a review only, from one read of the file, unless model and effort are explicit", () => {
    const w = world();
    const notice = "No .wachiman.yml at the base commit";
    const summary = join(w.bin, "summary.md");
    // A limit stop ends the run before any model call, after the notice is decided.
    const limit = { LEDGER_STATUS: "402", LEDGER_BODY: LIMIT, GITHUB_STEP_SUMMARY: summary };
    const summaryText = () => (existsSync(summary) ? readFileSync(summary, "utf8") : "");
    const reset = () => {
      rmSync(join(w.bin, "gh-calls"), { force: true });
      rmSync(summary, { force: true });
    };
    try {
      // Two reads are the review's own (the model and effort, then the review policy); the notice adds none by default.
      const missing = run(["review", "1"], w.env(limit));
      expect(missing.stdout).toContain(notice);
      expect(summaryText()).toContain("### Wachiman settings");
      expect(summaryText()).toContain(notice);
      expect(w.settingsReads()).toBe(2);
      // Model and effort explicit: the first read is skipped, so the notice reads once in its place: still two.
      reset();
      const explicit = run(["review", "1"], w.env({ ...limit, WACHIMAN_MODEL: "claude-opus-5-5", WACHIMAN_EFFORT: "high" }));
      expect(explicit.stdout).toContain(notice);
      expect(summaryText()).toContain(notice);
      expect(w.settingsReads()).toBe(2);
      // A file that exists, even with only comments, gets no notice.
      reset();
      const present = run(["review", "1"], w.env({ ...limit, SETTINGS_FILE: "# nothing yet" }));
      expect(present.stdout).not.toContain(notice);
      expect(summaryText()).not.toContain("### Wachiman settings");
      reset();
      const presentExplicit = run(
        ["review", "1"],
        w.env({ ...limit, SETTINGS_FILE: "# nothing yet", WACHIMAN_MODEL: "claude-opus-5-5", WACHIMAN_EFFORT: "high" }),
      );
      expect(presentExplicit.stdout).not.toContain(notice);
      // Not a review (a comment request): no notice, whatever the file.
      reset();
      const asked = run(["comment", "1"], w.env({ ...limit, REQUEST: "why?" }));
      expect(asked.stdout).not.toContain(notice);
      expect(summaryText()).not.toContain("### Wachiman settings");
    } finally {
      rmSync(w.bin, { recursive: true, force: true });
    }
  });

  test("help ci lists exit code 3", () => {
    expect(run(["help", "ci"]).stdout).toMatch(/\n\s+3\s+The spend ledger stopped the run/);
  });
});

describe("--repo-dir", () => {
  test("is taken out of the arguments, in both spellings, and defaults to the current directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-dir-"));
    expect(extractRepoDir(["review", "7", "--repo-dir", dir])).toEqual({ repoDir: dir, rest: ["review", "7"] });
    expect(extractRepoDir(["--repo-dir=" + dir, "comment", "7"])).toEqual({ repoDir: dir, rest: ["comment", "7"] });
    expect(extractRepoDir(["review", "7"]).repoDir).toBe(process.cwd());
  });

  test("a missing value or a directory that does not exist is a usage error", () => {
    expect(() => extractRepoDir(["review", "7", "--repo-dir"])).toThrow("needs a directory");
    expect(() => extractRepoDir(["review", "7", "--repo-dir=/nonexistent/head"])).toThrow("not a directory");
    expect(run(["review", "7", "--repo-dir", "/nonexistent/head"]).code).toBe(2);
  });
});

describe("--no-update-check", () => {
  test("is taken out of the arguments before --, and only there", () => {
    expect(extractNoUpdateCheck(["doctor", "--no-update-check"])).toEqual({ rest: ["doctor"], noUpdateCheck: true });
    expect(extractNoUpdateCheck(["local", "--base", "main", "--no-update-check", "--json"])).toEqual({
      rest: ["local", "--base", "main", "--json"],
      noUpdateCheck: true,
    });
    expect(extractNoUpdateCheck(["status"])).toEqual({ rest: ["status"], noUpdateCheck: false });
    expect(extractNoUpdateCheck(["local", "--", "--no-update-check"])).toEqual({
      rest: ["local", "--", "--no-update-check"],
      noUpdateCheck: false,
    });
  });

  test("a value is a usage error, in the parser and from the binary", () => {
    expect(() => extractNoUpdateCheck(["doctor", "--no-update-check=x"])).toThrow("takes no value");
    expect(run(["doctor", "--no-update-check=x"]).code).toBe(2);
  });
});

describe("reset-confidence", () => {
  const HEAD = "a".repeat(40);
  const ENV = { WACHIMAN_CONFIDENCE: "1", GH_TOKEN: "t", GITHUB_REPOSITORY: "o/r" };

  /** A pull request whose description holds an old grade; records what is written. */
  function fakeGh(head = HEAD) {
    const writes: string[] = [];
    let body = "Retries uploads.\n\n<!-- wachiman:confidence:start -->\nold B for bbbbbbb\n<!-- wachiman:confidence:end -->";
    const gh: GhFn = (args, input) => {
      const line = args.join(" ");
      if (line.startsWith("pr view")) return JSON.stringify({ headRefOid: head, title: "t", body });
      if (line.includes("-X PATCH repos/o/r/pulls/7")) {
        body = (JSON.parse(input ?? "{}") as { body: string }).body;
        writes.push(body);
        return "{}";
      }
      throw new Error(`unexpected gh call: ${line}`);
    };
    return { gh, writes };
  }

  test("replaces an old grade with cannot say for the commit, keeping the author's text, with no model", () => {
    const { gh, writes } = fakeGh();
    expect(runResetConfidence(["7", "--commit", HEAD], ENV, gh)).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("cannot say");
    expect(writes[0]).toContain("aaaaaaa");
    expect(writes[0]).not.toContain("old B");
    expect(writes[0]!.startsWith("Retries uploads.\n\n<!-- wachiman:confidence:start -->")).toBe(true);
    expect(writes[0]!.split("wachiman:confidence:start")).toHaveLength(2);
  });

  test("a run for an older commit leaves the description alone", () => {
    const { gh, writes } = fakeGh("c".repeat(40));
    expect(runResetConfidence(["7", "--commit", HEAD], ENV, gh)).toBe(0);
    expect(writes).toEqual([]);
  });

  test("does nothing with the flag off, and writes nothing in a dry run", () => {
    const off = fakeGh();
    expect(runResetConfidence(["7"], { ...ENV, WACHIMAN_CONFIDENCE: "0" }, off.gh)).toBe(0);
    expect(off.writes).toEqual([]);
    const dry = fakeGh();
    expect(runResetConfidence(["7"], { ...ENV, WACHIMAN_DRY_RUN: "1" }, dry.gh)).toBe(0);
    expect(dry.writes).toEqual([]);
  });

  test("a failed write does not fail the step", () => {
    // The read works and only the PATCH fails, so the write's error path is the one exercised.
    const gh: GhFn = (args) => {
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ headRefOid: HEAD, title: "t", body: "b" });
      throw new Error("gh: HTTP 500");
    };
    const warned: string[] = [];
    const original = console.error;
    console.error = (line: string) => void warned.push(String(line));
    try {
      expect(runResetConfidence(["7"], ENV, gh)).toBe(0);
    } finally {
      console.error = original;
    }
    expect(warned.join("\n")).toContain("could not be reset");
  });

  test("needs a pull request number and refuses an unknown flag", () => {
    expect(() => runResetConfidence([], ENV, fakeGh().gh)).toThrow("pull request number");
    expect(() => runResetConfidence(["7", "--bogus"], ENV, fakeGh().gh)).toThrow("unexpected");
  });

  test("an unknown flag names the accepted --commit <sha> form", () => {
    let error: unknown;
    try {
      runResetConfidence(["7", "--bogus"], ENV, fakeGh().gh);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UsageError);
    expect((error as UsageError).message).toContain("--commit <sha>");
  });
});

describe("check-daily-limit", () => {
  const HEAD = "a".repeat(40);
  const NOW = () => Date.parse("2026-12-05T10:30:00Z");
  const BASE_ENV = {
    GH_TOKEN: "t",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_ACTIONS: "true",
    GITHUB_RUN_ID: "999",
    WACHIMAN_TRIGGER: "synchronize",
    WACHIMAN_MAX_DAILY_RUNS: "2",
  };

  function fakeGh(priorCount: number) {
    const calls: string[][] = [];
    const posted: string[] = [];
    const gh: GhFn = (args, input) => {
      calls.push(args);
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path === "repos/o/r/actions/runs/999") return "4242\n";
      if (path.startsWith("repos/o/r/actions/workflows/")) {
        const rows = [
          ...Array.from({ length: priorCount }, (_, i) => ({ id: 1000 + i, conclusion: "success" })),
          { id: 999, conclusion: null },
        ];
        return rows.map((r) => JSON.stringify(r)).join("\n");
      }
      if (path === "repos/o/r/pulls/7/reviews" && input === undefined) return "";
      if (path === "repos/o/r/pulls/7/reviews") {
        posted.push((JSON.parse(input ?? "{}") as { body: string }).body);
        return JSON.stringify({ html_url: "https://example.test/review/1" });
      }
      throw new Error(`unexpected gh call: ${args.join(" ")}`);
    };
    return { gh, calls, posted };
  }

  test("below the limit writes nothing to GITHUB_OUTPUT and posts no notice", () => {
    const dir = mkdtempSync(join(tmpdir(), "wachiman-daily-limit-"));
    const outFile = join(dir, "output");
    writeFileSync(outFile, "");
    try {
      const { gh, posted } = fakeGh(1);
      expect(runCheckDailyLimit(["7", "--commit", HEAD], { ...BASE_ENV, GITHUB_OUTPUT: outFile }, gh, NOW)).toBe(0);
      expect(posted).toEqual([]);
      expect(readFileSync(outFile, "utf8")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("at the limit posts the once-per-day notice and writes reached=true to GITHUB_OUTPUT", () => {
    const dir = mkdtempSync(join(tmpdir(), "wachiman-daily-limit-"));
    const outFile = join(dir, "output");
    writeFileSync(outFile, "");
    try {
      const { gh, posted } = fakeGh(2);
      expect(runCheckDailyLimit(["7", "--commit", HEAD], { ...BASE_ENV, GITHUB_OUTPUT: outFile }, gh, NOW)).toBe(0);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("**Daily run limit reached.**");
      expect(posted[0]).toContain("daily limit of 2 automatic Wachiman runs today (UTC)");
      expect(readFileSync(outFile, "utf8")).toBe("reached=true\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unlimited (0), non-automatic trigger, or outside GitHub Actions makes no GitHub call", () => {
    for (const env of [
      { ...BASE_ENV, WACHIMAN_MAX_DAILY_RUNS: "0" },
      { ...BASE_ENV, WACHIMAN_TRIGGER: "comment" },
      { ...BASE_ENV, GITHUB_ACTIONS: "false" },
    ]) {
      const { gh, calls } = fakeGh(99);
      expect(runCheckDailyLimit(["7", "--commit", HEAD], env, gh, NOW)).toBe(0);
      expect(calls).toEqual([]);
    }
  });

  test("validates pull request number, required --commit, and unknown flags", () => {
    expect(() => runCheckDailyLimit([], BASE_ENV, fakeGh(0).gh, NOW)).toThrow(UsageError);
    expect(() => runCheckDailyLimit(["7"], BASE_ENV, fakeGh(0).gh, NOW)).toThrow("--commit <sha>");
    expect(() => runCheckDailyLimit(["7", "--bogus"], BASE_ENV, fakeGh(0).gh, NOW)).toThrow("unexpected");
  });
});

describe("canAskOnTerminal", () => {
  test("asks only when stdin, stdout and stderr are all terminals, because the prompt writes to stdout", () => {
    expect(canAskOnTerminal({ isTTY: true }, { isTTY: true }, { isTTY: true })).toBe(true);
    expect(canAskOnTerminal({ isTTY: true }, { isTTY: false }, { isTTY: true })).toBe(false);
    expect(canAskOnTerminal({ isTTY: true }, { isTTY: true }, { isTTY: false })).toBe(false);
    expect(canAskOnTerminal({ isTTY: false }, { isTTY: true }, { isTTY: true })).toBe(false);
    expect(canAskOnTerminal({}, {}, {})).toBe(false);
  });
});

describe("the local flags that become environment", () => {
  test("--verifier-model and --verify-min-severity win over the environment, and without them the environment is untouched", () => {
    const env = { WACHIMAN_VERIFIER_MODEL: "claude-opus-5-5", WACHIMAN_VERIFY_MIN_SEVERITY: "consider", A: "1" };
    expect(envWithLocalFlags(env, { verifierModel: "claude-sonnet-5-5", verifyMinSeverity: "fix" })).toEqual({
      WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5",
      WACHIMAN_VERIFY_MIN_SEVERITY: "fix",
      A: "1",
    });
    expect(envWithLocalFlags(env, {})).toEqual(env);
    expect(envWithLocalFlags({ A: "1" }, { mode: "detective" })).toEqual({ WACHIMAN_MODE: "detective", A: "1" });
  });

  test("precedence: the flag beats WACHIMAN_VERIFIER_MODEL, which beats .wachiman.yml, which beats the default", () => {
    const file = { verifierModel: "claude-haiku-5-5" };
    const warn = () => {};
    const resolved = (env: Record<string, string>, flags: { verifierModel?: string }) =>
      applyRepoSettings(loadConfig(envWithLocalFlags({ WACHIMAN_VERIFY: "1", ...env }, flags)), file, { where: "x", warn });
    expect(resolved({}, {})).toMatchObject({ verifierModel: "claude-haiku-5-5", verifierModelSource: "file" });
    expect(resolved({ WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5" }, {})).toMatchObject({
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "env",
    });
    expect(resolved({ WACHIMAN_VERIFIER_MODEL: "claude-sonnet-5-5" }, { verifierModel: "claude-opus-5-5" })).toMatchObject({
      verifierModel: "claude-opus-5-5",
      verifierModelSource: "env",
    });
    expect(applyRepoSettings(loadConfig(envWithLocalFlags({}, {})), {}, { where: "x", warn })).toMatchObject({
      verifierModel: "claude-sonnet-5-5",
      verifierModelSource: "default",
    });
  });

  test("local rejects an unknown --verify-min-severity with exit 2", () => {
    const out = run(["local", "--verify-min-severity", "bogus"]);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("--verify-min-severity must be consider, fix, blocker");
  });
});

describe("--mode", () => {
  test("the flag becomes WACHIMAN_MODE and wins over the one already in the environment", () => {
    expect(envWithMode({ WACHIMAN_MODE: "patrol", A: "1" }, "detective")).toEqual({ WACHIMAN_MODE: "detective", A: "1" });
    expect(envWithMode({ A: "1" }, undefined)).toEqual({ A: "1" });
    expect(envWithMode({ WACHIMAN_MODE: "detective" }, undefined).WACHIMAN_MODE).toBe("detective");
  });

  test("local rejects an unknown mode with exit 2", () => {
    const out = run(["local", "--mode", "bogus"]);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("--mode must be one of patrol, got");
  });
});
