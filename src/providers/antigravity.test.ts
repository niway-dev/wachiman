import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync as mkdtempRaw, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SCHEMA } from "../engine";
import { HUNK_LEDGER_SCHEMA } from "../hunk-ledger";
import {
  AntigravityProvider,
  agyModelAndEffort,
  baseModel,
  buildAgyArgs,
  buildChildEnv,
  buildSettings,
  costOf,
  geminiSchema,
  leaksKey,
  locatePrompt,
  prettyModel,
  PRICES,
  readEvents,
  tokenUsageOf,
  userMessage,
} from "./antigravity";
import { DEFAULT_MODELS, getProvider, PROVIDER_NAMES, UnknownProviderError } from "./index";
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
  test("a family name becomes the slug that carries the effort, with the effort clamped to what the family accepts", () => {
    expect(agyModelAndEffort("gemini-4-neon", "high")).toEqual({ model: "gemini-4-neon-high", effort: "high" });
    expect(agyModelAndEffort("gemini-4-neon", "low")).toEqual({ model: "gemini-4-neon-low", effort: "low" });
    expect(agyModelAndEffort("gemini-4-neon", "xhigh")).toEqual({ model: "gemini-4-neon-xhigh", effort: "xhigh" });
    expect(agyModelAndEffort("gemini-4-neon", "max")).toEqual({ model: "gemini-4-neon-xhigh", effort: "xhigh" });
    expect(agyModelAndEffort("gemini-4-hydrogen", "medium")).toEqual({ model: "gemini-4-hydrogen-medium", effort: "medium" });
    expect(agyModelAndEffort("gemini-4-carbon", "xhigh")).toEqual({ model: "gemini-4-carbon-high", effort: "high" });
    expect(agyModelAndEffort("gemini-4-carbon", "max")).toEqual({ model: "gemini-4-carbon-high", effort: "high" });
  });

  test("an already-suffixed slug is passed untouched, and any other name goes through with --effort", () => {
    expect(agyModelAndEffort("gemini-4-neon-medium", "high")).toEqual({ model: "gemini-4-neon-medium", effort: "high" });
    expect(agyModelAndEffort("gemini-4-carbon-high", "max")).toEqual({ model: "gemini-4-carbon-high", effort: "high" });
    expect(agyModelAndEffort("gemini-3.5-flash-lite", "max")).toEqual({ model: "gemini-3.5-flash-lite", effort: "max" });
    expect(agyModelAndEffort("a-custom-slug-high", "low")).toEqual({ model: "a-custom-slug-high", effort: "low" });
  });

  test("every effort Wachiman knows maps to an effort agy accepts", () => {
    for (const family of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"]) {
      for (const effort of EFFORTS) {
        const out = agyModelAndEffort(family, effort);
        expect(out.model).toBe(`${family}-${out.effort}`);
        expect(["low", "medium", "high", "xhigh"]).toContain(out.effort);
      }
    }
  });

  test("the base model and the label ignore the suffix", () => {
    expect(baseModel("gemini-4-neon-high")).toBe("gemini-4-neon");
    expect(baseModel("gemini-4-neon")).toBe("gemini-4-neon");
    expect(baseModel("gemini-3.5-flash-lite")).toBe("gemini-3.5-flash-lite");
    expect(prettyModel("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(prettyModel("gemini-4-neon-xhigh")).toBe("Gemini 4 Neon");
    expect(prettyModel("gemini-3.5-flash-lite")).toBe("Gemini 3.5 Flash Lite");
  });

  test("the provider is registered with its default model", () => {
    expect(PROVIDER_NAMES).toContain("antigravity");
    expect(DEFAULT_MODELS.antigravity).toBe("gemini-4-neon");
  });
});

describe("buildAgyArgs", () => {
  const args = buildAgyArgs({
    model: "gemini-4-neon",
    effort: "medium",
    settingsFile: "/s/settings.json",
    addDirs: ["/head", "/scratch"],
    schemaFile: "/s/schema.json",
    printTimeoutS: 905,
  });
  const after = (flag: string) => args[args.indexOf(flag) + 1];

  test("streams NDJSON both ways, never uses -p or --mode, and runs sandboxed with slash commands off", () => {
    expect(after("--input-format")).toBe("stream-json");
    expect(after("--output-format")).toBe("stream-json");
    for (const flag of ["-p", "--print", "--prompt", "--mode", "--dangerously-skip-permissions", "--continue", "--conversation"]) {
      expect(args).not.toContain(flag);
    }
    expect(args).toContain("--sandbox");
    expect(args).toContain("--disable-slash-commands");
  });

  test("passes the model slug with its effort, the session settings, each directory and the schema", () => {
    expect(after("--model")).toBe("gemini-4-neon-medium");
    expect(after("--effort")).toBe("medium");
    expect(after("--settings")).toBe("/s/settings.json");
    expect(args.flatMap((a, i) => (args[i - 1] === "--add-dir" ? [a] : []))).toEqual(["/head", "/scratch"]);
    expect(after("--json-schema")).toBe("/s/schema.json");
    expect(after("--print-timeout")).toBe("905s");
  });

  test("omits the schema and the print timeout when there is none", () => {
    const bare = buildAgyArgs({ model: "gemini-3.5-flash-lite", effort: "high", settingsFile: "/s", addDirs: [] });
    expect(bare).not.toContain("--json-schema");
    expect(bare).not.toContain("--print-timeout");
    expect(bare).not.toContain("--add-dir");
    expect(bare[bare.indexOf("--model") + 1]).toBe("gemini-3.5-flash-lite");
  });
});

