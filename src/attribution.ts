/**
 * Stage attribution, obligation tracing, evidence accounting, and verifier reconciliation.
 *
 * Pure and privacy-conscious: `attributionLogLine` emits only stable IDs, counts, stage names,
 * playbooks, routing labels, and outcomes—never repository code, file paths, or finding prose.
 */
import type { Contract } from "./contracts";
import type { EvidenceDoc, EvidencePlan } from "./evidence";
import type { FindingSource } from "./finding-sources";
import type { ResultVerificationV2, VerificationEntryV2, VerificationStatus } from "./formats";
import type { HunkLedgerEntry } from "./hunk-ledger";
import type { MutedFinding } from "./memory/mute";
import type { Finding, Severity, Topic } from "./engine";
import { sectionOf, type VerifiedFinding } from "./verify";

export type ObligationPatrolDisposition = "finding" | "contract_closed" | "contract_open" | "unproven" | "unresolved";

export interface ObligationTrace {
  batch: string;
  questionId: string;
  obligationId: string;
  patrolDisposition: ObligationPatrolDisposition;
}

export interface EvidenceTrace {
  batch: string;
  status: "complete" | "truncated";
  selectedSymbols: number;
  omittedSymbols: number;
  noOtherMatches: number;
  callSites: number;
  truncatedEntries: number;
  truncatedByCap: boolean;
}

export type SquadTaskSource = "direct" | "pinned" | "lead";
export type SquadTaskVerdict = "break" | "safe" | "cannot_tell" | "failed";

export interface SquadTaskTrace {
  index: number;
  playbook: string;
  source: SquadTaskSource;
  routingReason: string;
  verdict: SquadTaskVerdict;
}

export type PublicationDisposition =
  "published" | "dropped_refuted" | "muted" | "deduped" | "inconclusive_section" | "pre_existing_section";

export interface CandidateTrace {
  id: string;
  stages: string[];
  severity: Severity;
  topic: Topic;
  verificationStatus: VerificationStatus;
  verificationOutcome: VerificationEntryV2["outcome"] | "unverified";
  publicationDisposition: PublicationDisposition;
}

export interface VerificationReconciliation {
  checked: number;
  droppedFromEntries: number;
  droppedReported: number;
  inconclusiveFromEntries: number;
  inconclusiveReported: number;
  publishedCandidates: number;
  consistent: boolean;
}

export interface RunAttribution {
  triggers: string[];
  obligations: ObligationTrace[];
  evidence: EvidenceTrace[];
  squadTasks: SquadTaskTrace[];
  candidates: CandidateTrace[];
  verificationReconciliation: VerificationReconciliation;
}

/** Distinct stage labels (`call`) from `sources`, or `["unknown"]` when none were stamped. */
export function stageLabelsOf(sources?: readonly FindingSource[]): string[] {
  if (!sources || sources.length === 0) return ["unknown"];
  const labels = [...new Set(sources.map((s) => s.call))];
  return labels.length > 0 ? labels : ["unknown"];
}

/**
 * Reconciles `dropped` and `inconclusive` counts directly against `verification.entries` so the
 * record, footer, state block, and logs can never disagree with the verifier's own verdict list.
 */
export function reconcileVerification(verification: ResultVerificationV2 | undefined): ResultVerificationV2 | undefined {
  if (!verification) return undefined;
  const dropped = verification.entries.filter((e) => e.outcome === "dropped").length;
  const inconclusive = verification.entries.filter((e) => e.status === "inconclusive").length;
  if (verification.dropped === dropped && verification.inconclusive === inconclusive) return verification;
  return { ...verification, dropped, inconclusive };
}

