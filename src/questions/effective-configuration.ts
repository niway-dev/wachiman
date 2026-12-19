import { codeLines, maskLiterals } from "./source-lines";
import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

/**
 * Effective configuration & negative lookup provenance trigger.
 * Catches (1) changed defaults/modes/discriminators flowing into downstream presets or capability
 * tables, and (2) negative capability lookups triggering destructive/persistent state resets when
 * absence reflects incomplete or uninitialized data rather than an authoritative false.
 */
const TEXT = `When these lines change a default mode, policy, preset, or discriminator—or act on a negative capability lookup—check from the code:
1. Follow the changed value past the first local flag into every downstream config object, preset table, enum map, or factory, and compare all effective capabilities before and after.
2. Before clearing or persisting user state on a negative lookup (\`false\` or missing entry), trace the lookup to its backing source and verify whether absence proves the feature is unsupported or merely reflects an incomplete, bundled, or not-yet-loaded list.
Report a finding only with the exact downstream consumer or backing-source lines.`;

const WINDOW = 35;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;

/** Default/mode/preset/policy/profile/strategy discriminator assignment or fallback to a string/enum literal. */
const DISCRIMINATOR_ASSIGN =
  /\b(?:[a-z]\w*(?:Mode|Preset|Policy|Profile|Strategy|Tier|Driver|Provider|Backend)|[a-z_]\w*_(?:mode|preset|policy|profile|strategy|tier|driver|provider|backend)|defaultMode|effectiveMode|defaultPreset|defaultPolicy|mode|preset|policy|profile|strategy)\s*(?::[^=]+)?(?<![=!<>])=(?!=)\s*[^=\n]*(?:\?\?|\|\||\?|["'`][a-zA-Z0-9_-]+["'`]|[A-Z][A-Za-z0-9_]*\.[A-Za-z0-9_]+)/;

/** Downstream handoff of a discriminator into config, options, preset lookup, or capability flags. */
const CONFIG_HANDOFF =
  /\b(?:config|options|opts|settings|preset|presets|capabilities|features|permissions|flags|tools|profile|policy)\b|\.(?:mode|preset|policy|profile|strategy)\b|\benable[A-Z]\w*|\bdisable[A-Z]\w*|\ballow[A-Z]\w*/;

/**
 * Negated capability lookup (`!hasX(...)`, `!supportsX(...)`, `canX(...) === false`), case-sensitive for camelCase.
 * `isX` is left out: `!isEmpty`, `!isValid` and `isReady(x) === false` are ordinary predicates, not capability
 * lookups, and a support predicate spelled `isSupported` is caught by the flag form below.
 */
const NEGATIVE_LOOKUP_CAMEL =
  /!\s*(?:has|supports|can|allows)[A-Z]\w*\s*\(|\b(?:has|supports|can|allows)[A-Z]\w*\s*\([^)]{0,120}\)\s*===?\s*false\b/;
/** Boolean capability/support flag check (`if (!is_supported)`, `if (!isSupported(x))`, `if (modelSupportsX === false)`). */
const NEGATIVE_LOOKUP_FLAG =
  /\bif\s*\([^)\n]{0,120}(?:!\s*\w*(?:capable|support(?:s|ed)?|capability|available)\w*\b|\b\w*(?:capable|support(?:s|ed)?|capability|available)\w*\s*===?\s*false\b)/i;
const NEGATIVE_LOOKUP = (line: string) => NEGATIVE_LOOKUP_CAMEL.test(line) || NEGATIVE_LOOKUP_FLAG.test(line);

/** Persistent or destructive state update gated on that lookup (clearing, resetting, saving, persisting). */
const STATE_CLEAR_OR_PERSIST =
  /\b(?:clear|reset|unset|delete|remove|persist|save|write|store|set[A-Z]\w*|on[A-Z]\w*Change)\s*\([^)]{0,120}(?:undefined|null|""|''|false|default|none|empty)|\b(?:persist[A-Z]\w*|save[A-Z]\w*|clear[A-Z]\w*|reset[A-Z]\w*)\s*\(/;

function prefixCounts(marks: boolean[]): number[] {
  const prefix = [0];
  for (const m of marks) prefix.push(prefix[prefix.length - 1]! + (m ? 1 : 0));
  return prefix;
}

function near(prefix: number[], at: number): boolean {
  const lo = Math.max(0, at - WINDOW);
  const hi = Math.min(prefix.length - 1, at + WINDOW + 1);
  return prefix[hi]! - prefix[lo]! > 0;
}

/** Whether a mark lies on line `at` or within `WINDOW` lines after it. */
function after(prefix: number[], at: number): boolean {
  const hi = Math.min(prefix.length - 1, at + WINDOW + 1);
  return prefix[hi]! - prefix[at]! > 0;
}

function fileSignals(addedLines: readonly string[]): { discriminator: boolean; negativeLookup: boolean } {
  const lines = codeLines(addedLines).map((line) => maskLiterals(line));
  if (lines.every((l) => l === "")) return { discriminator: false, negativeLookup: false };

  const assign = lines.map((l) => l !== "" && DISCRIMINATOR_ASSIGN.test(l));
  const handoff = lines.map((l) => l !== "" && CONFIG_HANDOFF.test(l));
  const neg = lines.map((l) => l !== "" && NEGATIVE_LOOKUP(l));
  const mutate = lines.map((l) => l !== "" && STATE_CLEAR_OR_PERSIST.test(l));

  const handoffNear = prefixCounts(handoff);
  const mutateNear = prefixCounts(mutate);

  let discriminator = false;
  let negativeLookup = false;
  for (let i = 0; i < lines.length; i++) {
    if (assign[i] && near(handoffNear, i)) discriminator = true;
    if (neg[i] && after(mutateNear, i)) negativeLookup = true;
    if (discriminator && negativeLookup) break;
  }
  return { discriminator, negativeLookup };
}

export const QUESTION: DataPathQuestion = {
  id: "effective-configuration",
  title: "Effective configuration downstream and negative lookup provenance",
  text: TEXT,
  escalates: false,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const { discriminator, negativeLookup } = fileSignals(addedLines);
    return discriminator || negativeLookup;
  },
  obligations(files: readonly QuestionFileInput[]) {
    const out: QuestionObligation[] = [];
    const configFiles: string[] = [];
    const negFiles: string[] = [];
    for (const f of files) {
      if (!CODE_FILE.test(f.filename) || TEST_FILE.test(f.filename)) continue;
      const sig = fileSignals(f.addedLines);
      if (sig.discriminator) configFiles.push(f.filename);
      if (sig.negativeLookup) negFiles.push(f.filename);
    }
    if (configFiles.length > 0) {
      out.push({
        id: "effective-configuration:downstream-consumers",
        title: "Downstream effective configuration and implicit presets",
        check:
          "Follow the changed default/mode/policy past the first local flag into every downstream config object, preset lookup table, switch, or factory. Compare all effective capabilities/options between the old and new values, and report every unintended capability loss separately from local flags.",
        locations: configFiles,
        keywords: ["preset", "mode", "config", "capability", "capabilities", "default", "policy", "enable", "disable"],
      });
    }
    if (negFiles.length > 0) {
      out.push({
        id: "effective-configuration:negative-lookup-provenance",
        title: "Negative lookup provenance before clearing or persisting state",
        check:
          "Trace the negative capability/membership lookup to its backing data source. Verify whether `false` or an absent entry is authoritative or can occur before live/async data finishes loading (e.g., an incomplete static/bundled catalog). Report if a transient false clears or overwrites a user's explicit setting.",
        locations: negFiles,
        keywords: ["catalog", "lookup", "live", "clear", "persist", "absent", "missing", "capability", "capabilities", "stale"],
      });
    }
    return out;
  },
};
