---
title: Review comment
description: The review body, its inline findings and its notices are rendered by code from a typed view, in fixed slots under a computed status line, with the cost line kept as the machine contract.
lastVerified: 2026-12-12
paths:
  - src/review-format
  - src/cost.ts
---

## What it does

Every review Wachiman posts on GitHub opens with the answer: a status line, an "At a glance" table,
the findings to act on as tables, then optional detail collapsed, then a short cost line. Readers
see what to fix and what to decide before any prose. It covers the review body, inline findings,
not-reviewed notices and the rebase notice. Ask answers, thread replies, the ceiling notice, the PR
Confidence block in the description and the local terminal and Markdown sinks (one-line label,
`src/sinks/common.ts`) keep their own formats. A failure that leaves no way to comment (GitHub
unreachable, rate-limited or failing) fails the job and stays in its log.

## How it works

1. `buildView` (`src/review-format/view.ts`) sorts what the engine already has into a typed view:
   status, glance rows, finding rows per slot, notices, cost line. No new model output.
2. `computeStatus` (`status.ts`) picks the lead: the first of nine modes that apply (Partial,
   Blocker, Fix, Needs investigation, Questions for you, No new findings to fix, Nothing to fix
   with Consider, nothing to fix; Not reviewed comes only from `notReviewedStatus`), then plain-text
   parts in a fixed order, then the scope (`whole PR at`, `changes since … at`, `(after a rebase)`).
3. `renderReviewBody` (`render.ts`) writes the slots in one order, an empty slot omitted, never
   moved: status; partial callout and notices; At a glance (Findings that add up, Risk, Needs a
   person when present, Coverage, earlier threads, Read first, PR Confidence when graded); To fix;
   Needs investigation; To consider (collapsed above eight rows); Questions for you; Risk facts;
   Pre-existing; For your information; connects-to; What the reviewer checked (batch prose);
   Coverage by batch; Files not reviewed; then the answer line, the receipt, the cost line, markers.
4. Size fitting (`fit`) drops whole slots by a named list, then cuts row tables. The 422 fallback
   (inline comments refused) renders the same view with a numbered "Details of each finding".
