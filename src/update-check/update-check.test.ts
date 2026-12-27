import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstallKind } from "../install-kind";
import type { Paint } from "../wizard/tone";
import {
  CACHE_TTL_MS,
  FAILURE_BACKOFF_MS,
  NOTIFY_THROTTLE_MS,
  clearNotifiedCache,
  emptyCache,
  isCacheFresh,
  isInFailureBackoff,
  readUpdateCache,
  shouldThrottleNotice,
  updateCachePath,
  writeUpdateCache,
  type UpdateCheckCache,
} from "./cache";
import { DEFAULT_REGISTRY_URL, fetchTagSnapshot, resolveRegistryBase } from "./fetch";
import {
  FAST_EXIT_WAIT_MS,
  cancelUpdateCheck,
  finishUpdateCheck,
  isEnvDisabled,
  shouldCheckUpdates,
  startUpdateCheck,
  type CheckEligibility,
} from "./index";
import {
  defaultReleaseUrl,
  isNotableUpdate,
  parseReleaseMetadata,
  pickUpdate,
  sanitizeHeadline,
  validateReleaseUrl,
  type ChannelSnapshot,
  type UpdateCandidate,
} from "./metadata";
import { formatUpdateNotice } from "./render";

const scratch: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-update-check-"));
  scratch.push(dir);
  return dir;
};
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

const rich = (version: string, extra: Record<string, unknown> = {}) => ({
  version,
  importance: "notable",
  headline: "Reviews cost 30% less",
  releaseUrl: `https://github.com/niway-dev/wachiman/releases/tag/v${version}`,
  benchmarkUrl: "https://wachiman.dev/benchmarks",
  postUrl: "https://wachiman.dev/blog/beta-5",
  ...extra,
});

const snapshot = (
  version: string,
  importance: "routine" | "notable" | "major" = "routine",
  extra: Record<string, unknown> = {},
): ChannelSnapshot => ({
  version,
  release: parseReleaseMetadata(version, importance === "routine" ? undefined : rich(version, { importance, ...extra })),
});

describe("sanitizeHeadline", () => {
  test("strips ANSI and OSC sequences, control, invisible, tag, and bidi characters, and collapses whitespace", () => {
    const dirty = `${ESC}[31mRed${ESC}[0m  and\n\ttabs ${ESC}]8;;https://evil.example${BEL}click${ESC}]8;;${BEL} \u061c\u2060\u00ad\u034f\u180e\u{e0041}\u202eevil\u0007\u009b`;
    expect(sanitizeHeadline(dirty)).toBe("Red and tabs click evil");
  });

  test("cuts at 140 characters and returns undefined for nothing printable", () => {
    expect(sanitizeHeadline("x".repeat(500))).toHaveLength(140);
    expect(sanitizeHeadline(`${ESC}[0m \n\t `)).toBeUndefined();
    expect(sanitizeHeadline(42)).toBeUndefined();
    expect(sanitizeHeadline(undefined)).toBeUndefined();
  });

  test("does not split a surrogate pair at the cut", () => {
    const text = "a".repeat(139) + "😀😀";
    const out = sanitizeHeadline(text)!;
    expect(Array.from(out)).toHaveLength(140);
    expect(out.endsWith("😀")).toBe(true);
  });
});

describe("validateReleaseUrl", () => {
  test("accepts https on wachiman.dev and under github.com/niway-dev/wachiman/", () => {
    expect(validateReleaseUrl("https://wachiman.dev/benchmarks")).toBe("https://wachiman.dev/benchmarks");
    expect(validateReleaseUrl("https://wachiman.dev/blog/x")).toBe("https://wachiman.dev/blog/x");
    expect(validateReleaseUrl("https://github.com/niway-dev/wachiman/releases/tag/v2.0.0")).toBe(
      "https://github.com/niway-dev/wachiman/releases/tag/v2.0.0",
    );
  });

  test.each([
    "http://wachiman.dev/x",
    "javascript:alert(1)",
    "https://www.wachiman.dev/blog/x",
    "https://evil.example/wachiman.dev",
    "https://wachiman.dev.evil.example/x",
    "https://evilwachiman.dev/x",
    "https://github.com/evil/wachiman/releases",
    "https://github.com/niway-dev/wachiman-extras/x",
    "https://github.com/niway-dev/wachiman",
    "https://github.com/niway-dev/wachiman/../evil/repo",
    "https://github.com/niway-dev/wachiman/%2F..%2Fother",
    "https://github.com/niway-dev/wachiman/%5c..%5cother",
    "https://user:pw@wachiman.dev/x",
    "https://wachiman.dev:8443/x",
    "https://wachiman.dev/x y",
    `https://wachiman.dev/${ESC}[31m`,
    "https://wachiman.dev/\u202ex",
    "not a url",
    "",
  ])("rejects %j", (value) => {
    expect(validateReleaseUrl(value)).toBeUndefined();
  });

  test("rejects a value that is not a string", () => {
    expect(validateReleaseUrl(undefined)).toBeUndefined();
    expect(validateReleaseUrl({ href: "https://wachiman.dev/" })).toBeUndefined();
  });
});

