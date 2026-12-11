# Review modes: patrol by default, detective when you want more bugs found

## In one minute

Wachiman is a bug hunter. Today it runs one way: a single review call per batch, tuned to be cheap.
This spec adds a second way, the **detective** mode, that a repository turns on when it wants more
serious bugs found and accepts paying about four times more for it. The current behavior becomes
the **patrol** mode and stays the default. A repository that changes nothing reviews as before,
except that a push no longer cancels a running review (see Budgets and gate).

Measured on four fresh agent-orchestrator pull requests with eight important defects, one run per
arm, Sonnet 5.5 on both (see the
[research note](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/research/2026-11-29-what-the-reviewer-lacks.md#fair-test-on-four-fresh-pull-requests-2026-12-02)):

| Mode | Important defects caught (of 8) | Cost for the four PRs | Per PR |
| --- | --- | --- | --- |
| patrol (today) | 2, plus 1 partly | $1.47 | $0.37 |
| detective | 5, plus 1 partly | $5.78 | $1.45 |
| Pullfrog, for reference (Opus 5.5) | 2, plus 2 partly | $6.25 | $1.56 |

One run each, so the gap may be smaller or larger on a repeat. The owner settled that it is not repeated
before shipping (see "Settled by the owner").

| Decision | Why | ADR |
| --- | --- | --- |
| One setting, `mode`, with two values: `patrol` (default) and `detective` | The owner chooses cost or depth in one word; no lens-by-lens tuning to learn | [patrol](../features/patrol.md#decisions) (new) |
| Patrol stays the default, and reviews as today's engine does, except that a push no longer cancels a running review | Compatibility: no repository pays more or sees different comments without asking | [patrol](../features/patrol.md#decisions), applies [the opt-in rule](../features/repository-settings.md#decisions) |
| Detective = patrol's call plus one lens call per batch for each defect shape | That is the variant that caught 5 of 8; it reuses the batch, the model and the verifier | [patrol](../features/patrol.md#decisions) |
| The mode is read like `model` and `effort`: workflow input or environment, then `.wachiman.yml` at the base commit, then the default | Same precedence and the same protection against a pull request raising its own spend | reuses [repository settings](../features/repository-settings.md) |
| The cost estimate counts the K9 calls of the batches that will run them, so the budget gate still holds | A detective review of a big PR must be skipped with a price, not overspend | reuses [the room gate](../features/room-gate.md#decisions) |
| `/wachiman detective` asks for one detective review on a pull request | The owner tries the mode where it matters without changing the repository's setting | [patrol](../features/patrol.md#decisions) |
| K9 units run only on batches that contain code; a failed review call keeps the K9 findings and carries the batch's files to the next review | Docs and tests gain little from K9 calls; paid findings are not thrown away | [patrol](../features/patrol.md#decisions) (amended) |
| Budgets are the same in both modes; no suggested detective budgets | One set of limits is easier to reason about; the worst case stays `budget_usd` and `auto_budget_usd` | [patrol](../features/patrol.md#decisions) (amended) |
| A running review is not cancelled by a push | Its calls are already paid; GitHub keeps one pending run for what changed since | [patrol](../features/patrol.md#decisions) (amended) |
| The review comment names the mode it ran in | A reader can tell why one review costs four times another | none |
| Police names in the product; internal code names never appear in it | Wachiman is a watchman; the names explain the mode without a glossary | none |

**Open questions**

1. Does an order of priorities inside patrol's single call (runtime defects first, then contracts
   and tests that assert the wrong thing, then documentation and style) change the share of
   important findings at patrol's price? Not measured; it is the next cheap experiment and may
   narrow the gap between the two modes.

Settled by the owner on 2026-12-02:

- The fourth K9 unit, `settle`, waits for the next version of detective.
- The four-PR measurement is not repeated before shipping the flag.
- A pull request can ask for one detective review by command (`/wachiman detective`), as it asks
  for a review today.

**Out of scope**

- The multi-agent pipeline (the future **squad** mode). It is named here so the name is reserved;
  it is not designed.
- Choosing lenses one by one in `.wachiman.yml`. The internal `WACHIMAN_LENSES` variable stays for
  experiments and is not documented.
- Changing patrol's prompts, model or price.
- A different model for the lens calls. They use the review's model.

## The names

The product is a watchman, so the modes and their parts take police names. From 2026-12-02 these
are the only names, in conversation, specs, research notes and the product. The last column gives
the internal name older research notes use, so they stay readable.

| Name | What it is | Older internal name | Status |
| --- | --- | --- | --- |
| **patrol** | The default mode: one review call per batch, cost-effective | — | Released |
| **detective** | The incisive mode: patrol plus the K9 units, about 4× the cost | — | This spec |
| **squad** | A multi-agent mode: many narrow hunters per small unit, a challenge and a verifier | — | Reserved, not designed |
| **K9 unit** | One lens: an extra call that sniffs for a single shape of defect and nothing else | lens, hunter | — |
| **judge** | The optional verifier (`verify`, off by default) that re-checks findings before they are posted | verifier | Released |
| **investigator** | A call that looks up who uses a changed function | impact lookups | Reserved |

The K9 units:

| K9 unit | Sniffs for | Status |
| --- | --- | --- |
| `between` | Something happens between two steps: a second call at the same time, a crash between two writes, a late callback | In detective |
| `outside` | An outside answer that is valid but not what the code assumes: a redirect, a stale local copy, two sources with the same derived key | In detective |
| `twice` | One rule enforced in two places that disagree, a missing capability that leaves a silent empty state, focus lost after a dialog | In detective |
| `settle` | A record deleted or marked done before the work it protects is safe: a journal row, a retry marker, a lock, a temporary file | Next version |

Variants measured and rejected, so nobody runs them again (details in the
[research note](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/research/2026-11-29-what-the-reviewer-lacks.md#names-of-the-arms-2026-11-30)):
the three K9 tasks in one call (caught 1 more important defect per review instead of 3), K9 units on
Haiku 5.5 (re-found what patrol already finds, twice the findings), K9 units at effort medium
(closed in 2 to 4 turns, found almost nothing), five K9 units, smaller batches, Opus 5.5 and xhigh
effort for patrol.

The `verify` input keeps its name; "judge" is how the documentation describes it. "Investigator"
is kept for later (for example a call that looks up who uses a changed function) and is not used
now.

## What each mode does

**Patrol** is the engine as released: the diff is split into batches; each batch gets one review
call that answers many questions at once (contracts, documentation, tests, runtime behavior); when
`verify` is on, the judge re-checks the findings; the comment is posted.

**Detective** keeps all of that and, for each batch, runs three K9 calls side by side with the
review call, over the same diff and the same checkout. Each K9 unit is told that another reviewer
covers everything else and that it looks for one kind of defect only:

| K9 unit | Sniffs for |
| --- | --- |
| `between` | Something happens between two steps: a second call at the same time, a crash between two writes, a late callback |
| `outside` | An outside answer that is valid but not what the code assumes: a redirect, a stale local copy, two sources with the same derived key |
| `twice` | One rule enforced in two places that disagree, a missing capability that leaves a silent empty state, focus lost after a dialog |

Their findings join the batch's findings and go through the same judge (when on), de-duplication and
the same comment. Why it works: the normal call spends most of its output on true but minor
findings; the serious defects it misses come in a few shapes it does not look for on its own, and a
call that looks only for that shape finds them.

The cost is volume, not noise. On the four pull requests the K9 units returned 4 important, 11
minor, 0 false and 2 unclear findings.

## The setting

### `.wachiman.yml`

```yaml
# .wachiman.yml
kind: app

# patrol (default): one review call per batch, cost-effective.
# detective: adds the K9 units, finds more serious bugs, costs about 4x.
mode: detective

review:
  lockfile_check: true
```

Read at the base commit, like `model` and `effort`, so a pull request cannot switch its own review
to detective (or back) by editing the file. An unknown value is ignored with a warning in the run
log and the review runs as patrol, the same way a broken file is handled today.

### Caller workflow

The caller workflow is the file the consumer adds to their own repository when they install
Wachiman, usually `.github/workflows/wachiman.yml`. It calls Wachiman's reusable workflow, and its
`with:` block is where every workflow input goes:

```yaml
# .github/workflows/wachiman.yml, in the consumer's repository
jobs:
  review:
    uses: niway-dev/wachiman/.github/workflows/review.yml@v1
    with:
      mode: detective        # overrides .wachiman.yml
    secrets: inherit
```

The input becomes `WACHIMAN_MODE` for the engine. Precedence, highest first:

1. a command on one pull request: `/wachiman detective`, short for `/wachiman review --mode detective`;
2. the workflow input `mode` or `WACHIMAN_MODE`;
3. `mode` in `.wachiman.yml` at the base commit;
4. `patrol`.

### One review by command

On any pull request, a comment asks for one review in the chosen mode, without changing any file:

```text
/wachiman review              # patrol, or the repository's mode
/wachiman detective           # one full detective review of the current head, within the budgets
/wachiman detective --budget 5 --head <sha>   # approve a detective review the gate skipped
```

It is the cheap way to try detective: the repository stays on patrol and the owner pays four times
only on the pull requests they choose. The command keeps the `/wachiman` name; `detective` is a
subcommand, like `review`.

### Local CLI

```sh
wachiman local --mode detective          # this branch against its base
WACHIMAN_MODE=detective wachiman local   # same
```

## What turning it on implies

**Cost.** About four times patrol on the same pull request: four calls per batch instead of one,
each reading the changed files. Measured: $1.45 per PR against $0.37. Each extra important defect
caught cost about $1.44.

**Budgets.** Both modes share `batch_budget_usd` (0.75, caps each call), `budget_usd` (3, caps one
review) and `auto_budget_usd` (6, caps all automatic reviews on a pull request). The mode changes
none of them, and K9 calls count against all three. One detective review stops starting calls once
`budget_usd` is nearly spent, and automatic reviews on one pull request once `auto_budget_usd` is, as
in patrol. The per-call cap is soft for Claude, so a review can pass either by a call's overshoot.
Near the review's budget, a batch whose room cannot fund its K9 units at the start floor, but can
fund the review call, runs the review call alone, so its files are still reviewed. Measured: $1.45 per pull
request on average over four, and $2.75 on one large pull request, both under $3.

**The budget gate.** The estimate that decides whether a review runs (the room gate) counts every call,
K9 included, but counts K9 calls only for batches that will run them. A detective review of a pull
request patrol would review for $0.90 is estimated at about $3.60 and is skipped with a priced
comment. The skip comment offers an approval command that keeps the mode,
`/wachiman detective --budget N --head <sha>`.

**Which batches.** K9 units run only on batches with at least one code file. A batch of only
documentation and tests runs the review call alone. K9 units do not run on replies to review threads.

**Later pushes.** Every call in a batch reads only what changed since the last reviewed commit, and
the K9 units run again on that new part. After a rebase, files whose change differs are read with
their whole pull-request diff; when the last reviewed commit cannot be compared, the whole pull
request is reviewed. A running review is no longer cancelled by a push: its calls are already paid,
and GitHub keeps one pending run for what changed since.

**Failures.** Each K9 call is capped by `batch_budget_usd`. A K9 unit that fails or is cut at its cap
is dropped; its cost still counts and the footer says how many K9 calls were dropped. When a batch's
review call fails, returns nothing or is cut at its cap, the K9 findings already paid for are still
posted, and the batch's files do not count as reviewed: they are carried to the next review for the
patrol pass they missed. K9 findings never mark a file as reviewed: only the review call does. The
K9 calls are settled before the review call's outcome is handled, so their cost counts whatever
happens to it. The retry of a batch's unaccounted-for files runs no K9 units. After a rate limit,
the one retry runs the review call again and only the K9 units that failed or gave no output; a
unit cut at its cap is not rerun, because a rerun would meet the same cap again, and it stays
dropped.

**Time.** The K9 calls run in parallel with the review call, so wall-clock time grows little:
73–177 s against 53–165 s per pull request in the measurement.

**The comment.** The footer of a detective review names the mode, `Mode: detective (patrol + 3 K9 units)`,
next to the cost it already shows; a patrol review's footer is unchanged. Findings are not labelled by which call found them.

**Spend ledger.** The run's cost already includes every call. The review result records the mode
(`provider.mode` and `provider.k9Units` in the v2 result). Showing the mode in the dashboard and the
spend ledger, to see what detective costs over time, is follow-up work.

**Compatibility.** A repository that sets nothing runs patrol, which is today's engine; the one
change it sees is that a push no longer cancels a running review. Turning
detective off is deleting one line. The opt-in rule asks for an off-state test (no `mode` set: exactly one
model call per batch, no K9 prompt built) and a changelog line. Whether Wachiman's own repository
turns detective on first is left to the owner; this change does not.

## Implementation sketch

This sketch was implemented by the change that added review modes.

- `src/lenses.ts` holds the K9 units and their prompt. The mode fixes the K9 list; `WACHIMAN_LENSES`
  still replaces it, as an undocumented experiment override.
- Config: add `mode` to the `.wachiman.yml` reader (base commit), the `mode` input to
  `review.yml`, `review-platform.yml` and the generated `wachiman-platform.yml`, `--mode` to the CLI and to the `/wachiman review`
  command parser, and the `/wachiman detective` subcommand.
- Estimate: in detective, add the K9 calls to the per-batch estimate for batches that will run them.
- Footer and run record: add the mode.
- Docs: a "Review modes" section in `docs/configuration.md`, the input row, and a section on
  detective reviews in `docs/costs.md`.
- Tests: the off-state test; precedence (command, input, file, default); an unknown value falls
  back to patrol with a warning; the estimate counts K9 calls only on batches with code.

## Known limits

- Nothing records which files each K9 unit covered, so a dropped K9 unit's files are not revisited.
- A rebase, or a last reviewed commit that cannot be compared, can make a re-review read the whole
  pull request without warning before it spends.
- The spend of a run that posts nothing (a failed post) is not counted against `auto_budget_usd`.
- A call cut at its cap that the gap retry runs again gets a second full cap.
- A run started by `opened` or `ready_for_review` does not wait. It stops when the engine sees the
  head moved and a run of the newer head exists; a push that lands after that check, before the
  engine reads the head, can still leave it reading the older commit's files. The window is
  seconds long ([reviews on push, How it works](../features/review-on-push.md#how-it-works)).

## References

- [What the reviewer lacks](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/research/2026-11-29-what-the-reviewer-lacks.md): the measurements,
  precision and the defect nobody caught.
- [Detective on escaped bugs](../research/2026-12-03-detective-on-escaped-bugs.md): a second measurement, on six
  t3code bugs no bot found and the K9 units were not designed on: detective 2 of 6, patrol 0 of 6, at 2.6x the
  cost; worth measuring further, with a thin margin.
- [Close the CodeRabbit gap](https://github.com/niway-dev/wachiman/blob/design/coderabbit-gap/docs/specs/2026-11-29-close-the-coderabbit-gap-design.md): the goal this mode
  serves.