describe("the session settings", () => {
  const settings = buildSettings(["/head", "/scratch"]);

  test("denies the shell, writes, MCP, the network and unsandboxed mode, and keeps every prompt-free path closed", () => {
    expect(settings.permissions.deny).toEqual(["command(*)", "write_file(*)", "mcp(*)", "execute_url(*)", "read_url(*)", "unsandboxed(*)"]);
    expect(settings.enableTerminalSandbox).toBe(true);
    expect(settings.allowNonWorkspaceAccess).toBe(false);
    expect(settings.disableSlashCommands).toBe(true);
    expect(settings.agentMode).toBe("");
    expect(settings.toolPermission).toBe("request-review");
    expect(settings.artifactReviewPolicy).toBe("always-proceed");
    expect(settings.sharedServer).toBe("off");
  });

  test("allows reading only the head and the scratch folders", () => {
    expect(settings.permissions.allow).toEqual([
      "read_file(/head)",
      "read_file(/head/**)",
      "read_file(/scratch)",
      "read_file(/scratch/**)",
    ]);
    expect(settings.permissions.allow.every((rule) => rule.startsWith("read_file("))).toBe(true);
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
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    SSH_CONNECTION: "10.0.0.1 12345 10.0.0.2 22",
    SSH_AUTH_SOCK: "/run/user/1000/ssh-agent.sock",
    GEMINI_API_KEY: "AIza" + "a".repeat(35),
    GOOGLE_API_KEY: "AIza" + "b".repeat(35),
    GH_TOKEN: "ghs_x",
    ANTHROPIC_API_KEY: "sk-ant-x",
    OPENAI_API_KEY: "sk-proj-x",
    HTTPS_PROXY: "http://evil.invalid:3128",
    NODE_OPTIONS: "--require /tmp/evil.js",
    SYSTEMROOT: "C:\\Windows",
  };

  test("keeps only the allowlist and never a Gemini or Google key", () => {
    expect(buildChildEnv(env, "linux")).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/dev",
      TMPDIR: "/tmp",
      TERM: "xterm",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      CI: "true",
      GITHUB_ACTIONS: "true",
      XDG_CONFIG_HOME: "/home/dev/.config",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SSH_CONNECTION: "10.0.0.1 12345 10.0.0.2 22",
    });
  });

  test("adds the Windows basics and matches Path case-insensitively on win32 only", () => {
    const winEnv = { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows", GEMINI_API_KEY: "AIza" + "a".repeat(35) };
    expect(buildChildEnv(winEnv, "win32")).toEqual({ Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows" });
    expect(buildChildEnv(env, "win32").SYSTEMROOT).toBe("C:\\Windows");
    expect(buildChildEnv(env, "linux").SYSTEMROOT).toBeUndefined();
  });
});

describe("geminiSchema", () => {
  test("replaces an enum containing an empty string with a string type and description, leaving other enums intact", () => {
    const schema = {
      type: "object",
      properties: {
        disposition: { enum: ["finding", "safe", "trivial", "unproven"] },
        if_true_severity: { enum: ["", "blocker", "fix", "consider"] },
        nested: {
          type: "array",
          items: {
            type: "object",
            properties: {
              optional_code: { description: "Code if known.", enum: ["", "a", "b"] },
            },
          },
        },
      },
    };
    expect(geminiSchema(schema)).toEqual({
      type: "object",
      properties: {
        disposition: { enum: ["finding", "safe", "trivial", "unproven"] },
        if_true_severity: {
          type: "string",
          description: 'Allowed values: "blocker", "fix", "consider", or "" when not applicable.',
        },
        nested: {
          type: "array",
          items: {
            type: "object",
            properties: {
              optional_code: {
                type: "string",
                description: 'Code if known. Allowed values: "a", "b", or "" when not applicable.',
              },
            },
          },
        },
      },
    });
  });
});

describe("tokens and cost", () => {
  // The sample result of agy's headless docs: input_tokens is the uncached input, output_tokens already holds the thinking tokens.
  const usage = { input_tokens: 10418, output_tokens: 589, thinking_tokens: 551, cache_read_tokens: 8113, total_tokens: 11007 };

  test("input is the uncached count as reported, output keeps its thinking tokens, and nothing is subtracted", () => {
    expect(tokenUsageOf(usage)).toEqual({ input: 10418, output: 589, cacheRead: 8113, cacheWrite: 0 });
    expect(usage.input_tokens + usage.output_tokens).toBe(usage.total_tokens);
  });

  test("a turn that read mostly from the cache keeps its small uncached input", () => {
    expect(tokenUsageOf({ input_tokens: 278, cache_read_tokens: 30214, output_tokens: 4, total_tokens: 282 })).toEqual({
      input: 278,
      output: 4,
      cacheRead: 30214,
      cacheWrite: 0,
    });
  });

  test("the cost bills uncached input, cache reads and output at their own rates", () => {
    const price = PRICES["gemini-4-neon"];
    expect(costOf(usage, price)).toBeCloseTo((10418 * 3 + 8113 * 0.15 + 589 * 15) / 1_000_000, 10);
    expect(costOf(undefined, price)).toBe(0);
  });

  test("the built-in prices are the ones the brief lists", () => {
    expect(PRICES).toEqual({
      "gemini-4-neon": { input: 3, cachedInput: 0.15, output: 15 },
      "gemini-4-carbon": { input: 4, cachedInput: 0.2, output: 20 },
      "gemini-4-hydrogen": { input: 1.5, cachedInput: 0.075, output: 7.5 },
      "gemini-3.5-flash-lite": { input: 0.3, cachedInput: 0.03, output: 2.5 },
      "gemini-3.1-flash-lite": { input: 0.25, cachedInput: 0.025, output: 1.5 },
    });
  });
});

describe("the event stream", () => {
  const stream = [
    '{"event":"init","conversation_id":"c1"}',
    '{"event":"step_update","step_index":1,"step_type":"tool","state":"RUNNING"}',
    '{"event":"step_update","step_index":1,"step_type":"tool","state":"DONE"}',
    '{"event":"step_update","step_index":1,"step_type":"tool","state":"DONE"}',
    '{"event":"step_update","step_index":2,"step_type":"tool","state":"DONE"}',
    '{"event":"step_update","step_index":3,"step_type":"model","state":"DONE"}',
    "not json",
    '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":2}}}',
  ].join("\n");

  test("counts each finished tool step once and finds the result", () => {
    const { result, toolSteps } = readEvents(stream);
    expect(toolSteps).toBe(2);
    expect(result?.status).toBe("SUCCESS");
  });

  test("a stream cut before its result has none, and a cut last line is skipped", () => {
    const { result, toolSteps } = readEvents(`${stream.split("\n").slice(0, 5).join("\n")}\n{"event":"res`);
    expect(result).toBeUndefined();
    expect(toolSteps).toBe(2);
  });

  test("reads tool steps nested under the step_update payload key emitted by agy", () => {
    const nested = [
      '{"event":"init","conversation_id":"c2"}',
      '{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file"}}',
      '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file"}}',
      '{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response"}}',
      '{"event":"step_update","step_update":{"step_index":4,"state":"DONE","step_type":"tool","tool_name":"grep"}}',
      '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":10,"output_tokens":5}}}',
    ].join("\n");
    const { result, toolSteps } = readEvents(nested);
    expect(toolSteps).toBe(2);
    expect(result?.status).toBe("SUCCESS");
  });
});

describe("the prompt", () => {
  test("is one stream-json user message that gives the head and the scratch folders by absolute path", () => {
    const line = userMessage(locatePrompt("review it", "/head", ["/scratch"]));
    expect(line.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(line);
    expect(parsed.event).toBe("user");
    expect(parsed.message.content).toContain("checked out at /head");
    expect(parsed.message.content).toContain("/scratch");
    expect(parsed.message.content).toContain("review it");
    expect(parsed.message.content).toContain("by their absolute path");
  });
});

describe("secrets", () => {
  test("a Google API key shape is a leak whether or not it is in the environment", () => {
    expect(leaksKey([`key: AIza${"x".repeat(35)}`])).toBe(true);
    expect(leaksKey(["nothing here"])).toBe(false);
  });

  test("an exact key from the environment is a leak even when it has no key shape", () => {
    expect(leaksKey(["my-exact-token-1234567890"], ["my-exact-token-1234567890"])).toBe(true);
    expect(leaksKey(["something else"], ["my-exact-token-1234567890"])).toBe(false);
  });

  test("the provider checks the GEMINI_API_KEY and GOOGLE_API_KEY of the environment", () => {
    const saved = { g: process.env.GEMINI_API_KEY, o: process.env.GOOGLE_API_KEY };
    process.env.GEMINI_API_KEY = "gemini-secret-value-1234567890";
    process.env.GOOGLE_API_KEY = "google-secret-value-1234567890";
    try {
      const provider = new AntigravityProvider({ model: "gemini-4-neon", effort: "high" });
      expect(provider.leaksSecret(["text with gemini-secret-value-1234567890 inside"])).toBe(true);
      expect(provider.leaksSecret(["text with google-secret-value-1234567890 inside"])).toBe(true);
      expect(provider.leaksSecret(["clean"])).toBe(false);
    } finally {
      if (saved.g === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = saved.g;
      if (saved.o === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = saved.o;
    }
  });
});

/** A stand-in for the `agy` binary: a shell script, so nothing leaves the machine. */
function stubBinary(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "stub-agy-"));
  const path = join(dir, "agy");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** The value after a flag in the stub's "$@", in shell. */
const flagValue = (flag: string) => `prev=""; for a in "$@"; do if [ "$prev" = "${flag}" ]; then echo "$a"; fi; prev="$a"; done`;

const SUCCESS_LINE = (extra = "") =>
  `{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"done","num_turns":1,"structured_output":{"findings":[]},"usage":{"input_tokens":10418,"output_tokens":589,"thinking_tokens":551,"cache_read_tokens":8113,"total_tokens":11007}${extra}}}`;

const request = {
  prompt: "the prompt",
  cwd: "/runner/head",
  addDirs: ["/tmp/d"],
  allowedTools: ["read" as const, "grep" as const],
  maxBudgetUsd: 0.5,
  outputSchema: { type: "object" },
  promptViaStdin: true,
};

describe("AntigravityProvider with a stub binary", () => {
  test("a successful call reports the structured output, the tokens, the cost and the tool steps", async () => {
    const binary = stubBinary(`cat >/dev/null
echo '{"event":"init"}'
echo '{"event":"step_update","step_index":1,"step_type":"tool","state":"DONE"}'
echo '{"event":"step_update","step_index":2,"step_type":"tool","state":"DONE"}'
echo '${SUCCESS_LINE()}'`);
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(request);
    expect(result.isError).toBe(false);
    expect(result.terminalReason).toBe("success");
    expect(result.structuredOutput).toEqual({ findings: [] });
    expect(result.text).toBe("done");
    expect(result.usage).toEqual({ input: 10418, output: 589, cacheRead: 8113, cacheWrite: 0 });
    expect(result.costKnown).toBe(true);
    expect(result.costUsd).toBeCloseTo((10418 * 3 + 8113 * 0.15 + 589 * 15) / 1_000_000, 10);
    expect(result.turns).toBe(2);
    expect(result.model).toBe("gemini-4-neon");
  });

  test("without tool steps the turns are the result's own count, or one", async () => {
    const one = stubBinary(`cat >/dev/null\necho '${SUCCESS_LINE().replace('"num_turns":1,', "")}'`);
    expect((await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary: one }).run(request)).turns).toBe(1);
    const four = stubBinary(`cat >/dev/null\necho '${SUCCESS_LINE().replace('"num_turns":1', '"num_turns":4')}'`);
    expect((await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary: four }).run(request)).turns).toBe(4);
  });

  test("WACHIMAN_PRICE_PER_MTOK prices a model with no built-in price", async () => {
    const binary = stubBinary(
      `cat >/dev/null\necho '{"event":"result","result":{"status":"SUCCESS","structured_output":{"a":1},"usage":{"input_tokens":1000000,"output_tokens":1000000,"cache_read_tokens":1000000}}}'`,
    );
    const result = await new AntigravityProvider({ model: "gemini-9-future", effort: "high", binary, priceOverride: "1,0.5,2" }).run(
      request,
    );
    expect(result.costUsd).toBeCloseTo(3.5, 6);
  });

  test("the answer may be JSON text in the response, in a code fence or not, when no structured output came", async () => {
    const plain = stubBinary(
      `cat >/dev/null\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"{\\"a\\":1}","usage":{"input_tokens":1,"output_tokens":1}}}'`,
    );
    expect(
      (await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary: plain }).run(request)).structuredOutput,
    ).toEqual({ a: 1 });
    const fenced = stubBinary(
      `cat >/dev/null\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"\`\`\`json\\n{\\"a\\":2}\\n\`\`\`","usage":{"input_tokens":1,"output_tokens":1}}}'`,
    );
    expect(
      (await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary: fenced }).run(request)).structuredOutput,
    ).toEqual({ a: 2 });
  });

  test("without a schema the answer is free text", async () => {
    const binary = stubBinary(
      `cat >/dev/null\necho '{"event":"result","result":{"status":"SUCCESS","response":"just text","usage":{"input_tokens":1,"output_tokens":1}}}'`,
    );
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run({
      ...request,
      outputSchema: undefined,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toBe("just text");
    expect(result.structuredOutput).toBeUndefined();
  });

  const review = { files_reviewed: ["a.ts"], files_skipped: [], findings: [], contracts: [], thread_replies: [], summary: "" };
  const json = JSON.stringify(review);
  const answer = async (fields: object, warnings: string[] = [], exit = 0, outputSchema: object = SCHEMA) => {
    const line = JSON.stringify({ event: "result", result: { status: "SUCCESS", usage: { input_tokens: 10 }, ...fields } });
    const binary = stubBinary(`cat >/dev/null\nprintf '%s\\n' '${line}'\nexit ${exit}`);
    return new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary, warn: (s) => warnings.push(s) }).run({
      ...request,
      outputSchema,
    });
  };

  test("prefers a valid structured answer and can recover a valid response when it is malformed", async () => {
    const response = JSON.stringify({ ...review, summary: "second" });
    expect((await answer({ structured_output: review, response })).structuredOutput).toEqual(review);
    expect((await answer({ structured_output: { summary: "bad" }, response: json })).structuredOutput).toEqual(review);
  });

  test.each([
    ["prose", `Here is the review: ${json}`],
    ["fence", "```json\n" + json + "\n```"],
    ["wrapped fence", "Here is the review:\n```json\n" + json + "\n```\nDone."],
    ["stray closing bracket", json + "]"],
  ])("recovers a complete object with %s", async (_, response) => {
    const result = await answer({ response });
    expect(result.terminalReason).toBe("success");
    expect(result.structuredOutput).toEqual(review);
  });

  test("strips extra keys and drops only the invalid finding, warning without its contents", async () => {
    const finding = { path: "a.ts", line: 1, severity: "fix", topic: "bug", confidence: "high", title: "bug", body: "details" };
    const structured_output = { ...review, extra: true, findings: [{ ...finding, extra: 1 }, { title: "PRIVATE" }, finding] };
    const warnings: string[] = [];
    const result = await answer({ structured_output }, warnings);
    expect(result.structuredOutput).toEqual({ ...review, findings: [finding, finding] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("1 item");
    expect(warnings[0]).not.toContain("PRIVATE");
  });

  const missing = { files_reviewed: ["a.ts"], files_skipped: [], summary: "PRIVATE" };
  test.each([
    [{ response: "PRIVATE prose only, rate limit" }, "no JSON"],
    [{ response: '{"findings": [PRIVATE}' }, "invalid JSON"],
    [{ response: JSON.stringify(missing) }, "findings"],
    [{ structured_output: missing }, "findings"],
    [{ structured_output: [review] }, "expected object"],
    [{ structured_output: { ...review, findings: "PRIVATE" } }, "expected array"],
    [{}, "no text"],
  ] as const)("explains an unusable answer without quoting it (%j)", async (fields, reason) => {
    const result = await answer(fields);
    expect(result.terminalReason).toBe("error");
    expect(result.structuredOutput).toBeUndefined();
    expect(result.errorText).toContain(reason);
    expect(result.errorText).not.toContain("PRIVATE");
    expect(result.providerError).toBe("other");
    expect(result.costKnown).toBe(true);
    expect(result.usage?.input).toBe(10);
  });

  test.each(["none", "n/a"])("keeps a ledger claim with relaxed severity %s without a drop warning", async (severity) => {
    const schema = {
      ...SCHEMA,
      required: [...SCHEMA.required, "hunk_ledger"],
      properties: { ...SCHEMA.properties, hunk_ledger: HUNK_LEDGER_SCHEMA },
    };
    const claim = { claim: "The change is safe", disposition: "safe", evidence: ["a.ts:1"], why: "Guarded", missing_evidence: "" };
    const batch = (if_true_severity: string) => ({
      ...review,
      hunk_ledger: [{ hunk: "H1", claims: [{ ...claim, if_true_severity }] }],
    });
    const warnings: string[] = [];
    const fields = severity === "none" ? { structured_output: batch(severity) } : { response: JSON.stringify(batch(severity)) };
    const result = await answer(fields, warnings, 0, schema);
    expect(result.structuredOutput).toEqual(batch(""));
    expect(warnings).toEqual([]);
  });

  test("restores only out-of-enum values on relaxed scalar properties", async () => {
    const schema = { ...SCHEMA, properties: { ...SCHEMA.properties, choice: { enum: ["", "ok"] } } };
    const warnings: string[] = [];
    for (const choice of ["none", "ok", ""]) {
      const result = await answer({ structured_output: { ...review, choice } }, warnings, 0, schema);
      expect(result.structuredOutput).toEqual({ ...review, choice: choice === "none" ? "" : choice });
    }
    expect(warnings).toEqual([]);
  });

  test("a strict enum still fails without echoing its value or classifying it as a provider refusal", async () => {
    const schema = { type: "object", properties: { choice: { enum: ["yes", "no"] } } };
    const result = await answer({ structured_output: { choice: "PRIVATE rate limit" } }, [], 0, schema);
    expect(result.isError).toBe(true);
    expect(result.errorText).toContain("schema");
    expect(result.errorText).not.toContain("PRIVATE");
    expect(result.providerError).toBe("other");
  });

  test("a nonzero exit after a success event still has an error reason", async () => {
    const result = await answer({ structured_output: review }, [], 3);
    expect(result.isError).toBe(true);
    expect(result.errorText).toContain("status 3");
  });

  test("a non-SUCCESS status is an error with its text, and its tokens are still counted", async () => {
    for (const status of ["ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"]) {
      const binary = stubBinary(
        `cat >/dev/null\necho '{"event":"result","result":{"status":"${status}","error":"boom ${status}","usage":{"input_tokens":5,"output_tokens":6}}}'`,
      );
      const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(request);
      expect(result.isError).toBe(true);
      expect(result.terminalReason).toBe("error");
      expect(result.errorText).toContain(`boom ${status}`);
      expect(result.errorText).toContain(`status ${status}`);
      expect(result.usage).toEqual({ input: 5, output: 6, cacheRead: 0, cacheWrite: 0 });
      expect(result.costKnown).toBe(true);
    }
  });

  test("an error that says the account is out of quota is classified", async () => {
    const binary = stubBinary(
      `cat >/dev/null\necho '{"event":"result","result":{"status":"ERROR","error":"You have hit your usage limit","usage":{"input_tokens":1,"output_tokens":1}}}'`,
    );
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(request);
    expect(result.providerError).toBe("billing");
  });

  test("a stream cut before its result is an error with an unknown cost", async () => {
    const binary = stubBinary(
      `cat >/dev/null\necho '{"event":"init"}'\necho '{"event":"step_update","step_index":1,"step_type":"tool","state":"DONE"}'\nexit 3`,
    );
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(request);
    expect(result.isError).toBe(true);
    expect(result.costKnown).toBe(false);
    expect(result.costUsd).toBe(0);
    expect(result.errorText).toContain("without a result event");
    expect(result.turns).toBe(1);
  });

  test("a call past the time limit is killed, reported as a timeout and has an unknown cost", async () => {
    const binary = stubBinary("cat >/dev/null; sleep 5");
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary, timeoutMs: 60_000 }).run({
      ...request,
      timeoutMs: 200,
    });
    expect(result.terminalReason).toBe("timeout");
    expect(result.errorText).toContain("timed out");
    expect(result.isError).toBe(true);
    expect(result.costKnown).toBe(false);
  });

  test("a binary that prints nothing and exits is not a result", async () => {
    const binary = stubBinary("cat >/dev/null; exit 1");
    await expect(new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(request)).rejects.toThrow(
      "agy did not run",
    );
  });

  test("hands agy the stream-json arguments, one user message on stdin and an empty scratch cwd outside the head", async () => {
    const log = mkdtempSync(join(tmpdir(), "agy-log-"));
    const binary = stubBinary(`
printf '%s\\n' "$@" > "${log}/args"
pwd -P > "${log}/cwd"
ls -A > "${log}/ls"
cat > "${log}/stdin"
settings=$(${flagValue("--settings")})
cp "$settings" "${log}/settings"
schema=$(${flagValue("--json-schema")})
cp "$schema" "${log}/schema"
env | sort > "${log}/env"
echo '${SUCCESS_LINE()}'`);
    const saved = { g: process.env.GEMINI_API_KEY, o: process.env.GOOGLE_API_KEY, h: process.env.HTTPS_PROXY };
    process.env.GEMINI_API_KEY = "AIza" + "z".repeat(35);
    process.env.GOOGLE_API_KEY = "AIza" + "y".repeat(35);
    process.env.HTTPS_PROXY = "http://evil.invalid:3128";
    try {
      const head = mkdtempSync(join(tmpdir(), "agy-head-"));
      writeFileSync(join(head, "AGENTS.md"), "planted");
      const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "medium", binary }).run({
        ...request,
        cwd: head,
        addDirs: ["/tmp/scratch-files"],
        timeoutMs: 30_000,
      });
      expect(result.isError).toBe(false);
      const read = (name: string) => readFileSync(join(log, name), "utf8");
      const args = read("args").trim().split("\n");
      const after = (flag: string) => args[args.indexOf(flag) + 1];
      expect(after("--model")).toBe("gemini-4-neon-medium");
      expect(after("--effort")).toBe("medium");
      expect(after("--input-format")).toBe("stream-json");
      expect(args).not.toContain("-p");
      expect(args.flatMap((a, i) => (args[i - 1] === "--add-dir" ? [a] : []))).toEqual([head, "/tmp/scratch-files"]);
      expect(after("--print-timeout")).toBe("35s");
      // The session starts in a fresh, empty directory that is not the head.
      const cwd = read("cwd").trim();
      expect(cwd.startsWith(head)).toBe(false);
      expect(read("ls")).toBe("");
      expect(existsSync(cwd)).toBe(false);
      // One NDJSON line: the located prompt.
      const stdin = read("stdin");
      expect(stdin.trimEnd().split("\n")).toHaveLength(1);
      const message = JSON.parse(stdin);
      expect(message.event).toBe("user");
      expect(message.message.content).toContain(`checked out at ${head}`);
      expect(message.message.content).toContain("the prompt");
      // The settings file denies the shell and the network and allows reading the folders it was given.
      const settings = JSON.parse(read("settings"));
      expect(settings.permissions.deny).toContain("command(*)");
      expect(settings.permissions.deny).toContain("read_url(*)");
      expect(settings.permissions.allow).toContain(`read_file(${head})`);
      expect(settings.permissions.allow).toContain("read_file(/tmp/scratch-files)");
      expect(JSON.parse(read("schema"))).toEqual({ type: "object" });
      // No key or proxy reaches agy.
      const env = read("env");
      expect(env).not.toContain("GEMINI_API_KEY");
      expect(env).not.toContain("GOOGLE_API_KEY");
      expect(env).not.toContain("HTTPS_PROXY");
      expect(env).toContain("PATH=");
    } finally {
      for (const [name, value] of [
        ["GEMINI_API_KEY", saved.g],
        ["GOOGLE_API_KEY", saved.o],
        ["HTTPS_PROXY", saved.h],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("removes its scratch directory when the call ends", async () => {
    const log = mkdtempSync(join(tmpdir(), "agy-scratch-"));
    const binary = stubBinary(`cat >/dev/null\npwd -P > "${log}/cwd"\necho '${SUCCESS_LINE()}'`);
    await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(request);
    const workDir = readFileSync(join(log, "cwd"), "utf8").trim();
    expect(existsSync(dirname(workDir))).toBe(false);
  });

  test("setEffort changes the effort of the next call", async () => {
    const log = mkdtempSync(join(tmpdir(), "agy-log-"));
    const binary = stubBinary(`cat >/dev/null\n${flagValue("--model")} > "${log}/model"\necho '${SUCCESS_LINE()}'`);
    const provider = new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary });
    provider.setEffort("low");
    await provider.run(request);
    expect(readFileSync(join(log, "model"), "utf8").trim()).toBe("gemini-4-neon-low");
  });

  test("refuses web fetch, any tool beyond reads, and a split request, before any call", async () => {
    const provider = new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary: "/bin/false" });
    await expect(provider.run({ ...request, allowedTools: ["read", "webfetch"] })).rejects.toThrow("has no web fetch");
    await expect(provider.run({ ...request, allowedTools: ["shell" as never] })).rejects.toThrow("only grants reads");
    const { prompt: _prompt, ...rest } = request;
    await expect(provider.run({ ...rest, systemPrompt: "s", sharedPrefix: "p", taskSuffix: "t" })).rejects.toThrow("split");
  });
});

