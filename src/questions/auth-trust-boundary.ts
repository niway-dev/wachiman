import { CODE_FILE, codeLines, TEST_FILE } from "./source-lines";
import type { DataPathQuestion } from "./types";

/**
 * Trust boundaries: a credential or proof check the caller can skip, a credential that outlives its use,
 * and an identity or privilege taken from the request (docs/features/review-questions.md).
 *
 * Trigger rule, behind `WACHIMAN_EXP_QUESTIONS`. The question applies to a batch only when one file's added
 * lines (source code, not a test, a comment line or a line over 500 characters) show one of:
 *
 * 1. A check that runs only when the proof is present, within 5 lines of a check call: `if (verifier) await
 *    checkPkce(...)`, `if token:` beside a verify call, `signature && verify(...)`; or a flag that makes
 *    authentication or verification optional (`credentialsRequired: false`, `skipAuth: true`, `verify=False`).
 * 2. A credential written somewhere that stays (a file, a store, `localStorage`, a cookie, an environment
 *    variable) within 40 lines of a flow that ends or renews it (login, exchange, logout, revoke, rotate).
 * 3. An identity or privilege (user, account, tenant, owner, role, admin) taken from the request body, query or
 *    headers.
 *
 * What keeps it narrow: a UI that holds a token in state has no check call and no persistence verb; docs, styles,
 * CI files and tests are rejected by the extension. Every test is a linear scan with a bounded window.
 */
const TEXT = `For each credential check, token exchange, session or trust decision these lines add or change, check from the code:
1. If the caller sends no proof (no PKCE verifier, state, nonce, signature, token or auth header), does the request still fail? A check that runs only when the proof is present is a bypass: report it unless a guard elsewhere makes the proof mandatory.
2. After the exchange, rotation, logout or a failure, does any credential (code, verifier, token, refresh token, session, cookie, temporary file) stay valid or stored?
3. Is identity or privilege taken from verified server state, never from the request?
Report a finding only with the exact line and a concrete request that passes.`;

const WINDOW = 40;
const GUARD_WINDOW = 5;

const PROOF =
  "(?:verifier|challenge|sig(?![a-z])|signature|nonce|csrf|xsrf|hmac|token|secret|otp|auth\\w*|credentials?|bearer|apikey|api_?key)";
// `if (verifier)`, `if (!!sig && ...)`, `if (req.headers.authorization)`, `if (req.headers.get("authorization"))`,
// `if verifier:`, `if verifier is not None`, `if token != ""`, `sig && verify(`, `!sig || verify(sig)`,
// `verifier ? checkPkce(verifier) : true`. A name starts a match only at the start of its dotted run, so every
// alternative is one pass over a run, not one per position inside it.
const CHECK_NAME = "(?:verif|check|valid|compar|authori[sz]|authenticat)";
const PRESENT_ONLY = new RegExp(
  [
    `\\bif\\s*\\(\\s*(?:!!)?\\s*[\\w$.?\\[\\]'"]*${PROOF}\\w*(?:\\])?\\s*(?:\\)|&&|!==?\\s*(?:undefined|null|""|''))`,
    `\\bif\\s*\\(?\\s*[\\w$.]*\\.(?:get|header|getheader|get_header)\\(\\s*["'][\\w-]*${PROOF}[\\w-]*["']\\s*\\)\\s*(?:\\)|&&|:|\\{|!==?\\s*(?:undefined|null|nil|None|""|''))`,
    `\\bif\\s+[\\w.]*${PROOF}\\w*\\s*(?::|\\bis\\s+not\\s+None\\b|\\band\\b|!=\\s*(?:""|''|nil|None))`,
    `\\bif\\s+[\\w.]*${PROOF}\\w*\\s*!=\\s*(?:""|nil)\\s*\\{`,
    `(?<![\\w$.])[\\w$.]*${PROOF}\\w*\\s*&&\\s*(?:await\\s+)?[\\w$.]*${CHECK_NAME}`,
    `!\\s*[\\w$.]*${PROOF}\\w*\\s*\\|\\|\\s*(?:await\\s+)?[\\w$.]*${CHECK_NAME}`,
    `(?<![\\w$.])[\\w$.]*${PROOF}\\w*\\s*\\?\\s*(?:await\\s+)?[\\w$.]*${CHECK_NAME}\\w*\\(`,
  ].join("|"),
  "i",
);
const OPTIONAL_AUTH =
  /\b(?:credentialsRequired|authRequired|requireAuth|auth_?required|required)\s*[:=]\s*(?:false|False)\b|\b(?:skipAuth|noAuth|allowAnonymous|allow_anonymous|skip_auth)\s*[:=]\s*(?:true|True)\b/i;
const VERIFY_OFF =
  /\b(?:verify|verify_ssl|rejectUnauthorized|strictSSL)\s*[:=]\s*(?:false|False)\b|\binsecureSkipVerify\s*[:=]\s*(?:true|True)\b/i;
