import type { DataPathQuestion } from "./types";

/**
 * Pattern: a failure branch explicitly logs an error (`ERR`, `error(...)`, `critical(...)`, etc.)
 * yet returns a success sentinel (`true`, `nil`, `None`, `Ok(...)`, `200 OK`, `{ ok: true }`,
 * `self:ret(true, ...)`) or falls through to one, masking the failure from callers that branch on
 * or report the return value.
 *
 * Trigger (pure regex over one file's added lines; no I/O):
 * - non-test source file across common backend/script languages (TS/JS, Python, Lua, Go, Rust, ...);
 * - an added line logs at error/critical/fatal level;
 * - that error branch does not exit via throw/raise/panic/abort/exit or a failure return; and
 * - within the same function (before the next function header or 30 lines), a success return is
 *   reached without an intervening failure return (e.g., an accumulated-errors check returning false).
 */

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|lua|go|rs|rb|java|kt|cs|swift|php)$/i;
const TEST_FILE =
  /(?:[._-](?:test|spec|e2e)\.[^/]+$|_test\.(?:go|py|lua)$|(?:^|\/)test_[^/]*\.py$|(?:^|\/)(?:__tests__|__mocks__|tests?|e2e|fixtures?|mocks?|stories)\/|\.stories\.)/i;

const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#|--)/;

/** Error-level logging calls across JS/TS, Python, Lua/OpenResty, Go, Rust, Java, Ruby, PHP. */
const ERROR_LOG = new RegExp(
  [
    // Logger method calls: logger.error(, console.error(, logging.exception(, slog.Error(, log.Errorf(, self.logger:error(
    String.raw`\b(?:\w*[Ll]og\w*|console|slog|zap|tracing|stderr|ngx)\s*[.:]\s*(?:error|Error|Errorf|ErrorContext|Errorw|exception|critical|Critical|fatal|Fatal)\s*\(`,
    // Explicit error level passed to log(): logger:log(ERR, ...), ngx.log(ngx.ERR, ...), logger.log(logging.ERROR, ...)
    String.raw`\b(?:\w*[Ll]og\w*|ngx)\s*[.:]\s*log\s*\(\s*(?:[\w.]+\.)?(?:ERR|ERROR|CRIT|CRITICAL|FATAL|["'](?:err|error|fatal|critical)["'])\b`,
    // Rust error! macros: error!(, tracing::error!(, log::error!(
    String.raw`\b(?:(?:tracing|log)::)?error!\s*\(`,
  ].join("|"),
);

/** Names that read as an error value inside a return: `err`, `error`, `errMissing`, `ErrNotFound`, `fmt.Errorf`, `errors.New`. */
const ERROR_VALUE = String.raw`(?:fmt\.Errorf?\b|errors\.\w+|Err[A-Z]\w*|err(?:[A-Z_]\w*)?\b|error\b|new\s+\w*Error\b)`;

/** The error branch itself propagates or aborts the failure instead of continuing to success. */
const FAILURE_EXIT = new RegExp(
  [
    String.raw`\b(?:throw|raise|panic|abort)\b`,
    String.raw`\b(?:process|os|sys)\.exit\s*\(`,
    String.raw`\breturn\b[^;\n]*(?:\b(?:false|False)\b|\bErr\s*\(|\b${ERROR_VALUE}|\b(?:ok|success)\s*[:=]\s*(?:false|False)\b)`,
    // Multi-value failure return whose first value is empty and whose second is a message or error: `return None, "msg"`, `return nil, x`
    String.raw`\breturn\s+(?:nil|None)\s*,\s*(?!(?:nil|None|true|True)\b)[^\s;})]`,
    String.raw`\bstatus\s*\(\s*[45]\d\d\s*\)`,
    String.raw`\bStatus(?:BadRequest|Unauthorized|Forbidden|NotFound|InternalServerError|BadGateway|ServiceUnavailable)\b`,
  ].join("|"),
);

/** A return or HTTP response that reports success to callers. */
const SUCCESS_RETURN = new RegExp(
  [
    // Bare sentinel returns only: `return nil`, `return None`, `return nil, nil`, `return true;`, `return true end`.
    // A trailing error or message value (`return nil, ErrNotFound`, `return None, "msg"`) is a failure, not success.
    String.raw`\breturn\s+(?:(?:true|True|nil|None)\s*,\s*)*(?:true|True|nil|None)\s*;?\s*(?:\}|end\b)?\s*;?\s*(?:(?:--|//|#).*)?$`,
    // `return true, "ok"` is a success unless a later value is an error: `return true, nil, err`.
    String.raw`\breturn\s+(?:true|True)\b\s*,(?!.*\b${ERROR_VALUE})`,
    String.raw`\breturn\s+Ok\s*\(`,
    String.raw`\breturn\s+[\w.:]+\(\s*(?:true|True)\b`,
    String.raw`\breturn\s+\{[^}\n]*\b(?:ok|success)\s*[:=]\s*(?:true|True)\b`,
    String.raw`\b(?:status|code|sendStatus)\s*\(\s*20[0124]\s*\)`,
    String.raw`\b(?:StatusOK|HTTP_200_OK|StatusNoContent)\b`,
  ].join("|"),
);

