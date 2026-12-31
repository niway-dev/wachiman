import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { CommandResult, CommandRunner } from "./gh";
import {
  formatPrBody,
  isFormatPrCommand,
  matchesBranchPattern,
  parsePatterns,
  runPrTemplateWorkflow,
  shouldSkipPullRequest,
} from "./workflow";

const HEAD = "1234567890abcdef1234567890abcdef12345678";

const VALID_BODY = `| | |
| --- | --- |
| **Type** | Feature |
| **Issue** | None |
| **Risk** | 🟢 Low: docs only |
| **Rollout** | No production effect |
| **Release** | No release |
| **Evidence** | Command output |
| **Decisions** | None |

## Needs you

Nothing. Merge when checks are green.

## What

Adds a reusable workflow.

## Why

Automates PR description checks.

## Evidence

| Criterion | Evidence |
| --- | --- |
| Tests pass | CI \`test\` |

<!-- wachiman:confidence:start -->
<!-- wachiman:confidence:end -->

<sub>Describes commit ${HEAD}.</sub>
`;

const OUT_OF_ORDER_BODY = `| | |
| --- | --- |
| **Why** | wrong row |
| **Risk** | 🟢 Low: docs only |
| **Type** | Feature |
| **Issue** | None |
| **Rollout** | No production effect |
| **Release** | No release |
| **Evidence** | Command output |
| **Decisions** | None |

## Why

Automates PR description checks.

## What

Adds a reusable workflow.

## Needs you

Nothing. Merge when checks are green.

## Extra thoughts

Author note that must never be deleted.

## Evidence

| Criterion | Evidence |
| --- | --- |
| Tests pass | CI \`test\` |

<!-- wachiman:confidence:start -->
<!-- wachiman:confidence:end -->

<sub>Describes commit ${HEAD}.</sub>
`;

interface FakePr {
  title?: string;
  body?: string;
  headSha?: string;
  baseRef?: string;
  baseRepo?: string;
  headRepo?: string;
  choiceJson?: string | null;
  riskToml?: string | null;
  diff?: string;
  editResult?: CommandResult;
}

function fakeRunner(pr: FakePr = {}) {
  const baseRepo = pr.baseRepo ?? "acme/app";
  const headRepo = pr.headRepo ?? baseRepo;
  const headSha = pr.headSha ?? HEAD;
  const baseRef = pr.baseRef ?? "main";
  const isCrossRepository = headRepo !== baseRepo;
  const [headOwner, headName] = headRepo.split("/");
  const state = {
    body: pr.body ?? VALID_BODY,
    editedBodies: [] as string[],
    commands: [] as string[][],
  };

  const run: CommandRunner = (cmd) => {
    state.commands.push(cmd);
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({
          title: pr.title ?? "feat: add workflow",
          body: state.body,
          headRefOid: headSha,
          baseRefName: baseRef,
          commits: [{ messageHeadline: "feat: add workflow", messageBody: "" }],
          files: [{ path: "docs/pr-template.md" }],
          url: `https://github.com/${baseRepo}/pull/42`,
          isCrossRepository,
          headRepository: { name: headName },
          headRepositoryOwner: { login: headOwner },
        }),
        stderr: "",
      };
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "diff") {
      return {
        code: 0,
        stdout:
          pr.diff ??
          "diff --git a/docs/pr-template.md b/docs/pr-template.md\n--- a/docs/pr-template.md\n+++ b/docs/pr-template.md\n@@ -1 +1 @@\n-a\n+b\n",
        stderr: "",
      };
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "edit") {
      const idx = cmd.indexOf("--body-file");
      const content = idx !== -1 ? readFileSync(cmd[idx + 1]!, "utf8") : "";
      if (pr.editResult && pr.editResult.code !== 0) return pr.editResult;
      state.editedBodies.push(content);
      state.body = content;
      return pr.editResult ?? { code: 0, stdout: "", stderr: "" };
    }
    if (cmd[0] === "gh" && cmd[1] === "api") {
      const endpoint = cmd[cmd.length - 1] ?? "";
      if (endpoint.includes("/contents/.github/pr-template.json")) {
        return pr.choiceJson != null
          ? { code: 0, stdout: pr.choiceJson, stderr: "" }
          : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      }
      if (endpoint.includes("/contents/.github/pr-risk.toml")) {
        return pr.riskToml != null
          ? { code: 0, stdout: pr.riskToml, stderr: "" }
          : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      }
      if (endpoint.includes("/commits/")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
    }
    return { code: 1, stdout: "", stderr: `unexpected command: ${cmd.join(" ")}` };
  };

  return { run, state };
}

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (text: string) => void out.push(text),
      stderr: (line: string) => void err.push(line),
    },
  };
}

