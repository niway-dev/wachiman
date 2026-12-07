/**
 * The lead squad (experimental, `WACHIMAN_EXP_LEAD=1`): after `patrol`, one lead call reads what patrol reported and the
 * context graph and names up to `MAX_TASKS` falsifiable questions; one specialist call answers each. Only a specialist's
 * "breaks" verdict whose location exists at the head becomes a finding.
 *
 * The module never imports the engine's values: the engine hands it a `call` that wraps `runProvider`, and merges the
 * findings it returns. A failed call is a warning, never a failed review.
 */
import { realpathSync } from "node:fs";
import { posix } from "node:path";
import { repoLineCounter, type LineCounter } from "../contracts";
import { countable } from "../sibling-references";
import type { Contract } from "../contracts";
import type { TokenUsage } from "../cost";
import { NO_USAGE, addUsage } from "../cost";
import type { Finding, Severity } from "../engine";
import { stampSource, type FindingSource } from "../finding-sources";
import type { ProviderResult } from "../providers/types";
import {
  LEAD_MAX_TURNS,
  LEAD_SCHEMA,
  MAX_TASKS,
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
}) => Promise<{ ok: true; value: ProviderResult } | { ok: false; error: string; costUsd: number }>;

export interface LeadSquadInput {
  /** The Layer-1 signals, already decided: this module does not run the gate. */
  signals: readonly string[];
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
  /** `WACHIMAN_LEAD_MAX_TASKS`; never above `MAX_TASKS`. */
  maxTasks: number;
  /** The files the review reviewed (its kept files). */
  reviewedFiles: ReadonlySet<string>;
  /** The files the change touches, whether or not the review covers them. */
  changedFiles: ReadonlySet<string>;
  call: SquadCall;
  /** The provider and model that the findings' `sources` name. */
  source: Pick<FindingSource, "provider" | "model">;
  log: (line: string) => void;
  warn: (line: string) => void;
  /** Swapped in tests. Default: reads `headDir`. */
  lineCounter?: LineCounter;
}

export interface LeadSquadResult {
  findings: Finding[];
  costUsd: number;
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
}

const none = (status: string): LeadSquadResult => ({
  findings: [],
  costUsd: 0,
  turns: 0,
  usage: NO_USAGE,
  calls: 0,
  status,
  escalated: false,
  specialists: 0,
  breaks: 0,
  safe: 0,
  cannotTell: 0,
});

const isString = (v: unknown): v is string => typeof v === "string";

/** A model's `path` or `path:line` / `path:from-to`, without the checkout's directory in front of it. */
function splitLocation(text: string, headDir: string): { path: string; line: number | undefined } {
  const trimmed = text.trim().replace(/^`+|`+$/g, "");
  const match = trimmed.match(/^(.+?):(\d+)(?:-\d+)?$/);
  const raw = match ? match[1] : trimmed;
  return { path: spellPath(raw, headDir), line: match ? Number(match[2]) : undefined };
}

/**
 * One spelling per file, as the engine spells the paths it merges (`relativisePaths`): the checkout's
 * directory, its real path, backslashes and `./` or `a/../` segments are taken out, so the scope guard
 * and the dedupe see the same path the patrol call reported. A path that leaves the head is kept as it is.
 */
function spellPath(text: string, headDir: string): string {
  const roots = [headDir, safeRealpath(headDir)].map((r) => r.replace(/\\/g, "/").replace(/\/+$/, "")).filter((r) => r !== "");
  let path = text.replace(/\\/g, "/");
  for (const root of roots) if (path.startsWith(`${root}/`)) path = path.slice(root.length + 1);
  return path.startsWith("/") ? path : posix.normalize(path);
}

