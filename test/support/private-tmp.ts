import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs `fn` with TMPDIR pointing at a directory of its own. When to use it: docs/features/development-toolchain.md, Gotchas. */
export function withPrivateTmp(fn: () => void): void {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "wachiman-tmp-test-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}
