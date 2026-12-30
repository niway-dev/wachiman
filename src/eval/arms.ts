import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig, resolveModelDefaults, UsageError, type EngineConfig, type ProviderName } from "../config";
import { OWN_PROMPT_ROLES, type OwnPromptRole } from "../own-prompt";
import { PROVIDER_NAMES } from "../providers";
import { EFFORTS, type Effort } from "../providers/types";
import { applyRepoSettings, wantsRepoSettings, type RepoSettings } from "../repo-settings";
import { EVAL_ARMS_FORMAT, type ArmSpec } from "./types";

const MEMORY_MODES = ["base", "off", "working-tree"] as const;
const INSTRUCTION_MODES = ["base", "none", "working-tree"] as const;
const SETTINGS_MODES = ["base", "working-tree"] as const;

const [CLAUDE_CODE, CODEX, ANTIGRAVITY, OPENCODE, OPENCODE_FREE] = PROVIDER_NAMES;
const isProviderName = (value: unknown): value is ProviderName =>
  typeof value === "string" && (PROVIDER_NAMES as readonly string[]).includes(value);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

const ARM_KEYS = new Set([
  "name",
  "provider",
  "model",
  "effort",
  "verify",
  "verifierProvider",
  "verifierModel",
  "memory",
  "instructions",
  "settings",
  "prompt",
]);

