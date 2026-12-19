/**
 * The public, versioned formats of the review core (spec D15, docs/features/review-core.md). The JSON
 * Schemas in `docs/formats/` are the contract; these types follow them. Inside a version only
 * optional fields are added; removing, renaming or retyping a field, or adding a field a closed
 * object does not allow, is the next version. The review input is `/1`; the review result is `/2`
 * inside the core and on the wire by default since v2.0.0; `/1` is still written on request for a committed change
 * (docs/features/review-core.md, decision "Verification and origin need result `/2`").
 */
import { UsageError } from "./config";
import type { RunAttribution } from "./attribution";
import type { Contract } from "./contracts";
import type { TokenUsage } from "./cost";
import type { DistributedResultFields, SiblingReference } from "./distributed";
import type { Fidelity } from "./fidelity/types";
import type { FindingSource } from "./finding-sources";
import type { HunkLedgerSummary } from "./hunk-ledger";
import type { MemoryRecord } from "./memory/load";
import type { MutedFinding } from "./memory/mute";
import type { ReviewMode } from "./lenses";
import type { OwnPrompt, OwnPromptRecord } from "./own-prompt";
import type { BaseInstructions, BatchReport, Finding, ReviewFile, ReviewOutput, Severity, Thread, Topic, Unreviewable } from "./engine";
import type { ProviderErrorClass } from "./providers/errors";
import type { Arm, Priority } from "./priority";
import type { PathRule } from "./repo-settings";
import type { RiskMap } from "./risk";

export const REVIEW_INPUT_FORMAT = "wachiman.review-input/1";
export const REVIEW_INPUT_V2 = "wachiman.review-input/2";
/** The result as committed-change JSON consumers know it: closed root, no verification block. */
export const REVIEW_RESULT_V1 = "wachiman.review-result/1";
/** The result the core produces: `/1` plus origin, per-finding verification and the verification record. */
export const REVIEW_RESULT_V2 = "wachiman.review-result/2";

export type { ReviewFile };

export interface CommittedReviewChange {
  kind: "pull-request" | "branch";
  /** One sentence for the prompt's first line and every report's headline. */
  describe: string;
  repository: { name: string; url?: string };
  /** `base.sha` for a pull request (docs/features/repository-settings.md); the merge-base for a local branch. */
  base: { sha: string; ref?: string };
  head: { sha: string; ref?: string };
  title?: string;
  description?: string;
  author?: string;
  /** "#479", "!12". */
  identifier?: string;
}

export type ReviewChange =
  | CommittedReviewChange
  | (Omit<CommittedReviewChange, "kind"> & {
      kind: "working-tree";
      workingTree: { mode: "staged" | "all"; baseCommit: string; tree: string };
    });

