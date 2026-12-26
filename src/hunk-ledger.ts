/**
 * Hunk ledger: every hunk of the diff gets a recorded disposition from the batch that reads it, so
 * a hunk cannot be skipped silently. The engine enumerates the hunks, asks for one entry per hunk,
 * and owns three checks: coverage (every hunk has at least one claim), citations (a `safe`
 * dismissal must cite a real `path:line` in the head, or it is downgraded to `unproven`), and
 * promotion (a concrete, severe `unproven` claim becomes a low-confidence question).
 *
 * The engine never judges whether a claim is true. This module does not import the engine (the
 * engine imports it); the types it needs from the engine are structural.
 */
import { citationProblem, type LineCounter } from "./contracts";
import { SEVERITIES } from "./review-state";

export type Severity = (typeof SEVERITIES)[number];

export const HUNK_DISPOSITIONS = ["finding", "safe", "trivial", "unproven"] as const;
export type HunkDisposition = (typeof HUNK_DISPOSITIONS)[number];

export const IF_TRUE_SEVERITIES = ["", ...SEVERITIES] as const;
export type IfTrueSeverity = (typeof IF_TRUE_SEVERITIES)[number];

export interface HunkRef {
  id: string;
  path: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
}

export interface HunkClaim {
  claim: string;
  disposition: HunkDisposition;
  evidence: string[];
  why: string;
  if_true_severity: IfTrueSeverity;
  missing_evidence: string;
  /** Engine annotation, never in the model schema: a `safe` claim without a valid head citation. */
  downgraded?: true;
}

export interface HunkLedgerEntry {
  hunk: string;
  claims: HunkClaim[];
}

export interface HunkLedgerCheckResult {
  entries: HunkLedgerEntry[];
  coveredIds: string[];
  missingHunks: HunkRef[];
  downgradedSafe: number;
  /** Entries whose `hunk` was the exact rendered label for a hunk of this call, resolved to its bare ID. Not drops. */
  normalizedLabels: number;
}

export interface HunkLedgerSummary {
  totalHunks: number;
  coveredHunks: number;
  missingHunks: string[];
  downgradedSafe: number;
  promotedUnproven: number;
  entries: HunkLedgerEntry[];
}

export interface PromotedFinding {
  path: string;
  line: number;
  severity: Severity;
  topic: "question";
  confidence: "low";
  title: string;
  body: string;
  /** What the claim said the review could not check, as written, for the verifier (`WACHIMAN_EXP_VERIFY_EVIDENCE`); the body quotes it. */
  missingEvidence: string;
}

/**
 * Codex strict output: every object closed, every property required, no unions. Fields that do
 * not apply are an empty string or an empty array.
 */
export const HUNK_LEDGER_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["hunk", "claims"],
    properties: {
      hunk: { type: "string" },
      claims: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["claim", "disposition", "evidence", "why", "if_true_severity", "missing_evidence"],
          properties: {
            claim: { type: "string" },
            disposition: { enum: [...HUNK_DISPOSITIONS] },
            evidence: { type: "array", items: { type: "string" } },
            why: { type: "string" },
            if_true_severity: { enum: [...IF_TRUE_SEVERITIES] },
            missing_evidence: { type: "string" },
          },
        },
      },
    },
  },
} as const;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@([\s\S]*)$/;

/** Every hunk of every file's patch, numbered H1, H2, ... across files in order. */
export function enumerateHunks(files: readonly { filename: string; patch?: string }[]): HunkRef[] {
  const out: HunkRef[] = [];
  for (const file of files) {
    if (!file.patch) continue;
    for (const line of file.patch.split("\n")) {
      const m = line.match(HUNK_HEADER);
      if (!m) continue;
      out.push({
        id: `H${out.length + 1}`,
        path: file.filename,
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        header: (m[5] ?? "").trim(),
      });
    }
  }
  return out;
}