const BRANCH_END = /^\s*(?:\}|else\b|elseif\b|elif\b|end\b|except\b|catch\b|finally\b)/;
const CONTROL_KEYWORD = String.raw`(?:if|else|elif|elseif|for|foreach|while|do|switch|when|catch|try|finally|with|using|lock|synchronized|return|throw|new|await|case|guard)`;
const MODIFIER = String.raw`(?:export|default|public|private|protected|internal|static|async|override|final|abstract|open|suspend|virtual|readonly|local)`;
const NEW_FUNCTION = new RegExp(
  [
    // Keyword declarations: function, def, func, fn, Kotlin fun
    String.raw`^\s*(?:${MODIFIER}\s+)*(?:function\b|def\b|func\b|fun\b|(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\b)`,
    // Arrow function declarations: const f = (a) => {, export const f = async x => ...
    String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*(?::\s*[^=]+)?=>`,
    // Class or object method headers: async load(id) {, public void save(x) throws E {, override fun run() {
    // Control-flow headers (if/for/while/switch/catch/else if ...) are excluded by the leading lookahead.
    String.raw`^(?!\s*${CONTROL_KEYWORD}\b)\s*(?:${MODIFIER}\s+)*(?:[\w<>\[\],.?]+\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::\s*[^{]+?)?(?:\s+throws\s+[\w.,\s]+)?\s*\{\s*$`,
  ].join("|"),
);

/** How many added lines after an error log to scan within the same function. */
const SCAN_WINDOW = 30;
/** How many added lines inside the error branch itself to check for an immediate failure exit. */
const BRANCH_WINDOW = 4;

function logsErrorThenReturnsSuccess(code: string[]): boolean {
  for (let i = 0; i < code.length; i++) {
    if (!ERROR_LOG.test(code[i]!)) continue;

    // 1. Check the error branch itself (up to BRANCH_WINDOW lines or the next branch delimiter).
    let branchExitsWithFailure = false;
    let branchReturnsSuccess = false;
    const branchEnd = Math.min(code.length, i + 1 + BRANCH_WINDOW);
    for (let j = i + 1; j < branchEnd; j++) {
      const line = code[j]!;
      if (BRANCH_END.test(line) || NEW_FUNCTION.test(line)) break;
      if (FAILURE_EXIT.test(line)) {
        branchExitsWithFailure = true;
        break;
      }
      if (SUCCESS_RETURN.test(line)) {
        branchReturnsSuccess = true;
        break;
      }
    }
    if (branchExitsWithFailure) continue;
    if (branchReturnsSuccess) return true;

    // 2. Otherwise the error branch fell through; look ahead in the same function for a success
    //    return without an intervening failure return (such as checking an error accumulator).
    const scanEnd = Math.min(code.length, i + 1 + SCAN_WINDOW);
    for (let j = i + 1; j < scanEnd; j++) {
      const line = code[j]!;
      if (NEW_FUNCTION.test(line)) break;
      if (FAILURE_EXIT.test(line)) break;
      if (SUCCESS_RETURN.test(line)) return true;
    }
  }
  return false;
}

export const QUESTION: DataPathQuestion = {
  id: "log-error-return-success",
  title: "Error logged on a failure branch that still returns success",
  text:
    "For each added failure branch that logs an error yet returns a success value (`true`, `nil`, " +
    "`None`, `Ok`, `200`, or an ok wrapper) or falls through to a success return: read the caller(s) " +
    "and check how they handle failure vs success returns. If a caller branches on the return value " +
    "to report failure vs success (e.g. logging failure vs success, returning an error status, or " +
    "triggering recovery), returning success after logging an error is a finding — even if a later " +
    "path retries or the caller would only log the failure. Skip it only when callers ignore the " +
    "return value or a documented contract requires returning success on that error.",
  applies(addedLines, filename) {
    if (!CODE_FILE.test(filename) || TEST_FILE.test(filename)) return false;
    const code = addedLines.filter((line) => !COMMENT_LINE.test(line));
    return logsErrorThenReturnsSuccess(code);
  },
};
