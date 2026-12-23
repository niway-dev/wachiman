/**
 * A fake toolchain for the account and doctor tests: answers `bun`, `git`, `tar`, `rg`, `claude`,
 * `opencode`, `agy` and `codex` the way their version and auth probes do, and records every call.
 * No real CLI is started by anything that uses it.
 */
import type { SpawnFn } from "../../src/accounts/confirm";

export interface Tools {
  bun?: string | null;
  git?: string | null;
  tar?: string | null;
  /** What `rg --version` prints; `null` is not installed. */
  rg?: string | null;
  claudeVersion?: string | null;
  /** What `claude auth status` prints, per configuration directory (undefined: the shell's own). */
  auth?: (configDir: string | undefined) => { status: number; stdout: string };
  /** Local non-Claude provider CLIs. */
  opencodeVersion?: string | null;
  opencodeSignedIn?: boolean;
  /** Makes `opencode auth list` report a connection whose status is `needs_auth`. */
  opencodeNeedsAuth?: boolean;
  /** Raw JSON payload for `opencode auth list --standalone --format json`. */
  opencodeAuthList?: unknown;
  /** What `opencode models --standalone` prints; `null` is an error. */
  opencodeModels?: string | null;
  antigravityVersion?: string | null;
  antigravitySignedIn?: boolean;
  codexVersion?: string | null;
  codexSignedIn?: boolean;
}

export interface RecordedCall {
  binary: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeout: number;
}

/** A signed-in `claude.ai` status with an e-mail address the report must never repeat. */
export const signedIn = (configDir: string | undefined, extra: Record<string, unknown> = {}) => ({
  status: 0,
  stdout: JSON.stringify({
    loggedIn: true,
    authMethod: "claude.ai",
    ...(configDir ? { configDirectory: configDir } : {}),
    email: "me@example.com",
    ...extra,
  }),
});

export function fakeToolchain(tools: Tools = {}) {
  const calls: RecordedCall[] = [];
  const spawn: SpawnFn = (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd, env: options.env, timeout: options.timeout });
    const answer = (value: string | null | undefined, fallback: string) => {
      const text = value === undefined ? fallback : value;
      return text === null
        ? { status: null, stdout: "", stderr: "", error: new Error(`spawn ${binary} ENOENT`) }
        : { status: 0, stdout: `${text}\n`, stderr: "" };
    };
    if (binary === "bun") return answer(tools.bun, "1.5.0");
    if (binary === "git") return answer(tools.git, "git version 2.43.0");
    if (binary === "tar") return answer(tools.tar, "bsdtar 3.5.3 - libarchive 3.5.3");
    if (binary === "rg" || binary === "/usr/bin/rg") return answer(tools.rg, "ripgrep 15.2.0 (rev e89fff89ac)");
    if (binary === "opencode") {
      if (args[0] === "--version") return answer(tools.opencodeVersion, "2.6.6");
      if (args[0] === "auth" && args[1] === "list") {
        const entries =
          tools.opencodeAuthList !== undefined
            ? tools.opencodeAuthList
            : tools.opencodeSignedIn === false
              ? []
              : tools.opencodeNeedsAuth
                ? [{ id: "opencode-go", connections: [{ type: "oauth", status: { status: "needs_auth" } }] }]
                : [{ id: "opencode-go", connections: [{ type: "oauth" }] }];
        return { status: 0, stdout: JSON.stringify(entries), stderr: "" };
      }
      if (args[0] === "models" && args[1] === "--standalone") return answer(tools.opencodeModels, "opencode-go/deepseek-v4.1-flash");
    }
    if (binary === "agy") {
      if (args[0] === "--version") return answer(tools.antigravityVersion, "1.5.32");
      if (args[0] === "models") {
        return tools.antigravitySignedIn === false
          ? { status: 1, stdout: "", stderr: "not signed in" }
          : { status: 0, stdout: "gemini-4-neon\n", stderr: "" };
      }
    }
    if (binary === "codex") {
      if (args[0] === "--version") return answer(tools.codexVersion, "0.153.4");
      if (args[0] === "login" && args[1] === "status") {
        return tools.codexSignedIn === false
          ? { status: 1, stdout: "Not logged in\n", stderr: "" }
          : { status: 0, stdout: "Logged in using ChatGPT\n", stderr: "" };
      }
    }
    if (args[0] === "--version") return answer(tools.claudeVersion, "2.1.321 (Claude Code)");
    if (args[0] === "auth" && args[1] === "status") {
      const out = (tools.auth ?? ((dir) => signedIn(dir)))(options.env.CLAUDE_CONFIG_DIR);
      return { status: out.status, stdout: out.stdout, stderr: "" };
    }
    throw new Error(`unexpected spawn ${binary} ${args.join(" ")}`);
  };
  return { spawn, calls };
}
