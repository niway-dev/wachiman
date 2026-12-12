/**
 * Outgoing credential checks and redaction (docs/features/providers.md, Decisions).
 *
 * Layer 1 (`containsSecretValue` + `envSecrets`): hard refusal when any text to be posted contains
 * a configured environment/provider secret in literal or obfuscated form (reversed, base64/base64url
 * at all 3 byte alignments, hex, percent-/`\xNN`/`\uXXXX`-encoded, whitespace-split, or
 * non-alphanumeric-split).
 *
 * Layer 2 (`redactGenericSecrets`): replaces non-environment credential shapes (GitHub tokens, AWS
 * access keys, Slack tokens, Google API keys, PEM private keys) with `[REDACTED]` outside HTML
 * comments so engine markers/receipts are never altered. Always run Layer 1 before Layer 2 so a
 * leaked runner secret aborts posting instead of being silently redacted.
 */

/** Shortest secret length eligible for obfuscation checks (avoids spurious matches on short test stubs). */
export const MIN_OBFUSCATED_SECRET_LENGTH = 12;

/** Environment variables that may hold a credential in the engine process. */
export const ENGINE_SECRET_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "TYPESAFE_API_KEY",
  "WACHIMAN_LEDGER_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
] as const;

/** Collects configured engine/provider secret values from `env` (length >= MIN_OBFUSCATED_SECRET_LENGTH). */
export function envSecrets(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const name of ENGINE_SECRET_ENV_VARS) {
    const value = env[name];
    if (value && value.length >= MIN_OBFUSCATED_SECRET_LENGTH) out.push(value);
  }
  return out;
}

const reverseString = (s: string) => [...s].reverse().join("");

/** Decodes `%XX`, `\xNN`, and `\uXXXX` escapes without throwing on malformed sequences. */
function decodeEscapes(text: string): string {
  let out = text;
  if (out.includes("%")) {
    out = out.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
      }
    });
  }
  if (out.includes("\\")) {
    out = out
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  }
  return out;
}

interface SecretVariants {
  exact: string;
  rev: string;
  hex: string;
  b64s: string[];
  alnum: string;
  alnumRev: string;
}

function buildVariants(secret: string): SecretVariants {
  const b64Set = new Set<string>();
  for (const offset of [0, 1, 2]) {
    const alignedLen = Math.floor((secret.length - offset) / 3) * 3;
    if (alignedLen < MIN_OBFUSCATED_SECRET_LENGTH) continue;
    const b64 = Buffer.from(secret.slice(offset, offset + alignedLen), "utf8").toString("base64");
    b64Set.add(b64);
    const b64url = b64.replaceAll("+", "-").replaceAll("/", "_");
    if (b64url !== b64) b64Set.add(b64url);
  }
  const alnumRaw = secret.replace(/[^A-Za-z0-9]/g, "");
  const alnum = alnumRaw.length >= MIN_OBFUSCATED_SECRET_LENGTH ? alnumRaw : "";
  return {
    exact: secret,
    rev: reverseString(secret),
    hex: Buffer.from(secret, "utf8").toString("hex"),
    b64s: [...b64Set],
    alnum,
    alnumRev: alnum ? reverseString(alnum) : "",
  };
}

/**
 * True when any text in `texts` holds any secret in `secrets` verbatim, or — for secrets of length
 * >= MIN_OBFUSCATED_SECRET_LENGTH — in reversed, base64/base64url (any 3-byte alignment), hex
 * (contiguous, space- or colon-separated), percent-/`\xNN`/`\uXXXX`-encoded, whitespace-split, or
 * punctuation-split form.
 */
export function containsSecretValue(texts: readonly string[], secrets: readonly string[]): boolean {
  const values = secrets.filter((v) => v !== "");
  if (values.length === 0 || texts.length === 0) return false;

  const longVariants: SecretVariants[] = [];
  for (const v of values) {
    if (v.length >= MIN_OBFUSCATED_SECRET_LENGTH) longVariants.push(buildVariants(v));
  }

  for (const t of texts) {
    for (const v of values) {
      if (t.includes(v)) return true;
    }
    if (longVariants.length === 0) continue;

    const tDecoded = decodeEscapes(t);
    const tNoWs = t.replace(/\s+/g, "");
    const tDecodedNoWs = tDecoded === t ? tNoWs : tDecoded.replace(/\s+/g, "");
    const tHex = t.replace(/[\s:]+/g, "").toLowerCase();
    const tAlnum = tDecoded.replace(/[^A-Za-z0-9]/g, "");

    for (const v of longVariants) {
      if (tDecoded.includes(v.exact) || tNoWs.includes(v.exact) || tDecodedNoWs.includes(v.exact)) return true;
      if (t.includes(v.rev) || tDecoded.includes(v.rev) || tNoWs.includes(v.rev) || tDecodedNoWs.includes(v.rev)) return true;
      if (tHex.includes(v.hex)) return true;
      for (const b of v.b64s) {
        if (tNoWs.includes(b) || tDecodedNoWs.includes(b)) return true;
      }
      if (v.alnum !== "" && (tAlnum.includes(v.alnum) || tAlnum.includes(v.alnumRev))) return true;
    }
  }
  return false;
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_TRUNCATED_BODY = /[ \t]*\r?\n[A-Za-z0-9+/=\r\n]{32,}/y;

/** Linear-time redaction of complete or truncated PEM private key blocks. */
function redactPemPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY-----")) return text;
  let out = "";
  let pos = 0;
  let noMoreEnd = false;
  PEM_BEGIN.lastIndex = 0;

  while (pos < text.length) {
    PEM_BEGIN.lastIndex = pos;
    const begin = PEM_BEGIN.exec(text);
    if (!begin) {
      out += text.slice(pos);
      break;
    }
    const afterBegin = begin.index + begin[0].length;
    if (!noMoreEnd) {
      PEM_END.lastIndex = afterBegin;
      const end = PEM_END.exec(text);
      if (end) {
        out += text.slice(pos, begin.index) + "[REDACTED]";
        pos = end.index + end[0].length;
        continue;
      }
      noMoreEnd = true;
    }
    PEM_TRUNCATED_BODY.lastIndex = afterBegin;
    const body = PEM_TRUNCATED_BODY.exec(text);
    if (body) {
      out += text.slice(pos, begin.index) + "[REDACTED]";
      pos = afterBegin + body[0].length;
    } else {
      out += text.slice(pos, afterBegin);
      pos = afterBegin;
    }
  }
  return out;
}

const GENERIC_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{20,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])/g,
];

function redactSegment(segment: string): string {
  let out = redactPemPrivateKeys(segment);
  for (const pattern of GENERIC_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

/**
 * Replaces generic credential shapes with `[REDACTED]`, skipping HTML comments so engine markers
 * (`<!-- wachi:... -->`) are never altered.
 */
export function redactGenericSecrets(text: string): string {
  const parts = text.split(/(<!--[\s\S]*?-->)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = redactSegment(parts[i]!);
  }
  return parts.join("");
}
