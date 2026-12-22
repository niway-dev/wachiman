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
  test("a missing file reads as the off-by-default per-project config", () => {
    const home = tempHome();
    expect(readSyncConfig(home)).toEqual(DEFAULT_SYNC_CONFIG);
    expect(DEFAULT_SYNC_CONFIG).toEqual({ mode: "per-project", auto: false });
  });

  test("writes sync.json atomically at mode 0600 and reads the same settings back", () => {
    const home = tempHome();
    writeSyncConfig(home, { mode: "all", auto: true, machineLabel: "laptop-1" });
    expect(JSON.parse(readFileSync(syncConfigPath(home), "utf8"))).toEqual({
      mode: "all",
      auto: true,
      machineLabel: "laptop-1",
    });
    expect(statSync(syncConfigPath(home)).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "ledger")).mode & 0o777).toBe(0o700);
    expect(readSyncConfig(home)).toEqual({ mode: "all", auto: true, machineLabel: "laptop-1" });
  });

  test("a corrupt or invalid file is an error, never defaults", () => {
    const home = tempHome();
    writeSyncConfig(home, { mode: "all", auto: false });
    writeFileSync(syncConfigPath(home), "{not json");
    expect(() => readSyncConfig(home)).toThrow(UsageError);
    for (const bad of [{ mode: "some" }, { mode: "all", auto: "yes" }, { mode: "all", auto: false, machineLabel: "bad label" }, []]) {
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
