/**
 * The one place every `git` the workspace modules run gets its environment. A sibling's clone is
 * read as it is: Wachiman never fetches (docs/features/local-review.md, docs/features/distributed-repo.md), so a partial clone must not fetch a
 * missing blob on the side, and replacement refs (`git replace`) must not change what a commit
 * or tag contains.
 */
import { gitEnv, spawnGit, type GitRunner } from "../evidence";

/** The engine's minimal git environment, plus: no lazy fetch from a promisor remote, no replacement objects. */
export const workspaceGitEnv = () => ({ ...gitEnv(), GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });

/**
 * The `GitRunner` of the workspace modules. It delegates to the engine's runner so the options
 * stay the same, but with the workspace environment as the whole environment of the call: the process environment (proxy or credential variables, for instance) is not inherited.
 */
export const workspaceGit: GitRunner = (args, opts) => spawnGit(args, opts, workspaceGitEnv());

/** True when git's message says an object is absent locally (for instance a blob a partial clone never downloaded). */
export const isMissingObject = (message: string) =>
  /could not fetch .* from promisor remote|lazy fetching disabled|unable to read/i.test(message);

export const MISSING_OBJECT_MESSAGE = "object not present locally; Wachiman never fetches";
