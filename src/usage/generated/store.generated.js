// @bun
// node_modules/reylo/src/engine-type.js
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

// node_modules/reylo/src/values.js
function given(from, name) {
  const v = from[name];
  return v !== undefined && (typeof v === "function" || name === "__proto__") && !Object.hasOwn(from, name) ? undefined : v;
}
function rowMasks(columns, nonFinite) {
  const last = /* @__PURE__ */ new Map;
  columns.forEach(([name], i) => last.set(name, nonFinite[i] ?? null));
  return [...last].flatMap(([name, at]) => at === null ? [] : [[name, at]]);
}
function numbersInJson(v, at, column = "") {
  if (at === true)
    return v === "NaN" ? NaN : v === "Infinity" ? Infinity : v === "-Infinity" ? -Infinity : v;
  if (v === null || typeof v !== "object")
    return v;
  if ("items" in at) {
    if (!Array.isArray(v))
      return v;
    if (at.flat === true && v.some(Array.isArray)) {
      throw new DecodeError(`Column "${column}" holds, inside its JSON, a Postgres array of more than one dimension, and its type has one: Reylo types a Postgres array with one dimension, which Postgres doesn't enforce. Write to_jsonb(<the array>) into the document to read it as JSON, or set allow_nested_arrays: true in .reylo.yaml to type it at any depth.`);
    }
    const items = at.items;
    if (items === false)
      return v;
    const nested = at.deep === true && !(typeof items === "object" && ("items" in items));
    for (let i = 0;i < v.length; i++)
      v[i] = nested && Array.isArray(v[i]) ? numbersInJson(v[i], at, column) : numbersInJson(v[i], items, column);
    return v;
  }
  const o = v;
  for (const [key, inner] of at.keys) {
    if (!Object.prototype.hasOwnProperty.call(o, key))
      continue;
    const value = numbersInJson(o[key], inner, column);
    if (key === "__proto__")
      Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
    else
      o[key] = value;
  }
  return v;
}
var POINT = "{ x: number; y: number }";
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
  point: POINT,
  line: "{ a: number; b: number; c: number }",
  lseg: `${POINT}[]`,
  box: `{ high: ${POINT}; low: ${POINT} }`,
  path: `{ closed: boolean; points: ${POINT}[] }`,
  polygon: `${POINT}[]`,
  circle: `{ center: ${POINT}; radius: number }`,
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
var geometric = (t) => ("label" in t) && t.label !== undefined && GEOMETRIC.has(t.label) ? t.label : undefined;
var isRowKind = (kind) => kind.startsWith("(");
var rowFieldsCache = /* @__PURE__ */ new Map;
function rowFields(kind) {
  let fields = rowFieldsCache.get(kind);
  if (fields === undefined)
    rowFieldsCache.set(kind, fields = JSON.parse(`[${kind.slice(1, -1)}]`));
  return fields;
}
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
      return t.bits > 32 ? "int8" : "int";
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
      if (dialect === "sqlite")
        return "label" in t && t.label !== undefined ? sqliteDeclaredKind(t.label) : "unknown";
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
      return `(${t.fields.map((f) => {
        const kind = columnKind(f.type, dialect);
        const delim = f.type.kind === "array" && kind.endsWith("[]") ? delimiterOf(f.type.element.type) : undefined;
        return JSON.stringify(delim === undefined ? [f.name, kind] : [f.name, kind, delim]);
      }).join(",")})`;
    }
    case "text":
      return "text";
    case "enum":
      return dialect === "mysql" && name === "enum" && t.type.kind === "text" && !t.values.some((v) => v.value === "") ? "enum" : columnKind(t.type, dialect);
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
      return "unknown";
    default:
      return "text";
  }
}
var identity = (x) => x;
var number = (x) => +x;
function isoDate(x) {
  const dash = x.indexOf("-");
  const bc = x.endsWith(" BC");
  if (dash < 4 || dash === 4 && !bc)
    return x;
  const digits2 = x.slice(0, dash);
  if (!/^\d+$/.test(digits2))
    return x;
  return isoYear(bc ? 1 - +digits2 : +digits2) + x.slice(dash, bc ? -3 : undefined);
}
function isoStyle(x) {
  if (x.length >= 4 && digits(x, 0, 4) || x === "infinity" || x === "-infinity")
    return x;
  throw new DecodeError(`The database wrote a date or a time as ${JSON.stringify(x)}, which is not ISO 8601: the connection's DateStyle is another style, set on the session, the role or the database. Reylo reads the ISO style alone, so set it there (set datestyle = 'ISO').`);
}
function money(x) {
  const m = /^(-?)\$((?:\d{1,3})(?:,\d{3})*)(\.\d+)?$/.exec(x);
  if (m !== null)
    return `${m[1]}${m[2].replaceAll(",", "")}${m[3] ?? ""}`;
  throw new DecodeError(`The database wrote a money value as ${JSON.stringify(x)}, which is not the C locale's form ($1,234.56): the connection's lc_monetary names another locale, set on the session, the role or the database. Reylo reads the C locale's alone, so set it there (set lc_monetary = 'C'), or cast the column to numeric in the statement.`);
}
var date = (x) => isoDate(isoStyle(x));
var timestamp = (x) => sixDigits(isoDate(isoStyle(x).replace(" ", "T")));
function sixDigits(x) {
  const m = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?$/.exec(x);
  return m === null ? x : `${m[1]}.${(m[2] ?? "").padEnd(6, "0")}`;
}
var micros = (fraction) => fraction === "" ? ".000000" : fraction.padEnd(7, "0");
var TSTZ = /^(\d{4,})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(\.\d{1,6})?([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?( BC)?$/;
function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
function civilFromDays(days) {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [era * 400 + yoe + (m <= 2 ? 1 : 0), m, d];
}
var pad = (n, width = 2) => String(n).padStart(width, "0");
var isoYear = (y) => y >= 0 && y <= 9999 ? pad(y, 4) : `${y < 0 ? "-" : "+"}${pad(Math.abs(y), 6)}`;
function postgresYear(text) {
  const m = /^([+-]\d{6,}|0000)(-.*)$/.exec(text);
  if (m === null || /\sbc$/i.test(text))
    return text;
  const year = +m[1];
  return year > 0 ? `${pad(year, 4)}${m[2]}` : `${pad(1 - year, 4)}${m[2]} BC`;
}
function instant(x) {
  const n = x.length;
  if (n < 22 || !digits(x, 0, 4) || x.charCodeAt(0) === 48 || x.charCodeAt(4) !== 45 || !digits(x, 5, 7) || x.charCodeAt(7) !== 45 || !digits(x, 8, 10) || x.charCodeAt(10) !== 32)
    return instantByPattern(x);
  if (!digits(x, 11, 13) || x.charCodeAt(13) !== 58 || !digits(x, 14, 16) || x.charCodeAt(16) !== 58 || !digits(x, 17, 19))
    return instantByPattern(x);
  let i = 19;
  if (x.charCodeAt(19) === 46) {
    i = 20;
    while (i < n && i < 26 && isDigit(x, i))
      i++;
    if (i === 20)
      return instantByPattern(x);
  }
  const sign = x.charCodeAt(i);
  if (sign !== 43 && sign !== 45)
    return instantByPattern(x);
  const zone = n - i - 1;
  if (!(zone === 2 || zone === 5 && x.charCodeAt(i + 3) === 58 || zone === 8 && x.charCodeAt(i + 3) === 58 && x.charCodeAt(i + 6) === 58))
    return instantByPattern(x);
  if (!digits(x, i + 1, i + 3) || zone >= 5 && !digits(x, i + 4, i + 6) || zone === 8 && !digits(x, i + 7, i + 9))
    return instantByPattern(x);
  const fraction = i > 19 ? x.slice(19, i) : "";
  const offset = (sign === 45 ? -1 : 1) * (two(x, i + 1) * 3600 + (zone >= 5 ? two(x, i + 4) * 60 : 0) + (zone === 8 ? two(x, i + 7) : 0));
  const seconds = daysFromCivil(two(x, 0) * 100 + two(x, 2), two(x, 5), two(x, 8)) * 86400 + two(x, 11) * 3600 + two(x, 14) * 60 + two(x, 17) - offset;
  const days = Math.floor(seconds / 86400);
  const s = seconds - days * 86400;
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const mo = mp + (mp < 10 ? 3 : -9);
  const y = era * 400 + yoe + (mo <= 2 ? 1 : 0);
  if (y < 1000 || y > 9999)
    return instantByPattern(x);
  return `${y}-${TWO[mo]}-${TWO[d]}T${TWO[Math.floor(s / 3600)]}:${TWO[Math.floor(s / 60) % 60]}:${TWO[s % 60]}${micros(fraction)}Z`;
}
var TWO = Array.from({ length: 100 }, (_, i) => pad(i));
var isDigit = (x, i) => {
  const c = x.charCodeAt(i);
  return c >= 48 && c <= 57;
};
function digits(x, start, end) {
  for (let i = start;i < end; i++)
    if (!isDigit(x, i))
      return false;
  return true;
}
var two = (x, i) => (x.charCodeAt(i) - 48) * 10 + x.charCodeAt(i + 1) - 48;
function instantByPattern(x) {
  const m = TSTZ.exec(x);
  if (m === null)
    return isoStyle(x);
  const year = m[12] === undefined ? +m[1] : 1 - +m[1];
  const offset = (m[8] === "-" ? -1 : 1) * (+m[9] * 3600 + (m[10] === undefined ? 0 : +m[10] * 60) + (m[11] === undefined ? 0 : +m[11]));
  const seconds = daysFromCivil(year, +m[2], +m[3]) * 86400 + +m[4] * 3600 + +m[5] * 60 + +m[6] - offset;
  const days = Math.floor(seconds / 86400);
  const s = seconds - days * 86400;
  const [y, mo, d] = civilFromDays(days);
  return `${isoYear(y)}-${pad(mo)}-${pad(d)}T${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}${micros(m[7] ?? "")}Z`;
}
function instantOfDate(d, column) {
  validDate(d, column);
  return d.toISOString().replace(/Z$/, "000Z");
}
var INTERVAL = /^(?:([+-]?\d+) years? ?)?(?:([+-]?\d+) mons? ?)?(?:([+-]?\d+) days? ?)?(?:([+-]?)(\d+):(\d\d):(\d\d)(?:\.(\d+))?)?$/;
function duration(x) {
  const m = INTERVAL.exec(x);
  if (m === null || x === "")
    return x;
  const time = m[4] === "-" ? -1 : 1;
  const parts = [];
  for (const [designator, digits2] of [["Y", m[1]], ["M", m[2]], ["D", m[3]]]) {
    if (digits2 !== undefined && +digits2 !== 0)
      parts.push([designator, String(Math.abs(+digits2)), digits2.startsWith("-") ? -1 : 1]);
  }
  const date2 = parts.length;
  if (+(m[5] ?? 0) !== 0)
    parts.push(["H", String(+m[5]), time]);
  if (+(m[6] ?? 0) !== 0)
    parts.push(["M", String(+m[6]), time]);
  const fraction = (m[8] ?? "").replace(/0+$/, "");
  if (+(m[7] ?? 0) !== 0 || fraction !== "")
    parts.push(["S", `${+(m[7] ?? 0)}${fraction && `.${fraction}`}`, time]);
  if (parts.length === 0)
    return "PT0S";
  const negative = parts.every(([, , sign]) => sign < 0);
  const write = ([designator, magnitude, sign]) => `${sign < 0 && !negative ? "-" : ""}${magnitude}${designator}`;
  const clock = parts.slice(date2).map(write).join("");
  return `${negative ? "-" : ""}P${parts.slice(0, date2).map(write).join("")}${clock && `T${clock}`}`;
}
function postgresInterval(text) {
  const m = /^\s*([+-])(P[^+-]*)$/i.exec(text);
  if (m === null)
    return text;
  return m[1] === "+" ? m[2] : m[2].replace(/(\d+(?:[.,]\d+)?)([YMWDHS])/gi, "-$1$2");
}
var NodeBuffer = globalThis.Buffer;
var Utf8 = globalThis.TextDecoder;
var utf8Decoder = new Utf8("utf-8");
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
function hstore(x) {
  const pairs = [];
  const n = x.length;
  let i = 0;
  const quoted2 = () => {
    let s = "";
    let from = ++i;
    while (i < n && x[i] !== '"') {
      if (x[i] === "\\")
        s += x.slice(from, i), from = ++i;
      i++;
    }
    s += x.slice(from, i++);
    return s;
  };
  while (i < n) {
    while (x[i] === " " || x[i] === ",")
      i++;
    if (i >= n || x[i] !== '"')
      break;
    const key = quoted2();
    i += 2;
    if (x[i] === '"')
      pairs.push([key, quoted2()]);
    else
      pairs.push([key, null]), i += 4;
  }
  return Object.fromEntries(pairs);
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
var POINTS = /\(([^,()]+),([^,()]+)\)/g;
var points = (x) => Array.from(x.matchAll(POINTS), (m) => ({ x: +m[1], y: +m[2] }));
var GEOMETRIC_DECODERS = {
  point: (x) => points(x)[0],
  line: (x) => {
    const [a, b, c] = x.slice(1, -1).split(",").map(Number);
    return { a, b, c };
  },
  lseg: points,
  box: (x) => {
    const [high, low] = points(x);
    return { high, low };
  },
  path: (x) => ({ closed: x[0] === "(", points: points(x) }),
  polygon: points,
  circle: (x) => ({ center: points(x)[0], radius: +x.slice(x.lastIndexOf(",") + 1, -1) })
};
function parseRow(text, count, ends = ",)") {
  const out = [];
  let i = 1;
  for (let f = 0;f < count; f++) {
    if (f)
      i++;
    if (ends.includes(text[i])) {
      out.push(null);
      continue;
    }
    let s = "";
    let quoted2 = false;
    let from = i;
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") {
        s += text.slice(from, i) + (text[i + 1] ?? "");
        from = i += 2;
      } else if (c === '"') {
        s += text.slice(from, i);
        if (quoted2 && text[i + 1] === '"')
          s += '"', i += 2;
        else
          quoted2 = !quoted2, i++;
        from = i;
      } else if (!quoted2 && ends.includes(c))
        break;
      else
        i++;
    }
    out.push(s + text.slice(from, i));
  }
  return out;
}
var RANGE_BOUNDS = ["[)", "[]", "(]", "()"];
var isRangeKind = (kind) => kind.startsWith("range:");
var isMultirangeKind = (kind) => kind.startsWith("multirange:");
var isArrayValued = (kind) => kind === "vector" || kind === "lseg" || kind === "polygon" || isMultirangeKind(kind);
var subtypeKind = (kind) => kind.slice(kind.indexOf(":") + 1);
function parseRange(text, bound) {
  if (text === "empty")
    return { empty: true };
  const [lower, upper] = parseRow(text, 2, ",)]");
  const range = {};
  if (lower !== null && lower !== undefined)
    range.lower = bound(lower);
  if (upper !== null && upper !== undefined)
    range.upper = bound(upper);
  range.bounds = text[0] + text[text.length - 1];
  return range;
}
function multirangeParts(text) {
  const parts = [];
  let i = 1;
  while (i < text.length && text[i] !== "}") {
    const from = i;
    let quoted2 = false;
    for (i++;i < text.length; i++) {
      const c = text[i];
      if (c === "\\")
        i++;
      else if (c === '"')
        quoted2 = !quoted2;
      else if (!quoted2 && (c === "]" || c === ")"))
        break;
    }
    parts.push(text.slice(from, ++i));
    if (text[i] === ",")
      i++;
  }
  return parts;
}
var COMMA = 44;
var RIGHT_PAREN = 41;
var RIGHT_BRACE = 125;
var LEFT_BRACE = 123;
var BACKSLASH = 92;
var QUOTE = 34;
var LETTER_N = 78;
var rowDecoders = /* @__PURE__ */ new Map;
function rowDecoder(kind) {
  let d = rowDecoders.get(kind);
  if (d !== undefined)
    return d;
  const fields = rowFields(kind);
  const count = fields.length;
  const names = fields.map(([name]) => name);
  const decoders = fields.map(([, k, delim]) => textDecoder(k, delim));
  const plainNames = !names.includes("__proto__");
  d = (x) => {
    const row = {};
    const n = x.length;
    let i = 1;
    for (let f = 0;f < count; f++) {
      let c = x.charCodeAt(i);
      let v = null;
      if (c === COMMA || c === RIGHT_PAREN || i >= n)
        i++;
      else {
        let from = i;
        let text = "";
        let quoted2 = false;
        for (;i < n; i++) {
          c = x.charCodeAt(i);
          if (c === BACKSLASH) {
            text += x.slice(from, i) + (x[i + 1] ?? "");
            from = ++i + 1;
          } else if (c === QUOTE) {
            text += x.slice(from, i);
            if (quoted2 && x.charCodeAt(i + 1) === QUOTE)
              text += '"', i++;
            else
              quoted2 = !quoted2;
            from = i + 1;
          } else if (!quoted2 && (c === COMMA || c === RIGHT_PAREN))
            break;
        }
        v = decoders[f](text === "" ? x.slice(from, i) : text + x.slice(from, i));
        i++;
      }
      if (plainNames)
        row[names[f]] = v;
      else
        setKey(row, names[f], v);
    }
    return row;
  };
  rowDecoders.set(kind, d);
  return d;
}
function setKey(row, name, v) {
  if (name === "__proto__")
    Object.defineProperty(row, name, { value: v, enumerable: true, writable: true, configurable: true });
  else
    row[name] = v;
}
var floatText = (n) => Object.is(n, -0) ? "-0" : String(n);
var isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array);
var hasKeys = (v, keys) => isObject(v) && Object.keys(v).length === keys.length && keys.every((k) => (k in v));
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
var arrayValued = (t) => {
  const kind = columnKind(t, "postgres");
  return isArrayValued(kind) || kind === "json";
};
function postgresLiteral(t, v, fail) {
  const shape = geometric(t);
  if (shape !== undefined)
    return geometricText(shape, v) ?? fail(`a ${shape}, ${TS_TYPE[shape]}; got ${describe(v)}.`);
  const kind = columnKind(t, "postgres");
  if (t.kind === "struct" && isRowKind(kind)) {
    const name = t.label ?? "a row value";
    if (!isObject(v))
      return fail(`${name}, an object of its fields (${t.fields.map((f) => f.name).join(", ")}); got ${describe(v)}.`);
    const names = new Set(t.fields.map((f) => f.name));
    const extra = Object.keys(v).find((key) => !names.has(key));
    if (extra !== undefined)
      fail(`${name}, which has no field ${JSON.stringify(extra)}; its fields are ${t.fields.map((f) => f.name).join(", ")}.`);
    return `(${t.fields.map((f) => {
      const field = Object.prototype.hasOwnProperty.call(v, f.name) ? v[f.name] : undefined;
      return field === null || field === undefined ? "" : quoted(postgresLiteral(f.type, field, (message) => fail(`${name}, whose field ${JSON.stringify(f.name)} is ${message}`)));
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
    const write = (a) => {
      if (!Array.isArray(a))
        return fail(`an array; got ${describe(a)}.`);
      return `{${a.map((e) => e === null || e === undefined ? "NULL" : Array.isArray(e) && !arrayValued(element) ? write(e) : quoted(postgresLiteral(element, e, fail))).join(delim)}}`;
    };
    return write(v);
  }
  if (t.kind === "json")
    return JSON.stringify(v);
  if (kind === "hstore" && isObject(v))
    return hstoreText(v, (message) => fail(message.replace(/^is /, "")));
  if (kind === "vector" && Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isFinite(n)))
    return JSON.stringify(v);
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
var members = (x) => new Set(x === "" ? [] : x.split(","));
var TEXT_DECODERS = {
  bool: (x) => x === "t",
  int: number,
  float: number,
  int8: (x) => BigInt(x),
  decimal: identity,
  money,
  text: identity,
  date,
  timestamp,
  timestamptz: instant,
  interval: duration,
  json: (x) => JSON.parse(x),
  bytes: bytea,
  vector: (x) => JSON.parse(x),
  hstore,
  ...GEOMETRIC_DECODERS,
  enum: identity,
  set: (x) => members(x),
  geometry: identity,
  unknown: identity
};
function parseArray(text, element, delim = ",") {
  const n = text.length;
  let i = text[0] === "[" ? text.indexOf("=") + 1 : 0;
  const level = () => {
    const out = [];
    i++;
    if (text[i] === "}")
      return i++, out;
    while (i < n) {
      if (text[i] === "{")
        out.push(level());
      else if (text[i] === '"') {
        let s = "";
        let from = ++i;
        while (i < n && text[i] !== '"') {
          if (text[i] === "\\")
            s += text.slice(from, i), from = ++i;
          i++;
        }
        out.push(element(s + text.slice(from, i++)));
      } else {
        const from = i;
        while (i < n && text[i] !== delim && text[i] !== "}")
          i++;
        const s = text.slice(from, i);
        out.push(s === "NULL" ? null : element(s));
      }
      if (text[i++] === "}")
        return out;
    }
    return out;
  };
  return level();
}
function withinDimensions(v, kind, column) {
  const element = elementKind(kind);
  if (!Array.isArray(v) || element === "json")
    return v;
  const declared = (kind.length - element.length) / 2;
  let depth = isArrayValued(element) ? -1 : 0;
  for (let level = v;Array.isArray(level); level = level.find((e) => e !== null))
    depth++;
  if (depth <= declared)
    return v;
  throw new DecodeError(declared === 1 ? `Column "${column}" holds an array of ${depth} dimensions, and its type has one: Reylo types a Postgres array column with one dimension, which Postgres doesn't enforce. Select to_jsonb(${column}) to read it as JSON, or set allow_nested_arrays: true in .reylo.yaml to type it at any depth.` : `Column "${column}" holds an array of ${depth} dimensions, and its type has ${declared}: an array column it collects holds more than one dimension, which Postgres doesn't enforce. Collect to_jsonb(<that column>) instead to read it as JSON.`);
}
function elementKind(kind) {
  return kind.replace(/(?:\[\])+$/, "");
}
function rowsDecoder(element) {
  return (x) => {
    if (x.charCodeAt(0) !== LEFT_BRACE || x.charCodeAt(1) === LEFT_BRACE)
      return parseArray(x, element);
    const out = [];
    if (x.charCodeAt(1) === RIGHT_BRACE)
      return out;
    const n = x.length;
    let i = 1;
    while (i < n) {
      if (x.charCodeAt(i) === QUOTE) {
        let text = "";
        let from = ++i;
        for (;i < n; i++) {
          const c = x.charCodeAt(i);
          if (c === BACKSLASH) {
            text += x.slice(from, i);
            from = ++i;
          } else if (c === QUOTE)
            break;
        }
        out.push(element(text === "" ? x.slice(from, i) : text + x.slice(from, i)));
        i += 2;
      } else {
        const from = i;
        for (;i < n; i++) {
          const c = x.charCodeAt(i);
          if (c === COMMA || c === RIGHT_BRACE)
            break;
        }
        const s = x.slice(from, i++);
        out.push(s.charCodeAt(0) === LETTER_N && s === "NULL" ? null : element(s));
      }
    }
    return out;
  };
}
function textDecoder(kind, delim = ",") {
  if (kind.endsWith("[]")) {
    const element = textDecoder(elementKind(kind), delim);
    return isRowKind(elementKind(kind)) && delim === "," ? rowsDecoder(element) : (x) => parseArray(x, element, delim);
  }
  if (isRowKind(kind))
    return rowDecoder(kind);
  if (isRangeKind(kind)) {
    const bound = textDecoder(subtypeKind(kind));
    return (x) => parseRange(x, bound);
  }
  if (isMultirangeKind(kind)) {
    const bound = textDecoder(subtypeKind(kind));
    return (x) => multirangeParts(x).map((r) => parseRange(r, bound));
  }
  return TEXT_DECODERS[kind] ?? identity;
}

class DecodeError extends TypeError {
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
var MAX_SAFE = Number.MAX_SAFE_INTEGER;
function exactInteger(v, column) {
  if (typeof v === "bigint") {
    const n = Number(v);
    if (n > MAX_SAFE || n < -MAX_SAFE)
      throw outOfRange(String(v), column);
    return n;
  }
  if (v > MAX_SAFE || v < -MAX_SAFE)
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
function validDate(d, column) {
  if (Number.isNaN(d.getTime()))
    throw new DecodeError(`Column "${column}": the driver returned an Invalid Date, which is how Bun.sql decodes a date or timestamp it cannot read into a JavaScript Date (a MySQL date with a zero month or day, one after 13 September 275760, and before Bun 1.4.4 one before 1 AD). Reylo refuses it rather than return a wrong value.`);
}
function utcText(d, kind, column, postgres) {
  validDate(d, column);
  const date2 = `${isoYear(d.getUTCFullYear())}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  if (kind === "date")
    return date2;
  const ms = d.getUTCMilliseconds();
  const fraction = postgres ? `.${pad(ms, 3)}000` : ms ? `.${pad(ms, 3).replace(/0+$/, "")}` : "";
  return `${date2}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${fraction}`;
}
var isBytes = (v) => v instanceof Uint8Array;
function float32s(bytes, column) {
  if (bytes.byteLength % 4 !== 0)
    throw new DecodeError(`Column "${column}" is a VECTOR, whose value is 4 bytes per 32-bit float, and holds ${bytes.byteLength} bytes.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: bytes.byteLength / 4 }, (_, i) => view.getFloat32(i * 4, true));
}
function coerce(kind, v, column, delim = ",", postgres = false) {
  if (v === null || v === undefined)
    return null;
  if (kind.endsWith("[]")) {
    const element = elementKind(kind);
    if (typeof v === "string")
      return parseArray(v, (s) => coerce(element, s, column, ",", postgres), delim);
    if (Array.isArray(v))
      return v.map((e) => Array.isArray(e) ? coerce(kind, e, column, delim, postgres) : coerce(element, e, column, ",", postgres));
    if (element === "float" && isBytes(v))
      return float32s(v, column);
    if (ArrayBuffer.isView(v) && !(v instanceof DataView))
      return Array.from(v, (e) => coerce(element, e, column));
    return v;
  }
  if (isRowKind(kind) || isRangeKind(kind) || isMultirangeKind(kind))
    return typeof v === "string" ? textDecoder(kind)(v) : v;
  if (GEOMETRIC.has(kind))
    return typeof v === "string" ? GEOMETRIC_DECODERS[kind](v) : v;
  if (kind.includes("|"))
    return coerceEither(kind, v, column);
  switch (kind) {
    case "bool":
      return truth(v, column);
    case "int":
    case "float":
      if (typeof v === "number")
        return kind === "int" ? exactInteger(v, column) : v;
      if (typeof v === "bigint")
        return exactInteger(v, column);
      if (typeof v === "string" && v !== "" && !Number.isNaN(+v))
        return kind === "int" && /^[+-]?\d+$/.test(v) ? exactInteger(BigInt(v), column) : +v;
      return v;
    case "int8":
      if (typeof v === "bigint" || typeof v === "number" || typeof v === "string")
        return bigInteger(v, column);
      return v;
    case "decimal":
      if (typeof v === "bigint" || typeof v === "number")
        return String(v);
      return v;
    case "money":
      return typeof v === "string" ? money(v) : v;
    case "date":
    case "timestamp":
      if (v instanceof Date)
        return utcText(v, kind, column, postgres);
      if (v === Infinity || v === -Infinity)
        return v > 0 ? "infinity" : "-infinity";
      return v;
    case "timestamptz":
      if (typeof v === "string")
        return instant(v);
      if (v instanceof Date)
        return instantOfDate(v, column);
      if (v === Infinity || v === -Infinity)
        return v > 0 ? "infinity" : "-infinity";
      return v;
    case "interval":
      return typeof v === "string" ? duration(v) : v;
    case "json":
    case "vector":
      return typeof v === "string" ? JSON.parse(v) : v;
    case "hstore":
      return typeof v === "string" ? hstore(v) : v;
    case "bytes":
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
    case "enum":
      if (v === "")
        throw new DecodeError(`Column "${column}" holds "", which is none of its ENUM's labels: MySQL stores it for a value the column does not list, under INSERT IGNORE or outside strict mode. Select nullif(${column}, '') to read such a row.`);
      return v;
    case "set":
      if (typeof v === "string")
        return members(v);
      if (Array.isArray(v))
        return new Set(v);
      return v;
    case "text":
      if (typeof v === "string")
        return v;
      if (Array.isArray(v))
        return v.join(",");
      if (typeof v === "number" || typeof v === "bigint")
        return String(v);
      return v;
    default:
      return v;
  }
}
function coerceEither(kind, v, column) {
  const kinds = kind.split("|");
  if (typeof v === "bigint")
    return kinds.includes("int8") ? v : exactInteger(v, column);
  if (typeof v === "number") {
    if (kinds.includes("float") || !Number.isInteger(v))
      return v;
    if (kinds.includes("int"))
      return exactInteger(v, column);
    return kinds.includes("int8") ? bigInteger(v, column) : v;
  }
  if (v instanceof Date)
    return kinds.includes("timestamp") ? utcText(v, "timestamp", column, false) : kinds.includes("date") ? utcText(v, "date", column, false) : kinds.includes("timestamptz") ? instantOfDate(v, column) : v;
  if (v instanceof ArrayBuffer || Array.isArray(v) && kinds.includes("bytes"))
    return coerce("bytes", v, column);
  return v;
}

// node_modules/reylo/src/sqlcommenter.js
function withSqlcommenter(text, source, dialect) {
  const tag = `/*file='${encodeURIComponent(source).replace(/'/g, "\\'")}'*/`;
  if (dialect === "sqlite" || dialect === "clickhouse")
    return `${tag} ${text}`;
  const body = text.replace(/[\s;]+$/, "");
  const semicolon = text.slice(body.length).includes(";") ? ";" : "";
  const last = body.slice(body.lastIndexOf(`
`) + 1);
  return `${body}${/--|#/.test(last) ? `
` : " "}${tag}${semicolon}`;
}

// node_modules/reylo/src/geojson.js
var TYPES = ["Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon", "GeometryCollection"];
var UNSUPPORTED = { 8: "CircularString", 9: "CompoundCurve", 10: "CurvePolygon", 11: "MultiCurve", 12: "MultiSurface", 13: "Curve", 14: "Surface", 15: "PolyhedralSurface", 16: "TIN", 17: "Triangle" };
var EWKB_Z = 2147483648;
var EWKB_M = 1073741824;
var EWKB_SRID = 536870912;
function fromWkb(bytes, srid, refuse) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  let found;
  const need = (n) => {
    if (at + n > bytes.byteLength)
      throw refuse(`${bytes.byteLength} bytes, which end inside a geometry`);
  };
  const geometry = (top) => {
    need(5);
    const order = view.getUint8(at);
    if (order > 1)
      throw refuse(`bytes that are no WKB (the byte order byte is ${order})`);
    const le = order === 1;
    const u32 = () => (need(4), at += 4, view.getUint32(at - 4, le));
    const f64 = () => (need(8), at += 8, view.getFloat64(at - 8, le));
    at += 1;
    const code = u32();
    let z = (code & EWKB_Z) !== 0;
    let m = (code & EWKB_M) !== 0;
    if (code & EWKB_SRID) {
      const s = u32();
      if (top)
        found = s;
    }
    let base = code & 268435455;
    if (base >= 1000) {
      const dims = Math.floor(base / 1000);
      base %= 1000;
      z ||= dims === 1 || dims === 3;
      m ||= dims === 2 || dims === 3;
    }
    if (m)
      throw refuse(`a geometry with M coordinates, which GeoJSON has no place for`);
    const type = TYPES[base - 1];
    if (type === undefined)
      throw refuse(`a ${UNSUPPORTED[base] ?? `geometry of WKB type ${base}`}, which GeoJSON has no form for`);
    const position = () => {
      const p = z ? [f64(), f64(), f64()] : [f64(), f64()];
      if (!p.every(Number.isFinite))
        throw refuse(`a coordinate that is no finite number, which GeoJSON has no form for`);
      return p;
    };
    const positions = () => Array.from({ length: u32() }, position);
    const members = (kind) => Array.from({ length: u32() }, () => {
      const g2 = geometry(false);
      if (g2.type !== kind)
        throw refuse(`a Multi${kind} holding a ${g2.type}`);
      return g2.coordinates;
    });
    switch (type) {
      case "Point": {
        const p = z ? [f64(), f64(), f64()] : [f64(), f64()];
        if (p.every(Number.isNaN))
          return { type, coordinates: [] };
        if (!p.every(Number.isFinite))
          throw refuse(`a coordinate that is no finite number, which GeoJSON has no form for`);
        return { type, coordinates: p };
      }
      case "LineString":
        return { type, coordinates: positions() };
      case "Polygon":
        return { type, coordinates: Array.from({ length: u32() }, positions) };
      case "MultiPoint": {
        const points = members("Point");
        if (points.some((p) => p.length === 0))
          throw refuse(`a MultiPoint holding an empty point, which GeoJSON has no form for`);
        return { type, coordinates: points };
      }
      case "MultiLineString":
        return { type, coordinates: members("LineString") };
      case "MultiPolygon":
        return { type, coordinates: members("Polygon") };
      case "GeometryCollection":
        return { type, geometries: Array.from({ length: u32() }, () => geometry(false)) };
    }
  };
  const g = geometry(true);
  if (at !== bytes.byteLength)
    throw refuse(`${bytes.byteLength - at} bytes past the end of its geometry`);
  return { geometry: g, srid: found ?? srid };
}
function fromHex2(text, refuse) {
  if (text.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(text))
    throw refuse(`text that is no hex EWKB`);
  const out = new Uint8Array(text.length / 2);
  for (let i = 0;i < out.length; i++)
    out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function toHex(bytes) {
  let s = "";
  for (const b of bytes)
    s += (b < 16 ? "0" : "") + b.toString(16);
  return s.toUpperCase();
}
function toWkb(g, srid, ewkb, refuse) {
  const out = [];
  const scratch = new DataView(new ArrayBuffer(8));
  const u32 = (n) => {
    scratch.setUint32(0, n, true);
    for (let i = 0;i < 4; i++)
      out.push(scratch.getUint8(i));
  };
  const f64 = (n) => {
    scratch.setFloat64(0, n, true);
    for (let i = 0;i < 8; i++)
      out.push(scratch.getUint8(i));
  };
  let dims;
  const position = (p) => {
    if (!Array.isArray(p) || p.length !== 2 && p.length !== 3 || !p.every((n) => typeof n === "number" && Number.isFinite(n)))
      throw refuse(`a position that is no array of two or three finite numbers: ${show(p)}`);
    dims ??= p.length;
    if (p.length !== dims)
      throw refuse(`positions of both two and three coordinates`);
  };
  const list = (v, depth, what) => {
    if (!Array.isArray(v))
      throw refuse(`${what} whose coordinates are no array: ${show(v)}`);
    for (const e of v) {
      if (depth === 0)
        position(e);
      else
        list(e, depth - 1, what);
    }
  };
  const scan = (v) => {
    if (v === null || typeof v !== "object" || Array.isArray(v))
      throw refuse(`a value that is no GeoJSON geometry: ${show(v)}`);
    const o = v;
    const depth = { Point: -1, LineString: 0, Polygon: 1, MultiPoint: 0, MultiLineString: 1, MultiPolygon: 2 }[o.type];
    if (o.type === "GeometryCollection") {
      if (!Array.isArray(o.geometries))
        throw refuse(`a GeometryCollection whose geometries are no array`);
      o.geometries.forEach(scan);
    } else if (depth === undefined)
      throw refuse(`a value whose type is ${show(o.type)}, which is none of GeoJSON's geometries`);
    else if (depth === -1) {
      if (!Array.isArray(o.coordinates))
        throw refuse(`a Point whose coordinates are no array: ${show(o.coordinates)}`);
      if (o.coordinates.length)
        position(o.coordinates);
    } else
      list(o.coordinates, depth, `a ${o.type}`);
  };
  scan(g);
  const z = dims === 3;
  const write = (v, top) => {
    const base = TYPES.indexOf(v.type) + 1;
    out.push(1);
    if (ewkb) {
      u32((base | (z ? EWKB_Z : 0) | (top && srid !== 0 ? EWKB_SRID : 0)) >>> 0);
      if (top && srid !== 0)
        u32(srid);
    } else
      u32(base + (z ? 1000 : 0));
    const position2 = (p) => p.forEach(f64);
    const positions = (ps) => (u32(ps.length), ps.forEach(position2));
    const c = v.coordinates;
    switch (v.type) {
      case "Point": {
        const p = c;
        if (p.length)
          position2(p);
        else
          for (let i = 0;i < (z ? 3 : 2); i++)
            f64(NaN);
        return;
      }
      case "LineString":
        return positions(c);
      case "Polygon":
        return u32(c.length), c.forEach(positions);
      case "MultiPoint":
        return u32(c.length), c.forEach((p) => write({ type: "Point", coordinates: p }, false));
      case "MultiLineString":
        return u32(c.length), c.forEach((l) => write({ type: "LineString", coordinates: l }, false));
      case "MultiPolygon":
        return u32(c.length), c.forEach((p) => write({ type: "Polygon", coordinates: p }, false));
      default:
        return u32(v.geometries.length), v.geometries.forEach((g2) => write(g2, false));
    }
  };
  write(g, true);
  return Uint8Array.from(out);
}
function show(v) {
  let s;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

// node_modules/reylo/src/codecs.js
var DECIMAL_LIBRARIES = {
  "decimal.js": { type: "Decimal" },
  "bignumber.js": { type: "BigNumber" },
  "big.js": { type: "Big", types: "@types/big.js" }
};
var TEMPORAL = { date: "PlainDate", time: "PlainTime", datetime: "PlainDateTime", instant: "Instant", duration: "Duration" };
var FAMILY = {
  "decimal:number": "decimal",
  "decimal:decimal.js": "decimal",
  "decimal:bignumber.js": "decimal",
  "decimal:big.js": "decimal",
  "bytes:string": "bytes",
  date: "date",
  time: "time",
  datetime: "datetime",
  instant: "instant",
  duration: "duration",
  "set:array": "set",
  "vector:float32": "vector",
  "vector:float16": "vector",
  geometry: "geometry",
  "inet:ip-address": "inet"
};
var libraryOf = (codec) => codec.slice("decimal:".length);
var shown = (text) => text.length > 40 ? `${text.slice(0, 20)}\u2026${text.slice(-12)}` : text;
function decimalClass(codec, libraries, name, what) {
  const cls = libraries?.decimal;
  if (cls === undefined)
    throw new (what === "Column" ? DecodeError : ParameterError)(`${what} "${name}" is a ${DECIMAL_LIBRARIES[libraryOf(codec)].type} by js.codecs.decimal in the project file, and this query's module imports no ${libraryOf(codec)}: build it again.`);
  return cls;
}
function decimalOf(codec, cls, text, column) {
  const library = libraryOf(codec);
  const { type } = DECIMAL_LIBRARIES[library];
  const special = /^[+-]?(?:nan|infinity)$/i.test(text.trim());
  let value;
  try {
    value = new cls(text);
  } catch {
    throw new DecodeError(`Column "${column}" holds ${shown(text)}, which a ${type} cannot hold (js.codecs.decimal is ${library} in the project file). ${special ? `Map it in the statement (nullif(${column}, 'NaN')), or cast` : "Cast"} it to text (${column}::text) to read it as it is.`);
  }
  if (!special && value.isFinite !== undefined && (!value.isFinite() || value.isZero() && /[1-9]/.test(text))) {
    const setting = library === "bignumber.js" ? "BigNumber.config({ RANGE })" : "Decimal.set({ maxE, minE })";
    throw new DecodeError(`Column "${column}" holds ${shown(text)}, which this ${type} turns into ${value.isFinite() ? "zero" : "an infinity"}: the app has narrowed ${library}'s range (${setting}) to less than the value, so Reylo refuses it rather than return another one. Widen the range, or cast the column to text (${column}::text) to read it exactly.`);
  }
  return value;
}
function isDecimalValue(codec, cls, v) {
  if (v === null || typeof v !== "object")
    return false;
  if (cls !== undefined && v instanceof cls)
    return true;
  const o = v;
  switch (libraryOf(codec)) {
    case "decimal.js":
      return cls?.isDecimal?.(v) ?? Object.prototype.toString.call(v) === "[object Decimal]";
    case "bignumber.js":
      return cls?.isBigNumber?.(v) ?? o._isBigNumber === true;
    default:
      return typeof o.s === "number" && typeof o.e === "number" && Array.isArray(o.c) && typeof o.toFixed === "function";
  }
}
function temporalClass(codec, name, what) {
  const cls = globalThis.Temporal?.[TEMPORAL[codec]];
  if (cls === undefined)
    throw new (what === "Column" ? DecodeError : ParameterError)(`${what} "${name}" is a Temporal.${TEMPORAL[codec]} by js.codecs.${FAMILY[codec]} in the project file, and this JavaScript runtime has no global Temporal. Run on one that has it, or set js.codecs.${FAMILY[codec]} to string.`);
  return cls;
}
function isoDate2(text) {
  const m = /^(\d{4,})(-.*?)( BC)?$/.exec(text);
  if (m === null)
    return text;
  const year = m[3] === undefined ? +m[1] : 1 - +m[1];
  return `${isoYear(year)}${m[2]}`;
}
function isoDuration(text) {
  const m = /^(-)?(\d+):(\d\d):(\d\d)(\.\d+)?$/.exec(text);
  if (m === null)
    return text;
  const fraction = (m[5] ?? "").replace(/\.?0+$/, "");
  return `${m[1] ?? ""}PT${+m[2]}H${+m[3]}M${+m[4]}${fraction}S`;
}
function sameDecimal(text, n) {
  const canonical = (s) => {
    let sign = "";
    if (s[0] === "-" || s[0] === "+")
      sign = s[0] === "-" ? "-" : "", s = s.slice(1);
    let [whole = "", frac = ""] = s.split(".");
    let exp = 0;
    const e = /[eE]([+-]?\d+)$/.exec(frac || whole);
    if (e) {
      exp = +e[1];
      if (frac)
        frac = frac.slice(0, e.index);
      else
        whole = whole.slice(0, e.index);
    }
    let digits = whole + frac;
    let point = whole.length + exp;
    const lead = digits.length - digits.replace(/^0+/, "").length;
    digits = digits.slice(lead).replace(/0+$/, "");
    point -= lead;
    if (digits === "")
      return "0";
    return `${sign}${digits}@${point}`;
  };
  return canonical(text) === canonical(String(n));
}
var DAY = String.raw`(?:\d{4}|[+-]\d{6})-\d\d-\d\d`;
var CLOCK = String.raw`\d\d:\d\d(?::[0-5]\d(?:\.\d{1,9})?)?`;
var SHAPE = {
  date: new RegExp(`^${DAY}$`),
  time: new RegExp(`^${CLOCK}$`),
  datetime: new RegExp(`^${DAY}[T ]${CLOCK}$`),
  instant: new RegExp(`^${DAY}[T ]${CLOCK}(?:Z|[+-]\\d\\d(?::?\\d\\d)?)$`, "i")
};
function decodeCodec(codec, v, column, libraries) {
  if (v === null || v === undefined)
    return v;
  if (VECTOR_CLASS[codec] !== undefined && Array.isArray(v))
    return v.some(Array.isArray) ? v.map((e) => decodeCodec(codec, e, column, libraries)) : vectorClass(codec, column, "Column").from(v);
  if (Array.isArray(v))
    return v.map((e) => decodeCodec(codec, e, column, libraries));
  switch (codec) {
    case "set:array":
      return v instanceof Set ? [...v] : v;
    case "decimal:number": {
      if (typeof v !== "string")
        return v;
      const n = Number(v);
      if (Number.isFinite(n) ? sameDecimal(v, n) : /^[+-]?(?:infinity|nan)$/i.test(v.trim()))
        return n;
      throw new DecodeError(`Column "${column}" holds ${v}, which a number cannot hold exactly (js.codecs.decimal is number in the project file), so Reylo refuses it rather than return a rounded value. Cast it to text in the statement (${column}::text) to read it exactly.`);
    }
    case "decimal:decimal.js":
    case "decimal:bignumber.js":
    case "decimal:big.js":
      return typeof v === "string" ? decimalOf(codec, decimalClass(codec, libraries, column, "Column"), v, column) : v;
    case "inet:ip-address": {
      if (typeof v !== "string")
        return v;
      const lib = libraries?.inet;
      if (lib === undefined)
        throw new DecodeError(`Column "${column}" is an ip-address Address4 or Address6 by js.codecs.inet in the project file, and this query's module imports no ip-address: build it again.`);
      try {
        return v.includes(":") ? new lib.Address6(v) : new lib.Address4(v);
      } catch {
        throw new DecodeError(`Column "${column}" holds ${JSON.stringify(v)}, which ip-address does not read (js.codecs.inet is ip-address in the project file). Cast it to text in the statement (${column}::text) to read it as it is.`);
      }
    }
    case "bytes:string":
      return v instanceof Uint8Array ? base64(v) : v;
    default: {
      const cls = TEMPORAL[codec];
      const refuse = (shown2) => new DecodeError(`Column "${column}" holds ${shown2}, which no Temporal.${cls} holds (js.codecs.${FAMILY[codec]} is Temporal.${cls} in the project file). Map it in the statement (nullif(${column}, 'infinity')), or cast it to text (${column}::text) to read it as it is.`);
      if (typeof v !== "string")
        throw refuse(describe(v));
      const temporal = temporalClass(codec, column, "Column");
      const text = codec === "duration" ? isoDuration(v) : codec === "time" ? v : isoDate2(v);
      if (SHAPE[codec]?.test(text) === false)
        throw refuse(JSON.stringify(v));
      try {
        return temporal.from(text);
      } catch (e) {
        if (e instanceof RangeError)
          throw refuse(JSON.stringify(v));
        throw e;
      }
    }
  }
}
function nestsArray(plan) {
  return typeof plan === "object" ? "array" in plan || "elements" in plan : VECTOR_CLASS[plan] !== undefined;
}
var VECTOR_CLASS = { "vector:float32": "Float32Array", "vector:float16": "Float16Array" };
function vectorClass(codec, name, what) {
  const cls = globalThis[VECTOR_CLASS[codec]];
  if (cls === undefined)
    throw new (what === "Column" ? DecodeError : ParameterError)(`${what} "${name}" is a ${VECTOR_CLASS[codec]} by js.codecs.vector in the project file, and this JavaScript runtime has none. Run on one that has it, or leave js.codecs.vector out.`);
  return cls;
}
function decodePlan(plan, v, column, libraries) {
  if (v === null || v === undefined)
    return v;
  if (typeof plan === "string")
    return decodeCodec(plan, v, column, libraries);
  if ("geometry" in plan)
    return decodeGeometry(plan, v, column);
  if ("array" in plan) {
    const element = (e) => Array.isArray(e) && !nestsArray(plan.array) ? e.map(element) : decodePlan(plan.array, e, column, libraries);
    return Array.isArray(v) ? v.map(element) : v;
  }
  if ("elements" in plan)
    return Array.isArray(v) ? v.map((e, i) => plan.elements[i] == null ? e : decodePlan(plan.elements[i], e, column, libraries)) : v;
  if (typeof v !== "object")
    return v;
  if ("fields" in plan) {
    const o = { ...v };
    for (const [name, p2] of Object.entries(plan.fields))
      if (name in o)
        o[name] = decodePlan(p2, o[name], column, libraries);
    return o;
  }
  const u = v;
  const p = typeof u.tag === "string" ? plan.tags[u.tag] : undefined;
  return p === undefined ? u : { ...u, value: decodePlan(p, u.value, column, libraries) };
}
function decodeCodecs(rows, plans, libraries) {
  const entries = Object.entries(plans);
  for (const row of rows) {
    if (row === null || typeof row !== "object")
      continue;
    const r = row;
    for (const [column, plan] of entries)
      if (column in r)
        r[column] = decodePlan(plan, r[column], column, libraries);
  }
  return rows;
}
var tag = (v) => Object.prototype.toString.call(v);
function mysqlTime(v, refuse) {
  if (v.years || v.months || v.weeks)
    throw refuse();
  const part = (n, unit) => BigInt(Math.abs(n)) * BigInt(unit);
  const micros = part(v.days, 86400000000) + part(v.hours, 3600000000) + part(v.minutes, 60000000) + part(v.seconds, 1e6) + part(v.milliseconds, 1000) + part(v.microseconds, 1) + BigInt(Math.abs(v.nanoseconds)) / BigInt(1000);
  if (micros > BigInt(838 * 3600 + 59 * 60 + 59) * BigInt(1e6))
    throw refuse();
  const seconds = Number(micros / BigInt(1e6));
  const fraction = String(Number(micros % BigInt(1e6))).padStart(6, "0").replace(/0+$/, "");
  const pad = (n) => String(n).padStart(2, "0");
  return `${v.sign < 0 ? "-" : ""}${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}${fraction && `.${fraction}`}`;
}
function encodeCodec(codec, v, name, dialect, libraries) {
  if (v === null || v === undefined)
    return v;
  const refuse = (expected) => new ParameterError(`Parameter "${name}" takes ${expected}, as js.codecs.${FAMILY[codec]} in the project file says; got ${describe(v)}.`);
  if (codec === "set:array") {
    if (!Array.isArray(v) || !v.every((m) => typeof m === "string"))
      throw refuse("an array of the SET's members");
    return new Set(v);
  }
  const vector = VECTOR_CLASS[codec];
  if (vector !== undefined) {
    if (tag(v) !== `[object ${vector}]`)
      throw refuse(`a ${vector}`);
    return Array.from(v);
  }
  if (Array.isArray(v))
    return v.map((e) => encodeCodec(codec, e, name, dialect, libraries));
  switch (codec) {
    case "decimal:number":
      if (typeof v !== "number")
        throw refuse("a number");
      return String(v);
    case "inet:ip-address": {
      const lib = libraries?.inet;
      const o = v;
      const ours = lib !== undefined && (v instanceof lib.Address4 || v instanceof lib.Address6);
      if (!ours && !(o !== null && typeof o === "object" && typeof o.address === "string" && typeof o.subnetMask === "number" && typeof o.correctForm === "function"))
        throw refuse("an ip-address Address4 or Address6");
      return v.address;
    }
    case "decimal:decimal.js":
    case "decimal:bignumber.js":
    case "decimal:big.js": {
      if (!isDecimalValue(codec, libraries?.decimal, v))
        throw refuse(`a ${DECIMAL_LIBRARIES[libraryOf(codec)].type} from ${libraryOf(codec)}`);
      return v.toFixed();
    }
    case "bytes:string": {
      if (typeof v !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(v) || v.length % 4 === 1)
        throw refuse("binary data as its base64");
      return fromBase64(v);
    }
    default: {
      const cls = TEMPORAL[codec];
      if (tag(v) !== `[object Temporal.${cls}]`)
        throw refuse(`a Temporal.${cls}`);
      if ((dialect === "postgres" || dialect === "mysql") && pastMicroseconds(codec, v)) {
        throw new ParameterError(`Parameter "${name}" holds ${String(v)}, a Temporal.${cls} past the microsecond, which ${dialect === "mysql" ? "MySQL" : "Postgres"} would round. Round it first: .round({ smallestUnit: "microsecond" }).`);
      }
      if (codec === "duration" && dialect === "mysql")
        return mysqlTime(v, () => refuse("a Temporal.Duration a MySQL TIME holds, of days and less and within \xB1838:59:59"));
      const text = String(v);
      return dialect === "sqlite" && codec === "datetime" ? text.replace("T", " ") : text;
    }
  }
}
function decodeGeometry(plan, v, column) {
  const refuse = (why) => new DecodeError(`Column "${column}" holds ${why} (js.codecs.geometry is GeoJSON in the project file). Cast it to text in the statement (ST_AsText(${column})) to read it as it is.`);
  let bytes;
  let srid = plan.srid;
  if (typeof v === "string")
    bytes = fromHex2(v, refuse);
  else if (v instanceof Uint8Array) {
    bytes = v;
    if (plan.geometry === "mysql") {
      if (v.byteLength < 4)
        throw refuse(`${v.byteLength} bytes, too few for a MySQL geometry`);
      srid = new DataView(v.buffer, v.byteOffset, 4).getUint32(0, true);
      bytes = v.subarray(4);
    }
  } else
    return v;
  const read = fromWkb(bytes, srid, refuse);
  return { ...read.geometry, srid: read.srid };
}
function encodeGeometry(plan, v, name) {
  const refuse = (why) => new ParameterError(`Parameter "${name}" takes a GeoJSON geometry, as js.codecs.geometry in the project file says; got ${why}.`);
  if (v === null || typeof v !== "object" || Array.isArray(v))
    throw refuse(describe(v));
  const given = v.srid;
  if (given !== undefined && !(Number.isInteger(given) && given >= 0 && given <= 4294967295))
    throw refuse(`an srid of ${describe(given)}, which is no SRID`);
  const srid = given ?? plan.srid;
  switch (plan.geometry) {
    case "postgres":
      return toHex(toWkb(v, srid, true, refuse));
    case "mysql": {
      const wkb = toWkb(v, 0, false, refuse);
      if (new DataView(wkb.buffer).getUint32(1, true) >= 1000)
        throw refuse(`a geometry with Z coordinates, which MySQL keeps none of`);
      const out = new Uint8Array(4 + wkb.byteLength);
      new DataView(out.buffer).setUint32(0, srid, true);
      out.set(wkb, 4);
      return out;
    }
  }
}
function pastMicroseconds(codec, v) {
  const t = v;
  if (codec === "instant")
    return t.epochNanoseconds % BigInt(1000) !== BigInt(0);
  if (codec === "datetime" || codec === "time")
    return t.nanosecond !== 0;
  return codec === "duration" && t.nanoseconds % 1000 !== 0;
}
function encodePlan(plan, v, name, dialect, libraries) {
  if (v === null || v === undefined)
    return v;
  if (typeof plan === "string")
    return encodeCodec(plan, v, name, dialect, libraries);
  if ("geometry" in plan)
    return encodeGeometry(plan, v, name);
  if ("array" in plan) {
    const element = (e) => Array.isArray(e) && !nestsArray(plan.array) ? e.map(element) : encodePlan(plan.array, e, name, dialect, libraries);
    return Array.isArray(v) ? v.map(element) : v;
  }
  if ("elements" in plan)
    return Array.isArray(v) ? v.map((e, i) => plan.elements[i] == null ? e : encodePlan(plan.elements[i], e, name, dialect, libraries)) : v;
  if (typeof v !== "object")
    return v;
  if ("fields" in plan) {
    const o = { ...v };
    for (const [field, p2] of Object.entries(plan.fields))
      if (field in o)
        o[field] = encodePlan(p2, o[field], name, dialect, libraries);
    return o;
  }
  const u = v;
  const p = typeof u.tag === "string" ? plan.tags[u.tag] : undefined;
  return p === undefined ? u : { ...u, value: encodePlan(p, u.value, name, dialect, libraries) };
}
var U8 = Uint8Array;
var NodeBuffer2 = globalThis.Buffer;
var g = globalThis;
function base64(bytes) {
  if (U8.prototype.toBase64)
    return U8.prototype.toBase64.call(bytes);
  if (NodeBuffer2)
    return NodeBuffer2.from(bytes).toString("base64");
  let s = "";
  for (const b of bytes)
    s += String.fromCharCode(b);
  return g.btoa(s);
}
function fromBase64(text) {
  if (U8.fromBase64)
    return U8.fromBase64(text);
  if (NodeBuffer2)
    return new Uint8Array(NodeBuffer2.from(text, "base64"));
  return Uint8Array.from(g.atob(text), (c) => c.charCodeAt(0));
}

// node_modules/reylo/src/execute.js
function execute(client, query, params = {}) {
  const c = underneath(client);
  if (isKnex(c))
    return onKnexConnection(c, query.dialect, (connection) => execute(connection, query, params));
  const runSync = query.runtime.runSync;
  if (runSync && (isSyncSqlite(c) || isDurableObjectSql(c)))
    return withCodecs(query, executeSyncSqlite(c, query, params, runSync));
  const nonFinite = query.dialect === "postgres" && query.nonFinite !== undefined && query.columns !== undefined ? rowMasks(query.columns, query.nonFinite) : [];
  const arrays = query.dialect === "postgres" && !query.nestedArrays ? (query.columns ?? []).filter(([, kind]) => kind.endsWith("[]")) : [];
  if (!nonFinite.length && !arrays.length)
    return withCodecs(query, executeAsync(c, query, params));
  return withCodecs(query, executeAsync(c, query, params).then((rows) => {
    for (const row of rows) {
      for (const [name, at] of nonFinite)
        row[name] = numbersInJson(row[name], at, name);
      for (const [name, kind] of arrays)
        withinDimensions(row[name], kind, name);
    }
    return rows;
  }));
}
function withCodecs(query, rows) {
  const codecs = query.codecs;
  if (codecs === undefined || Object.keys(codecs).length === 0)
    return rows;
  return Array.isArray(rows) ? decodeCodecs(rows, codecs, query.libraries) : rows.then((r) => decodeCodecs(r, codecs, query.libraries));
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
async function onKnexConnection(knex, dialect, run) {
  const driver = knex.client.driverName;
  const database = typeof driver === "string" && Object.hasOwn(knexDrivers, driver) ? knexDrivers[driver] : undefined;
  if (typeof driver === "string" && database === undefined)
    throw new TypeError(`reylo cannot run on a Knex instance over ${driver}: it reads the connections of ${Object.keys(knexDrivers).join(", ")}.`);
  if (database !== undefined && database !== dialect)
    throw new TypeError(`reylo cannot run a ${dialect} statement on a Knex instance for ${driver}, a ${database} driver: pass a Knex instance for ${dialect}.`);
  if (typeof knex.isCompleted === "function" && knex.isCompleted())
    throw new Error("reylo cannot run a statement on a Knex transaction that has already committed or rolled back: its connection is back in the pool.");
  const connection = await knex.client.acquireConnection();
  try {
    return await run(connection);
  } finally {
    await knex.client.releaseConnection(connection);
  }
}
function executeSync(client, query, params = {}) {
  const c = underneath(client);
  const refuse = (why) => new TypeError(`runSync takes a synchronous SQLite client (better-sqlite3, node:sqlite, bun:sqlite, the Database of @tursodatabase/database/compat, an oo1 Database of @sqlite.org/sqlite-wasm, sql.js's Database or a Durable Object's ctx.storage.sql); ${why}. run takes every client.`);
  const runSync = query.runtime.runSync;
  if (!runSync)
    throw refuse(`a ${query.dialect} statement has none`);
  if (!isSyncSqlite(c) && !isDurableObjectSql(c))
    throw refuse("this client answers through a promise");
  const rows = executeSyncSqlite(c, query, params, runSync);
  if (Array.isArray(rows))
    return withCodecs(query, rows);
  rows.catch(() => {});
  throw refuse("this client's statement answered with a promise");
}
function executeSyncSqlite(c, query, params, runSync) {
  if (isSqlJs(c) && !sqlJsCurrent(c))
    throw new TypeError(`This sql.js binds a BigInt as its text and throws SQLite's errors with no code, which .try() could not tell apart: reylo takes sql.js ${SQLJS_MIN} or later.`);
  checkParams(query, params);
  return runSync(c, query, statement(query, params));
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
function isDurableObjectSql(c) {
  return c != null && typeof c.exec === "function" && typeof c.prepare !== "function" && typeof c.all !== "function" && "databaseSize" in c;
}
function isSyncSqlite(c) {
  return c != null && typeof c.prepare === "function" && (typeof c.batch !== "function" || typeof c.maxWriteReplicationIndex === "function") && typeof c.all !== "function" && typeof c.execute !== "function" && typeof c.unsafe !== "function" && !isTurso(c);
}
function isTurso(c) {
  return typeof c.prepare === "function" && (typeof c.connect === "function" && typeof c.maxWriteReplicationIndex === "function" || typeof c.all === "function" && typeof c.batch === "function");
}
async function executeAsync(c, query, params) {
  if (c == null || typeof c !== "object" && typeof c !== "function")
    throw unsupported(c, query.dialect);
  if ("~effect/sql/SqlClient" in c || /* @__PURE__ */ Symbol.for("@effect/sql/SqlClient") in c)
    throw new TypeError(`reylo cannot run a statement on an Effect SQL client: .run() takes a driver's own client, and Effect SQL's statements are Effects, which only Effect's runtime runs.`);
  checkParams(query, params);
  if (query.dialect === "postgres")
    await checkMoneyLocale(c, query);
  const rows = await query.runtime.run(c, query, statement(query, params));
  if (rows === undefined)
    throw unsupported(c, query.dialect);
  return rows;
}
var moneyLocales = /* @__PURE__ */ new WeakSet;
var moneyParams = /* @__PURE__ */ new WeakMap;
function holdsMoney(t) {
  if (t.kind === "opaque")
    return bareName(t) === "money";
  if (t.kind === "array")
    return holdsMoney(t.element.type);
  if (t.kind === "struct")
    return t.fields.some((f) => holdsMoney(f.type));
  return false;
}
async function checkMoneyLocale(c, query) {
  let name = moneyParams.get(query);
  if (name === undefined)
    moneyParams.set(query, name = Object.entries(query.inputs ?? {}).find(([, input]) => holdsMoney(input.type))?.[0] ?? null);
  if (name === null || moneyLocales.has(c))
    return;
  let written;
  try {
    const rows = await executeAsync(c, { dialect: "postgres", runtime: query.runtime, sql: MONEY_CHECK, params: [], text: MONEY_CHECK, order: [], marks: [], columns: [["m", "text"]] }, {});
    written = rows[0]?.m;
  } catch {
    return;
  }
  if (written === "$1,234.50")
    return void moneyLocales.add(c);
  throw new ParameterError(`Parameter "${name}" is a Postgres money, which Postgres reads in the session's lc_monetary, and this session writes 1234.50 as ${JSON.stringify(written)}, not the C locale's "$1,234.50", so it could store the parameter as another amount. Set lc_monetary = 'C' on the session, the role or the database, or cast the parameter to numeric in the statement (:${name}::numeric).`);
}
var MONEY_CHECK = "select 1234.50::numeric::money::text as m";
function checkParams(query, input) {
  if (input !== null && typeof input === "object" && !Array.isArray(input))
    return;
  const keys = query.params.map((name) => `${/^(?:[A-Za-z_$][\w$]*|\d+)$/.test(name) ? name : JSON.stringify(name)}: ...`);
  const takes = keys.length ? `This statement takes { ${keys.join(", ")} }.` : "This statement takes none: leave them out.";
  throw new ParameterError(`The parameters must be an object keyed by parameter name, or by number for positional placeholders ({ 1: ..., 2: ... }); got ${Array.isArray(input) ? "an array" : String(input)}. ${takes}`);
}
function statement(query, params) {
  const compiled = compile(query);
  const bound = { text: compiled.text, values: compiled.order.map((name) => value(params, name)), names: compiled.order, marks: compiled.marks };
  bound.names.forEach((name, i) => {
    const input = query.inputs?.[name];
    const type = input?.type;
    const schema = input?.schema;
    if (schema !== undefined) {
      let v = given(params, name);
      const { cloneJson, validate, withDefaults } = checksFor(query, name);
      if (v === undefined && schema !== null && typeof schema === "object" && "default" in schema)
        v = cloneJson(schema.default);
      if (v !== undefined && v !== null) {
        v = withDefaults(schema, v);
        const failure = validate(schema, v);
        if (failure)
          throw new ParameterError(`Parameter "${name}"${failure.path ? ` at ${failure.path}` : ""} ${failure.message}.`);
      } else if (input?.nullable === false) {
        if (v === undefined || validate(schema, null))
          refuseNull(name, v);
        v = JSON_NULL;
      }
      bound.values[i] = v === undefined ? null : v;
      return;
    }
    if (input?.codec !== undefined)
      bound.values[i] = encodePlan(input.codec, bound.values[i], name, query.dialect, query.libraries);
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
    let jsonNull = false;
    if (input?.nullable === false && bound.values[i] === null) {
      if (type?.kind === "json" && given(params, name) !== undefined && !refusesNull(query, type))
        jsonNull = true;
      else if (type?.kind === "json" || refusesNull(query, type))
        refuseNull(name, given(params, name));
    }
    if (type?.kind === "array" && Array.isArray(bound.values[i]) && query.dialect !== "clickhouse") {
      const at = nullElement(bound.values[i]);
      if (at !== undefined)
        throw new ParameterError(`Parameter "${name}" is an array whose elements may not be null, and the element at ${at} is. Leave it out of the array.`);
    }
    const cast = query.inputs?.[name]?.cast;
    if (cast !== undefined && type !== undefined)
      checksFor(query, name).checkCast(name, cast, type, bound.values[i], query.dialect);
    checkTime(type, name, bound.values[i], query.dialect);
    checkBinary(type, name, bound.values[i], query.dialect);
    bound.values[i] = jsonNull ? JSON_NULL : encode(type, bound.values[i], query.dialect, name);
  });
  if (query.dialect !== "postgres")
    bound.values = bound.values.map((v, i) => isJsonValue(query, bound.names[i], v) && query.inputs?.[bound.names[i]]?.members === undefined ? jsonText(v) : v);
  if (query.dialect === "sqlite")
    bound.values.forEach((v, i) => {
      if (typeof v === "bigint" && (v >= 2n ** 63n || v < -(2n ** 63n)))
        throw new ParameterError(`Parameter "${bound.names[i]}" is ${v}, outside the 64-bit integers SQLite holds (-2^63 to 2^63 - 1), so no SQLite driver binds it exactly.`);
    });
  const sent = sentText(query, bound.text);
  const moved = sent.length - bound.text.length;
  if (query.dialect === "clickhouse" && moved > 0 && bound.marks !== undefined)
    bound.marks = bound.marks.map(([start, end]) => [start + moved, end + moved]);
  bound.text = sent;
  return bound;
}
function sentText(query, text) {
  return query.sqlcommenter && query.source ? withSqlcommenter(text, query.source, query.dialect) : text;
}
function rawStatement(query, params) {
  checkParams(query, params);
  const bound = statement(query, params);
  const { text, values, names } = bound;
  if (query.dialect !== "postgres")
    return { text, values };
  return { text, values: values.map((v, i) => postgresText(query, names[i], v)) };
}
function postgresText(query, name, v) {
  if (v == null)
    return null;
  const t = query.inputs?.[name]?.type;
  if (isJsonValue(query, name, v))
    return jsonText(v);
  if (Array.isArray(v) && t?.kind === "array")
    return arrayLiteral(t.element.type.kind === "json" ? v.map((e) => e == null ? e : JSON.stringify(e)) : v, query.inputs?.[name]?.delimiter);
  if (Array.isArray(v))
    return arrayLiteral(v);
  if (v instanceof Uint8Array)
    return asByteaHex(v);
  if (typeof v === "boolean")
    return v ? "t" : "f";
  if (v instanceof Date)
    return dateText(v);
  if (typeof v === "object")
    return JSON.stringify(v);
  return String(v);
}
function checksFor(query, name) {
  if (query.checks)
    return query.checks;
  throw new ParameterError(`Parameter "${name}" is a typed JSON, structured or cast parameter, which the run time checks with Reylo's checks; a query defined by hand passes them: defineQuery({ \u2026, checks }) with checks from "reylo".`);
}
function nullElement(array, path = "") {
  for (let i = 0;i < array.length; i++) {
    const e = array[i];
    if (e == null)
      return `${path}[${i}]`;
    if (Array.isArray(e)) {
      const inner = nullElement(e, `${path}[${i}]`);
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
var jsonText = (v) => JSON.stringify(jsonValue(v));
var isTime = (type, dialect) => type !== undefined && columnKind(type, dialect).split("|").every((part) => part === "timestamp" || part === "timestamptz" || part === "date");
function checkTime(type, name, v, dialect) {
  if (type === undefined || v == null)
    return;
  if (type.kind === "array") {
    if (Array.isArray(v))
      for (const e of v)
        checkTime(Array.isArray(e) ? type : type.element.type, name, e, dialect);
    return;
  }
  const kind = columnKind(type, dialect);
  if (kind === "timestamptz") {
    if (v instanceof Date) {
      throw new ParameterError(`Parameter "${name}" is a timestamptz, which takes the instant as a string that names its zone, as \`.run()\` returns one, not a Date: pass date.toISOString() ("2026-10-12T19:06:48.282Z").`);
    }
    if (typeof v === "string" && !zoned.test(v.trim())) {
      throw new ParameterError(`Parameter "${name}" is a timestamptz, an instant, so a string for it names its zone ("2026-10-12T19:06:48.282Z", "2026-10-12 19:06:48+09", "2026-10-12 19:06:48 America/Los_Angeles"); got ${JSON.stringify(v)}, which the server would read in the session's time zone.`);
    }
  } else if (v instanceof Date && kind.split("|").every((part) => part === "timestamp" || part === "date")) {
    throw new ParameterError(`Parameter "${name}" is a ${kind === "date" ? "date" : "timestamp"} without a time zone, so it takes the wall-clock text ("2026-10-12 19:06:48.282", "2026-10-12"), not a Date: drivers write a Date's time in different zones (the app's, the server's or UTC).`);
  }
}
function checkBinary(type, name, v, dialect) {
  if (type === undefined || v == null)
    return;
  if (type.kind === "array" && columnKind(type, dialect).endsWith("[]")) {
    if (Array.isArray(v))
      for (const e of v)
        checkBinary(Array.isArray(e) ? type : type.element.type, name, e, dialect);
    return;
  }
  if (columnKind(type, dialect) !== "bytes" || v instanceof Uint8Array)
    return;
  throw new ParameterError(`Parameter "${name}" is binary data, so it takes a Uint8Array (a Buffer is one), as \`.run()\` returns one; got ${describe(v)}. ${v instanceof ArrayBuffer ? "Wrap an ArrayBuffer in one: new Uint8Array(buffer)." : "Decode base64 or hex text into one first."}`);
}
function encode(type, v, dialect, name) {
  if (type === undefined || v == null)
    return v;
  if (dialect === "clickhouse")
    return v;
  if (dialect === "sqlite")
    return typeof v === "boolean" ? v ? 1 : 0 : v;
  if (dialect === "mysql") {
    if (type.kind === "array" && isMysqlSet(type) && v instanceof Set) {
      const labels = type.element.type.kind === "enum" ? type.element.type.values.map((l) => l.value) : undefined;
      return (labels === undefined ? [...v] : [...v].sort((a, b) => labels.indexOf(a) - labels.indexOf(b))).join(",");
    }
    return type.kind === "array" && bareName(type) === "vector" && Array.isArray(v) ? vectorText(v, name, "a VECTOR") : v;
  }
  const kind = columnKind(type, dialect);
  if (!kind.endsWith("[]") && (isRowKind(kind) || GEOMETRIC_KINDS.has(kind) || isRangeKind(kind) || isMultirangeKind(kind)))
    return postgresLiteral(type, v, (message) => {
      throw new ParameterError(`Parameter "${name}" is ${message}`);
    });
  if (type.kind === "array" && kind.endsWith("[]"))
    return Array.isArray(v) ? v.map((e) => encode(Array.isArray(e) && !isArrayValued(columnKind(type.element.type, dialect)) ? type : type.element.type, e, dialect, name)) : v;
  if (kind === "vector" && Array.isArray(v)) {
    if (!v.length)
      throw new ParameterError(`Parameter "${name}" is a pgvector ${bareName(type)}, which has one dimension at least; got an empty array.`);
    return vectorText(v, name, `a pgvector ${bareName(type)}`);
  }
  if (kind === "hstore" && typeof v === "object")
    return hstoreText(v, (message) => {
      throw new ParameterError(`Parameter "${name}" ${message}`);
    });
  if (kind === "money" && (typeof v !== "string" || !/^-?\d+(?:\.\d{1,2}0*)?$/.test(v)))
    throw new ParameterError(`Parameter "${name}" is a Postgres money, which holds cents: pass its decimal text, with two digits after the point at most (1234.56); got ${describe(v)}.`);
  if (typeof v !== "string")
    return v;
  if (isTime(type, dialect))
    return postgresYear(v);
  return kind === "interval" ? postgresInterval(v) : v;
}
var GEOMETRIC_KINDS = /* @__PURE__ */ new Set(["point", "line", "lseg", "box", "path", "polygon", "circle"]);
function vectorText(v, name, what) {
  v.forEach((e, i) => {
    if (typeof e !== "number" || !Number.isFinite(e)) {
      throw new ParameterError(`Parameter "${name}" is ${what}, an array of finite numbers, and the element at [${i}] is ${typeof e === "string" ? JSON.stringify(e) : typeof e === "number" ? e : typeof e}.`);
    }
  });
  return JSON.stringify(v);
}
function asByteaHex(v) {
  if (!(v instanceof Uint8Array))
    return v;
  let hex = "\\x";
  for (const byte of v)
    hex += (byte < 16 ? "0" : "") + byte.toString(16);
  return hex;
}
function arrayLiteral(array, delim = ",") {
  let out = "{";
  for (let i = 0;i < array.length; i++) {
    const v = array[i];
    if (i)
      out += delim;
    if (v == null)
      out += "NULL";
    else if (Array.isArray(v))
      out += arrayLiteral(v, delim);
    else if (ArrayBuffer.isView(v))
      out += "\\" + asByteaHex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    else
      out += `"${(v instanceof Date ? dateText(v) : typeof v === "object" ? JSON.stringify(v) : String(v)).replace(/[\\"]/g, "\\$&")}"`;
  }
  return out + "}";
}
function dateText(d) {
  const pad = (n, width = 2) => String(n).padStart(width, "0");
  const year = d.getFullYear();
  const offset = -d.getTimezoneOffset();
  const abs = Math.abs(offset);
  return `${pad(year < 1 ? 1 - year : year, 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}${year < 1 ? " BC" : ""}`;
}
function compile(query) {
  if (query.text && query.order)
    return { text: query.text, order: query.order, marks: query.marks };
  return { text: query.sql, order: query.params, marks: query.marks };
}
var accepted = {
  postgres: "query(text, values) as on pg, PGlite, Neon, @vercel/postgres, pg-promise and Drizzle's Postgres driver; unsafe(text, values) as on postgres.js and Bun.sql; Neon's neon() function; a Slonik pool, connection or transaction; or a Drizzle database or Knex instance over one of them",
  clickhouse: "a client of @clickhouse/client or @clickhouse/client-web, whose exec() runs the statement",
  mysql: "execute(text, values) as on mysql2 and PlanetScale; query(text, values) as on mariadb's pool or connection, from its promise or callback API; unsafe(text, values) as on Bun.sql; a mysql2 callback pool or connection; or a Drizzle database or Knex instance over one of them",
  sqlite: "prepare(sql) as on better-sqlite3, node:sqlite, bun:sqlite, Turso's @tursodatabase/database, Cloudflare D1, the oo1 Database of @sqlite.org/sqlite-wasm and sql.js; exec(sql, ...values) as on a Durable Object's ctx.storage.sql; execute({ sql, args }) as on @libsql/client; all(sql, params) as on sqlite3 and sqlite; unsafe(text, values) as on Bun.sql; or a Drizzle database or Knex instance over one of them"
};
function unsupported(c, dialect) {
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
  const hint = typeof o?.db?.prepare === "function" ? " A tag store is not a client: pass its database, store.db." : typeof o?.selectFrom === "function" && typeof o.executeQuery === "function" ? ` Kysely decodes the values of its queries itself${o.isTransaction === true ? inTx : ": pass the pool or database its dialect was made with."}` : typeof o?.$queryRawUnsafe === "function" ? ` Prisma decodes the values of its queries itself${typeof o.$transaction !== "function" ? inTx : ": pass a client of your database's driver, such as the pool its driver adapter was made with."}` : dialect === "postgres" && (typeof c === "function" || typeof o?.query === "function" || typeof o?.unsafe === "function") ? " It is none of those drivers' clients. A wrapper around one hands back the values its driver already converted, a Date for a timestamp and a string for a bigint, which reylo cannot read back: pass the driver's own pool, client or transaction, or keep the wrapper one of them, as a subclass or a proxy." : "";
  return new TypeError(`reylo cannot run a ${dialect} statement on ${seen}. It takes a client with ${accepted[dialect]}.${hint}`);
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
  const decoders = (mapped ? module.columns : undefined)?.map(([name, kind, delim], i) => {
    const decode = module.runtime.decoder(name, kind, delim, module.nonFinite?.[i] ?? undefined, module.nestedArrays);
    const plan = module.codecs?.[name];
    return plan === undefined ? decode : (v) => decodePlan(plan, decode(v), name, module.libraries);
  });
  const columns = decoders && module.columns?.map(([name], i) => Object.freeze({ name, decode: decoders[i] }));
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
      if (names === undefined || decoders === undefined)
        throw new TypeError("A query defined by hand without its columns cannot map rows to its output: a module a build step writes carries them.");
      const n = names.length;
      const fns = decoders;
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
    return Promise.resolve(all).then((rows2) => normalize(rows2, columns));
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
  return columns !== undefined && columns.length > 0 && !columns.some(([, kind]) => kind === "unknown" || kind.split("|").includes("int8"));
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
  return normalize(sql.exec(text, ...values).toArray(), columns);
}
function runSqliteWasm(db, text, values, columns) {
  const st = db.prepare(text);
  try {
    if (values.length)
      st.bind(values);
    const rows = [];
    while (st.step())
      rows.push(st.get([]));
    return rows.length ? normalize(byPosition(rows, columns, () => st.getColumnNames()), columns) : rows;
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
var DIGITS = /^[+-]?\d+$/;
function plan(name, kind, exact) {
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
    return { name, big: (v) => exactInteger(v, name), num: exact ? undefined : (v) => exactInteger(v, name), str: (v) => DIGITS.test(v) ? exactInteger(BigInt(v), name) : refuse(v), blob };
  const digits = (v) => DIGITS.test(v) ? exactInteger(BigInt(v), name) : texts ? v : refuse(v);
  const str = numericOnly(kinds) || numbers && !texts ? digits : texts ? undefined : refuse;
  if (!exact && kinds.includes("int"))
    return { name, big: (v) => exactInteger(v, name), num: (v) => Number.isInteger(v) ? exactInteger(v, name) : v, str, blob };
  if (!numbers && !texts)
    return { name, big: refuse, num: refuse, str, blob };
  return { name, big: (v) => exactInteger(v, name), num: undefined, str, blob };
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
function normalize(rows, columns, { exact = false, d1 = false } = {}) {
  if (!Array.isArray(rows) || !rows.length)
    return Array.isArray(rows) ? rows : [];
  if (hasProto(columns) && !Object.hasOwn(rows[0], "__proto__"))
    throw new DecodeError(`This client cannot return a column named __proto__: it builds each row by assigning each name, which sets the object's prototype and loses the value. Give the column an alias in the statement.`);
  const plans = (columns ? lastOfEach(columns) : Object.keys(rows[0]).map((name) => [name, "unknown"])).map(([name, kind]) => plan(name, kind, exact));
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
        return coerce("bytes", v, p.name);
      return v;
  }
  return v;
}
function sqliteDecoder(name, kind) {
  const p = plan(name, kind, false);
  return (v) => normalized(p, v, false);
}
function numberOrDigits(v, type, driver) {
  if (typeof v !== "bigint")
    return v;
  if (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER))
    return Number(v);
  if (type !== undefined && columnKind(type, "sqlite") === "int8")
    return String(v);
  const digits = "pass it as a string of digits, which SQLite stores as that integer in an INTEGER column";
  if (driver === "durable-object")
    throw new ParameterError(`A Durable Object's SQL storage binds no BigInt, and ${v} is past 2^53 - 1, where a number stops being exact: ${digits}.`);
  if (driver === "d1")
    throw new ParameterError(`Cloudflare D1 binds no BigInt, and ${v} is past 2^53 - 1, where a number stops being exact: ${digits}.`);
  throw new ParameterError(`sqlite3 binds a BigInt as NULL, and ${v} is past 2^53 - 1, where a number stops being exact: ${digits}, or run the statement on better-sqlite3, node:sqlite or libSQL, which bind a BigInt.`);
}
async function runSqlite(c, query, { text, values, names }) {
  if (isTurso(c))
    tursoValues(names, values);
  const type = (i) => query.inputs?.[names[i]]?.type;
  const columns = query.columns;
  if (typeof c.unsafe === "function")
    return normalize(await c.unsafe(text, values), columns);
  if (typeof c.execute === "function") {
    const result = await c.execute({ sql: text, args: values });
    return normalize(libsqlRows(result.rows, columns, Array.isArray(result.columns) ? result.columns : undefined), columns);
  }
  if (isTurso(c))
    return await runTurso(c, text, values, columns);
  if (typeof c.getDatabaseInstance === "function")
    return normalize(await c.all(text, values.map((v, i) => numberOrDigits(v, type(i), "sqlite3"))), columns);
  if (typeof c.all === "function" && typeof c.exec === "function") {
    const bound = values.map((v, i) => numberOrDigits(v, type(i), "sqlite3"));
    return normalize(await new Promise((resolve, reject) => c.all(text, bound, (error, rows) => error ? reject(error) : resolve(rows))), columns);
  }
  if (typeof c.prepare === "function") {
    const prepared = c.prepare(text);
    if (typeof prepared.first === "function")
      return normalize((await prepared.bind(...values.map((v, i) => numberOrDigits(v, type(i), "d1"))).all()).results, columns, { d1: true });
    return normalize(await prepared.all(...values), columns);
  }
  return;
}
function tursoValues(names, values) {
  values.forEach((v, i) => {
    if (v === 2 ** 63)
      throw new ParameterError(`Parameter "${names[i]}" is 2^63 (9223372036854775808), which Turso's engine binds as 2^63 - 1 (9223372036854775807), so it would store another number.`);
  });
}
function sqliteWasmValues(names, values) {
  values.forEach((v, i) => {
    if (typeof v === "number" && Number.isInteger(v) && (v >= 2 ** 63 || v < -(2 ** 63)))
      throw new ParameterError(`Parameter "${names[i]}" is ${v}, a whole number past 2^63, which SQLite Wasm binds as a 64-bit integer that wraps around, so it would store another number.`);
  });
  return values;
}
function runSqliteSync(c, query, { text, values, names }) {
  if (typeof c.maxWriteReplicationIndex === "function" && typeof c.sync !== "function")
    tursoValues(names, values);
  if (isDurableObjectSql(c))
    return runDurableObject(c, text, values.map((v, i) => numberOrDigits(v, query.inputs?.[names[i]]?.type, "durable-object")), query.columns);
  if (isSqliteWasm(c))
    return runSqliteWasm(c, text, sqliteWasmValues(names, values), query.columns);
  if (isSqlJs(c))
    return runSqlJs(c, text, values, query.columns);
  return runSyncSqlite(c, text, values, query.columns);
}
var sqlite = { dialect: "sqlite", run: runSqlite, runSync: runSqliteSync, readError: readSqliteError, readErrorSync: readSqliteError, decoder: sqliteDecoder };

// node_modules/reylo/src/trace.js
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

// node_modules/reylo/src/json-schema.js
var ATOM = "[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+";
var DOT_STRING = new RegExp(`^${ATOM}(?:\\.${ATOM})*$`);
var UNRESERVED = "A-Za-z0-9\\-._~";
var SUB_DELIMS = "!$&'()*+,;=";
var PCT = "%[0-9A-Fa-f]{2}";
var PCHAR = `(?:[${UNRESERVED}${SUB_DELIMS}:@]|${PCT})`;
var URI = new RegExp(`^([A-Za-z][A-Za-z0-9+.-]*):(?://([^/?#]*))?((?:/|${PCHAR})*)(?:\\?((?:${PCHAR}|[/?])*))?(?:#((?:${PCHAR}|[/?])*))?$`);
var USERINFO = new RegExp(`^(?:[${UNRESERVED}${SUB_DELIMS}:]|${PCT})*$`);
var REG_NAME = new RegExp(`^(?:[${UNRESERVED}${SUB_DELIMS}]|${PCT})*$`);
// node_modules/reylo/src/rows.js
var TWO_63 = BigInt(2) ** BigInt(63);
var INTEGERS = {
  int2: [BigInt(-32768), BigInt(32767)],
  int4: [BigInt(-2147483648), BigInt(2147483647)],
  int8: [-TWO_63, TWO_63 - BigInt(1)],
  integer: [-TWO_63, TWO_63 - BigInt(1)]
};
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
// node_modules/reylo/src/embedded-migrations.js
var embedded = [{ name: "20261202182246_init.sql", sql: `create table meta (
  key text primary key,
  value text not null
);
` }];

// node_modules/reylo/src/migration-text.js
function normalized2(sql) {
  return sql.replace(/\r\n?/g, `
`).replace(/\p{White_Space}+$/u, "");
}
var WHITESPACE = /^\p{White_Space}$/u;
var CONTROL = /^\p{Cc}$/u;
var WORD = /^[\p{Alphabetic}\p{N}_]$/u;
function canonical2(sql) {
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
  while (k < b.length) {
    const c = b[k];
    if (c === "-" && b[k + 1] === "-") {
      const next = b[k + 2];
      if (next !== undefined && !WHITESPACE.test(next) && !CONTROL.test(next)) {
        push(rest(k));
        k = b.length;
        continue;
      }
      while (k < b.length && b[k] !== `
`)
        k++;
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
    } else if (WHITESPACE.test(c)) {
      space = true;
      k++;
    } else if (c === "'" || c === '"' || c === "`") {
      const standard = quotedEnd(b, k, c, false);
      const end = c === "`" || quotedEnd(b, k, c, true) === standard ? standard : b.length;
      push(rest(k, end));
      k = end;
    } else if (c === "$" && (k === 0 || !WORD.test(b[k - 1]))) {
      let tagEnd = k + 1;
      while (tagEnd < b.length && WORD.test(b[tagEnd]))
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
var sameMigration = (a, b) => canonical2(normalized2(a)) === canonical2(normalized2(b));

// node_modules/reylo/src/migrate.js
var HISTORY = "__reylo_migrations";
function runMigrations(storage, list) {
  const { sql } = storage;
  sql.exec(`create table if not exists ${HISTORY} (name text primary key, sql text not null, applied_at text, fingerprint text, catalog text)`);
  const ran = sql.exec(`select name, sql from ${HISTORY} order by applied_at is null, applied_at, rowid, case when name = 'init.sql' then '' else name end`).toArray();
  const bundled = new Map(list.map((m) => [m.name, m]));
  ran.forEach((row, i) => {
    const m = bundled.get(row.name);
    if (!m)
      throw new Error(`reylo: this Durable Object ran the migration ${row.name}, which this build doesn't have: deploy a build whose migrations include it`);
    if (!sameMigration(m.sql, row.sql))
      throw new Error(`reylo: the migration ${row.name} isn't the text this Durable Object ran: put the change in a new migration instead of editing one an object may have run`);
    if (list[i]?.name !== row.name)
      throw new Error(`reylo: this Durable Object ran ${row.name} where this build's order has ${list[i]?.name ?? "nothing"} first: migrations run in the lock's order, so add a new one after those that ran`);
  });
  const done = new Set(ran.map((r) => r.name));
  const applied = [];
  for (const m of list) {
    if (done.has(m.name))
      continue;
    try {
      storage.transactionSync(() => {
        sql.exec(m.sql);
        const broken = sql.exec("pragma foreign_key_check").toArray().length;
        if (broken)
          throw new Error(`${broken} rows break a foreign key after this migration`);
        sql.exec("pragma defer_foreign_keys = off");
        sql.exec(`insert into ${HISTORY} (name, sql, applied_at) values (?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))`, m.name, m.sql);
      });
    } catch (e) {
      throw new Error(`reylo: the migration ${m.name} failed on this Durable Object, and rolled back: ${e.message}`, { cause: e });
    }
    applied.push(m.name);
  }
  return applied;
}
var isStorage = (v) => typeof v === "object" && v !== null && typeof v.transactionSync === "function" && typeof v.sql?.exec === "function";
function migrate(arg) {
  if (!isStorage(arg))
    return Promise.resolve(arg ?? {}).then((options) => buildTime().migrate(options));
  if (embedded === undefined)
    throw new Error("reylo: this bundle holds no migrations for migrate: build it with reylo/vite or reylo/esbuild, in a project whose migrations are in reylo/migrations");
  if ("error" in embedded)
    throw new Error(`reylo: ${embedded.error}`);
  return runMigrations(arg, embedded);
}
// node_modules/reylo/src/index.js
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
  const cardinality = def.cardinality ?? "many";
  const missingSchema = () => {
    throw new Error(`No JSON Schema is available for this query: a module a build step writes carries it, and a query defined by hand has none.`);
  };
  const where = def.source ? `${def.source}: ` : "";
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
    cardinality,
    value: def.value,
    codecs: def.codecs,
    libraries: def.libraries,
    structured: def.structured,
    source: def.source,
    sqlcommenter: def.sqlcommenter,
    nestedArrays: def.nestedArrays,
    checks: def.checks
  };
  const query = {
    dialect,
    sql: compile(module).text,
    raw: def.sql,
    params: def.params,
    source: def.source,
    cardinality,
    readOnly: def.readOnly ?? false,
    get inputSchema() {
      return def.jsonSchema?.input ?? missingSchema();
    },
    get outputSchema() {
      return def.jsonSchema?.output ?? missingSchema();
    },
    "~standard": {
      version: 1,
      vendor: "reylo",
      jsonSchema: {
        input: () => def.jsonSchema?.input ?? missingSchema(),
        output: () => def.jsonSchema?.output ?? missingSchema()
      },
      query: standardQuery(module, (rows) => materialize(rows))
    },
    "~reylo": undefined,
    run: (client, params) => run(client, params ?? {}),
    runSync: (client, params) => {
      const values = params ?? {};
      const runOnce2 = () => {
        try {
          return materialize(executeSync(client, module, values));
        } catch (error) {
          throw named(error);
        }
      };
      const tracing = listening();
      return tracing ? tracing.traceSync(runOnce2, trace(client, values, true)) : runOnce2();
    },
    try: (client, params) => run(client, params ?? {}).then((value) => ({ value }), async (error) => {
      const read = await runtime.readError(error);
      if (read)
        return { error: read };
      throw error;
    }),
    trySync: (client, params) => {
      try {
        return { value: query.runSync(client, ...[params]) };
      } catch (error) {
        const read = runtime.readErrorSync?.(error);
        if (read)
          return { error: read };
        throw error;
      }
    },
    with: (client) => (params) => run(client, params ?? {})
  };
  function run(client, params) {
    const tracing = listening();
    return tracing ? tracing.tracePromise(() => runOnce(client, params), trace(client, params, false)) : runOnce(client, params);
  }
  function trace(client, params, sync) {
    return { query, client, params, sync };
  }
  function runOnce(client, params) {
    try {
      const rows = execute(client, module, params);
      return Array.isArray(rows) ? Promise.resolve(materialize(rows)) : rows.then((rows2) => materialize(rows2), (error) => Promise.reject(named(error)));
    } catch (error) {
      return Promise.reject(named(error));
    }
  }
  function named(error) {
    if (where && (error instanceof ParameterError || error instanceof DecodeError) && !error.message.startsWith(where)) {
      const message = error.message;
      error.message = where + message;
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
          throw new Error(`${where}Expected exactly one row, got ${rows.length}`);
        return element(rows[0]);
      default:
        if (rows.length > 1)
          throw new Error(`${where}Expected at most one row, got ${rows.length}`);
        return rows.length ? element(rows[0]) : null;
    }
  }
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

// src/usage/queries/get_meta.sql
var sql = `select value
from meta
where key = ?`;
var raw = `select value
from meta
where key = :key
`;
var params = ["key"];
var get_meta_default = defineSqliteQuery({ sql: raw, params, cardinality: "maybeOne", readOnly: true, text: sql, order: ["key"], inputs: { key: { type: { kind: "text", encoding: "UTF-8", ill_formed: true }, nullable: false } }, columns: [["value", "text"]], row: (v) => ({ value: v[0] }), source: "queries/get_meta.sql", sqlcommenter: true, jsonSchema: { input: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false }, output: { $schema: "https://json-schema.org/draft/2020-12/schema", anyOf: [{ type: "object", properties: { value: { type: "string" } }, required: ["value"] }, { type: "null" }] } } });

// src/usage/store-entry.ts
function migrate2(db) {
  return migrate(asMigrationStorage(db));
}
export {
  get_meta_default as getMeta,
  migrate2 as migrate
};
