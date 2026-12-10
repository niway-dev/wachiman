const EXCLUDED_DIRECTORIES = new Set(["node_modules", "vendor", "third_party", ".git"]);

/** Build output at the repository root only: `internal/build` and `src/dist` are ordinary source directories. */
const EXCLUDED_ROOT_DIRECTORIES = new Set(["dist", "build"]);

const GENERATED = [/\.pb\.go$/, /_generated\.[^/]+$/, /\.gen\.go$/, /\.sql\.go$/, /\.min\.js$/];

/** Machine-written source (protobuf, sqlc, code generators, minified bundles): never indexed unless changed, and never production logic. */
export function isGeneratedFile(file: string): boolean {
  return GENERATED.some((pattern) => pattern.test(file));
}

/**
 * The files worth indexing: the tracked files minus dependency directories at any depth, build output at the root, generated files and
 * declaration files. A file the change itself touches always stays: the graph's symbols come from those files.
 */
export function indexableFiles(tracked: readonly string[], changed: readonly string[]): string[] {
  const keep = new Set(changed);
  return tracked.filter((file) => {
    if (keep.has(file)) return true;
    const parts = file.split("/");
    const directories = parts.slice(0, -1);
    if (directories.some((part) => EXCLUDED_DIRECTORIES.has(part))) return false;
    if (directories.length > 0 && EXCLUDED_ROOT_DIRECTORIES.has(directories[0]!)) return false;
    if (file.endsWith(".d.ts")) return false;
    return !isGeneratedFile(file);
  });
}
