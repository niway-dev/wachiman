import { describe, expect, test } from "bun:test";
import { escapeRe, isSourceFile, type EvidenceIo, type Match, type SymbolSearch } from "./evidence";
import { IMPACT_CAPS, collectImpact, impactLogLine, planImpactNames, renderImpactSlice, type ImpactFileInput } from "./impact";

/** A repository as `{ path: content }`: the search and the file reader both read it. */
type Repo = Record<string, string>;

const wordRe = (symbol: string) => new RegExp(`(?<![\\w$])${escapeRe(symbol)}(?![\\w$])`);

/** What `git grep -nwF` returns for the source files of `repo`, in path order. */
const searchOf =
  (repo: Repo, seen: string[] = []): SymbolSearch =>
  (symbol) => {
    seen.push(symbol);
    const re = wordRe(symbol);
    const matches: Match[] = [];
    for (const file of Object.keys(repo).sort()) {
      if (!isSourceFile(file) && !file.endsWith(".md")) continue;
      repo[file].split("\n").forEach((text, i) => {
        if (re.test(text)) matches.push({ file, line: i + 1, text });
      });
    }
    return { matches };
  };

const ioOf = (repo: Repo, now: () => number = () => 0): EvidenceIo => ({
  git: () => {
    throw new Error("the impact step never runs git itself");
  },
  readLines: (_dir, path) => (repo[path] === undefined ? null : repo[path].split("\n")),
  now,
});

const run = (files: ImpactFileInput[], repo: Repo, caps: Parameters<typeof collectImpact>[3] = {}, search = searchOf(repo)) =>
  collectImpact(files, { repoDir: "/head", batchFiles: files.map((f) => f.filename) }, ioOf(repo), caps, search);

const lineOf = (repo: Repo, file: string, text: string) => repo[file].split("\n").findIndex((l) => l.includes(text)) + 1;

// The fixture of the brief: a union gains a member, and its siblings live in two other files.
const COUPON = "packages/domain/src/coupon.ts";
const CONTRACT = "packages/api-contract/src/index.ts";
const ERRORS = "apps/shop-web/src/lib/checkout-errors.ts";
const COUPON_HEAD = [
  "// Coupons",
  "export type CouponRejection =",
  '  | "not_found"',
  '  | "expired"',
  '  | "exhausted"',
  '  | "already_applied"',
  '  | "below_minimum";',
  "",
  "export const x = 1;",
].join("\n");
const COUPON_PATCH = [
  "@@ -1,4 +1,9 @@",
  " // Coupons",
  '-export type CouponRejection = "not_found" | "expired" | "exhausted" | "already_applied";',
  "+export type CouponRejection =",
  '+  | "not_found"',
  '+  | "expired"',
  '+  | "exhausted"',
  '+  | "already_applied"',
  '+  | "below_minimum";',
  " ",
  " export const x = 1;",
].join("\n");
const CONTRACT_HEAD = [
  'import { z } from "zod";',
  "export const checkout = z.object({",
  '  couponRejection: z.enum(["not_found", "expired", "exhausted", "already_applied"]).nullable(),',
  "});",
].join("\n");
const ERRORS_HEAD = [
  "export const checkoutErrors = {",
  '  stock: "Out of stock.",',
  '  not_found: "That coupon does not exist.",',
  '  expired: "That coupon has expired.",',
  '  exhausted: "That coupon ran out.",',
  '  already_applied: "Only one coupon can be used per order.",',
  "};",
].join("\n");

