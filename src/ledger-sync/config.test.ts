import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../config";
import { DEFAULT_SYNC_CONFIG, readSyncConfig, syncConfigPath, validateMachineLabel, writeSyncConfig } from "./config";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "wachiman-ledger-sync-"));
  temps.push(dir);
  return dir;
};

describe("ledger sync config", () => {
  test("a missing file reads as the empty on-demand config", () => {
    const home = tempHome();
    expect(readSyncConfig(home)).toEqual(DEFAULT_SYNC_CONFIG);
    expect(DEFAULT_SYNC_CONFIG).toEqual({});
  });

  test("writes sync.json atomically at mode 0600 and reads the same settings back", () => {
    const home = tempHome();
    writeSyncConfig(home, { machineLabel: "laptop-1" });
    expect(JSON.parse(readFileSync(syncConfigPath(home), "utf8"))).toEqual({ machineLabel: "laptop-1" });
    expect(statSync(syncConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "ledger")).mode & 0o777).toBe(0o700);
    expect(readSyncConfig(home)).toEqual({ machineLabel: "laptop-1" });
  });

  test("ignores removed legacy mode and auto keys when reading an older sync.json", () => {
    const home = tempHome();
    writeSyncConfig(home, {});
    writeFileSync(syncConfigPath(home), JSON.stringify({ mode: "all", auto: true, machineLabel: "laptop-1" }));
    expect(readSyncConfig(home)).toEqual({ machineLabel: "laptop-1" });
    writeSyncConfig(home, readSyncConfig(home));
    expect(JSON.parse(readFileSync(syncConfigPath(home), "utf8"))).toEqual({ machineLabel: "laptop-1" });
  });

  test("a corrupt or invalid file is an error, never defaults", () => {
    const home = tempHome();
    writeSyncConfig(home, {});
    writeFileSync(syncConfigPath(home), "{not json");
    expect(() => readSyncConfig(home)).toThrow(UsageError);
    for (const bad of [{ machineLabel: "bad label" }, { machineLabel: 123 }, [], null, "text"]) {
      writeFileSync(syncConfigPath(home), JSON.stringify(bad));
      expect(() => readSyncConfig(home)).toThrow(UsageError);
    }
  });

  test("machine labels are 1 to 64 safe characters", () => {
    expect(validateMachineLabel("laptop-1")).toBe("laptop-1");
    expect(() => validateMachineLabel("")).toThrow(UsageError);
    expect(() => validateMachineLabel("has space")).toThrow(UsageError);
    expect(() => validateMachineLabel("a".repeat(65))).toThrow(UsageError);
  });
});
