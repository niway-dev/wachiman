#!/usr/bin/env bash
# Bounded `bun install` for CI: ADR 0061, amendment 2026-12-02. Extra arguments go to `bun install`.
set -uo pipefail

args=("$@")
if [ -f bun.lock ] || [ -f bun.lockb ]; then args+=(--frozen-lockfile); fi

for attempt in 1 2; do
  timeout -k 10 90 bun install "${args[@]}" && exit 0
  echo "bun install attempt $attempt failed or timed out" >&2
done
exit 1
