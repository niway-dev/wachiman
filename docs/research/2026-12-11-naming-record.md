# The name, the command words and the internal names: the record

This page keeps the reasons and rejected options behind two invariants in
[architecture.md](../architecture.md), "One public name" and "Internal names stay", and behind the
"Command words" decision in [reviews on push](../features/review-on-push.md#decisions).
How a rename affects callers' `uses:` lines is in the
[distribution record](2026-12-11-distribution-record.md#renames-and-uses-references).

## The name

- "agent-review" described the tool but gave it no identity. "Wachi Reviewer" came next, but "Wachi"
  means nothing to a reader outside Peru. The Peruvian *wachimán* (street watchman) comes from the English
  "watchman" and is pronounced almost the same, so "Wachiman" reads as "a watchman for your repository"
  in both languages and matches the mascot.
- `niway-dev/wachiman` was free on 2026-10-31. A personal GitHub account named `wachiman` exists, but
  nothing here mentions it. `wachi`, `agent-review` and `claude` are also existing GitHub accounts owned
  by other people. An `@` command notifies the account it names in every public repository where it is
  written, which is why the commands are slash commands.
- Rejected: `wachiman-reviewer` as the repository name. Free too, but longer, and `niway-dev/wachiman` was
  not taken, so the suffix bought nothing.

## The brand line and the GitHub App

- Reviews post as `github-actions[bot]`. Its name and avatar do not say which tool wrote a comment, so
  every posted comment starts with `👮 **Wachiman**` (`BRAND`). On an inline finding it is the first cell
  of the table's first row, and `parseLabel` reads the table rows; it is still the start of the one-line
  label that the local sinks print and the model is given.
- Rejected: a GitHub App so comments show the mascot. One App shared by every consumer needs a service
  holding its private key; an App per consumer is installation work for a cosmetic gain. A GitHub App also
  cannot take a name that an account already has, so `@wachi` could not become an App.
- Reopen when someone other than the owner installs the tool and needs comments to show who wrote them
  (revisit a GitHub App together with the trust model), or when the brand line is shown to be noise in a
  review (for example, readers ask to drop it on inline findings).

## The command words

- `/wachiman` is the default because one name on every surface people type means no glossary. Rejected:
  keeping `/wachi` as the default. Shorter, but it is the reason a reader needs a glossary; four more
  letters are not worth a second name. Rejected: `@wachi`, which notifies the owner of the `wachi`
  account.
- Rejected: removing the old command words. A caller pinned to an older release, and any person who types
  `/wachi` by habit, would get a green job that does nothing. Accepting them costs one list entry.
- Reopen when a second person installs the tool and asks for the short command: add it as an alias, not
  as a default. Or when an old command word is shown to collide with another tool in a consumer's
  repository.

## Police names

Decided with the review-depth setting (2026-12-02): product names are police names. `patrol` is the
review, `detective` was the deeper mode (retired in version 2, see [patrol](../features/patrol.md)), a
`K9 unit` is a blind extra call with one task, and the `judge` is the verifier. `squad` was reserved for a
multi-agent review mode; that mode was never built, and the word is now taken by the
[adaptive squad](../features/adaptive-squad.md), which is not a mode but runs inside `patrol`. Research
code names (the experiment labels of the benchmarks) do not appear in the product.

From 2026-12-02 these were to be the only names, in conversation, specs, research notes and the product
(reason: Wachiman is a watchman, and the names explain the mode without a glossary). Older research notes use
internal names, kept readable by this map: a K9 unit was a "lens" or "hunter", the judge was the "verifier",
and an "investigator" was the "impact lookups" call. The `verify` input keeps its name; "judge" is how the
documentation describes it. **investigator** is reserved for a call that looks up who uses a changed
function, and is not used.

Open (owner to confirm): the hunk ledger's JSON names, `hunk_ledger` in the model's answer and
`hunkLedger` in the result, are descriptive rather than police names. Whether a descriptive field name
is acceptable under this rule was raised when the ledger shipped and never answered.

## The focus file

Rejected: a folder (`.github/wachiman/`) for the focus file. There is one file, and no policy folder is
implemented; a folder is for when there is more than one file to put in it.

## Removing the first name

The rename to Wachiman first kept the old name `agent-review` working next to the new one: a
second command, a second mention, a second focus file, the `AGENT_REVIEW_*` variables and the hidden
`<!-- agent-review sha=… -->` signature, so a caller written before the rename would not break.
Those paths were then removed with no fallback. What each old name became is in
[upgrading](../upgrading.md#the-first-name-agent-review).

- **Why.** The owner was the only user, and every caller was one of the owner's own repositories,
  so the compatibility paths protected no one. They cost two names to read in every doc, an alias
  list the engine and three workflow `if:` expressions had to keep in step, and an environment
  prefix naming a name the product no longer had.
- **The prefix had no collision.** `WACHIMAN_HOME`, `WACHIMAN_PROFILE`, `WACHIMAN_DIR` and
  `WACHIMAN_CLAUDE_BIN` already existed; none had an `AGENT_REVIEW_` twin, so moving every
  variable to `WACHIMAN_<NAME>` overwrote nothing.
- **Everything else went with it:** the workflow name, the repository's own caller file, the
  concurrency groups, the scratch directory prefixes, the copy-install folder in the template and
  the migration page, and the partial-review sentence that said "the agent reviewed".
- **Rejected:** keeping aliases with a deprecation notice, as was done for `CLAUDE_REVIEW_*`: with
  one user and no outside caller nobody reads the notice, and the old name stays for no reason.
  Reading the old variables as a fallback for one release: the same reason, and it keeps the prefix
  in `src/config.ts` and the `docs/configuration.md` tables. Keeping a reader for only the old
  signature: it keeps open reviews linked but leaves the old name in the parser regex, and open
  threads are short-lived.
- **Not done:** the hidden `wachi:` signatures and the `claude-review` marker and focus file were not
  renamed; they are another name's fallbacks ("Internal names stay" in
  [architecture.md](../architecture.md)). Consumer repositories were not migrated: the owner updates
  each one when it moves to the release. `CHANGELOG.md`, older specs and records keep the old name as
  history; nothing rewrote them.
- **Reopen when:** a second person or repository outside the owner's is found to depend on an old
  name (add that name back as a documented alias, not a silent fallback); or a consumer pinned to an
  older release reports a lost thread that matters (add a one-time reader for the old signature).