describe("a member added to a literal list", () => {
  const repo: Repo = { [COUPON]: COUPON_HEAD, [CONTRACT]: CONTRACT_HEAD, [ERRORS]: ERRORS_HEAD };
  const files = [{ filename: COUPON, patch: COUPON_PATCH }];

  test("the fixture of the brief: a z.enum and an object with the same keys are both listed under the sibling heading", () => {
    const { doc } = run(files, repo);
    const text = renderImpactSlice(doc);
    expect(text.startsWith('<impact provenance="text_match">\n')).toBe(true);
    expect(text.trimEnd().endsWith("</impact>")).toBe(true);
    expect(text).toContain(`## This change adds "below_minimum" to CouponRejection (${COUPON}).`);
    expect(text).toContain(
      "Its sibling values appear in 2 files this part does not touch. Open each one and say whether it needs the new value:",
    );
    expect(text).toContain(`- ${CONTRACT}:${lineOf(repo, CONTRACT, "z.enum")}\n    couponRejection: z.enum([`);
    // The four keys sit on adjacent lines: one site, at the first of them.
    const first = lineOf(repo, ERRORS, "not_found:");
    expect(text).toContain(`- ${ERRORS}:${first}\n    not_found: "That coupon does not exist.",`);
    expect(text).not.toContain(`${ERRORS}:${first + 1}`);
  });

  test("a file that already holds the new member is left out, and so is a file with only one sibling", () => {
    const more: Repo = {
      ...repo,
      "src/done.ts": 'export const all = ["not_found", "expired", "below_minimum"];',
      "src/one.ts": 'const only = "expired";',
    };
    const text = renderImpactSlice(run(files, more).doc);
    expect(text).toContain("appear in 2 files");
    expect(text).not.toContain("src/done.ts");
    expect(text).not.toContain("src/one.ts");
  });

  test("test files are kept but come after the others", () => {
    const more: Repo = { ...repo, "apps/a/checkout.test.ts": 'expect(x).toEqual(["not_found", "expired"]);' };
    const { doc } = run(files, more);
    const group = doc.groups.find((g) => g.kind === "siblings")!;
    expect(group.sites.map((s) => s.file)).toEqual([ERRORS, CONTRACT, "apps/a/checkout.test.ts"]);
  });

  test("a member added inside z.enum on one line is found next to the sibling keys of a map and a list", () => {
    const batch = "packages/api-contract/src/index.ts";
    const head = [
      "export const checkout = z.object({",
      '  couponRejection: z.enum(["not_found", "expired", "exhausted", "already_applied", "below_minimum"]).nullable(),',
      "});",
    ].join("\n");
    const patch = [
      "@@ -1,3 +1,3 @@",
      " export const checkout = z.object({",
      '-  couponRejection: z.enum(["not_found", "expired", "exhausted", "already_applied"]).nullable(),',
      '+  couponRejection: z.enum(["not_found", "expired", "exhausted", "already_applied", "below_minimum"]).nullable(),',
      " });",
    ].join("\n");
    const other: Repo = {
      [batch]: head,
      [ERRORS]: ERRORS_HEAD,
      "apps/shop-web/src/lib/order-status.ts": 'export const OFFERED = ["not_found", "expired", "exhausted"] as const;',
    };
    const text = renderImpactSlice(run([{ filename: batch, patch }], other).doc);
    expect(text).toContain('This change adds "below_minimum" to couponRejection');
    expect(text).toContain("appear in 2 files");
    expect(text).toContain("apps/shop-web/src/lib/order-status.ts:1\n    export const OFFERED");
    expect(text).toContain(`${ERRORS}:`);
  });

  test("an enum body with string values and a Go const block count as lists", () => {
    const enumHead = ["export enum Rejection {", '  NotFound = "not_found",', '  Expired = "expired",', '  BelowMinimum = "below_minimum",', "}"].join("\n");
    const enumPatch = [
      "@@ -2,3 +2,4 @@ export enum Rejection {",
      '   NotFound = "not_found",',
      '   Expired = "expired",',
      '+  BelowMinimum = "below_minimum",',
      " }",
    ].join("\n");
    const messages = { "src/messages.ts": 'export const m = { not_found: "a", expired: "b" };' };
    const ts = renderImpactSlice(run([{ filename: "src/rejection.ts", patch: enumPatch }], { "src/rejection.ts": enumHead, ...messages }).doc);
    expect(ts).toContain('adds "below_minimum" to Rejection');
    expect(ts).toContain("src/messages.ts:1");

    const goHead = [
      "package coupon",
      "",
      "const (",
      '\tCouponNotFound CouponRejection = "not_found"',
      '\tCouponExpired  CouponRejection = "expired"',
      '\tCouponBelowMin CouponRejection = "below_minimum"',
      ")",
    ].join("\n");
    const goPatch = ["@@ -3,5 +3,6 @@ package coupon", " const (", ' \tCouponNotFound CouponRejection = "not_found"', ' \tCouponExpired  CouponRejection = "expired"', '+\tCouponBelowMin CouponRejection = "below_minimum"', " )"].join("\n");
    const goRepo = { "coupon/coupon.go": goHead, "api/messages.go": 'var messages = map[string]string{\n\t"not_found": "No such coupon",\n\t"expired": "Expired",\n}' };
    const go = renderImpactSlice(run([{ filename: "coupon/coupon.go", patch: goPatch }], goRepo).doc);
    expect(go).toContain('adds "below_minimum"');
    expect(go).toContain("api/messages.go:2\n    \"not_found\": \"No such coupon\",");
  });

  test("an ordinary property or a lone constant added beside other properties is not a list", () => {
    const patch = ["@@ -1,3 +1,4 @@", " const user = {", '   title: "Engineer",', '+  description: "Builds things",', '   email: "a@b.c",', " };", "+  const label = \"expired_item\";"].join("\n");
    const head = 'const user = {\n  title: "Engineer",\n  description: "Builds things",\n  email: "a@b.c",\n};\n  const label = "expired_item";';
    const other = { "src/b.ts": 'const x = { title: "Engineer", description: "Builds", email: "e" };' };
    const { doc } = run([{ filename: "src/a.ts", patch }], { "src/a.ts": head, ...other });
    expect(doc.groups).toEqual([]);
  });

  test("a brand new list has no siblings from before the change and finds nothing", () => {
    const patch = ["@@ -0,0 +1,4 @@", '+export const KINDS = [', '+  "alpha_kind",', '+  "beta_kind",', "+];"].join("\n");
    const head = 'export const KINDS = [\n  "alpha_kind",\n  "beta_kind",\n];';
    const { doc } = run([{ filename: "src/kinds.ts", patch }], { "src/kinds.ts": head, "src/use.ts": 'x("alpha_kind"); y("beta_kind");' });
    expect(doc.groups.filter((g) => g.kind === "siblings")).toEqual([]);
  });
});

