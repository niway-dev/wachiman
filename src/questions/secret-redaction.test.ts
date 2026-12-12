import { describe, expect, test } from "bun:test";
import { QUESTION } from "./secret-redaction";

const applies = (lines: string[], filename = "src/telemetry/service.py") => QUESTION.applies(lines, filename);

describe("secret-redaction question", () => {
  test("has the contract fields and stays within 120 words", () => {
    expect(QUESTION.id).toBe("secret-redaction");
    expect(QUESTION.title.length).toBeGreaterThan(0);
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^#/m);
    expect(QUESTION.text).toContain("keys and values");
    expect(QUESTION.text).toContain("%XX");
  });

  describe("fires on real redaction and secret-regex changes", () => {
    test("Python recursive scrub_secrets + SECRETS regex", () => {
      expect(
        applies(
          [
            "SECRETS = re.compile(",
            "  r'(bu_|bucdp_)[A-Za-z0-9_-]{43,}|(whsec_)[A-Za-z0-9+/=_-]{32,}'",
            "  r'|(eyJ)[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}'",
            ")",
            "def scrub_secrets(value: Any) -> Any:",
            "  if isinstance(value, str):",
            "    return SECRETS.sub(lambda m: (m[1] or m[2] or m[3]) + '***', value)",
            "  if isinstance(value, dict):",
            "    return {k: scrub_secrets(v) for k, v in value.items()}",
          ],
          "browser_use/telemetry/service.py",
        ),
      ).toBe(true);
    });

    test("dict-only recursive scrubber without regex", () => {
      expect(
        applies(
          [
            "def scrub_payload(value):",
            "  if isinstance(value, dict):",
            "    return {k: scrub_payload(v) for k, v in value.items()}",
            "  return value",
          ],
          "app/telemetry.py",
        ),
      ).toBe(true);
    });

    test("secret/token regex alone without a recursive scrubber", () => {
      expect(applies(["const WEBHOOK_SECRET_RE = /whsec_[A-Za-z0-9+/=_-]{32,}/g;"], "src/webhook.ts")).toBe(true);
      expect(applies(["const TOKEN_PATTERN = new RegExp('sk-[A-Za-z0-9]{32,}', 'g');"], "src/logger.ts")).toBe(true);
      expect(applies(["var apiKeyRe = regexp.MustCompile(`ghp_[A-Za-z0-9]{36}`)"], "internal/log/filter.go")).toBe(true);
    });

    test("TypeScript object redactor and sanitizer over headers or entries", () => {
      expect(
        applies(
          [
            "export function redactHeaders(headers: Record<string, string>) {",
            "  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v]));",
            "}",
          ],
          "src/http.ts",
        ),
      ).toBe(true);
      expect(
        applies(
          [
            "export function sanitizeEvent(obj: Record<string, unknown>) {",
            "  if (typeof obj === 'object') return Object.entries(obj);",
            "}",
          ],
          "src/analytics.ts",
        ),
      ).toBe(true);
      expect(
        applies(
          ["export function maskSecretValue(token: string) {", "  return token.replace(/Bearer\\s+\\S+/g, 'Bearer ***');", "}"],
          "src/auth.ts",
        ),
      ).toBe(true);
    });
  });

  describe("stays quiet on clean non-redaction code, tests, docs and comments", () => {
    test("normal dict/object transforms and non-secret regexes", () => {
      expect(
        applies(
          ["def normalize_counts(value):", "  if isinstance(value, dict):", "    return {k: int(v) for k, v in value.items()}"],
          "src/metrics.py",
        ),
      ).toBe(false);
      expect(applies(["const SLUG_RE = /^[a-z0-9-]+$/;", "export const ok = SLUG_RE.test(slug);"], "src/slug.ts")).toBe(false);
      expect(applies(["const bitmask = flags & 0xff;"], "src/flags.ts")).toBe(false);
      expect(applies(["export function sanitizeFilename(name: string) { return name.replace(/[^a-z0-9]/gi, '_'); }"], "src/files.ts")).toBe(
        false,
      );
    });

    test("test files, markdown, config, and comment-only lines", () => {
      const realLines = [
        "SECRETS = re.compile(r'(whsec_)[A-Za-z0-9+/=_-]{32,}')",
        "def scrub_secrets(value): return {k: scrub_secrets(v) for k, v in value.items()}",
      ];
      expect(applies(realLines, "tests/ci/test_telemetry.py")).toBe(false);
      expect(applies(realLines, "src/telemetry.test.ts")).toBe(false);
      expect(applies(realLines, "src/telemetry_test.go")).toBe(false);
      expect(applies(realLines, "docs/security.md")).toBe(false);
      expect(applies(realLines, "config.yml")).toBe(false);
      expect(applies(["# scrub_secrets(value) with whsec_ regex", "// redact secrets with re.compile"], "src/service.py")).toBe(false);
    });
  });
});
