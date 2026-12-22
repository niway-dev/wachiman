# Wachiman for coding agents

You are a coding agent. A person asked you to install, configure, diagnose, upgrade or uninstall Wachiman in a repository. This page tells you how to do that from chat, with explicit commands and no terminal prompt the person cannot see.

**To install, follow [agent-install.md](agent-install.md).** It is the one install procedure for agents, with its gates and the questions to ask. This page is the command reference: what each flag does, how to read `init --json`, and how to configure, diagnose, upgrade and uninstall.

## Rules

- **Ask in chat for every choice you cannot detect.** Do not guess an operator, a mode or an account.
- **Make every command non-interactive.** Give every answer as a flag. Use `--json` where the command has it. Use `--yes` only to skip Wachiman's own confirmations.
- **Never ask for or paste credentials in chat.** The person signs in to Claude in the official flow (`claude auth login`, or the sign-in a profile command opens). The person adds one repository secret in GitHub, `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`. You never see either value.
- **`--yes` or "install it" is not permission to commit, push or open a pull request.** Show the changes and ask before each of the three. Never merge, and never enable auto-merge.
- **Use only flags you saw in `wachiman <command> --help` for the installed version.** An unknown flag is a usage error (exit 2). Do not guess a replacement; read the help again.

## Discovery

Run these first. They change nothing.

```sh
wachiman --version
wachiman init --help
wachiman project show --json     # is this repository bound to an account?
wachiman profile list --json     # which accounts exist on this machine?
wachiman doctor --json           # what a local run would use, and what would fail
```

If `wachiman` is not found, ask the person before installing it globally. It needs Node.js 20 or newer, or Bun 1.5.0 or newer, plus a Claude Code installation (`claude`) for local reviews:

```sh
npm i -g wachiman      # or: bun add -g wachiman
```

