# The npm package: the record behind the decisions

This page keeps the measurements, the failures and the rejected designs behind
[the npm package](../features/npm-package.md): why the package brings its own Bun through a Node
launcher, why there is no Windows executable, and why the Bun floor is 1.4.5.

## What the owner asked for (2026-11-08)

Bun as an installed prerequisite is acceptable on Linux, macOS and Windows; npm installation is
required; a standalone Windows executable is desirable; compiled binaries on every OS are not a
requirement. A draft of 2026-11-08 that proposed per-platform compiled binaries delivered through npm
optional packages became research, not the plan.

## The Windows executable that was abandoned

A Windows `wachiman.exe` (a `bun build --compile` output attached to the GitHub Release) was built next
to the npm package on the branch `feat/windows-exe`
([PR #149](https://github.com/niway-dev/wachiman/pull/149)) and abandoned on 2026-11-09 by the owner's
decision. A compiled executable plus the Node launcher was too much to build, release and keep working:
it meant a second launch path, embedded assets and its own release job. It also showed three failures
that appear only on Windows, none with a confirmed cause:

1. Ctrl-C handling.
2. An `ENOENT` on `config.json.lock`.
3. The evidence step on the golden prompt.

What Windows users need is not an executable but a package that does not ask them to install Bun first.
If a user needs an install without Node, reopening the executable starts from these three failures, and
the tier rule (what "supported" means for that build) is decided then. The `exe` branch of
`src/install-kind.ts` stays in the type, but nothing builds that layout.

A `windows-latest` CI job was also tried and removed by the owner's decision, because it produced
failures unrelated to the product, mostly runner-speed timeouts. Adding a Windows CI job back needs an
owner decision. WSL is an interim option, not a silent replacement of scope.

## Facts read or measured about the `bun` package

- `npm install -g bun` and the official `bun` npm package install a working `bun.exe` through a
  `postinstall` script from per-platform packages (`@oven/bun-<platform>`).
- The package's `bin/bun.exe` is a placeholder that cannot run until that script runs, so an install
  with `--ignore-scripts` leaves a file that exists and does not work (in bun@1.3.4 an empty file that
  cannot be run, `ENOEXEC`).
- npm links every `bin` on POSIX and creates `.cmd` and `.ps1` shims on Windows; either way the launcher
  runs with Node.
- Measured for Bun 1.3.4: the platform download is 23 MB (macOS arm64) to 42 MB (Windows x64) compressed
  and 60 to 115 MB unpacked. Not measured again for 1.4.5.
- The `bun` package is published by oven-sh (maintainers jarred and robobun, repository oven-sh/bun).
- pnpm 10 blocks dependency build scripts by default (documented pnpm behavior, not tested here), which
  is why the `PATH` fallback matters.

## Rejected designs

- **A standalone Windows `wachiman.exe`.** Removes the Node and Bun prerequisites, but adds a second
  launcher, embedded assets and a release job, and showed the three failures above. Too complex for the
  one user need, which is "install without a separate Bun step".
- **Requiring the user to install Bun first.** Simple, and the launcher already found Bun on `PATH`, but
  every Windows user hit a second install and a restart of the terminal. Kept as the fallback, not the
  main path.
- **A launcher that downloads Bun or runs the official installer.** A second network step Wachiman would
  own and have to verify; it would also run code the user did not ask for. The `bun` package does the
  download under npm's own controls.
- **Per-platform compiled binaries delivered through npm optional packages** (the 2026-11-08 draft).
  Costs a six-target matrix, a signing question on two platforms and a second packaging layout. Kept as
  research.
- **`bin` pointing at `src/cli.ts` with a `#!/usr/bin/env bun` shebang.** Works on POSIX; on Windows it
  depends on npm's shim parsing the shebang into a `bun` call, which was not verified and gives no place
  to pass `--no-env-file --config=`. The Node launcher makes the isolation flags explicit and testable.
- **A Node-compatible build.** A bundler, a dependency and a second runtime to test.
- **Retiring the source installer after one release.** Running unreleased source is how the owner
  develops; a public package does not replace it.
- **Accepting a bundled file because it exists.** With `--ignore-scripts` the file exists and cannot run;
  only a successful `--version` proves it runs.

If users without a working bundled Bun become the main support cost (for example, npm blocks
dependency install scripts by default), the options to reconsider are a launcher-side download with a
checksum, or per-platform optional packages.

## The Bun floor: 1.3 to 1.4.5

The floor (`engines.bun`, and a Bun found on `PATH`) rose from 1.3 to 1.4.5, equal to the pinned Bun. On
a Mac with Bun 1.3.14, three SQLite write-lock tests and the notice lock test failed: a second process
wrote while the first held the lock, where 1.4 returns busy. The cause inside Bun 1.3 was not confirmed.
`test/launcher.test.ts` ties `MIN_BUN`, `engines.bun`, `dependencies.bun` and the install line together.
