# 01 — Use repository name instead of worktree folder name in local connectors

Priority `P1` · Depends on `None` · Base `release/v1` · Branch `fix/worktree-repo-name`

## Problem

When a developer runs `wachiman local` (branch review or `--working-tree` / `--staged` review) inside a linked `git worktree` (for example `/work/memo-ledger` linked to repository `outlayr`), the report header names the worktree folder (`memo-ledger`) instead of the repository (`outlayr`).

Verified on `1710ed51`:
- `src/connectors/local-git.ts:15,847-848` (`buildLocalInput`): imports `basename` only for line 848, runs `git rev-parse --show-toplevel`, and sets `const name = basename(top)`.
- `src/connectors/working-tree.ts:19,84,283` (`workingTreeInput`): imports `basename` only for line 283, sets `const top = realpathSync(runSource(["rev-parse", "--show-toplevel"]))`, and sets `const name = basename(top)`.
- `src/history/store.ts:101-115` (`repositoryKey`): already resolves the true repository name (`origin` remote URL basename stripped of `.git`, falling back to the main repository directory basename via `git rev-parse --git-common-dir`), and is already reused by `src/wizard/launcher.ts:271`, `src/usage/identity.ts:44`, and `src/doctor/run.ts:91`.
- `package.json:33-41`: defines `"test": "bun test"`, `"check": "bun scripts/ratchet.ts check"`, `"lint": "bun scripts/ratchet.ts lint"`, `"fmt:check": "bunx bun@1.4.5 fmt --check --no-script"`.
- `test/support/temp-repo.ts`: provides `emptyRepo`, `commit`, `git`, and `removeTempRepos` used by both connector test files; linked worktrees created outside `emptyRepo()` are removed in a `finally` block with `git(dir, "worktree", "remove", "--force", linked)` (as in `src/connectors/working-tree.test.ts:255-269`).

## Scope

In scope:
- Derive `change.repository.name` (and the `name` passed to `describeRange` / working-tree `describe`) from `repositoryKey` in `src/connectors/local-git.ts` and `src/connectors/working-tree.ts`.
- Remove the unused `basename` import from both files.
- Add linked-worktree regression tests in `src/connectors/local-git.test.ts` and `src/connectors/working-tree.test.ts`.

Out of scope:
- Changing `repositoryKey` in `src/history/store.ts`.
- Adding a secondary "worktree name" field to `ReviewInput` or `ReviewResult` schemas.
- Changing how `top` is computed in `src/connectors/working-tree.ts:84` for reading tracked files in the working tree (only line 283 changes).

## Design

Files to touch:

| Action | Path | Change |
| --- | --- | --- |
| Modify | `src/connectors/local-git.ts:15,29-30,847-848` | Remove `basename` from `"node:path"` import (line 15); add `import { repositoryKey } from "../history/store";`; replace lines 847–848 (`const top = ...; const name = basename(top);`) with `const name = repositoryKey(p.repoDir, git).name;`. |
| Modify | `src/connectors/working-tree.ts:19,26-27,283` | Remove `basename` from `"node:path"` import (line 19); add `import { repositoryKey } from "../history/store";`; replace line 283 (`const name = basename(top);`) with `const name = repositoryKey(p.repoDir, source).name;`. |
| Modify | `src/connectors/local-git.test.ts:755` | Inside `describe("buildLocalInput", ...)`, add test `"linked worktree reports the repository name from origin and from the common git dir"`: `const r = branchRepo(); const linked = `${r.dir}-linked`; git(r.dir, "worktree", "add", "-b", "wt-branch", linked);` and inside `try { ... } finally { git(r.dir, "worktree", "remove", "--force", linked); }`, run `const a = buildLocalInput({ repoDir: linked, paths: [], log: () => {}, warn: () => {} }); snapshots.push(a.snapshotDir);` (asserting `a.input.change.repository.name === basename(r.dir)` and `a.input.change.describe` contains `basename(r.dir)` and not `basename(linked)`), then `git(r.dir, "remote", "add", "origin", "https://github.com/acme/outlayr.git"); const b = buildLocalInput({ repoDir: linked, paths: [], log: () => {}, warn: () => {} }); snapshots.push(b.snapshotDir);` (asserting `b.input.change.repository.name === "outlayr"` and `b.input.change.describe` contains `"outlayr"`). |
| Modify | `src/connectors/working-tree.test.ts:16,252-270` | Import `basename` alongside `join` from `"node:path"` (line 16). Inside existing test `"linked worktrees use their own index, and paths scope only the selected local changes"`, assert `expect(b.input.change.repository.name).toBe(basename(dir))` and `expect(b.input.change.describe).toBe(\`the working tree of ${basename(dir)}\`)`. Immediately after line 270, add test `"linked worktree uses origin remote name in repository.name and describe"` using `const dir = fixture(); git(dir, "reset", "--hard", "HEAD"); git(dir, "remote", "add", "origin", "https://github.com/acme/outlayr.git"); const linked = dir + "-linked";` + `try { git(dir, "worktree", "add", "-b", "linked", linked); writeFileSync(join(linked, "a.ts"), "linked edit\n"); const b = workingTreeInput({ repoDir: linked, mode: "all", paths: [], log: () => {}, warn: () => {} }); try { expect(b.input.change.repository.name).toBe("outlayr"); expect(b.input.change.describe).toBe("the working tree of outlayr"); } finally { b.release(); } } finally { git(dir, "worktree", "remove", "--force", linked); }`. |

