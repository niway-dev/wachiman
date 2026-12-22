import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "install-opencode.sh");
const temps: string[] = [];
const mkdtemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function writes(name: string, content: string, mode = 0o755) {
  writeFileSync(name, content);
  chmodSync(name, mode);
}

function fixtureTarball(version = "2.6.6") {
  const root = mkdtemp("opencode-install-fixture-");
  const pkg = join(root, "package");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writes(join(pkg, "bin", "opencode"), "#!/bin/sh\necho fake-opencode\n");
  writeFileSync(join(pkg, "README.md"), "not installed\n");
  const tar = join(root, `cli-${version}.tgz`);
  const built = Bun.spawnSync(["tar", "-czf", tar, "-C", root, "package"]);
  expect(built.exitCode).toBe(0);
  return tar;
}

function integrityOf(file: string) {
  return `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
}

function sha256Of(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function hasAvx2OnThisLinux() {
  if (!existsSync("/proc/cpuinfo")) return false;
  return /(^|\s)avx2(\s|$)/m.test(readFileSync("/proc/cpuinfo", "utf8"));
}

function hostIsMusl() {
  if (process.platform !== "linux") return false;
  if (existsSync("/etc/alpine-release")) return true;
  try {
    const ldd = Bun.spawnSync(["ldd", "--version"]);
    return /musl/i.test(`${ldd.stdout.toString()}${ldd.stderr.toString()}`);
  } catch {
    return false;
  }
}

const TOOLS_AVAILABLE = ["tar", "jq", "openssl", "install", process.platform === "darwin" ? "shasum" : "sha256sum"].every(
  (tool) => Bun.which(tool) !== null,
);
const testWithTools = test.skipIf(!TOOLS_AVAILABLE);

function stubCurl(opts: { metaUrl: string; tarballUrl: string; metaFixture?: string; tarballFixture: string; log: string }) {
  const dir = mkdtemp("opencode-install-curl-");
  writes(
    join(dir, "curl"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${opts.log}"
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
  last="$a"
done
case "$last" in
  "${opts.metaUrl}") [ -n "${opts.metaFixture ?? ""}" ] && cp "${opts.metaFixture}" "$out" && exit 0; exit 98;;
  "${opts.tarballUrl}") cp "${opts.tarballFixture}" "$out" && exit 0;;
  *) echo "unexpected curl URL: $last" >&2; exit 99;;
esac`,
  );
  return dir;
}

function runInstaller(opts: {
  os?: "Linux" | "Darwin";
  arch?: "x86_64" | "arm64";
  musl?: boolean;
  avx2?: boolean;
  version?: string;
  sha256?: string;
  meta?: object | string;
  tarball?: string;
  extraScripts?: Record<string, string>;
}) {
  const version = opts.version ?? "2.6.6";
  const tarball = opts.tarball ?? fixtureTarball(version);
  const installDir = join(mkdtemp("opencode-install-out-"), "bin");
  const log = join(mkdtemp("opencode-install-log-"), "curl");
  const integrity = typeof opts.meta === "string" ? opts.meta : (opts.meta ?? null) ? JSON.stringify(opts.meta) : undefined;
  const base = (opts.os ?? "Linux") === "Darwin" ? "darwin" : "linux";
  const arch = (opts.arch ?? "x86_64") === "arm64" ? "arm64" : "x64";
  const baseline = arch === "x64" && (base === "darwin" ? !(opts.avx2 ?? true) : !hasAvx2OnThisLinux());
  const musl = base === "linux" && (opts.musl ?? hostIsMusl());
  const target = `${base}-${arch}${baseline ? "-baseline" : ""}${musl ? "-musl" : ""}`;
  const metaUrl = `https://registry.npmjs.org/@opencode/cli-${target}/${version}`;
  const tarballUrl = `https://registry.npmjs.org/@opencode/cli-${target}/-/cli-${target}-${version}.tgz`;
  const metaFixture = integrity !== undefined ? join(mkdtemp("opencode-install-meta-"), "meta.json") : undefined;
  if (metaFixture && integrity !== undefined) writeFileSync(metaFixture, integrity);
  const bin = mkdtemp("opencode-install-bin-");
  writes(
    join(bin, "uname"),
    `#!/bin/sh\nif [ "$1" = "-s" ]; then echo "${opts.os ?? "Linux"}"; else echo "${opts.arch ?? "x86_64"}"; fi\n`,
  );
  if (opts.os === "Darwin") {
    writes(join(bin, "sysctl"), `#!/bin/sh\necho "${(opts.avx2 ?? true) ? "1" : "0"}"\n`);
  }
  writes(
    join(bin, "ldd"),
    musl ? '#!/bin/sh\necho "musl libc (x86_64)" >&2\nexit 1\n' : '#!/bin/sh\necho "ldd (GNU libc) 2.44" >&2\nexit 0\n',
  );
  for (const [name, body] of Object.entries(opts.extraScripts ?? {})) writes(join(bin, name), body);
  const curlDir = stubCurl({ metaUrl, tarballUrl, metaFixture, tarballFixture: tarball, log });
  const run = Bun.spawnSync(["bash", SCRIPT], {
    env: {
      PATH: `${bin}:${curlDir}:${process.env.PATH ?? ""}`,
      HOME: mkdtemp("opencode-install-home-"),
      OPENCODE_VERSION: version,
      OPENCODE_SHA256: opts.sha256 ?? "",
      OPENCODE_INSTALL_DIR: installDir,
    },
  });
  return {
    exitCode: run.exitCode,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
    log: existsSync(log) ? readFileSync(log, "utf8") : "",
    metaUrl,
    tarballUrl,
    installDir,
    target,
  };
}

