import type { DataPathQuestion } from "./types";

/**
 * Pattern: secret redaction, payload scrubbing, or secret/token regex matching
 * (docs/features/review-questions.md). Fires only on production code files whose added lines
 * introduce or change a redactor/sanitizer or a secret/token regex.
 */
const TEXT = `For each redactor, sanitizer or secret/token regex these lines add or change, check from the code:
1. If a recursive scrubber walks dicts, objects, maps, headers, query params or nested containers, does it scrub both string keys and values? Leaving string keys unscrubbed in a generic recursive scrubber is a defect—report it unless a closed schema constrains keys at every depth.
2. Do secret/token regexes match encoded variants this path can carry (URL-encoded \`%XX\` such as \`%2B\`/\`%2F\`/\`%3D\` for \`+\`/\`/\`/\`=\`, base64url, escaped JSON) without truncating or missing the secret?
Report a finding only with the exact scrubber/regex line and a concrete bypass input.`;

/** Only source files: docs, styles, config and prose never implement runtime redaction. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;

/** Tests define fixture tokens and assertions on purpose; the question targets production paths. */
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

/** Verbs that strongly signal redaction or scrubbing. */
const STRONG_REDACT_VERB =
  /\b(?:scrub|redact)\w*|\bmask(?:_?(?:secrets?|tokens?|keys?|pii|credentials?|headers?|passwords?|passwds?|sensitive|auth|values?)|(?:Secret|Token|Key|Pii|Credential|Header|Password|Passwd|Sensitive|Auth|Value)\w*)\b/i;

/** Broader sanitization verbs (excluded when standalone e.g. sanitizeFilename unless paired with container/sensitive cues). */
const SANITIZE_VERB = /\bsaniti[sz]\w*/i;

/** Sensitive-data or telemetry/logging contexts where redaction invariants matter. */
const SENSITIVE_CONTEXT =
  /\b(?:secrets?|tokens?|credentials?|api_?keys?|passw(?:or)?ds?|jwts?|bearer|auth(?:orization)?|pii|cookies?|headers?|query_?params?|telemetry|before_send|whsec_)\b/i;

/** Structural / container traversal cues for recursive sanitizers. */
const CONTAINER_TRAVERSAL =
  /\.items\s*\(|\bObject\.(?:entries|keys|fromEntries)\s*\(|\bisinstance\s*\([^,]+,\s*(?:dict|Mapping)\b|\btypeof\s+\w+\s*===?\s*["']object["']|\bfor\s+\w+\s*,\s*\w+\s*:?=\s*range\b|\b\.iter\s*\(\s*\)/;

/** Regex construction or substitution calls, or a JS regex literal (including `/` inside `[...]` or `\/`). */
const REGEX_OP =
  /\bre\.(?:compile|sub|search|match|findall|finditer)\s*\(|\bnew\s+RegExp\s*\(|\bregexp\.(?:Must)?Compile\s*\(|\bRegex::new\s*\(|\bPattern\.compile\s*\(|(?:^|[=(,:\s])\/(?:\\.|\[[^\n\]]*\]|[^/\s*\\])(?:\\.|\[[^\n\]]*\]|[^/\n\\])*\/[dgimsuvy]*[.;,)\s]|\.replace(?:All)?\s*\(/;

/** Known secret/token prefixes inside a pattern or string. */
const SECRET_PREFIX = /whsec_|bucdp_|gh[pous]_|glpat-|xox[baprs]-|AKIA|AIza|\bsk[-_]|\bpk[-_]|\beyJ|-----BEGIN\s+[A-Z ]*PRIVATE\s+KEY/;

/** Regex assigned to a variable/constant named after secrets, tokens or redaction. */
const SECRET_REGEX_ASSIGN =
  /\b\w*(?:secrets?|tokens?|credentials?|api_?keys?|auth_?tokens?|jwt|bearer|redact|scrub|saniti[sz])\w*\s*(?::[^=]+)?=\s*(?:re\.compile|new\s+RegExp|regexp\.(?:Must)?Compile|Regex::new|Pattern\.compile|\/)/i;

export const QUESTION: DataPathQuestion = {
  id: "secret-redaction",
  title: "Secret redaction coverage and encoded-token matching",
  text: TEXT,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const code = addedLines.filter((line) => !COMMENT_LINE.test(line));
    if (code.length === 0) return false;

    const hasStrongRedact = code.some((line) => STRONG_REDACT_VERB.test(line));
    const hasSanitize = code.some((line) => SANITIZE_VERB.test(line));
    const hasSensitive = code.some((line) => SENSITIVE_CONTEXT.test(line));
    const hasTraversal = code.some((line) => CONTAINER_TRAVERSAL.test(line));
    const hasRegex = code.some((line) => REGEX_OP.test(line));

    if (hasStrongRedact && (hasSensitive || hasTraversal || hasRegex)) return true;
    if (hasSanitize && (hasSensitive || hasTraversal)) return true;
    if (hasRegex && code.some((line) => SECRET_PREFIX.test(line) || SECRET_REGEX_ASSIGN.test(line))) return true;
    return false;
  },
};
