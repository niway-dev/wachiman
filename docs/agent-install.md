# Install Wachiman: the procedure for a coding agent

You are a coding agent, and a person asked you to install Wachiman in their repository. This file is
the one install procedure for agents. The command reference (configure, diagnose, upgrade) is
[agents.md](agents.md); the human walkthrough is [install.md](install.md).

## Before you follow this file

1. Resolve the release tag first (step 2 below: read-only commands, nothing is installed). Then
   read [on-your-machine.md](on-your-machine.md) at that tag and check it against the code at that
   tag. It lists everything Wachiman installs, runs, reads, writes and sends over the network.
2. Give the person your verdict first: what you checked, what you found, and anything you could not
   verify. Keep it short.
3. Follow the rest of this file **only after the person said yes** to that verdict.

If the code does something that page does not list, stop and tell the person. Do not install.

**Skipping the second verdict.** Skip it only if, earlier in this same conversation, you already
gave the person a verdict on this same release's code and they said yes to it. Then use that tag and
version, and start at step 1. Otherwise the gate applies.

Every **Ask** below is a stop. Say what you are about to do, wait for the answer, and do not infer a
yes from an earlier one.

## Rules that never change

- [ ] **Never ask for, read, print or store a key or token.** Not `ANTHROPIC_API_KEY`, not
      `CLAUDE_CODE_OAUTH_TOKEN`, not a sign-in file. You never see the value.
- [ ] Do not unset, export or edit the person's environment variables.
- [ ] Use only flags you saw in `wachiman <command> --help` for the installed version.
- [ ] Do not start a paid review unless the person asks for one.
- [ ] Never merge a pull request and never enable auto-merge.
- [ ] Stage files by name, never `git add -A`.

## What you need

| For | You need |
| --- | --- |
| Both modes | `git`, and Node.js 20 or newer or Bun 1.5.0 or newer (for the CLI) |
| Local | Claude Code (`claude`), signed in. It is the person's own install: get it from the [Claude Code documentation](https://code.claude.com/docs). Do not install it for them |
| Actions | The GitHub CLI `gh`, signed in as an account that can add a secret and a workflow to the repository: step 5b reads the login with `gh api`, and step 6 uses `gh secret` |

## 1. Choose the mode

If the person's request already states the mode (for example "set up local reviews", or "add the
GitHub workflow"), use it and say so in the plan. Do not ask.

Otherwise **Ask** once, in one message: "Do you want Wachiman to review on your machine with your
Claude subscription (local), as a GitHub Actions workflow billed to an API key or a subscription
token (Actions), or both?"

| Mode | What it adds | What it costs |
| --- | --- | --- |
| Local | A binding from this repository to a Claude account in `~/.wachiman`, written by `wachiman setup`. It may download ripgrep 15.2.0 from github.com into `~/.wachiman/bin` when none is found. No GitHub API call, no file in the repository | Uses the person's Claude plan |
| Actions | One caller workflow file in the repository and one repository secret the person adds | Billed to the key or token owner |
| Both | Both of the above | Both |

`wachiman init` writes more than the workflow in every mode, unless told not to: a pointer block in
`AGENTS.md` or `CLAUDE.md` (written without a question when there is no terminal), `.wachiman.yml`
when a repository kind is given, and the PR description template. This procedure runs `init` with
`--no-agent-pointer --no-pr-template` and no kind, so the workflow file is the only file it
writes. Those extras are optional and listed in step 5.

## 2. Resolve the release

Use the latest **stable** release. Never a prerelease or a branch. This step names the version of
the CLI to install and the tag at which to read the docs. The workflow file does not pin that tag:
by default `init` writes the floating major tag `@v1`, which points to the latest stable 1.x
release, so what you read at `<tag>` is what runs today.

```sh
npm view wachiman version
gh release list --repo niway-dev/wachiman --exclude-pre-releases --exclude-drafts --limit 1 --json tagName --jq '.[0].tagName'
```

For a local-only install, the first command is enough. The second needs `gh` (see the table above)
and cross-checks the release tag: it is `v<version>`, the npm version with a `v`. If the two do not
match, report both and **Ask** which to use. Call the result `<tag>` and `<version>` below.