/** The new-side range a hunk renders as: `+10`, `+10-24`, and `+10` for the position of a pure deletion. */
function renderNewRange(h: HunkRef): string {
  return h.newLines > 1 ? `+${h.newStart}-${h.newStart + h.newLines - 1}` : `+${h.newStart}`;
}

/** The label before the optional header: `H1: path:+10-24`, or `H1: path:+10 (deletion)`. */
function renderHunkLabelBase(h: HunkRef): string {
  return h.newLines === 0 ? `${h.id}: ${h.path}:+${h.newStart} (deletion)` : `${h.id}: ${h.path}:${renderNewRange(h)}`;
}

/**
 * How one hunk is named in the prompt, without the list dash. The prompt renderer and the ledger
 * parser both use it, so the label the reviewer sees is always one the engine accepts back.
 */
export function renderHunkLabel(h: HunkRef): string {
  const base = renderHunkLabelBase(h);
  if (!h.header) return base;
  return h.newLines === 0 ? `${base} — ${h.header}` : `${base} (${h.header})`;
}

/** One concise line per hunk for the prompt; empty when there are none. */
export function renderHunkList(hunks: readonly HunkRef[]): string {
  return hunks.map((h) => `- ${renderHunkLabel(h)}`).join("\n");
}

/**
 * Exact rendered label -> bare ID, for this call's hunks only: the label as the prompt shows it, plus
 * the same label without its header, an extra shape the prompt never shows. IDs are unique within a
 * call, so a string naming two hunks cannot happen today; as a guard, one that would is left out, so
 * an ambiguous label is rejected instead of guessed.
 */
function labelLookup(hunks: readonly HunkRef[]): Map<string, string> {
  const seen = new Map<string, string | null>();
  for (const h of hunks) {
    for (const label of new Set([renderHunkLabel(h), renderHunkLabelBase(h)])) {
      seen.set(label, seen.has(label) ? null : h.id);
    }
  }
  const out = new Map<string, string>();
  for (const [label, id] of seen) if (id !== null) out.set(label, id);
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseClaim(raw: unknown): HunkClaim | string {
  if (!isObject(raw)) return "claim is not an object";
  if (typeof raw.claim !== "string" || raw.claim.trim() === "") return "claim text is missing";
  if (!(HUNK_DISPOSITIONS as readonly unknown[]).includes(raw.disposition)) return `disposition is ${JSON.stringify(raw.disposition)}`;
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence
        .filter((e): e is string => typeof e === "string")
        .map((e) => e.trim())
        .filter(Boolean)
    : [];
  const severity = (IF_TRUE_SEVERITIES as readonly unknown[]).includes(raw.if_true_severity)
    ? (raw.if_true_severity as IfTrueSeverity)
    : "";
  return {
    claim: raw.claim.trim(),
    disposition: raw.disposition as HunkDisposition,
    evidence,
    why: typeof raw.why === "string" ? raw.why.trim() : "",
    if_true_severity: severity,
    missing_evidence: typeof raw.missing_evidence === "string" ? raw.missing_evidence.trim() : "",
  };
}

/** A head citation that stays inside the repository and resolves to a real line. */
function validHeadCitation(citation: string, lines: LineCounter): boolean {
  const m = citation.match(/^(.+):\d+(?:-\d+)?$/);
  if (!m) return false;
  const path = m[1];
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.split(/[\\/]/).includes("..")) return false;
  return citationProblem(citation, lines) === null;
}

/**
 * Parses and checks a batch's ledger. Never throws: malformed entries and claims are dropped with a
 * warning; an unknown hunk id is dropped; a hunk listed twice has its claims merged in order.
 * `hunk` is the bare ID (`H1`). The exact label the prompt rendered for a hunk of this call (with or
 * without its list dash) is also accepted and resolved to that ID; nothing looser is: a wrong path,
 * range, header or suffix, or a label from another call's numbering, is an unknown hunk.
 * A `safe` claim without a valid head citation is downgraded to `unproven` and flagged.
 */
