# 02 — Report unregistered managed profile directories consistently in doctor and profile add

Priority `P1` · Depends on `01` · Base `release/v1` · Branch `fix/doctor-profile-unregistered-dir`

## Problem

When an unfinished `wachiman setup` creates `$WACHIMAN_HOME/claude-<name>` without writing `config.json` (`src/setup/run.ts:124-138`), two commands contradict each other:
1. `wachiman doctor` prints `✓ config  no config file: no profiles registered`, hiding the unregistered managed directory on disk.
2. `wachiman profile add <name> --config-dir <dir>` fails with `<home>/claude-<name> is the managed directory of a profile named "<name>"; choose another name.`, without explaining that the directory is unregistered or giving the commands to remove (`wachiman profile remove <name> --delete-dir`) or use (`--profile isolated:<name>`) it.

Verified on `1710ed51`:
- `src/doctor/checks.ts:51,82-88` (`DoctorRow.detail`, `realDoctorFs.isDirectory`): `detail` values must be `string | number | boolean | null`; `isDirectory` uses `statSync(p).isDirectory()` (consistent with `src/doctor/run.ts:116`).
- `src/doctor/checks.ts:314-345` (`config` check): inspects `config` only, never `home` or `fs.list(home)`.
- `src/doctor/render.ts:19-20` (`renderRow`): prints the `fix:` line only when `r.status !== "ok"`.
- `src/accounts/profile-list.ts:70-97` (`buildProfileList`): identifies unregistered managed directories as `claude-<name>` subdirectories where `<name>` matches `/^[a-z0-9][a-z0-9-]{0,31}$/` and is not a key of `config?.profiles`.
- `src/accounts/commands.ts:260-271` (`checkNewProfileName`) and `296-325` (`addProfile`): rejects existing `managedDir(home, name)` without checking whether `name` is registered or mentioning `--delete-dir` / `isolated:<name>`.
- `src/accounts/commands.ts:370-377` (`removeProfile`): already supports `wachiman profile remove <name> --delete-dir` for an unregistered managed directory.
- `src/setup/prompt.ts:131,166,168` and `src/setup/run.ts:293`: also call `checkNewProfileName(name, home)` with two arguments.
- `package.json:33-41`: defines `test`, `check`, `lint`, and `fmt:check`.

## Scope

In scope:
- Update the `config` check in `src/doctor/checks.ts` to scan `home` via `ctx.fs` for unregistered `claude-<name>` managed directories (both when `config.kind === "absent"` and when `config.kind === "ok"`), emitting `status: "warn"`, listing their profile names (without the `claude-` prefix) in `evidence`, adding a `fix` hint, and recording `unregistered: <count>` in `detail`.
- Update `checkNewProfileName` and `addProfile` in `src/accounts/commands.ts` to distinguish registered vs. unregistered managed directories on disk and give actionable recovery commands.
- Add tests in `src/doctor/doctor.test.ts` and `src/accounts/profile-commands.test.ts`.