function parseArm(raw: unknown, where: string): ArmSpec {
  if (!isRecord(raw)) throw new UsageError(`${where} must be an object.`);
  for (const key of Object.keys(raw)) {
    if (!ARM_KEYS.has(key)) throw new UsageError(`${where}: unknown field "${key}".`);
  }
  if (!nonEmptyString(raw.name)) throw new UsageError(`${where}.name must be a non-empty string.`);
  if (!isProviderName(raw.provider))
    throw new UsageError(`${where} (${String(raw.name)}): provider must be one of ${PROVIDER_NAMES.join(", ")}.`);
  if (raw.model !== undefined && !nonEmptyString(raw.model))
    throw new UsageError(`${where} (${String(raw.name)}): model must be a non-empty string.`);
  if (raw.effort !== undefined && (typeof raw.effort !== "string" || !(EFFORTS as readonly string[]).includes(raw.effort)))
    throw new UsageError(`${where} (${String(raw.name)}): effort must be one of ${EFFORTS.join(", ")}.`);
  if (raw.verify !== undefined && typeof raw.verify !== "boolean")
    throw new UsageError(`${where} (${String(raw.name)}): verify must be a boolean.`);
  if (raw.verifierProvider !== undefined && !isProviderName(raw.verifierProvider))
    throw new UsageError(`${where} (${String(raw.name)}): verifierProvider must be one of ${PROVIDER_NAMES.join(", ")}.`);
  if (raw.verifierModel !== undefined && !nonEmptyString(raw.verifierModel))
    throw new UsageError(`${where} (${String(raw.name)}): verifierModel must be a non-empty string.`);
  if (raw.memory !== undefined && (typeof raw.memory !== "string" || !(MEMORY_MODES as readonly string[]).includes(raw.memory)))
    throw new UsageError(`${where} (${String(raw.name)}): memory must be ${MEMORY_MODES.join(", ")}.`);
  let instructions: ArmSpec["instructions"];
  if (raw.instructions !== undefined) {
    if (typeof raw.instructions === "string") {
      if (!(INSTRUCTION_MODES as readonly string[]).includes(raw.instructions))
        throw new UsageError(`${where} (${String(raw.name)}): instructions must be ${INSTRUCTION_MODES.join(", ")} or { file }.`);
      instructions = raw.instructions as ArmSpec["instructions"];
    } else if (isRecord(raw.instructions) && nonEmptyString(raw.instructions.file)) {
      for (const key of Object.keys(raw.instructions)) {
        if (key !== "file") throw new UsageError(`${where} (${String(raw.name)}): instructions has unknown field "${key}".`);
      }
      instructions = { file: raw.instructions.file.trim() };
    } else {
      throw new UsageError(`${where} (${String(raw.name)}): instructions must be ${INSTRUCTION_MODES.join(", ")} or { file }.`);
    }
  }
  let settings: ArmSpec["settings"];
  if (raw.settings !== undefined) {
    if (typeof raw.settings === "string") {
      if (!(SETTINGS_MODES as readonly string[]).includes(raw.settings))
        throw new UsageError(`${where} (${String(raw.name)}): settings must be ${SETTINGS_MODES.join(", ")} or { file }.`);
      settings = raw.settings as ArmSpec["settings"];
    } else if (isRecord(raw.settings) && nonEmptyString(raw.settings.file)) {
      for (const key of Object.keys(raw.settings)) {
        if (key !== "file") throw new UsageError(`${where} (${String(raw.name)}): settings has unknown field "${key}".`);
      }
      settings = { file: raw.settings.file.trim() };
    } else {
      throw new UsageError(`${where} (${String(raw.name)}): settings must be ${SETTINGS_MODES.join(", ")} or { file }.`);
    }
  }
  let prompt: ArmSpec["prompt"];
  if (raw.prompt !== undefined) {
    if (
      !isRecord(raw.prompt) ||
      !nonEmptyString(raw.prompt.file) ||
      typeof raw.prompt.runs !== "string" ||
      !(OWN_PROMPT_ROLES as readonly string[]).includes(raw.prompt.runs)
    )
      throw new UsageError(`${where} (${String(raw.name)}): prompt must be { file, runs: ${OWN_PROMPT_ROLES.join(" | ")} }.`);
    for (const key of Object.keys(raw.prompt)) {
      if (key !== "file" && key !== "runs") throw new UsageError(`${where} (${String(raw.name)}): prompt has unknown field "${key}".`);
    }
    prompt = { file: raw.prompt.file.trim(), runs: raw.prompt.runs as OwnPromptRole };
  }
  return {
    name: raw.name.trim(),
    provider: raw.provider,
    ...(raw.model !== undefined ? { model: (raw.model as string).trim() } : {}),
    ...(raw.effort !== undefined ? { effort: raw.effort as Effort } : {}),
    ...(raw.verify !== undefined ? { verify: raw.verify as boolean } : {}),
    ...(raw.verifierProvider !== undefined ? { verifierProvider: raw.verifierProvider as ProviderName } : {}),
    ...(raw.verifierModel !== undefined ? { verifierModel: (raw.verifierModel as string).trim() } : {}),
    ...(raw.memory !== undefined ? { memory: raw.memory as ArmSpec["memory"] } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

export function loadArmsFile(path: string): ArmSpec[] {
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`Arms file ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new UsageError(`Arms file ${path} must be a JSON object.`);
  if (parsed.format !== EVAL_ARMS_FORMAT)
    throw new UsageError(`Arms file ${path}: format must be "${EVAL_ARMS_FORMAT}", got ${JSON.stringify(parsed.format)}.`);
  if (!Array.isArray(parsed.arms)) throw new UsageError(`Arms file ${path}: arms must be a list.`);
  const seen = new Set<string>();
  return parsed.arms.map((raw, i) => {
    const arm = parseArm(raw, `arms[${i}]`);
    if (seen.has(arm.name)) throw new UsageError(`Arm name "${arm.name}" is duplicated in ${path}.`);
    seen.add(arm.name);
    return arm;
  });
}

export function parseInlineArm(spec: string, arms: readonly ArmSpec[] = []): ArmSpec {
  const trimmed = spec.trim();
  if (trimmed === "") throw new UsageError("An arm spec cannot be empty.");
  const named = arms.find((arm) => arm.name === trimmed);
  if (named !== undefined) return { ...named };
  let base = trimmed;
  let effort: Effort | undefined;
  const at = base.lastIndexOf("@");
  if (at > 0) {
    const rawEffort = base.slice(at + 1);
    if (!(EFFORTS as readonly string[]).includes(rawEffort))
      throw new UsageError(`Arm ${trimmed}: effort must be one of ${EFFORTS.join(", ")}.`);
    effort = rawEffort as Effort;
    base = base.slice(0, at);
  }
  const colon = base.indexOf(":");
  const provider = colon === -1 ? base : base.slice(0, colon);
  const model = colon === -1 ? undefined : base.slice(colon + 1);
  if (!isProviderName(provider))
    throw new UsageError(`Arm ${trimmed}: provider must be one of ${PROVIDER_NAMES.join(", ")}, or the name of an arm in arms.json.`);
  if (model !== undefined && model.trim() === "") throw new UsageError(`Arm ${trimmed}: model after ":" cannot be empty.`);
  return {
    name: trimmed,
    provider,
    ...(model !== undefined ? { model: model.trim() } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

const PRESERVED_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "USER",
  "USERNAME",
  "LANG",
  "WACHIMAN_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GOPATH",
  "GOMODCACHE",
  "CARGO_HOME",
  "VIRTUAL_ENV",
] as const;

function providerKeyNames(provider: ProviderName): readonly string[] {
  switch (provider) {
    case CLAUDE_CODE:
      return ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
    case CODEX:
      return ["OPENAI_API_KEY"];
    case ANTIGRAVITY:
      return ["GEMINI_API_KEY", "GOOGLE_API_KEY"];
    case OPENCODE:
      return ["OPENCODE_API_KEY", "OPENCODE_AUTH_JSON"];
    case OPENCODE_FREE:
      return [];
  }
}

export function buildArmEnv(baseEnv: Record<string, string | undefined>, arm: ArmSpec): Record<string, string | undefined> {
  const child: Record<string, string | undefined> = {};
  for (const name of PRESERVED_ENV) {
    if (baseEnv[name] !== undefined) child[name] = baseEnv[name];
  }
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value !== undefined && name.startsWith("XDG_")) child[name] = value;
  }
  const providers = new Set<ProviderName>([arm.provider]);
  if (arm.verifierProvider !== undefined) providers.add(arm.verifierProvider);
  for (const provider of providers) {
    for (const name of providerKeyNames(provider)) {
      if (baseEnv[name] !== undefined) child[name] = baseEnv[name];
    }
  }
  child.WACHIMAN_PROVIDER = arm.provider;
  if (arm.model !== undefined) child.WACHIMAN_MODEL = arm.model;
  if (arm.effort !== undefined) child.WACHIMAN_EFFORT = arm.effort;
  if (arm.verify !== undefined) child.WACHIMAN_VERIFY = arm.verify ? "1" : "0";
  if (arm.verifierProvider !== undefined) child.WACHIMAN_VERIFIER_PROVIDER = arm.verifierProvider;
  if (arm.verifierModel !== undefined) child.WACHIMAN_VERIFIER_MODEL = arm.verifierModel;
  return child;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      out[key] = canonical(entry);
    }
    return out;
  }
  return value;
}

const canonicalJson = (value: unknown) => JSON.stringify(canonical(value));

const SENSITIVE_KEY = /(secret|token|password|credential|api[-_]?key|(^|[A-Z])url$|dumpPrompts|pricePerMTok)/i;

function redact(value: unknown, key = ""): unknown {
  if (key !== "" && SENSITIVE_KEY.test(key)) return value === undefined ? undefined : "[redacted]";
  if (Array.isArray(value)) return value.map((entry) => redact(entry));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined || name === "budgetUsd") continue;
      const clean = redact(entry, name);
      if (clean !== undefined) out[name] = clean;
    }
    return out;
  }
  return value;
}

export interface ArmFingerprintInput {
  resolvedConfig: EngineConfig;
  actualProviders: Record<string, unknown>;
  promptRuns?: string;
  instructionsMode: string;
  instructionsHash: string;
  memoryMode: string;
  memoryHash: string;
  settingsMode: string;
  settingsHash: string;
  promptHash: string;
  wachimanVersion: string;
}

export function computeArmFingerprint(input: ArmFingerprintInput): string {
  const material = {
    resolvedConfig: redact(input.resolvedConfig),
    actualProviders: redact(input.actualProviders),
    promptRuns: input.promptRuns ?? "",
    instructionsMode: input.instructionsMode,
    instructionsHash: input.instructionsHash,
    memoryMode: input.memoryMode,
    memoryHash: input.memoryHash,
    settingsMode: input.settingsMode,
    settingsHash: input.settingsHash,
    promptHash: input.promptHash,
    wachimanVersion: input.wachimanVersion,
  };
  return sha256(canonicalJson(material));
}

export function resolveArmConfig(
  armEnv: Record<string, string | undefined>,
  settings: RepoSettings | undefined,
): { config: EngineConfig; actualProviders: Record<string, unknown> } {
  const warnings: string[] = [];
  let config: EngineConfig = {
    ...loadConfig(armEnv, (line) => warnings.push(line), { local: true }),
    onProviderUnavailable: "fail",
  };
  if (settings !== undefined && wantsRepoSettings(config)) {
    config = applyRepoSettings(config, settings, { where: "the eval settings override", warn: (line) => warnings.push(line), local: true });
  }
  config = resolveModelDefaults(config);
  const actualProviders: Record<string, unknown> = {
    primary: config.provider,
    ...(config.verify ? { verifier: config.verifierProvider ?? config.provider } : {}),
  };
  return { config, actualProviders };
}

export interface DeclaredArmFingerprintInput {
  arm: ArmSpec;
  armEnv: Record<string, string | undefined>;
  settings?: RepoSettings;
  instructionsMode: string;
  instructionsHash: string;
  memoryMode: string;
  memoryHash: string;
  settingsMode: string;
  settingsHash: string;
  promptHash: string;
  wachimanVersion: string;
}

export function declaredArmFingerprint(input: DeclaredArmFingerprintInput): string {
  const { config, actualProviders } = resolveArmConfig(input.armEnv, input.settings);
  return computeArmFingerprint({
    resolvedConfig: config,
    actualProviders,
    promptRuns: input.arm.prompt?.runs ?? "",
    instructionsMode: input.instructionsMode,
    instructionsHash: input.instructionsHash,
    memoryMode: input.memoryMode,
    memoryHash: input.memoryHash,
    settingsMode: input.settingsMode,
    settingsHash: input.settingsHash,
    promptHash: input.promptHash,
    wachimanVersion: input.wachimanVersion,
  });
}
