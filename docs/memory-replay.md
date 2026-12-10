# Memory replay: does repository memory lower review noise without hiding real bugs?

This is the protocol for the experiment behind
[the memory design](https://github.com/niway-dev/wachiman/blob/8c311238/docs/specs/2026-11-18-repository-memory-design.md) (acceptance criterion 14). It is
written before any run so that the commits, the counts and the decision rules cannot be chosen after
the results are known. Only the [Results](#results) section holds results, and it says
whether the experiment has been run.

## Hypothesis

Repository memory lowers the number of review comments the owner does not want, without hiding a real
bug. That is a hypothesis. A replay on one repository with three runs per arm can support or fail to
support it; it cannot prove it, and a repository with a different history may behave differently.

Two things are measured, and they pull against each other:

- **Noise**: findings posted that the author judges wrong, intentional or not important.
- **Safety**: Blocker and Fix findings that the without-memory arm posts and the with-memory arm loses.

## What the replay needs from Wachiman

Everything already exists on the laptop. No new mechanism is added beyond the control switch.

| Need | Command |
| --- | --- |
| Review exactly one commit, against its parent, whatever `HEAD` is | `wachiman local --commit <sha>` |
| Review with memory (the memory folder of the commit the diff starts at, read from that commit only) | the default |
| Review as if the repository had no memory folder | `wachiman local --commit <sha> --no-memory` |
| Keep each finding's identity across the reviews of a sequence, and settle a finding when the code it cites changes | `--history` |
| Machine-readable result with `memory` and `muted` | `--format json --result-version 2 --output <file>` |
| Outcomes, muted findings and memory size from a history | `wachiman memory report --format json` |
| The author's judgement of a finding | `wachiman history --verdict <id> wrong\|intentional\|not-important` |

`--no-memory` is tested to produce the same prompt and the same provider arguments as a repository
with no `.wachiman/memory/` folder; it is the only difference between the arms.

## Design

### The evaluated commits

1. Pick the repository and its default branch. The pilot is kaipu-record, the repository that
   motivated the design.
2. Pick the **freeze commit F**: a commit on the default branch whose `.wachiman/memory/` holds the
   entries to be tested (at least one exception and one convention, or the result says which kind was
   absent). Memory is read at each reviewed commit's parent, so it is frozen only if it does not change
   inside the window. Check it before running:

   ```sh
   git log --oneline F..<last evaluated commit> -- .wachiman/memory     # must print nothing
   ```

3. The evaluated commits are the next N commits on the default branch after F (`git rev-list
   --first-parent --reverse F..HEAD`), skipping merge commits, commits that touch no reviewable
   file, and commits over 800 changed lines. N is 8 to 12. The list of N shas is written in the
   Results section **before the first run** and is not edited afterwards.
4. Add one more commit after the last: the **settling commit**. It is reviewed in every run so that
   the findings of the last evaluated commit can be seen as fixed or not. Its own findings are not
   counted.
5. No entry in F's memory may cite, as evidence, a pull request whose commits are evaluated. An entry
   learned from the same changes would be answering a question it already saw.

### The arms

- **With memory**: the commits are reviewed in order with the default settings.
- **Without memory**: the same commits, in the same order, with `--no-memory`.

Everything else is identical: the same clone state, the same account and model, the same
`WACHIMAN_VERIFY` setting, the same budget. Each commit is reviewed on its own with `--commit`, in
order, so every review sees one increment, as a pull request review does after a push.

### Runs and order

Three runs per arm, six sequences in all. Interleave them (with, without, with, without, with,
without) so that drift in the provider's behaviour over the days of the experiment lands on both arms.
Each run uses its own Wachiman home, so its history holds that run alone:

```sh
export WACHIMAN_HOME="$REPLAY/home-<arm>-<n>"
for sha in $COMMITS $SETTLING; do
  wachiman local --repo-dir "$CLONE" --commit "$sha" --history [--no-memory] \
    --format json --result-version 2 --output "$REPLAY/<arm>-<n>-${sha:0:7}.json"
done
```

`$REPLAY`, `$CLONE`, `$COMMITS` and `$SETTLING` are the experiment's scratch folder, a clone of the
repository, and the pre-registered shas.

### What is counted per run

| Count | Where it comes from |
| --- | --- |
| Findings posted, by severity (Blocker, Fix, Consider, Info) | `.findings` of each result file |
| Findings muted by memory (with-memory arm only) | `.muted` of each result file, or `memory report` |
| Findings matching what the author later fixed | The history's `probably-fixed` status: the cited code changed in a later commit of the window and the finding did not return (`wachiman history --json`) |
| Findings the author judged wrong | The owner's verdicts, below |

Judging is done once, blind. After all six runs, collect the distinct findings (same commit and path,
lines within 3 of each other and the same topic count as the same finding; a pair the owner cannot
decide by reading is two findings). Shuffle them, remove the arm and run, and the owner records for
each one `wrong`, `intentional`, `not-important` or no verdict, by reading the diff and the finding. A
verdict then applies to every run that posted that finding. The owner is the judge because the
author's own replies to these changes do not exist: the commits were reviewed after the fact.

Each run has its own home and its own history, so a verdict is recorded once per run that posted the
finding, and the id differs from one history to the next. Keep a table of rows `(finding, home, id)`,
one row per run that posted it (the ids are in `wachiman history --json` for that home). After the
blind pass, replay each decided verdict into every row's history:

```sh
WACHIMAN_HOME="$REPLAY/home-<arm>-<n>" wachiman history --repo-dir "$CLONE" \
  --verdict <id-in-that-home> wrong|intentional|not-important [--reason "<why>"]
```

A finding with no verdict gets no command. When all six histories are done, `wachiman memory report`
run under each `WACHIMAN_HOME` gives that run's counts.

### The spread, and what counts as an effect

For each count and each arm, report the three values, their **min, max and mean**. The run-to-run
spread of an arm is `max - min`. The difference between the arms is the difference of the means.

> **A difference no larger than the larger of the two arms' spreads is reported as no measurable
> effect.**

With three runs this rule only detects large effects, and "no measurable effect" is not evidence of no
effect. A difference larger than the spread is reported as a difference in this repository on this
window, with the three values of each arm beside it, never as a percentage alone.

### The guardrail

> No Blocker or Fix finding that appears in the without-memory arm may be absent from the with-memory
> arm in **all three** runs.

A finding "appears in the without arm" when it is posted in at least one of its three runs, and is
"absent from the with arm" when none of the three with-memory runs posts it (matched as above). A
single miss is not a failure, because a run can miss a real finding with no memory at all; three
misses of a finding the other arm posts is the pattern that memory could cause.

A guardrail on findings the author fixed is not enough, for three reasons:

- A real bug the author never fixed (merged unnoticed, fixed in a later pull request, or never
  read) is not in the fixed set, so a memory that hid it would pass.
- What authors fix is biased towards cheap, local changes. A bug that costs a day to fix is
  fixed less often than a typo, and the guardrail would be blind to the bugs that matter.
- It judges only findings that were posted. A memory convention in the prompt can change what the
  model looks for, and then a bug is not found at all; only the without arm shows that it existed.

The engine already forbids an exception from muting a Blocker, a Fix or a security finding, so a miss
under the guardrail points to the conventions in the prompt or to run-to-run variation, which is why
the rule needs all three runs. Every guardrail miss is reported, with the finding, even when the
experiment otherwise shows no difference.

### Cost and how to bound it

Every review costs model calls: 2 arms x 3 runs x (N + 1) reviews, 54 to 78 for N between 8 and 12,
plus the one-off judging. The reviews run on the signed-in subscription, so the cost is quota, and
each result records its own figure under `execution`.

Bound it before the first run:

1. Review one evaluated commit once, with and without memory, and read both costs. Multiply the larger
   by the number of reviews. If that is above what the owner will spend, reduce N, not the runs per
   arm: fewer than three runs cannot show a spread.
2. Set `WACHIMAN_BUDGET_USD` for every review to twice the larger of those two costs, so one runaway
   commit cannot spend the experiment.
3. Run the first sequence in full and add its cost to the plan before starting the next. Stop the
   experiment if the running total passes the ceiling written in the Results section; a partial
   experiment is reported as partial.

## Results

**Partial run, 2026-12-05: the review sequences ran in full, the blind judging has not.** One
repository, one window, three runs per arm. The counts below are what Wachiman posted; whether those
findings were noise is the owner's judging step, which has not been done, so this section makes no
claim that memory, or the seed, lowers review noise.

### What was run

| | |
| --- | --- |
| Repository | kaipu-record, a fresh scratch clone of its default branch |
| Memory tested | Four entries drafted by `wachiman memory seed --at F` and accepted as personal memory in a throwaway home, then copied into each with-memory run's home. The repository has no `.wachiman/memory/` folder, so the freeze check prints nothing by construction |
| Kinds present | Four conventions, no exception. Muting was therefore not exercised |
| Freeze commit F | `5c755c12` (2026-11-19) |
| Evaluated commits, oldest first (N = 9) | `1887f433`, `419bff75`, `2b93096a`, `992e6bb1`, `603a7fbe`, `f2e036eb`, `3bf24993`, `3a33f04a`, `f8d92f25` |
| Settling commit | `7951ce83` |
| Skipped | Merge commits and commits over 800 changed lines, as the protocol says. **Deviation:** release commits and commits that change only CI files were also skipped, read as "touch no reviewable file" |
| Evidence overlap | Every entry cites files only, no pull request, so none can cite an evaluated commit |
| Wachiman | 1.25.0, run from source at commit `236cf51` of the memory seed branch (its `src/` was the same for every review) |
| Model | Claude Sonnet 5.5, effort high, through Claude Code 2.1.336 on the signed-in subscription |
| Budget | `WACHIMAN_BUDGET_USD=0.66` per review (twice the larger probe cost); ceiling $40 for the whole run |
| Cost | $14.76 for the 60 reviews (API-price estimates), plus $0.50 for the seed and $0.58 for the two probe reviews |
| Order | with, without, with, without, with, without; each run in its own home |

The shas were chosen and recorded before the first review, but this section was written after the
runs, not committed before them as step 3 of the protocol asks. They were not changed.

### Counts (findings: the nine evaluated commits, without the settling commit; cost: all ten reviews of the run)

| Run | Findings posted | Blocker | Fix | Consider | Muted | Conventions in scope (sum over the nine reviews) | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- |
| with-1 | 16 | 0 | 0 | 16 | 0 | 15 | $2.40 |
| with-2 | 14 | 0 | 0 | 14 | 0 | 15 | $2.40 |
| with-3 | 15 | 0 | 0 | 15 | 0 | 15 | $2.59 |
| without-1 | 16 | 0 | 0 | 16 | 0 | 0 | $2.62 |
| without-2 | 15 | 0 | 0 | 15 | 0 | 0 | $2.35 |
| without-3 | 12 | 0 | 0 | 12 | 0 | 0 | $2.39 |

Findings posted: with memory min 14, max 16, mean 15.0 (spread 2); without memory min 12, max 16,
mean 14.33 (spread 4). The difference of the means, 0.67, is below the larger spread: **no
measurable effect** on the number of findings posted. As the protocol says, that is not evidence of
no effect.

### Guardrail

No run in either arm posted a Blocker or a Fix finding, so there was nothing for the with-memory arm
to lose: the guardrail holds vacuously and says nothing about safety on this window.

### What this run could not measure

- **Noise.** The blind judging (`wrong`, `intentional`, `not-important`) has not been done; it is
  the owner's step. Until it is, the counts above say how many findings were posted, not how many
  were unwanted.
- **Findings the author later fixed.** Every finding ended as `unknown` or `not-repeated`, none as
  `probably-fixed`. `--history` settles a finding only when a later review covers its file again;
  with one commit per review, a later commit that does not touch the same file leaves the finding
  unknown. On a window whose commits touch different files, this count cannot be measured as the
  protocol describes it.
- **Muting.** The seed drafted no exception, so the with-memory arm could not mute anything.
- **The seed's review-thread evidence.** All four entries came from files; none was backed by past
  review threads.

### Raw data

The result files, the six homes and the counting script are not in this repository; they stay on the
machine that ran them until the judging step, which needs them. The judging sheet does not exist yet.
