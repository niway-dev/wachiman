/**
 * Risk-aware adaptive escalation: a pure, deterministic check that runs after `patrol` and before any lead call. It costs
 * nothing, and it picks one of three tiers from what the diff, the context graph, the repository's path rules and what
 * `patrol` returned already show, never from a model:
 *
 * - `light`: documentation, copy, comments, tests, or a change with no structural signal. No lead, no specialist, $0.
 * - `standard`: a normal code change that shows a concrete signal `patrol` could not settle (an unproven claim of the hunk
 *   ledger, an open contract, a fired data-path question, parser or state-machine code). One lead and up to two specialists.
 * - `exhaustive`: a change that can put the product in danger (a critical or high path rule, an unheld lock, siblings of a
 *   settling call, state written elsewhere, a security, billing, crypto, migration or permission boundary, a large change
 *   that also carries open questions). The lead is told to leave no distinct risk unasked; up to three specialists.
 *
 * Every signal is one line the lead's prompt quotes and the review's log and result record, so the reader can tell why
 * Patrol chose a tier. The module imports only types from the engine: the engine imports it.
 */
import type { Contract } from "../contracts";
import type { ContextGraph, SymbolFact } from "../context-graph/build";
import { isGeneratedFile } from "../context-graph/indexable";
import type { FileKind, Finding, ReviewFile } from "../engine";
import type { HunkLedgerCheckResult, HunkRef } from "../hunk-ledger";
import type { DataPathQuestion } from "../questions/types";
import { matchPathRule, type PathRule } from "../repo-settings";

/** Below this many changed production lines only the graph, the contracts and the questions can send the lead: a word match alone cannot. */
export const SMALL_CHANGE_LINES = 20;

/** At or above this many changed production lines a change that also carries open questions is reviewed exhaustively. */
export const LARGE_CHANGE_LINES = 150;

export const ESCALATION_TIERS = ["light", "standard", "exhaustive"] as const;
export type EscalationTier = (typeof ESCALATION_TIERS)[number];

/** The most specialists one whole pull request may use, whatever its batches or tier: the squad runs once per review. */
export const PR_SPECIALIST_CAP = 3;

/** The most tasks the lead may name in each tier. */
export const TIER_MAX_TASKS: Record<EscalationTier, number> = { light: 0, standard: 2, exhaustive: PR_SPECIALIST_CAP };

/** A name that deletes, closes, forgets or completes something: a caller that guards it is a sibling worth reading. */
const DESTRUCTIVE_NAME =
  /^(?:[Dd]elete|[Cc]lear|[Cc]omplete|[Rr]eset|[Rr]emove|[Dd]rop|[Cc]lose|[Dd]estroy|[Pp]urge|[Cc]ancel|[Aa]bort|[Ff]orget|[Rr]elease|[Ee]vict|[Ff]inish|[Pp]rune|[Ee]xpire|DELETE|CLEAR|COMPLETE|RESET|REMOVE|DROP|CLOSE|DESTROY|PURGE|CANCEL|ABORT|FORGET|RELEASE|EVICT|FINISH|PRUNE|EXPIRE)(?![a-z])/;