describe("parsePatterns and matchesBranchPattern", () => {
  test("splits commas, trims whitespace and drops empty items", () => {
    expect(parsePatterns(" design/ , release-please-- ,, dependabot/* ")).toEqual(["design/", "release-please--", "dependabot/*"]);
    expect(parsePatterns("")).toEqual([]);
  });

  test("matches plain entries as prefixes and entries with `*` as anchored globs", () => {
    expect(matchesBranchPattern("design/pr-template", "design/")).toBe(true);
    expect(matchesBranchPattern("feat/design/pr-template", "design/")).toBe(false);
    expect(matchesBranchPattern("design/pr-template", "design/*")).toBe(true);
    expect(matchesBranchPattern("design/a/b", "design/*")).toBe(true);
    expect(matchesBranchPattern("feat/design/a", "design/*")).toBe(false);
    expect(matchesBranchPattern("release-please--branches--main", "release-please--")).toBe(true);
    expect(matchesBranchPattern("chore/v1.0-release", "chore/v1.0-*")).toBe(true);
    expect(matchesBranchPattern("chore/v1X0-release", "chore/v1.0-*")).toBe(false);
  });
});

describe("shouldSkipPullRequest", () => {
  const defaults = {
    skipDrafts: true,
    skipBranchPrefixes: "design/,release-please--,dependabot/",
    skipLabel: "skip-pr-template",
  };

  test("skips draft PRs when skipDrafts is true and runs them when false", () => {
    expect(shouldSkipPullRequest({ draft: true, headRef: "feat/x", labels: [] }, defaults)).toEqual({
      skip: true,
      reason: "pull request is a draft",
    });
    expect(shouldSkipPullRequest({ draft: true, headRef: "feat/x", labels: [] }, { ...defaults, skipDrafts: false })).toEqual({
      skip: false,
    });
  });

  test("skips PRs carrying the escape label case-insensitively and ignores empty skipLabel", () => {
    expect(shouldSkipPullRequest({ draft: false, headRef: "feat/x", labels: ["bug", "Skip-PR-Template"] }, defaults)).toEqual({
      skip: true,
      reason: 'pull request carries escape label "Skip-PR-Template"',
    });
    expect(
      shouldSkipPullRequest({ draft: false, headRef: "feat/x", labels: ["skip-pr-template"] }, { ...defaults, skipLabel: "" }),
    ).toEqual({ skip: false });
  });

  test("skips matching branch prefixes and globs", () => {
    expect(shouldSkipPullRequest({ draft: false, headRef: "design/new-flow", labels: [] }, defaults)).toEqual({
      skip: true,
      reason: 'branch "design/new-flow" matches skipped pattern "design/"',
    });
    expect(shouldSkipPullRequest({ draft: false, headRef: "dependabot/github_actions/foo", labels: [] }, defaults)).toEqual({
      skip: true,
      reason: 'branch "dependabot/github_actions/foo" matches skipped pattern "dependabot/"',
    });
    expect(shouldSkipPullRequest({ draft: false, headRef: "feat/normal", labels: ["enhancement"] }, defaults)).toEqual({
      skip: false,
    });
  });
});

