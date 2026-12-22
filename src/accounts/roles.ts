/**
 * Local role routing from `~/.wachiman/config.json` (`docs/features/providers.md`): resolves the
 * verifier, adaptive-squad specialist and K9 providers, plus an optional run-level quota fallback.
 *
 * Pure: nothing here reads a file or the environment. Whole-role precedence holds (`env` >
 * `config.json roles` > `primary`), and a provider named in stored roles or fallback must be
 * registered in `providers` or be the primary provider. That membership check lives here rather
 * than in `accounts/config.ts` so an unregistered role provider never blocks `profile`/`project`
 * repairs.
 */
import { UsageError, type EngineConfig, type K9ProviderSetting, type ProviderName } from "../config";
import type { StoredFallback, WachimanConfigV1 } from "./config";

export type StoredRoleConfig = Pick<WachimanConfigV1, "providers" | "roles" | "fallback">;

export interface ResolveLocalRolesInput {
  envConfig: EngineConfig;
  storedConfig?: StoredRoleConfig;
}

export interface ResolvedLocalRoles {
  config: EngineConfig;
  fallback?: StoredFallback;
}

/** Whether the environment named any verifier role field, which outranks the stored verifier role whole. */
export function verifierRoleInEnv(env: Record<string, string | undefined>): boolean {
  return ["WACHIMAN_VERIFIER_PROVIDER", "WACHIMAN_VERIFIER_MODEL", "WACHIMAN_VERIFIER_EFFORT"].some(
    (name) => (env[name] ?? "").trim() !== "",
  );
}

export interface EnvRoleOverrides {
  verifier: boolean;
  squadSpecialist: boolean;
  k9: boolean;
}

/** Which roles the environment supplied, so their stored `config.json` roles are ignored whole. */
export function envRoleOverrides(config: EngineConfig): EnvRoleOverrides {
  return {
    verifier: config.verifierProvider !== undefined || config.verifierModelSource === "env" || config.verifierEffortExplicit === true,
    squadSpecialist: config.squadSpecialist !== undefined,
    k9: config.k9Providers !== undefined,
  };
}

function requireRegistered(primary: string, registered: ReadonlySet<string>, field: string, provider: ProviderName): void {
  if (!registered.has(provider)) {
    throw new UsageError(
      `config.json ${field} "${provider}" is not registered in providers or equal to the primary provider "${primary}".`,
    );
  }
}

/** Every provider named by stored roles or fallback must be registered or be the primary provider. */
function checkMembership(primary: string, storedConfig: StoredRoleConfig | undefined): void {
  const registered = new Set<string>([primary, ...(storedConfig?.providers ?? [])]);
  const roles = storedConfig?.roles;
  if (roles?.verifier) requireRegistered(primary, registered, "roles.verifier.provider", roles.verifier.provider);
  if (roles?.squadSpecialist) {
    requireRegistered(primary, registered, "roles.squadSpecialist.provider", roles.squadSpecialist.provider);
  }
  for (const [unit, setting] of Object.entries(roles?.k9 ?? {})) {
    requireRegistered(primary, registered, `roles.k9.${unit}.provider`, setting.provider);
  }
  if (storedConfig?.fallback) requireRegistered(primary, registered, "fallback.provider", storedConfig.fallback.provider);
}

/**
 * Resolve local role bindings: whole-role precedence `env` > `config.json roles` > `primary`.
 * Config-sourced verifier models carry source `"home"` and config-sourced specialist effort is
 * explicit, so neither `.wachiman.yml` nor adaptive effort overwrites it.
 */
export function resolveLocalRoles(input: ResolveLocalRolesInput): ResolvedLocalRoles {
  const { envConfig, storedConfig } = input;
  checkMembership(envConfig.provider, storedConfig);
  const next: EngineConfig = { ...envConfig };
  const roles = storedConfig?.roles;
  const fromEnv = envRoleOverrides(envConfig);

  // Verifier: env > stored roles > primary (the env config already carries the primary default).
  if (!fromEnv.verifier && roles?.verifier) {
    const role = roles.verifier;
    next.verifierProvider = role.provider;
    next.verifierModel = role.model;
    next.verifierModelSource = "home";
    if (role.effort !== undefined) {
      next.verifierEffort = role.effort;
      next.verifierEffortExplicit = true;
    }
    if (!envConfig.verifyExplicit) next.verify = true;
  }

  // Specialist: env > stored roles > primary (undefined means specialists run on primary).
  if (!fromEnv.squadSpecialist && roles?.squadSpecialist) {
    const role = roles.squadSpecialist;
    next.squadSpecialist = { provider: role.provider, model: role.model, effort: role.effort ?? envConfig.effort };
    next.squadSpecialistModelExplicit = true;
    if (role.effort !== undefined) next.squadSpecialistEffortExplicit = true;
    else delete next.squadSpecialistEffortExplicit;
  }

  // K9 units: env > stored roles > primary (each unit runs on primary unless mapped).
  if (!fromEnv.k9 && roles?.k9) {
    const k9: Record<string, K9ProviderSetting> = {};
    for (const [unit, role] of Object.entries(roles.k9)) {
      k9[unit] = { provider: role.provider, model: role.model, ...(role.effort !== undefined ? { effort: role.effort } : {}) };
    }
    next.k9Providers = k9;
  }

  const fallback = storedConfig?.fallback;
  return { config: next, ...(fallback ? { fallback: { ...fallback } } : {}) };
}