export interface ReviewInput {
  format: typeof REVIEW_INPUT_FORMAT | typeof REVIEW_INPUT_V2;
  change: ReviewChange;
  files: ReviewFile[];
  /** Read from `change.base.sha` by the connector (docs/features/repository-settings.md). */
  instructions: BaseInstructions;
  /** In memory only, never in a file: the checkout or snapshot of `change.head.sha`. */
  headDir: string;
  /** The words after `review`, or the local paths; empty for the whole change. */
  scope: string[];
  /**
   * Incremental context: the last reviewed commit, whether the change was rebased since, and
   * (optional) the commits since it, oldest first, for the report's headline. `carried` names
   * the files of `files` that the previous review did not reach: they carry their whole diff, not
   * only what changed since, and are reviewed whole.
   */
  since?: { sha: string; rebased: boolean; commits?: string[]; carried?: string[] };
  /** Open threads for the model to answer. */
  conversation?: Thread[];
  /**
   * The repository's path rules (`paths` in `.wachiman.yml`, docs/features/repository-settings.md), read by the connector from
   * `change.base.sha`, never from the head. Absent when the repository has none.
   */
  pathRules?: PathRule[];
  /**
   * The change edits the path rules (or `.wachiman.yml` no longer parses), so `pathRules` also
   * holds the rule that makes `.wachiman.yml` a critical path for this review, and the review says
   * its policy changed (docs/features/repository-settings.md, "A policy edit is flagged"). Set by the connector; absent otherwise.
   */
  pathPolicyChanged?: true;
  /**
   * `review.comments_point_to_docs` is on in `.wachiman.yml` at `change.base.sha`, never the
   * head (repository-settings opt-in rule): the review also reports added comments that are not a pointer to a document
   * or a tool directive. Set by the connector; absent when the setting is off or unset.
   */
  commentsPointToDocs?: true;
  /**
   * `review.sibling_conventions` is on in `.wachiman.yml` at `change.base.sha`, never the head
   * (repository-settings opt-in rule): the review compares a new member of a group with its siblings. Set by the
   * connector; absent when the setting is off or unset.
   */
  siblingConventions?: true;
  /**
   * `review.rewritten_assertions` is on in `.wachiman.yml` at `change.base.sha`, never the head
   * (repository-settings opt-in rule): the review also asks about a test whose expected value changed together with the
   * source it covers. Set by the connector; absent when the setting is off or unset.
   */
  rewrittenAssertions?: true;
  /**
   * `review.lockfile_check` is on in `.wachiman.yml` at `change.base.sha`, never the head (repository-settings opt-in rule):
   * a changed `bun.lock` or `package-lock.json` is read, with no model call, for a package no
   * package.json declares and for a new install-script allowance. Set by the connector; absent when off.
   */
  lockfileCheck?: true;
  /**
   * `review.adr_dir` in `.wachiman.yml` at `change.base.sha`, never the head: the repository-relative directories
   * that hold the repository's decision records, which the prompts name and the engine's "edits a decision record"
   * notice watches. Set by the connector; absent for the default, `docs/adr`.
   */
  adrDirs?: string[];
  ownPrompt?: OwnPrompt;
}

/** Which Claude Code profile ran the review; every GitHub-mode run is "ci". */
export type Profile = "ci" | "default" | "isolated";
export type Stop = "complete" | "budget" | "turns" | "timeout" | "quota" | "error";

/** A finding as `/1` carries it. */
export interface ResultFindingV1 extends Omit<Finding, "sources"> {
  /** Whether the line is one a diff-anchored comment can target (`commentableLines`). */
  anchor: "diff" | "outside";
  /** Reserved (spec Q7): filled once the model is asked how it verified a finding. */
  verification?: { checked: string; example?: string };
}

type Coverage = {
  /** The files kept for review, after the scope and the excludes. */
  expected: string[];
  reviewed: string[];
  /** Closed skip reasons and the "not reached" entries. */
  skipped: { path: string; reason: string }[];
  /** How many files within the scope the excludes dropped (lockfiles, build output, generated). */
  excluded: number;
  /**
   * Files the engine left out of `expected` because no model can review them (binaries), so
   * they never make a review partial. Absent in a result written before this field existed.
   */
  unreviewable?: Unreviewable[];
  partial: boolean;
};

type Execution = {
  /** `total_cost_usd` summed: an API-equivalent estimate, never a bill on a subscription. */
  costUsdEstimate: number;
  usage: TokenUsage;
  /** Provider calls, retries included. */
  calls: number;
  /** Calls (retries included) that returned a review; 0 means nothing was reviewed. */
  callsWithOutput: number;
  turns: number;
  durationMs: number;
  stop: Stop;
  /** The first provider rejection, when a call was refused (`src/providers/errors.ts`). */
  rejection?: { kind: ProviderErrorClass; text: string };
  /** Every warning the core logged. */
  notices: string[];
};

/** `wachiman.review-result/1`: the closed shape committed-change JSON keeps by default. */
export interface ReviewResultV1 {
  format: typeof REVIEW_RESULT_V1;
  change: CommittedReviewChange & { snapshot?: string };
  engine: { version: string };
  provider: { label: string; model: string; effort: string; profile: Profile };
  coverage: Coverage;
  /** After the confidence rule, the ADR notices and dedupe. */
  findings: ResultFindingV1[];
  contracts: Contract[];
  summary: string;
  batches: BatchReport[];
  /** Empty without a conversation. */
  threadReplies: ReviewOutput["thread_replies"];
  instructionChanges: { files: string[]; baseSha: string };
  execution: Execution;
}

/** Where a profile came from (types spec section 1.4); a label, never a path. */
export type ResultRung = "flag" | "binding" | "env" | "configDefault" | "builtIn";

