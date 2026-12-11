# Distributed-repo review: evidence, prior art and unbuilt phases

This record holds the reasoning, prior art, illustrative cases, guarded failures, phase 0 protocol
and unbuilt later phases behind the [distributed-repo review](../features/distributed-repo.md) and
[workspace contracts](../features/workspace-contracts.md) feature docs. The design dates from
2026-11-13; phase 1 (local only, behind the explicit mode) is built.

## Sources

- Trackers: NIW2-760 (the feature) and its child NIW2-761 (the design and its three decisions:
  what a run may read depends on where its output goes; sibling references carry the member and
  the commit; contracts name a source of truth and a version rule). The decisions were proposed on
  2026-11-13 and accepted on 2026-11-19.
- The owner's direction of 2026-11-13: the concept (a workspace), the flag name, the `kind` values,
  the source of truth, the version rule with a local override, local only, report impact and never
  propagate edits. The design conversation that produced it names private repositories and is
  not kept in this repository.
- The design reused three earlier rules: the engine, not the model, chooses what to add to a
  prompt ([review questions](../features/review-questions.md)); local mode makes no GitHub request
  and reviews a snapshot ([local review](../features/local-review.md)); per-user settings live in
  the home directory ([accounts](../features/accounts.md)). It also reused "Wachiman never edits
  code" ([review loop](../features/review-loop.md)) and `kind` in `.github/wachiman.yml`, then in
  open PR #232 (no longer open).
- The design was written on Claude Opus 5.5. For runs with `--distributed-repo` only, it superseded
  the rule that risk-map and ask references must exist at the reviewed head, and the ask non-goal
  "answering questions about code outside the change's repository" (by the owner's decision of
  2026-11-13, not by a met reopen condition: wrong answers, removed references and the ask ceiling
  had not occurred), and it gave the verifier the same sibling snapshots.

## Before the design

The model read with `Read`, `Glob` and `Grep` over the snapshot of the reviewed head plus extra
directories passed as `--add-dir` each, with Bash disallowed; the only extra directory was the
verifier's base snapshot. Local mode snapshotted `HEAD` with `git archive` into a temporary
directory that the diff, the agent's reads and the citation checks shared. A reference into another
repository would be dropped by the head-only check, and the verifier dropped a finding only on a
disproof at the head commit, so it could not see a sibling premise. History stored the
`ReviewResult` with no confidentiality label, and local `ask` gave the latest stored review of the
same change to another model call. `refuseLeak` checked credential shapes only.

## Acceptance criteria of phase 1

Phase 0's result and the owner's decision to build were recorded first. Then, tested:

- A fixture workspace (two members, one palette contract whose source of truth is in
  `desktop-app`): a palette change in `desktop-app` reports the affected copy in `web-site` as
  `web-site@<sha>:<path>:<line>`; reviewed from `web-site` with the copy changed, it reports the
  drift, and with `desktop-app` not cloned it says "source of truth not cloned: not checked"
  (`src/local-distributed.test.ts`, `src/distributed.fake.test.ts`).
- Without the flag, with `kind: distributed` and a manifest present, nothing is read and the
  prompts are byte-identical; no GitHub-mode path reads a manifest or sibling, a planted canary
  never reaches a provider input, and the GitHub sink refuses `privateContext`
  (`src/github-mode-canary.fake.test.ts`, `src/sinks/distributed.test.ts`).
- A snapshot holds only tracked files under the contract's paths at the resolved commit: untracked
  files, `.git`, escaping symlinks, `..` globs and a `dir` outside the coordinator are absent or
  refused (`src/workspace/snapshot.test.ts`).
- A sibling reference survives only if its line exists in that snapshot, and the report counts the
  removed ones (`src/sibling-references.test.ts`); the verifier and `ask` get the same snapshots
  (`src/local-ask-distributed.test.ts`).
- The report lists per sibling the member, the rule and why (every fallback), the SHA, the age of
  the last fetch for `tip` or "not cloned: not checked", and "no contract applied" when none did; a
  per-user override is named as the rule's source.
- A private or unknown-visibility sibling sets `privateContext` in JSON and history, and terminal,
  Markdown, `ask` and loop output print the private-context line (`src/loop/loop-distributed.test.ts`).
- No sibling is fetched: a throwing `gh` stub and a `git` wrapper failing on `fetch`, `pull` and
  `clone` leave the run green (`src/distributed-no-fetch.test.ts`).

