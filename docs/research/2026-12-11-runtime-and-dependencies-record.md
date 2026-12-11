# Runtime and dependencies: the record behind the decisions

This page keeps the dates, checks and earlier rules behind
[runtime and dependencies](../features/runtime-and-dependencies.md): how the dependency rule changed, and
what was checked about each approved package.

## How the dependency rule changed

- **2026-10-25:** the engine had no runtime dependencies at all. With none, the code that sees
  `ANTHROPIC_API_KEY` is this repository's own source plus the runtime, with no transitive packages to
  audit or pin.
- **2026-10-31:** a dependency could enter when a measured experiment showed it improves reviews and the
  artefact was pinned by hash with a manifest. First candidate: vendored tree-sitter WASM for the risk
  map. Vendored files count as dependencies for review and licensing purposes.
- **2026-11-09:** the npm package declared exactly one runtime dependency, the official `bun` package,
  pinned to one version, so that npm installs the runtime ([npm package](../features/npm-package.md)).
- **2026-11-13:** no libraries unless the owner explicitly asks for one. An agent never adds a dependency
  on its own judgment, however small, and a request in a session is recorded before the code that uses it
  merges. Vendored artefacts keep the hash-and-manifest condition.

## The approvals

- `chalk` 5.6.2 and `@clack/prompts` 1.9.0: approved 2026-11-13 for the terminal screens. They and the
  packages they pull in (`@clack/core`, `sisteransi`, `fast-string-width`,
  `fast-string-truncated-width`, `fast-wrap-ansi`) are MIT-licensed, per each package's `package.json`.
- `chalk` does not read `NO_COLOR` on its own (checked on 5.6.2 and 6.0.1). `src/wizard/style.ts` decides
  the color level and hands chalk that level, so the packages never decide whether color is allowed.
- `web-tree-sitter` 0.25.10, `tree-sitter-typescript` 0.23.2 and `tree-sitter-go` 0.25.0 (vendored WASM):
  asked by the owner on 2026-12-05 as the parser for the context graph.
- `reylo` 0.9.0 and `typescript` 7.1.0-beta (development only): asked by the owner on 2026-12-02 for the
  usage log ([usage store build](../features/usage-store-build.md)).
- `bun` moved from 1.3.4 to 1.4.5 with the usage log.

## Provider adapters stay TypeScript

A second implementation language for provider adapters is a non-goal. Adapters are TypeScript modules
behind the `ProviderAdapter` interface (`src/providers/types.ts`).
