import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { everythingIn, readCurlConfig } from "./fixtures/curl-config";
import {
  LedgerNotPermitted,
  LedgerRefused,
  LedgerBadAnswer,
  LedgerUnavailable,
  JOB_KEY_PATTERN,
  canonicalReceipt,
  cleanReview,
  curlConfig,
  defaultCurl,
  engineJobKey,
  readReceipt,
  receiptFooter,
  record,
  requestIdToken,
  reserve,
  settle,
  verifyReceipt,
  type CurlFn,
  type Receipt,
  type ReviewMetrics,
} from "./ledger";

/** A scripted curl: records every call and answers with a body and an HTTP status. */
function fakeCurl(status: number, body: string, exit = 0) {
  const calls: string[][] = [];
  const stdins: (string | undefined)[] = [];
  const curl: CurlFn = (args, stdin) => {
    calls.push(args);
    stdins.push(stdin);
    return { status: exit, stdout: exit === 0 ? `${body}\n${status}` : "", stderr: exit === 0 ? "" : "curl: (7) Failed to connect" };
  };
  return { curl, calls, stdins };
}

const header = (stdin: string | undefined, name: string) => readCurlConfig(stdin).headers.find((h) => h.startsWith(`${name}:`));
const urlOf = (args: string[]) => args[args.length - 1]!;
const bodyOf = (stdin: string | undefined) => readCurlConfig(stdin).data!;

const receipt: Receipt = { account: "acct", repository: "o/r", run_id: "42", usd: 1.25, day: "2026-11-06" };

describe("requestIdToken", () => {
  test("sends the bearer and the audience, returns the token value", () => {
    const { curl, calls, stdins } = fakeCurl(200, JSON.stringify({ value: "jwt.token.here" }));
    const env = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?api=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-secret" };
    expect(requestIdToken(env, "https://ledger.example/", curl)).toBe("jwt.token.here");
    expect(urlOf(calls[0]!)).toBe("https://actions.example/token?api=1&audience=https%3A%2F%2Fledger.example%2F");
    expect(header(stdins[0], "Authorization")).toBe("Authorization: Bearer req-secret");
  });

  test("without id-token: write it throws LedgerNotPermitted (not an outage) naming the permission", () => {
    const { curl, calls } = fakeCurl(200, "{}");
    expect(() => requestIdToken({}, "https://ledger.example", curl)).toThrow(LedgerNotPermitted);
    expect(() => requestIdToken({}, "https://ledger.example", curl)).not.toThrow(LedgerUnavailable);
    expect(() => requestIdToken({}, "https://ledger.example", curl)).toThrow(/id-token: write/);
    expect(() => requestIdToken({ ACTIONS_ID_TOKEN_REQUEST_URL: "https://a.example/t" }, "x", curl)).toThrow(/id-token: write/);
    expect(calls).toEqual([]);
  });

  const TOKEN_ENV = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://a/t?x=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" };

  test("a 5xx or a 429 from GitHub is LedgerUnavailable; any other refusal or a body without a value is a bad answer that names id-token", () => {
    for (const status of [500, 503, 429])
      expect(() => requestIdToken(TOKEN_ENV, "a", fakeCurl(status, "boom").curl)).toThrow(LedgerUnavailable);
    for (const [status, body] of [
      [403, "{}"],
      [404, "{}"],
      [200, "{}"],
      [200, "<html>"],
    ] as const) {
      const thrown = (() => {
        try {
          requestIdToken(TOKEN_ENV, "a", fakeCurl(status, body).curl);
        } catch (error) {
          return error;
        }
      })();
      expect(thrown).toBeInstanceOf(LedgerBadAnswer);
      expect((thrown as Error).message).toContain(`HTTP ${status}`);
      expect((thrown as Error).message).toContain("id-token: write");
    }
  });
});

