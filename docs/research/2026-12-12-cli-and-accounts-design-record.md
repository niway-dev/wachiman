# The CLI, accounts and verified reviews: the 2026-11-09 design

This record keeps the design of 2026-11-09 that turned `wachiman local` into an installable CLI with
named account profiles, `setup`, `init`, `doctor`, one review motor with the verifier inside it, and
result `/2`. It was written as three documents (a canonical design, a command contract and a types
contract) on Claude Fable 5.1, then reviewed and reconciled by the parent session against the source
([the review](../audits/2026-11-09-cli-spec-review.md)). Most of it shipped; the living behavior is in
[accounts](../features/accounts.md), [account setup](../features/account-setup.md),
[npm package](../features/npm-package.md), [distribution](../features/distribution.md),
[verify](../features/verify.md), [review core](../features/review-core.md),
[local review](../features/local-review.md), [agent-operated setup](../features/agent-operated-setup.md)
and the [CLI reference](../cli.md). This page keeps what those do not: what was superseded, the
contract details as designed, the probes, the assumptions and the reconciliation with earlier drafts.

## Provenance

- Issues: [#134](https://github.com/niway-dev/wachiman/issues/134) (local install as a package) and
  [#137](https://github.com/niway-dev/wachiman/issues/137) (verifier).
  [#79](https://github.com/niway-dev/wachiman/issues/79) (reader, judge, local index) was **not**
  taken up: its gates were not met and the design built no reader/judge split.
- It replaced a 2026-11-08 draft (branch `design/local-cli-distribution`, 992 lines, contradictory
  sections, kept only as research). The owner's direction of 2026-11-08 and 2026-11-09 took precedence
  over every earlier packaging recommendation.
- It created the architecture records "the npm package requires Bun and ships the source behind a Node
  launcher; no Windows executable" ([npm package](../features/npm-package.md)) and "named account
  profiles, external configuration directories, project bindings in the home directory"
  ([accounts](../features/accounts.md)), and the result `/2` decision now in
  [review core](../features/review-core.md#decisions).
- It reused: the trust model ("an npm package now" was deferred, not refused; provenance designed
  together with npm), TypeScript on Bun with zero runtime dependencies, the two label axes, the review
  core behind ports (the subscription mode and its promise), repository identity for the history, the
  single product name, the then-draft three-modes design of
  [PR #135](https://github.com/niway-dev/wachiman/pull/135) (npm package `wachiman`, `skills install`,
  trusted publishing) and the then-draft verifier of [PR #138](https://github.com/niway-dev/wachiman/pull/138)
  (one verifier call per pull request).
- What it read before deciding: every architecture record title on `main` and the full text of the ones
  above; `src/cli.ts`, `src/local.ts`, `src/profiles.ts`, `src/providers/claude-code.ts`,
  `src/config.ts`, `src/history/store.ts`, `src/connectors/local-git.ts`, `bin/wachiman`,
  `scripts/install-local.sh`, `templates/*.yml`, `docs/formats/*.json`; the verifier on branch
  `feat/findings-verifier` (`src/verify.ts` and its `engine.ts`, `config.ts`, `formats.ts` changes);
  Laqi's `apps/cli/src/init/{args,options,prompt,run}.ts` (the one-resolver pattern, read 2026-11-09);
  the hub page [tool-doctor pattern](https://github.com/csdev19/general-knowledge/blob/main/conventions/tool-doctor-pattern.md);
  and Claude Code's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
  (read 2026-11-09). The repository was at `b3f60be`.
- Delivery was the CLI readiness stack ([its record](2026-12-12-account-setup-record.md)) and the
  [working-tree audit](../audits/2026-11-10-cli-working-tree.md). All runtime acceptance rows were
  unchecked when the design was written; no install, compilation, auth subprocess or model review had
  run. When a mechanism failed a probe, its concrete replacement was to be documented under the same
  requirement, never silently dropped.

## What changed after the design (superseded)

| As designed | On `main` | Proof |
| --- | --- | --- |
| A Windows `wachiman.exe` built with `bun build --compile` (`--no-compile-autoload-dotenv`, `--no-compile-autoload-bunfig`), "built and smoke-tested" until the Windows rows pass (a compiled binary proves nothing about `tar`, paths or the Claude binary on Windows, so the tier is earned by rows, not asserted; promotion needs the Windows rows green on `windows-latest`); embedded assets through `Bun.embeddedFiles`, version through a build-time define, settings JSON written to a `0600` temp file per call | Canceled; Windows uses npm with Bun ([npm package record](2026-12-11-npm-package-record.md)) | `package.json` has no compile step |
| `engines.bun >= 1.3`; launcher message `wachiman needs Bun 1.3 or later` | Bun 1.4.5 or later | `package.json` `engines`, `bin/launcher-args.js` |
| Prompts on `node:readline`, no `@clack` dependency; plain one-question-at-a-time screens | `@clack/prompts` and `chalk` adopted 2026-11-13; the one-resolver shape stayed ([runtime and dependencies](../features/runtime-and-dependencies.md)) | `package.json` `dependencies` |
| No telemetry, no update check, no uninstall command | Opt-in telemetry ([telemetry](../features/telemetry.md)) and an `upgrade` command exist; still no `uninstall` | `docs/cli.md` |
| Verification on by default (2026-11-09), off from 2026-11-10 | On again from v2.0.0; chronology in the [verify record](2026-12-12-verify-record.md) | `src/config.ts` |
| `setup` step "Confirm the binding" (`Bind <repo> to <profile>? [Y/n]`) | No confirm step: picking the profile is the confirmation | `docs/cli.md`, `setup` wizard |
| `init --version` accepts `vX.Y.Z` or a 40-hex SHA | Also a major tag `vX`; default `DEFAULT_WORKFLOW_REF` (`v1` for 1.x) | `docs/cli.md`, `init` flags |
| `init --mode local` with `--dry-run` is exit 2 (the command contract's local-mode prose; its flag table said exit 0) | Allowed; previews and writes nothing ([agent-operated setup](../features/agent-operated-setup.md)) | `docs/cli.md` |
| `init` writes only the workflow | Also `.wachiman.yml` (`--project-kind`), the PR template, and the agent-instruction pointer | `docs/cli.md` |
| `doctor` rows `wachiman` … `isolation` (12) | Adds `settings`, `workflow-pin`, `ripgrep` | `docs/cli.md` |
| `doctor` tier per platform (`supported`, `built-and-smoke-tested`, `built-untested`) | Built: darwin arm64/x64 and linux x64 are `supported`, win32 x64 is `built-and-smoke-tested` | `src/doctor/checks.ts:57-63,144`, `src/doctor/render.ts:27` |
| Environment names `AGENT_REVIEW_*` | Renamed to `WACHIMAN_*`; the old verify names are no longer read | `docs/configuration.md` |

## Contradictions found while absorbing

- **Shell spawning.** The design's invariant "spawn by path, never a shell", tested by a grep for
  `shell: true` over `src/`, does not hold literally: `src/upgrade/command.ts:71` uses `shell: true` on
  Windows for the upgrade command. That is the only real shell case: the Codex locator
  (`src/providers/locate.ts:9-12`) only changes prompt text. The upgrade spawn runs `npm` and `bun`
  shims (`npm.cmd`, `bun.cmd`), never `claude` (`src/upgrade/command.ts:70-76`). No grep test exists.
- **Git minimum (built).** The design asked `doctor` to require git 2.30 ("to confirm at implementation";
  2.30 is the oldest the `local-git.ts` code was exercised with). It shipped as `GIT_MIN = [2, 30]`
  (`src/doctor/checks.ts:175,278`).

## The decisions as designed, and where they live now

- **The npm package `wachiman` requires Bun and ships the TypeScript source** (`src/`, `skills/`,
  `templates/`, `bunfig.toml`), no bundle. Bun as a prerequisite on every OS was the owner's direction
  of 2026-11-08; the engine uses `Bun.Glob` and runs on nothing else. Lives in
  [npm package](../features/npm-package.md).
- **The `bin` is a dependency-free Node launcher** (`bin/wachiman.js`) that finds `bun` (`bun.exe` on
  Windows), runs `bun --no-env-file --config=<pkg>/bunfig.toml <pkg>/src/cli.ts <args>` with
  `stdio: inherit`, exits with the child's code and translates no variable into a flag. npm's shims run
  Node on every OS, so `npx wachiman` and `npm i -g` work the same on Windows without trusting
  cmd-shim's shebang handling. It replaced the draft's "`npx` unsupported".
- **The source path stays:** `bin/wachiman` (bash) and `scripts/install-local.sh` for contributors
  running a clone; `WACHIMAN_DIR` keeps its meaning there. Public installation does not replace running
  unreleased source.
- **Named global profiles, project bindings in the home directory keyed by `repositoryKey`, precedence
  flag > binding > `WACHIMAN_PROFILE` > configured default > built-in, strict failure, atomic locked
  writes, credentials never read, sign-in only in the official binary:** all in
  [accounts](../features/accounts.md) and [account setup](../features/account-setup.md). The bash
  wrapper stopped translating `WACHIMAN_PROFILE` into `--profile` in the first slice, because that
  translation made the variable beat the binding and could send an employer's code to a personal
  account.
- **Actions stays API-key billed; local stays subscription.** `init` says so when it writes the
  workflow; nothing moves a subscription credential to a runner; `local` refuses `ANTHROPIC_API_KEY`.
- **`setup` is the machine-local wizard; `init` is the project wizard** (Astro/Laqi style: visible
  defaults, cancellation, preview, explicit overwrite); a local-only answer writes no workflow and hands
  over to `setup`. Lives in [account setup](../features/account-setup.md).
- **One options resolver per wizard:** prompts translate answers into the same raw-flag object the
  parser produces, and one pure `resolve*Options` decides; the pattern, not the library, prevents
  prompt and flag drift.
- **`doctor` diagnoses and installs nothing:** declared checks (presence, version, access), one
  evidence string each, required versus optional, `--json`, exit 1 on a failed required check, no model
  call; it never claims the Claude subprocess made no network request (a throwing `fetch` stub in the
  parent proves nothing about a child). From the hub's tool-doctor pattern: declare, check, never
  install; one check that proves the chain; non-zero exit.
- **One review motor:** GitHub and local call the same `reviewChange` with the verifier inside it; they
  differ only in connector (`githubReviewInput`, `buildLocalInput`), authentication (`api-key`,
  `subscription`) and sinks. No second orchestration engine, no agent fan-out, no recursion. Every
  benchmark stays valid for every mode. Lives in [review core](../features/review-core.md).
- **The verifier is a hypothesis falsifier over evidence,** report labels Important / Nit /
  Pre-existing over the data axes, result `/2` with `toResultV1()`, `provider.profile` unchanged in
  `/1` with `provider.account` in `/2`: in [verify](../features/verify.md), the
  [verify record](2026-12-12-verify-record.md) (including the reconciliation table with the
  `feat/findings-verifier` branch) and the [review-core record](2026-12-12-review-core-record.md).
- **Working-tree review** (`local --working-tree staged|all`) reopened the review core's non-goal
  "uncommitted changes" deliberately, in a later slice. Lives in [local review](../features/local-review.md)
  and `docs/cli.md` "Working-tree snapshots".
- **No automatic issue publication, no telemetry, no update check, no uninstall command** (removal was
  `npm uninstall -g wachiman`, `wachiman skills uninstall` and a documented `rm` of `~/.wachiman`). The
  owner wanted the minimal coherent set; an update check is a network call the local promise forbids
  unless asked. Telemetry and `upgrade` came later (table above).

The shared pipeline as designed (`*` = working-tree connector, a later slice):

```
connector (githubReviewInput | buildLocalInput | workingTreeInput*)   → ReviewInput
  → filterFiles → planBatches → one claude -p per batch, riskiest first (bounded coverage)
  → mergeOutputs → enforceConfidenceRule → dedupeFindings
  → selectCandidates (severity > info)
  → materialise base once if needed → buildVerifyPrompt (candidates + base/head snippets + hunks)
  → one claude -p (VERIFY_SCHEMA, reserve budget, Read/Glob/Grep, no sub-agents)
  → applyVerdicts (drop only with an existing disproof; else degrade; origin recorded)
  → enforceConfidenceRule → anchors → ReviewResult (/2)
  → sink (githubReview | terminal | markdown | json)
```

No mode has its own loop, retry policy or budget logic. The verifier as designed: its own reserve
(`verify_budget_usd`, at most half the total), its own model (`verifier_model`, default
`claude-opus-5-5`, effort `high`); its `reason` is a brief evidence-linked explanation shown to the
developer, not private chain of thought; it never adds a finding. Label display as designed: terminal
and Markdown print `Important · 🟠🐛 Fix · bug: <title> (confidence high, supported)`; an inconclusive
finding shows `(inconclusive)` and, at severity `fix` or above, goes in an explicitly inconclusive
section, softened through the confidence rule, never labelled a verified Nit.

## Assumptions the design made

- The two work accounts are already signed in through the official `claude` in their own directories;
  no private directory was read or listed.
- "Windows" means native Windows (PowerShell, Git for Windows); WSL is covered by the Linux path.
- Important / Nit / Pre-existing are display words, not a replacement of the severity and topic axes.
  Replacing the axes would need its own decision.
- The verifier on `feat/findings-verifier` (PR #138) is the code that merges; the design reconciled with
  it rather than invent a parallel verifier.

## Reconciliation with the drafts of the time

- The three-modes draft (PR #135, unmerged then): package `wachiman` with trusted publishing,
  `skills install` and zero dependencies **kept**; "`npx` unsupported" **replaced** by the Node
  launcher; "the install script stays one release, then goes" **replaced** by "the source path stays";
  its rejected "compiled binaries" **partly reopened** for a Windows executable only (later canceled).
- The verifier draft (PR #138): kept except the verdict vocabulary and the treatment of "not caused by
  this change" (now `supported` with `origin: pre-existing`).
- `docs/formats/README.md` says removing, renaming or retyping a field is `/2`; the reserved `/1`
  `ResultFinding.verification: { checked: string; example?: string }` was retyped by the verifier, so
  `/2` was the honest version.
- `src/history/store.ts` `HISTORY_RUN_FORMAT = "wachiman.history-run/1"` embeds a result; its reader
  accepts a `/2` result inside it.
- `skills/wachiman-review/SKILL.md` listed profiles with `ls -d ~/.wachiman/claude-*` and relied on the
  wrapper's translation; it moved to `wachiman profile list --json` and `wachiman project show --json`.
- No `docs/roadmap.md` existed; the backlog label held #134 and #137. No hub page covered multi-account
  Claude Code or interactive CLI wizards; the install and account sections were candidates for one after
  the first release.

## The install surfaces as designed

| Surface | How it runs | Who it is for | State then |
| --- | --- | --- | --- |
| `npm i -g wachiman` / `npx wachiman` | Node launcher → `bun --no-env-file --config=<pkg>/bunfig.toml <pkg>/src/cli.ts` | every user with Bun, all three OSes | planned (slice 4); shipped |
| `wachiman.exe` from GitHub Releases | compiled Bun executable, assets embedded | Windows users without Bun | planned (slice 5); canceled |
| `bin/wachiman` from a clone, `scripts/install-local.sh` | bash wrapper → `bun … src/cli.ts` | contributors | kept |
| Reusable workflow `review.yml@vX` | the engine's own checkout on the runner | Actions consumers | unchanged |

The launcher never changes the environment, never translates a variable into a flag and never
downloads anything. Its argv builder is pure (`launcherArgs(pkgDir, argv)`), so the isolation flags
are tested without spawning. Planned `package.json`: `bin` for both `wachiman` and `agent-review`,
`files` limited to the launcher, `src/`, `skills/`, `templates/`, `bunfig.toml`, `LICENSE`,
`README.md`, `engines` for Bun and `node >= 20`, `publishConfig` with `provenance: true`. The design
noted that `files: ["src/"]` includes `src/*.test.ts`, so a packaging manifest had to exclude
`**/*.test.ts` and fixtures (done: `package.json` excludes both), and the packed tarball was to be
installed and smoke-tested with Node and Bun with unrelated registry access disabled.

## Compliance stance as designed

Anthropic's page (read 2026-11-09) distinguishes ordinary end-user subscription use through the official
binary from third-party collection or intermediation of credentials, and states conditions for
embedding Claude Code in products. The design relied on that distinction; it is not a product-specific
approval and does not establish that every usage volume is allowed. Local mode is a developer running
the official, unmodified `claude` on their own machine with their own subscription, from a tool that
never sees the sign-in: there is no Wachiman login, no Wachiman server and no request routed through
anyone else's plan. Not claimed: that `claude -p` on a subscription is permitted for every volume
("ordinary, individual usage"), that the page cannot change, or that a shared or employer-managed
`CLAUDE_CONFIG_DIR` is the developer's to use. `doctor` was to print the page's URL in its header. If
the page forbids this shape, the local mode's `subscription` auth is the one switch to turn off.

Isolation claims per kind: `default` reports the developer's own `claude` and configuration
(CLAUDE.md, skills, hooks, MCP servers and connectors were shown not to reach the review on
2026-11-04; plugins untested); managed is refused if populated and reported as a profile that holds
only a sign-in; external reports `external profile <name> (<dir>): a directory you also use
interactively; the same harness result applies; plugins untested`. All kinds get every hardening flag.
An external directory is never opened by Wachiman; the official Claude process may read and write its
own state there, which setup must disclose.

## Command contract details as designed

- **Grammar.** The command is the first argument; `--help`, `--version` and `--setup-profile` are
  recognised only there, and every subcommand supports `--help` before dependency checks or writes;
  help never invokes Claude. `--flag value` and `--flag=value` both work for value flags; `--flag=x` on
  a boolean is a usage error. `--repo-dir` may appear anywhere after the command and is extracted first,
  never taken for a path. Results go to stdout, everything else to stderr; a `--json` command prints
  exactly one document on stdout.
- **Deliberately not provided:** `uninstall`, `update`, `--check-update`, `profile set` (use `remove`
  then `add`), `project use` (use `setup --profile <name>`), any command that reads or writes GitHub
  issues, any command that opens a browser. (`upgrade` was added later.)
- **Exit codes:** 0 done; 1 engine error, or `doctor` with a failed required check, or `setup` whose
  closing doctor summary failed (the binding already written, and the message says so); 2 usage error
  (bad flag, missing value without a terminal, corrupt config, unresolvable or unconfirmed profile,
  refused overwrite, path or name); 130 interrupted or cancelled, with completed writes reported, never
  described as rolled back.
- **Environment as designed:** no `WACHIMAN_CLAUDE_BIN` (the only thing that chooses what executes is a
  stored profile's absolute `binary`); `WACHIMAN_HOME` replaces `os.homedir()/.wachiman` and must be
  absolute; `WACHIMAN_DIR` is meaningless for the npm launcher, which ignores it; `CI=true` disables
  prompts; `NO_COLOR` disables colour; `HOME` replaced by `os.homedir()` everywhere so Windows
  (`USERPROFILE`) works and an unset `HOME` is no longer an error; `CLAUDE_CONFIG_DIR` passes through
  only for `default`; `GH_TOKEN`, `GITHUB_REPOSITORY`, `REQUEST` and the comment-author variable are
  never read by the local or machine commands.
- **Profile line** before any call: `profile: <name> (<kind>[, <dir>][, binary <path>]; chosen by
  <rung>[; <lower rung>=<value> ignored])`. A name that resolves to nothing at any rung is exit 2
  (`profile "<name>" (from <rung>) is not registered and ~/.wachiman/claude-<name> does not exist; run
  wachiman profile list`). An unregistered `~/.wachiman/claude-<name>` resolves as managed without
  writing anything. A registered external profile named like an unregistered managed directory is
  refused by `profile add`.
- **Account confirmation** (`confirmProfile`): directory exists; binary answers `--version`;
  `claude auth status` under the profile's environment reports `authMethod: "claude.ai"` and, for
  managed and external profiles, `configDirectory` equal to the profile's directory. A binary too old to
  report `configDirectory` makes the profile `unverified`: exit 2 for `local`, a failed required check
  for `doctor`. Each subprocess has a 15 s timeout and a 64 KiB output cap, runs from an empty directory
  with the allowlisted subscription environment and the engine's settings, and has no unrestricted
  fallback that could execute an external profile's `apiKeyHelper`. Failures map to fixes: exit not 0 →
  `wachiman profile login <name>`; `api_key` → "a local run would be billed to a key; remove it from that
  profile"; `api_key_helper`, `third_party`, `unknown` → "unsupported by the local mode"; directory
  differs → "the binary reports another directory; a shell function or an inherited setting may be
  interfering". The auth method enum was `none | claude.ai | oauth_token | api_key | api_key_helper |
  third_party | unknown`.
- **`local` additions:** the `profile:` line before the range lines, `verify: on (<model>, reserve
  $<n>)` or `verify: off` after `batches:`; refusals before any call for an unresolvable profile, a
  corrupt config, `--result-version` without `--format json`, and `--verify` with `--no-verify`.
- **`history`:** `--since` takes a nonnegative integer followed by `d`; `--verdict` accepts no
  listing or forget flags and `--reason` is legal only with it; `--forget` never deletes account
  directories; unknown future embedded result versions are skipped, not renamed as corrupt.
- **`setup` wizard text as designed:** step 1 printed `repository: <name> (<origin url without
  credentials> | path <dir>)` and `currently bound to <profile>`; registering asked `Configuration
  directory` (absolute, `~` expanded, existing directory, not under `~/.wachiman`), `claude binary (leave
  empty for PATH)` and `Profile name` (default: the directory's basename without a leading dot); the
  confirm step showed the identity (`keyed by origin: <url>` or `keyed by path: <dir>`) and `every clone
  and worktree of this origin will use it`; the write printed `bound: <repo> → <profile> (home config,
  nothing written in the repository)`; a "no" at step 1 exits 0 with nothing written. Re-running
  `setup` keeps the binding unless another profile is picked or passed. `setup --json` prints the
  `wachiman.project/1` document instead of the summary. The shipped wording is in `docs/cli.md`.
- **`init` wizard text as designed:** `How will Wachiman review this repository?` with `1. In GitHub
  Actions on pull requests (default)`, `2. Only on this machine, with my Claude subscription`,
  `3. Both`; `GitHub login of the operator (the one person whose /wachiman comments start a run)` with
  no default; `Release tag to pin [<ref>]` and `Workflow file [<path>]` (later dropped from the
  questions); a preview header `--- <path> (new | would overwrite)`; an existing target without
  `--force` was exit 2 with `A workflow already exists at <path>. Re-run with --force to replace it (a
  .bak copy is kept).` (later a terminal asks to replace instead); after writing, the two GitHub steps
  (add the secret, open the pull request) and `Local runs use your signed-in claude, never this key.`
  Without a terminal, local-only mode with GitHub-only flags was exit 2 rather than ignoring them.
- **`init` rendering:** `renderCallerWorkflow(template, { operator, tag })` replaces
  `operator: EDIT-THIS-github-login` and the template's `review.yml@<tag>`; nothing else changes, and a
  template without both anchors is an engine error (exit 1), so template and renderer are tested
  together. Target ancestors are checked with realpath and lstat; writes go through an exclusive
  temporary file plus rename, with the target identity rechecked before replacement. `--operator` must
  match the GitHub login pattern below, and `git config user.name` is never used as its default.
  `init --dry-run` never chains into setup or login. The pattern:

```
^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$
```

- **`doctor` as designed:** text output opens with `Wachiman <version> (<kind>, <path>, <platform>, tier
  <tier>)` and the promise line (`Local mode: no telemetry and no GitHub requests by Wachiman; the code
  goes to the Claude account of the chosen profile.` plus the legal page URL), then Required and Optional
  sections with `✓`/`✗`/`·` rows, then `<n> required check(s) failed.` `--profile` with `--all-profiles`
  is a usage error. `--redact-paths` replaces complete paths with stable placeholders, removes origin URLs
  and `boundFrom` paths, including nested evidence and fix text; replacing only the home prefix with `~`
  is not redaction. Never: run git inside the repository with hooks, extract anything with `tar`, open a
  file inside an external directory, open `.credentials.json` or `.claude.json` anywhere, print an
  account e-mail or raw auth JSON, print an environment value (presence only), read repository files
  other than git metadata, or open a history run file.
- **`profile`:** `create` creates `~/.wachiman/claude-<name>` with mode `0700`, refuses a populated
  directory, starts the official `claude` from an empty temp directory and never checks the result, then
  registers it; `--setup-profile` prints `--setup-profile is now "wachiman profile create"` once.
  `login` uses `auth login` when the binary's version has it, else plain `claude` with `run /login, then
  /exit`, ends with `run wachiman doctor --profile <name> to see the sign-in state`, and is a usage error
  for `default`. `remove --delete-dir` asks with a message that names the directory and says the macOS
  Keychain entry stays (and how to remove it in Keychain Access). `add` refuses `.cmd`/`.bat`/`.ps1` with
  "`claude.cmd` is an npm shim that starts Node; give the path of `claude.exe`; `claude doctor` prints it".
- **`skills`:** copies into `~/.agents/skills` and every existing `~/.claude/skills`,
  `~/.claude-*/skills` and `$CLAUDE_CONFIG_DIR/skills`, plus `--dir`; refuses targets under
  `~/.wachiman`; writes a `.wachiman-skill.json` marker (`wachiman.skill-install/1`: version,
  installedAt, sha256 per file); replaces only an owned, unmodified copy; `uninstall` removes only owned,
  hash-matching files; never follows a target symlink outside the skills directory; copies, not links.
- **Prompt conventions:** interactive only without `--yes`, with stdin and stdout terminals and `CI` not
  `true`; tests inject `interactive` and the prompt streams. Every question shows its default; a
  validation error from a prompt answer asks again; a bad flag is always exit 2 and a prompt never
  overrides an explicitly supplied invalid value. Before any write, a preview or a one-line statement of
  what is written where. Before the final save a cancel reports `cancelled: no configuration changes
  saved`.
- **The bash wrapper** also stopped dropping `ANTHROPIC_API_KEY`, so the local refusal is identical
  through every entry point: a contributor with a key exported must unset it for a local run (announced as
  a compatibility change). The npm launcher maps a missing `bun` (`ENOENT`) to exit 2 and a `SIGINT`
  child to 130.
- **Compatibility table:** `--profile default|isolated[:<name>]` and `--setup-profile` kept;
  `WACHIMAN_PROFILE` read in-process at rung 3 (a behavior change, announced in the changelog); committed
  JSON output stays `/1` by default, and a future default change needs a separately announced major
  release; README "npm: nothing is published" and `docs/releasing.md` rewritten in the packaging slice.
- **Example sessions** (planned then, not executed) covered `npm install -g wachiman`, two
  `profile add` calls (one with `--binary`), `setup --profile`, `doctor`, `local --commit` and `--from`
  with `--verify`, `local --working-tree all --verify --format json --result-version 2` and `init --mode
  github --operator <login>` with and without `--dry-run`. `review <pr>` is the GitHub-posting command,
  not an alias of local; to inspect a pull request locally, check out its branch and use local with its
  base. Saving or forwarding a report can disclose reviewed code; no command creates tracker issues,
  pushes fixes or publishes the report.

## Types as designed

Conventions: discriminated unions on `kind` or `status`; configuration paths always absolute; times
ISO-8601 UTC; money USD as a JSON number.

- **Config file** `WachimanConfigV1`: `version: 1`, optional `defaultProfile` (resolves by the same
  rules as `--profile`), `profiles` (name `^[a-z0-9][a-z0-9-]{0,31}$`, never `default`), `projects`
  keyed by `<name>-<8 hex>` repository keys. A managed entry stores `configDir` (always
  `<home>/claude-<name>`, recomputed and compared on read), `createdAt`, `note?`; an external entry adds
  `binary?` (absolute regular executable, `.exe` on Windows). A binding stores `profile`, `keyedBy`
  (`remote` or `path`), `remote?` (normalised origin without credentials), `name`, `boundAt` and
  `boundFrom` (informational, never used for resolution).
- **Strict read** returns `absent`, `ok` or `corrupt` (exit 2, never read as absent). Corrupt when: not
  JSON; `version !== 1`; `profiles` or `projects` not an object; an entry without a valid `kind`; a
  relative `configDir` or `binary`; a managed `configDir` that is not `<home>/claude-<name>`; a dangling
  `defaultProfile` or binding; a bad profile name or project key. For recovery only, `profile remove`
  and `project unbind` may use a structural read (reference checks deferred) to remove the broken
  reference, without running a provider or clearing unrelated values. Unknown extra fields at any level
  are kept and rewritten unchanged.
- **Locked write** `updateConfig({ home, timeoutMs = 5000 }, mutate)`: `mkdir -p <home>` (`0700`); open
  `config.json.lock` with `O_CREAT | O_EXCL | O_WRONLY` and write the pid and a random owner token; on
  `EEXIST` retry every 50 ms until the timeout, then fail naming the lock and its owner; inside the lock
  read, mutate, serialise with two-space indent and a trailing newline, write
  `config.json.tmp-<pid>-<random>` with mode `0600`, `fsync`, `rename`, `chmod 0600`, fsync the parent
  where supported; release only a lock this writer owns. A contended lock is never removed automatically
  (a PID or age check cannot make unlink-and-reacquire race-free). Lock and temp files are created
  exclusively and refuse symlinks. Windows replacement semantics must pass the concurrent-writer test
  before support is claimed. No prompt or provider call happens while holding the lock; registration and
  binding are committed by one `updateConfig` after the final choice.
- **Resolution** `resolveProfile({ flag, binding, env, config, managedDirExists, home })` is pure and
  returns the profile (`default`, managed with `registered`, external), its rung (`flag`, `binding`,
  `env`, `configDefault`, `builtIn`) and the lower rungs it overrode, or a failure naming the rung.
- **Doctor** `DoctorReport` (`wachiman.doctor/1`): version, install (`npm`, `source`, `exe`), platform,
  tier, resolved profile, rows `{ id, level, status: ok|fail|warn|skip, evidence, fix?, detail? }`,
  `failedRequired`, `exitCode`. Planned tiers: `darwin-arm64`, `darwin-x64`, `linux-x64` under Bun
  `supported`; `win32-x64` `built-and-smoke-tested`; everything else `built-untested`.
- **Wizards:** `RawSetupFlags`/`SetupOptions`, `RawInitFlags`/`InitOptions` (the `github` block present
  only when mode is not `local`), `resolveSetupOptions` and `resolveInitOptions` returning `{ ok, options }`
  or `{ ok: false, error }`, `promptForSetup`/`promptForInit` returning the same raw flags or `null` on
  cancel, prompt streams on stderr.
- **`wachiman.project/1`** (`project show --json`, also printed by `setup --json`): repository (key,
  name, keyedBy, remote, path), binding, and what `local` would use now with rung and overridden values,
  or an error. **`wachiman.profiles/1`**: default and profiles (name, kind, directory, binary,
  registered, `usedBy`). **`wachiman.skills/1`**: entries `{ target, action:
  installed|removed|preserved|failed, reason? }` and `exitCode`.
- **Engine options:** `ReviewOptions.verify?: { model, budgetUsd }`; `CoreDeps.verifier?` (a second
  provider on the same profile environment, or the API key in GitHub) and `CoreDeps.baseSnapshot?`.
- **Install kind** `source | npm | exe` (the exe branch detected by `import.meta.dir` starting with
  `/$bunfs/`) and `readAsset` for templates, skills and the settings JSON.
- **Normalised argument types** for `local` (range selector `branch | commit | from | input |
  working-tree`), `history` (`list | verdict | forget`), `profile`, `project`, `doctor`, `skills` and the
  GitHub commands; parser outputs only, never another source of defaults.
- **Review input `/2`:** `ReviewInputFileV2` with `change` either a `/1` change or a working-tree change
  `{ mode, baseCommit, tree }` (rejected when `baseCommit` differs from `base.sha` or `tree` from
  `head.sha`); `headDir`/`baseDir` are in-memory connector capabilities, forbidden in input JSON; a
  working-tree input file needs its tree object in the selected clone.
- **Injected contexts:** `SpawnFn` with `shell: false`, timeout and `maxBuffer`; `DoctorContext`,
  `SetupPromptContext`, `InitPromptContext`, `PendingSetup`. Inherited stdio is reserved for explicit
  login; diagnostic output is captured and redacted.

## Security invariants as designed, each with its test idea

1. No credential is read: the only file opened under any profile directory is a managed profile's
   `settings.json` (recorder over `read` and `exists`).
2. No credential is written or moved: nothing writes under an external directory, nothing renames one
   (fs recorder over a full `setup`).
3. Nothing in the reviewed repository selects the binary or the account (planted `.wachiman.json`,
   `.wachiman/config.json`, `package.json#wachiman`).
4. The only stored executable path is the profile's `binary`, validated at write and run time;
   `WACHIMAN_CLAUDE_BIN=/tmp/evil` has no effect.
5. Spawn by path, never a shell (a grep test for `shell: true`; see the contradiction above).
6. The child environment is the allowlist: `buildChildEnv` is the only builder, used by `profile
   login`, `confirmProfile`, the verifier and the batches.
7. No fallback between accounts (precedence table with every failure injected).
8. Strict config: every corruption is exit 2.
9. Atomic writes: concurrent writers keep both changes; a killed writer leaves the old or the new file.
10. No Wachiman-owned network request from `local`, `doctor`, `setup`, `init`, `profile`, `project`,
    `skills` (`fetch` stubbed to throw); this proves nothing about the Claude subprocess, so the auth
    row says `networkObserved: "unknown"`.
11. Isolation flags on every call: `buildClaudeArgs` is the only argv builder, the verifier included
    (`--restricted`, `--strict-mcp-config`, `--tools Read,Glob,Grep`, `--disallowedTools Bash,…`).
12. A `/2` result never pretends to be `/1`.
13. The launcher changes nothing (pure `launcherArgs`, no environment change).
14. Prompts never run without a terminal (`CI=true`, piped stdin, piped stdout).
15. Writes under confirm, and completed effects reported accurately after a cancel.

## Failures it had to protect against

Code sent to the wrong account; the wrapper making `WACHIMAN_PROFILE` beat a binding; a repository
choosing the binary or the account; a `bunfig.toml` or `.env` in the reviewed repository reaching the
engine (the launcher passes `--no-env-file --config=<pkg>/bunfig.toml`); a `.cmd` shim or relative path
stored as the binary; secrets read by mistake; a corrupt config read as empty; two `setup` runs losing
each other's entries; `doctor` claiming the account check was offline; `init` overwriting an edited
workflow (without `--force`, exit 2; with it, a `<name>.yml.bak-<timestamp>` first); a prompt hanging in
CI or under an agent; the verifier dropping a real bug on a bare "refuted" or hiding a pre-existing one;
a budget stop silently un-verifying; a `/2` result handed to a `/1` reader; the Windows build called
supported because it compiled.

## Acceptance criteria it set

Each was to become a proof row in its shipping pull request; none had run when written. Accounts:
`profile add` validation and mode `0600`; `profile create` equal to the old `--setup-profile`; `profile
login` by path, no shell, empty temp dir, never reading the outcome; one binding shared by clones and
worktrees of one origin; `setup` without a terminal and without `--profile` exits 2 and writes nothing;
the precedence table test and the example line `profile: work-a (external, <dir>; chosen by project
binding; WACHIMAN_PROFILE=personal ignored)`; the wrapper no longer appending `--profile`;
`--profile isolated:personal` and `--profile personal` selecting the same unregistered managed
directory; a missing directory, a silent binary or an unconfirmed sign-in stopping `local` before any
provider call; a corrupt config stopping every command; two concurrent writers keeping both bindings.
Doctor: exit 0 or 1, one JSON document, no model call, `networkObserved: "unknown"`, never "offline",
the listed rows, `--profile` and `--all-profiles`. Setup and init: the wizard order, cancellation before
save leaving nothing, `init --mode github --operator me --dry-run` printing and writing nothing, a second
run without `--force` exiting 2, `--force` keeping a `.bak-<timestamp>`, `--mode local` writing nothing
under `.github/`, missing `--mode` or `--operator` without a terminal exiting 2. Review motor: `/2` with
the verification block validating against its schema; `/1` with no `verification`, `origin` or `account`
key; the three-candidate fake-provider test (drop with an existing disproof, degrade a non-existent line
to `inconclusive`, list `supported` + `pre-existing` under Pre-existing); a budget stop keeping usable
verdicts and marking only unanswered ones `not verified:`; the label words; `test/parity.test.ts` with
the verifier on in both modes. Distribution: the `npm pack` contents; `npm i -g` then `wachiman
--version` and `npx wachiman doctor --json` on a clean container; the launcher argv; trusted publishing
with no `NPM_TOKEN`, `needs:` the CI job on the tagged SHA, provenance on the package page; `skills
install` and `uninstall`. Windows executable rows (canceled with the executable): the compile with the
autoload flags, sentinel `bunfig.toml` and `.env` without effect, the same `ReviewResult` as Linux with
forward-slash paths, the embedded settings bytes, `bun test` on `windows-latest`, Ctrl-C exit 130
removing the snapshot, `claude.exe` accepted and `claude.cmd` refused, and one real paid `local` run on
the owner's Windows machine.

## Staged delivery

Slices, one pull request each, ordered by risk: 0 account model (config store, resolver, wrapper fix,
`profile`, `project`, `setup --profile`, `doctor` core); 1 wizards; 2 result `/2`, labels, origin,
verifier reconciliation and `local --verify`; 3 skills as a subcommand; 4 npm packaging; 5 the Windows
executable (canceled); 6 working-tree review.

## Probes it listed (facts nobody had checked)

- Which Claude Code version first prints `configDirectory` in `claude auth status` (the 2026-11-08
  draft read 2.1.268 in the CLI reference), and whether JSON is the default output. Default then: treat
  the field as required for external profiles. Outcome: see the [accounts record](2026-12-11-accounts-record.md),
  "Older `claude` binaries".
- Whether `claude auth login` exists on the pinned version, or `profile login` must fall back to plain
  `claude` with `/login`.
- Whether `bun build --compile` on Bun 1.3.4 accepts the two autoload flags (moot after the executable
  was canceled).
- Whether npm's Windows shim for a `#!/usr/bin/env node` launcher passes arguments with spaces intact.
- Whether `wachiman-benchmarks`' `pair.ts` validates results against `/1` strictly (the one known
  external consumer of the JSON).
- Whether `wachiman` was still free on npm (404 on 2026-11-07 per #135).

## Open questions it left, with their defaults

1. Does `init` chain into `setup` for "this machine only" or "both"? Default: yes, interactively;
   with `--yes` or without a terminal it prints the `setup --profile <name>` line and exits 0.
   (Shipped: it continues into setup on a terminal without a second question.)
2. Which `claude` version first reports `configDirectory` (probe above).
3. Whether `--no-compile-autoload-*` exists on the pinned Bun 1.3.4 (moot).
4. Base evidence for the verifier: materialise the immutable base once per review, lazily, read-only
   beside the head snapshot; without it, origin is `unknown`, because the absence of a nearby changed
   line is not proof of pre-existence. Snapshot files are data, never executed.
5. Embedded assets for the Windows executable (moot).
6. Release-please component rename: `package.json` `name` becomes `wachiman` while the component stays
   `agent-review` in `release-please-config.json`, so tags and the changelog do not change; to verify
   against release-please's documentation at implementation.

Out of scope: a hosted service or a Wachiman-held key, crash reporting; compiled binaries for macOS or
Linux, Homebrew, winget, Scoop, Docker; the GitHub App, the ledger and the panel, the reader/judge split
and the local index (#79, #80), spend tiers (#90); reading, copying, caching or moving any Claude
credential, token, `.claude.json` or Keychain item; a `claude` that is a shell function, alias,
`.cmd`/`.bat`/`.ps1` shim or wrapper script; any change to the batch prompt, the data-path questions or
the evidence step; a competitive cost or quality claim for the verifier (arm 2 of the Martian plan
measures it); an unconditional compliance claim; publishing or editing GitHub issues from the CLI.

## Sources

- Claude Code [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) (read
  2026-11-09), [CLI reference](https://code.claude.com/docs/en/cli-reference) (`auth login|status`,
  `--settings`, `--restricted`, `--strict-mcp-config`), [authentication](https://code.claude.com/docs/en/authentication)
  (several accounts with `CLAUDE_CONFIG_DIR`, credential storage per OS).
- Bun [single-file executables](https://bun.com/docs/compiler/executables) (autoload flags, `--asset`,
  `Bun.embeddedFiles`, `/$bunfs/`, Windows targets; read 2026-11-08, not tried).
- npm [trusted publishers](https://docs.npmjs.com/trusted-publishers).
- The branches `design/three-modes` (#135), `design/findings-verifier` (#138) and
  `feat/findings-verifier`.

## The agent-operated setup design (2026-11-18)

Tracker NIW2-868, written without a design conversation (GSD): every decision marked "your call" was an
assumption the owner could reverse on the pull request. Its decisions are in
[agent-operated setup](../features/agent-operated-setup.md). Sources it read: the `init` section of
`docs/cli.md` and the command contract's `init` section (whose flag table said exit 0 for `--dry-run` while its local-mode prose and `docs/cli.md` said exit 2), and
`src/init/args.ts`, `src/init/options.ts`, `src/init/run.ts` at `ef3e0f8`. Its acceptance rows: the
guide covers discovery, install, configure, diagnose, upgrade and uninstall with the exact commands of
the release; it maps every `init` and `setup` question to its flag, default and effect; it tells the
agent to ask in chat, never use credentials in chat, and ask before every commit, push or pull request;
`init --json` prints exactly one document for success and usage errors; files with actions and backups;
separate local and GitHub readiness; no prompt with stdin closed; local `--dry-run` exits 0 and writes
nothing; a second identical run reports every file `unchanged`; `init --help` and `docs/cli.md` document
`--json` and local `--dry-run`, and an unknown flag stays a usage error.

## Status unclear (owner to confirm)

- Whether the "spawn by path, never a shell" invariant still holds as a rule now that `upgrade` uses a
  shell on Windows (`src/upgrade/command.ts:71`), and whether its grep test should be written.
