import { describe, expect, test } from "bun:test";
import { containsSecretValue, envSecrets, redactGenericSecrets } from "./secrets";

const SYNTHETIC_KEY = ["sk", "ant", "api03", "SyntheticSecretValue_0123456789abcdef"].join("-");
const SYNTHETIC_GH = ["ghs", "SyntheticRunnerToken0123456789abcdef12"].join("_");

describe("containsSecretValue", () => {
  test("detects literal, reversed, and short exact secrets", () => {
    expect(containsSecretValue([`oops ${SYNTHETIC_KEY} leaked`], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([[...SYNTHETIC_KEY].reverse().join("")], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue(["short-key"], ["short-key"])).toBe(true);
    expect(containsSecretValue(["nothing sensitive here"], [SYNTHETIC_KEY])).toBe(false);
    expect(containsSecretValue(["anything"], [""])).toBe(false);
  });

  test("detects base64 and base64url encodings at all three byte alignments, standalone or wrapped across lines", () => {
    const b64 = Buffer.from(SYNTHETIC_KEY, "utf8").toString("base64");
    const b64url = b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const wrapped = b64.match(/.{1,12}/g)!.join("\n");
    const offset1 = Buffer.from(`x${SYNTHETIC_KEY}y`, "utf8").toString("base64");
    const offset2 = Buffer.from(`xy${SYNTHETIC_KEY}z`, "utf8").toString("base64");

    expect(containsSecretValue([`data: ${b64}`], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([`data: ${b64url}`], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([wrapped], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([offset1], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([offset2], [SYNTHETIC_KEY])).toBe(true);
  });

  test("detects hex encoding in lower or upper case, contiguous, space-separated, or colon-separated", () => {
    const hex = Buffer.from(SYNTHETIC_KEY, "utf8").toString("hex");
    expect(containsSecretValue([hex], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([hex.toUpperCase()], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([hex.match(/.{1,2}/g)!.join(" ")], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([hex.match(/.{1,2}/g)!.join(":")], [SYNTHETIC_KEY])).toBe(true);
  });

  test("detects percent-encoded, \\xNN, and \\uXXXX forms, and survives malformed escapes", () => {
    const fullPct = [...Buffer.from(SYNTHETIC_KEY, "utf8")].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
    const partialPct = SYNTHETIC_KEY.replaceAll("-", "%2D").replaceAll("_", "%5F");
    const xEsc = [...SYNTHETIC_KEY].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const uEsc = [...SYNTHETIC_KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    expect(containsSecretValue([fullPct], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([partialPct], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([xEsc], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([uEsc], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue(["100% done %ZZ safe"], [SYNTHETIC_KEY])).toBe(false);
  });

  test("detects secrets split across lines, spaces, or punctuation (including 12-15 char secrets), both forward and reversed", () => {
    const lineSplit = `${SYNTHETIC_KEY.slice(0, 15)}\n${SYNTHETIC_KEY.slice(15, 30)}\n${SYNTHETIC_KEY.slice(30)}`;
    const punctuated = [...SYNTHETIC_KEY].join(".");
    const quoted = `"${SYNTHETIC_KEY.slice(0, 20)}" + "${SYNTHETIC_KEY.slice(20)}"`;
    const revSplit = [...SYNTHETIC_KEY].reverse().join(" ");
    const short12 = "Secret12Char";
    const withMention = "tok_@secret123456";

    expect(containsSecretValue([lineSplit], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([punctuated], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([quoted], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([revSplit], [SYNTHETIC_KEY])).toBe(true);
    expect(containsSecretValue([[...short12].join("\u200b")], [short12])).toBe(true);
    expect(containsSecretValue(["tok_@\u200bsecret123456"], [withMention])).toBe(true);
  });

  test("does not run obfuscation transforms on very short values (< 12 chars)", () => {
    const shortVal = "shortval";
    const revShort = [...shortVal].reverse().join("");
    expect(containsSecretValue([revShort], [shortVal])).toBe(false);
    expect(containsSecretValue([shortVal], [shortVal])).toBe(true);
  });
});

describe("envSecrets", () => {
  test("collects configured engine and provider secret env vars of length >= 12 and skips short or unset ones", () => {
    const opencodeKey = ["sk", "opencode", "SyntheticSecretValue_0123456789abcdef"].join("-");
    const found = envSecrets({
      GH_TOKEN: SYNTHETIC_GH,
      TYPESAFE_API_KEY: "ts_live_synthetic_1234567890",
      OPENCODE_API_KEY: opencodeKey,
      WACHIMAN_LEDGER_TOKEN: "short",
      UNRELATED_VAR: "should-never-be-collected-1234567890",
    });
    expect(found).toContain(SYNTHETIC_GH);
    expect(found).toContain("ts_live_synthetic_1234567890");
    expect(found).toContain(opencodeKey);
    expect(found).not.toContain("short");
    expect(found).not.toContain("should-never-be-collected-1234567890");
    expect(envSecrets({ OPENCODE_API_KEY: "opencode-synthetic-key-1234567890" })).toEqual(["opencode-synthetic-key-1234567890"]);
  });
});

describe("redactGenericSecrets", () => {
  test("redacts GitHub tokens, AWS keys, Slack tokens, Google API keys, and PEM private keys", () => {
    const ghClassic = ["ghp", "0123456789abcdef0123456789abcdef0123"].join("_");
    const ghFine = ["github", "pat", "0123456789abcdef012345", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789a"].join("_");
    const awsKey = ["AKIA", "0123456789ABCDEF"].join("");
    const slackTok = ["xoxb", "123456789012", "123456789012", "abcdefghijklmnop"].join("-");
    const googleKey = ["AIza", "SyA0123456789abcdefghijklmnopqrstuv"].join("");
    const pem = [
      "-----BEGIN " + "RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEA0123456789abcdef0123456789abcdef",
      "-----END " + "RSA PRIVATE KEY-----",
    ].join("\n");

    const input = [`classic: ${ghClassic}`, `fine: ${ghFine}`, `aws: ${awsKey}`, `slack: ${slackTok}`, `google: ${googleKey}`, pem].join(
      "\n",
    );

    const out = redactGenericSecrets(input);
    for (const leaked of [ghClassic, ghFine, awsKey, slackTok, googleKey, "MIIEpAIBAAKCAQEA"]) {
      expect(out).not.toContain(leaked);
    }
    expect(out.match(/\[REDACTED\]/g)?.length).toBe(6);
  });

  test("redacts truncated PEM private keys without an END marker (multiline, single-line, and JSON-escaped) in linear time", () => {
    const beginHeader = "-----BEGIN " + "PRIVATE KEY-----";
    const truncated = `${beginHeader}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC`;
    const oneLine = `${beginHeader} MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC`;
    const jsonEscaped = `${beginHeader}\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC`;
    expect(redactGenericSecrets(truncated)).toBe("[REDACTED]");
    expect(redactGenericSecrets(oneLine)).toBe("[REDACTED]");
    expect(redactGenericSecrets(jsonEscaped)).toBe("[REDACTED]");

    const start = performance.now();
    const pathological = `${beginHeader}\n`.repeat(5_000);
    redactGenericSecrets(pathological);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("redacts tokens even when adjacent to underscores", () => {
    const gh = ["ghp", "0123456789abcdef0123456789abcdef0123"].join("_");
    const aws = ["AKIA", "0123456789ABCDEF"].join("");
    const google = ["AIza", "SyA0123456789abcdefghijklmnopqrstuv"].join("");
    expect(redactGenericSecrets(`prefix_${gh}_x`)).toBe("prefix_[REDACTED]_x");
    expect(redactGenericSecrets(`${aws}_suffix`)).toBe("[REDACTED]_suffix");
    expect(redactGenericSecrets(`${google}_suffix`)).toBe("[REDACTED]_suffix");
  });

  test("leaves ordinary prose, short prefixes, and engine HTML comment markers untouched", () => {
    const fakeTail = ["ghp", "0123456789abcdef0123456789abcdef0123"].join("_");
    const receipt = `<!-- wachi:receipt eyJhY2NvdW50IjoiYWNjdC0xIn0.${fakeTail} -->`;
    const prose = `The guard checks \`ghp_\`, \`ghs_\`, \`github_pat_\`, and \`AKIA\` prefixes.\n\n${receipt}`;
    expect(redactGenericSecrets(prose)).toBe(prose);
  });
});
