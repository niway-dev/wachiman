# Repository review instructions

How a repository tells Wachiman what to look for, and what that can and cannot change. This page
describes `v1.3.0`. The settings file `.wachiman.yml` is in [configuration.md](configuration.md);
there is no policy folder, see [What does not exist yet](#what-does-not-exist-yet).

In one paragraph: Wachiman reads up to three plain-text files from your repository, at the pull
request's **base commit**, and puts them in front of the model as instructions for that review.
The engine does not parse or enforce them. They guide the model; they do not change the labels,
the budgets or the engine's rules.

## The files

| File | Read from | Notes |
| --- | --- | --- |
| `.github/wachiman.md` | the base commit | The focus file: what this repository's reviews should look at. Read first. |
| `.github/claude-review.md` | the base commit | The old name. Read only when `.github/wachiman.md` does not exist there; the job log says to rename it. |
| `CLAUDE.md` | the base commit | Repository root only. |
| `AGENTS.md` | the base commit | Repository root only. |

All of them are optional. If none exists at the base commit, the prompt says so and the review
runs on the engine's defaults.

Only these paths are read. `CLAUDE.md` or `AGENTS.md` files in subdirectories are not loaded as
instructions, and there is no search for others.

## Base commit, not the head

A pull request cannot change the rules it is reviewed under. The engine fetches each file from the
base commit that GitHub reports for the pull request (`base.sha`), through the contents API, and
never from the pull request's head. The prompt also says that the head's copies of these files are
content under review, and must not be followed as instructions. If the base has no focus file, the
head's is not used instead.

What this means in practice:

- **Your instruction changes apply after they merge.** A pull request that adds or edits one of
  these files is reviewed under the old versions. When it touches any of the four paths, the
  review body says so: "Review instructions changed: … the change takes effect after merge."
- **For a stacked pull request**, the base commit is the commit GitHub reports for that pull
  request's own base branch, not the point where it left the default branch. Choosing the
  merge-base instead is not implemented.
- **The questions you ask on a pull request** (`/wachiman <question>`) read the same files from the
  same base commit. See [reviews.md](reviews.md).

## What wins when they disagree

The engine does not rank the files or merge them. It pastes them, in this order, into the prompt
under a heading that names the base commit:

1. the focus file (or the old-named one),
2. `CLAUDE.md`,
3. `AGENTS.md`.

Each sits in its own `<instruction-file>` block. If two of them contradict each other, the model
decides. Keep each rule in one place.

Above all of them sit the engine's own rules, which the instructions are told never to change:

- the **severity tests** (a Blocker must name the input, state or trust boundary that fails;
  a Fix must be specific; Consider is judgement; Info asks for no reply; a problem that is only
  in a comment, docstring, name or document is never a Fix; a silent loss of data or a silently
  wrong result is a Fix or higher even when rare),
- the **confidence definition** (`high`, `medium`, `low`, separate from severity; a `low`
  confidence finding at Fix or above is posted as a question, which the engine also enforces),
- the **flow questions** (what a new action or call changes, what the existing equivalent path
  does, how the result reaches the user, what happens when background work finishes or the user
  goes Back, what happens when a new async call, handler, window or file read fails), and the
  rule that the pull request body is the author's claim to verify, not a summary,
- the **rewritten-assertion rule** (`review.rewritten_assertions`, on by default since v2.0.0; for a source
  change plus a changed expectation in its test: a Fix only when it contradicts a document, a named input
  fails or the assertion got weaker, nothing when the change is described, and a Consider question when it is
  not; the engine does not enforce that),
- the **evidence rules** (cite the line behind every premise of a Blocker or a Fix; suggest a fix
  only for the failure shown; check all callers of a shared contract),
- the **output format**, a fixed schema.

Only three parts of that are held by code:

- **Held by the schema:** the label set. The output schema allows four severities, nine topics
  and three confidence levels ([reviews.md](reviews.md)), and the engine's label tables have no
  others. A rule saying "use severity `critical`" or "add a `style` topic" cannot work.
- **Held by the engine, for confidence:** after the batches are merged, a finding with `low`
  confidence at Blocker or Fix whose topic is not already `question` is rewritten to topic
  `question`, whatever the model chose. Only the topic changes. The severity stays, because a
  question takes the severity of its worst plausible answer
  (the "Confidence is a third field" rule in [architecture invariants](architecture.md)); the title and body are not edited, and the
  label already shows `(confidence low)`, so the text carries no "downgraded" note. The job log
  says how many findings were rewritten (`Confidence rule: N finding(s) …`). The rule never
  touches `medium` or `high` confidence, a finding below Fix, a finding with no confidence, or a
  finding that is already a question. It changes what the finding is called, not how it is worded:
  a rewritten finding may still read as a statement, because the model wrote it for another
  topic. The rewrite runs before findings on one line and topic are deduplicated, so it can merge
  with a question already on that line (the higher severity is kept).
- **Held by the engine, for verification:** the tier word and the origin. A finding is
  `Pre-existing` only when the verifier gave a reason and at least one citation of the base
  commit that exists; otherwise the origin stays `unknown`. A verdict that cites nothing that
  exists, or names a line outside its snapshot, does not drop or confirm anything: the finding
  is posted as `inconclusive`. Repository instructions cannot change any of this, and the tier
  word is never taken from the model ([review core](features/review-core.md#decisions), decision "Origin is its own field, derived from evidence, never a severity").
- **Held by the engine, for contracts:** each answer to a flow question has the right shape, and
  every `file:line` it cites exists in the checked-out head. That checks existence, not truth: an
  answer can cite real lines and still be wrong, and the engine does not judge it.
- **Not enforced:** everything else. The prompt tells the model that instructions do not change
  the severity tests or the evidence rules, but no code checks that the model obeys. A rule such
  as "never report anything about tests" is an instruction the model may follow; the engine does
  not verify it, and it does not mark the review when the model followed it. No setting makes
  such a downgrade explicit and visible.

## An opt-in prompt instruction: sibling conventions

This one is not held by code. When a repository sets `review.sibling_conventions: true` in `.wachiman.yml` ([configuration](configuration.md#sibling-conventions-reviewsibling_conventions); off by default), the prompt also carries a paragraph on sibling conventions. When a part adds a new route, controller, handler or use case, the model
reads two or three siblings and reports a guard, role check, validation or annotation all of them
share and the new member lacks, naming the sibling. A missing access check is at least a Fix, a
missing documentation annotation a Consider, and a forced `as X` cast at a contract boundary is a
signal. Only a convention every compared sibling follows counts. The model chooses the siblings
and the conventions, and the finding is anchored on the line that declares the new member; the
engine does not check any of it.

## What the instructions are for

Good instructions say what is true about this repository that a stranger reading the diff would
not know. The `rules` topic exists for this: a violation of `CLAUDE.md`, `AGENTS.md` or a
repository convention is reported as `📜 rules`.

Write rules the model can check from the code in front of it:

- **Name the place and the harm.** "Anything under `payments/` must never log card numbers or
  tokens; a log call that receives a request or a payment object is a violation" is checkable.
  "Be careful with payments" is not.
- **Say why.** A rule with its reason lets the model tell a real violation from a lookalike.
- **State what is already decided.** "The retry loop in `queue/worker.ts` is intentionally
  unbounded; it is capped by the job timeout" stops a repeated, rejected finding.
- **Point to the conventions you enforce by hand** (naming, error handling, where migrations go)
  rather than restating a formatter's job. The prompt already tells the model to skip style a
  formatter would catch.
- **Keep it short.** The files go into the prompt of every batch call and of every question, so a
  long file is paid for again each time.

Invented example for a `.github/wachiman.md` (illustrative; not from a real repository):

```markdown
# Review focus

## Payments
- Code under `src/payments/` must not log request bodies, card data or tokens. Report any log call
  that receives a request, a payment object or an error that wraps one. Why: logs ship to a
  third-party service.
- Money amounts are integers in cents. A float in an amount calculation is a bug.

## Migrations
- A file in `db/migrations/` must be reversible, or say in a comment why it cannot be. A migration
  that drops a column in the same pull request that stops writing it is a bug.

## Already decided
- `src/queue/worker.ts` retries without a limit on purpose; the job timeout caps it. Do not report
  it.

## Decision records
- Our decision records live in `docs/decisions/`, not `docs/adr/`. Read them before judging a
  change to the queue or payments code, and report code that contradicts one. (Also set
  `review.adr_dir: docs/decisions` in `.wachiman.yml`, so the prompt and the edit notice name that folder.)
```

To see whether a rule works, open a small pull request that breaks it. The review does not list
which instruction files it read.

## Limits

- **Size.** Each file is cut at 64 KiB (65,536 bytes) at the base commit. The prompt tells the
  model the rest is not shown, and the job log gets "… at the base commit is over 64 KB: cut."
  Nothing appears in the review itself. A file too large for GitHub's contents API arrives empty
  and is treated as cut.
- **A missing file is fine; a failed read is not.** A 404 means the file is absent and the others
  are still read. Any other error from the contents API (permissions, rate limit, network) stops
  the run with an error, and no review is posted. The engine never reviews without rules that
  exist, and it does not fall back to the head's copy. A rerun when the error clears fixes it.
- **The ADR directory is `docs/adr/` unless you say so.** The prompt names `docs/adr/` as where
  decisions live, and the engine's "Edits an accepted decision record" notice is added for changed
  files under a `docs/adr/` directory at any depth. If your records live elsewhere, set
  [`review.adr_dir`](configuration.md#the-decision-record-directory-reviewadr_dir) in `.wachiman.yml`;
  the prompt and the notice then follow it. The notice is not posted for a record the change adds.
  A decision kept in a section of a larger document is not a record file: say where it lives in the
  focus file.
- **Risk order and excluded files are not set here.** Risk order is the built-in heuristic plus the
  `paths` rules of [`.wachiman.yml`](configuration.md#path-rules-paths). Which files are dropped
  (lockfiles, build output, generated files) is fixed in the engine. The reusable
  workflow has no input for either. `WACHIMAN_EXCLUDE` adds exclusions only in the
  copy-the-files install; see [configuration.md](configuration.md) and
  [setup-copy.md](setup-copy.md).
- **Budgets, the room gate and batch sizes come from the workflow, never from these files.** These instruction
  files cannot raise a budget or the room the gate allows, and only the operator's comment can approve a budget. A pull request can change its caller workflow, which is why
  everyone who can push must be trusted with the key.
- **The model provider receives these files.** They are part of every prompt. Do not put secrets
  in them. See [faq.md](faq.md) for where code goes.

## What does not exist yet

There is no policy folder (`.github/wachi/`), no `wachi.yml`, no `rules/*.md` or `learned/*.md`, no
`policy_dir` workflow input, no `severity_overrides` and no `/wachiman learn` command. An earlier
design proposed them and was never built. Do not create those files expecting them to be read.
What a review learns lives in [repository memory](features/repository-memory.md).

What is implemented is what this page describes: the focus file, `CLAUDE.md` and `AGENTS.md`,
read from the base commit.
