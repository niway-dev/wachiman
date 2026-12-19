import type { DataPathQuestion, QuestionFileInput, QuestionObligation } from "./types";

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
const MAX_WITNESSES = 2;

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
const HOOK_REGISTRATION =
  /\b(?:before_send|beforeSend|on_event|onEvent|add_processor|addProcessor|interceptor|middleware|hook)\s*(?:=|:|\()/;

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

function cleanLines(addedLines: readonly string[]): string[] {
  return addedLines.map((line) => (line.length > MAX_LINE || COMMENT_LINE.test(line) ? "" : line));
}

export interface SecretRegexWitness {
  file: string;
  prefix: string;
  charClass: string;
  minLength: number;
  variant: "url-encoded" | "base64url";
  rawSample: string;
  encodedSample: string;
  summary: string;
}

/**
 * Extracts raw regex pattern literals from added source lines without executing any PR code.
 */
function extractPatternLiterals(line: string): string[] {
  const out: string[] = [];
  // Python r'...' / r"...", Rust r#"..."# / r"...", Go `...`, quoted args to compile/RegExp
  for (const m of line.matchAll(
    /(?:re\.(?:compile|sub|search|match|findall|finditer)|regexp\.(?:Must)?Compile|Regex::new|Pattern\.compile|new\s+RegExp)\s*\(\s*(?:r#*"([^"]+)"#*|r'([^']+)'|`([^`]+)`|"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)')/g,
  )) {
    const pat = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
    if (pat) out.push(pat);
  }
  // Standalone raw/quoted regex entries inside arrays or tuples on a secret-prefix line
  if (out.length === 0 && SECRET_PREFIX.test(line)) {
    for (const m of line.matchAll(/(?:r#*"([^"]+)"#*|r'([^']+)'|`([^`]+)`|"([^"]+)"|'([^']+)')/g)) {
      const pat = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5];
      if (pat && pat.includes("[") && pat.includes("]")) out.push(pat);
    }
  }
  // JS/TS regex literal `/pattern/flags`
  for (const m of line.matchAll(
    /(?:^|[=(,:\s])\/((?:\\.|\[[^\n\]]*\]|[^/\s*\\[])(?:\\.|\[[^\n\]]*\]|[^/\n\\[])*)\/[dgimsuvy]*(?=[.;,)\s]|$)/g,
  )) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

const PERCENT_ESCAPE_RE = /(?:\\x25|\\u0025|\\u\{0*25\}|\\0?45(?![0-7]))/gi;
const OPAQUE_ESCAPE_RE = /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|\\u\{[0-9a-f]+\}|\\[0-7]{2,3}/i;
const SAFE_RANGE_RE = /([^\\])-([^\\])/g;

/** Whether an unescaped range `x-y` in a class body covers the character with this code (for example `+-/` covers `-`). */
function rangeIncludes(inner: string, code: number): boolean {
  for (const m of inner.matchAll(SAFE_RANGE_RE)) {
    const lo = m[1]!.charCodeAt(0);
    const hi = m[2]!.charCodeAt(0);
    if (lo <= code && code <= hi) return true;
  }
  return false;
}

/**
 * Whether a class body (without its brackets or a leading `^`) admits a literal `-`: an escaped `\-`, or a `-` that is
 * not between the two ends of a range (first, last, or right after a range or another dash). `!-#` is a range, not a dash.
 */
function classHasLiteralDash(inner: string): boolean {
  let i = 0;
  while (i < inner.length) {
    const c = inner[i]!;
    if (c === "\\") {
      if (inner[i + 1] === "-") return true;
      i += 2;
      continue;
    }
    if (c === "-") return true;
    // `c-x` is a range when a non-`]` character follows the dash; skip its three characters (an escaped end counts as one atom).
    if (inner[i + 1] === "-" && i + 2 < inner.length) {
      i += inner[i + 2] === "\\" ? 4 : 3;
      continue;
    }
    i += 1;
  }
  return false;
}

/** Parses whether a single character class body `[...]` permits specific literal punctuation characters. */
function charClassFeatures(body: string): {
  negated: boolean;
  hasAlphaNum: boolean;
  hasOpaqueEscape: boolean;
  hasPlus: boolean;
  hasSlash: boolean;
  hasEquals: boolean;
  hasPercent: boolean;
  hasDash: boolean;
  hasUnderscore: boolean;
} {
  const negated = body.startsWith("^");
  const inner = negated ? body.slice(1) : body;
  const hasEscapedPercent = PERCENT_ESCAPE_RE.test(inner);
  PERCENT_ESCAPE_RE.lastIndex = 0;
  const withoutPercentEscapes = inner.replace(PERCENT_ESCAPE_RE, "%");
  const hasOpaqueEscape = OPAQUE_ESCAPE_RE.test(withoutPercentEscapes);
  // Unescape `\/`, `\+`, `\-`, `\_`, `\%`, `\=` for membership inspection
  const flat = withoutPercentEscapes.replace(/\\([/+\-_%=\w])/g, "$1");
  const hasAlphaNum = /A-Z/.test(inner) && /a-z/.test(inner) && /0-9/.test(inner);
  const hasDash = classHasLiteralDash(inner) || rangeIncludes(inner, 0x2d);
  return {
    negated,
    hasAlphaNum,
    hasOpaqueEscape,
    hasPlus: flat.includes("+") || rangeIncludes(inner, 0x2b),
    hasSlash: flat.includes("/") || rangeIncludes(inner, 0x2f),
    hasEquals: flat.includes("=") || rangeIncludes(inner, 0x3d),
    hasPercent: hasEscapedPercent || flat.includes("%") || rangeIncludes(withoutPercentEscapes, 0x25),
    hasDash,
    hasUnderscore: flat.includes("_") || /\\w/.test(inner) || rangeIncludes(inner, 0x5f),
  };
}

function firstConcretePrefix(rawPrefix: string): string {
  // Handle grouped alternatives like `(?:whsec_|sk_live_)` or `(whsec_|other_)`
  const unwrapped = rawPrefix
    .replace(/^\(\?:/, "")
    .replace(/^\(/, "")
    .replace(/\)$/, "");
  const parts = unwrapped.split("|").map((p) => p.replace(/\\([_-])/g, "$1").trim());
  for (const part of parts) {
    if (/^[A-Za-z0-9_-]{3,24}$/.test(part)) return part;
  }
  const token = rawPrefix.match(SECRET_PREFIX)?.[0];
  return token && /^[A-Za-z0-9_-]+$/.test(token) ? token : "tok_";
}

/** Shortest body `buildBody` can make: `AAAA`, two punctuation marks, `BBBB`, four pad characters and a `=` tail. */
const MIN_BODY = 15;
/** Longest body a witness sample may have, to keep the prompt short. */
const MAX_SAMPLE = 64;

function buildBody(minLength: number, punct1: string, punct2: string, suffix: string, maxLength?: number): string {
  const target = Math.min(Math.max(minLength, 16), maxLength ?? Number.POSITIVE_INFINITY);
  const head = "AAAA";
  const mid = "BBBB";
  const padLen = Math.max(4, target - head.length - mid.length - punct1.length - punct2.length - suffix.length);
  return `${head}${punct1}${mid}${punct2}${"C".repeat(padLen)}${suffix}`;
}

const KNOWN_PREFIX_RE =
  /^(?:whsec_|bucdp_|gh[pous]_|glpat-|xox[baprs]-|AKIA|AIza|sk-(?:live_|test_)?|sk_(?:live|test)_|pk_(?:live|test)_|eyJ)/;
const TOKEN_CLASS_RE =
  /((?:\(\?:)?(?:whsec_|bucdp_|gh[pous]_|glpat-|xox[baprs]-|AKIA|AIza|sk-(?:live_|test_)?|sk_(?:live|test)_|pk_(?:live|test)_|eyJ|[A-Za-z0-9_-]{3,16}[_-])(?:\|[A-Za-z0-9_-]{3,16}[_-])*\)?)\[([^\n\]]{3,80})\](?:\{(\d+)(?:(,)(\d*))?\}|(\+))/g;

/** The repetition after the class as the regex writes it, and the lengths it allows (`max` undefined: unbounded). */
interface Quantifier {
  text: string;
  min: number;
  max?: number;
}

function quantifierOf(m: RegExpMatchArray): Quantifier {
  if (m[6]) return { text: "+", min: 1 };
  const min = Number(m[3]);
  if (!m[4]) return { text: `{${m[3]}}`, min, max: min };
  return m[5] ? { text: `{${m[3]},${m[5]}}`, min, max: Number(m[5]) } : { text: `{${m[3]},}`, min };
}

/** What happens to a token whose body stops matching after `stopAt` characters, given the regex's minimum length. */
function stopConsequence(stopAt: number, min: number): string {
  return min > stopAt
    ? `the ${stopAt} body characters before it are fewer than the minimum ${min}, so the token is not matched at all`
    : `only the ${stopAt} body characters before it are matched, and the rest of the token is left unredacted`;
}

/** Strict allowlist for character-class bodies interpolated into witness summaries (no whitespace, newlines, or prose). */
const SAFE_CHAR_CLASS_RE = /^[A-Za-z0-9+/=_\\.%^&|!~:@#*?,-]{3,40}$/;
const sanitizePath = (text: string) => text.replace(/[\r\n`<>]/g, "");

function witnessesForPattern(filename: string, pat: string, lineHasSecretContext: boolean, seen: Set<string>): SecretRegexWitness[] {
  const found: SecretRegexWitness[] = [];
  for (const m of pat.matchAll(TOKEN_CLASS_RE)) {
    const matchIndex = m.index ?? 0;
    const before = pat.slice(Math.max(0, matchIndex - 6), matchIndex);
    // Skip negative lookaheads/lookbehinds where the prefix/class is an exclusion guard.
    if (/\(\?(?:!|<!)\(?$/.test(before)) continue;
    const prefix = firstConcretePrefix(m[1]!);
    if (!KNOWN_PREFIX_RE.test(prefix) && !lineHasSecretContext) continue;
    const charClass = m[2]!;
    if (!SAFE_CHAR_CLASS_RE.test(charClass)) continue;
    const quant = quantifierOf(m);
    // A sample is at most MAX_SAMPLE body characters: a longer minimum gets no witness rather than one the regex does not match.
    if (quant.min > MAX_SAMPLE) continue;
    const minLength = Math.max(1, quant.min);
    // A bounded class too short to hold a sample with two punctuation marks gets no witness rather than a wrong one.
    if (quant.max !== undefined && quant.max < MIN_BODY) continue;
    const feat = charClassFeatures(charClass);
    if (feat.negated || !feat.hasAlphaNum || feat.hasOpaqueEscape) continue;

    const safeFile = sanitizePath(filename);
    const safePrefix = prefix;
    const safeClass = charClass;

    // Case 1: Accepts base64 punctuation (+, /, =) but omits `%` -> URL-encoded %2B/%2F/%3D breaks or truncates before minLength
    const urlKey = `${filename}:${prefix}:url-encoded`;
    if ((feat.hasPlus || feat.hasSlash || feat.hasEquals) && !feat.hasPercent && !seen.has(urlKey)) {
      seen.add(urlKey);
      const p1 = feat.hasPlus ? "+" : feat.hasSlash ? "/" : "=";
      const p2 = feat.hasSlash ? "/" : feat.hasPlus ? "+" : "=";
      const tail = feat.hasEquals ? "=" : "";
      const rawBody = buildBody(minLength, p1, p2, tail, quant.max);
      const encodedBody = rawBody.replaceAll("+", "%2B").replaceAll("/", "%2F").replaceAll("=", "%3D");
      const rawSample = `${prefix}${rawBody}`;
      const encodedSample = `${prefix}${encodedBody}`;
      found.push({
        file: filename,
        prefix,
        charClass: `[${charClass}]`,
        minLength,
        variant: "url-encoded",
        rawSample,
        encodedSample,
        summary: `${safeFile}: regex \`${safePrefix}[${safeClass}]${quant.text}\` matches raw \`${rawSample}\` but excludes \`%\`, so in URL-encoded \`${encodedSample}\` the match stops at the first \`%\`: ${stopConsequence(rawBody.indexOf(p1), quant.min)}.`,
      });
    }

    // Case 2: Accepts standard base64 (+ and /) but omits base64url (- or _)
    const b64Key = `${filename}:${prefix}:base64url`;
    if (feat.hasPlus && feat.hasSlash && (!feat.hasDash || !feat.hasUnderscore) && !seen.has(b64Key)) {
      seen.add(b64Key);
      const rawSample = `${prefix}${buildBody(minLength, "+", "/", "", quant.max)}`;
      const encodedBody = buildBody(minLength, "-", "_", "", quant.max);
      const encodedSample = `${prefix}${encodedBody}`;
      const missing = !feat.hasDash && !feat.hasUnderscore ? "-_" : !feat.hasDash ? "-" : "_";
      const stopAt = encodedBody.indexOf(feat.hasDash ? "_" : "-");
      found.push({
        file: filename,
        prefix,
        charClass: `[${charClass}]`,
        minLength,
        variant: "base64url",
        rawSample,
        encodedSample,
        summary: `${safeFile}: regex \`${safePrefix}[${safeClass}]${quant.text}\` accepts \`+/\` but omits base64url \`${missing}\`, so in \`${encodedSample}\` the match stops at the first \`${missing[0]}\`: ${stopConsequence(stopAt, quant.min)}.`,
      });
    }
  }
  return found;
}

function fileWitnesses(file: QuestionFileInput, seen: Set<string>, remaining: number): SecretRegexWitness[] {
  const out: SecretRegexWitness[] = [];
  for (const line of cleanLines(file.addedLines)) {
    if (line === "") continue;
    const lineHasSecretContext =
      STRONG_REDACT_VERB.test(line) ||
      SANITIZE_VERB.test(line) ||
      SECRET_PREFIX.test(line) ||
      SECRET_REGEX_ASSIGN.test(line) ||
      SENSITIVE_CONTEXT.test(line);
    for (const pat of extractPatternLiterals(line)) {
      out.push(...witnessesForPattern(file.filename, pat, lineHasSecretContext, seen));
      if (out.length >= remaining) return out.slice(0, remaining);
    }
  }
  return out;
}

/**
 * Generates compact, non-secret synthetic boundary witnesses for secret/token regexes found in the diff.
 * Pure static analysis—never executes untrusted PR code.
 */
export function extractSecretRegexWitnesses(files: readonly QuestionFileInput[]): SecretRegexWitness[] {
  const witnesses: SecretRegexWitness[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (!CODE_FILE.test(file.filename) || TEST_FILE.test(file.filename)) continue;
    witnesses.push(...fileWitnesses(file, seen, MAX_WITNESSES - witnesses.length));
    if (witnesses.length >= MAX_WITNESSES) return witnesses;
  }
  return witnesses;
}

/** True when this file's added lines show a redactor, sanitizer or secret/token regex near a sensitive cue. */
function applies(addedLines: string[], filename: string): boolean {
  if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
  const lines = cleanLines(addedLines);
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
}

export const QUESTION: DataPathQuestion = {
  id: "secret-redaction",
  title: "Secret redaction coverage and encoded-token matching",
  text: TEXT,
  applies,
  obligations(files) {
    const out: QuestionObligation[] = [];
    const traversalFiles: string[] = [];
    const representationFiles: string[] = [];
    const hookFiles: string[] = [];

    for (const f of files) {
      if (!CODE_FILE.test(f.filename) || TEST_FILE.test(f.filename)) continue;
      const lines = cleanLines(f.addedLines);
      if (lines.every((l) => l === "")) continue;
      const hasRedact = lines.some((l) => STRONG_REDACT_VERB.test(l) || SANITIZE_VERB.test(l));
      const hasTraversal = lines.some((l) => CONTAINER_TRAVERSAL.test(l));
      const hasRegex = lines.some((l) => REGEX_OP.test(l));
      const hasSecretCue = lines.some((l) => SECRET_PREFIX.test(l) || SECRET_REGEX_ASSIGN.test(l));
      const hasHook = lines.some((l) => HOOK_REGISTRATION.test(l));

      if (hasRedact && hasTraversal) traversalFiles.push(f.filename);
      if (hasRegex && (hasSecretCue || hasRedact)) representationFiles.push(f.filename);
      if (hasHook && hasRedact) hookFiles.push(f.filename);
    }

    // If only hook registration matched (no traversal or regex lines), return [] so callers fall back
    // to the full generic TEXT rather than dropping key/value and encoded-token checks.
    if (traversalFiles.length === 0 && representationFiles.length === 0) return [];

    // A file the question applies to that neither split obligation covers keeps the whole generic check: splitting
    // replaces TEXT in the prompt, so without this it would drop out of the question entirely.
    const covered = new Set([...traversalFiles, ...representationFiles]);
    const otherFiles = files.filter((f) => !covered.has(f.filename) && applies(f.addedLines, f.filename)).map((f) => f.filename);

    if (traversalFiles.length > 0) {
      out.push({
        id: "secret-redaction:traversal",
        title: "Container traversal coverage (keys, values, and non-dict containers)",
        check:
          "Check whether the recursive scrubber masks both string keys and values plus other container types (sets, tuples, maps, headers, query params). Leaving string keys or container types unscrubbed in a generic scrubber is an independent defect unless a closed schema constrains keys at every depth.",
        locations: traversalFiles,
        keywords: ["dict", "keys", "frozenset", "container", "scrubber", "recursive", "traversal", "traverse", "unscrubbed"],
      });
    }

    if (representationFiles.length > 0) {
      const repSet = new Set(representationFiles);
      const witnesses = extractSecretRegexWitnesses(files.filter((f) => repSet.has(f.filename)));
      out.push({
        id: "secret-redaction:representation",
        title: "Encoded-token representation coverage",
        check:
          "Independently of container traversal, check whether secret/token regexes still match when punctuation inside the secret body is URL-encoded (`%2B`, `%2F`, `%3D`), base64url-encoded (`-`, `_`), or JSON-escaped (`\\/`). Distinguish encoding a surrounding delimiter from encoding punctuation inside the secret itself. Report a defect with the exact regex line and concrete bypass input whenever a secret/token regex accepts raw base64 punctuation (`+`, `/`, `=`) yet excludes `%` (or omits base64url `-`/`_`), unless in-repo code explicitly decodes or re-scrubs that input before emission.",
        ...(witnesses.length > 0 ? { witnesses: witnesses.map((w) => w.summary) } : {}),
        locations: representationFiles,
        keywords: [
          "percent",
          "encoded",
          "url-encoded",
          "regex",
          "base64",
          "%2b",
          "%2f",
          "%3d",
          "truncate",
          "truncated",
          "truncates",
          "truncation",
        ],
      });
    }

    if (otherFiles.length > 0) {
      out.push({
        id: "secret-redaction:other",
        title: "Other redaction and token-regex lines",
        check: TEXT,
        locations: otherFiles,
      });
    }

    if (hookFiles.length > 0) {
      out.push({
        id: "secret-redaction:hook-reachability",
        title: "Hook wiring and reachability",
        check:
          "Verify from in-repo code and tests that the redaction hook is registered with the expected signature and invoked on emitted payloads. Do not file a defect or question speculating about unverified third-party SDK internals when in-repo code or tests already exercise the hook without a concrete mismatch.",
        locations: hookFiles,
        keywords: ["hook", "before_send", "beforesend", "interceptor", "middleware", "sdk"],
      });
    }

    return out;
  },
};