/** Whether the repository's origin of a finding is known: unknown unless evidence establishes it. */
export type Origin = "introduced" | "pre-existing" | "unknown";
export type VerificationStatus = "supported" | "refuted" | "inconclusive" | "unverified";
/** A line the verifier read, in the snapshot it names: the base commit or the head. */
export interface Citation {
  snapshot: "base" | "head";
  /** A repository-relative, forward-slash path inside that snapshot. */
  path: string;
  /** Positive: line 0 is not evidence. */
  line: number;
  /**
   * A distributed-repo review only (docs/features/distributed-repo.md, "A reference is {member, sha, path, line}"): the sibling the line is in, by its manifest
   * `dir`, with `sha`, the full commit of its snapshot. Absent means the reviewed repository, as always.
   */
  member?: string;
  sha?: string;
}
export type Claimed = "supported" | "refuted" | "inconclusive" | "none";
export type Tier = "Important" | "Nit" | "Pre-existing";

export interface FindingVerification {
  /** Absent when the finding was not selected for verification. */
  candidateId?: string;
  status: VerificationStatus;
  /** A short rationale tied to the evidence, not hidden reasoning. */
  reason: string;
  checked: Citation[];
  /** Required for an accepted `refuted`; a refuted finding with one is dropped, so it is never posted. */
  disproof?: Citation;
  /** What the verifier said when the engine acted on something else (invalid evidence, a duplicate id). */
  claimed?: Claimed;
  /** Set only by code, when the verifier never reached this candidate; the reason is then `not verified: ...`. */
  unreached?: true;
}

/** The fields verification adds to a finding. */
export interface VerifiedFields {
  /** Unknown unless base or head evidence establishes it. */
  origin: Origin;
  originReason?: string;
  originEvidence?: Citation[];
  verification: FindingVerification;
  /** Derived by `tierWord`, never trusted from a model. Deprecated beside `priority`; `/3` drops it (docs/features/finding-priority.md). */
  tier: Tier;
  /**
   * The finding priority (docs/features/finding-priority.md), derived by `priorityOf` from the final severity, confidence
   * and topic, after verification; never trusted from a model. Optional: a result written before it existed has none.
   */
  priority?: Priority;
  /** 0-100, recorded for each finding and not used to order findings yet; never displayed and never a gate. Present with `priority`. */
  rank?: number;
  /**
   * What the optional ranker recorded for this finding (spec 2026-12-04). Absent unless the ranker scored it.
   * Named `ranker`, not `rank`: `rank` above is the priority trial's number.
   */
  ranker?: FindingRanker;
}

/** One finding's ranker record: the scores Jev gave, the rule that used them, and the section it landed in. */
export interface FindingRanker {
  name: "jev";
  model: string;
  prompt: "nf1";
  rule: "r2";
  behaves: number;
  importance: number;
  section: "main" | "minor";
}

/** The run-level ranker record: whether the step ran and what it cost. Lives at `execution.ranker`, and is omitted entirely when the ranker is off, so today's output stays byte-identical. */
export interface RunRanker {
  /**
   * `none`: no Consider finding was eligible and no call was made. `partial`: some findings stayed unscored (a call
   * failed, or was still waiting at the step cap). `failed`: the address was refused by the URL rule (no call is made, and nothing needs to be eligible), or something was eligible and all stayed unscored.
   * There is no `off`: with the ranker off the object is absent.
   */
  status: "ran" | "none" | "partial" | "failed" | "no-key";
  calls: number;
  /** Eligible findings left without a score. */
  unscored: number;
  inputTokens: number;
  usd: number;
  /** True when some call ended without an answer and its input tokens are an estimate (the state's characters over 4), so `inputTokens` and `usd` are an estimate. */
  costEstimated?: boolean;
}

export interface ResultFindingV2 extends Finding, VerifiedFields {
  /** Whether the line is one a diff-anchored comment can target (`commentableLines`). */
  anchor: "diff" | "outside";
  /**
   * The finding's history id, the one `wachiman history --verdict` takes (docs/features/review-loop.md). Only a
   * `local` JSON `/2` written with history on carries it; the core never sets it.
   */
  id?: string;
  /**
   * The references into a sibling this finding makes in its text, as `member@sha:path:line`, each
   * checked against the snapshot of that member at that commit (docs/features/distributed-repo.md). Only a distributed-repo
   * run has it; a reference that could not be checked is not here and is counted in the result.
   */
  references?: SiblingReference[];
}

