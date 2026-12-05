/** Directories whose files are somebody else's code or build output: a definition there is never what a review needs. */
const EXCLUDED_DIRECTORIES = new Set(["node_modules", "vendor", "dist", "build", "third_party", ".git"]);

/** Machine-written files by name; a declaration file (`*.d.ts`) is handled apart, because a change may touch one. */
const GENERATED = [/\.pb\.go$/, /_generated\.[^/]+$/, /\.gen\.go$/, /\.min\.js$/];

/**
 * The files worth indexing: the tracked files minus dependency and build directories at any depth, generated files and
 * declaration files. A file the change itself touches always stays: the graph's symbols come from those files.
 */
export function indexableFiles(tracked: readonly string[], changed: readonly string[]): string[] {
  const keep = new Set(changed);
  return tracked.filter((file) => {
    if (keep.has(file)) return true;
    const parts = file.split("/");
    if (parts.slice(0, -1).some((part) => EXCLUDED_DIRECTORIES.has(part))) return false;
    if (file.endsWith(".d.ts")) return false;
    return !GENERATED.some((pattern) => pattern.test(file));
  });
}
