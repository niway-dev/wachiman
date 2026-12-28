/**
 * The release gate, read from the workflow file: nothing here runs a release. These pin the
 * properties the design's Distribution rows ask for, so an edit that drops one fails a test
 * instead of a release.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const path = join(import.meta.dir, "..", ".github", "workflows", "release-please.yml");
const text = readFileSync(path, "utf8");
const workflow = Bun.YAML.parse(text) as { permissions: Record<string, string>; jobs: Record<string, any> };
const { publish, verify, "verify-tests": verifyTests } = workflow.jobs;
const stepText = (job: any) => JSON.stringify(job.steps);

describe("release-please.yml", () => {
  test("publishes with npm trusted publishing: id-token on the publish job only, and no npm token anywhere", () => {
    expect(publish.permissions["id-token"]).toBe("write");
    expect(workflow.permissions["id-token"]).toBeUndefined();
    expect(verify.permissions["id-token"]).toBeUndefined();
    expect(verifyTests.permissions["id-token"]).toBeUndefined();
    expect(workflow.jobs["release-please"].permissions?.["id-token"]).toBeUndefined();
    const code = text.split("\n").filter((line) => !line.trim().startsWith("#"));
    expect(code.filter((line) => /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|secrets\.[A-Z_]*NPM/.test(line))).toEqual([]);
  });

  test("publish waits for verify, which waits for the release and every test shard, and all run only when a release was created", () => {
    expect(publish.needs).toEqual(expect.arrayContaining(["release-please", "verify"]));
    expect(verify.needs).toEqual(expect.arrayContaining(["release-please", "verify-tests"]));
    expect(verifyTests.needs).toBe("release-please");
    for (const job of [publish, verify, verifyTests]) expect(String(job.if)).toContain("release_created == 'true'");
  });

  test("verify-tests runs the tagged commit's tests in four shards, each checking the split and its file count", () => {
    expect(verifyTests.strategy.matrix.shard).toEqual([1, 2, 3, 4]);
    expect(verifyTests.strategy["fail-fast"]).toBe(false);
    const steps = stepText(verifyTests);
    expect(steps).toContain("needs.release-please.outputs.sha");
    expect(steps).toContain("scripts/test-shard.ts --check");
    expect(steps).toContain('bun test \\"${files[@]}\\"');
    expect(steps).toContain("across ${#files[@]} files");
  });

  test("verify checks out the tagged commit and runs both tarball checks before uploading the artifact", () => {
    const steps = stepText(verify);
    expect(steps).toContain("needs.release-please.outputs.sha");
    expect(steps).not.toContain("bun test");
    expect(steps).toContain("verify-package.sh --tarball");
    expect(steps).toContain("--without-bun");
    expect(steps.indexOf("npm pack")).toBeLessThan(steps.indexOf("verify-package.sh"));
    expect(steps.indexOf("verify-package.sh")).toBeLessThan(steps.indexOf("upload-artifact"));
  });

  test("the tarball's hash is taken when it is packed and checked before the upload and before the publish", () => {
    const at = (job: { steps: { uses?: string; run?: string }[] }, what: string) => {
      const i = job.steps.findIndex((s) => `${s.uses ?? ""}\n${s.run ?? ""}`.includes(what));
      expect(i, what).toBeGreaterThan(-1);
      return i;
    };
    const CHECK = 'echo "$EXPECTED_SHA256  $tarball" | sha256sum --check --strict';

    // In the step that packs, so nothing that runs the package can come between the two.
    const pack = verify.steps[at(verify, "npm pack")];
    expect(pack.id).toBe("pack");
    expect(pack.run.indexOf("npm pack")).toBeLessThan(pack.run.indexOf("sha256sum dist/wachiman-*.tgz"));
    expect(pack.run).toContain('echo "sha256=$sha256" >> "$GITHUB_OUTPUT"');
    expect(pack.run).not.toContain("verify-package.sh");

    expect(at(verify, "npm pack")).toBeLessThan(at(verify, "verify-package.sh"));
    expect(at(verify, "verify-package.sh")).toBeLessThan(at(verify, CHECK));
    expect(at(verify, CHECK)).toBe(at(verify, "actions/upload-artifact") - 1);
    expect(verify.steps[at(verify, CHECK)].env.EXPECTED_SHA256).toBe("${{ steps.pack.outputs.sha256 }}");

    expect(verify.outputs.tarball_sha256).toBe("${{ steps.pack.outputs.sha256 }}");
    expect(at(publish, "actions/download-artifact")).toBeLessThan(at(publish, CHECK));
    expect(at(publish, CHECK)).toBeLessThan(at(publish, "npm publish"));
    expect(publish.steps[at(publish, CHECK)].env.EXPECTED_SHA256).toBe("${{ needs.verify.outputs.tarball_sha256 }}");
    for (const job of [verify, publish]) {
      const check = job.steps[at(job, CHECK)];
      expect(check.if).toBeUndefined();
      expect(check["continue-on-error"]).toBeUndefined();
    }
  });

  test("publish uploads the verified tarball with provenance and requires npm 11.5.1 or later", () => {
    const steps = stepText(publish);
    expect(steps).toContain("download-artifact");
    // The leading ./ keeps npm from reading dist/x.tgz as a GitHub user/repo (broke the v1.11.0 publish).
    expect(steps).toContain('npm publish \\"./$tarball\\" --provenance');
    expect(steps).toContain("11.5.1");
    expect(steps).not.toContain("npm pack");
  });

  test("the release job exports what the later jobs need", () => {
    expect(Object.keys(workflow.jobs["release-please"].outputs)).toEqual(
      expect.arrayContaining(["release_created", "version", "sha", "tag_name", "major"]),
    );
  });

  test("only promote-alias moves a tag: the release job and every other job leave the floating tag alone", () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name === "promote-alias") continue;
      expect(stepText(job), name).not.toMatch(/git (tag|push)|MAJOR_TAG|TAG_TOKEN/);
    }
  });

  test("promote-alias moves the floating tag only for a stable release that was tested, verified and published", () => {
    const promote = workflow.jobs["promote-alias"];
    expect(promote.needs).toEqual(expect.arrayContaining(["release-please", "verify-tests", "verify", "publish"]));
    expect(promote.if).toContain("needs.release-please.outputs.release_created == 'true'");
    expect(promote.if).toContain("!contains(needs.release-please.outputs.tag_name, '-')");
    // A status function would replace the default success() and run the job after a failed publish.
    expect(promote.if).not.toMatch(/always\(|failure\(|cancelled\(/);
    expect(promote.environment).toBe("production");
    expect(promote.permissions).toEqual({ contents: "write" });
    expect(promote["timeout-minutes"]).toBe(5);
    const steps = stepText(promote);
    expect(steps).not.toContain("actions/checkout");
    expect(steps).toContain('git push -f origin \\"refs/tags/${MAJOR_TAG}\\"');
    expect(promote.steps[0].env).toMatchObject({
      TAG_TOKEN: "${{ secrets.RELEASE_TAG_TOKEN || secrets.RELEASE_PLEASE_TOKEN }}",
      MAJOR_TAG: "v${{ needs.release-please.outputs.major }}",
      RELEASE_TAG: "${{ needs.release-please.outputs.tag_name }}",
      RELEASE_SHA: "${{ needs.release-please.outputs.sha }}",
    });
  });
});