export interface VerificationEntryV2 {
  id: string;
  path: string;
  line: number;
  title: string;
  topic: Topic;
  severity: Severity;
  status: VerificationStatus;
  claimed?: Claimed;
  origin: Origin;
  originReason?: string;
  originEvidence?: Citation[];
  reason: string;
  checked: Citation[];
  disproof?: Citation;
  /** Set only by code, when the verifier never reached this candidate. */
  unreached?: true;
  outcome: "dropped" | "kept" | "degraded" | "moved";
  /** For `moved`: the severity the finding is posted at. */
  severityAfter?: Severity;
  /** The stage(s) that originated this candidate finding (patrol-v2, squad:specialist, etc.). */
  sources?: FindingSource[];
}

/** Why the verifier call ended before it answered everything. */
export interface VerifierStop {
  kind: "budget" | "turns" | "timeout" | "quota" | "error";
  detail: string;
}

export interface ResultVerificationV2 {
  /** `verified` means every candidate got a usable verdict, not that every bug was proved. */
  status: "verified" | "partial" | "failed" | "nothing" | "skipped";
  model: string;
  effort: string;
  label?: string;
  /** API-equivalent on a subscription, not a separate bill. */
  costUsd: number;
  stop?: VerifierStop;
  /** One per selected candidate, including the dropped and the never answered. */
  entries: VerificationEntryV2[];
  dropped: number;
  inconclusive: number;
}

export interface ProviderV2 {
  label: string;
  model: string;
  effort: string;
  profile: Profile;
  /** The review mode this run used. Absent in a result written before modes existed (patrol then). Only `/2` has it. */
  mode?: ReviewMode;
  /** The ids of the K9 units each batch ran beside its review call; absent when none ran. Only `/2` has it. */
  k9Units?: string[];
  /** How many K9 calls were dropped over the run (failed, no output, or cut at the cap); absent when none. Only `/2` has it. */
  k9Dropped?: number;
  ownPrompt?: OwnPromptRecord;
  /** A label, a kind and the rung that chose it: no directory, executable, account e-mail or URL. */
  account?: { name: string; kind: "default" | "managed" | "external"; rung: ResultRung };
}

/** How hard Patrol decided to look at a change, and what the squad did about it. */
export interface ResultEscalation {
  tier: "light" | "standard" | "exhaustive";
  /** One sentence: why the tier was chosen. */
  reason: string;
  /** Every signal behind the tier, the dangers first. Empty for `light`. */
  signals: string[];
  /** The most specialists the tier allows. */
  maxSpecialists: number;
  /** The lead decided to ask specialists. Absent when the lead did not run (`light`). */
  escalated?: boolean;
  specialists?: number;
  breaks?: number;
  safe?: number;
  cannotTell?: number;
  /** The playbook each specialist was given, in order. */
  playbooks?: string[];
  /** What the lead and the specialists cost together: `leadCostUsd + specialistsCostUsd`. */
  costUsd?: number;
  /** What the lead call cost; 0 when no lead call ran (a direct dispatch) or it failed unpaid. Set with `costUsd`, only when the squad ran. */
  leadCostUsd?: number;
  /** What the specialists cost, failed calls included. Set with `costUsd`, only when the squad ran. */
  specialistsCostUsd?: number;
  /** In a few words, how the squad ended. */
  status?: string;
}

/**
 * What the footer says about the squad: nothing for a `light` change (most reviews), otherwise the tier and what the
 * specialists found, e.g. `exhaustive, 3 specialists, 1 break`. When no specialist answered it says how the squad ended
 * and what it cost, e.g. `exhaustive, the lead call failed, $0.75`: the lead may have run and been paid. Empty when
 * there is nothing to say.
 */
export function escalationNote(escalation: ResultEscalation | undefined): string {
  if (!escalation || escalation.tier === "light") return "";
  const n = escalation.specialists ?? 0;
  if (n === 0) {
    const paid = escalation.costUsd && escalation.costUsd > 0 ? `, $${escalation.costUsd.toFixed(2)}` : "";
    return `${escalation.tier}, ${escalation.status ?? "the squad did not run"}${paid}`;
  }
  const breaks = escalation.breaks ?? 0;
  return `${escalation.tier}, ${n} specialist${n === 1 ? "" : "s"}, ${breaks} break${breaks === 1 ? "" : "s"}`;
}

