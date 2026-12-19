// @bun
// node_modules/reylo/src/trace.js
var retyped = /* @__PURE__ */ new WeakMap;
function markRetyped(rows, columns) {
  if (columns?.length && typeof rows === "object" && rows !== null)
    retyped.set(rows, columns);
  return rows;
}
function retypedOf(rows) {
  return typeof rows === "object" && rows !== null ? retyped.get(rows) : undefined;
}
function readingRetyped(columns, read) {
  try {
    return read();
  } catch (error) {
    throw markRetyped(error, columns);
  }
}
function warnRetyped(source, columns) {
  const quoted = (c) => JSON.stringify(c[0]);
  const named = (kind) => kind.startsWith("(") ? "a row type" : kind;
  const returned = columns.map((c, i) => i === 0 ? `${quoted(c)} came back as ${named(c[2])}` : `${quoted(c)} as ${named(c[2])}`);
  const built = columns.map((c) => named(c[1]));
  const list = (items) => items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  const one = columns.length === 1;
  const message = `${source ?? "A query"}: ${list(returned)}, but the query was built when ${one ? "it was" : "they were"} ${list(built)}. Until the next build, ${one ? "its" : "their"} values may not match the query's types.`;
  const g = globalThis;
  try {
    if (typeof g.process?.emitWarning === "function")
      g.process.emitWarning(message, "Warning", "REYLO_COLUMN_RETYPED");
    else
      g.console?.warn?.(`Warning: ${message}`);
  } catch {}
}
var tracing = (() => {
  try {
    const host = globalThis.process;
    const dc = host?.getBuiltinModule?.("node:diagnostics_channel");
    return dc?.tracingChannel?.("reylo:query");
  } catch {
    return;
  }
})();
function listening() {
  const t = tracing;
  return t && (t.start.hasSubscribers || t.end.hasSubscribers || t.asyncStart.hasSubscribers || t.asyncEnd.hasSubscribers || t.error.hasSubscribers) ? t : undefined;
}

// node_modules/reylo/src/engine-type.js
function asList(t) {
  const { value, name, ...rest } = t;
  return { ...rest, kind: "enum", values: [{ value, ...name === undefined ? {} : { name } }] };
}
var namedFields = (t) => t.fields.filter((f) => "name" in f);
function schemaOf(t) {
  if (t.kind !== "json" || t.schema === undefined)
    return;
  const { $schema: _, ...keywords } = t.schema;
  const keys = Object.keys(keywords);
  if (keys.length === 0)
    return true;
  if (keys.length === 1 && keys[0] === "not" && isEmptyObject(keywords.not))
    return false;
  return keywords;
}
var isEmptyObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0;
function bareName(t) {
  const name = "label" in t ? t.label ?? "" : "";
  const last = /(?:^|\.)("(?:[^"]|"")*"|[^."]*)$/.exec(name)?.[1] ?? name;
  return last.startsWith('"') ? last.slice(1, -1).replaceAll('""', '"') : last;
}
function isMysqlSet(t) {
  return t.kind === "array" && t.distinct === true && t.label === "set";
}
function holdsWholeArrays(t) {
  const named = (x) => x.kind === "array" && bareName(x).startsWith("_");
  return t.kind === "array" && named(t.element.type) && bareName(t).startsWith("_") && t.element.type.label !== t.label;
}

// node_modules/reylo/src/row.js
function rowOf(names) {
  const n = names.length;
  if (!names.includes("__proto__")) {
    return (v) => {
      const row = {};
      for (let i = 0;i < n; i++)
        row[names[i]] = v[i];
      return row;
    };
  }
  return (v) => {
    const row = {};
    for (let i = 0;i < n; i++)
      Object.defineProperty(row, names[i], { value: v[i], writable: true, enumerable: true, configurable: true });
    return row;
  };
}
function lastOfEach(columns) {
  const last = /* @__PURE__ */ new Map;
  columns.forEach(([name], i) => last.set(name, i));
  return columns.filter(([name], i) => last.get(name) === i);
}
function namesInResult(declared, result) {
  const n = declared.length;
  if (n !== result.length)
    return result;
  let i = 0;
  while (i < n && declared[i] === result[i])
    i++;
  if (i === n)
    return declared;
  const theirs = new Set(result);
  for (;i < n; i++)
    if (declared[i] !== result[i] && theirs.has(declared[i]))
      return result;
  return declared;
}

// node_modules/reylo/src/values.js
function given(from, name) {
  const v = from[name];
  return v !== undefined && (typeof v === "function" || name === "__proto__") && !Object.hasOwn(from, name) ? undefined : v;
}
var isDecimal = (at) => typeof at === "string" && (at === "decimal" || at.startsWith("decimal:"));
function holdsDecimal(at) {
  if (at === null || at === false || typeof at === "string")
    return isDecimal(at);
  if ("items" in at)
    return holdsDecimal(at.items) || (at.elements ?? []).some(holdsDecimal);
  return at.keys.some(([, inner]) => holdsDecimal(inner)) || at.others !== undefined && holdsDecimal(at.others);
}
var SOURCE_TEXT = JSON.parse("1.50", (_key, _value, context) => context?.source) === "1.50";
function rowMasks(columns, nonFinite) {
  const last = /* @__PURE__ */ new Map;
  columns.forEach(([name], i) => last.set(name, nonFinite[i] ?? null));
  return [...last].flatMap(([name, at]) => at === null ? [] : [[name, at]]);
}
var SIGNED_64 = 2 ** 63;
var UNSIGNED_64 = 2 ** 64;
class RawJson {
  text;
  constructor(text) {
    this.text = text;
  }
}
function writeJson(v, dialect, fail, at = "") {
  const special = (n) => typeof n === "number" && (!Number.isFinite(n) || Object.is(n, -0));
  const bigintHook = "toJSON" in BigInt.prototype;
  if (rawJson !== undefined && !bigintHook) {
    const places = /* @__PURE__ */ new WeakMap;
    return JSON.stringify(v, function(key, x) {
      const parent = places.get(this);
      const place = parent === undefined ? at : `${parent}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      if (typeof x === "bigint")
        return rawJson(bigintText(x, place, dialect, fail));
      if (x !== null && typeof x === "object")
        places.set(x, place);
      if (x instanceof RawJson)
        return JSON.parse(x.text, (_k, y, context) => (typeof y === "number" || typeof y === "string") && context?.source !== undefined ? rawJson(context.source) : typeof y === "number" ? rawJson(String(y)) : y);
      const n = x instanceof Number ? Number(x) : x;
      return special(n) ? rawJson(jsonNumber(n, place, dialect, fail)) : x;
    });
  }
  let found = bigintHook;
  const plain = found ? undefined : JSON.stringify(v, (_key, x) => {
    if (typeof x === "bigint") {
      found = true;
      return null;
    }
    if (x instanceof RawJson || special(x instanceof Number ? Number(x) : x))
      found = true;
    return x;
  });
  return found ? jsonOf("", v, at, (n, place) => typeof n === "bigint" ? bigintText(n, place, dialect, fail) : jsonNumber(n, place, dialect, fail)) : plain;
}
var JSON_INTEGERS = {
  sqlite: [-(BigInt(2) ** BigInt(63)), BigInt(2) ** BigInt(63) - BigInt(1)],
  mysql: [-(BigInt(2) ** BigInt(63)), BigInt(2) ** BigInt(64) - BigInt(1)]
};
function bigintText(n, at, dialect, fail) {
  const range = JSON_INTEGERS[dialect];
  if (range !== undefined && (n < range[0] || n > range[1]))
    return fail(`${at ? `at ${at} ` : ""}is the BigInt ${n}, which ${dialect === "sqlite" ? "SQLite" : "MySQL"} reads from JSON as a float: its 64-bit integers run from ${range[0]} to ${range[1]}.`);
  return String(n);
}
var rawJson = JSON.rawJSON;
function jsonNumber(n, at, dialect, fail) {
  if (Object.is(n, -0))
    return dialect === "postgres" ? "-0" : "-0e0";
  if (Number.isFinite(n))
    return String(n);
  if (dialect === "sqlite" && !Number.isNaN(n))
    return n > 0 ? "9e999" : "-9e999";
  return fail(`${at ? `at ${at} ` : ""}is ${n}, which ${dialect === "mysql" ? "MySQL holds no value" : dialect === "sqlite" ? "SQLite holds no value" : "JSON holds no number"} for: write null or a string in its place.`);
}
function jsonOf(key, value, at, number2) {
  if (value !== null && (typeof value === "object" || typeof value === "function")) {
    const toJSON = value.toJSON;
    if (typeof toJSON === "function")
      value = Reflect.apply(toJSON, value, [key]);
  }
  if (value instanceof RawJson)
    return value.text;
  if (value instanceof Number)
    value = Number(value);
  else if (value instanceof String)
    value = String(value);
  else if (value instanceof Boolean)
    value = Boolean.prototype.valueOf.call(value);
  else if (isRawJson(value))
    return value.rawJSON;
  if (typeof value === "number" || typeof value === "bigint")
    return number2(value, at);
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  const o = value;
  if (Array.isArray(value))
    return `[${Array.from({ length: value.length }, (_, i) => jsonOf(String(i), o[i], `${at}/${i}`, number2) ?? "null").join(",")}]`;
  return `{${Object.keys(o).flatMap((k) => {
    const text = jsonOf(k, o[k], `${at}/${k.replace(/~/g, "~0").replace(/\//g, "~1")}`, number2);
    return text === undefined ? [] : [`${JSON.stringify(k)}:${text}`];
  }).join(",")}}`;
}
function isRawJson(v) {
  const is = JSON.isRawJSON;
  return typeof is === "function" && is(v);
}
var TS_TYPE = {
  bool: "boolean",
  int: "number",
  float: "number",
  int8: "bigint",
  decimal: "string",
  money: "string",
  text: "string",
  date: "string",
  timestamp: "string",
  timestamptz: "string",
  interval: "string",
  json: "Json",
  bytes: "Uint8Array",
  vector: "number[]",
  hstore: "Record<string, string | null>",
  point: "{ x: number; y: number }",
  line: "{ a: number; b: number; c: number }",
  lseg: "{ x: number; y: number }[]",
  box: "{ high: { x: number; y: number }; low: { x: number; y: number } }",
  path: "{ closed: boolean; points: { x: number; y: number }[] }",
  polygon: "{ x: number; y: number }[]",
  circle: "{ center: { x: number; y: number }; radius: number }",
  enum: "string",
  set: "Set<string>",
  geometry: "unknown",
  unknown: "unknown"
};
function sqliteWide(declared) {
  const base = declared.split("(")[0].trim().toLowerCase().split(/\s+/).join(" ");
  return base === "bigint" || base === "int8" || base === "unsigned big int";
}
function sqliteAffinity(declared) {
  const d = declared.toUpperCase();
  if (d.includes("INT"))
    return "integer";
  if (d.includes("CHAR") || d.includes("CLOB") || d.includes("TEXT"))
    return "text";
  if (d.includes("BLOB") || d === "")
    return "blob";
  if (d.includes("REAL") || d.includes("FLOA") || d.includes("DOUB"))
    return "real";
  return "numeric";
}
function sqliteDeclaredKind(declared) {
  const d = declared.trim();
  if (/^bool(ean)?$/i.test(d))
    return "bool";
  switch (sqliteAffinity(d)) {
    case "integer":
      return sqliteWide(d) ? "int8" : "int";
    case "real":
      return "float";
    case "text":
      return "text";
    case "blob":
      return "bytes";
    case "numeric":
      return "int|float|text";
  }
}
var GEOMETRIC = /* @__PURE__ */ new Set(["point", "line", "lseg", "box", "path", "polygon", "circle"]);
var geometric = (t) => "label" in t && t.label !== undefined && GEOMETRIC.has(t.label) ? t.label : undefined;
var isRowKind = (kind) => kind.startsWith("(");
var rowKind = (label, fields) => `(${[...label === undefined ? [] : [JSON.stringify(label)], ...fields.map(([name, kind, delim]) => JSON.stringify(delim === undefined ? [name, kind] : [name, kind, delim]))].join(",")})`;
function delimiterOf(element) {
  if (geometric(element) === "box")
    return ";";
  return element.kind === "geometry" && (bareName(element) === "geometry" || bareName(element) === "geography") ? ":" : undefined;
}
function either(kinds) {
  const parts = [...new Set(kinds.flatMap((k) => k.split("|")))];
  const wide = parts.includes("int8") && !parts.includes("float") ? parts.filter((k) => k !== "int") : parts;
  return wide.join("|");
}
function columnKind(t, dialect) {
  const name = bareName(t);
  switch (t.kind) {
    case "boolean":
      return "bool";
    case "integer":
      if (dialect === "sqlite")
        return sqliteWide(name) ? "int8" : "int";
      if (dialect === "mysql" && name === "tinyint(1)")
        return "bool";
      return (t.bits ?? Infinity) > 32 ? "int8" : "int";
    case "float":
      return "float";
    case "decimal":
      return "decimal";
    case "bytes":
      return dialect === "postgres" && (name === "macaddr" || name === "macaddr8") ? "text" : "bytes";
    case "array": {
      if (isMysqlSet(t))
        return dialect === "mysql" ? "set" : "text";
      if (dialect === "postgres") {
        if (name === "vector" || name === "halfvec")
          return "vector";
        if (name === "bit" || name === "varbit" || name === "sparsevec")
          return "text";
        const shape = geometric(t);
        if (shape !== undefined)
          return shape;
        const element = t.element.type;
        if (element.kind === "opaque" && bareName(element) === "record")
          return "text";
        if (holdsWholeArrays(t)) {
          const inner = columnKind(element, dialect);
          return inner.endsWith("[]") && element.kind === "array" && delimiterOf(element.element.type) === undefined ? `{${inner}}[]` : "text";
        }
      }
      if (dialect === "mysql" && name === "bit")
        return t.size?.exact === 1 ? "bool" : "bytes";
      return `${columnKind(t.element.type, dialect)}[]`;
    }
    case "json":
      return "json";
    case "date":
      return "date";
    case "datetime":
      return "timestamp";
    case "instant":
      return dialect === "mysql" ? "timestamp" : "timestamptz";
    case "duration":
      return dialect === "mysql" ? "text" : "interval";
    case "map":
      return dialect === "postgres" && name === "hstore" ? "hstore" : "unknown";
    case "union":
      if (dialect === "sqlite" && "label" in t && t.label !== undefined)
        return sqliteDeclaredKind(t.label);
      if (dialect === "postgres" && (name === "inet" || name === "cidr"))
        return "text";
      return either(t.members.map((m) => columnKind(m, dialect)));
    case "tagged_union":
      return "unknown";
    case "struct": {
      if (dialect !== "postgres")
        return "unknown";
      const shape = geometric(t);
      if (shape !== undefined)
        return shape;
      return rowKind("label" in t ? t.label : undefined, namedFields(t).map((f) => {
        const kind = columnKind(f.type, dialect);
        const delim = f.type.kind === "array" && kind.endsWith("[]") ? delimiterOf(f.type.element.type) : undefined;
        return [f.name, kind, delim];
      }));
    }
    case "string":
      return "text";
    case "literal":
      return columnKind(asList(t), dialect);
    case "enum":
      return dialect === "mysql" && name === "enum" && t.type.kind === "string" && !t.values.some((v) => v.value === "") ? "enum" : columnKind(t.type, dialect);
    case "range":
    case "multirange":
      return dialect === "postgres" ? `${t.kind}:${columnKind(t.subtype, dialect)}` : "text";
    case "geometry":
      return dialect === "postgres" ? "text" : dialect === "mysql" ? "geometry" : "unknown";
    case "opaque":
      if (dialect === "postgres" && name === "money")
        return "money";
      return dialect === "postgres" ? "text" : "unknown";
    case "unknown":
    case "tuple":
    case "table":
    case "intersection":
    case "null":
    case "never":
      return "unknown";
    default:
      return "text";
  }
}
var pad = (n, width = 2) => String(n).padStart(width, "0");
function postgresYear(text) {
  const m = /^([+-]\d{6,}|0000)(-.*)$/.exec(text);
  if (m === null || /\sbc$/i.test(text))
    return text;
  const year = +m[1];
  return year > 0 ? `${pad(year, 4)}${m[2]}` : `${pad(1 - year, 4)}${m[2]} BC`;
}
var TWO = Array.from({ length: 100 }, (_, i) => pad(i));
function postgresInterval(text) {
  const m = /^\s*([+-])(P[^+-]*)$/i.exec(text);
  if (m === null)
    return text;
  return m[1] === "+" ? m[2] : m[2].replace(/(\d+(?:[.,]\d+)?)([YMWDHS])/gi, "-$1$2");
}
var NodeBuffer = globalThis.Buffer;
var Utf8 = globalThis.TextDecoder;
var fromHex = Uint8Array.fromHex;
function bytea(x) {
  if (x.charCodeAt(0) === 92 && x.charCodeAt(1) === 120) {
    const hex = x.slice(2);
    if (NodeBuffer)
      return NodeBuffer.from(hex, "hex");
    if (fromHex)
      return fromHex(hex);
    const out2 = new Uint8Array(hex.length / 2);
    for (let i = 0;i < out2.length; i++)
      out2[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
    return out2;
  }
  const out = [];
  for (let i = 0;i < x.length; i++) {
    if (x[i] !== "\\")
      out.push(x.charCodeAt(i));
    else if (x[i + 1] === "\\")
      out.push(92), i++;
    else
      out.push(parseInt(x.slice(i + 1, i + 4), 8)), i += 3;
  }
  return Uint8Array.from(out);
}
function hstoreText(v, fail) {
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    const name = Array.isArray(v) || v instanceof Date || ArrayBuffer.isView(v) ? undefined : v.constructor?.name;
    return fail(`is an hstore, an object of its keys whose values are strings or null; got ${typeof name === "string" && name ? `a ${name}` : describe(v)}.`);
  }
  const quote = (s) => `"${s.replace(/[\\"]/g, "\\$&")}"`;
  const pairs = [];
  for (const [key, value] of Object.entries(v)) {
    if (value === undefined)
      continue;
    if (value !== null && typeof value !== "string")
      fail(`is an hstore, whose values are strings or null, and its key ${JSON.stringify(key)} holds ${describe(value)}.`);
    pairs.push(`${quote(key)}=>${value === null ? "NULL" : quote(value)}`);
  }
  return pairs.join(", ");
}
var RANGE_BOUNDS = ["[)", "[]", "(]", "()"];
var isMultirangeKind = (kind) => kind.startsWith("multirange:");
var isArrayValued = (kind) => kind === "vector" || kind === "lseg" || kind === "polygon" || isMultirangeKind(kind);
function isLevel(element, a) {
  if (element === "json")
    return false;
  if (!isArrayValued(element))
    return true;
  for (let i = 0;i < a.length; i++)
    if (!(i in a) || a[i] === null || a[i] === undefined || Array.isArray(a[i]))
      return true;
  return false;
}
var floatText = (n) => Object.is(n, -0) ? "-0" : String(n);
var vectorText = (v) => v.some((n) => Object.is(n, -0)) ? `[${v.map(floatText).join(",")}]` : JSON.stringify(v);
var isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array);
var hasKeys = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => k in v);
function geometricText(shape, v) {
  const num = (n) => typeof n === "number" ? floatText(n) : undefined;
  const pt = (p) => {
    if (!hasKeys(p, ["x", "y"]))
      return;
    const x = num(p.x);
    const y = num(p.y);
    return x === undefined || y === undefined ? undefined : `(${x},${y})`;
  };
  const pts = (a, count) => {
    if (!Array.isArray(a) || !a.length || count !== undefined && a.length !== count)
      return;
    const each = a.map(pt);
    return each.includes(undefined) ? undefined : each.join(",");
  };
  const all = (...parts) => parts.includes(undefined) ? undefined : parts.join(",");
  switch (shape) {
    case "point":
      return pt(v);
    case "line": {
      if (!hasKeys(v, ["a", "b", "c"]))
        return;
      const abc = all(num(v.a), num(v.b), num(v.c));
      return abc === undefined ? undefined : `{${abc}}`;
    }
    case "lseg": {
      const ends = pts(v, 2);
      return ends === undefined ? undefined : `[${ends}]`;
    }
    case "box":
      return hasKeys(v, ["high", "low"]) ? all(pt(v.high), pt(v.low)) : undefined;
    case "path": {
      if (!hasKeys(v, ["closed", "points"]) || typeof v.closed !== "boolean")
        return;
      const each = pts(v.points);
      return each === undefined ? undefined : v.closed ? `(${each})` : `[${each}]`;
    }
    case "polygon": {
      const each = pts(v);
      return each === undefined ? undefined : `(${each})`;
    }
    case "circle": {
      if (!hasKeys(v, ["center", "radius"]))
        return;
      const parts = all(pt(v.center), num(v.radius));
      return parts === undefined ? undefined : `<${parts}>`;
    }
  }
}
function rangeText(t, v, fail) {
  const what = `${bareName(t) || "a range"}, { empty: true } or { lower, upper, bounds } (each bound left out where that end is unbounded, bounds one of ${RANGE_BOUNDS.map((b) => JSON.stringify(b)).join(", ")})`;
  if (!isObject(v))
    return fail(`${what}; got ${describe(v)}.`);
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  if (keys.length === 1 && v.empty === true)
    return "empty";
  if (keys.some((k) => k !== "lower" && k !== "upper" && k !== "bounds"))
    return fail(`${what}; got { ${keys.join(", ")} }.`);
  const bounds = v.bounds ?? "[)";
  if (!RANGE_BOUNDS.includes(bounds))
    return fail(`${what}; got bounds ${describe(bounds)}.`);
  const bound = (key) => v[key] === undefined ? "" : v[key] === null ? fail(`${what}, whose ${key} is a bound, never null; leave it out for an unbounded end.`) : quoted(postgresLiteral(t.subtype, v[key], (message) => fail(`${what}, whose ${key} is ${message}`)));
  return `${bounds[0]}${bound("lower")},${bound("upper")}${bounds[1]}`;
}
var quoted = (text) => `"${text.replace(/["\\]/g, "\\$&")}"`;
function postgresLiteral(t, v, fail) {
  if (t.kind === "never")
    return fail(`never, which holds no value; got ${describe(v)}.`);
  const shape = geometric(t);
  if (shape !== undefined)
    return geometricText(shape, v) ?? fail(`a ${shape}, ${TS_TYPE[shape]}; got ${describe(v)}.`);
  const kind = columnKind(t, "postgres");
  if (t.kind === "struct" && isRowKind(kind)) {
    const name = t.label ?? "a row value";
    const fields = namedFields(t);
    if (!isObject(v))
      return fail(`${name}, an object of its fields (${fields.map((f) => f.name).join(", ")}); got ${describe(v)}.`);
    const names = new Set(fields.map((f) => f.name));
    const extra = Object.keys(v).find((key) => !names.has(key));
    if (extra !== undefined)
      fail(`${name}, which has no field ${JSON.stringify(extra)}; its fields are ${fields.map((f) => f.name).join(", ")}.`);
    return `(${fields.map((f) => {
      const field = Object.prototype.hasOwnProperty.call(v, f.name) ? v[f.name] : undefined;
      if (field === undefined ? f.type.kind !== "never" || f.optional : field === null && f.type.kind !== "never")
        return "";
      return quoted(postgresLiteral(f.type, field, (message) => fail(`${name}, whose field ${JSON.stringify(f.name)} is ${message}`)));
    }).join(",")})`;
  }
  if (t.kind === "range")
    return rangeText(t, v, fail);
  if (t.kind === "multirange") {
    if (!Array.isArray(v))
      return fail(`${bareName(t) || "a multirange"}, an array of ranges; got ${describe(v)}.`);
    return `{${v.map((r) => rangeText(t, r, fail)).join(",")}}`;
  }
  if (t.kind === "array" && kind.endsWith("[]")) {
    const element = t.element.type;
    const delim = delimiterOf(element) ?? ",";
    const never = element.kind === "never";
    const write = (a) => {
      if (!Array.isArray(a))
        return fail(`an array; got ${describe(a)}.`);
      return `{${a.map((e) => !never && (e === null || e === undefined) ? "NULL" : !never && Array.isArray(e) && !holdsWholeArrays(t) && isLevel(columnKind(element, "postgres"), e) ? write(e) : quoted(postgresLiteral(element, e, fail))).join(delim)}}`;
    };
    return write(v);
  }
  if (t.kind === "json")
    return writeJson(v, "postgres", fail);
  if (kind === "hstore" && isObject(v))
    return hstoreText(v, (message) => fail(message.replace(/^is /, "")));
  if (kind === "vector" && Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isFinite(n)))
    return vectorText(v);
  if (v instanceof Uint8Array) {
    let hex = "\\x";
    for (const byte of v)
      hex += (byte < 16 ? "0" : "") + byte.toString(16);
    return hex;
  }
  switch (typeof v) {
    case "boolean":
      return v ? "t" : "f";
    case "number":
      return floatText(v);
    case "bigint":
      return String(v);
    case "string":
      if (kind === "date" || kind === "timestamp" || kind === "timestamptz")
        return postgresYear(v);
      return kind === "interval" ? postgresInterval(v) : v;
  }
  return fail(`${bareName(t) || t.kind}; got ${describe(v)}.`);
}
var installed;
function installPostgresTypes(types) {
  installed = types;
}
class DecodeError extends TypeError {
}
function stale(source, needs) {
  return new TypeError(`${source ? `${source}: ` : ""}This query needs ${needs}, which its module doesn't pass: build it again with this version of reylo (reylo generate typescript writes the files it wrote), or define it by hand with defineQuery.`);
}

