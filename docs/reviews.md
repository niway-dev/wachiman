# Working with reviews

How to ask Wachiman for the review you want, read what it posts, and answer it. This page
describes what `v1.3.0` does today, including the places where the behaviour is narrower than
you might expect. Setup is in [install.md](install.md); every setting is in
[configuration.md](configuration.md); what a review costs is in [costs.md](costs.md).

**A review is advice.** Wachiman posts a GitHub review with the event `COMMENT`. It never
approves, never requests changes and never blocks a merge, including when a finding is labelled
"Blocker". That label is a recommendation to the author, not a status GitHub enforces.

## Ask for a review

| What you do | What happens |
| --- | --- |
| Open a pull request, or mark a draft ready for review | The automatic review runs. |
| Push more commits | If your caller lists `synchronize` (the templates do), a review of only the commits that are new since the last review, plus the files a partial review did not reach. See [Reviews on push](#reviews-on-push). Otherwise nothing. |
| Comment `/wachiman review` (as the operator) | A review of what is new since the last review, plus the files a partial review did not reach, or of the whole pull request if there is none. |
| Comment `/wachiman review --mode patrol` (as the operator) | A full review of the current head, not only what is new since the last review, and it runs even when the head was already reviewed, within the configured budgets. `/wachiman detective` and `/wachiman patrol-v2` are retired words that do the same, with a notice. See [review modes](configuration.md#review-modes). |
| Comment `/wachiman review <path> [path…]` | A review of only those paths. See [Limit a review to some paths](#limit-a-review-to-some-paths). |
| Comment `/wachiman review --budget N --head <sha>` (as the operator) | Approves a budget of `N` dollars for the review of that one head, after a skipped review offered it. See [how to approve a budget](costs.md#how-to-approve-a-budget). |
| Comment `/wachiman` followed by anything else | The comment is treated as a question and answered. See [Ask a question](#ask-a-question). |

Rules that apply to all of them:

- **Only an operator can start a run by comment.** The operators are the GitHub logins you set
  as `operator` in the caller workflow, one login or a comma-separated list with no spaces
  (`alice,bob`). A comment from anyone else does nothing.
- **The automatic review skips** draft pull requests, pull requests from forks, Dependabot's pull
  requests and head branches that start with a skipped prefix (default `release-please--`).
  These checks apply only to the automatic review. A comment from the operator also works on a
  draft or on a skipped branch; it is refused only for a fork.
- **The keyword.** The default is `/wachiman`. `/wachi` and `@claude`
  are accepted as well, but only `/wachiman` is documented. The keyword must start a word
  (`docs/wachiman` is not a command), it is matched case-sensitively (`/Wachiman review` is
  ignored), and it can be on any line of the comment. Only the rest of that line is read for
  `review` and paths.
- **A comment that contains the keyword is a command.** If the word after it is not `review`,
  the comment becomes a question and spends a model call. A bare `/wachiman`, or `/wachiman explain`,
  asks for a walkthrough of the change.
- **A custom `mention` adds a word.** With `mention: /reviewbot`, both `/reviewbot review` and
  `/wachiman review` start a run: the workflow and the engine accept the same words.
- **A new review comment cancels an unfinished review.** Two on-demand review runs on the same
  pull request do not run side by side: an operator comment containing `review` cancels an earlier
  unfinished one. Other operator comments and collaborator questions stay in a non-cancelling
  `-ask` group so they do not cancel a running review.
- **First install.** The pull request that adds the caller file gets only the automatic review.
  Commands become available once the caller file is on the default branch, including on existing
  open pull requests. See [install.md](install.md).

## Read a review

One review has up to three parts: a summary in the review body, inline comments on lines of the
diff, and a footer. Everything the engine posts starts with "👮 **Wachiman**" and comes from the
`github-actions[bot]` account, because that is who GitHub says posted it. The name is plain text;
the avatar does not identify the tool.

The body opens with a status line (what to act on, then the scope), an "At a glance" table, the
findings to act on as tables, and optional detail collapsed. The last lines tell you how to answer
a finding and what the run cost. Layout and rules: [review comment](features/review-comment.md).

**Illustrative review.** The layout below follows what the engine's formatter produces; the
content and amounts are invented. It is not a recorded review.

```text
👮 **Wachiman** · 🟠 **1 to fix in this PR** · 1 to consider · changes since `a1b2c3d` at `e4f5a6b`

| At a glance | |
| --- | --- |
| **Findings** | 🔴 0 blockers · 🟠 1 to fix · 🟡 1 to consider · ⚪ 0 for your information (2) · 1 Should · 1 Could |
| **Risk** | Low: no risk facts reported, no risky paths |
| **Coverage** | 3 of 3 files reviewed, changes since `a1b2c3d` |

### To fix (1)

| | Where | Finding |
| --- | --- | --- |
| 🟠 Fix · Should · 🐛 bug | page.ts:12 (linked at the head commit) | Zero limit breaks the page count |

### To consider (1)

| | Where | Finding |
| --- | --- | --- |
| 🟡 Consider · Could · 🧪 tests | page.ts:30 | No test for the empty list |

▸ What the reviewer checked (collapsed: one paragraph per batch)

▸ Coverage by batch (collapsed table: batch, files, lines, highest risk, status, turns, cost)

Answer a finding in its thread: `Verdict: correct` or `Verdict: wrong`, and why.

Claude Sonnet 5.5 via Claude Code 2.1.304 · effort high · review · 5 in / 1.2k out · $0.42
```

An inline finding, on its line in the diff, is a small table followed by the reasoning:

```text
| 👮 **Wachiman** | Zero limit breaks the page count |
|:--|:--|
| **Priority** | **Should** · a change is expected; answer if you disagree |
| **Severity** | 🟠 Fix |
| **Area** | 🐛 bug |
| **Confidence** | 🟥🟥🟥 High |
| **Track record** | no record yet · seed |

…the reasoning, citing the lines it rests on…
```

The local sinks print the one-line label instead, without the brand (`Should · 🟠🐛 **Fix · bug: …**`).

### The priority word

A label starts with a priority word the engine derives from the severity, the topic and the
confidence: **Must** (the highest priority: a change is requested before merge; Wachiman itself never blocks or approves a merge), **Should** (a change is expected; answer if you disagree),
**Could** (worth a look; change on the merits) or **FYI** (context, no code decision). Every
finding is read and answered; the word says how much weight it carries, not whether to read it.
A low-confidence blocker or fix is never above Could, and a blocker is never below Must otherwise.
The words come from a versioned table of seeds, and the inline table shows `no record yet · seed`
until a track record exists. The Findings row of the "At a glance" table ends with the counts by
word, for example `… (9) · 1 Must · 4 Should · 3 Could · 1 FYI` (a word with no finding is left out).

Setting `WACHIMAN_PRIORITY_TRIAL=1` assigns each pull request, by a hash of its repository and
number, either the priority word or the former tier word (the `arm` field of the result), so the
two can be compared. The priority arm adds a Priority row to the inline table and drops the tier
word from the Severity cell; the word arm keeps the tier word (`· Important`, `· Nit` or
`· Pre-existing`) in the Severity cell. The Findings row counts by each arm's own word
(`1 Must · 4 Should` against `5 Important · 3 Nit · 1 Pre-existing`). The
Track record row and the order of findings are the same in both arms.

### The tier word

The tier word is deprecated but still derived and still in the result as `tier`, and the model
still reads it in its own prompts. In the trial's word arm it sits in the Severity row of the
table; the one-line label starts with the priority word instead. The engine derives it:
**Important** for Blocker and Fix, **Nit** for
Consider and Info, and **Pre-existing** for a true bug that verification found in the base commit
as well, which this change neither caused nor made worse. Pre-existing findings and fixes the
verifier could not settle are listed in the review body, under "Pre-existing" and
"Inconclusive", and open no thread. With verification off, every finding keeps its
severity-derived tier and nothing is moved. GitHub mode has no base snapshot yet, so the origin
of a finding there is always `unknown` and nothing is marked Pre-existing.

### The two labels on a finding

Every finding has a **severity** (when the author should act) and a **topic** (what it is about).
Any severity can go with any topic. The decision is the "Two label axes" rule in [architecture invariants](architecture.md);
the contract is in [cli.md](cli.md#finding-labels).

| Severity | Meaning |
| --- | --- |
| 🔴 Blocker | Fix before merging. The reviewer can name the input, state or trust boundary that fails. |
| 🟠 Fix | Wrong today. Fix it in this pull request; it does not block the merge. |
| 🟡 Consider | Would be better. The author may decline. |
| ⚪ Info | Nothing to change. Awareness only. |

| Topic | About |
| --- | --- |
| 🐛 bug | The code does the wrong thing for some input or state. |
| 🔐 security | Credentials, user data, or a trust boundary the change weakens. |
| 📜 rules | A violation of `CLAUDE.md`, `AGENTS.md` or a repository convention. |
| 🏛️ adr | A change that contradicts a decision record, or the notice that one is edited. |
| 📝 docs | Documentation or comments that are stale or contradict the code. |
| 🧪 tests | Missing coverage, or a test that does not test what its name says. |
| ⚡ perf | Cost, latency, repeated work, N+1 queries. |
| 🧹 cleanup | Duplication, dead code, a misleading name. |
| ❓ question | Something the reviewer could not determine and asks the author. |

These are the only labels. A repository's instructions cannot add one
([review-policy.md](review-policy.md)).

A finding also shows how sure the reviewer is: a Confidence row (`High`, `Medium` or `Low`), left
out when the model gave none. The one-line label shows it after the title, as `(confidence high)`,
`medium` or `low`. Severity says how bad the finding is if it is true; confidence says how sure the reviewer
is that it is true. A finding the reviewer is not sure of at Fix or above is posted as a ❓
question. Definitions: [cli.md](cli.md#finding-labels).

### Where each finding appears

- **Inline, on its line.** A "Blocker", "Fix" or "Consider" finding on a line that is part of the
  diff (an added or unchanged line shown in a hunk). This is the only place you can reply to it.
- **"Outside the diff", in the review body.** A finding about a whole file, or about a line the
  diff does not show. It has no thread.
- **"For your information", in the review body.** Every "Info" finding goes here, never inline,
  because information asks for no reply. The engine adds one "Info · adr" notice itself for each
  reviewed file under a `docs/adr/` directory ("Edits an accepted decision record"), or under the
  directories named by [`review.adr_dir`](configuration.md#the-decision-record-directory-reviewadr_dir). A
  record the pull request adds gets no notice, only one it edits, renames or removes.
- **If GitHub refuses the inline comments**, the engine posts them in the body under "On their
  lines (GitHub refused them inline)" instead, and says so. That only happens for a validation
  error. Other failures stop the run and post nothing.

- **"What the change connects to", in the review body.** A collapsed block after the summary: the
  questions the reviewer answered about what the change does to the running product. Open ones are
  listed as questions with the files that would answer them; closed ones take one line each, with
  the lines they rest on. The engine checks that those lines exist, not that the answers are true.
  It is the first thing cut when the body is too long.

Two reports of the same problem on the same file, line and topic are shown once, at the higher
severity.

### The count line and the footer

The count line says how many findings there are and how many are Blockers, to fix or to consider.
"Info" findings are in the total but have no group of their own.

The **model, effort, number of batches and cost are in the footer of the review body** (`Claude
Sonnet 5.5 via Claude Code 2.1.304 · effort high · 2 batches · $0.42`). An automatic run adds
`PR so far $0.77 over 3 automatic runs` before the tokens, and the inline replies of a push
review end with `this run $0.11 · PR so far $0.77 over 3 automatic runs` (a thread run's first
reply carries the full footer instead; see the table in [costs.md](costs.md#what-each-run-shows)). Releases up to v1.3.0 do
not print the effort. The batch count appears only when there was more than one batch. Inline comments carry no footer and no cost. The cost is what the provider reported
for the calls of that run (for Codex, an estimate from token counts), and a call that died
without a result is counted at its cap. See [costs.md](costs.md).

## What the model sees besides the diff

Each batch's prompt holds the batch's diff, the repository's instructions and, when the added
lines call code defined elsewhere, a short list of **other call sites of the same symbols** found
by a text search of the head (for example, who else calls `startFileDrag`, with a few lines
around each call). The model is told to compare the new call with those siblings, because the
step a sibling takes and the new code skips is a bug the diff alone cannot show. The list is
textual evidence, not a verdict: it can be incomplete and misses renamed or aliased uses. The
full list is in the run's scratch directory as `evidence.json`; caps and limits are in
[pipeline.md](pipeline.md#call-site-evidence-evidencejson).

With [`review.rewritten_assertions`](configuration.md#the-rewritten-assertion-rule-reviewrewritten_assertions)
on (the default since v2.0.0), every batch prompt carries one rule on tests: when the diff changes logic in a source file and
also rewrites what an existing assertion in the test that covers it expects (for example
`toBe(true)` becomes `toBe(false)`), the model reports it at "fix" or higher only when the new expectation
contradicts a document, a named input fails, or the assertion now lets a named wrong result pass. A change that
the pull request or a document describes is not reported, and one that nothing describes is a question at
"consider", which does not keep a [review loop](features/review-loop.md) open. The engine does not enforce that.

Also with the setting on, when a batch holds both a changed source file and such a rewritten assertion, the
engine adds a hint that names the assertion's file and line. A diff that only adds test cases does
not trigger the hint. The hint is a text match on the diff, not a verdict, and the severity is the
model's, not the engine's.

## Coverage: what "reviewed" means

The first line of the review says whether everything was covered:

- Complete: "review of the changes since `a1b2c3d` (2 commits: `012efef`, `1e34f38`), at `e4f5a6b`: all 3 files reviewed."
  On a re-review the headline lists the commits since the last review (at most 10, then "and N
  more"), except after a rebase: the branch's commits were rewritten, so the headline says "(after
  a rebase)" and names none. A binary file is named after the count, "all 3 files reviewed, not reviewable:
  `mock.png` (binary)": the engine sets it aside before the model sees the batch, so it never makes
  a review partial and does not keep the incremental marker from moving. A push that changes only
  binaries posts a one-line "Nothing to review … not reviewable" notice with the marker and no
  cost line: no model was called.
- Partial: "⚠️ **Partial review.** Reviewed 3 of 4 files. Not reviewed: 1 (1 file — reason) … Ask
  `/wachiman review <paths>` for the rest." A partial review of the whole change also records which
  files it did not reach. The next push reviews the changes since plus those files (with their whole
  diff), and its headline says so: "review of the changes since `a1b2c3d` and the 4 files the previous
  review did not reach". A file sent to the agent that came back not reviewed twice is named "Not
  reviewed after two tries" and is no longer carried: ask for it by path. See
  [cli.md](cli.md#incremental-reviews).

Read the number as "files in this run", not "files in the pull request":

- **Excluded files are not counted.** Before anything is read, the engine drops lockfiles (`*.lock`,
  `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`), build output (`dist/`, `build/`, `out/`),
  minified files, source maps, snapshots, `*.generated.*` files and `worker-configuration.d.ts`.
  "All files reviewed" does not include them. The exact list is `DEFAULT_EXCLUDE` in
  `src/engine.ts`. The reusable workflow cannot add to it. A changed `bun.lock` or
  `package-lock.json` still gets a check with no model call since v2.0.0, unless the repository sets
  [`review.lockfile_check`](configuration.md#the-lockfile-check-reviewlockfile_check) to `false` (it was opt-in in 1.x).
- **A scoped review counts only its paths.** Its first line still says "the whole pull request",
  and the count is the number of scoped files that ran.
- **Coverage is reported by the model.** The engine asks the model to list the files it reviewed
  and checks that each file of the batch is listed. It cannot measure which lines were actually
  read. A file with a diff may not be skipped; only a file with no diff that the engine could not
  classify as binary (a text file too large for a patch, or a pure rename) may be skipped, and only
  with the reason `binary` or `no_diff_and_unreadable`; a pure rename may be skipped only as
  `no_diff_and_unreadable`, when its read fails.
- **A file that is unaccounted for gets one retry**, in a second call with only those files, if
  budget remains. What is still missing after that is listed under "Not reviewed". A file the
  budget never reached is listed with the reason "not reached: the pull request's budget was
  spent" (or "the call ran out of its budget" for a batch whose call stopped on its cap). A "not
  reached" file is carried to the next push without limit; any other not-reviewed file is carried once.

The **Coverage by batch** table (collapsed under the summary) shows each batch's files, changed
lines, highest risk score, status, turns and cost. Statuses include "reviewed", "reviewed after a
retry", "N file(s) left after a retry", "ran out of its budget", "the call failed" and "not run:
budget spent".

If every batch ran out of its budget before finishing, the review is a short body saying so and
nothing was reviewed reliably. Ask for part of it with `/wachiman review <path>`.

## Batches, and what "riskiest first" means

The engine does not hand the whole pull request to the model in one call. It cuts the reviewable
files into **batches** and makes one provider call per batch. Up to four batches run at once, and
they start in risk order, so the riskiest are always the first to run. The report, the coverage
table and the posted comment list the batches in batch order, whichever finished first. Every log
line a batch prints starts with `batch i/n:`, so lines from batches that overlap can be told apart.

1. **Group by module.** Files that share a directory prefix (the first directory; more segments
   under `apps/` and `packages/`) are kept next to each other.
2. **Order by a risk score.** Each file gets a score from its path, and modules are ordered by
   their highest-scoring file, highest first. Inside a batch, production code comes before tests,
   and tests before documentation.
3. **Pack.** Files fill a batch until it would pass 1,000 changed lines (5,000 with the [one-reader default](features/patrol.md#one-reader)) or 140,000 (400,000) characters of
   diff (both settable). A single file over either limit gets a batch of its own; it is not
   split. A module bigger than one batch spans several.

"Riskiest first" is a **path heuristic**, and nothing more:

- The score comes only from the file's path and kind. Workflows, process boundaries (`ipc`,
  `preload`), names that suggest credentials or access control, scripts, `package.json`,
  migrations and schemas, shell files and infrastructure score high. Other code scores 4, tests
  2, documentation and styles 1, whatever their path. The rules are listed in
  [pipeline.md](pipeline.md).
- It does not read the code. It cannot tell that an innocent-looking file holds the dangerous
  change, and the defaults were taken from one project's layout (`ipc`, `preload`, `main`,
  `apps/<name>/src`). Repositories laid out differently get a less useful order.
- It is not configurable from the reusable workflow. Changing it means editing the engine.
- It decides **order, not care.** A low-scoring file is read with the same prompt as a high one.
  The order matters when the budget runs out: the batches that did not run are the lowest-scoring
  ones.

## Reviews on push

With `synchronize` in the caller's `pull_request` types (both templates have it) and
`review_on_push` left at `true`, every push to an open pull request starts the automatic review
job. It is the same incremental review as `/wachiman review`, so it covers only what is new since the
last review, plus the files a partial review did not reach ([reviews on push](features/review-on-push.md)). It still skips
drafts, forks, Dependabot and the skipped branch prefixes. A running review is not cancelled by a newer push: cancelling it would throw away the calls
already paid. It finishes its review of the older commit, which can still spend its remaining
batches; GitHub keeps one pending run, which then reviews only what changed after it.

For `synchronize` only, the
first step of the job sleeps `push_debounce_seconds` (default 180, `0` disables) before any model
call. When the sleep ends, the run reads the pull request's head again: if a newer push arrived
meanwhile, the run stops before any model call and the queued run reviews the newest head. Pushes a
couple of minutes apart (an AI agent committing in steps) are therefore reviewed once, and a run
that has started its model calls is never cancelled. `opened`,
`ready_for_review` and comment runs do not wait. The price is that a lone push is reviewed three
minutes later, plus the runner minutes of the wait. The copy-the-files template waits the same way,
through its `WACHIMAN_PUSH_DEBOUNCE_SECONDS` variable.

Every push run also passes the commit it checked out to the engine, which stops before any model call
if the pull request has moved past it. An `opened` or `ready_for_review` run passes it only when a
run of the same workflow exists for the newer head. Two gaps remain (a push right after the check, and
a run not yet listed), so a head can still go unreviewed; see
[reviews on push](features/review-on-push.md). If that cannot be looked up, it reviews as
before. The lookup needs the `actions: read` permission
(the copy template and, since v2.0.0, the reusable workflow's jobs ask for it, so on `@v2` the caller must grant it).

| The push… | …and the engine does |
| --- | --- |
| Adds commits on top of the last reviewed one | Reviews only the files changed since it. The first line says "review of the changes since `…`". |
| Rebases or force-pushes with no change in the pull request's own lines (also a stacked pull request after its parent merged) | Calls no model. Posts one line, "No new changes to review: the branch was updated from `main` (`old` → `new`). The previous review still applies.", so the marker moves to the new head and the next push is compared with it. It records no cost, so the spend ceiling does not count it. |
| Rebases and changes some files | Reviews only the files whose added or removed lines differ from the last review, and every file that is new or has no diff. The first line says "(after a rebase)". |
| Rebases and the old commit cannot be compared (GitHub no longer has it, or the old change lists 300 or more files) | Reviews the whole pull request. |

How "no change" is decided: the engine reads the pull request's change at the last reviewed commit
(`base...last` on GitHub's compare API) and at the head, and compares, per file, the rows that add
or remove a line, ignoring the context rows and line numbers a rebase moves. This is `git
patch-id` over a diff without context, done on the patches GitHub sends. A file whose blob is
identical counts as unchanged even without a patch (a binary file).

What this does not catch: a rebase onto a base that changes what the unchanged lines mean (the base
renamed a function the pull request calls) looks unchanged and is not reviewed again.

A merge of the base branch into the pull request (or of a parent branch, in a stack) is a push on
top, and GitHub's compare lists the merged branch's files. Those are not part of the pull request
(its file list is the diff against the merge base) and are not reviewed. Of the pull request's own
files, only the ones whose change differs from the reviewed one are candidates. In a candidate file
both branches changed, compare also shows the merged branch's lines as added: only the rows the
author wrote go to the model, the merged branch's added lines are shown as context and its deleted
lines are left out. A merge that leaves no row of the author's posts the same one-line "No new changes
to review" notice and calls no model. This narrowing applies only when a merge commit is
among the commits since the last review, or when those commits cannot be read in full (GitHub lists
at most 250); a push with no merge commit sends each candidate file's patch as it is.

How a row is told apart: compare's patch and the pull request's patch (against the current base)
both end at the head, so an added row is the author's when the pull request adds that same line
number. A removed row is the author's when the pull request at the last review had added that line,
or when the pull request now removes the same text. An added row is also the author's when the
change at the last review deleted a line with the same text: putting a deleted line back is the
author's change even though the line now equals the base. When the change at the last review cannot be read (the comparison failed or may be cut short), nothing is narrowed and the candidate file's patch is sent as it is. A renamed file is matched to its reviewed
patch through GitHub's `previous_filename`; if that does not resolve to exactly one file, the
whole current patch is sent, with no narrowing. When GitHub sent no patch for the file (binary,
too large), nothing can be told apart and compare's patch is sent as it is.

To turn it off, remove `synchronize` from the caller's types, or pass `review_on_push: false` to the
reusable workflow. Each push can spend up to `budget_usd`, and all automatic runs on the pull request
together up to `auto_budget_usd` ([costs.md](costs.md#the-ceiling-per-pull-request)): at the ceiling the
push posts one "Automatic reviews paused" notice and no review, and `/wachiman review` still works.

## Re-review: what a second `/wachiman review` covers

| The operator comments… | …and the engine does |
| --- | --- |
| `/wachiman review`, the last review was complete, the head moved ahead of it | Reviews only the files that changed since the commit of that review. The first line says "changes since `…`". |
| `/wachiman review`, the last review was partial, the head moved ahead of it | Reviews the files that changed since the commit of that review, plus the files it did not reach, each with its whole diff. The first line says "changes since `…`" and "the N files the previous review did not reach". |
| `/wachiman review`, the last review was partial, the head did not move | Reviews only the files it did not reach, not the whole pull request. |
| `/wachiman review`, no review that left a marker yet | Reviews the whole pull request. |
| `/wachiman review`, head unchanged since a complete review | Posts "Already reviewed at `…`. Push changes, or ask `/wachiman review <paths>`." No model call. |
| `/wachiman review`, the branch was rewritten since the last review (a rebase, a force-push) | Compares the pull request's lines as in [Reviews on push](#reviews-on-push): no model call if they are the same, only the files that differ otherwise, the whole pull request if that cannot be compared. |
| `/wachiman review`, but every changed file is excluded | Posts "Nothing to review at `…`", saying the files are lockfiles, build output, generated, or outside the requested paths. With [`review.lockfile_check`](configuration.md#the-lockfile-check-reviewlockfile_check) on and a lockfile finding, it posts that finding as a review instead, with no model call. |

Every **unscoped** review moves the starting point for the next one. A complete review moves it
plainly; a partial review moves it too and records the files it did not reach, so the next plain
`/wachiman review` (or push) reviews the changes since plus those files, not the files the partial
review already read. A **scoped** review does not move it: after one, the next plain
`/wachiman review` starts from the last unscoped review and covers everything since
([incremental review](features/incremental-review.md)).

## Limit a review to some paths

`/wachiman review src/billing docs/pricing.md` reviews only those paths.

- A path is **an exact file name or a directory prefix**, as GitHub lists the changed files
  (`src/billing` or `src/billing/`). Globs (`src/**`), a leading `./` and a trailing slash on a
  file name match nothing.
- The path must name a file **changed by the pull request**. Anything else after `review` is
  ignored without an error, so "again" or "please" does no harm.
- A scoped review covers those files' full change in the pull request, not only what is new since
  the last review.

**Check what you typed.** If none of the words after `review` name a changed file, the engine
does not refuse: it runs an unscoped review instead. A mistyped path therefore starts a full
incremental review and spends budget on it. (If the head has not moved since a complete
review, you get "Already reviewed" and nothing is spent.) The ignored words are written to the
job log, not to the pull request.

A scoped review is also how you ask for the files a partial review left out: the partial review's
first line gives the command, with the files it did not reach.

## Reply to a finding

Each inline finding is a normal review thread. You can reply to it, and Wachiman answers, in two ways.

**Without a push: a thread-reply run.** The caller listens to `pull_request_review_comment`
(created) as well as `pull_request` and `issue_comment` ([thread replies](features/thread-replies.md)).
When an operator (any login in the `operator` list) replies in a thread, a short job starts:

- It starts only for an operator's reply, on a head in the same repository, never for a bot. A
  collaborator's or a stranger's reply starts nothing, and the Actions list shows the job skipped.
  (Their replies are still read inside runs you start.)
- It acts only when the head was **already reviewed**. If you reply seconds after a push, the
  push's review has not posted yet, reads the same replies and answers them; the thread run exits
  without a model call so you do not get two answers.
- It answers **every** Wachiman thread that waits for an answer, not only the one you replied in:
  threads whose latest comment is a reply by someone with `OWNER`, `MEMBER` or `COLLABORATOR`
  access, with fewer than two Wachiman replies.
- It makes one small model call (default cap $0.25, `threads_budget_usd`) that counts against the
  pull request's ceiling (`auto_budget_usd`, [costs.md](costs.md)). At the ceiling you get the one
  "Automatic reviews paused" notice and no answer.
- It has its own concurrency group and never cancels: a reply cannot cancel the review of a push.

Each answer is a reply in the thread: `👮 **Wachiman** · **Appears addressed in `src/a.ts:42`** at
`e4f5a6b`: …` or `👮 **Wachiman** · **Still applies** at `e4f5a6b`: …`. The cited `path:line` is
checked against the head, and a reply whose citation does not exist is not posted. The reply says
"read", never "tested". The second and last reply in a thread ends with what Wachiman waits for from
you; after it, Wachiman stays silent in that thread.

**During a review.** A `/wachiman review` or a push review that reaches the model also reads the open
threads and may answer them ("Looks addressed" or "Still open"), as before:

- **Which threads.** The pull request's first 100 review threads, with at most 30 comments each,
  that are unresolved and whose first comment is a Wachiman finding. Threads on files outside the
  run are handed to the first batch.
- **Which replies the model sees.** Only replies from people GitHub marks `OWNER`, `MEMBER` or
  `COLLABORATOR`. A stranger's reply on a public repository is dropped before the model reads
  anything. See [SECURITY.md](../SECURITY.md).
- **What it does with them.** The model decides, for each thread, whether the current code
  addresses the finding, and may post a short reply with the commit it checked. It can answer only
  threads the engine handed over.

**What it never does: resolve a thread.** You resolve threads yourself ([thread replies](features/thread-replies.md):
the model reports, it does not resolve). A resolved thread is not read again, which is also how you
stop it from coming back.

**Why the timeline can show empty reviews.** The review itself is one submission: its body and
every inline comment go in a single request. Each thread reply is a separate request, and GitHub
files every reply made through its API under a review of its own, with no body. On a pull request
with two replies you see the review and then two empty "reviewed" entries a couple of seconds
apart. They hold the replies, not findings; the engine does not create them on purpose, and
the same happens with replies from people and from other review bots (seen on
`niway-dev/kaipu-record#467`). [Issue #17](https://github.com/niway-dev/wachiman/issues/17)
tracks whether to batch replies.

Not implemented from [thread replies](features/thread-replies.md): the operator's `Verdict:` reply resolving a thread. The `Verdict:`
replies that [precision.md](precision.md) counts are read by that script only, not by the engine.

If your caller was written before [thread replies](features/thread-replies.md) were added it lacks the `pull_request_review_comment` trigger and a
reply starts nothing; see [upgrading.md](upgrading.md#answering-thread-replies-without-a-push-pull_request_review_comment).

## Ask a question

A comment from the operator that contains the keyword but does not continue with `review` is
answered as a question:

```text
/wachiman why does the retry loop ignore the budget?
```

- It makes **one model call** over the whole diff, with the pull request's title and body, the
  repository's instructions ([review-policy.md](review-policy.md)) and the **latest review** the
  engine wrote on the pull request: its findings, risk map, contracts and coverage, and its inline
  finding threads, open or resolved. Its budget is `answer_budget_usd` (default `$1`).
- The answer has sections, and each file and line it cites is **checked**: a reference to a path
  that is not in the head, or to a line past its end, is removed, and the comment says how many.
  The references that remain link to that line at the head commit.
- The model's answer is posted as one pull request comment, with a footer showing the model and
  cost. The engine adds no batching and no coverage check, so a very large diff is not guaranteed
  to be read in full.
- The **entire comment text** is the question, not only the line with the keyword.
- If the pull request has no review by the engine, the answer says so in its first section.
- It answers in the language of the question.
- A bare `/wachiman` or `/wachiman explain` has no question: it explains the change in five fixed
  sections (what it does, how it is built, what it connects to, open findings, what was not
  covered).

- **Only an operator asks by default.** With `WACHIMAN_ASKERS=write` a collaborator may ask
  too, but only a question, never `review`. GitHub must report that person as `admin`, `maintain` or
  `write` on the repository; the engine checks this on each question and does not trust the
  comment's `author_association`. A refused collaborator gets no comment, only a line in the job log.
- **Collaborators' questions share a ceiling.** Each answer to a collaborator records its cost in
  its footer. When the next one would take their total on the pull request past
  `WACHIMAN_ASK_CEILING_USD` (default `$3`), the engine posts one notice and answers nothing more
  until the ceiling is raised. The operator's questions are neither limited nor counted.
- **A question in a finding's thread is answered in that thread**, with the thread's earlier comments
  as context. A new comment on a diff line (not a reply) is routed too when it starts with the
  command word: the operator's is answered under itself, and a collaborator's only under
  `askers: write`. The reply goes in that comment's thread, with the file and line as its focus.

## What a review will not tell you

- It is not a substitute for CI or for a human. Findings can be wrong. How to measure how often
  is in [precision.md](precision.md); this documentation states no accuracy figure.
- "All files reviewed" means the model said it reviewed each file the engine selected. See
  [Coverage](#coverage-what-reviewed-means).
- Nothing here changes who may merge. Branch protection, required reviews and required checks
  stay yours to configure.
- Problems with the run itself (no review appeared, a red job) are in
  [troubleshooting.md](troubleshooting.md).