Contract:
- `buildLocalInput` calls `const name = repositoryKey(p.repoDir, git).name;`.
- `workingTreeInput` calls `const name = repositoryKey(p.repoDir, source).name;` using `source` (`const source = p.git ?? spawnGit` at line 71) — **never** the disposable bare-repo `git` runner created at line 134.

Reuse: `src/history/store.ts:101-115` (`repositoryKey`) — single source of truth for repository naming across worktrees, remotes, and local-only clones.

| Edge case | Expected behavior |
| --- | --- |
| Linked worktree of a repo with `origin` remote (`https://github.com/acme/outlayr.git`) | `repository.name` is `"outlayr"` and `change.describe` uses `"outlayr"`, never the worktree folder name |
| Linked worktree of a repo with no `origin` remote | `repository.name` is the sanitized basename of the main checkout directory (parent of `--git-common-dir`), never the worktree folder name |
| Main checkout with no `origin` remote (existing `local-git.test.ts:719-754`) | `repositoryKey(r.dir).name` matches `basename(r.dir)` for temp dir names (`wachiman-local-*`), so existing assertions stay green |
| `workingTreeInput` disposable bare temp repo at line 97 | Must call `repositoryKey(p.repoDir, source)` using `source`, not the temp `git` runner (whose `--git-common-dir` is `.../wachiman-working-tree-*/repository`) |
| Custom `p.git` passed to `buildLocalInput` or `workingTreeInput` | Forwarded to `repositoryKey(p.repoDir, git)` / `repositoryKey(p.repoDir, source)` so injected runners receive all git calls |

Decisions:
- Reuse `repositoryKey().name` rather than writing a new helper (settled; matches `wizard/launcher.ts:271`, `usage/identity.ts:44`, and `doctor/run.ts:91`).

## Acceptance criteria

- [ ] **AC1** (mechanical) `buildLocalInput` uses `repositoryKey(p.repoDir, git).name` instead of `basename(top)` and drops the unused `basename` import — test `"linked worktree reports the repository name from origin and from the common git dir"` in `src/connectors/local-git.test.ts`
- [ ] **AC2** (mechanical) `workingTreeInput` uses `repositoryKey(p.repoDir, source).name` instead of `basename(top)` and drops the unused `basename` import — tests `"linked worktrees use their own index, and paths scope only the selected local changes"` and `"linked worktree uses origin remote name in repository.name and describe"` in `src/connectors/working-tree.test.ts`
- [ ] **AC3** (mechanical) Linked worktree `change.describe` and `change.repository.name` resolve to `"outlayr"` when `origin` is `https://github.com/acme/outlayr.git`, and to `basename(mainDir)` when no `origin` exists, for both `buildLocalInput` and `workingTreeInput` without breaking any other test in `bun test` — verified by `bun test`

## Verification

```sh
scripts/ci-install.sh
bun test src/connectors/local-git.test.ts src/connectors/working-tree.test.ts
bun test
bun run check && bun run lint && bun run fmt:check && bun scripts/test-shard.ts --check 4
```

Before the fix, the new linked-worktree tests in `src/connectors/local-git.test.ts` and `src/connectors/working-tree.test.ts` fail because `input.change.repository.name` equals the worktree directory basename (`...-linked`) instead of `basename(mainDir)` or `"outlayr"`; after it, every command exits `0`.

## Stop and escalate if

- Any existing test in `bun test` fails because a mock `git` runner rejects `rev-parse --git-common-dir` / `remote get-url origin`, or asserts `basename(top)` on a fixture repo that has an `origin` remote or special folder characters sanitized by `safeName()`.
- `basename` has another call site in `src/connectors/local-git.ts` or `src/connectors/working-tree.ts` on the current branch tip.
