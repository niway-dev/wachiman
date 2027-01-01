# Troubleshooting

Find the symptom, read the cause, apply the fix. Messages are quoted exactly as the engine and the
workflow print them, so you can search this page for the text you see in the Actions log or on the
pull request.

Wachiman is advisory. A failed, skipped or cancelled run blocks nothing: it posts comments, it
never approves, requests changes or gates a merge. The one cost of a failure is money already
spent on calls that finished before it.

## Start here: what actually happened

1. **Open the run.** On the repository's Actions tab, open the "Wachiman review" run for the event you
   expected: the pull request opening, or your comment. Every comment on a pull request starts a
   run of the caller workflow, so a long list of "skipped" runs is normal.
2. **Read the job status.** The reusable workflow has two jobs, `Wachiman review` (automatic, on
   `opened`, `ready_for_review` and, by default, `synchronize`, which waits out a short debounce) and `Wachiman on demand` (your comment). GitHub prefixes them
   with the caller job's id.

   | Status | Meaning |
   | --- | --- |
   | Skipped | The job's `if:` was false. Nothing ran. See [No run, or a skipped job](#no-run-or-a-skipped-job). |
   | Green, but the later steps are skipped | The branch matched `skip_branch_prefixes`, or a newer push arrived during the push wait: the log says "A newer push (…) arrived during the wait", and the queued run reviews the newest head. See the same section. |
   | Red | A step failed. Open it and match its last line against the sections below. |
   | Green, but nothing on the pull request | The engine decided there was nothing to do, or the comment was not a command. See [My command did nothing](#my-command-did-nothing). |
   | Cancelled | A newer run of the same kind replaced it before it started (GitHub keeps one pending run per pull request), a newer operator `review` comment replaced an on-demand review, or it hit the 30-minute limit. See [Cancelled and timed-out runs](#cancelled-and-timed-out-runs). |

3. **Find the engine version.** The step "Record the engine version" writes
   `Engine niway-dev/wachiman@<sha>, run from engine/ ...` into the job summary. That is the exact
   commit that ran. Quote it when you ask for help.
4. **Read the provider lines.** In the step "Review the pull request" (or "Review or answer"),
   each agent call prints one JSON line, for example `{"is_error":false,"terminal_reason":"success","turns":9,"cost_usd":0.12,"duration_ms":41000}`.
   The values here are illustrative. Add the `cost_usd` values to see what a run spent.
5. **Before you re-run, look at the pull request.** A red job does not always mean nothing was
   posted: see [The job is red but a review is there](#the-job-is-red-but-a-review-is-there).
   Re-running repeats the paid calls.

## No run, or a skipped job

| What you see | Cause | Fix |
| --- | --- | --- |
| No run at all when the pull request opened | The caller file is not in the pull request's merge result. A pull request opened before the workflow reached the default branch gets no review. | Comment `/wachiman review` on it (the comment path reads the file from the default branch), or open the pull request after the file has merged. |
| No run at all, pull request has a merge conflict | GitHub does not run `pull_request` workflows on a pull request that cannot be merged. This is GitHub's behaviour; this repository does not test it. | Resolve the conflict, then comment `/wachiman review`. |
| No run after a push, a reopen or a new commit | The caller's `pull_request` types do not include `synchronize` (a caller written before [review on every push](features/review-on-push.md) lists only `opened` and `ready_for_review`), or `review_on_push` is `false`, or the pull request is a draft, a fork's, Dependabot's or on a skipped branch prefix. A reusable workflow cannot add a trigger, so bumping the pinned release does not fix the first case. | Add `synchronize` to the `pull_request` types ([upgrading.md](upgrading.md#review-on-every-push-synchronize)), or comment `/wachiman review` to review what changed since the last reviewed commit. On an unchanged head that ends at `Already reviewed` (see below). |
| `Wachiman review` skipped on a `pull_request` event: the pull request is a draft | The job requires `draft == false`. | Mark it ready for review. That event starts the review. |
| `Wachiman review` skipped: the pull request is from a fork | The job requires the head repository to equal your repository. Forks are skipped on purpose. See [Fork pull requests](#fork-pull-requests). | See that section. |
| `Wachiman review` skipped: the actor is `dependabot[bot]` | Dependabot pull requests are skipped so they cost nothing. | Comment `/wachiman review` if you want one reviewed. The comment path has no Dependabot check. |
| `Wachiman review` is green, the later steps are skipped, and the log says `Branch <name> matches skipped prefix <prefix>; not reviewing.` | The head branch starts with one of `skip_branch_prefixes` (default `release-please--`). The prefix list applies to the automatic job only. | Change `skip_branch_prefixes`, or comment `/wachiman review`. |
| `Wachiman review` is green, the later steps are skipped, and the log says `A newer push (<sha>) arrived during the wait` | A push landed while this run waited `push_debounce_seconds`. The run stopped before any model call, so it spent nothing. | Nothing: the run queued for the newer push reviews the newest head. |
| `Wachiman on demand` skipped on a comment | One of the gate conditions failed: the comment is on an issue and not a pull request, the author is not one of the logins in `operator`, or the body contains none of the mention, `/wachi` or `@claude`. | See [My command did nothing](#my-command-did-nothing). |
| Your first `/wachiman review` does nothing in the pull request that installed the workflow | GitHub runs `issue_comment` workflows from the default branch, which has no caller file yet. | Merge first. Only the automatic review runs in the installing pull request. |

## My command did nothing

A comment goes through two checks. The workflow gate decides whether the job starts. The engine's
parser then decides what the comment means. A comment can pass the first and fail the second, which
leaves a green job with nothing posted.

**1. Who may command.** Only the GitHub logins set as `operator` in your caller file: one login,
or a comma-separated list with no spaces (`alice,bob`). Each login is compared exactly and without
regard to case; a substring or a different login is not an operator. A maintainer, an organisation
owner or another collaborator not listed there is not an operator, so their comment skips the job
without a message. If the job starts and the author is not in the list, the engine prints
`Comment by <author>, not the operator <operator>; nothing to do.` and exits 0.

**2. The workflow gate.** The job starts when the comment body contains your `mention` (default
`/wachiman`), `/wachi` or `@claude`, anywhere in the text.

- `/wachi` is the short command of releases before the [command words](features/review-on-push.md#decisions) decision. It is still accepted, so a habit or an
  old comment keeps working, but nothing documents it any more.
- `/wachiman`, `/wachi` and `@claude` start a job whatever `mention` is, and the
  parser reads all three. With a custom `mention` such as `/reviewbot`, both it and `/wachiman`
  work.

**3. The parser.** Once the job runs, the engine finds the first occurrence of the command in the
comment and reads the rest of that line. Each result below comes from running the engine's parser on that exact text (default mention):

| Comment | Result |
| --- | --- |
| `/wachiman review` | Review |
| `/wachiman review src/ docs/` | Review of those two paths |
| `/wachiman Review src/` | Review (the word `review` is not case-sensitive) |
| `/Wachi review`, `/WACHI review` | Ignored: the command is case-sensitive. The job still starts, so it is green and posts nothing |
| `see docs/wachi review` | Ignored: the command must start a word, so a `/` or `.` or `@` before it disqualifies it |
| `/wachiman: review`, `/wachiman, review`, `/wachiman please review` | **A question, not a review.** The first word after the command must be exactly `review` |
| `/wachiman review` on one line, `src/a.ts` on the next | Review of everything, with no path: paths count only on the same line |
| `/wachiman` alone, or `/wachiman what changed?` | A question |

A question is answered as a pull request comment by one agent call that costs up to
`answer_budget_usd` (default 1 USD). If you wanted a review and got an answer, look at the first
word after the command.

**4. Paths.** `/wachiman review <path>…` takes file names or directory prefixes of the pull request's
changed files. Globs are not expanded. A word that matches no changed file is ignored, and the log
says `Not paths in this pull request, ignored: <words>`. If every word is ignored, the review runs
without a scope. A mistyped path therefore does not fail: it can start a full review or, on an
unchanged head, produce the `Already reviewed` comment below. Read that log line when a scoped
review covers more than you expected.

**5. "Already reviewed".** When the head commit is the one the last complete review covered, and
the request has no matching path, the engine posts a review whose body reads:

> Already reviewed at `abc1234`. Push changes, or ask `/wachiman review <paths>`.

This is a normal result, and the job is green. Push a change, or name paths to review them again.
A scoped review always covers the named files in full, so it can cost as much as a first review of
them.

**6. "Nothing to review".** The body reads:

> Nothing to review at `abc1234`: the N changed file(s) are all lockfiles, build output or generated, or outside the requested paths.

The built-in exclude list (lockfiles, build output, generated files) removed every file, the base
commit's `.gitattributes` marks them `linguist-generated` or `linguist-vendored` (with
[`review.linguist_exclude`](configuration.md#generated-and-vendored-files-reviewlinguist_exclude) on), or your
paths matched only excluded files. `WACHIMAN_EXCLUDE` adds patterns where it can be set. See [configuration.md](configuration.md).
A lockfile is excluded from the model's review on purpose. Since v2.0.0 a changed `bun.lock` or
`package-lock.json` is still checked for undeclared packages and install-script allowances (no model call), unless the
base commit's `.wachiman.yml` sets [`review.lockfile_check`](configuration.md#the-lockfile-check-reviewlockfile_check) to `false`.

**7. A reply in a review thread got no answer.** Check, in this order: (a) your caller lists
`pull_request_review_comment: { types: [created] }` (a caller written before [thread replies](features/thread-replies.md) does not, and
bumping the pin does not add it, see [upgrading.md](upgrading.md)); (b) you are one of the `operator` logins: a
reply by anyone else starts a skipped job; (c) the head was reviewed: if you replied within seconds
of a push, the push's review answers instead, and if that review has not posted, the `Agent thread
replies` log says `Unreviewed push`; (d) the pull request is under `auto_budget_usd`: at the ceiling
there is one "Automatic reviews paused" notice and no answer; (e) the thread has fewer than two
Wachiman replies, since after two Wachiman stays silent there. A scoped `/wachiman review <file>` also
answers open threads. Only replies from `OWNER`, `MEMBER` and `COLLABORATOR` are passed to the
agent. See [reviews.md](reviews.md#reply-to-a-finding).

**7a. "Not reviewed: this review would cost more than the run can spend."** The engine estimated the
cost of reviewing the whole pull request (batches times a per-batch figure, no model call) and it is
above the room the run has (the smallest of `budget_usd`, what is left of `auto_budget_usd` and the
ledger's grant, less the verifier and memory reserves), so nothing was sent and nothing was spent.
The comment gives the estimate, the room and the head. The operator comments the command it offers,
`/wachiman review --budget N --head <sha>`, to approve a budget for that head only (it is offered
when `N` is at or below `approve_max_usd`, default $20; otherwise raise `approve_max_usd` in your
caller). If the ceiling was the limit, a plain `/wachiman review` is offered; if the ledger's grant
was, `/wachiman review --force`. A push cancels an approval. Or comment `/wachiman review <path>`
for part of it. A refused approval (stale head, `N` out of range, one flag without the other)
gets one reply and no model call. See [costs.md](costs.md#the-room-gate) and the
[room gate decisions](features/room-gate.md#decisions).

**7b. "Automatic reviews paused: $X of $Y spent on this pull request."** The pull request's automatic
runs (first review, push reviews, thread replies) reached `auto_budget_usd`. Comment `/wachiman review`
to review now (it is not limited), or raise `auto_budget_usd` in your caller. See
[costs.md](costs.md#the-ceiling-per-pull-request).

## Fork pull requests

- **Automatic review:** the `Wachiman review` job is skipped.
- **On-demand:** the job runs a check before it reads anything from the head. It fails, red, with:

  ```text
  Pull request #<n> comes from <owner/repo>, not <your owner/repo>; not running.
  ```

  The failing step is "Refuse a fork pull request".

This is intended. A fork pull request carries code you have not vetted, and the job holds your API
key. Do not switch the caller to `pull_request_target` to get around it: [SECURITY.md](../SECURITY.md)
says it must not be used. If you want a review of a contributor's change, a maintainer can read it
and push it to a branch of your repository. Wachiman is not built to review code from people you do
not trust.

## Operator is not set

Both jobs start with a check and fail, red, with this annotation:

```text
operator is not set: The workflow input 'operator' must be one GitHub login or a comma-separated list of logins with no spaces (for example alice or alice,bob), not empty or a template placeholder ('<value>'). Set it to your GitHub login in the caller workflow. ...
```

`operator` is an input under `with:` in the caller file. It is not the secret. Set it to one GitHub
login, or comma-separated GitHub logins with no spaces, for the people who may start reviews by
comment. Each login may contain letters, digits, `_` or `-` (Enterprise Managed User logins with
`_` are allowed).

The check refuses an empty value, any whitespace (including spaces around commas), an empty entry
between commas, `your-github-login`, and any login that begins with `edit` (compared without regard
to case). That is a safety rule, because the template's `EDIT-THIS-github-login` is a name anyone
could register. It also rejects a real login that starts with `edit`, such as `edith`, and no
setting overrides it.

The engine repeats the check with its own messages, which you see when you run the CLI directly:
`The operator login is empty. ...`, `The operator login must not contain whitespace...`,
`The operator login has an empty entry...`, `The operator login "<value>" is not a GitHub login...`
and `The operator login is still the template placeholder "<value>". ...`.

## Secrets and credentials

### `Neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set`

The line reads `wachiman: Neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set: ...`, the
step fails with exit 1, and no paid call was made. The caller passed no credential, or passed
empty values. Check each of these:

- The secret exists and is spelled exactly `ANTHROPIC_API_KEY` (a Console key) or
  `CLAUDE_CODE_OAUTH_TOKEN` (a token from `claude setup-token`, to review on a Claude
  subscription: [install.md](install.md#review-on-a-claude-subscription)). The reusable workflow
  accepts no other secret name.
- The caller file passes it: `secrets: ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}` or
  `secrets: CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`. If you pass both and
  the token is not empty, the token is used and the key is not; a missing secret reaches the engine
  as an empty value, which counts as absent.
- It is a repository secret (or an organisation secret shared with this repository), not an
  environment secret. The caller's job declares no environment, so an environment secret is not
  visible to it. A copy-install setup lost a run to this mistake ([setup-copy.md](setup-copy.md)).
- A fork pull request or a Dependabot pull request would not receive your secrets either, but both
  are skipped before this point.

### The key is set, but no review comes back

The engine checks only that the key is not empty. It does not check that the key is valid, has
credit, or is within its spend limit. A key that Anthropic rejects shows up as calls with no
result: `A batch call failed: ...` lines, or JSON lines with `"is_error":true`, and finally
`wachiman: The agent did not return a review for any batch.` What Claude Code prints for a rejected key was not captured, so the first diagnostic is outside
Wachiman: open the Anthropic Console
and check that the key is active and that the workspace has credit and no exhausted limit.

### The subscription token is rejected, or the plan's limit is reached

On a run that passes `CLAUDE_CODE_OAUTH_TOKEN`, a refused call posts a notice worded for the
subscription, never one that tells you to check `ANTHROPIC_API_KEY`. Each notice names who acts and
what to do in a "What to do" table:

- "the Claude subscription token was rejected": the token expired (they last one year),
  was revoked, or was copied wrong. Make a new one with `claude setup-token` while signed in to the
  account whose plan should pay, save it with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo OWNER/REPO`,
  and re-run.
- "the Claude subscription refused the call (usage limit or plan access)": the plan's
  usage limit is spent, or the plan no longer allows Claude Code. Wait for the limit to reset and
  re-run. The review never switches to an API key by itself, even if one is also set in the
  repository. The exact text Claude Code prints for a usage limit has not been captured in a real
  run; the notice quotes it, and an unrecognised message is `other` and fails the job.

### `evidence: ripgrep not found, using git grep (slower)`

The call-site evidence searches with ripgrep when it finds a usable one, and with `git grep` when it
does not. The line means no `rg` of version 15 or newer was found, so the review ran on `git grep`:
the result is the same, but a large pull request can spend minutes searching instead of seconds.

- On your machine, run `wachiman setup`: it installs ripgrep 15.2.0 into `~/.wachiman/bin` and says so.
  `wachiman doctor` shows the `ripgrep` row.
- In CI, the reusable workflows install it in the "Install ripgrep" step. If that step warned that the
  download failed (no network to GitHub releases), the review falls back to `git grep`; a copy-mode
  workflow that predates the step needs an update. Reusable-workflow callers update the pin
  (`wachiman upgrade --repo-only`); copy-mode users re-copy `src/` into `scripts/wachiman/` and update the
  workflow from `templates/caller-workflow.yml` ([setup-copy.md](setup-copy.md)).
- To use your own build, set `WACHIMAN_RIPGREP` to its absolute path; it must be ripgrep 15 or newer.
- `ripgrep was NOT installed: SHA-256 mismatch ...` means the downloaded archive is not the pinned
  release. Nothing was installed. Re-run once; if it persists, do not work around it, open an issue
  with both hashes.
- `evidence: <reason>; using git grep (slower)` (for example `ripgrep exited with status 2: ...`) means
  `rg` ran and failed. `evidence: ripgrep ran out of its 60 s time box after N ms; using git grep (slower)`
  means the one search took longer than 60 seconds. In both cases each batch of that review then searched
  with `git grep`, in its own 20-second box.

### The provider binary

`wachiman: The Claude Code binary "claude" did not run (--version): ...` means the `claude`
program is not on `PATH` or does not start. In the reusable workflow the "Install Claude Code" step
runs first and fails first, so you meet this mainly when you run the CLI yourself. The check runs
before any call is paid for.

### Installing Claude Code

The "Install Claude Code" step runs `src/install-claude-code.sh`. Its messages:

| Message | Cause | Fix |
| --- | --- | --- |
| `CLAUDE_CODE_VERSION must be an exact version such as 2.1.304 (got '<value>').` | `claude_code_version` is not `x.y.z`. `latest`, a range and a leading `v` are refused. | Set an exact version, or remove the input to use the default. |
| `CLAUDE_CODE_SHA256 must be 64 lowercase hex characters.` | `claude_code_sha256` is uppercase, short or has extra characters. | Paste the 64 lowercase hex characters, or leave it empty. |
| `Unsupported operating system: <os>` or `Unsupported architecture: <arch>` | The runner is not Linux or macOS on x64 or arm64. | Use a Linux runner, x64 or arm64: the default `ubuntu-latest`, or a label you pass in `runs_on`. |
| `jq is required to read the manifest.` | No `jq`, and no `claude_code_sha256` was given. | Install `jq`, or pass `claude_code_sha256`. |
| `No SHA-256 for platform <platform> in the manifest of <version>.` | The publisher's manifest has no entry for this version and platform. | Pick a version that publishes your platform. |
| `curl: (<code>) The requested URL returned error: 404` (from `curl -fsSL --retry 3`) | The version does not exist at the download site. The code is curl's and varies by curl version. | Check the version number. |
| `SHA-256 mismatch for Claude Code <version> (<platform>).`, followed by `expected:` and `actual:` lines | The downloaded binary does not match the expected hash. | See below. |

On a hash mismatch the install stops before the binary becomes executable, and that is the point.
If you set `claude_code_sha256`, check that it belongs to the same version and the same platform
(`linux-x64` on `ubuntu-latest`, `linux-arm64` on an arm64 runner). If you did not set it, re-run once. If it still fails, do not work
around it: open an issue with the version and both hashes. A persistent mismatch can mean a corrupt
download or something worse, and this page cannot tell which. See
[providers/claude-code.md](providers/claude-code.md).

## Budget, partial coverage and cost

### The review says "Partial review"

The first line of the review reads, after the brand:

> Partial review. Reviewed X of Y files. Not reviewed: Z (n1 files — reason1; n2 files — reason2).
> They are listed under "Files not reviewed". Ask `/wachiman review <paths>` for the rest.

The files are in the collapsed "Files not reviewed" block, grouped by reason.

Open the collapsed "Coverage by batch" table. Each row's status tells you why:

| Status | Meaning |
| --- | --- |
| `reviewed` | The agent accounted for every file in the batch on the first call. |
| `reviewed after a retry` | The first call left files unaccounted for, or returned nothing, and the single retry covered them. |
| `N file(s) left after a retry` | The retry also left files out (a retry that again hit `max_turns` shows here). This is also what a batch whose calls failed shows, when budget remained for the retry. |
| `N file(s) left: budget spent` | Files were left out and no retry was attempted: either the call was cut on the run's own remaining room (a retry would meet the same limit), or less than 0.05 USD remained for a retry. |
| `N file(s) left: the call timed out` | The call was killed at `call_timeout_s` and is not retried. Raise `call_timeout_s` (keep it under the 30 minute job limit) or lower `batch_lines`. |
| `not run: budget spent` | The review's total budget was gone before this batch started. |
| `not run: provider rejected the call` / `N file(s) left: the provider rejected the call` | An earlier call was refused for a reason on the reviewer's side (no credit, a rejected key, a rate limit that outlasted its one retry), so the rest was not tried. The log of that call has a readable line (`❌ batch 1/1: the Anthropic API refused the call: the account has no credit…`) next to a JSON line with `error_class` and `error`. Batches that were already running when the call was refused finish; none starts after it. Fix the account, then re-run. |

If **no** batch produced a review because the provider refused the calls, the job posts one notice ("⛔ Not reviewed: the Anthropic account has no credit", "...the API key was rejected" or "...the Anthropic API kept rate-limiting the reviewer"; on a subscription token, the notices of the section above) and the check passes. A "What to do" table says who acts, the fix, what this run spent and what the provider said, quoted. When an automatic run's refusal spent nothing, its review carries a hidden marker. If that review is still the latest review of the bot when the next refusal comes, the next refusal edits it in place instead of adding an identical one. The footer's "over N automatic runs" counts review bodies, so after repeated edits it stops growing (one body stands for all the refusals it replaced); the dollars are unaffected. After any other review, a refusal that spent money, or a refusal on a run someone started by comment, it is a new review. Set `on_provider_unavailable: fail` to make the job fail instead. A failed check blocks a merge only when the repository's branch rules require `Wachiman review`; otherwise it is only a red mark. The classification matches the CLI's error text against a short list of phrases (`src/providers/errors.ts`). Only the no-credit message (`Credit balance is too low`) is confirmed against a live run; the others are from memory of Anthropic's messages; an error it does not recognise is `other` and always fails the job, with the text in the error message.

The source also defines the labels `ran out of its budget`, `hit the turn limit`, `timed out`,
`the call failed` and `returned no review`, but the retry logic replaces them with one of the statuses above whenever a batch has a
file left over. This is read from the code, not observed in a run. The failure itself is in the
log: `A batch call failed: ...`, or a JSON line with `"is_error":true`.

A file in the "Not reviewed" list can carry a reason in parentheses: `binary` or
`no_diff_and_unreadable` (the file had no diff and the agent could not read it), or
`not reached: the pull request's budget was spent`, `not reached: the call ran out of its budget` or
`not reached: the provider rejected the call`. A "not reached" file was never read by a model. A
file with no reason is one the agent did not account for after the retry: it was sent to a model and
came back not reviewed.

To cover the rest, comment `/wachiman review <path> <path>` with the listed files. To avoid it next
time, raise the budgets or lower the batch size: see [costs.md](costs.md) and
[configuration.md](configuration.md). Coverage is what the agent reports per file. It is not a
measurement of which lines it read.

A scoped review does not move the incremental marker. A partial, unscoped review does record the
files it did not review, so the next push (or plain `/wachiman review`) reviews what changed since
plus those files, and does not pay again for the files already read. A file that was sent to the agent
and came back not reviewed gets one more try; if it comes back not reviewed again, the review lists it
as "Not reviewed after two tries" and the next push no longer carries it. Ask for it by path.
If more than about 110 files are left unread, the list does not fit in the marker: the review logs a
warning, writes no list, and the next plain run starts again from the last earlier review that left a marker, so the files it did not reach are not resumed.

### "The agent ran out of its budget"

The comment reads:

> The agent ran out of its budget ($1.5 a batch, $10 the run) before finishing any batch: nothing here was reviewed reliably. Review part of it: `/wachiman review <path> [path…]`.

The numbers are your settings. The job is green and exit 0, and the comment is the only output.
On the local path, the same comment appears when `budget_usd` is below a batch's start floor (60% of the
model's mean batch figure, never below 0.05 USD): no batch starts, at no cost. The GitHub path checks the
estimate against the budget before it starts, so it does not reach this comment.
Review part of the pull request with a path, or raise `batch_budget_usd` and `budget_usd`.

### `The agent did not return a review for any batch.`

The line reads `wachiman: The agent did not return a review for any batch.`, exit 1, and nothing
is posted. Causes, in the order to check:

- Every batch call failed. The `A batch call failed: <first 300 characters of the error>` lines above it say why.
- Every call ended in an error result with no review. The JSON lines show `"is_error":true`.

### The cost was higher than the budget

Check these before you assume a bug:

- The cap is per call, and Claude Code enforces it on the client side. A call can overshoot it
  ([providers/claude-code.md](providers/claude-code.md)).
- A call that died without a result is counted at its cap, because what it spent is unknown. The
  footer total can therefore be higher or lower than the real bill.
- `budget_usd` limits one invocation. An automatic review and a `/wachiman review` use separate
  concurrency groups, so they can run at once on the same pull request and each spends its own
  budget. Each question and rerun starts a new invocation. Batch retries consume the existing
  invocation's budget.
- A cancelled or timed-out run keeps what its finished calls cost.

The Anthropic Console shows what you were billed. The number in the review footer, `<sub>… · $0.00</sub>`,
is the engine's own sum of what the provider reported. On a Claude subscription (`CLAUDE_CODE_OAUTH_TOKEN`)
nothing is billed per call: the footer then says "Claude subscription: API-equivalent estimate, not a
bill", and the amount is what the calls would cost at API prices ([costs.md](costs.md#when-the-review-runs-on-a-claude-subscription)).

### `The agent did not answer (<reason>).`

A question failed. The reason is `budget` when the answer cap ended the call, `turns` when it reached `max_turns`, `timeout` when `call_timeout_s` killed it, or `error`. Nothing is
posted and the job is red. Narrow the question, or raise `answer_budget_usd`.

### "Daily run limit reached"

**New in v2.0.0.** The pull request got one comment that starts `Daily run limit reached` and no review. The repository has
already reached `max_daily_runs` automatic runs today (UTC), 20 by default, so this one stopped before the push wait,
tool installs, and any model call. Runs that ended as `skipped`, `cancelled`, or `stale` do not count toward the limit.

- To review this pull request now, the operator comments `/wachiman review`: a comment is never limited.
- Automatic reviews resume at 00:00 UTC. To change the number, set the `max_daily_runs` input (`0` is unlimited).
- A log line `Could not count today's runs` means the limit did not apply and the review ran. The cause is a GitHub API error or an unreadable
  answer. See [costs.md](costs.md#the-daily-run-limit).
- A run that fails at startup, with GitHub reporting that the nested job is requesting `actions: read` but is only allowed
  `actions: none`, means the caller does not grant it. Add `actions: read` to the `permissions:` of the job that calls
  `review.yml`: a called workflow cannot raise the caller's permissions.

## The spend ledger

These apply only when `ledger_url` is set ([costs.md](costs.md#the-spend-limit)). If you run the
ledger yourself, [ledger-api.md](ledger-api.md) says which answer the engine reads as a refusal, as an
outage and as "not a ledger".

### `Spend limit reached`

The comment names the period (daily, weekly, or this repository's own `daily_budget_usd` or
`weekly_budget_usd`), how much was spent against which limit, and when it resets. No model call was
made. The job is red with exit code 3 unless `limit_mode` is `notice`. The limit
belongs to the ledger account; it is not the balance of your model provider. On the ledger Niway
hosts, an owner or admin raises it in [Settings](https://app.wachiman.dev/settings), and
`/wachiman review` then runs the review. Otherwise wait for the reset or, as the operator, comment
`/wachiman review --force`. The notice is posted
once per pull request and period, so a later push is refused without another comment.

### `This repository is not linked to a ledger account`

The ledger does not know this repository. Nothing was reviewed. Link the repository in the ledger,
remove `ledger_url`, or set `limit_bypass: true`. `ledger_unavailable` does not change this: it is a
configuration error, not an outage. Exit code 3.

### `The ledger did not accept this job's identity token`

The ledger rejected the GitHub OIDC token. Check that `ledger_url` is the ledger's address and that
the ledger trusts this repository. Exit code 3, before any model call.

### `ledger_url is set, but this job cannot request an OIDC token`

The job holds no `id-token: write`. Call `.github/workflows/wachiman-platform.yml` instead of
`review.yml`, and grant `id-token: write` in the caller's job ([install.md](install.md#optional-enroll-in-a-spend-ledger)).
`review.yml` never holds that permission, so with `ledger_url` set it stops with this message, unless
`limit_bypass` is set (a bypassed run asks the ledger for nothing).
If the caller did grant it but GitHub still refuses the token (`GitHub did not issue an OIDC token for the
ledger (HTTP 403)`), check the caller's `permissions:` and that the job runs from this repository,
not from a fork. Exit code 3.

### `ledger_url` does not look like the spend ledger

The address answered, but not the way the ledger does: the job summary shows the HTTP status (a 404 or
405 usually means a wrong path or host, a 301 or 302 a redirect that is not followed, a 200 an HTML page
or other JSON). Nothing was reviewed, and `ledger_unavailable` does not apply: only a network error, a
timeout, a 5xx, a 429 or a 401, 402 or 403 without a JSON `reason` counts as the ledger being unreachable. Fix `ledger_url`, which must be the
ledger's address and start with `https://`. Exit code 3. If the audience is wrong instead, the
ledger answers `unauthorized`: `ledger_url` without trailing slashes must equal the service's
`LEDGER_AUDIENCE` exactly.

### `WACHIMAN_LEDGER_URL must start with https://`

A usage error (exit code 2): the job's OIDC token is sent to that address, so a cleartext URL is
refused. Use an `https://` address (`http://localhost` and `http://127.0.0.1` are accepted for tests).

### The ledger could not be reached

That means a network error, a timeout, a 5xx, a 429, or a 401, 402 or 403 whose body is not JSON with a string `reason`. The last one reads "answered HTTP 403 with a page that did not come from the ledger": a firewall or bot challenge in front of the ledger, so allow the runner's traffic to the ledger address. With `ledger_unavailable: run` (the default) the review still happens. Its footer says
`Not counted against the spend limit`, and the job summary under **Wachiman spend limit** says whether
the run was recorded afterwards. With `stop`, the run ends with exit code 3 before any model call and
posts nothing; re-run it when the ledger is back. If only the settle failed, the review is posted
without a receipt and the summary says the settlement was not delivered.

### A job nobody expected to be red

Exit code 3 means the ledger stopped the run, not that the engine failed. Check the comment on the
pull request and the **Wachiman spend limit** section of the job summary.

## Output refused: a credential-shaped string

```text
wachiman: The output contains something shaped like a provider credential; not posting it.
```

Before it posts anything, the engine checks the review, every inline comment, every thread reply and
every answer for your exact API key, your exact subscription token when the run uses one, and for a string shaped like an Anthropic key (`sk-ant-`
followed by a long run of key characters). One match stops the whole post: no review and no
replies from that run. Exit 1.

The usual cause is a diff that contains a key-looking string, such as a test fixture or a document,
which the agent quoted. Check the pull request first. If the string is a real key, treat it as
leaked and revoke it. If it is a harmless fixture, ask for a review of the other files with
`/wachiman review <paths>`.

There is no setting to turn this check off, and you should not want one. It is not a secret scanner.
An encoded or split key passes it ([SECURITY.md](../SECURITY.md)).

## GitHub errors

Failed GitHub calls print `wachiman: gh <first three arguments> failed: <gh's error output>`.
For example:

```text
wachiman: gh pr view 5 failed: HTTP 401: Bad credentials (https://api.github.com/graphql)
```

| Status in the message | Typical cause | What to do |
| --- | --- | --- |
| 401, 403 | The token is missing or lacks a permission. The workflow token is capped by the `permissions:` block in your caller. | Keep the template's `permissions: { contents: read, pull-requests: write, issues: read }`. Narrowing it causes this. |
| 404 | The pull request, or a file at the base commit, does not exist. A missing optional instruction file is normal and is handled quietly. Any other read error aborts. | Check the pull request number and repository. |
| Rate limit, network, 5xx | GitHub or the network. Only one case is retried: see below. | Re-run the job later. |
| `Could not read the base commit of pull request #<n>.` | GitHub returned no base commit. | Re-run. |

### The transient 422 and the retry

GitHub sometimes answers the review POST with a 422 whose text is "An internal error occurred, please
try again". Only this error is retried: after 1 second and again after 3 seconds. The log shows:

```text
GitHub answered with a transient error; retrying in 1 s. <error>
```

Before each retry the engine checks whether the review landed anyway, by looking for the attempt
id it wrote into the body. If it did:

```text
The review was posted despite the error; not posting it again.
```

If all retries fail, the job is red. Check the pull request for a review before you re-run. Other
GitHub calls (listing files, reading threads, posting a reply or an answer) are not retried.

### Inline comments moved into the body

```text
GitHub refused the inline comments; posting them in the body. <error>
```

This is a warning, not a failure. GitHub rejected the review because one comment pointed at a line
it could not anchor (a validation 422). The engine posts the same review once more with the findings
in the body instead of on their lines. The job is green.

### Other warnings

- `.github/claude-review.md is deprecated; rename it to .github/wachiman.md.` The old focus file is
  read only when the new one is missing.
- `<path> at the base commit is over 64 KB: cut.` An instruction file is longer than 64 KiB, and
  the review sees only the first part, with a notice. See [review-policy.md](review-policy.md).
- `CLAUDE_REVIEW_X was removed in v2.0.0 and is ignored: use the WACHIMAN_ name.` (also for `WACHIMAN_SIZE_GATE_USD` and `WACHIMAN_REASONING_EFFORT`). The setting has no effect; rename the variable. A caller that passes the `size_gate_usd` input to `@v2` fails with "invalid input": delete the line. See [upgrading.md](upgrading.md#upgrading-from-v1-to-v2).
  See [upgrading.md](upgrading.md).

## The job is red but a review is there

Exit code 1 means an engine error. It does not prove that nothing was posted. The engine posts the
review first and the thread replies after it, one request each. If a reply fails, the job goes red
after the review is already on the pull request. A POST that failed in an ambiguous way after its
retries may also have landed.

Look at the pull request before you re-run. If the review is there and complete, a re-run on the
same head commit ends at `Already reviewed` and spends nothing on the agent. To get the missing
thread replies, comment `/wachiman review <file>` with the thread's file.

## Exit codes

The canonical table is in [cli.md](cli.md). What each code means when you read a failed job:

| Code | When | Note |
| --- | --- | --- |
| 0 | A review or an answer was posted, or there was nothing to do: not a command, not the operator, `Already reviewed`, `Nothing to review`, an all-budget `ran out of its budget` comment. | Green does not mean a review exists. |
| 1 | An engine error: missing key or binary, a failed `gh` call, `The agent did not return a review for any batch.`, the credential-shaped output refusal, a failed answer. | Not always "nothing posted": see above. |
| 2 | A usage error: unknown command, bad pull request number, a missing `GH_TOKEN`, `GITHUB_REPOSITORY` or `REQUEST`, an invalid numeric setting such as `WACHIMAN_BUDGET_USD must be a positive number, got "0".`, or an unknown provider. | One line on stderr, then `Run 'wachiman <command> --help'.` |
| 3 | The spend ledger stopped the run before any model call: a limit with `limit_mode: fail`, a repository the ledger does not know, a rejected identity token, a job without `id-token: write` while `ledger_url` is set, or an unreachable ledger with `ledger_unavailable: stop`. | See [The spend ledger](#the-spend-ledger). A limit with `limit_mode: notice` exits 0. |

One setting breaks that pattern: a malformed `WACHIMAN_PRICE_PER_MTOK` (the Codex price override)
exits 1, not 2. That setting is available only in the CLI.

## Codex and the reusable workflow

The reusable workflow installs Claude Code or OpenCode (`provider: opencode`) and does not install Codex or pass `OPENAI_API_KEY`. The
`provider` input accepts any string and does not stop you from writing `codex`, but the run cannot
work: the workflow never installs Codex and never passes `OPENAI_API_KEY`. If you set
`provider: codex` and leave the default `model`, you get this first:

```text
wachiman: No price is known for model "claude-sonnet-5-5". Set WACHIMAN_PRICE_PER_MTOK="input,cached_input,output" (USD per million tokens).
```

That message is correct but misleading here. Setting a price does not fix it. The Codex adapter is
available from the command line only; see [providers/codex.md](providers/codex.md). Remove the
`provider` input from your caller.

## Cancelled and timed-out runs

- Each job has a 30-minute limit. Up to four batches run at once, and the review is posted only
  after the last one, so a timeout or a cancellation during the batches posts nothing, and the
  calls that finished were paid. Cancellation before posting leaves no review; cancellation after
  posting may leave the review and some replies, because the thread replies are separate requests
  sent after it. Check the pull request before rerunning. A re-run starts again from the beginning. To shorten a run, review a part with
  `/wachiman review <paths>` or lower the batch size.
- A second `/wachiman review` on the same pull request cancels the first run that is still in progress
  (concurrency is per pull request and per job, with `cancel-in-progress`). The automatic review has
  its own group, so a comment during it does not cancel it, and both run. A push does not cancel a
  running automatic review either: GitHub keeps one pending run for the new commits.

## Asking for help

Open an issue on [niway-dev/wachiman](https://github.com/niway-dev/wachiman/issues) with the
engine commit from the job summary, the `uses:` line from your caller, the exact last line of the
failing step, and what you expected. Do not paste API keys, source code from a private repository
or whole logs. Redact first. Report a vulnerability privately, as [SECURITY.md](../SECURITY.md) says.