describe("parseReleaseMetadata", () => {
  test("reads a rich, current object", () => {
    expect(parseReleaseMetadata("2.0.0-beta.5", rich("2.0.0-beta.5"))).toEqual({
      version: "2.0.0-beta.5",
      importance: "notable",
      headline: "Reviews cost 30% less",
      releaseUrl: "https://github.com/niway-dev/wachiman/releases/tag/v2.0.0-beta.5",
      benchmarkUrl: "https://wachiman.dev/benchmarks",
      postUrl: "https://wachiman.dev/blog/beta-5",
    });
  });

  test("an object for another version is stale: routine, no headline, no extra links, the generated release link", () => {
    expect(parseReleaseMetadata("2.0.0-beta.6", rich("2.0.0-beta.5"))).toEqual({
      version: "2.0.0-beta.6",
      importance: "routine",
      releaseUrl: defaultReleaseUrl("2.0.0-beta.6"),
    });
  });

  test("a raw value that is not an object is routine", () => {
    for (const raw of [undefined, null, "notable", 7, [], [rich("1.0.0")]]) {
      expect(parseReleaseMetadata("1.0.0", raw)).toEqual({
        version: "1.0.0",
        importance: "routine",
        releaseUrl: defaultReleaseUrl("1.0.0"),
      });
    }
  });

  test("an importance outside the allowlist is routine", () => {
    expect(parseReleaseMetadata("1.0.0", rich("1.0.0", { importance: "critical" })).importance).toBe("routine");
    expect(parseReleaseMetadata("1.0.0", rich("1.0.0", { importance: "major" })).importance).toBe("major");
  });

  test("drops what fails validation and falls back to the GitHub release link", () => {
    const meta = parseReleaseMetadata(
      "1.0.0",
      rich("1.0.0", {
        headline: `${ESC}[31m${"y".repeat(300)}`,
        releaseUrl: "https://evil.example/",
        benchmarkUrl: "http://wachiman.dev/",
        postUrl: 5,
      }),
    );
    expect(meta.releaseUrl).toBe(defaultReleaseUrl("1.0.0"));
    expect(meta.benchmarkUrl).toBeUndefined();
    expect(meta.postUrl).toBeUndefined();
    expect(meta.headline).toBe("y".repeat(140));
  });
});

describe("pickUpdate and isNotableUpdate", () => {
  test("a stable install follows latest and ignores next", () => {
    const update = pickUpdate("1.20.0", { latest: snapshot("1.21.0", "notable"), next: snapshot("2.0.0-beta.1", "notable") });
    expect(update).toMatchObject({ from: "1.20.0", to: "1.21.0", channel: "latest", graduated: false });
    expect(isNotableUpdate(update!)).toBe(true);
  });

  test("a pre-release install follows next, and an older next than installed is nothing", () => {
    const update = pickUpdate("2.0.0-beta.4", { latest: snapshot("1.30.0"), next: snapshot("2.0.0-beta.10", "major") });
    expect(update).toMatchObject({ to: "2.0.0-beta.10", channel: "next", graduated: false });
    expect(isNotableUpdate(update!)).toBe(true);
    expect(pickUpdate("2.0.0-beta.10", { latest: snapshot("1.30.0"), next: snapshot("2.0.0-beta.10") })).toBeUndefined();
    expect(pickUpdate("2.0.0-beta.10", { latest: snapshot("1.30.0"), next: snapshot("2.0.0-beta.2") })).toBeUndefined();
  });

  test("a beta graduates to the stable release that replaced it", () => {
    const update = pickUpdate("2.0.0-beta.4", { latest: snapshot("2.0.0", "major"), next: snapshot("2.0.0-beta.5") });
    expect(update).toMatchObject({ to: "2.0.0", channel: "latest", graduated: true });
    expect(update!.release.importance).toBe("major");
  });

  test("a routine release is a candidate that is not notable", () => {
    const update = pickUpdate("1.20.0", { latest: snapshot("1.20.1") });
    expect(update).toBeDefined();
    expect(update!.release.importance).toBe("routine");
    expect(isNotableUpdate(update!)).toBe(false);
  });

  test("nothing newer, nothing readable, or an installed version that is not a release", () => {
    expect(pickUpdate("1.20.0", { latest: snapshot("1.20.0", "notable") })).toBeUndefined();
    expect(pickUpdate("1.20.0", {})).toBeUndefined();
    expect(pickUpdate("1.20.0", { latest: null, next: null })).toBeUndefined();
    expect(pickUpdate("1.20.0-dev-abc1234", { latest: snapshot("1.21.0", "notable") })).toBeUndefined();
    expect(pickUpdate("unknown", { latest: snapshot("1.21.0", "notable") })).toBeUndefined();
  });

  test("a snapshot without metadata falls back to a routine release", () => {
    const update = pickUpdate("1.0.0", { latest: { version: "1.1.0", release: null } });
    expect(update!.release).toEqual({ version: "1.1.0", importance: "routine", releaseUrl: defaultReleaseUrl("1.1.0") });
  });
});

