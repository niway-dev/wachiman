import { AntigravityProvider } from "./antigravity";
import { ClaudeCodeProvider, resolveClaudeAuth, type ClaudeAuth } from "./claude-code";
import { homedir } from "node:os";
import { join } from "node:path";
import { CodexProvider } from "./codex";
import {
  OpencodeProvider,
  OPENCODE_API_KEY_VAR,
  OPENCODE_AUTH_JSON_VAR,
  resolveOpencodeAuth,
  type OpencodePreflightCache,
} from "./opencode";
import { DEFAULT_OPENCODE_FREE_MODEL, OpencodeFreeProvider } from "./opencode-free";
import type { Effort, ProviderAdapter } from "./types";

export type { NeutralTool, ProviderAdapter, ProviderRequest, ProviderResult } from "./types";
export type { OpencodeAuth } from "./opencode";

export const PROVIDER_NAMES = ["claude-code", "codex", "antigravity", "opencode", "opencode-free"] as const;
export const DEFAULT_PROVIDER = "claude-code";

/** The model each provider uses when `WACHIMAN_MODEL` is not set. */
export const DEFAULT_MODELS: Record<(typeof PROVIDER_NAMES)[number], string> = {
  "claude-code": "claude-sonnet-5-5",
  codex: "gpt-6.1-sol",
  antigravity: "gemini-4-neon",
  opencode: "opencode-go/deepseek-v4.1-flash",
  "opencode-free": DEFAULT_OPENCODE_FREE_MODEL,
};

/** Where the signed-in `codex` keeps its sign-in: `CODEX_HOME`, else `~/.codex`. */
export function codexSignInHome(env: Record<string, string | undefined>): string {
  return env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
}

export class UnknownProviderError extends Error {}

export function getProvider(
  name: string,
  options: {
    model: string;
    dryRun: boolean;
    pricePerMTok?: string;
    effort: Effort;
    /** `subscription`: the local command, on the signed-in `claude`, (docs/features/local-codex.md) the signed-in `codex`, (docs/providers/antigravity.md) the signed-in `agy` or (docs/providers/opencode.md) the signed-in `opencode`. */
    auth?: ClaudeAuth;
    configDir?: string;
    /** Claude Code, subscription mode: the stored path of an external profile's binary. */
    binary?: string;
    /** Codex, subscription mode: the Codex home whose sign-in is lent; default `codexSignInHome(process.env)`. */
    signInHome?: string;
    /** OpenCode: shared preflight probe cache between primary and verifier adapters. */
    opencodePreflightCache?: { value?: OpencodePreflightCache };
  },
): ProviderAdapter {
  if (name === "claude-code") {
    const subscription = options.auth === "subscription";
    // GitHub mode names no auth: the credential in the environment decides (docs/features/providers.md).
    const auth = options.auth ?? resolveClaudeAuth(process.env);
    return new ClaudeCodeProvider({
      model: options.model,
      requireApiKey: !subscription && !options.dryRun,
      effort: options.effort,
      ...(subscription ? { auth: options.auth, configDir: options.configDir, binary: options.binary } : {}),
      ...(auth === "oauth-token" ? { auth } : {}),
    });
  }
  if (name === "codex") {
    const local = options.auth === "subscription";
    return new CodexProvider({
      model: options.model,
      requireApiKey: !local && !options.dryRun,
      ...(local ? { signInHome: options.signInHome ?? codexSignInHome(process.env) } : {}),
      priceOverride: options.pricePerMTok,
      reasoningEffort: options.effort,
      // A dry run uses the machine's own Codex login, like the Claude Code adapter's dry run.
      codexHome: options.dryRun ? (process.env.CODEX_HOME ?? `${process.env.HOME}/.codex`) : undefined,
    });
  }
  if (name === "antigravity") {
    // The name is the CLI's: a direct Gemini API provider for CI would be its own adapter (docs/providers/antigravity.md).
    if (options.auth !== "subscription") {
      throw new UnknownProviderError(
        "The antigravity provider runs only in `wachiman local`, on your signed-in `agy`: there is no Gemini API key route in CI.",
      );
    }
    return new AntigravityProvider({ model: options.model, effort: options.effort, priceOverride: options.pricePerMTok });
  }
  if (name === "opencode") {
    // Local callers pass their explicit mode. CI omits `auth`: OPENCODE_AUTH_JSON wins over
    // OPENCODE_API_KEY, and only a dry run with neither variable falls back to the machine's login.
    const ci = options.auth === undefined;
    const auth =
      options.auth ??
      (options.dryRun && !process.env[OPENCODE_AUTH_JSON_VAR] && !process.env[OPENCODE_API_KEY_VAR]
        ? "subscription"
        : resolveOpencodeAuth(process.env));
    return new OpencodeProvider({
      model: options.model,
      effort: options.effort,
      auth,
      priceOverride: options.pricePerMTok,
      preflightCache: options.opencodePreflightCache,
      ci,
    });
  }
  if (name === "opencode-free") {
    if (options.auth !== "subscription") {
      throw new UnknownProviderError(
        "The opencode-free provider runs only in `wachiman local` and `wachiman ask`, on OpenCode's free tier: there is no CI route.",
      );
    }
    return new OpencodeFreeProvider({ model: options.model, effort: options.effort, priceOverride: options.pricePerMTok });
  }
  throw new UnknownProviderError(`Unknown provider "${name}". Accepted values: ${PROVIDER_NAMES.join(", ")}.`);
}