const CHECK_CALL =
  /\b\w*(?:verif|validat|check|compar|authori[sz]|authenticat|assert)\w*\s*\(|\btimingSafeEqual\b|\bcompare_digest\b|\bjwt\.verify\b|\bconstructEvent\b/i;
const CHECK_AUTH_WORD =
  /pkce|verifier|challenge|sig(?![a-z])|signature|jwt|nonce|csrf|xsrf|hmac|token|secret|otp|auth|credential|bearer|session/i;

const PERSIST =
  /\b(?:writeFile\w*|appendFile\w*|write_text|Bun\.write|setItem|set_cookie|setCookie|res\.cookie|cookies?\.set|save|persist\w*|store\w*|put|insert\w*)\s*\(|\bprocess\.env\.\w+\s*=|\bos\.environ\[[^\]]+\]\s*=|\bset-cookie\b/i;
const SECRET_NAME = /(?:token|secret|passw(?:or)?d|verifier|credential|api_?key|refresh|session|cookie|jwt|bearer)/i;
const FLOW_END =
  /\b(?:exchange\w*|callback|log_?out|sign_?out|revoke\w*|rotate\w*|refresh\w*|expire\w*|login|log_?in|authori[sz]e\w*|redeem\w*|consume\w*|single_?use|one_?time|invalidate\w*)\b/i;

const IDENTITY_FIELD = String.raw`(?:x-)?(?:user[_-]?id|account[_-]?id|tenant\w*|org[_-]?id|owner\w*|role\w*|is[_-]?admin|admin|permissions?|scopes?)\b`;
const REQUEST_IDENTITY = new RegExp(
  [
    // req.body.userId, req.query['role'], req.body?.userId, c.req.body.role, ctx.request.headers["x-tenant-id"]
    String.raw`\b(?:req|request|ctx|c)\.(?:request\.|req\.)?(?:body|query|headers)(?:\??\.|\??\.?\[\s*["'])\s*${IDENTITY_FIELD}`,
    // c.req.query("userId"), req.header("x-tenant-id")
    String.raw`\b(?:req|request|ctx|c)\.(?:request\.|req\.)?(?:query|header|cookie)\(\s*["']${IDENTITY_FIELD}`,
    // Express `req.param("userId")` reads the route, then the body, then the query: the client can set it. A
    // framework that reads only the route (`c.req.param`, `ctx.req.param`) is not matched.
    String.raw`(?<![\w$.])(?:req|request)\.param\(\s*["']${IDENTITY_FIELD}`,
    // request.json["tenant_id"], request.args.get("user_id")
    String.raw`\brequest\.(?:json|args|form|data|GET|POST|headers)(?:\.get\(|\[)\s*["']${IDENTITY_FIELD}`,
    // const { userId } = req.body
    String.raw`\{[\w$,\s:]{0,100}\b${IDENTITY_FIELD}[\w$,\s:]{0,100}\}\s*=\s*(?:req|request|ctx\.request)\.(?:body|query|headers)\b`,
    // Go: r.Header.Get("X-User-Id"), r.URL.Query().Get("user_id"), r.FormValue("role")
    String.raw`\b(?:r|req|request)\.(?:Header\.Get|URL\.Query\(\)\.Get|FormValue|PostFormValue)\(\s*"${IDENTITY_FIELD}`,
  ].join("|"),
  "i",
);

function prefixCounts(marks: boolean[]): number[] {
  const prefix = [0];
  for (const m of marks) prefix.push(prefix[prefix.length - 1]! + (m ? 1 : 0));
  return prefix;
}

function near(prefix: number[], at: number, window: number): boolean {
  const lo = Math.max(0, at - window);
  const hi = Math.min(prefix.length - 1, at + window + 1);
  return prefix[hi]! - prefix[lo]! > 0;
}

export const QUESTION: DataPathQuestion = {
  id: "auth-trust-boundary",
  title: "Optional proof, leftover credentials and request-supplied identity",
  text: TEXT,
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const lines = codeLines(addedLines);
    if (lines.every((line) => line === "")) return false;

    const live = (test: (line: string) => boolean) => lines.map((line) => line !== "" && test(line));
    const check = live((l) => CHECK_CALL.test(l) && CHECK_AUTH_WORD.test(l));
    const presentOnly = live((l) => PRESENT_ONLY.test(l));
    const optionalAuth = live((l) => (OPTIONAL_AUTH.test(l) && CHECK_AUTH_WORD.test(l)) || VERIFY_OFF.test(l));
    const persist = live((l) => PERSIST.test(l) && SECRET_NAME.test(l));
    const flowEnd = live((l) => FLOW_END.test(l));
    const identity = live((l) => REQUEST_IDENTITY.test(l));

    if (identity.some(Boolean)) return true;
    const checkNear = prefixCounts(check);
    const flowNear = prefixCounts(flowEnd);
    for (let i = 0; i < lines.length; i++) {
      if (optionalAuth[i]) return true;
      if (presentOnly[i] && near(checkNear, i, GUARD_WINDOW)) return true;
      if (persist[i] && near(flowNear, i, WINDOW)) return true;
    }
    return false;
  },
};
