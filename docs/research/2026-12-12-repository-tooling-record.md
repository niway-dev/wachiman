# Repository tooling check: record

This record holds the design of a check that runs the reviewed repository's own formatters and
linters during `wachiman local`, its evidence and the alternatives weighed. Only its consent rule is
built, and for `--exec`, not for tooling: see [local review](../features/local-review.md#decisions).

## Status

- Designed 2026-11-14 (tracker NIW2-796; the design, `docs/specs/2026-11-14-repository-tooling-check-design.md`, is
  in git history; this record holds all of it).
- Built: the consent rule only, reused by `--exec` with `--trust-head` as the override
  (`checkExecConsent` in `src/exec/sandbox.ts`; `src/local.ts`). A range with no commits since the
  base passes, as designed.
- Not built: the detector, `--run-tooling`, `--no-tooling`, `--fix-format`, the `tooling` result
  field, the "Enforced tooling" prompt section and the Markdown table notice. The prompt still says
  to skip "style a formatter would catch" (`src/engine.ts`, `src/prompt-v2.ts`).
- Because `--fix-format` is not built, the [review loop](../features/review-loop.md#decisions) rule
  "the CLI never edits code" stands with no exception.

## Why

Until then Wachiman ran nothing from the repository it reviews: the model reads files, the engine
reads paths and diffs. A consumer pull request added a Markdown file whose tables were not in the
form the repository's formatter (oxfmt) prints. Wachiman reported nothing: the prompt tells the
model to skip style a formatter would catch, and nothing told it which formatter the repository
enforces. The consumer's CI skipped its format job for a docs-only change, so the first failure was
the pre-push hook, on every branch, after merge
([kaipu-record#617](https://github.com/niway-dev/kaipu-record/pull/617), worked around in
[kaipu-record#636](https://github.com/niway-dev/kaipu-record/pull/636)). Deciding by eye whether
Prettier would rewrite a Markdown table is not something a model does reliably.

### Why the laptop and not Actions

On the laptop the repository's dependencies are installed: the developer pushes from there and the
hooks need them. In Actions the reusable workflow checks the code out and runs the engine; the
consumer's `node_modules` is absent, and fetching tools adds network calls and time to every
review. The prompt section and the table notice are what Actions gets for free. Actions runs no
repository tool (see also `SECURITY.md` and the "head is data" invariant in
[architecture](../architecture.md)).

### The consent rule, in full

Running a repository's formatter or linter runs code from that repository: ESLint flat configs are
JavaScript, a JSON `.prettierrc` or `.oxlintrc.json` can name plugins that load JavaScript, and a
JavaScript config can import any local rule file. A rule keyed on "the config file did not change"
misses a changed plugin or rule file it imports, so the design does not try to decide which files
are code; it keys on whose work it is. On a branch whose commits are all the developer's own, the
tools are the ones their hooks already run. Authorship comes from the author email, which a hostile
branch can forge, and a hostile commit under the developer's own email (pulled or merged in)
passes: the rule stops reviewing a colleague's branch by accident, not a forged author.

## Designed, not built

1. **Detector.** Reads, at the reviewed head, which formatters and linters the repository uses and
   where they are enforced; reading files is free and deterministic, and both later steps need the
   same facts. Coverage: oxfmt (`.oxfmtrc.json`, `.oxfmtrc.jsonc`), Prettier (`.prettierrc*`,
   `prettier.config.*`, a `prettier` key in `package.json`), Biome (`biome.json`, `biome.jsonc`),
   ESLint (`eslint.config.*`, `.eslintrc*`), oxlint (`.oxlintrc.json`). Per tool: config path,
   covered extensions (a built-in table), `proseWrap` where the tool has one, and enforcement in
   `lefthook.yml`, `.husky/*`, `.pre-commit-config.yaml`, `package.json` scripts and
   `.github/workflows/*` steps naming the tool or a script that does. Fixture tests per tool.
2. **Run on the laptop.** `wachiman local` runs the detected tools in check mode on the changed
   files from the checkout root (`--repo-dir`), with its own `node_modules/.bin` (a monorepo binary
   from the root only), configs and plugins. Never installs or fetches. Files passed are working-tree
   paths; a file whose working-tree content differs from the reviewed content (head commit for a
   range, index for `--working-tree staged`, working tree for `--working-tree all`) is listed as
   "not checked: edited since the review".
3. **Consent for tooling.** Default `--base` range and `--working-tree` only; a working-tree review
   checks the branch it sits on. Otherwise the summary says "tooling: not run, the branch has
   commits by others; pass --run-tooling to run it". An unset or empty `user.email` never passes
   (the `--exec` consent check keeps this). Several identities: `--run-tooling`.
   `--no-tooling` turns the step off. Tests: one foreign commit, unset `user.email`, a working-tree
   review on a colleague's branch.
4. **Commands.** Prettier `--list-different` (exit 0 clean, 1 files listed, 2 error); oxfmt
   `--list-different --no-error-on-unmatched-pattern`; Biome `format --reporter=json`; ESLint
   `--format json`; oxlint `--format json`. Every file is passed and the tool applies its own ignore
   files; the engine does not reimplement ignore rules. An undocumented exit code or output is a
   crash: "not checked" with the first stderr line, no finding.
5. **Findings.** A formatter failure is a `fix` finding, topic `rules`, line 0, titled
   "`<tool>` rejects this file", naming where the tool is enforced and the fix command: it breaks
   the hook or CI, so it is not style. A linter error is a `fix` finding only on an added line;
   warnings are dropped (old warnings are not the change's fault). A touched file that already
   failed on the base is still reported, on purpose: a hook formatting changed files fails on it
   too. A tool enforced only in CI is still `fix` (open question 2 below).
6. **Not run.** Not installed, timed out (60 seconds per tool), crashed or refused by consent: one
   summary line, no finding, exit code unchanged. A missing tool shows "not checked", never a pass,
   so local findings depend on what the developer installed and can differ from an Actions review
   of the same commit.
7. **Summary and format.** Every detected tool with its outcome (passed, N files rejected, not
   checked: reason) in terminal and Markdown for both result versions; result version 2 gains an
   additive `tooling` array (schema and formats README). Version 1 consumers see tool findings but
   cannot tell passed from not checked; the docs say to use `--result-version 2`.
8. **`--fix-format`.** Formatter write mode on the failed files only, in the working tree, only when
   the working-tree file equals the reviewed content; prints the changed files; never stages or
   commits. Linters are never auto-fixed. No interactive offer without the flag (`local` is called
   by hooks and agents); the summary prints the fix command. The owner asked for a self-fix.
   Why it would not reopen the review-loop rule: the output is the repository's own tool's, it
   touches only rejected files, refuses files with unreviewed edits, never commits and runs only
   when asked; finding fixes and linter fixes stay with the author or their agent.
9. **Modes.** `loop` skips tooling and never passes `--fix-format`: its stop rule keys line-0
   findings on the file's blob, so any edit would release a formatter finding whether or not it
   fixed the format. `--commit`, `--from` and `--input` skip with "tooling: not run for this mode":
   `--input` has no checkout, and for the other two the review head is not the working tree's.
10. **Prompt.** Actions, and any local review where no tool ran: an "Enforced tooling" section
    (tool, config, where enforced, file types) and the sentence "Skip praise and style the enforced
    formatter fixes silently; a changed file it would reject breaks the hook or CI, so report it"
    replacing "Skip praise, style a formatter would catch". Local with tools run: the section lists
    them and says their results are already reported; detected but not run keeps the new sentence.
    `loop`: neither. Nothing the model reports is dropped by rule. With no tooling detected the
    prompt is byte-identical (test).
11. **Table notice** (Actions and local). For each changed `.md`/`.mdx` file covered by oxfmt or
    Prettier with `proseWrap` other than `never`: a table outside fenced code whose separator cells
    are narrower than their column, or whose rows differ in display width (emoji and East Asian
    wide characters count as two), yields one `consider` finding, topic `rules`, on the table's
    first line, worded the same every time like `adrNotices`. Skipped when the real tool checked the
    file, when the file matches the tool's ignore list or an `overrides` glob (`Bun.Glob`; an
    unreadable pattern skips: a missed notice is cheaper than a false one), or when `proseWrap`
    cannot be read statically (JavaScript config, shared config named by a string). Tests: the
    kaipu-record#617 template is flagged, its oxfmt output is not, nor a table in a code fence, a
    file with `proseWrap: never`, or a file in `.prettierignore`.
12. **Docs.** A page on what is detected and run, the consent rule and `--fix-format`; `--help`
    entries for the three flags; README and `docs/cli.md` gain the one exception to "never edits code".

### Failures it must protect against

1. A changed file the formatter rejects passes with no finding (the incident).
2. Reviewing someone else's branch executes code it added: a JavaScript config, a plugin named in a
   JSON config, a local rule file a config imports.
3. Pre-existing lint in a touched file is reported as the change's.
4. A tool configured but not installed, timed out, crashed or rejecting its own config produces a
   finding instead of "not checked".
5. `--fix-format` rewrites an untouched file, or one with edits the reviewed commit lacks.
6. A file the formatter ignores (`ignorePatterns`, `.prettierignore`, `biome.json` `files`) is
   reported because it was passed explicitly.
7. Checking makes a network call or adds a dependency to Wachiman.
8. The table notice fires on a table the formatter keeps: no Prettier-family formatter covers the
   file, `proseWrap: never` (globally or through `overrides`), an ignored file, a fenced code block,
   or a file the real tool already checked.
9. The prompt section grows the prompt for repositories with no detected tooling.

## Alternatives rejected

- **Prompt only.** Cheap, but judging formatting by eye misses exactly the incident case, and style
  false alarms are what the prompt rule exists to avoid.
- **Fetch the tool at review time (`bunx <tool>@<version>`).** No install needed, but network calls,
  time and a supply-chain surface on every review, and it still needs the pinned version.
- **Reimplement formatter rules.** Prettier's Markdown, CSS and YAML printers are thousands of
  rules; a partial copy disagrees with the real tool. Only the narrow table check is kept.
- **Gate on "the tool's config did not change".** A changed plugin or imported rule file passes it.
- **Run in the review snapshot.** An extracted copy has no `node_modules`, so every tool reads "not
  installed" or resolves plugins from somewhere unchecked (the same reason `--exec` commands fail
  on missing dependencies, [exec](../exec.md)).

## Non-goals

- Type checkers and test runners in the tooling step (bounded test commands later came through
  `--exec`, a separate feature). Linter auto-fix. Installing a missing tool.
- Grading the consumer's CI jobs, including skipping its own format job on docs-only changes
  (kaipu-record NIW2-793).
- A full-repository check: only changed files.
- dprint: its plugins are URLs downloaded on first use, which breaks the no-network rule. Revisit
  when a consumer uses it.

## Open questions

1. Running the tools in Actions through an `install-command` input of the reusable workflow.
   Default: not in this slice; the notice and the prompt cover Actions until a consumer asks.
2. Severity when a tool is enforced only in CI, not in a hook. Default: still `fix`, because a red
   CI job blocks merge as a hook blocks push.

## Reopen when

- A consumer asks for the check in Actions and agrees to install dependencies in the review job.
- Tool run time pushes local reviews past what developers accept before a push.
- A consumer reports the consent rule blocks a normal workflow (this applies to the built `--exec`
  rule too; see [local review](../features/local-review.md#decisions)).

## Evidence

Measured on 2026-11-14: Prettier 3 and oxfmt with default options both print the incident template's
status table padded, rows of about 300 characters, well past the default `printWidth`. Prettier
prints a too-wide table compact only with `proseWrap: never`, which is why the notice reads that
setting.

The template Wachiman itself installs (`wachiman pr-template`, NIW2-776) must already be in
Prettier and oxfmt form and its stamp survive a rewrite (NIW2-795): see
[PR template](../features/pr-template.md).

## Status unclear (owner to confirm)

- Is NIW2-796 still open, or is the tooling check dropped now that `--exec` exists?
- Should the consent bullet move from [local review](../features/local-review.md) to the
  [bounded local execution](../features/exec.md) doc?
