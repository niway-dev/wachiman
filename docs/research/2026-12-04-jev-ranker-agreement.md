# Jev ranker: state agreement, variance and the minor threshold

- **Date:** 2026-12-04.
- **Question:** do the engine's own states and client reproduce the scores the benchmark cached, does a finding keep
  its section across repeat calls, and which threshold T does the replay choose? (Layer 1c of the
  Jev finding ranker design: AC7 and AC16, now in the ranker record's [gate and threshold rule](2026-12-12-ranker-record.md#gate-and-threshold-rule) and [design details](2026-12-12-ranker-record.md#design-details).)
- **Answer:** the gate passes. Spearman on `s` is 0.994 and no sampled finding changed section. T is 5.1.
- **Benchmark:** [`2026-12-04-jev-router/noise-filter/`](https://github.com/niway-dev/wachiman-benchmarks/tree/main/2026-12-04-jev-router/noise-filter)
  in wachiman-benchmarks, with pull requests [#65](https://github.com/niway-dev/wachiman-benchmarks/pull/65) and
  [#67](https://github.com/niway-dev/wachiman-benchmarks/pull/67). The folder link resolves once they are merged.

## Method

- **Findings.** The benchmark's held-out set has 2,670 scored findings. 1,338 are exact-commit: the benchmark fetched
  their code at the reviewed commit, not at the pull request's current head. The other 1,332 are left out here.
  1,338 is under the 1,500 cap, so there was no sampling.
- **States.** `scripts/ranker-agreement-export.py` joins the benchmark's cached states, findings and file contents for
  those 1,338 findings. `scripts/ranker-agreement.ts` builds each state with `buildState` in `src/ranker/state.ts`,
  through a reader over the cached file text. No repository was cloned.
- **Calls.** One call per state with the engine's client (`scoreStates`) and the frozen `nf1` prompt, `jev-1.14.0`,
  4 calls in parallel, the engine's 10-second timeout per call. No call failed. The run:
  `TYPESAFE_API_KEY=... bun scripts/ranker-agreement.ts --inputs <export.json> --cache <cache.json> --out <result.json> --threshold 5`
  (seed 1, 50 variance states and 3 repeats are the defaults).
- **Agreement.** Spearman correlation between the engine's score and the cached benchmark score, on `s = behaves +
  importance`, on `behaves` alone and on `importance` alone.
- **Variance.** 50 states, seeded random from the same 1,338. Three fresh calls on each. A finding changes section when
  `s < 5` in some calls and not in others. The mean absolute difference is, per finding, the mean over the three pairs
  of calls of the absolute difference in `s`, then the mean over findings.
- **Threshold.** `bun scripts/ranker-replay.ts <heldout.jsonl> --scope pr --threshold 4.0,4.1,4.2,4.3,4.4,4.5,4.6,4.7,4.8,4.9,5.0,5.1,5.2,5.3,5.4,5.5,5.6,5.7,5.8,5.9,6.0`
  on the benchmark's `engine-replay/heldout.jsonl` (2,670 findings, pooled). The same file with `--scope run`
  reproduces the published pooled AUCs (baseline 0.680, R1 0.746, R2 0.727).

## Agreement

| Score | Spearman, engine against benchmark (n = 1,338) |
| --- | --- |
| `s = behaves + importance` | 0.994 |
| `behaves` | 0.987 |
| `importance` | 0.998 |

Jev is not deterministic: the same state returns scores that differ by a few hundredths between calls (see variance).

## Variance (50 states, 3 calls each, T = 5)

| Measure | Value |
| --- | --- |
| Findings whose section differs across the 3 calls | 0 of 50 (0%) |
| Mean absolute difference in `s` | 0.062 |

## Gate

Pass. The gate needs every sampled finding scored (1,338 of 1,338), Spearman on `s` of at least 0.8 (measured 0.994),
at least 50 variance states scored on every repeat call (50) and at most 1 finding in 10 changing section (measured 0
in 50).

## Threshold

Bounds from AC16: moves at most 30% of the findings, hides at most 12.0% of goldens and at most 5.3% of High/Critical
goldens (the benchmark's run-level R2 30% cut), and moves at least 20%. The moved bounds are over all findings, eligible or not. The table also gives the share of the 1,472
eligible Consider findings, the ones the rule can move. Pooled over the nine held-out runs.

| T | moved, of all findings | moved, of eligible Consider findings | moves at least 20% | goldens hidden | High/Critical goldens hidden | within all bounds |
| --- | --- | --- | --- | --- | --- | --- |
| 4.0 | 515/2670 (19.3%) | 515/1472 (35.0%) | no | 67/939 (7.1%) | 12/423 (2.8%) | no |
| 4.1 | 541/2670 (20.3%) | 541/1472 (36.8%) | yes | 68/939 (7.2%) | 12/423 (2.8%) | yes |
| 4.2 | 568/2670 (21.3%) | 568/1472 (38.6%) | yes | 74/939 (7.9%) | 13/423 (3.1%) | yes |
| 4.3 | 585/2670 (21.9%) | 585/1472 (39.7%) | yes | 78/939 (8.3%) | 13/423 (3.1%) | yes |
| 4.4 | 603/2670 (22.6%) | 603/1472 (41.0%) | yes | 80/939 (8.5%) | 13/423 (3.1%) | yes |
| 4.5 | 617/2670 (23.1%) | 617/1472 (41.9%) | yes | 83/939 (8.8%) | 13/423 (3.1%) | yes |
| 4.6 | 638/2670 (23.9%) | 638/1472 (43.3%) | yes | 88/939 (9.4%) | 15/423 (3.5%) | yes |
| 4.7 | 659/2670 (24.7%) | 659/1472 (44.8%) | yes | 92/939 (9.8%) | 15/423 (3.5%) | yes |
| 4.8 | 678/2670 (25.4%) | 678/1472 (46.1%) | yes | 98/939 (10.4%) | 15/423 (3.5%) | yes |
| 4.9 | 693/2670 (26.0%) | 693/1472 (47.1%) | yes | 100/939 (10.6%) | 15/423 (3.5%) | yes |
| 5.0 | 704/2670 (26.4%) | 704/1472 (47.8%) | yes | 103/939 (11.0%) | 15/423 (3.5%) | yes |
| 5.1 | 732/2670 (27.4%) | 732/1472 (49.7%) | yes | 110/939 (11.7%) | 16/423 (3.8%) | yes |
| 5.2 | 759/2670 (28.4%) | 759/1472 (51.6%) | yes | 116/939 (12.4%) | 17/423 (4.0%) | no |
| 5.3 | 783/2670 (29.3%) | 783/1472 (53.2%) | yes | 119/939 (12.7%) | 18/423 (4.3%) | no |
| 5.4 | 811/2670 (30.4%) | 811/1472 (55.1%) | yes | 130/939 (13.8%) | 21/423 (5.0%) | no |
| 5.5 | 831/2670 (31.1%) | 831/1472 (56.5%) | yes | 137/939 (14.6%) | 22/423 (5.2%) | no |
| 5.6 | 856/2670 (32.1%) | 856/1472 (58.2%) | yes | 141/939 (15.0%) | 23/423 (5.4%) | no |
| 5.7 | 881/2670 (33.0%) | 881/1472 (59.9%) | yes | 146/939 (15.5%) | 24/423 (5.7%) | no |
| 5.8 | 905/2670 (33.9%) | 905/1472 (61.5%) | yes | 155/939 (16.5%) | 26/423 (6.1%) | no |
| 5.9 | 920/2670 (34.5%) | 920/1472 (62.5%) | yes | 160/939 (17.0%) | 27/423 (6.4%) | no |
| 6.0 | 941/2670 (35.2%) | 941/1472 (63.9%) | yes | 165/939 (17.6%) | 31/423 (7.3%) | no |

**T = 5.1.** It is the highest threshold inside all three bounds. It moves 732 of 2,670 findings (27.4%, above the 20%
floor; 732 of 1,472 eligible Consider findings, 49.7%), hides 110 of 939 goldens (11.7%) and 16 of 423 High/Critical goldens (3.8%). T = 5.2 hides 12.4% of goldens,
over the bound. The cached answers had pointed to T = 5.0; the fine grid finds 5.1 also inside every bound.
`MINOR_THRESHOLD` in `src/ranker/rule.ts` is set to 5.1.

## Jev spend

2,289,620 input tokens over 1,493 calls (5 dry run, 1,338 agreement, 150 variance), all answered:
$0.0962 at $0.042 per million input tokens (output is free), against a cap of $0.50. The dry run showed the response
shape `src/ranker/jev.ts` expects, so the client needed no change.

## Differences from the benchmark's state

- The engine's header says "at the reviewed commit"; the benchmark's said "at the pull request head". For the
  exact-commit findings the engine's wording is the true one.
- A finding with no line gets the first 61 lines in the engine and 31 in the benchmark. No exact-commit finding in
  this set has no line, so this did not occur.
- The engine keeps a trailing newline as `split("\n")` does, as the benchmark did; no state differed because of it.
- Result: with the header wording swapped, the 1,338 engine states, as the engine built them when the scores were
  taken, were byte-identical to the states the benchmark sent. What differs between the two score sets is Jev's own
  noise and the header wording.
- The engine now cuts each code line to 500 characters and the body to 4,000 (`src/ranker/state.ts`). Rebuilt with
  the cut and compared with the benchmark's states, the 1,338 are identical except 3 states with a line over 500
  characters (518 characters in the benchmark's, 505 after the cut). No body is over 4,000. The agreement and variance
  figures above were measured before the cut, on the uncut states; no Jev call was repeated for the 3.

## Limits

- The agreement is measured on the exact-commit half only. For the other half the benchmark used the pull request's
  current head, which the engine never does, so those states are not comparable and were not tested.
- Variance is 50 states and 3 calls. A finding near T = 5.1 could still change section. At the measured T = 5, none of the
  50 did; recomputed at the shipped T = 5.1 from the same cached answers (no new calls), none of the 50 did either
  (0 of 50). Rerunning the agreement command with `--threshold 5.1` on the same cache prints this recount; a state
  already in the cache is not called again (the 3 states the line cut changed would be). The 50
  split 10 below and 40 above 5.1 on all three calls. The closest below scored 4.78, 4.82 and 4.97; the closest above
  scored 6.01, 6.22 and 6.25, 0.91 above T.
- Replay scores have two decimals, and `s < T` is a float comparison. The replay and the engine use the same
  arithmetic, so a score of exactly T behaves the same in both.
