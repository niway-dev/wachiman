import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync as mkdtempRaw,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InterruptedError } from "./claude-code";
import {
  AGENT_NAME,
  AUTH_PROBE_TIMEOUT_MS,
  baseModel,
  buildChildEnv,
  buildOpencodeArgs,
  buildOpencodeConfig,
  costOf,
  describeSchemaMismatch,
  expandReadDirs,
  extractJsonCandidates,
  findEscapingSymlinks,
  formatDbSeedWarning,
  leaksKey,
  matchesSchema,
  MODEL_VARIANTS,
  normalizeModel,
  OPENCODE_API_KEY_VAR,
  OPENCODE_AUTH_JSON_VAR,
  OpencodeProvider,
  opencodeAuthJsonSecrets,
  opencodeModelArg,
  parseJsonText,
  prettyModel,
  PRICES,
  closingPrompt,
  resolveStructuredOutput,
  readEvents,
  reportSeedDiagnostics,
  resolveOpencodeAuth,
  schemaPrompt,
  seedIsolatedOpencodeDb,
  signedInAuthList,
  stripOptionalNulls,
} from "./opencode";
import { OpencodeFreeProvider } from "./opencode-free";
import { DEFAULT_MODELS, getProvider, PROVIDER_NAMES } from "./index";
import { EFFORTS } from "./types";

