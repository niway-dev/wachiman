import { afterAll, describe, expect, test } from "bun:test";
import { UsageError } from "../config";
import type { GitResult, GitRunner } from "../evidence";
import { commit, emptyRepo, git, removeTempRepos } from "../../test/support/temp-repo";
import { spawnGit } from "../evidence";
import {
  checkExecConsent,
  EXEC_ALLOWED_BASH_PATTERNS,
  EXEC_COMMAND_TIMEOUT_S,
  EXEC_MAX_COMMANDS,
  EXEC_OFFLINE_ENV,
  execChildEnv,
  execEnv,
  execSettings,
} from "./sandbox";

afterAll(removeTempRepos);

const ok = (stdout: string): GitResult => ({ status: 0, stdout, stderr: "", error: undefined, timedOut: false, outputCut: false });
const failed = (stderr: string): GitResult => ({ status: 128, stdout: "", stderr, error: undefined, timedOut: false, outputCut: false });

/** A git that answers `config user.email` and `log` from a script, and records what it was asked. */
function fakeGit(email: string | undefined, log: string | GitResult) {
  const calls: string[][] = [];
  const git: GitRunner = (args) => {
    calls.push(args);
    if (args[0] === "config") return email === undefined ? { ...ok(""), status: 1 } : ok(`${email}\n`);
    if (args[0] === "log") return typeof log === "string" ? ok(log) : log;
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  return { git, calls };
}

describe("the bounded command list", () => {
  test("names command prefixes only, never the bare Bash tool", () => {
    expect([...EXEC_ALLOWED_BASH_PATTERNS]).toEqual([
      "Bash(bun test:*)",
      "Bash(bun -e:*)",
      "Bash(go test:*)",
      "Bash(node -e:*)",
      "Bash(vitest:*)",
      "Bash(pytest:*)",
    ]);
    for (const pattern of EXEC_ALLOWED_BASH_PATTERNS) expect(pattern).toMatch(/^Bash\([a-z]+ ?[a-z-]*:\*\)$/);
    expect(EXEC_ALLOWED_BASH_PATTERNS).not.toContain("Bash");
  });

  test("the limits the prompt states are 5 commands and 30 seconds", () => {
    expect(EXEC_MAX_COMMANDS).toBe(5);
    expect(EXEC_COMMAND_TIMEOUT_S).toBe(30);
  });
});

describe("execEnv", () => {
  const parent = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/dev",
    ANTHROPIC_API_KEY: "sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    OPENAI_API_KEY: "sk-openai",
    GITHUB_TOKEN: "ghs_x",
    GH_TOKEN: "ghp_x",
    HTTPS_PROXY: "http://proxy",
    http_proxy: "http://proxy",
    NODE_OPTIONS: "--require /evil.js",
    SSH_AUTH_SOCK: "/run/agent",
    npm_config_registry: "https://registry.example",
  };

  test("is built from nothing: PATH, a scratch HOME and TMPDIR, and the offline switches", () => {
    expect(execEnv(parent, "/scratch")).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/scratch",
      TMPDIR: "/scratch",
      GOPROXY: "off",
      GOTOOLCHAIN: "local",
      CGO_ENABLED: "0",
      npm_config_offline: "true",
      BUN_INSTALL_OFFLINE: "1",
    });
  });

  test("carries no credential, proxy, runtime option or agent socket of the parent", () => {
    const env = execEnv(parent, "/scratch");
    for (const name of Object.keys(parent).filter((n) => n !== "PATH")) {
      if (name === "HOME") continue;
      expect(name in env).toBe(false);
    }
    expect(Object.values(env)).not.toContain("/home/dev");
    expect(JSON.stringify(env)).not.toContain("sk-");
  });

  test("an unset PATH is the empty string, not undefined", () => {
    expect(execEnv({}, "/s").PATH).toBe("");
  });
});

describe("execChildEnv", () => {
  const child = { PATH: "/bin", HOME: "/home/dev", TERM: "xterm" };

  test("adds the offline switches, a scratch TMPDIR and the 30 s Bash limit to the child environment", () => {
    const env = execChildEnv(child, "/scratch");
    expect(env).toMatchObject({ ...EXEC_OFFLINE_ENV, TMPDIR: "/scratch", BASH_DEFAULT_TIMEOUT_MS: "30000", BASH_MAX_TIMEOUT_MS: "30000" });
    expect(env.PATH).toBe("/bin");
  });

  test("keeps HOME so claude finds its sign-in, unless it has its own profile directory", () => {
    expect(execChildEnv(child, "/scratch").HOME).toBe("/home/dev");
    expect(execChildEnv({ ...child, CLAUDE_CONFIG_DIR: "/profile" }, "/scratch")).toMatchObject({
      HOME: "/scratch",
      CLAUDE_CONFIG_DIR: "/profile",
    });
  });

  test("does not touch the environment it was given", () => {
    const before = { ...child };
    execChildEnv(child, "/scratch");
    expect(child).toEqual(before);
  });
});

