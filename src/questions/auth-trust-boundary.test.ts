import { describe, expect, test } from "bun:test";
import { QUESTION } from "./auth-trust-boundary";

const applies = (lines: string[], filename = "src/auth/oauth.ts") => QUESTION.applies(lines, filename);

describe("auth-trust-boundary question", () => {
  test("has the contract fields and stays within 120 words", () => {
    expect(QUESTION.id).toBe("auth-trust-boundary");
    expect(QUESTION.title.length).toBeGreaterThan(0);
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^#/m);
    expect(QUESTION.text).toContain("PKCE");
  });

  describe("fires on", () => {
    test("a PKCE check that runs only when the verifier is sent", () => {
      expect(
        applies([
          "export async function exchange(req: Request, session: Session) {",
          "  const verifier = req.query.code_verifier;",
          "  if (verifier) await checkPkce(session.challenge, verifier);",
          "  return issueToken(session.userId);",
          "}",
        ]),
      ).toBe(true);
    });

    test("an auth check guarded by the presence of the token", () => {
      expect(applies(["  if (token) {", "    await verifyJwt(token);", "  }"], "src/middleware/auth.ts")).toBe(true);
      expect(applies(["  if (req.headers.authorization) verifyBearer(req.headers.authorization);"], "src/mw.ts")).toBe(true);
      expect(applies(["  if (signature !== undefined) validateSignature(token, signature);"], "src/hook.ts")).toBe(true);
      expect(applies(["  const ok = signature && verifySignature(body, signature);"], "src/hook.ts")).toBe(true);
    });

    test("Python and Go presence-only checks", () => {
      expect(applies(["    if code_verifier:", "        check_pkce(challenge, code_verifier)"], "app/oauth.py")).toBe(true);
      expect(applies(["    if token is not None:", "        verify_token(token)"], "app/auth.py")).toBe(true);
      expect(applies(['\tif token != "" {', "\t\tvalidateToken(token)", "\t}"], "internal/auth/auth.go")).toBe(true);
    });

    test("Express req.param, which also reads the body and the query", () => {
      expect(applies(['  const userId = req.param("userId");'], "src/routes/orders.ts")).toBe(true);
    });

    test("a docstring whose prose holds brackets, commas and equals signs", () => {
      const doc = ['"""Look up the caller', 'Example: request.args.get("user_id")', 'Returns the row (or None)."""'];
      expect(applies(doc, "app/views.py")).toBe(false);
      expect(
        applies(
          ['    """', "    note, with (brackets) = and {braces}.", '    """', "    userId = request.json['user_id']"],
          "app/views.py",
        ),
      ).toBe(true);
    });

    test("a dict or list that opens a docstring-like string is an opener, not a closer", () => {
      const lines = ['    d = {"""', "    request.json['user_id']", '    """}'];
      expect(applies(lines, "app/views.py")).toBe(true);
    });

    test("a guard whose check call is inside the 5-line window", () => {
      const near = Array.from({ length: 4 }, (_, i) => `  const v${i} = ${i};`);
      expect(applies(["  if (token) setBanner(token);", ...near, "  verifyJwt(token);"], "src/ui.ts")).toBe(true);
    });

    test("bypass shapes beyond the plain `if (proof)`", () => {
      expect(applies(["  if (req.headers.get('authorization')) verifyBearer(req);"], "src/mw.ts")).toBe(true);
      expect(applies(['    if request.headers.get("Authorization"):', "        verify_bearer(request)"], "app/mw.py")).toBe(true);
      expect(applies(['\tif r.Header.Get("Authorization") != "" {', "\t\tverifyBearer(r)", "\t}"], "internal/mw.go")).toBe(true);
      expect(applies(["  const ok = !sig || verifySig(sig);"], "src/hook.ts")).toBe(true);
      expect(applies(["  return verifier ? checkPkce(challenge, verifier) : true;"], "src/oauth.ts")).toBe(true);
    });

    test("a flag that makes authentication optional", () => {
      expect(applies(["  jwt({ secret, credentialsRequired: false })"], "src/server.ts")).toBe(true);
      expect(applies(["const opts = { skipAuth: true };"], "src/server.ts")).toBe(true);
      expect(applies(["  res = requests.get(url, verify=False)"], "app/client.py")).toBe(true);
      expect(applies(["  agent: new https.Agent({ rejectUnauthorized: false })"], "src/client.ts")).toBe(true);
    });

    test("a credential left behind after an exchange, logout or refresh", () => {
      expect(
        applies([
          "export async function callback(code: string) {",
          "  const tokens = await exchangeCode(code);",
          "  await writeFile(join(dir, 'refresh_token'), tokens.refresh);",
          "  return tokens.access;",
          "}",
        ]),
      ).toBe(true);
      expect(applies(["  localStorage.setItem('token', token);", "  await refreshSession();"], "src/auth/session.ts")).toBe(true);
      expect(applies(["  process.env.API_TOKEN = fresh;", "  await rotateKey();"], "src/rotate.ts")).toBe(true);
    });

    test("an identity or privilege read from the request", () => {
      expect(applies(["  const userId = req.body.userId;"], "src/routes/orders.ts")).toBe(true);
      expect(applies(["  const isAdmin = ctx.req.headers['x-admin'] ? true : req.query.isAdmin;"], "src/routes/admin.ts")).toBe(true);
      expect(applies(["  tenant = request.json['tenant_id']"], "app/views.py")).toBe(true);
      expect(applies(["  const role = c.req.body.role;"], "src/routes/users.ts")).toBe(true);
    });

    test("an identity read through a call, a destructuring, `?.` or a header name", () => {
      expect(applies(['  const userId = c.req.query("userId");'], "src/routes/orders.ts")).toBe(true);
      expect(applies(['  const tenant = req.header("x-tenant-id");'], "src/routes/orders.ts")).toBe(true);
      expect(applies(["  const { userId, page } = req.body;"], "src/routes/orders.ts")).toBe(true);
      expect(applies(["  const role = req.body?.role;"], "src/routes/users.ts")).toBe(true);
      expect(applies(["  const tenant = req.headers['x-tenant-id'];"], "src/routes/users.ts")).toBe(true);
      expect(applies(['\tuser := r.Header.Get("X-User-Id")'], "internal/routes/orders.go")).toBe(true);
      expect(applies(['\tuser := r.URL.Query().Get("user_id")'], "internal/routes/orders.go")).toBe(true);
    });

    test("a block comment or docstring opened here whose closer is an unchanged line", () => {
      // The closer is a context line, so the added lines never hold it; the code of the next hunk must still be seen.
      expect(applies(["/**", " * Verify the proof.", "  if (verifier) await checkPkce(challenge, verifier);"], "src/oauth.ts")).toBe(true);
      expect(applies(['    """', "    if token is not None:", "        verify_token(token)"], "app/auth.py")).toBe(true);
    });
  });

  describe("does not fire on", () => {
    test("a test, a doc, a stylesheet or a CI file", () => {
      const lines = ["  if (verifier) await checkPkce(session.challenge, verifier);", "  const userId = req.body.userId;"];
      expect(applies(lines, "src/auth/oauth.test.ts")).toBe(false);
      expect(applies(lines, "src/auth/oauth.spec.ts")).toBe(false);
      expect(applies(lines, "test/auth/oauth.ts")).toBe(false);
      expect(applies(lines, "tests/test_oauth.py")).toBe(false);
      expect(applies(lines, "docs/auth.md")).toBe(false);
      expect(applies(lines, "web/auth.css")).toBe(false);
      expect(applies(lines, ".github/workflows/ci.yml")).toBe(false);
      expect(applies(lines, "package.json")).toBe(false);
    });

    test("a comment that only mentions the pattern", () => {
      expect(applies(["  // if (verifier) checkPkce(challenge, verifier): the verifier is optional here"], "src/oauth.ts")).toBe(false);
      expect(applies(["  # skipAuth: true is how the demo runs", "  * req.body.userId is never trusted"], "src/oauth.ts")).toBe(false);
      expect(applies(["/* credentialsRequired: false */"], "src/oauth.ts")).toBe(false);
    });

    test("a spec, a block comment or a docstring", () => {
      const lines = ["  const userId = req.body.userId;"];
      expect(applies(lines, "spec/requests/auth_spec.rb")).toBe(false);
      expect(applies(lines, "src/test/java/AuthTest.java")).toBe(false);
      expect(applies(["/*", "  const userId = req.body.userId;", "*/"], "src/routes/orders.ts")).toBe(false);
      expect(applies(["  /**", "   * if (verifier) checkPkce(c, verifier);", "   */"], "src/oauth.ts")).toBe(false);
      expect(applies(['    """', "    userId = request.json['user_id']", '    """'], "app/views.py")).toBe(false);
      expect(applies(["/* note */", "  const userId = req.body.userId;"], "src/routes/orders.ts")).toBe(true);
    });

    test("a line over 500 characters", () => {
      const long = `  if (verifier) await checkPkce(challenge, verifier); ${"x".repeat(520)}`;
      expect(applies([long])).toBe(false);
      expect(applies([`  const userId = req.body.userId; ${"x".repeat(520)}`])).toBe(false);
    });

    test("a mandatory check and an ordinary token", () => {
      expect(applies(["  if (!verifier) throw new Error('missing verifier');", "  await checkPkce(session.challenge, verifier);"])).toBe(
        false,
      );
      expect(applies(["  if (!token) return reply.code(401).send();", "  await verifyJwt(token);"], "src/mw.ts")).toBe(false);
      expect(applies(["    if not token:", "        raise Unauthorized()", "    claims = verify_token(token)"], "app/auth.py")).toBe(false);
      expect(applies(["  const [token, setToken] = useState('');", "  if (token) setHeader(token);"], "web/Login.tsx")).toBe(false);
      expect(applies(["  const user = await getUser(session.userId);"], "src/routes/orders.ts")).toBe(false);
      expect(applies(["  const id = req.params.id;", "  const page = req.query.page;"], "src/routes/orders.ts")).toBe(false);
    });

    test("an unrelated guard, far from any check", () => {
      // The check call is 6 lines after the guard: outside the 5-line window.
      const near = Array.from({ length: 4 }, (_, i) => `  const v${i} = ${i};`);
      expect(applies(["  if (token) setBanner(token);", ...near, "  const w = 0;", "  verifyJwt(token);"], "src/ui.ts")).toBe(false);
    });

    test("a guard beside a check call that names no auth word", () => {
      expect(applies(["  if (token) setBanner(token);", "  validateInput(form);"], "src/ui.ts")).toBe(false);
    });

    test("an identity read from a route-only param", () => {
      expect(applies(['  const userId = c.req.param("userId");'], "src/routes/orders.ts")).toBe(false);
      expect(applies(['  const userId = ctx.req.param("userId");'], "src/routes/orders.ts")).toBe(false);
    });

    test("a terminator inside a line comment or a glob does not hide the code before it", () => {
      expect(applies(["/* note", "const userId = req.body.userId;", "// see foo */"], "src/routes/orders.ts")).toBe(true);
      expect(applies(["/* note", "const userId = req.body.userId;", "const glob = 'src/**/*.ts';"], "src/routes/orders.ts")).toBe(true);
      expect(applies(['    """', "    userId = request.json['user_id']", '    y = """'], "app/views.py")).toBe(true);
    });

    test("a credential write with no flow nearby", () => {
      const filler = Array.from({ length: 45 }, (_, i) => `  const v${i} = ${i};`);
      expect(applies(["  localStorage.setItem('token', token);", ...filler, "  await refreshSession();"], "src/store.ts")).toBe(false);
      expect(applies(["  localStorage.setItem('theme', theme);", "  await refreshSession();"], "src/theme.ts")).toBe(false);
    });
  });

  test("is linear: a hostile 500-character line of repeated cues stays fast", () => {
    const line = `if (${"a.".repeat(240)}token) `;
    const started = performance.now();
    for (let i = 0; i < 200; i++) applies(Array.from({ length: 50 }, () => line));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