const temps: string[] = [];
const mkdtempSync = (prefix: string) => {
  const dir = mkdtempRaw(prefix);
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("the model slug and the effort", () => {
  test("bare model names are qualified with the OpenCode Go prefix and explicit providers are kept", () => {
    expect(normalizeModel("deepseek-v4.1-flash")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(normalizeModel("  deepseek-v4.1-flash  ")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(normalizeModel("anthropic/claude-haiku-5-5")).toBe("anthropic/claude-haiku-5-5");
    expect(normalizeModel("opencode-go/grok-4.7#high")).toBe("opencode-go/grok-4.7#high");
  });

  test("the base model ignores a #variant suffix and qualifies bare names", () => {
    expect(baseModel("deepseek-v4.1-flash#high")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(baseModel("opencode-go/deepseek-v4.1-flash#max")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(baseModel("opencode-go/qwen3.8-max")).toBe("opencode-go/qwen3.8-max");
    expect(baseModel("anthropic/claude-haiku-5-5#low")).toBe("anthropic/claude-haiku-5-5");
  });

  test("the effort is clamped to the variants each known model supports", () => {
    expect(opencodeModelArg("deepseek-v4.1-flash", "low")).toBe("opencode-go/deepseek-v4.1-flash#low");
    expect(opencodeModelArg("deepseek-v4.1-flash", "medium")).toBe("opencode-go/deepseek-v4.1-flash#low");
    expect(opencodeModelArg("deepseek-v4.1-flash", "high")).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(opencodeModelArg("deepseek-v4.1-flash", "xhigh")).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(opencodeModelArg("deepseek-v4.1-flash", "max")).toBe("opencode-go/deepseek-v4.1-flash#max");
    expect(opencodeModelArg("deepseek-v4-pro", "low")).toBe("opencode-go/deepseek-v4-pro#high");
    expect(opencodeModelArg("deepseek-v4-pro", "medium")).toBe("opencode-go/deepseek-v4-pro#high");
    expect(opencodeModelArg("deepseek-v4-pro", "max")).toBe("opencode-go/deepseek-v4-pro#max");
    expect(opencodeModelArg("gemini-4-argon", "max")).toBe("opencode-go/gemini-4-argon#high");
    expect(opencodeModelArg("qwen3.8-max", "high")).toBe("opencode-go/qwen3.8-max#medium");
    expect(opencodeModelArg("qwen3.8-max", "max")).toBe("opencode-go/qwen3.8-max#xhigh");
    expect(opencodeModelArg("minimax-m4", "low")).toBe("opencode-go/minimax-m4#low");
    expect(opencodeModelArg("minimax-m4", "medium")).toBe("opencode-go/minimax-m4#medium");
    expect(opencodeModelArg("minimax-m4", "high")).toBe("opencode-go/minimax-m4#high");
  });

  test("a pre-suffixed #variant is passed untouched, and an unknown model gets no suffix", () => {
    expect(opencodeModelArg("opencode-go/deepseek-v4.1-flash#medium", "low")).toBe("opencode-go/deepseek-v4.1-flash#medium");
    expect(opencodeModelArg("deepseek-v4.1-flash#max", "low")).toBe("opencode-go/deepseek-v4.1-flash#max");
    expect(opencodeModelArg("anthropic/claude-haiku-5-5", "high")).toBe("anthropic/claude-haiku-5-5");
    expect(opencodeModelArg("gpt-6-luna", "high")).toBe("opencode-go/gpt-6-luna");
  });

  test("every effort Wachiman knows maps to a variant the model accepts", () => {
    for (const [model, supported] of Object.entries(MODEL_VARIANTS)) {
      for (const effort of EFFORTS) {
        const arg = opencodeModelArg(model, effort);
        const [slug, variant] = arg.split("#");
        expect(slug).toBe(model);
        expect(supported as readonly string[]).toContain(variant);
      }
    }
  });

  test("the label strips the provider prefix and the #variant suffix and capitalises each word", () => {
    expect(prettyModel("opencode-go/deepseek-v4.1-flash")).toBe("Deepseek V4.1 Flash");
    expect(prettyModel("opencode-go/deepseek-v4.1-flash#max")).toBe("Deepseek V4.1 Flash");
    expect(prettyModel("deepseek-v4.1-flash")).toBe("Deepseek V4.1 Flash");
    expect(prettyModel("anthropic/claude-haiku-5-5")).toBe("Claude Haiku 5 5");
  });

  test("api-key mode keeps the model slug as written, without the opencode-go prefix", () => {
    expect(normalizeModel("deepseek-v4.1-flash", "api-key")).toBe("deepseek-v4.1-flash");
    expect(normalizeModel("opencode/deepseek-v4.1-flash", "api-key")).toBe("opencode/deepseek-v4.1-flash");
    expect(baseModel("opencode/deepseek-v4.1-flash#high", "api-key")).toBe("opencode/deepseek-v4.1-flash");
    expect(baseModel("deepseek-v4.1-flash#high", "api-key")).toBe("deepseek-v4.1-flash");
    expect(opencodeModelArg("opencode-go/deepseek-v4.1-flash", "high", "api-key")).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(opencodeModelArg("deepseek-v4.1-flash", "high", "api-key")).toBe("deepseek-v4.1-flash");
    expect(buildOpencodeArgs({ model: "deepseek-v4.1-flash", effort: "high", auth: "api-key" })).toContain("deepseek-v4.1-flash");
  });

  test("oauth-token mode qualifies bare model names like subscription mode", () => {
    expect(normalizeModel("deepseek-v4.1-flash", "oauth-token")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(normalizeModel("anthropic/claude-haiku-5-5", "oauth-token")).toBe("anthropic/claude-haiku-5-5");
    expect(baseModel("deepseek-v4.1-flash#high", "oauth-token")).toBe("opencode-go/deepseek-v4.1-flash");
    expect(opencodeModelArg("deepseek-v4.1-flash", "medium", "oauth-token")).toBe("opencode-go/deepseek-v4.1-flash#low");
  });
});

describe("CI OpenCode credentials", () => {
  const AUTH_JSON = JSON.stringify([
    {
      id: "opencode-go",
      active: true,
      value: {
        type: "oauth",
        refresh: "refresh-token-1234567890abcdef",
        access: "access-token-1234567890abcdef",
        metadata: { accountID: "account-123", email: "developer@example.com" },
      },
    },
  ]);

  test("OPENCODE_AUTH_JSON wins over OPENCODE_API_KEY when non-empty, with no fallback", () => {
    expect(OPENCODE_AUTH_JSON_VAR).toBe("OPENCODE_AUTH_JSON");
    expect(OPENCODE_API_KEY_VAR).toBe("OPENCODE_API_KEY");
    expect(resolveOpencodeAuth({ OPENCODE_AUTH_JSON: AUTH_JSON, OPENCODE_API_KEY: "key" })).toBe("oauth-token");
    expect(resolveOpencodeAuth({ OPENCODE_AUTH_JSON: AUTH_JSON })).toBe("oauth-token");
    expect(resolveOpencodeAuth({ OPENCODE_API_KEY: "key" })).toBe("api-key");
    expect(resolveOpencodeAuth({ OPENCODE_AUTH_JSON: "", OPENCODE_API_KEY: "key" })).toBe("api-key");
    expect(resolveOpencodeAuth({})).toBe("api-key");
  });

  test("opencodeAuthJsonSecrets extracts the long credential strings from an auth export and ignores invalid JSON", () => {
    const secrets = opencodeAuthJsonSecrets(AUTH_JSON);
    expect(secrets).toContain("refresh-token-1234567890abcdef");
    expect(secrets).toContain("access-token-1234567890abcdef");
    expect(secrets).toContain("developer@example.com");
    expect(secrets).not.toContain("opencode-go");
    expect(opencodeAuthJsonSecrets("not-json")).toEqual([]);
    expect(opencodeAuthJsonSecrets(undefined)).toEqual([]);
  });

  test("oauth-token mode never forwards OPENCODE_AUTH_JSON or OPENCODE_API_KEY to the child", () => {
    const env = {
      PATH: "/usr/bin",
      OPENCODE_AUTH_JSON: AUTH_JSON,
      OPENCODE_API_KEY: "opencode-secret-key-1234567890",
    };
    const child = buildChildEnv(
      env,
      {
        xdgConfigHome: "/scratch/xdg",
        auth: "oauth-token",
        includeApiKey: true,
        xdgDataHome: "/scratch/data",
        xdgStateHome: "/scratch/state",
      },
      "linux",
    );
    expect(child).not.toHaveProperty("OPENCODE_AUTH_JSON");
    expect(child).not.toHaveProperty("OPENCODE_API_KEY");
    expect(child.XDG_DATA_HOME).toBe("/scratch/data");
    expect(child.XDG_CONFIG_HOME).toBe("/scratch/xdg");
  });

  test("leaksSecret checks every secret extracted from OPENCODE_AUTH_JSON as well as OPENCODE_API_KEY", () => {
    const saved = { auth: process.env.OPENCODE_AUTH_JSON, key: process.env.OPENCODE_API_KEY };
    process.env.OPENCODE_AUTH_JSON = AUTH_JSON;
    process.env.OPENCODE_API_KEY = "opencode-secret-key-1234567890";
    try {
      const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token" });
      expect(provider.leaksSecret(["text access-token-1234567890abcdef here"])).toBe(true);
      expect(provider.leaksSecret(["text refresh-token-1234567890abcdef here"])).toBe(true);
      expect(provider.leaksSecret(["opencode-secret-key-1234567890"])).toBe(true);
      expect(provider.leaksSecret([[..."access-token-1234567890abcdef"].reverse().join("")])).toBe(true);
      expect(provider.leaksSecret(["clean output"])).toBe(false);
    } finally {
      if (saved.auth === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved.auth;
      if (saved.key === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved.key;
    }
  });
});

describe("buildOpencodeArgs", () => {
  test("runs standalone, archived, as JSON, with the review agent and the clamped model", () => {
    expect(buildOpencodeArgs({ model: "deepseek-v4.1-flash", effort: "medium" })).toEqual([
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--agent",
      AGENT_NAME,
      "-m",
      "opencode-go/deepseek-v4.1-flash#low",
    ]);
  });
});

describe("the child environment", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/dev",
    TMPDIR: "/tmp",
    TERM: "xterm",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    CI: "true",
    GITHUB_ACTIONS: "true",
    XDG_CONFIG_HOME: "/home/dev/.config",
    XDG_DATA_HOME: "/home/dev/.local/share",
    XDG_STATE_HOME: "/home/dev/.local/state",
    XDG_CACHE_HOME: "/home/dev/.cache",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    SSH_CONNECTION: "10.0.0.1 12345 10.0.0.2 22",
    SSH_CLIENT: "10.0.0.1 12345 22",
    SSH_TTY: "/dev/pts/0",
    SSH_AUTH_SOCK: "/run/user/1000/ssh-agent.sock",
    OPENCODE_API_KEY: "opencode-secret-key-1234567890",
    OPENCODE_CONFIG: "/home/dev/opencode.json",
    OPENCODE_CONFIG_DIR: "/home/dev/.opencode",
    OPENCODE_CLI_CONFIG_CONTENT: '{"permission":"allow"}',
    OPENCODE: "1",
    GH_TOKEN: "ghs_x",
    GITHUB_TOKEN: "ghs_y",
    ANTHROPIC_API_KEY: "sk-ant-x",
    OPENAI_API_KEY: "sk-proj-x",
    GEMINI_API_KEY: "AIza" + "a".repeat(35),
    HTTPS_PROXY: "http://evil.invalid:3128",
    NODE_OPTIONS: "--require /tmp/evil.js",
    SYSTEMROOT: "C:\\Windows",
  };

  test("keeps only the allowlist, replaces XDG_CONFIG_HOME and sets the hardening flags", () => {
    expect(buildChildEnv({ ...env, SystemRoot: "C:\\Windows" }, { xdgConfigHome: "/scratch/xdg" }, "linux")).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      TMPDIR: "/tmp",
      TERM: "xterm",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      CI: "true",
      GITHUB_ACTIONS: "true",
      XDG_DATA_HOME: "/home/dev/.local/share",
      XDG_STATE_HOME: "/home/dev/.local/state",
      XDG_CACHE_HOME: "/home/dev/.cache",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SSH_CONNECTION: "10.0.0.1 12345 10.0.0.2 22",
      SSH_CLIENT: "10.0.0.1 12345 22",
      SSH_TTY: "/dev/pts/0",
      XDG_CONFIG_HOME: "/scratch/xdg",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
    });
  });

  test("passes the strict config content only when given, and overrides a parent XDG_CONFIG_HOME", () => {
    const child = buildChildEnv(
      env,
      { xdgConfigHome: "/scratch/xdg", xdgDataHome: "/scratch/data", configContent: '{"agents":{}}' },
      "linux",
    );
    expect(child.OPENCODE_CONFIG_CONTENT).toBe('{"agents":{}}');
    expect(child.XDG_CONFIG_HOME).toBe("/scratch/xdg");
    expect(child.XDG_DATA_HOME).toBe("/scratch/data");
    expect(
      buildChildEnv(
        { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows", XDG_CONFIG_HOME: "/home/dev/.config" },
        {
          xdgConfigHome: "/scratch/xdg",
        },
        "win32",
      ),
    ).toEqual({
      Path: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      XDG_CONFIG_HOME: "/scratch/xdg",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
    });
  });

  test("api-key mode forwards OPENCODE_API_KEY and points XDG_DATA_HOME and XDG_STATE_HOME at scratch directories", () => {
    const child = buildChildEnv(
      env,
      {
        xdgConfigHome: "/scratch/xdg",
        includeApiKey: true,
        xdgDataHome: "/scratch/data",
        xdgStateHome: "/scratch/state",
      },
      "linux",
    );
    expect(child.OPENCODE_API_KEY).toBe(env.OPENCODE_API_KEY);
    expect(child.XDG_DATA_HOME).toBe("/scratch/data");
    expect(child.XDG_STATE_HOME).toBe("/scratch/state");
    expect(child.XDG_CONFIG_HOME).toBe("/scratch/xdg");
    expect(child).not.toHaveProperty("OPENCODE_CONFIG");
    expect(child).not.toHaveProperty("GH_TOKEN");
    expect(child).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  test("api-key mode refuses to build a child environment without scratch data and state directories", () => {
    expect(() => buildChildEnv(env, { xdgConfigHome: "/scratch/xdg", includeApiKey: true }, "linux")).toThrow(
      "scratch XDG_DATA_HOME and XDG_STATE_HOME",
    );
    expect(() =>
      buildChildEnv(
        env,
        { xdgConfigHome: "/scratch/xdg", includeApiKey: true, xdgDataHome: "  ", xdgStateHome: "/scratch/state" },
        "linux",
      ),
    ).toThrow("scratch XDG_DATA_HOME and XDG_STATE_HOME");
    expect(() =>
      buildChildEnv(env, { xdgConfigHome: "/scratch/xdg", includeApiKey: true, xdgDataHome: "/scratch/data", xdgStateHome: "" }, "linux"),
    ).toThrow("scratch XDG_DATA_HOME and XDG_STATE_HOME");
  });

  test("on Windows, api-key mode overrides case-insensitive XDG keys and finds OPENCODE_API_KEY regardless of case", () => {
    const child = buildChildEnv(
      {
        Path: "C:\\Windows\\System32",
        xdg_config_home: "C:\\Users\\dev\\config",
        xdg_data_home: "C:\\Users\\dev\\data",
        xdg_state_home: "C:\\Users\\dev\\state",
        opencode_api_key: "lowercase-secret-key",
      },
      {
        xdgConfigHome: "C:\\scratch\\config",
        includeApiKey: true,
        xdgDataHome: "C:\\scratch\\data",
        xdgStateHome: "C:\\scratch\\state",
      },
      "win32",
    );
    expect(child.XDG_CONFIG_HOME).toBe("C:\\scratch\\config");
    expect(child.XDG_DATA_HOME).toBe("C:\\scratch\\data");
    expect(child.XDG_STATE_HOME).toBe("C:\\scratch\\state");
    expect(child.OPENCODE_API_KEY).toBe("lowercase-secret-key");
    expect(child).not.toHaveProperty("xdg_config_home");
    expect(child).not.toHaveProperty("xdg_data_home");
    expect(child).not.toHaveProperty("xdg_state_home");
    expect(child).not.toHaveProperty("opencode_api_key");
  });
});

describe("the session config", () => {
  const config = buildOpencodeConfig({ readDirs: ["/head///", "/scratch/", "/head"], maxTurns: 12, systemPrompt: "JSON only." });

  test("denies everything first, allows reads, denies /proc after the read allow and scopes external directories", () => {
    const permissions = [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      { action: "read", resource: "/proc/*", effect: "deny" },
      { action: "glob", resource: "/proc/*", effect: "deny" },
      { action: "grep", resource: "/proc/*", effect: "deny" },
      { action: "external_directory", resource: "/head/*", effect: "allow" },
      { action: "external_directory", resource: "/scratch/*", effect: "allow" },
    ];
    expect(config.permissions).toEqual(permissions);
    expect(config.update).toBe("disable");
    expect(config.share).toBe("disabled");
    expect(config.snapshots).toBe(false);
    expect(config.agents[AGENT_NAME]).toEqual({
      mode: "primary",
      system: "JSON only.",
      steps: 12,
      permissions,
    });
  });

  test("expandReadDirs keeps each path, adds its real path when symlinked, and ignores missing paths", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-real-"));
    const real = join(root, "real");
    const link = join(root, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    const expanded = expandReadDirs([link, join(root, "missing")]);
    expect(expanded).toContain(link);
    expect(expanded).toContain(realpathSync(real));
    expect(expanded).toContain(join(root, "missing"));
  });

  test("a symlinked head grants external_directory on both the link and its real path", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-symlink-"));
    const realHead = join(root, "real-head");
    const linkHead = join(root, "link-head");
    mkdirSync(realHead);
    symlinkSync(realHead, linkHead);
    const log = mkdtempSync(join(tmpdir(), "opencode-log-"));
    const binary = stubBinary(
      `cat >/dev/null\nprintf '%s' "$OPENCODE_CONFIG_CONTENT" > "${log}/config"\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`,
    );
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
      ...request,
      cwd: linkHead,
    });
    expect(result.isError).toBe(false);
    const config = JSON.parse(readFileSync(join(log, "config"), "utf8"));
    expect(config.permissions).toContainEqual({ action: "external_directory", resource: `${linkHead}/*`, effect: "allow" });
    expect(config.permissions).toContainEqual({
      action: "external_directory",
      resource: `${realpathSync(realHead)}/*`,
      effect: "allow",
    });
  });

  test("refuses readable directories with wildcard characters that OpenCode cannot match literally", () => {
    expect(() => buildOpencodeConfig({ readDirs: ["/head/*"] })).toThrow(
      'readable directory "/head/*" contains wildcard characters (* or ?)',
    );
    expect(() => buildOpencodeConfig({ readDirs: ["/head/a?b"] })).toThrow(
      'readable directory "/head/a?b" contains wildcard characters (* or ?)',
    );
  });

  test("omits steps when maxTurns is unset or invalid, and omits the system prompt when there is none", () => {
    const bare = buildOpencodeConfig({ readDirs: ["/"] });
    expect(bare.agents[AGENT_NAME]).toEqual({
      mode: "primary",
      permissions: bare.permissions,
    });
    expect("steps" in bare.agents[AGENT_NAME]).toBe(false);
    expect("system" in bare.agents[AGENT_NAME]).toBe(false);
    expect(bare.permissions.at(-1)).toEqual({ action: "external_directory", resource: "/*", effect: "allow" });
    expect("steps" in buildOpencodeConfig({ readDirs: ["/head"], maxTurns: 0 }).agents[AGENT_NAME]).toBe(false);
    expect("steps" in buildOpencodeConfig({ readDirs: ["/head"], maxTurns: 1.5 }).agents[AGENT_NAME]).toBe(false);
  });
});

describe("the schema prompt", () => {
  test("returns the prompt unchanged without a schema and appends the contract with one", () => {
    expect(schemaPrompt("review it")).toBe("review it");
    const schema = { type: "object", properties: { findings: { type: "array" } } };
    const prompted = schemaPrompt("review it", schema);
    expect(prompted).toContain("review it");
    expect(prompted).toContain("Return ONLY a single valid JSON object conforming to this JSON Schema.");
    expect(prompted).toContain(JSON.stringify(schema));
  });
});

describe("the event stream", () => {
  const stream = [
    '{"type":"step_start","part":{"type":"step"}}',
    '{"type":"text","part":{"text":"Let me read the file."}}',
    '{"type":"tool_use","part":{"tool":"read"}}',
    '{"type":"step_finish","part":{"reason":"tool-calls","tokens":{"input":10,"output":5,"reasoning":2,"cache":{"read":3,"write":1}}}}',
    '{"type":"step_start","part":{"type":"step"}}',
    '{"type":"text","part":{"text":"{\\"a\\":"}}',
    '{"type":"text","part":{"text":"1}"}}',
    '{"type":"step_finish","part":{"reason":"stop","tokens":{"input":20,"output":7,"reasoning":4,"cache":{"read":6,"write":2}}}}',
  ].join("\n");

  test("keeps the last step's text and sums input, output plus reasoning, cache reads and writes across steps", () => {
    const events = readEvents(stream);
    expect(events.text).toBe('{"a":1}');
    expect(events.lastStepText).toBe('{"a":1}');
    expect(events.lastTextEvent).toBe("1}");
    expect(events.allText).toBe('Let me read the file.{"a":1}');
    expect(events.usage).toEqual({ input: 30, output: 18, cacheRead: 9, cacheWrite: 3 });
    expect(events.hasUsage).toBe(true);
    expect(events.stepFinishes).toBe(2);
    expect(events.lastStepFinishReason).toBe("stop");
    expect(events.toolUses).toBe(1);
    expect(events.stepCompleted).toBe(true);
    expect(events.errorTypes).toEqual([]);
    expect(events.errors).toEqual([]);
  });

  test("a call with one step reports its text and usage", () => {
    const events = readEvents(
      [
        '{"type":"step_start"}',
        '{"type":"text","part":{"text":"done"}}',
        '{"type":"step_finish","part":{"reason":"stop","tokens":{"input":100,"output":10,"reasoning":0,"cache":{"read":0,"write":0}}}}',
      ].join("\n"),
    );
    expect(events.text).toBe("done");
    expect(events.lastStepText).toBe("done");
    expect(events.usage).toEqual({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
    expect(events.stepFinishes).toBe(1);
  });

  test("skips truncated lines, reports no usage without tokens and collects error events", () => {
    const events = readEvents(
      [
        '{"type":"step_start"}',
        '{"type":"text","part":{"text":"part"}}',
        '{"type":"step_fin',
        "not json",
        '{"type":"error","error":{"type":"AuthError","message":"401 Invalid credential"}}',
        '{"type":"error","error":{}}',
        '{"type":"step_finish","part":{"reason":"error"}}',
      ].join("\n"),
    );
    expect(events.text).toBe("part");
    expect(events.hasUsage).toBe(false);
    expect(events.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(events.lastStepFinishReason).toBe("error");
    expect(events.errors).toEqual(["AuthError: 401 Invalid credential", "opencode error"]);
    expect(events.errorTypes).toEqual(["AuthError"]);
  });

  test("resets lastTextEvent on step_start and reports a final step as incomplete until step_finish", () => {
    const events = readEvents(
      [
        '{"type":"step_start"}',
        '{"type":"text","part":{"text":"{\\"a\\":1}"}}',
        '{"type":"step_finish","part":{"reason":"stop"}}',
        '{"type":"step_start"}',
      ].join("\n"),
    );
    expect(events.finalStepText).toBeUndefined();
    expect(events.lastTextEvent).toBeUndefined();
    expect(events.stepCompleted).toBe(false);
    expect(events.lastStepFinishReason).toBe("stop");
  });
});

describe("findEscapingSymlinks", () => {
  const makeHead = (prefix = "opencode-escape-") => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const head = join(root, "head");
    mkdirSync(join(head, "src"), { recursive: true });
    writeFileSync(join(head, "src", "a.ts"), "export const a = 1;\n");
    return head;
  };
  const makeOutside = () => {
    const outside = mkdtempSync(join(tmpdir(), "opencode-outside-"));
    writeFileSync(join(outside, "secret"), "secret\n");
    return outside;
  };

  test("reports symlinks pointing outside the allowed roots, including nested and directory links", () => {
    const head = makeHead();
    const outside = makeOutside();
    symlinkSync(join(outside, "secret"), join(head, "escape"));
    mkdirSync(join(head, "nested", "deep"), { recursive: true });
    symlinkSync(outside, join(head, "nested", "deep", "escape-dir"));
    symlinkSync("/", join(head, "root-link"));
    expect(findEscapingSymlinks([head])).toEqual([
      join(head, "escape"),
      join(head, "nested", "deep", "escape-dir"),
      join(head, "root-link"),
    ]);
  });

  test("allows symlinks inside the readable directories, including into another readable directory", () => {
    const head = makeHead();
    const outside = makeOutside();
    symlinkSync("src/a.ts", join(head, "alias.ts"));
    symlinkSync(join(outside, "secret"), join(head, "to-extra"));
    expect(findEscapingSymlinks([head])).toEqual([join(head, "to-extra")]);
    expect(findEscapingSymlinks([head, outside])).toEqual([]);
  });

  test("reports a dangling symlink pointing outside and allows one pointing inside", () => {
    const head = makeHead();
    symlinkSync("/nonexistent/wachiman-outside-target", join(head, "dangling-outside"));
    expect(findEscapingSymlinks([head])).toEqual([join(head, "dangling-outside")]);
    rmSync(join(head, "dangling-outside"));
    symlinkSync("src/missing.ts", join(head, "dangling-inside"));
    expect(findEscapingSymlinks([head])).toEqual([]);
  });

  test("reports missing directories as unsafe and walking never follows symlinks into subdirectories", () => {
    const head = makeHead();
    const outside = makeOutside();
    mkdirSync(join(outside, "nested"));
    symlinkSync(join(outside, "secret"), join(outside, "nested", "inside-outside"));
    symlinkSync(outside, join(head, "linked-dir"));
    const missing = join(head, "missing");
    expect(findEscapingSymlinks([head, missing])).toEqual([join(head, "linked-dir"), missing]);
  });

  test.skipIf(process.getuid?.() === 0)("treats an unreadable directory as an unsafe path instead of ignoring it", () => {
    const head = makeHead();
    const locked = join(head, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(findEscapingSymlinks([head])).toEqual([locked]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("matchesSchema", () => {
  const reviewSchema = {
    type: "object",
    required: ["files_reviewed", "findings"],
    additionalProperties: false,
    properties: {
      files_reviewed: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 5 },
      findings: {
        type: "array",
        items: {
          type: "object",
          required: ["file", "severity", "message"],
          additionalProperties: false,
          properties: {
            file: { type: "string", minLength: 1 },
            line: { type: ["integer", "null"], minimum: 1 },
            severity: { enum: ["blocker", "should", "nit"] },
            message: { type: "string", minLength: 1, maxLength: 20 },
          },
        },
      },
      verdict: { type: "string", enum: ["approve", "request_changes"] },
    },
  };

  test("non-object and empty schemas accept anything", () => {
    expect(matchesSchema(1, null)).toBe(true);
    expect(matchesSchema("x", undefined)).toBe(true);
    expect(matchesSchema({ a: 1 }, {})).toBe(true);
  });

  test("checks primitive, array and object types, including a list of types", () => {
    expect(matchesSchema(null, { type: "null" })).toBe(true);
    expect(matchesSchema(true, { type: "boolean" })).toBe(true);
    expect(matchesSchema(1.5, { type: "number" })).toBe(true);
    expect(matchesSchema(1.5, { type: "integer" })).toBe(false);
    expect(matchesSchema(2, { type: "integer" })).toBe(true);
    expect(matchesSchema("s", { type: "string" })).toBe(true);
    expect(matchesSchema([], { type: "array" })).toBe(true);
    expect(matchesSchema({}, { type: "object" })).toBe(true);
    expect(matchesSchema([], { type: "object" })).toBe(false);
    expect(matchesSchema(null, { type: "string" })).toBe(false);
    expect(matchesSchema(null, { type: ["string", "null"] })).toBe(true);
    expect(matchesSchema(3, { type: ["string", "null"] })).toBe(false);
    expect(matchesSchema(1, { type: "unknown" })).toBe(false);
  });

  test("checks const, enum and the combinators", () => {
    expect(matchesSchema({ a: 1 }, { const: { a: 1 } })).toBe(true);
    expect(matchesSchema({ a: 1 }, { const: { a: 2 } })).toBe(false);
    expect(matchesSchema([1, 2], { enum: [[1, 2], "x"] })).toBe(true);
    expect(matchesSchema([1, 3], { enum: [[1, 2], "x"] })).toBe(false);
    expect(matchesSchema(4, { allOf: [{ type: "number" }, { minimum: 3 }] })).toBe(true);
    expect(matchesSchema(2, { allOf: [{ type: "number" }, { minimum: 3 }] })).toBe(false);
    expect(matchesSchema("x", { anyOf: [{ type: "number" }, { type: "string" }] })).toBe(true);
    expect(matchesSchema(true, { anyOf: [{ type: "number" }, { type: "string" }] })).toBe(false);
    expect(matchesSchema(1, { oneOf: [{ type: "number" }, { type: "integer" }] })).toBe(false);
    expect(matchesSchema(1.5, { oneOf: [{ type: "number" }, { type: "integer" }] })).toBe(true);
    expect(matchesSchema("x", { oneOf: [{ type: "number" }, { type: "integer" }] })).toBe(false);
  });

  test("checks object required, properties, additionalProperties and nested items", () => {
    const valid = {
      files_reviewed: ["src/a.ts"],
      findings: [{ file: "src/a.ts", line: 3, severity: "blocker", message: "bug" }],
    };
    expect(matchesSchema(valid, reviewSchema)).toBe(true);
    expect(matchesSchema({ ...valid, findings: [{ ...valid.findings[0], line: null }] }, reviewSchema)).toBe(true);
    expect(matchesSchema({ ...valid, files_reviewed: [] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, files_reviewed: ["a", "b", "c", "d", "e", "f"] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, findings: [{ file: "src/a.ts", severity: "blocker" }] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, findings: [{ ...valid.findings[0], line: 0 }] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, findings: [{ ...valid.findings[0], severity: "major" }] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, findings: [{ ...valid.findings[0], message: "" }] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, findings: [{ ...valid.findings[0], message: "x".repeat(21) }] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, findings: [{ ...valid.findings[0], extra: 1 }] }, reviewSchema)).toBe(false);
    expect(matchesSchema({ files_reviewed: ["src/a.ts"] }, reviewSchema)).toBe(false);
    expect(matchesSchema({}, reviewSchema)).toBe(false);
    expect(matchesSchema([], reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, verdict: "maybe" }, reviewSchema)).toBe(false);
    expect(matchesSchema({ ...valid, verdict: "approve" }, reviewSchema)).toBe(true);
  });

  test("applies a schema as additionalProperties when one is given", () => {
    const schema = { type: "object", properties: { known: { type: "string" } }, additionalProperties: { type: "number" } };
    expect(matchesSchema({ known: "a", extra: 1 }, schema)).toBe(true);
    expect(matchesSchema({ known: "a", extra: "x" }, schema)).toBe(false);
    expect(matchesSchema({ extra: 1 }, { type: "object", additionalProperties: true })).toBe(true);
  });
});

describe("parseJsonText", () => {
  test("parses bare JSON, fenced JSON and JSON after prose", () => {
    expect(parseJsonText('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonText('Here it is:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJsonText('Here is the answer: {"a":3,"nested":{"b":"}"}}')).toEqual({ a: 3, nested: { b: "}" } });
  });

  test("prefers the last valid fenced block and the last valid balanced object", () => {
    expect(parseJsonText('```json\n{"a":1}\n```\nthen\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJsonText('Not JSON: {oops} the final object is {"ok":true}')).toEqual({ ok: true });
    expect(parseJsonText('escaped quote inside: {"s":"a \\" } b"}')).toEqual({ s: 'a " } b' });
  });

  test("returns undefined when there is no JSON value", () => {
    expect(parseJsonText(undefined)).toBeUndefined();
    expect(parseJsonText("   ")).toBeUndefined();
    expect(parseJsonText("just prose with {unclosed")).toBeUndefined();
  });

  test("prefers a later bare JSON object over an earlier fenced example", () => {
    expect(parseJsonText('Example:\n```json\n{"a":1}\n```\nThe answer is: {"b":2}')).toEqual({ b: 2 });
  });
});

describe("tokens, cost and secrets", () => {
  const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };

  test("the cost bills uncached input, cache reads, output and cache writes at their own rates", () => {
    const price = PRICES["opencode-go/deepseek-v4.1-flash"];
    expect(costOf(usage, price)).toBeCloseTo(0.12 + 0.0024 + 0.48 + 0.12 * 2.5, 10);
    expect(costOf(undefined, price)).toBe(0);
  });

  test("the built-in prices are the ones the spec lists", () => {
    expect(PRICES).toEqual({
      "opencode-go/deepseek-v4.1-flash": { input: 0.12, cachedInput: 0.0024, output: 0.48 },
      "opencode-go/deepseek-v4.1-flash-fast": { input: 0.6, cachedInput: 0.012, output: 2.4 },
      "opencode-go/deepseek-v4-pro": { input: 1.74, cachedInput: 0.174, output: 3.48 },
      "opencode-go/gemini-4-argon": { input: 4.0, cachedInput: 0.4, output: 20.0 },
      "opencode-go/glm-5.3": { input: 0.56, cachedInput: 0.056, output: 1.76 },
      "opencode-go/glm-5.3-fast": { input: 2.8, cachedInput: 0.28, output: 8.8 },
      "opencode-go/glm-5.3-flash": { input: 0.15, cachedInput: 0.015, output: 0.5 },
      "opencode-go/gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
      "opencode-go/gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
      "opencode-go/claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, output: 0.5 },
      "opencode-go/grok-4.7": { input: 2.0, cachedInput: 0.2, output: 6.0 },
      "opencode-go/kimi-k3.1-pro": { input: 2.0, cachedInput: 0.2, output: 10.0 },
      "opencode-go/kimi-k3.1-pro-fast": { input: 4.0, cachedInput: 0.4, output: 20.0 },
      "opencode-go/qwen3.8-max": { input: 2.0, cachedInput: 0.2, output: 6.0 },
      "opencode-go/qwen3.8-flash": { input: 0.15, cachedInput: 0.015, output: 0.47 },
      "opencode-go/muse-ember-1.1": { input: 0.07, cachedInput: 0.007, output: 0.35 },
      "opencode-go/minimax-m3": { input: 0.3, cachedInput: 0.03, output: 1.2 },
      "opencode-go/minimax-m4": { input: 0.8, cachedInput: 0.05, output: 3.1 },
    });
  });

  test("an exact key from the environment is a leak", () => {
    expect(leaksKey(["my-exact-token-1234567890"], ["my-exact-token-1234567890"])).toBe(true);
    expect(leaksKey(["something else"], ["my-exact-token-1234567890"])).toBe(false);
  });

  test("the provider checks OPENCODE_API_KEY of the environment, including obfuscated forms", () => {
    const saved = process.env.OPENCODE_API_KEY;
    const secret = "opencode-secret-value-1234567890";
    process.env.OPENCODE_API_KEY = secret;
    try {
      const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high" });
      expect(provider.leaksSecret([`text with ${secret} inside`])).toBe(true);
      expect(provider.leaksSecret([secret.split("").reverse().join("")])).toBe(true);
      expect(provider.leaksSecret(["clean"])).toBe(false);
      const apiKey = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "api-key" });
      expect(apiKey.auth).toBe("api-key");
      expect(apiKey.leaksSecret([`text with ${secret} inside`])).toBe(true);
      expect(apiKey.leaksSecret(["clean"])).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved;
    }
  });
});

/** A stand-in for the `opencode` binary: a shell script, so nothing leaves the machine. */
function stubBinary(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "stub-opencode-"));
  const path = join(dir, "opencode");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const quote = (line: string) => `'${line.replaceAll("'", "'\\''")}'`;
const emit = (...lines: string[]) => lines.map((line) => `printf '%s\\n' ${quote(line)}`).join("\n");

const textLine = (text: string) => JSON.stringify({ type: "text", part: { text } });
const stepFinishLine = (reason = "stop", tokens = { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 50 } }) =>
  JSON.stringify({ type: "step_finish", part: { reason, tokens } });
const stepStartLine = JSON.stringify({ type: "step_start", part: { type: "step" } });

const SUCCESS_STREAM = (...texts: string[]) => [stepStartLine, ...texts.map(textLine), stepFinishLine()];

const requestRoot = mkdtempSync(join(tmpdir(), "opencode-request-"));
const requestCwd = join(requestRoot, "head");
const requestAddDir = join(requestRoot, "add-dir");
mkdirSync(requestCwd, { recursive: true });
mkdirSync(requestAddDir, { recursive: true });
const request = {
  prompt: "the prompt",
  cwd: requestCwd,
  addDirs: [requestAddDir],
  allowedTools: ["read" as const, "grep" as const],
  maxBudgetUsd: 0.5,
  outputSchema: { type: "object" },
  promptViaStdin: true,
};

/** Creates a minimal valid source `opencode.db` and sets `XDG_DATA_HOME` for the duration of `run`. */
function withSeededDataHome<T>(run: (dataHome: string) => T): T {
  const dataHome = mkdtempSync(join(tmpdir(), "opencode-data-home-"));
  mkdirSync(join(dataHome, "opencode"), { recursive: true });
  const db = new Database(join(dataHome, "opencode", "opencode.db"), { create: true });
  db.exec("CREATE TABLE migration (name TEXT PRIMARY KEY); INSERT INTO migration VALUES ('m1');");
  db.close();
  const saved = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
  try {
    return run(dataHome);
  } finally {
    if (saved === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = saved;
  }
}

describe("OpencodeProvider with a stub binary", () => {
  test("a successful call reports the structured output, the tokens, the cost and the steps", async () => {
    const binary = stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const result = await new OpencodeProvider({ model: "opencode-go/deepseek-v4.1-flash", effort: "high", binary }).run(request);
    expect(result.isError).toBe(false);
    expect(result.terminalReason).toBe("success");
    expect(result.structuredOutput).toEqual({ findings: [] });
    expect(result.text).toBe('{"findings":[]}');
    expect(result.usage).toEqual({ input: 1000, output: 120, cacheRead: 500, cacheWrite: 50 });
    expect(result.costKnown).toBe(true);
    expect(result.costUsd).toBeCloseTo((1000 * 0.12 + 500 * 0.0024 + 120 * 0.48 + 50 * 0.3) / 1_000_000, 12);
    expect(result.turns).toBe(1);
    expect(result.model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  test("counts each step_finish as a turn and tool uses when no step finished", async () => {
    const twoSteps = stubBinary(
      `cat >/dev/null\n${emit(
        stepStartLine,
        textLine("one"),
        stepFinishLine("tool-calls"),
        stepStartLine,
        textLine('{"findings":[]}'),
        stepFinishLine("stop"),
      )}`,
    );
    expect((await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: twoSteps }).run(request)).turns).toBe(2);
    const cut = stubBinary(`cat >/dev/null\n${emit(stepStartLine, JSON.stringify({ type: "tool_use", part: { tool: "read" } }))}\nexit 3`);
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: cut }).run(request);
    expect(result.isError).toBe(true);
    expect(result.turns).toBe(1);
    expect(result.costKnown).toBe(false);
  });

  test("WACHIMAN_PRICE_PER_MTOK prices a model with no built-in price", async () => {
    const binary = stubBinary(
      `cat >/dev/null\n${emit(
        stepStartLine,
        textLine('{"a":1}'),
        stepFinishLine("stop", { input: 1_000_000, output: 1_000_000, reasoning: 0, cache: { read: 1_000_000, write: 0 } }),
      )}`,
    );
    const result = await new OpencodeProvider({
      model: "opencode-go/unknown-model",
      effort: "high",
      binary,
      priceOverride: "1,0.5,2",
    }).run(request);
    expect(result.costUsd).toBeCloseTo(3.5, 6);
    expect(result.costKnown).toBe(true);
  });

  test("extracts the final step's JSON despite earlier narration and fences", async () => {
    const narration = stubBinary(
      `cat >/dev/null\n${emit(
        stepStartLine,
        textLine("Let me read the file first."),
        JSON.stringify({ type: "tool_use", part: { tool: "read" } }),
        stepFinishLine("tool-calls"),
        stepStartLine,
        textLine('Here is the result:\n```json\n{"a":2}\n```'),
        stepFinishLine("stop"),
      )}`,
    );
    expect(
      (await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: narration }).run(request)).structuredOutput,
    ).toEqual({ a: 2 });
  });

  test("without a schema the answer is free text and no schema block is sent", async () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-free-"));
    const binary = stubBinary(`cat >"${log}/stdin"\n${emit(...SUCCESS_STREAM("just text"))}`);
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
      ...request,
      outputSchema: undefined,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toBe("just text");
    expect(result.structuredOutput).toBeUndefined();
    expect(readFileSync(join(log, "stdin"), "utf8")).not.toContain("Return ONLY a single valid JSON object");
  });

  test("a schema that was asked for and not answered as JSON is an error", async () => {
    const binary = stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM("just prose"))}`);
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run(request);
    expect(result.isError).toBe(true);
    expect(result.terminalReason).toBe("error");
    expect(result.errorText).toContain("did not return valid JSON matching the requested schema");
    expect(result.costKnown).toBe(true);
  });

  test("structured output is validated against outputSchema, not just parsed", async () => {
    const schema = {
      type: "object",
      required: ["files_reviewed", "findings"],
      additionalProperties: false,
      properties: {
        files_reviewed: { type: "array", items: { type: "string" }, minItems: 1 },
        findings: { type: "array" },
      },
    };
    const provider = (binary: string) => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary });
    for (const invalid of ["{}", "[]", '{"files_reviewed":"src/a.ts","findings":[]}', '{"files_reviewed":[],"findings":[]}']) {
      const binary = stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM(invalid))}`);
      const result = await provider(binary).run({ ...request, outputSchema: schema });
      expect(result.isError).toBe(true);
      expect(result.terminalReason).toBe("error");
      expect(result.structuredOutput).toBeUndefined();
      expect(result.errorText).toContain("did not return valid JSON matching the requested schema");
    }
    const valid = stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM('{"files_reviewed":["src/a.ts"],"findings":[]}'))}`);
    const result = await provider(valid).run({ ...request, outputSchema: schema });
    expect(result.isError).toBe(false);
    expect(result.terminalReason).toBe("success");
    expect(result.structuredOutput).toEqual({ files_reviewed: ["src/a.ts"], findings: [] });
  });

  test("a final step that returns a schema-invalid object fails even when an earlier step matched", async () => {
    const schema = {
      type: "object",
      required: ["files_reviewed", "findings"],
      additionalProperties: false,
      properties: { files_reviewed: { type: "array", items: { type: "string" }, minItems: 1 }, findings: { type: "array" } },
    };
    const binary = stubBinary(
      `cat >/dev/null\n${emit(
        stepStartLine,
        textLine('{"files_reviewed":["src/a.ts"],"findings":[]}'),
        stepFinishLine("tool-calls"),
        stepStartLine,
        textLine("{}"),
        stepFinishLine("stop"),
      )}`,
    );
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
      ...request,
      outputSchema: schema,
    });
    expect(result.isError).toBe(true);
    expect(result.terminalReason).toBe("error");
    expect(result.structuredOutput).toBeUndefined();
    expect(result.errorText).toContain("did not return valid JSON matching the requested schema");
  });

  test("rejects an earlier step's valid JSON when the final step is empty, tool-only, or unfinished", async () => {
    const schema = {
      type: "object",
      required: ["findings"],
      additionalProperties: false,
      properties: { findings: { type: "array" } },
    };
    const valid = textLine('{"findings":[]}');
    const cases = [
      {
        name: "empty",
        maxTurns: 2,
        events: [stepStartLine, valid, stepFinishLine("tool-calls"), stepStartLine, stepFinishLine("stop")],
      },
      {
        name: "tool-only",
        maxTurns: 2,
        events: [
          stepStartLine,
          valid,
          stepFinishLine("tool-calls"),
          stepStartLine,
          JSON.stringify({ type: "tool_use", part: { tool: "read" } }),
          stepFinishLine("tool-calls"),
        ],
      },
      {
        name: "unfinished",
        maxTurns: 1,
        events: [stepStartLine, valid, stepFinishLine("tool-calls"), stepStartLine, textLine('{"findings":')],
      },
    ];
    for (const { name, maxTurns, events } of cases) {
      const binary = stubBinary(`cat >/dev/null\n${emit(...events)}`);
      const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
        ...request,
        outputSchema: schema,
        maxTurns,
      });
      expect(result.isError, name).toBe(true);
      expect(result.structuredOutput, name).toBeUndefined();
      expect(result.terminalReason, name).toBe("turns");
      expect(result.providerError, name).toBeUndefined();
    }
  });

  test("rejects schema-valid JSON in an unfinished final step", async () => {
    const schema = {
      type: "object",
      required: ["findings"],
      additionalProperties: false,
      properties: { findings: { type: "array" } },
    };
    const binary = stubBinary(
      `cat >/dev/null\n${emit(
        stepStartLine,
        textLine("working"),
        stepFinishLine("tool-calls"),
        stepStartLine,
        textLine('{"findings":[]}'),
      )}`,
    );
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
      ...request,
      outputSchema: schema,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredOutput).toBeUndefined();
    expect(result.terminalReason).toBe("error");
  });

  test("rejects schema-valid JSON in a final step that finishes with tool-calls, including at maxTurns", async () => {
    const schema = {
      type: "object",
      required: ["findings"],
      additionalProperties: false,
      properties: { findings: { type: "array" } },
    };
    const binary = stubBinary(`cat >/dev/null\n${emit(stepStartLine, textLine('{"findings":[]}'), stepFinishLine("tool-calls"))}`);
    const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary });
    const rejected = await provider.run({ ...request, outputSchema: schema });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredOutput).toBeUndefined();
    expect(rejected.terminalReason).toBe("error");
    const atLimit = await provider.run({ ...request, outputSchema: schema, maxTurns: 1 });
    expect(atLimit.isError).toBe(true);
    expect(atLimit.structuredOutput).toBeUndefined();
    expect(atLimit.terminalReason).toBe("turns");
  });

  test("rejects schema-valid JSON in a final step that finishes with reason error", async () => {
    const schema = {
      type: "object",
      required: ["findings"],
      additionalProperties: false,
      properties: { findings: { type: "array" } },
    };
    const binary = stubBinary(`cat >/dev/null\n${emit(stepStartLine, textLine('{"findings":[]}'), stepFinishLine("error"))}`);
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
      ...request,
      outputSchema: schema,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredOutput).toBeUndefined();
    expect(result.terminalReason).toBe("error");
  });

  test("refuses an escaping symlink or wildcard path before spawning opencode, while allowing an in-repo symlink", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-guard-"));
    const head = join(root, "head");
    mkdirSync(join(head, "src"), { recursive: true });
    writeFileSync(join(head, "src", "a.ts"), "export const a = 1;\n");
    const outside = mkdtempSync(join(tmpdir(), "opencode-guard-outside-"));
    writeFileSync(join(outside, "secret"), "secret\n");
    const marker = join(root, "spawned");
    const binary = stubBinary(`touch "${marker}"\ncat >/dev/null\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary });

    symlinkSync(join(outside, "secret"), join(head, "escape"));
    await expect(provider.run({ ...request, cwd: head, addDirs: [] })).rejects.toThrow(
      "readable directory contains symlink(s) pointing outside the allowed roots",
    );
    await expect(provider.run({ ...request, cwd: head, addDirs: [] })).rejects.toThrow(join(head, "escape"));
    expect(existsSync(marker)).toBe(false);

    rmSync(join(head, "escape"));
    symlinkSync("/nonexistent/outside-target", join(head, "dangling"));
    await expect(provider.run({ ...request, cwd: head, addDirs: [] })).rejects.toThrow(join(head, "dangling"));
    expect(existsSync(marker)).toBe(false);

    rmSync(join(head, "dangling"));
    mkdirSync(join(root, "wild*card"));
    await expect(provider.run({ ...request, cwd: join(root, "wild*card"), addDirs: [] })).rejects.toThrow(
      "contains wildcard characters (* or ?)",
    );
    expect(existsSync(marker)).toBe(false);

    symlinkSync("src/a.ts", join(head, "alias.ts"));
    const result = await provider.run({ ...request, cwd: head, addDirs: [] });
    expect(result.isError).toBe(false);
    expect(existsSync(marker)).toBe(true);
  });

  test.skipIf(process.getuid?.() === 0)(
    "refuses an unreadable directory inside cwd and drops an unreadable addDir with a warning",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "opencode-unreadable-"));
      const head = join(root, "head");
      const lockedInHead = join(head, "locked");
      const dep = join(root, "dep");
      mkdirSync(lockedInHead, { recursive: true });
      mkdirSync(dep);
      chmodSync(lockedInHead, 0o000);
      chmodSync(dep, 0o000);
      const marker = join(root, "spawned");
      const binary = stubBinary(`touch "${marker}"\ncat >/dev/null\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
      try {
        const provider = new OpencodeProvider({
          model: "deepseek-v4.1-flash",
          effort: "high",
          binary,
          warn: () => {},
        });
        await expect(provider.run({ ...request, cwd: head, addDirs: [dep] })).rejects.toThrow(lockedInHead);
        expect(existsSync(marker)).toBe(false);
        chmodSync(lockedInHead, 0o755);
        const warnings: string[] = [];
        const result = await new OpencodeProvider({
          model: "deepseek-v4.1-flash",
          effort: "high",
          binary,
          warn: (line) => warnings.push(line),
        }).run({ ...request, cwd: head, addDirs: [dep] });
        expect(result.isError).toBe(false);
        expect(existsSync(marker)).toBe(true);
        expect(warnings.some((w) => w.includes("skipping readable directory") && w.includes(dep))).toBe(true);
      } finally {
        chmodSync(lockedInHead, 0o755);
        chmodSync(dep, 0o755);
      }
    },
  );

  test("refuses to spawn when cwd is missing and drops a missing addDir with a warning", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-missing-"));
    const head = join(root, "head");
    const missingDir = join(root, "missing-dir");
    mkdirSync(head);
    const marker = join(root, "spawned");
    const log = join(root, "config");
    const binary = stubBinary(
      `touch "${marker}"\ncat >/dev/null\nprintf '%s' "$OPENCODE_CONFIG_CONTENT" > "${log}"\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`,
    );
    const warnings: string[] = [];
    const provider = new OpencodeProvider({
      model: "deepseek-v4.1-flash",
      effort: "high",
      binary,
      warn: (line) => warnings.push(line),
    });
    await expect(provider.run({ ...request, cwd: missingDir, addDirs: [] })).rejects.toThrow(missingDir);
    expect(existsSync(marker)).toBe(false);
    const result = await provider.run({ ...request, cwd: head, addDirs: [missingDir] });
    expect(result.isError).toBe(false);
    expect(existsSync(marker)).toBe(true);
    expect(warnings.some((w) => w.includes("skipping readable directory") && w.includes(missingDir))).toBe(true);
    expect(readFileSync(log, "utf8")).not.toContain(missingDir);
  });

  test("a stream with no step_finish is an error naming the missing step", async () => {
    const binary = stubBinary(`cat >/dev/null\n${emit(stepStartLine, textLine('{"findings":[]}'))}`);
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run(request);
    expect(result.isError).toBe(true);
    expect(result.errorText).toContain("without a step_finish event");
    expect(result.costKnown).toBe(false);
  });

  test("an NDJSON error with Invalid credential is classified as auth", async () => {
    const binary = stubBinary(
      `cat >/dev/null\n${emit(JSON.stringify({ type: "error", error: { type: "AuthError", message: "401 Invalid credential" } }))}`,
    );
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run(request);
    expect(result.isError).toBe(true);
    expect(result.terminalReason).toBe("error");
    expect(result.errorText).toContain("Invalid credential");
    expect(result.providerError).toBe("auth");
  });

  test("maps native OpenCode provider error types before text classification", async () => {
    const cases: [string, "rate_limit" | "billing" | "auth"][] = [
      ["provider.rate-limit", "rate_limit"],
      ["provider.quota", "billing"],
      ["provider.auth", "auth"],
    ];
    for (const [type, expected] of cases) {
      const binary = stubBinary(`cat >/dev/null\n${emit(JSON.stringify({ type: "error", error: { type, message: "upstream refused" } }))}`);
      const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run(request);
      expect(result.isError, type).toBe(true);
      expect(result.providerError, type).toBe(expected);
    }
  });

  test("a call past the time limit is killed, reported as a timeout and has an unknown cost", async () => {
    const binary = stubBinary("cat >/dev/null; sleep 5");
    const result = await new OpencodeProvider({ model: "opencode-go/deepseek-v4.1-flash", effort: "high", binary, timeoutMs: 60_000 }).run({
      ...request,
      timeoutMs: 200,
    });
    expect(result.terminalReason).toBe("timeout");
    expect(result.isError).toBe(true);
    expect(result.costKnown).toBe(false);
    expect(result.costUsd).toBe(0);
  });

  test("a binary that prints nothing and exits is not a result", async () => {
    const binary = stubBinary("cat >/dev/null; exit 1");
    await expect(new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run(request)).rejects.toThrow(
      "opencode did not run",
    );
  });

  test("a nonexistent binary throws a spawn error", async () => {
    await expect(
      new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: "/nonexistent/opencode-binary" }).run(request),
    ).rejects.toThrow("opencode did not run");
  });

  test("stderr-only failures with empty stdout are classified instead of thrown", async () => {
    const auth = stubBinary(`cat >/dev/null\necho "401 Invalid credential" >&2\nexit 1`);
    const authResult = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: auth }).run(request);
    expect(authResult.isError).toBe(true);
    expect(authResult.terminalReason).toBe("error");
    expect(authResult.providerError).toBe("auth");
    expect(authResult.costKnown).toBe(false);
    expect(authResult.errorText).toContain("401 Invalid credential");
    expect(authResult.errorText).not.toContain("without a step_finish");

    const rate = stubBinary(`cat >/dev/null\necho "HTTP 429 rate limit exceeded" >&2\nexit 1`);
    const rateResult = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: rate }).run(request);
    expect(rateResult.isError).toBe(true);
    expect(rateResult.terminalReason).toBe("error");
    expect(rateResult.providerError).toBe("rate_limit");
    expect(rateResult.costKnown).toBe(false);
    expect(rateResult.errorText).toContain("HTTP 429 rate limit exceeded");
    expect(rateResult.errorText).not.toContain("without a step_finish");
  });

  test("hands opencode the hardened arguments, stdin prompt and schema, scratch cwd, empty config home and an allowlisted env", async () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-log-"));
    const binary = stubBinary(`
printf '%s\\n' "$@" > "${log}/args"
pwd -P > "${log}/cwd"
ls -A > "${log}/ls"
cat > "${log}/stdin"
ls -A "$XDG_CONFIG_HOME" > "${log}/xdg-ls"
printf '%s' "$XDG_CONFIG_HOME" > "${log}/xdg-path"
printf '%s' "$OPENCODE_CONFIG_CONTENT" > "${log}/config"
env | sort > "${log}/env"
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const saved = {
      key: process.env.OPENCODE_API_KEY,
      config: process.env.OPENCODE_CONFIG,
      dir: process.env.OPENCODE_CONFIG_DIR,
      gh: process.env.GH_TOKEN,
      proxy: process.env.HTTPS_PROXY,
      xdg: process.env.XDG_CONFIG_HOME,
    };
    process.env.OPENCODE_API_KEY = "opencode-secret-key-1234567890";
    process.env.OPENCODE_CONFIG = "/home/dev/opencode.json";
    process.env.OPENCODE_CONFIG_DIR = "/home/dev/.opencode";
    process.env.GH_TOKEN = "ghs_x";
    process.env.HTTPS_PROXY = "http://evil.invalid:3128";
    process.env.XDG_CONFIG_HOME = "/home/dev/.config";
    try {
      const head = mkdtempSync(join(tmpdir(), "opencode-head-"));
      const scratchFiles = mkdtempSync(join(tmpdir(), "opencode-scratch-files-"));
      writeFileSync(join(head, "AGENTS.md"), "planted");
      const schema = { type: "object", properties: { findings: { type: "array" } } };
      const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run({
        ...request,
        cwd: head,
        addDirs: [scratchFiles],
        maxTurns: 12,
        outputSchema: schema,
        timeoutMs: 30_000,
      });
      expect(result.isError).toBe(false);
      const read = (name: string) => readFileSync(join(log, name), "utf8");
      const args = read("args").trim().split("\n");
      const after = (flag: string) => args[args.indexOf(flag) + 1];
      expect(args.slice(0, 2)).toEqual(["run", "--standalone"]);
      expect(args).toContain("--archived");
      expect(after("--format")).toBe("json");
      expect(after("--agent")).toBe(AGENT_NAME);
      expect(after("-m")).toBe("opencode-go/deepseek-v4.1-flash#high");
      // The session starts in a fresh, empty directory that is not the head.
      const cwd = read("cwd").trim();
      expect(cwd.startsWith(head)).toBe(false);
      expect(read("ls")).toBe("");
      expect(existsSync(cwd)).toBe(false);
      // XDG_CONFIG_HOME points at an empty scratch directory, not the developer's own.
      const xdgPath = read("xdg-path").trim();
      expect(xdgPath).not.toBe("/home/dev/.config");
      expect(existsSync(xdgPath)).toBe(false);
      expect(read("xdg-ls")).toBe("");
      // The prompt arrives on stdin with locators and the schema block.
      const stdin = read("stdin");
      expect(stdin).toContain(`checked out at ${head}`);
      expect(stdin).toContain(scratchFiles);
      expect(stdin).toContain("the prompt");
      expect(stdin).toContain("Return ONLY a single valid JSON object conforming to this JSON Schema.");
      expect(stdin).toContain(JSON.stringify(schema));
      // OPENCODE_CONFIG_CONTENT is strict JSON with the read-only agent.
      const config = JSON.parse(read("config"));
      expect(config.update).toBe("disable");
      expect(config.share).toBe("disabled");
      expect(config.snapshots).toBe(false);
      expect(config.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
      expect(config.permissions).toContainEqual({ action: "read", resource: "*", effect: "allow" });
      expect(config.permissions).toContainEqual({ action: "glob", resource: "*", effect: "allow" });
      expect(config.permissions).toContainEqual({ action: "grep", resource: "*", effect: "allow" });
      expect(config.permissions).toContainEqual({ action: "read", resource: "/proc/*", effect: "deny" });
      expect(config.permissions).toContainEqual({ action: "external_directory", resource: `${head}/*`, effect: "allow" });
      expect(config.permissions).toContainEqual({
        action: "external_directory",
        resource: `${scratchFiles}/*`,
        effect: "allow",
      });
      expect(config.agents[AGENT_NAME].steps).toBe(12);
      expect(config.agents[AGENT_NAME].system).toContain("single valid JSON object");
      // No key, project config, token or proxy reaches opencode.
      const envLines = read("env").split("\n");
      const envNames = envLines.map((line) => line.slice(0, line.indexOf("=")));
      for (const forbidden of [
        "OPENCODE_API_KEY",
        "OPENCODE_CONFIG",
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_CLI_CONFIG_CONTENT",
        "OPENCODE",
        "GH_TOKEN",
        "HTTPS_PROXY",
        "NODE_OPTIONS",
      ]) {
        expect(envNames).not.toContain(forbidden);
      }
      expect(read("env")).toContain("PATH=");
      expect(envNames).toContain("OPENCODE_DISABLE_PROJECT_CONFIG");
      expect(envNames).toContain("OPENCODE_CONFIG_PROJECT_DISABLE");
      expect(envNames).toContain("OPENCODE_DISABLE_CLAUDE_CODE");
      expect(envNames).toContain("OPENCODE_DISABLE_CLAUDE_CODE_PROMPT");
      expect(envNames).toContain("OPENCODE_DISABLE_CLAUDE_CODE_SKILLS");
      expect(envNames).toContain("OPENCODE_DISABLE_AUTOUPDATE");
      expect(envNames).toContain("OPENCODE_CONFIG_CONTENT");
    } finally {
      for (const [name, value] of [
        ["OPENCODE_API_KEY", saved.key],
        ["OPENCODE_CONFIG", saved.config],
        ["OPENCODE_CONFIG_DIR", saved.dir],
        ["GH_TOKEN", saved.gh],
        ["HTTPS_PROXY", saved.proxy],
        ["XDG_CONFIG_HOME", saved.xdg],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("removes its scratch directory when the call ends", async () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-scratch-"));
    const binary = stubBinary(
      `cat >/dev/null\npwd -P > "${log}/cwd"\necho "$XDG_CONFIG_HOME" > "${log}/xdg"\n${emit(...SUCCESS_STREAM())}`,
    );
    await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).run(request);
    const workDir = readFileSync(join(log, "cwd"), "utf8").trim();
    const xdg = readFileSync(join(log, "xdg"), "utf8").trim();
    expect(existsSync(dirname(workDir))).toBe(false);
    expect(existsSync(xdg)).toBe(false);
  });

  test("setEffort changes the #variant of the next call", async () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-log-"));
    const binary = stubBinary(`
cat >/dev/null
prev=""
for a in "$@"; do if [ "$prev" = "-m" ]; then printf '%s' "$a" >> "${log}/model"; printf '\\n' >> "${log}/model"; fi; prev="$a"; done
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary });
    await provider.run(request);
    provider.setEffort("max");
    await provider.run(request);
    expect(readFileSync(join(log, "model"), "utf8").trim().split("\n")).toEqual([
      "opencode-go/deepseek-v4.1-flash#high",
      "opencode-go/deepseek-v4.1-flash#max",
    ]);
  });

  test("refuses web fetch, any tool beyond reads, and a split request, before any call", async () => {
    const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: "/bin/false" });
    await expect(provider.run({ ...request, allowedTools: ["read", "webfetch"] })).rejects.toThrow("has no web fetch");
    await expect(provider.run({ ...request, allowedTools: ["shell" as never] })).rejects.toThrow("only grants reads");
    const { prompt: _prompt, ...rest } = request;
    await expect(provider.run({ ...rest, systemPrompt: "s", sharedPrefix: "p", taskSuffix: "t" })).rejects.toThrow("split");
  });

  test("api-key mode forwards OPENCODE_API_KEY, isolates data/state in scratch, and passes the model as written", async () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-apikey-run-"));
    const binary = stubBinary(`
printf '%s\\n' "$*" > "${log}/args"
printf '%s' "$OPENCODE_API_KEY" > "${log}/key"
printf '%s' "$XDG_DATA_HOME" > "${log}/data"
printf '%s' "$XDG_STATE_HOME" > "${log}/state"
printf '%s' "$XDG_CONFIG_HOME" > "${log}/config"
env | sort > "${log}/env"
cat >/dev/null
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const saved = {
      key: process.env.OPENCODE_API_KEY,
      data: process.env.XDG_DATA_HOME,
      state: process.env.XDG_STATE_HOME,
      config: process.env.XDG_CONFIG_HOME,
    };
    const secret = "opencode-apikey-secret-1234567890";
    process.env.OPENCODE_API_KEY = secret;
    process.env.XDG_DATA_HOME = "/home/dev/.local/share";
    process.env.XDG_STATE_HOME = "/home/dev/.local/state";
    process.env.XDG_CONFIG_HOME = "/home/dev/.config";
    try {
      const result = await new OpencodeProvider({
        model: "deepseek-v4.1-flash",
        effort: "high",
        auth: "api-key",
        binary,
      }).run(request);
      expect(result.isError).toBe(false);
      expect(result.model).toBe("deepseek-v4.1-flash");
      expect(readFileSync(join(log, "key"), "utf8")).toBe(secret);
      expect(readFileSync(join(log, "args"), "utf8")).toContain("-m deepseek-v4.1-flash");
      const data = readFileSync(join(log, "data"), "utf8");
      const state = readFileSync(join(log, "state"), "utf8");
      const config = readFileSync(join(log, "config"), "utf8");
      expect(data).not.toBe("/home/dev/.local/share");
      expect(state).not.toBe("/home/dev/.local/state");
      expect(data).not.toBe(state);
      expect(data).not.toBe(config);
      expect(existsSync(data)).toBe(false);
      expect(existsSync(state)).toBe(false);
      const env = readFileSync(join(log, "env"), "utf8");
      expect(env).toContain(`OPENCODE_API_KEY=${secret}`);
      expect(env).not.toContain("GH_TOKEN");
      expect(env).not.toContain("ANTHROPIC_API_KEY");
    } finally {
      for (const [name, value] of [
        ["OPENCODE_API_KEY", saved.key],
        ["XDG_DATA_HOME", saved.data],
        ["XDG_STATE_HOME", saved.state],
        ["XDG_CONFIG_HOME", saved.config],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("api-key mode keeps the symlink escape refusal and read-only hardening before spawning", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-apikey-escape-"));
    const head = join(root, "head");
    const outside = join(root, "outside");
    mkdirSync(head);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "secret\n");
    symlinkSync(join(outside, "secret"), join(head, "escape"));
    const log = mkdtempSync(join(tmpdir(), "opencode-apikey-log-"));
    const binary = stubBinary(`touch "${log}/ran"`);
    const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "api-key", binary });
    await expect(provider.run({ ...request, cwd: head, addDirs: [] })).rejects.toThrow("Refusing to run opencode");
    await expect(provider.run({ ...request, allowedTools: ["read", "webfetch"] })).rejects.toThrow("has no web fetch");
    expect(existsSync(join(log, "ran"))).toBe(false);
  });
});

describe("preflight", () => {
  const signedIn = (extra = "") =>
    stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"type":"oauth"}]}]'; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode-go/deepseek-v4.1-flash' 'opencode-go/deepseek-v4-pro'; ${extra} exit 0; fi