Out of scope:
- Auto-deleting or auto-registering leftover `claude-<name>` directories in `doctor` or `profile add`.
- Changing `wachiman setup` rollback behavior (`src/setup/run.ts`); `src/setup/run.ts:293` stays a 2-arg call because `src/setup/prompt.ts:168` already prevents choosing a registered name before `setup/run.ts` runs.
- Changing `buildProfileList` (`src/accounts/profile-list.ts`) or `profile list` output format.

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/doctor/checks.ts:314-345` | Add module-private helper `unregisteredManagedDirs(home: string, fs: DoctorFs, registered: Record<string, unknown>): string[]` using `fs.list(home)` and `fs.isDirectory(join(home, entry))`; change `config` check `run` signature from `({ config })` to `({ config, home, fs })` and emit `status: "warn"`, `fix`, `evidence`, and `detail.unregistered` when `unregistered.length > 0` (for both `absent` and `ok`), keeping `detail.unregistered: 0` when none exist. |
| Modify | `src/accounts/commands.ts:260-271,296-325` | Extend `checkNewProfileName(name: string, home: string, opts?: { registered?: boolean })` with the exact registered vs. unregistered `UsageError` messages below; in `addProfile`, validate reserved/syntax first and check `loadConfig(home)` only when `existsSync(managedDir(home, name))` per Contract below. |
| Modify | `src/doctor/doctor.test.ts:345-358` | Add tests `"config warns when an unregistered managed directory exists without config.json"` and `"config warns when an unregistered managed directory exists alongside config.json"` asserting `status: "warn"`, `exitCode === 0`, `detail.unregistered`, `evidence` (listing profile name without `claude-`), and `fix`. |
| Modify | `src/accounts/profile-commands.test.ts:163-175` | Immediately after line 174 inside `describe("profile add", ...)`, add test `"refuses an unregistered managed directory with removal/isolated hints and a registered managed directory with registered wording"`: `const h = harness(); const dir = temp("claude-w-");`, create `join(h.home, "claude-taken")` with `mkdirSync(..., { recursive: true })` and assert `h.run(["add", "taken", "--config-dir", dir])` throws matching `"unregistered managed directory"`, `"wachiman profile remove taken --delete-dir"`, and `"--profile isolated:taken"`; then `seed(h, { profiles: { managed1: { kind: "managed", configDir: join(h.home, "claude-managed1"), createdAt: "t" } } })` + `mkdirSync(join(h.home, "claude-managed1"), { recursive: true })` and assert `h.run(["add", "managed1", "--config-dir", dir])` throws matching `"registered profile"` and `"wachiman profile remove managed1 --delete-dir"`. |

Contract:
- Module-private helper in `src/doctor/checks.ts`:
  ```ts
  function unregisteredManagedDirs(home: string, fs: DoctorFs, registered: Record<string, unknown>): string[] {
    return fs
      .list(home)
      .filter((entry) => entry.startsWith("claude-") && fs.isDirectory(join(home, entry)))
      .map((entry) => entry.slice("claude-".length))
      .filter((name) => /^[a-z0-9][a-z0-9-]{0,31}$/.test(name) && !Object.hasOwn(registered, name))
      .sort();
  }
  ```
- `config` check in `src/doctor/checks.ts:314-345`:
  - `const UNREGISTERED_FIX = "run \`wachiman profile list\` to inspect, or \`wachiman profile remove <name> --delete-dir\` to remove an unused one";`
  - `const n = unregistered.length;`
  - `config.kind === "corrupt"`: unchanged (`status: "fail"`).
  - `config.kind === "absent"`:
    - `unregistered.length === 0`: `{ id: "config", level: "required", status: "ok", evidence: "no config file: no profiles registered", detail: { profiles: 0, bindings: 0, unregistered: 0 } }`.
    - `unregistered.length > 0`: `{ id: "config", level: "required", status: "warn", evidence: \`no config file: no profiles registered; ${n} unregistered managed ${n === 1 ? "directory" : "directories"} (${unregistered.join(", ")})\`, fix: UNREGISTERED_FIX, detail: { profiles: 0, bindings: 0, unregistered: n } }`.
  - `config.kind === "ok"`:
    - `unregistered.length === 0`: `{ id: "config", level: "required", status: "ok", evidence: \`${config.path}: ${profiles} profile(s), ${bindings} binding(s)\`, detail: { profiles, bindings, unregistered: 0 } }`.
    - `unregistered.length > 0`: `{ id: "config", level: "required", status: "warn", evidence: \`${config.path}: ${profiles} profile(s), ${bindings} binding(s); ${n} unregistered managed ${n === 1 ? "directory" : "directories"} (${unregistered.join(", ")})\`, fix: UNREGISTERED_FIX, detail: { profiles, bindings, unregistered: n } }`.
- `checkNewProfileName` in `src/accounts/commands.ts:260-271`:
  ```ts
  export function checkNewProfileName(name: string, home: string, opts?: { registered?: boolean }) {
    if (name === "default" || name === DEFAULT_ISOLATED_NAME) {
      throw new UsageError(
        `"${name}" is reserved (${name === "default" ? "the built-in profile" : "the managed profile of that name"}); choose another name.`,
      );
    }
    checkProfileName(name);
    const dir = managedDir(home, name);
    if (existsSync(dir)) {
      if (opts?.registered) {
        throw new UsageError(
          `${dir} is the managed directory of registered profile "${name}"; run \`wachiman profile remove ${name} --delete-dir\` first, or choose another name.`,
        );
      }
      throw new UsageError(
        `${dir} already exists as an unregistered managed directory for "${name}" (for example from an unfinished \`wachiman setup\`); run \`wachiman profile remove ${name} --delete-dir\` to remove it, use \`--profile isolated:${name}\`, or choose another name.`,
      );
    }
  }
  ```
- In `addProfile` (`src/accounts/commands.ts:302-305`):
  ```ts
  const home = wachimanHome(env);
  const { name } = cmd;
  // Validate reserved/syntax first so a corrupt config.json cannot mask a bad profile name.
  if (name === "default" || name === DEFAULT_ISOLATED_NAME) checkNewProfileName(name, home);
  checkProfileName(name);
  const registered = existsSync(managedDir(home, name)) && Object.hasOwn(loadConfig(home)?.profiles ?? {}, name);
  checkNewProfileName(name, home, { registered });
  ```
- Existing 2-arg callers (`src/setup/prompt.ts:131,166,168`, `src/setup/run.ts:293`) keep working unchanged because `opts` is optional.

Reuse: `src/accounts/profile-list.ts:82-85` naming regex (`/^[a-z0-9][a-z0-9-]{0,31}$/`) and `src/accounts/commands.ts:129-133` (`loadConfig`).

| Edge case | Expected behavior |
| --- | --- |
| `WACHIMAN_HOME` does not exist yet | `fs.list(home)` returns `[]`; `config` row stays `status: "ok"`, `detail.unregistered: 0` |
| Regular file named `claude-foo` (not a directory) or directory named `claude-Bad_Name` under `WACHIMAN_HOME` | Ignored by `unregisteredManagedDirs` |
| Symlinked `claude-foo` pointing to a directory | Treated as a directory by `fs.isDirectory` (consistent with `src/doctor/run.ts:116`, which checks `fs.isDirectory(managedDir(home, name))` for profile resolution) |
| Registered profile named `foo` while `claude-foo` directory exists | `!Object.hasOwn(registered, "foo")` excludes `foo` from `unregistered` |
| `config.json` is corrupt while `claude-<name>` does not exist and user runs `profile add default` | Reserved/syntax checks fire before `loadConfig` is reached; if `claude-<name>` does exist for a valid non-reserved `<name>` alongside a corrupt `config.json`, `loadConfig(home)` throws the corrupt-config `UsageError` |
| `profile add` with a name already registered as an **external** profile (no `claude-<name>` dir) | `checkNewProfileName` passes; `updateConfig` throws `"<name>" is already registered; run \`wachiman profile remove <name>\` first...` (unchanged) |
| `doctor` with unregistered managed dir(s) | `config` row has `status: "warn"` (so `renderRow` displays `fix:`), `report.failedRequired === 0`, and `report.exitCode === 0` |

