# Model providers: the record behind the decisions

This page keeps the reasons and the non-goals behind [model providers](../features/providers.md): why
Wachiman has a second adapter (Codex) beside Claude Code, and what that adapter was never meant to do.

## Why a second provider (2026-10-26)

Every step of the owner's pipeline ran on Claude: the code was written, reviewed during development and
reviewed by this tool with Claude models. A reviewer from the same model family shares the author's
blind spots. Practitioners whose pipelines the owner follows use a second provider for exactly this:
tstack's `sol-loop` reviews every change with OpenAI's GPT Sol until both models agree, and pstack's
`/interrogate` has models from different providers try to break a diff. The owner also finds OpenAI
models better at describing issues.

The provider boundary (`src/providers/types.ts`) was drawn from one example and named its own condition
for a second adapter: it must bring its own sandbox story, its own structured-output path and its own
cost accounting. Codex met it without redrawing the interface.

## Non-goals

- **Running two providers on one pull request** (an adversarial or council review). The Codex adapter
  makes a second reviewer available; how two reviewers are combined is a separate decision. Measured
  state of that idea: [a second reviewer](2026-12-03-own-prompt-and-a-second-reviewer.md).
- **Other OpenAI-compatible endpoints or local models.**

## Status unclear (owner to confirm)

The source called running two providers on one pull request a non-goal. The code now lets named K9
units run on Codex while the rest of a local review runs on Claude Code (`WACHIMAN_K9_PROVIDERS`, local
only, `src/config.ts`). That is two providers in one review, though not a combined or adversarial
verdict. Whether the non-goal still stands as written is for the owner to confirm.

## Cost accuracy

Codex reports tokens, not dollars. The adapter prices them from a per-model table (`PRICES` in
`src/providers/codex.ts`), with `WACHIMAN_PRICE_PER_MTOK` for models not in it. Budgets with this
provider are only as accurate as that table: a stale price makes every budget, ceiling and footer
figure wrong by the same factor.
