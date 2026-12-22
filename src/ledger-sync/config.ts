/**
 * Opt-in sync settings: `<home>/ledger/sync.json` (`{mode, auto, machineLabel?}`, mode 0600), read
 * strictly and written atomically beside the credentials file (docs/ledger-api.md, docs/features/spend-report.md).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../config";
import { ledgerDir, writePrivateFile } from "../ledger-read/credentials";
import { MACHINE_LABEL_PATTERN } from "./payload";

export const SYNC_MODES = ["per-project", "all"] as const;
export type SyncMode = (typeof SYNC_MODES)[number];

export interface SyncConfig {
  mode: SyncMode;
  auto: boolean;
  machineLabel?: string;
}

export const DEFAULT_SYNC_CONFIG: SyncConfig = { mode: "per-project", auto: false };

export const syncConfigPath = (home: string) => join(ledgerDir(home), "sync.json");

export function validateMachineLabel(label: string): string {
  if (!MACHINE_LABEL_PATTERN.test(label))
    throw new UsageError(`--machine takes 1 to 64 safe characters (letters, digits, ".", "_" or "-"), got "${label}".`);
  return label;
}

function parseSyncConfig(raw: unknown, path: string): SyncConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new UsageError(`${path} is not a sync config object.`);
  const object = raw as Record<string, unknown>;
  const mode = object.mode ?? DEFAULT_SYNC_CONFIG.mode;
  if (mode !== "per-project" && mode !== "all") throw new UsageError(`${path} has an invalid mode; expected "per-project" or "all".`);
  const auto = object.auto ?? DEFAULT_SYNC_CONFIG.auto;
  if (typeof auto !== "boolean") throw new UsageError(`${path} has an invalid auto value; expected true or false.`);
  const label = object.machineLabel;
  if (label !== undefined && (typeof label !== "string" || !MACHINE_LABEL_PATTERN.test(label)))
    throw new UsageError(`${path} has an invalid machineLabel; expected 1 to 64 safe characters.`);
  return { mode, auto, ...(label === undefined ? {} : { machineLabel: label }) };
}

/** The sync config, with defaults when the file does not exist; a corrupt file is an error, never defaults. */
export function readSyncConfig(home: string): SyncConfig {
  const path = syncConfigPath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_SYNC_CONFIG };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new UsageError(`${path} is not valid JSON; fix or remove it and run \`wachiman ledger sync-config\` again.`);
  }
  return parseSyncConfig(raw, path);
}

export function writeSyncConfig(home: string, config: SyncConfig): void {
  const parsed = parseSyncConfig(config, syncConfigPath(home));
  writePrivateFile(syncConfigPath(home), `${JSON.stringify(parsed, null, 2)}\n`);
}