/** `wachiman.review-result/2`: what the core produces and every sink renders. */
export interface ReviewResultV2 extends Partial<DistributedResultFields> {
  format: typeof REVIEW_RESULT_V2;
  change: ReviewChange & { snapshot?: string };
  engine: { version: string };
  provider: ProviderV2;
  coverage: Coverage;
  findings: ResultFindingV2[];
  contracts: Contract[];
  summary: string;
  /** The risk map (docs/features/risk-map.md). Only `/2` has it: `toResultV1` leaves it out. */
  riskMap?: RiskMap;
  /**
   * PR Confidence (docs/features/pr-confidence.md): the claims, the unexplained files and the grade. Only the `/2` result
   * of a GitHub pull request review, or of `wachiman local --confidence <file>`, has it; `toResultV1` leaves it out.
   */
  fidelity?: Fidelity;
  /** `patrol-v2` only: how many changed hunks the model accounted for, and what the engine did with its safe and unproven claims. Only `/2` has it: `toResultV1` leaves it out. */
  hunkLedger?: HunkLedgerSummary;
  /**
   * Risk-aware adaptive escalation: the tier Patrol chose for the change (`light`, `standard` or `exhaustive`), the signals
   * behind it and, when the squad ran, what its specialists did. Absent when the squad is off. Only `/2` has it: `toResultV1`
   * leaves it out.
   */
  escalation?: ResultEscalation;
  batches: BatchReport[];
  threadReplies: ReviewOutput["thread_replies"];
  instructionChanges: { files: string[]; baseSha: string };
  /** The change edits the path rules; the review ran under the base's. Only `/2` has it: `toResultV1` leaves it out. */
  pathPolicyChanged?: true;
  /**
   * The repository's memory this review loaded (docs/features/repository-memory.md): the base commit it was read at, the files
   * loaded, what was left out and whether it was over budget. Absent when the repository has none.
   * Only `/2` has it: `toResultV1` leaves it out.
   */
  memory?: MemoryRecord;
  /**
   * The findings a memory exception muted (docs/features/repository-memory.md): not posted as comments, listed in the summary
   * under "Muted by memory" with the id of the entry. Absent when nothing was muted. Only `/2` has it.
   */
  muted?: MutedFinding[];
  /** Totals include the coverage calls and the verifier call. */
  /** `execution.ranker` is the ranker step's record (spec 2026-12-04); optional, and `toResultV1` leaves it out. */
  execution: Execution & { ranker?: RunRanker };
  /** Absent when verification was off. */
  verification?: ResultVerificationV2;
  /**
   * Privacy-conscious stage attribution, obligation dispositions, evidence accounting, and verifier
   * reconciliation. Only `/2` has it: `toResultV1` leaves it out.
   */
  attribution?: RunAttribution;
  /**
   * The trial arm of this pull request (docs/features/finding-priority.md, "Modes & flags"): `word` renders today's Important/Nit
   * word, `priority` the priority row. Only a pull request review under `WACHIMAN_PRIORITY_TRIAL=1`
   * has it; `toResultV1` leaves it out.
   */
  arm?: Arm;
}

/** What the core returns and every sink renders: the `/2` result. `toResultV1` makes the `/1` form. */
export type ReviewResult = ReviewResultV2;
export type ResultFinding = ResultFindingV2;

/** The core refuses a version it does not know (D15). A usage error, not an engine error. */
export function assertReviewInputFormat(input: { format?: unknown }): asserts input is {
  format: typeof REVIEW_INPUT_FORMAT | typeof REVIEW_INPUT_V2;
} {
  if (input.format !== REVIEW_INPUT_FORMAT && input.format !== REVIEW_INPUT_V2) {
    throw new UsageError(
      `Unknown review input format ${JSON.stringify(input.format)}; this engine reads ${REVIEW_INPUT_FORMAT} and ${REVIEW_INPUT_V2}.`,
    );
  }
}

/**
 * The version of a result a reader was handed, for a reader that accepts both `/1` and `/2`
 * (the history store, any consumer of a saved result). Any other version is a usage error here;
 * a caller that must keep a file written by a later version tells the two cases apart itself.
 */
