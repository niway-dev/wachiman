---
title: Ranker service
description: The finding ranker sends one Consider finding and 61 lines of its file to TypeSafe's Jev, only with the consumer's own key, only after an explicit opt-in, over https, and counts what it costs.
lastVerified: 2026-12-12
paths:
  - src/ranker/jev.ts
  - src/ranker/state.ts
  - src/ranker/read.ts
  - src/ranker/prompt.ts
  - src/ranker/prompt-nf1.json
---

## What it does

The [finding ranker](ranker.md) is the first time a service other than the review model provider receives a
consumer's code. Before it, only the model providers did, reached with the consumer's own credentials
(`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`). This page holds who receives what, on whose key, when, and
what it costs. [SECURITY.md](../../SECURITY.md#the-finding-ranker-sends-code-to-typesafe) and
[on your machine](../on-your-machine.md) name the service, what is sent, the URL override, the local opt-in
and what is known about retention; the evidence and history are in the
[record](../research/2026-12-12-ranker-record.md).

## How it works

1. For each eligible finding the engine builds a state: severity, `path:line`, title and body, then 61 lines of
   the cited file centred on the line (`src/ranker/state.ts`), as the benchmark's `prepare.py` does, but always
   at the exact reviewed commit.
2. It sends one `POST` per finding to Jev with the frozen `nf1` prompt (`src/ranker/prompt-nf1.json`, copied
   verbatim from the benchmark with its version; a change is a new version recorded in the result). At most
   4 calls run at once (`src/ranker/jev.ts`).
3. Jev's reported tokens are priced from the table in `src/ranker/prompt.ts` (`jev-1.14.0`, $0.042 per million
   input tokens, output free). The cost is counted in the run cost at the end of the cost line, the budget
   estimate and the ledger, and itemized in Run details so the cost line keeps its shape.

## Modes & flags

| Flag / Mode | Default | Precedence & scope | What changes when ON | Retire when |
| --- | --- | --- | --- | --- |
| `ranker` (`off` or `jev`) | `off` | CI: workflow input or `WACHIMAN_RANKER` (empty means unset; any non-empty value overrides), then `.wachiman.yml` at the base commit, then off. Locally only `--ranker` or `WACHIMAN_RANKER`; the file is ignored | Consider findings are scored and sectioned | Not planned |
| `TYPESAFE_API_KEY` | unset | Workflow secret from the caller, or the environment | Without it the ranker does not run (status `no-key`) | Not planned |
| `WACHIMAN_RANKER_URL` | `https://api.typesafe.ai/v1/systemone` | Environment only, never `.wachiman.yml`; the reusable workflows pass none | Any service with TypeSafe's request and response shape stands in | Not planned |

An unknown value in the input or the variable warns, means `off` and still overrides the file; an unknown value
in the file warns and means `off`; neither ever means `jev`. An unknown `--ranker` is a usage error.

## Contracts

- **Only the consumer's own key:** the engine calls a third-party scoring service only with a key the
  consumer supplies. The key goes only in the `Authorization` header; it is never logged or written to the
  result or the comment.
- **The state sent is the finding and the lines around it:** no diff, no other files, no repository name. The
  lines come from the git object at the reviewed commit; the index for `--working-tree staged`; for
  `--working-tree all` only a tracked regular file inside the repository, never a symlink or an untracked or
  ignored file. A finding with no line sends the first 61 lines; a line past the end sends the last 61; a
  missing file, an absolute path or one outside the repository sends the finding alone. Each code line is cut
  to 500 characters and the body to 4,000.
- **A read error never moves a finding:** a finding whose code could not be read because git failed (not
  because the file is absent) is not sent and stays unscored.
- **The URL rule:** `https`, or plain `http` only on loopback (`localhost`, `127.0.0.1`, `[::1]`) for tests,
  the rule the ledger read and telemetry follow. A URL with a user name or password, or any other URL, makes
  no call and sets `failed`; a redirect is refused and leaves the finding unscored.
- **Bounded time:** each call times out at 10 seconds (the finding stays unscored, status `partial`); one
  60-second cap covers the git reads and the calls, and ends calls still waiting.
- **The reviewing agent never holds it:** the agent's child environment never contains `TYPESAFE_API_KEY`,
  `WACHIMAN_RANKER` or `WACHIMAN_RANKER_URL`, because it reads untrusted head code
  (`src/ranker/child-env.test.ts`). The ranker has no tools, so it needs no sandbox; it has its own structured
  output and cost accounting, the conditions [agent isolation](../architecture.md) sets for a provider.
- **Every paid call is counted:** a call with no answer (timeout, step cap, error after sending) is counted at
  an estimate of its input tokens (state characters / 4) and marked as an estimate. The ledger gets one summed
  row per run (`model: jev-1.14.0`, `auth: api-key`, operation `rank` in `src/cost.ts`), and its dollars count
  toward the account's spend limit; the spend ceiling counts the total. On a subscription run, the "estimate,
  not a bill" note covers the Claude part only, and Run details marks the Jev dollars as billed.

## Decisions

- **The consumer's own key, never a maintainers' key.** The price is not the issue (about $0.0004 per pull
  request); the issue is who receives the code and on whose terms. *Rejected:* a key held by the maintainers
  behind a hosted proxy (every consumer's code would pass through a service the consumer did not choose; it
  needs abuse limits and its own privacy terms; it is a hosted service, which the public engine does not
  contain). The configurable endpoint leaves a hosted option open as a separate decision without an engine
  change; using it from the reusable workflows would add an input, decided then. *Reopen when:* a hosted
  endpoint is offered and consumers ask for it in place of their own key.
- **CI reads the base commit; local needs an explicit opt-in.** A pull request's edit to `.wachiman.yml` cannot
  turn it on. A local review ranks only with `--ranker jev` or `WACHIMAN_RANKER=jev`: a key in the environment
  or a committed setting is not enough, because local reviews often run on code that must not leave the
  machine. These are two named exceptions to the [opt-in rule](repository-settings.md#decisions): local
  reviews ignore the file's setting, and a workflow input, an environment variable and a CLI flag are added.
  Both exist because this setting sends code off the machine.
  `ranker` is a top-level string like `mode`, not a `review.<name>` boolean, because it names which ranker
  runs and is read differently. *Rejected:* on whenever a key is present (a developer with a key in their
  shell would send employer code from a local review without deciding to).
- **61 lines, not the diff.** *Rejected:* sending the whole diff for context (far more code for a gain nobody
  measured; the benchmark's evidence uses 61 lines). *Reopen when:* TypeSafe publishes a retention or
  training policy that conflicts with sending 61 lines for an opted-in consumer.

## Gotchas

- A pull request that edits its caller workflow can change the input and the secret; that is the trust
  already accepted for the Anthropic key ([SECURITY.md](../../SECURITY.md#trust-assumptions)).
- Text in a pull request could steer Jev to score a real finding low. The accepted bound: only Consider
  moves, it stays visible, and nothing is dropped; no adversarial case was built.
- If the git reads use the whole 60-second cap, no call starts (it would only be billed at its estimate).
- Wachiman does not vet TypeSafe's legal terms for the consumer; its retention policy was not found in its
  public docs on 2026-12-04.
