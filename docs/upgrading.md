# Upgrading, migrating and rolling back

This page is for repositories that call the reusable workflow. If you copied the files into your
repository instead, the copy never updates by itself: see [setup-copy.md](setup-copy.md).

A caller that follows the floating major tag, `@v1` (the default), needs no upgrade: each stable 1.x
release reaches it by itself, and a breaking change ships as v2, which you adopt by editing the line.
The rest of this page is for a caller that holds one version, with an exact tag or a commit SHA.

`wachiman upgrade` ([cli.md](cli.md#upgrade)) updates the CLI on your machine and moves an exact pin in
your caller file to that release. It never commits. It reports a caller on `@v1` as following and leaves
it alone while v1 is the major it installs; on an older major it says to edit the line by hand. It
leaves a pin that is a commit SHA or a branch for you to change by hand. An exact pre-release pin
(`@v2.0.0-beta.N`) is moved like a release tag, to a newer beta or to the stable release.
There is no uninstall command. The version that runs with your key in Actions is whatever your caller
file names. `wachiman doctor` has a `workflow-pin` row that warns when an exact pin is older than the
installed CLI, a pre-release pin included. It treats `@v1` as current while the installed CLI is v1.x, and
warns when the installed major is newer; while the installed CLI is a `2.0.0-beta.N`, it says to pin that exact tag
by hand, because the floating `@v2` tag does not exist until the stable release.

```sh
wachiman upgrade --check        # compare the installed and the latest version, change nothing
wachiman upgrade                # install the latest CLI, then move the pins and print the commit commands
wachiman upgrade --repo-only    # only move the pins, to the installed version
wachiman upgrade --next         # from a CLI with --next, follow the next channel (pre-releases)
```

If a workflow file cannot be read, `upgrade` names it and exits 1, because that file keeps its old pin.

### The update notice

When a release the maintainers marked notable (a benchmark jump, a new major version) is out, `wachiman local`,
`wachiman doctor` and `wachiman status` print a short notice on stderr after they finish, with the release link and
the command to run. It appears at most once a day per release, only on a terminal, and never installs anything.
`wachiman upgrade --check` shows every newer release, notable or not. To silence the notice, pass
`--no-update-check` or set `WACHIMAN_NO_UPDATE_CHECK=1` (`DO_NOT_TRACK`, `CI` and `GITHUB_ACTIONS` turn it off too).
What it asks, and when: [cli.md](cli.md#update-notice) and [on-your-machine.md](on-your-machine.md#who-it-talks-to).

The steps below are the manual route, and the way to review what a new release changes before you commit
the pin.

## Upgrading from v1 to v2

Wachiman 2.0.0 is a breaking release. It turns on the review capabilities that 1.x kept off, removes
settings that 1.x had deprecated, and replaces per-run cost gates with a limit per day. The reasons are in
[the version 2 defaults](research/2026-12-12-repository-settings-record.md#what-version-2-turns-on-and-what-stays-off).
A caller on `@v1` keeps the 1.x behavior until you edit its pin; nothing here reaches it by itself.

**2.0 ships first as a beta.** The releases `v2.0.0-beta.1`, `v2.0.0-beta.2` and so on are published from
`main` as pre-releases until the new defaults are measured; the stable `2.0.0` follows. A beta never moves
`@v1` and never becomes the default of `wachiman init` or of the caller template, and the floating `@v2`
tag does not exist until the stable release. To try a beta, pin its exact tag, and read the
[Releases page](https://github.com/niway-dev/wachiman/releases) for the newest one. The CLI of a beta is on
the npm tag `next`: `npm install -g wachiman@next` (the 1.x `upgrade` has no `--next` flag; a CLI whose
`upgrade --help` lists `--next`, 2.0.0-beta.5 and later, can run `wachiman upgrade --next`). Once on a
beta, plain `wachiman upgrade` follows `next` (`beta.4`, then `beta.5`), moves your exact beta pin with it, and
graduates to `latest` and to the pin `v2.0.0` when the stable release ships. A caller still on `@v1` is told to
edit the line by hand to pin the beta tag, never to `@v2`. Do not point a repository you depend on at a beta.
The 1.x line keeps getting fixes on its own branch ([releasing.md](releasing.md#maintaining-1x-on-releasev1)).

1. **Change the pin** in your caller file from `@v1` to the exact tag of the beta, `@v2.0.0-beta.N`, or,
   once the stable release exists, to `@v2` (or an exact `v2.x.y` tag).
2. **Add `actions: read`** to the caller's `permissions:` (the job that calls `review.yml`). The daily run
   limit counts the repository's pull request runs through the GitHub API with the job's own token.
   The reusable workflow's jobs declare `actions: read`, and a called workflow cannot hold a permission its
   caller lacks, so **a caller without it fails to start on `@v2`**. This is a breaking change from 1.x.
   The caller template already has it.
3. **Remove the `size_gate_usd` input** from the `with:` block of the caller, if you set one. The input no
   longer exists on `@v2`, so GitHub rejects the call with "invalid input". `WACHIMAN_SIZE_GATE_USD` as a
   variable is ignored with a notice, and so are the other removed names below.
4. **Read the new defaults** (next table) and turn off what you do not want, with the workflow input, the variable or `.wachiman.yml`. To go back to the 1.x review prompt, set `WACHIMAN_EXP_PROMPT=v1`.
5. **Check your spend limits.** The per-run budgets are now safety fuses with larger defaults, and a new
   daily run limit is on at 20 automatic runs. See [costs.md](costs.md#the-daily-run-limit).

### What is now on by default

| Capability | v1 default | v2 default | Turn it off |
| --- | --- | --- | --- |
| Model on `claude-code` | Sonnet | `claude-opus-5-6` (needs Claude Code 2.1.354 or later); it costs more per review | `model: claude-sonnet-5-5` |
| `patrol` | One review call per batch | With an Opus model (the default) or Sonnet 5.6: [one reader asking five questions](features/patrol.md#one-reader), with the Context Graph and no squad. With any other model: the lean adversarial prompt, a checked hunk ledger and the squad | `WACHIMAN_EXP_ONE_READER=0`, or `WACHIMAN_EXP_PROMPT=v1` |
| Verifier | off | on, on the default verifier model | the `verify: false` input, or `WACHIMAN_VERIFY=0` |
| Context Graph | off | on | `WACHIMAN_CONTEXT_GRAPH=0` |
| `memory_proposals` | off | on | the `memory_proposals: false` input, or `WACHIMAN_MEMORY_PROPOSALS=0` |
| `review.lockfile_check`, `review.rewritten_assertions`, `review.sibling_conventions` | off | on | set the key to `false` in `.wachiman.yml` |
| `--result-version` | `1` for committed changes | `2` | `--result-version 1` |
| `wachiman local` on the signed-in Codex | needs `WACHIMAN_EXP_LOCAL_CODEX=1` | works with `WACHIMAN_PROVIDER=codex`; the variable is not needed | |
| `budget_usd` / `auto_budget_usd` / `batch_budget_usd` | 3 / 6 / 0.75 | 10 / 20 / 1.5, or 5 a call with an Opus model or Sonnet 5.6 (safety fuses) | set your own |
| `max_daily_runs` | not a setting | 20 automatic runs per repository per UTC day (`0` is unlimited) | the `max_daily_runs: 0` input |

These stay off in v2: `ranker: jev`, `--exec`, `--allow-web-fetch`, `review.comments_point_to_docs`, the
multi-provider ensemble, `pr_confidence` and `--history`.

### What was removed

| Removed | What happens now | Use instead |
| --- | --- | --- |
| The `size_gate_usd` workflow input | The workflow rejects the call | Delete the line |
| `size_gate_usd`, `WACHIMAN_SIZE_GATE_USD`, `CLAUDE_REVIEW_SIZE_GATE_USD` | Ignored, with one notice | `budget_usd` and `auto_budget_usd`, and `max_daily_runs` |
| Every `CLAUDE_REVIEW_<NAME>` variable | Ignored, with one notice naming each | `WACHIMAN_<NAME>` |
| `WACHIMAN_REASONING_EFFORT` | Ignored, with one notice | `WACHIMAN_EFFORT` |
| `mode: detective` and `mode: patrol-v2`, `--mode detective`, `/wachiman detective`, `/wachiman patrol-v2` | Read as `patrol`, with one notice that the word is retired | `patrol` (the default), which now does what `patrol-v2` did |
| `WACHIMAN_EXP_LOCAL_CODEX` | Not needed, and ignored | `WACHIMAN_PROVIDER=codex` |

Detective's K9 calls are not a setting any more. The machinery stays in the engine as an internal
research hook and is not documented or supported.

### The two lines the stable release pull request changes

The caller template and the default pin of `wachiman init` name `@v1` through every beta, because a
test compares them with the package version: a stable version must equal the package major, and a
pre-release such as `2.0.0-beta.1` keeps the previous major (`v1`). The release pull request that
publishes the stable 2.0.0 (the `chore: release 2.0.0` pull request that release-please opens once the beta
configuration is removed, see [releasing.md](releasing.md#pre-releases-of-a-new-major)) makes exactly two
more edits:

- `src/init/options.ts`: `DEFAULT_WORKFLOW_REF = "v2"`.
- `templates/wachiman-review-caller.yml`: `@v1` becomes `@v2`.

Nothing else may follow `@v2` before that release, and no `@v1` consumer is touched by it. The beta
releases do not rewrite the pins in [install.md](install.md), this page or [cli.md](cli.md): they stay on the
latest stable release until the stable 2.0.0.

### Limits you can now set

- `max_daily_runs` (`WACHIMAN_MAX_DAILY_RUNS`, default 20, `0` is unlimited) skips an automatic run when
  the repository already started that many pull request runs today (UTC). A skipped run posts one short
  notice, once a day. An operator's `/wachiman review` and `--force` ignore it, and a failed read of the
  count lets the review run.
- `WACHIMAN_LOCAL_DAILY_BUDGET_USD` caps what `wachiman local` may spend per UTC day, from the usage log.
  Unset means no cap. At the cap a run exits 3 without a call. See [local-review.md](local-review.md).

## What chooses the code that runs

One line in your caller file, usually `.github/workflows/wachiman-review.yml`:

```yaml
jobs:
  review:
    uses: niway-dev/wachiman/.github/workflows/review.yml@v1
```

The part after `@` is the ref. The reusable workflow checks the engine out at the same commit as
the workflow file itself (`job.workflow_sha`), so the workflow and the engine always match. Each run
writes `Engine niway-dev/wachiman@<sha>, run from engine/ ...` into its job summary. To see which
tag that is, compare the SHA with the tag's commit (`v1` for the floating tag, or an exact tag such as
`v1.22.2`):

```sh
git ls-remote https://github.com/niway-dev/wachiman 'refs/tags/v1'
```

The [Releases page](https://github.com/niway-dev/wachiman/releases) lists each release and its tag.

## What each kind of ref gives you

| Ref | What it is | Consequence |
| --- | --- | --- |
| Floating major tag, `@v1` | A tag the maintainer moves to each stable 1.x release. The default and the recommendation ([install.md](install.md)). | Each release, security fixes included, reaches you without a pull request. A release runs with your key before you have read it, and whoever can move the tag changes what runs. A breaking change ships as v2 and needs an edit. |
| Exact tag, `@v1.26.0` | A release tag. The opt-in to hold one version. | Readable in your file. It changes only when you edit the file. See the limits below. | <!-- x-release-please-version -->
| Full commit SHA, `@<40 characters>` | A commit. GitHub accepts it. | Does not depend on any tag rule. Unreadable by itself, so keep the version in a trailing comment, such as `# v1.26.0`. | <!-- x-release-please-version -->

### What an exact tag guarantees, and what it does not

This repository protects `v*` tags with a ruleset that forbids moving or deleting them, with one
exception: a repository admin can bypass it, and the release process itself uses that bypass to move
the floating `v1` tag ([releasing.md](releasing.md)). So `@v1` follows whatever the maintainers move it to.
For an exact pin:

- An exact tag stays where it is only while the ruleset holds and no admin uses the bypass. You
  cannot enforce that from your repository. A commit SHA does not rely on it, which makes it the
  stronger pin against a moved tag.
- Pinning the workflow does not pin everything it uses. `claude_code_version` and `bun_version`
  have defaults inside the workflow at that tag, so a new tag can change them. `model` and `effort`
  default to empty in the workflow, which means "not set here": the value in `.wachiman.yml` at the
  pull request's base commit applies, and without one the engine's built-in default, which a new tag
  can also change. If you pass any of these inputs yourself, your value wins at any tag.
- Claude Code is downloaded when the job runs. The installer checks it against a SHA-256 taken from
  the publisher's manifest, which proves the download is intact but comes from the same place as the
  binary. Pass `claude_code_sha256` to pin the hash yourself
  ([providers/claude-code.md](providers/claude-code.md)).
- The model behind `claude-sonnet-5-5` is run by Anthropic, not by this repository. Its behaviour
  is not part of the pin.
- Anyone who can push a branch to your repository can edit the `uses:` line in it
  ([SECURITY.md](../SECURITY.md)).

## Moving a held version to a new release

This section is for a caller that holds an exact tag or a SHA. A caller on `@v1` skips it: read the
release notes after the tag moves, and use steps 2 and 4 when you want to see what changed.

1. **Read what changed.** Read the release on the Releases page and [CHANGELOG.md](../CHANGELOG.md).
   The changelog lists `feat`, `fix`, `perf`, `revert`, `refactor` and `security` commits. It hides
   `docs`, `test`, `ci`, `build`, `style` and `chore` commits, so a change to a workflow can be
   missing from it. A section named "Security" appears only when a commit used that type.
2. **Compare what runs.** The exact differences in inputs, defaults, permissions and triggers are
   in the workflow and the template. In a clone of this repository:

   ```sh
   git diff v1.4.0 v1.5.0 -- .github/workflows/review.yml templates/wachiman-review-caller.yml
   ```

   Or open `https://github.com/niway-dev/wachiman/compare/v1.4.0...v1.5.0`. Engine defaults are in
   `src/config.ts`. Look for a changed default budget, a new input, a different `permissions` block
   or a changed trigger, because those change what the review costs or what it can touch.
3. **Change the ref** in your caller file to the new tag, through your normal review process.
4. **Check the next pull request.** After the change reaches your default branch, open or ready a
   pull request. Confirm that the job summary names the engine commit you expect and that the
   review footer shows the Claude Code version you expect.

The project's release rule is that a policy change (what reviews ask for, a default budget that
changes cost, a trigger or permission change) is not shipped by moving a tag. It ships as a new
major version or as a pull request to each consumer ([releasing.md](releasing.md)). That is the
maintainer's rule, not something a workflow enforces, so do the comparison above.

### Review on every push (`synchronize`)

Since the release that adds [review on every push](features/review-on-push.md), the templates list `synchronize` and the reusable workflow has
a `review_on_push` input (default `true`). **Bumping the pin alone does not turn this on.** The
trigger lives in your caller file, and a reusable workflow cannot add one. A caller written earlier
lists `types: [opened, ready_for_review]`, so it keeps reviewing only on open and on `/wachiman review`
until you edit it:

```yaml
on:
  pull_request: { types: [opened, ready_for_review, synchronize] }
```

Each push then reviews only the new commits and can spend up to `budget_usd` ([costs.md](costs.md)).
Pass `review_on_push: false` only after you move to a release that has the input: a workflow that is
given an input the pinned release does not declare fails. If you copied the files instead, edit the
`types` list in your copy of the workflow by hand; nothing updates it.

### Answering thread replies without a push (`pull_request_review_comment`)

Since the release that adds [thread replies](features/thread-replies.md), the templates also list `pull_request_review_comment` and the
reusable workflow has a `threads` job, so your reply in a review thread gets an answer without a
push. **Bumping the pin alone does not turn this on**: add the trigger to your caller.

```yaml
on:
  pull_request: { types: [opened, ready_for_review, synchronize] }
  pull_request_review_comment: { types: [created] }
  issue_comment: { types: [created] }
```

Only the `operator`'s replies start the job, and it answers only once the head was reviewed. The
same release adds two inputs, `auto_budget_usd` (default `6` in 1.x, `20` since 2.0.0: the most all automatic runs on one
pull request may spend together; `/wachiman review` is not limited by it) and `threads_budget_usd`
(default `0.25`). **This changes cost behaviour on a pull request with many pushes:** after the budget (`6` in 1.x) of
automatic runs the pushes stop being reviewed and one notice is posted. Raise `auto_budget_usd` in
your caller if that is too low. Pass either input only after you move to a release that has it: a
workflow given an input the pinned release does not declare fails. A copied install must copy the
new `src/` and add the `threads` job from `templates/caller-workflow.yml`.

### Estimates above the run budget are skipped (room gate)

Applies from v1.22.0. A review whose estimate is above the room the
run has (`budget_usd` less the reserves, the ceiling left and the ledger grant, see
[costs.md](costs.md#the-room-gate)) is no longer reviewed in part. It is skipped with one priced comment,
and nothing is spent. With the defaults, an estimate between $3 and $6 used to get a partial review and
is now skipped until you approve a budget.

- `size_gate_usd` / `WACHIMAN_SIZE_GATE_USD` is deprecated and ignored (removed in v2.0.0, see [Upgrading from v1 to v2](#upgrading-from-v1-to-v2)). You can delete it.
- To review the head once, the operator comments `/wachiman review --budget N --head <sha>`, with the
  `N` and the SHA the skip comment prints, up to `approve_max_usd` (default $20).
- To make it routine, raise `budget_usd` in your caller file.

## Dependabot for the caller file

Dependabot is optional, and it is off until you add a configuration file. It matters for callers
pinned to an exact tag or a SHA, because those releases do not arrive on their own. A `@v1` caller
already receives every stable 1.x release; for it, Dependabot only opens a pull request when a new
major such as v2 exists. With the file below, Dependabot opens a pull request when a newer ref
exists:

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

- The update pull request changes the ref in the `uses:` line. For a commit SHA pin, this
  repository's own Dependabot configuration shows that it rewrites the SHA and the trailing version
  comment together.
- `interval: weekly` means up to a week between a release and its pull request. A shorter interval
  is available.
- The entry covers every action in `.github/workflows/`, not only this one.
- The reusable workflow skips pull requests opened by `dependabot[bot]`, so the update pull request
  is not reviewed and costs no model spend.
- Read the release notes and run the comparison above before you merge. Merging is the decision.

"Nothing runs with your key before you merge" holds for the Dependabot pull request because its
review job is skipped. It does not hold for every change to the file. GitHub runs a `pull_request`
workflow from the pull request's own merge result, so a pull request pushed by a person that edits
the `uses:` line runs the new version's review job on that pull request, with your key, before it
merges. Comment-triggered runs use the file on the default branch, so they keep the old ref until
the change merges.

## Switching from the API key to a Claude subscription token

The release that adds `CLAUDE_CODE_OAUTH_TOKEN` changes nothing for a caller that passes only
`ANTHROPIC_API_KEY`: the key stays optional-in-the-workflow, required-by-the-engine, and the run
behaves as before. To move a repository to a subscription, make sure its caller runs that release or a
later one (a caller on `@v1` already does; an exact pin must move up), then:

1. Run `claude setup-token` signed in to the account whose plan should pay.
2. Run `gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo OWNER/REPO` and paste the token at the prompt.
3. A caller made by `wachiman init` from this release on already passes both secrets, so there is
   nothing to edit. A caller written before that passes only the key: add
   `CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}` under `secrets:`.

With both lines in the caller, the token wins and the key never reaches the agent; with neither
secret created, the run fails before any call. To go back, delete the token secret
(`gh secret delete CLAUDE_CODE_OAUTH_TOKEN --repo OWNER/REPO`). Details, costs and the limits of the
route: [install.md](install.md#review-on-a-claude-subscription) and
[costs.md](costs.md#when-the-review-runs-on-a-claude-subscription). Delete the old key in the
Anthropic Console if you no longer need it ([uninstall.md](uninstall.md)).

## Rolling back

Edit one thing: the ref in the `uses:` line of your caller file, to the previous release (an exact
tag or a SHA; from `@v1` this is how you hold a version until a fix release reaches `v1`). Merge it
as you would any change. The previous release is still exactly what it was, unless the tag was moved
(see above), so you do not wait for the maintainer.

Check these as well:

- **Inputs you added.** If the newer release introduced an input and you set it, remove it. GitHub
  is expected to reject a `with:` input that the pinned workflow does not declare; that is GitHub's
  behaviour and was not tested for this page.
- **Inputs you overrode.** An explicit `claude_code_version`, `claude_code_sha256` or `bun_version`
  stays in force at any tag, so rolling the tag back does not roll those back.
- **When it takes effect.** Comment-triggered runs use the file on your default branch, so they
  follow the change as soon as it merges. The automatic review fires on `opened`,
  `ready_for_review` and `synchronize` (a caller that still lists only the first two reviews only on
  those), so an open pull request picks up the change at its next such event, a push included.
- **What stays.** Reviews and comments already posted stay on their pull requests. How a release
  older than v1.2.1 reads reviews that a newer one wrote was not tested for this page, so do not
  roll back past v1.2.1 without checking one pull request.

## Names that changed

| Before | Now | Status |
| --- | --- | --- |
| `CLAUDE_REVIEW_<NAME>` environment variables | `WACHIMAN_<NAME>` | Both read in v1. **Removed in v2.0.0:** the old name is ignored with a notice. In v1 the old one prints `CLAUDE_REVIEW_<NAME> is deprecated; use WACHIMAN_<NAME>.` and loses to the new one. `WACHIMAN_COMMENT_AUTHOR` has no old name. The reusable workflow sets only the new names, so this matters for copy installs and direct CLI use. |
| `.github/claude-review.md` | `.github/wachiman.md` | The old file is read only when the new one is missing, with a warning in the job log. Rename it with `git mv`. |
| `<!-- claude-review sha=… -->` marker | `<!-- wachiman sha=… -->` | Both are read, so pull requests reviewed under the old name keep their incremental state. A marker written by an earlier release under another name is no longer read: such a thread loses its link, and the next review of that pull request starts from the whole diff. |
| Default `mention` `/wachi` (v1.2.0 to the naming release) | `/wachiman` | `/wachi` and `@claude` still start a run and are still read, whatever `mention` is. If you set `mention` yourself, your value stays and `/wachiman` works next to it. |
| The environment variables, the `@` mention, the focus file and the command name of the first releases, and the review marker of those releases | `WACHIMAN_*`, `/wachiman`, `.github/wachiman.md`, `wachiman`, `<!-- wachiman sha=… -->` | Removed with no fallback: nothing reads the old names. [The first name](#the-first-name-agent-review) lists each old name and its replacement. Change them in one pull request before you move to this release. |
| Comments with no brand line | Every posted comment opens with `👮 **Wachiman**` (v1.3.0) | The engine recognises its own comments by hidden signatures and not by this text, so older comments stay valid. |
| A caller that names an earlier repository path in `uses:` | `niway-dev/wachiman/.github/workflows/review.yml` | The project was renamed along the way. The links in [CHANGELOG.md](../CHANGELOG.md) show the earlier names. GitHub does not redirect `uses:` to a renamed repository, so an old path fails with `repository not found` ([GitHub Docs](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)); web URLs and git operations are redirected. Name the current one. |

### The first name, `agent-review`

The tool was first named `agent-review`. Every name below was removed with no fallback and no
notice, so an unchanged old name fails silently:

- **`AGENT_REVIEW_<NAME>` environment variables** are now `WACHIMAN_<NAME>` (for example
  `AGENT_REVIEW_BUDGET_USD` is `WACHIMAN_BUDGET_USD`). An old name is ignored without a message and
  the default applies; for a budget, that is the default budget. Check callers, `.env` files and
  shell profiles.
- **The `agent-review` command** is no longer installed. A script that calls it must call
  `wachiman`.
- **The version check** reads only a package named `wachiman`.
- **The `@agent-review` mention** no longer starts a run; the comment is ignored. Use `/wachiman`.
- **`.github/agent-review.md`** is no longer read. Until it is renamed with
  `git mv .github/agent-review.md .github/wachiman.md`, reviews run without its focus.
- **`<!-- agent-review sha=… -->`** is not read. A pull request whose last review ends with it is
  treated as never reviewed completely: the next push or `/wachiman review` reviews the whole pull
  request again, the `WACHIMAN_AUTO_BUDGET_USD` ceiling starts again from $0 without a message, and
  replies treat that review as not the engine's.
- **The workflow, its concurrency groups and its check names** changed. The `Agent review`
  workflow is now `Wachiman review`, the repository's own caller is
  `.github/workflows/wachiman-review.yml`, and the groups are `wachiman-review-<pr>`,
  `wachiman-review-threads-<pr>` and `wachiman-review-on-demand-<pr>`. A repository that cancels
  runs by group name or requires the old check by name must follow.
- **A copied installation** keeps working from the folder it already has. Only the template and
  the [copy setup](setup-copy.md) name the new default folder, `scripts/wachiman/`.

### Reviews written before signatures

Releases before v1.2.1 wrote reviews and finding comments without hidden signatures. Since v1.2.1
the engine accepts an unsigned review as its own only if it was submitted before 2026-11-01 (UTC)
and comes before the first signed review on that pull request. It accepts an unsigned finding
comment only if it was created before the same date. Any other unsigned item is treated as written
by another workflow in the repository, which also posts as `github-actions[bot]`.

In practice, a pull request last reviewed by a release before v1.2.1, before that date, continues
incrementally. One whose only reviews are unsigned and were posted after that date is reviewed in
full on the next run, because the engine finds no review it trusts.

## Moving from a copied install

Copying the files is a one-time snapshot. A copy made before [review on every push](features/review-on-push.md) reviews only on open; add
`synchronize` to its `pull_request` types, and copy the new `src/` as well (and the
`pull_request_review_comment` trigger and `threads` job for thread replies), because the push review
needs the engine that compares rebased changes. To switch to the reusable workflow, add the caller file
from [install.md](install.md), then remove the copied files listed in [uninstall.md](uninstall.md).
Run only one of the two while you test, or each pull request gets two reviews.