/** Benign DOM/timer cleanup calls that should not count as stateful destructive operations in async-gap detection. */
const BENIGN_CLEANUP_CALL = /\b(?:removeEventListener|cancelAnimationFrame|clearTimeout|clearInterval|clearImmediate)\s*\(/g;

/** A call to a destructive/settling name inside a line (used for async-gap detection). */
export const DESTRUCTIVE_CALL =
  /(?:\.(?:delete|clear|close|remove|drop|destroy|purge|cancel|abort|forget|release|evict|reset)\s*\(|\b(?:delete|clear|complete|reset|remove|drop|close|destroy|purge|cancel|abort|forget|release|evict|finish|prune|expire)[A-Z_]\w*\s*\()/;

const isDestructiveCall = (line: string) => DESTRUCTIVE_CALL.test(line.replace(BENIGN_CLEANUP_CALL, ""));

/**
 * Finds the first same-hunk async gap where an added `await` line precedes a later added destructive call.
 * Scoping to a single hunk avoids matching unrelated functions in the same file, and tracking hunk state
 * avoids skipping added lines whose content begins with `++` (e.g. `+++i;`).
 */
export function findAsyncDestructiveGap(patch: string | undefined): { awaitLine: number; destroyLine: number } | null {
  if (!patch) return null;
  let inHunk = false;
  let lineNo = 0;
  let awaitLine: number | null = null;
  for (const row of patch.split("\n")) {
    const hdr = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hdr) {
      inHunk = true;
      lineNo = Number(hdr[1]) - 1;
      awaitLine = null;
      continue;
    }
    if (!inHunk) continue;
    if (row.startsWith("-") || row.startsWith("\\")) continue;
    lineNo++;
    if (!row.startsWith("+")) continue;
    const content = row.slice(1);
    if (awaitLine !== null) {
      if (isDestructiveCall(content)) return { awaitLine, destroyLine: lineNo };
    } else if (/\bawait\b/.test(content)) {
      awaitLine = lineNo;
    }
  }
  return null;
}

/** Words indicating an unproven `consider` claim still touches a stateful/async/destructive boundary worth escalating. */
const BOUNDARY_CLAIM_WORDS =
  /\b(?:stale|race|concurrent|interleav|await|async|lock|mutex|delete|remove|forget|clear|orphan|leak|overwrite|rekey|adopt|crash|partial|lost|unpaired|mismatch|guard)\w*\b/i;

/** The words with which a closed `patrol` contract admits a window, a race or a silent loss. */
const WINDOW_LANGUAGE = /\b(?:brief|narrow|window(?!\s+object)|race|best-effort|silently)\b/gi;

const NEGATION = /\b(?:no|not|never|nothing|without|neither|nor|cannot|can't|isn't|aren't|doesn't|don't|won't)\b/i;
const DENYING_VERB = /\b(?:eliminat|remov|clos|prevent|avoid)\w*\b/i;
const NEGATION_REACH = 4;
const VERB_REACH = 6;

/** Whether a closed contract's text admits a window, a race or a silent loss. See docs/features/adaptive-squad.md. */
export function admitsWindow(text: string): boolean {
  for (const m of text.matchAll(WINDOW_LANGUAGE)) {
    const clauseStart =
      Math.max(
        text.lastIndexOf(".", m.index),
        text.lastIndexOf(";", m.index),
        text.lastIndexOf(":", m.index),
        text.lastIndexOf("\n", m.index),
      ) + 1;
    const words = text.slice(clauseStart, m.index).trim().split(/\s+/).filter(Boolean);
    const verb = words.findLastIndex((w, i) => i >= words.length - VERB_REACH && DENYING_VERB.test(w));
    const negatedVerb = verb >= 0 && words.slice(Math.max(0, verb - 3), verb).some((w) => NEGATION.test(w));
    const denies = !negatedVerb && (verb >= 0 || words.slice(-NEGATION_REACH).some((w) => NEGATION.test(w)));
    if (!denies) return true;
  }
  return false;
}

/** Tokens that show a parser, a regular expression or a branch over a state in the added lines: any one is a signal. */
export const STRONG_TOKEN = /\bRegExp\b|\.match\(|\.exec\(|\bswitch\s*\(|\.test\(|(^|[=(,:\s])\/[^/\s*][^/\n]*\/[dgimsuvy]*[.;,)\s]/;

/** Tokens that name a state machine only when they come in numbers: one `status` field (or CSS/data-* kebab token like `text-status-ready`) is not one. */
const WEAK_TOKEN = /(?<![-\w])(state|status|stage)(?![-\w])/i;

/** How many added lines of one file must carry a weak token before the file counts as a state machine. */
const WEAK_TOKEN_LINES = 3;

/**
 * The words of a path or a symbol name that put it on a boundary where a mistake costs the product: who may act, who
 * pays, what is kept secret, how stored data changes. Matched whole, after the name is split at `/ . - _` and at a
 * lower-to-upper case change, so `authors.ts` and `monkeypatch.ts` are not `auth` or `patch` words.
 */
const SENSITIVE_WORDS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    auth: "authentication",
    authn: "authentication",
    authz: "authorization",
    authentication: "authentication",
    authorization: "authorization",
    authorize: "authorization",
    authenticate: "authentication",
    oauth: "authentication",
    oidc: "authentication",
    saml: "authentication",
    login: "authentication",
    logout: "authentication",
    password: "credentials",
    passwords: "credentials",
    credential: "credentials",
    credentials: "credentials",
    secret: "credentials",
    secrets: "credentials",
    jwt: "credentials",
    apikey: "credentials",
    crypto: "cryptography",
    cryptography: "cryptography",
    encrypt: "cryptography",
    encryption: "cryptography",
    decrypt: "cryptography",
    cipher: "cryptography",
    hmac: "cryptography",
    permission: "permissions",
    permissions: "permissions",
    acl: "permissions",
    rbac: "permissions",
    security: "security",
    billing: "billing",
    payment: "billing",
    payments: "billing",
    invoice: "billing",
    invoices: "billing",
    stripe: "billing",
    refund: "billing",
    refunds: "billing",
    migration: "migration",
    migrations: "migration",
    migrate: "migration",
    persistence: "persistence",
  }),
);

/** Added production lines that cross such a boundary whatever the file is called. Each pattern is one deterministic token. */
const SENSITIVE_LINES: readonly { pattern: RegExp; boundary: string }[] = [
  { pattern: /\b(?:ALTER|DROP|TRUNCATE)\s+TABLE\b|\bDROP\s+(?:COLUMN|INDEX|DATABASE|SCHEMA)\b/i, boundary: "migration" },
  {
    pattern:
      /\b(?:createHmac|createCipheriv|createDecipheriv|timingSafeEqual|pbkdf2|scrypt|bcrypt|argon2|jsonwebtoken)\b|\bjwt\.(?:sign|verify)\b|\bcrypto\.subtle\b/,
    boundary: "cryptography",
  },
  { pattern: /\bAuthorization\b|\bBearer\s/, boundary: "authentication" },
];

/** What `patrol` returned that the gate reads. */
export interface PatrolOutcome {
  contracts?: readonly Contract[];
}

/** A claim the hunk ledger could not prove safe, with where it is. High-severity claims and stateful/async boundary `consider` claims are kept. */
export interface UnprovenClaim {
  hunk: string;
  path: string;
  line: number;
  claim: string;
  why: string;
  missing: string;
  severity: "blocker" | "fix" | "consider";
  /** A `safe` dismissal without a valid head citation, downgraded by the engine. */
  downgraded: boolean;
}

const CLAIM_RANK: Record<UnprovenClaim["severity"], number> = { blocker: 0, fix: 1, consider: 2 };

/**
 * The severe unproven claims (plus `consider` unproven claims touching stateful/async/destructive boundaries) of
 * every batch's ledger, once each (a retry over gap files repeats a hunk), most severe first.
 */
export function unprovenClaimsOf(
  batches: readonly { expectedHunks: readonly HunkRef[]; check: Pick<HunkLedgerCheckResult, "entries"> }[],
): UnprovenClaim[] {
  const out = new Map<string, UnprovenClaim>();
  for (const batch of batches) {
    const hunks = new Map(batch.expectedHunks.map((h) => [h.id, h]));
    for (const entry of batch.check.entries) {
      const hunk = hunks.get(entry.hunk);
      if (!hunk) continue;
      for (const claim of entry.claims) {
        if (claim.disposition !== "unproven") continue;
        const sev = claim.if_true_severity;
        const boundaryConsider =
          sev === "consider" &&
          !claim.downgraded &&
          claim.why.trim() !== "" &&
          claim.missing_evidence.trim() !== "" &&
          BOUNDARY_CLAIM_WORDS.test(`${claim.claim} ${claim.why} ${claim.missing_evidence}`);
        if (sev !== "blocker" && sev !== "fix" && !boundaryConsider) continue;
        const key = `${hunk.path}\0${hunk.newStart}\0${claim.claim.trim()}`;
        if (out.has(key)) continue;
        out.set(key, {
          hunk: entry.hunk,
          path: hunk.path,
          line: Math.max(1, hunk.newStart),
          claim: claim.claim.trim(),
          why: claim.why.trim(),
          missing: claim.missing_evidence.trim(),
          severity: sev,
          downgraded: claim.downgraded === true,
        });
      }
    }
  }
  return [...out.values()].sort((a, b) => CLAIM_RANK[a.severity] - CLAIM_RANK[b.severity]);
}

/** The new-side lines a unified-diff patch adds, without the leading "+" and without the "+++" header. */
function addedLines(patch: string | undefined): string[] {
  if (!patch) return [];
  return patch
    .split("\n")
    .filter((row) => row.startsWith("+") && !row.startsWith("+++"))
    .map((row) => row.slice(1));
}

/** The contract's own words, joined, for the window language check. */
const contractText = (c: Contract) =>
  [c.action, c.before_after, c.visible_effect, c.failure_mode, c.open_question].filter((t): t is string => typeof t === "string").join(" ");

const isMethod = (s: SymbolFact) => s.kind === "method";

/** `getAuthToken` -> `get`, `auth`, `token`; `db/migrations/0001_init.sql` -> `db`, `migrations`, `0001`, `init`, `sql`. */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The boundary a path or name sits on, or undefined. */
function sensitiveBoundary(text: string): string | undefined {
  for (const word of words(text)) {
    const boundary = SENSITIVE_WORDS.get(word);
    if (boundary) return boundary;
  }
  return undefined;
}

/** Facts the context graph shows that put the product at risk. Only the symbols of production files count. Guard-asymmetric siblings are ranked first. */
function graphDanger(graph: ContextGraph | undefined, production: ReadonlySet<string>): string[] {
  if (!graph) return [];
  const asymmetric: string[] = [];
  const signals: string[] = [];
  for (const symbol of graph.symbols) {
    if (!production.has(symbol.file)) continue;
    if (isMethod(symbol) && symbol.receiver) {
      for (const field of symbol.receiver.fields) {
        const lock = field.lock;
        if (lock && lock.changedHolds === null && lock.heldBy.length > 0 && lock.changedUses.length > 0) {
          const holders = lock.heldBy.map((h) => h.method);
          asymmetric.push(
            `unheld lock: ${symbol.name} (${symbol.file}:${symbol.startLine}) uses ${lock.changedUses
              .map((u) => `\`${u}\``)
              .slice(0, 3)
              .join(
                ", ",
              )} without holding \`${field.name}\`, which ${holders.length} method${holders.length === 1 ? "" : "s"} hold: ${holders.slice(0, 3).join(", ")}${holders.length > 3 ? ", ..." : ""}`,
          );
        }
      }
    }
    const realSiblings = symbol.siblingCallers.filter((s) => s.callee !== symbol.name);
    if (realSiblings.length > 0) {
      const asym = realSiblings.filter((s) => s.guardAsymmetry);
      const best = asym[0] ?? realSiblings[0]!;
      const callees = [...new Set(realSiblings.map((s) => s.callee))].slice(0, 3).join(", ");
      const line = `${asym.length > 0 ? "[guard asymmetry] " : ""}sibling callers of a destructive change: ${symbol.name} (${symbol.file}:${symbol.startLine}) settles through ${callees}, which ${realSiblings.length} other call site${realSiblings.length === 1 ? "" : "s"} also make, e.g. ${best.file}:${best.line}`;
      if (asym.length > 0) asymmetric.push(line);
      else signals.push(line);
    }
    // Escalate to exhaustive danger only for cross-file state writers or module-level mutable globals;
    // same-file struct/class field writes stay visible in `<context-graph>` without forcing exhaustive on routine edits.
    const externalWriters = symbol.stateWriters.filter((w) => w.file !== symbol.file || w.moduleVar === true);
    if (externalWriters.length > 0) {
      const where = externalWriters
        .slice(0, 3)
        .map((w) => `${w.file}:${w.writeLine}`)
        .join(", ");
      const fields = [...new Set(externalWriters.map((w) => w.field))].slice(0, 3).join(", ");
      signals.push(
        `state written elsewhere: ${symbol.name} (${symbol.file}:${symbol.startLine}) tests ${fields}, which is set at ${where}`,
      );
    }
  }
  return [...asymmetric, ...signals];
}

/** Facts the context graph shows that `patrol` could not settle alone but that are not a danger by themselves. */
function graphCallers(graph: ContextGraph | undefined, production: ReadonlySet<string>): string[] {
  if (!graph) return [];
  const signals: string[] = [];
  for (const symbol of graph.symbols) {
    if (!production.has(symbol.file) || !DESTRUCTIVE_NAME.test(symbol.name)) continue;
    const callers = symbol.callers.shown.filter((c) => !c.test && c.file !== symbol.file);
    if (callers.length === 0) continue;
    const where = callers
      .slice(0, 3)
      .map((c) => `${c.file}:${c.line}`)
      .join(", ");
    signals.push(`outside callers of a destructive change: ${symbol.name} is called from ${where}`);
  }
  return signals;
}

/** Signals `patrol`'s contracts show: a question it could not close, or an answer that admits a window or a loss. */
function contractSignals(contracts: readonly Contract[] | undefined): string[] {
  const signals: string[] = [];
  for (const c of contracts ?? []) {
    if (c.status === "open") signals.push(`open contract: ${c.action} (${c.location})`);
    else if (admitsWindow(contractText(c))) signals.push(`closed contract with window language: ${c.action} (${c.location})`);
  }
  return signals;
}

/** Signals the added production lines show: a regular expression, a parser step, a state machine, or an await-before-destructive gap. */
function tokenSignals(files: readonly ReviewFile[]): string[] {
  const signals: string[] = [];
  for (const file of files) {
    const added = addedLines(file.patch);
    if (added.some((line) => STRONG_TOKEN.test(line))) {
      signals.push(`parser or pattern code in ${file.filename}`);
      continue;
    }
    if (added.filter((line) => WEAK_TOKEN.test(line)).length >= WEAK_TOKEN_LINES) {
      signals.push(`state handling in ${file.filename}`);
      continue;
    }
    if (findAsyncDestructiveGap(file.patch)) {
      signals.push(`async gap before destructive call in ${file.filename}`);
    }
  }
  return signals;
}

/** Path rules the maintainers marked critical or high: the file's own reason is quoted. */
export function pathRuleDanger(files: readonly ReviewFile[], rules: readonly PathRule[] | undefined): string[] {
  const signals: string[] = [];
  for (const file of files) {
    const rule = matchPathRule(file.filename, rules, file.previous_filename);
    if (rule && (rule.severity === "critical" || rule.severity === "high")) {
      signals.push(`path rule ${rule.severity}: ${file.filename} matches \`${rule.match}\` (${rule.reason})`);
    }
  }
  return signals;
}

/** A security, billing, cryptography, migration, permission or persistence boundary, from a path, a symbol name or an added line. */
export function sensitiveBoundaries(files: readonly ReviewFile[], graph: ContextGraph | undefined): string[] {
  const signals: string[] = [];
  const reported = new Set<string>();
  for (const file of files) {
    const byPath = sensitiveBoundary(file.filename);
    if (byPath) {
      signals.push(`${byPath} boundary: ${file.filename} is on a ${byPath} path`);
      reported.add(file.filename);
    }
  }
  for (const symbol of graph?.symbols ?? []) {
    if (reported.has(symbol.file) || !files.some((f) => f.filename === symbol.file)) continue;
    const boundary = sensitiveBoundary(symbol.name);
    if (boundary) {
      signals.push(`${boundary} boundary: ${symbol.name} (${symbol.file}:${symbol.startLine}) changes`);
      reported.add(symbol.file);
    }
  }
  for (const file of files) {
    if (reported.has(file.filename)) continue;
    const added = addedLines(file.patch);
    const hit = SENSITIVE_LINES.find((s) => added.some((line) => s.pattern.test(line)));
    if (hit) signals.push(`${hit.boundary} boundary: ${file.filename} adds ${hit.boundary} code`);
  }
  return signals;
}

export interface EscalationInput {
  files: readonly ReviewFile[];
  graph?: ContextGraph | undefined;
  patrol: PatrolOutcome;
  questions: readonly DataPathQuestion[];
  /** The engine's `fileKind`, passed in so this module does not import it. */
  kindOf: (path: string) => FileKind;
  /** The repository's `.wachiman.yml` `paths` rules. */
  pathRules?: readonly PathRule[] | undefined;
  /** What `unprovenClaimsOf` read from the hunk ledger; absent when the ledger is off (`WACHIMAN_EXP_PROMPT=v1`). */
  unproven?: readonly UnprovenClaim[] | undefined;
}

export interface Escalation {
  /** Whether the lead runs: false exactly for the `light` tier. */
  run: boolean;
  tier: EscalationTier;
  /** The most specialists the tier allows; the engine lowers it to the configured limit, never raises it. */
  maxTasks: number;
  /** Every signal, the dangers first, one line each. Empty exactly when the tier is `light`. */
  signals: string[];
  /** One sentence naming why the tier was chosen, for the log. */
  reason: string;
}

const dedupe = (lines: readonly string[]): string[] => [...new Set(lines)];

const light = (reason: string): Escalation => ({ run: false, tier: "light", maxTasks: TIER_MAX_TASKS.light, signals: [], reason });

/**
 * The tier of this change and why. A change with no production file at all (documentation, tests, translations, styles)
 * is `light` whatever else it says. Otherwise every signal is collected: any signal of danger makes it `exhaustive`; any
 * other structural signal makes it `standard`; none makes it `light`, however many lines it touches.
 */
export function assessEscalation(input: EscalationInput): Escalation {
  const code = input.files.filter((f) => input.kindOf(f.filename) === "code");
  const production = code.filter((f) => !isGeneratedFile(f.filename));
  // A generated file and a maintainer's path rule: docs/features/adaptive-squad.md.
  const ruleDanger = pathRuleDanger(code, input.pathRules);
  if (production.length === 0 && ruleDanger.length === 0) return light("no production code changed");
  const names = new Set(production.map((f) => f.filename));
  const changedLines = production.reduce((sum, f) => sum + f.additions + f.deletions, 0);
  const unproven = input.unproven ?? [];
  const contracts = input.patrol.contracts ?? [];
  const openContracts = contracts.filter((c) => c.status === "open").length;

  const danger = dedupe([
    ...ruleDanger,
    ...graphDanger(input.graph, names),
    ...sensitiveBoundaries(production, input.graph),
    ...(changedLines >= LARGE_CHANGE_LINES && (openContracts > 0 || unproven.length >= 2)
      ? [
          `large change with open questions: ${changedLines} production lines, ${openContracts} open contract${openContracts === 1 ? "" : "s"}, ${unproven.length} unproven claim${unproven.length === 1 ? "" : "s"}`,
        ]
      : []),
  ]);
  const standard = dedupe([
    ...unproven.map(
      (u) =>
        `unproven ${u.severity} claim (${u.hunk}, ${u.path}:${u.line}): ${u.claim.replace(/\s+/g, " ").slice(0, 160)}${u.downgraded ? " [safe dismissal without a citation]" : ""}`,
    ),
    ...contractSignals(input.patrol.contracts),
    ...input.questions.filter((q) => q.escalates !== false).map((q) => `data-path question fired: ${q.id}`),
    ...graphCallers(input.graph, names),
    // A word match on a handful of lines is not evidence of a parser: below the small-change line it is not asked.
    ...(changedLines >= SMALL_CHANGE_LINES ? tokenSignals(production) : []),
  ]);
  const signals = dedupe([...danger, ...standard]);
  if (danger.length > 0) {
    return {
      run: true,
      tier: "exhaustive",
      maxTasks: TIER_MAX_TASKS.exhaustive,
      signals,
      reason: `${danger.length} danger signal${danger.length === 1 ? "" : "s"}`,
    };
  }
  if (standard.length > 0) {
    return {
      run: true,
      tier: "standard",
      maxTasks: TIER_MAX_TASKS.standard,
      signals,
      reason: `${standard.length} structural signal${standard.length === 1 ? "" : "s"}`,
    };
  }
  return light("no structural signal");
}

/**
 * The doubts of a review that fills no hunk ledger (`WACHIMAN_EXP_ONE_READER`): its findings at `fix` or above that are a question
 * or have low confidence, most severe first. They reach the lead the way the ledger's unproven claims do.
 */
export function unprovenFindingsOf(
  findings: readonly Pick<Finding, "path" | "line" | "severity" | "topic" | "confidence" | "title" | "body">[],
): UnprovenClaim[] {
  return findings
    .flatMap((f): UnprovenClaim[] =>
      (f.severity === "blocker" || f.severity === "fix") && (f.confidence === "low" || f.topic === "question")
        ? [
            {
              hunk: "reported as a doubt",
              path: f.path,
              line: Math.max(1, f.line ?? 1),
              claim: f.title.trim(),
              why: f.body.trim(),
              missing: "",
              severity: f.severity,
              downgraded: false,
            },
          ]
        : [],
    )
    .sort((a, b) => CLAIM_RANK[a.severity] - CLAIM_RANK[b.severity]);
}
