/**
 * Where the files are, for an agent whose session does not start in the pull request's head.
 *
 * Both adapters start the agent in an empty scratch directory so that nothing in the head (a
 * `CLAUDE.md`, an `AGENTS.md`, a skill, a settings file) is discovered as instructions. The
 * engine's own prompt refers to head files by repository-relative name, so the model is told the
 * absolute location of the head and of the scratch files here.
 */
export function locatePrompt(prompt: string, repoDir: string, addDirs: string[], opts: { shell: boolean }) {
  const extra = addDirs.length > 0 ? ` The scratch files the prompt mentions are under ${addDirs.join(", ")}.` : "";
  const how = opts.shell
    ? "read files there by absolute path, or cd into it at the start of each command"
    : "read files there by their absolute path (the repository root followed by the relative path)";
  return `The repository to review is checked out at ${repoDir}. Every relative path below is relative to it: ${how}. When you report a path, give it relative to the repository root, never absolute.${extra} Only read: never build, test or run the repository's code.\n\n${prompt}`;
}

/**
 * Formats the adapter's absolute repository and scratch locators for insertion between
 * `sharedPrefix` and `taskSuffix` in a split request. Keeps per-call temporary paths out of the
 * shared prefix.
 */
export function formatSplitLocationBlock(repoDir: string, addDirs: string[], opts: { shell: boolean }): string {
  const extra = addDirs.length > 0 ? ` The scratch files the prompt mentions are under ${addDirs.join(", ")}.` : "";
  const how = opts.shell
    ? "read files there by absolute path, or cd into it at the start of each command"
    : "read files there by their absolute path (the repository root followed by the relative path)";
  return `The repository to review is checked out at ${repoDir}. Every repository-relative path in this prompt is relative to it: ${how}. When you report a path, give it relative to the repository root, never absolute.${extra} Only read: never build, test or run the repository's code.`;
}

/**
 * Single assembly point for split requests: places `sharedPrefix` first unchanged, inserts the
 * adapter's absolute repo/scratch locator block next, and appends `taskSuffix` last.
 */
export function assembleSplitUserPrompt(
  parts: { sharedPrefix: string; taskSuffix: string },
  repoDir: string,
  addDirs: string[],
  opts: { shell: boolean },
): string {
  return `${parts.sharedPrefix}\n\n${formatSplitLocationBlock(repoDir, addDirs, opts)}\n\n${parts.taskSuffix}`;
}