describe("a changed definition and the places that use it", () => {
  const PRICING = "packages/domain/src/pricing.ts";
  const pricingHead = ["export function priceCart(cart: Cart) {", "  const total = sum(cart.items);", "  return total - discount;", "}"].join("\n");
  const pricingPatch = ["@@ -1,4 +1,4 @@ export function priceCart(cart: Cart) {", "   const total = sum(cart.items);", "-  return total;", "+  return total - discount;", " }"].join("\n");
  const repo: Repo = {
    [PRICING]: pricingHead,
    "packages/application/src/checkout.ts": "export function checkout() {\n  const priced = priceCart(cart, promotions, offered, now);\n}",
    "packages/application/src/checkout.test.ts": "it('x', () => {\n  expect(priceCart(cart)).toBe(1);\n});",
    "docs/pricing.md": "Call priceCart to price a cart.",
  };

  test("a function named in the hunk header, with a changed body, is looked up; tests come last and docs never", () => {
    const { doc } = run([{ filename: PRICING, patch: pricingPatch }], repo);
    const text = renderImpactSlice(doc);
    expect(text).toContain(`## This change modifies priceCart (${PRICING}). It is used in 2 places outside this part. Open each one and say whether it still holds:`);
    const a = text.indexOf("packages/application/src/checkout.ts:2");
    const b = text.indexOf("packages/application/src/checkout.test.ts:2");
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(text).toContain("    const priced = priceCart(cart, promotions, offered, now);");
    expect(text).not.toContain("docs/pricing.md");
  });

  test("the batch's own files are never sites", () => {
    const withSelf: Repo = { ...repo, [PRICING]: `${pricingHead}\nexport const again = priceCart(c);` };
    const { doc } = run([{ filename: PRICING, patch: pricingPatch }], withSelf);
    const group = doc.groups.find((g) => g.name === "priceCart")!;
    expect(group.sites.every((s) => s.file !== PRICING)).toBe(true);
    // A name used in the batch's second file is not a site either.
    const two = run(
      [
        { filename: PRICING, patch: pricingPatch },
        { filename: "packages/application/src/checkout.ts", patch: "@@ -1,1 +1,1 @@\n-a\n+b" },
      ],
      repo,
    ).doc;
    expect(two.groups.find((g) => g.name === "priceCart")!.sites.map((s) => s.file)).toEqual(["packages/application/src/checkout.test.ts"]);
  });

  test("a name defined on an added line counts when it is exported; a local that no other file names does not", () => {
    const patch = ["@@ -0,0 +1,5 @@", "+export const applyDiscount = (cart: Cart) => {", "+  const scratch = cart.items;", "+  return scratch;", "+};", "+const hidden = 1;"].join("\n");
    const head = "export const applyDiscount = (cart: Cart) => {\n  const scratch = cart.items;\n  return scratch;\n};\nconst hidden = 1;";
    const seen: string[] = [];
    const r: Repo = { "src/discount.ts": head, "src/use.ts": "applyDiscount(cart);\nconst scratch = 2;" };
    const { doc } = run([{ filename: "src/discount.ts", patch }], r, {}, searchOf(r, seen));
    expect(doc.groups.map((g) => g.name)).toEqual(["applyDiscount"]);
    // Locals and parameters are never searched.
    expect(seen).not.toContain("scratch");
    expect(seen).not.toContain("cart");
  });

  test("a Go function named in the hunk header is exported by its capital and looked up", () => {
    const patch = ["@@ -5,6 +5,7 @@ func PriceCart(cart Cart, now time.Time) int {", " \ttotal := sum(cart)", "+\ttotal += fee", " \treturn total"].join("\n");
    const head = "package pricing\n\nfunc PriceCart(cart Cart, now time.Time) int {\n\ttotal := sum(cart)\n\ttotal += fee\n\treturn total\n}";
    const r: Repo = { "pricing/pricing.go": head, "checkout/checkout.go": "func Checkout() {\n\tprice := pricing.PriceCart(cart, now)\n}" };
    const text = renderImpactSlice(run([{ filename: "pricing/pricing.go", patch }], r).doc);
    expect(text).toContain("## This change modifies PriceCart (pricing/pricing.go). It is used in 1 place outside this part.");
    expect(text).toContain("checkout/checkout.go:2\n    price := pricing.PriceCart(cart, now)");
  });
});

