# Model providers: the CI subscription token

This record keeps the context, evidence and provenance behind the subscription-token decision in
[model providers](../features/providers.md#decisions). The earlier record,
[why a second provider](2026-12-11-providers-record.md), covers Codex.

## Why a CI subscription token

The Actions review authenticated with `ANTHROPIC_API_KEY`, a Console key billed per token. The owner
deactivated that key for cost reasons and wanted the automatic reviews to run on their own Claude
subscription. Anthropic documents a route for exactly this
([authentication](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token),
[GitHub Actions](https://code.claude.com/docs/en/github-actions)): `claude setup-token` prints a
one-year token that can only make model requests, and `claude -p` reads it from
`CLAUDE_CODE_OAUTH_TOKEN`. The local `subscription` mode did not fit CI: it is built for a laptop
(it refuses a key, passes `USER`, isolates config and never reads stored sign-ins), and it stayed
unchanged.

The local mode's rule is about collecting a person's sign-in: the engine must not read or forward
the credentials a person's `claude` stored. The CI token is one variable the user minted on purpose
for CI and passes from a GitHub secret, so the engine learns nothing about the sign-in itself. That
rule's reopen signal (Anthropic's terms for subscription use of the binary change) therefore does
not reopen the token decision.

Non-goals when it was built: changing the local mode, the Codex provider, the daily spend limit or
the budget defaults; collecting, refreshing or validating the token (the engine only forwards it);
calling Anthropic's API with it; any choice between the credentials beyond "the token wins if
present".

## What a real run proved

The decision was written "not yet proven with a real token" on two points:

1. **`claude -p` reports `total_cost_usd` with the token.** Proven by the 2026-11-26
   [credential probe](https://github.com/niway-dev/wachiman-benchmarks/blob/main/2026-11-26-credential-probe/README.md):
   token runs reported estimated costs between $0.65 and $1.28. The probe is cited in
   [the Claude Code page](../providers/claude-code.md).
2. **The text a subscription usage limit produces.** Still not observed. `src/providers/errors.ts`
   classifies `/usage limit/i` as billing; anything unrecognized is a generic rejection with the
   standard "provider unavailable" notice. This stays open.

## Provenance

- Proposed 2026-11-12 and implemented in the pull request that added the decision, together with
  the reusable workflow's optional `CLAUDE_CODE_OAUTH_TOKEN` secret and the estimate note in the
  footer.
- The decision was filed under the same record number as the size-gate decision (now in
  [spend limits](../features/spend-limits.md)): both were written in parallel, each believing the
  number free. That is why two records shared one number until the migration into feature docs.
