import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// A signal sent only to Wachiman must not leave Claude writing after cleanup. Share one
// handler per signal across parallel calls. Let existing handlers (local Ctrl-C) keep control.
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const active = new Set<(signal: NodeJS.Signals) => void>();
function interrupt(signal: NodeJS.Signals) {
  for (const stop of active) stop(signal);
}

/** Only the adapter's UUID may select a transcript. Never use a path or ID from model output. */
export function claudeSession(workDir: string, env: NodeJS.ProcessEnv) {
  const cwd = realpathSync(workDir);
  // Claude shortens long project names with a hash. Stay ephemeral when we cannot predict the path.
  if (cwd.length > 200) return undefined;
  const id = randomUUID();
  const configKey =
    process.platform === "win32" ? Object.keys(env).find((key) => key.toUpperCase() === "CLAUDE_CONFIG_DIR") : "CLAUDE_CONFIG_DIR";
  const config = resolve(cwd, (configKey && env[configKey]) || join(homedir(), ".claude"));
  const project = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const pids: number[] = [];
  let cancel: (() => void) | undefined;
  let interrupted: NodeJS.Signals | undefined;
  const stop = (signal: NodeJS.Signals) => {
    interrupted = signal;
    cancel?.();
  };
  if (!active.size) for (const signal of signals) process.on(signal, interrupt);
  active.add(stop);

  function cleanup() {
    const transcript = join(project, id + ".jsonl");
    const wroteTranscript = existsSync(transcript);
    rmSync(transcript, { force: true });
    rmSync(join(project, id), { recursive: true, force: true });
    rmSync(join(config, "session-env", id), { recursive: true, force: true });
    if (wroteTranscript) {
      try {
        rmdirSync(project);
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    // A hard-killed CLI can leave its live-session marker. A PID alone is reusable.
    for (const pid of pids) {
      const marker = join(config, "sessions", pid + ".json");
      let record;
      try {
        record = JSON.parse(readFileSync(marker, "utf8"));
      } catch {
        continue;
      }
      if (record?.sessionId === id && record.pid === pid) rmSync(marker, { force: true });
    }
  }

  return {
    id,
    onSpawn(pid: number, kill: () => void) {
      pids.push(pid);
      cancel = kill;
    },
    get interrupted() {
      return interrupted;
    },
    dispose() {
      try {
        cleanup();
      } finally {
        active.delete(stop);
        if (!active.size) {
          for (const signal of signals) process.off(signal, interrupt);
          if (interrupted && !process.listenerCount(interrupted)) process.kill(process.pid, interrupted);
        }
      }
    },
  };
}
