/**
 * The one network call of the update check: `GET https://registry.npmjs.org/wachiman/<tag>`, which answers with the
 * manifest of that dist-tag (a few kilobytes, custom `package.json` fields included). No header, query or body
 * carries anything about the user, the repository or the machine. Every failure is swallowed and becomes null.
 */
import { parseTag } from "../upgrade/pin";
import { parseReleaseMetadata, type ChannelSnapshot } from "./metadata";

export const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org/wachiman";
/** The answer is a few kilobytes; anything larger is not the registry's manifest. */
const MAX_BODY_BYTES = 256 * 1024;

type Env = Record<string, string | undefined>;

/**
 * `WACHIMAN_UPDATE_CHECK_URL` (for tests) when it is an https URL or a loopback http one, else nothing: an invalid
 * override is never fetched and never silently replaced by the default. Without a trailing slash.
 */
export function resolveRegistryBase(env: Env): string | undefined {
  const set = env.WACHIMAN_UPDATE_CHECK_URL;
  if (set === undefined || set === "") return DEFAULT_REGISTRY_URL;
  try {
    const url = new URL(set);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return url.protocol === "https:" || (url.protocol === "http:" && loopback) ? url.href.replace(/\/+$/, "") : undefined;
  } catch {
    return undefined;
  }
}

/** The release `tag` points at, with its parsed `wachimanRelease`; null on any failure. Never rejects. */
export async function fetchTagSnapshot(
  tag: "latest" | "next",
  opts: { env: Env; signal?: AbortSignal; fetch?: typeof fetch },
): Promise<ChannelSnapshot | null> {
  try {
    const base = resolveRegistryBase(opts.env);
    if (base === undefined) return null;
    const res = await (opts.fetch ?? fetch)(`${base}/${tag}`, {
      headers: { accept: "application/json" },
      redirect: "error",
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) return null;
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null) return null;
    const { version, wachimanRelease } = body as { version?: unknown; wachimanRelease?: unknown };
    if (typeof version !== "string" || parseTag(version) === undefined) return null;
    return { version, release: parseReleaseMetadata(version, wachimanRelease) };
  } catch {
    return null;
  }
}
