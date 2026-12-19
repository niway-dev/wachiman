---
title: Review core and formats
description: One source-neutral review core, reviewChange, behind a versioned input and result format, fed by the GitHub and local-git connectors and rendered by the GitHub, terminal, Markdown and JSON sinks.
lastVerified: 2026-12-18
paths:
  - src/engine.ts
  - src/formats.ts
  - src/connectors/local-git.ts
  - src/sinks
  - docs/formats
  - test/parity.test.ts
---

## What it does

Every review, in Actions or on a laptop, runs through `reviewChange(input, options, deps)`. A
connector builds a `ReviewInput` (GitHub's API, or a local clone), the core reviews it, and a sink
renders the `ReviewResult` (a GitHub review, the terminal, Markdown or JSON). The core has no `gh`.
The pipeline itself is in [pipeline.md](../pipeline.md#the-review-core-and-its-ports); the laptop
command that uses it is [local review](local-review.md). Which calls produced each finding, and how
deduplication breaks a severity tie, is in [finding sources](finding-sources.md).

## How it works

1. A connector fills the input: `githubReviewInput` from what `review()` read through `gh`, or
   `buildLocalInput` (`src/connectors/local-git.ts`) from the clone, or `--input <file>`.
2. `reviewChange` filters, batches, gathers evidence, calls the provider, checks and merges, and
   decides each finding's anchor, so no sink needs the patches.
3. A sink renders the same result: `githubReview` (then `buildReview`, `refuseLeak`, `postReview`),
   or `renderTerminal`, `renderMarkdown`, `renderJson` (`src/sinks/`).

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `--input <file>` (with `--repo-dir <clone>`) | unset | `wachiman local`; takes no `--base`, `--from`, `--commit` or paths | A `ReviewInput` file replaces the connector. Input files never carry `headDir` (the connector sets it in memory): a file that has it, or `ownPrompt`, is refused (`readInputFile` in `src/local.ts`) | Not planned |
| `WACHI_PARITY=1` | unset | `test/parity.test.ts` only; needs `gh` and the network | Runs level (a) of the parity test; level (b) runs offline either way | Not planned |

## Contracts

- **Format versions only grow:** within one `format` string a version only gains optional fields;
  removing, renaming, retyping or requiring a field makes a new version. Unknown versions are refused
  (`src/formats.ts`; [formats](../formats/README.md)). A wire default changes only in a major
  release: committed JSON moved from result `/1` to `/2` in v2.0.0 (`src/local.ts`, `?? 2`).
- **Result `/2` has a `/1` downgrade:** `toResultV1` drops every `/2`-only field, keeps the findings
  and writes one verification notice (`src/formats.test.ts` checks it against the `/1` schema). A
  working-tree or distributed-repo result has no `/1`; asking for one is refused before any provider
  call. A `/2` field change updates schema, `toResultV1`, sinks, history and parity together.
- **`provider.account` is a label** (name, kind, rung), never a directory, executable, e-mail or URL;
  `/1`'s `provider.profile` stays `isolated` (managed) or `default`. No mode has its own loop, retry
  or budget logic: modes differ only in connector, sign-in and sinks.

## Decisions

- **One review core for the Actions review and the laptop.** Both send the same prompts, so a
  benchmark result applies to a local run and a prompt change is measured once. *Rejected:* a fake
  `gh` answering from local git (keeps every pull request assumption, inherits GitHub-shaped error
  paths, and a GitLab connector would have to fake `gh` too), and a second pipeline for local runs
  (two prompt assemblies drift, and the measured review is no longer the one a developer runs).
  *Reopen when:* a local review of the same commits finds fewer than half of the posted review's
  Medium-or-higher findings and the inputs do not explain the difference; the local slice then does
  not ship until it is explained. Level (c), which measures this, has not run.
  Evidence: [record](../research/2026-12-11-review-core-record.md#local-and-posted-reviews-of-the-same-commits-the-kill-condition-and-level-c).
- **Both formats are public and versioned.** They are the seam for other hosts and tools (an editor,
  a dashboard, the benchmark harness), and a standard result lets runs from different sources be
  compared. The additive-only rule is the price. *Rejected:* an in-process type only, with `--input`
  later (no compatibility promise before a second producer exists). *Reopen when:* a change cannot be
  additive: publish the next version and decide how long the old one is still read.
  Evidence: [record](../research/2026-12-11-review-core-record.md#why-the-formats-are-public-and-versioned).
- **The input carries only what every host can fill.** Blob SHAs, title, description, author and
  conversation are optional, and the connector writes `describe`, so the core never needs a host's
  vocabulary and two connectors with the same `describe` send the same prompt. Host API connectors
  (GitLab, Bitbucket, Gitea) and posting to them are out of scope: `local-git` already serves every
  host. *Rejected:* GitHub-shaped required fields. *Reopen when:* a host connector is built and
  cannot fill a required field. Evidence: [record](../research/2026-12-11-review-core-record.md#how-a-host-connector-would-fill-the-input).
- **Git output is pinned, not the developer's config.** A developer's `diff.external`, textconv or
  colour setting would change the patches the review reads. The pinned flags (`-M`, `-U3`,
  `--inter-hunk-context=1`) reproduced GitHub's patches on 1,397 files of 64 pull requests, so a
  local and a posted review see the same text. *Rejected:* the default `git diff` (depends on
  config). *Reopen when:* GitHub changes its patch shape, or level (a) reports a differing file.
  Evidence: [record](../research/2026-12-11-review-core-record.md#diff-parity-with-github).
- **A file GitHub sends no patch for is reviewed locally.** Locally the diff exists; dropping it to
  imitate GitHub's undocumented size limit would hide real lines, and the batch caps already give an
  oversized file its own batch. Only binary files, pure renames and mode changes have no patch.
  *Rejected:* mimicking GitHub's missing patches with a guessed threshold (reproduces neither GitHub
  nor the truth). *Reopen when:* a local text diff is too large for any batch.
  Evidence: [record](../research/2026-12-11-review-core-record.md#files-github-sends-no-patch-for).
- **The GitHub review is one rendering of the result.** `buildReview` is the GitHub sink; the other
  sinks render the same `ReviewResult`, so a fact the result carries reaches every destination and no
  sink computes its own. *Rejected:* per-destination logic in the sinks. *Reopen when:* a destination
  needs a fact the result cannot carry.

- **Verification and origin need result `/2`, with an explicit `/1` downgrade.** The `/1` root and
  provider are closed, so new keys or retyped values cannot enter it; `/2` adds per-finding origin,
  verification and the account. *Rejected:* top-level verification in `/1` (existing validators reject
  it); switching the JSON default in a minor release (breaks consumers for no gain). *Reopen when:* a
  consumer needs a deliberate major wire-format or default change.
  Record: [review-core record](../research/2026-12-12-review-core-record.md#why-result-2-is-a-new-version).
- **Origin is its own field, derived from evidence, never a severity.** `introduced`, `pre-existing`
  or `unknown`: unknown is not an error, invented origin is. A true bug that predates the change stays
  a finding; the display word (`tierWord`, `src/verify.ts`; now deprecated beside the priority word)
  is computed, never written by the model, and Pre-existing findings go in the review body, not
  inline, so the diff is not annotated for code the author did not write. *Rejected:* unchanged lines
  as proof (a changed caller can make old code fail); pre-existing as a severity (it can still be a
  blocker). *Reopen when:* base evidence cannot be supplied under the provider boundary.
  Record: [review-core record](../research/2026-12-12-review-core-record.md#origin-and-the-display-word).

- **The "Edits an accepted decision record" notice skips a record the change adds.** `adrNotices` reads the
  patch: a pure addition from `-0,0`, with no rename, is new and gets nothing, since it edits nothing accepted.
  A modified, renamed or removed record, and a file with no patch (binary, or a diff GitHub left out), keep the
  notice, so the failure direction is the old behaviour, never a missed edit. A record renamed out of the
  directory keeps it too. Known limit: an incremental review judges the delta since the last reviewed commit, so
  a record an earlier push added and a later push edits gets the notice (an info finding, never a thread). The status comes from the patch
  because `ReviewFile` has no status field and adding one would change the public review-input format and every
  connector. The record's own Status line (`proposed` or `accepted`) is not read. *Rejected:* a differently
  worded notice for an added record (nothing useful to say); a `status` field on `ReviewFile`. *Reopen when:* a
  consumer asks to be told a record was added, or reports notices on edits of records that are still `proposed`.

## Gotchas

- **GitHub-mode reviews never know origin.** The shallow, credential-free Actions checkout has no base
  commit, and only `src/local.ts` passes `baseSnapshot`, so on GitHub the verifier cites the head only
  and origin stays `unknown`. Open item: build base evidence there, or keep it unknown
  ([record](../research/2026-12-12-review-core-record.md#open-items)).

- **A pure rename is shown as a rename, and the no-patch notice names no source.** A file with no patch, a
  different `previous_filename` and no counted addition or deletion (`isPureRename`, `src/engine.ts`) is
  rendered with both names, "no line changed", and a request to check the imports, routing, globs and config
  references that name either path. Every other file without a patch gets "(no diff: binary or too large; read
  the file itself)", and a rename that counted lines but has no patch keeps that wording after its old name,
  never "no line changed". Batch file lists show `(renamed from <old>)`. A pure rename may be skipped only when
  its read fails (`no_diff_and_unreadable`), never as `binary`: the engine already read it at the head, and
  `batchGaps` retries a rename skipped as binary, and one still skipped that way after the retry stays not
  reviewed with no reason. A rename can break routing with the same bytes (the pilot's `[key].ts` to
  `[...key].ts`), and the pilot's one unreviewed file of 406 was such a rename. This closes the open item that
  the old notice named GitHub in local runs too. *Rejected:* excluding renames from coverage like
  binaries (hides routing breaks). *Reopen when:* a rename note leads to no finding over the confirmation runs
  and adds measurable turns.