describe("isFormatPrCommand", () => {
  test("matches `/format-pr` as the whole comment, in any case, with trailing whitespace", () => {
    expect(isFormatPrCommand("/format-pr")).toBe(true);
    expect(isFormatPrCommand("/format-pr  \r\n")).toBe(true);
    expect(isFormatPrCommand("/FORMAT-PR")).toBe(true);
  });

  test("rejects mid-body mentions, leading whitespace, and extra words", () => {
    expect(isFormatPrCommand("thanks, /format-pr")).toBe(false);
    expect(isFormatPrCommand(" /format-pr")).toBe(false);
    expect(isFormatPrCommand("/format-pr please")).toBe(false);
    // A Wachiman mention is the review workflow's, never this one's: it would also start a model answer.
    expect(isFormatPrCommand("/wachiman format-pr")).toBe(false);
    expect(isFormatPrCommand("/wachiman review")).toBe(false);
    expect(isFormatPrCommand("hello world")).toBe(false);
  });
});

describe("formatPrBody", () => {
  test("reorders an out-of-order description without deleting author text and calls gh pr edit", () => {
    const { run, state } = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const { out, io } = makeIo();
    const result = formatPrBody(42, "acme/app", io, { run, skipFork: true });
    expect(result).toEqual({ status: "updated" });
    expect(state.editedBodies).toHaveLength(1);
    const updated = state.editedBodies[0]!;
    expect(updated).toContain("Author note that must never be deleted.");
    expect(updated.indexOf("## Needs you")).toBeLessThan(updated.indexOf("## What"));
    expect(updated.indexOf("## What")).toBeLessThan(updated.indexOf("## Why"));
    expect(updated.indexOf("## Why")).toBeLessThan(updated.indexOf("## Evidence"));
    expect(updated).toContain("<details><summary><b>Notes</b></summary>");
    expect(out.join("")).toContain("updated pull request #42");
  });

  test("does not call gh pr edit when the description is already in template order", () => {
    const { run, state } = fakeRunner({ body: VALID_BODY });
    const { out, io } = makeIo();
    const result = formatPrBody(42, "acme/app", io, { run, skipFork: true });
    expect(result).toEqual({ status: "unchanged" });
    expect(state.editedBodies).toHaveLength(0);
    expect(out.join("")).toContain("already in the template's order");
  });

  test("skips fork pull requests when skipFork is true", () => {
    const { run, state } = fakeRunner({ body: OUT_OF_ORDER_BODY, headRepo: "forker/app" });
    const { out, io } = makeIo();
    const result = formatPrBody(42, "acme/app", io, { run, skipFork: true });
    expect(result).toEqual({ status: "skipped-fork" });
    expect(state.editedBodies).toHaveLength(0);
    expect(out.join("")).toContain("skipping automatic format");
  });

  test("adds a pull-requests: write hint when gh pr edit fails with 403", () => {
    const { run } = fakeRunner({
      body: OUT_OF_ORDER_BODY,
      editResult: { code: 1, stdout: "", stderr: "GraphQL: Resource not accessible by integration (HTTP 403)" },
    });
    const { io } = makeIo();
    expect(() => formatPrBody(42, "acme/app", io, { run, skipFork: true })).toThrow(/pull-requests: write/);
  });

  test("uses the PR head commit's custom .github/pr-template.json", () => {
    const { run, state } = fakeRunner({
      body: VALID_BODY,
      choiceJson: JSON.stringify({ add: ["screenshots"] }),
    });
    const { io } = makeIo();
    const result = formatPrBody(42, "acme/app", io, { run, skipFork: true });
    expect(result).toEqual({ status: "updated" });
    expect(state.editedBodies[0]).toContain("## Screenshots");
  });
});