function safeRealpath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return "";
  }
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
  const leadBudget = Math.min(input.callBudgetUsd, input.budgetUsd);
  if (leadBudget < input.minCallUsd) {
    input.log("lead squad: no room for the lead call; skipped.");
    return none("not run: budget spent");
  }

  const leadCall = await input.call({
    label: "lead",
    prompt: buildLeadPrompt({
      ...input.framing,
      signals: input.signals,
      findings: input.findings,
      contracts: input.contracts,
      maxTasks: cap,
    }),
    schema: LEAD_SCHEMA,
    budgetUsd: leadBudget,
    maxTurns: LEAD_MAX_TURNS,
  });
  const total = none("");
  total.calls = 1;
  if (!leadCall.ok) {
    total.costUsd = leadCall.costUsd;
    total.status = "the lead call failed";
    input.warn(`The lead squad's lead call failed and the squad is dropped: ${leadCall.error}`);
    return total;
  }
  total.costUsd = leadCall.value.costUsd;
  total.turns = leadCall.value.turns;
  total.usage = leadCall.value.usage ?? NO_USAGE;
  const lead = parseLead(usable(leadCall.value), input.warn);
  if (!lead) {
    total.status = "the lead gave no usable answer";
    input.warn(`The lead squad's lead call returned no usable output (${leadCall.value.terminalReason}) and the squad is dropped.`);
    return total;
  }
  const signalText = `signals=[${input.signals.join("; ")}]`;
  if (!lead.escalate || lead.tasks.length === 0) {
    total.status = "no escalation";
    input.log(
      `lead squad: ${signalText}, escalated=no, $${total.costUsd.toFixed(2)}${lead.reason ? `, ${lead.reason.replace(/\s+/g, " ").trim()}` : ""}`,
    );
    return total;
  }

  // A task starts where the diff says it does: a file that is not in the head is a question about nothing.
  const valid = lead.tasks.filter((task) => {
    const { path } = splitLocation(task.start, input.headDir);
    if (lines(path) !== null) return true;
    input.warn(`Lead squad: a task was dropped: its start "${task.start}" is not a file at the head.`);
    return false;
  });
  const tasks = valid.slice(0, cap);
  if (valid.length > cap) input.warn(`Lead squad: the lead named ${valid.length} tasks; only the first ${cap} run.`);
  if (tasks.length === 0) {
    total.status = "no valid task";
    input.log(`lead squad: ${signalText}, escalated=yes but no task starts at a file of the head, $${total.costUsd.toFixed(2)}`);
    return total;
  }

  const room = input.budgetUsd - total.costUsd;
  const affordable = Math.min(tasks.length, Math.floor(room / input.minCallUsd + 1e-9));
  if (affordable < tasks.length) input.warn(`Lead squad: room for ${affordable} of ${tasks.length} specialist(s); the rest are not run.`);
  if (affordable <= 0) {
    total.status = "not run: budget spent";
    input.log(`lead squad: ${signalText}, escalated=yes, no room for a specialist, $${total.costUsd.toFixed(2)}`);
    return total;
  }
  const running = tasks.slice(0, affordable);
  const each = Math.min(input.callBudgetUsd, room / running.length);
  const answers = await Promise.all(
    running.map((task, i) =>
      input.call({
        label: `specialist ${i + 1}`,
        prompt: buildSpecialistPrompt({ ...input.framing, task }),
        schema: SPECIALIST_SCHEMA,
        budgetUsd: each,
      }),
    ),
  );

  total.escalated = true;
  total.specialists = running.length;
  total.calls += running.length;
  const source: FindingSource = { call: "squad:specialist", ...input.source };
  for (const [i, answer] of answers.entries()) {
    const name = `specialist ${i + 1}`;
    if (!answer.ok) {
      total.costUsd += answer.costUsd;
      input.warn(`The lead squad's ${name} failed and is dropped: ${answer.error}`);
      continue;
    }
    total.costUsd += answer.value.costUsd;
    total.turns += answer.value.turns;
    total.usage = addUsage(total.usage, answer.value.usage ?? NO_USAGE);
    const read = parseSpecialist(usable(answer.value));
    if (!read) {
      input.warn(`The lead squad's ${name} returned no usable output (${answer.value.terminalReason}) and is dropped.`);
      continue;
    }
    if (read.verdict === "safe") total.safe++;
    else if (read.verdict === "cannot_tell") total.cannotTell++;
    else {
      total.breaks++;
      const where = splitLocation(read.location, input.headDir);
      // A file too large to count is not checked, so a finding on it is dropped, as the engine drops its own.
      const fileLines = countable(lines(where.path));
      if (fileLines === null || where.line === undefined || where.line < 1 || where.line > fileLines) {
        total.breaks--;
        input.warn(
          `The lead squad's ${name} said "breaks" at "${read.location}", which is not a line of the head; the finding is dropped.`,
        );
        continue;
      }
      // The change touches this file but the review leaves it out of its scope: nobody reviewed its change.
      if (input.changedFiles.has(where.path) && !input.reviewedFiles.has(where.path)) {
        total.breaks--;
        input.warn(
          `The lead squad's ${name} said "breaks" at "${read.location}", a file the change touches that this review excludes or leaves out of its scope; the finding is dropped.`,
        );
        continue;
      }
      const severity: Severity = read.severity;
      const task = running[i]!;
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
  total.status = `${total.breaks} breaks, ${total.safe} safe, ${total.cannotTell} cannot tell`;
  input.log(
    `lead squad: ${signalText}, escalated=yes (${running.length} specialist${running.length === 1 ? "" : "s"}), ${total.breaks} breaks / ${total.safe} safe${total.cannotTell > 0 ? ` / ${total.cannotTell} cannot tell` : ""}, $${total.costUsd.toFixed(2)}`,
  );
  return total;
}