export function checkHunkLedger(
  raw: unknown,
  expectedHunks: readonly HunkRef[],
  lines: LineCounter,
  warn: (line: string) => void,
): HunkLedgerCheckResult {
  const known = new Set(expectedHunks.map((h) => h.id));
  const labelToId = labelLookup(expectedHunks);
  let normalizedLabels = 0;
  const byId = new Map<string, HunkClaim[]>();
  let downgradedSafe = 0;

  if (raw !== undefined && raw !== null && !Array.isArray(raw)) warn("The batch's hunk ledger is not a list; ignored.");
  const list = Array.isArray(raw) ? raw : [];
  for (const [i, item] of list.entries()) {
    if (!isObject(item) || typeof item.hunk !== "string" || !Array.isArray(item.claims)) {
      warn(`Dropped hunk ledger entry #${i + 1}: not { hunk, claims }.`);
      continue;
    }
    const written = item.hunk.trim();
    let id = written;
    if (!known.has(id)) {
      // Only a full label may carry the list dash; a dashed bare ID ("- H1") stays unknown.
      const resolved = labelToId.get(written.replace(/^-\s+/, ""));
      if (resolved === undefined) {
        warn(`Dropped hunk ledger entry for unknown hunk ${JSON.stringify(written)}.`);
        continue;
      }
      id = resolved;
      normalizedLabels++;
    }
    if (byId.has(id)) warn(`Hunk ${id} appears more than once in the ledger; claims merged.`);
    const claims = byId.get(id) ?? [];
    for (const rawClaim of item.claims) {
      const claim = parseClaim(rawClaim);
      if (typeof claim === "string") {
        warn(`Dropped a claim on hunk ${id}: ${claim}.`);
        continue;
      }
      if (claim.disposition === "safe" && !claim.evidence.some((e) => validHeadCitation(e, lines))) {
        claim.disposition = "unproven";
        claim.downgraded = true;
        if (claim.missing_evidence === "") claim.missing_evidence = "Safe dismissal lacked a valid head path:line citation.";
        downgradedSafe++;
        warn(`Hunk ${id}: safe claim "${claim.claim}" has no valid head citation; downgraded to unproven.`);
      }
      claims.push(claim);
    }
    byId.set(id, claims);
  }

  const entries = [...byId].map(([hunk, claims]) => ({ hunk, claims }));
  const coveredIds = expectedHunks.filter((h) => (byId.get(h.id)?.length ?? 0) >= 1).map((h) => h.id);
  const covered = new Set(coveredIds);
  return { entries, coveredIds, missingHunks: expectedHunks.filter((h) => !covered.has(h.id)), downgradedSafe, normalizedLabels };
}

/** The files, in order and once each, that own at least one hunk the ledger did not cover. */
export function hunkGapFiles<T extends { filename: string }>(
  files: readonly T[],
  _expectedHunks: readonly HunkRef[],
  check: Pick<HunkLedgerCheckResult, "missingHunks">,
): T[] {
  const paths = new Set(check.missingHunks.map((h) => h.path));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const file of files) {
    if (!paths.has(file.filename) || seen.has(file.filename)) continue;
    seen.add(file.filename);
    out.push(file);
  }
  return out;
}

const TITLE_MAX = 120;

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Turns concrete, severe `unproven` claims into low-confidence questions to the author. A claim is
 * promoted only when it names a trigger (`why`) and the missing evidence, and its severity if true
 * is `blocker` or `fix`; the question is one step softer (`blocker` -> `fix`, `fix` -> `consider`).
 * A downgraded `safe` claim is never promoted: the model dismissed it, and the engine's downgrade
 * is about a missing citation, not a suspected defect, so promoting it would be a false alarm.
 * A claim is skipped when an existing finding already sits in its hunk, or an identical claim was
 * already promoted on the same hunk.
 */