To install the v2 beta instead, use `npm i -g wachiman@next` (or `bun add -g wachiman@next`);
plain `wachiman` installs the stable 1.x line. The beta needs Node 20 or later, Git, and a
signed-in agent CLI; see [Try the v2 beta](local-review.md#try-the-v2-beta).

Then run `wachiman --version` again. For the prerequisites of the GitHub side (the `gh` CLI, a secret, permissions, trust), read [agent-install.md](agent-install.md#what-you-need) and [install.md](install.md#before-you-start), and tell the person what applies.

## From each question to a flag

Detect the answer first (the repository, `git remote`, `gh api user --jq .login`, the discovery output). Ask only for what you could not detect. Every row is a question the interactive wizards (`init`, then `setup`) ask.

| Question | Detect first | Flag or command | Default | Effect |
| --- | --- | --- | --- | --- |
| Kind of repository (optional, not part of the install procedure) | Workspaces file, several packages | `--project-kind monorepo\|single` | None without a terminal: the file is left alone | Writes `kind:` in `.wachiman.yml`. Metadata only: it never picks an account. Ask for it only if the person wants the file. "Distributed" has no flag and is not available |
| Where reviews run | Ask | `--mode github\|local\|both` | Required without a terminal | `local` writes no workflow and uses the person's Claude subscription. `github` writes the Actions workflow; runs are billed to an Anthropic API key or a Claude subscription token held in a repository secret. `both` does both |
| Operator (GitHub login) | `gh api user --jq .login`; state it in the plan, no separate confirmation | `--operator <login>` | Required for `github` and `both` | Written into the workflow. Only this person's `/wachiman` comments start a paid run |
| Workflow ref | Nothing | `--version <vX.Y.Z or 40-character SHA>` | The floating major tag `v1` | Written after `review.yml@` in the workflow. Do not ask unless the person wants to hold one version |
| Workflow path | Nothing | `--path <file>` | `.github/workflows/wachiman-review.yml` | A `.yml` or `.yaml` file directly in `.github/workflows/`. Do not ask unless needed |
| PR description template (optional) | Does `.github/pull_request_template.md` exist? | `--pr-template` or `--no-pr-template` | None without a terminal; a terminal asks, default yes | Installs the template (files only). An existing template is adopted and replaced, with a backup. A dry run installs nothing |
| Agent pointer in `AGENTS.md` or `CLAUDE.md` (optional) | The person's wish | `--no-agent-pointer` to skip it | Written in every mode, with no question when there is no terminal | Two lines between `<!-- wachiman:begin -->` and `<!-- wachiman:end -->`. They name the `wachiman-loop` skill, so run `wachiman skills install` when you write the pointer |
| Replace an existing workflow or `kind:` | Does the file exist? | `--force` | Off: a differing file is exit 2 | Replaces after the person agreed. The workflow is first copied to `<file>.bak-<timestamp>` |
| Which Claude account (local, both) | `project show --json`, `profile list --json` | `wachiman setup --profile <name> --yes --json` | Required without a terminal; the profile must already exist | Binds this repository to that account in the Wachiman home (`~/.wachiman/config.json`), never in the repository |
| Use my current Claude session | Person says so | `--profile default` | None | Binds to the person's own `claude` |
| Register a Claude directory the person already uses | `profile list --json` shows `claude-*` directories | `wachiman profile add <name> --config-dir <abs> [--binary <abs>]`, then `setup --profile <name>` | None | Registers that directory in place; Wachiman never writes into it |
| Create a new isolated account | Person asks for it | `wachiman profile create <name>` | `isolated` | Creates `~/.wachiman/claude-<name>` and starts `claude` there. **The person signs in at that screen**, so run it only when they are ready |
| Set up this repository? (standalone `setup`) | Person asked for install | Running `setup --yes` | None | Answered by the command itself |

Choices with no flag:

- **Distributed repository:** not available. Offer `monorepo` or `single`.
- **Signing in to a new account:** the person does it. You cannot pass it as a flag, and you must not read the outcome from the person's credentials.
- **The credential secret:** the person adds it, in their own terminal or in GitHub (Settings, Secrets and variables, Actions). Wachiman never creates it. The generated workflow passes both names, so one is enough and no file is edited:

  ```sh
  # An Anthropic API key (billed per token):
  gh secret set ANTHROPIC_API_KEY --repo OWNER/REPO
  # Or a Claude subscription token: run `claude setup-token` first, signed in to the account whose plan should pay.
  gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo OWNER/REPO
  ```

  `gh` prompts for the value, so it never reaches the shell history. If both secrets exist, the token is used.
- **`model` and `effort` in `.wachiman.yml`:** `init` does not ask. Edit the file only if the person asks, see [configuration.md](configuration.md#the-settings-file-wachimanyml).

## Install

The steps, the gates and the questions are in [agent-install.md](agent-install.md). Do not follow another recipe. In short: it previews with `init --dry-run --json`, asks once for the plan, runs `init` without `--dry-run`, and binds a Claude account with `wachiman setup --profile <name> --yes --json` for `local` and `both`, which `init` never does without a terminal. Check with `wachiman doctor --json`.

## Read the init result

Read the `wachiman.init/1` document that `init --json` prints (the shape below is illustrative, not observed output):

```json
{
  "format": "wachiman.init/1", "ok": true, "mode": "both", "dryRun": false,
  "files": [ { "path": ".github/workflows/wachiman-review.yml", "action": "created" } ],
  "telemetry": "pending",
  "local":  { "status": "pending", "pending": ["wachiman setup --profile <name> --yes ..."] },
  "github": { "status": "pending", "pending": ["add the ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN secret", "commit and open a PR"] }
}
```

- `files[].action` is `created`, `replaced`, `unchanged`, `would-create`, `would-replace` or `refused`; a backup path is listed when one was made. A dry run reports `ok: true` even when a file is `refused`. A refused workflow or `.wachiman.yml` means the real run would stop with exit 2; a refused PR template is reported and the run continues. Report `refused` files to the person; do not retry them with `--force` on your own.
- `local` and `github` each carry a status and a list of pending actions (`not-used` when the mode excludes it). Report them **separately**: local is ready when the account is bound and `doctor` passes; GitHub is ready only after the secret exists and the workflow is merged on the default branch.
- On a usage error, `ok` is `false`, `error` says which flag is missing, and the exit code is 2. Ask the person, then run again.
- `telemetry` is `pending`, `yes`, `no` or `blocked` (`DO_NOT_TRACK`, `WACHIMAN_TELEMETRY` set to `0`, `false`, `off` or `no`, `CI` or `GITHUB_ACTIONS` stops sending). With `pending` the owner was never asked about opt-in usage metrics: relay the question to them ("Share usage metrics? What is sent: [on-your-machine.md](on-your-machine.md#telemetry)") and tell them to run `wachiman telemetry on` in a terminal if they want it. `init --json` stores nothing, and you never answer it or run `telemetry on` yourself: it needs a terminal and refuses without one.
- Running the same command twice is safe: the second run reports `unchanged`.

Never say "all set" while anything is pending. Do not start a paid review to prove it works; `doctor` makes no model call. If the person wants a first review, tell them how ([install.md](install.md#how-to-tell-it-worked)) and let them ask.

## Before you commit, push or open a pull request

`init` wrote files and nothing else. Run `git status`, show the person the diff, then ask this exact question, filled in:

> I changed these files: `<list>`. Do you want me to commit them on branch `<branch>`, push to `<remote>`, and open a pull request against `<base>`? You can say yes to all, or only to some of these.

Do each step only if the person said yes to it. Stage only the installation's files (the paths in `files[]`, plus any template written), by name, never `git add -A`. Do not merge, and do not enable auto-merge.

## Configure

```sh
wachiman project show --json
wachiman profile list --json
wachiman setup --profile <name> --yes --json   # change this repository's account
wachiman project unbind --yes                  # remove the binding
```

Changing the workflow ref, the operator, or the review focus means editing the caller workflow or `.github/wachiman.md`; show the diff first. Settings are in [configuration.md](configuration.md); `.wachiman.yml` holds `kind`, `model` and `effort` only.

## Diagnose and repair

```sh
wachiman doctor --json                 # add --all-profiles to check every account
wachiman doctor --redact-paths         # safe to paste in chat
```

`doctor` exits 1 when a required check fails. Fix the cause it names, then run it again. If `ANTHROPIC_API_KEY` is set in the shell, local runs refuse to start: tell the person, and do not unset their variable for them. For a run that failed in GitHub, follow [troubleshooting.md](troubleshooting.md) and read the failed job log; do not ask for secrets.

## Upgrade

```sh
wachiman upgrade --check               # installed and latest; changes nothing
wachiman upgrade                       # updates the CLI, then moves the pin in this repository
wachiman upgrade --repo-only           # moves the pin only
```

`upgrade` rewrites files and prints the git commands; it never commits. Show the diff and use the question above. Read the release notes first and tell the person what changed: [upgrading.md](upgrading.md).

## Uninstall

There is no uninstall command. Stop spending first (disable the workflow), then remove files and secrets by hand, following [uninstall.md](uninstall.md). Removing the workflow file, deleting a repository secret, or revoking a key are the person's decisions: ask before each. To drop only the local binding, use `wachiman project unbind --yes`; to remove an account, `wachiman profile remove <name> --yes`. A profile directory holds a sign-in, so never pass `--delete-dir` unless the person asks.

## Reference

- [cli.md](cli.md): every command and flag
- [install.md](install.md): requirements, the GitHub secret, how to tell it worked
- [configuration.md](configuration.md): settings and `.wachiman.yml`
- [troubleshooting.md](troubleshooting.md)
- [upgrading.md](upgrading.md)
- [uninstall.md](uninstall.md)