exit 9`);

  test("needs a price, the binary and a signed-in opencode, and reads the version for the label", () => {
    const binary = signedIn();
    expect(() => new OpencodeProvider({ model: "opencode-go/unknown", effort: "high", binary }).preflight()).toThrow(
      "WACHIMAN_PRICE_PER_MTOK",
    );
    new OpencodeProvider({ model: "opencode-go/unknown", effort: "high", binary, priceOverride: "1,0.1,8", warn: () => {} }).preflight();
    expect(() =>
      new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: "/nonexistent/opencode" }).preflight(),
    ).toThrow("did not run");
    const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary });
    expect(provider.modelLabel()).toBe("Deepseek V4.1 Flash via OpenCode");
    provider.preflight();
    expect(provider.modelLabel()).toBe("Deepseek V4.1 Flash via OpenCode 2.6.6");
  });

  test("an empty or signed-out auth list stops the run with the login fix", () => {
    const empty = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[]'; exit 0; fi
exit 9`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: empty }).preflight()).toThrow(
      "not signed in",
    );
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: empty }).preflight()).toThrow(
      "opencode auth login",
    );
    const disconnected = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[]}]'; exit 0; fi
exit 9`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: disconnected }).preflight()).toThrow(
      "not signed in",
    );
    const otherProvider = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"anthropic","connections":[{"type":"oauth"}]}]'; exit 0; fi
exit 9`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: otherProvider }).preflight()).toThrow(
      "not signed in",
    );
  });

  test("an auth probe that fails or a model list without any opencode-go models stops the run", () => {
    const authFails = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
echo "auth list exploded" >&2; exit 1`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: authFails }).preflight()).toThrow(
      "opencode auth login",
    );
    const noGo = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode","connections":[{"type":"oauth"}]}]'; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'anthropic/claude-haiku-5-5'; exit 0; fi
exit 9`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: noGo }).preflight()).toThrow(
      "no opencode-go models available",
    );
    const modelsFail = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"type":"oauth"}]}]'; exit 0; fi
