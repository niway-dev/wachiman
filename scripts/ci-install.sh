#!/usr/bin/env bash
# `bun install` for CI, from the current directory: each attempt waits at most 90 seconds and there is
# one retry, because an install once hung on "Resolving dependencies" until the job timeout. With a
# committed bun.lock the install is frozen; without one (bun.lock is not committed, ADR 0061) it
# resolves the exact pins in package.json. Extra arguments go to `bun install`.
set -uo pipefail

args=("$@")
if [ -f bun.lock ] || [ -f bun.lockb ]; then args+=(--frozen-lockfile); fi

for attempt in 1 2; do
  timeout 90 bun install "${args[@]}" && exit 0
  echo "bun install attempt $attempt failed or timed out" >&2
done
exit 1
