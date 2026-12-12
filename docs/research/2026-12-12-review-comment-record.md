# Review comment layout: record

This record holds the evidence, slot table, drop orders, status modes, prior art and the unbuilt
part behind the fixed layout of the review comment. It backs [review comment](../features/review-comment.md).

## Sources

- Designed 2026-11-14 (tracker NIW2-810; the design,
  `docs/specs/2026-11-14-review-comment-layout-design.md`, is in git history), revised 2026-11-18
  (the inline table) and amended 2026-11-21 (nine status modes, one colour, the clean lead, the
  partial callout, the answer line, the path rule). The owner chose the amendment after comparing
  six layouts on five real bodies (wachiman #281, #236, #277, #242, #276).
- It changed two older rules: the GitHub sink's output, which local review had said would stay
  unchanged, and the brand rule, whose first cell is now the inline table's first cell
  ([architecture invariants](../architecture.md#invariants)).
- Built in four pull requests: (1) inline table, counts that add up, `parseLabel` dual read, the
  legacy line for `threads.json`; (2) view model, slots, named drop list, 422 split point, cell
  escaping, the benchmarks parser; (3) Run details and the versioned `<sub>` line, not built;
  (4) notice template, edit in place for $0 refusals, the rebase one-liner. The build was planned
  as larger than PR #243 (+1,845 / −41 lines, 29 files); its agent cost was not measured.
- Survey by Sonnet 5.5 medium; code read at `6b99963` by Haiku 5.5 high; sizes by an Opus 5.5
  attack; attacks on the first proposal by GPT-6.1 Sol medium and Opus 5.5 (every BREAKS or
  MISLEADS point is answered by a decision or a failure below). Prior art by GPT-6.1 Terra.

## Evidence

A survey of every Wachiman review on wachiman and of the 400 most recent pull requests on
kaipu-record (618 bodies, 2026-11-14):

1. **No answer at the top:** a count line, a risk map, lists, one paragraph per batch.
   [wachiman #213](https://github.com/niway-dev/wachiman/pull/213#pullrequestreview-5884126338)
   is 13.5k characters.
2. **Counts that do not add up:** "18 finding(s): 3 to fix, 13 to consider" hides two Info.
3. **Findings to fix only inline:** the only Blocker of
   [kaipu-record #569](https://github.com/niway-dev/kaipu-record/pull/569#pullrequestreview-5854512760)
   sat under "Outside the diff".
4. **A bare risk level:** [wachiman #238](https://github.com/niway-dev/wachiman/pull/238#pullrequestreview-5902349558)
   reads "Risk map / **Low.**".
5. **Five axes in one inline title:** `Nit · 🟡📝 Consider · docs: <title> (confidence medium)`
   ([example](https://github.com/niway-dev/wachiman/pull/188#discussion_r4545177824)).
6. **Cost scattered** across the coverage table, the footer and "PR so far"; an eleven-value footer;
   the Wachiman version absent.
7. **Notices without a next step:** "Top up, then re-run this job" names no one; 68 no-credit
   reviews between 2026-11-04 and 2026-11-06
   ([first](https://github.com/niway-dev/kaipu-record/pull/498#pullrequestreview-5763868427),
   [example](https://github.com/niway-dev/kaipu-record/pull/496#pullrequestreview-5764123832)); a
   key-rejected notice showing "PR so far $0.42"
   ([kaipu-record #600](https://github.com/niway-dev/kaipu-record/pull/600#pullrequestreview-5870302755)).
8. **Rebase noise:** 21 rebase reviews, four in one day on
   [kaipu-record #546](https://github.com/niway-dev/kaipu-record/pull/546#pullrequestreview-5810618247).
9. **Failures with no comment:** none of the 618 is a timeout, rate-limit, network or 5xx notice.
10. **#242's first line** was 52 file names long; the owner on #281 (2026-11-21) read
    "🟢 nothing blocks · 🔴 high risk" as a contradiction.

Readers of a posted body at design time: the spend ceiling (last `$` of the `<sub>` line),
`parseLabel` (first line of a finding), size fitting and the 422 fallback (`<sub>` and
`### Summary`), the model reader in `src/precision.ts`, the partial marker, and the benchmarks
parser (`scripts/parse.ts` lines 33, 142-146, 278-290, 316). About 280 test lines in about 28
files asserted on rendered fragments (a grep count, not a run); goldens make a wording change one
reviewed diff. Sizes: the largest body was about 26k characters of the 60k limit; a finding row
adds about 200 characters (an estimate). Model recall is measured per release on Martian's 50
pull requests ([history](https://github.com/niway-dev/wachiman-benchmarks/blob/main/martian/history.md)).

## Prior art

Researched 2026-11-14, first-party sources where available. CodeRabbit opens with a walkthrough
([quickstart](https://coderabbit-docs.pages.dev/getting-started/quickstart/)); Qodo Merge labels a 1–5
review effort ([Qodo](https://docs.qodo.ai/qodo-documentation/code-review/qodo-merge/features/custom-compliance));
Sourcery has a quiet profile posting only the highest priority ([Sourcery](https://docs.sourcery.ai/reviews/configure/)).
Copilot and Cursor Bugbot attach committable fixes
([Copilot](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/use-code-review?tool=xcode),
[Bugbot](https://docs.cursor.com/bugbot)); declined, it changes the model's output. No public
convention shows model, cost or version in a comment. Scannable text: front-load the answer, consistent
headings, tables to compare the same fields
([ONS](https://service-manual.ons.gov.uk/content/writing-for-users/structuring-content),
[GOV.UK](https://www.gov.uk/government/publications/govuk-content-principles-conventions-and-research-background/govuk-content-principles-conventions-and-research-background));
meaning must not rest on colour alone ([WCAG 1.4.1](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html)).
None measures AI review comments or ADHD readers. GitHub documents tables, `<details>` and alerts
([formatting](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting)).

## Slots and drop order

| # | Slot | Visible | Source |
| --- | --- | --- | --- |
| 1 | Status line (brand first) | yes | computed |
| 2 | Partial callout, instructions-changed notice, verifier notices | yes | computed |
| 3 | At a glance, with a PR Confidence row when graded | yes | computed |
| 4 | To fix (Blocker, Fix) | yes | findings |
| 5 | Needs investigation (inconclusive Blocker/Fix) | yes | findings |
| 6 | To consider | collapsed above eight rows | findings |
| 7 | Questions for you: up to three needs-a-person items with the model's why, then every open "connects to" question | yes | risk map, contracts |
| 8 | Risk facts | yes | risk map |
| 9 | Pre-existing | visible with a Blocker or Fix, else collapsed | findings |
| 10 | For your information (Info) | collapsed | findings |
| 11 | What the change connects to | collapsed | contracts |
| 12 | What the reviewer checked (batch prose: per batch, not a PR summary) | collapsed | model |
| 13 | Coverage by batch | collapsed | computed |
| 13a | Files not reviewed, by reason (partial only) | collapsed | computed |
| 14 | Run details (not built) | collapsed, provisional | computed |
| 14a | Answer line (`<sub>`, no `$`), then the receipt | yes | fixed text |
| 15 | `<sub>` cost line | yes | computed |
| 16 | Hidden markers | — | computed |

- The Findings row adds other origins after the total (`… (9) · 2 pre-existing · 1 needs
  investigation`) and the priority counts (`· 1 Should · 5 Could`). A row that reads the same on
  every review is not a row; Needs a person appears only with an item.
- The risk row never claims a checklist ("Low: no risk facts reported, no risky paths"), has no
  colour on the level, and its facts stay outside `<details>`: the level is path rules plus facts
  the model chose to report.
- The receipt (`<!-- wachi:receipt … -->`, with the forced or bypassed marker) sits right before
  slot 15 and is never cut; a refusal edited in place takes the replacing run's receipt, superseding
  the older $0 one.
- Whole slots drop in order 12, 11, 13, 13a (first shrunk to one count per reason; the callout keeps
  the counts and the partial marker every path), 14, 10, 9 (only without a Blocker or Fix), then 6,
  which keeps rows with no inline thread and shrinks the rest to "N more to consider, on their
  lines (see Files changed)". Slots 1-3, 7, 14a, 15 and 16 are never dropped.
- If those alone pass `MAX_BODY_CHARS`, rows are cut: Risk facts keep those that set the level,
  then Pre-existing, Needs investigation and To fix keep what fits, Blockers first; "they are on
  their lines" is added only for rows with a thread.
- 422 fallback: no inline comment, each finding listed once and its body in a numbered, collapsed
  "Details of each finding" between 13 and 14. Drop order there: 12, the Consider and Info details,
  11, 13, 14, 10, 9, 6; Blocker and Fix bodies last, down to their first paragraph. This replaced
  the old split on `### Summary`.

## Status modes

| # | Mode | Lead | When |
| --- | --- | --- | --- |
| 1 | Not reviewed | `⛔ **Not reviewed: <reason>**` | a notice |
| 2 | Partial | `⚠️ **Partial: N of M files not reviewed**` | some files not reached |
| 3 | Blocker | `🔴 **N blockers before merge**` | a Blocker of this PR |
| 4 | Fix | `🟠 **N to fix in this PR**` | a Fix of this PR |
| 5 | Needs investigation | `🔍 **Needs investigation: N**` | an inconclusive Blocker or Fix |
| 6 | Questions for you | `🟣 **N questions for you**` | needs-a-person items and open "connects to" questions |
| 7 | No new findings to fix | `⏳ **No new findings to fix**` | earlier bot threads open, a pre-existing Blocker or Fix, or the thread count unknown |
| 8 | Only Consider | `🟡 **Nothing to fix · N to consider**` | Consider, no Blocker or Fix |
| 9 | Clean | `⚪ **Wachiman found nothing to fix**` | none of the above |

Parts after the lead, each only when it applies and is not the lead: blockers before merge, to fix
in this PR, to investigate (so a Fix or Partial lead cannot hide an inconclusive Blocker), verifier
did not finish, pre-existing issues to fix, questions for you, earlier threads open or not counted,
to consider. The scope is last. Risk reaches the line only through mode 6.

## Designed, not built

- **Run details and a versioned cost line.** The `<sub>` line was to shorten to "<model> via
  <runner> · Wachiman <version> · <estimate note> · PR so far $X · this run $Y", with the rest in a
  collapsed Run details table (Wachiman version, model and effort, runner, operation and duration,
  this run, PR so far over N runs, tokens, billing). Today the cost line carries no Wachiman version
  (`src/cost.ts`) and `render.ts` says Run details is a later change. Readers of the old line must
  keep working on old comments.

## Declined

- A split finding body with `suggestion` blocks, and a whole-PR summary: the first changes what the
  model is asked for, the second needs an extra call; both would start from the Martian measurement
  as their own design.
- A Fix line with the evidence folded away: the finding schema has one `body` string. It can return
  as its own change, measured on Martian's pull requests.
- Changing the local loop summary (it keeps its own table vocabulary).

## Failures it protects against

1. The ceiling stops counting because the cost moved or the last `$` is not the run cost.
2. Size fitting drops the cost line, markers or findings before prose, or the 422 fallback loses
   its split point.
3. Old comments unreadable by new code, or new comments by an older engine after a rollback.
4. The benchmarks parser stops reading labels, headings, footer or coverage rows.
5. Untrusted `|`, newline or backtick breaks a row or injects Markdown.
6. A re-review shows "nothing to fix" while earlier Fix threads are open (the prompt tells the model
   not to repeat findings with an open thread).
7. A partial review, a failed verifier or an inconclusive Blocker reads as reassuring.
8. Editing a notice erases spend the ceiling counts or the head marker a rebase must advance.

## Acceptance

Goldens per scenario (first review, re-review with open threads, zero and many findings, partial,
verifier failed, inconclusive Blocker, pre-existing, Blocker outside the diff, 422, size-trimmed,
`|` and newline titles, provider text with `|` and a backtick, no credit, key rejected, timeout
after spending, rebase), plus five from real reviews (#281, #236, #277, #242, #276). Checks: the
status precedence; one emoji from ⛔ ⚠️ 🔴 🟠 🔍 🟣 ⏳ 🟡 ⚪ in the bold lead; no "good to merge",
"LGTM" or ✅; "before merge" only with a Blocker; the #242 first line under 300 characters with
callout counts that add up; no "Answer a finding" row; totals equal their parts; cost line,
markers and Blocker/Fix rows survive trimming; `markdownlint-cli2` default rules on every golden;
two no-credit pushes leave one notice, two timeouts leave two and both count; a GitHub-rendered
screenshot per changed scenario in each build PR's evidence.

## Further detail

- **Long names.** A displayed file name longer than 40 characters keeps its first and last words
  around `…` (`MAX_NAME` in `src/review-format/paths.ts`); the link carries the full path.
- **Inline Severity row.** It carries the Important/Nit word next to the label, from the word arm
  of the renderer (`src/review-format/render.ts`).
- **Rate-limit refusal.** It is $0 too, says "Re-run later", and has its own golden scenario.
- **Why the refusal `PUT` needs no attempt check.** A `PUT` with the same body is idempotent, so the
  transient-error retry repeats it without the `wachi:attempt` check a `POST` needs. It follows the
  room gate, which already updates its own comment by `SIZE_GATE_MARKER`
  ([room gate](../features/room-gate.md)).
- **The rebase notice.** It merged the two wordings then posted ("Brought up to date with the base
  branch…" and "Rebased onto …"). It made no model call, so it carries no cost, no auto flag and no
  model, is not a counted run for the ceiling and needs no spend lookup. The
  `<sub>Wachiman <version></sub>` line was new; the old notice had no `<sub>` line. The footer rule
  applies only to reviews that ran a model.
- **Build order detail.** Build PR 2 kept the `<sub>` cost line text unchanged; the shortened line
  and Run details were left for build PR 3 (not built).
- **The worked example** used the real data of wachiman #238; the version and duration in its Run
  details were illustrative.

## Unverified claims

- Rendering in GitHub email notifications and the mobile app.
- That GitHub accepts the update-review `PUT` on a review the `github-actions[bot]` token submitted,
  and how "latest bot review" is found past the first page (a failed `PUT` posts a new review).

## Status unclear (owner to confirm)

- Run details collapsed or visible? Answered provisionally "collapsed" on 2026-11-14, to revisit
  after a week of real reviews; moot until it is built.
- Should `src/review-format` leave the `paths:` of [reviews on push](../features/review-on-push.md)
  now that review comment owns it?
