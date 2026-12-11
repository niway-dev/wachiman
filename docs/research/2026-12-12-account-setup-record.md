# Account setup and onboarding: the record

This page keeps the evidence, the history and the superseded choices behind the onboarding rules in
[account setup](../features/account-setup.md#decisions). It absorbs the CLI readiness plan of 2026-11-10,
which was delivered and then deleted.

## The CLI readiness stack (2026-11-10)

Goal: a person installs Wachiman, runs `wachiman init` inside an existing Git repository, chooses local
reviews, GitHub reviews or both, and leaves knowing what is ready, what still needs action and the exact
next command. Existing scripts keep the same flags, JSON formats and exit codes. "Any project" meant an
existing supported Git worktree, including a subdirectory, a linked worktree, a repository without an origin
and a path with spaces; it did not promise non-Git directories or every operating system. The stack did not
reopen review-engine, verifier, pricing or account-precedence decisions.

Planning pull request: [#162](https://github.com/niway-dev/wachiman/pull/162). Inspection baseline: `1a820af`.
One pull request per readiness gap, ordered so styling built on a stable flow; each layer started from the
one before and carried a Proof table (acceptance criteria, commands, exit codes, evidence; unfinished checks
marked not verified). Automated checks used isolated fixture homes, fake providers and temporary
repositories: no real sign-in, credential read or paid review. All six merged:

| Layer | Pull request | Purpose | Local evidence |
| --- | --- | --- | --- |
| 1 | [#163](https://github.com/niway-dev/wachiman/pull/163) `fix/cli-prompt-editing` | Reliable answer editing | `TERM=dumb` reproduced on Bun 1.3.4 and 1.4.2; corrected fixture: 24 wizard tests pass on both; a real PTY returns `ab` |
| 2 | [#164](https://github.com/niway-dev/wachiman/pull/164) `feat/cli-current-account` | Offer the current Claude session | 48 setup tests pass, including current-session defaults and signed-out repair |
| 3 | [#166](https://github.com/niway-dev/wachiman/pull/166) `feat/cli-onboarding-flow` | One continuous flow from `init` into setup | Local/both integration, early non-Git rejection, subdirectories, linked worktree, cancellation and failure after a completed workflow write |
| 4 | [#167](https://github.com/niway-dev/wachiman/pull/167) `feat/cli-wizard-styles` | Consistent steps and terminal styles | 195 targeted tests pass; before/after local, both and validation output captured; `NO_COLOR`, `TERM=dumb` and pipe fallback tested |
| 5 | [#168](https://github.com/niway-dev/wachiman/pull/168) `fix/cli-setup-next-actions` | Accurate readiness and next commands | 360 targeted tests pass; a real POSIX shell parses special-character paths; local-ready/GitHub-pending and failed-check recovery tested |
| 6 | [#169](https://github.com/niway-dev/wachiman/pull/169) `docs/cli-readiness` | Align `docs/cli.md`, `docs/install.md`, `docs/local-review.md` and the README | Documentation, verification recipe and final checks |

### Ground truth before the stack

- `src/init/` and `src/setup/` already had interactive and flag-driven flows over one numbered readline
  prompter (`src/wizard/prompt.ts`). The setup selector listed registered and discovered profiles and
  offered registration and creation, with no built-in `default` row (`setup --profile default` was a
  separate path).
- `init` handed local setup to `setup`, which then asked again whether to set up the repository.
- `setupLine` in `src/init/run.ts` and `closeSetup` in `src/accounts/commands.ts` put repository paths into
  suggested commands without shell quoting.
- The previous review ran `bun test src/wizard src/init src/setup src/cli-wizards.test.ts
  src/cli-accounts.test.ts src/cli-skills.test.ts` on Bun 1.4.2: exit 1, 195 passed, 1 failed (`a terminal >
  Backspace redraws the line with the question still in front of it`). It used synthetic streams, so it
  was a failing test, not proof of a terminal defect; CI pinned Bun 1.3.4. Layer 1 found the test assumed a
  `TERM`-dependent redraw sequence and corrected the fixture; a real PTY typing `abc`, Backspace, Enter
  returned `ab`.
- `docs/cli.md` still called `src/cli.ts` the npm bin although `package.json` pointed at
  `bin/wachiman.js`; the older implementation plan was no longer in the base.

### Acceptance criteria that shaped the code

- Editing: Enter defaults, invalid-answer retries, Escape, Ctrl-C and EOF behave, cancellation exits 130
  through the command, and suspending for a child process restores terminal ownership.
- Current session: a fresh fixture home selects `default` without registering a profile; Enter selects the
  printed default for a fresh home, an existing binding (including a binding to `default`) and a configured
  default; signed-out or missing Claude gives an accurate recovery instruction; managed and external flows
  and the atomic save still work.
- Flow: local, GitHub and both ask only relevant questions; re-running proposes the current binding and
  never overwrites a workflow without the existing force behavior; linked worktrees and repositories
  without an origin keep their binding identity, and no binding is inferred from a project config file; a
  GitHub API-key secret stays a manual GitHub action, while local reviews use the signed-in account.
- Styles: consistent stage names and an accurate end state; legible defaults and errors in a narrow
  terminal; JSON and dry-run workflow output carry no decoration or prompts; evidence used fixture paths
  and no account secrets.
- Readiness: a failed required doctor check never yields a ready claim and keeps the documented exit
  status; paths with spaces, quotes and shell metacharacters cannot change argument boundaries; account
  failures name the repair command for the selected account; both mode reports local and GitHub readiness
  separately; the summary agrees with persisted state after a decline or a cancel.
- Docs: install docs describe the Node launcher and the bundled Bun; the local guide reaches the first
  review command without inferring a profile directory; GitHub and both-mode guides describe the manual
  secret and pull request actions.

### Review follow-ups and final verification

- The PowerShell quoter escapes the ASCII quote and all four typographic single-quote delimiters of
  PowerShell's tokenizer, covered by literal-contract tests and checked against Microsoft's quoting
  documentation; no native interpreter run. Both mode emits one final GitHub status, account context stays
  under its own stage, redirected stderr gets no readline cursor escapes, and the GitHub and standalone
  setup stage totals have their own assertions.
- The requested Sonnet 5.5 high review could not run (`Claude API rate limit reached`). It is not an
  approval and no substitute reviewer was chosen silently; Wachiman's automatic findings were checked
  against the source and addressed where in scope.
- Runtime head `8a38051cd607bc5d7bdcaaba1d8e35903a621cc2`, pinned Bun 1.3.4, complete suite on a stable tree:
  exit 0, 1502 pass, 8 skip, 0 fail, 1510 tests in 70 files, 236.21 s. The skips are opt-in live-provider,
  harness and GitHub parity checks, not claimed verified. A preliminary run that overlapped source edits was
  discarded. Running npm's `bun.exe` path directly made three fixture checks miss the `bun` command; the nine
  affected tests passed once the pinned binary ran as `bun` from an isolated directory first on `PATH`.
- Package: 77 files, launcher and new wizard helpers included, tests excluded, SHA-256
  `e8e27bd9df960d0cdb0ce84a4521f86dc8b756805ca7df5bbbbca3aedda326d2`; `scripts/verify-package.sh --tarball`
  and its `--without-bun` and `--bundled-bun` variants exited 0 (the bundled check used Bun 1.3.4 with only
  Node on `PATH`). No registry publish. Eight changed Markdown files had zero missing local targets;
  `git diff --check` passed.
- No live sign-in, model-backed review or native Windows run. Captures used scripted input, fixture homes and
  fake account probes: they establish output behavior, not real sign-in or remote GitHub readiness. CI state
  stayed on each pull request.

## Superseded: readline only, no new dependency, no logo

The stack kept readline, numbered input and the dependency policy, and ruled out cursor-driven menus, a new
runtime dependency and an ASCII logo, with "restrained ANSI styling only on a suitable terminal"; rich menus
were to be "a separate decision if the simpler presentation proves insufficient". That decision was taken
later: the terminal screens now run on `@clack/prompts` with `chalk` colors and a mascot intro
(`src/wizard/prompt-fancy.ts`, `src/wizard/style.ts`, `src/wizard/mascot.ts`; the dependency rows are in
[runtime and dependencies](../features/runtime-and-dependencies.md)). The plain numbered session
(`src/wizard/prompt.ts`) remains for non-terminal use. What survived: color is an enhancement, meaning stays
clear without color or Unicode, and `NO_COLOR`, redirected output and `TERM=dumb` give plain text.

## Windows

The standalone Windows executable was abandoned earlier ([npm package record](2026-12-11-npm-package-record.md#the-windows-executable-that-was-abandoned))
and was not a deliverable of this stack. Native PowerShell and Windows were never exercised: Windows
strings are generated, not advertised as validated, and no Windows executable or runtime dependency was
added by the stack.
