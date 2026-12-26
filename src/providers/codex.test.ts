import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync as mkdtempRaw,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKED_SITE_SCHEMA, K9_SCHEMA, SCHEMA, THREAD_SCHEMA, THREAD_SCHEMA_WITH_MEMORY } from "../engine";
import {
  buildChildEnv,
  buildCodexArgs,
  CODEX_CONTRACT_FINDING_NOTE,
  codexEffort,
  CodexProvider,
  costOf,
  createCommandCounter,
  DISABLED_FEATURES,
  EFFORT_FAMILIES,
  leaksKey,
  lendSignIn,
  LOCAL_CONFIG,
  returnSignIn,
  strictSchema,
  locatePrompt,
  parsePrice,
  PRICES,
  prettyModel,
  readEvents,
  tokenUsageOf,
  withSignInLock,
} from "./codex";
import { codexSignInHome, DEFAULT_MODELS, getProvider, PROVIDER_NAMES } from "./index";
import { InterruptedError } from "./claude-code";
import { explicitConfig } from "../test-config";

const temps: string[] = [];
const mkdtempSync = (prefix: string) => {
  const dir = mkdtempRaw(prefix);
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("buildCodexArgs", () => {
  const args = buildCodexArgs({ model: "gpt-6.1-sol", workDir: "/w", schemaFile: "/s.json", lastMessageFile: "/o.txt" });
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  const configs = args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));

  test("runs read-only, never asks for approval, and reads no user config, rules or session files", () => {
    expect(args[0]).toBe("exec");
    expect(after("--sandbox")).toBe("read-only");
    expect(configs).toContain('approval_policy="never"');
    for (const flag of ["--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--json"]) {
      expect(args).toContain(flag);
    }
  });

  test("closes every network path and keeps the environment out of the model's shell", () => {
    expect(configs).toContain('web_search="disabled"');
    expect(configs).toContain('shell_environment_policy.inherit="none"');
    expect(configs).toContain("agents.enabled=false");
    const disabled = args.flatMap((a, i) => (args[i - 1] === "--disable" ? [a] : []));
    expect(disabled).toEqual([...DISABLED_FEATURES]);
    for (const f of [
      "browser_use",
      "computer_use",
      "multi_agent",
      "hooks",
      "plugins",
      "shell_snapshot",
      "unified_exec",
      "unified_exec_tty",
      "daemon_auto_start",
      "daemon_updates",
      "plugin_sharing",
      "system_proxy_fallback",
      "mcp_connection_sharing",
    ]) {
      expect(disabled).toContain(f);
    }
  });

  test("clamps max effort per model family and leaves unknown models unchanged", () => {
    expect(EFFORT_FAMILIES.sol).not.toContain("max");
    expect(EFFORT_FAMILIES.astra).toContain("max");
    expect(codexEffort("gpt-6.1-sol", "max")).toBe("xhigh");
    expect(codexEffort("gpt-6.2-sol", "max")).toBe("xhigh");
    expect(codexEffort("gpt-5.3-codex", "max")).toBe("xhigh");
    expect(codexEffort("gpt-6.3-astra", "max")).toBe("max");
    expect(codexEffort("gpt-6-astra", "max")).toBe("max");
    expect(codexEffort("o3", "max")).toBe("max");
    expect(codexEffort("gpt-6.1-sol", "high")).toBe("high");
  });

  test("starts in the scratch work directory, with the schema, and the prompt on stdin", () => {
    expect(after("--cd")).toBe("/w");
    expect(after("--output-schema")).toBe("/s.json");
    expect(after("--output-last-message")).toBe("/o.txt");
    expect(args.at(-1)).toBe("-");
    expect(configs.some((c) => c.startsWith("model_reasoning_effort"))).toBe(false);
  });

  test("receives the shared effort setting through getProvider", () => {
    expect(getProvider("codex", { model: "gpt-6.1-sol", dryRun: false, effort: "medium" }).name).toBe("codex");
  });

  test("passes a reasoning effort only when set, clamped to the model family", () => {
    const withEffort = buildCodexArgs({ model: "m", workDir: "/w", lastMessageFile: "/o", reasoningEffort: "high" });
    expect(withEffort).toContain('model_reasoning_effort="high"');
    expect(withEffort).not.toContain("--output-schema");
    const sol = buildCodexArgs({ model: "gpt-6.1-sol", workDir: "/w", lastMessageFile: "/o", reasoningEffort: "max" });
    expect(sol).toContain('model_reasoning_effort="xhigh"');
    const astra = buildCodexArgs({ model: "gpt-6.3-astra", workDir: "/w", lastMessageFile: "/o", reasoningEffort: "max" });
    expect(astra).toContain('model_reasoning_effort="max"');
  });
});

describe("the child environment", () => {
  const env = buildChildEnv(
    {
      PATH: "/usr/bin",
      HOME: "/home/runner",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      CI: "true",
      OPENAI_API_KEY: "sk-proj-test",
      OPENAI_BASE_URL: "https://evil.invalid",
      CODEX_HOME: "/home/runner/.codex",
      GH_TOKEN: "ghs_x",
      GITHUB_TOKEN: "ghs_y",
      HTTPS_PROXY: "http://evil.invalid:3128",
      NODE_OPTIONS: "--require /tmp/evil.js",
      ANTHROPIC_API_KEY: "sk-ant-x",
    },
    { home: "/scratch/home", codexHome: "/scratch/codex-home" },
  );

  test("keeps only the allowlist, with the adapter's own homes and the key as CODEX_API_KEY", () => {
    expect(env).toEqual({
      PATH: "/usr/bin",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      CI: "true",
      HOME: "/scratch/home",
      CODEX_HOME: "/scratch/codex-home",
      CODEX_API_KEY: "sk-proj-test",
    });
  });
});