/** Builds a reconciliation check comparing reported counts, verifier entries, and published candidates. */
export function buildVerificationReconciliation(
  verification: ResultVerificationV2 | undefined,
  published: readonly Pick<VerifiedFinding, "verification">[],
): VerificationReconciliation {
  if (!verification) {
    return {
      checked: 0,
      droppedFromEntries: 0,
      droppedReported: 0,
      inconclusiveFromEntries: 0,
      inconclusiveReported: 0,
      publishedCandidates: 0,
      consistent: true,
    };
  }
  const droppedFromEntries = verification.entries.filter((e) => e.outcome === "dropped").length;
  const inconclusiveFromEntries = verification.entries.filter((e) => e.status === "inconclusive").length;
  const publishedCandidates = published.filter((f) => f.verification?.candidateId !== undefined).length;
  const consistent = verification.dropped === droppedFromEntries && verification.inconclusive === inconclusiveFromEntries;
  return {
    checked: verification.entries.length,
    droppedFromEntries,
    droppedReported: verification.dropped,
    inconclusiveFromEntries,
    inconclusiveReported: verification.inconclusive,
    publishedCandidates,
    consistent,
  };
}

/** Summarizes evidence selection, omission, and truncation for one batch without leaking code or names. */
export function buildEvidenceTrace(
  batch: string,
  plan: Pick<EvidencePlan, "symbols" | "omitted">,
  doc: EvidenceDoc,
  opts?: { collected?: boolean },
): EvidenceTrace {
  const callSites = doc.symbols.reduce((sum, e) => sum + e.call_sites.length, 0);
  const truncatedEntries = doc.symbols.filter((e) => e.status === "truncated").length;
  const collected = opts?.collected ?? true;
  const truncatedByCap = collected && doc.status === "truncated";
  return {
    batch,
    status: doc.status,
    selectedSymbols: plan.symbols.length,
    omittedSymbols: plan.omitted.length,
    noOtherMatches: doc.no_other_matches.length,
    callSites,
    truncatedEntries,
    truncatedByCap,
  };
}

export interface TriggeredObligationInput {
  questionId: string;
  obligationId: string;
  locations?: readonly string[];
  keywords?: readonly string[];
}

/** Curated domain keywords for built-in data-path questions when the caller passes no explicit keywords. */
const DEFAULT_QUESTION_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  "log-error-return-success": ["swallow", "swallowed", "swallows", "catch", "caught", "fallback", "silently", "rethrow", "propagate"],
  "read-error-as-empty": [
    "enoent",
    "missing",
    "absent",
    "corrupt",
    "unreadable",
    "permission",
    "empty",
    "fallback",
    "swallow",
    "swallowed",
  ],
  "stale-write-back": ["stale", "overwrite", "overwrites", "overwritten", "concurrent", "clobber", "race", "atomic", "lock"],
  "overlapping-calls": [
    "overlap",
    "overlapping",
    "concurrent",
    "reentrant",
    "inflight",
    "in-flight",
    "debounce",
    "throttle",
    "race",
    "stale",
    "cancel",
    "abort",
  ],
  "secret-redaction": [
    "redact",
    "redaction",
    "redactor",
    "scrub",
    "scrubber",
    "scrubs",
    "mask",
    "masked",
    "masks",
    "sanitize",
    "sanitizer",
    "sanitise",
    "secret",
    "secrets",
    "token",
    "tokens",
    "regex",
    "encoded",
    "percent",
  ],
  "bounded-wait": [
    "timeout",
    "deadline",
    "bounded",
    "unbounded",
    "hang",
    "hangs",
    "forever",
    "infinite",
    "backoff",
    "retry",
    "retries",
    "abort",
    "cancel",
  ],
  "auth-trust-boundary": [
    "pkce",
    "verifier",
    "challenge",
    "nonce",
    "csrf",
    "signature",
    "bearer",
    "authorization",
    "authenticated",
    "unauthenticated",
    "bypass",
    "bypassed",
    "optional",
    "forged",
    "spoof",
    "spoofed",
    "impersonate",
    "replay",
    "credential",
    "credentials",
    "token",
    "tokens",
    "session",
    "revoke",
    "revoked",
    "privilege",
  ],
  "per-item-work": [
    "loop",
    "loops",
    "iteration",
    "per-item",
    "per item",
    "n+1 query",
    "batched",
    "batching",
    "hoist",
    "hoisted",
    "sequential",
    "serial",
    "redundant",
    "repeated",
    "unconditional",
    "unconditionally",
    "eagerly",
    "diagnostics",
    "quadratic",
    "round-trip",
    "round-trips",
  ],
  "state-write-ordering": ["stale", "partial", "half", "concurrent", "race", "overwrite", "overwritten", "ordering", "retry", "rollback"],
  "async-lifecycle": ["leak", "leaks", "cancel", "abort", "deadlock", "unsubscribe", "goroutine", "cleanup", "release", "unhandled"],
  "contract-sibling": ["consumer", "caller", "callers", "sibling", "contract", "signature", "outdated", "enum", "schema"],
  "route-auth-sibling": ["authentication", "authorization", "permission", "unauthenticated", "tenant", "ownership", "middleware"],
  "hook-dependencies": ["dependency", "dependencies", "stale", "closure", "re-render", "useeffect", "usecallback", "usememo"],
  "identical-branches": ["identical", "same branch", "both branches", "itself", "duplicate condition", "unreachable"],
  "destructive-step": [
    "delete",
    "deletes",
    "deleted",
    "unlink",
    "remove",
    "removes",
    "truncate",
    "truncates",
    "drop",
    "drops",
    "destructive",
    "rollback",
    "cleanup",
    "irreversible",
  ],
};

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function tokenMatchesText(text: string, tokens: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return tokens.some((raw) => {
    const tok = raw.toLowerCase();
    // Explicit percent-encoded escape tokens like `%2b`, `%2f`, `%3d` are unambiguous as substrings.
    if (/^%[0-9a-f]{2}$/.test(tok)) return lower.includes(tok);
    if (tok.length < 4) return false;
    return new RegExp(`(?<![a-z0-9_])${escapeRe(tok)}(?![a-z0-9_])`).test(lower);
  });
}