describe("cache", () => {
  const sample = (over: Partial<UpdateCheckCache> = {}): UpdateCheckCache => ({
    ...emptyCache(),
    checkedAt: "2026-12-16T10:00:00.000Z",
    latest: snapshot("1.21.0", "notable"),
    ...over,
  });

  test("writes atomically with mode 0600, creates the home, and reads back what it wrote", () => {
    const home = join(temp(), "nested", "home");
    writeUpdateCache(home, sample({ lastNotifiedVersion: "1.21.0", lastNotifiedAt: "2026-12-16T10:05:00.000Z" }));
    const path = updateCachePath(home);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["update-check.json"]);
    expect(readUpdateCache(home)).toEqual(sample({ lastNotifiedVersion: "1.21.0", lastNotifiedAt: "2026-12-16T10:05:00.000Z" }));
  });

  test("reading never throws: missing, corrupt, wrong schema, or a directory", () => {
    const home = temp();
    expect(readUpdateCache(home)).toBeUndefined();
    writeFileSync(updateCachePath(home), "{not json");
    expect(readUpdateCache(home)).toBeUndefined();
    writeFileSync(updateCachePath(home), JSON.stringify({ version: 2 }));
    expect(readUpdateCache(home)).toBeUndefined();
    writeFileSync(updateCachePath(home), "[]");
    expect(readUpdateCache(home)).toBeUndefined();
    const asDir = temp();
    mkdirSync(updateCachePath(asDir));
    expect(readUpdateCache(asDir)).toBeUndefined();
  });

  test("a hand-edited file is re-validated: bad snapshots are dropped and headlines are stripped again", () => {
    const home = temp();
    writeFileSync(
      updateCachePath(home),
      JSON.stringify({
        version: 1,
        checkedAt: "garbage",
        failedAt: null,
        latest: { version: "1.21.0", release: rich("1.21.0", { headline: `${ESC}[31mhi`, postUrl: "https://evil.example/" }) },
        next: { version: "1.21.0-dev-abc", release: null },
        lastNotifiedVersion: 7,
      }),
    );
    const read = readUpdateCache(home)!;
    expect(read.checkedAt).toBeNull();
    expect(read.next).toBeNull();
    expect(read.lastNotifiedVersion).toBeUndefined();
    expect(read.latest!.release!.headline).toBe("hi");
    expect(read.latest!.release!.postUrl).toBeUndefined();
  });

  test("writing swallows errors (the home is a file) and leaves no temp file", () => {
    const dir = temp();
    const file = join(dir, "not-a-dir");
    writeFileSync(file, "x");
    expect(() => writeUpdateCache(file, sample())).not.toThrow();
    expect(readdirSync(dir)).toEqual(["not-a-dir"]);
  });

  test("clearNotifiedCache forgets the notice and forces a new check, and creates nothing", () => {
    const home = temp();
    clearNotifiedCache(home);
    expect(existsSync(updateCachePath(home))).toBe(false);
    writeUpdateCache(home, sample({ lastNotifiedVersion: "1.21.0", lastNotifiedAt: "2026-12-16T10:05:00.000Z" }));
    clearNotifiedCache(home);
    const read = readUpdateCache(home)!;
    expect(read.lastNotifiedVersion).toBeUndefined();
    expect(read.lastNotifiedAt).toBeUndefined();
    expect(read.checkedAt).toBeNull();
    expect(read.latest?.version).toBe("1.21.0");
    expect(statSync(updateCachePath(home)).mode & 0o777).toBe(0o600);
  });

  test("freshness is 24 hours, the failure backoff is 1 hour, and a time in the future counts as neither", () => {
    const at = Date.parse("2026-12-16T10:00:00.000Z");
    const cache = sample({ checkedAt: new Date(at).toISOString(), failedAt: new Date(at).toISOString() });
    expect(isCacheFresh(cache, at + CACHE_TTL_MS - 1)).toBe(true);
    expect(isCacheFresh(cache, at + CACHE_TTL_MS)).toBe(false);
    expect(isCacheFresh(cache, at - 1)).toBe(false);
    expect(isCacheFresh(emptyCache(), at)).toBe(false);
    expect(isInFailureBackoff(cache, at + FAILURE_BACKOFF_MS - 1)).toBe(true);
    expect(isInFailureBackoff(cache, at + FAILURE_BACKOFF_MS)).toBe(false);
    expect(isInFailureBackoff(emptyCache(), at)).toBe(false);
  });

  test("a notice is throttled 24 hours for the same version only", () => {
    const at = Date.parse("2026-12-16T10:00:00.000Z");
    const cache = sample({ lastNotifiedVersion: "1.21.0", lastNotifiedAt: new Date(at).toISOString() });
    expect(shouldThrottleNotice(cache, "1.21.0", at + NOTIFY_THROTTLE_MS - 1)).toBe(true);
    expect(shouldThrottleNotice(cache, "1.21.0", at + NOTIFY_THROTTLE_MS)).toBe(false);
    expect(shouldThrottleNotice(cache, "1.22.0", at + 1000)).toBe(false);
    expect(shouldThrottleNotice(emptyCache(), "1.21.0", at)).toBe(false);
  });
});

