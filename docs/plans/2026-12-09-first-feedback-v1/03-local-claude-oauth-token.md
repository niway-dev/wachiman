# 03 — Support CLAUDE_CODE_OAUTH_TOKEN in local mode and doctor

Priority `P0` · Depends on `02` · Base `release/v1` · Branch `feat/local-claude-oauth-token`

## Problem

On remote/headless machines (SSH, VPS, containers) where developers authenticate Claude Code with `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`), `wachiman local`, `wachiman ask`, and `wachiman doctor` cannot use the token and force creating a separate profile or running interactive browser login.

Verified on `1710ed51`:
- `src/providers/claude-code.ts:140-162` (`buildChildEnv`): allowlists `OAUTH_TOKEN_VAR` (`CLAUDE_CODE_OAUTH_TOKEN`) only when `opts.auth === "oauth-token"`, silently dropping it in local mode (`opts.auth === "subscription"`).
- `src/providers/claude-code.ts:378-381` (`ClaudeCodeProvider.leaksSecret`): checks `process.env[OAUTH_TOKEN_VAR]` only when `this.auth === "oauth-token"`, not when `this.auth === "subscription"`.
- `src/accounts/confirm.ts:108-109,284-289` (`confirmSteps`): `AuthMethod` already includes `"oauth_token"`, but line 284 rejects every `authMethod !== "claude.ai"`.
- `src/local.ts:573-586` (`openLocalSession`): calls `confirmProfile` and builds `ClaudeCodeProvider` with `auth: "subscription"` for `local`, `ask` (`src/local-ask.ts:160`), and `memory seed` (`src/memory/seed-command.ts:343,484`).
- `src/doctor/checks.ts:411-419` (`auth` row): hardcodes `evidence: "signed in with claude.ai; ..."`.
- `src/doctor/checks.ts:431-469` (`environment` row): inspects `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`, and `WACHIMAN_PROFILE`, never `CLAUDE_CODE_OAUTH_TOKEN`. (Note: line numbers in `src/doctor/checks.ts` and `src/doctor/doctor.test.ts` shift down slightly after Issue 02.)
- `test/support/fake-toolchain.ts:27-60` (`fakeToolchain`, `signedIn`): passes `options.env` into `calls`, and calls `tools.auth(options.env.CLAUDE_CONFIG_DIR)`; `signedIn(dir, { authMethod: "oauth_token" })` returns an `oauth_token` status.
- `src/local.test.ts:130-232` (`AuthVariant`, `stubs`, `local`): runs `cli.ts` in a real subprocess (`runCli`) so `process.env` in `ClaudeCodeProvider` sees `extraEnv` cleanly, and records the child env in `r.env()`.
- `docs/features/providers.md` (present on `main`, absent on `release/v1`): its `## Decisions` bullet on the CI subscription token covers CI only; `CLAUDE_CODE_OAUTH_TOKEN` is forwarded to the child only in CI `oauth-token` mode.
- `package.json:33-41`: defines `test`, `check`, `lint`, and `fmt:check` (run `bun run fmt` if formatting new/edited files).

## Scope

In scope:
- Forward non-empty `CLAUDE_CODE_OAUTH_TOKEN` in `buildChildEnv` when `auth === "subscription"` and `opts.configDir === undefined` (the `default` profile); keep stripping it when `opts.configDir` is set (named `managed` or `external` profiles) and in `api-key` mode.
- Guard `process.env[OAUTH_TOKEN_VAR]` in `ClaudeCodeProvider.leaksSecret` in `subscription` mode as well as `oauth-token` mode.
- Accept `authMethod === "oauth_token"` alongside `"claude.ai"` in `src/accounts/confirm.ts`.
- Set `profileNote` in `src/local.ts` when `profile.kind === "default"` and `confirmation.auth.authMethod === "oauth_token"` (never printing the token value).
- Update `src/doctor/checks.ts` `auth` row to report `confirmation.auth.authMethod` and `environment` row to report `CLAUDE_CODE_OAUTH_TOKEN` presence and whether the chosen profile forwards or ignores it.
- Record the decision as one bullet in `## Decisions` of `docs/features/providers.md` (reason, *Rejected:*, *Reopen when:*; set `lastVerified` to the day of the change and keep the file at most 120 lines) and document `CLAUDE_CODE_OAUTH_TOKEN` in `docs/local-review.md`. No ADR is created or amended. `release/v1` has no `docs/features/` yet, so the layer PR creates `providers.md` with the four required sections and only this bullet; `main` already has the file, and the later merge of `release/v1` into `main` keeps `main`'s version and adds the bullet.
- Update existing tests (`src/providers/claude-code.test.ts`, `src/accounts/confirm.test.ts`) and add new tests in `src/providers/claude-code.test.ts`, `src/accounts/confirm.test.ts`, `src/doctor/doctor.test.ts`, and `src/local.test.ts`.