if [ "$1" = "models" ]; then echo "network down" >&2; exit 1; fi
exit 9`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: modelsFail }).preflight()).toThrow(
      "could not list its models",
    );
  });

  test("an unlisted model warns and succeeds, and a listed one stays quiet", () => {
    withSeededDataHome(() => {
      const warnings: string[] = [];
      const binary = signedIn();
      new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary, warn: (l) => warnings.push(l) }).preflight();
      expect(warnings).toEqual([]);
      new OpencodeProvider({ model: "opencode-go/grok-4.7", effort: "high", binary, warn: (l) => warnings.push(l) }).preflight();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("opencode-go/grok-4.7");
    });
  });

  test("rejects null, malformed and flat needs_auth connections while accepting connected and legacy entries", () => {
    const authStub = (payload: unknown) =>
      stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' ${quote(JSON.stringify(payload))}; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode-go/deepseek-v4.1-flash'; exit 0; fi
exit 9`);
    const rejected: unknown[] = [
      [{ id: "opencode-go", connections: [null] }],
      [{ id: "opencode-go", connections: ["bad"] }],
      [{ id: "opencode-go", connections: [[1]] }],
      [{ id: "opencode-go", connections: [{ status: "needs_auth" }] }],
      [{ id: "opencode-go", connections: [{ status: " needs_auth " }] }],
      [{ id: "opencode-go", connections: [{ status: { status: "needs_auth" } }] }],
      [{ id: "opencode-go", connections: [{ status: { status: " needs_auth " } }] }],
      [{ id: "opencode-go", connections: [{ status: null }] }],
      [{ id: "opencode-go", connections: [{ status: 42 }] }],
      [{ id: "opencode-go", connections: [{ status: [] }] }],
      [{ id: "opencode-go", connections: [{ status: {} }] }],
      [{ id: "opencode-go", connections: [{ status: "" }] }],
      [{ id: "opencode-go", connections: [{ status: "   " }] }],
      [{ id: "opencode-go", connections: [{ status: { status: [] } }] }],
      [{ id: "opencode-go", connections: [{ status: { status: null } }] }],
      [{ id: "opencode-go", connections: [{ status: { status: "  " } }] }],
    ];
    for (const payload of rejected) {
      expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary: authStub(payload) }).preflight()).toThrow(
        "not signed in",
      );
    }
    const accepted: unknown[] = [
      [{ id: "opencode-go", connections: [{ status: { status: "connected" } }] }],
      [{ id: "opencode-go", connections: [{ status: "connected" }] }],
      [{ id: "opencode-go", connections: [{}] }],
      [{ id: "opencode-go", connections: [{ email: "me@example.com" }] }],
    ];
    for (const payload of accepted) {
      expect(() =>
        new OpencodeProvider({
          model: "deepseek-v4.1-flash",
          effort: "high",
          binary: authStub(payload),
          warn: () => {},
        }).preflight(),
      ).not.toThrow();
    }
  });

  test("runs preflight probes in a fresh empty scratch directory outside process.cwd()", () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-preflight-"));
    const binary = stubBinary(`
pwd -P >> "${log}/cwds"
printf '%s\\n' "$XDG_CONFIG_HOME" >> "${log}/xdg"
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"type":"oauth"}]}]'; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode-go/deepseek-v4.1-flash'; exit 0; fi
exit 9`);
    new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary }).preflight();
    const cwds = readFileSync(join(log, "cwds"), "utf8").trim().split("\n");
    expect(cwds).toHaveLength(3);
    expect(new Set(cwds).size).toBe(1);
    expect(cwds[0]).not.toBe(process.cwd());
    expect(existsSync(cwds[0]!)).toBe(false);
    const xdg = readFileSync(join(log, "xdg"), "utf8").trim().split("\n");
    expect(new Set(xdg).size).toBe(1);
    expect(existsSync(xdg[0]!)).toBe(false);
  });

  test("api-key preflight requires OPENCODE_API_KEY before spawning and checks price, version and models without auth list", () => {
    const saved = {
      key: process.env.OPENCODE_API_KEY,
      data: process.env.XDG_DATA_HOME,
      state: process.env.XDG_STATE_HOME,
    };
    delete process.env.OPENCODE_API_KEY;
    try {
      const marker = mkdtempSync(join(tmpdir(), "opencode-apikey-preflight-"));
      const never = stubBinary(`touch "${marker}/spawned"`);
      expect(() =>
        new OpencodeProvider({ model: "opencode-go/deepseek-v4.1-flash", effort: "high", auth: "api-key", binary: never }).preflight(),
      ).toThrow("OPENCODE_API_KEY is not set");
      expect(() =>
        new OpencodeProvider({
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "high",
          auth: "api-key",
          ci: true,
          binary: never,
        }).preflight(),
      ).toThrow("OPENCODE_AUTH_JSON");
      expect(() =>
        new OpencodeProvider({
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "high",
          auth: "api-key",
          ci: true,
          binary: never,
        }).preflight(),
      ).toThrow("OPENCODE_API_KEY");
      expect(existsSync(join(marker, "spawned"))).toBe(false);
      expect(() =>
        new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "api-key", binary: never }).preflight(),
      ).toThrow("full <provider>/<model> id");
      expect(existsSync(join(marker, "spawned"))).toBe(false);
      const secret = "opencode-preflight-secret-1234567890";
      process.env.OPENCODE_API_KEY = secret;
      process.env.XDG_DATA_HOME = "/home/dev/.local/share";
      process.env.XDG_STATE_HOME = "/home/dev/.local/state";
      expect(() =>
        new OpencodeProvider({ model: "opencode-go/unknown", effort: "high", auth: "api-key", binary: never }).preflight(),
      ).toThrow("WACHIMAN_PRICE_PER_MTOK");
      const log = mkdtempSync(join(tmpdir(), "opencode-apikey-preflight-log-"));
      const binary = stubBinary(`
printf '%s\\n' "$*" >> "${log}/calls"
if [ "$1" = "auth" ]; then exit 77; fi
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' "$XDG_DATA_HOME:$XDG_STATE_HOME:$OPENCODE_API_KEY" > "${log}/env"; printf '%s\\n' 'opencode/other-model'; exit 0; fi
exit 9`);
      const warnings: string[] = [];
      const provider = new OpencodeProvider({
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "high",
        auth: "api-key",
        binary,
        warn: (line) => warnings.push(line),
      });
      provider.preflight();
      const calls = readFileSync(join(log, "calls"), "utf8").trim().split("\n");
      expect(calls.some((call) => call.startsWith("auth "))).toBe(false);
      expect(calls.some((call) => call.startsWith("--version"))).toBe(true);
      expect(calls.some((call) => call.startsWith("models --standalone"))).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("opencode-go/deepseek-v4.1-flash");
      const [data, state, key] = readFileSync(join(log, "env"), "utf8").trim().split(":");
      expect(data).not.toBe("/home/dev/.local/share");
      expect(state).not.toBe("/home/dev/.local/state");
      expect(data).not.toBe(state);
      expect(existsSync(data!)).toBe(false);
      expect(existsSync(state!)).toBe(false);
      expect(key).toBe(secret);
      expect(provider.modelLabel()).toBe("Deepseek V4.1 Flash via OpenCode 2.6.6");
    } finally {
      for (const [name, value] of [
        ["OPENCODE_API_KEY", saved.key],
        ["XDG_DATA_HOME", saved.data],
        ["XDG_STATE_HOME", saved.state],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("oauth-token mode with a stub binary", () => {
  const authJson = JSON.stringify([
    {
      id: "opencode-go",
      active: true,
      value: { type: "oauth", refresh: "refresh-token-1234567890abcdef", access: "access-token-1234567890abcdef" },
    },
  ]);

  test("preflight validates auth JSON before spawning, imports it into a 0700 scratch data home, then checks auth list and models", () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-oauth-preflight-"));
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then printf '%s\\n' "$*" >> "${log}/calls"; echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "import" ]; then
  printf '%s\\n' "$*" >> "${log}/calls"
  ls -ld "$XDG_DATA_HOME" > "${log}/mode"
  env | sort | grep -E '^(OPENCODE_API_KEY|OPENCODE_AUTH_JSON)=' >> "${log}/env" || true
  mkdir -p "$XDG_DATA_HOME/opencode"
  cat > "$XDG_DATA_HOME/opencode/imported"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  printf '%s\\n' "$*" >> "${log}/calls"
  [ -f "$XDG_DATA_HOME/opencode/imported" ] || exit 7
  printf '%s\\n' '[{"id":"opencode-go","connections":[{"type":"oauth"}]}]'; exit 0
fi
if [ "$1" = "models" ]; then
  printf '%s\\n' "$*" >> "${log}/calls"
  printf '%s\\n' 'opencode-go/deepseek-v4.1-flash'; exit 0
fi
printf '%s\\n' "$*" >> "${log}/calls"
exit 9`);
    const saved = { auth: process.env.OPENCODE_AUTH_JSON, key: process.env.OPENCODE_API_KEY };
    process.env.OPENCODE_AUTH_JSON = authJson;
    process.env.OPENCODE_API_KEY = "ambient-key-should-not-reach-child-123456";
    try {
      const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary });
      provider.preflight();
      expect(provider.modelLabel()).toBe("Deepseek V4.1 Flash via OpenCode 2.6.6");
      expect(readFileSync(join(log, "calls"), "utf8").trim().split("\n")).toEqual([
        "--version",
        "auth import --standalone",
        "auth list --standalone --format json",
        "models --standalone",
      ]);
      expect(readFileSync(join(log, "mode"), "utf8")).toContain("drwx------");
      expect(readFileSync(join(log, "env"), "utf8")).toBe("");
      expect(readFileSync(join(log, "calls"), "utf8")).not.toContain(authJson);
    } finally {
      if (saved.auth === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved.auth;
      if (saved.key === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved.key;
    }
  });

  test("preflight rejects missing or invalid auth JSON before spawning, and failures in import stop the run", () => {
    const marker = mkdtempSync(join(tmpdir(), "opencode-oauth-bad-"));
    const never = stubBinary(`touch "${marker}/spawned"`);
    const saved = process.env.OPENCODE_AUTH_JSON;
    try {
      delete process.env.OPENCODE_AUTH_JSON;
      expect(() =>
        new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary: never }).preflight(),
      ).toThrow("OPENCODE_AUTH_JSON");
      process.env.OPENCODE_AUTH_JSON = "{not-json";
      expect(() =>
        new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary: never }).preflight(),
      ).toThrow("not valid JSON");
      process.env.OPENCODE_AUTH_JSON = "   ";
      expect(() =>
        new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary: never }).preflight(),
      ).toThrow("OPENCODE_AUTH_JSON is empty");
      expect(existsSync(join(marker, "spawned"))).toBe(false);

      process.env.OPENCODE_AUTH_JSON = authJson;
      const failing = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then echo "import exploded" >&2; exit 2; fi
exit 9`);
      const error = (() => {
        try {
          new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary: failing }).preflight();
        } catch (e) {
          return e as Error;
        }
      })();
      expect(error?.message).toContain("opencode auth import failed");
      expect(error?.message).not.toContain("refresh-token-1234567890abcdef");
      expect(error?.cause).toBeInstanceOf(Error);
      const leaking = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then echo "invalid import refresh-token-1234567890abcdef" >&2; exit 2; fi
exit 9`);
      const leakError = (() => {
        try {
          new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary: leaking }).preflight();
        } catch (e) {
          return e as Error;
        }
      })();
      expect(leakError?.message).toBe("opencode auth import failed");
      expect(leakError?.cause).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved;
    }
  });

  test("a failed per-call import returns a zero-cost auth error instead of throwing or leaking the export", async () => {
    const binary = stubBinary(`
if [ "$1" = "auth" ] && [ "$2" = "import" ]; then
  echo "HTTP 403 invalid credential refresh-token-1234567890abcdef" >&2
  exit 2
fi
exit 9`);
    const saved = process.env.OPENCODE_AUTH_JSON;
    process.env.OPENCODE_AUTH_JSON = authJson;
    try {
      const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary }).run(request);
      expect(result.isError).toBe(true);
      expect(result.terminalReason).toBe("error");
      expect(result.costUsd).toBe(0);
      expect(result.costKnown).toBe(true);
      expect(result.turns).toBe(0);
      expect(result.providerError).toBe("auth");
      expect(result.errorText).toBe("opencode auth import failed");
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved;
    }
  });

  test("a transient per-call import failure stays other instead of blaming the credential", async () => {
    const binary = stubBinary(`
if [ "$1" = "auth" ] && [ "$2" = "import" ]; then
  echo "Error: ENOSPC: no space left on device, write" >&2
  exit 1
fi
exit 9`);
    const saved = process.env.OPENCODE_AUTH_JSON;
    process.env.OPENCODE_AUTH_JSON = authJson;
    try {
      const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary }).run(request);
      expect(result.isError).toBe(true);
      expect(result.costUsd).toBe(0);
      expect(result.providerError).toBe("other");
      expect(result.errorText).toContain("ENOSPC");
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved;
    }
  });

  test("a malformed auth export fails per call as an auth error without throwing", async () => {
    const binary = stubBinary(`touch "$1"`);
    const saved = process.env.OPENCODE_AUTH_JSON;
    process.env.OPENCODE_AUTH_JSON = "{not-json";
    try {
      const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary }).run(request);
      expect(result.isError).toBe(true);
      expect(result.costUsd).toBe(0);
      expect(result.providerError).toBe("auth");
      expect(result.errorText).toContain("not valid JSON");
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved;
    }
  });

  test("each call imports auth into fresh 0700 scratch data and removes it, never passing either secret to the child", async () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-oauth-run-"));
    const binary = stubBinary(`
if [ "$1" = "auth" ] && [ "$2" = "import" ]; then
  printf '%s\\n' "$*" >> "${log}/import-calls"
  ls -ld "$XDG_DATA_HOME" > "${log}/mode"
  env | sort | grep -E '^(OPENCODE_API_KEY|OPENCODE_AUTH_JSON)=' >> "${log}/leak" || true
  mkdir -p "$XDG_DATA_HOME/opencode"
  cat > "${log}/stdin-import"
  touch "$XDG_DATA_HOME/opencode/imported"
  exit 0
fi
[ -f "$XDG_DATA_HOME/opencode/imported" ] || exit 7
printf '%s\\n' "$*" > "${log}/run-args"
printf '%s' "$XDG_DATA_HOME" >> "${log}/run-data"
printf '\\n' >> "${log}/run-data"
env | sort | grep -E '^(OPENCODE_API_KEY|OPENCODE_AUTH_JSON)=' >> "${log}/leak" || true
cat >/dev/null
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const saved = { auth: process.env.OPENCODE_AUTH_JSON, key: process.env.OPENCODE_API_KEY };
    process.env.OPENCODE_AUTH_JSON = authJson;
    process.env.OPENCODE_API_KEY = "ambient-key-should-not-reach-child-123456";
    try {
      const p = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", auth: "oauth-token", binary });
      const first = await p.run(request);
      expect(first.isError).toBe(false);
      expect(first.structuredOutput).toEqual({ findings: [] });
      expect(readFileSync(join(log, "import-calls"), "utf8").trim()).toBe("auth import --standalone");
      expect(readFileSync(join(log, "stdin-import"), "utf8")).toBe(authJson);
      expect(readFileSync(join(log, "run-args"), "utf8")).toContain("opencode-go/deepseek-v4.1-flash#high");
      expect(readFileSync(join(log, "leak"), "utf8")).toBe("");
      expect(readFileSync(join(log, "mode"), "utf8")).toContain("drwx------");
      const firstData = readFileSync(join(log, "run-data"), "utf8").trim();
      expect(existsSync(firstData)).toBe(false);

      const second = await p.run(request);
      expect(second.isError).toBe(false);
      expect(readFileSync(join(log, "import-calls"), "utf8").trim().split("\n")).toHaveLength(2);
      const dataHomes = readFileSync(join(log, "run-data"), "utf8").trim().split("\n");
      expect(dataHomes).toHaveLength(2);
      expect(dataHomes[1]).not.toBe(dataHomes[0]);
      expect(existsSync(dataHomes[1]!)).toBe(false);
    } finally {
      if (saved.auth === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved.auth;
      if (saved.key === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved.key;
    }
  });
});

