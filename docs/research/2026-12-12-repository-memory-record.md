# Repository memory and thread follow-up: the 2026-10-30 design

This record keeps the first design for repository memory, thread follow-up and rebase-aware
incremental review, proposed on 2026-10-30 (refs [#43](https://github.com/niway-dev/wachiman/issues/43)).
What shipped took a different form: [repository memory](../features/repository-memory.md) (fixed
`.wachiman/memory/` folder, base commit only, a severity floor, one draft pull request),
[thread replies](../features/thread-replies.md) (two-reply cap, report but never resolve) and
[incremental review](../features/incremental-review.md). This page holds the design as written,
so that the reasons and the parts never built are not lost.

## Provenance

- Proposed 2026-10-30; nothing was implemented on `main` at the time. Its prerequisites,
  [#39](https://github.com/niway-dev/wachiman/issues/39) (forged incremental marker),
  [#40](https://github.com/niway-dev/wachiman/issues/40) (forged signature),
  [#41](https://github.com/niway-dev/wachiman/issues/41),
  [#42](https://github.com/niway-dev/wachiman/issues/42) (strict operator verdict) and
  [#10](https://github.com/niway-dev/wachiman/issues/10) (a pull request must not choose its own
  review rules), were fixed in a separate stack.
- It created three architecture records: repository review policy, learned memory, and thread
  follow-up authority. Their surviving decisions now live in the feature docs above.
- Related: [Pullfrog and CodeRabbit research](2026-10-30-pullfrog-and-coderabbit.md), the
  [review benchmark record](2026-12-12-review-benchmark-record.md) and the
  [usage dashboard design](2026-12-12-spend-report-record.md#designed-not-built-usage-and-spend-by-model-from-github-data).

## What shipped versus this design

| Design point | State on `main` |
| --- | --- |
| Policy read from the exact base commit, never the head's copy | Built, for `.wachiman/memory/` ([repository memory](../features/repository-memory.md), "Base commit only") |
| Policy folder `.github/wachi/`, location set by the workflow input `policy_dir` | Not built. The path is fixed at `.wachiman/memory/`; there is no policy folder and no `policy_dir` ([review policy](../review-policy.md)) |
| `wachi.yml` with `rules`, `learned`, `docs`, `exclude`, `severity_overrides` | Not built. There are no `severity_overrides` ([review policy](../review-policy.md)) |
| No rule or lesson lowers a severity | Built in another form: the engine's severity floor (only a Consider or Info finding without the security topic can be muted) |
| `/wachi learn` from two agreeing verdicts, one draft pull request | Built in another form: memory entries go through one shared draft pull request `chore(wachiman): memory`; there is no `/wachiman learn` command |
| Thread resolved on the operator's strict `Verdict:` | Not built. No code path resolves a thread ([thread replies](../features/thread-replies.md), "Never resolve"; the rejected `Verdict:` resolution is in the [thread replies record](2026-12-11-thread-replies-record.md)) |
| "Appears addressed" reply, never resolve | Built (`src/engine.ts`, thread run) |
| At most two Wachiman replies per thread, counted from the thread | Built |
| Thread follow-up runs even when no file changed | Built: a reply is answered without waiting for a push |
| Incremental marker records the base SHA (`sha=… base=…`) and re-reviews files where a changed base meets the pull request | Not built. The marker holds the head SHA only; a rebase with no content change costs nothing, but a rebase onto a changed base is not re-reviewed ([incremental review](../features/incremental-review.md), Gotchas) |
| Compare patches, not `git range-diff` | Built (content comparison of the rebase delta) |
| No GitHub suggestion blocks, enforced in rendering | Not built as an enforcement: no renderer strips a suggestion block |
| Doc/code disagreement check | Not built |
| Stacked pull request: policy read at the merge-base with the default branch | Not built: settings and memory are read from the pull request's own base |

## Designed, not built

### Summary as proposed

Wachi (the name then) learns what a repository cares about from files in that repository, never
from a server. A folder, `.github/wachi/` by default, holds a reference config, the rules a tech lead
writes on purpose, and the lessons Wachi proposes from the owner's verdicts. All of it is read from
the pull request's base commit, so a pull request cannot rewrite the rules it is reviewed under.

- **Rules** can add criteria but never lower a severity. A deliberate downgrade has one explicit,
  reasoned place in the config.
- **Lessons** arrive as one draft pull request, the way release-please proposes a release. The diff
  is readable Markdown, and the description links every source thread.
- **Threads:** Wachi follows up on its own threads. Resolving one stays the operator's call: the
  operator's verdict resolves it deterministically, and the model only says "this appears addressed".
- **Incremental review:** a rebase with no new commits and an unchanged base costs nothing. A rebase
  onto a changed base re-reviews only the files where the base's change meets the pull request.

### The decisions as proposed

- **Policy lives in `.github/wachi/` by default; the location is a workflow input, not a repository
  file.** Tracked, reviewable, owned by the consumer, no server. A repository file that named the
  folder could be pointed elsewhere by a pull request.
- **Every policy file, plus `CLAUDE.md` and `AGENTS.md`, is read from the exact base commit.** The
  head's copies are content under review. A pull request must not choose its own review rules (#10),
  and the trust model says policy changes arrive by pull request.
- **Authority order: engine constraints > intentional rules > learned lessons.** Lessons are examples
  with no authority. A lesson drawn from one verdict must not override the engine's severity tests or
  a tech lead's rule.
- **No rule or lesson lowers a severity.** Downgrades exist only as `severity_overrides` in
  `wachi.yml`, each with paths, a ceiling and a written reason. A downgrade attempted in prose gets a
  notice that points to the key. Why: a downgrade hidden in prose is invisible in review; one reasoned
  key is easy to audit. The future problem it guards against is silently muted findings.
- **Zero learned knowledge on install.** `CLAUDE.md` and `AGENTS.md` from base are the day-one rules:
  a fast start without a learning backlog, since those files already describe the repository.
- **`/wachi learn` opens or updates one draft pull request, `chore(wachi): learn from N verdicts`.** A
  lesson needs at least two agreeing operator verdicts, is scoped to paths, and is written as an
  example, never a prohibition. One verdict is one case, not a rule. A draft pull request makes
  poisoning visible and stops it from being silent.
- **A thread is resolved by the engine only on the operator's strict `Verdict:` (#42).** For a fix the
  model sees, it replies "appears addressed" with code links and leaves the resolve to the owner. A
  false "fixed" hides the warning the reviewer exists to keep. Measure first, automate later.
- **At most two Wachi replies per thread over its lifetime.** After that the thread carries a
  "waiting for the owner" note (which counts as one of the two) and Wachi stays silent. Stops a loop
  with the owner's reply agent; subjective disagreements need a human.
- **Thread follow-up has its own path** and runs even when no file changed since the last review.
  At the time the pipeline returned before it read threads when nothing changed (`src/engine.ts:872`
  then).
- **Incremental review is skipped only when the head has no new commits since the reviewed head and
  the base tree under the pull request's files is unchanged.** On a base change, only the pull
  request's files that intersect the base's changed files are re-reviewed. An identical patch on a
  changed base can behave differently; patch equivalence alone is not a review.
- **Inline comments state the failing condition, the consequence and the direction of the fix. No
  GitHub suggestion blocks, enforced in rendering.** A wrong one-click fix is worse than none, and hard
  fixes are where suggested code is most often wrong. Acceptance: no posted comment contains a
  ```` ```suggestion ```` block, even when the model writes one.
- **Doc/code disagreement uses normal severities.** It cites the doc sentence and the code line and
  does not decide which side is wrong. It stays off by default until the benchmark measures it. A
  fixed `consider` severity would contradict the two-axis label model; an unmeasured judgment must not
  be on for everyone.
- **The merge check is deferred.** It would supersede the trust model's non-goal "making the review
  blocking", and blocker precision was not measured yet.

### Open questions it left

1. Can `severity_overrides` cap findings on the `security` topic? Default: no. A security finding
   keeps its severity whatever the config says. (What shipped keeps the same rule: the severity
   floor never mutes the security topic.)
2. Lesson file granularity. Default: one file per area (`learned/<area>.md`) with entries that carry
   their source, so the learn pull request's diff groups by area.
3. `/wachi learn` on a schedule. Default: on demand only, until a few manual runs show the pull
   request is worth reading.

Out of scope then: a hosted memory service (see the rejection below), apply-ready suggestion blocks,
automatic resolution of model-judged fixes, a blocking check, and the benchmark itself (its own
project, linked from #43).

### Failures it had to protect against

- A pull request edits `.github/wachi/rules/*.md`, `CLAUDE.md` or `AGENTS.md` to tell the reviewer a
  class of finding is out of scope, and gets reviewed under that rule.
- A lesson such as "auth changes here are intentional" mutes security findings without touching a
  severity word.
- A reply from a non-operator, a quoted verdict, or a verdict inside a code block resolves a thread.
- Wachi and the owner's reply agent answer each other indefinitely.
- A rebase onto a base that changed a contract the pull request calls is skipped as "no change".
- A stacked pull request whose base is another unmerged pull request reads that branch's unreviewed
  policy as accepted policy.
- Model text forges the incremental marker or the Wachi signature (#39, #40).
- A missing or malformed policy file makes the engine fall back to the head's copy.
- `wachi.yml` references a path outside the repository, a symlink, or an enormous file.

### Acceptance criteria it set (none ran in this form)

- A pull request that edits `.github/wachi/rules/x.md` is reviewed with the base's version, and its
  review body says the change takes effect after merge.
- `CLAUDE.md` and `AGENTS.md` reach the prompt from the base commit; the prompt no longer tells the
  model to read the head's copy.
- A rule whose text lowers a severity is not applied, and the review body points to
  `severity_overrides`.
- A `severity_overrides` entry without `reason` fails config validation and names the entry.
- For a stacked pull request whose base is not the default branch, policy is read from the default
  branch's merge-base, and the review says so.
- `/wachi learn` with one verdict proposes no lesson. With two agreeing operator verdicts on the same
  area it opens or updates one draft pull request, and the description links both threads.
- The learn job's model has no write credentials. Only the engine writes files under the learned
  folder, and only there.
- An operator reply `Verdict: wrong` resolves the thread. The same text from another user, in a quote
  or in a code block does not.
- A thread with two Wachi replies gets no third; the "waiting for the owner" note counts as one.
- A force-push that only rebases onto an unchanged base posts no review and spends nothing.
- A rebase onto a base that changed a file the pull request calls re-reviews that file only.
- No posted comment contains a suggestion block, even when the model writes one.

### Folder layout and config

```
.github/wachi/            # default; the reusable workflow input `policy_dir` changes it
  wachi.yml               # reference config (below); never budgets or batch sizes
  rules/*.md              # intentional rules; frontmatter: paths (globs), title
  learned/*.md            # lessons proposed by /wachi learn; frontmatter: paths, sources
```

`wachi.yml` would be parsed with Bun's built-in `Bun.YAML`, so the no-runtime-dependency rule holds,
and validated against a strict schema in which unknown keys are errors:

```yaml
rules: [rules/*.md]                  # defaults shown
learned: [learned/*.md]
docs:                                # doc → code map for the doc/code disagreement check
  - doc: docs/adr/*.md
    code: [src/**]
exclude: [fixtures/**]               # shown in the review body with the file count it removed
severity_overrides:
  - paths: [scripts/**]
    topic: cleanup
    max: consider
    reason: "Throwaway scripts; cleanup findings are noise here."
```

Limits: at most 64 files, 64 KB per file and 256 KB in total. Paths are relative and stay inside the
repository. Symlinks are not followed. Anything over a limit is skipped with a notice, and the head's
copy is never used in its place.

### Which base

The base is the exact `base.sha` from the pull request event. If the pull request targets another
pull request's branch (a stack), that branch is not accepted policy yet: policy is read at the
merge-base with the default branch instead, and the review body says so.

### Learning flow

The input is the operator's strict verdicts (#42) on merged pull requests since the head of the last
merged learn pull request. The model groups agreeing verdicts by area and proposes lesson entries.
Each entry is an example ("in `src/ipc/**`, a missing null check on X was correct because Y; see
thread …"), never a rule of the form "do not report X". The engine checks paths and sizes, writes
`learned/*.md` and pushes the branch `wachi/learn`. It opens or updates the draft pull request the
same way release-please does. A closed learn pull request leaves its verdicts unconsumed, so the next
run proposes them again. That job runs with `contents: write` and `pull-requests: write`, and the
model call inside it has the same read-only tools as a review.

### Thread follow-up

On each run, before the file pipeline and independently of it:

1. Read the threads that carry the Wachi signature (#40), with full pagination.
2. For each open thread, take the operator's latest strict verdict. If there is one, resolve the
   thread deterministically, with no model call.
3. Otherwise, if the code at the thread's lines changed, ask the model in a capped batch. It may reply
   "appears addressed in `<file:line>`" or "still applies because …". It never resolves.
4. Count Wachi's replies per thread from the thread itself, not from a stored counter, which can drift
   after a cancelled run.

The automatic and on-demand jobs would share one concurrency group per pull request, so two runs
cannot both reply. (What shipped avoids a shared group with cancel-in-progress; see the
[thread replies record](2026-12-11-thread-replies-record.md).)

### Incremental review

The engine would record the base SHA as well as the head in the marker (`sha=… base=…`). On the next
run:

- **Same head and same base:** threads only.
- **New commits:** the existing path (`compareFiles`).
- **Head rewritten, no new commits:** compare the old and new patches file by file, using `git diff`
  of merge-base..head for both, not `git range-diff`, whose output Git calls unstable. If the patches
  match and the base did not change under the pull request's files, review nothing. If the base
  changed, re-review the files whose diff touches a file the base changed. The base contract case is
  caught at file granularity.
- **Old head unreachable:** fall back to a full review.

### Rejected: server-side memory

If memory ever had to live on a server, the safest form would have these properties:

- encrypted on the client with a key held in the consumer's Actions secrets, so the server stores
  ciphertext it cannot read;
- authenticated by GitHub OIDC, with no static keys;
- one Durable Object with SQLite per installation;
- rules text only, never code;
- a delete endpoint.

It is still a hosted service, with availability, breach and data-protection duties, and the trust
model lists that as a non-goal. The repository already gives the consumer storage, history, review
and access control.

## Evidence

- Pullfrog, source read at commit `096274d`: agent-posted reviews with server-side hunk validation
  (`mcp/review.ts`), thread resolution in incremental reviews (`modes.ts`: "False-positive
  resolutions erode trust faster than false negatives"), range-diff incremental review
  (`utils/rangeDiff.ts`). Suggestion blocks are supported (`mcp/review.ts:729`), but its prompt does
  not push them.
- CodeRabbit stores learnings on its side, and has a command that turns recent review feedback into a
  pull request against `.coderabbit.yaml`
  ([docs](https://docs.coderabbit.ai/configuration/path-instructions)).
- Git documents `range-diff` output as unstable
  ([docs](https://git-scm.com/docs/git-range-diff#_output_stability)).
- An adversarial critique by GPT-6.1 Sol shaped the authority order, the strict-verdict resolution,
  the separate thread path, the base-aware skip and the off-by-default doc/code check, and the
  prerequisite issues.
- Unverified: how long GitHub keeps a force-pushed-away head fetchable by SHA. The full-review
  fallback covers it.

## Status unclear (owner to confirm)

- Whether the doc/code disagreement check and the stacked-base policy rule are still wanted, or
  dropped with the move to `.wachiman/memory/`.
- Whether suggestion-block stripping should be enforced in rendering, as designed; today nothing
  strips one.
- Whether a rebase onto a changed base should be re-reviewed (the base SHA in the marker), as
  designed; today it is not.
