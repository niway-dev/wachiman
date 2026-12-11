# Architecture invariants

> Last verified: 2026-12-11. Repo-wide rules spanning 3+ features. Edited in place; Git holds history. How a
> review runs, stage by stage, is in [pipeline.md](pipeline.md); per-feature decisions are in
> [features/](features/).

## Invariants

- **Workflow hardening:** no `pull_request_target`; no `secrets: inherit` (callers pass keys by name); fork
  pull requests never run (both jobs check the head repository before reading the head); untrusted text
  reaches `run:` only through `env:`; third-party actions are pinned by full SHA; the Claude Code binary is
  hash-checked. *Enforced by:* `.github/workflows/review.yml`. *Rejected:* `pull_request_target`, which hands
  fork code the secrets. *Reopen when:* fork pull requests must be reviewed.
- **Trust boundary:** everyone who can push is trusted. On `pull_request`, GitHub runs the caller from the
  merge commit, so a pull request can edit it while the job holds the key (an accepted risk). Everything a
  consumer runs with its key is in this repository, readable. *Enforced by:* `SECURITY.md` (trust
  assumptions). *Rejected:* untrusted-PR review; a private engine. *Reopen when:* a consumer with untrusted
  contributors asks, or a component runs only on maintainer infrastructure.
- **Floating tag by default:** callers follow `@v1`, so each 1.x release runs with the caller's key before it
  is read; one moved tag reaches all callers. An exact tag or SHA keeps the `v*` ruleset protection. *Enforced
  by:* the `v*` tag ruleset ([releasing.md](releasing.md)). *Rejected:* exact tags as the default, which delay
  security fixes. *Reopen when:* a release breaks or misuses consumers, or a moved tag exposes a key.
- **The head is data:** the reviewed head is never the engine's working directory and nothing from it runs,
  except the evidence search (`git grep`, `rg`), which only reads. Bun runs from the engine's checkout with
  `--no-env-file --config=bunfig.toml`, since `bunfig.toml` preload runs code. *Enforced by:*
  `.github/workflows/review.yml`, `src/evidence-search.ts`. *Rejected:* running the branch's scripts beside
  the key. *Reopen when:* a review must execute the head's code.
- **Agent isolation:** the agent gets no GitHub token; its environment is `CHILD_ENV_ALLOWLIST`. Claude Code
  gets only read tools, with `--restricted` and `--strict-mcp-config` (not a sandbox). Codex reads in a
  read-only sandbox; CI does not install it. A new provider needs its own sandbox (no shell, no network beyond
  the model, no credentials), output schema and cost accounting. *Enforced by:*
  `src/providers/claude-code.ts`. *Rejected:* inheriting the parent environment. *Reopen when:* a provider
  lacks one of them, or tests show `--restricted` does not hold what this relies on: shrink the claims to what tests show.
- **Never blocks:** the model never approves or requests changes; the event is always `COMMENT`. *Enforced
  by:* `src/engine.ts`. *Rejected:* a blocking review. *Reopen when:* the owner decides reviews gate merges.
- **Fixed sources:** budgets and batch sizes come from caller inputs or the environment, never the pull
  request; instructions and `.wachiman.yml` are read at the base commit. *Enforced by:* `src/config.ts`.
  *Rejected:* a policy fetched from a URL at run time. *Reopen when:* a setting must vary per branch.
- **Posted text is checked:** model text passes `neutralise`, which escapes HTML comment markers; a body that
  holds the key, or something shaped like one, is refused and nothing is posted. *Enforced by:*
  `src/review-format/escape.ts`, `refuseLeak` in `src/engine.ts`. *Rejected:* posting model text as written.
  *Reopen when:* the key check refuses a legitimate comment.
- **Signed ownership:** a review or thread is the engine's only when `github-actions[bot]` wrote it with the
  engine's signature; the login alone proves nothing. Unsigned items from `LEGACY_CUTOFF` (2026-11-01) on are
  imitations; older ones are read only by the legacy branches (`lastEngineMarker`, `isWachiFinding`,
  `precision.ts`), to be deleted. *Enforced by:* `LEGACY_CUTOFF`, `SIGNATURE` in `src/engine.ts`. *Rejected:*
  trusting the login. *Reopen when:* no pre-cutoff unsigned item stays open.