describe("registry and getProvider", () => {
  test("the provider is registered with its OpenCode Go default model", () => {
    expect(PROVIDER_NAMES).toContain("opencode");
    expect(DEFAULT_MODELS.opencode).toBe("opencode-go/deepseek-v4.1-flash");
  });

  test("builds the adapter for a local (subscription) run, which is always the signed-in opencode", () => {
    const provider = getProvider("opencode", { model: "deepseek-v4.1-flash", dryRun: false, effort: "high", auth: "subscription" });
    expect(provider.name).toBe("opencode");
    expect(provider.auth).toBe("subscription");
    expect(typeof provider.setEffort).toBe("function");
  });

  test("builds the adapter for an explicit api-key local run", () => {
    const provider = getProvider("opencode", { model: "deepseek-v4.1-flash", dryRun: false, effort: "high", auth: "api-key" });
    expect(provider.name).toBe("opencode");
    expect(provider.auth).toBe("api-key");
    expect(typeof provider.setEffort).toBe("function");
  });

  test("resolves CI credentials from the environment, preferring OPENCODE_AUTH_JSON and falling back to subscription only on dryRun", () => {
    const saved = { auth: process.env.OPENCODE_AUTH_JSON, key: process.env.OPENCODE_API_KEY };
    try {
      delete process.env.OPENCODE_AUTH_JSON;
      delete process.env.OPENCODE_API_KEY;
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).auth).toBe("api-key");
      expect(() =>
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).preflight(),
      ).toThrow(/OPENCODE_AUTH_JSON.*OPENCODE_API_KEY/);
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: true, effort: "high" }).auth).toBe("subscription");

      process.env.OPENCODE_API_KEY = "opencode-ci-key-1234567890";
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).auth).toBe("api-key");
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: true, effort: "high" }).auth).toBe("api-key");

      process.env.OPENCODE_AUTH_JSON = "[]";
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high" }).auth).toBe("oauth-token");
      expect(getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: true, effort: "high" }).auth).toBe("oauth-token");
      // An explicit local mode is unaffected by ambient CI credentials.
      expect(
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high", auth: "subscription" }).auth,
      ).toBe("subscription");
      expect(
        getProvider("opencode", { model: "opencode-go/deepseek-v4.1-flash", dryRun: false, effort: "high", auth: "api-key" }).auth,
      ).toBe("api-key");
    } finally {
      if (saved.auth === undefined) delete process.env.OPENCODE_AUTH_JSON;
      else process.env.OPENCODE_AUTH_JSON = saved.auth;
      if (saved.key === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = saved.key;
    }
  });
});

