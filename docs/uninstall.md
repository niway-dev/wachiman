# Disable and uninstall

Wachiman lives in your repository and your accounts. It is a caller workflow file, one repository
secret and whatever optional files you added. There is no service, account or subscription run by
this project to cancel, and there is no uninstall command, so removing it is ordinary repository
work that you do yourself.

## Stop spending now

Pick the least disruptive of these.

1. **Disable the workflow.** In the repository, open Actions, choose "Wachiman review" in the left
   list, and use the menu to disable it. From a terminal:

   ```sh
   gh workflow disable "Wachiman review" -R <owner>/<repo>
   ```

   Nothing in your files changes, and you re-enable it the same way. A disabled workflow starts no
   new runs for pull requests or comments.
2. **Cancel runs in progress.** Disabling does not stop a run that has started. Cancel it in the
   Actions tab, or run `gh run cancel <run-id> -R <owner>/<repo>`. Model calls that already finished
   are paid. A review is posted only after its last batch, so a run cancelled before that posts
   nothing.
3. **Remove the secret as a brake.** If you cannot disable the workflow quickly, deleting
   `ANTHROPIC_API_KEY` (and `CLAUDE_CODE_OAUTH_TOKEN`, if the caller passes it) makes every run stop at
   `wachiman: Neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set` before any paid call. The runs show red, which is noisy. Disabling is cleaner.

## Remove it

1. **Delete the caller file**, `.github/workflows/wachiman-review.yml` if you used the template's name,
   through your normal change process. Comment-triggered runs use the file on your default branch,
   so `/wachiman` stops when the deletion merges.
2. **Check that nothing waits for the check.** If you made "Wachiman review" a required status check
   in branch protection or a ruleset, remove that requirement first. Otherwise a pull request
   waits for a check that never reports. The review is advisory by design and is not a required
   check unless you made it one.
3. **Delete the secret**, in Settings, Secrets and variables, Actions, or:

   ```sh
   gh secret delete ANTHROPIC_API_KEY -R <owner>/<repo>
   ```

   If you review on a Claude subscription, delete `CLAUDE_CODE_OAUTH_TOKEN` the same way. If other
   workflows use the same secret, keep it. If it is an organisation secret shared with
   many repositories, remove this repository from its access list instead of deleting it.
4. **Revoke the key at the provider if it was only for this.** Deleting the GitHub secret removes
   your repository's copy. It does not make the key invalid: the key keeps working at Anthropic
   until you delete it in the [Anthropic Console](https://console.anthropic.com), where you
   created it. Do this when the key was dedicated to Wachiman, and always if you suspect it leaked.
   Do not delete a key that other tools still use. A subscription token is not in the Console: it
   stays valid for a year after `claude setup-token` made it. To revoke it early, sign out of the
   account's Claude Code sessions or revoke it in the account's settings at claude.ai, and make a new
   one if you still need it.
5. **Remove optional files you no longer need.** Only if nothing else in the repository uses them:
   - `.github/wachiman.md` (or the older `.github/claude-review.md`): the review focus file.
     Nothing else reads it.
   - The pointer block `wachiman init` wrote in `AGENTS.md` or `CLAUDE.md`: the lines from
     `<!-- wachiman:begin -->` to `<!-- wachiman:end -->`, markers included. Delete only those
     lines: the rest of the file is yours, and other tools read it. If `init` created `AGENTS.md`
     and it holds nothing else, delete the file. A `CLAUDE.md` that links to `AGENTS.md` shares
     the block.
   - `.wachiman.yml`, the settings file at the repository root, if `init` wrote it or you added
     one. Nothing but Wachiman reads it.
   - `.github/pull_request_template.md` and `.github/pr-template.json`, only if Wachiman installed
     the PR description template ([pr-template.md](pr-template.md)) and you do not want it.
     Keep them if your team has adopted the template.
   - A second caller that calls `wachiman-memory.yml` (the opt-in memory recorder), and the
     `.wachiman/memory/` entries it or `wachiman memory` recorded, if you do not want to keep
     that memory. See the branches below.
   - Backups: `<file>.bak-<timestamp>` files next to a workflow that `init --force` replaced.
   - `.github/dependabot.yml`: keep it if it also updates other actions, which is its normal use.
     The `github-actions` entry covers every workflow file, so it is rarely safe to delete.
   - A copied install ([setup-copy.md](setup-copy.md)): the `scripts/wachiman/` folder
     (including its `bunfig.toml` and `providers/`), the copied workflow
     `.github/workflows/wachiman-review.yml`, and the decision record you wrote for it.
6. **Confirm it is gone.** In Actions, check that no "Wachiman review" workflow is listed and that new
   pull requests and comments start no run of it. A `gh workflow list -R <owner>/<repo>` that does
   not show it is enough.

## Remove the local command

`wachiman local` and the other local commands are separate from the workflow above.

- **Installed from npm:** `npm uninstall -g wachiman`. `npx wachiman` leaves a copy in npm's
  cache; `npm cache ls wachiman` lists it and `npm cache clean --force` clears the whole cache.
- **Installed from a clone:** `scripts/install-local.sh --uninstall` from the clone removes the
  symlinks that script made (the command and the skills) and nothing else.
- **The skills.** `wachiman skills uninstall` removes the copies `wachiman skills install` made in
  `~/.agents/skills` and each Claude Code `skills` folder, and only the unedited ones it marked.
  Run it before you uninstall the package.
- **Bindings and profiles.** `wachiman project unbind --yes` removes this repository's account
  binding. `wachiman profile remove <name> --yes` removes a profile registration and every binding
  that names it; its directory stays unless you pass `--delete-dir`, which also signs that account
  out on this machine. `wachiman telemetry off` stops the opt-in usage metrics, and
  `wachiman telemetry reset` makes a new installation ID.
- **Wachiman's own data** is in `~/.wachiman` (or `$WACHIMAN_HOME`): `config.json` (profiles and
  project bindings), the [usage log](usage-log.md) (`usage.sqlite`, its `-wal` and `-shm` files and the `usage-spill` folder), the review history if you turned it on (`loop` always writes it), the eval store (`eval.sqlite`, with cached results, judge calls, verdicts and reveal audits), and one `claude-<name>` directory per
  account profile Wachiman created. A profile directory holds that account's `claude` sign-in, so
  deleting it signs that account out on this machine; a profile that points at your own
  `CLAUDE_CONFIG_DIR` is never touched, and neither is a directory you registered. Delete
  `~/.wachiman` only when you want all of this gone.