describe("execSettings", () => {
  test("allows exactly the given rules and still denies /proc reads", () => {
    const settings = execSettings(["Bash(bun test:*)"]) as { permissions: { allow: string[]; deny: string[] }; promptCacheTtl: string };
    expect(settings.permissions.allow).toEqual(["Bash(bun test:*)"]);
    expect(settings.permissions.deny).toEqual(["Read(//proc/**)", "Grep(//proc/**)", "Glob(//proc/**)"]);
    // The prompt cache setting of the default settings file stays.
    expect(settings.promptCacheTtl).toBe("5m");
  });

  test("never denies the bounded rules it allows, and never allows the bare Bash", () => {
    const settings = execSettings(EXEC_ALLOWED_BASH_PATTERNS) as { permissions: { allow: string[]; deny: string[] } };
    expect(settings.permissions.allow).not.toContain("Bash");
    expect(settings.permissions.deny.some((d) => d.startsWith("Bash"))).toBe(false);
  });
});

describe("checkExecConsent (the consent rule)", () => {
  test("passes when every commit in the range is the developer's own", () => {
    const { git, calls } = fakeGit("Dev@Example.com", "aaa111 dev@example.com\nbbb222 DEV@example.com\n");
    expect(() => checkExecConsent("/repo", "base", "head", false, git)).not.toThrow();
    expect(calls.find((c) => c[0] === "log")).toEqual(["log", "--format=%H %ae", "base..head"]);
  });

  test("passes with no commit in the range, once the email is set", () => {
    expect(() => checkExecConsent("/repo", "b", "h", false, fakeGit("dev@example.com", "").git)).not.toThrow();
  });

  test("an unset user.email never passes, even with an empty range", () => {
    expect(() => checkExecConsent("/repo", "b", "h", false, fakeGit(undefined, "").git)).toThrow(UsageError);
    expect(() => checkExecConsent("/repo", "b", "h", false, fakeGit("  ", "").git)).toThrow("user.email is not set");
  });

  test("a commit by another author stops the run, names it and says how to override", () => {
    const { git } = fakeGit("dev@example.com", "aaaaaaa1111 dev@example.com\nbbbbbbb2222 colleague@example.com\n");
    let error: unknown;
    try {
      checkExecConsent("/repo", "b", "h", false, git);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(UsageError);
    const message = (error as Error).message;
    expect(message).toContain("bbbbbbb");
    expect(message).toContain("colleague@example.com");
    expect(message).toContain("--trust-head");
  });

  test("--trust-head skips the check and runs no git at all", () => {
    const { git, calls } = fakeGit(undefined, "zzz stranger@example.com\n");
    expect(() => checkExecConsent("/repo", "b", "h", true, git)).not.toThrow();
    expect(calls).toEqual([]);
  });

  test("a range git cannot read fails closed, with git's own reason", () => {
    const { git } = fakeGit("dev@example.com", failed("fatal: bad revision"));
    expect(() => checkExecConsent("/repo", "b", "h", false, git)).toThrow("fatal: bad revision");
  });

  describe("against a real repository", () => {
    const repoWith = (email: string | undefined) => {
      const dir = emptyRepo();
      const base = commit(dir, { "a.ts": "export const a = 1;\n" }, "base");
      git(dir, "switch", "-q", "-c", "feat");
      const head = commit(dir, { "a.ts": "export const a = 2;\n" }, "change");
      if (email !== undefined) git(dir, "config", "user.email", email);
      return { dir, base, head };
    };
    // The test commits are authored as t@example.com; the repository's own config says who "me" is.
    const isolated: GitRunner = (args, opts) =>
      spawnGit(args, opts, { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1" });

    test("the developer's own commits pass", () => {
      const r = repoWith("t@example.com");
      expect(() => checkExecConsent(r.dir, r.base, r.head, false, isolated)).not.toThrow();
    });

    test("someone else's commits stop the run unless --trust-head is given", () => {
      const r = repoWith("someone-else@example.com");
      expect(() => checkExecConsent(r.dir, r.base, r.head, false, isolated)).toThrow("t@example.com");
      expect(() => checkExecConsent(r.dir, r.base, r.head, true, isolated)).not.toThrow();
    });

    test("an unset user.email stops the run", () => {
      const r = repoWith(undefined);
      expect(() => checkExecConsent(r.dir, r.base, r.head, false, isolated)).toThrow("user.email is not set");
    });
  });
});
