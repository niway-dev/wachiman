import type { DataPathQuestion } from "./types";

/**
 * Secret redaction, payload scrubbing, and secret/token regex trigger
 * (docs/features/review-questions.md).
 */
const TEXT = `For each redactor, sanitizer or secret/token regex these lines add or change, check from the code:
1. If a recursive scrubber walks dicts, objects, maps, headers, query params or nested containers, does it scrub both string keys and values? Leaving string keys unscrubbed in a generic recursive scrubber is a defect—report it unless a closed schema constrains keys at every depth.
2. Do secret/token regexes match encoded variants this path can carry (URL-encoded \`%XX\` such as \`%2B\`/\`%2F\`/\`%3D\` for \`+\`/\`/\`/\`=\`, base64url, escaped JSON) without truncating or missing the secret?
Report a finding only with the exact scrubber/regex line and a concrete bypass input.`;

const WINDOW = 40;
const MAX_LINE = 500;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php|lua)$/i;
const TEST_FILE = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|__mocks__)\/|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$)/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

const STRONG_REDACT_VERB =
  /(?:scrub|redact)|mask(?:_?(?:secrets?|tokens?|keys?|pii|credentials?|headers?|passwords?|passwds?|sensitive|auth|values?)|(?:Secret|Token|Key|Pii|Credential|Header|Password|Passwd|Sensitive|Auth|Value))/i;
const SANITIZE_VERB = /saniti[sz]/i;
const SENSITIVE_CONTEXT =
  /\b(?:secrets?|tokens?|credentials?|api_?keys?|passw(?:or)?ds?|jwts?|bearer|auth(?:orization)?|pii|cookies?|query_?params?|telemetry|before_send|whsec_)\b/i;
const CONTAINER_TRAVERSAL =
  /\.items\s*\(|\bObject\.(?:entries|keys|fromEntries)\s*\(|\bisinstance\s*\([^,]+,\s*(?:dict|Mapping)\b|\btypeof\s+\w+\s*===?\s*["']object["']|\bfor\s+\w+\s*,\s*\w+\s*:?=\s*range\b|\b\.iter\s*\(\s*\)/;
const REGEX_OP =
  /\bre\.(?:compile|sub|search|match|findall|finditer)\s*\(|\bnew\s+RegExp\s*\(|\bregexp\.(?:Must)?Compile\s*\(|\bRegex::new\s*\(|\bPattern\.compile\s*\(|(?:^|[=(,:\s])\/(?:\\.|\[[^\n\]]*\]|[^/\s*\\[])(?:\\.|\[[^\n\]]*\]|[^/\n\\[])*\/[dgimsuvy]*[.;,)\s]/;
const SECRET_PREFIX =
  /whsec_|bucdp_|gh[pous]_|glpat-|xox[baprs]-|AKIA|AIza|\bsk-(?!\s)|\bsk_(?:live|test)_|\bpk_(?:live|test)_|\beyJ|-----BEGIN\s+[A-Z ]*PRIVATE\s+KEY/;
const SECRET_REGEX_ASSIGN =
  /\b\w*(?:secrets?|tokens?|credentials?|api_?keys?|auth_?tokens?|jwt|bearer|redact|scrub|saniti[sz])\w*\s*(?::[^=]+)?=\s*(?:re\.compile|new\s+RegExp|regexp\.(?:Must)?Compile|Regex::new|Pattern\.compile|\/)/i;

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

export const QUESTION: DataPathQuestion = {
  id: "secret-redaction",
  title: "Secret redaction coverage and encoded-token matching",
  text: TEXT,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const lines = addedLines.map((line) => (line.length > MAX_LINE || COMMENT_LINE.test(line) ? "" : line));
    if (lines.every((line) => line === "")) return false;

    const strongRedact = lines.map((line) => line !== "" && STRONG_REDACT_VERB.test(line));
    const sanitize = lines.map((line) => line !== "" && SANITIZE_VERB.test(line));
    const sensitive = lines.map((line) => line !== "" && SENSITIVE_CONTEXT.test(line));
    const traversal = lines.map((line) => line !== "" && CONTAINER_TRAVERSAL.test(line));
    const regex = lines.map((line) => line !== "" && REGEX_OP.test(line));
    const secretCue = lines.map((line) => line !== "" && (SECRET_PREFIX.test(line) || SECRET_REGEX_ASSIGN.test(line)));

    const sensitiveNear = prefixCounts(sensitive);
    const traversalNear = prefixCounts(traversal);
    const regexNear = prefixCounts(regex);
    const secretCueNear = prefixCounts(secretCue);

    for (let i = 0; i < lines.length; i++) {
      if (strongRedact[i] && (near(sensitiveNear, i) || near(traversalNear, i) || near(regexNear, i))) return true;
      if (sanitize[i] && (near(sensitiveNear, i) || near(traversalNear, i))) return true;
      if (regex[i] && near(secretCueNear, i)) return true;
    }
    return false;
  },
};