describe("prices and cost", () => {
  test("cache writes are billed at their own rate, which replaces the input rate", () => {
    const usage = { input_tokens: 1_000_000, cached_input_tokens: 400_000, cache_write_input_tokens: 100_000, output_tokens: 0 };
    // 0.5M x $2 + 0.4M x $0.10 + 0.1M x $5 = 1.0 + 0.04 + 0.5
    expect(costOf(usage, { input: 2, cachedInput: 0.1, output: 10, cacheWrite: 5 })).toBeCloseTo(1.54, 6);
  });

  test("a price without a cache-write rate assumes 2.5 times input, and the built-in table holds only confirmed list prices", () => {
    const usage = { input_tokens: 1_000_000, cache_write_input_tokens: 1_000_000, output_tokens: 0 };
    expect(costOf(usage, { input: 2, cachedInput: 0.1, output: 10 })).toBeCloseTo(5, 6);
    expect(Object.keys(PRICES).sort()).toEqual(["gpt-6-sol", "gpt-6.1-sol"]);
    for (const model of ["gpt-6.1-sol", "gpt-6-sol"]) {
      expect(Object.hasOwn(PRICES, model)).toBe(true);
      expect(PRICES[model].cacheWrite).toBe(5);
      expect(PRICES[model].input).toBeGreaterThan(0);
      expect(PRICES[model].cachedInput).toBeGreaterThanOrEqual(0);
      expect(PRICES[model].output).toBeGreaterThan(0);
    }
    for (const model of ["gpt-6.2-sol", "gpt-5.6-sol", "gpt-5.4", "gpt-5.3-codex", "gpt-6.3-astra", "gpt-6-astra"]) {
      expect(Object.hasOwn(PRICES, model)).toBe(false);
    }
    // No writes: the old formula, unchanged.
    expect(costOf({ input_tokens: 1_000_000, output_tokens: 0 }, { input: 2, cachedInput: 0.1, output: 10 })).toBeCloseTo(2, 6);
  });

  test("the price override takes an optional fourth field and still takes three", () => {
    expect(parsePrice("2,0.1,10,5")).toEqual({ input: 2, cachedInput: 0.1, output: 10, cacheWrite: 5 });
    expect(parsePrice("2,0.1,10")).toEqual({ input: 2, cachedInput: 0.1, output: 10 });
    expect(() => parsePrice("1,2,3,4,5")).toThrow("WACHIMAN_PRICE_PER_MTOK");
  });

  test("cached input is billed at its own price; reasoning is inside output", () => {
    const usage = { input_tokens: 1_000_000, cached_input_tokens: 400_000, output_tokens: 100_000 };
    // 0.6M × $2 + 0.4M × $0.10 + 0.1M × $10 = 1.2 + 0.04 + 1.0
    expect(costOf(usage, { input: 2, cachedInput: 0.1, output: 10 })).toBeCloseTo(2.24, 6);
  });

  test("parses an override and rejects a malformed one", () => {
    expect(parsePrice("1.25, 0.125, 10")).toEqual({ input: 1.25, cachedInput: 0.125, output: 10 });
    expect(() => parsePrice("1,2")).toThrow("WACHIMAN_PRICE_PER_MTOK");
    expect(() => parsePrice("a,b,c")).toThrow("WACHIMAN_PRICE_PER_MTOK");
  });
});

const reconnect = '{"type":"error","message":"Reconnecting... 1/3 (stream disconnected before completion)"}';
const recoveredTurn = [
  '{"type":"turn.started"}',
  reconnect,
  '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"{}"}}',
  '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":10}}',
].join("\n");

describe("readEvents", () => {
  test("a completed turn clears reconnect notices even without a usage report", () => {
    expect(readEvents(recoveredTurn)).toMatchObject({ failure: null, usage: { input_tokens: 100, output_tokens: 10 } });
    expect(readEvents([reconnect, '{"type":"turn.completed"}'].join("\n"))).toMatchObject({ failure: null, completedTurns: 0 });
  });

  test("the latest failure survives until completion while usage accumulates across turns", () => {
    const unfinished = [recoveredTurn, '{"type":"turn.started"}', reconnect, reconnect.replace("1/3", "2/3")].join("\n");
    const usage = { input_tokens: 100, output_tokens: 10 };
    expect(readEvents(unfinished)).toMatchObject({ failure: "Reconnecting... 2/3 (stream disconnected before completion)", usage });
    const failed = unfinished + '\n{"type":"turn.failed","error":{"message":"connection lost"}}';
    expect(readEvents(failed)).toMatchObject({ failure: "connection lost", usage });
    expect(readEvents(failed + '\n{"type":"error","message":"offline"}').failure).toBe("offline");
    expect(readEvents(failed + "\n" + recoveredTurn)).toMatchObject({ failure: null, usage: { input_tokens: 200, output_tokens: 20 } });
  });

  // The shape of `codex exec --json` output, as recorded from Codex 0.153.4.
  const stream = [
    '{"type":"thread.started","thread_id":"t"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"i1","type":"command_execution","command":"cat a.ts","exit_code":0}}',
    '{"type":"item.completed","item":{"id":"i2","type":"command_execution","command":"rg x","exit_code":0}}',
    '{"type":"item.completed","item":{"id":"i3","type":"agent_message","text":"{}"}}',
    '{"type":"turn.completed","usage":{"input_tokens":39761,"cached_input_tokens":25728,"cache_write_input_tokens":0,"output_tokens":241,"reasoning_output_tokens":0}}',
  ].join("\n");

  test("totals usage and counts commands", () => {
    expect(readEvents(stream)).toEqual({
      threadId: "t",
      completed: true,
      usage: { input_tokens: 39761, cached_input_tokens: 25728, cache_write_input_tokens: 0, output_tokens: 241 },
      commands: 2,
      failure: null,
      completedTurns: 1,
    });
  });

  test("keeps cache_write_input_tokens and sums it over turns, then maps it without overlap", () => {
    const turn = (i: number, c: number, w: number, o: number) =>
      `{"type":"turn.completed","usage":{"input_tokens":${i},"cached_input_tokens":${c},"cache_write_input_tokens":${w},"output_tokens":${o},"reasoning_output_tokens":0}}`;
    const events = readEvents([turn(1000, 600, 300, 10), turn(500, 100, 50, 5)].join("\n"));
    expect(events.usage).toEqual({ input_tokens: 1500, cached_input_tokens: 700, cache_write_input_tokens: 350, output_tokens: 15 });
    expect(events.completedTurns).toBe(2);
    expect(tokenUsageOf(events.usage)).toEqual({ input: 450, output: 15, cacheRead: 700, cacheWrite: 350 });
    // A write count larger than what is left of the input is clamped, never negative.
    expect(tokenUsageOf({ input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 90, output_tokens: 1 })).toEqual({
      input: 0,
      output: 1,
      cacheRead: 80,
      cacheWrite: 20,
    });
  });

  test("reports a failed turn", () => {
    const failed = '{"type":"error","message":"model not found"}\n{"type":"turn.failed","error":{"message":"The model is not supported"}}';
    expect(readEvents(failed).failure).toBe("The model is not supported");
  });

  test("ignores a truncated trailing JSON line only when the stream was cut off", () => {
    const truncated = '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n{"type":"item.started","item":{"id":"c1"';
    expect(readEvents(truncated, { allowTruncatedTail: true })).toMatchObject({ completedTurns: 1, commands: 0, failure: null });
    expect(() => readEvents(truncated)).toThrow();
  });

  test("still throws on a malformed complete JSON record in the middle or on a normal exit", () => {
    const middle = [
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
      '{"type":"item.completed","item":',
      '{"type":"thread.started"}',
    ].join("\n");
    expect(() => readEvents(middle)).toThrow();
    expect(() => readEvents(middle, { allowTruncatedTail: true })).toThrow();
    const malformedLastLine = '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n{"broken":\n';
    expect(() => readEvents(malformedLastLine, { allowTruncatedTail: true })).toThrow();
  });
});

