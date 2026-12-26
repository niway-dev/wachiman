---
name: wachiman-loop
description: Use when the developer asks you to review your own change with Wachiman and keep fixing what it finds until it is clean ("loop until clean", "run the wachiman loop", "fix what wachiman reports and run it again") on their laptop. Not for a single review or for judging a finding outside a loop; that is wachiman-review.
---

# Fix a branch with the Wachiman loop

## Why

`wachiman loop` runs **one review round per call** on the developer's signed-in `claude` and
tells you whether to stop. The CLI keeps the books: round count, which findings are still open,
retries and the stop rule. **You fix the code between calls; the CLI never edits it, and you never
review the code yourself.** Choose the account the way `wachiman-review` does ("Choose the
profile"): ask `wachiman project show --json`, never read inside a profile directory.

This skill's own rules about GitHub apply to reviewing on the laptop; reading Wachiman's state on a pull request is a different, read-only job. When you are woken on a pull request that Wachiman reviews on GitHub (a review, a check or a comment event), do not read the review's comments to learn what it wants: run `wachiman pr-state <pr> --json` and follow `next` (`act` 20, `wait` 21, `blocked` 22, `done` and `closed` 0; run `wachiman pr-state --help` for the rules, or read https://github.com/niway-dev/wachiman/blob/main/docs/pr-state.md). `done` means only that Wachiman has nothing pending on that head, not that the pull request can merge.

## The command

```sh
env -u ANTHROPIC_API_KEY wachiman loop --repo-dir <clone> --base <ref> --format json \
  [--profile <name>] [--max-rounds <n>] 2> <tmp>/loop.log
```

- `--base <ref>` **starts** a loop: round 1 reviews the whole branch range from that ref (the
  default branch, unless the developer names another). Run it from a directory outside the clone.
- The same command **without** `--base` continues the loop of the branch: it reviews only the
  commits made since the previous round. **Commit your fix first**; uncommitted work is not reviewed.
- A later call continues the same loop, even after it converged (round n+1, earlier rounds and cost
  kept), as long as the base is the same and the last round's commit is still in the branch's
  history. After a rebase or a forced push, `--base` starts a fresh loop and says so on stderr.
- Three rounds per pass by default (a pass runs since the loop last converged or started). Raise
  `--max-rounds` only when the developer says so.

## The summary comment

The CLI renders the "Review summary — local" comment from its own record of each round (range,
version, models, cost, findings). **Never write or edit that table by hand**: a hand-kept table
drifts. To show it, run:

```sh
env -u ANTHROPIC_API_KEY wachiman loop --repo-dir <clone> --summary --agent "<your name>"
```

- `--summary` prints it with no round and no model call; `--format markdown` on a round call prints
  it instead of the report.
- **Publish only when the developer asks**, by adding `--publish`: it posts the comment on the
  branch's open pull request as the account `gh` is signed in with, and a later `--publish` edits
  that comment in place, never adding a second. If the repository's `.wachiman.yml` sets
  `publish_loop_summary: true`, the CLI publishes after every call by itself: do not publish again.
- If the publish fails, stderr says why and the round's exit code is unchanged: report it and do not
  work around it with `gh pr comment`.

## Read the exit code first

| Exit | Meaning | You do |
| --- | --- | --- |
| `0` | Converged: nothing keeps the loop open | Report it as below |
| `10` | Findings still open | Work through `open[]`, commit, call again |
| `11` | Stopped without converging (`outcome.reason`: `round cap` or `review failed`) | Stop. Report the reason and what is still open. Do not call again unless the developer says so |
| `1` | Only with `--summary`: the summary printed but the publish failed | Report the stderr reason; do not work around it with `gh pr comment` |
| `2` | Usage error (no loop open, a loop that cannot continue, detached HEAD, bad flag) | Read stderr and fix the call |

A stop is never an approval. `0` means the rule found nothing open in the commits reviewed; it is
not a statement that the branch is safe to merge.

## Between rounds (exit 10)

The JSON has `open[]` (each with `id`, `path`, `line`, `severity`, `title`, `status`), `released[]`
(findings that no longer count, with `why`) and `notes[]` (🟡 and ⚪, which never keep the loop
open). For each finding in `open[]`:

1. Read the cited code in the repository and decide whether the finding is true.
2. **True:** fix it at that place and commit. The next round has to see the change; a finding at
   lines nobody changed stays open even if the reviewer does not repeat it.
3. **False, and you can say why in one sentence:** judge it, with the reason:

   ```sh
   wachiman history --repo-dir <clone> --verdict <id> wrong --reason "<why it is not a defect>"
   ```

   A `wrong` verdict without a reason does not release the finding.
4. **Not sure:** do not guess. Ask the developer, and leave the finding open.

**Never judge a finding `wrong` to make the loop converge.** The reason must be something you
checked in the code, not "out of scope" or "not worth fixing". Every finding you judge `wrong`
appears in the outcome, and the owner reads that list.

Then call `wachiman loop` again without `--base`. A call with no new commit makes no review call
(and still counts as a round), so use it only after a verdict, never to wait.

## At the end

Tell the developer, in this order:

1. The exit code and `outcome.message`, in your own words but with every caveat. A loop that
   converged at round 1 says "Round 1 reviewed the whole range". A loop that converged later says
   "converged on incremental rounds": round 1 read the whole range and later rounds only your fix
   commits; interactions with code outside them were not re-read. Pass on whichever caveat it
   printed.
2. What you fixed, with the commit of each.
3. Every finding in `released[]` with `why: "judged wrong"`, with its reason, so they can overrule
   you. Also name the findings released as `probably-fixed`: that is inferred from the code
   changing, not proved.
4. The `notes[]`, one line each, as optional.
5. When a summary was published, its URL (stderr: `loop: summary created on ...`); when a publish
   failed, why.

## Ask the owner, and memory

Fix the mechanical findings like any other. Two cases need the owner.

**A finding whose fix depends on intent.** If the right fix depends on what the owner wants (which
behaviour is intended, which value is correct), do not guess. Fix the rest, commit, call the loop
again, then ask the owner in one message: the finding (`id`, `path`, `line`), what you would do,
and why you are asking. Leave it open until they answer.

**Repository memory.** Memory holds rules that a later review should apply, or should stop
reporting. Change it only with the owner's yes. Start this when `wachiman loop --format json`
lists `memoryCandidates`, or when the owner says a finding should not come back:

1. Draft the entry yourself, from the code and what the owner meant. Do not copy the owner's
   words as the rule.
2. Record it. `memory add` prints the id:

   ```sh
   wachiman memory add --kind convention|exception --scope "<glob>" --rule "<what to do, or what not to report>" --why "<the reason, in your words>" --agent --repo-dir <clone>
   ```

   The default `--source instruction` records the owner's instruction. For a finding of the loop,
   `--finding <id> --source judged` (a `wrong` verdict with a reason) or `--source fixed` (a
   convention the loop marked probably fixed) ties the entry to the loop's history instead.
3. Check whether it can be proposed: `wachiman memory candidates --repo-dir <clone>` prints
   `proposable` or `not proposable: <reason>` (for example, not enough evidence yet). If it is not
   proposable, do not ask for approval: tell the owner in one sentence that the candidate is
   recorded on this laptop and why it cannot be proposed yet, and stop.
4. If it is proposable, show the owner the exact text: `wachiman memory show <id> --repo-dir <clone>`.
   Ask whether to propose it, and say why. Do not paraphrase the text you show.
5. Only on a yes, run `wachiman memory propose <id> --repo-dir <clone>`. It opens a draft pull
   request for a person to merge. On a no, stop; the candidate stays on this laptop.

Never propose without the owner's yes.

**What belongs in memory.** Belongs: how code is written here (readable before terse), what a test
must have, how documents and ADRs are kept, behaviour that is intentional and looks like a bug.
Does not belong: the details of one feature, a one-time exception, the temporary state of a
migration, anything a formatter or linter can enforce, anything already in a hand-written
instruction file. If an entry is in doubt, do not add it; tell the owner instead.

## Never

| Tempting | Instead |
| --- | --- |
| Editing code inside the CLI, or asking it to apply a fix | You edit and commit; the CLI only reviews |
| Marking findings `wrong` until exit 0 | Fix the true ones; give a checked reason for the false ones; ask when unsure |
| Calling again after exit 11 to "try once more" | Report the stop; the developer decides |
| Running `wachiman review <pr>`, `gh` or a GitHub token | `loop` is local; nothing is posted unless the developer asks for `--publish` |
| Writing the summary table yourself, or posting it with `gh pr comment` | `wachiman loop --summary`, with `--publish` when asked; the CLI writes it and edits it in place |
| Running with `ANTHROPIC_API_KEY` set | `env -u ANTHROPIC_API_KEY wachiman loop ...`; the subscription pays |
| Editing files under `~/.wachiman` to reset or close a loop | `--base <another ref>` starts a new loop; the same base continues the branch's loop |
| Claiming the branch is approved or safe | Report the outcome and its limits |
| Copying the owner's reply into a memory rule | Draft the rule, show `memory show <id>`, and ask |
| Running `memory propose` without the owner's yes | Ask first; it opens a pull request |
