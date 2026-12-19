import { describe, expect, test } from "bun:test";
import { QUESTION } from "./per-item-work";

const applies = (lines: string[], filename = "src/sync/export.ts") => QUESTION.applies(lines, filename);

describe("per-item-work question", () => {
  test("has the contract fields and stays within 120 words", () => {
    expect(QUESTION.id).toBe("per-item-work");
    expect(QUESTION.title.length).toBeGreaterThan(0);
    expect(QUESTION.title).not.toContain("\n");
    expect(QUESTION.text.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(120);
    expect(QUESTION.text).not.toMatch(/^#/m);
  });

  describe("fires on", () => {
    test("a query or a request inside a loop", () => {
      expect(
        applies([
          "export async function exportAll(ids: string[], db: Db) {",
          "  for (const id of ids) {",
          "    const row = await db.query(`select * from items where id = ${id}`);",
          "    out.push(row);",
          "  }",
          "}",
        ]),
      ).toBe(true);
      expect(applies(["  for (const url of urls) {", "    const res = await fetch(url);", "  }"])).toBe(true);
      expect(applies(["  items.forEach((item) => {", "    const body = readFileSync(item.path, 'utf8');", "  });"])).toBe(true);
    });

    test("a per-item async callback, alone or with the call on the header line", () => {
      expect(applies(["  const rows = await Promise.all(ids.map(async (id) => load(id)));"])).toBe(true);
      expect(applies(["  const rows = ids.map((id) => fetch(`/items/${id}`));"])).toBe(true);
    });

    test("Python and Go loops that call the database or a process", () => {
      expect(
        applies(["for user in users:", "    cur.execute('select * from orders where user_id = %s', (user.id,))"], "app/report.py"),
      ).toBe(true);
      expect(applies(["for _, f := range files {", '\tout, err := exec.Command("git", f).Output()'], "internal/scan.go")).toBe(true);
      expect(applies(["for f in files:", "    subprocess.run(['git', 'log', f])"], "app/scan.py")).toBe(true);
    });

    test("diagnostics built on every call", () => {
      expect(applies(["  logger.debug(JSON.stringify(payload));"], "src/handler.ts")).toBe(true);
      expect(applies(["  log.debug(items.map((i) => i.id).join(','));"], "src/handler.ts")).toBe(true);
      expect(applies(["  const trace = JSON.stringify(state);", "  return run(state);"], "src/handler.ts")).toBe(true);
      expect(applies(["  console.trace(new Error().stack);"], "src/handler.ts")).toBe(true);
      expect(applies(["    logger.debug('state: %s', json.dumps(state))"], "app/handler.py")).toBe(true);
    });

    test("a SQL string in a loop, and a condition that is not a level check", () => {
      expect(applies(["  for (const id of ids) {", '    rows.push(db.raw("SELECT * FROM items WHERE id = ?", id));', "  }"])).toBe(true);
      expect(applies(["  for (const id of ids) {", '    const q = "DELETE FROM items WHERE id = ?";', "  }"])).toBe(true);
      expect(applies(["  for (const id of ids) {", '    const q = "UPDATE public.users SET seen = 1";', "  }"])).toBe(true);
      expect(applies(["  for (const id of ids) {", "    const q = `SELECT id, name", "      FROM items`;", "  }"])).toBe(true);
      expect(applies(["  if (items.length) logger.debug(JSON.stringify(items));"], "src/handler.ts")).toBe(true);
    });

    test("an opener whose closer is an unchanged line does not hide the code after it", () => {
      expect(applies(["/**", " * Export every item.", "  for (const id of ids) {", "    await fetch(id);", "  }"])).toBe(true);
    });

    test("a multi-line SELECT with quoted identifiers", () => {
      expect(applies(["  for (const id of ids) {", '    const q = `SELECT "id", "name"', "  }"])).toBe(true);
    });

    test("a debug call after an if with a brace, a semicolon or a string, not a guard", () => {
      const loop = (line: string) => applies([line], "src/handler.ts");
      expect(loop("  if ok { log.debug(JSON.stringify(x)) }")).toBe(true);
      expect(loop('  x("if debug on"); log.debug(JSON.stringify(s))')).toBe(true);
      expect(loop("  if (a) run(); else if b { log.debug(JSON.stringify(s)) }")).toBe(true);
    });
    test("an if inside a Python prefixed string does not count as a guard", () => {
      expect(applies(["  msg = f'x if debug'; log.debug(json.dumps(state))"], "app/views.py")).toBe(true);
    });
  });

  describe("does not fire on", () => {
    test("a test, a doc, a stylesheet or a CI file", () => {
      const lines = ["  for (const id of ids) {", "    await db.query('select 1');", "  }", "  logger.debug(JSON.stringify(x));"];
      expect(applies(lines, "src/sync/export.test.ts")).toBe(false);
      expect(applies(lines, "test/sync.ts")).toBe(false);
      expect(applies(lines, "tests/test_sync.py")).toBe(false);
      expect(applies(lines, "docs/sync.md")).toBe(false);
      expect(applies(lines, "web/list.css")).toBe(false);
      expect(applies(lines, ".github/workflows/ci.yml")).toBe(false);
    });

    test("ordinary UI text that starts with a SQL word", () => {
      expect(applies(["  const opts = countries.map((c) => <option>{t('Select a country')}</option>);"], "web/Form.tsx")).toBe(false);
      expect(
        applies(
          ["  items.map((i) => <button>{'Update profile'}</button>);", '  rows.map((r) => <li>{"Delete item"}</li>);'],
          "web/List.tsx",
        ),
      ).toBe(false);
    });

    test("a UI label in upper case that ends its line", () => {
      expect(applies(["  for (const o of opts) {", '    labels.push("SELECT ALL",', "  }"])).toBe(false);
    });

    test("a debug call under a guard that is not the first if of the line", () => {
      expect(applies(["  if (ready) { if (log.isDebugEnabled()) { log.debug(JSON.stringify(state)); } }"], "src/handler.ts")).toBe(false);
      expect(applies(["  if (!x) return; if (debug) {", "    log.debug(JSON.stringify(state));", "  }"], "src/handler.ts")).toBe(false);
    });

    test("a guard after an apostrophe, a lifetime or an escaped quote", () => {
      const guarded = (first: string) => applies([first, "    logger.debug(JSON.stringify(x));", "  }"], "src/handler.ts");
      expect(guarded('  const m = "it\'s"; if (isDebugEnabled()) {')).toBe(false);
      expect(guarded("  fn f<'a>(s: &'a str) { if debug {")).toBe(false);
      expect(guarded('  x = "a\\" b"; if (debug) {')).toBe(false);
      expect(guarded("  y = f'{x} ' if level else ''; if (debug) {")).toBe(false);
    });

    test("a debug call whose guard word follows a call", () => {
      expect(applies(["  if (getLevel() === LogLevel.DEBUG) logger.debug(JSON.stringify(state));"], "src/handler.ts")).toBe(false);
      expect(applies(["  if (a.b(x) && debug) logger.debug(JSON.stringify(state));"], "src/handler.ts")).toBe(false);
      expect(
        applies(["    if logging.getLogger().isEnabledFor(logging.DEBUG):", "        logger.debug(json.dumps(state))"], "app/handler.py"),
      ).toBe(false);
    });

    test("a debug call under a real level guard", () => {
      expect(applies(["  if (logger.isDebugEnabled()) logger.debug(JSON.stringify(state));"], "src/handler.ts")).toBe(false);
      expect(applies(["  if (config.debug) {", "    logger.debug(JSON.stringify(state));", "  }"], "src/handler.ts")).toBe(false);
      expect(applies(["    if logger.isEnabledFor(logging.DEBUG):", "        logger.debug(json.dumps(state))"], "app/handler.py")).toBe(
        false,
      );
    });

    test("small loops over memory", () => {
      expect(applies(["  for (const k of Object.keys(obj)) out[k] = obj[k];"])).toBe(false);
      expect(applies(["  const ids = items.map((i) => i.id);", "  const total = ids.reduce((a, b) => a + b, 0);"])).toBe(false);
      expect(applies(["  for (let i = 0; i < 3; i++) {", "    sum += i;", "  }"])).toBe(false);
      expect(applies(["  while ((m = re.exec(text))) {", "    found.push(m[1]);", "  }"])).toBe(false);
      expect(applies(["  for await (const chunk of stream) {", "    size += chunk.length;", "  }"])).toBe(false);
      expect(applies(["for user in users:", "    names.append(user.name)"], "app/report.py")).toBe(false);
    });

    test("an I/O call before or after the loop, or at the loop's own depth", () => {
      expect(applies(["  const rows = await db.query('select 1');", "  for (const r of rows) total += r.n;"])).toBe(false);
      expect(applies(["  for (const r of rows) total += r.n;", "  const out = await db.query('select 2');"])).toBe(false);
    });

    test("a comment that only mentions the pattern", () => {
      expect(applies(["  // for (const id of ids) { await db.query(...) }", "  // logger.debug(JSON.stringify(x))"])).toBe(false);
      expect(applies(["  # for user in users: cur.execute(...)"], "app/report.py")).toBe(false);
    });

    test("a request after the loop has ended, in a deeper block of its own", () => {
      expect(applies(["  for (const x of xs) {", "    out.push(x);", "  }", "  if (refresh) {", "    await fetch(url);", "  }"])).toBe(
        false,
      );
      expect(applies(["for x in xs:", "    out.append(x)", "if refresh:", "    requests.get(url)"], "app/sync.py")).toBe(false);
    });

    test("a spec, a block comment or a docstring", () => {
      expect(applies(["  logger.debug(JSON.stringify(payload));"], "spec/requests/sync_spec.rb")).toBe(false);
      expect(applies(["/*", "  logger.debug(JSON.stringify(payload));", "*/"], "src/handler.ts")).toBe(false);
      expect(applies(["  /**", "   * for (const id of ids) { await db.query(id); }", "   */"], "src/handler.ts")).toBe(false);
      expect(applies(['    """', "    for u in users: cur.execute(u)", '    """'], "app/report.py")).toBe(false);
    });

    test("a line over 500 characters", () => {
      const long = `  const rows = ids.map((id) => fetch(id)); ${"x".repeat(520)}`;
      expect(applies([long])).toBe(false);
      expect(applies([`  logger.debug(JSON.stringify(payload)); ${"x".repeat(520)}`])).toBe(false);
    });

    test("a log call that is cheap or guarded", () => {
      expect(applies(["  logger.debug('loaded');"], "src/handler.ts")).toBe(false);
      expect(applies(["  console.log(state);"], "src/handler.ts")).toBe(false);
      expect(applies(["  if (logger.isLevelEnabled('debug')) logger.debug(JSON.stringify(payload));"], "src/handler.ts")).toBe(false);
      expect(applies(["  if (debug) {", "    logger.debug(JSON.stringify(payload));", "  }"], "src/handler.ts")).toBe(false);
      expect(applies(["  if logger.isEnabledFor(logging.DEBUG):", "      logger.debug(json.dumps(state))"], "app/handler.py")).toBe(false);
    });

    test("a guard covers its own block only", () => {
      expect(
        applies(
          [
            "  if (debug) {",
            "    log.debug('start');",
            "    log.debug('again');",
            "    log.debug('more');",
            "    log.debug(JSON.stringify(payload));",
            "  }",
          ],
          "src/handler.ts",
        ),
      ).toBe(false);
      expect(applies(["  if (debug) {", "    log.debug('start');", "  }", "  log.debug(JSON.stringify(payload));"], "src/handler.ts")).toBe(
        true,
      );
      expect(
        applies(
          ["  if (debug) {", "    log.debug('start');", "  } else {", "    log.debug(JSON.stringify(payload));", "  }"],
          "src/handler.ts",
        ),
      ).toBe(true);
    });

    test("a loop whose I/O is more than 12 added lines away", () => {
      const filler = Array.from({ length: 13 }, (_, i) => `    const v${i} = ${i};`);
      expect(applies(["  for (const id of ids) {", ...filler, "    await db.query('select 1');", "  }"])).toBe(false);
    });
  });

  test("is linear: hostile long lines stay fast", () => {
    const line = `for (${"a, ".repeat(140)}of in) ${"fetch".repeat(10)}`;
    expect(line.length).toBeLessThan(500); // a longer line is blanked before any pattern runs
    const started = performance.now();
    for (let i = 0; i < 200; i++) applies(Array.from({ length: 50 }, () => line));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
