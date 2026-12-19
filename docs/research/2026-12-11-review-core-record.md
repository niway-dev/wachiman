# The review core and its formats: the record behind the decisions

This page keeps the evidence, the rejected alternatives in full and the unbuilt designs behind
[the review core](../features/review-core.md): the source-neutral `reviewChange`, its two public
formats, and the `local-git` connector that feeds it on a laptop.
Result `/2`, origin and the `/1` downgrade are in the
[review-core record of 2026-12-12](2026-12-12-review-core-record.md).

## Diff parity with GitHub

The research of 2026-11-03 ran a diff parity probe before the `local-git` connector existed:
`git diff -M --inter-hunk-context=1 base...head` reproduced GitHub's patches on 1,397 files of 64
pull requests. Hunk grouping was the only systematic difference, and `--inter-hunk-context=1`
removes it. That is why the connector pins those flags.

The first run of the opt-in level (a) test (`WACHI_PARITY=1`, `test/parity.test.ts`, "files parity
with GitHub on merged pull requests"), in [#112](https://github.com/niway-dev/wachiman/pull/112):
10 pull requests, 299 files equal, 0 differing, 14 local-only patches in #93. Level (a) lists the
files where only the local connector has a patch as "local only", not as differences.

## Local and posted reviews of the same commits: the kill condition and level (c)

Validation has three levels. (a) input parity: `local-git` against `github` on at least 10 merged
pull requests, same `ReviewFile[]` where GitHub has a patch; $0. (b) prompt parity: the same commits
through `reviewChange` with the fake provider from both connectors, byte-identical prompts per batch;
$0. (c) one real local review on the owner's subscription, compared with the posted review of the
same commits; the only paid step.

**Kill condition for (c):** if the local run on the same commits finds fewer than half of the
posted review's Medium-or-higher findings, the extraction or the connector changed something that
(a) and (b) did not catch, and the local slice does not ship until the difference is explained.

**The level (c) protocol.** The CI run stays the reference: a fresh runner, an empty home, an API
key. Benchmarks and the kill condition compare against it, and level (c) runs once per profile
(`default` and `isolated`). The target is kaipu-record #386 at `8c32901` (6 files, a full posted
first review), not #479 at `aac7202` (65 files, not a full first review); #479 is optional, after
#386. Findings are matched by path and defect. The comparison, the reported `total_cost_usd`, the
turns, the wall-clock time, the exit shape and what the wire showed (a proxy or packet capture on
the laptop, one run) are recorded in the benchmarks repository before the guide claims anything.
Level (c) answers the shape of a quota stop, the real run's estimate, whether the telemetry switches
hold on the wire, and whether the findings match the API run.

Status on 2026-12-11: (a) and (b) run as tests; (c) has not been run. An early, partial smoke run of
2026-11-04 is in [the subscription probes](2026-11-03-claude-code-subscription-probes.md#the-subscription-probe-2026-11-03).

## Why the formats are public and versioned

Owner's decision, 2026-11-03. The formats are the seam for other hosts and tools (an editor, a
dashboard, the benchmark harness), and a standard result lets runs from different sources be
compared.

Rejected: **an in-process type only, with `--input` later.** It was the first draft's
recommendation: no compatibility promise before a second producer exists. The owner rejected it for
the reasons above. Against, accepted: a compatibility promise before a second producer exists. The
additive-only rule inside a version is the cost of the promise.

Reopen when a change to either format cannot be additive: publish the next version, and decide then
how long the previous one is still read. (This happened once: `review-result/2`, see
[docs/formats](../formats/README.md#versioning).)

## How a host connector would fill the input

None of these is built; host API connectors and posting to GitLab, Bitbucket or Gitea are out of
scope. The point is that each fills the same fields with one or two calls, and `local-git` already
serves the developer on every host, because it reads the clone and needs no host.

- GitHub: `gh pr view` and the files list.
- GitLab: `GET /projects/:id/merge_requests/:iid/changes` gives per-file `diff`, `new_path`,
  `old_path` and flags; counts need a per-file scan of the diff; no blob SHAs.
- Gitea: `GET /repos/{owner}/{repo}/pulls/{index}/files` gives patches and counts, like GitHub.
- Bitbucket: one raw diff for the pull request, split per file.

Why fields are optional: a host that cannot give blob SHAs (GitLab's changes API gives diffs and
paths) still fills everything the core reads; a connector with no title (a local branch) still
produces a `pr.json`. When the design was read against the code (2026-11-03), a file's `sha` was
read only by `rebaseDelta`, which is GitHub-only.

Why `describe` is a string the connector writes: the core must not know the vocabulary of each host
to write one sentence, and prompt parity (b) requires that two connectors given the same `describe`
produce the same prompt.

## Files GitHub sends no patch for

Owner's decision, 2026-11-03: files GitHub omits a patch for are reviewed locally. The connector
sets `patch` whenever git produced a text diff; binary files, pure renames and mode changes get none,
like GitHub's. Locally the diff exists; dropping it to imitate a limit GitHub does not document would
hide real lines. The batch size caps already give an oversized file its own batch.

Rejected: **mimic GitHub's missing patches for very large files.** GitHub's limit is undocumented; a
guessed threshold reproduces neither GitHub nor the truth.

## Open item: the "no diff from GitHub" notice

**Closed on 2026-12-18.** The notice is source-neutral and a pure rename has its own wording
([review core](../features/review-core.md#decisions)). What follows is the item as it stood.

`annotateDiff` in `src/engine.ts` (line 1177 on 2026-12-11) prints "(no diff from GitHub: binary or
too large; read the file itself)" for a file with no patch, in local runs too. The design recommended
a source-neutral wording ("no diff: binary or too large") changed together with a re-record of the
golden prompts; it was not done. In a local run the notice is wrong about the source, and "too large"
cannot apply, because the local connector sends every text diff.