describe("createCommandCounter", () => {
  const started = (id?: string) =>
    JSON.stringify({
      type: "item.started",
      item: { ...(id === undefined ? {} : { id }), type: "command_execution", command: "cat a.ts" },
    });
  const completed = (id?: string) =>
    JSON.stringify({
      type: "item.completed",
      item: { ...(id === undefined ? {} : { id }), type: "command_execution", command: "cat a.ts", exit_code: 0 },
    });

  test("counts unique commands across arbitrary chunk splits and dedupes started/completed by item id", () => {
    const stream = [
      '{"type":"thread.started","thread_id":"t"}',
      started("c1"),
      completed("c1"),
      started("c2"),
      completed("c2"),
      '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"{}"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
    ].join("\n");
    for (const sizes of [[1], [2, 3, 5], [stream.length]]) {
      const counter = createCommandCounter();
      let offset = 0;
      let i = 0;
      let last = 0;
      while (offset < stream.length) {
        const size = sizes[i++ % sizes.length];
        last = counter.push(stream.slice(offset, offset + size));
        offset += size;
      }
      expect(last).toBe(2);
      expect(counter.count).toBe(2);
      expect(counter.flush()).toBe(2);
    }
  });

  test("reports the count incrementally on the started event of a new command", () => {
    const counter = createCommandCounter();
    expect(counter.push(`${started("c1")}\n`)).toBe(1);
    expect(counter.push(`${completed("c1")}\n`)).toBe(1);
    expect(counter.push(`${started("c2")}\n`)).toBe(2);
    expect(counter.push(`${completed("c2")}\n`)).toBe(2);
    expect(counter.push(`${started("c3")}\n`)).toBe(3);
  });

  test("counts commands without an item id on item.completed, never both events", () => {
    const counter = createCommandCounter();
    expect(counter.push(`${started()}\n`)).toBe(0);
    expect(counter.push(`${completed()}\n`)).toBe(1);
    expect(counter.push(`${completed()}\n`)).toBe(2);
  });

  test("ignores non-JSON and malformed lines and waits for a partial trailing line", () => {
    const noise = ["not json", "  plain text", "{broken", "", '{"type":"item.completed","item":{"id":"m","type":"agent_message"}}'];
    const counter = createCommandCounter();
    expect(counter.push(`${noise.join("\n")}\n${started("c1")}\n${completed("c1")}\n${started("c2").slice(0, 20)}`)).toBe(1);
    expect(counter.count).toBe(1);
    expect(counter.flush()).toBe(1);

    const line = completed("c2");
    const split = 10;
    const next = createCommandCounter();
    expect(next.push(`${started("c1")}\n${line.slice(0, split)}`)).toBe(1);
    expect(next.push(`${line.slice(split)}\n`)).toBe(2);
  });

  test("flush processes a complete final line that lacked a newline", () => {
    const counter = createCommandCounter();
    expect(counter.push(started("c1"))).toBe(0);
    expect(counter.flush()).toBe(1);
    expect(counter.flush()).toBe(1);
  });
});

test("locatePrompt points the model at the head and forbids running it", () => {
  const text = locatePrompt("Review pr.json", "/runner/head", ["/tmp/scratch"]);
  expect(text).toContain("checked out at /runner/head");
  expect(text).toContain("under /tmp/scratch");
  expect(text).toContain("never build, test or run");
  expect(text).not.toContain(CODEX_CONTRACT_FINDING_NOTE);
  expect(text).toEndWith("Review pr.json");
});

test("CodexProvider rejects split system/prefix requests", async () => {
  const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false });
  await expect(
    provider.run({
      systemPrompt: "sys",
      sharedPrefix: "prefix",
      taskSuffix: "suffix",
      cwd: "/runner/head",
      addDirs: [],
      allowedTools: ["read"],
      maxBudgetUsd: 1,
      promptViaStdin: true,
    }),
  ).rejects.toThrow("does not support split");
});

test("locatePrompt adds the contract-to-finding reminder only when withContracts is set", () => {
  const text = locatePrompt("Review pr.json", "/runner/head", [], { withContracts: true });
  expect(text).toContain(CODEX_CONTRACT_FINDING_NOTE);
  expect(text).toEndWith("\n\nReview pr.json");
});

test("leaksKey catches the job's key and any OpenAI-shaped key", () => {
  const key = "sk-proj-SyntheticSyntheticSynthetic0123456789";
  expect(leaksKey([`oops ${key}`], key)).toBe(true);
  expect(leaksKey(["sk-svcacct-AnotherSyntheticValue0123456789abc"], key)).toBe(true);
  expect(leaksKey(["the guard matches `sk-` literally"], key)).toBe(false);
  expect(leaksKey([Buffer.from(key, "utf8").toString("base64")], key)).toBe(true);
  expect(leaksKey([[...key].reverse().join("")], key)).toBe(true);
  expect(leaksKey([`${key.slice(0, 12)}\n${key.slice(12)}`], key)).toBe(true);
});

test("prettyModel", () => {
  expect(prettyModel("gpt-6.1-sol")).toBe("GPT-6.1 Sol");
  expect(prettyModel("gpt-6-luna")).toBe("GPT-6 Luna");
  expect(prettyModel("o9")).toBe("o9");
});

/** A stand-in for the `codex` binary: a shell script, so nothing leaves the machine. */
function stubBinary(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "stub-codex-"));
  const path = join(dir, "codex");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** The value after a flag in the stub's "$@", in shell. */
const flagValue = (flag: string) => `prev=""; for a in "$@"; do if [ "$prev" = "${flag}" ]; then echo "$a"; fi; prev="$a"; done`;