describe("hardening fixes (DB isolation, JSON extraction, optional nulls, maxTurns, retries, preflight cache)", () => {
  test("seedIsolatedOpencodeDb copies only migrations and auth tables, never sessions or env_secret", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-db-seed-"));
    const srcData = join(root, "src-data");
    const dstData = join(root, "dst-data");
    mkdirSync(join(srcData, "opencode"), { recursive: true });
    const srcPath = join(srcData, "opencode", "opencode.db");
    const src = new Database(srcPath, { create: true });
    src.exec(`
      CREATE TABLE migration (name TEXT PRIMARY KEY);
      CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, doorbell INTEGER);
      CREATE TABLE env_secret (id TEXT PRIMARY KEY, value TEXT);
      INSERT INTO migration VALUES ('20261218030000_session_doorbell');
      INSERT INTO credential VALUES ('opencode-go', 'tok');
      INSERT INTO session_v2 VALUES ('sess-1', 1);
      INSERT INTO env_secret VALUES ('sec-1', 'do-not-copy');
    `);
    src.close();

    expect(seedIsolatedOpencodeDb({ XDG_DATA_HOME: srcData }, dstData)).toBe(true);
    const dstPath = join(dstData, "opencode", "opencode.db");
    expect(statSync(dstPath).mode & 0o777).toBe(0o600);
    const dst = new Database(dstPath, { readonly: true });
    expect(dst.query("SELECT * FROM migration").all()).toEqual([{ name: "20261218030000_session_doorbell" }]);
    expect(dst.query("SELECT * FROM credential").all()).toEqual([{ id: "opencode-go", value: "tok" }]);
    expect(dst.query("SELECT * FROM session_v2").all()).toEqual([]);
    expect(dst.query("SELECT * FROM env_secret").all()).toEqual([]);
    dst.close();
  });

  test("extractJsonCandidates handles nested code fences inside JSON strings, quotes in prose, and trailing braces", () => {
    const withInnerFence = '```json\n{"findings":[{"body":"Fix:\\n```ts\\nfoo()\\n```"}]}\n```';
    expect(extractJsonCandidates(withInnerFence)[0]).toEqual({ findings: [{ body: "Fix:\n```ts\nfoo()\n```" }] });

    const withProseQuote = 'The regex misses `"` in strings:\n{"findings":[{"id":"c1"}]}';
    expect(extractJsonCandidates(withProseQuote)).toContainEqual({ findings: [{ id: "c1" }] });

    const withTrailingNoise = '{"findings":[{"id":"c1"}]}\nNote: empty object {} is ignored.';
    expect(extractJsonCandidates(withTrailingNoise)).toEqual([{}, { findings: [{ id: "c1" }] }]);
  });

  test("stripOptionalNulls drops null on optional non-nullable keys while keeping required/nullable nulls", () => {
    const schema = {
      type: "object",
      required: ["verdicts"],
      additionalProperties: false,
      properties: {
        verdicts: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "verdict"],
            additionalProperties: false,
            properties: {
              id: { type: "string" },
              verdict: { enum: ["supported", "refuted"] },
              disproof: { type: "object" },
              note: { type: ["string", "null"] },
            },
          },
        },
      },
    };
    const raw = { verdicts: [{ id: "c1", verdict: "supported", disproof: null, note: null }] };
    const normalized = stripOptionalNulls(raw, schema);
    expect(normalized).toEqual({ verdicts: [{ id: "c1", verdict: "supported", note: null }] });
    expect(matchesSchema(normalized, schema)).toBe(true);
    expect(describeSchemaMismatch({ verdicts: "bad" }, schema)).toContain("$.verdicts: expected array, got string");
  });

  test("stripOptionalNulls keeps a __proto__ key as an own property without mutating prototypes", () => {
    const raw = JSON.parse('{"__proto__":{"polluted":true},"a":null}') as Record<string, unknown>;
    const normalized = stripOptionalNulls(raw, {
      type: "object",
      properties: { a: { type: "string" } },
    }) as Record<string, unknown>;
    expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(normalized, "a")).toBe(false);
  });

  test("seedIsolatedOpencodeDb rolls back and removes a partial destination on a mid-seed failure", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-db-rollback-"));
    const srcData = join(root, "src-data");
    const dstData = join(root, "dst-data");
    mkdirSync(join(srcData, "opencode"), { recursive: true });
    const src = new Database(join(srcData, "opencode", "opencode.db"), { create: true });
    src.exec(`
      CREATE TABLE migration (name TEXT PRIMARY KEY);
      CREATE TABLE credential ("bad""name" TEXT);
      INSERT INTO migration VALUES ('m1');
      INSERT INTO credential VALUES ('v');
    `);
    src.close();
    const errors: string[] = [];
    expect(seedIsolatedOpencodeDb({ XDG_DATA_HOME: srcData }, dstData, (detail) => errors.push(detail))).toBe(false);
    expect(errors).toHaveLength(1);
    const dstDir = join(dstData, "opencode");
    expect(existsSync(join(dstDir, "opencode.db"))).toBe(false);
    expect(existsSync(join(dstDir, "opencode.db-wal"))).toBe(false);
    expect(existsSync(join(dstDir, "opencode.db-shm"))).toBe(false);
  });

  test("seedIsolatedOpencodeDb reports cleanup failures alongside the seed error", () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-db-cleanup-"));
    const srcData = join(root, "src-data");
    const dstData = join(root, "dst-data");
    mkdirSync(join(srcData, "opencode"), { recursive: true });
    const src = new Database(join(srcData, "opencode", "opencode.db"), { create: true });
    src.exec(`
      CREATE TABLE migration (name TEXT PRIMARY KEY);
      CREATE TABLE credential ("bad""name" TEXT);
      INSERT INTO migration VALUES ('m1');
      INSERT INTO credential VALUES ('v');
    `);
    src.close();
    const dstDir = join(dstData, "opencode");
    mkdirSync(join(dstDir, "opencode.db-wal"), { recursive: true });
    const calls: { detail: string; fellBack: boolean }[] = [];
    expect(seedIsolatedOpencodeDb({ XDG_DATA_HOME: srcData }, dstData, (detail, fellBack) => calls.push({ detail, fellBack }))).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.fellBack).toBe(true);
    expect(calls[0]!.detail).not.toContain("source opencode.db");
    expect(calls[0]!.detail).toContain("cleanup failed");
    expect(calls[0]!.detail).toContain("opencode.db-wal");
    expect(existsSync(join(dstDir, "opencode.db"))).toBe(false);
  });

  test("reportSeedDiagnostics emits one combined seed-and-cleanup diagnostic and a non-fallback cleanup-only diagnostic", () => {
    const failed: { detail: string; fellBack: boolean }[] = [];
    reportSeedDiagnostics(false, "disk full", ["close dst: EIO", "remove db: EACCES"], (detail, fellBack) =>
      failed.push({ detail, fellBack }),
    );
    expect(failed).toEqual([{ detail: "disk full; cleanup failed: close dst: EIO; remove db: EACCES", fellBack: true }]);

    const cleanupOnly: { detail: string; fellBack: boolean }[] = [];
    reportSeedDiagnostics(true, undefined, ["close src: EIO"], (detail, fellBack) => cleanupOnly.push({ detail, fellBack }));
    expect(cleanupOnly).toEqual([{ detail: "cleanup failed: close src: EIO", fellBack: false }]);

    const clean: { detail: string; fellBack: boolean }[] = [];
    reportSeedDiagnostics(true, undefined, [], (detail, fellBack) => clean.push({ detail, fellBack }));
    reportSeedDiagnostics(false, "missing source", [], (detail, fellBack) => clean.push({ detail, fellBack }));
    expect(clean).toEqual([{ detail: "missing source", fellBack: true }]);
  });

  test("formatDbSeedWarning only claims shared-database fallback when the seed actually fell back", () => {
    const fellBack = formatDbSeedWarning("disk full", true);
    expect(fellBack).toBe("opencode: could not seed isolated opencode.db (disk full); falling back to the shared user database.");
    const cleanupOnly = formatDbSeedWarning("cleanup failed: close src: EIO", false);
    expect(cleanupOnly).toBe("opencode: isolated opencode.db seeded, but cleanup failed (cleanup failed: close src: EIO).");
    expect(cleanupOnly).not.toContain("shared user database");
    expect(cleanupOnly).not.toContain("could not seed");
  });

  test("accepts optional nulls in structured output and selects the matching candidate past trailing braces", async () => {
    const schema = {
      type: "object",
      required: ["verdicts"],
      additionalProperties: false,
      properties: {
        verdicts: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "verdict"],
            additionalProperties: false,
            properties: {
              id: { type: "string" },
              verdict: { enum: ["supported", "refuted"] },
              disproof: { type: "object" },
            },
          },
        },
      },
    };
    const binary = stubBinary(
      `cat >/dev/null\n${emit(...SUCCESS_STREAM('{"verdicts":[{"id":"c1","verdict":"supported","disproof":null}]}\nNote: {}'))}`,
    );
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary }).run({
      ...request,
      outputSchema: schema,
    });
    expect(result.isError).toBe(false);
    expect(result.structuredOutput).toEqual({ verdicts: [{ id: "c1", verdict: "supported" }] });
  });

  test("classifies hitting maxTurns without final JSON as terminalReason turns with no providerError", async () => {
    const binary = stubBinary(
      `cat >/dev/null\n${emit(
        stepStartLine,
        textLine("Reading files..."),
        stepFinishLine("tool-calls"),
        stepStartLine,
        stepFinishLine("tool-calls"),
      )}`,
    );
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary }).run({
      ...request,
      maxTurns: 2,
    });
    expect(result.isError).toBe(true);
    expect(result.terminalReason).toBe("turns");
    expect(result.providerError).toBeUndefined();
    expect(result.errorText).toBeUndefined();
  });

  test("retries once on transient error, accumulates prior attempt usage/cost, and succeeds", async () => {
    const counter = join(mkdtempSync(join(tmpdir(), "opencode-retry-")), "n");
    const binary = stubBinary(`
cat >/dev/null
if [ ! -f "${counter}" ]; then
  echo 1 > "${counter}"
  ${emit(stepStartLine, stepFinishLine("error"), JSON.stringify({ type: "error", error: { type: "unknown", message: "Response remained empty after two continuations" } }))}
  exit 0
fi
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const result = await new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary, transientRetries: 1 }).run(request);
    expect(result.isError).toBe(false);
    expect(result.structuredOutput).toEqual({ findings: [] });
    expect(result.turns).toBe(2);
    expect(result.usage).toEqual({ input: 2000, output: 240, cacheRead: 1000, cacheWrite: 100 });
    expect(result.costUsd).toBeCloseTo(2 * ((1000 * 0.12 + 500 * 0.0024 + 120 * 0.48 + 50 * 0.3) / 1_000_000), 12);
  }, 15_000);

  test("preserves attempt 0 cost, turns and usage when the retry-time symlink check fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-retry-symlink-"));
    const head = join(root, "head");
    const outside = join(root, "outside");
    mkdirSync(head);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "secret\n");
    const counter = join(root, "count");
    const binary = stubBinary(`
cat >/dev/null
echo 1 >> "${counter}"
if [ ! -f "${counter}.planted" ]; then
  touch "${counter}.planted"
  ln -s "${outside}/secret" "${head}/escape"
  ${emit(stepStartLine, stepFinishLine("error"), JSON.stringify({ type: "error", error: { type: "unknown", message: "Response remained empty after two continuations" } }))}
  exit 0
fi
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const result = await new OpencodeProvider({
      model: "deepseek-v4.1-flash",
      effort: "low",
      binary,
      transientRetries: 1,
    }).run({ ...request, cwd: head, addDirs: [] });
    expect(result.isError).toBe(true);
    expect(result.terminalReason).toBe("error");
    expect(result.providerError).toBe("other");
    expect(result.errorText).toContain(head);
    expect(result.costUsd).toBeCloseTo((1000 * 0.12 + 500 * 0.0024 + 120 * 0.48 + 50 * 0.3) / 1_000_000, 12);
    expect(result.costKnown).toBe(true);
    expect(result.turns).toBe(1);
    expect(result.usage).toEqual({ input: 1000, output: 120, cacheRead: 500, cacheWrite: 50 });
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
  }, 15_000);

  test("classifies a pure schema failure as other and never retries on model text that looks transient", async () => {
    const counter = join(mkdtempSync(join(tmpdir(), "opencode-schema-retry-")), "count");
    const modelText = "Rate limit exceeded; quota exceeded. Failed to execute statement.";
    const binary = stubBinary(`echo 1 >> "${counter}"\ncat >/dev/null\n${emit(...SUCCESS_STREAM(modelText))}`);
    const result = await new OpencodeProvider({
      model: "deepseek-v4.1-flash",
      effort: "high",
      binary,
      transientRetries: 1,
    }).run(request);
    expect(result.isError).toBe(true);
    expect(result.terminalReason).toBe("error");
    expect(result.providerError).toBe("other");
    expect(result.errorText).toContain("Failed to execute statement");
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("warns once when an existing opencode.db cannot be seeded into scratch", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-corrupt-db-"));
    mkdirSync(join(root, "opencode"), { recursive: true });
    writeFileSync(join(root, "opencode", "opencode.db"), "not-a-sqlite-file");
    const warnings: string[] = [];
    const saved = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = root;
    try {
      const binary = stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
      const provider = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary, warn: (l) => warnings.push(l) });
      await provider.run(request);
      await provider.run(request);
      expect(warnings.filter((w) => w.includes("could not seed isolated opencode.db"))).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = saved;
    }
  });

  test("warns once for a missing source opencode.db while keeping state and cache isolated across two runs", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-missing-db-"));
    const log = join(root, "env.log");
    const binary = stubBinary(`
cat >/dev/null
printf '%s\\n' "$XDG_DATA_HOME" >> "${log}"
printf '%s\\n' "$XDG_STATE_HOME" >> "${log}"
printf '%s\\n' "$XDG_CACHE_HOME" >> "${log}"
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const saved = {
      data: process.env.XDG_DATA_HOME,
      state: process.env.XDG_STATE_HOME,
      cache: process.env.XDG_CACHE_HOME,
    };
    const missingSource = join(root, "missing-data");
    const userState = join(root, "user-state");
    const userCache = join(root, "user-cache");
    process.env.XDG_DATA_HOME = missingSource;
    process.env.XDG_STATE_HOME = userState;
    process.env.XDG_CACHE_HOME = userCache;
    try {
      const warnings: string[] = [];
      const provider = new OpencodeProvider({
        model: "deepseek-v4.1-flash",
        effort: "low",
        binary,
        warn: (l) => warnings.push(l),
      });
      await provider.run(request);
      await provider.run(request);
      expect(warnings.filter((w) => w.includes("could not seed isolated opencode.db"))).toHaveLength(1);
      expect(warnings[0]).toContain("source opencode.db not found");
      const lines = readFileSync(log, "utf8").trim().split("\n");
      expect(lines).toHaveLength(6);
      expect([lines[0], lines[3]]).toEqual([missingSource, missingSource]);
      for (const state of [lines[1], lines[4]]) {
        expect(state).not.toBe(userState);
        expect(state).not.toBe(missingSource);
      }
      for (const cache of [lines[2], lines[5]]) {
        expect(cache).not.toBe(userCache);
        expect(cache).not.toBe(missingSource);
      }
      expect(lines[1]).not.toBe(lines[2]);
    } finally {
      for (const [name, value] of [
        ["XDG_DATA_HOME", saved.data],
        ["XDG_STATE_HOME", saved.state],
        ["XDG_CACHE_HOME", saved.cache],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("keeps XDG_STATE_HOME and XDG_CACHE_HOME isolated when DB seeding falls back", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-fallback-env-"));
    mkdirSync(join(root, "data", "opencode"), { recursive: true });
    writeFileSync(join(root, "data", "opencode", "opencode.db"), "not-a-sqlite-file");
    const log = mkdtempSync(join(tmpdir(), "opencode-fallback-log-"));
    const binary = stubBinary(`
cat >/dev/null
printf '%s\\n' "$XDG_DATA_HOME" > "${log}/data"
printf '%s\\n' "$XDG_STATE_HOME" > "${log}/state"
printf '%s\\n' "$XDG_CACHE_HOME" > "${log}/cache"
${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const saved = {
      data: process.env.XDG_DATA_HOME,
      state: process.env.XDG_STATE_HOME,
      cache: process.env.XDG_CACHE_HOME,
    };
    const userState = join(root, "state");
    const userCache = join(root, "cache");
    process.env.XDG_DATA_HOME = join(root, "data");
    process.env.XDG_STATE_HOME = userState;
    process.env.XDG_CACHE_HOME = userCache;
    try {
      const provider = new OpencodeProvider({
        model: "deepseek-v4.1-flash",
        effort: "low",
        binary,
        warn: () => {},
      });
      const result = await provider.run(request);
      expect(result.isError).toBe(false);
      expect(readFileSync(join(log, "data"), "utf8").trim()).toBe(join(root, "data"));
      expect(readFileSync(join(log, "state"), "utf8").trim()).not.toBe(userState);
      expect(readFileSync(join(log, "cache"), "utf8").trim()).not.toBe(userCache);
    } finally {
      for (const [name, value] of [
        ["XDG_DATA_HOME", saved.data],
        ["XDG_STATE_HOME", saved.state],
        ["XDG_CACHE_HOME", saved.cache],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("throws InterruptedError on SIGTERM", async () => {
    const binary = stubBinary(`cat >/dev/null; kill -TERM $$`);
    await expect(new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary }).run(request)).rejects.toThrow(
      InterruptedError,
    );
  });

  test("skips an addDir containing escaping symlinks with a warning while still refusing escaping symlinks in cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-adddir-"));
    const head = join(root, "head");
    const dep = join(root, "dep");
    const outside = join(root, "outside");
    mkdirSync(head);
    mkdirSync(dep);
    mkdirSync(outside);
    writeFileSync(join(outside, "pkg.js"), "export {};");
    symlinkSync(join(outside, "pkg.js"), join(dep, "linked.js"));
    const warnings: string[] = [];
    const binary = stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}`);
    const result = await new OpencodeProvider({
      model: "deepseek-v4.1-flash",
      effort: "low",
      binary,
      warn: (l) => warnings.push(l),
    }).run({ ...request, cwd: head, addDirs: [dep] });
    expect(result.isError).toBe(false);
    expect(warnings.some((w) => w.includes("skipping readable directory"))).toBe(true);
  });

  test("shared preflightCache probes once across primary and verifier and rejects needs_auth connections", () => {
    const log = mkdtempSync(join(tmpdir(), "opencode-pcache-"));
    const binary = stubBinary(`
echo "$1" >> "${log}/calls"
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"status":{"status":"connected"}}]}]'; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode-go/deepseek-v4.1-flash' 'opencode-go/deepseek-v4.1-flash-fast'; exit 0; fi
exit 9`);
    const cache = {};
    const main = new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary, preflightCache: cache });
    const verifier = new OpencodeProvider({ model: "deepseek-v4.1-flash-fast", effort: "low", binary, preflightCache: cache });
    main.preflight();
    verifier.preflight();
    expect(readFileSync(join(log, "calls"), "utf8").trim().split("\n")).toEqual(["--version", "auth", "models"]);
    expect(verifier.modelLabel()).toBe("Deepseek V4.1 Flash Fast via OpenCode 2.6.6");

    const needsAuth = stubBinary(`
