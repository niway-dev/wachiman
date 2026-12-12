# Name the decision-record directory in `.wachiman.yml`, and stop the edit notice firing on new records

- **Status:** proposed (2026-12-11). Tracker: [#5](https://github.com/niway-dev/wachiman/issues/5) (the directory is not configurable) and [#204](https://github.com/niway-dev/wachiman/issues/204) (the notice fires on added files). One pull request closes both.
- **Lands in:** [repository-settings](../features/repository-settings.md#decisions) (the key) and [finding-sources](../features/finding-sources.md) (the notice). This spec is deleted in the stack's last pull request.

## Summary (one minute)

The engine tells the model "the ADRs in `docs/adr/` hold its decisions", tells it never to report an edit
of a file in `docs/adr/`, and posts its own `info` notice "Edits an accepted decision record" for every
reviewed file under a `docs/adr/` directory. All three assume one directory, and a repository that keeps
its records elsewhere (`docs/decisions/`, `doc/adr/`) can only say so in free text.

This change adds `review.adr_dir` to `.wachiman.yml`: a directory, or a list of them, that replaces
`docs/adr/` in the three places. The setting is read from the base commit like every `review` key, so a
pull request cannot move the directory it is reviewed against. With no setting, the prompts and the notice
are byte-for-byte what they are today.

The notice also learns what the change did to the file. A record the pull request **adds** edits nothing
accepted, so it gets no notice; a record it modifies, renames or removes still does.

## Decisions

| # | Decision | Why | Reopen when | Lands in |
| --- | --- | --- | --- | --- |
| 1 | The directory is `review.adr_dir` in `.wachiman.yml`: a string or a list of repository-relative directories. No workflow input and no environment variable. | Your call. It is review policy, not a spend choice, so it follows `paths` and `review.*`: read from the base commit on every run, in Actions and locally, with nothing to thread through `review.yml`, `review-platform.yml` and every caller template. The file also reaches the local CLI and `--input` files, which an Actions input never would. *Rejected:* `WACHIMAN_ADR_DIR` plus a workflow input (a head commit cannot change either, but each new input is a contract on every consumer's workflow, and local mode would need a third path). | A consumer must set it per run without committing a file. | `docs/features/repository-settings.md` |
| 2 | The default stays `docs/adr/`. Decision sections inside feature docs are not recognised. | Your call. A repository that never set the key sees no change. The notice and the "adr" topic are path-based: a record is a file. A `## Decisions` section lives inside a file that also holds prose, so a path match would post "Edits an accepted decision record" on every edit of that file. *Rejected:* defaulting to a list that includes `docs/features/` (noise on every docs pull request in a repository that has a features folder). | The engine can tell an edit of a `## Decisions` section from an edit of the rest of the file. | `docs/features/repository-settings.md` |
| 3 | This repository's own `.wachiman.yml` is not changed. | Your call. It has no `docs/adr/` since its decisions moved into `## Decisions` sections (decision 2), and pointing `adr_dir` at `docs/features/` would post the notice on every feature-doc edit, which is most documentation pull requests here. The prompt sentence is untrue for this repository, but the instruction files in the base commit already say where decisions live. | Decision 2's reopen signal is met. | none |
| 4 | An added file gets no notice; a modified, renamed or removed one still does. | Source: [#204](https://github.com/niway-dev/wachiman/issues/204). An added record edits nothing accepted. A rename or removal changes an existing record, so the notice stays true. The wording of the notice does not change. *Rejected:* a differently worded notice for an added record: nothing useful to say, and an `info` that opens no thread is still a line in the review. | A consumer asks to be told a record was added. | `docs/features/finding-sources.md` |
| 5 | A file counts as added when its patch is a pure addition (`@@ -0,0 …`), it has no `previous_filename` and no deletions. A file with no patch (binary, or a diff GitHub omitted) is treated as modified. | Your call. `ReviewFile` has no status field, and adding one would change the public review-input format and every connector. The patch says it exactly: GitHub and git both write `-0,0` for a new file. The failure direction is the old behaviour (a notice on a record that was probably new), never a missed notice on an edit. *Rejected:* a new `status` field on `ReviewFile` and in `review-input` v2. | A connector gains a native status for another reason. | `docs/features/finding-sources.md` |
| 6 | The Status line of a record is not read. | #204 leaves it open. A `proposed` record that is edited is still an edit of a record; reading Status needs the file's head content in the notice step. | A consumer reports notices on records still `proposed`. | none |
| 7 | A value that is not a directory path is ignored with a notice and the default applies. | Same rule as every other `review` key: an unreadable setting never aborts the file. Absolute paths, `..` and empty strings are not directories of the repository. | n/a | `docs/configuration.md` |

## Out of scope

- Reading `## Decisions` sections (decision 2) and the Status line (decision 6).
- The repository memory's own use of `docs/adr/` in its seed collection and its examples: it reads decision records by a different rule and has its own settings.
- A way to turn the notice off.

## Behaviour

- `review.adr_dir: docs/decisions` or `review.adr_dir: [docs/decisions, packages/api/adr]`. Each entry is trimmed, `./` and a trailing `/` are removed, and it must stay inside the repository. The directory matches at any depth, as `docs/adr/` does today: `adr_dir: docs/decisions` matches `docs/decisions/0001-x.md` and `packages/x/docs/decisions/0001-x.md`.
- The prompt says "the ADRs in `docs/decisions/` hold its decisions" (several directories join with " and "), and the "adr" topic and the "never report an edit" rule name the same directories. With the default the text is unchanged.
- The setting travels in the review input as `adrDirs` (optional; absent for the default) so a local `--input` file and the Actions path behave alike.

## Acceptance criteria

- AC1. A change that only adds files under `docs/adr/` produces no "Edits an accepted decision record" notice. ([#204](https://github.com/niway-dev/wachiman/issues/204))
- AC2. A change that modifies, renames or removes a file under `docs/adr/` still produces it. ([#204](https://github.com/niway-dev/wachiman/issues/204))
- AC3. A file with no patch is treated as modified. `bun test` covers AC1 to AC3 with no model call.
- AC4. With `review.adr_dir` set at the base commit, the notice, the framing sentence and the "adr" topic text name that directory, in every prompt shape (v1, v2, the shared batch prefix). ([#5](https://github.com/niway-dev/wachiman/issues/5))
- AC5. With no setting, every prompt is byte-identical to the one before this change (the golden prompt fixtures still pass unedited).
- AC6. A bad value is ignored with a notice naming the key; the default applies.
- AC7. `docs/configuration.md` documents the key, and the docs that described the directory as fixed say it is configurable.

## Release

One pull request, no flag. A `feat` (new setting, new behaviour for added records); minor bump through release-please.