class ParameterError extends TypeError {
}
var zoned = /(?:\d:\d\d(?::\d\d(?:\.\d+)?)?(?:\s*(?:z|[+-]\d\d?(?::?\d\d){0,2})|\s+[a-z][\w/+-]*)|^-?infinity|^epoch|^now)(?:\s+bc)?$/i;
function describe(v) {
  if (v === null)
    return "null";
  if (v instanceof Date)
    return "a Date";
  if (Array.isArray(v))
    return "an array";
  if (v instanceof Uint8Array)
    return "binary data";
  if (typeof v === "bigint")
    return `${v}n`;
  if (typeof v === "string")
    return JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v);
  if (typeof v === "object")
    return "an object";
  return String(v);
}
function exactInteger(v, column) {
  if (typeof v === "bigint") {
    const n = Number(v);
    if (n > Number.MAX_SAFE_INTEGER || n < -Number.MAX_SAFE_INTEGER)
      throw outOfRange(String(v), column);
    return n;
  }
  if (v > Number.MAX_SAFE_INTEGER || v < -Number.MAX_SAFE_INTEGER)
    throw outOfRange(String(v), column, true);
  return v;
}
function outOfRange(value, column, rounded = false) {
  return new DecodeError(rounded ? `Column "${column}" holds an integer past \xB1(2^53 - 1), which the driver already rounded to ${value}: a number cannot hold it exactly, so Reylo refuses it rather than return a rounded value. Cast it to text in the statement (cast(${column} as text)) to read it exactly.` : `Column "${column}" holds ${value}, an integer past \xB1(2^53 - 1), which a number cannot hold exactly, so Reylo refuses it rather than return a rounded value. Cast it to text in the statement (cast(${column} as text)) to read it exactly.`);
}
var INTEGER = /^[+-]?\d+$/;
function bigInteger(v, column) {
  if (typeof v === "bigint")
    return v;
  if (typeof v === "string")
    return INTEGER.test(v) ? BigInt(v) : v;
  if (Number.isSafeInteger(v))
    return BigInt(v);
  if (Number.isInteger(v))
    throw new DecodeError(`Column "${column}" is a 64-bit integer, and the driver already rounded its value to ${v}, past \xB1(2^53 - 1): Reylo refuses it rather than return a BigInt of a rounded value.`);
  return v;
}
function truth(v, column) {
  switch (typeof v) {
    case "boolean":
      return v;
    case "number":
      if (v === 0 || v === 1)
        return v === 1;
      break;
    case "bigint":
      if (v === BigInt(0) || v === BigInt(1))
        return v === BigInt(1);
      break;
    case "string":
      if (v === "t" || v === "true" || v === "1")
        return true;
      if (v === "f" || v === "false" || v === "0")
        return false;
      break;
    case "object":
      if (v instanceof Uint8Array && v.length === 1 && v[0] <= 1)
        return v[0] === 1;
      break;
  }
  const shown = v instanceof Uint8Array ? `the bytes 0x${Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("")}` : typeof v === "string" ? JSON.stringify(v) : String(v);
  return refuseTruth(column, shown);
}
function refuseTruth(column, shown) {
  throw new DecodeError(`Column "${column}" is a boolean, stored as 0 or 1, and holds ${shown}, which is neither: the database does not hold the column to 0 and 1, so Reylo refuses the value rather than guess its truth. Store 0 or 1 in it, or read the stored number with ${column} + 0 in the statement.`);
}
var isBytes = (v) => v instanceof Uint8Array;
function toBytes(v) {
  if (isBytes(v))
    return v;
  if (v instanceof ArrayBuffer)
    return new Uint8Array(v);
  if (Array.isArray(v))
    return Uint8Array.from(v);
  if (typeof v === "boolean")
    return Uint8Array.of(v ? 1 : 0);
  if (typeof v === "string")
    return bytea(v);
  return v;
}

// node_modules/reylo/src/sqlcommenter.js
function withSqlcommenter(text, source, dialect) {
  const tag = `/*file='${encodeURIComponent(source).replace(/'/g, "\\'")}'*/`;
  if (dialect === "sqlite" || dialect === "clickhouse")
    return `${tag} ${text}`;
  const body = text.replace(/[ \t\n\r\f\v;]+$/, "");
  const semicolon = text.slice(body.length).includes(";") ? ";" : "";
  const last = body.slice(body.lastIndexOf(`
`) + 1);
  return `${body}${/--|#/.test(last) ? `
` : " "}${tag}${semicolon}`;
}