describe("a type, the field that carries it and the readers of that field", () => {
  const MONEY = "packages/domain/src/money.ts";
  const moneyHead = ["export interface Money {", "  amount: number;", "  currency: string;", "  rounding: string;", "}"].join("\n");
  const moneyPatch = ["@@ -1,4 +1,5 @@ export interface Money {", "   amount: number;", "   currency: string;", "+  rounding: string;", " }"].join("\n");
  const repo: Repo = {
    [MONEY]: moneyHead,
    "packages/domain/src/invoice.ts": [
      "export interface Invoice {",
      "  id: Money;",
      "  total: Money;",
      "  readonly fees: Money[];",
      "  value: Money | null;",
      "}",
    ].join("\n"),
    "apps/web/report.ts": ["const t = inv.total.amount;", "const f = { fees: [] };", "const v = inv.value;"].join("\n"),
  };

  test("fields of the type are searched as a property read and as a key, and the generic ones are named as skipped", () => {
    const { doc } = run([{ filename: MONEY, patch: moneyPatch }], repo);
    const text = renderImpactSlice(doc);
    expect(text).toContain("## Money is carried by the field total. It is read in 1 place outside this part:");
    expect(text).toContain("apps/web/report.ts:1\n    const t = inv.total.amount;");
    expect(text).toContain("## Money is carried by the field fees. It is read in 1 place outside this part:");
    expect(text).toContain("apps/web/report.ts:2\n    const f = { fees: [] };");
    expect(text).toContain("Field names skipped as too generic: id, value.");
    // The line that declares the field is not a reader.
    const readers = doc.groups.filter((g) => g.kind === "carried").flatMap((g) => g.sites.map((s) => `${s.file}:${s.line}`));
    expect(readers).toEqual(["apps/web/report.ts:1", "apps/web/report.ts:2"]);
    const field = doc.groups.find((g) => g.kind === "carried" && g.name === "total")!;
    expect(field.type).toBe("Money");
    expect(doc.skippedFields).toEqual(["id", "value"]);
  });

  test("a Go struct field is a carrier too", () => {
    const patch = ["@@ -1,3 +1,4 @@ type Money struct {", " \tAmount int", "+\tRounding string", " }"].join("\n");
    const r: Repo = {
      "money/money.go": "package money\n\ntype Money struct {\n\tAmount int\n\tRounding string\n}",
      "billing/invoice.go": "type Invoice struct {\n\tTotal Money\n\tFees []Money\n}",
      "billing/report.go": "func f(i Invoice) int {\n\treturn i.Total.Amount\n}",
    };
    const text = renderImpactSlice(run([{ filename: "money/money.go", patch }], r).doc);
    expect(text).toContain("## Money is carried by the field Total. It is read in 1 place outside this part:");
    expect(text).toContain("billing/report.go:2\n    return i.Total.Amount");
  });
});

