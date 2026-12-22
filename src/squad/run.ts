/**
 * The adaptive squad (`WACHIMAN_ADAPTIVE_SQUAD`, on by default for `patrol`): after `patrol`, one lead call reads what patrol reported and the
 * context graph and names up to `MAX_TASKS` falsifiable questions; one specialist call answers each. Only a specialist's
 * "breaks" verdict whose location exists at the head becomes a finding.
 *
 * The module never imports the engine's values: the engine hands it a `call` that wraps `runProvider`, and merges the
 * findings it returns. A failed call is a warning, never a failed review.
 */
import type { SquadTaskSource, SquadTaskTrace } from "../attribution";
import { repoLineCounter, type LineCounter } from "../contracts";
import type { Contract } from "../contracts";
import type { TokenUsage } from "../cost";
import { NO_USAGE, addUsage } from "../cost";
import type { Finding, Severity } from "../engine";
import { stampSource, type FindingSource } from "../finding-sources";
import type { ProviderResult } from "../providers/types";
import type { EscalationTier, UnprovenClaim } from "./gate";
import { TASK_PLAYBOOKS, type TaskPlaybook } from "./playbooks";
import {
  LEAD_MAX_TURNS,
  LEAD_SCHEMA,
  MAX_TASKS,
  SPECIALIST_MAX_TURNS,
  SPECIALIST_SCHEMA,
  SPECIALIST_SEVERITIES,
  buildLeadPrompt,
  buildSpecialistPrompt,
  type LeadAnswer,
  type LeadTask,
  type SpecialistAnswer,
  type SquadFraming,
} from "./prompts";

/** One model call of the squad, as the engine makes it. A throw is already an `ok: false` result that counts at its cap. */
export type SquadCall = (request: {
  /** `lead` or `specialist 2`: the engine prefixes it to name the call in the log and the cost table. */
  label: string;
  prompt: string;
  schema: object;
  budgetUsd: number;
  maxTurns?: number;
}) => Promise<
  { ok: true; value: ProviderResult; source?: Pick<FindingSource, "provider" | "model"> } | { ok: false; error: string; costUsd: number }
>;

export interface LeadSquadInput {
  /** The tier and signals, already decided: this module does not run the gate. */
  tier: Exclude<EscalationTier, "light">;
  signals: readonly string[];
  /** The high-severity claims of the hunk ledger that patrol could not prove safe. */
  unproven?: readonly UnprovenClaim[];
  framing: SquadFraming;
  /** What patrol reported. */
  findings: readonly Pick<Finding, "path" | "line" | "severity" | "title">[];
  contracts: readonly Contract[];
  headDir: string;
  /** The money the whole squad may spend: the lead and every specialist together. */
  budgetUsd: number;
  /** The most one call may spend. */
  callBudgetUsd: number;
  /** A call is not started with less than this. */
  minCallUsd: number;
  /** The most specialists for this review: the tier's limit, lowered by `WACHIMAN_LEAD_MAX_TASKS`; never above `MAX_TASKS`, the pull request's whole cap. */
  maxTasks: number;
  call: SquadCall;
  /** The call for specialists when they run on another role than the lead; absent: `call`. */
  specialistCall?: SquadCall;
  /** The provider and model that the findings' `sources` name. */
  source: Pick<FindingSource, "provider" | "model">;
  log: (line: string) => void;
  warn: (line: string) => void;
  /** Swapped in tests. Default: reads `headDir`. */
  lineCounter?: LineCounter;
  /** Optional deterministic tasks synthesized before calling the Lead (`direct.ts`). */
  directTasks?: readonly LeadTask[];
  /** High-precision deterministic tasks pinned ahead of lower-priority Lead tasks so they cannot be crowded out. */
  pinnedTasks?: readonly LeadTask[];
  /** When true and `directTasks` is non-empty, skip the Lead call ($0 routing) and dispatch `directTasks` directly. */
  bypassLead?: boolean;
}

export interface LeadSquadResult {
  /** The tier the squad ran at. */
  tier: Exclude<EscalationTier, "light">;
  findings: Finding[];
  /** The lead and the specialists together: `leadCostUsd + specialistsCostUsd`. */
  costUsd: number;
  /** The lead call alone, failed or not; 0 when no lead call ran. */
  leadCostUsd: number;
  /** The specialist calls, failed ones included. */
  specialistsCostUsd: number;
  turns: number;
  usage: TokenUsage;
  /** Model calls made, failed ones included. */
  calls: number;
  /** For the batch report: what happened, in a few words. */
  status: string;
  /** The lead decided to ask specialists. */
  escalated: boolean;
  specialists: number;
  breaks: number;
  safe: number;
  cannotTell: number;
  /** The playbook each specialist that ran was given, in order. */
  playbooks: TaskPlaybook[];
  /** Per-task stage attribution for W1 telemetry (no code or paths). */
  taskTraces?: SquadTaskTrace[];
}