Out of scope:
- Changing `ANTHROPIC_API_KEY` refusal in local mode (`SUBSCRIPTION_KEY_REFUSAL` remains enforced even when `CLAUDE_CODE_OAUTH_TOKEN` is also set).
- Changing CI `api-key` or `oauth-token` modes (`resolveClaudeAuth`, reusable workflows).
- Reading tokens from `~/.claude`, keychains, or adding a `--token` CLI flag.
- Forwarding `CLAUDE_CODE_OAUTH_TOKEN` into named (`managed`/`external`) profiles.

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/providers/claude-code.ts:79-80,131-162,378-381` | Update JSDoc on `OAUTH_TOKEN_VAR` (note it is allowlisted in `oauth-token` mode and in `subscription` mode without `configDir`) and `buildChildEnv`; compute `const forwardToken = token \|\| (subscription && !opts.configDir);`, include `OAUTH_TOKEN_VAR` in `allowed` when `forwardToken`, and skip `OAUTH_TOKEN_VAR` when `value === ""`; update `leaksSecret` (line 380) to check `this.auth === "oauth-token" \|\| this.subscription ? (process.env[OAUTH_TOKEN_VAR] ?? "") : ""`. |
| Modify | `src/accounts/confirm.ts:284-289` | Accept `authMethod === "claude.ai" \|\| authMethod === "oauth_token"`; update rejection message to end `(it needs a claude.ai sign-in or CLAUDE_CODE_OAUTH_TOKEN).`. |
| Modify | `src/local.ts:584-586` | Do NOT import `OAUTH_TOKEN_VAR`; right after `if (!confirmation.ok) throw ...`, add `if (profile.kind === "default" && confirmation.auth.authMethod === "oauth_token") { profileNote = "CLAUDE_CODE_OAUTH_TOKEN (subscription token from environment)"; }`. |
| Modify | `src/doctor/checks.ts:18,411-419,431-469` | Import `OAUTH_TOKEN_VAR` from `../providers/claude-code`; in `auth` row (around line 416 after Issue 02), render ``signed in with ${confirmation.auth.authMethod ?? "claude.ai"}; directory ${confirmation.auth.directory}; ${unobserved}``; in `environment` row, add the `if (env[OAUTH_TOKEN_VAR])` block immediately after the `if (env.WACHIMAN_PROFILE)` block (right before `return`) per Contract below and add `claudeCodeOauthToken: Boolean(env[OAUTH_TOKEN_VAR])` to `detail`. |
| Create or modify | `docs/features/providers.md` | Add one `## Decisions` bullet: the default profile forwards a non-empty `CLAUDE_CODE_OAUTH_TOKEN` in local mode (remote, headless SSH, VPS and container machines authenticate with `claude setup-token`); named profiles strip it to keep their isolation; `ANTHROPIC_API_KEY` stays refused; `confirmProfile` accepts `oauth_token`; `leaksSecret` checks the token value; `doctor` reports presence without printing the value. *Rejected:* forwarding the token to every profile (an ambient shell variable would silently bypass an explicit profile) and failing when both a named profile and the token are set (a hard error for a setup that is only ambiguous). *Reopen when:* a named profile needs its own token. Set `lastVerified` and keep the file within 120 lines. |
| Modify | `docs/local-review.md:170` | Immediately before `### Configure this project` (line 171), add subsection `### Remote or headless machines (CLAUDE_CODE_OAUTH_TOKEN)` explaining: run `claude setup-token` on a machine with a browser, export `CLAUDE_CODE_OAUTH_TOKEN` on the remote host, ensure `ANTHROPIC_API_KEY` is unset, verify with `wachiman doctor`, and run `wachiman local`; note that named profiles (`--profile` / project binding) ignore `CLAUDE_CODE_OAUTH_TOKEN` so they keep using their own `CLAUDE_CONFIG_DIR`. |
| Modify | `src/providers/claude-code.test.ts:716-719,802-822` | Update the line 716 test (`"the key mode and named profiles strip the token, while the default local mode forwards a non-empty token"`) so `buildChildEnv(parent)` (`api-key`) and `buildChildEnv(parent, { auth: "subscription", configDir: "/iso" })` strip `CLAUDE_CODE_OAUTH_TOKEN`, while `buildChildEnv(parent, { auth: "subscription" })` forwards non-empty `CLAUDE_CODE_OAUTH_TOKEN` (including Windows mixed-case `Claude_Code_Oauth_Token`), drops empty `""`, still drops `ANTHROPIC_API_KEY`, and includes `SUBSCRIPTION_ENV`; add test `"the local leak check refuses the token's exact value"` verifying `ClaudeCodeProvider({ model: "m", requireApiKey: false, auth: "subscription" }).leaksSecret` catches `CLAUDE_CODE_OAUTH_TOKEN`; at lines 817–821, update the test title to `"the local mode still refuses a key even when a token is set"` AND pass `{ ANTHROPIC_API_KEY: "sk-ant-x", CLAUDE_CODE_OAUTH_TOKEN: TOKEN }` to `withEnv`. |
| Modify | `src/accounts/confirm.test.ts:145-152` | Remove `"oauth_token"` from the unsupported `test.each` list; add tests `"oauth_token is accepted on the default profile and forwards CLAUDE_CODE_OAUTH_TOKEN"` (`confirmProfile(builtIn, { ...ENV, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, ...)` matches `toMatchObject({ ok: true, auth: { authMethod: "oauth_token", directory: "n/a" } })` and `f.calls[1].options.env.CLAUDE_CODE_OAUTH_TOKEN === "tok"`) and `"named profiles strip CLAUDE_CODE_OAUTH_TOKEN from child env"` (`external()` with default `signedIn()` and `managed` with `signedIn({}, "/wh/claude-personal")` both strip `CLAUDE_CODE_OAUTH_TOKEN` in `f.calls[1].options.env`). |
| Modify | `src/doctor/doctor.test.ts:395-404` | Add test `"CLAUDE_CODE_OAUTH_TOKEN is forwarded on the default profile, ignored on named profiles, and never printed"` using `machine({ auth: (dir) => signedIn(dir, { authMethod: "oauth_token" }) })`: (1) on `default` profile with `CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret"`, `auth` row is `ok` with `signed in with oauth_token`, `environment` row is `ok` with `detail.claudeCodeOauthToken: true` and `"forwards it to claude"`, and `JSON.stringify(report)` does not contain `"sk-ant-oat01-secret"`; (2) create `const dir = temp("claude-work-"); seed(m, { profiles: { "work-a": { kind: "external", configDir: dir, createdAt: "t" } } }); const before = m.calls.length;` and run `m.report({ profile: "work-a" }, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret" })`, asserting `environment` row contains `"ignored"` and all `m.calls.slice(before).filter((c) => c.binary === "claude")` omit `CLAUDE_CODE_OAUTH_TOKEN`; (3) empty `CLAUDE_CODE_OAUTH_TOKEN: ""` gives `detail.claudeCodeOauthToken: false`; (4) on a fresh `machine()` with corrupt `config.json` (`!primary`) and `CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret"`, `environment` row evidence contains `"CLAUDE_CODE_OAUTH_TOKEN is set"` without `"forwards it to claude"`. |
| Modify | `src/local.test.ts:130-145` and end of file | Add `"oauth_token"` to `AuthVariant` (line 130); at the end of the file, add test `"wachiman local runs with CLAUDE_CODE_OAUTH_TOKEN on the default profile and still refuses ANTHROPIC_API_KEY"` (with `{ timeout: 30_000 }` matching other `local()` subprocess tests) using `const token = "sk-ant-oat01-SyntheticLocalToken0123456789";` and `local("ok", [], { CLAUDE_CODE_OAUTH_TOKEN: token }, branchRepo(), "oauth_token")` (subprocess helper, NOT calling `runLocal` directly because `ClaudeCodeProvider` reads `process.env`), asserting `r.code === 0`, `r.env().CLAUDE_CODE_OAUTH_TOKEN === token`, `r.stdout` contains `"CLAUDE_CODE_OAUTH_TOKEN (subscription token from environment)"`, `r.stdout + r.stderr` does not contain `token`, and `const refused = local("ok", [], { CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: "sk-ant-x" }, branchRepo(), "oauth_token")` has `refused.code === 2` and `expect(refused.stderr).toContain(SUBSCRIPTION_KEY_REFUSAL)`. |