export function readReviewResultFormat(result: { format?: unknown }): typeof REVIEW_RESULT_V1 | typeof REVIEW_RESULT_V2 {
  if (result.format === REVIEW_RESULT_V1 || result.format === REVIEW_RESULT_V2) return result.format;
  throw new UsageError(
    `Unknown review result format ${JSON.stringify(result.format)}; this engine reads ${REVIEW_RESULT_V1} and ${REVIEW_RESULT_V2}.`,
  );
}

const omitRanker = ({ ranker: _ranker, ...rest }: Execution & { ranker?: RunRanker }): Execution => rest;

/** One sentence for `execution.notices`: what the verifier did, since `/1` has no place for it. */
function verificationNotice(result: ReviewResultV2, v: ResultVerificationV2) {
  const who = v.label ?? v.model;
  const head = {
    verified: `verified by ${who}`,
    partial: `partly verified by ${who}, stopped on ${v.stop?.kind ?? "an error"}`,
    failed: `verification by ${who} failed${v.stop ? ` (${v.stop.kind})` : ""}`,
    skipped: `verification skipped${v.stop ? ` (${v.stop.kind})` : ""}`,
    nothing: `nothing to verify (${who})`,
  }[v.status];
  const preExisting = result.findings.filter((f) => f.origin === "pre-existing").length;
  return `Verification (not carried in result /1): ${head}; ${v.dropped} dropped, ${v.inconclusive} inconclusive, ${preExisting} pre-existing; $${v.costUsd.toFixed(2)}.`;
}

/** The exit-2 text for a result /1 asked of a run that read a sibling or applied a contract. */
export const NO_V1_DISTRIBUTED =
  "A distributed-repo review that read a sibling or applied a contract has no result /1: it carries its siblings and a private-context label that /1 cannot hold. Use --result-version 2, leave it out, or pass --no-distributed-repo.";

/**
 * The `/1` form of a result, for committed-change JSON (docs/features/review-core.md, contract "Result `/2` has a `/1` downgrade"). Pure. It keeps the surviving
 * findings and every `/1` field, drops what `/1` has no place for (the account, the root
 * verification, each finding's origin, verification, tier, priority and rank, the trial arm, and the ranker's `execution.ranker` and per-finding `ranker`) and says in one notice what the
 * verifier did. A working-tree result has no `/1` form: its head is a tree id, and a tree id must
 * never pass for a commit.
 */
export function toResultV1(result: ReviewResultV2): ReviewResultV1 {
  if ((result.change as { kind: string }).kind === "working-tree") {
    throw new UsageError("A working-tree review has no result /1: its head is a tree id, not a commit. Use --result-version 2.");
  }
  // /1 has no place for the siblings or the private-context label, and dropping the label would hide it.
  if (result.siblings?.length || result.workspaceContractsApplied?.length) throw new UsageError(NO_V1_DISTRIBUTED);
  const { account: _account, mode: _mode, k9Units: _k9Units, k9Dropped: _k9Dropped, ownPrompt: _ownPrompt, ...provider } = result.provider;
  const {
    siblings: _siblings,
    workspaceContractsApplied: _applied,
    noWorkspaceContractApplied: _none,
    privateContext: _private,
    removedSiblingReferences: _removed,
    verification,
    riskMap: _riskMap,
    fidelity: _fidelity,
    hunkLedger: _hunkLedger,
    escalation: _escalation,
    pathPolicyChanged: _pathPolicyChanged,
    arm: _arm,
    memory: _memory,
    muted: _muted,
    attribution: _attribution,
    ...rest
  } = result;
  return {
    ...rest,
    format: REVIEW_RESULT_V1,
    change: result.change as CommittedReviewChange & { snapshot?: string },
    provider,
    findings: result.findings.map((f) => ({
      path: f.path,
      line: f.line,
      severity: f.severity,
      topic: f.topic,
      ...(f.confidence ? { confidence: f.confidence } : {}),
      title: f.title,
      body: f.body,
      anchor: f.anchor,
    })),
    execution: {
      ...omitRanker(result.execution),
      notices: verification ? [...result.execution.notices, verificationNotice(result, verification)] : result.execution.notices,
    },
  };
}
