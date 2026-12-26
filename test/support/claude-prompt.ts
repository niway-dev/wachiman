// See docs/providers/claude-code.md#when-the-turn-cap-stops-a-call.
export const CLAUDE_PROMPT = `
let prompt = "";
if (args.includes("--input-format")) {
  for await (const line of console) {
    prompt = JSON.parse(line).message.content;
    break;
  }
} else prompt = await Bun.stdin.text();
`;

export const CLAUDE_PROMPT_SHELL = `"${process.execPath}" -e 'const args = process.argv; ${CLAUDE_PROMPT} process.stdout.write(prompt)' -- "$@"`;
