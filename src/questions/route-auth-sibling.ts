/**
 * A new HTTP route or handler next to others (docs/features/review-questions.md, "State questions").
 *
 * Trigger: an added line of a production source file registers a server route (Express, Hono, Fastify, Nest, Next,
 * tRPC/oRPC, FastAPI, Flask, Django, Go mux and routers, Spring, JAX-RS, Rails, Sinatra). HTTP client calls are not
 * routes: a JS receiver must be server-like and the call must pass a handler, not an options object.
 */
import { codeLines } from "./source-lines";
import { isSource } from "./state-source";
import type { DataPathQuestion } from "./types";

const JS_RECEIVER = String.raw`\b(?:app|router|server|fastify|hono|route|routes|api|r|\w+(?:Router|App|Routes))`;
const JS_ROUTE = new RegExp(
  String.raw`${JS_RECEIVER}\.(?:get|post|put|patch|delete|all)\(\s*(?:"\/[^"]*"|'\/[^']*'|\x60\/[^\x60]*\x60)\s*,(?!\s*\{)`,
);
const JS_ROUTE_OPEN = new RegExp(String.raw`${JS_RECEIVER}\.(?:get|post|put|patch|delete|all)\(\s*$`);
const QUOTED_PATH = /^\s*["'\x60]\//;

const PATTERNS: { files: RegExp; route: RegExp }[] = [
  {
    files: /\.(?:[cm]?[jt]sx?|vue|svelte)$/i,
    route: new RegExp(
      [
        JS_ROUTE.source,
        String.raw`^\s*@(?:Get|Post|Put|Patch|Delete|All)\s*\(`,
        String.raw`^\s*export\s+(?:async\s+)?(?:function\s+(?:GET|POST|PUT|PATCH|DELETE)\b|const\s+(?:GET|POST|PUT|PATCH|DELETE)\s*=)`,
        String.raw`^\s*\w+\s*:\s*\w*[Pp]rocedure\s*(?:\.|$)`,
        String.raw`\.route\(\s*\{\s*method\s*:`,
      ].join("|"),
    ),
  },
  {
    files: /\.py$/i,
    route:
      /^\s*@(?!mock\.)\w+(?:\.\w+)?\.(?:route|get|post|put|patch|delete|websocket)\(\s*(?:["']\/|["']["']|$)|^\s*@api_view\s*\(|\brouter\.register\s*\(/,
  },
  { files: /(?:^|\/)urls[^/]*\.py$/i, route: /^\s*(?:(?:re_)?path|url)\s*\(\s*r?["']/ },
  {
    files: /\.go$/i,
    route: /\.(?:HandleFunc|Handle)\(\s*"|\.(?:GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\(\s*"\/[^"]*"\s*,/,
  },
  {
    files: /\.(?:java|kt)$/i,
    route: /^\s*@(?:(?:Get|Post|Put|Patch|Delete|Request)Mapping\b|(?:GET|POST|PUT|PATCH|DELETE)\s*$)/,
  },
  {
    files: /(?:^|\/)(?:config\/)?routes[^/]*\.rb$|\/routes\/[^/]+\.rb$/i,
    route: /^\s*(?:get|post|put|patch|delete|match|resources?)\s+["':]/,
  },
  { files: /\.rb$/i, route: /^\s*(?:get|post|put|patch|delete)\s+["']\/[^"']*["'].*\bdo\b/ },
];

function applies(addedLines: string[], filename: string): boolean {
  if (!isSource(filename)) return false;
  const routes = PATTERNS.filter((p) => p.files.test(filename));
  const lines = codeLines(addedLines);
  const js = /\.[cm]?[jt]sx?$/i.test(filename);
  return lines.some(
    (line, i) => routes.some((p) => p.route.test(line)) || (js && JS_ROUTE_OPEN.test(line) && QUOTED_PATH.test(lines[i + 1] ?? "")),
  );
}

export const QUESTION: DataPathQuestion = {
  id: "route-auth-sibling",
  title: "A new route against its siblings' checks",
  text: "For each HTTP route or handler these lines register, open the routes registered beside it and compare: authentication, permission or role, tenant or ownership of the object named in the path or body, rate limit, CSRF and input validation, whether they come from middleware, a group, a decorator or the handler itself. Check that the registration order and prefix really put the new route under them. Report a finding only with the sibling that has the check, the line where the new route lacks it, and what a caller gets.",
  applies,
  escalates: false,
};