**Exception: the person explicitly asks for the v2 beta.** Then use
`npm view wachiman dist-tags.next` instead to resolve the beta version, install it with
`npm i -g wachiman@next` (or `bun add -g wachiman@next`), and read the docs at its tag: `<version>`
is what the command prints and `<tag>` is `v<version>`, for example `v2.0.0-beta.5`. For an Actions
install, the caller must pin that exact tag, never `@v1` or `@v2`. `init --version` refuses a beta
tag, so in step 5b run `init` without it and then change `@v1` to `@<tag>` on the `uses:` line by
hand. Never choose a prerelease unless the person asks for it;
[Try the v2 beta](local-review.md#try-the-v2-beta) covers the beta install.

## 3. Look at what exists first

These commands change nothing:

```sh
git status --short
git remote            # names only; a remote URL can carry a token, so do not print it
grep -rn "niway-dev/wachiman" .github/workflows 2>/dev/null
ls .wachiman.yml .github/wachiman.md scripts/wachiman 2>/dev/null
wachiman --version 2>/dev/null
```

- [ ] A workflow in `.github/workflows` that already calls `niway-dev/wachiman` is the caller.
      Update it. **Never create a second caller.** Do not use `init --force` for this: it replaces
      the whole file with a fresh one, so every `with:` customization is lost (the old file is kept
      as `<file>.bak-<timestamp>`). Instead:
  - To move an exact pin (`@vX.Y.Z`) to the installed CLI's version, run
    `wachiman upgrade --repo-only`. It rewrites only the ref on the `uses:` line, never commits,
    and leaves an `@v1` caller alone (it already follows every stable 1.x release).
  - Anything else (switch between `@v1` and an exact tag, add the
    `CLAUDE_CODE_OAUTH_TOKEN` line that a caller from before this procedure lacks) is a hand edit.
    Show the diff.
- [ ] A copied install of the engine in the repository (`scripts/wachiman`, see
      [setup-copy.md](setup-copy.md)): report it and **Ask** whether to move to the maintained
      workflow. Do not delete anything on your own.
- [ ] An existing `.wachiman.yml`: keep it. `init` does not overwrite it without `--force`.
- [ ] A dirty working tree: say so, and work on a new branch so nothing of the person's is mixed in.

## 4. Get the CLI

For a local install, or when the person wants the CLI on their machine, show the command, then
**Ask** before running it. It changes the person's global packages.

```sh
npm i -g wachiman@<version>
```

On a machine that uses Bun, `bun add -g wachiman@<version>` is the equivalent. Then run
`wachiman --version` and check it prints `<version>`. If the person already has that version,
skip this step.

For an Actions-only install, the CLI is needed once, to write the workflow file. You may run
`npx wachiman@<version> init ...` in place of `wachiman init ...` in step 5b and install nothing
globally. `npx` runs the package's `wachiman` binary; it was not run against this release, so if it
fails, fall back to the global install. State which of the two you will use in the plan.

Tell the person that installing the package also installs the `bun` package, whose install script
downloads the Bun runtime from the npm registry; it is listed in
[on-your-machine.md](on-your-machine.md#what-installing-adds).

## 5a. Local path

Skip this section if the mode is Actions only.

- [ ] `claude` is installed and signed in: `claude auth status`. If it is not installed or not
      signed in, tell the person (install page above; `claude auth login` is theirs to run).
- [ ] `ANTHROPIC_API_KEY` is **unset** in the shell. Check with `test -z "${ANTHROPIC_API_KEY:-}"`
      and look at the exit code only; never print the variable. If it is set, local runs refuse to
      start. Tell the person, and do not unset it for them.
- [ ] `wachiman profile list --json` shows the accounts on this machine. If `profiles` is empty,
      use their current session (`--profile default`) and say so in the plan. Otherwise the plan
      must name the account, and the person picks one of the listed names or `default`.
- [ ] **The plan, one Ask.** Say: the account the repository will bind to, that this writes only
      `~/.wachiman/config.json` (and may download ripgrep, see step 1), and which optional extras
      you will add (none, unless the person asked). Wait for the yes. Then run:

```sh
wachiman setup --profile <name> --yes --json
wachiman doctor --json
```

For local-only setup use `setup`, not `init`: it writes the binding in `~/.wachiman/config.json` and
nothing in the repository. Run `wachiman init --mode local` only when the person asked for one of
the extras below.

`doctor` makes no model call. Report each required check. Do not run `wachiman local` unless the
person asks for a first review; it is a real review that uses their Claude plan.

## 5b. Actions path

Skip this section if the mode is local only.

- [ ] `gh auth status` shows the GitHub account that owns the repository. If it does not, stop and
      tell the person.
- [ ] The operator is the person's GitHub login. Detect it with `gh api user --jq .login` and use
      it. State it in the plan; do not ask for a separate confirmation. If the command fails, **Ask**
      for the login, spelled exactly as on GitHub.
- [ ] Preview, writing nothing (use `npx wachiman@<version>` in place of `wachiman` if you chose it
      in step 4):

```sh
wachiman init --mode github --operator <login> --no-agent-pointer --no-pr-template --dry-run --json
```

- [ ] Check that the plan lists the workflow file only. If it lists anything else, say so.
- [ ] **The plan, one Ask.** Show the dry-run result and ask once: the operator login, the file and
      its action, the ref on the `uses:` line, and the branch name. Say plainly what the ref means:
      `@v1` runs each new stable 1.x release with the person's credentials before they have read
      it, and an exact tag does not. If the person wants to hold one version, add `--version <tag>`
      (an exact release tag or a full commit SHA, never a branch) to both `init` commands. Wait for
      the yes.
- [ ] Create the branch, then run the same command without `--dry-run`:

```sh
git switch -c wachiman-setup
wachiman init --mode github --operator <login> --no-agent-pointer --no-pr-template --json
```

- [ ] Check that **exactly one** workflow file calls `niway-dev/wachiman`, and that its `uses:` line
      ends in `@v1` (or in the `--version` value, or in the beta tag you wrote by hand).

### Optional extras

None is installed unless the person said yes, in the plan Ask. To add one, drop the matching flag
from the `init` commands (and keep the other). In local mode there is no workflow: run
`wachiman init --mode local --dry-run --json` with the flags for the extras wanted (and the
`--no-...` flags for the rest) as the plan, then without `--dry-run`, then `wachiman setup`:

- **Agent pointer** (drop `--no-agent-pointer`): two lines between `<!-- wachiman:begin -->` and
  `<!-- wachiman:end -->` in `AGENTS.md` or `CLAUDE.md` (a new `AGENTS.md` if neither exists). It
  tells agents that reviews use the `wachiman-loop` skill, so **also run `wachiman skills install`**
  when you write it. That command copies three skills into `~/.agents/skills` and each Claude Code
  config directory, outside the repository; say so in the plan.
- **PR description template** (replace `--no-pr-template` with `--pr-template`): installs
  `.github/pull_request_template.md` and can adopt an existing one, with a backup.
- **Repository kind** (`--project-kind monorepo|single`): writes `kind:` in `.wachiman.yml`. Metadata
  only; it never picks an account.

## 6. The credential, which is the person's to add

You do not create the secret. The workflow passes both names, so the person creates **one** of
them and edits no file. Give them the command to run in their own terminal, and say that `gh` will
prompt for the value there.

With an Anthropic API key (billed per token):

```sh
gh secret set ANTHROPIC_API_KEY --repo <owner>/<repo>
```

With a Claude subscription token (billed to the person's plan; see
[install.md](install.md#review-on-a-claude-subscription)). They run `claude setup-token`, signed in
to the account whose plan should pay, then:

```sh
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo <owner>/<repo>
```

If both exist, the token is used. After they say it is done, check the **name** only:

```sh
gh secret list --repo <owner>/<repo>
```

Report whether the name is listed. Never read, print or ask for the value.

## 7. Show the diff and wait

```sh
git status --short
git diff
```

**Ask** this exact question, filled in:

> I changed these files: `<list>`. Do you want me to commit them on branch `<branch>`, push to
> `<remote>`, and open a pull request against `<base>`? You can say yes to all, or only to some.

Do each step only if the person said yes to it. Do not merge, and do not enable auto-merge.

## 8. Final report

Say what is ready and what is still pending, per mode. Do not say "all set" while anything is
pending.

- **Local:** ready when the account is bound and `wachiman doctor` passed. Say which required checks
  passed or failed.
- **Actions:** ready only after the secret exists and the workflow is merged on the default branch.
  Say whether the secret name is listed, which branch holds the change, and the pull request link if
  one was opened.
- **Paid review:** say whether any review ran. If none did, say so plainly: "No review was run, so
  nothing was spent."
- **Not verified:** anything you could not check, including what [on-your-machine.md](on-your-machine.md#what-is-not-verified)
  lists as unverified.

Then tell the person how to see it work, and let them decide:

- **Local:** `wachiman local --repo-dir .` reviews the checked-out branch. It is a real review that
  uses their Claude plan, so run it only if they ask.
- **Actions:** the installing pull request gets the automatic review if it is not a draft and the
  secret exists. `/wachiman review` works once the workflow is on the default branch. What a good
  first run looks like: [install.md](install.md#how-to-tell-it-worked).