// node_modules/reylo/src/execute.js
function driversOf(query) {
  if (query.drivers)
    return query.drivers;
  throw stale(query.source, "the drivers it runs on");
}
function unwrapped(query, c) {
  return query.drivers ? underneath(c) : query.runtime.wrappers?.underneath(c) ?? c;
}
function lent(query, c, run, signal) {
  if (!query.drivers)
    return query.runtime.wrappers?.knex(c, query.dialect, run, signal);
  for (const d of query.drivers) {
    const rows = d.lend?.(c, query.dialect, run, signal);
    if (rows !== undefined)
      return rows;
  }
  return;
}
function checkedOut(getting, signal, giveBack) {
  const got = Promise.resolve(getting);
  if (signal === undefined)
    return got;
  return new Promise((resolve, reject) => {
    let gone = false;
    const abort = () => {
      gone = true;
      reject(signal.reason);
    };
    if (signal.aborted)
      abort();
    else
      signal.addEventListener("abort", abort, { once: true });
    got.then((connection) => {
      signal.removeEventListener("abort", abort);
      if (!gone)
        return resolve(connection);
      try {
        Promise.resolve(giveBack(connection)).catch(() => {});
      } catch {}
    }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}
function cancellation(error, signal) {
  let e = error;
  for (let depth = 0;depth < 4; depth++) {
    if (e === signal.reason)
      return true;
    if (e === null || typeof e !== "object")
      return false;
    const { name, code, cause, sourceError } = e;
    if (name === "AbortError" || code === "57014")
      return true;
    e = cause ?? sourceError;
  }
  return false;
}
function signalOf(options) {
  if (options === undefined)
    return;
  if (options === null || typeof options !== "object" || isSignal(options))
    throw new TypeError(`The options after the parameters are an object, { signal }; got ${isSignal(options) ? "an AbortSignal itself: pass { signal }" : String(options)}.`);
  for (const key of Object.keys(options))
    if (key !== "signal")
      throw new TypeError(`The options after the parameters take signal alone; got ${JSON.stringify(key)}.`);
  const { signal } = options;
  if (signal === undefined || isSignal(signal))
    return signal;
  throw new TypeError(`The option signal takes an AbortSignal; got ${signal === null ? "null" : typeof signal}.`);
}
var isSignal = (s) => s !== null && typeof s === "object" && typeof s.aborted === "boolean" && typeof s.addEventListener === "function" && typeof s.removeEventListener === "function";
var EFFECT_SQL = /* @__PURE__ */ Symbol.for("reylo.effectSql");
function execute(client, query, params = {}, signal) {
  const { runtime } = query;
  const c = unwrapped(query, client);
  const onConnection = lent(query, c, (connection) => execute(connection, query, params, signal), signal);
  if (onConnection)
    return onConnection;
  if (runtime.answersAtOnce?.(c, query)) {
    if (signal?.aborted)
      throw signal.reason;
    return withCodecs(query, syncRows(c, query, params));
  }
  const rows = executeAsync(c, query, params, signal);
  if (!jsonPlans(query).length && !runtime.after && !(query.codecs !== undefined && Object.keys(query.codecs).length > 0))
    return rows;
  return rows.then((r) => readingRetyped(retypedOf(r), () => finished(query, r)));
}
function finished(query, rows) {
  const plans = jsonPlans(query);
  const after = query.runtime.after;
  return withCodecs(query, after ? after(query, inJson(query, rows, plans)) : inJson(query, rows, plans));
}
var COMMITTED = "The batch committed, and a result could not be read: ";
function committed(error) {
  if (error instanceof Error && error.message.startsWith(COMMITTED))
    return error;
  try {
    if (!(error instanceof Error))
      throw error;
    const message = error.message;
    error.message = COMMITTED + message;
    if (typeof error.stack === "string" && !error.stack.includes(error.message))
      error.stack = error.stack.replace(message, () => error.message);
    return error;
  } catch {
    return new Error(COMMITTED + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}
function jsonPlans(query) {
  if (query.nonFinite === undefined || query.columns === undefined)
    return [];
  let plans = jsonPlansOf.get(query);
  if (plans === undefined)
    jsonPlansOf.set(query, plans = rowMasks(query.columns, query.nonFinite));
  return plans;
}
var jsonPlansOf = /* @__PURE__ */ new WeakMap;
function inJson(query, rows, plans) {
  if (!plans.length)
    return rows;
  const read = jsonReaderOf(query);
  for (const row of rows)
    for (const [name, at] of plans)
      row[name] = read(row[name], at, name);
  return rows;
}
function jsonReaderOf(query) {
  const read = jsonNumbersOf(query);
  return (v, at, name) => read(v, at, name, (codec, text) => codecsOf(query).decodePlan(codec, text, name, query.libraries));
}
function jsonNumbersOf(query) {
  if (query.jsonNumbers)
    return query.jsonNumbers;
  throw stale(query.source, "jsonNumbers, which reads the numbers inside the JSON it returns");
}
function withCodecs(query, rows) {
  const codecs = query.codecs;
  if (codecs === undefined || Object.keys(codecs).length === 0)
    return rows;
  return Array.isArray(rows) ? codecsOf(query).decodeCodecs(rows, codecs, query.libraries) : rows.then((r) => codecsOf(query).decodeCodecs(r, codecs, query.libraries));
}
function codecsOf(query) {
  if (query.codecRuntime)
    return query.codecRuntime;
  throw stale(query.source, "codecRuntime, which converts the values js.codecs gives another type");
}
function underneath(c) {
  const o = c;
  const session = o != null && typeof o === "object" && typeof o.select === "function" ? o.session : undefined;
  if (session == null || typeof session !== "object" || session.dialect == null)
    return c;
  const client = session.tx ?? session.client ?? c;
  const sql = client.sql;
  return isDurableObjectSql(sql) ? sql : client;
}
function isKnex(c) {
  if (typeof c !== "function" || typeof c.raw !== "function" || typeof c.transaction !== "function")
    return false;
  const client = c.client;
  return typeof client?.acquireConnection === "function" && typeof client.releaseConnection === "function";
}
var knexDrivers = { pg: "postgres", mysql2: "mysql", mariadb: "mysql", "better-sqlite3": "sqlite", sqlite3: "sqlite" };
async function onKnexConnection(knex, dialect, run, signal) {
  const driver = knex.client.driverName;
  const database = typeof driver === "string" && Object.hasOwn(knexDrivers, driver) ? knexDrivers[driver] : undefined;
  if (typeof driver === "string" && database === undefined)
    throw new TypeError(`reylo cannot run on a Knex instance over ${driver}: it reads the connections of ${Object.keys(knexDrivers).join(", ")}.`);
  if (database !== undefined && database !== dialect)
    throw new TypeError(`reylo cannot run a ${dialect} statement on a Knex instance for ${driver}, a ${database} driver: pass a Knex instance for ${dialect}.`);
  if (typeof knex.isCompleted === "function" && knex.isCompleted())
    throw new Error("reylo cannot run a statement on a Knex transaction that has already committed or rolled back: its connection is back in the pool.");
  const connection = await checkedOut(knex.client.acquireConnection(), signal, (connection2) => knex.client.releaseConnection(connection2));
  try {
    return await run(connection);
  } finally {
    await knex.client.releaseConnection(connection);
  }
}
var knexDriver = {
  label: "a Knex instance over one of them",
  lend: (c, dialect, run, signal) => isKnex(c) ? onKnexConnection(c, dialect, run, signal) : undefined
};
function executeSync(client, query, params = {}) {
  const c = unwrapped(query, client);
  if (!query.runtime.runSync)
    throw refuseSync(`a ${query.dialect} statement has none`);
  if (!query.runtime.answersAtOnce?.(c, query)) {
    const atOnce = query.drivers?.filter((d) => d.atOnce).map((d) => d.label);
    throw refuseSync(`this client answers through a promise, or is none of the synchronous drivers its app declares (${atOnce?.join("; ") || "none"})`);
  }
  const rows = syncRows(c, query, params);
  if (Array.isArray(rows))
    return withCodecs(query, rows);
  rows.catch(() => {});
  throw refuseSync("this client's statement answered with a promise");
}
function refuseSync(why) {
  return new TypeError(`.runSync() takes a synchronous SQLite client; ${why}. .run() takes every client.`);
}
function syncRows(c, query, params) {
  checkParams(query, params);
  const rows = query.runtime.runSync(c, query, statement(query, params));
  const plans = jsonPlans(query);
  if (!plans.length)
    return rows;
  return Array.isArray(rows) ? inJson(query, rows, plans) : rows.then((r) => inJson(query, r, plans));
}
function isDurableObjectSql(c) {
  return c != null && typeof c.exec === "function" && typeof c.prepare !== "function" && typeof c.all !== "function" && "databaseSize" in c;
}
async function executeAsync(c, query, params, signal) {
  if (c == null || typeof c !== "object" && typeof c !== "function")
    throw unsupported(c, query);
  if ("~effect/sql/SqlClient" in c || /* @__PURE__ */ Symbol.for("@effect/sql/SqlClient") in c)
    throw new TypeError(`reylo cannot run a statement on an Effect SQL client: .run() takes a driver's own client. Inside an Effect, run the query with effect(query, params) from reylo/effect.`);
  checkParams(query, params);
  if (query.runtime.before)
    await query.runtime.before(c, query);
  const bound = statement(query, params);
  if (signal !== undefined) {
    if (signal.aborted)
      throw signal.reason;
    bound.signal = signal;
  }
  let rows;
  try {
    rows = await query.runtime.run(c, query, bound);
  } catch (error) {
    if (bound.taken && signal?.aborted && cancellation(error, signal))
      throw signal.reason;
    throw error;
  }
  if (rows === undefined)
    throw unsupported(c, query);
  return rows;
}
function checkParams(query, input) {
  if (input !== null && typeof input === "object" && !Array.isArray(input))
    return;
  const keys = query.params.map((name) => `${/^(?:[A-Za-z_$][\w$]*|\d+)$/.test(name) ? name : JSON.stringify(name)}: ...`);
  const takes = keys.length ? `This statement takes { ${keys.join(", ")} }.` : "This statement takes none: leave them out.";
  throw new ParameterError(`The parameters must be an object keyed by parameter name, or by number for positional placeholders ({ 1: ..., 2: ... }); got ${Array.isArray(input) ? "an array" : String(input)}. ${takes}`);
}
function statement(query, params, run = true) {
  if (query.codecs !== undefined && Object.keys(query.codecs).length)
    codecsOf(query);
  const compiled = compile(query);
  const fixed = query.fixed;
  const bound = { text: compiled.text, values: compiled.order.map((name) => fixed !== undefined && Object.hasOwn(fixed, name) ? fixed[name] : value(params, name)), names: compiled.order, marks: compiled.marks };
  bound.names.forEach((name, i) => {
    const first = bound.names.indexOf(name);
    if (first < i) {
      bound.values[i] = bound.values[first];
      return;
    }
    const input = query.inputs?.[name];
    const type = input?.type;
    const schema = input?.schema;
    if (schema !== undefined) {
      let v2 = given(params, name);
      const { cloneJson, validate, withDefaults } = checksFor(query, name);
      if (v2 === undefined && schema !== null && typeof schema === "object" && "default" in schema)
        v2 = cloneJson(schema.default);
      if (v2 !== undefined && v2 !== null) {
        v2 = withDefaults(schema, v2);
        const failure = validate(schema, v2);
        if (failure)
          throw new ParameterError(`Parameter "${name}"${failure.path ? ` at ${failure.path}` : ""} ${failure.message}.`);
      } else if (input?.nullable === false) {
        if (v2 === undefined || validate(schema, null))
          refuseNull(name, v2);
        v2 = JSON_NULL;
      }
      bound.values[i] = v2 === undefined ? null : v2;
      return;
    }
    if (input?.codec !== undefined)
      bound.values[i] = codecsOf(query).encodePlan(input.codec, bound.values[i], name, query.dialect, query.libraries);
    if (type !== undefined && input?.members !== undefined) {
      const structured = query.structured?.find((s) => s.name === name);
      const { prepareRows, rowsOf, variant } = checksFor(query, name);
      const rows = rowsOf(type, input.members);
      const prepared = prepareRows(name, rows, bound.values[i], query.dialect, structured !== undefined);
      bound.values[i] = prepared.value;
      if (structured)
        ({ text: bound.text, marks: bound.marks } = variant(bound.text, bound.marks, structured, rows.fields, prepared.present));
      return;
    }
    if (type !== undefined && containsNever(type)) {
      const raw = bound.values[i] === null && !(fixed !== undefined && Object.hasOwn(fixed, name)) ? given(params, name) : bound.values[i];
      rejectNever(type, raw, name);
    }
    let jsonNull = false;
    if (input?.nullable === false && bound.values[i] === null) {
      if (type?.kind === "json" && given(params, name) !== undefined && !refusesNull(query, type))
        jsonNull = true;
      else if (type?.kind === "json" || refusesNull(query, type))
        refuseNull(name, given(params, name));
    }
    if (type?.kind === "array" && Array.isArray(bound.values[i]) && query.dialect !== "clickhouse") {
      const kind2 = kindOf(query, name);
      const at = nullElement(bound.values[i], kind2.endsWith("[]") ? kind2.slice(0, -2) : undefined);
      if (at !== undefined)
        throw new ParameterError(`Parameter "${name}" is an array whose elements may not be null, and the element at ${at} is. Leave it out of the array.`);
    }
    const cast = query.inputs?.[name]?.cast;
    if (cast !== undefined && type !== undefined)
      checksFor(query, name).checkCast(name, cast, type, bound.values[i], query.dialect);
    const kind = type === undefined ? undefined : kindOf(query, name);
    const v = bound.values[i];
    if (v != null)
      checkValue(query, kind, type, name, v);
    bound.values[i] = jsonNull ? JSON_NULL : type === undefined || kind === undefined || v == null ? v : query.runtime.encode(type, kind, v, name);
  });
  if (query.dialect !== "postgres")
    bound.values = bound.values.map((v, i) => isJsonValue(query, bound.names[i], v) && query.inputs?.[bound.names[i]]?.members === undefined ? jsonText(query, v, bound.names[i]) : v);
  if (query.runtime.bind)
    Object.assign(bound, query.runtime.bind(query, bound, run));
  const sent = sentText(query, bound.text);
  const moved = sent.length - bound.text.length;
  if ((query.dialect === "sqlite" || query.dialect === "clickhouse") && moved > 0 && bound.marks !== undefined)
    bound.marks = bound.marks.map(([start, end]) => [start + moved, end + moved]);
  bound.text = sent;
  return bound;
}
function kindOf(query, name) {
  const kind = query.inputs?.[name]?.kind;
  if (kind !== undefined)
    return kind;
  throw stale(query.source, `the kind of parameter "${name}"`);
}
function sentText(query, text) {
  if (!query.sqlcommenter || !query.source)
    return text;
  const last = commented.get(query);
  if (last !== undefined && last[0] === text)
    return last[1];
  const sent = withSqlcommenter(text, query.source, query.dialect);
  commented.set(query, [text, sent]);
  return sent;
}
var commented = /* @__PURE__ */ new WeakMap;
function rawStatement(query, params) {
  checkParams(query, params);
  const bound = statement(query, params, false);
  const { text, values, names } = bound;
  const raw = query.runtime.rawValue;
  return raw ? { text, values: values.map((v, i) => raw(query, names[i], v)) } : { text, values };
}
function checksFor(query, name) {
  if (query.checks)
    return query.checks;
  throw stale(query.source, `checks, which checks parameter "${name}"`);
}
function nullElement(array, element, path = "") {
  for (let i = 0;i < array.length; i++) {
    const e = array[i];
    if (e == null)
      return `${path}[${i}]`;
    if (Array.isArray(e) && (element === undefined || isLevel(element, e))) {
      const inner = nullElement(e, element, `${path}[${i}]`);
      if (inner !== undefined)
        return inner;
    }
  }
  return;
}
function refusesNull(query, type) {
  if (type === undefined || type.kind === "unknown")
    return false;
  if (type.kind !== "json")
    return true;
  const schema = schemaOf(type);
  return schema !== undefined && query.checks !== undefined && query.checks.validate(schema, null) !== undefined;
}
function refuseNull(name, v) {
  throw new ParameterError(`Parameter "${name}" ${v === undefined ? "is missing" : "is null"}, and the statement takes no null for it: pass a value.`);
}
function containsNever(t) {
  switch (t.kind) {
    case "never":
      return true;
    case "array":
      return containsNever(t.element.type);
    case "struct":
      return t.fields.some((f) => containsNever(f.type)) || t.extra !== undefined && containsNever(t.extra.type);
    case "tuple":
      return t.elements.some((s) => containsNever(s.type)) || (t.optional_elements?.some((s) => containsNever(s.type)) ?? false) || t.rest !== undefined && containsNever(t.rest.type);
    case "map":
      return containsNever(t.key.type) || containsNever(t.value.type);
    case "tagged_union":
      return t.alternatives.some((a) => containsNever(a.type));
    default:
      return false;
  }
}
function rejectNever(t, v, name, path = "") {
  if (t.kind === "never")
    throw new ParameterError(`Parameter "${name}"${path} is never, which holds no value; got ${describe(v)}.`);
  if (v == null)
    return;
  switch (t.kind) {
    case "array":
      if (!Array.isArray(v)) {
        if (t.element.type.kind === "never")
          throw new ParameterError(`Parameter "${name}"${path} is an empty array; got ${describe(v)}.`);
        return;
      }
      for (let i = 0;i < v.length; i++) {
        const e = v[i];
        if (e == null && t.element.nullable)
          continue;
        if (Array.isArray(e) && t.element.type.kind !== "array" && t.element.type.kind !== "never" && t.element.type.kind !== "tuple") {
          rejectNever(t, e, name, `${path}[${i}]`);
        } else {
          rejectNever(t.element.type, e, name, `${path}[${i}]`);
        }
      }
      return;
    case "struct":
      if (typeof v !== "object" || Array.isArray(v))
        return;
      {
        const o = v;
        const named = /* @__PURE__ */ new Set;
        for (const f of namedFields(t)) {
          named.add(f.name);
          const field = given(o, f.name);
          if (field === undefined) {
            if (f.type.kind === "never" && !f.optional)
              rejectNever(f.type, field, name, `${path}.${f.name}`);
            continue;
          }
          if (field === null && f.nullable)
            continue;
          rejectNever(f.type, field, name, `${path}.${f.name}`);
        }
        const patternFields = t.fields.filter((f) => "pattern" in f);
        if (patternFields.length || t.extra !== undefined) {
          const patterns = patternFields.map((pf) => [new RegExp(pf.pattern, "u"), pf]);
          for (const key of Object.keys(o)) {
            const field = o[key];
            if (field === undefined)
              continue;
            let matched = false;
            for (const [re, pf] of patterns) {
              if (!re.test(key))
                continue;
              matched = true;
              if (!(field === null && pf.nullable))
                rejectNever(pf.type, field, name, `${path}.${key}`);
            }
            if (!named.has(key) && !matched && t.extra !== undefined && !(field === null && t.extra.nullable))
              rejectNever(t.extra.type, field, name, `${path}.${key}`);
          }
        }
      }
      return;
    case "tuple":
      if (!Array.isArray(v))
        return;
      for (let i = 0;i < t.elements.length; i++) {
        const s = t.elements[i];
        if (i >= v.length) {
          if (s.type.kind === "never")
            rejectNever(s.type, undefined, name, `${path}[${i}]`);
          continue;
        }
        if (!(v[i] == null && s.nullable))
          rejectNever(s.type, v[i], name, `${path}[${i}]`);
      }
      if (t.optional_elements) {
        const base = t.elements.length;
        for (let j = 0;j < t.optional_elements.length && base + j < v.length; j++) {
          const s = t.optional_elements[j];
          const e = v[base + j];
          if (e !== undefined && !(e === null && s.nullable))
            rejectNever(s.type, e, name, `${path}[${base + j}]`);
        }
      }
      if (t.rest !== undefined) {
        const start = t.elements.length + (t.optional_elements?.length ?? 0);
        for (let k = start;k < v.length; k++) {
          if (!(v[k] == null && t.rest.nullable))
            rejectNever(t.rest.type, v[k], name, `${path}[${k}]`);
        }
      }
      return;
    case "map":
      if (v instanceof Map) {
        for (const [k, val] of v) {
          if (!(k == null && t.key.nullable))
            rejectNever(t.key.type, k, name, `${path}[key]`);
          if (val !== undefined && !(val === null && t.value.nullable))
            rejectNever(t.value.type, val, name, `${path}[${String(k)}]`);
        }
      } else if (typeof v === "object" && !Array.isArray(v)) {
        for (const [k, val] of Object.entries(v)) {
          rejectNever(t.key.type, k, name, `${path}.${k}`);
          if (val !== undefined && !(val === null && t.value.nullable))
            rejectNever(t.value.type, val, name, `${path}.${k}`);
        }
      }
      return;
    case "tagged_union":
      if (typeof v !== "object" || Array.isArray(v))
        return;
      {
        const o = v;
        const alt = t.alternatives.find((a) => a.tag === given(o, "tag"));
        if (alt === undefined)
          return;
        const val = given(o, "value");
        if (val == null && alt.nullable)
          return;
        rejectNever(alt.type, val, name, `${path}.value`);
      }
      return;
  }
}
function value(params, name) {
  const v = given(params, name);
  return v === undefined ? null : v;
}
function isJsonValue(query, name, v) {
  const input = query.inputs?.[name];
  return v != null && (input?.type.kind === "json" || input?.members !== undefined);
}
var JSON_NULL = /* @__PURE__ */ Symbol("JSON null");
var jsonValue = (v) => v === JSON_NULL ? null : v;
var jsonText = (query, v, name, at = "") => jsonWriterOf(query)(jsonValue(v), query.dialect, (message) => {
  throw new ParameterError(`Parameter "${name}" ${message}`);
}, at);
function jsonWriterOf(query) {
  if (query.jsonWriter)
    return query.jsonWriter;
  throw stale(query.source, "jsonWriter, which writes its JSON parameters");
}
function checkValue(query, kind, type, name, v) {
  const checks = query.valueChecks;
  if (kind !== undefined && TIME.test(kind))
    (checks?.time ?? needs(query, "timeCheck"))(kind, name, v);
  if (kind !== undefined && BYTES.test(kind))
    (checks?.binary ?? needs(query, "binaryCheck"))(kind, name, v);
  if (typeof v === "number" && !Number.isFinite(v) && query.dialect !== "clickhouse") {
    if (checks?.nonFinite)
      checks.nonFinite(type, name, v, query.dialect);
    else if (query.dialect !== "postgres" || type?.kind === "float" || type?.kind === "decimal")
      needs(query, "nonFiniteCheck");
  }
}
var TIME = /\b(?:timestamptz|timestamp|date)\b/;
var BYTES = /\bbytes\b/;
var needs = (query, piece) => {
  throw stale(query.source, `${piece}, which checks its parameters`);
};
function compile(query) {
  if (query.text && query.order)
    return { text: query.text, order: query.order, marks: query.marks };
  return { text: query.sql, order: query.params, marks: query.marks };
}
function unsupported(c, { dialect, runtime, drivers }) {
  let seen;
  if (c === null || typeof c !== "object" && typeof c !== "function")
    seen = String(c);
  else {
    const names = /* @__PURE__ */ new Set;
    for (let o2 = c;o2 && o2 !== Object.prototype && o2 !== Function.prototype; o2 = Object.getPrototypeOf(o2)) {
      for (const key of Object.getOwnPropertyNames(o2)) {
        const d = Object.getOwnPropertyDescriptor(o2, key);
        if (key !== "constructor" && typeof d?.value === "function")
          names.add(key);
      }
    }
    seen = names.size ? `an object with ${[...names].slice(0, 12).join(", ")}${names.size > 12 ? ", ..." : ""}` : "an object with no methods";
  }
  const o = c;
  const inTx = " and does not hand out its transaction's connection: take the transaction from the driver's client instead.";
  const hint = typeof o?.db?.prepare === "function" ? " A tag store is not a client: pass its database, store.db." : typeof o?.selectFrom === "function" && typeof o.executeQuery === "function" ? ` Kysely decodes the values of its queries itself${o.isTransaction === true ? inTx : ": pass the pool or database its dialect was made with."}` : typeof o?.$queryRawUnsafe === "function" ? ` Prisma decodes the values of its queries itself${typeof o.$transaction !== "function" ? inTx : ": pass a client of your database's driver, such as the pool its driver adapter was made with."}` : dialect === "postgres" && (typeof c === "function" || typeof o?.query === "function" || typeof o?.unsafe === "function") ? " A wrapper around a driver's client hands back the values its driver already converted, a Date for a timestamp and a string for a bigint, which reylo cannot read back: pass the driver's own pool, client or transaction, or keep the wrapper one of them, as a subclass or a proxy." : "";
  const labels = drivers && [...drivers.filter((d) => d.run || d.atOnce), ...drivers.filter((d) => !d.run && !d.atOnce)].map((d) => d.label).concat("a Drizzle database over one of them");
  const takes = labels ? `It takes ${labels.join("; ")}. A module a bundler builds, or reylo generate typescript writes, takes the drivers its app declares: add your client's driver to the app's package.json, or to a package of its workspace it depends on, or name it in js.drivers in the project file, then build or generate again.` : `It takes a client with ${runtime.clients}.`;
  return new TypeError(`reylo cannot run a ${dialect} statement on ${seen}. ${takes}${hint}`);
}

// node_modules/reylo/src/standard-query.js
var notText = (name) => {
  throw new DecodeError(`Column "${name}" is not in Postgres's text form: a driver hands a Standard Query each value's text.`);
};
var columnCount = (columns, got) => new DecodeError(`The statement selects ${columns} columns, and a row has ${got}.`);
function standardQuery(module, materialize) {
  let text;
  let build;
  const dialect = module.dialect;
  const unmapped = () => {
    throw new TypeError(`${module.source ? `${module.source}: ` : ""}A Standard Query maps no values on ClickHouse, whose parameters are named in the statement and whose result comes in its binary format: run the query with .run().`);
  };
  const mapped = dialect !== "clickhouse";
  let decoders;
  const decodersOf = () => {
    if (decoders)
      return decoders;
    const kept = new Set(lastOfEach(module.columns.map(([name], i) => [name, i])).map(([, i]) => i));
    return decoders = module.columns.map(([name, kind, delim], i) => {
      const at = module.nonFinite?.[i] ?? undefined;
      const inJson = at === undefined ? undefined : (v) => jsonReaderOf(module)(v, at, name);
      const read = module.runtime.decoder(name, kind, delim, dialect === "postgres" ? inJson : undefined, module.nestedArrays, !kept.has(i), module.dimensions, at !== undefined && holdsDecimal(at));
      const decode = inJson === undefined || dialect === "postgres" ? read : (v) => inJson(read(v));
      const plan = module.codecs?.[name];
      return plan === undefined ? decode : (v) => codecsOf(module).decodePlan(plan, decode(v), name, module.libraries);
    });
  };
  const columns = mapped ? module.columns?.map(([name], i) => Object.freeze({ name, decode: (v) => decodersOf()[i](v) })) : undefined;
  const statementText = () => text ??= sentText(module, compile(module).text);
  return {
    dialect: module.dialect,
    ...module.cardinality === undefined ? {} : { cardinality: module.cardinality },
    ...module.key === undefined ? {} : { key: module.key },
    ...columns === undefined ? {} : { columns: Object.freeze(columns) },
    output: (rows) => mapped ? materialize(rows) : unmapped(),
    ...module.ordered ? { ordered: true } : {},
    get text() {
      return statementText();
    },
    encode(input) {
      if (!mapped)
        unmapped();
      const bound = rawStatement(module, input === undefined ? {} : input);
      if (bound.text !== statementText())
        throw new TypeError(`${module.source ? `${module.source}: ` : ""}This statement's text depends on its input (a structured parameter in an insert names the keys it carries), so it runs through .run(), not as a Standard Query.`);
      return bound.values;
    },
    decode(rows) {
      if (!mapped)
        unmapped();
      const names = module.columns;
      if (names === undefined)
        throw new TypeError("A query defined by hand without its columns cannot map rows to its output: a module a build step writes carries them.");
      const n = names.length;
      const fns = decodersOf();
      const values = new Array(n);
      build ??= module.row ?? rowOf(names.map(([name]) => name));
      const out = new Array(rows.length);
      for (let r = 0;r < rows.length; r++) {
        const raw = rows[r];
        if (raw.length !== n)
          throw columnCount(n, raw.length);
        if (dialect === "postgres")
          for (let i = 0;i < n; i++) {
            const v = raw[i];
            values[i] = v === null || v === undefined ? null : typeof v === "string" ? fns[i](v) : notText(names[i][0]);
          }
        else
          for (let i = 0;i < n; i++) {
            const v = raw[i];
            values[i] = v === null || v === undefined ? null : fns[i](v);
          }
        out[r] = build(values);
      }
      return materialize(out);
    }
  };
}

// node_modules/reylo/src/standard-watch.js
function watcherOf(client, module, where) {
  const live = client;
  const standard = live?.["~standard"];
  const watch = standard?.watch;
  if (watch === null || typeof watch !== "object" || typeof watch.subscribe !== "function") {
    throw new TypeError(`${where}.watch() takes a client that watches queries, one with ~standard.watch (Standard Watch); this one has none: run the query with .run().`);
  }
  if (watch.dialect !== module.dialect)
    throw new TypeError(`${where}This query is written for ${module.dialect}, and the client watches ${String(watch.dialect)} queries.`);
  if (module.readOnly !== true) {
    const enforced = module.composed?.base.readOnly === true && module.dialect === "postgres" && standard?.vendor === "kybersql" && live?.watch === watch.subscribe;
    if (!enforced)
      throw new TypeError(`${where}.watch() takes a query that only reads, and this one may write, lock rows or call a volatile function, which each run would do again: run it with .run().`);
  }
  return watch;
}

// node_modules/reylo/src/value-checks.js
function checkNonFinite(type, name, v, dialect) {
  if (typeof v !== "number" || Number.isFinite(v) || dialect === "clickhouse")
    return;
  if (dialect === "mysql")
    throw new ParameterError(`Parameter "${name}" is ${v}, which MySQL holds no value for.`);
  if (dialect === "sqlite") {
    if (Number.isNaN(v))
      throw new ParameterError(`Parameter "${name}" is NaN, which SQLite holds no value for: it would be bound as NULL.`);
    return;
  }
  if (type?.kind !== "float" && type?.kind !== "decimal")
    return;
  if (!(Number.isNaN(v) ? type.nan : type.infinity))
    throw new ParameterError(`Parameter "${name}" is ${v}, which its type${type.kind === "decimal" ? ", a numeric with a precision," : ""} holds no value for.`);
}

// node_modules/reylo/src/error-codes-sqlite.js
var SQLITE_CODES = {
  SQLITE_ERROR: 1,
  SQLITE_INTERNAL: 2,
  SQLITE_PERM: 3,
  SQLITE_ABORT: 4,
  SQLITE_BUSY: 5,
  SQLITE_LOCKED: 6,
  SQLITE_NOMEM: 7,
  SQLITE_READONLY: 8,
  SQLITE_INTERRUPT: 9,
  SQLITE_IOERR: 10,
  SQLITE_CORRUPT: 11,
  SQLITE_NOTFOUND: 12,
  SQLITE_FULL: 13,
  SQLITE_CANTOPEN: 14,
  SQLITE_PROTOCOL: 15,
  SQLITE_EMPTY: 16,
  SQLITE_SCHEMA: 17,
  SQLITE_TOOBIG: 18,
  SQLITE_CONSTRAINT: 19,
  SQLITE_MISMATCH: 20,
  SQLITE_MISUSE: 21,
  SQLITE_NOLFS: 22,
  SQLITE_AUTH: 23,
  SQLITE_FORMAT: 24,
  SQLITE_RANGE: 25,
  SQLITE_NOTADB: 26,
  SQLITE_NOTICE: 27,
  SQLITE_WARNING: 28,
  SQLITE_ERROR_MISSING_COLLSEQ: 257,
  SQLITE_BUSY_RECOVERY: 261,
  SQLITE_LOCKED_SHAREDCACHE: 262,
  SQLITE_READONLY_RECOVERY: 264,
  SQLITE_IOERR_READ: 266,
  SQLITE_CORRUPT_VTAB: 267,
  SQLITE_CANTOPEN_NOTEMPDIR: 270,
  SQLITE_CONSTRAINT_CHECK: 275,
  SQLITE_AUTH_USER: 279,
  SQLITE_NOTICE_RECOVER_WAL: 283,
  SQLITE_WARNING_AUTOINDEX: 284,
  SQLITE_ERROR_RETRY: 513,
  SQLITE_ABORT_ROLLBACK: 516,
  SQLITE_BUSY_SNAPSHOT: 517,
  SQLITE_LOCKED_VTAB: 518,
  SQLITE_READONLY_CANTLOCK: 520,
  SQLITE_IOERR_SHORT_READ: 522,
  SQLITE_CORRUPT_SEQUENCE: 523,
  SQLITE_CANTOPEN_ISDIR: 526,
  SQLITE_CONSTRAINT_COMMITHOOK: 531,
  SQLITE_NOTICE_RECOVER_ROLLBACK: 539,
  SQLITE_ERROR_SNAPSHOT: 769,
  SQLITE_BUSY_TIMEOUT: 773,
  SQLITE_READONLY_ROLLBACK: 776,
  SQLITE_IOERR_WRITE: 778,
  SQLITE_CORRUPT_INDEX: 779,
  SQLITE_CANTOPEN_FULLPATH: 782,
  SQLITE_CONSTRAINT_FOREIGNKEY: 787,
  SQLITE_NOTICE_RBU: 795,
  SQLITE_ERROR_RESERVESIZE: 1025,
  SQLITE_READONLY_DBMOVED: 1032,
  SQLITE_IOERR_FSYNC: 1034,
  SQLITE_CANTOPEN_CONVPATH: 1038,
  SQLITE_CONSTRAINT_FUNCTION: 1043,
  SQLITE_ERROR_KEY: 1281,
  SQLITE_READONLY_CANTINIT: 1288,
  SQLITE_IOERR_DIR_FSYNC: 1290,
  SQLITE_CANTOPEN_DIRTYWAL: 1294,
  SQLITE_CONSTRAINT_NOTNULL: 1299,
  SQLITE_ERROR_UNABLE: 1537,
  SQLITE_READONLY_DIRECTORY: 1544,
  SQLITE_IOERR_TRUNCATE: 1546,
  SQLITE_CANTOPEN_SYMLINK: 1550,
  SQLITE_CONSTRAINT_PRIMARYKEY: 1555,
  SQLITE_IOERR_FSTAT: 1802,
  SQLITE_CONSTRAINT_TRIGGER: 1811,
  SQLITE_IOERR_UNLOCK: 2058,
  SQLITE_CONSTRAINT_UNIQUE: 2067,
  SQLITE_IOERR_RDLOCK: 2314,
  SQLITE_CONSTRAINT_VTAB: 2323,
  SQLITE_IOERR_DELETE: 2570,
  SQLITE_CONSTRAINT_ROWID: 2579,
  SQLITE_IOERR_BLOCKED: 2826,
  SQLITE_CONSTRAINT_PINNED: 2835,
  SQLITE_IOERR_NOMEM: 3082,
  SQLITE_CONSTRAINT_DATATYPE: 3091,
  SQLITE_IOERR_ACCESS: 3338,
  SQLITE_IOERR_CHECKRESERVEDLOCK: 3594,
  SQLITE_IOERR_LOCK: 3850,
  SQLITE_IOERR_CLOSE: 4106,
  SQLITE_IOERR_DIR_CLOSE: 4362,
  SQLITE_IOERR_SHMOPEN: 4618,
  SQLITE_IOERR_SHMSIZE: 4874,
  SQLITE_IOERR_SHMLOCK: 5130,
  SQLITE_IOERR_SHMMAP: 5386,
  SQLITE_IOERR_SEEK: 5642,
  SQLITE_IOERR_DELETE_NOENT: 5898,
  SQLITE_IOERR_MMAP: 6154,
  SQLITE_IOERR_GETTEMPPATH: 6410,
  SQLITE_IOERR_CONVPATH: 6666,
  SQLITE_IOERR_VNODE: 6922,
  SQLITE_IOERR_AUTH: 7178,
  SQLITE_IOERR_BEGIN_ATOMIC: 7434,
  SQLITE_IOERR_COMMIT_ATOMIC: 7690,
  SQLITE_IOERR_ROLLBACK_ATOMIC: 7946,
  SQLITE_IOERR_DATA: 8202,
  SQLITE_IOERR_CORRUPTFS: 8458,
  SQLITE_IOERR_IN_PAGE: 8714,
  SQLITE_IOERR_BADKEY: 8970,
  SQLITE_IOERR_CODEC: 9226
};

// node_modules/reylo/src/query-error.js
class DatabaseError extends Error {
  constructor(message, cause, fields) {
    super(message, { cause });
    Object.assign(this, fields);
  }
}
Object.defineProperty(DatabaseError.prototype, "name", { value: "QueryError", writable: true, configurable: true });
var record = (e) => typeof e === "object" && e !== null ? e : undefined;
function readSqliteError(error) {
  const read = sqliteError(error);
  if (!read)
    return;
  return new DatabaseError(read.message, error, { code: read.code, errcode: read.errcode, ...sqliteNames(read.errcode, read.message) });
}
var byNumber;
var SQLITE_NAME = /^SQLITE_[A-Z_]+$/;
function sqliteError(error) {
  const e = record(error);
  if (!e || typeof e.message !== "string")
    return;
  let message = e.message;
  const codes = [];
  let named = false;
  const name = (v) => {
    if (typeof v !== "string" || !SQLITE_NAME.test(v))
      return;
    named = true;
    const code = SQLITE_CODES[v];
    if (code !== undefined)
      codes.push(code);
  };
  name(e.extendedCode);
  name(e.code);
  if (typeof e.errcode === "number" && e.code === "ERR_SQLITE_ERROR")
    codes.push(e.errcode);
  if (typeof e.rawCode === "number")
    codes.push(e.rawCode);
  if (typeof e.errno === "number" && named)
    codes.push(e.errno);
  if (named && typeof e.code === "string" && message.startsWith(`${e.code}: `))
    message = message.slice(e.code.length + 2);
  const wasm = typeof e.resultCode === "number" ? /^SQLITE_[A-Z_]+: sqlite3 result code \d+: ([\s\S]*)$/.exec(message) : null;
  if (wasm) {
    message = wasm[1];
    codes.push(e.resultCode);
  }
  if (!named && !codes.length) {
    const tail = /^(?:D1_ERROR: )?([\s\S]*): (SQLITE_[A-Z_]+)(?: \(extended: (SQLITE_[A-Z_]+)\))?$/.exec(message);
    const turso = e.code === "GenericFailure" ? /^(?:prepare|step) failed: (?:Runtime error: )?([\s\S]*?)(?: \((\d+)\))?$/.exec(message) : null;
    if (tail) {
      message = tail[1];
      name(tail[3]);
      name(tail[2]);
    } else if (turso) {
      message = turso[1];
      if (turso[2])
        codes.push(Number(turso[2]));
    } else
      return;
  }
  const errcode = codes.find((c) => c > 255) ?? codes[0];
  byNumber ??= new Map(Object.entries(SQLITE_CODES).map(([name2, code]) => [code, name2]));
  return { code: errcode === undefined ? undefined : byNumber.get(errcode), errcode, message };
}
function sqliteNames(errcode, message) {
  const names = {};
  let m;
  if (errcode !== undefined && (errcode & 255) === SQLITE_CODES.SQLITE_CONSTRAINT) {
    if (m = /^UNIQUE constraint failed: index '([\s\S]*)'$/.exec(message))
      names.constraint = m[1];
    else if (m = /^(?:UNIQUE|NOT NULL) constraint failed: ([\s\S]+)$/.exec(message)) {
      const columns = m[1].split(", ").map((c) => /^([^.]+)\.([\s\S]+)$/.exec(c));
      const table = columns[0]?.[1];
      if (columns.every((c) => c && c[1] === table)) {
        names.table = table;
        names.columns = columns.map((c) => c[2]);
      }
    } else if (m = /^CHECK constraint failed: ([\s\S]*)$/.exec(message))
      names.constraint = m[1];
    else if (m = /^cannot store \S+ value in \S+ column ([^.]+)\.([\s\S]+)$/.exec(message)) {
      names.table = m[1];
      names.columns = [m[2]];
    }
  }
  return { table: names.table, columns: names.columns, constraint: names.constraint };
}

// node_modules/reylo/src/empty-statements.js
var SPACING = /[ \t\n\f\r]/;
function withoutEmptyStatements(sql, migration) {
  if (migration !== undefined && sql.includes("\x00"))
    throw new Error(`reylo: migration ${migration}: SQL can't contain a NUL character`);
  let out = "";
  let from = 0;
  let empty = true;
  const head = [];
  let moduleDepth = 0;
  let k = 0;
  while (k < sql.length) {
    const c = sql[k];
    if (c === "-" && sql[k + 1] === "-") {
      const end = sql.indexOf(`
`, k);
      k = end < 0 ? sql.length : end;
    } else if (c === "/" && sql[k + 1] === "*") {
      const end = sql.indexOf("*/", k + 2);
      k = end < 0 ? sql.length : end + 2;
    } else if (SPACING.test(c)) {
      k++;
    } else if (c === ";" && moduleDepth === 0) {
      if (!empty)
        out += sql.slice(from, k + 1);
      from = k + 1;
      empty = true;
      head.length = 0;
      k++;
    } else {
      empty = false;
      if (c === "'" || c === '"' || c === "`" || c === "[") {
        const close = c === "[" ? "]" : c;
        let end = sql.indexOf(close, k + 1);
        while (close !== "]" && end >= 0 && sql[end + 1] === close)
          end = sql.indexOf(close, end + 2);
        if (end < 0)
          return sql;
        k = end + 1;
      } else if (migration !== undefined && /[A-Za-z_\x80-\uFFFF]/.test(c) && c !== "\uFEFF") {
        const start = k;
        k++;
        while (k < sql.length && /[A-Za-z0-9_$\x80-\uFFFF]/.test(sql[k]))
          k++;
        if (head.length < 6)
          head.push(sql.slice(start, k).toUpperCase());
      } else if (migration !== undefined && c === "(" && (moduleDepth || /^(?:EXPLAIN (?:QUERY PLAN )?)?CREATE VIRTUAL TABLE(?: |$)/.test(head.join(" ")))) {
        moduleDepth++;
        k++;
      } else if (c === ")" && moduleDepth) {
        moduleDepth--;
        k++;
      } else if (migration !== undefined && /[?:@$#]/.test(c)) {
        const param = /^(?:\?\d*|[:@$#](?:::)*[A-Za-z0-9_$\x80-\uFFFF](?:[A-Za-z0-9_$\x80-\uFFFF]|::)*(?:\([^)\x09-\x0d ]*\))?)/.exec(sql.slice(k));
        if (param && !moduleDepth)
          throw new Error(`reylo: migration ${migration} has an unbound SQLite parameter '${param[0]}': write a literal value or explicit NULL instead`);
        k += param?.[0].length ?? 1;
      } else {
        k++;
      }
    }
  }
  if (!empty)
    out += sql.slice(from);
  return out;
}

// node_modules/reylo/src/decode-sqlite.js
var statements = /* @__PURE__ */ new WeakMap;
var KEPT = 500;
function statementFor(db, text, typed, proto) {
  const keep = typeof db.maxWriteReplicationIndex !== "function";
  let kept = statements.get(db);
  if (!kept && keep)
    statements.set(db, kept = /* @__PURE__ */ new Map);
  const key = `${typed ? "n" : "b"}${proto ? "p" : ""}:${text}`;
  const found = kept?.get(key);
  if (found)
    return found;
  const st = db.prepare(text);
  let exact = false;
  if (!keep && typeof st.raw === "function")
    st.raw(true);
  else if (proto && typeof st.pluck === "function" && typeof st.raw === "function")
    st.raw(true);
  if (typeof st.setReadBigInts === "function") {
    st.setReadBigInts(true);
    if (typeof st.setReturnArrays === "function")
      st.setReturnArrays(false);
    exact = true;
  } else if (typeof st.safeIntegers === "function") {
    st.safeIntegers(!typed);
    exact = !typed;
  }
  const entry = { st, exact, kept: keep };
  if (!kept)
    return entry;
  if (kept.size >= KEPT)
    kept.delete(kept.keys().next().value);
  kept.set(key, entry);
  return entry;
}
function runSyncSqlite(db, text, values, columns) {
  const entry = statementFor(db, text, everyColumnTyped(columns), hasProto(columns));
  if (entry.kept)
    return runStatement(entry, values, columns);
  try {
    return runStatement(entry, values, columns);
  } finally {
    entry.st.close?.();
  }
}
function byPosition(rows, columns, driver) {
  const build = rowOf(columns?.length === rows[0].length ? namesInResult(columns.map(([name]) => name), driver()) : driver());
  return rows.map(build);
}
function libsqlRows(rows, columns, driver) {
  const n = columns?.length;
  if (!n || !rows.length || rows[0].length !== n)
    return rows;
  const declared = columns.map(([name]) => name);
  const build = rowOf(driver ? namesInResult(declared, driver) : declared);
  return rows.map((row) => build(row));
}
function runStatement({ st, exact }, values, columns) {
  if (reader(st) === false) {
    st.run(...values);
    return [];
  }
  const all = st.all(...values);
  if (!Array.isArray(all))
    return Promise.resolve(all).then((rows2) => normalize(rows2, columns, { exact }));
  let rows = all;
  if (rows.length && Array.isArray(rows[0]))
    rows = byPosition(rows, columns, () => st.columns().map((c) => c.name));
  return normalize(rows, columns, { exact });
}
function reader(st) {
  try {
    return st.reader;
  } catch {
    return;
  }
}
function hasProto(columns) {
  return columns?.some(([name]) => name === "__proto__") ?? false;
}
function everyColumnTyped(columns) {
  return columns !== undefined && columns.length > 0 && !columns.some(([, kind]) => kind === "unknown" || kind === "int|float" || kind.split("|").includes("int8"));
}
async function runTurso(db, text, values, columns) {
  const typed = everyColumnTyped(columns);
  const st = await db.prepare(text);
  try {
    if (typeof st.safeIntegers === "function")
      st.safeIntegers(!typed);
    if (typeof st.raw === "function")
      st.raw(true);
    const rows = await st.all(...values);
    const objects = rows.length && Array.isArray(rows[0]) ? byPosition(rows, columns, () => st.columns().map((c) => c.name)) : rows;
    return normalize(objects, columns, { exact: !typed });
  } finally {
    if (typeof st.close === "function")
      st.close();
  }
}
function runDurableObject(sql, text, values, columns) {
  return normalize(sql.exec(withoutEmptyStatements(text), ...values).toArray(), columns);
}
function runSqliteWasm(db, text, values, columns) {
  const st = db.prepare(text);
  try {
    if (values.length)
      st.bind(values);
    const rows = [];
    while (st.step())
      rows.push(st.get([]));
    return rows.length ? normalize(byPosition(rows, columns, () => st.getColumnNames()), columns, { rounds: false }) : rows;
  } finally {
    st.finalize();
  }
}
function runSqlJs(db, text, values, columns) {
  const st = db.prepare(text);
  try {
    if (values.length)
      st.bind(values);
    const rows = [];
    while (st.step())
      rows.push(st.get(null, { useBigInt: true }));
    return rows.length ? normalize(byPosition(rows, columns, () => st.getColumnNames()), columns, { exact: true }) : rows;
  } finally {
    st.free();
  }
}
var ROUNDED = 9223372036854776000;
var DIGITS = /^[+-]?\d+$/;
function plansOf(columns, exact, rounds) {
  let byWay = columnPlans.get(columns);
  if (byWay === undefined)
    columnPlans.set(columns, byWay = []);
  const way = (exact ? 2 : 0) + (rounds ? 1 : 0);
  return byWay[way] ??= lastOfEach(columns).map(([name, kind]) => plan(name, kind, exact, rounds));
}
var columnPlans = /* @__PURE__ */ new WeakMap;
function plan(name, kind, exact, rounds) {
  if (kind === "bool")
    return { name, big: (v) => truth(v, name), num: (v) => truth(v, name), str: (v) => truth(v, name), blob: () => refuseTruth(name, "a BLOB") };
  if (kind === "json")
    return { name, big: (v) => exactInteger(v, name), num: undefined, str: (v) => JSON.parse(v) };
  const kinds = kind.split("|");
  const refuse = (v) => refuseClass(name, kinds, v);
  const any = kinds.includes("unknown");
  const texts = any || kinds.includes("text");
  const numbers = any || kinds.some((k) => k === "int" || k === "float" || k === "int8");
  const blob = any || kinds.includes("bytes") ? undefined : refuse;
  if (kind === "int8")
    return { name, big: (v) => v, num: exact ? refuse : (v) => Number.isInteger(v) ? bigInteger(v, name) : refuse(v), str: (v) => DIGITS.test(v) ? BigInt(v) : refuse(v), blob };
  if (kind === "text")
    return { name, big: String, num: undefined, str: undefined, blob };
  if (kind === "int")
    return { name, big: (v) => exactInteger(v, name), num: rounds ? (v) => Math.abs(v) > ROUNDED ? v : exactInteger(v, name) : undefined, str: (v) => DIGITS.test(v) ? exactInteger(BigInt(v), name) : refuse(v), blob };
  const digits = (v) => DIGITS.test(v) ? exactInteger(BigInt(v), name) : texts ? v : refuse(v);
  const str = numericOnly(kinds) || numbers && !texts ? digits : texts ? undefined : refuse;
  if (rounds && (any || kinds.includes("int")))
    return { name, big: (v) => exactInteger(v, name), num: (v) => Number.isInteger(v) && Math.abs(v) > Number.MAX_SAFE_INTEGER && Math.abs(v) <= ROUNDED ? mayBeRounded(v, name) : v, str, blob };
  if (!numbers && !texts)
    return { name, big: refuse, num: refuse, str, blob };
  return { name, big: (v) => exactInteger(v, name), num: undefined, str, blob };
}
function mayBeRounded(v, column) {
  throw new DecodeError(`Column "${column}" holds ${v}, a whole number past \xB1(2^53 - 1), which may be an INTEGER the driver already rounded, or a REAL: Reylo refuses it rather than return a value that may be rounded. Cast it in the statement, to text (cast(${column} as text)) to read an INTEGER exactly, or to real (cast(${column} as real)) to read a number.`);
}
var TYPE_NAMES = { int: "number", float: "number", int8: "bigint", text: "string", bytes: "Uint8Array" };
function refuseClass(column, kinds, v) {
  const type = [...new Set(kinds.map((k) => TYPE_NAMES[k] ?? k))].join(" | ");
  const held = typeof v === "string" ? `the text ${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}\u2026` : v)}` : typeof v === "number" || typeof v === "bigint" ? `the number ${v}` : `a BLOB of ${byteLength(v)} byte${byteLength(v) === 1 ? "" : "s"}`;
  throw new DecodeError(`Column "${column}" is typed ${type} and holds ${held}: outside a STRICT table SQLite stores a value of any type in any column, and Reylo refuses one its type does not allow rather than return it. Replace the value, or read what the column holds with cast(${column} as text).`);
}
function byteLength(v) {
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v))
    return v.byteLength;
  return Array.isArray(v) ? v.length : 0;
}
function numericOnly(kinds) {
  return kinds.every((k) => k === "int" || k === "float") || kinds.length === 3 && kinds.includes("int") && kinds.includes("float") && kinds.includes("text");
}
function normalize(rows, columns, { exact = false, rounds = !exact, d1 = false } = {}) {
  if (!Array.isArray(rows) || !rows.length)
    return Array.isArray(rows) ? rows : [];
  if (hasProto(columns) && !Object.hasOwn(rows[0], "__proto__"))
    throw new DecodeError(`This client cannot return a column named __proto__: it builds each row by assigning each name, which sets the object's prototype and loses the value. Give the column an alias in the statement.`);
  const plans = columns ? plansOf(columns, exact, rounds) : Object.keys(rows[0]).map((name) => plan(name, "unknown", exact, rounds));
  const n = plans.length;
  for (const row of rows) {
    if (Object.getPrototypeOf(row) === null)
      Object.setPrototypeOf(row, Object.prototype);
    for (let i = 0;i < n; i++) {
      const p = plans[i];
      const v = row[p.name];
      if (v === null || v === undefined)
        continue;
      const w = normalized(p, v, d1);
      if (w !== v)
        row[p.name] = w;
    }
  }
  return rows;
}
function normalized(p, v, d1) {
  if (v === null)
    return v;
  switch (typeof v) {
    case "bigint":
      return p.big(v);
    case "number":
      return p.num ? p.num(v) : v;
    case "string":
      return p.str ? p.str(v) : v;
    case "object":
      if (p.blob)
        p.blob(v);
      if (!(v instanceof Uint8Array) && (v instanceof ArrayBuffer || d1 && Array.isArray(v)))
        return toBytes(v);
      return v;
  }
  return v;
}
function sqliteDecoder(name, kind) {
  const p = plan(name, kind, false, true);
  return (v) => normalized(p, v, false);
}
function numberOrDigits(v, kind, driver) {
  if (typeof v !== "bigint")
    return v;
  if (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER))
    return Number(v);
  if (kind === "int8")
    return String(v);
  const digits = "pass it as a string of digits, which SQLite stores as that integer in an INTEGER column";
  if (driver === "durable-object")
    throw new ParameterError(`A Durable Object's SQL storage binds no BigInt, and ${v} is past 2^53 - 1, where a number stops being exact: ${digits}.`);
  if (driver === "d1")
    throw new ParameterError(`Cloudflare D1 binds no BigInt, and ${v} is past 2^53 - 1, where a number stops being exact: ${digits}.`);
  throw new ParameterError(`sqlite3 binds a BigInt as NULL, and ${v} is past 2^53 - 1, where a number stops being exact: ${digits}, or run the statement on better-sqlite3, node:sqlite or libSQL, which bind a BigInt.`);
}
function refuseInfinities(names, values) {
  values.forEach((v, i) => {
    if (v !== Infinity && v !== -Infinity)
      return;
    throw new ParameterError(`Parameter "${names[i]}" is ${v}, which D1 sends as null: pass a finite number, or run the statement on another SQLite driver.`);
  });
}
async function runSqlite(c, query, bound) {
  const prepared = { query, bound };
  for (const driver of driversOf(query)) {
    const rows = driver.run?.(c, prepared);
    if (rows !== undefined)
      return await rows;
  }
  return;
}
function batchSqlite(c, query) {
  for (const driver of driversOf(query)) {
    const batcher = driver.batch?.(c);
    if (batcher !== undefined)
      return batcher;
  }
  return;
}
var typeAt = (query, names) => (i) => query.inputs?.[names[i]] === undefined ? undefined : kindOf(query, names[i]);
var effectSqliteDriver = {
  label: "the client effect(query, params) from reylo/effect passes",
  run(c, { query, bound: { text, values, names } }) {
    const effect = c[EFFECT_SQL];
    if (effect?.dialect !== "sqlite")
      return;
    const driver = effect.driver;
    if (driver === "d1")
      refuseInfinities(names, values);
    const type = typeAt(query, names);
    const bound = driver === "d1" || driver === "sqlite-do" ? values.map((v, i) => numberOrDigits(v, type(i), driver === "d1" ? "d1" : "durable-object")) : values;
    const options = { exact: effect.exact, d1: driver === "d1" };
    return effect.raw(text, bound).then((result) => {
      const raw = result;
      if (Array.isArray(raw))
        return normalize(raw, query.columns, options);
      if (Array.isArray(raw?.rows))
        return normalize(libsqlRows(raw.rows, query.columns, Array.isArray(raw.columns) ? raw.columns : undefined), query.columns, options);
      return normalize(Array.isArray(raw?.results) ? raw.results : [], query.columns, options);
    });
  }
};
var bunSqliteDriver = {
  label: "unsafe(text, values) as on Bun.sql",
  run: (c, { query, bound }) => typeof c.unsafe === "function" && !isTurso(c) ? c.unsafe(bound.text, bound.values).then((rows) => normalize(rows, query.columns)) : undefined
};
var libsqlDriver = {
  label: "execute({ sql, args }) as on @libsql/client",
  batchLabel: "@libsql/client's Client and Transaction",
  run(c, { query, bound }) {
    if (!isLibsql(c))
      return;
    return c.execute({ sql: bound.text, args: bound.values }).then((result) => libsqlResultRows(query, result));
  },
  batch: (c) => isLibsql(c) && typeof c.batch === "function" ? {
    statement: (p) => ({ statement: { sql: p.bound.text, args: p.bound.values }, readOnly: p.query.readOnly === true }),
    run: (statements2) => c.batch(statements2.map((s) => s.statement), batchMode(statements2)),
    rows: (p, result) => libsqlResultRows(p.query, result)
  } : undefined
};
var isLibsql = (c) => typeof c.unsafe !== "function" && typeof c.execute === "function" && !isTurso(c);
var libsqlResultRows = (query, result) => normalize(libsqlRows(result.rows, query.columns, Array.isArray(result.columns) ? result.columns : undefined), query.columns);
var batchMode = (statements2) => statements2.every((s) => s.readOnly) ? "read" : "write";
var tursoStatement = ({ query, bound: { text, values, names } }, finite) => {
  tursoValues(names, values);
  if (finite)
    values.forEach((v, i) => {
      if (typeof v === "number" && !Number.isFinite(v))
        throw new ParameterError(`Parameter "${names[i]}" is ${v}, which the batch() of Turso's @tursodatabase/database refuses: run this query with .run() inside db.transactionAsync().`);
    });
  return { statement: { sql: text, args: values }, readOnly: query.readOnly === true };
};
var tursoBatcher = (c, finite) => ({
  statement: (p) => tursoStatement(p, finite),
  run: async (statements2) => c.batch(statements2.map((s) => s.statement), { mode: batchMode(statements2), raw: true }),
  rows(p, result) {
    const { rows, columns } = result;
    return normalize(rows.length && Array.isArray(rows[0]) ? byPosition(rows, p.query.columns, () => columns) : rows, p.query.columns);
  }
});
var tursoDriver = {
  label: "prepare(sql) as on Turso's @tursodatabase/database",
  batchLabel: "Turso's @tursodatabase/database",
  run(c, { query, bound: { text, values, names } }) {
    if (!isTurso(c))
      return;
    if (typeof c.reconnect === "function" || typeof c.execute === "function" && typeof c.finish === "function")
      throw new TypeError("Reylo does not run on @tursodatabase/serverless, Turso Cloud's HTTP client. Pass a client from @libsql/client, made with the database's libsql:// URL, or a Drizzle connection over one.");
    tursoValues(names, values);
    return runTurso(c, text, values, query.columns);
  },
  batch: (c) => isTurso(c) && typeof c.batch === "function" && typeof c.reconnect !== "function" && !(typeof c.execute === "function" && typeof c.finish === "function") ? tursoBatcher(c, true) : undefined
};
var sqlitePackageDriver = {
  label: "all(sql, params) as on the sqlite package",
  run(c, { query, bound: { text, values, names } }) {
    if (typeof c.getDatabaseInstance !== "function" || typeof c.unsafe === "function" || typeof c.execute === "function" || isTurso(c))
      return;
    const type = typeAt(query, names);
    return c.all(text, values.map((v, i) => numberOrDigits(v, type(i), "sqlite3"))).then((rows) => normalize(rows, query.columns));
  }
};
var sqlite3Driver = {
  label: "all(sql, params) as on sqlite3",
  run(c, { query, bound: { text, values, names } }) {
    if (typeof c.getDatabaseInstance === "function" || typeof c.all !== "function" || typeof c.exec !== "function" || typeof c.unsafe === "function" || typeof c.execute === "function" || isTurso(c))
      return;
    const type = typeAt(query, names);
    const bound = values.map((v, i) => numberOrDigits(v, type(i), "sqlite3"));
    return new Promise((resolve, reject) => c.all(text, bound, (error, rows) => error ? reject(error) : resolve(rows))).then((rows) => normalize(rows, query.columns));
  }
};
var isD1Like = (c) => typeof c.prepare === "function" && typeof c.unsafe !== "function" && typeof c.execute !== "function" && !(typeof c.all === "function" && typeof c.exec === "function") && typeof c.getDatabaseInstance !== "function" && !isTurso(c) && !isSyncSqlite(c) && !isDurableObjectSql(c);
function d1Statement(statement, { query, bound: { values, names } }) {
  refuseInfinities(names, values);
  const type = typeAt(query, names);
  return statement.bind(...values.map((v, i) => numberOrDigits(v, type(i), "d1")));
}
var d1Rows = (query, result) => normalize(result.results, query.columns, { d1: true });
var d1Driver = {
  label: "prepare(sql) as on Cloudflare D1",
  batchLabel: "Cloudflare D1's database and sessions",
  run(c, prepared) {
    if (!isD1Like(c))
      return;
    const { query, bound } = prepared;
    const statement = c.prepare(bound.text);
    if (typeof statement.first === "function")
      return d1Statement(statement, prepared).all().then((r) => d1Rows(query, r));
    if (typeof statement.bind === "function")
      refuseInfinities(bound.names, bound.values);
    return statement.all(...bound.values).then((rows) => normalize(rows, query.columns));
  },
  batch: (c) => isD1Like(c) && typeof c.batch === "function" ? {
    statement(p) {
      const statement = c.prepare(p.bound.text);
      if (typeof statement.first !== "function")
        throw new TypeError("batch() takes Cloudflare D1's database and sessions, whose statements have first(): this client's statements have none.");
      return d1Statement(statement, p);
    },
    run: (statements2) => c.batch(statements2),
    rows: (p, result) => d1Rows(p.query, result)
  } : undefined
};
var durableObjectDriver = {
  label: "exec(sql, ...values) as on a Durable Object's ctx.storage.sql",
  atOnce: (c) => isDurableObjectSql(c),
  runSync: (c, { query, bound: { text, values, names } }) => runDurableObject(c, text, values.map((v, i) => numberOrDigits(v, typeAt(query, names)(i), "durable-object")), query.columns)
};
var sqliteWasmDriver = {
  label: "prepare(sql) as on the oo1 Database of @sqlite.org/sqlite-wasm",
  atOnce: (c) => isSyncSqlite(c) && isSqliteWasm(c),
  runSync(c, { query, bound: { text, values, names } }) {
    return runSqliteWasm(c, text, sqliteWasmValues(c, names, values), query.columns);
  }
};
var sqlJsDriver = {
  label: "prepare(sql) as on sql.js",
  atOnce(c) {
    if (!isSyncSqlite(c) || !isSqlJs(c))
      return false;
    if (!sqlJsCurrent(c))
      throw new TypeError(`This sql.js binds a BigInt as its text and throws SQLite's errors with no code, which .try() could not tell apart: reylo takes sql.js ${SQLJS_MIN} or later.`);
    return true;
  },
  runSync(c, { query, bound: { text, values, names } }) {
    return runSqlJs(c, text, values, query.columns);
  }
};
var syncSqliteDriver = {
  label: "prepare(sql) as on better-sqlite3, node:sqlite, bun:sqlite and Turso's compat Database",
  atOnce: (c) => isSyncSqlite(c) && !isSqliteWasm(c) && !isSqlJs(c),
  runSync(c, { query, bound: { text, values, names } }) {
    if (typeof c.maxWriteReplicationIndex === "function" && typeof c.sync !== "function") {
      tursoValues(names, values);
    }
    return runSyncSqlite(c, text, values, query.columns);
  },
  batch: (c) => isSyncSqlite(c) && typeof c.maxWriteReplicationIndex === "function" && typeof c.sync !== "function" && typeof c.batch === "function" ? tursoBatcher(c, false) : undefined,
  batchLabel: "Turso's compat Database"
};
function tursoValues(names, values) {
  values.forEach((v, i) => {
    if (v === 2 ** 63)
      throw new ParameterError(`Parameter "${names[i]}" is 2^63 (9223372036854775808), which Turso's engine binds as 2^63 - 1 (9223372036854775807), so it would store another number.`);
  });
}
function sqliteWasmValues(db, names, values) {
  values.forEach((v, i) => {
    if (typeof v === "number" && Number.isInteger(v) && (v >= 2 ** 63 || v < -(2 ** 63)) && !sqliteWasmExact(db))
      throw new ParameterError(`Parameter "${names[i]}" is ${v}, a whole number past 2^63, which this SQLite Wasm binds as a 64-bit integer that wraps around, so it would store another number: SQLite Wasm ${SQLITE_WASM_EXACT} and later bind it as a REAL.`);
  });
  return values;
}
var SQLITE_WASM_EXACT = "3.55.0";
var sqliteWasmChecked = /* @__PURE__ */ new WeakMap;
function sqliteWasmExact(db) {
  let exact = sqliteWasmChecked.get(db);
  if (exact === undefined) {
    const st = db.prepare("select typeof(?)");
    try {
      st.bind([2 ** 63]);
      st.step();
      exact = st.get([])[0] === "real";
    } finally {
      st.finalize();
    }
    sqliteWasmChecked.set(db, exact);
  }
  return exact;
}
function isSqliteWasm(c) {
  return c != null && typeof c.prepare === "function" && typeof c.selectObjects === "function";
}
function isSqlJs(c) {
  return c != null && typeof c.prepare === "function" && typeof c.getRowsModified === "function";
}
var SQLJS_MIN = "1.17.0";
var sqlJsChecked = /* @__PURE__ */ new WeakMap;
function sqlJsCurrent(db) {
  let current = sqlJsChecked.get(db);
  if (current !== undefined)
    return current;
  const st = db.prepare("select typeof(?)");
  try {
    st.bind([BigInt(0)]);
    st.step();
    current = st.get()[0] === "integer";
  } finally {
    st.free();
  }
  if (current) {
    try {
      db.prepare("select from").free();
    } catch (e) {
      current = e.code === "SQLITE_ERROR";
    }
  }
  sqlJsChecked.set(db, current);
  return current;
}
function isSyncSqlite(c) {
  return c != null && typeof c.prepare === "function" && (typeof c.batch !== "function" || typeof c.maxWriteReplicationIndex === "function") && typeof c.all !== "function" && typeof c.execute !== "function" && typeof c.unsafe !== "function" && !isTurso(c);
}
function isTurso(c) {
  return typeof c.prepare === "function" && (typeof c.connect === "function" && typeof c.maxWriteReplicationIndex === "function" || typeof c.all === "function" && typeof c.batch === "function");
}
function runSqliteSync(c, query, bound) {
  const prepared = { query, bound };
  for (const driver of driversOf(query))
    if (driver.runSync && driver.atOnce?.(c))
      return driver.runSync(c, prepared);
  throw new TypeError("reylo found no driver of this module's to run on this client, which answers at once.");
}
function answersAtOnce(c, query) {
  return driversOf(query).some((d) => d.atOnce?.(c) === true);
}
function bindSqlite(_query, bound, _run) {
  bound.values.forEach((v, i) => {
    if (typeof v === "bigint" && (v >= 2n ** 63n || v < -(2n ** 63n)))
      throw new ParameterError(`Parameter "${bound.names[i]}" is ${v}, outside the 64-bit integers SQLite holds (-2^63 to 2^63 - 1), so no SQLite driver binds it exactly.`);
  });
  return bound;
}
var sqlite = {
  dialect: "sqlite",
  run: runSqlite,
  batch: batchSqlite,
  runSync: runSqliteSync,
  executeSync,
  answersAtOnce,
  bind: bindSqlite,
  readError: readSqliteError,
  readErrorSync: readSqliteError,
  decoder: sqliteDecoder,
  encode: (_type, _kind, v) => typeof v === "boolean" ? v ? 1 : 0 : v
};

// node_modules/reylo/src/build-time.js
var CANNOT_RUN = "reylo cannot run its engine in this runtime, to analyze a statement or to migrate: the engine is a native program, which needs Node 24 or later, or Bun. On a Durable Object, migrate(ctx.storage) runs the migrations without it.";
function buildTime() {
  const host = globalThis.process;
  const builtin = host?.getBuiltinModule?.bind(host);
  if (!builtin || !host?.cwd)
    throw new Error(CANNOT_RUN);
  const { createRequire } = builtin("node:module");
  const { dirname, join } = builtin("node:path");
  const bases = [join(host.cwd(), "package.json"), ...host.argv?.[1] ? [host.argv[1]] : []];
  for (const base of bases) {
    const require2 = createRequire(base);
    if (typeof require2.resolve !== "function")
      throw new Error(CANNOT_RUN);
    let entry;
    try {
      entry = require2.resolve("reylo");
    } catch (e) {
      const code = e.code;
      if (code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED")
        continue;
      throw e;
    }
    const extension = entry.slice(entry.lastIndexOf("."));
    return require2(join(dirname(entry), `tooling${extension}`)).default;
  }
  throw new Error(`reylo cannot find itself from ${bases.join(" or ")}: install reylo in the project.`);
}

// node_modules/reylo/src/clauses.js
var COLUMN = /* @__PURE__ */ Symbol.for("reylo.column");
var CLAUSE = /* @__PURE__ */ Symbol.for("reylo.clause");
var isClause = (v) => v !== null && typeof v === "object" && CLAUSE in v;
function columnsOf(module) {
  const columns = {};
  if (module.value)
    return columns;
  for (const [name] of module.columns ?? [])
    columns[`$${name}`] = Object.freeze({ [COLUMN]: name });
  return columns;
}
function fragmentStage(clause, counting) {
  const stage = clause[CLAUSE].stage;
  return stage === "where" || stage === "order" && !counting ? stage : undefined;
}
function extendModule(module, clauses) {
  const assembled = clauses[0][CLAUSE].assemble(module, clauses);
  const { composed } = assembled;
  if (!assembled.readOnly)
    return assembled;
  const counting = assembled.cardinality === "one";
  if (composed && !composed.clauses.some((c) => fragmentStage(c, counting)))
    return assembled;
  return { ...assembled, readOnly: false };
}

// node_modules/reylo/src/json-schema.js
function cloneJson(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}
function put(o, key, value) {
  Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
}
function withDefaults(schema, value) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema))
    return value;
  const s = schema;
  let out = value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const o = { ...value };
    const properties = s.properties ?? {};
    for (const [key, sub] of Object.entries(properties)) {
      if (!holds(o, key) && sub !== null && typeof sub === "object" && "default" in sub)
        put(o, key, cloneJson(sub.default));
    }
    const patterns = Object.entries(s.patternProperties ?? {}).map(([p, sub]) => [regex(p), sub]);
    for (const key of Object.keys(o)) {
      if (!written(o[key]))
        continue;
      let named = false;
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        named = true;
        o[key] = withDefaults(properties[key], o[key]);
      }
      for (const [re, sub] of patterns) {
        if (re.test(key)) {
          named = true;
          o[key] = withDefaults(sub, o[key]);
        }
      }
      if (!named && s.additionalProperties !== undefined)
        o[key] = withDefaults(s.additionalProperties, o[key]);
    }
    if (s.dependentSchemas && typeof s.dependentSchemas === "object") {
      for (const [key, sub] of Object.entries(s.dependentSchemas))
        if (holds(o, key))
          for (const [k, v] of Object.entries(withDefaults(sub, o)))
            put(o, k, v);
    }
    out = o;
  } else if (Array.isArray(value)) {
    const a = [...value];
    const prefix = Array.isArray(s.prefixItems) ? s.prefixItems : [];
    prefix.forEach((sub, i) => {
      if (i >= a.length && sub !== null && typeof sub === "object" && "default" in sub && a.length === i)
        a.push(cloneJson(sub.default));
    });
    for (let i = 0;i < a.length; i++)
      a[i] = withDefaults(i < prefix.length ? prefix[i] : s.items ?? true, a[i]);
    out = a;
  }
  if (Array.isArray(s.allOf))
    for (const sub of s.allOf)
      out = withDefaults(sub, out);
  if (s.if !== undefined) {
    const branch = check(s.if, out, "", [], false) ? s.then : s.else;
    if (branch !== undefined)
      out = withDefaults(branch, out);
  }
  return out;
}
function validate(schema, value) {
  const failures = [];
  check(schema, value, "", failures);
  return failures[0];
}
function check(schema, value, path, out, asserted = true) {
  const evaluated = /* @__PURE__ */ new Set;
  if (schema === true)
    return evaluated;
  if (schema === false)
    return fail(out, path, "no value is allowed here");
  if (schema === null || typeof schema !== "object" || Array.isArray(schema))
    return evaluated;
  const s = schema;
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => is(t, value)))
      return fail(out, path, `must be ${types.join(" or ")}, got ${kind(value)}`);
    if (asserted && typeof value === "number" && !Number.isSafeInteger(value) && Math.abs(value) <= 2 ** 64 && Number.isInteger(value) && !types.some((t) => t !== "integer" && is(t, value))) {
      return fail(out, path, `must be integer, and ${BigInt(value)} is ${value < 0 ? "below -(2^53 - 1)" : "past 2^53 - 1"}, where a number stops being exact, so pass it as a BigInt`);
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => equal(e, value)))
    return fail(out, path, `must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if ("const" in s && !equal(s.const, value))
    return fail(out, path, `must be ${JSON.stringify(s.const)}`);
  if (typeof value === "number" || typeof value === "bigint") {
    if (typeof s.multipleOf === "number" && !multiple(value, s.multipleOf))
      return fail(out, path, `must be a multiple of ${s.multipleOf}`);
    if (typeof s.maximum === "number" && value > s.maximum)
      return fail(out, path, `must be at most ${bound(s.maximum)}`);
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum)
      return fail(out, path, `must be less than ${bound(s.exclusiveMaximum)}`);
    if (typeof s.minimum === "number" && value < s.minimum)
      return fail(out, path, `must be at least ${bound(s.minimum)}`);
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum)
      return fail(out, path, `must be more than ${bound(s.exclusiveMinimum)}`);
  }
  if (typeof value === "string") {
    if (typeof s.maxLength === "number" || typeof s.minLength === "number") {
      let length = 0;
      for (const _ of value)
        length++;
      if (typeof s.maxLength === "number" && length > s.maxLength)
        return fail(out, path, `must be at most ${s.maxLength} characters long`);
      if (typeof s.minLength === "number" && length < s.minLength)
        return fail(out, path, `must be at least ${s.minLength} characters long`);
    }
    if (typeof s.pattern === "string" && !regex(s.pattern).test(value))
      return fail(out, path, `must match the pattern ${s.pattern}`);
    if (typeof s.format === "string" && !format(s.format, value))
      return fail(out, path, `must be a ${s.format}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.maxItems === "number" && value.length > s.maxItems)
      return fail(out, path, `must have at most ${s.maxItems} items`);
    if (typeof s.minItems === "number" && value.length < s.minItems)
      return fail(out, path, `must have at least ${s.minItems} items`);
    if (s.uniqueItems === true) {
      const pair = duplicate(value);
      if (pair)
        return fail(out, path, `must have no two equal items (${pair[0]} and ${pair[1]})`);
    }
    const prefix = Array.isArray(s.prefixItems) ? s.prefixItems : [];
    for (let i = 0;i < Math.min(prefix.length, value.length); i++)
      if (!check(prefix[i], item(value[i]), `${path}/${i}`, out, asserted))
        return;
    if (s.items !== undefined) {
      for (let i = prefix.length;i < value.length; i++)
        if (!check(s.items, item(value[i]), `${path}/${i}`, out, asserted))
          return;
    }
    if (s.contains !== undefined) {
      let matched = 0;
      let counted = 0;
      for (let i = 0;i < value.length; i++) {
        if (check(s.contains, item(value[i]), path, [], asserted))
          matched++;
        if (check(s.contains, item(value[i]), path, [], false))
          counted++;
      }
      const min = typeof s.minContains === "number" ? s.minContains : 1;
      if (matched < min)
        return fail(out, path, min === 1 ? "must contain an item that matches its `contains` schema" : `must contain at least ${min} items that match its \`contains\` schema`);
      if (typeof s.maxContains === "number" && counted > s.maxContains)
        return fail(out, path, `must contain at most ${s.maxContains} items that match its \`contains\` schema`);
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const o = value;
    const keys = writtenKeys(o);
    if (typeof s.maxProperties === "number" && keys.length > s.maxProperties)
      return fail(out, path, `must have at most ${s.maxProperties} keys`);
    if (typeof s.minProperties === "number" && keys.length < s.minProperties)
      return fail(out, path, `must have at least ${s.minProperties} keys`);
    const has = (key) => holds(o, key);
    if (Array.isArray(s.required)) {
      for (const key of s.required)
        if (!has(key))
          return fail(out, path, `must have the key "${key}"`);
    }
    if (s.dependentRequired && typeof s.dependentRequired === "object") {
      for (const [key, needs] of Object.entries(s.dependentRequired)) {
        if (has(key)) {
          for (const need of needs)
            if (!has(need))
              return fail(out, path, `must have the key "${need}" beside "${key}"`);
        }
      }
    }
    const properties = s.properties ?? {};
    const patterns = Object.entries(s.patternProperties ?? {}).map(([p, sub]) => [regex(p), sub]);
    for (const key of keys) {
      const at = `${path}/${pointer(key)}`;
      let named = false;
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        named = true;
        if (!check(properties[key], o[key], at, out, asserted))
          return;
      }
      for (const [re, sub] of patterns) {
        if (re.test(key)) {
          named = true;
          if (!check(sub, o[key], at, out, asserted))
            return;
        }
      }
      if (named)
        evaluated.add(key);
      else if (s.additionalProperties !== undefined) {
        if (!check(s.additionalProperties, o[key], at, out, asserted))
          return s.additionalProperties === false ? fail(out, at, `is a key the schema does not allow`, true) : undefined;
        evaluated.add(key);
      }
      if (s.propertyNames !== undefined && !check(s.propertyNames, key, at, [], asserted))
        return fail(out, at, `is a key whose name the schema does not allow`);
    }
    if (s.dependentSchemas && typeof s.dependentSchemas === "object") {
      for (const [key, sub] of Object.entries(s.dependentSchemas)) {
        if (!has(key))
          continue;
        const e = check(sub, value, path, out, asserted);
        if (!e)
          return;
        e.forEach((k) => evaluated.add(k));
      }
    }
  }
  if (Array.isArray(s.allOf)) {
    for (const sub of s.allOf) {
      const e = check(sub, value, path, out, asserted);
      if (!e)
        return;
      e.forEach((k) => evaluated.add(k));
    }
  }
  if (Array.isArray(s.anyOf)) {
    let any = false;
    for (const sub of s.anyOf) {
      const e = check(sub, value, path, [], asserted);
      if (e) {
        any = true;
        e.forEach((k) => evaluated.add(k));
      }
    }
    if (!any)
      return fail(out, path, "must match one of its `anyOf` schemas");
  }
  if (Array.isArray(s.oneOf)) {
    const matches = s.oneOf.filter((sub) => check(sub, value, path, [], false));
    if (matches.length !== 1)
      return fail(out, path, matches.length === 0 ? "must match one of its `oneOf` schemas" : "must match only one of its `oneOf` schemas, and matches more");
    const e = check(matches[0], value, path, out, asserted);
    if (!e)
      return;
    e.forEach((k) => evaluated.add(k));
  }
  if (s.not !== undefined && check(s.not, value, path, [], false))
    return fail(out, path, "must not match its `not` schema");
  if (s.if !== undefined) {
    const e = check(s.if, value, path, [], false);
    const branch = e ? s.then : s.else;
    if (e)
      e.forEach((k) => evaluated.add(k));
    if (branch !== undefined) {
      const b = check(branch, value, path, out, asserted);
      if (!b)
        return;
      b.forEach((k) => evaluated.add(k));
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const o = value;
    if (s.unevaluatedProperties === false) {
      for (const key of Object.keys(o))
        if (written(o[key]) && !evaluated.has(key))
          return fail(out, `${path}/${pointer(key)}`, "is a key the schema does not allow");
    }
    if (s.unevaluatedProperties === true) {
      for (const key of Object.keys(o))
        if (written(o[key]))
          evaluated.add(key);
    }
  }
  return evaluated;
}
var bound = (n) => Number.isInteger(n) && !Number.isSafeInteger(n) ? BigInt(n).toString() : String(n);
function fail(out, path, message, replace = false) {
  if (replace)
    out.length = 0;
  out.push({ path, message });
  return;
}
function is(type, v) {
  switch (type) {
    case "null":
      return v === null;
    case "boolean":
      return typeof v === "boolean";
    case "number":
      return typeof v === "number" && Number.isFinite(v) || typeof v === "bigint";
    case "integer":
      return typeof v === "number" && Number.isInteger(v) || typeof v === "bigint";
    case "string":
      return typeof v === "string";
    case "array":
      return Array.isArray(v);
    case "object":
      return v !== null && typeof v === "object" && !Array.isArray(v);
    default:
      return false;
  }
}
function kind(v) {
  if (v === null)
    return "null";
  if (Array.isArray(v))
    return "an array";
  if (typeof v === "number")
    return Number.isInteger(v) ? "an integer" : "a number";
  if (typeof v === "bigint")
    return "an integer, a BigInt";
  if (typeof v === "object")
    return "an object";
  return `a ${typeof v}`;
}
function equal(a, b) {
  if (a === b)
    return true;
  if (typeof a === "bigint" && typeof b === "number" || typeof a === "number" && typeof b === "bigint")
    return a == b;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object")
    return false;
  if (Array.isArray(a) !== Array.isArray(b))
    return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length)
      return false;
    for (let i = 0;i < a.length; i++)
      if (!equal(item(a[i]), item(b[i])))
        return false;
    return true;
  }
  const ka = writtenKeys(a);
  const kb = writtenKeys(b);
  return ka.length === kb.length && ka.every((k) => holds(b, k) && equal(a[k], b[k]));
}
var written = (v) => v !== undefined && typeof v !== "function" && typeof v !== "symbol";
var holds = (o, key) => Object.prototype.hasOwnProperty.call(o, key) && written(o[key]);
var item = (v) => written(v) ? v : null;
var writtenKeys = (o, keys = Object.keys(o)) => keys.filter((key) => written(o[key]));
function duplicate(values) {
  const n = values.length;
  if (n < 16)
    return scan(values, 0, n);
  const start = 2;
  const early = scan(values, 0, n, start);
  if (early)
    return early;
  try {
    return indexedDuplicate(values, start);
  } catch (error) {
    if (error !== unordered)
      throw error;
    return scan(values, start, n);
  }
}
var unordered = /* @__PURE__ */ Symbol();
function checkRead(o, key) {
  try {
    const property = Object.getOwnPropertyDescriptor(o, key);
    if (property ? !property.get : !(key in o))
      return;
  } catch {}
  throw unordered;
}
function indexedDuplicate(values, start) {
  const n = values.length;
  const keys = /* @__PURE__ */ new Map;
  const checked = /* @__PURE__ */ new Map;
  function names(o) {
    let result = keys.get(o);
    if (!result) {
      let own;
      let count;
      try {
        own = Object.keys(o);
        count = Object.getOwnPropertyNames(o).length;
      } catch {
        throw unordered;
      }
      if (count !== own.length)
        throw unordered;
      for (const k of own)
        checkRead(o, k);
      const nested = (k) => o[k] !== null && typeof o[k] === "object" ? 1 : 0;
      result = writtenKeys(o, own).sort((a, b) => nested(a) - nested(b) || (a < b ? -1 : a > b ? 1 : 0));
      keys.set(o, result);
    }
    return result;
  }
  function compare(a, b, depth) {
    if (a === b)
      return 0;
    if (a === null)
      return -1;
    if (b === null)
      return 1;
    if (typeof a === "number" || typeof a === "bigint") {
      if (typeof b !== "number" && typeof b !== "bigint")
        return -1;
      if (Number.isNaN(a)) {
        if (!Number.isNaN(b))
          return -1;
        if (depth)
          throw unordered;
        return 0;
      }
      if (Number.isNaN(b))
        return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    }
    if (typeof b === "number" || typeof b === "bigint")
      return 1;
    if (typeof a !== typeof b)
      return typeof a < typeof b ? -1 : 1;
    if (typeof a === "string" && typeof b === "string")
      return a < b ? -1 : 1;
    if (typeof a === "boolean")
      return a ? 1 : -1;
    if (depth > 128)
      throw unordered;
    if (Array.isArray(a)) {
      if (!Array.isArray(b))
        return -1;
      if (a.length !== b.length)
        return a.length - b.length;
      const left = checked.get(a) ?? 0;
      const right = checked.get(b) ?? 0;
      let order2 = 0;
      let i = 0;
      for (;i < a.length && !order2; i++) {
        if (i >= left)
          checkRead(a, i);
        if (i >= right)
          checkRead(b, i);
        order2 = compare(item(a[i]), item(b[i]), depth + 1);
      }
      if (i > left)
        checked.set(a, i);
      if (i > right)
        checked.set(b, i);
      return order2;
    }
    if (Array.isArray(b))
      return 1;
    const ka = names(a);
    const kb = names(b);
    if (ka.length !== kb.length)
      return ka.length - kb.length;
    for (let i = 0;i < ka.length; i++) {
      const k = ka[i];
      if (k !== kb[i])
        return k < kb[i] ? -1 : 1;
      const order2 = compare(a[k], b[k], depth + 1);
      if (order2)
        return order2;
    }
    return 0;
  }
  const order = (i, j) => compare(item(values[i]), item(values[j]), 0);
  const match = (i, j) => order(i, j) === 0 && equal(item(values[i]), item(values[j]));
  const end = Math.min(16, Math.floor(Math.sqrt(n)));
  for (let i = start;i < end; i++)
    checkRead(values, i);
  for (let i = start;i < end; i++)
    for (let j = i + 1;j < end; j++)
      if (match(i, j))
        return scan(values, start, n);
  const positions = Array.from({ length: n - start }, (_, i) => {
    if (i + start >= end)
      checkRead(values, i + start);
    return i + start;
  });
  positions.sort(order);
  let pair;
  for (let k = 1;k < positions.length; k++) {
    const i = positions[k - 1];
    const j = positions[k];
    if ((!pair || i < pair[0]) && match(i, j))
      pair = [i, j];
  }
  return pair;
}
function scan(values, start, end, stopAt = end) {
  for (let i = start;i < stopAt; i++)
    for (let j = i + 1;j < end; j++)
      if (equal(item(values[i]), item(values[j])))
        return [i, j];
  return;
}
function multiple(value, of) {
  if (typeof value === "number" && !Number.isFinite(value) || !Number.isFinite(of) || of === 0)
    return false;
  const [v, ve] = typeof value === "bigint" ? [value, 0] : decimal(value);
  const [o, oe] = decimal(of);
  const e = Math.min(ve, oe);
  return v * 10n ** BigInt(ve - e) % (o * 10n ** BigInt(oe - e)) === 0n;
}
function decimal(n) {
  const [mantissa, exponent = "0"] = String(n).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return [BigInt(whole + fraction), Number(exponent) - fraction.length];
}
var regexes = /* @__PURE__ */ new Map;
function regex(pattern) {
  let re = regexes.get(pattern);
  if (re)
    return re;
  try {
    re = new RegExp(pattern, "u");
  } catch (unicode) {
    try {
      re = new RegExp(pattern);
    } catch {
      throw unicode;
    }
  }
  regexes.set(pattern, re);
  return re;
}
function pointer(key) {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}
var DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
var TIME2 = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:z|([+-])(\d{2}):(\d{2}))$/i;
function date(v) {
  const m = DATE.exec(v);
  if (!m)
    return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1];
}
function time(v) {
  const m = TIME2.exec(v);
  if (!m)
    return false;
  const [h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (h > 23 || mi > 59 || s > 60)
    return false;
  if (m[4] && (Number(m[5]) > 23 || Number(m[6]) > 59))
    return false;
  if (s === 60) {
    const offset = m[4] ? (m[4] === "+" ? 1 : -1) * (Number(m[5]) * 60 + Number(m[6])) : 0;
    const utc = ((h * 60 + mi - offset) % 1440 + 1440) % 1440;
    return utc === 23 * 60 + 59;
  }
  return true;
}
function format(name, v) {
  switch (name) {
    case "date":
      return date(v);
    case "time":
      return time(v);
    case "date-time": {
      const t = v.search(/[tT ]/);
      return t === 10 && date(v.slice(0, 10)) && time(v.slice(11));
    }
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
    case "email":
      return email(v);
    case "ipv4":
      return /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(v);
    case "ipv6":
      return ipv6(v);
    case "uri":
      return uri(v);
    case "hostname":
      return hostname(v);
    case "regex":
      try {
        new RegExp(v, "u");
        return true;
      } catch {
        return false;
      }
    default:
      return true;
  }
}
var ATOM = "[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+";
var DOT_STRING = new RegExp(`^${ATOM}(?:\\.${ATOM})*$`);
var QUOTED = /^"(?:[\x20\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"$/;
var LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
function email(v) {
  const at = v.lastIndexOf("@");
  if (at < 1)
    return false;
  const local = v.slice(0, at);
  const domain = v.slice(at + 1);
  if (!(DOT_STRING.test(local) || QUOTED.test(local)))
    return false;
  if (domain.startsWith("[") && domain.endsWith("]")) {
    const literal = domain.slice(1, -1);
    return /^ipv6:/i.test(literal) ? ipv6(literal.slice(5)) : format("ipv4", literal);
  }
  return domain.length <= 255 && domain.split(".").every((label) => label.length <= 63 && LABEL.test(label));
}
var UNRESERVED = "A-Za-z0-9\\-._~";
var SUB_DELIMS = "!$&'()*+,;=";
var PCT = "%[0-9A-Fa-f]{2}";
var PCHAR = `(?:[${UNRESERVED}${SUB_DELIMS}:@]|${PCT})`;
var URI = new RegExp(`^([A-Za-z][A-Za-z0-9+.-]*):(?://([^/?#]*))?((?:/|${PCHAR})*)(?:\\?((?:${PCHAR}|[/?])*))?(?:#((?:${PCHAR}|[/?])*))?$`);
var USERINFO = new RegExp(`^(?:[${UNRESERVED}${SUB_DELIMS}:]|${PCT})*$`);
var REG_NAME = new RegExp(`^(?:[${UNRESERVED}${SUB_DELIMS}]|${PCT})*$`);
function uri(v) {
  const m = URI.exec(v);
  if (!m)
    return false;
  const authority = m[2];
  if (authority === undefined)
    return !(m[3] ?? "").startsWith("//");
  const at = authority.lastIndexOf("@");
  if (at >= 0 && !USERINFO.test(authority.slice(0, at)))
    return false;
  const hostport = authority.slice(at + 1);
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close < 0)
      return false;
    const literal = hostport.slice(1, close);
    const ok = /^v[0-9a-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/i.test(literal) || ipv6(literal);
    return ok && /^(?::\d*)?$/.test(hostport.slice(close + 1));
  }
  const colon = hostport.lastIndexOf(":");
  const host = colon >= 0 ? hostport.slice(0, colon) : hostport;
  if (colon >= 0 && !/^\d*$/.test(hostport.slice(colon + 1)))
    return false;
  return REG_NAME.test(host);
}
function hostname(v) {
  if (v.length === 0 || v.length > 253)
    return false;
  return v.split(".").every((label) => {
    if (label.length === 0 || label.length > 63 || !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label))
      return false;
    if (label.slice(2, 4) !== "--")
      return true;
    if (label.slice(0, 2).toLowerCase() !== "xn")
      return false;
    const u = punycode(label.slice(4).toLowerCase());
    return u !== undefined && uLabel(u);
  });
}
var VIRAMA = /* @__PURE__ */ new Set([2381, 2509, 2637, 2765, 2893, 3021, 3149, 3277, 3387, 3388, 3405, 3530, 3642, 3770, 3972, 4153, 4154, 5908, 5909, 5940, 6098, 6752, 6980, 7082, 7083, 7154, 7155, 11647, 43014, 43052, 43204, 43347, 43456, 43766, 44013, 68159, 69702, 69744, 69759, 69817, 69939, 69940, 70080, 70197, 70378, 70477, 70722, 70850, 71103, 71231, 71350, 71467, 71737, 71997, 71998, 72160, 72244, 72263, 72345, 72767, 73028, 73029, 73111, 73537, 73538]);
var DISALLOWED = /* @__PURE__ */ new Set([1600, 2042, 12334, 12335, 12337, 12338, 12339, 12340, 12341, 12347]);
var JOINING = /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Nko}\p{Script=Mongolian}\p{Script=Mandaic}\p{Script=Manichaean}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Sogdian}]/u;
function uLabel(label) {
  const cps = [...label];
  if (cps.length === 0 || /^\p{M}/u.test(label) || label.slice(2, 4) === "--")
    return false;
  const at = (i) => cps[i] ?? "";
  for (let i = 0;i < cps.length; i++) {
    const c = cps[i].codePointAt(0);
    if (DISALLOWED.has(c))
      return false;
    switch (c) {
      case 183:
        if (at(i - 1) !== "l" || at(i + 1) !== "l")
          return false;
        break;
      case 885:
        if (!/\p{Script=Greek}/u.test(at(i + 1)))
          return false;
        break;
      case 1523:
      case 1524:
        if (!/\p{Script=Hebrew}/u.test(at(i - 1)))
          return false;
        break;
      case 12539:
        if (!cps.some((x) => x !== "\u30FB" && /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(x)))
          return false;
        break;
      case 8205:
        if (!VIRAMA.has(at(i - 1).codePointAt(0) ?? -1))
          return false;
        break;
      case 8204: {
        if (VIRAMA.has(at(i - 1).codePointAt(0) ?? -1))
          break;
        let before = i - 1;
        while (before >= 0 && /\p{Mn}/u.test(at(before)))
          before--;
        let after = i + 1;
        while (after < cps.length && /\p{Mn}/u.test(at(after)))
          after++;
        if (!(JOINING.test(at(before)) && JOINING.test(at(after))))
          return false;
        break;
      }
    }
  }
  const arabic = cps.some((x) => /[\u0660-\u0669]/.test(x));
  const extended = cps.some((x) => /[\u06F0-\u06F9]/.test(x));
  return !(arabic && extended);
}
function punycode(input) {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  const delimiter = input.lastIndexOf("-");
  const output = delimiter > 0 ? [...input.slice(0, delimiter)].map((c) => c.codePointAt(0)) : [];
  if (output.some((c) => c >= 128))
    return;
  let n = 128, i = 0, bias = 72;
  const adapt = (delta, points, first) => {
    delta = first ? Math.floor(delta / damp) : delta >> 1;
    delta += Math.floor(delta / points);
    let k = 0;
    while (delta > (base - tMin) * tMax >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    return k + Math.floor((base - tMin + 1) * delta / (delta + skew));
  };
  const digit = (c) => /[a-z]/.test(c) ? c.charCodeAt(0) - 97 : /[0-9]/.test(c) ? c.charCodeAt(0) - 22 : -1;
  let pos = delimiter > 0 ? delimiter + 1 : 0;
  if (pos >= input.length && delimiter <= 0)
    return;
  while (pos < input.length) {
    const old = i;
    let w = 1;
    for (let k = base;; k += base) {
      if (pos >= input.length)
        return;
      const d = digit(input[pos++]);
      if (d < 0)
        return;
      i += d * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (d < t)
        break;
      w *= base - t;
      if (!Number.isSafeInteger(i) || !Number.isSafeInteger(w))
        return;
    }
    bias = adapt(i - old, output.length + 1, old === 0);
    n += Math.floor(i / (output.length + 1));
    i %= output.length + 1;
    if (n > 1114111)
      return;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}
function ipv6(v) {
  if (!/^[0-9a-f:.]+$/i.test(v) || v.includes(":::"))
    return false;
  const halves = v.split("::");
  if (halves.length > 2)
    return false;
  const groups = (h) => h === "" ? [] : h.split(":");
  const parts = halves.flatMap(groups);
  const last = parts[parts.length - 1] ?? "";
  const v4 = last.includes(".");
  if (v4 && !format("ipv4", last))
    return false;
  const words = parts.length + (v4 ? 1 : 0);
  if (parts.slice(0, v4 ? -1 : undefined).some((g) => !/^[0-9a-f]{1,4}$/i.test(g)))
    return false;
  return halves.length === 2 ? words < 8 : words === 8;
}

// node_modules/reylo/src/rows.js
function rowsOf(type, members) {
  const record = type.kind === "struct" ? type : type.kind === "array" && type.element.type.kind === "struct" ? type.element.type : undefined;
  const fields = (record ? namedFields(record) : []).map((f, k) => ({ name: f.name, type: f.type, written: members[k]?.written ?? "", nullable: f.nullable === true, optional: f.optional === true, ...members[k]?.schema === undefined ? {} : { schema: members[k].schema } }));
  return { one: type.kind === "struct", fields };
}
var TWO_63 = BigInt(2) ** BigInt(63);
var INTEGERS = {
  int2: [BigInt(-32768), BigInt(32767)],
  int4: [BigInt(-2147483648), BigInt(2147483647)],
  int8: [-TWO_63, TWO_63 - BigInt(1)],
  integer: [-TWO_63, TWO_63 - BigInt(1)]
};
function prepareRows(name, type, value, dialect, inserted) {
  const fail = (message) => {
    throw new ParameterError(`Parameter "${name}": ${message}`);
  };
  if (value === undefined || value === null)
    fail(type.one ? "pass one object, whose keys the column list names." : "pass an array of objects, whose keys the column list names; an empty array inserts nothing.");
  const rows = type.one ? [value] : Array.isArray(value) ? value : fail(`pass an array of objects, one per row; got ${describe(value)}.`);
  const known = new Map(type.fields.map((f) => [f.name, f]));
  let present;
  let first = -1;
  const out = [];
  rows.forEach((row, i) => {
    const where = type.one ? "" : `row ${i + 1}: `;
    if (row === null || typeof row !== "object" || Array.isArray(row) || row instanceof Date)
      fail(`${where}each row is an object whose keys the column list names; got ${describe(row)}.`);
    const r = row;
    for (const key of Object.keys(r)) {
      if (!known.has(key) && r[key] !== undefined)
        fail(`${where}the column list names no key "${key}" (it names ${type.fields.map((f) => `"${f.name}"`).join(", ")}).`);
    }
    const keys2 = /* @__PURE__ */ new Set;
    const written = {};
    const put = (name2, value2) => void Object.defineProperty(written, name2, { value: value2, writable: true, enumerable: true, configurable: true });
    for (const f of type.fields) {
      const v = given(r, f.name);
      if (v === undefined) {
        if (!f.optional)
          fail(`${where}"${f.name}" is ${f.written} not null, and the row leaves it out.`);
        continue;
      }
      keys2.add(f.name);
      if (v === null) {
        if (!f.nullable)
          fail(`${where}"${f.name}" is ${f.written} not null, and the row gives null${f.optional ? `; leave the key out for the column's default` : ""}.`);
        put(f.name, null);
        continue;
      }
      const checked = check2(f.type, f.written, v, dialect, (message) => fail(`${where}"${f.name}" ${message}`));
      if (f.schema !== undefined) {
        const filled = withDefaults(f.schema, checked);
        const failure = validate(f.schema, filled);
        if (failure)
          fail(`${where}"${f.name}"${failure.path ? ` at ${failure.path}` : ""} ${failure.message}.`);
        put(f.name, jsonMember(f, filled, dialect, (message) => fail(`${where}"${f.name}" ${message}`)));
      } else
        put(f.name, jsonMember(f, checked, dialect, (message) => fail(`${where}"${f.name}" ${message}`)));
    }
    if (inserted) {
      if (present === undefined) {
        present = keys2;
        first = i;
      } else {
        const differ = type.fields.find((f) => present.has(f.name) !== keys2.has(f.name));
        if (differ)
          fail(`row ${i + 1} ${keys2.has(differ.name) ? "gives" : "leaves out"} "${differ.name}", which row ${first + 1} ${keys2.has(differ.name) ? "leaves out" : "gives"}. Every row of one call gives the same keys, since one insert writes them all and a key left out takes its column's default: give "${differ.name}" in every row, or in none.`);
      }
    }
    out.push(written);
  });
  const keys = present ?? new Set(type.fields.map((f) => f.name));
  if (inserted && !type.fields.some((f) => keys.has(f.name)))
    fail("every key is left out, so the insert would name no column; give one at least.");
  const shaped = type.one ? out[0] : out;
  return { value: dialect === "postgres" ? shaped : writeJson(shaped, dialect, fail), present: keys };
}
function jsonMember(f, v, dialect, fail) {
  return dialect !== "postgres" && f.type.kind === "json" ? new RawJson(writeJson(v, dialect, fail)) : v;
}
function thrown(e) {
  if (e instanceof Error)
    return e.message;
  try {
    return String(e);
  } catch {
    return `a thrown ${typeof e}`;
  }
}
function jsonElement(v, index, written, fail) {
  const key = String(index);
  const of = written.replace(/\s*\[\s*\]\s*$/, "");
  let text;
  try {
    text = writeJson({ [key]: v }, "postgres", (message) => fail(`is ${message}`));
  } catch (e) {
    if (e instanceof ParameterError)
      throw e;
    return fail(`is ${of}, which holds a JSON value: ${thrown(e)}.`);
  }
  if (text === undefined || text === "{}")
    return fail(`is ${of}, which holds a JSON value; got ${describe(v)}.`);
  const element = text.slice(`{${JSON.stringify(key)}:`.length, -1);
  if (element.startsWith("["))
    fail(`is a JSON array, which an element of ${written} can't be: Postgres reads it as one more dimension of the array. Pass the array as one value of a jsonb column, or wrap it in an object.`);
  return element === "null" ? null : new RawJson(element);
}
function wholeText(t, v) {
  const element = t.element.type;
  const json = columnKind(element, "postgres") === "json";
  const quote = (text) => `"${text.replace(/["\\]/g, "\\$&")}"`;
  return `{${v.map((e) => e === null || e === undefined ? "NULL" : json ? quote(writeJson(e, "postgres", (message) => {
    throw new ParameterError(message);
  })) : Array.isArray(e) ? wholeText(t, e) : quote(Object.is(e, -0) ? "-0" : String(e))).join(delimiterOf(element) ?? ",")}}`;
}
function check2(type, written, v, dialect, fail) {
  switch (type.kind) {
    case "json":
      try {
        if (typeof v !== "bigint" && JSON.stringify(v, (_key, x) => typeof x === "bigint" ? 0 : x) === undefined)
          fail(`is ${written}, which holds a JSON value; got ${describe(v)}.`);
      } catch (e) {
        fail(`is ${written}, which holds a JSON value: ${thrown(e)}.`);
      }
      return v;
    case "literal":
      return check2(asList(type), written, v, dialect, fail);
    case "enum":
      if (type.type.kind === "string") {
        const labels = type.values.map((l) => l.value);
        if (typeof v === "string" && labels.includes(v))
          return v;
        return fail(`is the enum ${type.label ?? written}, one of ${labels.map((l) => JSON.stringify(l)).join(", ")}; got ${describe(v)}.`);
      }
      return check2(type.type, written, v, dialect, fail);
    case "array":
      if (dialect === "postgres" && ["lseg", "polygon"].includes(columnKind(type, dialect)))
        return postgresLiteral(type, v, (message) => fail(`is ${message}`));
      if (columnKind(type, dialect).endsWith("[]")) {
        if (!Array.isArray(v))
          return fail(`is ${written}, an array; got ${describe(v)}.`);
        const element = written.replace(/\s*\[\s*\]\s*$/, "");
        const kind = columnKind(type.element.type, dialect);
        const whole = dialect === "postgres" && holdsWholeArrays(type);
        const never = type.element.type.kind === "never";
        return v.map((e, i) => {
          if (e === null && !never)
            return null;
          const at = (message) => fail(`element ${i + 1} ${message}`);
          if (never)
            return check2(type.element.type, element, e, dialect, at);
          if (whole) {
            const checked = check2(type.element.type, element, e, dialect, at);
            const inner = type.element.type;
            return Array.isArray(checked) && inner.kind === "array" ? wholeText(inner, checked) : checked;
          }
          if (dialect === "postgres" && kind === "json")
            return jsonElement(e, i, written, at);
          const level = dialect === "postgres" && Array.isArray(e) && isLevel(kind, e);
          return check2(level ? type : type.element.type, level ? written : element, e, dialect, at);
        });
      }
      break;
    case "struct":
      if (dialect === "postgres")
        return postgresLiteral(type, v, (message) => fail(`is ${message}`));
      return v;
    case "range":
    case "multirange":
      if (dialect === "postgres")
        return postgresLiteral(type, v, (message) => fail(`is ${message}`));
      break;
    case "never":
      return fail(`is ${written}, which holds no value; got ${describe(v)}.`);
    case "map":
    case "unknown":
      if (columnKind(type, dialect) !== "hstore")
        return v;
  }
  return scalar(type, written, v, dialect, fail);
}
function integerRange(type, dialect) {
  if (type.kind !== "integer" || dialect !== "sqlite" && type.bits === undefined)
    return;
  const bits = BigInt(dialect === "sqlite" ? 64 : type.bits);
  return type.unsigned ? [BigInt(0), BigInt(2) ** bits - BigInt(1)] : [-(BigInt(2) ** (bits - BigInt(1))), BigInt(2) ** (bits - BigInt(1)) - BigInt(1)];
}
function scalar(type, written, v, dialect, fail) {
  if (type.kind === "union") {
    const members = Object.is(v, -0) ? [...type.members].sort((a, b) => Number(b.kind === "float") - Number(a.kind === "float")) : type.members;
    for (const member of members) {
      try {
        return scalar(member, written, v, dialect, (message) => {
          throw new TypeError(message);
        });
      } catch {}
    }
    return fail(`is ${written}; got ${describe(v)}.`);
  }
  const kind = columnKind(type, dialect);
  const range = integerRange(type, dialect);
  if (range) {
    const wide = kind === "int8";
    const n = integer(range, wide, written, v, fail, dialect !== "postgres");
    if (!wide && dialect !== "sqlite")
      return Number(n);
    return dialect === "postgres" ? n.toString() : new RawJson(n.toString());
  }
  if (type.kind === "uuid") {
    if (typeof v === "string" && /^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i.test(v))
      return v;
    return fail(`is ${written}, a UUID in hexadecimal; got ${describe(v)}.`);
  }
  switch (kind) {
    case "float": {
      const { nan, infinity } = type.kind === "float" ? type : {};
      if (typeof v !== "number" || Number.isNaN(v) && !nan || Math.abs(v) === Infinity && !infinity) {
        return fail(`is ${written}, ${infinity ? nan ? "a number" : "a number other than NaN" : nan ? "a finite number or NaN" : "a finite number"}; got ${describe(v)}.`);
      }
      if (Number.isFinite(v) && !Object.is(v, -0))
        return v;
      if (dialect === "postgres")
        return postgresLiteral(type, v, fail);
      return new RawJson(Object.is(v, -0) ? "-0e0" : v > 0 ? "9e999" : "-9e999");
    }
    case "decimal":
      return decimal2(type, written, v, fail);
    case "bool":
      if (typeof v === "boolean")
        return v;
      return fail(`is ${written}, true or false; got ${describe(v)}.`);
    case "text": {
      if (type.kind !== "string")
        break;
      if (typeof v !== "string")
        return fail(`is ${written}, a string; got ${describe(v)}.`);
      const n = /\(\s*(\d+)\s*\)/.exec(written)?.[1];
      if (n !== undefined && [...v].length > Number(n))
        fail(`is ${written}, at most ${n} characters; got ${[...v].length}, which the database would refuse or cut.`);
      return v;
    }
    case "vector":
      if (Array.isArray(v) && v.length > 0 && v.every((e) => typeof e === "number" && Number.isFinite(e)))
        return vectorText(v);
      if (typeof v === "string")
        return v;
      return fail(`is ${written}, an array of finite numbers with one at least; got ${describe(v)}.`);
    case "hstore":
      if (v !== null && typeof v === "object")
        return hstoreText(v, (message) => fail(message.replace(/^is an hstore/, `is ${written}`)));
      if (typeof v === "string")
        return v;
      return fail(`is ${written}, an object of its keys whose values are strings or null; got ${describe(v)}.`);
    case "timestamptz":
      if (v instanceof Date)
        return fail(`is ${written}, which takes the instant as a string that names its zone, not a Date: pass date.toISOString() ("2026-10-12T19:06:48.282Z").`);
      if (typeof v === "string" && zoned.test(v.trim()))
        return dialect === "postgres" ? postgresYear(v) : v;
      return fail(`is ${written}, an instant: a string that names its zone ("2026-10-12T19:06:48.282Z", "2026-10-12 19:06:48+09"); got ${describe(v)}, which the server would read in the session's time zone.`);
    case "timestamp":
    case "date":
      if (typeof v === "string")
        return dialect === "postgres" ? postgresYear(v) : v;
      return fail(`is ${written}, a wall-clock reading with no zone, which takes its text ("2026-10-12 19:06:48.282", "2026-10-12"), not a Date: drivers write a Date's time in different zones.${v instanceof Date ? "" : ` Got ${describe(v)}.`}`);
    case "bytes": {
      if (!(v instanceof Uint8Array))
        return fail(`is ${written}, binary data, a Uint8Array; got ${describe(v)}.`);
      const n = /\(\s*(\d+)\s*\)/.exec(written)?.[1];
      if (n !== undefined && v.length > Number(n))
        fail(`is ${written}, at most ${n} bytes; got ${v.length}, which the database would refuse or cut.`);
      let hex = dialect === "postgres" ? "\\x" : "";
      for (const byte of v)
        hex += (byte < 16 ? "0" : "") + byte.toString(16);
      return hex;
    }
    case "interval":
      if (typeof v === "string")
        return postgresInterval(v);
      if (typeof v === "number")
        return v;
      return fail(`is ${written}; got ${describe(v)}.`);
  }
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return v;
  return fail(`is ${written}; got ${describe(v)}.`);
}
function integer(range, digits, written, v, fail, truth = false) {
  let n;
  if (typeof v === "bigint")
    n = v;
  else if (typeof v === "boolean" && truth)
    n = BigInt(v ? 1 : 0);
  else if (typeof v === "number" && Number.isInteger(v)) {
    if (!Number.isSafeInteger(v))
      fail(`is ${written}; ${v} is past 2^53 - 1, where a number stops being exact, so pass it as a BigInt${digits ? " or a string of digits" : ""}.`);
    n = BigInt(v);
  } else if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim()) && digits)
    n = BigInt(v.trim());
  else
    return fail(`is ${written}, an integer; got ${describe(v)}.`);
  if (n < range[0] || n > range[1])
    fail(`is ${written}, from ${range[0]} to ${range[1]}; got ${n}.`);
  return n;
}
var MYSQL_INTEGERS = {
  tinyint: [BigInt(-128), BigInt(127)],
  smallint: INTEGERS.int2,
  int2: INTEGERS.int2,
  mediumint: [BigInt(-8388608), BigInt(8388607)],
  int: INTEGERS.int4,
  integer: INTEGERS.int4,
  int4: INTEGERS.int4,
  bigint: INTEGERS.int8,
  int8: INTEGERS.int8,
  signed: INTEGERS.int8
};
function checkCast(name, written, type, v, dialect) {
  if (v === null || v === undefined)
    return;
  const fail = (message) => {
    throw new ParameterError(`Parameter "${name}" ${message}`);
  };
  if (dialect === "sqlserver")
    return void check2(type, written, v, dialect, fail);
  const base = written.replace(/\s*\(.*$/, "");
  const signed = dialect === "sqlite" ? /int/i.test(base) ? INTEGERS.integer : undefined : MYSQL_INTEGERS[base.replace(/\s*unsigned$/, "") || "bigint"];
  if (signed) {
    const range = dialect === "mysql" && base.endsWith("unsigned") ? [BigInt(0), signed[1] * BigInt(2) + BigInt(1)] : signed;
    integer(range, dialect === "mysql" && range[1] >= INTEGERS.int8[1], written, v, fail, true);
    return;
  }
  if (base === "uuid") {
    scalar({ kind: "uuid" }, written, v, dialect, fail);
    return;
  }
  if (dialect === "mysql" && (base === "date" || base === "time" || base === "datetime" || base === "timestamp")) {
    wallClock(base, written, v, fail);
    return;
  }
  check2(type, written, v, dialect, fail);
}
function wallClock(base, written, v, fail) {
  const example = base === "date" ? `"2026-10-12"` : base === "time" ? `"19:06:48"` : `"2026-10-12 19:06:48.282"`;
  if (typeof v !== "string")
    return void fail(`is ${written}, which takes its text (${example}), not ${describe(v)}${v instanceof Date ? ": drivers write a Date's time in different zones" : ""}.`);
  const s = v.trim();
  const keeps = Number(/\(\s*(\d+)\s*\)/.exec(written)?.[1] ?? (base === "time" ? 0 : 6));
  const m = base === "time" ? /^(-?)(\d{1,3}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(s) : /^(\d{4})-(\d{2})-(\d{2})(?:(?:[T ])(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/.exec(s);
  const ok = (() => {
    if (!m)
      return false;
    if (base === "time")
      return Number(m[2]) <= 838 && Number(m[3]) < 60 && Number(m[4] ?? 0) < 60 && (m[5] ?? "").length <= keeps;
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (month < 1 || month > 12 || day < 1 || day > days)
      return false;
    if (base === "date")
      return m[4] === undefined;
    return Number(m[4] ?? 0) < 24 && Number(m[5] ?? 0) < 60 && Number(m[6] ?? 0) < 60 && (m[7] ?? "").length <= keeps;
  })();
  if (!ok)
    fail(`is ${written}, as text like ${example}${keeps > 0 && base !== "date" ? ` with at most ${keeps} digits after the second's point` : base === "time" ? " with no fraction of a second" : ""}; got ${describe(v)}, which MySQL's CAST would make NULL or change.`);
}
function decimal2(type, written, v, fail) {
  const special = typeof v === "number" ? Number.isFinite(v) ? undefined : String(v) : typeof v === "string" && ["NaN", "Infinity", "-Infinity"].includes(v) ? v : undefined;
  if (special !== undefined) {
    const { nan, infinity } = type.kind === "decimal" ? type : {};
    if (!(special === "NaN" ? nan : infinity))
      return fail(`is ${written}, which holds no ${special === "NaN" ? "NaN" : "infinity"}; got ${special}.`);
    return special;
  }
  let text;
  if (typeof v === "number")
    text = String(v);
  else if (typeof v === "string")
    text = v.trim();
  else if (typeof v === "bigint")
    text = v.toString();
  else
    return fail(`is ${written}, a decimal: a number or a string of its digits; got ${describe(v)}.`);
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!m || m[2] === "" && (m[3] ?? "") === "")
    return fail(`is ${written}, a decimal: a number or a string of its digits; got ${describe(v)}.`);
  const mod = /\(\s*(\d+)\s*(?:,\s*(-?\d+)\s*)?\)/.exec(written);
  if (mod) {
    const precision = Number(mod[1]);
    const scale = Number(mod[2] ?? 0);
    const exponent = Number(m[4] ?? 0);
    let whole = (m[2] ?? "").replace(/^0+/, "");
    let fraction = (m[3] ?? "").replace(/0+$/, "");
    if (exponent > 0) {
      const moved = fraction.slice(0, exponent).padEnd(exponent, "0");
      whole = (whole + moved).replace(/^0+/, "");
      fraction = fraction.slice(exponent);
    } else if (exponent < 0) {
      const digits = whole.padStart(-exponent, "0");
      fraction = (digits.slice(digits.length + exponent) + fraction).replace(/0+$/, "");
      whole = digits.slice(0, digits.length + exponent).replace(/^0+/, "");
    }
    if (fraction.length > scale)
      fail(`is ${written}, which keeps ${scale} digit${scale === 1 ? "" : "s"} after the point, so ${text} would be rounded.`);
    if (whole.length > precision - scale)
      fail(`is ${written}, which holds at most ${precision - scale} digit${precision - scale === 1 ? "" : "s"} before the point; got ${text}.`);
  }
  return typeof v === "bigint" ? v.toString() : v;
}
function variant(text, marks, structured, fields, present) {
  const lists = [...structured.lists].sort((a, b) => b.start - a.start);
  let out = text;
  const moves = [];
  for (const list of lists) {
    const kept = list.entries.filter((_, k) => {
      const f = fields[k];
      return f === undefined || !f.optional || present.has(f.name);
    }).join(", ");
    out = out.slice(0, list.start) + kept + out.slice(list.end);
    moves.push([list.end, kept.length - (list.end - list.start)]);
  }
  const moved = (at) => at + moves.reduce((by, [end, n]) => at >= end ? by + n : by, 0);
  return { text: out, marks: marks?.map(([start, end]) => [moved(start), moved(end)]) };
}

// node_modules/reylo/src/checks.js
var checks = { cloneJson, validate, withDefaults, checkCast, prepareRows, rowsOf, variant };

// node_modules/reylo/src/embedded-migrations.js
var embedded = [{ "name": "20261202182246_init.sql", "sql": `create table meta (
  key text primary key,
  value text not null
);
` }, { "name": "20261202185930_tables.sql", "sql": `create table machines (
  id text primary key,
  one integer not null default 1 unique check (one = 1),
  created_at text not null,
  os text,
  arch text,
  cpu text,
  memory_gb integer
);
create table projects (
  id text primary key,
  repo_key text not null,
  root text not null default '',
  group_name text,
  name text not null,
  upload_id text not null unique,
  shared_id text,
  shared_since text,
  send integer not null default 0,
  send_from text,
  created_at text not null,
  unique (repo_key, root)
);
create table runs (
  id text primary key,
  project_id text not null references projects (id),
  machine_id text not null references machines (id),
  command text not null,
  round integer,
  target_kind text not null,
  pr_number integer,
  branch text,
  base_sha text,
  head_sha text,
  commits integer,
  files_changed integer,
  lines_added integer,
  lines_removed integer,
  files_reviewed integer,
  files_skipped integer,
  wachiman_version text not null,
  provider text not null,
  provider_version text,
  model text,
  effort text,
  profile text,
  credential text not null,
  state text not null,
  pid integer,
  heartbeat_at text,
  stop text,
  risk_level text,
  findings integer,
  cost_usd real not null default 0,
  unknown_cost_calls integer not null default 0,
  started_at text not null,
  ended_at text,
  imported integer not null default 0,
  uploaded_at text
);
create table calls (
  id text primary key,
  run_id text not null references runs (id) on delete cascade,
  seq integer not null,
  operation text not null,
  label text,
  model text,
  state text not null,
  turns integer,
  duration_ms integer,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  cost_usd real,
  cost_known integer,
  terminal_reason text,
  started_at text not null,
  ended_at text,
  uploaded_at text
);
create table run_files (
  run_id text not null references runs (id) on delete cascade,
  path text not null,
  lines_added integer,
  lines_removed integer,
  reviewed integer not null,
  primary key (run_id, path)
);
create table run_findings (
  run_id text not null references runs (id) on delete cascade,
  severity text not null,
  topic text not null,
  count integer not null,
  primary key (run_id, severity, topic)
);
create index calls_run on calls (run_id);
create index runs_head on runs (head_sha);
create index runs_project_started on runs (project_id, started_at);
` }];
var files = { "files": [["20261202182246_init.sql", `create table meta (
  key text primary key,
  value text not null
);
`], ["20261202185930_tables.sql", `create table machines (
  id text primary key,
  one integer not null default 1 unique check (one = 1),
  created_at text not null,
  os text,
  arch text,
  cpu text,
  memory_gb integer
);
create table projects (
  id text primary key,
  repo_key text not null,
  root text not null default '',
  group_name text,
  name text not null,
  upload_id text not null unique,
  shared_id text,
  shared_since text,
  send integer not null default 0,
  send_from text,
  created_at text not null,
  unique (repo_key, root)
);
create table runs (
  id text primary key,
  project_id text not null references projects (id),
  machine_id text not null references machines (id),
  command text not null,
  round integer,
  target_kind text not null,
  pr_number integer,
  branch text,
  base_sha text,
  head_sha text,
  commits integer,
  files_changed integer,
  lines_added integer,
  lines_removed integer,
  files_reviewed integer,
  files_skipped integer,
  wachiman_version text not null,
  provider text not null,
  provider_version text,
  model text,
  effort text,
  profile text,
  credential text not null,
  state text not null,
  pid integer,
  heartbeat_at text,
  stop text,
  risk_level text,
  findings integer,
  cost_usd real not null default 0,
  unknown_cost_calls integer not null default 0,
  started_at text not null,
  ended_at text,
  imported integer not null default 0,
  uploaded_at text
);
create table calls (
  id text primary key,
  run_id text not null references runs (id) on delete cascade,
  seq integer not null,
  operation text not null,
  label text,
  model text,
  state text not null,
  turns integer,
  duration_ms integer,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  cost_usd real,
  cost_known integer,
  terminal_reason text,
  started_at text not null,
  ended_at text,
  uploaded_at text
);
create table run_files (
  run_id text not null references runs (id) on delete cascade,
  path text not null,
  lines_added integer,
  lines_removed integer,
  reviewed integer not null,
  primary key (run_id, path)
);
create table run_findings (
  run_id text not null references runs (id) on delete cascade,
  severity text not null,
  topic text not null,
  count integer not null,
  primary key (run_id, severity, topic)
);
create index calls_run on calls (run_id);
create index runs_head on runs (head_sha);
create index runs_project_started on runs (project_id, started_at);
`]], "lock": `# On a conflict, keep main's and run reylo migrate dev
version: 1
schema: d327dd4a
migrations:
  - name: 20261202182246_init.sql
    checksum: 6b69e543
  - name: 20261202185930_tables.sql
    checksum: c082e5de
`, "schema": `create table meta (
  key text primary key,
  value text not null
);

create table machines (
  id text primary key,
  one integer not null default 1 unique check (one = 1),
  created_at text not null,
  os text,
  arch text,
  cpu text,
  memory_gb integer
);

create table projects (
  id text primary key,
  repo_key text not null,
  root text not null default '',
  group_name text,
  name text not null,
  upload_id text not null unique,
  shared_id text,
  shared_since text,
  send integer not null default 0,
  send_from text,
  created_at text not null,
  unique (repo_key, root)
);

create table runs (
  id text primary key,
  project_id text not null references projects (id),
  machine_id text not null references machines (id),
  command text not null,
  round integer,
  target_kind text not null,
  pr_number integer,
  branch text,
  base_sha text,
  head_sha text,
  commits integer,
  files_changed integer,
  lines_added integer,
  lines_removed integer,
  files_reviewed integer,
  files_skipped integer,
  wachiman_version text not null,
  provider text not null,
  provider_version text,
  model text,
  effort text,
  profile text,
  credential text not null,
  state text not null,
  pid integer,
  heartbeat_at text,
  stop text,
  risk_level text,
  findings integer,
  cost_usd real not null default 0,
  unknown_cost_calls integer not null default 0,
  started_at text not null,
  ended_at text,
  imported integer not null default 0,
  uploaded_at text
);
create index runs_project_started on runs (project_id, started_at);
create index runs_head on runs (head_sha);

create table calls (
  id text primary key,
  run_id text not null references runs (id) on delete cascade,
  seq integer not null,
  operation text not null,
  label text,
  model text,
  state text not null,
  turns integer,
  duration_ms integer,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  cost_usd real,
  cost_known integer,
  terminal_reason text,
  started_at text not null,
  ended_at text,
  uploaded_at text
);
create index calls_run on calls (run_id);

create table run_files (
  run_id text not null references runs (id) on delete cascade,
  path text not null,
  lines_added integer,
  lines_removed integer,
  reviewed integer not null,
  primary key (run_id, path)
);

create table run_findings (
  run_id text not null references runs (id) on delete cascade,
  severity text not null,
  topic text not null,
  count integer not null,
  primary key (run_id, severity, topic)
);
` };

// node_modules/reylo/src/migrate-module-worker.js
var DEPLOY_MODULE = null;

// node_modules/reylo/src/migrate-host.js
class HostFailure extends Error {
  code;
  fields;
  constructor(message, code, fields) {
    super(message);
    this.code = code;
    this.fields = fields;
  }
}
var wasm = () => globalThis.WebAssembly;
var runtime = () => globalThis;
var ABI = 1;
var compiled;
function deployModule() {
  compiled ??= (async () => {
    if (DEPLOY_MODULE === null)
      throw new TypeError("reylo: migrate(client) runs on Node, Bun and Deno, and a Worker can't compile its WebAssembly: run the migrations as the app deploys, with reylo migrate deploy");
    return wasm().compile(DEPLOY_MODULE !== undefined ? await inflate(DEPLOY_MODULE) : await buildTime().migrateModule());
  })();
  compiled.catch(() => compiled = undefined);
  return compiled;
}
async function inflate(base64) {
  const { atob, Blob, DecompressionStream, Response } = runtime();
  const text = atob(base64);
  const zipped = new Uint8Array(text.length);
  for (let i = 0;i < text.length; i++)
    zipped[i] = text.charCodeAt(i);
  const stream = new Blob([zipped]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function instance() {
  const made = await wasm().instantiate(await deployModule(), { reylo: { reylo_now_ms: () => Date.now() } });
  const x = made.exports;
  if (x.reylo_abi() !== ABI)
    throw new Error(`reylo: the deploy's module speaks version ${x.reylo_abi()} of its calls, and this reylo speaks ${ABI}: install reylo again`);
  const { TextEncoder, TextDecoder } = runtime();
  const encoder = new TextEncoder;
  const decoder = new TextDecoder;
  const put = (text) => {
    const bytes = encoder.encode(text);
    const at = x.reylo_alloc(bytes.length);
    new Uint8Array(x.memory.buffer, at, bytes.length).set(bytes);
    return [at, bytes.length];
  };
  const read = (given) => {
    const at = BigInt.asUintN(64, given);
    return decoder.decode(new Uint8Array(x.memory.buffer, Number(at >> 32n), Number(at & 0xffffffffn)));
  };
  return { x, put, read };
}
async function runOnHost(connection, files, command = "deploy") {
  const { x, put, read } = await instance();
  const { setTimeout } = runtime();
  let trapped = false;
  const call = (f) => {
    try {
      return f();
    } catch (e) {
      trapped = true;
      let message = "";
      try {
        message = read(x.reylo_panic());
      } catch {}
      throw new Error(`reylo: the deploy stopped${message ? `: ${message}` : ""}`);
    }
  };
  const handle = call(() => x.reylo_start(...put(JSON.stringify({ command, dialect: connection.dialect, url: connection.url, turso: connection.turso === true, ...files }))));
  try {
    while (call(() => x.reylo_poll(handle)) === 0) {
      const request = JSON.parse(read(call(() => x.reylo_request(handle))));
      let answer;
      try {
        if (request.op === "rows")
          answer = { sets: await connection.rows(request.sql) };
        else if (request.op === "exec")
          answer = (await connection.exec(request.sql), {});
        else if (request.op === "execWith")
          answer = (await connection.execWith(request.sql, request.params), {});
        else if (request.op === "sleep")
          answer = (await new Promise((done) => setTimeout(done, request.ms)), {});
        else
          answer = { error: `reylo: the deploy asked for ${request.op}, which this reylo doesn't answer` };
      } catch (e) {
        answer = { error: e instanceof Error ? e.message : String(e), ...e instanceof HostFailure && { ...e.code !== undefined && { code: e.code }, ...e.fields } };
      }
      call(() => x.reylo_answer(handle, ...put(JSON.stringify(answer))));
    }
    const outcome = JSON.parse(read(call(() => x.reylo_result(handle))));
    if ("error" in outcome)
      throw new Error(`reylo: ${outcome.error}`);
    return outcome;
  } finally {
    if (!trapped)
      x.reylo_end(handle);
    else if (command !== "release")
      await runOnHost(connection, { files: [] }, "release").catch(() => {
        return;
      });
  }
}

// node_modules/reylo/src/migrate-client.js
var has = (c, ...names) => (typeof c === "object" || typeof c === "function") && c !== null && names.every((n) => typeof c[n] === "function");
function isServerClient(c) {
  return isPgPool(c) || isPgClient(c) || isPostgresJs(c) || mysql2Promise(c) !== undefined;
}
var isPgPool = (c) => has(c, "connect", "query") && typeof c.totalCount === "number";
var isPgClient = (c) => has(c, "connect", "query") && typeof c.connectionParameters === "object";
var isPostgresJs = (c) => has(c, "unsafe", "reserve", "begin") && typeof c.commitDistributed !== "function";
function mysql2Promise(c) {
  if (!has(c, "query", "execute") || has(c, "batch"))
    return;
  const client = has(c, "promise") ? c.promise() : c;
  const config = client.pool?.config?.connectionConfig ?? client.connection?.config ?? client.config;
  return typeof config === "object" && config !== null && (("host" in config) || ("socketPath" in config)) ? client : undefined;
}
function shown(scheme, o) {
  const first = (v) => Array.isArray(v) ? v[0] : v;
  const user = first(o.user ?? o.username) ?? "";
  const host = first(o.host) ?? "localhost";
  const port = first(o.port);
  return `${scheme}://${user ? `${encodeURIComponent(String(user))}@` : ""}${host}${port !== undefined && port !== null && port !== "" ? `:${port}` : ""}/${encodeURIComponent(String(o.database ?? o.db ?? ""))}`;
}
var globals = globalThis;
var decoder = new globals.TextDecoder;
function parsed(url) {
  if (typeof url !== "string")
    return;
  try {
    const u = new globals.URL(url);
    return { user: decodeURIComponent(u.username), host: u.hostname, port: u.port, database: decodeURIComponent(u.pathname.slice(1)) };
  } catch {
    return;
  }
}
function pgFailure(e) {
  const err = e;
  let message = String(err.message ?? e);
  if (err.detail)
    message = `${message} (${err.detail})`;
  if (err.hint)
    message = `${message}. ${err.hint}`;
  const field = (name) => {
    const v = err[name] ?? err[`${name}_name`];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  const fields = { constraint: field("constraint"), schema: field("schema"), table: field("table"), column: field("column") };
  return new HostFailure(message, typeof err.code === "string" ? err.code : undefined, Object.values(fields).some((v) => v !== undefined) ? fields : undefined);
}
var text = (v) => v === null || v === undefined ? null : typeof v === "string" ? v : v instanceof Uint8Array ? decoder.decode(v) : String(v);
function once(make) {
  let made;
  return { get: () => made ??= make(), made: () => made };
}
var isSqliteConnection = (c) => has(c, "exec", "prepare");
function rustFloat(n) {
  if (Number.isNaN(n))
    return "NaN";
  if (!Number.isFinite(n))
    return n > 0 ? "inf" : "-inf";
  if (Object.is(n, -0))
    return "-0";
  const s = String(n);
  const e = s.indexOf("e");
  if (e < 0)
    return s;
  const sign = s.startsWith("-") ? "-" : "";
  const [whole, fraction = ""] = s.slice(sign.length, e).split(".");
  const digits = whole + fraction;
  const point = whole.length + Number(s.slice(e + 1));
  if (point <= 0)
    return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length)
    return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}
var sqliteText = (v) => {
  if (typeof v === "number")
    return rustFloat(v);
  const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : v instanceof Uint8Array ? v : null;
  return bytes ? `\\x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}` : text(v);
};
function sqliteFailure(e) {
  const err = e;
  const message = String(err.message ?? e);
  const primary = (n) => typeof n === "number" && (n & 255) === 5;
  const busy = String(err.code).startsWith("SQLITE_BUSY") || primary(err.errcode) || primary(err.errno) || /database is locked|database is busy/i.test(message);
  return new HostFailure(message, busy ? "SQLITE_BUSY" : undefined);
}
async function sqliteRows(db, sql, params = []) {
  const statement = await db.prepare(sql);
  try {
    return await readRows(statement, params);
  } finally {
    await Promise.resolve().then(() => (statement.close ?? statement.finalize)?.call(statement)).catch(() => {});
  }
}
async function readRows(statement, params) {
  if (statement.reader === false) {
    await statement.run(...params);
    return { columns: [], values: [] };
  }
  if (typeof statement.safeIntegers === "function")
    statement.safeIntegers(true);
  else if (typeof statement.setReadBigInts === "function")
    statement.setReadBigInts(true);
  let columns;
  let rows;
  if (Array.isArray(statement.columnNames)) {
    rows = await statement.values(...params) ?? [];
    columns = statement.columnNames;
  } else if (typeof statement.raw === "function") {
    statement.raw(true);
    rows = await statement.all(...params);
    columns = (await statement.columns()).map((c) => c.name);
  } else if (typeof statement.setReturnArrays === "function") {
    statement.setReturnArrays(true);
    rows = await statement.all(...params);
    columns = (await statement.columns()).map((c) => c.name);
  } else {
    const objects = await statement.all(...params);
    columns = objects[0] ? Object.keys(objects[0]) : [];
    rows = objects.map((o) => columns.map((c) => o[c]));
  }
  return { columns, values: rows.map((row) => row.map(sqliteText)) };
}
async function sqliteTaken(db) {
  if (db.inTransaction === true || db.isTransaction === true)
    throw new Error("reylo: the connection is inside a transaction it opened, which the deploy would end: run the migrations outside it, before the transaction begins");
  const turso = await sqliteRows(db, "select turso_version()").then(() => true, (e) => {
    if (/no such function/i.test(String(e?.message)))
      return false;
    throw e;
  });
  const keys = (await sqliteRows(db, "pragma foreign_keys").catch((e) => Promise.reject(sqliteFailure(e)))).values[0]?.[0];
  const file = typeof db.name === "string" ? db.name : typeof db.filename === "string" ? db.filename : typeof db.location === "function" ? db.location() : undefined;
  return {
    connection: {
      dialect: "sqlite",
      url: `sqlite:${file ?? ""}`,
      turso,
      rows: async (sql) => [await sqliteRows(db, sql).catch((e) => Promise.reject(sqliteFailure(e)))],
      exec: async (sql) => void await Promise.resolve().then(() => db.exec(sql)).catch((e) => Promise.reject(sqliteFailure(e))),
      execWith: async (sql, params) => void await sqliteRows(db, sql, params).catch((e) => Promise.reject(sqliteFailure(e)))
    },
    done: async () => {
      if (keys === "0" || keys === "1")
        await Promise.resolve().then(() => db.exec(`pragma foreign_keys = ${keys === "1" ? "on" : "off"}`)).catch(() => {});
    }
  };
}
async function take(c) {
  if (isSqliteConnection(c))
    return sqliteTaken(c);
  if (isPgPool(c) || isPgClient(c)) {
    const pooled = isPgPool(c);
    const quiet = () => {};
    const session = once(async () => {
      const client = pooled ? await c.connect() : c;
      if (pooled)
        client.on("error", quiet);
      if (client.native) {
        if (pooled)
          client.release();
        throw new TypeError("reylo: migrate can't run on pg's native client: pass it a client of pg's own, as new pg.Pool()");
      }
      return client;
    });
    const types = { getTypeParser: () => (v) => v };
    const sets = (result) => (Array.isArray(result) ? result : [result]).filter((r) => Array.isArray(r.fields) && r.fields.length).map((r) => ({ columns: r.fields.map((f) => f.name), values: r.rows.map((row) => row.map(text)) }));
    const options = pooled ? (typeof c.Client === "function" ? new c.Client(c.options).connectionParameters : undefined) ?? { ...c.options ?? {}, ...parsed(c.options?.connectionString) } : c.connectionParameters ?? {};
    return {
      connection: {
        dialect: "postgres",
        url: shown("postgres", options),
        rows: async (sql) => sets(await (await session.get()).query({ text: sql, rowMode: "array", types }).catch((e) => Promise.reject(pgFailure(e)))),
        exec: async (sql) => void await (await session.get()).query({ text: sql, types }).catch((e) => Promise.reject(pgFailure(e))),
        execWith: async (sql, params) => void await (await session.get()).query({ text: sql, values: [...params], types }).catch((e) => Promise.reject(pgFailure(e)))
      },
      done: async () => {
        const client = await session.made()?.catch(() => {
          return;
        });
        if (!client)
          return;
        if (!pooled)
          return;
        const pool = c;
        await new Promise((done) => {
          const timer = globals.setTimeout(() => finish(), 5000);
          const finish = () => {
            globals.clearTimeout(timer);
            pool.removeListener("remove", on);
            done();
          };
          const on = (gone) => gone === client && finish();
          pool.on("remove", on);
          client.release(true);
        });
      }
    };
  }
  if (isPostgresJs(c)) {
    if (!("stats" in c))
      throw new TypeError("reylo: migrate runs on postgres.js 4 or later: postgres.js 3 stops the app's process when a connection closes under a reserved session, so upgrade it to run the migrations on it");
    const transform = c.options?.transform ?? {};
    if (transform.column?.from || transform.row?.from)
      throw new TypeError("reylo: migrate can't run on a postgres.js client whose transform renames columns or changes rows, since the deploy reads its own columns by name: pass it one made without transform, as postgres(url)");
    const session = once(() => c.reserve());
    const sets = (result) => {
      const all = Array.isArray(result) && result.length && Array.isArray(result[0]) && "columns" in result[0] ? result : [result];
      return all.filter((r) => Array.isArray(r.columns) && r.columns.length).map((r) => ({ columns: r.columns.map((col) => col.name), values: Array.from(r, (row) => row.map(text)) }));
    };
    const options = c.options ?? {};
    let lost;
    const ends = (e) => {
      const { code, errno, severity } = e ?? {};
      return errno !== undefined || severity === "FATAL" || severity === "PANIC" || typeof code === "string" && ["CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED"].includes(code);
    };
    const use = async (statement) => {
      if (lost !== undefined)
        throw pgFailure(lost);
      const reserved = await session.get();
      try {
        return await statement(reserved);
      } catch (e) {
        if (ends(e))
          lost = e;
        throw pgFailure(e);
      }
    };
    return {
      connection: {
        dialect: "postgres",
        url: shown("postgres", { user: options.user, host: options.host, port: options.port, database: options.database }),
        rows: (sql) => use(async (reserved) => sets(await reserved.unsafe(sql).simple().raw())),
        exec: (sql) => use(async (reserved) => void await reserved.unsafe(sql).simple()),
        execWith: (sql, params) => use(async (reserved) => void await reserved.unsafe(sql, [...params]))
      },
      done: async () => {
        const reserved = await session.made()?.catch(() => {
          return;
        });
        if (!reserved)
          return;
        if (lost !== undefined)
          return reserved.release();
        await reserved.unsafe("reset all; select pg_advisory_unlock_all()").simple().catch(() => {
          return;
        });
        reserved.release();
      }
    };
  }
  const mysql = mysql2Promise(c);
  if (mysql) {
    const pooled = typeof mysql.getConnection === "function";
    const session = once(async () => {
      const conn = pooled ? await mysql.getConnection() : mysql;
      try {
        const [reply] = await conn.query({ sql: "do 0", ...asWritten }).catch(fail);
        if (((reply?.serverStatus ?? 0) & 1) !== 0)
          throw new HostFailure("the client's session is inside a transaction it opened, which the deploy would end: run the migrations outside it, before the transaction begins");
      } catch (e) {
        if (pooled)
          conn.destroy();
        throw e;
      }
      return conn;
    });
    const config = mysql.pool?.config?.connectionConfig ?? mysql.connection?.config ?? mysql.config ?? {};
    if (typeof config.queryFormat === "function")
      throw new TypeError("reylo: migrate can't run on a mysql2 client with a queryFormat of its own, which would rewrite each migration's SQL: pass it one made without queryFormat");
    const fail = (e) => {
      const err = e;
      return Promise.reject(new HostFailure(err.sqlMessage ?? String(err.message ?? e), typeof err.errno === "number" ? String(err.errno) : undefined));
    };
    const typeCast = (field) => field.string();
    const asWritten = { namedPlaceholders: false };
    return {
      connection: {
        dialect: "mysql",
        url: shown("mysql", config),
        rows: async (sql) => {
          const [rows, fields] = await (await session.get()).query({ sql, rowsAsArray: true, nestTables: false, typeCast, ...asWritten }).catch(fail);
          return Array.isArray(fields) && fields.length ? [{ columns: fields.map((f) => f.name), values: rows.map((row) => row.map(text)) }] : [];
        },
        exec: async (sql) => void await (await session.get()).query({ sql, ...asWritten }).catch(fail),
        execWith: async (sql, params) => {
          const conn = await session.get();
          await conn.execute({ sql, ...asWritten }, [...params]).catch((e) => e?.errno === 1295 ? conn.query({ sql, ...asWritten }, [...params]) : Promise.reject(e)).catch(fail);
        }
      },
      done: async () => {
        const conn = await session.made()?.catch(() => {
          return;
        });
        if (!conn)
          return;
        if (pooled)
          conn.destroy();
      }
    };
  }
  return;
}

// node_modules/reylo/src/migration-text.js
function normalized2(sql) {
  return sql.replace(/\r\n/g, `
`).replace(/[ \t\n\f\r]+$/, "");
}
var SPACING2 = /^[ \t\n\f\r]$/;
var TAG = /^[A-Za-z0-9_]$|^[^\x00-\x7f]$/u;
function canonical(sql) {
  const b = Array.from(sql);
  let out = "";
  let space = false;
  let k = 0;
  const push = (text) => {
    if (space && out !== "")
      out += " ";
    space = false;
    out += text;
  };
  const rest = (from, to = b.length) => b.slice(from, to).join("");
  let bracket;
  while (k < b.length) {
    const c = b[k];
    const [start, written, spaced] = [k, out.length, space];
    if (bracket !== undefined && k > bracket)
      bracket = undefined;
    if (c === "[" && bracket === undefined) {
      const e = b.indexOf("]", k + 1);
      bracket = e < 0 ? undefined : e;
    }
    if (c === "-" && b[k + 1] === "-") {
      const next = b[k + 2];
      if (next !== undefined && next.codePointAt(0) > 32) {
        push(rest(k));
        k = b.length;
        continue;
      }
      let end = k;
      while (end < b.length && b[end] !== `
`)
        end++;
      if (b.slice(k, end).some((ch, j) => ch === "\r" && b[k + j + 1] !== `
`)) {
        push(rest(k));
        k = b.length;
        continue;
      }
      k = end;
      space = true;
    } else if (c === "#") {
      push(rest(k));
      k = b.length;
    } else if (c === "/" && b[k + 1] === "*") {
      let flat;
      for (let j = k + 2;j < b.length - 1; j++) {
        if (b[j] === "*" && b[j + 1] === "/") {
          flat = j + 2;
          break;
        }
      }
      let depth = 0;
      let nested = k;
      while (nested < b.length) {
        if (b[nested] === "/" && b[nested + 1] === "*") {
          depth++;
          nested += 2;
        } else if (b[nested] === "*" && b[nested + 1] === "/") {
          depth--;
          nested += 2;
          if (depth === 0)
            break;
        } else {
          nested++;
        }
      }
      if (flat === undefined || flat !== nested) {
        push(rest(k));
        k = b.length;
      } else if (b[k + 2] === "!") {
        push(rest(k, flat));
        k = flat;
      } else {
        k = flat;
        space = true;
      }
    } else if (SPACING2.test(c)) {
      space = true;
      k++;
    } else if (c === "'" || c === '"' || c === "`") {
      const standard = quotedEnd(b, k, c, false);
      const end = c === "`" || quotedEnd(b, k, c, true) === standard ? standard : b.length;
      push(rest(k, end));
      k = end;
    } else if (c === "$" && (k === 0 || !(TAG.test(b[k - 1]) || b[k - 1] === "$"))) {
      let tagEnd = k + 1;
      while (tagEnd < b.length && TAG.test(b[tagEnd]))
        tagEnd++;
      if (tagEnd < b.length && b[tagEnd] === "$") {
        const tag = rest(k, tagEnd + 1);
        const body = rest(tagEnd + 1);
        const at = body.indexOf(tag);
        const end = at < 0 ? b.length : tagEnd + 1 + Array.from(body.slice(0, at)).length + Array.from(tag).length;
        push(rest(k, end));
        k = end;
      } else {
        push("$");
        k++;
      }
    } else {
      push(c);
      k++;
    }
    if (bracket !== undefined && start < bracket && k > bracket) {
      out = out.slice(0, written);
      space = spaced;
      push(rest(start));
      break;
    }
  }
  return out;
}
function quotedEnd(b, start, q, backslash) {
  let k = start + 1;
  while (k < b.length) {
    if (backslash && b[k] === "\\")
      k += 2;
    else if (b[k] === q) {
      if (b[k + 1] === q) {
        k += 2;
        continue;
      }
      return k + 1;
    } else
      k++;
  }
  return b.length;
}
var sameMigration = (a, b) => canonical(normalized2(a)) === canonical(normalized2(b));

// node_modules/reylo/src/migrate-warning.js
function warnAhead(database, ahead) {
  const console = globalThis.console;
  console?.warn(`reylo: ${database} ran ${ahead.length === 1 ? "a migration" : `${ahead.length} migrations`} this code doesn't have, so nothing runs: ${ahead.join(", ")}`);
}

// node_modules/reylo/src/migrate.js
var HISTORY = "__reylo_migrations";
var OBJECT = { database: "this Durable Object", any: "an object", source: "this build", sourceOrder: "this build's order", restore: "deploy a build whose migrations include it" };
var HISTORY_ROWS = `select name, sql from ${HISTORY} order by applied_at is null, applied_at, rowid, case when name = 'init.sql' then '' else name end`;
function heldHistory(ran, list, words, ahead = []) {
  if (!Array.isArray(ran))
    throw new TypeError("reylo: migrate takes a SQLite connection whose prepare(sql).all() gives its rows, as Turso's @tursodatabase/database, better-sqlite3, node:sqlite and bun:sqlite do");
  const listed = new Map(list.map((m) => [m.name, m]));
  ahead.length = 0;
  ran.forEach((row, i) => {
    const m = listed.get(row.name);
    if (!m && list.length > 0 && i >= list.length) {
      ahead.push(row.name);
      return;
    }
    if (!m)
      throw new Error(`reylo: ${words.database} ran the migration ${row.name}, which ${words.source} doesn't have: ${words.restore}`);
    if (!sameMigration(m.sql, row.sql))
      throw new Error(`reylo: the migration ${row.name} isn't the text ${words.database} ran: put the change in a new migration instead of editing one ${words.any} may have run`);
    if (list[i]?.name !== row.name)
      throw new Error(`reylo: ${words.database} ran ${row.name} where ${words.sourceOrder} has ${list[i]?.name ?? "nothing"} first: migrations run in the lock's order, so add a new one after those that ran`);
  });
  return new Set(ran.map((r) => r.name));
}
function* steps(list, words) {
  yield { exec: `create table if not exists ${HISTORY} (name text primary key, sql text not null, applied_at text, fingerprint text, catalog text)` };
  const ahead = [];
  const done = heldHistory(yield { all: HISTORY_ROWS }, list, words, ahead);
  if (ahead.length)
    warnAhead(words.database, ahead);
  const applied = [];
  const pending = list.filter((m) => !done.has(m.name)).map((m) => ({ m, text: withoutEmptyStatements(m.sql.replace(/^\uFEFF/, ""), m.name) }));
  for (const { m, text } of pending) {
    try {
      yield "begin";
    } catch (e) {
      throw new Error(`reylo: the migration ${m.name} couldn't begin its transaction on ${words.database}, and nothing of it ran: ${e.message}`, { cause: e });
    }
    if (heldHistory(yield { all: HISTORY_ROWS }, list, words).has(m.name)) {
      yield "commit";
      continue;
    }
    try {
      if (text !== "")
        yield { exec: text };
      const [broken = 0] = (yield "keys") ?? [];
      if (broken)
        throw new Error(`${broken} rows break a foreign key after this migration`);
      yield { exec: "pragma defer_foreign_keys = off" };
      yield { run: `insert into ${HISTORY} (name, sql, applied_at) values (?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))`, values: [m.name, m.sql] };
      yield "commit";
    } catch (e) {
      throw new Error(`reylo: the migration ${m.name} failed on ${words.database}, and rolled back: ${e.message}`, { cause: e });
    }
    applied.push(m.name);
  }
  return applied;
}
function runMigrations(storage, list) {
  const { sql } = storage;
  const run = steps(list, OBJECT);
  let next = run.next();
  const answer = (step) => {
    let rows;
    try {
      if (step === "keys")
        rows = [sql.exec("pragma foreign_key_check").toArray().length];
      else if (typeof step === "string")
        rows = undefined;
      else if ("exec" in step)
        sql.exec(step.exec);
      else if ("all" in step)
        rows = sql.exec(step.all, ...step.values ?? []).toArray();
      else
        sql.exec(step.run, ...step.values);
    } catch (e) {
      return run.throw(e);
    }
    return run.next(rows);
  };
  while (!next.done) {
    if (next.value !== "begin") {
      next = answer(next.value);
      continue;
    }
    let last;
    try {
      last = storage.transactionSync(() => {
        let inside = run.next();
        while (!inside.done && inside.value !== "commit")
          inside = answer(inside.value);
        return inside;
      });
    } catch (e) {
      next = run.throw(e);
      continue;
    }
    next = last.done ? last : run.next();
  }
  return next.value;
}
var isStorage = (v) => typeof v === "object" && v !== null && typeof v.transactionSync === "function" && typeof v.sql?.exec === "function";
var isConnection = (v) => typeof v === "object" && v !== null && typeof v.exec === "function" && typeof v.prepare === "function";
function migrate(arg) {
  if (isStorage(arg)) {
    if (embedded === undefined)
      throw new Error("reylo: this bundle holds no migrations for migrate: build it with Reylo's bundler plugin (reylo/vite, reylo/esbuild, or rule() from reylo/webpack), in a project whose migrations are in reylo/migrations");
    const error = unread(embedded);
    if (error !== undefined)
      throw new Error(`reylo: ${error}`);
    return runMigrations(arg, embedded);
  }
  if (isConnection(arg) || isServerClient(arg))
    return Promise.resolve().then(() => deployOnClient(arg));
  if (arg !== undefined && (typeof arg !== "object" || arg === null || Object.keys(arg).some((key) => key !== "url")))
    return Promise.reject(new TypeError("reylo: migrate takes a Durable Object's ctx.storage, an app's own SQLite connection with exec(sql) and prepare(sql), as Turso's @tursodatabase/database gives, a Postgres or MySQL client (pg, postgres.js, mysql2), or { url }"));
  return Promise.resolve(arg ?? {}).then((options) => buildTime().migrate(options));
}
var unread = (held) => held.error;
async function deployFiles() {
  if (files !== undefined) {
    const error2 = unread(files);
    if (error2 !== undefined)
      throw new Error(`reylo: ${error2}`);
    return files;
  }
  const { files: files2, error } = await buildTime().migrationFiles();
  if (error !== undefined || files2 === undefined)
    throw new Error(`reylo: ${error ?? "no migrations"}`);
  return files2;
}
var running = /* @__PURE__ */ new WeakMap;
function deployOnClient(client) {
  const run = (running.get(client) ?? Promise.resolve()).catch(() => {
    return;
  }).then(() => deployOn(client));
  running.set(client, run);
  return run;
}
async function deployOn(client) {
  await deployModule();
  const files = await deployFiles();
  const taken = await take(client);
  if (!taken)
    throw new TypeError("reylo: migrate takes a Postgres or MySQL client it can run statements on: pg's Pool or Client, postgres.js's sql, or a mysql2 pool or connection");
  let run;
  try {
    run = await runOnHost(taken.connection, files);
  } finally {
    await taken.done();
  }
  const listed = run.result?.migrations ?? [];
  const applied = listed.filter((m) => m.state === "applied").map((m) => m.name);
  if (run.code === 0 && run.result?.ahead?.length)
    warnAhead("this database", run.result.ahead);
  if (run.code === 0)
    return applied;
  const failed = listed.find((m) => m.state === "failed");
  const lead = failed ? `reylo migrate deploy failed: ${failed.name}: ${failed.error ?? "failed"}` : "reylo migrate deploy refused:";
  const lines = run.lines.slice(run.lines.findIndex((l) => l !== ""));
  throw Object.assign(new Error([lead, ...lines].join(`
`)), { problems: run.problems, applied });
}
// node_modules/reylo/src/index.js
var batched = /* @__PURE__ */ new WeakMap;
function onlyValue(row) {
  for (const name in row)
    return row[name];
  return;
}
function defineSqliteQuery(def) {
  return define(sqlite, def);
}
function define(runtime, def) {
  const dialect = runtime.dialect;
  if (def.postgresTypes)
    installPostgresTypes(def.postgresTypes);
  const cardinality = def.cardinality ?? "many";
  const module = {
    dialect,
    runtime,
    sql: def.sql,
    params: def.params,
    text: def.text,
    order: def.order,
    marks: def.marks,
    sqlMode: def.sqlMode,
    inputs: def.inputs,
    columns: def.columns,
    nonFinite: def.nonFinite,
    row: def.row,
    key: def.key,
    ordered: def.ordered,
    outer: def.outer,
    cardinality,
    value: def.value,
    readOnly: def.readOnly,
    codecs: def.codecs,
    libraries: def.libraries,
    codecRuntime: def.codecRuntime,
    structured: def.structured,
    source: def.source,
    sqlcommenter: def.sqlcommenter,
    nestedArrays: def.nestedArrays,
    checks: def.checks,
    drivers: def.drivers,
    jsonNumbers: def.jsonNumbers,
    jsonWriter: def.jsonWriter,
    valueChecks: def.valueChecks,
    dimensions: def.dimensions
  };
  return queryOf(module);
}
var MODULE = /* @__PURE__ */ Symbol.for("reylo.module");
function queryOf(module) {
  const { dialect, runtime } = module;
  const cardinality = module.cardinality ?? "many";
  const where2 = module.source ? `${module.source}: ` : "";
  const def = { sql: module.sql, params: module.params, source: module.source, value: module.value };
  const query = {
    dialect,
    sql: compile(module).text,
    raw: def.sql,
    params: def.params,
    source: def.source,
    cardinality,
    readOnly: module.readOnly === true,
    "~standard": {
      version: 1,
      vendor: "reylo",
      query: standardQuery(module, (rows) => materialize(rows))
    },
    "~reylo": undefined,
    run: (client, params, options) => call(client, params, options),
    runSync: (client, params, ...rest) => {
      argumentsOf(".runSync()", params, rest, false);
      const values = params ?? {};
      const runOnce2 = () => {
        try {
          if (!runtime.executeSync)
            throw refuseSync(`a ${dialect} statement has none`);
          return materialize(runtime.executeSync(client, module, values));
        } catch (error) {
          throw named(error);
        }
      };
      const tracing = listening();
      return tracing ? tracing.traceSync(runOnce2, trace(client, values, true)) : runOnce2();
    },
    try: (client, params, options) => call(client, params, options).then((value) => ({ value }), async (error) => {
      if (options?.signal?.aborted && error === options.signal.reason)
        throw error;
      const read = await runtime.readError(error);
      if (read)
        return { error: read };
      throw error;
    }),
    trySync: (client, params, ...rest) => {
      argumentsOf(".trySync()", params, rest, false);
      try {
        return { value: query.runSync(client, ...[params]) };
      } catch (error) {
        const read = runtime.readErrorSync?.(error);
        if (read)
          return { error: read };
        throw error;
      }
    },
    extend: (...clauses) => {
      if (!clauses.length || !clauses.every(isClause))
        throw new TypeError(`${where2}.extend() takes clauses: where, orderBy, limit, offset and count from "reylo".`);
      return queryOf(extendModule(module, clauses));
    },
    watch: watchOn,
    bindClient: (client) => Object.assign((params, ...rest) => {
      try {
        argumentsOf("the function .bindClient() returns", params, rest, false, true);
      } catch (error) {
        return Promise.reject(error);
      }
      return run(client, params ?? {}, undefined);
    }, { watch: (params, options) => watchOn(client, params, options) }),
    bindParams: (params) => {
      return { query, params: params ?? {}, watch: (client, options) => watchOn(client, params, options) };
    }
  };
  Object.assign(query, columnsOf(module));
  batched.set(query, {
    module,
    named,
    result(client, params, rows) {
      const read = (context2) => rows().then((r) => {
        try {
          return materialize(retyped(r, context2));
        } catch (error) {
          throw committed(named(error));
        }
      });
      const tracing = listening();
      if (!tracing)
        return read();
      const context = trace(client, params, false);
      return tracing.tracePromise(() => read(context), context);
    }
  });
  function watchOn(client, params, options) {
    const watch = watcherOf(client, module, where2);
    return watch.subscribe(query, params, options);
  }
  function call(client, params, options) {
    let signal;
    try {
      signal = argumentsOf(".run()", params, [options], true);
    } catch (error) {
      return Promise.reject(error);
    }
    return run(client, params ?? {}, signal);
  }
  function argumentsOf(method, params, rest, takesOptions, callback = false) {
    const options = rest[0];
    if (!takesOptions && rest.some((a) => callback ? carriesSignal(a) : a !== undefined)) {
      throw new TypeError(`${where2}Only .run() and .try() take options after the parameters: ${method} takes the parameters alone.`);
    }
    const signal = takesOptions ? signalOf(options) : undefined;
    if (params !== null && typeof params === "object" && Object.hasOwn(params, "signal") && !def.params.includes("signal")) {
      throw new TypeError(takesOptions ? `${where2}The statement takes no parameter named signal: pass the signal in the options after the parameters, as .run(db, ${def.params.length ? "{ ... }" : "{}"}, { signal }).` : `${where2}The statement takes no parameter named signal, and ${method} takes no signal: only .run() and .try() do.`);
    }
    return signal;
  }
  function carriesSignal(a) {
    return isSignal(a) || a !== null && typeof a === "object" && Object.hasOwn(a, "signal");
  }
  function run(client, params, signal) {
    const tracing = listening();
    if (!tracing)
      return runOnce(client, params, signal);
    const context = trace(client, params, false);
    return tracing.tracePromise(() => runOnce(client, params, signal, context), context);
  }
  function trace(client, params, sync) {
    return { query, client, params, sync };
  }
  function runOnce(client, params, signal, context) {
    try {
      if (signal?.aborted)
        return Promise.reject(signal.reason);
      const rows = execute(client, module, params, signal);
      return Array.isArray(rows) ? Promise.resolve(materialize(rows)) : rows.then((rows2) => materialize(retyped(rows2, context)), (error) => Promise.reject(signal?.aborted && error === signal.reason ? error : named(retyped(error, context))));
    } catch (error) {
      return Promise.reject(named(error));
    }
  }
  let warned = false;
  function retyped(rows, context) {
    const changed = retypedOf(rows);
    if (changed === undefined)
      return rows;
    if (context)
      context.changed = changed.map(([column]) => column);
    if (!warned) {
      warned = true;
      warnRetyped(def.source, changed);
    }
    return rows;
  }
  function named(error) {
    if (where2 && (error instanceof ParameterError || error instanceof DecodeError) && !error.message.startsWith(where2)) {
      const message = error.message;
      error.message = where2 + message;
      if (typeof error.stack === "string" && !error.stack.includes(error.message))
        error.stack = error.stack.replace(message, () => error.message);
    }
    return error;
  }
  const element = def.value ? onlyValue : (row) => row;
  function materialize(rows) {
    switch (cardinality) {
      case "none":
        return;
      case "many":
        return def.value ? rows.map(onlyValue) : rows;
      case "one":
        if (rows.length !== 1)
          throw new Error(`${where2}Expected exactly one row, got ${rows.length}`);
        return element(rows[0]);
      default:
        if (rows.length > 1)
          throw new Error(`${where2}Expected at most one row, got ${rows.length}`);
        return rows.length ? element(rows[0]) : null;
    }
  }
  Object.defineProperty(query, MODULE, { value: module });
  return query;
}

// src/usage/sqlite-storage.ts
var SINGLE_READ = /^\s*(?:select|pragma)\b[^;]*;?\s*$/i;
function asMigrationStorage(db) {
  return {
    sql: {
      exec(query, ...bindings) {
        const args = bindings;
        const rows = SINGLE_READ.test(query) ? db.query(query).all(...args) : (db.run(query, args), []);
        return { toArray: () => rows };
      }
    },
    transactionSync: (closure) => db.transaction(closure)()
  };
}
// src/usage/queries/count_forgettable.sql
var sql = `with input as (select CAST(? AS TEXT) as repo_key)
select
  (select count(*) from runs where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)) as runs,
  (select count(*) from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key) as projects`;
var raw = `with input as (select :repo_key::text as repo_key)
select
  (select count(*) from runs where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)) as runs,
  (select count(*) from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key) as projects
`;
var params = ["repo_key"];
var count_forgettable_default = defineSqliteQuery({ sql: raw, params, cardinality: "one", readOnly: true, text: sql, order: ["repo_key"], marks: [[27, 28]], inputs: { "repo_key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "cast": "text", "nullable": false } }, columns: [["runs", "int"], ["projects", "int"]], row: (v) => ({ "runs": v[0], "projects": v[1] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/count_forgettable.sql", sqlcommenter: true, checks, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/delete_meta.sql
var sql2 = `delete from meta
where key = ?`;
var raw2 = `delete from meta
where key = :key
`;
var params2 = ["key"];
var delete_meta_default = defineSqliteQuery({ sql: raw2, params: params2, cardinality: "none", text: sql2, order: ["key"], marks: [[29, 30]], inputs: { "key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/delete_meta.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/delete_project_runs.sql
var sql3 = `with input as (select CAST(? AS TEXT) as repo_key)
delete from runs
where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)`;
var raw3 = `with input as (select :repo_key::text as repo_key)
delete from runs
where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)
`;
var params3 = ["repo_key"];
var delete_project_runs_default = defineSqliteQuery({ sql: raw3, params: params3, cardinality: "none", text: sql3, order: ["repo_key"], marks: [[27, 28]], inputs: { "repo_key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "cast": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/delete_project_runs.sql", sqlcommenter: true, checks, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/delete_projects.sql
var sql4 = `with input as (select CAST(? AS TEXT) as repo_key)
delete from projects
where id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)`;
var raw4 = `with input as (select :repo_key::text as repo_key)
delete from projects
where id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)
`;
var params4 = ["repo_key"];
var delete_projects_default = defineSqliteQuery({ sql: raw4, params: params4, cardinality: "none", text: sql4, order: ["repo_key"], marks: [[27, 28]], inputs: { "repo_key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "cast": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/delete_projects.sql", sqlcommenter: true, checks, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/delete_run_files.sql
var sql5 = `delete from run_files
where run_id = ?`;
var raw5 = `delete from run_files
where run_id = :run_id
`;
var params5 = ["run_id"];
var delete_run_files_default = defineSqliteQuery({ sql: raw5, params: params5, cardinality: "none", text: sql5, order: ["run_id"], marks: [[37, 38]], inputs: { "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/delete_run_files.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/delete_run_findings.sql
var sql6 = `delete from run_findings
where run_id = ?`;
var raw6 = `delete from run_findings
where run_id = :run_id
`;
var params6 = ["run_id"];
var delete_run_findings_default = defineSqliteQuery({ sql: raw6, params: params6, cardinality: "none", text: sql6, order: ["run_id"], marks: [[40, 41]], inputs: { "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/delete_run_findings.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/delete_runs_before.sql
var sql7 = `delete from runs
where started_at < ?`;
var raw7 = `delete from runs
where started_at < :cutoff
`;
var params7 = ["cutoff"];
var delete_runs_before_default = defineSqliteQuery({ sql: raw7, params: params7, cardinality: "none", text: sql7, order: ["cutoff"], marks: [[36, 37]], inputs: { "cutoff": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/delete_runs_before.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/fail_pending_calls.sql
var sql8 = `update calls
set state = ?, cost_usd = null, cost_known = 0
where run_id = ? and state = ?`;
var raw8 = `update calls
set state = :failed, cost_usd = null, cost_known = 0
where run_id = :run_id and state = :pending
`;
var params8 = ["failed", "run_id", "pending"];
var fail_pending_calls_default = defineSqliteQuery({ sql: raw8, params: params8, cardinality: "none", text: sql8, order: ["failed", "run_id", "pending"], marks: [[25, 26], [75, 76], [89, 90]], inputs: { "failed": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "pending": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/fail_pending_calls.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/fail_run.sql
var sql9 = `update runs
set state = ?
where id = ? and state = ?`;
var raw9 = `update runs
set state = :failed
where id = :id and state = :pending
`;
var params9 = ["failed", "id", "pending"];
var fail_run_default = defineSqliteQuery({ sql: raw9, params: params9, cardinality: "none", text: sql9, order: ["failed", "id", "pending"], marks: [[24, 25], [37, 38], [51, 52]], inputs: { "failed": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "pending": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/fail_run.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/get_call_state.sql
var sql10 = `select state
from calls
where id = ?`;
var raw10 = `select state
from calls
where id = :id
`;
var params10 = ["id"];
var get_call_state_default = defineSqliteQuery({ sql: raw10, params: params10, cardinality: "maybeOne", readOnly: true, text: sql10, order: ["id"], marks: [[35, 36]], inputs: { "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [["state", "text"]], row: (v) => ({ "state": v[0] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/get_call_state.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/get_machine.sql
var sql11 = `select id, created_at, os, arch, cpu, memory_gb
from machines
where one = 1`;
var raw11 = `select id, created_at, os, arch, cpu, memory_gb
from machines
where one = 1
`;
var params11 = [];
var get_machine_default = defineSqliteQuery({ sql: raw11, params: params11, cardinality: "maybeOne", readOnly: true, text: sql11, order: [], marks: [], inputs: {}, columns: [["id", "text"], ["created_at", "text"], ["os", "text"], ["arch", "text"], ["cpu", "text"], ["memory_gb", "int"]], row: (v) => ({ "id": v[0], "created_at": v[1], "os": v[2], "arch": v[3], "cpu": v[4], "memory_gb": v[5] }), outer: {}, source: "queries/get_machine.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/get_meta.sql
var sql12 = `select value
from meta
where key = ?`;
var raw12 = `select value
from meta
where key = :key
`;
var params12 = ["key"];
var get_meta_default = defineSqliteQuery({ sql: raw12, params: params12, cardinality: "maybeOne", readOnly: true, text: sql12, order: ["key"], marks: [[35, 36]], inputs: { "key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [["value", "text"]], row: (v) => ({ "value": v[0] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/get_meta.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/get_project.sql
var sql13 = `select id, repo_key, root, group_name, name, upload_id, created_at
from projects
where repo_key = ? and root = ?`;
var raw13 = `select id, repo_key, root, group_name, name, upload_id, created_at
from projects
where repo_key = :repo_key and root = :root
`;
var params13 = ["repo_key", "root"];
var get_project_default = defineSqliteQuery({ sql: raw13, params: params13, cardinality: "maybeOne", readOnly: true, text: sql13, order: ["repo_key", "root"], marks: [[98, 99], [111, 112]], inputs: { "repo_key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "root": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [["id", "text"], ["repo_key", "text"], ["root", "text"], ["group_name", "text"], ["name", "text"], ["upload_id", "text"], ["created_at", "text"]], row: (v) => ({ "id": v[0], "repo_key": v[1], "root": v[2], "group_name": v[3], "name": v[4], "upload_id": v[5], "created_at": v[6] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/get_project.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/get_run_state.sql
var sql14 = `select state
from runs
where id = ?`;
var raw14 = `select state
from runs
where id = :id
`;
var params14 = ["id"];
var get_run_state_default = defineSqliteQuery({ sql: raw14, params: params14, cardinality: "maybeOne", readOnly: true, text: sql14, order: ["id"], marks: [[34, 35]], inputs: { "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [["state", "text"]], row: (v) => ({ "state": v[0] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/get_run_state.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/insert_machine.sql
var sql15 = `insert into machines (id, created_at, os, arch, cpu, memory_gb)
values (?, ?, ?, ?, ?, ?)
on conflict do nothing`;
var raw15 = `insert into machines (id, created_at, os, arch, cpu, memory_gb)
values (:id, :created_at, :os, :arch, :cpu, :memory_gb)
on conflict do nothing
`;
var params15 = ["id", "created_at", "os", "arch", "cpu", "memory_gb"];
var insert_machine_default = defineSqliteQuery({ sql: raw15, params: params15, cardinality: "none", text: sql15, order: ["id", "created_at", "os", "arch", "cpu", "memory_gb"], marks: [[72, 73], [75, 76], [78, 79], [81, 82], [84, 85], [87, 88]], inputs: { "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "created_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "os": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "arch": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "cpu": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "memory_gb": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/insert_machine.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/insert_project.sql
var sql16 = `insert into projects (id, repo_key, root, name, upload_id, created_at)
values (?, ?, ?, ?, ?, ?)
on conflict do nothing`;
var raw16 = `insert into projects (id, repo_key, root, name, upload_id, created_at)
values (:id, :repo_key, :root, :name, :upload_id, :created_at)
on conflict do nothing
`;
var params16 = ["id", "repo_key", "root", "name", "upload_id", "created_at"];
var insert_project_default = defineSqliteQuery({ sql: raw16, params: params16, cardinality: "none", text: sql16, order: ["id", "repo_key", "root", "name", "upload_id", "created_at"], marks: [[79, 80], [82, 83], [85, 86], [88, 89], [91, 92], [94, 95]], inputs: { "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "repo_key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "root": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "name": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "upload_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "created_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/insert_project.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/insert_run_file.sql
var sql17 = `insert into run_files (run_id, path, lines_added, lines_removed, reviewed)
values (?, ?, ?, ?, ?)`;
var raw17 = `insert into run_files (run_id, path, lines_added, lines_removed, reviewed)
values (:run_id, :path, :lines_added, :lines_removed, :reviewed)
`;
var params17 = ["run_id", "path", "lines_added", "lines_removed", "reviewed"];
var insert_run_file_default = defineSqliteQuery({ sql: raw17, params: params17, cardinality: "none", text: sql17, order: ["run_id", "path", "lines_added", "lines_removed", "reviewed"], marks: [[83, 84], [86, 87], [89, 90], [92, 93], [95, 96]], inputs: { "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "path": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "lines_added": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "lines_removed": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "reviewed": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/insert_run_file.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/insert_run_finding.sql
var sql18 = `insert into run_findings (run_id, severity, topic, count)
values (?, ?, ?, ?)`;
var raw18 = `insert into run_findings (run_id, severity, topic, count)
values (:run_id, :severity, :topic, :count)
`;
var params18 = ["run_id", "severity", "topic", "count"];
var insert_run_finding_default = defineSqliteQuery({ sql: raw18, params: params18, cardinality: "none", text: sql18, order: ["run_id", "severity", "topic", "count"], marks: [[66, 67], [69, 70], [72, 73], [75, 76]], inputs: { "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "severity": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "topic": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "count": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/insert_run_finding.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/list_failed_runs_with_pending_calls.sql
var sql19 = `select distinct runs.id as id
from runs
join calls on calls.run_id = runs.id
where runs.state = ? and calls.state = ?`;
var raw19 = `select distinct runs.id as id
from runs
join calls on calls.run_id = runs.id
where runs.state = :failed and calls.state = :pending
`;
var params19 = ["failed", "pending"];
var list_failed_runs_with_pending_calls_default = defineSqliteQuery({ sql: raw19, params: params19, cardinality: "many", readOnly: true, text: sql19, order: ["failed", "pending"], marks: [[96, 97], [116, 117]], inputs: { "failed": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "pending": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [["id", "text"]], row: (v) => ({ "id": v[0] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/list_failed_runs_with_pending_calls.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/list_pending_runs.sql
var sql20 = `select id, pid, heartbeat_at, started_at
from runs
where state = ?`;
var raw20 = `select id, pid, heartbeat_at, started_at
from runs
where state = :pending
`;
var params20 = ["pending"];
var list_pending_runs_default = defineSqliteQuery({ sql: raw20, params: params20, cardinality: "many", readOnly: true, text: sql20, order: ["pending"], marks: [[65, 66]], inputs: { "pending": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [["id", "text"], ["pid", "int"], ["heartbeat_at", "text"], ["started_at", "text"]], row: (v) => ({ "id": v[0], "pid": v[1], "heartbeat_at": v[2], "started_at": v[3] }), valueChecks: { nonFinite: checkNonFinite }, outer: {}, source: "queries/list_pending_runs.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/recompute_run_totals.sql
var sql21 = `with input as (select CAST(? AS TEXT) as run_id)
update runs
set
  cost_usd = coalesce((select sum(cost_usd) from calls, input where calls.run_id = input.run_id and cost_known = 1), 0),
  unknown_cost_calls = (select count(*) from calls, input where calls.run_id = input.run_id and cost_known = 0)
where id = (select run_id from input)`;
var raw21 = `with input as (select :run_id::text as run_id)
update runs
set
  cost_usd = coalesce((select sum(cost_usd) from calls, input where calls.run_id = input.run_id and cost_known = 1), 0),
  unknown_cost_calls = (select count(*) from calls, input where calls.run_id = input.run_id and cost_known = 0)
where id = (select run_id from input)
`;
var params21 = ["run_id"];
var recompute_run_totals_default = defineSqliteQuery({ sql: raw21, params: params21, cardinality: "none", text: sql21, order: ["run_id"], marks: [[27, 28]], inputs: { "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "cast": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/recompute_run_totals.sql", sqlcommenter: true, checks, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/set_meta.sql
var sql22 = `insert into meta (key, value)
values (?, ?)
on conflict (key) do update set value = excluded.value`;
var raw22 = `insert into meta (key, value)
values (:key, :value)
on conflict (key) do update set value = excluded.value
`;
var params22 = ["key", "value"];
var set_meta_default = defineSqliteQuery({ sql: raw22, params: params22, cardinality: "none", text: sql22, order: ["key", "value"], marks: [[38, 39], [41, 42]], inputs: { "key": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "value": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/set_meta.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/upsert_call.sql
var sql23 = `insert into calls (
  id,
  run_id,
  seq,
  operation,
  label,
  model,
  state,
  turns,
  duration_ms,
  input_tokens,
  output_tokens,
  cache_read_tokens,
  cache_write_tokens,
  cost_usd,
  cost_known,
  terminal_reason,
  started_at,
  ended_at
) values (
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?
)
on conflict (id) do update set
  run_id = excluded.run_id,
  seq = excluded.seq,
  operation = excluded.operation,
  label = excluded.label,
  model = excluded.model,
  state = excluded.state,
  turns = excluded.turns,
  duration_ms = excluded.duration_ms,
  input_tokens = excluded.input_tokens,
  output_tokens = excluded.output_tokens,
  cache_read_tokens = excluded.cache_read_tokens,
  cache_write_tokens = excluded.cache_write_tokens,
  cost_usd = excluded.cost_usd,
  cost_known = excluded.cost_known,
  terminal_reason = excluded.terminal_reason,
  started_at = excluded.started_at,
  ended_at = excluded.ended_at`;
var raw23 = `insert into calls (
  id,
  run_id,
  seq,
  operation,
  label,
  model,
  state,
  turns,
  duration_ms,
  input_tokens,
  output_tokens,
  cache_read_tokens,
  cache_write_tokens,
  cost_usd,
  cost_known,
  terminal_reason,
  started_at,
  ended_at
) values (
  :id,
  :run_id,
  :seq,
  :operation,
  :label,
  :model,
  :state,
  :turns,
  :duration_ms,
  :input_tokens,
  :output_tokens,
  :cache_read_tokens,
  :cache_write_tokens,
  :cost_usd,
  :cost_known,
  :terminal_reason,
  :started_at,
  :ended_at
)
on conflict (id) do update set
  run_id = excluded.run_id,
  seq = excluded.seq,
  operation = excluded.operation,
  label = excluded.label,
  model = excluded.model,
  state = excluded.state,
  turns = excluded.turns,
  duration_ms = excluded.duration_ms,
  input_tokens = excluded.input_tokens,
  output_tokens = excluded.output_tokens,
  cache_read_tokens = excluded.cache_read_tokens,
  cache_write_tokens = excluded.cache_write_tokens,
  cost_usd = excluded.cost_usd,
  cost_known = excluded.cost_known,
  terminal_reason = excluded.terminal_reason,
  started_at = excluded.started_at,
  ended_at = excluded.ended_at
`;
var params23 = ["id", "run_id", "seq", "operation", "label", "model", "state", "turns", "duration_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "cost_known", "terminal_reason", "started_at", "ended_at"];
var upsert_call_default = defineSqliteQuery({ sql: raw23, params: params23, cardinality: "none", text: sql23, order: ["id", "run_id", "seq", "operation", "label", "model", "state", "turns", "duration_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "cost_known", "terminal_reason", "started_at", "ended_at"], marks: [[266, 267], [271, 272], [276, 277], [281, 282], [286, 287], [291, 292], [296, 297], [301, 302], [306, 307], [311, 312], [316, 317], [321, 322], [326, 327], [331, 332], [336, 337], [341, 342], [346, 347], [351, 352]], inputs: { "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "run_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "seq": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": false }, "operation": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "label": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "model": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "state": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "turns": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "duration_ms": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "input_tokens": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "output_tokens": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "cache_read_tokens": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "cache_write_tokens": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "cost_usd": { "type": { "kind": "float", "exponent_bits": 11, "mantissa_bits": 52, "infinity": true }, "kind": "float", "nullable": true }, "cost_known": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "terminal_reason": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "started_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "ended_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/upsert_call.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });
// src/usage/queries/upsert_run.sql
var sql24 = `insert into runs (
  id,
  project_id,
  machine_id,
  command,
  round,
  target_kind,
  pr_number,
  branch,
  base_sha,
  head_sha,
  commits,
  files_changed,
  lines_added,
  lines_removed,
  files_reviewed,
  files_skipped,
  wachiman_version,
  provider,
  provider_version,
  model,
  effort,
  profile,
  credential,
  state,
  pid,
  heartbeat_at,
  stop,
  risk_level,
  findings,
  cost_usd,
  unknown_cost_calls,
  started_at,
  ended_at,
  imported
) values (
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?,
  ?
)
on conflict (id) do update set
  project_id = excluded.project_id,
  machine_id = excluded.machine_id,
  command = excluded.command,
  round = excluded.round,
  target_kind = excluded.target_kind,
  pr_number = excluded.pr_number,
  branch = excluded.branch,
  base_sha = excluded.base_sha,
  head_sha = excluded.head_sha,
  commits = excluded.commits,
  files_changed = excluded.files_changed,
  lines_added = excluded.lines_added,
  lines_removed = excluded.lines_removed,
  files_reviewed = excluded.files_reviewed,
  files_skipped = excluded.files_skipped,
  wachiman_version = excluded.wachiman_version,
  provider = excluded.provider,
  provider_version = excluded.provider_version,
  model = excluded.model,
  effort = excluded.effort,
  profile = excluded.profile,
  credential = excluded.credential,
  state = excluded.state,
  pid = excluded.pid,
  heartbeat_at = excluded.heartbeat_at,
  stop = excluded.stop,
  risk_level = excluded.risk_level,
  findings = excluded.findings,
  cost_usd = excluded.cost_usd,
  unknown_cost_calls = excluded.unknown_cost_calls,
  started_at = excluded.started_at,
  ended_at = excluded.ended_at,
  imported = excluded.imported`;
var raw24 = `insert into runs (
  id,
  project_id,
  machine_id,
  command,
  round,
  target_kind,
  pr_number,
  branch,
  base_sha,
  head_sha,
  commits,
  files_changed,
  lines_added,
  lines_removed,
  files_reviewed,
  files_skipped,
  wachiman_version,
  provider,
  provider_version,
  model,
  effort,
  profile,
  credential,
  state,
  pid,
  heartbeat_at,
  stop,
  risk_level,
  findings,
  cost_usd,
  unknown_cost_calls,
  started_at,
  ended_at,
  imported
) values (
  :id,
  :project_id,
  :machine_id,
  :command,
  :round,
  :target_kind,
  :pr_number,
  :branch,
  :base_sha,
  :head_sha,
  :commits,
  :files_changed,
  :lines_added,
  :lines_removed,
  :files_reviewed,
  :files_skipped,
  :wachiman_version,
  :provider,
  :provider_version,
  :model,
  :effort,
  :profile,
  :credential,
  :state,
  :pid,
  :heartbeat_at,
  :stop,
  :risk_level,
  :findings,
  :cost_usd,
  :unknown_cost_calls,
  :started_at,
  :ended_at,
  :imported
)
on conflict (id) do update set
  project_id = excluded.project_id,
  machine_id = excluded.machine_id,
  command = excluded.command,
  round = excluded.round,
  target_kind = excluded.target_kind,
  pr_number = excluded.pr_number,
  branch = excluded.branch,
  base_sha = excluded.base_sha,
  head_sha = excluded.head_sha,
  commits = excluded.commits,
  files_changed = excluded.files_changed,
  lines_added = excluded.lines_added,
  lines_removed = excluded.lines_removed,
  files_reviewed = excluded.files_reviewed,
  files_skipped = excluded.files_skipped,
  wachiman_version = excluded.wachiman_version,
  provider = excluded.provider,
  provider_version = excluded.provider_version,
  model = excluded.model,
  effort = excluded.effort,
  profile = excluded.profile,
  credential = excluded.credential,
  state = excluded.state,
  pid = excluded.pid,
  heartbeat_at = excluded.heartbeat_at,
  stop = excluded.stop,
  risk_level = excluded.risk_level,
  findings = excluded.findings,
  cost_usd = excluded.cost_usd,
  unknown_cost_calls = excluded.unknown_cost_calls,
  started_at = excluded.started_at,
  ended_at = excluded.ended_at,
  imported = excluded.imported
`;
var params24 = ["id", "project_id", "machine_id", "command", "round", "target_kind", "pr_number", "branch", "base_sha", "head_sha", "commits", "files_changed", "lines_added", "lines_removed", "files_reviewed", "files_skipped", "wachiman_version", "provider", "provider_version", "model", "effort", "profile", "credential", "state", "pid", "heartbeat_at", "stop", "risk_level", "findings", "cost_usd", "unknown_cost_calls", "started_at", "ended_at", "imported"];
var upsert_run_default = defineSqliteQuery({ sql: raw24, params: params24, cardinality: "none", text: sql24, order: ["id", "project_id", "machine_id", "command", "round", "target_kind", "pr_number", "branch", "base_sha", "head_sha", "commits", "files_changed", "lines_added", "lines_removed", "files_reviewed", "files_skipped", "wachiman_version", "provider", "provider_version", "model", "effort", "profile", "credential", "state", "pid", "heartbeat_at", "stop", "risk_level", "findings", "cost_usd", "unknown_cost_calls", "started_at", "ended_at", "imported"], marks: [[476, 477], [481, 482], [486, 487], [491, 492], [496, 497], [501, 502], [506, 507], [511, 512], [516, 517], [521, 522], [526, 527], [531, 532], [536, 537], [541, 542], [546, 547], [551, 552], [556, 557], [561, 562], [566, 567], [571, 572], [576, 577], [581, 582], [586, 587], [591, 592], [596, 597], [601, 602], [606, 607], [611, 612], [616, 617], [621, 622], [626, 627], [631, 632], [636, 637], [641, 642]], inputs: { "id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "project_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "machine_id": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "command": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "round": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "target_kind": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "pr_number": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "branch": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "base_sha": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "head_sha": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "commits": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "files_changed": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "lines_added": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "lines_removed": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "files_reviewed": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "files_skipped": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "wachiman_version": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "provider": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "provider_version": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "model": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "effort": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "profile": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "credential": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "state": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "pid": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "heartbeat_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "stop": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "risk_level": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "findings": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": true }, "cost_usd": { "type": { "kind": "float", "exponent_bits": 11, "mantissa_bits": 52, "infinity": true }, "kind": "float", "nullable": false }, "unknown_cost_calls": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": false }, "started_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": false }, "ended_at": { "type": { "kind": "string", "encoding": "UTF-8", "ill_formed": true }, "kind": "text", "nullable": true }, "imported": { "type": { "kind": "integer", "bits": 64 }, "kind": "int", "nullable": false } }, columns: [], valueChecks: { nonFinite: checkNonFinite }, source: "queries/upsert_run.sql", sqlcommenter: true, drivers: [knexDriver, effectSqliteDriver, durableObjectDriver, sqliteWasmDriver, sqlJsDriver, syncSqliteDriver, bunSqliteDriver, libsqlDriver, tursoDriver, sqlitePackageDriver, sqlite3Driver, d1Driver] });

// src/usage/store-entry.ts
function migrate2(db) {
  return migrate(asMigrationStorage(db));
}
export {
  count_forgettable_default as countForgettable,
  delete_meta_default as deleteMeta,
  delete_project_runs_default as deleteProjectRuns,
  delete_projects_default as deleteProjects,
  delete_run_files_default as deleteRunFiles,
  delete_run_findings_default as deleteRunFindings,
  delete_runs_before_default as deleteRunsBefore,
  fail_pending_calls_default as failPendingCalls,
  fail_run_default as failRun,
  get_call_state_default as getCallState,
  get_machine_default as getMachine,
  get_meta_default as getMeta,
  get_project_default as getProject,
  get_run_state_default as getRunState,
  insert_machine_default as insertMachine,
  insert_project_default as insertProject,
  insert_run_file_default as insertRunFile,
  insert_run_finding_default as insertRunFinding,
  list_failed_runs_with_pending_calls_default as listFailedRunsWithPendingCalls,
  list_pending_runs_default as listPendingRuns,
  migrate2 as migrate,
  recompute_run_totals_default as recomputeRunTotals,
  set_meta_default as setMeta,
  upsert_call_default as upsertCall,
  upsert_run_default as upsertRun
};