describe("src/install-opencode.sh", () => {
  testWithTools("verifies npm dist.integrity, extracts only package/bin/opencode and installs it 0755", () => {
    const tarball = fixtureTarball();
    const result = runInstaller({ meta: { dist: { integrity: integrityOf(tarball) } }, tarball });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Installed OpenCode 2.6.6");
    expect(result.log).toContain(result.metaUrl);
    expect(result.log).toContain(result.tarballUrl);
    const installed = join(result.installDir, "opencode");
    expect(readFileSync(installed, "utf8")).toBe("#!/bin/sh\necho fake-opencode\n");
    expect(statSync(installed).mode & 0o777).toBe(0o755);
    expect(existsSync(join(result.installDir, "README.md"))).toBe(false);
  });

  testWithTools("accepts the optional OPENCODE_SHA256 for the tarball and skips npm metadata", () => {
    const tarball = fixtureTarball();
    const result = runInstaller({ sha256: sha256Of(tarball), tarball });
    expect(result.exitCode).toBe(0);
    expect(result.log).not.toContain(result.metaUrl);
    expect(result.log).toContain(result.tarballUrl);
    expect(existsSync(join(result.installDir, "opencode"))).toBe(true);
  });

  testWithTools("fails closed on a bad version, bad hash, SHA-256 mismatch, missing or mismatched dist.integrity", () => {
    const tarball = fixtureTarball();
    const goodMeta = { dist: { integrity: integrityOf(tarball) } };

    const badVersion = runInstaller({ version: "latest", meta: goodMeta, tarball });
    expect(badVersion.exitCode).toBe(1);
    expect(badVersion.stderr).toContain("OPENCODE_VERSION must be an exact version");
    expect(badVersion.log).toBe("");

    const badSha = runInstaller({ sha256: "abc", meta: goodMeta, tarball });
    expect(badSha.exitCode).toBe(1);
    expect(badSha.stderr).toContain("OPENCODE_SHA256 must be 64 hex characters");
    expect(badSha.log).toBe("");

    const mismatchSha = runInstaller({ sha256: "0".repeat(64), tarball });
    expect(mismatchSha.exitCode).toBe(1);
    expect(mismatchSha.stderr).toContain("SHA-256 mismatch");
    expect(existsSync(join(mismatchSha.installDir, "opencode"))).toBe(false);

    const missingIntegrity = runInstaller({ meta: { dist: {} }, tarball });
    expect(missingIntegrity.exitCode).toBe(1);
    expect(missingIntegrity.stderr).toContain("No dist.integrity");
    expect(existsSync(join(missingIntegrity.installDir, "opencode"))).toBe(false);

    const mismatchIntegrity = runInstaller({ meta: { dist: { integrity: "sha512-" + "A".repeat(86) + "==" } }, tarball });
    expect(mismatchIntegrity.exitCode).toBe(1);
    expect(mismatchIntegrity.stderr).toContain("integrity mismatch");
    expect(existsSync(join(mismatchIntegrity.installDir, "opencode"))).toBe(false);
  });

  testWithTools("detects darwin baseline, linux musl and arm64 targets in the registry URL", () => {
    const tarball = fixtureTarball();
    const meta = { dist: { integrity: integrityOf(tarball) } };
    const darwinBaseline = runInstaller({ os: "Darwin", arch: "x86_64", avx2: false, meta, tarball });
    expect(darwinBaseline.exitCode).toBe(0);
    expect(darwinBaseline.metaUrl).toContain("@opencode/cli-darwin-x64-baseline/2.6.6");
    expect(darwinBaseline.log).toContain("cli-darwin-x64-baseline-2.6.6.tgz");

    const darwinArm = runInstaller({ os: "Darwin", arch: "arm64", avx2: true, meta, tarball });
    expect(darwinArm.exitCode).toBe(0);
    expect(darwinArm.metaUrl).toContain("@opencode/cli-darwin-arm64/2.6.6");

    const linuxMusl = runInstaller({ os: "Linux", arch: "x86_64", musl: true, meta, tarball });
    expect(linuxMusl.exitCode).toBe(0);
    expect(linuxMusl.metaUrl).toContain(`@opencode/cli-${linuxMusl.target}/2.6.6`);
    expect(linuxMusl.log).toContain(`cli-${linuxMusl.target}-2.6.6.tgz`);
  });

  testWithTools("refuses a tarball whose package/bin/opencode entry is a symlink", () => {
    const root = mkdtemp("opencode-install-symlink-");
    const pkg = join(root, "package");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    symlinkSync("/etc/passwd", join(pkg, "bin", "opencode"));
    const tar = join(root, "open.tgz");
    expect(Bun.spawnSync(["tar", "-czf", tar, "-C", root, "package"]).exitCode).toBe(0);
    const result = runInstaller({ meta: { dist: { integrity: integrityOf(tar) } }, tarball: tar });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("package/bin/opencode");
    expect(existsSync(join(result.installDir, "opencode"))).toBe(false);
  });
});
