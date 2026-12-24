import { describe, expect, test } from "bun:test";
import { pruneInstructions } from "./prune-instructions";

const DOC = `# Project

Preamble about \`apps/mobile\`, always kept.

## Style

Write short names. Use Node.js idioms and read/write helpers.

## Web app

\`apps/web/\` renders with React; see \`apps/web/src/router.tsx\`.

## API

Handlers live in \`src/api/\`.

## Go services

Run \`gofmt\` on them.

## Commit messages

Follow [the guide](docs/commits.md).

## Security

- Never log a token.
- Read \`apps/auth/secrets.ts\` first.

## Migrations

- A migration in \`db/migrations/\` must be reversible.

\`\`\`
# not a heading
\`\`\`
`;

const prune = (changed: string[]) => pruneInstructions(DOC, "AGENTS.md", changed);
const headings = (text: string) => [...text.matchAll(/^## (.*)$/gm)].map((m) => m[1]);

describe("pruneInstructions", () => {
  test("keeps the preamble, general sections and the ones about the change; names the rest and the file", () => {
    const out = prune(["src/api/users.ts"]);
    expect(out).toContain("Preamble about `apps/mobile`");
    expect(headings(out)).toEqual(["Style", "API", "Commit messages", "Security"]);
    expect(out).toContain('"Web app", "Go services", "Migrations". Read them in AGENTS.md');
    expect(out).not.toContain("renders with React");
  });

  test("a rules section with a rule that names no path stays; one scoped to a path goes only when the path is outside", () => {
    expect(prune(["README.md"])).toContain("Never log a token.");
    expect(prune(["README.md"])).not.toContain("must be reversible");
    expect(prune(["db/migrations/001.sql"])).toContain("must be reversible");
  });

  test("a path in a neighbouring sentence does not scope a rule", () => {
    const doc =
      "## State\n\nNever write state outside the app directory. `frontend/src/main.ts` pins it for the desktop shell, which also covers the cache, the cookies and the crash dumps of every window it opens.\n";
    expect(pruneInstructions(doc, "CLAUDE.md", ["backend/a.go"])).toBe(doc);
  });

  test("an extension, a tool or a glob that matches the change keeps a section", () => {
    expect(headings(prune(["cmd/main.go"]))).toContain("Go services");
    expect(headings(prune(["apps/web/a.css"]))).toContain("Web app");
    const globbed = "## Styles\n\nTokens only, for `**/*.css`.\n\n## Other\n\nx\n";
    expect(pruneInstructions(globbed, "CLAUDE.md", ["a/b.css"])).toBe(globbed);
  });

  test("a child of a scoped heading goes with it", () => {
    const doc =
      "## `apps/web` rules\n\nUse tokens.\n\n### Forms\n\nYou must validate every form, with the shared schema, on submit and on blur, and show the message next to the field that failed it.\n\n## Always\n\nx\n";
    expect(pruneInstructions(doc, "CLAUDE.md", ["apps/api/a.ts"])).toContain('"`apps/web` rules", "Forms"');
    expect(pruneInstructions(doc, "CLAUDE.md", ["apps/web/a.ts"])).toBe(doc);
  });

  test("nothing to drop leaves the content byte for byte", () => {
    const doc = "# T\n\n## A\n\nx\n";
    expect(pruneInstructions(doc, "AGENTS.md", ["a.ts"])).toBe(doc);
  });
});