if [ "$1" = "--version" ]; then echo "2.6.6"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"status":{"status":"needs_auth"}}]}]'; exit 0; fi
exit 9`);
    expect(() => new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "low", binary: needsAuth }).preflight()).toThrow(
      "not signed in",
    );
  });

  test("shared preflightCache distinguishes different binaries", () => {
    const makeStub = (version: string, log: string) =>
      stubBinary(`
echo "$1" >> "${log}"
if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi
if [ "$1" = "auth" ]; then printf '%s\\n' '[{"id":"opencode-go","connections":[{"status":{"status":"connected"}}]}]'; exit 0; fi
if [ "$1" = "models" ]; then printf '%s\\n' 'opencode-go/deepseek-v4.1-flash'; exit 0; fi
exit 9`);
    const logA = join(mkdtempSync(join(tmpdir(), "opencode-bin-a-")), "calls");
    const logB = join(mkdtempSync(join(tmpdir(), "opencode-bin-b-")), "calls");
    const cache = {};
    const first = new OpencodeProvider({
      model: "deepseek-v4.1-flash",
      effort: "low",
      binary: makeStub("2.6.6", logA),
      preflightCache: cache,
    });
    const second = new OpencodeProvider({
      model: "deepseek-v4.1-flash",
      effort: "low",
      binary: makeStub("9.9.9", logB),
      preflightCache: cache,
    });
    first.preflight();
    second.preflight();
    expect(second.modelLabel()).toBe("Deepseek V4.1 Flash via OpenCode 9.9.9");
    expect(readFileSync(logA, "utf8").trim().split("\n")).toEqual(["--version", "auth", "models"]);
    expect(readFileSync(logB, "utf8").trim().split("\n")).toEqual(["--version", "auth", "models"]);
  });

  test("signedInAuthList rejects needs_auth, malformed connections and flat needs_auth, and shares the 30s auth probe timeout", () => {
    expect(AUTH_PROBE_TIMEOUT_MS).toBe(30_000);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":{"status":"connected"}}]}]')).toBe(true);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":"connected"}]}]')).toBe(true);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{}]}]')).toBe(true);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"email":"me@example.com"}]}]')).toBe(true);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":{"status":" needs_auth "}}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":" needs_auth "}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":{"status":"needs_auth"}}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":"needs_auth"}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":null}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":42}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":{"status":[]}}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[{"status":""}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[null]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":["bad"]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"opencode-go","connections":[[1]]}]')).toBe(false);
    expect(signedInAuthList("not json")).toBe(false);
    expect(signedInAuthList('[{"id":"anthropic","connections":[{"type":"oauth"}]}]')).toBe(false);
    expect(signedInAuthList('[{"id":"anthropic","connections":[{"type":"oauth"}]}]', "anthropic/claude-haiku-5-5")).toBe(true);
  });
});

describe("an answer with small schema slips is repaired, not thrown away", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["summary", "findings"],
    properties: {
      summary: { type: "string" },
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["path", "title"],
          properties: { path: { type: "string" }, title: { type: "string" } },
        },
      },
    },
  };

  test("a key the schema does not name is dropped", () => {
    const text = JSON.stringify({ summary: "s", findings: [{ path: "a.ts", title: "t", evidence: ["a.ts:1"] }] });
    expect(resolveStructuredOutput([text], text, schema).value).toEqual({ summary: "s", findings: [{ path: "a.ts", title: "t" }] });
  });

  test("an item missing a required key is dropped and the rest is kept", () => {
    const text = JSON.stringify({ summary: "s", findings: [{ path: "a.ts" }, { path: "b.ts", title: "t" }] });
    expect(resolveStructuredOutput([text], text, schema).value).toEqual({ summary: "s", findings: [{ path: "b.ts", title: "t" }] });
  });

  test("a missing top-level key still fails, with its reason", () => {
    const text = JSON.stringify({ findings: [] });
    const resolved = resolveStructuredOutput([text], text, schema);
    expect(resolved.value).toBeUndefined();
    expect(resolved.diagnostic).toContain('missing required key "summary"');
  });
});

describe("closingPrompt", () => {
  const schema = { type: "object", required: ["summary"], properties: { summary: { type: "string" } } };
  const step = (reason: string, text?: string) =>
    [
      JSON.stringify({ type: "step_start", sessionID: "ses_1" }),
      ...(text ? [JSON.stringify({ type: "text", part: { text } })] : []),
      JSON.stringify({ type: "step_finish", part: { reason, tokens: { input: 1, output: 1 } } }),
    ].join("\n");
  const stream = (last: string, steps = 5) => [...Array.from({ length: steps - 1 }, () => step("tool-calls")), last].join("\n");

  test("asks a call that ended in prose for its JSON, and reads the session id", () => {
    const events = readEvents(stream(step("stop", "Reviewed the files. Remaining: finalize findings.")));
    expect(events.sessionId).toBe("ses_1");
    expect(closingPrompt(events, schema, 5)).toContain("ONLY the single valid JSON object");
  });

  test("asks a call that ended on a tool call", () => {
    expect(closingPrompt(readEvents(stream(step("tool-calls"))), schema, 5)).toBeDefined();
  });

  test("leaves a call that answered alone", () => {
    expect(closingPrompt(readEvents(stream(step("stop", '{"summary":"ok"}'))), schema, 5)).toBeUndefined();
  });

  test("leaves a call the provider refused alone", () => {
    const refused = `${stream(step("tool-calls"))}\n${JSON.stringify({ type: "error", error: { type: "provider.go-limit", message: "limit" } })}`;
    expect(closingPrompt(readEvents(refused), schema, 5)).toBeUndefined();
  });

  test("leaves a call that barely started alone", () => {
    expect(closingPrompt(readEvents(stream(step("tool-calls"), 2)), schema, 40)).toBeUndefined();
  });
});

describe("the closing message, run through a stub binary", () => {
  const schema = {
    type: "object",
    required: ["findings"],
    properties: { findings: { type: "array", items: { type: "object", required: ["title"], properties: { title: { type: "string" } } } } },
  };
  const sessionStep = (reason: string) => [
    JSON.stringify({ type: "step_start", sessionID: "ses_stub", part: { type: "step" } }),
    stepFinishLine(reason),
  ];
  const reading = (steps: number) => Array.from({ length: steps }, () => sessionStep("tool-calls")).flat();
  /** The first run emits `first`; the run that carries `--session` emits `closing`. */
  const twoRuns = (first: string[], closing: string) =>
    stubBinary(`cat >/dev/null\ncase "$*" in\n*--session*)\n${closing}\n;;\n*)\n${emit(...first)}\n;;\nesac`);
  const run = (binary: string, maxTurns: number, warn?: (line: string) => void) =>
    new OpencodeProvider({ model: "deepseek-v4.1-flash", effort: "high", binary, ...(warn ? { warn } : {}) }).run({
      ...request,
      outputSchema: schema,
      maxTurns,
    });

  test("a call that read to the cap answers in one more step, and both runs are counted", async () => {
    const result = await run(twoRuns(reading(5), emit(...SUCCESS_STREAM('{"findings":[{"title":"t"}]}'))), 5);
    expect(result.isError).toBe(false);
    expect(result.structuredOutput).toEqual({ findings: [{ title: "t" }] });
    expect(result.turns).toBe(6);
    expect(result.usage?.input).toBe(6000);
  });

  test("a closing answer that is still prose is a turn-limit stop when the cap was reached", async () => {
    const result = await run(twoRuns(reading(5), emit(...SUCCESS_STREAM("Still reading."))), 5);
    expect(result.terminalReason).toBe("turns");
    expect(result.errorText).toContain("the turn limit was reached without a valid answer");
  });

  test("under the cap, a closing answer that is still prose is an ordinary error, not a turn-limit stop", async () => {
    const result = await run(twoRuns([...reading(5), ...SUCCESS_STREAM("Done, no JSON.")], emit(...SUCCESS_STREAM("Still prose."))), 40);
    expect(result.terminalReason).toBe("error");
    expect(result.providerError).toBe("other");
    expect(result.turns).toBe(8);
  });

  test("a closing run that returns no step leaves the first run's result", async () => {
    const closing = emit(stepStartLine);
    const result = await run(twoRuns(reading(5), closing), 5);
    expect(result.terminalReason).toBe("turns");
    expect(result.turns).toBe(5);
  });

  test("a late empty response that the closing message answers is not restarted from zero", async () => {
    const calls = join(mkdtempSync(join(tmpdir(), "stub-calls-")), "calls");
    const empty = JSON.stringify({ type: "error", error: { message: "response remained empty after 3 attempts" } });
    const binary = stubBinary(
      `cat >/dev/null\necho x >> ${calls}\ncase "$*" in\n*--session*)\n${emit(...SUCCESS_STREAM('{"findings":[]}'))}\n;;\n*)\n${emit(...reading(5), empty)}\n;;\nesac`,
    );
    const result = await run(binary, 40);
    expect(result.isError).toBe(false);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2);
  });

  test("a closing answer with a JSON typo gets a second closing message that names the fault", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stub-closing-"));
    const calls = join(dir, "calls");
    const inputs = join(dir, "inputs");
    const typo = '{"findings":[{"title":"t"]}]}';
    const binary = stubBinary(
      [
        `cat >> ${inputs}`,
        `echo x >> ${calls}`,
        'case "$*" in',
        "*--session*)",
        `if [ "$(wc -l < ${calls})" -lt 3 ]; then`,
        emit(...SUCCESS_STREAM(typo)),
        "else",
        emit(...SUCCESS_STREAM('{"findings":[{"title":"t"}]}')),
        "fi",
        ";;",
        "*)",
        emit(...reading(5)),
        ";;",
        "esac",
      ].join("\n"),
    );
    const result = await run(binary, 5);
    expect(result.isError).toBe(false);
    expect(result.structuredOutput).toEqual({ findings: [{ title: "t" }] });
    expect(result.turns).toBe(7);
    expect(readFileSync(inputs, "utf8")).toContain("the reply is not valid JSON");
  });

  test("a closing answer that stays invalid is asked for at most twice", async () => {
    const calls = join(mkdtempSync(join(tmpdir(), "stub-calls-")), "calls");
    const binary = stubBinary(
      `cat >/dev/null\necho x >> ${calls}\ncase "$*" in\n*--session*)\n${emit(...SUCCESS_STREAM("Still prose."))}\n;;\n*)\n${emit(...reading(5))}\n;;\nesac`,
    );
    const result = await run(binary, 5);
    expect(result.terminalReason).toBe("turns");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(3);
  });

  for (const [name, maxTurns] of [
    ["under the cap", 40],
    ["at the cap", 5],
  ] as const) {
    for (const free of [false, true]) {
      test(`a closing run killed by the time limit is a timeout, ${name}${free ? ", on the free adapter" : ""}`, async () => {
        const binary = twoRuns(reading(5), "exec sleep 30");
        const opts = { effort: "high" as const, binary, closingMinMs: 1 };
        const adapter = free
          ? new OpencodeFreeProvider({ ...opts, model: "opencode/deepseek-v4.1-flash-free" })
          : new OpencodeProvider({ ...opts, model: "deepseek-v4.1-flash" });
        const result = await adapter.run({ ...request, outputSchema: schema, maxTurns, timeoutMs: 2_000 });
        expect(result.turns).toBe(5);
        expect(result.terminalReason).toBe("timeout");
        expect(result.isError).toBe(true);
        expect(result.providerError).toBeUndefined();
        expect(result.costKnown).toBe(false);
      });
    }
  }

  test("a dropped item counts once, whatever it held", () => {
    const nested = {
      type: "object",
      required: ["findings"],
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            required: ["title"],
            properties: { title: { type: "string" }, refs: { type: "array", items: { type: "string" } } },
          },
        },
      },
    };
    const text = JSON.stringify({ findings: [{ refs: ["a", "b", "c"] }, { title: "t", refs: ["a", 1] }] });
    const resolved = resolveStructuredOutput([text], text, nested);
    expect(resolved.value).toEqual({ findings: [{ title: "t", refs: ["a"] }] });
    expect(resolved.dropped).toBe(2);
  });

  test("a dropped item is warned about", async () => {
    const warnings: string[] = [];
    const answer = '{"findings":[{"title":"t"},{"body":"no title"}]}';
    const result = await run(stubBinary(`cat >/dev/null\n${emit(...SUCCESS_STREAM(answer))}`), 40, (line) => warnings.push(line));
    expect(result.structuredOutput).toEqual({ findings: [{ title: "t" }] });
    expect(warnings.join("\n")).toContain("1 item(s) of the answer did not match the schema and were dropped");
  });
});
