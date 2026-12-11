# Account profiles: the record behind the decisions

This page keeps the policy reading and the rejected options behind [account profiles](../features/accounts.md)
and [account setup](../features/account-setup.md), close to the design of 2026-11-09. The isolated
profile's own reasons are in the [local review record](2026-12-11-local-review-record.md#the-isolated-profiles-directory).

## The provider's terms

Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance), read on
2026-11-09, distinguishes end-user sign-in through its official, unmodified CLI from third-party
credential collection or intermediation. The design follows that boundary; it does not claim blanket
approval for this product or for arbitrary volume. `CLAUDE_CONFIG_DIR` keeps accounts in separate
directories; existing directories are not moved because sign-in storage may depend on the path.
Wachiman stores references, never credentials. The official Claude process necessarily reads and writes
its own sign-in state; the rule "credentials are never read, copied or moved" applies to Wachiman's code.

Reopen when the page changes the permitted shape for an end user's subscription sign-in through the
unmodified binary: the local mode's subscription sign-in is then the switch to turn off. Reopen also
when `claude auth status` stops reporting `configDirectory` or changes its JSON: the confirmation
contract then moves to whatever the binary offers, and strictness is reconsidered rather than silently
loosened.

## No environment variable names a binary

The only stored executable path is a profile's `binary`, accepted only from `profile add` or `setup`.
Rejected: a `WACHIMAN_CLAUDE_BIN` variable. An environment variable that names an executable is a path
injection surface with no owner. Also out of scope: a `claude` shell function, alias or wrapper script as
the binary; Wachiman starts the binary by path, without a shell.

## External directories are not inspected

Rejected: inspecting external directories for customisations and refusing populated ones. Every real
work directory is populated, the hardening flags already apply to every review, and the report simply
does not call an external profile isolated.

## What a profile does to the result format

`ReviewResult.provider.profile` in `/1` kept its values when named profiles arrived: a managed profile
reports `isolated`, and an external profile or the built-in default reports `default`
(`src/local.ts`). The named account appears only in `/2` and in the preambles. A review on an external
profile runs two extra bounded subprocesses (`--version`, `auth status`) before its first call.

## Older `claude` binaries

A `claude` binary that cannot report `configDirectory` in `auth status` leaves an external or managed
profile `unverified`, so it cannot run reviews until `claude` is upgraded; `doctor` reports it as a
failed required check.
