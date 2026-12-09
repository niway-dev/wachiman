// See docs/adr/0070-every-finding-records-the-calls-that-produced-it-and-the-engine-assigns-them.md

export type FindingCall = "patrol" | "patrol-v2" | "engine" | "prompt" | `k9:${string}` | `squad:${string}`;

export interface FindingSource {
  call: FindingCall;
  provider?: string;
  model?: string;
}

export const ENGINE_SOURCE: FindingSource = { call: "engine" };

const same = (a: FindingSource, b: FindingSource) => a.call === b.call && a.provider === b.provider && a.model === b.model;

export function stampSource<T extends object>(findings: T[], source: FindingSource): (T & { sources: FindingSource[] })[] {
  return findings.map((f) => ({ ...f, sources: [{ ...source }] }));
}

export function unionSources(a: FindingSource[] | undefined, b: FindingSource[] | undefined): FindingSource[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const out: FindingSource[] = [];
  for (const s of [...(a ?? []), ...(b ?? [])]) if (!out.some((o) => same(o, s))) out.push(s);
  return out;
}