const none = (status: string, tier: Exclude<EscalationTier, "light">): LeadSquadResult => ({
  tier,
  findings: [],
  costUsd: 0,
  leadCostUsd: 0,
  specialistsCostUsd: 0,
  turns: 0,
  usage: NO_USAGE,
  calls: 0,
  status,
  escalated: false,
  specialists: 0,
  breaks: 0,
  safe: 0,
  cannotTell: 0,
  playbooks: [],
  taskTraces: [],
});

const isString = (v: unknown): v is string => typeof v === "string";

/** A model's `path` or `path:line` / `path:from-to`, without the checkout's directory in front of it. */
function splitLocation(text: string, headDir: string): { path: string; line: number | undefined } {
  const trimmed = text.trim().replace(/^`+|`+$/g, "");
  const match = trimmed.match(/^(.+?):(\d+)(?:-\d+)?$/);
  const raw = match ? match[1] : trimmed;
  const root = headDir.replace(/\/+$/, "");
  const path = root !== "" && raw.startsWith(`${root}/`) ? raw.slice(root.length + 1) : raw;
  return { path, line: match ? Number(match[2]) : undefined };
}

/** The lead's answer when it has the schema's shape; anything else is no answer. Tasks with a field of the wrong type are dropped one by one. */
function parseLead(value: unknown, warn: (line: string) => void): LeadAnswer | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.escalate !== "boolean" || !Array.isArray(v.tasks)) return undefined;
  const tasks: LeadTask[] = [];
  for (const raw of v.tasks) {
    const t = raw as Record<string, unknown> | null;
    if (
      t === null ||
      typeof t !== "object" ||
      !isString(t.start) ||
      !isString(t.other_side) ||
      !isString(t.question) ||
      !isString(t.hypothesis) ||
      !Array.isArray(t.open_also)
    ) {
      warn("Lead squad: a task of the wrong shape was dropped.");
      continue;
    }
    tasks.push({
      start: t.start,
      other_side: t.other_side,
      question: t.question,
      hypothesis: t.hypothesis,
      playbook: (TASK_PLAYBOOKS as readonly unknown[]).includes(t.playbook) ? (t.playbook as TaskPlaybook) : "custom",
      open_also: t.open_also.filter(isString),
    });
  }
  return { escalate: v.escalate, reason: isString(v.reason) ? v.reason : "", tasks };
}

function parseSpecialist(value: unknown): SpecialistAnswer | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (v.verdict !== "breaks" && v.verdict !== "safe" && v.verdict !== "cannot_tell") return undefined;
  if (!isString(v.title) || !isString(v.location) || !isString(v.summary) || !Array.isArray(v.steps)) return undefined;
  const severity = (SPECIALIST_SEVERITIES as readonly unknown[]).includes(v.severity)
    ? (v.severity as SpecialistAnswer["severity"])
    : "consider";
  return { verdict: v.verdict, severity, title: v.title, location: v.location, steps: v.steps.filter(isString), summary: v.summary };
}

const numbered = (steps: readonly string[]) =>
  steps.map((s, i) => (/^\s*\d+[.)]\s/.test(s) ? s.trim() : `${i + 1}. ${s.trim()}`)).join("\n");

/** One call's answer, or why there is none. A call stopped by its money has no usable answer. */
function usable(r: Extract<Awaited<ReturnType<SquadCall>>, { ok: true }>["value"]): unknown {
  if (r.isError || r.terminalReason === "budget") return undefined;
  return r.structuredOutput;
}

/**
 * Runs the squad for one change. The caller has already run the gate and found a signal; this module spends, at most,
 * `budgetUsd`: one lead call, then up to `maxTasks` specialists side by side, each with an equal share of what is left.
 */