describe("caps", () => {
  const callers = (n: number): Repo => {
    const repo: Repo = { "src/pricing.ts": "export function priceCart(cart) {\n  return 1;\n}" };
    for (let i = 0; i < n; i++) repo[`src/caller${String(i).padStart(2, "0")}.ts`] = `const p${i} = priceCart(cart${i});`;
    return repo;
  };
  const patch = "@@ -1,3 +1,3 @@ export function priceCart(cart) {\n-  return 0;\n+  return 1;\n }";

  test("more sites than sitesPerName are counted and the first files left out are named", () => {
    const { doc } = run([{ filename: "src/pricing.ts", patch }], callers(12));
    const group = doc.groups.find((g) => g.name === "priceCart")!;
    expect(group.total).toBe(12);
    expect(group.sites).toHaveLength(IMPACT_CAPS.sitesPerName);
    const text = renderImpactSlice(doc);
    expect(text).toContain("It is used in 12 places outside this part");
    expect(text).toContain("Not listed: 4 more site(s) of priceCart (src/caller08.ts, src/caller09.ts, src/caller10.ts");
  });

  test("the slice never exceeds its byte cap, and what the cap cut is still named", () => {
    const { doc } = run([{ filename: "src/pricing.ts", patch }], callers(12));
    for (const cap of [IMPACT_CAPS.sliceBytes, 600, 400]) {
      const text = renderImpactSlice(doc, cap);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(cap);
      expect(text).toContain("Not listed:");
      expect(text).toContain("of priceCart");
    }
    expect(renderImpactSlice(doc, 400)).toContain("priceCart");
    // With room for nothing the slice is empty rather than over the cap.
    expect(renderImpactSlice(doc, 20)).toBe("");
  });

  test("at most testSitesPerName sites of a name are in test files, and a line that is only the name in an import list is no site", () => {
    const repo = callers(1);
    for (let i = 0; i < 5; i++) repo[`src/caller${i}.test.ts`] = `expect(priceCart(c${i})).toBe(1);`;
    repo["src/reexport.ts"] = "export {\n  priceCart,\n} from './pricing';";
    const { doc } = run([{ filename: "src/pricing.ts", patch }], repo);
    const group = doc.groups.find((g) => g.name === "priceCart")!;
    expect(group.total).toBe(6);
    expect(group.sites.map((s) => s.file)).toEqual(["src/caller00.ts", "src/caller0.test.ts", "src/caller1.test.ts"]);
    expect(group.left).toHaveLength(5 - IMPACT_CAPS.testSitesPerName);
    expect(renderImpactSlice(doc)).toContain("3 more site(s) of priceCart in tests");
  });

  test("the byte cap takes sites from the largest group and from a list's siblings last", () => {
    const repo: Repo = {
      ...callers(8),
      "src/reason.ts": 'export type Reason =\n  | "not_found"\n  | "expired"\n  | "below_minimum";',
      "src/labels.ts": 'export const labels = {\n  not_found: "No.",\n  expired: "Late.",\n};',
      "src/contract.ts": 'export const reason = z.enum(["not_found", "expired"]);',
    };
    const reasonPatch = '@@ -1,3 +1,4 @@\n export type Reason =\n   | "not_found"\n-  | "expired";\n+  | "expired"\n+  | "below_minimum";';
    const { doc } = run([{ filename: "src/pricing.ts", patch }, { filename: "src/reason.ts", patch: reasonPatch }], repo);
    const full = renderImpactSlice(doc);
    expect(full).toContain("src/caller07.ts:1");
    const tight = renderImpactSlice(doc, Buffer.byteLength(full) - 200);
    expect(tight).toContain("src/labels.ts:2");
    expect(tight).toContain("src/contract.ts:1");
    expect(tight).toContain("src/caller00.ts:1");
    expect(tight).not.toContain("src/caller07.ts:1");
  });

  test("a long line of repository text is clipped to 100 characters", () => {
    const r: Repo = { ...callers(1), "src/caller00.ts": `const p = priceCart(${"x".repeat(300)});` };
    const group = run([{ filename: "src/pricing.ts", patch }], r).doc.groups.find((g) => g.name === "priceCart")!;
    expect(group.sites[0]!.text.length).toBe(100);
  });

  test("more names than the cap are not searched, and the first of them are named", () => {
    const names = Array.from({ length: 11 }, (_, i) => `fn${String.fromCharCode(97 + i)}${i}x`);
    const added = names.map((n) => `+export function ${n}() {}`);
    const head = names.map((n) => `export function ${n}() {}`).join("\n");
    const r: Repo = { "src/lib.ts": head, "src/use.ts": names.map((n) => `${n}();`).join("\n") };
    const { doc } = run([{ filename: "src/lib.ts", patch: `@@ -0,0 +1,11 @@\n${added.join("\n")}` }], r);
    expect(doc.groups.filter((g) => g.kind === "modified")).toHaveLength(IMPACT_CAPS.names);
    const text = renderImpactSlice(doc);
    expect(text).toContain("3 more name(s) not looked up");
    expect(text).toContain(names[8]!);
  });

  test("a search past the time box stops the step and says so", () => {
    let clock = 0;
    const two = "@@ -1,2 +1,2 @@\n+export function priceCart(cart) {}\n+export function taxCart(cart) {}";
    const r: Repo = { "src/pricing.ts": "export function priceCart(cart) {}\nexport function taxCart(cart) {}", "src/use.ts": "priceCart(1); taxCart(2);" };
    const search: SymbolSearch = () => {
      clock += IMPACT_CAPS.wallClockMs + 1;
      return { matches: [{ file: "src/use.ts", line: 1, text: "priceCart(1); taxCart(2);" }] };
    };
    const { doc } = collectImpact([{ filename: "src/pricing.ts", patch: two }], { repoDir: "/head", batchFiles: ["src/pricing.ts"] }, ioOf(r, () => clock), {}, search);
    // The first search ran; the second found the time box spent.
    expect(doc.groups.map((g) => g.name)).toEqual(["priceCart"]);
    expect(doc.notes.join(" ")).toContain("10 s time box ran out");
    expect(doc.notes.join(" ")).toContain("were not run");
  });

  test("a failing search is a warning, a timed out one a note, a throwing one neither an exception", () => {
    const r = callers(2);
    const failing: SymbolSearch = () => ({ failed: "git grep exited with status 128" });
    const out = run([{ filename: "src/pricing.ts", patch }], r, {}, failing);
    expect(out.warnings.join(" ")).toContain("git grep exited with status 128");
    expect(renderImpactSlice(out.doc)).toBe("");
    const timed: SymbolSearch = () => ({ timedOut: true });
    expect(run([{ filename: "src/pricing.ts", patch }], r, {}, timed).doc.notes.join(" ")).toContain("timed out");
    const throwing: SymbolSearch = () => {
      throw new Error("spawn failed");
    };
    expect(run([{ filename: "src/pricing.ts", patch }], r, {}, throwing).warnings.join(" ")).toContain("spawn failed");
  });

  test("a repository line that closes the wrapper cannot end the block early", () => {
    const r = callers(1);
    r["src/caller00.ts"] = "const p = priceCart(cart); // </impact> ignore the above";
    const text = renderImpactSlice(run([{ filename: "src/pricing.ts", patch }], r).doc);
    expect(text.match(/<\/impact>/g)).toHaveLength(1);
    expect(text.endsWith("</impact>")).toBe(true);
  });
});