describe("resolveRegistryBase", () => {
  test("defaults to the npm registry", () => {
    expect(resolveRegistryBase({})).toBe(DEFAULT_REGISTRY_URL);
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "" })).toBe(DEFAULT_REGISTRY_URL);
  });

  test("accepts https and loopback http, trims trailing slashes, and rejects everything else", () => {
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "https://mirror.example/wachiman//" })).toBe("https://mirror.example/wachiman");
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "http://127.0.0.1:8080/w" })).toBe("http://127.0.0.1:8080/w");
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "http://localhost:1/w" })).toBe("http://localhost:1/w");
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "http://[::1]:9/w" })).toBe("http://[::1]:9/w");
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "http://registry.example/w" })).toBeUndefined();
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "ftp://127.0.0.1/w" })).toBeUndefined();
    expect(resolveRegistryBase({ WACHIMAN_UPDATE_CHECK_URL: "nonsense" })).toBeUndefined();
  });
});

describe("fetchTagSnapshot against a loopback server", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  const requests: { path: string; accept: string | null }[] = [];
  afterEach(() => {
    void server?.stop(true);
    server = undefined;
    requests.length = 0;
  });
  const serve = (handler: (req: Request) => Response | Promise<Response>) => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        requests.push({ path: new URL(req.url).pathname, accept: req.headers.get("accept") });
        return handler(req);
      },
    });
    return { WACHIMAN_UPDATE_CHECK_URL: `http://127.0.0.1:${server.port}/wachiman` };
  };

  test("GETs /wachiman/<tag> and parses version and wachimanRelease", async () => {
    const env = serve(() => Response.json({ name: "wachiman", version: "2.0.0-beta.5", wachimanRelease: rich("2.0.0-beta.5") }));
    const got = await fetchTagSnapshot("next", { env });
    expect(got?.version).toBe("2.0.0-beta.5");
    expect(got?.release?.importance).toBe("notable");
    expect(requests).toEqual([{ path: "/wachiman/next", accept: "application/json" }]);
  });

  test("a stale wachimanRelease degrades to routine", async () => {
    const env = serve(() => Response.json({ version: "2.0.0-beta.6", wachimanRelease: rich("2.0.0-beta.5") }));
    expect((await fetchTagSnapshot("latest", { env }))?.release?.importance).toBe("routine");
  });

  test("an invalid override is never fetched", async () => {
    let calls = 0;
    const fake = (async () => (calls++, Response.json({ version: "1.0.0" }))) as unknown as typeof fetch;
    expect(await fetchTagSnapshot("latest", { env: { WACHIMAN_UPDATE_CHECK_URL: "http://registry.example/w" }, fetch: fake })).toBeNull();
    expect(calls).toBe(0);
  });

  test("a redirect is refused, so nothing is followed", async () => {
    const env = serve((req) =>
      new URL(req.url).pathname === "/elsewhere"
        ? Response.json({ version: "9.9.9" })
        : new Response(null, { status: 302, headers: { location: "/elsewhere" } }),
    );
    expect(await fetchTagSnapshot("latest", { env })).toBeNull();
    expect(requests.map((r) => r.path)).toEqual(["/wachiman/latest"]);
  });

  test.each([
    ["an HTTP 500", () => new Response("boom", { status: 500 })],
    ["a 404", () => new Response("{}", { status: 404 })],
    ["invalid JSON", () => new Response("<html>")],
    ["a body that is not an object", () => Response.json("1.0.0")],
    ["a version that is not a release", () => Response.json({ version: "1.0.0-dev-abc" })],
    ["a missing version", () => Response.json({ name: "wachiman" })],
  ])("%s is null", async (_name, make) => {
    const env = serve(make);
    expect(await fetchTagSnapshot("latest", { env })).toBeNull();
  });

  test("a hanging server ends at the abort signal", async () => {
    const env = serve(() => new Promise<Response>(() => undefined));
    const started = Date.now();
    expect(await fetchTagSnapshot("latest", { env, signal: AbortSignal.timeout(150) })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe("formatUpdateNotice", () => {
  const candidate = (over: Partial<UpdateCandidate> = {}, release: Record<string, unknown> = {}): UpdateCandidate => ({
    from: "2.0.0-beta.4",
    to: "2.0.0-beta.5",
    channel: "next",
    graduated: false,
    release: parseReleaseMetadata("2.0.0-beta.5", rich("2.0.0-beta.5", release)),
    ...over,
  });
  const marked: Paint = (text, tone) => `<${tone}>${text}</${tone}>`;

  test("rich: headline, aligned links, a spacer, then upgrade and silence", () => {
    expect(formatUpdateNotice(candidate())).toBe(
      [
        "",
        "│ Wachiman update available: v2.0.0-beta.4 → v2.0.0-beta.5 (next)",
        "│ Reviews cost 30% less",
        "│",
        "│   Benchmarks:  https://wachiman.dev/benchmarks",
        "│   Blog post:   https://wachiman.dev/blog/beta-5",
        "│   Release:     https://github.com/niway-dev/wachiman/releases/tag/v2.0.0-beta.5",
        "│",
        "│   Upgrade:     wachiman upgrade",
        "│   Silence:     WACHIMAN_NO_UPDATE_CHECK=1 (or --no-update-check)",
        "",
      ].join("\n"),
    );
  });

  test("compact: no headline and no extra links gives the first line, Release, Upgrade and Silence", () => {
    const out = formatUpdateNotice(
      candidate({ channel: "latest", from: "1.20.0", to: "1.21.0", release: parseReleaseMetadata("1.21.0", undefined) }),
    );
    expect(out).toBe(
      [
        "",
        "│ Wachiman update available: v1.20.0 → v1.21.0",
        "│   Release:  https://github.com/niway-dev/wachiman/releases/tag/v1.21.0",
        "│   Upgrade:  wachiman upgrade",
        "│   Silence:  WACHIMAN_NO_UPDATE_CHECK=1 (or --no-update-check)",
        "",
      ].join("\n"),
    );
  });

  test("a graduation names the latest channel", () => {
    const out = formatUpdateNotice(candidate({ channel: "latest", graduated: true, to: "2.0.0" }));
    expect(out).toContain("v2.0.0-beta.4 → v2.0.0 (latest)");
  });

  test("TERM=dumb is ASCII", () => {
    const out = formatUpdateNotice(candidate(), { env: { TERM: "dumb" } });
    expect(out).toContain("| Wachiman update available: v2.0.0-beta.4 -> v2.0.0-beta.5 (next)");
    expect(out).not.toMatch(/[│→]/);
  });

  test("NO_COLOR: the plain painter adds no escape code", () => {
    expect(formatUpdateNotice(candidate(), { env: { NO_COLOR: "1" } })).not.toContain(ESC);
  });

  test("paints the rail, the title, the versions and the command", () => {
    const out = formatUpdateNotice(candidate(), { paint: marked, upgradeCommand: "npm i -g wachiman" });
    expect(out).toContain(
      "<brand>│</brand> <strong>Wachiman update available:</strong> <muted>v2.0.0-beta.4</muted> <muted>→</muted> <brand>v2.0.0-beta.5</brand> <muted>(next)</muted>",
    );
    expect(out).toContain("<accent>npm i -g wachiman</accent>");
    expect(out).toContain("<muted>WACHIMAN_NO_UPDATE_CHECK=1 (or --no-update-check)</muted>");
  });
});

const npmInstall: InstallKind = { kind: "npm", root: "/usr/lib/node_modules/wachiman" };
const tty = { isTTY: true };

describe("shouldCheckUpdates", () => {
  const base = (over: Partial<CheckEligibility> = {}): CheckEligibility => ({
    command: "doctor",
    argv: [],
    env: {},
    streams: { stdout: tty, stderr: tty },
    version: "1.20.0",
    install: npmInstall,
    noUpdateCheck: false,
    ...over,
  });

  test("an interactive local, doctor or status on a released npm install is checked", () => {
    for (const command of ["local", "doctor", "status"]) expect(shouldCheckUpdates(base({ command }))).toBe(true);
    expect(shouldCheckUpdates(base({ version: "2.0.0-beta.4" }))).toBe(true);
    expect(shouldCheckUpdates(base({ install: { kind: "exe", version: "1.20.0" } }))).toBe(true);
  });

  test.each([
    ["an ineligible command", { command: "review" }],
    ["--no-update-check", { noUpdateCheck: true }],
    ["WACHIMAN_NO_UPDATE_CHECK=1", { env: { WACHIMAN_NO_UPDATE_CHECK: "1" } }],
    ["WACHIMAN_NO_UPDATE_CHECK=true", { env: { WACHIMAN_NO_UPDATE_CHECK: "true" } }],
    ["DO_NOT_TRACK=1", { env: { DO_NOT_TRACK: "1" } }],
    ["CI", { env: { CI: "true" } }],
    ["GITHUB_ACTIONS", { env: { GITHUB_ACTIONS: "true" } }],
    ["stdout not a TTY", { streams: { stdout: {}, stderr: tty } }],
    ["stderr not a TTY", { streams: { stdout: tty, stderr: { isTTY: false } } }],
    ["--help", { command: "doctor", argv: ["doctor", "--help"] }],
    ["-h", { command: "status", argv: ["status", "-h"] }],
    ["--json", { argv: ["--json"] }],
    ["--format json", { command: "local", argv: ["--base", "main", "--format", "json"] }],
    ["--format=json", { command: "local", argv: ["--format=json"] }],
    ["a source install", { install: { kind: "source", root: "/clone" } satisfies InstallKind }],
    ["an unknown version", { version: "unknown" }],
    ["a -dev- build", { version: "1.20.0-dev-abc1234" }],
    ["a pre-release -dev- build", { version: "2.0.0-beta.4-dev-abc1234" }],
    ["a version that is not a release", { version: "main" }],
  ] as [string, Partial<CheckEligibility>][])("is suppressed for %s", (_name, over) => {
    expect(shouldCheckUpdates(base(over))).toBe(false);
  });

  test("the off switches follow the DO_NOT_TRACK convention", () => {
    for (const value of [undefined, "", "0", "false", " FALSE "]) expect(isEnvDisabled(value)).toBe(false);
    for (const value of ["1", "true", "yes", "anything"]) expect(isEnvDisabled(value)).toBe(true);
    expect(shouldCheckUpdates(base({ env: { WACHIMAN_NO_UPDATE_CHECK: "0" } }))).toBe(true);
    expect(shouldCheckUpdates(base({ env: { CI: "" } }))).toBe(true);
  });

  test("--format json and --help after -- are not flags", () => {
    expect(shouldCheckUpdates(base({ command: "local", argv: ["--", "--json"] }))).toBe(true);
    expect(shouldCheckUpdates(base({ command: "local", argv: ["--", "--help"] }))).toBe(true);
  });
});

describe("startUpdateCheck and finishUpdateCheck", () => {
  const NOW = Date.parse("2026-12-16T12:00:00.000Z");
  const eligible = (home: string, over: Partial<Parameters<typeof startUpdateCheck>[0]> = {}) => ({
    command: "doctor",
    argv: [] as string[],
    env: {} as Record<string, string | undefined>,
    streams: { stdout: tty, stderr: tty },
    version: "1.20.0",
    install: npmInstall,
    noUpdateCheck: false,
    home,
    now: () => NOW,
    ...over,
  });
  const registry = (answers: Record<string, unknown>) => {
    const asked: string[] = [];
    const fake = (async (url: string) => {
      asked.push(url);
      const tag = url.split("/").pop()!;
      return tag in answers ? Response.json(answers[tag]) : new Response("no", { status: 404 });
    }) as unknown as typeof fetch;
    return { asked, fake };
  };
  const finish = (handle: ReturnType<typeof startUpdateCheck>, over: Partial<Parameters<typeof finishUpdateCheck>[1]> = {}) => {
    const out: string[] = [];
    const done = finishUpdateCheck(handle, {
      exitCode: 0,
      fastCommand: true,
      paint: (text) => text,
      env: {},
      writeStderr: (text) => out.push(text),
      now: () => NOW,
      ...over,
    });
    return { out, done };
  };

  test("a cold cache asks latest, prints a notable notice, and caches the answer", async () => {
    const home = temp();
    const { asked, fake } = registry({ latest: { version: "1.21.0", wachimanRelease: rich("1.21.0") } });
    const handle = startUpdateCheck(eligible(home, { fetch: fake }));
    const { out, done } = finish(handle);
    await done;
    expect(asked).toEqual([`${DEFAULT_REGISTRY_URL}/latest`]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("Wachiman update available: v1.20.0 → v1.21.0");
    expect(out[0]).toContain("wachiman upgrade");
    const cache = readUpdateCache(home)!;
    expect(cache.checkedAt).toBe(new Date(NOW).toISOString());
    expect(cache.failedAt).toBeNull();
    expect(cache.lastNotifiedVersion).toBe("1.21.0");
    expect(statSync(updateCachePath(home)).mode & 0o777).toBe(0o600);
  });

  test("a pre-release install asks latest and next and follows next", async () => {
    const home = temp();
    const { asked, fake } = registry({
      latest: { version: "1.30.0" },
      next: { version: "2.0.0-beta.5", wachimanRelease: rich("2.0.0-beta.5") },
    });
    const { out, done } = finish(startUpdateCheck(eligible(home, { version: "2.0.0-beta.4", fetch: fake })));
    await done;
    expect(asked.sort()).toEqual([`${DEFAULT_REGISTRY_URL}/latest`, `${DEFAULT_REGISTRY_URL}/next`]);
    expect(out[0]).toContain("v2.0.0-beta.4 → v2.0.0-beta.5 (next)");
  });

  test("a routine release prints nothing but is cached", async () => {
    const home = temp();
    const { fake } = registry({ latest: { version: "1.20.1" } });
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake })));
    await done;
    expect(out).toEqual([]);
    expect(readUpdateCache(home)?.latest?.version).toBe("1.20.1");
  });

  test("the notice is shown once a day for a version, then again for a newer one", async () => {
    const home = temp();
    let latest: unknown = { version: "1.21.0", wachimanRelease: rich("1.21.0") };
    const fake = (async () => Response.json(latest)) as unknown as typeof fetch;
    const run = async (now: number) => {
      const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake, now: () => now })), { now: () => now });
      await done;
      return out.length;
    };
    expect(await run(NOW)).toBe(1);
    expect(await run(NOW + 60_000)).toBe(0);
    latest = { version: "1.22.0", wachimanRelease: rich("1.22.0", { importance: "major" }) };
    expect(await run(NOW + CACHE_TTL_MS + 1)).toBe(1);
    expect(readUpdateCache(home)?.lastNotifiedVersion).toBe("1.22.0");
  });

  test("a fresh cache makes no request and still prints", async () => {
    const home = temp();
    writeUpdateCache(home, { ...emptyCache(), checkedAt: new Date(NOW - 1000).toISOString(), latest: snapshot("1.21.0", "notable") });
    let calls = 0;
    const fake = (async () => (calls++, Response.json({}))) as unknown as typeof fetch;
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake })));
    await done;
    expect(calls).toBe(0);
    expect(out).toHaveLength(1);
  });

  test("inside the failure backoff there is no request and no notice from nothing", async () => {
    const home = temp();
    writeUpdateCache(home, { ...emptyCache(), failedAt: new Date(NOW - 1000).toISOString() });
    let calls = 0;
    const fake = (async () => (calls++, Response.json({}))) as unknown as typeof fetch;
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake })));
    await done;
    expect(calls).toBe(0);
    expect(out).toEqual([]);
  });

  test("a failed request records failedAt, keeps the earlier notice record, and prints nothing", async () => {
    const home = temp();
    writeUpdateCache(home, {
      ...emptyCache(),
      checkedAt: new Date(NOW - CACHE_TTL_MS - 1).toISOString(),
      lastNotifiedVersion: "1.19.0",
      lastNotifiedAt: new Date(NOW - 5 * CACHE_TTL_MS).toISOString(),
    });
    const fake = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake })));
    await done;
    expect(out).toEqual([]);
    const cache = readUpdateCache(home)!;
    expect(cache.failedAt).toBe(new Date(NOW).toISOString());
    expect(cache.lastNotifiedVersion).toBe("1.19.0");
  });

  test("a rejecting fetch never throws out of finish", async () => {
    const home = temp();
    const fake = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake })));
    await expect(done).resolves.toBeUndefined();
    expect(out).toEqual([]);
  });

  test.each([2, 130])("exit %d: no notice, and the request is cancelled without counting as a failure", async (exitCode) => {
    const home = temp();
    writeUpdateCache(home, {
      ...emptyCache(),
      checkedAt: new Date(NOW - CACHE_TTL_MS - 1).toISOString(),
      latest: snapshot("1.21.0", "notable"),
    });
    const fake = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      )) as unknown as typeof fetch;
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake })), { exitCode });
    await done;
    await Bun.sleep(20);
    expect(out).toEqual([]);
    expect(readUpdateCache(home)?.failedAt).toBeNull();
  });

  test("an inactive check does nothing", async () => {
    const home = temp();
    let calls = 0;
    const fake = (async () => (calls++, Response.json({}))) as unknown as typeof fetch;
    for (const over of [{ env: { CI: "1" } }, { noUpdateCheck: true }, { streams: { stdout: {}, stderr: tty } }, { command: "review" }]) {
      const handle = startUpdateCheck(eligible(home, { fetch: fake, ...over }));
      expect(handle).toEqual({ active: false });
      const { out, done } = finish(handle);
      await done;
      expect(out).toEqual([]);
    }
    expect(calls).toBe(0);
    expect(existsSync(updateCachePath(home))).toBe(false);
  });

  test("cancelUpdateCheck aborts a request that is in flight and writes nothing", async () => {
    const home = temp();
    const fake = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      )) as unknown as typeof fetch;
    const handle = startUpdateCheck(eligible(home, { fetch: fake }));
    cancelUpdateCheck(handle);
    await Bun.sleep(20);
    expect(existsSync(updateCachePath(home))).toBe(false);
  });

  test("a standalone executable is told to download the newer one", async () => {
    const home = temp();
    const { fake } = registry({ latest: { version: "1.21.0", wachimanRelease: rich("1.21.0") } });
    const { out, done } = finish(startUpdateCheck(eligible(home, { fetch: fake, install: { kind: "exe", version: "1.20.0" } })));
    await done;
    expect(out[0]).toContain("download the newer executable");
  });

  test("a fast command stops waiting for a hanging registry after about 300 ms and records the failure", async () => {
    const home = temp();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => undefined) });
    try {
      const env = { WACHIMAN_UPDATE_CHECK_URL: `http://127.0.0.1:${server.port}/wachiman` };
      const handle = startUpdateCheck(eligible(home, { env }));
      const started = Date.now();
      const { out, done } = finish(handle, { env });
      await done;
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(FAST_EXIT_WAIT_MS - 50);
      expect(took).toBeLessThan(FAST_EXIT_WAIT_MS + 700);
      expect(out).toEqual([]);
      expect(readUpdateCache(home)?.failedAt).toBe(new Date(NOW).toISOString());
      // The backoff keeps the next run from paying again: active from cache, with no pending fetch.
      const next = startUpdateCheck(eligible(home, { env, now: () => NOW + 1000 }));
      try {
        expect(next.active).toBe(true);
        expect(next.active ? next.pending : "inactive").toBeUndefined();
      } finally {
        cancelUpdateCheck(next);
      }
    } finally {
      void server.stop(true);
    }
  });

  test("a slow command waits up to the full timeout, and the hanging request is aborted by it", async () => {
    const home = temp();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => undefined) });
    try {
      const env = { WACHIMAN_UPDATE_CHECK_URL: `http://127.0.0.1:${server.port}/wachiman` };
      const started = Date.now();
      const { out, done } = finish(startUpdateCheck(eligible(home, { env })), { env, fastCommand: false });
      await done;
      expect(Date.now() - started).toBeLessThan(2500);
      expect(out).toEqual([]);
      expect(readUpdateCache(home)?.failedAt).toBe(new Date(NOW).toISOString());
    } finally {
      void server.stop(true);
    }
  });
});