## Why the destination decides

Some siblings are private while the reviewed repository, or the place its output goes, may be
public. A review of a public client that read a private service could explain, in ordinary prose,
an exception the service makes that nobody published. A filter on names and paths cannot stop
that: `refuseLeak` checks credential shapes only, and a paraphrase names no private file.

An adversarial review of the draft (2026-11-13) listed other doors: history and `ask` reuse a
stored result with no label, the manifest itself names private members, and an instruction file
of the coordinator could reach a prompt. These became the label, the "private entries of the
manifest" rule and the open question on instruction files below.

Rejected alternatives, in full:

- **Read everything on the laptop, no label.** Simplest. History and `ask` reuse a stored result,
  so private context would flow into later calls with nothing to say where it came from ("local
  output does not stay local by itself").
- **A name and path filter on public output.** Catches names, not information: a finding can
  disclose private behaviour with only public file names in it. The design kept such a filter only
  as a second line that is never described as a guarantee; the code relies on none.
- **Read by repository visibility only** (public sees public, private sees private), CodeRabbit's
  rule. Close to the chosen rule, but "private" is not one audience: two private repositories can
  have different readers. Version 1 avoids the question by having no shared destination.
- **Ask the model to keep private details out.** Not checkable, and the model cannot know which
  sentence came from which repository.

Why version 1 is local only: the siblings are already on disk, no token or app install is needed,
and local mode's "no GitHub request" holds. The design wrote the sink rule as "refuse a labelled
result"; the code is stricter and refuses every distributed-repo result.

## Why snapshots are written blob by blob

The design said to run `git archive <sha> -- <files>` under `--literal-pathspecs` with
`-c core.autocrlf=false -c core.eol=lf`, chunked by the operating system's argument limit, the
same way the reviewed head was snapshotted. The build replaced it: `git archive` applies
`export-ignore` and `export-subst` from `.gitattributes`, which the sibling controls, so a sibling
could hide or rewrite files in its own snapshot. The engine now lists the tree with
`git ls-tree -r -z --full-tree` and writes each blob from one `git cat-file --batch`
(`src/workspace/snapshot.ts`). Raw blobs undergo no line-ending conversion, so the `core.autocrlf`
options are not needed. Submodules (mode 160000) are dropped and listed, which the design did not
mention.

Why snapshots at all: a sibling's live checkout as `--add-dir` grants the whole tree (untracked
configuration, `.git`, symlinks out of it), and the files can change during the run. The local
connector already avoided that for the reviewed repository with a snapshot.

## Prior art

Research of 2026-11-13; pages opened unless marked.

- **CodeRabbit** links up to 20 repositories in `knowledge_base.linked_repositories`; in `auto`
  mode a public repository links only to public ones, a private one to either; the app must be
  installed on each. It is the only reviewer researched that states a visibility rule.
  <https://docs.coderabbit.ai/knowledge-base/multi-repo-analysis>
- **Greptile** "Repo Clusters" or `context.repos` in `.greptile/config.json`; members cloned
  read-only during review. <https://www.greptile.com/docs/code-review/cross-repo-context>
- **Augment Code Review** lists external repositories in `AGENTS.md`; findings cite the external
  repository and path. <https://docs.augmentcode.com/codereview/cross-repo-context>
- **Qodo** (beta) runs a cross-repository agent when a pull request touches a shared library
  export, an API contract, a schema or infrastructure configuration; findings are tagged
  "Cross-repo". <https://docs.qodo.ai/governance/cross-repo-code-review>
- **GitHub Copilot code review** and **Cursor Bugbot** review one repository.
  <https://docs.github.com/en/copilot/concepts/agents/code-review>, <https://cursor.com/docs/bugbot>
- Contract prior art: **Pact** `can-i-deploy` <https://docs.pact.io/pact_broker/can_i_deploy>;
  **Buf** breaking-change detection against a Git ref <https://buf.build/docs/breaking/>.
- Manifest prior art: the **Google `repo`** manifest with per-user `local_manifests`
  <https://gerrit.googlesource.com/git-repo/+/HEAD/docs/manifest-format.md>; **Go workspaces**,
  where `go.work` lets local module copies override pinned versions (the `local` rule)
  <https://go.dev/ref/mod#workspaces>.