## What stays behind

- **Comments on past pull requests.** Reviews, inline comments, thread replies and answers stay
  where they were posted, written by `github-actions[bot]`. The engine posts reviews, thread replies and pull request
  comments, and edits some of its own posts in place; [on-your-machine.md](on-your-machine.md)
  lists every write. It never deletes what it posted, and it has no cleanup command. They carry hidden HTML
  comments that markdown does not display: `<!-- wachi:review -->`, `<!-- wachi:finding -->`,
  `<!-- wachi:reply -->`, `<!-- wachi:attempt id=… -->` and `<!-- wachiman sha=… -->`. They do
  nothing once the tool is gone. If you want the comments removed, do it by hand with GitHub's own
  controls, and check GitHub's current documentation for what can be hidden or deleted.
- **Actions history.** Past runs, their job summaries and their logs stay until GitHub's retention
  settings remove them. The logs contain the per-call JSON lines with model cost.
- **A record at the provider.** Anthropic keeps its own usage and billing records for the key's
  calls, under its policies, not this project's.

## What the tool does not create

The review workflow posts reviews, thread replies and pull request comments, and edits some of
its own posts in place. Some optional features write more, and
[on-your-machine.md](on-your-machine.md) lists everything:

- **Memory branches and draft pull requests, only if you used `wachiman memory propose` or the
  opt-in `wachiman-memory.yml` workflow.** They push one commit to the branch
  `wachiman/memory` on `origin` and open a draft pull request. Delete the branch and close the
  pull request by hand. A repository that never used memory has neither.
- **Usage metrics, only if you answered yes.** `wachiman init` or `wachiman telemetry on` lets a
  local review or answer send one usage summary to `usage.wachiman-api.dev`. It never sends from
  GitHub Actions. `wachiman telemetry off` turns it off.
- **A spend ledger, only if you set `ledger_url`.** The workflow then calls the ledger you
  connected, and `wachiman ledger connect` stores a ledger token in `~/.wachiman/ledger/`. Remove
  that folder, and the `ledger_url` input, to stop.
- **No issues, labels or releases.**
- **No GitHub App, webhook or repository setting.** Comments come from the workflow's own token as
  `github-actions[bot]`, so no app was installed. The memory workflow asks you to turn on a
  repository setting yourself ("Allow GitHub Actions to create and approve pull requests"); turn it
  off again if you no longer need it.
- **No account with this project.** Nothing runs on a server of this project unless you opted into
  the usage metrics or a ledger, both above. The only other thing you fetch from the project is the
  workflow and engine code from its public repository on GitHub, at the ref you follow (`v1` or the
  one you pinned). That stops when the caller file is gone.

Your code and pull request text were sent to the model provider while reviews ran, and the provider's
retention is governed by its own terms. Removing Wachiman does not undo that. See
[SECURITY.md](../SECURITY.md) and the [FAQ](faq.md).
