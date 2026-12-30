---
name: wachiman-eval
description: Use when the developer wants to build or run a multi-model code-review eval with Wachiman on their laptop — mining past repository bugs and healthy controls, comparing models or rules on them, tuning .github/wachiman.md, .wachiman/memory/ or .wachiman.yml, or checking whether a review change improves recall or lowers noise. Not for reviewing code; that is wachiman-review.
---

# Build and run a multi-model eval with Wachiman

## Why

Tuning review rules or picking a model from one review is guessing: a single pass cannot tell a real
improvement from run-to-run spread, and a change that only hides one bug will look good on one
commit. `wachiman eval` runs the real local review engine on past commits in throwaway, zero-leak
2-commit fixtures, caches every complete cell in `~/.wachiman/eval.sqlite`, and scores Recall,
Noise, Guardrail and Cost against a baseline. **You do not review the code or judge findings by
hand: you run the CLI, keep the holdout blind, and present its tables.**

Everything stays on the laptop except the provider calls of each arm and judge. `eval mine` calls
no model, no network and no `gh`; `eval compare`, `eval verdict`, `eval list` and `eval delete`
call no model.

## 1. Build or import the test set

Run the offline miner first:

```sh
wachiman eval mine --repo-dir <clone> --format json
```

Inspect every candidate. For each bug case, read the introducing commit (`git show <head>`) and its
fix (`git show <fixCommit>`) to confirm the introducing commit actually caused the bug, then rewrite
the placeholder description into one crisp sentence of what goes wrong and when (the bug id and
files matter to the judge). The miner skips pure-addition omission fixes, large introducing
commits and unblamable ranges and lists them under `skipped`; add the real omission fixes and
incident pull requests you know of yourself, and add healthy controls for commits with no known
bug. The miner puts about a third of the cases in `holdout` only when there are at least 15 bug
cases; below that every case stays in `dev` with a notice in the output. Aim for **at least 15–20
bug cases plus healthy controls** before tuning rules, or a change cannot be told apart from spread.

Show the reviewed cases to the developer and get their confirmation before writing
`.wachiman/eval/cases.json` (format `wachiman.eval-cases/1`):

```sh
wachiman eval mine --repo-dir <clone> --write          # add --force only after the developer agrees to replace it
```

**Never commit `.wachiman/eval/` without the developer's confirmation.**

When `.claude/code-review/eval/` exists (an older ad-hoc eval folder), convert it interactively: read
its cases, diffs and notes, map each bug case to
`{ id, kind: "bug", head, base?, fixCommit?, pr?, split, bugs: [{ id, description, files?, minSeverity? }] }`
and each clean commit to `{ id, kind: "healthy", head, base?, split }`, show the developer the
mapping and any missing `head`/`base`/`fixCommit`, and write `.wachiman/eval/cases.json` only after
they confirm. Never invent commit SHAs or bugs.

## 2. Preview cost first

Always run the dry run and show it to the developer before any paid run:

```sh
wachiman eval run --repo-dir <clone> --dry-run
```

`--dry-run` makes no provider call, builds no fixture and writes no run. Report the matrix
(`cases × arms × runs`), cached vs pending cells, and the `--budget` ceiling (default $10). Only
pending cells and judge calls spend provider quota or API money; complete cached cells are free.
Get the developer's confirmation for a paid run and agree on a `--budget` before starting it.

## 3. Run a baseline and compare models

The first arm is the baseline. Write named arms in `.wachiman/eval/arms.json` (format
`wachiman.eval-arms/1`) to define overlays or verification, or pass inline arms as
`provider[:model][@effort]` with `--arm` (repeatable; a name from `arms.json` also works):

```json
{
  "format": "wachiman.eval-arms/1",
  "arms": [
    { "name": "claude-base", "provider": "claude-code", "model": "claude-sonnet-5-5", "effort": "high" },
    { "name": "antigravity", "provider": "antigravity" },
    { "name": "opencode", "provider": "opencode", "model": "opencode-go/deepseek-v4.1-flash" },
    { "name": "codex", "provider": "codex", "model": "gpt-6.1-sol" },
    { "name": "opencode-free", "provider": "opencode-free" }
  ]
}
```