Contract:
- `buildChildEnv` (`src/providers/claude-code.ts:140-176`):
  - `const forwardToken = token || (subscription && !opts.configDir);`
  - `allowed` includes `OAUTH_TOKEN_VAR` iff `forwardToken` is true.
  - Inside the loop: `if (key === (windows ? OAUTH_TOKEN_VAR.toUpperCase() : OAUTH_TOKEN_VAR) && value === "") continue;`
  - All other `subscription` behavior (`USER`, `SUBSCRIPTION_ENV`, `ANTHROPIC_API_KEY` stripping, Windows case-insensitive matching) is unchanged.
- `ClaudeCodeProvider.leaksSecret` (`src/providers/claude-code.ts:378-381`):
  - `return leaksKey(texts, process.env.ANTHROPIC_API_KEY ?? "", this.auth === "oauth-token" || this.subscription ? (process.env[OAUTH_TOKEN_VAR] ?? "") : "");`
- `confirmSteps` (`src/accounts/confirm.ts:284-289`):
  - `if (authMethod !== "claude.ai" && authMethod !== "oauth_token") { return fail(\`Profile "${label}" signs in with ${authMethod}, which is unsupported by the local mode (it needs a claude.ai sign-in or CLAUDE_CODE_OAUTH_TOKEN).\`, login); }`