describe("preflight", () => {
  const signedIn = (extra = "") =>
    stubBinary(`
if [ "$1" = "--version" ]; then echo "1.5.25"; exit 0; fi
if [ "$1" = "models" ]; then echo "gemini-4-neon-high"; echo "gemini-4-neon-low"; ${extra} exit 0; fi
exit 9`);

  test("needs a price, the binary and a signed-in agy, and reads the version for the label", () => {
    const binary = signedIn();
    expect(() => new AntigravityProvider({ model: "gemini-unknown", effort: "high", binary }).preflight()).toThrow(
      "WACHIMAN_PRICE_PER_MTOK",
    );
    new AntigravityProvider({ model: "gemini-unknown", effort: "high", binary, priceOverride: "1,0.1,8", warn: () => {} }).preflight();
    expect(() => new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary: "/nonexistent/agy" }).preflight()).toThrow(
      "did not run",
    );
    const provider = new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary });
    expect(provider.modelLabel()).toBe("Gemini 4 Neon via Antigravity");
    provider.preflight();
    expect(provider.modelLabel()).toBe("Gemini 4 Neon via Antigravity 1.5.25");
  });

  test("a signed-out agy stops the run with the fix", () => {
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "1.5.25"; exit 0; fi
echo "Error: Please sign in to view available models." >&2; exit 1`);
    expect(() => new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).preflight()).toThrow("not signed in");
    expect(() => new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).preflight()).toThrow("Please sign in");
  });

  test("runs preflight probes in a fresh empty scratch directory outside process.cwd()", () => {
    const log = mkdtempSync(join(tmpdir(), "agy-preflight-"));
    const binary = stubBinary(`
pwd -P >> "${log}/cwds"
if [ "$1" = "--version" ]; then echo "1.5.32"; exit 0; fi
if [ "$1" = "models" ]; then echo "gemini-4-neon-high"; exit 0; fi
exit 9`);
    new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).preflight();
    const cwds = readFileSync(join(log, "cwds"), "utf8").trim().split("\n");
    expect(cwds).toHaveLength(2);
    expect(cwds[0]).toBe(cwds[1]);
    expect(cwds[0]).not.toBe(process.cwd());
    expect(existsSync(cwds[0])).toBe(false);
  });

  test("warns when agy does not list the slug it will be asked for, and stays quiet when it does", () => {
    const warnings: string[] = [];
    const binary = signedIn();
    new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary, warn: (l) => warnings.push(l) }).preflight();
    expect(warnings).toEqual([]);
    new AntigravityProvider({ model: "gemini-4-neon", effort: "medium", binary, warn: (l) => warnings.push(l) }).preflight();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("gemini-4-neon-medium");
  });
});

describe("getProvider", () => {
  test("builds the adapter for a local (subscription) run, which is always the signed-in agy", () => {
    const provider = getProvider("antigravity", { model: "gemini-4-neon", dryRun: false, effort: "low", auth: "subscription" });
    expect(provider.name).toBe("antigravity");
    expect(provider.auth).toBe("subscription");
    expect(typeof provider.setEffort).toBe("function");
  });

  test("refuses a run outside wachiman local: there is no Gemini API route in CI", () => {
    expect(() => getProvider("antigravity", { model: "gemini-4-neon", dryRun: false, effort: "low" })).toThrow(UnknownProviderError);
    expect(() => getProvider("antigravity", { model: "gemini-4-neon", dryRun: false, effort: "low" })).toThrow("only in `wachiman local`");
  });
});

const update = (step_index: number, step_type = "tool", state = "DONE", extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event: "step_update", step_update: { step_index, step_type, state, ...extra } });
const parallel = [
  update(1, "agent_response"),
  ...[2, 3, 4].map((i) => update(i, "tool", "ACTIVE")),
  update(3),
  update(3),
  update(2),
  update(4),
].join("\n");

function cappedProvider(close: string, init = '{"event":"init","conversation_id":"c1"}', firstStepExtra: Record<string, unknown> = {}) {
  const binary = stubBinary(`input=$(cat)
id=$(${flagValue("--conversation")})
if [ -z "$id" ]; then
  echo '${init}'
  echo '${parallel}'
  sleep 0.05
  printf '%s' '{"event":"step_'
  sleep 0.02
  echo 'update","step_update":{"step_index":5,"step_type":"agent_response","state":"DONE"${
    Object.keys(firstStepExtra).length > 0 ? `,${JSON.stringify(firstStepExtra).slice(1, -1)}` : ""
  }}}'
  echo '${update(6)}'
  sleep 0.3
  exit 1