5. An inline finding opens with a table: brand and title, Priority (priority arm), Severity, Area,
   Confidence as red squares (🟥🟥🟥 High, 🟥🟥⬜ Medium, 🟥⬜⬜ Low), a Track record row (and Raised by,
   for a finding only the repository's own prompt raised), then the model's body unchanged.
   Pre-existing and inconclusive findings never open a thread; their rows carry the origin word.
6. With the optional ranker on (`WACHIMAN_RANKER=jev`), To consider gains a collapsed "Probably
   minor" sub-section; the eight-row collapse counts only the main rows, and the 422 details omit them.
7. Notices: a not-reviewed notice is a "What to do" table (Who, Fix, Spent, Provider said; Who and
   Fix branch on subscription token or API key). A $0 refusal (billing, auth, rate limit) carries
   `<!-- wachi:refusal kind=… -->`; when the latest bot review carries it, the next refusal replaces
   that body with one `PUT`, else posts a new review. A rebase with no new changes is one line
   ending `<sub>Wachiman <version></sub>`: no model, no cost, not a counted run.

## Contracts

- **The cost line is the machine contract:** one `<sub>` line starting "<model> via" whose last `$`
  is the run's cost (`readAutoCost`, the spend ceiling); a subscription's estimate note sits before the
  figures. The answer line above it holds no `$`.
- **Never dropped:** status line, glance table, needs-a-person slot, answer line, receipt, cost
  line, hidden markers. Blocker and Fix rows and risk facts are cut row by row only when those
  alone pass the limit, Blockers first, ending "and N more not shown because of GitHub's size limit".
- **Counts add up:** every severity, Info included, in the Findings row with its total; pre-existing
  and needs-investigation after it. A slot holding a Blocker or Fix is visible. Threads are
  paginated; a failed page reads "earlier threads not counted", never a clean lead.
- **The model never reads the table:** `openBotThreads` rebuilds the one-line label for
  `threads.json`; `parseLabel`/`parseInlineTable` read both the table and the old line.
- **Untrusted text is escaped:** titles, paths, provider error text and needs-a-person text go through
  `escapeCell` in a cell and `sanitiseMarkdown` elsewhere (defusing HTML comments, Markdown images,
  HTML media/embed tags, and `@mentions` unconditionally with U+200B while keeping normal `[text](url)`
  links and dotted-host URLs intact).
- **Goldens hold the format:** one file per scenario in `src/review-format/fixtures/`, byte for byte
  (`WACHI_UPDATE_GOLDEN=1 bun test src/review-format/render.test.ts`), with real pre-change bodies
  (`legacy-*`) read back by every reader. Unseen inputs render a safe fallback, never throw or drop a
  finding or the cost line.

## Decisions

- **A view model renders the comment; the model never writes layout.** Risk level and grade must not
  come from the model ([risk map](risk-map.md), [PR Confidence](pr-confidence.md)), counts would
  drift, and output tokens would grow. A format change never moves the model: prompt, schema and
  call count are unchanged, so a review costs the same. *Rejected:* the model filling a template.
  *Reopen when:* (proposed) a format needs data only a model call can give.
- **Fixed slots, a named drop order.** A reader learns where to look once; trimming never takes the
  cost, markers or a Blocker before prose. Order and history: [record](../research/2026-12-12-review-comment-record.md#slots-and-drop-order).
  *Reopen when:* GitHub email or mobile rendering breaks the glance table for most readers.
- **A computed status with one colour, never a verdict.** Only the bold lead carries a colour emoji
  ("🟢 nothing blocks · 🔴 high risk" read as a contradiction); risk is a glance row, not on the
  line. "before merge" only for Blocker (Fix is "to fix in this PR"); no ✅, since a green check
  reads as approval. The clean lead "Wachiman found nothing to fix" says what the reviewer did and
  needs no open bot thread and no pre-existing Fix (either gives "No new findings to fix"); an
  unfinished verifier is named beside it. "Status", not "verdict": `Verdict: correct|wrong` is a person's
  reply that `src/precision.ts` reads.
  *Reopen when:* the owner wants the status to say a PR can merge, which must also change the risk
  map's "not a verdict" rule, PR Confidence and the README's "never approves".
- **Blocker and Fix are listed in the body whatever their anchor;** a skimmer must see what to fix
  without opening threads. A partial review adds a callout with counts per reason and how to ask for
  the rest; the paths move to a collapsed slot (one first line once held 52 file names).
- **Re-reviews show only computable numbers** (new findings, unresolved bot threads, replies that
  look addressed), never "fixed". *Rejected:* "2 fixed, 1 still open" (needs a persistent finding
  identity). *Reopen when:* the engine gains one.
- **Locations link to the file and line at the head SHA.** *Rejected:* thread links (no thread URL
  exists when the body is rendered; the 422 fallback has no threads; a second request per review).
  *Reopen when:* the engine gains a persistent finding identity. A displayed name shared by two
  locations shows the shortest distinguishing suffix (`init/run.ts`, `setup/run.ts`; `paths.ts`).
- **The confidence meter is squares:** the owner wants confidence as visible as severity and the labels predictable;
  a filled meter reads without a legend, and squares never read as the 🔴 or 🟠 severity. The brand stays
  first for notification previews; the topic emoji stays inline ([two label axes](../architecture.md#invariants)).
- **The cost stays visible in the `<sub>` line.** *Rejected:* a hidden marker and the footer in
  `<details>` (an older engine, the model reader and the benchmark parser read the line; the owner
  wants cost visible without a click). The versioned line and Run details table are designed, not
  built ([record](../research/2026-12-12-review-comment-record.md#designed-not-built)).
- **Only a $0 refusal is edited in place;** it says who acts, where and what was spent, and keeps the
  replacing run's receipt. *Rejected:* editing every repeated notice (erases spend the ceiling sums
  and the head marker a rebase notice advances). A rebase stays a new one-line review for that reason.
- **Goldens and round-trip tests, not string assertions.** *Reopen when:* a reader of posted comments outside
  this repository and the benchmarks repository cannot follow the format.
- **GitHub-posted model Markdown defuses images, media HTML tags, and `@mentions` unconditionally, while keeping normal links.**
  Markdown image openers (`![`), media/embed HTML tags (`<img>`, `<image>`, `<picture>`, `<source>`,
  `<svg>`, `<video>`, `<audio>`, `<iframe>`, `<embed>`, `<object>`, `<input>`), and `@mentions`
  (including `&#64;`, `&#x40;`, `&commat;`) are defused everywhere with U+200B — including inside code
  blocks and spans, matching `src/fidelity/inert.ts` — so Markdown parser differentials with GitHub's
  renderer cannot bypass the filter. Dotted-host `http(s)://` URLs are skipped by a single-pass matcher
  (stopping before Markdown delimiters `` ` ``, `*`, `~` and shielding only `@` directly after `/`, `?`,
  or an alphanumeric character) so links such as `https://www.npmjs.com/package/@clack/prompts` stay
  clickable while `` `https://a.b/x`@admin ``, `**https://a.b/x**@admin`, and `_https://a.b/x_@admin`
  still defuse `@admin`. Visual rendering stays readable; the trade-off is that text copied from a code
  block or contract path span containing `![`, `<img`, or `@foo` (such as a scoped package path) carries
  U+200B, because sanitising the entire contract line prevents a stray backtick in model prose from
  exposing a model-authored path span. Normal `[text](url)` links stay clickable for docs/RFC citations. `neutralise` stays HTML-comment-only so
  terminal/prompt sinks and the memory-proposal check do not gain invisible characters. *Rejected:*
  emulating GitHub's code-span/fence parser (7 confirmed parser-differential bypasses); stripping all
  external links; mutating `neutralise` globally. *Reopen when:* a phishing link causes an incident,
  copied code with U+200B causes friction, or GitHub strips U+200B before parsing.

## Gotchas

- A layout change needs the benchmarks repository's `scripts/parse.ts` updated in the same release,
  or comparisons with other reviewers break silently.
- An engine older than the inline table, after a rollback, cannot parse it: its verdict statistics
  skip those findings. The spend ceiling is unaffected.
- A title with a newline is flattened to a space in the table, so the rebuilt `threads.json` line
  differs from the old one only there.
- The status is computed at post time; `wachiman pr-state` reads the live PR, so a "questions for
  you" body can still give `done` ([PR state](pr-state.md)).
- An edited-in-place refusal stops adding to the footer's "over N automatic runs"; spend is unaffected.
