---
title: Review core and formats
description: One source-neutral review core, reviewChange, behind a versioned input and result format, fed by the GitHub and local-git connectors and rendered by the GitHub, terminal, Markdown and JSON sinks.
lastVerified: 2026-12-11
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
command that uses it is [local review](local-review.md).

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
  (`src/formats.ts`; [formats](../formats/README.md)).
- **Prompts are pinned:** every prompt the fake-provider tests send is a golden fixture
  (`test/fixtures/golden-prompts/`), and level (b) of `test/parity.test.ts` requires byte-identical
  prompts from both connectors on the same commits.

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

## Gotchas

- **The no-patch notice names GitHub in local runs too.** `annotateDiff` (`src/engine.ts`) prints
  "(no diff from GitHub: binary or too large; …)", although a local file without a patch is binary, a
  pure rename or a mode change, never too large. Open item: a source-neutral wording needs the golden
  prompts re-recorded ([record](../research/2026-12-11-review-core-record.md#open-item-the-no-diff-from-github-notice)).