Start cheap on `dev` (the default split) with `--runs 1`, and use `--runs 3` for any decision:

```sh
wachiman eval run --repo-dir <clone> --arm opencode-free --runs 1 --budget 2
wachiman eval run --repo-dir <clone> --runs 3 --budget 5
wachiman eval compare --repo-dir <clone> --latest          # no model calls; --format json for wachiman.eval-compare/1
```

The default judge is cross-family (antigravity, then claude-code; never codex); override with
`--judge <provider[:model]>` or skip automatic judging with `--no-judge`. `--split holdout` and
`--split all` run held-out cases; leave holdout alone until the end. `--no-cache` reruns complete
cells; Ctrl-C stops the matrix at exit 130. `wachiman eval list` lists stored runs.

## 4. Diagnose misses and tune on dev only

Read the `dev` section of `wachiman eval compare --latest` (terminal or `--format json`). **Never
pass `--reveal-holdout` while tuning rules**: per-case holdout details stay hidden while holdout
totals stay visible, and revealing holdout details is recorded in `eval_reveals`.

Map each gap to the right lever:

| What you see | Lever to try |
| --- | --- |
| Missed correctness bug on a dev case | Add a scoped rule to `.wachiman/memory/invariants.md` (or another committed memory file with a glob), a note in `.github/wachiman.md`, or a critical/high path rule in `.wachiman.yml`. First check that the case's description and files are right, and whether the judge missed a finding: `wachiman eval verdict <case> --bug <bug-id> caught --reason "<why>"`. |
| Recurring noise on healthy controls | First check each finding: if it is a real bug, say so with `wachiman eval verdict <case> --finding <fingerprint> real-bug --reason "<why>"`. Only real noise goes toward a `.wachiman/memory/` exception, which the severity floor still keeps from muting Blocker, Fix or security findings. |
| Model or cost trade-off | Compare arms in `arms.json` on Recall, Guardrail, Noise and Cost/PR (plus p50 latency and unknown-cost cells). Choose by recall and guardrail first, then noise, then cost. |

Test candidate edits without restarting from scratch: set `instructions: "working-tree"`,
`memory: "working-tree"` or `settings: "working-tree"` on a candidate arm in `arms.json` and rerun
against the cached baseline. `instructions` also accepts `"base"`, `"none"` or `{ "file": "..." }`;
`memory` accepts `"base"`, `"off"` or `"working-tree"`; `settings` accepts `"base"`, `"working-tree"`
or `{ "file": "..." }`; `prompt: { "file": "...", "runs": "beside" | "instead" }` tests an own review
prompt. A working-tree memory arm is refused (exit 2) when an entry cites a case's `fixCommit`, a
commit after its `head`, or its pull request (temporal leakage).

Accept a change only when all three hold:

- it improves `dev` **above spread** (requires `--runs 3`; one run has no spread and cannot decide);
- it passes the **guardrail** (no bug the baseline caught is lost in every candidate run);
- it holds on **holdout totals** once you run `--split holdout` without `--reveal-holdout`.

Then report the baseline and candidate numbers with their min/max/mean and spread, the cost per
case, and any guardrail or `not_measured` warnings from `compare`. Findings are the judge's calls,
not proven bugs: mention the judge and any same-family warning. Use `--reveal-holdout` only when
the developer explicitly asks, and say that the reveal was recorded.

## Never

| Tempting | Instead |
| --- | --- |
| Running a paid matrix without a preview | `wachiman eval run --dry-run` first, and confirm cached vs pending cells and `--budget` with the developer |
| Passing `--reveal-holdout` while tuning `dev` rules | Keep holdout blinded to totals; reveal only at a final decision and say it is logged |
| Reading findings and deciding yourself whether a bug was caught | `wachiman eval compare` and `wachiman eval verdict`; the judge or the developer decides |
| Claiming an improvement from one run or inside the spread | `--runs 3` and only accept a delta above `max(spread)` |
| Committing `.wachiman/eval/` or a generated suite without asking | Get the developer's explicit confirmation first |
| Editing `.wachiman/memory/` exceptions or rules to hide a real finding that a healthy control exposed | Record `real-bug` on the finding, and keep the severity floor |