- **The marker means complete:** `<!-- wachiman sha=… -->` is written only when every file is accounted for. A
  partial review writes `<!-- wachi:partial … -->`, so the next push resumes from the files it did not reach.
  *Enforced by:* `marker`, `PARTIAL_SOURCE` in `src/engine.ts`. *Rejected:* marking partial reviews complete,
  which skips files. *Reopen when:* the partial marker cannot list every unreached file (its 10,000-character cap is hit on a real pull request; [incremental review](features/incremental-review.md)).
- **The core makes no GitHub call:** `reviewChange` has no `gh` and no network call. The senders on the review
  path are `defaultGh`, the provider adapter and the optional spend ledger (`src/ledger.ts`), which gets
  amounts, the trigger and the PR number, never code, findings, titles or credentials. *Enforced by:*
  `src/ledger.ts`; the full list is in [on-your-machine.md](on-your-machine.md). *Rejected:* a fake `gh`
  answering from local git. *Reopen when:* a connector needs a call the core lacks.
- **Local mode is local:** `wachiman local` builds no `gh` (a test runs it with one that exits 99), refuses to
  start when `ANTHROPIC_API_KEY` is set, never reads OAuth tokens or `~/.claude` itself, and makes no GitHub
  request; a usage summary is sent only after opt-in. Code goes only to the user's Claude account. *Enforced by:* `src/local.ts` and its tests.
  *Rejected:* falling back to an API key. *Reopen when:* the terms for subscription use of Claude Code change.
