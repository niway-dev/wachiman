import { describe, expect, test } from "bun:test";
import { QUESTION } from "./log-error-return-success";

describe("log-error-return-success", () => {
  test("metadata stays within the data-path question contract", () => {
    expect(QUESTION.id).toBe("log-error-return-success");
    expect(QUESTION.title.trim()).not.toBe("");
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.trim().split(/\s+/).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^#/m);
  });

  test("fires when a Lua error branch logs ERR and falls through to ret(true, ...)", () => {
    const lines = [
      "function crowdsec:init_workers()",
      "  local launched = 0",
      "  for _, bouncer in pairs(bouncers) do",
      "    local ok, _, err = bouncer.SetupStream()",
      "    if ok == true and err then",
      '      self.logger:log(ERR, "error while setting up poller : " .. tostring(err))',
      "    else",
      "      launched = launched + 1",
      "    end",
      "  end",
      '  return self:ret(true, launched .. " initialized")',
      "end",
    ];
    expect(QUESTION.applies(lines, "src/common/core/crowdsec/crowdsec.lua")).toBe(true);
  });

  test("does not fire when the Lua error branch accumulates errors and returns ret(false, ...)", () => {
    const lines = [
      "function crowdsec:init_workers()",
      "  local completed = 0",
      "  local failed = {}",
      "  for _, bouncer in pairs(bouncers) do",
      "    local ok, _, err = bouncer.SetupStream()",
      "    if ok == true and err then",
      '      self.logger:log(ERR, "error while setting up poller : " .. tostring(err))',
      "      insert(failed, tostring(err))",
      "    else",
      "      completed = completed + 1",
      "    end",
      "  end",
      "  if #failed > 0 then",
      '    return self:ret(false, "error: " .. concat(failed, "; "))',
      "  end",
      '  return self:ret(true, completed .. " completed")',
      "end",
    ];
    expect(QUESTION.applies(lines, "src/common/core/crowdsec/crowdsec.lua")).toBe(false);
  });

  test("fires on Python, Go, Rust, and TypeScript log-error-but-return-success patterns", () => {
    expect(
      QUESTION.applies(
        ["try:", "  connect()", "except Exception as exc:", '  logging.error("connect failed: %s", exc)', "  return True"],
        "src/worker.py",
      ),
    ).toBe(true);

    expect(
      QUESTION.applies(["if err != nil {", '  slog.Error("startup failed", "err", err)', "  return nil", "}"], "pkg/server/init.go"),
    ).toBe(true);

    expect(
      QUESTION.applies(
        ["if let Err(e) = start_poller() {", '  tracing::error!("poller failed: {e}");', "}", "return Ok(());"],
        "src/poller.rs",
      ),
    ).toBe(true);

    expect(
      QUESTION.applies(
        [
          "try {",
          "  await sync();",
          "} catch (err) {",
          '  logger.error("sync failed", err);',
          "}",
          "return res.status(200).json({ ok: true });",
        ],
        "src/api/sync.ts",
      ),
    ).toBe(true);
  });

  test("does not fire when the error branch propagates the failure or the function has no success return", () => {
    expect(
      QUESTION.applies(
        ["if err != nil {", '  slog.Error("startup failed", "err", err)', "  return err", "}", "return nil"],
        "pkg/server/init.go",
      ),
    ).toBe(false);

    expect(
      QUESTION.applies(
        ["try {", "  await sync();", "} catch (err) {", '  console.error("sync failed", err);', "  throw err;", "}", "return true;"],
        "src/api/sync.ts",
      ),
    ).toBe(false);

    expect(
      QUESTION.applies(
        ["function notify() {", "  try {", "    ping();", "  } catch (err) {", '    logger.error("ping failed", err);', "  }", "}"],
        "src/notify.ts",
      ),
    ).toBe(false);

    // An error logged in a void function followed by a separate function that returns true.
    expect(
      QUESTION.applies(
        ["function notify() {", '  logger.error("ping failed");', "}", "function isReady() {", "  return true;", "}"],
        "src/notify.ts",
      ),
    ).toBe(false);
  });

  test("ignores test files, non-code files, and comments", () => {
    const lines = ['logger.error("failed");', "return true;"];
    expect(QUESTION.applies(lines, "tests/unit/worker_test.py")).toBe(false);
    expect(QUESTION.applies(lines, "src/worker.test.ts")).toBe(false);
    expect(QUESTION.applies(lines, "docs/guide.md")).toBe(false);
    expect(QUESTION.applies(['// logger.error("failed");', "return true;"], "src/worker.ts")).toBe(false);
    expect(QUESTION.applies(['-- self.logger:log(ERR, "failed")', "return self:ret(true, 'ok')"], "src/worker.lua")).toBe(false);
  });
});
