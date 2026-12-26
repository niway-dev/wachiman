# OpenCode Free adapter

`WACHIMAN_PROVIDER=opencode-free`. Implemented in `src/providers/opencode-free.ts`. It runs the
OpenCode CLI (`opencode`) in zero-login mode against OpenCode's `$0` free model catalog
(`opencode/*-free`), without requiring `opencode auth login`, an API key, or a paid subscription.

Default model: `opencode/deepseek-v4.1-flash-free`; default verifier:
`opencode/deepseek-v4.1-flash-free`; default effort in `wachiman local`: `auto` (`low` for Small
and Medium changes, `high` for Large or sensitive changes); default per-call timeout: `1800s`.

> **`wachiman local` and `wachiman ask` only.** Like `opencode` and `antigravity`, this adapter
> runs locally only. It refuses any model slug outside `opencode/*-free` so it can never route
> onto a paid `opencode-go/*` or metered model by mistake.

> **Free-tier terms and limits.** OpenCode's free models are promotional, rotate over time, enforce
> dynamic unpublished usage limits (`provider.free-limit` / `FreeUsageLimitError` / HTTP 429,
> classified as `rate_limit`), and carry per-model privacy terms. Note that the gateway's
> `retryAfterMs` field (~60–75m) is a synthetic hint rather than a guaranteed reset countdown; in
> practice the free quota behaves as a daily allowance (~5 small/medium/large reviews per window).
> Treat `opencode-free` as a zero-friction way to evaluate Wachiman locally, not as an unlimited or
> enterprise production SLA.

## How it differs from `WACHIMAN_PROVIDER=opencode`

| Aspect | `opencode` (OpenCode Go) | `opencode-free` (OpenCode Free) |
| --- | --- | --- |
| Sign-in required | Yes (`opencode auth login` + OpenCode Go) | **No** (zero-login; `opencode auth list` is never called) |
| Allowed models | `opencode-go/*` (and explicit `<provider>/<model>`) | Only `opencode/*-free` (bare names qualify with `opencode/`) |
| Per-call state isolation | Shares user `HOME` and `XDG_DATA_HOME` (`opencode.db`) | Fresh scratch `HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME` per call |
| Parallel SQLite safety | Shared `opencode.db` can contend under concurrency | Fully isolated per call (no `opencode.db` lock contention, no session clutter) |
| A call that ends without a valid answer | Asked for it in the same session, up to twice ([how a call runs](opencode.md#how-a-call-runs)) | The same; the session lives in the call's scratch state, so both closing messages run before it is removed |
| Default effort (`local`) | `high` | `auto` (clamped: `medium` -> `low` on `deepseek-v4.1-flash-free`) |
| Default timeout | `900s` | `1800s` |
| Pricing | API-equivalent table in `src/providers/opencode.ts` | `$0` (`0,0,0`), overridable via `WACHIMAN_PRICE_PER_MTOK` |

## Quickstart

```sh
WACHIMAN_PROVIDER=opencode-free wachiman local
```

Optional overrides:

- `WACHIMAN_MODEL=opencode/deepseek-v4.1-flash-free` (or another free slug listed by
  `opencode models --standalone`)
- `WACHIMAN_EFFORT=low` (recommended for faster reviews and lower request consumption against free
  quotas)
- `WACHIMAN_BATCH_LINES=500` (optional tighter batching for very large diffs under OpenCode's 200K
  free-tier context cap)
- `WACHIMAN_PRICE_PER_MTOK=0.12,0.012,0.48` (optional API-equivalent dollar estimate reporting)

## Hardening

Reuses the same read-only session hardening as [OpenCode](opencode.md#why-it-is-hardened-differently):
`--standalone --archived --format json --agent wachiman-reviewer`, empty scratch working directory,
deny-all default permission table with `read`/`glob`/`grep` only, `/proc/*` denied, scoped
`${dir}/*` `external_directory` rules, escaping-symlink and wildcard-path refusal, `webfetch`
refusal, allowlisted environment with `OPENCODE_API_KEY` stripped, and `leaksSecret` check. In
addition, `HOME` and all `XDG_*` directories are per-call scratch directories removed on exit, so a
signed-in paid OpenCode Go account on the same machine is never readable by the child process.