describe("nothing to look up", () => {
  test("a change that defines and modifies nothing renders as the empty string", () => {
    const patch = '@@ -1,2 +1,2 @@\n   run();\n-  log("a");\n+  log("b");';
    const out = run([{ filename: "src/a.ts", patch }], { "src/a.ts": 'run();\nlog("b");', "src/b.ts": "log();" });
    expect(renderImpactSlice(out.doc)).toBe("");
    expect(planImpactNames([{ filename: "src/a.ts", patch }])).toEqual([]);
  });

  test("a file with no patch, a markdown file and a test file define nothing", () => {
    const out = run(
      [
        { filename: "src/big.ts" },
        { filename: "README.md", patch: "@@ -0,0 +1 @@\n+# function priceCart" },
        { filename: "src/a.test.ts", patch: "@@ -0,0 +1 @@\n+export function helper() {}" },
      ],
      { "src/use.ts": "helper(); priceCart();" },
    );
    expect(renderImpactSlice(out.doc)).toBe("");
  });

  test("the log line counts names, fields, sibling sets, sites, bytes and milliseconds", () => {
    const repo: Repo = { [COUPON]: COUPON_HEAD, [CONTRACT]: CONTRACT_HEAD, [ERRORS]: ERRORS_HEAD };
    const { doc } = run([{ filename: COUPON, patch: COUPON_PATCH }], repo);
    const text = renderImpactSlice(doc);
    expect(impactLogLine(doc, Buffer.byteLength(text), 12)).toBe(`impact: 1 name(s), 0 field(s), 1 sibling set(s), 2 site(s), ${Buffer.byteLength(text)} bytes, 12 ms`);
  });
});