What they share: explicit declaration beats discovery; siblings are read-only context; access
follows the reviewer's installed identity, so all of them run remotely. None states a rule against
quoting a linked private repository in a public comment. Where Wachiman differs: it needs nothing
installed on the siblings, works across organizations and hosts because it reads what the
developer cloned, and sends code only to the model call. Not shown yet: that this finds defects
worth its cost (phase 0).

## Naming

"Workspace" collides with package-manager workspaces (npm, Yarn, pnpm, Bun, Cargo, Go), so a
`--workspace` flag inside a Bun monorepo would read as "use my workspace packages". The flag is
named after the shape: `--distributed-repo` (the owner chose it over `--cross-repo`). A naming
review noted that Git itself is a distributed version control system, so the help text defines the
flag in one line: "Also read the sibling repositories declared in the workspace manifest"
(`src/help.ts`). "Repo cluster" is Greptile's term and was avoided. The `kind` values in
`.github/wachiman.yml` are `single`, `monorepo`, `distributed`, one word with the flag.

## Illustrative cases

Invented names.

- **A private sibling paraphrased.** A public `api-client` and a private `billing-service`: a
  review of the client that read the service could explain an unpublished exception.
- **A cross-repository premise.** "The client sends `amount` in cents, but `billing-service` reads
  it in units at `src/routes/invoices.ts:42`."
- **A copy.** `web-site` keeps a copy of the palette whose source is
  `desktop-app/Assets/palette.json`, and tests its tokens against its own copy. A review of either
  side needs the other; a review of the copy must consult the real source, or say it could not.
- **An API.** `billing-service` provides routes; `api-client` calls them and keeps the document both
  must match. Provider and source of truth are different members, which is why the source of truth
  is its own field.
- **Layers of libraries.** A page uses a page-level design system, which uses the organization's UI
  library at the version its lockfile pins. Reading the library's latest commit gives false alarms
  and false passes; an all-local test may want a version made up on the laptop. The owner: these
  per-project conventions must live together in one place.
- **The acceptance fixture.** Two members, one palette contract whose source of truth is in
  `desktop-app`: a palette change in `desktop-app` reports the affected copy in `web-site` with a
  `web-site@<sha>:<path>:<line>` reference; reviewed from `web-site`, a changed copy reads the
  source and reports drift; with `desktop-app` not cloned the report says "source of truth not
  cloned: not checked" (`src/palette-workspace.e2e.test.ts`, `src/local-distributed.test.ts`).

## Failures this protects against

Risks, not observed events. Most come from an adversarial review of the draft by an independent
model on 2026-11-13 (its report names private repositories and is not kept here). Each is an input
for a test.

1. A private-context finding reaches a public place through reuse: history, `ask`, the review loop,
   a future sink.
2. A finding discloses private behaviour in prose without naming any private file or member, so a
   name filter passes it.
3. Private text enters a public-destination run through another door: the manifest, a coordinator
   instruction file, a diagnostic.
4. A member with no `visibility`, or a typo in it, is treated as public.
5. A stale sibling checkout gives a false "compatible", or an old one a false mismatch, and the
   report does not say how old the read was.
6. `pinned` cannot be resolved (no pin, a range instead of a version, the tag not present locally)
   and the review silently reads something else.
7. The snapshot exposes more than the contract: untracked files, `.git`, a symlink out of the tree,
   a glob with `..`, a member `dir` that resolves outside the workspace.
8. A change outside the declared paths (a shared helper, a renamed file) triggers nothing, and the
   report reads as if the workspace was checked.
9. A sibling reference is dropped by the head-only check, or survives against the wrong commit; the
   verifier refutes a finding whose premise is in a sibling it cannot see.
10. `ask` on a stored review re-reads a sibling at a different commit than the review did.
11. `kind: distributed`, or the per-user default, turns on reads in a run where the flag was not
    meant: the GitHub mode, a repository outside the workspace.
12. The source of truth is not cloned and the review of the copy says nothing.
13. Phase 0 reads a sibling that already contains the later fix (an answer from the future).
14. Phase 0's known fix pairs inflate the value; ordinary contract-touching changes pay the cost and
    find nothing.
15. "Zero leaks" in a finite replay is read as proof that leaks cannot happen.

Test gap: failure 11's `kind: distributed` half has no test that plants the key; the guard is that
`decideDistributed` reads only the flag and the per-user file.

## Phase 0

Phase 0 was a precondition: measure, before building, whether sibling context finds real defects a
single-repository review misses at a cost worth paying. The design's status says it was measured
on 2026-11-19, the day the decisions were accepted.