function defaultKeywordsOf(questionId: string, obligationId: string): readonly string[] {
  return DEFAULT_QUESTION_KEYWORDS[obligationId] ?? DEFAULT_QUESTION_KEYWORDS[questionId] ?? [];
}

/**
 * Classifies how Patrol disposed of each triggered obligation using only Patrol's structured output
 * (findings, contracts, and hunk ledger). Best-effort attribution, never mutates review output.
 */
export function classifyObligationDispositions(
  batch: string,
  triggered: readonly TriggeredObligationInput[],
  output: {
    findings: readonly Pick<Finding, "path" | "title" | "body">[];
    contracts?: readonly Contract[];
    hunk_ledger?: readonly HunkLedgerEntry[];
  },
): ObligationTrace[] {
  const contracts = output.contracts ?? [];
  const ledgerClaims = (output.hunk_ledger ?? []).flatMap((e) => e.claims);
  return triggered.map((item) => {
    const files = new Set((item.locations ?? []).map((loc) => loc.replace(/:\d+(?:-\d+)?$/, "")));
    const kw = item.keywords?.length ? item.keywords : defaultKeywordsOf(item.questionId, item.obligationId);
    const findingTokens = kw.length > 0 ? kw : [item.obligationId];
    const matchesFile = (path: string) => files.size === 0 || files.has(path);
    const matchesContractLocation = (loc?: string) => files.size === 0 || !loc || [...files].some((p) => loc.includes(p));

    const hasFinding = output.findings.some((f) => matchesFile(f.path) && tokenMatchesText(`${f.title} ${f.body}`, findingTokens));
    if (hasFinding) {
      return { batch, questionId: item.questionId, obligationId: item.obligationId, patrolDisposition: "finding" };
    }

    const contractTokens = item.obligationId !== item.questionId ? [item.obligationId, ...kw] : [item.obligationId, item.questionId, ...kw];
    const matchingContracts = contracts.filter((c) => {
      if (!matchesContractLocation(c.location)) return false;
      const text = [c.action, c.location, c.before_after, c.visible_effect, c.failure_mode, c.open_question]
        .filter((v): v is string => typeof v === "string")
        .join(" ");
      return tokenMatchesText(text, contractTokens);
    });
    if (matchingContracts.some((c) => c.status === "open")) {
      return { batch, questionId: item.questionId, obligationId: item.obligationId, patrolDisposition: "contract_open" };
    }
    if (matchingContracts.some((c) => c.status === "closed")) {
      return { batch, questionId: item.questionId, obligationId: item.obligationId, patrolDisposition: "contract_closed" };
    }

    const hasUnproven =
      kw.length > 0 &&
      ledgerClaims.some((c) => c.disposition === "unproven" && tokenMatchesText(`${c.claim} ${c.why} ${c.missing_evidence}`, kw));
    if (hasUnproven) {
      return { batch, questionId: item.questionId, obligationId: item.obligationId, patrolDisposition: "unproven" };
    }

    return { batch, questionId: item.questionId, obligationId: item.obligationId, patrolDisposition: "unresolved" };
  });
}

