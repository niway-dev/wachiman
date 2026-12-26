# Architecture invariants

> Last verified: 2026-12-12. Repo-wide rules spanning 3+ features. Edited in place; Git holds history. How a review
> runs, stage by stage, is in [pipeline.md](pipeline.md); per-feature decisions are in [features/](features/).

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
- **Floating tag by default:** callers follow `@v1`, so each 1.x release runs with the caller's key before it is
  read; one moved tag reaches all callers ([exact tags](features/distribution.md#contracts) keep the ruleset's
  protection). A 2.0.0 beta moves no floating tag, `DEFAULT_WORKFLOW_REF` or caller template; `@v2` starts at stable
  2.0.0 ([distribution](features/distribution.md#decisions)). *Enforced by:* the `v*` tag ruleset
  ([releasing.md](releasing.md)), the version pin tests in `src/init/options.test.ts`. *Rejected:* exact tags as the
  default, which delay security fixes; a stable 2.0.0 at once. *Reopen when:* a release breaks or misuses
  consumers, a moved tag exposes a key, or the betas measure well enough for 2.0.0 (then callers follow `@v2`).
- **New review behavior is opt-in:** a rule that could change what an existing consumer sees or fail their build
  ships behind a `.wachiman.yml` key, off by default, read from the base. Exceptions are named in [repository
  settings](features/repository-settings.md#decisions); version 2 is the broadest, on the new major only
  ([its list](research/2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off)).
  *Enforced by:* `reviewPolicyOf` in `src/repo-settings.ts`; the off-state test each flag ships with. *Rejected:* opt-out by default. *Reopen when:*
  consumers routinely ask for new behavior on without configuring it, so the number of flags is the main friction.
- **The head is data:** the reviewed head is never the engine's working directory and nothing from it runs,
  except the evidence search (`git grep`, `rg`), which only reads; `wachiman local --exec` (local only, six
  bounded command prefixes, [exec](features/exec.md#decisions)); and a language server already on the PATH, which
  `auto` starts only locally ([context graph LSP](features/context-graph-lsp.md#decisions)). Bun runs from the
  engine's checkout with `--no-env-file --config=bunfig.toml`, since `bunfig.toml` preload runs code. *Enforced
  by:* `.github/workflows/review.yml`, `src/evidence-search.ts`, `src/exec/sandbox.ts`, `src/context-graph/run.ts`.
  *Rejected:* running the branch's scripts beside the key. *Reopen when:* a review in Actions must execute the head.
- **Agent isolation:** the agent gets no GitHub token; its environment is `CHILD_ENV_ALLOWLIST`. Claude Code gets
  only read tools, with `--restricted` and `--strict-mcp-config` (not a sandbox); under `--exec` the `repro` unit
  alone also gets `Bash` limited to six command prefixes ([exec](features/exec.md#contracts)). Codex reads in a
  read-only sandbox; CI does not install it. A new provider needs its own sandbox (no shell, no network beyond
  the model, no credentials), output schema and cost accounting. *Enforced by:* `src/providers/claude-code.ts`.
  *Rejected:* inheriting the parent environment. *Reopen when:* a provider lacks one of them, or tests show
  `--restricted` does not hold what this relies on: shrink the claims to what tests show.
- **Never blocks:** the model never approves or requests changes; the event is always `COMMENT`. *Enforced
  by:* `src/engine.ts`. *Rejected:* a blocking review. *Reopen when:* the owner decides reviews gate merges.
- **Fixed sources:** budgets and batch sizes come from caller inputs or the environment, never the pull
  request; instructions and `.wachiman.yml` are read at the base commit. *Enforced by:* `src/config.ts`.
  *Rejected:* a policy fetched from a URL at run time. *Reopen when:* a setting must vary per branch.
- **Posted text is checked:** GitHub-posted model text passes `sanitiseMarkdown`, which escapes HTML comment
  markers and defuses Markdown image openers, HTML media/embed tags, and `@mentions` unconditionally with
  U+200B (including inside code blocks/spans and contract path spans, avoiding parser differentials); a body
  that holds a configured environment secret (verbatim or reversed/encoded/split) or a provider key shape is
  refused and nothing is posted, and other generic credential shapes are redacted to `[REDACTED]`.
  *Enforced by:* `src/review-format/escape.ts`, `src/secrets.ts`, `refuseLeak` in `src/engine.ts`.
  *Rejected:* posting model text as written; skipping code blocks during sanitisation (parser differentials);
  aborting whole reviews on generic fixture tokens.
  *Reopen when:* the key check refuses a legitimate comment, copied code with U+200B becomes friction, or
  normal links become an abuse vector.
- **Signed ownership:** a review or thread is the engine's only when `github-actions[bot]` wrote it with the engine's
  signature; the login alone proves nothing. Unsigned items from `LEGACY_CUTOFF` (2026-11-01) on are imitations
  ([older ones](research/2026-12-12-review-on-push-record.md#unsigned-items-from-before-the-signatures)). *Enforced by:*
  `LEGACY_CUTOFF`, `SIGNATURE` in `src/engine.ts`. *Rejected:* trusting the login. *Reopen when:* no pre-cutoff unsigned item stays open.
- **The marker means complete:** `<!-- wachiman sha=… -->` is written only when every file is accounted for. A
  partial review writes `<!-- wachi:partial … -->`, so the next push resumes from the files it did not reach.
  *Enforced by:* `marker`, `PARTIAL_SOURCE` in `src/engine.ts`. *Rejected:* marking partial reviews complete,
  which skips files. *Reopen when:* the partial marker cannot list every unreached file ([cap](features/incremental-review.md)).
- **The core makes no GitHub call:** `reviewChange` has no `gh` and no network call. The senders on the review
  path are `defaultGh`, the provider adapter, the optional spend ledger (`src/ledger.ts`), which gets amounts,
  the trigger and the PR number, never code, findings, titles or credentials, and the optional finding ranker
  (`src/ranker/jev.ts`). *Enforced by:* `src/ledger.ts`; the full list is in [on-your-machine.md](on-your-machine.md).
  *Rejected:* a fake `gh` answering from local git. *Reopen when:* a connector needs a call the core lacks.
- **Local mode is local:** `wachiman local` builds no `gh` (a test runs it with one that exits 99), refuses to
  start on Claude when `ANTHROPIC_API_KEY` is set (Codex ignores its keys: [local Codex](features/local-codex.md)),
  never reads OAuth tokens or Claude credential files, and makes no GitHub request; a usage summary is sent only after
  opt-in. Code goes only to the signed-in `claude`, or `codex` with `WACHIMAN_PROVIDER=codex`, and to the ranker
  only after `--ranker jev` or `WACHIMAN_RANKER=jev`. *Enforced by:* `src/local.ts` and its tests. *Rejected:* falling back to an API key. *Reopen when:* the terms for
  subscription use of Claude Code change.
- **Code leaves the machine only to a service the consumer chose:** reviewed code goes to the configured model
  provider and, only when turned on, to the finding ranker's service ([what it gets](features/ranker-service.md#contracts)),
  each with the consumer's own key or sign-in (plus `local --allow-web-fetch`, which lets the model fetch pages it
  picks: [SECURITY.md](../SECURITY.md)); Wachiman holds no key and no hosted step sees code. *Enforced by:* `src/providers/`,
  `src/ranker/jev.ts` (off by default, `redirect: "error"`), `src/ledger.ts`. *Rejected:* a maintainers' key behind a
  hosted proxy ([why](features/ranker-service.md#decisions)). *Reopen when:* (proposed) a feature needs code to reach a service the consumer did not name.
- **Bounds are work bounds:** `total_cost_usd` is an estimate; a local run is bounded by calls, turns, time and
  minutes. A quota or auth stop returns a partial result listing the skipped files; the engine never waits for a
  window. *Enforced by:* `src/local.ts`. *Rejected:* waiting for a quota window. *Reopen when:* under a subscription the
  binary stops reporting `total_cost_usd` or enforcing `--max-budget-usd`; then bound by work only ([record](research/2026-12-11-local-review-record.md#the-cost-estimate-on-a-subscription)).
- **Local state stays local:** history (`~/.wachiman/history`) is written only with `--history` or `WACHIMAN_HISTORY=1`,
  by `local` and `history`, never in GitHub mode. The [usage log](features/usage-log.md) (`~/.wachiman/usage.sqlite`)
  holds no code or finding text, and GitHub never loads it. Neither leaves the machine. *Enforced by:*
  `src/history/index.ts`, `src/local-usage.ts`. *Rejected:* history on by default. *Reopen when:* history must be shared.
- **Run files are removed:** a batch's run directory (`pr.json`, `threads.json`, `evidence.json`) goes after its call;
  `wachiman local` removes its snapshot on every exit path, `Ctrl-C` included, and a working-tree review takes an
  explicit `staged` or `all` snapshot, never touching the checkout. *Enforced by:* `src/local.ts`, `src/connectors/local-git.ts`.
  *Rejected:* keeping reviewed code on disk, which left an employer's code in temporary directories ([record](research/2026-12-11-local-review-record.md#why-the-run-directory-is-removed)). *Reopen when:* a run must resume from its files.
- **On-demand runs are the operator's:** the operator's login, or a command comment from `OWNER`, `MEMBER` or
  `COLLABORATOR`, starts a run; only their replies reach the agent. *Enforced by:* `.github/workflows/review.yml`.
  *Rejected:* a command open to any commenter. *Reopen when:* operators stop being maintainers.
- **Two label axes:** severity says when to act (Blocker names the failing input; Fix is not arguable; Consider is
  judgement; Info asks nothing). Topic says what it concerns (bug, security, rules, adr, docs, tests, perf, cleanup,
  question; no `other`). Any pair is allowed ([Info opens no thread](features/finding-priority.md#gotchas)).
  *Enforced by:* `SEVERITY`, `TOPIC`, the schema in `src/engine.ts`; a focus file cannot add either. *Rejected:* a flat list, two or five+ severities, a third emoji, emojis alone
  ([record](research/2026-12-11-finding-labels-record.md#rejected-label-schemes)). *Reopen when:* the precision
  report shows a third of Fix declined or a third of Consider real defects.
- **Confidence is a third field:** `high`, `medium` or `low` confidence that it is real, apart from severity (how bad);
  the label prints `(confidence high)`. A `low` Blocker or Fix becomes a question, at the severity of its worst plausible
  answer. Dedup keeps the higher severity, then the higher confidence. *Enforced by:* `CONFIDENCE`, `enforceConfidenceRule`
  in `src/engine.ts`. *Rejected:* folding confidence into severity. *Reopen when:* high findings are not more often real than low ones in the precision report.
- **One ReviewResult feeds every sink:** terminal, Markdown, JSON and the GitHub review (`githubReview`) render the
  same versioned result and compute no anchors or counts; formats only grow within a version, and the core refuses
  unknown versions ([review core](features/review-core.md#contracts), [schemas](formats/README.md)). *Enforced by:*
  `src/sinks/common.ts`, `src/formats.ts`. *Rejected:* a sink that computes its own counts. *Reopen when:* a sink needs a fact the result cannot carry.
- **One public name:** Wachiman (`niway-dev/wachiman`, pronounced "watchman"). Every comment the engine posts starts
  with `👮 **Wachiman**` (`BRAND`), the first cell of an inline finding's table. Reviews post as `github-actions[bot]`;
  no GitHub App or backend. *Enforced by:* `BRAND` in `src/engine.ts`. *Rejected:* a GitHub App for the mascot
  ([why](research/2026-12-11-naming-record.md#the-brand-line-and-the-github-app)). *Reopen when:* someone other
  than the owner installs it, or the brand line proves to be noise.
- **Internal names stay:** the caller is `.github/workflows/wachiman-review.yml`; the focus file is
  `.github/wachiman.md` (`.github/claude-review.md` is the fallback); settings are `WACHIMAN_*`; signatures keep
  `wachi:`. *Enforced by:* `FOCUS_PATH`, `OLD_FOCUS_PATHS`, `SIGNATURE` in `src/engine.ts`. *Rejected:* renaming
  signatures (orphans threads); a folder for one focus file. *Reopen when:* a major drops the fallbacks. [Record](research/2026-12-11-naming-record.md).
- **Dependencies need the owner:** agents add no library unasked; each package is one exact version, approved in
  the table of [runtime and dependencies](features/runtime-and-dependencies.md), and imported only where that
  table says. *Enforced by:* `test/dependencies.test.ts`, `src/vendor/tree-sitter/manifest.test.ts`. *Rejected:*
  unasked libraries; Node for Bun. *Reopen when:* a package is vulnerable, incompatible with Apache-2.0, or a provider needs another runtime.