- **Bounds are work bounds:** `total_cost_usd` is an estimate; a local run is bounded by calls, turns, time and
  minutes. A quota or auth stop returns a partial result listing the skipped files; the engine never waits for a
  window. *Enforced by:* `src/local.ts`. *Rejected:* waiting for a quota window. *Reopen when:* under a subscription the
  binary stops reporting `total_cost_usd` or enforcing `--max-budget-usd`; then bound by work only ([record](research/2026-12-11-local-review-record.md#the-cost-estimate-on-a-subscription)).
- **Local state stays local:** history (`~/.wachiman/history`) is written only with `--history` or
  `WACHIMAN_HISTORY=1`, by `local` and `history`, never in GitHub mode. Usage log (`~/.wachiman/usage.sqlite`)
  is written by `local`, `loop`, `ask` and `memory seed`'s drafting call; it holds no code or finding text,
  and GitHub never loads it. Neither leaves the machine. *Enforced by:* `src/history/index.ts`, `src/local-usage.ts`.
  *Rejected:* history on by default. *Reopen when:* history must be shared.
- **Run files are removed:** a batch's run directory (`pr.json`, `threads.json`, `evidence.json`) goes after its call,
  and `wachiman local` removes its snapshot on every exit path, `Ctrl-C` included. A working-tree review takes an explicit
  `staged` or `all` snapshot and never touches the checkout. *Enforced by:* `src/local.ts`, `src/connectors/local-git.ts`.
  *Rejected:* keeping reviewed code on disk, which left an employer's code in temporary directories ([record](research/2026-12-11-local-review-record.md#why-the-run-directory-is-removed)). *Reopen when:* a run must resume from its files.
- **On-demand runs are the operator's:** the operator's login, or a command comment from `OWNER`, `MEMBER` or
  `COLLABORATOR`, starts a run; only their replies reach the agent. *Enforced by:*
  `.github/workflows/review.yml`. *Rejected:* a command open to any commenter. *Reopen when:* operators stop
  being maintainers.
- **Two label axes:** severity says when to act (Blocker names the failing input; Fix is not arguable;
  Consider is judgement; Info asks nothing). Topic says what it concerns (bug, security, rules, adr, docs,
  tests, perf, cleanup, question; no `other`). Any pair is allowed. Info never becomes an inline thread; an
  edited decision record's notice comes from changed paths. *Enforced by:* `SEVERITY`, `TOPIC`, the schema
  in `src/engine.ts`; a focus file cannot add either. *Rejected:* a flat list, two or five+ severities, a
  third emoji, emojis alone ([record](research/2026-12-11-finding-labels-record.md#rejected-label-schemes)).
  *Reopen when:* the precision report shows a third of Fix declined or a third of Consider real defects.
- **Confidence is a third field:** `high`, `medium` or `low` confidence that it is real, apart from severity
  (how bad); the label prints `(confidence high)`. A `low` Blocker or Fix becomes a question, at the severity
  of its worst plausible answer. Dedup keeps the higher severity, then the higher confidence. *Enforced by:*
  `CONFIDENCE`, `enforceConfidenceRule` in `src/engine.ts`. *Rejected:* folding confidence into severity.
  *Reopen when:* high findings are not more often real than low ones in the precision report.
- **One ReviewResult feeds every sink:** terminal, Markdown, JSON and the GitHub review (`githubReview`)
  render the same versioned result and compute no anchors or counts. `ReviewInput` (`wachiman.review-input/1`)
  and `ReviewResult` (`wachiman.review-result/1`) take only optional fields within a version; a removal,
  rename or retype needs a new version, and the core refuses unknown versions. Schemas are in `docs/formats/`.
  *Enforced by:* `src/sinks/common.ts`, `src/formats.ts`. *Rejected:* a sink that computes its own counts.
  *Reopen when:* a sink needs a fact the result cannot carry.
- **One public name:** Wachiman (`niway-dev/wachiman`, pronounced "watchman"). Every comment the engine posts
  starts with `👮 **Wachiman**` (`BRAND`), the first cell of an inline finding's table. Reviews post as
  `github-actions[bot]`; no GitHub App or backend. *Enforced by:* `BRAND` in `src/engine.ts`. *Rejected:* a GitHub
  App for the mascot (a shared App needs a service holding a private key; one per consumer is setup work for a
  cosmetic gain). *Reopen when:* someone other than the owner installs it, or the brand line proves to be noise.
- **Command words:** `/wachiman` is the default (`DEFAULT_MENTION`); `/wachi` and `@claude` are always
  accepted, whatever `mention` says; keywords match whole words. `@agent-review` is not accepted. *Enforced
  by:* `MENTION_ALIASES` in `src/engine.ts`. *Rejected:* `/wachi` as default (a second name needs a glossary);
  `@wachi` (it notifies an account); dropping old words. *Reopen when:* an old word collides with another tool,
  or a second user asks for a short command (add it as an alias, never the default).
- **Internal names stay:** the caller is `.github/workflows/wachiman-review.yml`; the focus file is
  `.github/wachiman.md` (`.github/claude-review.md` is the fallback); settings are `WACHIMAN_*`; signatures
  keep `wachi:`. *Enforced by:* `FOCUS_PATH`, `OLD_FOCUS_PATHS`, `SIGNATURE` in `src/engine.ts`. *Rejected:* renaming
  signatures (orphans threads); a folder for one focus file. *Reopen when:* a major drops the fallbacks. [Record](research/2026-12-11-naming-record.md).
- **Dependencies need the owner:** agents add no library unasked; each package is one exact version,
  approved in the table of [runtime and dependencies](features/runtime-and-dependencies.md), and
  imported only where that table says. *Enforced by:* `test/dependencies.test.ts`,
  `src/vendor/tree-sitter/manifest.test.ts`. *Rejected:* unasked libraries; Node for Bun. *Reopen
  when:* a package is vulnerable, FSL-incompatible, or a provider needs another runtime.
- **The usage store is one committed build:** `src/usage/generated/store.generated.js` is rebuilt by `bun run
  build:usage`; CI's `usage` job fails on drift. The module imports only `bun:sqlite` and `node:*`, reads no
  environment, and only laptop entry points load it ([how it is built](features/usage-store-build.md)).
  *Enforced by:* `scripts/build-usage.ts`, the `usage` job in `.github/workflows/ci.yml`. *Rejected:* Reylo's
  runtime preload, which reads `DATABASE_URL`. *Reopen when:* the built module imports anything besides
  `bun:sqlite` and `node:*`, reads the environment, or needs Reylo.