describe("runPrTemplateWorkflow", () => {
  const baseEnv = {
    GITHUB_REPOSITORY: "acme/app",
    PR: "42",
    WACHIMAN_PR_TEMPLATE_EVENT: "pull_request",
    WACHIMAN_PR_TEMPLATE_MODE: "check",
    WACHIMAN_PR_TEMPLATE_AUTO_FORMAT: "false",
    WACHIMAN_PR_TEMPLATE_ALLOW_BREAKING: "false",
    WACHIMAN_PR_TEMPLATE_SKIP_DRAFTS: "true",
    WACHIMAN_PR_TEMPLATE_SKIP_BRANCH_PREFIXES: "design/,release-please--,dependabot/",
    WACHIMAN_PR_TEMPLATE_SKIP_LABEL: "skip-pr-template",
    WACHIMAN_PR_DRAFT: "false",
    WACHIMAN_PR_HEAD_REF: "feat/add-workflow",
    WACHIMAN_PR_LABELS_JSON: "[]",
  };

  test("default mode=check passes on a valid PR description without calling gh pr edit", () => {
    const { run, state } = fakeRunner({ body: VALID_BODY });
    const { out, err, io } = makeIo();
    const code = runPrTemplateWorkflow(baseEnv, io, { run });
    expect(code).toBe(0);
    expect(out.join("")).toBe("ok\n");
    expect(err).toEqual([]);
    expect(state.editedBodies).toHaveLength(0);
  });

  test("default mode=check exits 1 with findings on an out-of-order PR description", () => {
    const { run, state } = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const { err, io } = makeIo();
    const code = runPrTemplateWorkflow(baseEnv, io, { run });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("heading-order");
    expect(state.editedBodies).toHaveLength(0);
  });

  test("auto_format=true reorders the PR body first and then passes check", () => {
    const { run, state } = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const { out, err, io } = makeIo();
    const code = runPrTemplateWorkflow({ ...baseEnv, WACHIMAN_PR_TEMPLATE_AUTO_FORMAT: "true" }, io, { run });
    expect(code).toBe(0);
    expect(state.editedBodies).toHaveLength(1);
    expect(out.join("")).toContain("updated pull request #42");
    expect(out.join("")).toContain("ok\n");
    expect(err).toEqual([]);
  });

  test("auto_format=true on a fork PR skips edit and still runs read-only check", () => {
    const { run, state } = fakeRunner({ body: VALID_BODY, headRepo: "forker/app" });
    const { out, io } = makeIo();
    const code = runPrTemplateWorkflow({ ...baseEnv, WACHIMAN_PR_TEMPLATE_AUTO_FORMAT: "true" }, io, { run });
    expect(code).toBe(0);
    expect(state.editedBodies).toHaveLength(0);
    expect(out.join("")).toContain("skipping automatic format");
    expect(out.join("")).toContain("ok\n");
  });

  test("mode=format reorders the PR body and exits 0 without failing on missing required content", () => {
    const { run, state } = fakeRunner({ body: "## What\n\nJust a short note.\n" });
    const { out, err, io } = makeIo();
    const code = runPrTemplateWorkflow({ ...baseEnv, WACHIMAN_PR_TEMPLATE_MODE: "format" }, io, { run });
    expect(code).toBe(0);
    expect(state.editedBodies).toHaveLength(1);
    expect(state.editedBodies[0]).toContain("Just a short note.");
    expect(out.join("")).toContain("updated pull request #42");
    expect(err).toEqual([]);
  });

  test("skips draft PRs, design/* branches and skip-pr-template label without calling gh", () => {
    for (const override of [
      { WACHIMAN_PR_DRAFT: "true" },
      { WACHIMAN_PR_HEAD_REF: "design/api-sketch" },
      { WACHIMAN_PR_LABELS_JSON: JSON.stringify(["skip-pr-template"]) },
    ]) {
      const { run, state } = fakeRunner();
      const { out, io } = makeIo();
      const code = runPrTemplateWorkflow({ ...baseEnv, ...override }, io, { run });
      expect(code).toBe(0);
      expect(out.join("")).toContain("skipped pull request #42");
      expect(state.commands).toEqual([]);
    }
  });

  test("returns exit 2 on an invalid mode", () => {
    const { run } = fakeRunner();
    const { err, io } = makeIo();
    const code = runPrTemplateWorkflow({ ...baseEnv, WACHIMAN_PR_TEMPLATE_MODE: "bogus" }, io, { run });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain('Invalid mode "bogus"');
  });

  test("issue_comment /format-pr formats when sent by operator and ignores others/bots/non-commands", () => {
    const commentEnv = {
      GITHUB_REPOSITORY: "acme/app",
      PR: "42",
      WACHIMAN_PR_TEMPLATE_EVENT: "issue_comment",
      WACHIMAN_OPERATOR: "csdev19",
      WACHIMAN_COMMENT_AUTHOR: "csdev19",
      WACHIMAN_COMMENT_AUTHOR_TYPE: "User",
      REQUEST: "/format-pr",
    };

    // Operator happy path
    const ok = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const okIo = makeIo();
    expect(runPrTemplateWorkflow(commentEnv, okIo.io, { run: ok.run })).toBe(0);
    expect(ok.state.editedBodies).toHaveLength(1);

    // A second login in a comma-separated operator list works, case-insensitively.
    const second = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const secondIo = makeIo();
    expect(
      runPrTemplateWorkflow(
        { ...commentEnv, WACHIMAN_OPERATOR: "csdev19,Second", WACHIMAN_COMMENT_AUTHOR: "SECOND" },
        secondIo.io,
        { run: second.run },
      ),
    ).toBe(0);
    expect(second.state.editedBodies).toHaveLength(1);

    // A substring of an operator login is not an operator.
    const substring = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const substringIo = makeIo();
    expect(
      runPrTemplateWorkflow(
        { ...commentEnv, WACHIMAN_OPERATOR: "csdev19,bobby", WACHIMAN_COMMENT_AUTHOR: "bob" },
        substringIo.io,
        { run: substring.run },
      ),
    ).toBe(0);
    expect(substring.state.commands).toEqual([]);

    // Non-operator ignored
    const other = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const otherIo = makeIo();
    expect(runPrTemplateWorkflow({ ...commentEnv, WACHIMAN_COMMENT_AUTHOR: "stranger" }, otherIo.io, { run: other.run })).toBe(0);
    expect(other.state.commands).toEqual([]);

    // Bot ignored even if login matches
    const bot = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const botIo = makeIo();
    expect(runPrTemplateWorkflow({ ...commentEnv, WACHIMAN_COMMENT_AUTHOR_TYPE: "Bot" }, botIo.io, { run: bot.run })).toBe(0);
    expect(bot.state.commands).toEqual([]);

    // Extra words ignored
    const extra = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const extraIo = makeIo();
    expect(runPrTemplateWorkflow({ ...commentEnv, REQUEST: "/format-pr now" }, extraIo.io, { run: extra.run })).toBe(0);
    expect(extra.state.commands).toEqual([]);

    // Placeholder operator exits 2
    const badOp = fakeRunner({ body: OUT_OF_ORDER_BODY });
    const badOpIo = makeIo();
    expect(runPrTemplateWorkflow({ ...commentEnv, WACHIMAN_OPERATOR: "EDIT-THIS-github-login" }, badOpIo.io, { run: badOp.run })).toBe(2);
    expect(badOpIo.err.join("\n")).toContain("placeholder");
  });
});

describe("formatPrBody writes only over the description it read", () => {
  test("a description edited while it was formatted is left as is", () => {
    const fake = fakeRunner({ body: OUT_OF_ORDER_BODY });
    let views = 0;
    const run: CommandRunner = (cmd) => {
      if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view" && ++views === 2) fake.state.body = "edited by the author";
      return fake.run(cmd);
    };
    const { out, io } = makeIo();
    expect(formatPrBody(42, "acme/app", io, { run })).toEqual({ status: "skipped-stale" });
    expect(fake.state.editedBodies).toEqual([]);
    expect(out.join("")).toContain("changed while it was formatted");
  });
});