export async function runLeadSquad(input: LeadSquadInput): Promise<LeadSquadResult> {
  const lines = input.lineCounter ?? repoLineCounter(input.headDir);
  const cap = Math.max(1, Math.min(Math.floor(input.maxTasks), MAX_TASKS));
  const total = none("", input.tier);
  const signalText = `tier=${input.tier}, signals=[${input.signals.join("; ")}]`;

  const isValidStart = (task: LeadTask, sourceLabel: string) => {
    const { path } = splitLocation(task.start, input.headDir);
    if (lines(path) !== null) return true;
    input.warn(`${sourceLabel}: a task was dropped: its start "${task.start}" is not a file at the head.`);
    return false;
  };

  let tasks: { task: LeadTask; source: SquadTaskSource; routingReason: string }[];
  if (input.bypassLead && input.directTasks && input.directTasks.length > 0) {
    // Deterministic direct dispatch: skip the $0.20 Lead LLM call completely.
    tasks = input.directTasks
      .filter((t) => isValidStart(t, "Direct squad"))
      .slice(0, cap)
      .map((task) => ({ task, source: "direct" as const, routingReason: "direct_dispatch" }));
    if (tasks.length === 0) {
      total.status = "no task started at a file of the head";
      input.log(`adaptive squad: ${signalText}, direct dispatch skipped (no valid head file), $0.00`);
      return total;
    }
    input.log(
      `adaptive squad: ${signalText}, direct dispatch (${tasks.length} specialist${tasks.length === 1 ? "" : "s"}, skipped lead, $0.00)`,
    );
  } else {
    const leadBudget = Math.min(input.callBudgetUsd, input.budgetUsd);
    if (leadBudget < input.minCallUsd) {
      input.log("adaptive squad: no room for the lead call; skipped.");
      return none("no budget left for the lead", input.tier);
    }

    const leadCall = await input.call({
      label: "lead",
      prompt: buildLeadPrompt({
        ...input.framing,
        signals: input.signals,
        tier: input.tier,
        ...(input.unproven ? { unproven: input.unproven } : {}),
        findings: input.findings,
        contracts: input.contracts,
        maxTasks: cap,
      }),
      schema: LEAD_SCHEMA,
      budgetUsd: leadBudget,
      maxTurns: LEAD_MAX_TURNS,
    });
    total.calls = 1;
    if (!leadCall.ok) {
      total.costUsd = leadCall.costUsd;
      total.leadCostUsd = leadCall.costUsd;
      total.status = "the lead call failed";
      input.warn(`The lead squad's lead call failed and the squad is dropped: ${leadCall.error}`);
      return total;
    }
    total.costUsd = leadCall.value.costUsd;
    total.leadCostUsd = leadCall.value.costUsd;
    total.turns = leadCall.value.turns;
    total.usage = leadCall.value.usage ?? NO_USAGE;
    const lead = parseLead(usable(leadCall.value), input.warn);
    if (!lead) {
      total.status = "the lead gave no usable answer";
      input.warn(`The lead squad's lead call returned no usable output (${leadCall.value.terminalReason}) and the squad is dropped.`);
      return total;
    }
    const pinnedValid = (input.pinnedTasks ?? []).filter((t) => isValidStart(t, "Pinned squad"));
    if ((!lead.escalate || lead.tasks.length === 0) && pinnedValid.length === 0) {
      total.status = "the lead asked for no specialist";
      input.log(
        `adaptive squad: ${signalText}, escalated=no, $${total.costUsd.toFixed(2)}${lead.reason ? `, ${lead.reason.replace(/\s+/g, " ").trim()}` : ""}`,
      );
      return total;
    }

    // A task starts where the diff says it does: a file that is not in the head is a question about nothing.
    const valid = lead.escalate ? lead.tasks.filter((t) => isValidStart(t, "Lead squad")) : [];
    // Merge pinned guard-asymmetry / unheld-lock tasks first so high-precision graph hazards are never crowded out.
    const merged: { task: LeadTask; source: SquadTaskSource; routingReason: string }[] = [];
    for (const p of pinnedValid) {
      const startFile = splitLocation(p.start, input.headDir).path;
      const alreadyCovered = valid.some((v) => v.playbook === p.playbook && splitLocation(v.start, input.headDir).path === startFile);
      if (!alreadyCovered) {
        merged.push({ task: p, source: "pinned", routingReason: "pinned_hazard" });
      }
    }
    for (const v of valid) {
      merged.push({ task: v, source: "lead", routingReason: "lead_selected" });
    }
    tasks = merged.slice(0, cap);
    if (merged.length > cap) {
      input.warn(
        pinnedValid.length === 0
          ? `Lead squad: the lead named ${valid.length} tasks; only the first ${cap} run.`
          : `Lead squad: ${merged.length} tasks nominated; only the first ${cap} run.`,
      );
    }
    if (tasks.length === 0) {
      total.status = "no task started at a file of the head";
      input.log(`adaptive squad: ${signalText}, escalated=yes but no task starts at a file of the head, $${total.costUsd.toFixed(2)}`);
      return total;
    }
  }

  const room = input.budgetUsd - total.costUsd;
  const affordable = Math.min(tasks.length, Math.floor(room / input.minCallUsd + 1e-9));
  if (affordable < tasks.length) input.warn(`Lead squad: room for ${affordable} of ${tasks.length} specialist(s); the rest are not run.`);
  if (affordable <= 0) {
    total.status = "no budget left for a specialist";
    input.log(`adaptive squad: ${signalText}, escalated=yes, no room for a specialist, $${total.costUsd.toFixed(2)}`);
    return total;
  }
  const running = tasks.slice(0, affordable);
  const each = Math.min(input.callBudgetUsd, room / running.length);
  const specialistCall = input.specialistCall ?? input.call;
  const answers = await Promise.all(
    running.map(async (item, i) => {
      const answer = await specialistCall({
        label: `specialist ${i + 1}`,
        prompt: buildSpecialistPrompt({ ...input.framing, task: item.task }),
        schema: SPECIALIST_SCHEMA,
        budgetUsd: each,
        maxTurns: SPECIALIST_MAX_TURNS,
      });
      return { answer, source: answer.ok ? (answer.source ?? input.source) : input.source };
    }),
  );

  total.escalated = true;
  total.calls += running.length;
  const taskTraces: SquadTaskTrace[] = [];
  total.taskTraces = taskTraces;
  for (const [i, { answer, source: answering }] of answers.entries()) {
    const name = `specialist ${i + 1}`;
    const item = running[i]!;
    const source: FindingSource = { call: "squad:specialist", ...answering };
    if (!answer.ok) {
      total.costUsd += answer.costUsd;
      total.specialistsCostUsd += answer.costUsd;
      taskTraces.push({
        index: i + 1,
        playbook: item.task.playbook,
        source: item.source,
        routingReason: item.routingReason,
        verdict: "failed",
      });
      input.warn(`The lead squad's ${name} failed and is dropped: ${answer.error}`);
      continue;
    }
    total.costUsd += answer.value.costUsd;
    total.specialistsCostUsd += answer.value.costUsd;
    total.turns += answer.value.turns;
    total.usage = addUsage(total.usage, answer.value.usage ?? NO_USAGE);
    const read = parseSpecialist(usable(answer.value));
    if (!read) {
      taskTraces.push({
        index: i + 1,
        playbook: item.task.playbook,
        source: item.source,
        routingReason: item.routingReason,
        verdict: "failed",
      });
      input.warn(`The lead squad's ${name} returned no usable output (${answer.value.terminalReason}) and is dropped.`);
      continue;
    }
    total.specialists++;
    total.playbooks.push(item.task.playbook);
    if (read.verdict === "safe") {
      total.safe++;
      taskTraces.push({
        index: i + 1,
        playbook: item.task.playbook,
        source: item.source,
        routingReason: item.routingReason,
        verdict: "safe",
      });
    } else if (read.verdict === "cannot_tell") {
      total.cannotTell++;
      taskTraces.push({
        index: i + 1,
        playbook: item.task.playbook,
        source: item.source,
        routingReason: item.routingReason,
        verdict: "cannot_tell",
      });
    } else {
      total.breaks++;
      const where = splitLocation(read.location, input.headDir);
      const count = lines(where.path);
      if (count === null || where.line === undefined || where.line < 1 || where.line > count) {
        total.breaks--;
        taskTraces.push({
          index: i + 1,
          playbook: item.task.playbook,
          source: item.source,
          routingReason: item.routingReason,
          verdict: "failed",
        });
        input.warn(
          `The lead squad's ${name} said "breaks" at "${read.location}", which is not a line of the head; the finding is dropped.`,
        );
        continue;
      }
      taskTraces.push({
        index: i + 1,
        playbook: item.task.playbook,
        source: item.source,
        routingReason: item.routingReason,
        verdict: "break",
      });
      const severity: Severity = read.severity;
      const task = item.task;
      const body = [
        read.summary.trim(),
        read.steps.length > 0 ? `How it breaks:\n${numbered(read.steps)}` : "",
        `Question asked: ${task.question.trim()}`,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      const [finding] = stampSource(
        [
          {
            path: where.path,
            line: where.line,
            severity,
            topic: "bug" as const,
            confidence: "high" as const,
            title: read.title.trim() || task.question.trim().slice(0, 120),
            body,
          },
        ],
        source,
      );
      total.findings.push(finding);
    }
  }
  total.status =
    total.specialists === 0
      ? "no specialist gave a usable answer"
      : `${total.breaks} breaks, ${total.safe} safe, ${total.cannotTell} cannot tell`;
  input.log(
    `adaptive squad: ${signalText}, escalated=yes (${running.length} specialist${running.length === 1 ? "" : "s"}), ${total.breaks} breaks / ${total.safe} safe${total.cannotTell > 0 ? ` / ${total.cannotTell} cannot tell` : ""}, $${total.costUsd.toFixed(2)}`,
  );
  return total;
}