function publicationOf(finding: VerifiedFinding): PublicationDisposition {
  const section = sectionOf(finding);
  if (section === "pre-existing") return "pre_existing_section";
  if (section === "inconclusive") return "inconclusive_section";
  return "published";
}

/**
 * Attributes every candidate—published, dropped by the verifier, muted by memory, or routed to an
 * alternate section—back to its originating stage(s) and verification outcome.
 */
export function buildCandidateTraces(args: {
  verification?: ResultVerificationV2;
  published: readonly VerifiedFinding[];
  muted: readonly MutedFinding[];
}): CandidateTrace[] {
  const traces: CandidateTrace[] = [];
  const publishedByCandidate = new Map<string, VerifiedFinding>();
  for (const f of args.published) {
    if (f.verification?.candidateId) publishedByCandidate.set(f.verification.candidateId, f);
  }
  const mutedKeys = new Set(args.muted.map((m) => `${m.path}:${m.line}:${m.title}`));

  if (args.verification) {
    for (const entry of args.verification.entries) {
      const surviving = publishedByCandidate.get(entry.id);
      const stages = stageLabelsOf(surviving?.sources ?? entry.sources);
      let publicationDisposition: PublicationDisposition;
      if (entry.outcome === "dropped") {
        publicationDisposition = "dropped_refuted";
      } else if (surviving) {
        publicationDisposition = publicationOf(surviving);
      } else if (mutedKeys.has(`${entry.path}:${entry.line}:${entry.title}`)) {
        publicationDisposition = "muted";
      } else {
        publicationDisposition = "deduped";
      }
      traces.push({
        id: entry.id,
        stages,
        severity: entry.severityAfter ?? entry.severity,
        topic: entry.topic,
        verificationStatus: entry.status,
        verificationOutcome: entry.outcome,
        publicationDisposition,
      });
    }
  }

  let unverifiedIdx = 0;
  for (const f of args.published) {
    if (f.verification?.candidateId) continue;
    unverifiedIdx++;
    traces.push({
      id: `u${unverifiedIdx}`,
      stages: stageLabelsOf(f.sources),
      severity: f.severity,
      topic: f.topic,
      verificationStatus: f.verification?.status ?? "unverified",
      verificationOutcome: "unverified",
      publicationDisposition: publicationOf(f),
    });
  }

  return traces;
}

/**
 * Single-line privacy-safe structured trace for CI/local logs (same convention as `wachiman-cost`).
 * Carries only IDs, counts, stage labels, playbooks, routing labels, and outcomes—never code, paths, or prose.
 */
export function attributionLogLine(attribution: RunAttribution): string {
  const payload =
    attribution.verificationReconciliation.checked > 0
      ? attribution
      : {
          triggers: attribution.triggers,
          obligations: attribution.obligations,
          evidence: attribution.evidence,
          squadTasks: attribution.squadTasks,
          candidates: attribution.candidates,
        };
  return `wachiman-trace ${JSON.stringify(payload)}`;
}
