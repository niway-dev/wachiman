// See docs/adr/0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md

/**
 * `patrol` and `k9:<unit id>` are model calls; `engine` is a finding built with no call (an ADR
 * notice, the lockfile check) and has no provider or model. `prompt` is reserved for a repository's
 * own prompt (a later layer): typed here, produced nowhere yet.
 */
export type FindingCall = "patrol" | "engine" | "prompt" | `k9:${string}`;

export interface FindingSource {
  call: FindingCall;
  provider?: string;
  model?: string;
}

/** The source of a finding the engine builds itself. */
export const ENGINE_SOURCE: FindingSource = { call: "engine" };

const same = (a: FindingSource, b: FindingSource) => a.call === b.call && a.provider === b.provider && a.model === b.model;

/**
 * `findings`, each with exactly `source` as its sources. Any `sources` the finding arrived with is
 * discarded: a model's claim is never trusted. Does not change its input.
 */
export function stampSource<T extends object>(findings: T[], source: FindingSource): (T & { sources: FindingSource[] })[] {
  return findings.map((f) => ({ ...f, sources: [{ ...source }] }));
}

/** The sources of `a` then those of `b`, each once, in the order first seen. Undefined when neither has any. */
export function unionSources(a: FindingSource[] | undefined, b: FindingSource[] | undefined): FindingSource[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const out: FindingSource[] = [];
  for (const s of [...(a ?? []), ...(b ?? [])]) if (!out.some((o) => same(o, s))) out.push(s);
  return out;
}
