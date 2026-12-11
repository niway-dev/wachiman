# The name, the command words and the internal names: the record

This page keeps the reasons and rejected options behind three invariants in
[architecture.md](../architecture.md): "One public name", "Command words" and "Internal names stay".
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

## The focus file

Rejected: a folder (`.github/wachiman/`) for the focus file. There is one file, and no policy folder is
implemented; a folder is for when there is more than one file to put in it.