Decisions:
- Use `status: "warn"` (not `"ok"` or `"fail"`) on the `config` row when unregistered managed dirs exist so `renderRow` prints the `fix:` line without failing `doctor` (settled; matches `CLAUDE_CONFIG_DIR` warning in `src/doctor/doctor.test.ts:395-403`).
- Scan via `ctx.fs` instead of calling `buildProfileList` directly inside `checks.ts` so `checks.ts` preserves its injected-`DoctorFs` contract (settled).

## Acceptance criteria

- [ ] **AC1** (mechanical) `doctor` `config` check returns `status: "warn"`, `detail.unregistered: 1`, lists the unregistered profile name (without the `claude-` prefix, e.g. `(personal)`) in `evidence`, includes `UNREGISTERED_FIX` in `fix`, and keeps `exitCode === 0` when `claude-personal` exists with no `config.json` — test `"config warns when an unregistered managed directory exists without config.json"` in `src/doctor/doctor.test.ts`
- [ ] **AC2** (mechanical) `doctor` `config` check also warns and counts only unregistered `claude-<name>` directories when `config.json` exists alongside registered profiles — test `"config warns when an unregistered managed directory exists alongside config.json"` in `src/doctor/doctor.test.ts`
- [ ] **AC3** (mechanical) `profile add` error for an unregistered `claude-taken` directory contains `"unregistered managed directory"`, `"wachiman profile remove taken --delete-dir"`, and `"--profile isolated:taken"` — test `"refuses an unregistered managed directory with removal/isolated hints and a registered managed directory with registered wording"` in `src/accounts/profile-commands.test.ts`
- [ ] **AC4** (mechanical) `profile add` error for a registered managed profile `managed1` directory contains `"registered profile"` and `"wachiman profile remove managed1 --delete-dir"` — test `"refuses an unregistered managed directory with removal/isolated hints and a registered managed directory with registered wording"` in `src/accounts/profile-commands.test.ts`

## Verification

```sh
scripts/ci-install.sh
bun test src/doctor/doctor.test.ts src/accounts/profile-commands.test.ts src/setup/
bun test
bun run check && bun run lint && bun run fmt:check && bun scripts/test-shard.ts --check 4
```

Before the fix, `"config warns when an unregistered managed directory exists without config.json"` fails because `row(report, "config")` returns `{ status: "ok", evidence: "no config file: no profiles registered", detail: { profiles: 0, bindings: 0 } }`, and the `profile add` test fails because the error text lacks `"unregistered managed directory"` and `"--delete-dir"`; after it, every command exits `0`.

## Stop and escalate if

- Any test outside `src/doctor/doctor.test.ts` asserts strict `.toEqual` on `row(report, "config").detail` without `unregistered`.
- `renderRow` in `src/doctor/render.ts` changes how `"warn"` rows or `fix` lines are formatted.