describe("CodexProvider with a stub binary", () => {
  const request = {
    prompt: "the prompt",
    cwd: "/runner/head",
    addDirs: ["/tmp/d"],
    allowedTools: ["read" as const, "grep" as const],
    maxBudgetUsd: 0.5,
    outputSchema: { type: "object" },
    promptViaStdin: true,
  };

  const capped = {
    ...request,
    maxTurns: 1,
    outputSchema: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } },
  };
  function closingStub(body: string, beforeCap = "") {
    const dir = mkdtempSync(join(tmpdir(), "codex-close-"));
    temps.push(dir);
    const binary = stubBinary(`
out=$(${flagValue("--output-last-message")})
echo "$CODEX_HOME" >> "${dir}/homes"
echo "$*" >> "${dir}/args"
cat >> "${dir}/input"
case " $* " in
  *" resume abc-123 - "*) test -f "$CODEX_HOME/session" || exit 1 ;;
  *)
    echo synthetic > "$CODEX_HOME/session"
    ${beforeCap}
    echo '{"type":"thread.started","thread_id":"abc-123"}'
    echo '{"type":"turn.completed","usage":{"input_tokens":40,"output_tokens":4}}'
    echo '{"type":"item.completed","item":{"type":"command_execution","id":"a"}}'
    echo '{"type":"item.started","item":{"type":"command_execution","id":"b"}}'
    exec sleep 3 ;;
esac
${body}`);
    const read = (file: string) => readFileSync(join(dir, file), "utf8").trim();
    return {
      binary,
      read,
      check: (count: number) => {
        const homes = read("homes").split("\n");
        expect(homes).toHaveLength(count);
        expect(new Set(homes).size).toBe(1);
        expect(existsSync(homes[0])).toBe(false);
      },
    };
  }
  const completed = `echo '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":10}}'`;
  test("resumes only the capped thread, corrects a schema miss and keeps the last cumulative usage", async () => {
    const signInHome = mkdtempSync(join(tmpdir(), "codex-login-"));
    temps.push(signInHome);
    writeFileSync(join(signInHome, "auth.json"), '{"token":"old"}');
    const stub = closingStub(`
if [ ! -f "$CODEX_HOME/retry" ]; then
  touch "$CODEX_HOME/retry"
  echo '{"answer":false}' > "$out"
  echo '{"token":"middle"}' > "$CODEX_HOME/auth.json"
else
  grep -q old "${signInHome}/auth.json" || exit 1
  echo '{"token":"final"}' > "$CODEX_HOME/auth.json"
  echo '{"answer":"ok"}' > "$out"
  echo '{"type":"turn.completed","usage":{"input_tokens":160,"output_tokens":16}}'
  exit 0
fi
${completed}`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: stub.binary, signInHome }).run(capped);
    expect(result).toMatchObject({
      terminalReason: "success",
      isError: false,
      structuredOutput: { answer: "ok" },
      usage: { input: 160, output: 16 },
      costKnown: false,
    });
    stub.check(3);
    expect(readFileSync(join(signInHome, "auth.json"), "utf8").trim()).toBe('{"token":"final"}');
    expect(stub.read("input")).toContain("do not call any tool");
    expect(stub.read("input")).toContain("not accepted");
    for (const args of stub.read("args").split("\n")) {
      expect(args).not.toContain("--ephemeral");
      if (args.includes(" resume ")) expect(args).toContain("--disable shell_tool");
      for (const flag of ["--sandbox read-only", "--output-schema", "--ignore-user-config", "--ignore-rules", "--disable hooks"])
        expect(args).toContain(flag);
    }
  });
  for (const [reason, body, runs] of [
    [
      "command",
      `echo '{"type":"item.started","item":{"type":"command_execution"}}'
echo '{"answer":"ignore"}' > "$out"
${completed}`,
      2,
    ],
    ["malformed stream", "echo '{broken'", 2],
    ["bad schema", `echo '{"answer":false}' > "$out"; ${completed}`, 3],
    ["missing completion", `echo '{"answer":"ignore"}' > "$out"`, 2],
    ["process failure", "exit 1", 2],
    ["kill", "kill -9 $$", 2],
  ] as const) {
    test(`closing stops on ${reason}, preserves turns and removes the session`, async () => {
      const stub = closingStub(body);
      const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: stub.binary }).run(capped);
      expect(result).toMatchObject({ terminalReason: "turns", isError: true, costKnown: false, errorText: "command limit reached (1)" });
      expect(result.structuredOutput).toBeUndefined();
      stub.check(runs);
    });
  }

  test("an answer file left by the capped run is not taken as the closing answer", async () => {
    const stub = closingStub(completed, `echo '{"answer":"stale"}' > "$out"`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: stub.binary }).run(capped);
    expect(result).toMatchObject({ terminalReason: "turns", isError: true });
    stub.check(3);
  });

  for (const signal of ["INT", "TERM"]) {
    test(`SIG${signal} during closing interrupts the review and removes the session`, async () => {
      const stub = closingStub(`kill -${signal} $$`);
      await expect(
        new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: stub.binary }).run(capped),
      ).rejects.toBeInstanceOf(InterruptedError);
      stub.check(2);
    });
  }
  for (const [signal, owned] of [
    ["INT", true],
    ["INT", false],
    ["TERM", false],
    ["HUP", false],
  ] as const) {
    test(`a SIG${signal} sent only to Wachiman ${owned ? "is left to the caller that handles it" : "still ends the process"}`, () => {
      const stub = closingStub(`kill -${signal} "$PPID"; exec sleep 3`);
      const child = Bun.spawnSync([
        process.execPath,
        "-e",
        `
        import {CodexProvider} from ${JSON.stringify(join(import.meta.dir, "codex.ts"))};
        import {InterruptedError} from ${JSON.stringify(join(import.meta.dir, "claude-code.ts"))};
        if (${owned}) process.on("SIG${signal}", () => {});
        try {
          await new CodexProvider({model:"gpt-6.1-sol",requireApiKey:false,binary:${JSON.stringify(stub.binary)}}).run(${JSON.stringify(capped)});
        } catch(error) { if(error instanceof InterruptedError) process.exit(7); }
        process.exit(1);
      `,
      ]);
      if (owned) expect(child.exitCode).toBe(7);
      else expect(child.signalCode).toBe(`SIG${signal}`);
      stub.check(2);
    });
  }
  test("a timed-out call deletes the scratch home", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-timeout-"));
    temps.push(dir);
    const binary = stubBinary(`echo "$CODEX_HOME" > "${dir}/home"; touch "$CODEX_HOME/session"; exec sleep 3`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run({ ...capped, timeoutMs: 300 });
    expect(result.terminalReason).toBe("timeout");
    expect(existsSync(readFileSync(join(dir, "home"), "utf8").trim())).toBe(false);
  });
  test("time spent before the command cap comes out of the closing allowance", async () => {
    const stub = closingStub("exit 1", "sleep 0.1");
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: stub.binary }).run({
      ...capped,
      timeoutMs: 20_050,
    });
    expect(result.terminalReason).toBe("turns");
    expect(stub.read("args")).not.toContain("--ephemeral");
    stub.check(1);
  });
  test("a short deadline keeps the call ephemeral and skips closing", async () => {
    const stub = closingStub("exit 1");
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: stub.binary }).run({
      ...capped,
      timeoutMs: 10_000,
    });
    expect(result.terminalReason).toBe("turns");
    expect(stub.read("args")).toContain("--ephemeral");
    stub.check(1);
  });
  test("a dry run with an external home never persists a thread", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "codex-dry-"));
    const binary = stubBinary(`cat >/dev/null
case " $* " in *" --ephemeral "*) ;; *) exit 1 ;; esac
echo '{"type":"thread.started","thread_id":"abc-123"}'
echo '{"type":"item.completed","item":{"type":"command_execution","id":"a"}}'
echo '{"type":"item.started","item":{"type":"command_execution","id":"b"}}'`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, codexHome }).run(capped);
    expect(result.terminalReason).toBe("turns");
    expect(readdirSync(codexHome)).toEqual([]);
  });

  for (const status of [0, 1]) {
    test(`a reconnect followed by completion keeps the answer and respects exit status ${status}`, async () => {
      const binary = stubBinary(`
out=$(${flagValue("--output-last-message")})
cat >/dev/null
echo '{}' > "$out"
printf '%s\\n' '${recoveredTurn}'
exit ${status}`);
      const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run(request);
      expect(result).toMatchObject({
        structuredOutput: {},
        isError: status !== 0,
        terminalReason: status === 0 ? "success" : "error",
        usage: { input: 100, output: 10 },
        costKnown: true,
      });
    });
  }

  for (const [ending, failure] of [
    ["exit 0", '{"type":"turn.failed","error":{"message":"usage_limit_reached"}}'],
    ["kill -9 $$", '{"type":"error","message":"usage_limit_reached"}'],
  ]) {
    test(`an unfinished turn preserves the last failure despite an older answer (${ending})`, async () => {
      const binary = stubBinary(`
out=$(${flagValue("--output-last-message")})
cat >/dev/null
echo '{}' > "$out"
printf '%s\\n' '${recoveredTurn}' '${reconnect}' '${failure}' '{"type":"turn.started"}'
${ending}`);
      const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run(request);
      expect(result).toMatchObject({
        structuredOutput: {},
        isError: true,
        terminalReason: "error",
        errorText: "usage_limit_reached",
        providerError: "billing",
        usage: { input: 100, output: 10 },
      });
    });
  }

  test("maps the events and the last message, runs outside the head, and strips GitHub tokens", async () => {
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.164.0"; exit 0; fi
out=$(${flagValue("--output-last-message")})
stdin=$(cat)
case "$stdin" in *"checked out at /runner/head"*"the prompt") located=yes ;; *) located=no ;; esac
printf '{"located":"%s","cwd":"%s","home":"%s","token":"%s","key":"%s"}' "$located" "$(pwd)" "$HOME" "$GH_TOKEN" "$CODEX_API_KEY" > "$out"
echo '{"type":"item.completed","item":{"type":"command_execution"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1000000,"cached_input_tokens":0,"output_tokens":0}}'`);
    process.env.GH_TOKEN = "must-not-reach-the-child";
    process.env.OPENAI_API_KEY = "sk-proj-test";
    const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: true, binary });
    provider.preflight();
    expect(provider.modelLabel()).toBe("GPT-6.1 Sol via Codex 0.164.0");
    const result = await provider.run(request);
    const out = result.structuredOutput as Record<string, string>;
    expect(out.located).toBe("yes");
    expect(out.cwd).toContain("wachiman-review-codex-");
    expect(out.cwd).not.toBe("/runner/head");
    expect(out.home).toContain("wachiman-review-codex-");
    expect(out.token).toBe("");
    expect(out.key).toBe("sk-proj-test");
    expect(result).toMatchObject({ costUsd: 2, turns: 2, terminalReason: "success", isError: false });
    expect(result.model).toBe("gpt-6.1-sol");
    expect(result.usage).toEqual({ input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0 });
    delete process.env.GH_TOKEN;
    delete process.env.OPENAI_API_KEY;
  });

  test("an answer that is not the schema's JSON is an error", async () => {
    const binary = stubBinary(
      `out=$(${flagValue("--output-last-message")}); cat >/dev/null; echo "not json" > "$out"; echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'`,
    );
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run(request);
    expect(result).toMatchObject({ isError: true, terminalReason: "error", text: "not json\n" });
  });

  test("a call that runs past the time limit ends as timeout", async () => {
    const binary = stubBinary("cat >/dev/null; sleep 5");
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, timeoutMs: 200 }).run(request);
    expect(result).toMatchObject({ terminalReason: "timeout", isError: true, costKnown: false });
  });

  test("a stub reporting cache writes reaches the result, and a completed turn has a known cost", async () => {
    const binary = stubBinary(
      `out=$(${flagValue("--output-last-message")}); cat >/dev/null; echo '{}' > "$out"; echo '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":200,"cache_write_input_tokens":300,"output_tokens":7}}'`,
    );
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run(request);
    expect(result.usage).toEqual({ input: 500, output: 7, cacheRead: 200, cacheWrite: 300 });
    expect(result.costKnown).toBe(true);
  });

  test("a call that exits without any completed turn has an unknown cost and classified errorText", async () => {
    const binary = stubBinary(`cat >/dev/null; echo '{"type":"turn.failed","error":{"message":"You hit your usage limit"}}'; exit 1`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run(request);
    expect(result).toMatchObject({
      isError: true,
      costKnown: false,
      errorText: "You hit your usage limit",
      providerError: "billing",
    });
  });

  test("adds the contract-to-finding note on patrol schemas, and skips it on K9 prompts that leave contracts empty", async () => {
    const binary = stubBinary(`
out=$(${flagValue("--output-last-message")})
stdin=$(cat)
case "$stdin" in *"never leave an established defect only inside"*) note=yes ;; *) note=no ;; esac
printf '{"note":"%s"}' "$note" > "$out"
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'`);
    const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary });
    const schemaWithContracts = {
      type: "object",
      additionalProperties: false,
      required: ["contracts"],
      properties: { contracts: { type: "array", items: { type: "string" } } },
    };
    const patrolRes = await provider.run({ ...request, outputSchema: schemaWithContracts });
    expect((patrolRes.structuredOutput as Record<string, string>).note).toBe("yes");
    const k9Res = await provider.run({
      ...request,
      prompt: "K9 task\nReturn `contracts` and `thread_replies` as empty lists.",
      outputSchema: schemaWithContracts,
    });
    expect((k9Res.structuredOutput as Record<string, string>).note).toBe("no");
  });

  test("the request's time limit runs first when no command reaches the cap, and a timeout is not a turn stop", async () => {
    const binary = stubBinary("cat >/dev/null; sleep 5");
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, timeoutMs: 60_000 }).run({
      ...request,
      timeoutMs: 200,
      maxTurns: 3,
    });
    expect(result).toMatchObject({ terminalReason: "timeout", isError: true, costKnown: false });
    expect(result.errorText).toBeUndefined();
  });

  test("kills the child at the first command past maxTurns, keeping completed usage with unknown cost", async () => {
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
cat >/dev/null
echo '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":0,"output_tokens":7}}'
echo '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"cat a"}}'
echo '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"cat a","exit_code":0}}'
echo '{"type":"item.started","item":{"id":"c2","type":"command_execution","command":"cat b"}}'
echo '{"type":"item.completed","item":{"id":"c2","type":"command_execution","command":"cat b","exit_code":0}}'
echo '{"type":"item.started","item":{"id":"c3","type":"command_execution","command":"cat c"}}'
sleep 5`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run({
      ...request,
      maxTurns: 2,
    });
    expect(result).toMatchObject({
      terminalReason: "turns",
      isError: true,
      costKnown: false,
      errorText: "command limit reached (2)",
    });
    expect(result.usage).toEqual({ input: 1000, output: 7, cacheRead: 0, cacheWrite: 0 });
    expect(result.costUsd).toBeGreaterThan(0);
    expect(result.providerError).toBeUndefined();
  });

  test("dedupes started and completed events of one command, so two commands fit a maxTurns of two", async () => {
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
out=$(${flagValue("--output-last-message")})
cat >/dev/null
echo '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"cat a"}}'
echo '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"cat a","exit_code":0}}'
echo '{"type":"item.started","item":{"id":"c2","type":"command_execution","command":"cat b"}}'
echo '{"type":"item.completed","item":{"id":"c2","type":"command_execution","command":"cat b","exit_code":0}}'
echo '{}' > "$out"
echo '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":5}}'`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run({
      ...request,
      maxTurns: 2,
    });
    expect(result).toMatchObject({ terminalReason: "success", isError: false, costKnown: true, turns: 3 });
    expect(result.errorText).toBeUndefined();
  });

  test("flushes a final unterminated command line after stdout ends and reports the cap", async () => {
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
out=$(${flagValue("--output-last-message")})
cat >/dev/null
printf '{"type":"turn.completed","usage":{"input_tokens":1000,"output_tokens":7}}\\n'
printf '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"cat a","exit_code":0}}\\n'
printf '{"type":"item.completed","item":{"id":"c2","type":"command_execution","command":"cat b","exit_code":0}}\\n'
printf '%s' '{"type":"item.completed","item":{"id":"c3","type":"command_execution","command":"cat c","exit_code":0}}'
echo '{}' > "$out"`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary }).run({
      ...request,
      maxTurns: 2,
    });
    expect(result).toMatchObject({
      terminalReason: "turns",
      isError: true,
      costKnown: false,
      errorText: "command limit reached (2)",
    });
    expect(result.usage).toEqual({ input: 1000, output: 7, cacheRead: 0, cacheWrite: 0 });
  });

  test("a call killed by a signal after a completed turn reports unknown cost and keeps its usage", async () => {
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
out=$(${flagValue("--output-last-message")})
cat >/dev/null
echo '{}' > "$out"
echo '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":7}}'
kill -9 $$`);
    const result = await new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, timeoutMs: 60_000 }).run(request);
    expect(result).toMatchObject({ isError: true, terminalReason: "error", costKnown: false });
    expect(result.usage).toEqual({ input: 800, output: 7, cacheRead: 200, cacheWrite: 0 });
    expect(result.costUsd).toBeGreaterThan(0);
  });

  test("refuses any tool beyond reads", async () => {
    const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: "/bin/false" });
    await expect(provider.run({ ...request, allowedTools: ["shell" as never] })).rejects.toThrow("only grants reads");
  });

  test("refuses web fetch by name, before any call: --allow-web-fetch needs the Claude Code provider", async () => {
    const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: "/bin/false" });
    await expect(provider.run({ ...request, allowedTools: ["read", "webfetch"] })).rejects.toThrow("has no web fetch");
  });

  test("preflight needs a price, the binary and the key", () => {
    const binary = stubBinary('echo "codex-cli 0.164.0"');
    expect(() => new CodexProvider({ model: "gpt-unknown", requireApiKey: false, binary }).preflight()).toThrow("WACHIMAN_PRICE_PER_MTOK");
    expect(() => new CodexProvider({ model: "gpt-unknown", requireApiKey: true, binary }).preflight()).toThrow("WACHIMAN_PRICE_PER_MTOK");
    expect(() => new CodexProvider({ model: "constructor", requireApiKey: false, binary }).preflight()).toThrow(
      'No price is known for model "constructor"',
    );
    new CodexProvider({ model: "gpt-unknown", requireApiKey: false, binary, priceOverride: "1,0.1,8" }).preflight();
    expect(() => new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: "/nonexistent/codex" }).preflight()).toThrow(
      "did not run",
    );
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    expect(() => new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: true, binary }).preflight()).toThrow("OPENAI_API_KEY");
    if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  });

  test.each(["gpt-unlisted-preview", "gpt-6.2-sol", "constructor"])(
    "a subscription run with unlisted model %p warns once and reports unknown zero cost",
    async (model) => {
      const signIn = mkdtempSync(join(tmpdir(), "codex-signin-"));
      writeFileSync(join(signIn, "auth.json"), "{}");
      const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
out=$(${flagValue("--output-last-message")}); cat >/dev/null; echo '{}' > "$out"
echo '{"type":"turn.completed","usage":{"input_tokens":1000,"output_tokens":10}}'`);
      const warnings: string[] = [];
      const provider = new CodexProvider({
        model,
        requireApiKey: false,
        binary,
        signInHome: signIn,
        warn: (line) => warnings.push(line),
      });
      provider.preflight();
      provider.preflight();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(model);
      expect(warnings[0]).toContain("WACHIMAN_PRICE_PER_MTOK");
      const result = await provider.run(request);
      expect(result).toMatchObject({ isError: false, costUsd: 0, costKnown: false });
      expect(warnings).toHaveLength(1);
    },
  );
});

describe("local mode: the signed-in codex", () => {
  const request = {
    prompt: "the prompt",
    cwd: "/runner/head",
    addDirs: [],
    allowedTools: ["read" as const],
    maxBudgetUsd: 0.5,
    outputSchema: { type: "object" },
    promptViaStdin: true,
  };

  test("lends only the sign-in to a fresh Codex home, passes no key, adds the local switches, and returns a refreshed token", async () => {
    const signIn = mkdtempSync(join(tmpdir(), "codex-signin-"));
    writeFileSync(join(signIn, "auth.json"), '{"token":"old"}');
    writeFileSync(join(signIn, "AGENTS.md"), "planted instructions");
    const log = mkdtempSync(join(tmpdir(), "codex-log-"));
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
out=$(${flagValue("--output-last-message")})
cat >/dev/null
printf '%s\\n' "$@" > "${log}/args"
echo "$CODEX_HOME" > "${log}/home"
echo "key=$CODEX_API_KEY" > "${log}/key"
ls -A "$CODEX_HOME" > "${log}/ls"
cp "$CODEX_HOME/auth.json" "${log}/auth"
echo '{}' > "$out"
echo '{"token":"refreshed"}' > "$CODEX_HOME/auth.json"
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'`);
    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-proj-must-not-pass-0123456789abcdef";
    try {
      const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, signInHome: signIn });
      expect(provider.auth).toBe("subscription");
      provider.preflight();
      const result = await provider.run(request);
      expect(result.isError).toBe(false);
      const read = (name: string) => readFileSync(join(log, name), "utf8").trim();
      expect(read("home")).not.toBe(signIn);
      expect(read("home")).toContain("wachiman-review-codex-");
      expect(read("auth")).toBe('{"token":"old"}');
      expect(read("ls")).toBe("auth.json");
      expect(read("key")).toBe("key=");
      const args = read("args").split("\n");
      for (const c of LOCAL_CONFIG) expect(args).toContain(c);
      expect(args).toContain("--ephemeral");
      expect(readFileSync(join(signIn, "auth.json"), "utf8").trim()).toBe('{"token":"refreshed"}');
    } finally {
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedKey;
    }
  });

  test("the leak check matches the sign-in's own tokens, which are not key-shaped", () => {
    const signIn = mkdtempSync(join(tmpdir(), "codex-signin-"));
    writeFileSync(
      join(signIn, "auth.json"),
      JSON.stringify({ tokens: { refresh_token: "rt_abcdefghijklmnopqrstuvwxyz", account_id: "short" } }),
    );
    const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary: "/bin/false", signInHome: signIn });
    expect(provider.leaksSecret(["the token is rt_abcdefghijklmnopqrstuvwxyz"])).toBe(true);
    expect(provider.leaksSecret(["short is fine", "nothing here"])).toBe(false);
    expect(provider.leaksSecret(["sk-proj-abcdefghijklmnopqrstuvwxyz0123"])).toBe(true);
  });

  test("preflight refuses a codex that is not signed in, and needs no key", () => {
    const binary = stubBinary('echo "codex-cli 0.174.0"');
    const empty = mkdtempSync(join(tmpdir(), "codex-signin-"));
    expect(() => new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, signInHome: empty }).preflight()).toThrow(
      "codex login",
    );
    writeFileSync(join(empty, "auth.json"), "{}");
    new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, signInHome: empty }).preflight();
  });

  test("the call gets the sign-in byte for byte, even a byte that is not UTF-8", () => {
    const from = mkdtempSync(join(tmpdir(), "codex-signin-"));
    const to = mkdtempSync(join(tmpdir(), "codex-call-"));
    const bytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xe9, 0x22, 0x7d]);
    writeFileSync(join(from, "auth.json"), bytes);
    lendSignIn(from, to);
    expect(readFileSync(join(to, "auth.json")).equals(bytes)).toBe(true);
  });

  test("a refresh written back through a symlinked sign-in keeps the symlink and leaves no temp file", () => {
    const real = mkdtempSync(join(tmpdir(), "codex-dotfiles-"));
    const from = mkdtempSync(join(tmpdir(), "codex-signin-"));
    const to = mkdtempSync(join(tmpdir(), "codex-call-"));
    writeFileSync(join(real, "auth.json"), '"A"');
    symlinkSync(join(real, "auth.json"), join(from, "auth.json"));
    const lent = lendSignIn(from, to);
    writeFileSync(join(to, "auth.json"), '"B"');
    expect(returnSignIn(from, to, lent)).toBe("returned");
    expect(lstatSync(join(from, "auth.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(real, "auth.json"), "utf8")).toBe('"B"');
    expect(readdirSync(real)).toEqual(["auth.json"]);
    expect(readdirSync(from)).toEqual(["auth.json"]);
  });

  test("a refreshed copy does not overwrite a sign-in another codex changed meanwhile", () => {
    const from = mkdtempSync(join(tmpdir(), "codex-signin-"));
    const to = mkdtempSync(join(tmpdir(), "codex-call-"));
    writeFileSync(join(from, "auth.json"), '"A"');
    const lent = lendSignIn(from, to);
    expect(returnSignIn(from, to, lent)).toBe("unchanged");
    writeFileSync(join(to, "auth.json"), '"B"');
    writeFileSync(join(from, "auth.json"), '"C"');
    expect(returnSignIn(from, to, lent)).toBe("kept");
    expect(readFileSync(join(from, "auth.json"), "utf8")).toBe('"C"');
  });

  test("the leak check keeps matching a lent token after a refresh replaced it", async () => {
    const signIn = mkdtempSync(join(tmpdir(), "codex-signin-"));
    writeFileSync(join(signIn, "auth.json"), JSON.stringify({ refresh_token: "rt_old_abcdefghijklmnopqrstuvwxyz" }));
    const binary = stubBinary(`
out=$(${flagValue("--output-last-message")}); cat >/dev/null; echo '{}' > "$out"
echo '{"refresh_token":"rt_new_abcdefghijklmnopqrstuvwxyz"}' > "$CODEX_HOME/auth.json"
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'`);
    const provider = new CodexProvider({ model: "gpt-6.1-sol", requireApiKey: false, binary, signInHome: signIn });
    await provider.run(request);
    expect(readFileSync(join(signIn, "auth.json"), "utf8")).toContain("rt_new_");
    expect(provider.leaksSecret(["rt_old_abcdefghijklmnopqrstuvwxyz"])).toBe(true);
    expect(provider.leaksSecret(["rt_new_abcdefghijklmnopqrstuvwxyz"])).toBe(true);
  });

  test("a refresh that cannot be written back is reported, and the call still succeeds", async () => {
    const signIn = mkdtempSync(join(tmpdir(), "codex-signin-"));
    writeFileSync(join(signIn, "auth.json"), '{"token":"A"}');
    const binary = stubBinary(`
out=$(${flagValue("--output-last-message")}); cat >/dev/null; echo '{}' > "$out"
printf '{"tok' > "$CODEX_HOME/auth.json"
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'`);
    const warned: string[] = [];
    const provider = new CodexProvider({
      model: "gpt-6.1-sol",
      requireApiKey: false,
      binary,
      signInHome: signIn,
      warn: (l) => warned.push(l),
    });
    const result = await provider.run(request);
    expect(result.isError).toBe(false);
    expect(warned.join("\n")).toContain("codex login");
    expect(readFileSync(join(signIn, "auth.json"), "utf8")).toBe('{"token":"A"}');
  });

  test("the sign-in home: CODEX_HOME when set and not empty, else ~/.codex", () => {
    expect(codexSignInHome({ CODEX_HOME: "/c", HOME: "/h" })).toBe("/c");
    expect(codexSignInHome({ CODEX_HOME: "", HOME: "/h" })).toBe("/h/.codex");
    expect(codexSignInHome({})).toEndWith("/.codex");
    expect(codexSignInHome({})).not.toContain("undefined");
  });

  test("a copy left half-written by a killed call is never written back", () => {
    const from = mkdtempSync(join(tmpdir(), "codex-signin-"));
    const to = mkdtempSync(join(tmpdir(), "codex-call-"));
    writeFileSync(join(from, "auth.json"), '{"token":"A"}');
    const lent = lendSignIn(from, to);
    writeFileSync(join(to, "auth.json"), '{"tok');
    expect(returnSignIn(from, to, lent)).toBe("damaged");
    expect(readFileSync(join(from, "auth.json"), "utf8")).toBe('{"token":"A"}');
  });

  test("parallel runs sharing a sign-in home refresh without corrupting auth.json and keep every token checked", async () => {
    const signIn = mkdtempSync(join(tmpdir(), "codex-signin-"));
    const log = mkdtempSync(join(tmpdir(), "codex-log-"));
    const oldToken = "rt_old_abcdefghijklmnopqrstuvwxyz";
    const tokenA = "rt_tokenA_abcdefghijklmnopqrstuvwxyz";
    const tokenB = "rt_tokenB_abcdefghijklmnopqrstuvwxyz";
    writeFileSync(join(signIn, "auth.json"), JSON.stringify({ refresh_token: oldToken }));
    const binary = stubBinary(`
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
out=$(${flagValue("--output-last-message")})
role=A
if ! mkdir "${log}/first" 2>/dev/null; then role=B; fi
cp "$CODEX_HOME/auth.json" "${log}/lent-$role"
touch "${log}/started-$role"
i=0
while [ ! -f "${log}/started-A" ] || [ ! -f "${log}/started-B" ]; do
  if [ "$i" -ge 120 ]; then
    echo "barrier timeout waiting for both calls to start" >&2
    exit 1
  fi
  sleep 0.05
  i=$((i+1))
done
if [ "$role" = "A" ]; then token="${tokenA}"; else token="${tokenB}"; fi
printf '{"refresh_token":"%s"}' "$token" > "$CODEX_HOME/auth.json"
printf '%s\\n' "$token" >> "${log}/tokens"
if [ "$role" = "B" ]; then
  i=0
  while ! grep -q '${tokenA}' "${signIn}/auth.json" 2>/dev/null; do
    if [ "$i" -ge 120 ]; then
      echo "barrier timeout waiting for A to commit its token to auth.json" >&2
      exit 1
    fi
    sleep 0.05
    i=$((i+1))
  done
  cp "${signIn}/auth.json" "${log}/b-observed-auth"
fi
echo '{}' > "$out"
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'`);
    const warned: string[] = [];
    const provider = new CodexProvider({
      model: "gpt-6.1-sol",
      requireApiKey: false,
      binary,
      signInHome: signIn,
      warn: (line) => warned.push(line),
    });
    const [resA, resB] = await Promise.all([provider.run(request), provider.run(request)]);
    expect(resA.isError).toBe(false);
    expect(resB.isError).toBe(false);
    expect(resA.terminalReason).toBe("success");
    expect(resB.terminalReason).toBe("success");
    expect(warned).toEqual([]);
    const observed = JSON.parse(readFileSync(join(log, "b-observed-auth"), "utf8")) as { refresh_token?: string };
    expect(observed.refresh_token).toBe(tokenA);
    const lent0 = JSON.stringify({ refresh_token: oldToken });
    expect(readFileSync(join(log, "lent-A"), "utf8").trim()).toBe(lent0);
    expect(readFileSync(join(log, "lent-B"), "utf8").trim()).toBe(lent0);
    const current = readFileSync(join(signIn, "auth.json"), "utf8");
    const parsed = JSON.parse(current) as { refresh_token?: string };
    // Call A wins the write-back; Call B's older generation must not overwrite it.
    expect(parsed.refresh_token).toBe(tokenA);
    const tokens = readFileSync(join(log, "tokens"), "utf8").trim().split("\n");
    expect(tokens).toHaveLength(2);
    expect(new Set(tokens)).toEqual(new Set([tokenA, tokenB]));
    expect(provider.leaksSecret([oldToken])).toBe(true);
    expect(provider.leaksSecret([tokenA])).toBe(true);
    expect(provider.leaksSecret([tokenB])).toBe(true);
  }, 15_000);

  test("the GitHub mode is unchanged: the key is passed and no local switch is added", () => {
    expect(buildChildEnv({ OPENAI_API_KEY: "k" }, { home: "/h", codexHome: "/c" }).CODEX_API_KEY).toBe("k");
    expect(buildChildEnv({ OPENAI_API_KEY: "k" }, { home: "/h", codexHome: "/c" }, { auth: "subscription" }).CODEX_API_KEY).toBeUndefined();
    expect(buildCodexArgs({ model: "m", workDir: "/w", lastMessageFile: "/o" }).join(" ")).not.toContain("analytics");
    expect(getProvider("codex", { model: "gpt-6.1-sol", dryRun: false, effort: "high", auth: "subscription" }).auth).toBe("subscription");
    expect(getProvider("codex", { model: "gpt-6.1-sol", dryRun: false, effort: "high" }).auth).toBeUndefined();
  });
});

describe("withSignInLock", () => {
  test("serializes work per key and releases the queue after a failure", async () => {
    const key = join(mkdtempSync(join(tmpdir(), "codex-lock-")), "home");
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withSignInLock(key, async () => {
      events.push("first-start");
      await gate;
      events.push("first-end");
      return 1;
    });
    const second = withSignInLock(key, async () => {
      events.push("second");
      return 2;
    });
    await Promise.resolve();
    expect(events).toEqual(["first-start"]);
    release();
    expect(await first).toBe(1);
    expect(await second).toBe(2);
    expect(events).toEqual(["first-start", "first-end", "second"]);
    await expect(
      withSignInLock(key, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await withSignInLock(key, () => "after")).toBe("after");
  });
});

describe("selection", () => {
  test("codex is an accepted provider with its own default model", () => {
    expect(PROVIDER_NAMES).toContain("codex");
    expect(getProvider("codex", { model: "gpt-6.1-sol", dryRun: false, effort: "high" }).name).toBe("codex");
    expect(explicitConfig({ WACHIMAN_PROVIDER: "codex" }).model).toBe(DEFAULT_MODELS.codex);
    expect(explicitConfig({}).model).toBe("claude-sonnet-5-5");
    expect(explicitConfig({ WACHIMAN_PROVIDER: "codex", WACHIMAN_MODEL: "gpt-6-sol" }).model).toBe("gpt-6-sol");
  });
});

describe("the schema Codex receives", () => {
  test("the batch's optional risk arrays are required, and nothing else changes", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, risk_facts: { type: "array" }, judgement: { type: "array" } },
      required: ["a"],
    };
    expect(strictSchema(schema)).toEqual({ ...schema, required: ["a", "risk_facts", "judgement"] });
  });

  test("the claim assignments of PR Confidence are required too when the batch asks for them", () => {
    const schema = { type: "object", properties: { a: { type: "string" }, claim_assignments: { type: "array" } }, required: ["a"] };
    expect(strictSchema(schema)).toEqual({ ...schema, required: ["a", "claim_assignments"] });
  });

  test("a schema without the risk arrays comes back as the same object", () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    expect(strictSchema(schema)).toBe(schema);
  });

  /** Codex's strict structured output: the rules every object in a schema must meet. Returns the breaches, `path: rule`. */
  function strictBreaches(schema: unknown, path = "$"): string[] {
    if (schema === null || typeof schema !== "object") return [];
    const node = schema as Record<string, unknown>;
    const out: string[] = [];
    for (const key of Object.keys(node)) {
      if (!["type", "enum", "properties", "required", "additionalProperties", "items"].includes(key))
        out.push(`${path}: unsupported keyword ${key}`);
    }
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (types.includes("object")) {
      const properties = (node.properties ?? {}) as Record<string, unknown>;
      if (node.additionalProperties !== false) out.push(`${path}: additionalProperties is not false`);
      const missing = Object.keys(properties).filter((name) => !(Array.isArray(node.required) ? node.required : []).includes(name));
      if (missing.length > 0) out.push(`${path}: not required: ${missing.join(", ")}`);
      for (const [name, child] of Object.entries(properties)) out.push(...strictBreaches(child, `${path}.${name}`));
    }
    if (node.items) out.push(...strictBreaches(node.items, `${path}[]`));
    return out;
  }

  test("every thread schema, as Codex receives it, meets the strict structured-output rules", () => {
    for (const [name, schema] of [
      ["THREAD_SCHEMA", THREAD_SCHEMA],
      ["THREAD_SCHEMA_WITH_MEMORY", THREAD_SCHEMA_WITH_MEMORY],
    ] as const) {
      expect(strictBreaches(strictSchema(schema)), name).toEqual([]);
    }
  });

  test("the checked_sites rows meet the strict rules: every key required, no extra key, the outcome an enum", () => {
    expect(strictBreaches(CHECKED_SITE_SCHEMA)).toEqual([]);
    expect(strictBreaches({ type: "array", items: CHECKED_SITE_SCHEMA })).toEqual([]);
    expect(CHECKED_SITE_SCHEMA.properties.outcome.enum).toEqual(["finding", "safe", "not_applicable"]);
  });

  test("the K9 schema with checked_sites is required, and adds no breach to the batch schema it extends", () => {
    const k9 = strictSchema(K9_SCHEMA) as { required: string[] };
    expect(k9.required).toContain("checked_sites");
    // `SCHEMA` itself has breaches this checker does not allow (its line numbers carry `minimum`, which is not
    // in its keyword list); the K9 schema must have exactly those and no others.
    expect(strictBreaches(k9)).toEqual(strictBreaches(strictSchema(SCHEMA)));
  });

  test("the checker catches an optional property and a missing additionalProperties", () => {
    expect(strictBreaches({ type: "object", properties: { a: { type: "string" } }, required: [] })).toEqual([
      "$: additionalProperties is not false",
      "$: not required: a",
    ]);
  });

  test("the memory object of a thread reply is a union with null, and its optional text is too", () => {
    const reply = THREAD_SCHEMA_WITH_MEMORY.properties.thread_replies.items;
    expect(reply.required).toContain("memory");
    expect(reply.properties.memory.type).toEqual(["object", "null"]);
    expect(reply.properties.memory.properties.holds_while.type).toEqual(["string", "null"]);
  });
});
