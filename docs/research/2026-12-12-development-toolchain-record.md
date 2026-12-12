# Development toolchain: history and numbers

This record backs [development toolchain](../features/development-toolchain.md). It holds why the
toolchain was adopted, the figures from the adoption, the move of every Bun pin to 1.4.5, and the
questions still open.

## Why a toolchain

Before 2026-11-21 the repository had no formatter, no linter and no typecheck: `package.json` ran
only `bun test`. Style was kept by habit and by review. A mistake a linter finds in a second (an
unused variable, an empty `catch`) reached review, and a type error was invisible unless a test
happened to hit it.

When the toolchain was adopted, Bun 1.4.5 (the stable release of 2026-11-19) had `bun fmt` and
`bun check`; `bun lint` first appeared in the canary `1.4.5-canary.20261121.1`. None of the three
had a baseline mode, so adopting them with existing violations meant fixing everything at once or
switching a check off. That is the reason for the ratchet.

## The formatting commit

One commit rewrote about 300 files (11,400 lines added, 4,160 removed) and changed layout only:
each changed script transpiled to the same code before and after, and each changed JSON or YAML file
parsed to the same value. Its SHA is in `.git-blame-ignore-revs` (tracked as NIW2-901); GitHub
honours that file. The pull request was merged with "Create a merge commit", because a squash or
rebase would give the commit a new SHA and leave the entry pointing at nothing. If that ever
happens, remove the dead entry in a follow-up; blame then shows the squash commit.

## Baseline at adoption

The baseline started at 116 lint diagnostics in 50 files and 155 type errors in 46 files. Nine of
the lint diagnostics were places nested deeper than `max-depth` 4. They are real findings, not noise;
each fix lowers the baseline in the same pull request.

## Alternatives in detail

- **Biome.** A good tool in one binary, but a second ecosystem beside Bun: its own config, its own
  rule names, and its own plugin model instead of the ESLint plugin API that Bun's linter and most of
  the ecosystem use.
- **oxlint with oxfmt.** Fast, with a compatible plugin API, but two more binaries to install and
  keep current.
- **ESLint with Prettier.** The most established choice with the most plugins, but a large package
  tree in a repository whose engine has no runtime dependencies beyond the approved list, two
  configuration files, and slower runs.

## Non-goals at adoption

- Changing the Bun consumers receive (later lifted, see below).
- Formatting Markdown, or the files a test compares byte for byte.
- Custom lint rules (possible through the ESLint plugin API; added when an unwanted pattern recurs).
- Type-aware lint rules (`--type-aware`) and `bun test --check`.
- A pre-commit hook.

## Moving to 1.4.5

At adoption the consumer runtime stayed on Bun 1.3.4: the npm `bun` dependency, the launcher, the
CI test shards, and `@types/bun` 1.3.4. On 2026-12-02, with the usage-log work
([design](2026-12-12-usage-log-record.md#the-stage-1-design-section-by-section)), the owner asked for the newest Bun ("no
reason not to"). Every pin moved to 1.4.5: the `bun_version` default of `review.yml`,
`review-platform.yml`, `wachiman-platform.yml` and `templates/caller-workflow.yml`, the npm `bun`
dependency, the CI shards, and `@types/bun`. That met the old reopen condition "consumers move to 1.4
or later" for `fmt` and `check`: the shards and those tools share one Bun, and their `bunx`
indirection can go in a later change. `lint` keeps its canary.

Evidence for the move: the lab that checked the usage store build ran on 1.4.5. The engine's suite
ran on 1.4.5 first: `bun test` (4952 pass, 8 skip, 0 fail), and `fmt:check`, `lint` and `check`
exited 0 at unchanged baselines. The check that the shipped `bunfig.toml` `[fmt]` and `[lint]`
sections are ignored when the engine runs was repeated on 1.4.5 (`test/bun-isolation.test.ts`), and
so was the config-flag check: only `--config=<path>` replaces the head's `bunfig.toml`.

## Status unclear (owner to confirm)

- Is `bun lint` in a stable Bun yet? If so, move the lint pin and drop the canary.
- Should `main` get a required-status-check list with `format`, `lint` and `typecheck`?
- The `bunx` indirection for `fmt` and `check` and the move of `scripts/test-shard.ts` onto
  `bun test --shard --timings` are pending cleanups with no tracker issue found.