- `doctor` `environment` row (`src/doctor/checks.ts:431-469`):
  - Add block matching `WACHIMAN_PROFILE`'s `!primary` guard:
    ```ts
    if (env[OAUTH_TOKEN_VAR]) {
      if (!primary) notes.push("CLAUDE_CODE_OAUTH_TOKEN is set");
      else if (primary.profile.kind === "default") notes.push("CLAUDE_CODE_OAUTH_TOKEN is set and the default profile forwards it to claude");
      else notes.push("CLAUDE_CODE_OAUTH_TOKEN is set and ignored: the chosen profile uses its own directory");
    }
    ```
  - Never include the value of `env[OAUTH_TOKEN_VAR]` in `evidence`, `fix`, or `detail`.
  - `detail` gains `claudeCodeOauthToken: Boolean(env[OAUTH_TOKEN_VAR])`.

Reuse: `OAUTH_TOKEN_VAR`, `leaksKey`, `buildChildEnv`, `confirmProfile`, `fakeToolchain`/`signedIn`, and `src/local.test.ts`'s `local()` subprocess helper.

| Edge case | Expected behavior |
| --- | --- |
| Both `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` are set locally | Local run is still refused with `SUBSCRIPTION_KEY_REFUSAL`; `doctor` `environment` row is `status: "fail"` |
| `CLAUDE_CODE_OAUTH_TOKEN=""` (empty string) on `default` profile | Treated as absent: not forwarded to child env, `doctor` `detail.claudeCodeOauthToken: false` |
| `CLAUDE_CODE_OAUTH_TOKEN` set while `--profile work` or project binding selects a `managed`/`external` profile | Token is stripped from child env (`opts.configDir` is set); `doctor` notes it is ignored by the chosen profile |
| `CLAUDE_CODE_OAUTH_TOKEN` set while `config.json` is corrupt (`!primary`) | `doctor` `environment` notes `"CLAUDE_CODE_OAUTH_TOKEN is set"` without claiming a profile forwards it |
| Windows mixed-case env var `Claude_Code_Oauth_Token` with `auth: "subscription"` and no `configDir` | Forwarded case-insensitively like `oauth-token` mode; stripped when `configDir` is set |
| Opaque token value (not matching `sk-ant-...`) echoed in model output during local review | `ClaudeCodeProvider.leaksSecret` returns `true` and engine refuses to emit output |
| `wachiman doctor --redact-paths` or `--json` with token set | Token value never appears anywhere in JSON or text output |

