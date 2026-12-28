---
title: PR description template
description: One pull request description template generated from a section catalog, installed with a stamp, and checked against the pull request's own choice of sections, with no model call.
lastVerified: 2026-12-10
paths:
  - src/pr-template
  - templates/pr
  - .github/workflows/pr-template.yml
  - .github/workflows/wachiman-pr-template.yml
---

## What it does

`wachiman pr-template` gives a repository one pull request description template, checks that a
description follows it, and puts a description back in order when it does not. It makes no model
call, so it costs only CI minutes. A repository customizes which sections it uses within limits
Wachiman sets. Usage, every subcommand and the workflow inputs are in
[pr-template.md](../pr-template.md); this page keeps the rules behind them.

## How it works

1. The template is rendered from the shipped catalog `templates/pr/sections.json` plus the
   repository's choice in `.github/pr-template.json` (`add`, `drop`, `custom`, `preamble`); without
   the JSON, the default. The Markdown and the checker's rules come from the same entries.
2. `install` writes `.github/pull_request_template.md` with a stamp (catalog version, sha256 of the
   normalized body); `status` reports `missing`, `unmanaged`, `edited-by-hand`, `current`,
   `outdated` or `invalid`. An unmanaged file is adopted: known parts are replaced, unknown rows and
   sections become custom entries, the rest goes to `preamble`, with a backup and a report.
3. `check` renders the template (never reads the installed Markdown) and checks required sections,
   the Risk row against a floor computed from the diff, the footer, and on every description
   `breaking-change`, `release-directive` (release-please override markers and version footers) and
   `adr-bare-number`. `format` reorders; `risk` prints the floor; `strip`
   drops guide comments and the stamp.
4. CI: the reusable `.github/workflows/pr-template.yml` runs `check`, an opt-in `format` and a
   `/format-pr` command, checking out only the engine and needing no secret.

## Contracts

- **Locked sections come from Wachiman:** the Risk row, `## Needs you`, the Wachiman block and the
  footer are required whatever the JSON says. A JSON that drops a locked or any other required
  section, or reuses a locked name in a custom entry, is a configuration error (exit 2; `invalid` in
  `status`).
- **The risk floor only rises:** Wachiman's rules set it; `.github/pr-risk.toml` adds patterns that
  can raise it and never lower it. It is read at the merge base for a file and from the base branch
  for `--pr`, never from the working tree or the head. A changed path that cannot be read counts as
  High.
- **An invalid head JSON fails the check:** one that does not parse, names an unknown section or
  drops a locked one exits 2. The check never falls back to the base or the default.
- **A changed template announces itself:** when the pull request changes `.github/pr-template.json`,
  the first output line is `checked against the template in this pull request`, followed by what
  the base version (or the default) would have reported differently.
- **`format` never loses text:** it moves units and adds missing required headings empty; a guard
  throws if a line would be lost, and ordered input comes back byte-identical.
- **`install` writes files only:** `--commit` is opt-in and commits exactly the files it wrote, with
  hooks, and pushes nothing.

## Decisions

- **Wachiman owns the template and its checker.** The review writes its summary inside the
  description and the fidelity grade judges its claims, so the template shapes what Wachiman reads.
  *Rejected:* keeping the owner's Python checker in a private repository (a consumer cannot run it,
  and Python is not part of the product); a separate public repository for templates (splits the
  contract from the code that reads it). *Reopen when:* someone wants the template without Wachiman.
- **The template is data: a JSON section catalog.** Each entry says its kind, label, guide comment,
  whether it is default, required or locked, and the rule it activates, so a custom template is
  checked like the default. *Rejected:* rules parsed from the Markdown (cannot say what is optional);
  fixed lists in code (a custom template would install but never be checked); GitHub's
  organization default template (reports nothing). *Reopen when:* the catalog cannot express a
  section a repository needs, twice.
- **A pull request is checked against its own JSON, read at its head commit** (`check --pr`; a
  description file is checked against the working tree's JSON). Whoever changes the
  template wants to see the new shape pass in that pull request; locked sections and the base-read
  risk file keep it from removing what matters. This departs from the base-commit rule of
  [repository settings](repository-settings.md) for description format only. *Rejected:* base only
  (a template change can never pass its own pull request); pass if either version passes (hides
  which rules applied); head with nothing locked. *Reopen when:* the check gates a team where author
  and approver differ, or a pull request passes by relaxing its own template unnoticed.
- **The installed Markdown is generated; repository lines live in `preamble`.** One place to edit,
  and `status` can tell outdated from edited. *Rejected:* a marked local block inside the Markdown
  (two places to edit); a three-way merge of the file (conflicts for a generated file).
  *Reopen when:* a repository needs its own lines inside a section, or contributors keep editing the
  Markdown instead of the JSON.
- **The stamp hashes a normalized body.** A Markdown formatter rewrites table padding, separator
  width, blank-line runs, trailing spaces and line endings; with a raw hash one formatter run would
  read as a hand edit and make `install` refuse. Only those differences are ignored, so a changed
  word still counts. The generated Markdown is also what Prettier and oxfmt print by default.
  *Rejected:* a raw byte hash. *Reopen when:* a formatter change other than whitespace is reported
  as an edit.
- **A hand-edited file is replaced only with `--force`, keeping a backup outside the working tree**
  (`<git common dir>/wachiman/backups`), so `--commit` can never stage it; a managed file is
  regenerated without one. *Rejected:* a backup beside the file (a commit could stage it).
  *Reopen when:* contributors lose a hand edit despite the backup.
- **`install` writes files; `--commit` is opt-in and pushes nothing.** Pushing and opening the pull
  request stay with the caller's tooling. *Rejected:* opening the pull request from the command
  (needs an account, a branch and a push). *Reopen when:* callers keep scripting the same push.
- **The template choice is its own file, not a `.wachiman.yml` key.** The template definition is
  content; `.wachiman.yml` holds review settings. *Rejected:* a templates section in
  `.wachiman.yml`. *Reopen when:* `.wachiman.yml` grows a section for templates.
- **The risk rules are a literal port of the earlier checker's**, beside the engine's own risk
  rules, which stay as they are. The two disagree on purpose for now (authentication is High here,
  Medium in the engine; CI workflows the reverse). *Rejected:* unifying with the engine's
  `RISK_RULES` now (the port's tests are the parity contract with the earlier checker).
  *Reopen when:* the engine's risk map becomes the only risk level; then these rules go.

## Gotchas

- **Never write the breaking-change footer literal in a template.** A squash merge copies the
  description, comments included, into the commit body and the release tool cuts a major. Rendering
  (`show`, `install`, `status`) refuses it or a `type!:` anywhere in the template, case-insensitive;
  the check fixtures build the literal at runtime (`src/pr-template/fixtures/check/load.ts`).
  `check` matches the footer case-sensitively in body and commits, and `type!:` on the title only,
  so text that passes `check` can still block `install`.
- **The risk floor reads committed changes only.** Locally, uncommitted edits do not raise it.
- **The Risk row's level is the first level word or emoji in the row**, so a reason written before
  the level can change what is read.
- **`.github/pr-risk.toml` patterns have no default exclude**: unlike the built-in rules, they also
  match docs and tests.
- **Footer placeholders are `{sha}`.** `<sha>` or `<model>` are refused, because GitHub hides them as
  HTML.
- **This repository's own `.github/pull_request_template.md` is still the hand copy without a
  stamp**, so `status` reports `unmanaged` until it is adopted.