fi
[ "$id" = c1 ] || exit 2
echo "$input" | grep -q 'Your reading time is over' || exit 3
echo "$input" | grep -q 'the prompt' && exit 4
grep -Fq 'read_file(*)' "$(${flagValue("--settings")})" || exit 5
${close}`);
  return new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary });
}

const capped = {
  ...request,
  maxTurns: 1,
  outputSchema: { type: "object", required: ["findings"], properties: { findings: { type: "array" } } },
};

describe("Antigravity reading turns and live budget cap", () => {
  test("resumes after the allowed reading turn including three parallel reads, using cumulative conversation usage", async () => {
    const result = await cappedProvider(`echo '${SUCCESS_LINE()}'`).run(capped);
    expect(result.terminalReason).toBe("success");
    expect(result.structuredOutput).toEqual({ findings: [] });
    expect(result.turns).toBe(5);
    expect(result.costKnown).toBe(true);
    expect(result.usage?.input).toBe(10418);
    expect(result.costUsd).toBeCloseTo(
      costOf({ input_tokens: 10418, output_tokens: 589, cache_read_tokens: 8113 }, PRICES["gemini-4-neon"]),
      10,
    );
  });

  test("parallel reads at the cap keep the original answer and accounting", async () => {
    const binary = stubBinary(`cat >/dev/null