Decisions:
- Named profiles strip `CLAUDE_CODE_OAUTH_TOKEN` so explicit profile isolation cannot be silently bypassed by an ambient shell variable (listed for owner in `00-overview.md`; default: strip when `configDir` is set).
- `ANTHROPIC_API_KEY` remains strictly refused in local mode rather than letting the token silently win as in CI, preserving the local mode's no-accidental-API-billing rule (the subscription-mode bullet in `docs/features/local-review.md` `## Decisions`) (settled).

## Acceptance criteria

- [ ] **AC1** (mechanical) `buildChildEnv(parent, { auth: "subscription" })` forwards non-empty `CLAUDE_CODE_OAUTH_TOKEN` (including case-insensitively on Windows), strips empty `""`, strips `ANTHROPIC_API_KEY`, keeps `SUBSCRIPTION_ENV`, and strips `CLAUDE_CODE_OAUTH_TOKEN` when `configDir` is provided or in `api-key` mode — tests in `src/providers/claude-code.test.ts`
- [ ] **AC2** (mechanical) `ClaudeCodeProvider` in `subscription` mode rejects outputs containing the exact `CLAUDE_CODE_OAUTH_TOKEN` value via `leaksSecret` — test in `src/providers/claude-code.test.ts`
- [ ] **AC3** (mechanical) `confirmProfile` accepts `authMethod: "oauth_token"` on `default` profile (and passes `CLAUDE_CODE_OAUTH_TOKEN` in child env), still rejects `api_key`, `api_key_helper`, `third_party`, `unknown`, and strips the token for `external` and `managed` profiles — tests in `src/accounts/confirm.test.ts`
- [ ] **AC4** (mechanical) `doctor` `auth` row reports `signed in with oauth_token` and `environment` row reports `CLAUDE_CODE_OAUTH_TOKEN` (forwarded on `default`, ignored on named profiles, plain note when `!primary`, false on `""`) with `detail.claudeCodeOauthToken` and never prints the token value — tests in `src/doctor/doctor.test.ts`
- [ ] **AC5** (mechanical) `wachiman local` (via the `local()` CLI subprocess helper) completes a review (`code === 0`) with `CLAUDE_CODE_OAUTH_TOKEN` on `default` profile without interactive `claude.ai` login, prints `CLAUDE_CODE_OAUTH_TOKEN (subscription token from environment)` in stdout without leaking the token value, and exits `2` with `SUBSCRIPTION_KEY_REFUSAL` on stderr if `ANTHROPIC_API_KEY` is also set — test `"wachiman local runs with CLAUDE_CODE_OAUTH_TOKEN on the default profile and still refuses ANTHROPIC_API_KEY"` in `src/local.test.ts`
- [ ] **AC6** (judgment) `docs/features/providers.md` `## Decisions` carries one bullet for the local token decision with reason, *Rejected:* and *Reopen when:*, the file is at most 120 lines with `lastVerified` set, no file under `docs/adr/` is created or modified, and `docs/local-review.md` gains the `### Remote or headless machines (CLAUDE_CODE_OAUTH_TOKEN)` subsection before `### Configure this project` — verified by file inspection, `git diff --stat -- docs/adr` (empty) and `bun run fmt:check`

## Verification

```sh
scripts/ci-install.sh
bun test src/providers/claude-code.test.ts src/accounts/confirm.test.ts src/doctor/doctor.test.ts src/local.test.ts
bun test
bun run check && bun run lint && bun run fmt:check && bun scripts/test-shard.ts --check 4
```

Before the fix, the new tests fail because `buildChildEnv(parent, { auth: "subscription" })` omits `CLAUDE_CODE_OAUTH_TOKEN`, `confirmProfile` returns `{ ok: false, stage: "auth" }` for `oauth_token`, and `doctor` `environment` omits `claudeCodeOauthToken`; after it, every command exits `0`.

## Stop and escalate if

- `docs/features/providers.md` already carries a decision about forwarding `CLAUDE_CODE_OAUTH_TOKEN` in local mode on `release/v1` or `main`.
- Any test in `test/provider-isolation.test.ts` or `src/ranker/child-env.test.ts` explicitly forbids `CLAUDE_CODE_OAUTH_TOKEN` in `subscription` mode without `configDir` for a security reason not covered above.