- **Question, in the owner's terms:** in how many of N contract-touching changes does the review
  with siblings find a real defect the single-repository review misses, and at what extra cost?
- **Bar (proposed default):** build phase 1 if the run with siblings finds at least one real defect
  the single-repository run misses in every five contract-touching changes, at less than 30% extra
  cost per review. The owner sets the bar before the run; the result does not decide the number.
- **Harness:** an unmerged branch with a hidden flag adding frozen sibling directories as
  `--add-dir`; the product's default reviewer, the same settings in both arms, two runs per arm.
- **Inputs frozen in time:** every sibling read at the commit that existed when the change was
  made; a later fix is used only to judge (failure 13).
- **Three sets:** seeded mutations (change a copy's source of truth, change a provider's answer);
  known fix pairs (a change in one member followed by a compatibility fix in another); N
  consecutive contract-touching changes for the ordinary cost (failure 14). A single-repository
  mismatch is kept as a control.
- **Counted:** findings gained, findings lost against the single-repository arm, false alarms,
  incomplete reviews, extra cost and time; judged blind to the arm.
- **Order:** first an all-private workspace with one audience and a verified copy coupling (value
  measurable with no leak question), then a mixed-visibility workspace.
- **Data:** review data containing private code stays on the laptop, never in a repository.
- **Leaks:** reported as "zero observed in N runs", never as proof (failure 15).
- **First seeded case:** a copy coupling of the palette kind exists in one of the owner's private
  workspaces (checked 2026-11-13: a web test asserts tokens against its own copy of the app's
  palette, not against the app's file). Its details stay private.

## Designed, not built

- **A remote run with siblings** (GitHub Actions, a GitHub App): needs a public projection of the
  manifest and an audience rule beyond a visibility flag, each a new decision. Separate later
  designs: a remote run for all-private workspaces with one audience (an app token over the
  members); a public projection of the manifest for public CI; private-to-private audiences.
- **A snapshot cache** keyed by `(member, sha)` between runs, if snapshot time exceeds 10% of wall
  time (the threshold is the design's proposal). `src/workspace/snapshot.ts` makes fresh snapshots
  every run; no measurement of snapshot time is recorded.
- **A tracked-only working-tree snapshot for the `local` rule**, like the reviewed repository's
  `--working-tree staged|all`. Today `local` reads `HEAD` and reports uncommitted changes as not
  read.
- **A sibling term in the size-gate estimate.** The estimate is a pure function of the diff; phase 1
  left it unchanged. If phase 0's extra cost exceeded the bar, the estimate would gain a sibling
  term in its own decision.
- **Pin formats beyond a JSON key** (lockfiles, Swift packages, Gradle catalogs), if `pinned` falls
  back on more than half of the reads where the consumer has a pin.

## Out of scope

- Any remote run with siblings (above).
- Deciding which private repositories share an audience; an authorization model beyond a
  visibility flag.
- Detecting whether a sentence carries private information.
- Checking a member's real visibility on its host. A member's `visibility` is declared in the
  manifest because local mode makes no GitHub call, so it cannot be checked.
- Editing a sibling, opening pull requests in it, proposing a change set across members, or a
  workspace-level review of one pull request per member. Wachiman reports impact.
- Checking against deployed or released versions.
- Fetching a sibling, cloning a missing member, or any network call besides the model call.
- Discovering couplings automatically (import graphs, symbol search across members).
- Any guarantee against a person copying a private-context finding into a public place by hand.
- Reading uncommitted sibling changes; anchoring a finding in a sibling's lines; a reference into a
  repository that is not a workspace member.
- Owning the manifest file name or its other keys: the workspace kit decides those.

## Unverified claims

- Whether a Claude Code hook installed in the developer's home directory can inject a coordinator's
  instruction file into the review's `claude -p` subprocess. Not relevant to the laptop
  destination; it must be tested in the
  [populated-home harness](2026-12-11-local-review-record.md#if-the-populated-home-harness-fails)
  of local review before any remote phase.

## Status unclear (owner to confirm)

- Phase 0's result and the owner's decision to build are not recorded in any public document; the
  design only says it was measured on 2026-11-19. Where is it recorded (without private data)?
- Is the remote-phase reopen (the populated-HOME `claude -p` test) tracked anywhere?
- Is snapshot time measured anywhere, so the cache threshold can be checked?