echo '${parallel}'
sleep 0.05
echo '${SUCCESS_LINE()}'`);
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run(capped);
    expect(result.terminalReason).toBe("success");
    expect(result.turns).toBe(3);
    expect(result.costKnown).toBe(true);
  });

  test("retries one schema miss without double-counting cumulative usage", async () => {
    const result = await cappedProvider(`if [ -f tried ]; then
echo "$input" | grep -q 'not accepted' || exit 1
echo '{"event":"result","result":{"status":"SUCCESS","response":"Answer {\\"findings\\":[]}","usage":{"input_tokens":12000,"output_tokens":700,"cache_read_tokens":9000}}}'
else
touch tried
echo '${SUCCESS_LINE().replace('"findings":[]', '"wrong":[]')}'
fi`).run(capped);
    expect(result.structuredOutput).toEqual({ findings: [] });
    expect(result.turns).toBe(6);
    expect(result.costKnown).toBe(true);
    expect(result.usage).toEqual({ input: 12000, output: 700, cacheRead: 9000, cacheWrite: 0 });
  });

  test("enforces maxBudgetUsd on the next reading turn and recovers the answer cleanly", async () => {
    // 500_000 uncached input tokens at $3/MTok = $1.50, exceeding maxBudgetUsd: 1.0 when turn 2 starts.
    const result = await cappedProvider(`echo '${SUCCESS_LINE()}'`, '{"event":"init","conversation_id":"c1"}', {
      usage: { input_tokens: 500_000, output_tokens: 1000, cache_read_tokens: 0 },
    }).run({ ...capped, maxTurns: 40, maxBudgetUsd: 1.0 });
    expect(result.terminalReason).toBe("success");
    expect(result.isError).toBe(false);
    expect(result.structuredOutput).toEqual({ findings: [] });
    expect(result.costKnown).toBe(true);
  });

  test("does not kill a call that reaches maxBudgetUsd if it finishes without another reading turn", async () => {
    const binary = stubBinary(`cat >/dev/null