describe("reserve", () => {
  const req = { wantedUsd: 3, callerLimitUsd: 2, callerWeeklyLimitUsd: 9, trigger: "synchronize", forced: false, pr: 7 };
  const ok = {
    reservationId: "r1",
    grantedUsd: 2,
    accountLeftUsd: 4,
    repositoryLeftUsd: null,
    day: "2026-11-06",
    week: "2026-11-02",
    weekLeftUsd: null,
  };

  test("posts the JSON body to one-slash /v1/reserve with the bearer; a 200 maps to Reservation", () => {
    const { curl, calls, stdins } = fakeCurl(200, JSON.stringify(ok));
    expect(reserve("https://ledger.example", "tok", req, curl)).toEqual(ok);
    expect(urlOf(calls[0]!)).toBe("https://ledger.example/v1/reserve");
    expect(header(stdins[0], "Authorization")).toBe("Authorization: Bearer tok");
    expect(JSON.parse(bodyOf(stdins[0]))).toEqual({
      wantedUsd: 3,
      callerLimitUsd: 2,
      callerWeeklyLimitUsd: 9,
      trigger: "synchronize",
      forced: false,
      pr: 7,
    });
  });

  test("a trailing slash or a double slash on the configured url never reaches the request url", () => {
    for (const url of ["https://ledger.example/", "https://ledger.example//"]) {
      const { curl, calls } = fakeCurl(200, JSON.stringify(ok));
      reserve(url, "tok", req, curl);
      expect(urlOf(calls[0]!)).toBe("https://ledger.example/v1/reserve");
    }
  });

  test("omits the caller limits and the pull request when unset", () => {
    const { curl, stdins } = fakeCurl(200, JSON.stringify(ok));
    reserve("https://ledger.example", "tok", { wantedUsd: 3, trigger: "cli", forced: true }, curl);
    expect(JSON.parse(bodyOf(stdins[0]))).toEqual({ wantedUsd: 3, trigger: "cli", forced: true });
  });

  test("a refusal throws LedgerRefused with the documented fields", () => {
    const body = {
      reason: "weekly_limit",
      period: "week",
      accountSpentUsd: 31,
      accountLimitUsd: 30,
      week: "2026-11-02",
      resetsAt: "2026-11-09T00:00:00Z",
    };
    const { curl } = fakeCurl(402, JSON.stringify(body));
    let thrown: unknown;
    try {
      reserve("https://ledger.example", "tok", req, curl);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(LedgerRefused);
    expect((thrown as LedgerRefused).refusal).toEqual({
      reason: "weekly_limit",
      period: "week",
      accountSpentUsd: 31,
      accountLimitUsd: 30,
      week: "2026-11-02",
      resetsAt: "2026-11-09T00:00:00Z",
    });
  });

  test("a 401, 402 or 403 whose body is not JSON with a string reason is LedgerUnavailable that names the address and the status", () => {
    for (const status of [401, 402, 403]) {
      for (const body of ["<html>Just a moment...</html>", "", JSON.stringify({ detail: "x" }), JSON.stringify({ reason: 7 })]) {
        let thrown: unknown;
        try {
          reserve("https://ledger.example/", "tok", req, fakeCurl(status, body).curl);
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeInstanceOf(LedgerUnavailable);
        const message = (thrown as Error).message;
        expect(message).toContain(`https://ledger.example answered HTTP ${status}`);
        expect(message).not.toContain("Just a moment");
        expect(message).toContain("firewall or bot challenge");
      }
    }
  });

  test("a JSON body with a string reason the client does not know is a LedgerBadAnswer that stops, not an outage", () => {
    for (const status of [401, 402, 403]) {
      let thrown: unknown;
      try {
        reserve("https://ledger.example", "tok", req, fakeCurl(status, JSON.stringify({ reason: "suspended" })).curl);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(LedgerBadAnswer);
      expect((thrown as Error).message).toContain("(reason: suspended)");
      expect((thrown as Error).message).toContain("update Wachiman");
    }
  });

  test("settle and record read a refusal status without a ledger body as unreachable too", () => {
    expect(() => settle("https://ledger.example", "tok", "r1", 1, [], fakeCurl(403, "<html>").curl)).toThrow(LedgerUnavailable);
    expect(() => record("https://ledger.example", "tok", { spentUsd: 0, calls: [], trigger: "cli" }, fakeCurl(401, "").curl)).toThrow(
      LedgerUnavailable,
    );
    expect(() =>
      settle("https://ledger.example", "tok", "r1", 1, [], fakeCurl(401, JSON.stringify({ reason: "unauthorized" })).curl),
    ).toThrow(/\(unauthorized\) on \/v1\/settle/);
    expect(() => settle("https://ledger.example", "tok", "r1", 1, [], fakeCurl(404, "<html>").curl)).toThrow(LedgerBadAnswer);
  });

  test("the reason in the body decides the refusal", () => {
    const refusalOf = (status: number, body: string) => {
      try {
        reserve("https://ledger.example", "tok", req, fakeCurl(status, body).curl);
      } catch (e) {
        return (e as LedgerRefused).refusal;
      }
      return undefined;
    };
    expect(refusalOf(401, JSON.stringify({ reason: "unauthorized", detail: "expired" }))?.reason).toBe("unauthorized");
    expect(refusalOf(403, JSON.stringify({ reason: "not_linked", repository: "o/r" }))?.reason).toBe("not_linked");
    expect(refusalOf(402, JSON.stringify({ reason: "repository_limit", period: "day" }))).toEqual({
      reason: "repository_limit",
      period: "day",
    });
  });

  test("a failed connection (curl status 7), a timeout, any 5xx and a 429 are LedgerUnavailable: the only outages", () => {
    expect(() => reserve("https://ledger.example", "tok", req, fakeCurl(0, "", 7).curl)).toThrow(LedgerUnavailable);
    expect(() => reserve("https://ledger.example", "tok", req, fakeCurl(0, "", 28).curl)).toThrow(LedgerUnavailable);
    for (const status of [500, 502, 503, 504, 429])
      expect(() => reserve("https://ledger.example", "tok", req, fakeCurl(status, "down").curl)).toThrow(LedgerUnavailable);
  });

  test("anything else unexpected is a bad answer, not an outage: a redirect, a 400 without a reason, 404, 405, a 200 with malformed JSON or without the fields", () => {
    for (const [status, body] of [
      [301, ""],
      [302, "<html>"],
      [400, "{}"],
      [404, "Not Found"],
      [405, ""],
      [200, "<html>"],
      [200, "{}"],
      [200, '{"reservationId":"r"}'],
    ] as const) {
      const thrown = (() => {
        try {
          reserve("https://ledger.example", "tok", req, fakeCurl(status, body).curl);
        } catch (error) {
          return error;
        }
      })();
      expect(thrown).toBeInstanceOf(LedgerBadAnswer);
      expect(thrown).not.toBeInstanceOf(LedgerUnavailable);
      expect((thrown as Error).message).toContain("`ledger_url` does not look like the spend ledger");
      expect((thrown as Error).message).toContain(`HTTP ${status}`);
    }
  });

  test("a grant that is negative or not finite is a malformed answer, never a budget", () => {
    const granted = (grantedUsd: string) =>
      `{"reservationId":"r","grantedUsd":${grantedUsd},"accountLeftUsd":1,"repositoryLeftUsd":null,"day":"d","week":"w","weekLeftUsd":null}`;
    for (const value of ["-1", "-0.01", "1e999", "-1e999"]) {
      expect(() => reserve("https://ledger.example", "tok", req, fakeCurl(200, granted(value)).curl)).toThrow(LedgerBadAnswer);
    }
    expect(reserve("https://ledger.example", "tok", req, fakeCurl(200, granted("0")).curl).grantedUsd).toBe(0);
  });
});

const CALL = {
  operation: "review",
  label: "batch 1/1",
  model: "m",
  turns: 2,
  duration_ms: 10,
  input_tokens: 1,
  output_tokens: 2,
  cache_read_tokens: 3,
  cache_write_tokens: 4,
  cost_usd: 0.1,
  costKnown: true,
  terminal_reason: "completed",
  auth: "api-key",
};

describe("settle", () => {
  test("returns the receipt and the signature; the body is the reservation, the amount and the calls", () => {
    const { curl, calls, stdins } = fakeCurl(200, JSON.stringify({ receipt, signature: "c2ln" }));
    expect(settle("https://ledger.example/", "tok", "r1", 1.25, [CALL], curl)).toEqual({ receipt, signature: "c2ln" });
    expect(urlOf(calls[0]!)).toBe("https://ledger.example/v1/settle");
    expect(JSON.parse(bodyOf(stdins[0]))).toEqual({ reservationId: "r1", spentUsd: 1.25, calls: [CALL] });
  });

  test("a 404 is a bad answer, a 503 an outage", () => {
    expect(() => settle("https://ledger.example", "tok", "r1", 1, [], fakeCurl(404, "{}").curl)).toThrow(LedgerBadAnswer);
    expect(() => settle("https://ledger.example", "tok", "r1", 1, [], fakeCurl(503, "{}").curl)).toThrow(LedgerUnavailable);
  });
});

describe("record", () => {
  test("posts the unreserved run to /v1/record", () => {
    const { curl, calls, stdins } = fakeCurl(200, JSON.stringify({ id: "x", day: "2026-11-06", week: "2026-11-02" }));
    record("https://ledger.example", "tok", { spentUsd: 0.5, calls: [CALL], trigger: "opened", pr: 7 }, curl);
    expect(urlOf(calls[0]!)).toBe("https://ledger.example/v1/record");
    expect(JSON.parse(bodyOf(stdins[0]))).toEqual({ spentUsd: 0.5, calls: [CALL], trigger: "opened", pr: 7, reason: "unreserved" });
  });

  test("anything but a 200 throws: a 5xx or a failed connection LedgerUnavailable, a 404 a bad answer", () => {
    expect(() => record("https://ledger.example", "tok", { spentUsd: 0, calls: [], trigger: "cli" }, fakeCurl(404, "").curl)).toThrow(
      LedgerBadAnswer,
    );
    expect(() => record("https://ledger.example", "tok", { spentUsd: 0, calls: [], trigger: "cli" }, fakeCurl(503, "").curl)).toThrow(
      LedgerUnavailable,
    );
    expect(() => record("https://ledger.example", "tok", { spentUsd: 0, calls: [], trigger: "cli" }, fakeCurl(0, "", 7).curl)).toThrow(
      LedgerUnavailable,
    );
  });
});

describe("receipt footer", () => {
  test("round-trips through readReceipt, taking the last receipt line", () => {
    const body = `review\n${receiptFooter({ ...receipt, usd: 9 }, "b2xk")}\n\n${receiptFooter(receipt, "c2ln")}\n_cost line_`;
    expect(readReceipt(body)).toEqual({ receipt, signature: "c2ln" });
    expect(receiptFooter(receipt, "c2ln")).toMatch(/^<!-- wachi:receipt [A-Za-z0-9_-]+\.c2ln -->$/);
  });

  test("a body with no receipt line, or a damaged one, reads as null", () => {
    expect(readReceipt("just a review")).toBeNull();
    expect(readReceipt("<!-- wachi:receipt bm90anNvbg.c2ln -->")).toBeNull();
  });
});

describe("verifyReceipt", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signature = sign(null, canonicalReceipt(receipt), privateKey).toString("base64url");

  test("accepts a receipt signed over the canonical bytes", () => {
    expect(verifyReceipt(receipt, signature, pem)).toBe(true);
  });

  test("the canonical bytes order the keys account, repository, run_id, usd, day", () => {
    const shuffled: Receipt = {
      day: receipt.day,
      usd: receipt.usd,
      run_id: receipt.run_id,
      repository: receipt.repository,
      account: receipt.account,
    };
    expect(new TextDecoder().decode(canonicalReceipt(shuffled))).toBe(
      '{"account":"acct","repository":"o/r","run_id":"42","usd":1.25,"day":"2026-11-06"}',
    );
    expect(verifyReceipt(shuffled, signature, pem)).toBe(true);
  });

  test("rejects a changed amount, a garbage signature and a wrong key", () => {
    expect(verifyReceipt({ ...receipt, usd: 0.01 }, signature, pem)).toBe(false);
    expect(verifyReceipt(receipt, "!!not-a-signature", pem)).toBe(false);
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(verifyReceipt(receipt, signature, other)).toBe(false);
  });
});

// Signed by the ledger service's receipt code with a throwaway key (the service lives outside this
// repository): the engine must verify what the ledger signs, byte for byte. If the service changes
// how it signs, regenerate this fixture from it.
const LEDGER_SIGNED = {
  receipt: { account: "niway", repository: "niway-dev/wachiman", run_id: "123456", usd: 0.42, day: "2026-11-06" },
  signature: "MaRDeNMPljh9YBCVxW5aZ08MnIhlgEVQHV7mA1pt1xXHHxfHqP-50xDns-qUwpQzMQwet10z3L9mG3qqQnEoCw",
  pem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAwo528GLfLJwT+fEss8hoivbrzLiaHDOoGuLj5EO0OMU=\n-----END PUBLIC KEY-----\n",
};

describe("a receipt signed by the ledger", () => {
  test("verifies with the ledger's PEM, and fails once a field changes", () => {
    const { receipt, signature, pem } = LEDGER_SIGNED;
    expect(verifyReceipt(receipt, signature, pem)).toBe(true);
    expect(verifyReceipt({ ...receipt, usd: 0.43 }, signature, pem)).toBe(false);
  });
});

describe("secrets and payloads stay out of the argument list", () => {
  const TOKEN_ENV = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?api=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "REQUEST-SECRET",
  };
  const ID_TOKEN = "ID-TOKEN-SECRET";
  const reserveBody = { wantedUsd: 3, trigger: "opened", forced: false, pr: 7 };

  test("the request token, the id token and every body reach curl on stdin only, on all four calls", () => {
    const token = fakeCurl(200, JSON.stringify({ value: ID_TOKEN }));
    requestIdToken(TOKEN_ENV, "https://ledger.example", token.curl);
    const reserved = fakeCurl(200, JSON.stringify({ reservationId: "r1", grantedUsd: 2, accountLeftUsd: 4, day: "d", week: "w" }));
    reserve("https://ledger.example", ID_TOKEN, reserveBody, reserved.curl);
    const settled = fakeCurl(200, JSON.stringify({ receipt, signature: "c2ln" }));
    settle("https://ledger.example", ID_TOKEN, "r1", 1.25, [CALL], settled.curl);
    const recorded = fakeCurl(200, "{}");
    record("https://ledger.example", ID_TOKEN, { spentUsd: 0.5, calls: [CALL], trigger: "opened", pr: 7 }, recorded.curl);

    for (const { calls, stdins } of [token, reserved, settled, recorded]) {
      expect(calls).toHaveLength(1);
      const argv = calls[0]!.join("\n");
      for (const secret of ["REQUEST-SECRET", ID_TOKEN, "Bearer", "wantedUsd", "reservationId", "spentUsd", CALL.label])
        expect(argv).not.toContain(secret);
      expect(argv).toContain("--config\n-");
      expect(stdins[0]).toBeDefined();
      expect(everythingIn(calls[0]!, stdins[0])).toContain("Authorization: Bearer");
    }
    // The same bytes still reach the request.
    expect(header(token.stdins[0], "Authorization")).toBe("Authorization: Bearer REQUEST-SECRET");
    expect(header(reserved.stdins[0], "Authorization")).toBe(`Authorization: Bearer ${ID_TOKEN}`);
    expect(readCurlConfig(reserved.stdins[0]).headers).toContain("Content-Type: application/json");
    expect(bodyOf(reserved.stdins[0])).toBe(JSON.stringify(reserveBody));
    expect(bodyOf(settled.stdins[0])).toBe(JSON.stringify({ reservationId: "r1", spentUsd: 1.25, calls: [CALL] }));
    expect(bodyOf(recorded.stdins[0])).toBe(
      JSON.stringify({ spentUsd: 0.5, calls: [CALL], trigger: "opened", pr: 7, reason: "unreserved" }),
    );
  });

  test("the configuration escapes what curl would read as syntax, and reads back byte for byte", () => {
    const nasty = JSON.stringify({
      text: 'a "quoted" \\ back\nslash\tand\r\v end',
      unicode: "ñ 😀 é",
      at: "@file",
      hash: "# not a comment",
    });
    expect(readCurlConfig(curlConfig([["data", nasty]])).data).toBe(nasty);
    expect(curlConfig([["header", "A: b"]])).toBe('header = "A: b"\n');
    expect(curlConfig([["data", 'a"b']]).split("\n")).toHaveLength(2);
  });

  // The real curl against a real server in another process (this process blocks while curl runs).
  test("real curl: the server receives the bearer, the content type and a body larger than one argument may be, unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-curl-"));
    const server = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const fs = require("node:fs");
         const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
           const url = new URL(req.url);
           fs.writeFileSync(${JSON.stringify(dir)} + "/seen.json", JSON.stringify({ path: url.pathname, auth: req.headers.get("authorization"), type: req.headers.get("content-type"), body: await req.text() }));
           if (url.pathname.startsWith("/redirect")) return new Response(null, { status: 302, headers: { location: "/v1/settle" } });
           return Response.json({ receipt: ${JSON.stringify(receipt)}, signature: "c2ln" });
         } });
         console.log(s.port);`,
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    try {
      const reader = server.stdout.getReader();
      const port = Number(new TextDecoder().decode((await reader.read()).value).trim());
      expect(port).toBeGreaterThan(0);
      const many = Array.from({ length: 700 }, (_, i) => ({ ...CALL, label: `call-${i}-${"x".repeat(200)}` }));
      // What real curl must read back unchanged. JSON already writes control characters as `\\n` and the like, so the
      // characters that reach the configuration are the quote, the backslash, non-ASCII, `@` and `#`.
      many.push({ ...CALL, label: 'a "quoted" \\ back\nslash\tand\r\v end ñ 😀 @file # not a comment' });
      const sent = JSON.stringify({ reservationId: "r1", spentUsd: 1.25, calls: many });
      expect(sent.length).toBeGreaterThan(128 * 1024);
      const out = settle(`http://127.0.0.1:${port}/`, ID_TOKEN, "r1", 1.25, many, defaultCurl);
      expect(out.receipt).toEqual(receipt);
      const seen = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"));
      expect(seen).toEqual({ path: "/v1/settle", auth: `Bearer ${ID_TOKEN}`, type: "application/json", body: sent });
      // A `.curlrc` that follows redirects does not change what a ledger call does: a 302 stays a 302.
      const home = join(dir, "home");
      mkdirSync(home);
      writeFileSync(join(home, ".curlrc"), "location\n");
      const before = process.env.CURL_HOME;
      process.env.CURL_HOME = home;
      try {
        expect(() => reserve(`http://127.0.0.1:${port}/redirect`, ID_TOKEN, reserveBody, defaultCurl)).toThrow(
          /does not look like the spend ledger.*HTTP 302/,
        );
      } finally {
        if (before === undefined) delete process.env.CURL_HOME;
        else process.env.CURL_HOME = before;
      }
    } finally {
      server.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the job key and the review metrics", () => {
  const URL = "https://ledger.example";
  const metrics: ReviewMetrics = {
    schema: 1,
    engineVersion: "2.4.1",
    mode: "patrol",
    effort: "high",
    status: "complete",
    notReviewedReason: null,
    findings: { blocker: 1, fix: 2, consider: 3, info: 4, muted: 0 },
    verifier: { kept: 5, dropped: 1, degraded: 0, moved: 2, inconclusive: 1 },
    squad: { tier: "standard", specialists: 2, escalated: true },
  };
  const sent = (stdins: (string | undefined)[]) => JSON.parse(bodyOf(stdins[0])) as Record<string, unknown>;

  test("one engine process has one job key, and it fits the contract's pattern", () => {
    expect(engineJobKey()).toBe(engineJobKey());
    expect(engineJobKey()).toMatch(JOB_KEY_PATTERN);
    expect("a".repeat(64)).toMatch(JOB_KEY_PATTERN);
    expect("a".repeat(65)).not.toMatch(JOB_KEY_PATTERN);
  });

  test("reserve and record carry a valid job key; a key outside the pattern is not sent", () => {
    const reserved = fakeCurl(200, JSON.stringify({ reservationId: "r1", grantedUsd: 2, accountLeftUsd: 4, day: "d", week: "w" }));
    reserve(URL, "tok", { wantedUsd: 3, trigger: "opened", forced: false, jobKey: "job_1-A" }, reserved.curl);
    expect(sent(reserved.stdins).jobKey).toBe("job_1-A");
    const bad = fakeCurl(200, JSON.stringify({ reservationId: "r1", grantedUsd: 2, accountLeftUsd: 4, day: "d", week: "w" }));
    reserve(URL, "tok", { wantedUsd: 3, trigger: "opened", forced: false, jobKey: "has space" }, bad.curl);
    expect(sent(bad.stdins)).not.toHaveProperty("jobKey");
    const recorded = fakeCurl(200, "{}");
    record(URL, "tok", { spentUsd: 0.5, calls: [], trigger: "opened", jobKey: "job_1-A" }, recorded.curl);
    expect(sent(recorded.stdins)).toEqual({ spentUsd: 0.5, calls: [], trigger: "opened", jobKey: "job_1-A", reason: "unreserved" });
  });

  test("settle and record carry the review metrics; without them the bodies are what they were", () => {
    const settled = fakeCurl(200, JSON.stringify({ receipt, signature: "c2ln" }));
    settle(URL, "tok", "r1", 1.25, [CALL], settled.curl, metrics);
    expect(sent(settled.stdins)).toEqual({ reservationId: "r1", spentUsd: 1.25, calls: [CALL], review: metrics });
    const recorded = fakeCurl(200, "{}");
    record(URL, "tok", { spentUsd: 0.5, calls: [], trigger: "opened", review: metrics }, recorded.curl);
    expect(sent(recorded.stdins).review).toEqual(metrics);
    const plain = fakeCurl(200, JSON.stringify({ receipt, signature: "c2ln" }));
    settle(URL, "tok", "r1", 1.25, [CALL], plain.curl);
    expect(sent(plain.stdins)).toEqual({ reservationId: "r1", spentUsd: 1.25, calls: [CALL] });
  });

  test("a review with zero counts is still sent: nothing found is a result, not a gap", () => {
    const zero: ReviewMetrics = { schema: 1, status: "complete", findings: { blocker: 0, fix: 0, consider: 0, info: 0, muted: 0 } };
    const settled = fakeCurl(200, JSON.stringify({ receipt, signature: "c2ln" }));
    settle(URL, "tok", "r1", 0.2, [], settled.curl, zero);
    expect(sent(settled.stdins).review).toEqual(zero);
  });

  test("the review is rebuilt from known fields only: an extra field never leaves the machine", () => {
    const dirty = {
      ...metrics,
      title: "Hardcoded API key in auth.ts",
      path: "src/auth.ts",
      findings: { ...metrics.findings, body: "secret text" },
      verifier: { ...metrics.verifier!, reason: "read src/x.ts" },
      squad: { ...metrics.squad!, playbooks: ["security"] },
    } as unknown as ReviewMetrics;
    expect(cleanReview(dirty)).toEqual(metrics);
    const json = JSON.stringify(cleanReview(dirty));
    for (const leak of ["API key", "src/auth.ts", "secret text", "src/x.ts", "security"]) expect(json).not.toContain(leak);
  });

  test("a count that is not a non-negative integer of at most 100000 drops the whole review", () => {
    const withFindings = (findings: unknown) => ({ ...metrics, findings }) as unknown as ReviewMetrics;
    const base = metrics.findings;
    expect(cleanReview(withFindings({ ...base, blocker: 100_000 }))?.findings.blocker).toBe(100_000);
    for (const bad of [-1, 1.5, 100_001, Number.NaN, Number.POSITIVE_INFINITY, "3", null])
      expect(cleanReview(withFindings({ ...base, fix: bad }))).toBeUndefined();
    expect(cleanReview(withFindings({ blocker: 1 }))).toBeUndefined();
    expect(cleanReview({ ...metrics, verifier: { ...metrics.verifier!, kept: -1 } })).toBeUndefined();
    expect(cleanReview({ ...metrics, squad: { tier: "standard", specialists: 1.5 } })).toBeUndefined();
    expect(cleanReview({ ...metrics, squad: { tier: "standard", escalated: "yes" as never } })).toBeUndefined();
  });

  test("a status, mode, reason or tier outside its closed set drops the review; an odd optional string is left out", () => {
    expect(cleanReview({ ...metrics, status: "done" as never })).toBeUndefined();
    expect(cleanReview({ ...metrics, schema: 2 as never })).toBeUndefined();
    expect(cleanReview({ ...metrics, mode: "freeform" as never })).toBeUndefined();
    expect(cleanReview({ ...metrics, notReviewedReason: "because" as never })).toBeUndefined();
    expect(cleanReview({ ...metrics, squad: { tier: "huge" as never } })).toBeUndefined();
    const odd = cleanReview({ ...metrics, engineVersion: "2.4.1 /home/me/secret", effort: "x".repeat(100) });
    expect(odd).toBeDefined();
    expect(odd).not.toHaveProperty("engineVersion");
    expect(odd).not.toHaveProperty("effort");
    const leadingPunct = cleanReview({ ...metrics, engineVersion: "-2.4.1", effort: "_high" });
    expect(leadingPunct).toBeDefined();
    expect(leadingPunct).not.toHaveProperty("engineVersion");
    expect(leadingPunct).not.toHaveProperty("effort");
  });

  test("an invalid review is left out of the request, and the request still goes", () => {
    const settled = fakeCurl(200, JSON.stringify({ receipt, signature: "c2ln" }));
    settle(URL, "tok", "r1", 1, [], settled.curl, { ...metrics, status: "nope" as never });
    expect(sent(settled.stdins)).toEqual({ reservationId: "r1", spentUsd: 1, calls: [] });
  });

  test("the receipt's signed payload keeps its five keys whatever a review says", () => {
    expect(new TextDecoder().decode(canonicalReceipt(receipt))).toBe(
      '{"account":"acct","repository":"o/r","run_id":"42","usd":1.25,"day":"2026-11-06"}',
    );
  });
});
