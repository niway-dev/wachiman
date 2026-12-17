/**
 * `effort: auto`: the reasoning effort of a local review, picked from the size and the risk of the diff
 * instead of one value for every change (docs/features/providers.md, docs/providers/antigravity.md).
 *
 * A one-line documentation fix and a 600-line change to an authentication module do not need the same
 * reasoning budget, and on a subscription the budget is what runs out. The rule is deterministic and costs
 * nothing: it reads only the changed files, their counts of lines, the repository's `paths` rules and the
 * same sensitive-boundary words the adaptive squad uses (`squad/gate.ts`), never a model.
 *
 *   small  (`low`)    no production code, or at most 50 changed production lines in at most 3 files
 *   medium (`medium`) 51 to 250 changed production lines, or more than 3 production files
 *   large  (`high`)   more than 250 changed production lines, or any sensitive boundary
 *
 * A sensitive boundary is a critical or high `paths` rule match, or an authentication, billing,
 * cryptography, migration, permission or persistence path or added line. It makes the change large however
 * small it is. The verifier runs one step lower on a large change (`medium`) and at the change's own effort
 * otherwise, unless `WACHIMAN_VERIFIER_EFFORT` named it.
 */
import { isGeneratedFile } from "./context-graph/indexable";
import { fileKind, type ReviewFile } from "./engine";
import type { PathRule } from "./repo-settings";
import { pathRuleDanger, sensitiveBoundaries } from "./squad/gate";
import type { Effort } from "./providers/types";

/** At most this many changed production lines, in at most `SMALL_MAX_FILES` files, is a small change. */
export const SMALL_MAX_LINES = 50;
export const SMALL_MAX_FILES = 3;
/** More than this many changed production lines is a large change. */
export const MEDIUM_MAX_LINES = 250;

export const SIZE_TIERS = ["small", "medium", "large"] as const;
export type SizeTier = (typeof SIZE_TIERS)[number];

/** The effort of the review calls and of the verifier, for each tier. */
export const TIER_EFFORT: Record<SizeTier, { effort: Effort; verifierEffort: Effort }> = {
  small: { effort: "low", verifierEffort: "low" },
  medium: { effort: "medium", verifierEffort: "medium" },
  large: { effort: "high", verifierEffort: "medium" },
};

export interface AdaptiveEffort {
  tier: SizeTier;
  effort: Effort;
  verifierEffort: Effort;
  productionFiles: number;
  productionLines: number;
  /** The signals that made the change sensitive, one line each; empty unless it did. */
  signals: string[];
  /** One sentence for the log: `medium PR, 112 production lines`. */
  reason: string;
}

/** Settings and manifests: they change behaviour, but their line count says nothing about how hard the review is. */
const CONFIG_FILE =
  /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|properties|lock|lockb)$|(^|\/)\.(gitignore|gitattributes|editorconfig|npmrc|prettierignore)$/i;

/** True for a file that is production code: not a test, a document, a generated file or a settings file. */
function isProduction(path: string): boolean {
  if (fileKind(path) !== "code" || isGeneratedFile(path)) return false;
  // A workflow runs with the repository's secrets: it is code, whatever its extension.
  return path.startsWith(".github/") || !CONFIG_FILE.test(path);
}

/** The effort `files` call for. `files` are the ones the review reads (after exclusions); `pathRules` are the repository's. */
export function resolveAdaptiveEffort(files: readonly ReviewFile[], pathRules?: readonly PathRule[]): AdaptiveEffort {
  const code = files.filter((f) => fileKind(f.filename) === "code");
  const production = files.filter((f) => isProduction(f.filename));
  const productionLines = production.reduce((sum, f) => sum + f.additions + f.deletions, 0);
  const signals = [
    ...pathRuleDanger(code, pathRules),
    ...sensitiveBoundaries(
      code.filter((f) => !isGeneratedFile(f.filename)),
      undefined,
    ),
  ];
  const tier: SizeTier =
    signals.length > 0 || productionLines > MEDIUM_MAX_LINES
      ? "large"
      : productionLines > SMALL_MAX_LINES || production.length > SMALL_MAX_FILES
        ? "medium"
        : "small";
  const counts = `${productionLines} production line${productionLines === 1 ? "" : "s"}${tier === "medium" && productionLines <= SMALL_MAX_LINES ? ` in ${production.length} files` : ""}`;
  const reason =
    tier === "large" && signals.length > 0
      ? `large PR, sensitive: ${signals[0]}${signals.length > 1 ? ` (+${signals.length - 1} more)` : ""}; ${counts}`
      : `${tier} PR, ${counts}`;
  return { tier, ...TIER_EFFORT[tier], productionFiles: production.length, productionLines, signals, reason };
}