export function promoteUnprovenClaims(
  entries: readonly HunkLedgerEntry[],
  expectedHunks: readonly HunkRef[],
  existingFindings: readonly { path: string; line: number; topic?: string; severity?: Severity }[],
): PromotedFinding[] {
  const hunks = new Map(expectedHunks.map((h) => [h.id, h]));
  const out: PromotedFinding[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const hunk = hunks.get(entry.hunk);
    if (!hunk) continue;
    const pad = hunk.newLines === 0 ? 2 : 0;
    const start = Math.max(1, hunk.newStart);
    const from = Math.max(1, start - pad);
    const to = Math.max(1, hunk.newStart + Math.max(hunk.newLines, 1) - 1) + pad;
    // A minor/info nit in the same hunk must never silence a severe unproven defect; only skip when a
    // blocker/fix finding (or legacy finding with unset severity) already covers this hunk.
    const covered = existingFindings.some(
      (f) =>
        f.path === hunk.path &&
        f.line >= from &&
        f.line <= to &&
        (f.severity === undefined || f.severity === "blocker" || f.severity === "fix"),
    );
    if (covered) continue;
    for (const claim of entry.claims) {
      if (claim.disposition !== "unproven" || claim.downgraded) continue;
      if (claim.if_true_severity !== "blocker" && claim.if_true_severity !== "fix") continue;
      if (claim.why.trim() === "" || claim.missing_evidence.trim() === "") continue;
      const key = `${hunk.id}\0${claim.claim.trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        path: hunk.path,
        line: start,
        severity: claim.if_true_severity === "blocker" ? "fix" : "consider",
        topic: "question",
        confidence: "low",
        title: oneLine(claim.claim, TITLE_MAX),
        body: `Could this be a problem? ${claim.claim.trim()} It would matter when ${claim.why.trim()} The review could not verify: ${claim.missing_evidence.trim()} Can you confirm?`,
        missingEvidence: claim.missing_evidence.trim(),
      });
    }
  }
  return out;
}

/**
 * Totals across batches. A hunk is counted once, by path and range, so a retry over gap files does
 * not double it; it is covered when any batch covered it, and its entry is the latest one with
 * claims (the retry's answer replaces an empty first pass).
 */
export function summarizeHunkLedger(
  batches: readonly { expectedHunks: readonly HunkRef[]; check: HunkLedgerCheckResult; promoted: number }[],
): HunkLedgerSummary {
  const key = (h: HunkRef) => `${h.path}\0${h.oldStart}\0${h.oldLines}\0${h.newStart}\0${h.newLines}`;
  const globalId = new Map<string, string>();
  const covered = new Set<string>();
  const entries = new Map<string, HunkLedgerEntry>();
  let downgradedSafe = 0;
  let promotedUnproven = 0;
  for (const batch of batches) {
    downgradedSafe += batch.check.downgradedSafe;
    promotedUnproven += batch.promoted;
    const byId = new Map(batch.expectedHunks.map((h) => [h.id, h]));
    for (const h of batch.expectedHunks) {
      const k = key(h);
      if (!globalId.has(k)) globalId.set(k, `H${globalId.size + 1}`);
    }
    for (const id of batch.check.coveredIds) {
      const h = byId.get(id);
      if (h) covered.add(key(h));
    }
    for (const entry of batch.check.entries) {
      const h = byId.get(entry.hunk);
      if (!h || entry.claims.length === 0) continue;
      const k = key(h);
      const id = globalId.get(k);
      entries.set(k, id ? { ...entry, hunk: id } : entry);
    }
  }
  const all = [...globalId.entries()];
  return {
    totalHunks: all.length,
    coveredHunks: all.filter(([k]) => covered.has(k)).length,
    missingHunks: all.filter(([k]) => !covered.has(k)).map(([, id]) => id),
    downgradedSafe,
    promotedUnproven,
    entries: [...entries.values()],
  };
}
