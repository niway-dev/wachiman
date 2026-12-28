# Contributing to Wachiman

Wachiman is maintained by Cristian Sotomayor ([@csdev19](https://github.com/csdev19)) and published
by NIWAY (Niway S.A.C.) under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`). It is open
source. It is a small project handled on a best-effort basis, with no response-time promise.

## Pull requests are welcome

Outside pull requests are accepted. There is no agreement to sign and no checkbox to tick before
one is reviewed; see [the license of your contribution](#license-of-your-contribution) below.

- Bugs, questions and ideas: open a [GitHub issue](https://github.com/niway-dev/wachiman/issues).
- Security reports: use GitHub's private vulnerability reporting, never a public issue. See
  [SECURITY.md](SECURITY.md).

## Quickstart for your first pull request

1. Pick an issue labeled
   [good first issue](https://github.com/niway-dev/wachiman/labels/good%20first%20issue) and comment on it
   to claim it, so two people do not write the same change.
2. Fork the repository, clone your fork and branch from the current `main`. You need Git, Node 20 or
   later, and Bun 1.5.0 (the version CI uses).

   ```sh
   git clone https://github.com/<you>/wachiman.git
   cd wachiman
   git remote add upstream https://github.com/niway-dev/wachiman.git
   git fetch upstream
   git switch -c fix/short-name upstream/main
   bun install
   ```

3. Run the test file closest to your change before you edit and again after, for example
   `bun run test src/pr-template/check.test.ts`.
4. Before you push, run:

   ```sh
   bun run fmt:check            # `bun run fmt` writes the formatting
   bun run lint
   bun run check
   bun scripts/security-gate.ts
   ```

5. Fill in the pull request template. Save the description to a file outside the checkout and check it
   against your committed changes:

   ```sh
   bun src/cli.ts pr-template check ../pr-body.md --title "fix: short description" --base upstream/main
   ```

If a test or check already fails on your system, run the same command on a clean `upstream/main`. If it
fails there too, say so in the pull request or in an issue, with the command, its output, the commit you
ran it on, your operating system and your Bun version. You do not have to fix it in your pull request.

## Before you write code

- Open an issue first for anything beyond a typo or a documentation fix, so nobody writes a change
  the project will not take.
- Read [docs/pipeline.md](docs/pipeline.md) (how a review runs), [docs/architecture.md](docs/architecture.md)
  (the invariants every change keeps) and the [feature docs](docs/features/). A change that contradicts a
  recorded decision rewrites that decision in place and says why; the evidence and history behind a decision
  are in its record under [docs/research/](docs/research/).

## No contributor license agreement

There is none, and none is needed. Apache 2.0 section 5 settles it:

> Unless You explicitly state otherwise, any Contribution intentionally submitted for inclusion in
> the Work by You to the Licensor shall be under the terms and conditions of this License, without
> any additional terms or conditions.

So opening a pull request against this repository licenses that contribution under Apache 2.0, the
same license the project ships under. This is the "inbound equals outbound" rule. You keep the
copyright to your work, and the patent grant in section 3 travels with it, from you to everyone who
receives the project.

Three consequences worth stating plainly:

- **Nothing to sign.** No CLA, no DCO sign-off, no checkbox. A pull request is not held back for
  paperwork.
- **If you work for someone else**, make sure you have the right to submit the code before you open
  the pull request. Some employment contracts assign what you write; that is between you and your
  employer, and section 5 does not fix it for you.
- **If part of the change is not yours** (code from another project, or generated from a source with
  its own terms), say so in the pull request and name its license, so the project can check that it
  is compatible with Apache 2.0.

[CLA.md](CLA.md) is retired. It is kept only as the historical record of the draft agreement that
applied while releases v1.4.0 through v1.x were published under `FSL-1.1-ALv2`.

## Pull requests

- One behavior per pull request; refactors travel separately.
- Titles follow [Conventional Commits](https://www.conventionalcommits.org/), because releases and
  the changelog are generated from them (see the README, "Commit messages").
- While you work, `bun run test:changed` runs only the test files that import something your branch
  changed. It follows imports, so it misses tests that start the CLI or read a file by path.
- Run `bun run test` (the whole suite, one worker per core; add a path to run one file), `bun run fmt` (writes the formatting), `bun run lint` and `bun run check` before you
  push. The last two compare with `scripts/ratchet-baseline.json`: a change may not add a lint
  diagnostic or a type error, and may remove some (then run `bun run ratchet:update` and commit the
  baseline). The tools run on pinned Bun versions through `bunx`; see
  [development toolchain](docs/features/development-toolchain.md).
- CI runs `bun scripts/security-gate.ts` before the tests, and the tests do not start if it fails. It rejects
  hidden Unicode and lookalike letters in code, symlinks and submodules, and the workflow triggers
  `pull_request_target` and `workflow_run`. When a string needs such a character, write it as an escape
  (`"\u200b"`).
- A change that makes Wachiman send any usage or diagnostic data must: (a) gate it on `usageDataAllowed()` in
  `src/tracking.ts` (never read `doNotTrack()` directly), so a set `DO_NOT_TRACK` always wins over a stored opt-in; (b) be listed in
  `docs/on-your-machine.md` before the release; (c) add an entry for its release version to
  `wachimanDataCollection` in `package.json`, which `wachiman upgrade` prints; and (d) be called out
  in the title of the `feat` commit or pull request that release-please turns into the changelog entry
  (never hand-edit `CHANGELOG.md`; release-please owns it). The key in `wachimanDataCollection` must be the version
  that release will cut, so check it against the release PR before merging and change it if the bump differs.
- A change to the usage log schema is a new migration in `src/usage/schema/migrations`, never an edit
  to one already locked. After you lock it, run `bun scripts/usage-schema-fixture.ts`: it freezes the new
  schema as `test/fixtures/usage/schema-<last migration>.sqlite` and never rewrites an older one.
  `src/usage/upgrade.test.ts` opens every frozen database with your build, so the earlier fixtures check
  that your migration keeps every row and every stored value (compared by the columns each fixture had, so a
  new column is allowed), and it fails while the newest migration has no
  fixture. A migration that rewrites stored values on purpose, such as a backfill, fails it: change the test
  to expect the new values for that column in the same pull request.
- Say whether an AI tool wrote part of the change, and confirm you ran it.
- Do not add a dependency without an issue first. The review engine has none on purpose, and [runtime and dependencies](docs/features/runtime-and-dependencies.md) lists the approved ones and where they may be imported;
  the only runtime dependencies are `chalk`, `@clack/prompts` and `bun`, the first two for the
  terminal screens only. Every dependency has to be compatible with Apache 2.0: a dependency under
  the AGPL, GPL or SSPL conflicts with it. All current dependencies are MIT-licensed.

## Try a change before it is released

`scripts/dev-build.sh` packs your checkout the way a release does and installs it as
`wachiman-dev`, next to the released `wachiman`. Nothing is published.

```sh
scripts/dev-build.sh               # from any branch or worktree; run it again after each change
wachiman-dev --version             # <version>-dev-<commit>, with .dirty when changes are uncommitted
wachiman-dev                       # the interactive launcher, as a user would get it
scripts/dev-build.sh --as-wachiman # the same, and `wachiman` (hooks, skills) runs this build too
scripts/dev-build.sh --uninstall   # removes wachiman-dev and its files; gives `wachiman` back
```

It installs into `~/.local/share/wachiman-dev` and links `~/.local/bin/wachiman-dev`. A failed build
leaves the previous one working. With `--as-wachiman` it also points `~/.local/bin/wachiman` at the
build and saves the link that was there, which `--uninstall` puts back. It reads
the same `~/.wachiman` profiles as `wachiman`, so a review it runs is a real review on your
account, and `wachiman-dev skills install` updates the Wachiman skills it installed before (a copy you edited is
left alone) to this build's version.

## License of your contribution

Your contribution is distributed under the project's license, `Apache-2.0`, by the act of
submitting it (Apache 2.0 section 5). Versions already published keep the license they were
published under: v1.0.0 through v1.3.0 are AGPL v3 or later, v1.4.0 through v1.x are
`FSL-1.1-ALv2`, and v2.0.0 onward is `Apache-2.0`.
