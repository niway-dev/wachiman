import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pythonImports, resolveLocalDeps, rustImports, swiftImports } from "./deps/resolve-local";
import type { ReviewFile } from "./engine";
import { buildSecondLookDependencyCheck, detectDependencyChanges } from "./second-look-deps";

const dirs: string[] = [];

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sl-deps-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const file = (filename: string, patch: string, additions = 2, deletions = 0): ReviewFile => ({
  filename,
  additions,
  deletions,
  patch,
});

test("detectDependencyChanges catches manifest bumps and newly added external imports across ecosystems", () => {
  const report = detectDependencyChanges([
    file("package.json", '@@ -4,1 +4,1 @@\n-  "zod": "^3.22.0",\n+  "zod": "^4.0.0",'),
    file("pyproject.toml", '@@ -10,0 +10,1 @@\n+  "pyatmo==9.2.1",'),
    file("src/client.py", "@@ -1,0 +1,2 @@\n+import httpx\n+from .local import helper"),
    file("src/worker.rs", "@@ -1,0 +1,2 @@\n+use tokio::time::sleep;\n+use std::collections::HashMap;"),
    file("Sources/App.swift", "@@ -1,0 +1,2 @@\n+import Foundation\n+import Alamofire"),
  ]);

  expect(report.hasDependencyChange).toBe(true);
  expect(report.packages).toContain("zod");
  expect(report.packages).toContain("pyatmo");
  expect(report.packages).toContain("httpx");
  expect(report.packages).toContain("tokio");
  expect(report.packages).toContain("Alamofire");
  // Relative imports and stdlib must not count.
  expect(report.packages).not.toContain("local");
  expect(report.packages).not.toContain("std");
  expect(report.packages).not.toContain("Foundation");
});

test("detectDependencyChanges ignores internal refactors and test-only imports", () => {
  const report = detectDependencyChanges([
    file("src/math.ts", '@@ -1,1 +1,2 @@\n+import { add } from "./add";\n+import { readFileSync } from "node:fs";'),
    file("src/math.test.ts", '@@ -1,0 +1,1 @@\n+import fakeLib from "fake-test-lib";'),
  ]);
  expect(report.hasDependencyChange).toBe(false);
  expect(report.packages).toEqual([]);
});

test("resolveLocalDeps resolves Python .venv, Rust Cargo registry, and Swift .build/checkouts read-only", () => {
  const head = makeTree({
    "app/sensor.py": "import os\nimport pyatmo\nfrom .internal import x\n",
    "Cargo.lock": '[[package]]\nname = "opendal"\nversion = "0.51.0"\n\n[[package]]\nname = "../escape"\nversion = "1.0.0"\n',
    "src/io.rs": "use std::io;\nuse opendal::Operator;\n",
    "Sources/View.swift": "import SwiftUI\nimport Kingfisher\n",
  });
  const local = makeTree({
    ".venv/lib/python3.12/site-packages/pyatmo/__init__.py": "def fetch(): return False\n",
    ".venv/lib/python3.12/site-packages/pyatmo-9.2.1.dist-info/METADATA": "Name: pyatmo\nVersion: 9.2.1\n",
    ".build/checkouts/Kingfisher/Sources/Kingfisher.swift": "public struct KF {}\n",
  });
  const cargoHome = makeTree({
    "registry/src/index.crates.io-6f17d22bba15001f/opendal-0.51.0/src/lib.rs": "pub struct Operator;\n",
  });

  const resolved = resolveLocalDeps({
    localRepoDir: local,
    headDir: head,
    files: ["app/sensor.py", "src/io.rs", "Sources/View.swift"],
    goModCache: "/nonexistent",
    cargoHome,
  });

  const names = resolved.entries.map((e) => `${e.name}@${e.version ?? ""}`);
  expect(names).toContain("pyatmo@9.2.1");
  expect(names).toContain("opendal@0.51.0");
  expect(names).toContain("Kingfisher@");
  expect(resolved.dirs).toContain(realpathSync(join(local, ".venv/lib/python3.12/site-packages/pyatmo")));
  expect(resolved.dirs).toContain(realpathSync(join(cargoHome, "registry/src/index.crates.io-6f17d22bba15001f/opendal-0.51.0")));
  expect(resolved.dirs).toContain(realpathSync(join(local, ".build/checkouts/Kingfisher")));
  // Path traversal crate name in Cargo.lock is refused.
  expect(resolved.entries.some((e) => e.name.includes(".."))).toBe(false);
});

test("language import extractors exclude stdlib and system frameworks", () => {
  expect(pythonImports("import json, httpx\nfrom urllib.parse import urlparse\nfrom pyatmo.auth import Client\n")).toEqual([
    "httpx",
    "pyatmo",
  ]);
  expect(rustImports("use std::sync::Arc;\nuse crate::local;\nuse serde_json::Value;\n")).toEqual(["serde_json"]);
  expect(swiftImports("import Foundation\nimport SwiftUI\n@preconcurrency import NIO\n")).toEqual(["NIO"]);
});

test("buildSecondLookDependencyCheck includes local dirs when resolved and states live-service boundary when absent", () => {
  const report = detectDependencyChanges([file("pyproject.toml", '@@ -1,0 +1,1 @@\n+  "pyatmo==9.2.1",')]);
  const withDirs = buildSecondLookDependencyCheck(report, {
    dirs: ["/tmp/pyatmo"],
    entries: [{ name: "pyatmo", version: "9.2.1", dir: "/tmp/pyatmo" }],
    note: "Read-only source of external packages imported by this diff is available at:\n- pyatmo@9.2.1 -> /tmp/pyatmo",
  });
  expect(withDirs).toContain("/tmp/pyatmo");
  expect(withDirs).toContain("Verify external dependency contracts");

  const withoutDirs = buildSecondLookDependencyCheck(report, undefined);
  expect(withoutDirs).toContain("No local installed package source directory was found");
  expect(withoutDirs).toContain("live-service behaviour");

  const none = detectDependencyChanges([file("src/a.ts", "@@ -1,1 +1,1 @@\n-const x = 1;\n+const x = 2;")]);
  expect(buildSecondLookDependencyCheck(none)).toBe("");
});