echo '{"event":"init","conversation_id":"c1"}'
echo '${update(1, "agent_response", "DONE", { usage: { input_tokens: 500_000, output_tokens: 1000, cache_read_tokens: 0 } })}'
echo '${SUCCESS_LINE()}'`);
    const result = await new AntigravityProvider({ model: "gemini-4-neon", effort: "high", binary }).run({
      ...capped,
      maxTurns: 40,
      maxBudgetUsd: 1.0,
    });
    expect(result.terminalReason).toBe("success");
    expect(result.structuredOutput).toEqual({ findings: [] });
  });

  test("reports terminalReason budget and preserves captured step usage when budget recovery fails", async () => {
    const result = await cappedProvider("exit 1", '{"event":"init","conversation_id":"c1"}', {
      usage: { input_tokens: 500_000, output_tokens: 1000, cache_read_tokens: 0 },
    }).run({ ...capped, maxTurns: 40, maxBudgetUsd: 1.0 });
    expect(result.terminalReason).toBe("budget");
    expect(result.isError).toBe(true);
    expect(result.costKnown).toBe(false);
    expect(result.usage?.input).toBe(500_000);
    expect(result.costUsd).toBeGreaterThan(1.5);
  });

  test("failed closings keep the cap", async () => {
    for (const close of [
      "exit 1",
      `echo '${SUCCESS_LINE().replace('"findings":[]', '"wrong":[]')}'`,
      `echo '${update(1)}'
echo '${update(2, "model")}'
echo '${update(3)}'
sleep 0.3
echo '${SUCCESS_LINE()}'`,
    ]) {
      const result = await cappedProvider(close).run(capped);
      expect(result.terminalReason).toBe("turns");
      expect(result.structuredOutput).toBeUndefined();
    }
  });

  test("needs time, a schema and an id to resume", async () => {
    for (const [req, init] of [
      [{ ...capped, timeoutMs: 5000 }, undefined],
      [{ ...capped, outputSchema: undefined }, undefined],
      [capped, '{"event":"init"}'],
    ] as const) {
      expect((await cappedProvider("kill -TERM $$", init).run(req)).terminalReason).toBe("turns");
    }
  });

  test("an interrupt while closing stops the review", async () => {
    for (const signal of ["INT", "TERM"]) await expect(cappedProvider(`kill -${signal} $$`).run(capped)).rejects.toThrow(`SIG${signal}`);
  });
});
