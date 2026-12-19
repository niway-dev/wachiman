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
var geometric = (t) => "label" in t && t.label !== undefined && GEOMETRIC.has(t.label) ? t.label : undefined;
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
function cloneJson(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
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
        o[key] = cloneJson(sub.default);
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
          Object.assign(o, withDefaults(sub, o));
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
    const branch = validate(s.if, out) === undefined ? s.then : s.else;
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
function check(schema, value, path, out) {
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
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => equal(e, value)))
    return fail(out, path, `must be one of ${s.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  if ("const" in s && !equal(s.const, value))
    return fail(out, path, `must be ${JSON.stringify(s.const)}`);
  if (typeof value === "number") {
    if (typeof s.multipleOf === "number" && !multiple(value, s.multipleOf))
      return fail(out, path, `must be a multiple of ${s.multipleOf}`);
    if (typeof s.maximum === "number" && value > s.maximum)
      return fail(out, path, `must be at most ${s.maximum}`);
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum)
      return fail(out, path, `must be less than ${s.exclusiveMaximum}`);
    if (typeof s.minimum === "number" && value < s.minimum)
      return fail(out, path, `must be at least ${s.minimum}`);
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum)
      return fail(out, path, `must be more than ${s.exclusiveMinimum}`);
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof s.maxLength === "number" && length > s.maxLength)
      return fail(out, path, `must be at most ${s.maxLength} characters long`);
    if (typeof s.minLength === "number" && length < s.minLength)
      return fail(out, path, `must be at least ${s.minLength} characters long`);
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
      for (let i = 0;i < value.length; i++)
        for (let j = i + 1;j < value.length; j++)
          if (equal(item(value[i]), item(value[j])))
            return fail(out, path, `must have no two equal items (${i} and ${j})`);
    }
    const prefix = Array.isArray(s.prefixItems) ? s.prefixItems : [];
    for (let i = 0;i < Math.min(prefix.length, value.length); i++)
      if (!check(prefix[i], item(value[i]), `${path}/${i}`, out))
        return;
    if (s.items !== undefined) {
      for (let i = prefix.length;i < value.length; i++)
        if (!check(s.items, item(value[i]), `${path}/${i}`, out))
          return;
    }
    if (s.contains !== undefined) {
      let matched = 0;
      for (let i = 0;i < value.length; i++)
        if (check(s.contains, item(value[i]), path, []))
          matched++;
      const min = typeof s.minContains === "number" ? s.minContains : 1;
      if (matched < min)
        return fail(out, path, min === 1 ? "must contain an item that matches its `contains` schema" : `must contain at least ${min} items that match its \`contains\` schema`);
      if (typeof s.maxContains === "number" && matched > s.maxContains)
        return fail(out, path, `must contain at most ${s.maxContains} items that match its \`contains\` schema`);
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const o = value;
    const keys = Object.keys(o).filter((key) => written(o[key]));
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
        if (!check(properties[key], o[key], at, out))
          return;
      }
      for (const [re, sub] of patterns) {
        if (re.test(key)) {
          named = true;
          if (!check(sub, o[key], at, out))
            return;
        }
      }
      if (named)
        evaluated.add(key);
      else if (s.additionalProperties !== undefined) {
        if (!check(s.additionalProperties, o[key], at, out))
          return s.additionalProperties === false ? fail(out, at, `is a key the schema does not allow`, true) : undefined;
        evaluated.add(key);
      }
      if (s.propertyNames !== undefined && !check(s.propertyNames, key, at, []))
        return fail(out, at, `is a key whose name the schema does not allow`);
    }
    if (s.dependentSchemas && typeof s.dependentSchemas === "object") {
      for (const [key, sub] of Object.entries(s.dependentSchemas)) {
        if (!has(key))
          continue;
        const e = check(sub, value, path, out);
        if (!e)
          return;
        e.forEach((k) => evaluated.add(k));
      }
    }
  }
  if (Array.isArray(s.allOf)) {
    for (const sub of s.allOf) {
      const e = check(sub, value, path, out);
      if (!e)
        return;
      e.forEach((k) => evaluated.add(k));
    }
  }
  if (Array.isArray(s.anyOf)) {
    let any = false;
    for (const sub of s.anyOf) {
      const e = check(sub, value, path, []);
      if (e) {
        any = true;
        e.forEach((k) => evaluated.add(k));
      }
    }
    if (!any)
      return fail(out, path, "must match one of its `anyOf` schemas");
  }
  if (Array.isArray(s.oneOf)) {
    let matched = 0;
    for (const sub of s.oneOf) {
      const e = check(sub, value, path, []);
      if (e) {
        matched++;
        e.forEach((k) => evaluated.add(k));
      }
    }
    if (matched !== 1)
      return fail(out, path, matched === 0 ? "must match one of its `oneOf` schemas" : "must match only one of its `oneOf` schemas, and matches more");
  }
  if (s.not !== undefined && check(s.not, value, path, []))
    return fail(out, path, "must not match its `not` schema");
  if (s.if !== undefined) {
    const e = check(s.if, value, path, []);
    const branch = e ? s.then : s.else;
    if (e)
      e.forEach((k) => evaluated.add(k));
    if (branch !== undefined) {
      const b = check(branch, value, path, out);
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
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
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
  if (typeof v === "object")
    return "an object";
  return `a ${typeof v}`;
}
function equal(a, b) {
  if (a === b)
    return true;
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
  const ka = Object.keys(a).filter((k) => written(a[k]));
  const kb = Object.keys(b).filter((k) => written(b[k]));
  return ka.length === kb.length && ka.every((k) => holds(b, k) && equal(a[k], b[k]));
}
var written = (v) => v !== undefined && typeof v !== "function" && typeof v !== "symbol";
var holds = (o, key) => Object.prototype.hasOwnProperty.call(o, key) && written(o[key]);
var item = (v) => written(v) ? v : null;
function multiple(value, of) {
  const q = value / of;
  if (!Number.isFinite(q))
    return value % of === 0;
  const whole = Math.round(q);
  if (whole === 0)
    return value === 0;
  return Math.abs(q - whole) <= Number.EPSILON * 8 * Math.abs(q);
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
var TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:z|([+-])(\d{2}):(\d{2}))$/i;
function date2(v) {
  const m = DATE.exec(v);
  if (!m)
    return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1];
}
function time(v) {
  const m = TIME.exec(v);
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
      return date2(v);
    case "time":
      return time(v);
    case "date-time": {
      const t = v.search(/[tT ]/);
      return t === 10 && date2(v.slice(0, 10)) && time(v.slice(11));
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
  const fields = (record?.fields ?? []).map((f, k) => ({ name: f.name, type: f.type, written: members[k]?.written ?? "", nullable: f.nullable === true, optional: f.optional === true, ...members[k]?.schema === undefined ? {} : { schema: members[k].schema } }));
  return { one: type.kind === "struct", fields };
}
var TWO_63 = BigInt(2) ** BigInt(63);
var INTEGERS = {
  int2: [BigInt(-32768), BigInt(32767)],
  int4: [BigInt(-2147483648), BigInt(2147483647)],
  int8: [-TWO_63, TWO_63 - BigInt(1)],
  integer: [-TWO_63, TWO_63 - BigInt(1)]
};

class Raw {
  text;
  constructor(text) {
    this.text = text;
  }
}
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
        put(f.name, jsonMember(f, filled, dialect));
      } else
        put(f.name, jsonMember(f, checked, dialect));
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
  return { value: dialect === "postgres" ? shaped : write(shaped), present: keys };
}
function jsonMember(f, v, dialect) {
  return dialect !== "postgres" && f.type.kind === "json" ? new Raw(JSON.stringify(v)) : v;
}
function check2(type, written, v, dialect, fail) {
  switch (type.kind) {
    case "json":
      try {
        if (JSON.stringify(v) === undefined)
          fail(`is ${written}, which holds a JSON value; got ${describe(v)}.`);
      } catch (e) {
        fail(`is ${written}, which holds a JSON value: ${e.message}.`);
      }
      return v;
    case "enum":
      if (type.type.kind === "text") {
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
        return v.map((e, i) => e === null ? null : check2(type.element.type, element, e, dialect, (message) => fail(`element ${i + 1} ${message}`)));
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
    case "map":
    case "unknown":
      if (columnKind(type, dialect) !== "hstore")
        return v;
  }
  return scalar(type, written, v, dialect, fail);
}
function integerRange(type, dialect) {
  if (type.kind !== "integer")
    return;
  const bits = BigInt(dialect === "sqlite" ? 64 : type.bits);
  return type.unsigned ? [BigInt(0), BigInt(2) ** bits - BigInt(1)] : [-(BigInt(2) ** (bits - BigInt(1))), BigInt(2) ** (bits - BigInt(1)) - BigInt(1)];
}
function scalar(type, written, v, dialect, fail) {
  if (type.kind === "union") {
    for (const member of type.members) {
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
    return dialect === "postgres" ? n.toString() : new Raw(n.toString());
  }
  if (type.kind === "uuid") {
    if (typeof v === "string" && /^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i.test(v))
      return v;
    return fail(`is ${written}, a UUID in hexadecimal; got ${describe(v)}.`);
  }
  switch (kind) {
    case "float":
      if (typeof v === "number" && Number.isFinite(v))
        return v;
      return fail(`is ${written}, a finite number; got ${describe(v)}.`);
    case "decimal":
      return decimal(written, v, fail);
    case "bool":
      if (typeof v === "boolean")
        return v;
      return fail(`is ${written}, true or false; got ${describe(v)}.`);
    case "text": {
      if (type.kind !== "text")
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
        return JSON.stringify(v);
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
function decimal(written, v, fail) {
  let text;
  if (typeof v === "number") {
    if (!Number.isFinite(v))
      return fail(`is ${written}, a finite decimal; got ${v}.`);
    text = String(v);
  } else if (typeof v === "string")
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
function write(v) {
  if (v instanceof Raw)
    return v.text;
  if (Array.isArray(v))
    return `[${v.map(write).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${write(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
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
var count_forgettable_default = defineSqliteQuery({ sql: raw, params, cardinality: "one", readOnly: true, text: sql, order: ["repo_key"], inputs: { "repo_key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "cast": "text", "nullable": false } }, columns: [["runs", "int"], ["projects", "int"]], row: (v) => ({ "runs": v[0], "projects": v[1] }), source: "queries/count_forgettable.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "repo_key": { "type": "string" } }, "required": ["repo_key"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "runs": { "type": "integer", "format": "int64" }, "projects": { "type": "integer", "format": "int64" } }, "required": ["runs", "projects"] } }, checks });
// src/usage/queries/delete_meta.sql
var sql2 = `delete from meta
where key = ?`;
var raw2 = `delete from meta
where key = :key
`;
var params2 = ["key"];
var delete_meta_default = defineSqliteQuery({ sql: raw2, params: params2, cardinality: "none", text: sql2, order: ["key"], inputs: { "key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/delete_meta.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "key": { "type": "string" } }, "required": ["key"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/delete_project_runs.sql
var sql3 = `with input as (select CAST(? AS TEXT) as repo_key)
delete from runs
where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)`;
var raw3 = `with input as (select :repo_key::text as repo_key)
delete from runs
where project_id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)
`;
var params3 = ["repo_key"];
var delete_project_runs_default = defineSqliteQuery({ sql: raw3, params: params3, cardinality: "none", text: sql3, order: ["repo_key"], inputs: { "repo_key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "cast": "text", "nullable": false } }, columns: [], source: "queries/delete_project_runs.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "repo_key": { "type": "string" } }, "required": ["repo_key"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } }, checks });
// src/usage/queries/delete_projects.sql
var sql4 = `with input as (select CAST(? AS TEXT) as repo_key)
delete from projects
where id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)`;
var raw4 = `with input as (select :repo_key::text as repo_key)
delete from projects
where id in (select id from projects, input where input.repo_key = '' or projects.repo_key = input.repo_key)
`;
var params4 = ["repo_key"];
var delete_projects_default = defineSqliteQuery({ sql: raw4, params: params4, cardinality: "none", text: sql4, order: ["repo_key"], inputs: { "repo_key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "cast": "text", "nullable": false } }, columns: [], source: "queries/delete_projects.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "repo_key": { "type": "string" } }, "required": ["repo_key"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } }, checks });
// src/usage/queries/delete_run_files.sql
var sql5 = `delete from run_files
where run_id = ?`;
var raw5 = `delete from run_files
where run_id = :run_id
`;
var params5 = ["run_id"];
var delete_run_files_default = defineSqliteQuery({ sql: raw5, params: params5, cardinality: "none", text: sql5, order: ["run_id"], inputs: { "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/delete_run_files.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "run_id": { "type": "string" } }, "required": ["run_id"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/delete_run_findings.sql
var sql6 = `delete from run_findings
where run_id = ?`;
var raw6 = `delete from run_findings
where run_id = :run_id
`;
var params6 = ["run_id"];
var delete_run_findings_default = defineSqliteQuery({ sql: raw6, params: params6, cardinality: "none", text: sql6, order: ["run_id"], inputs: { "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/delete_run_findings.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "run_id": { "type": "string" } }, "required": ["run_id"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/delete_runs_before.sql
var sql7 = `delete from runs
where started_at < ?`;
var raw7 = `delete from runs
where started_at < :cutoff
`;
var params7 = ["cutoff"];
var delete_runs_before_default = defineSqliteQuery({ sql: raw7, params: params7, cardinality: "none", text: sql7, order: ["cutoff"], inputs: { "cutoff": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/delete_runs_before.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "cutoff": { "type": "string" } }, "required": ["cutoff"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/fail_pending_calls.sql
var sql8 = `update calls
set state = ?, cost_usd = null, cost_known = 0
where run_id = ? and state = ?`;
var raw8 = `update calls
set state = :failed, cost_usd = null, cost_known = 0
where run_id = :run_id and state = :pending
`;
var params8 = ["failed", "run_id", "pending"];
var fail_pending_calls_default = defineSqliteQuery({ sql: raw8, params: params8, cardinality: "none", text: sql8, order: ["failed", "run_id", "pending"], inputs: { "failed": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "pending": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/fail_pending_calls.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "failed": { "type": "string" }, "run_id": { "type": "string" }, "pending": { "type": "string" } }, "required": ["failed", "run_id", "pending"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/fail_run.sql
var sql9 = `update runs
set state = ?
where id = ? and state = ?`;
var raw9 = `update runs
set state = :failed
where id = :id and state = :pending
`;
var params9 = ["failed", "id", "pending"];
var fail_run_default = defineSqliteQuery({ sql: raw9, params: params9, cardinality: "none", text: sql9, order: ["failed", "id", "pending"], inputs: { "failed": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "pending": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/fail_run.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "failed": { "type": "string" }, "id": { "type": "string" }, "pending": { "type": "string" } }, "required": ["failed", "id", "pending"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/get_call_state.sql
var sql10 = `select state
from calls
where id = ?`;
var raw10 = `select state
from calls
where id = :id
`;
var params10 = ["id"];
var get_call_state_default = defineSqliteQuery({ sql: raw10, params: params10, cardinality: "maybeOne", readOnly: true, text: sql10, order: ["id"], inputs: { "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [["state", "text"]], row: (v) => ({ "state": v[0] }), source: "queries/get_call_state.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "anyOf": [{ "type": "object", "properties": { "state": { "type": "string" } }, "required": ["state"] }, { "type": "null" }] } } });
// src/usage/queries/get_machine.sql
var sql11 = `select id, created_at, os, arch, cpu, memory_gb
from machines
where one = 1`;
var raw11 = `select id, created_at, os, arch, cpu, memory_gb
from machines
where one = 1
`;
var params11 = [];
var get_machine_default = defineSqliteQuery({ sql: raw11, params: params11, cardinality: "maybeOne", readOnly: true, text: sql11, order: [], inputs: {}, columns: [["id", "text"], ["created_at", "text"], ["os", "text"], ["arch", "text"], ["cpu", "text"], ["memory_gb", "int"]], row: (v) => ({ "id": v[0], "created_at": v[1], "os": v[2], "arch": v[3], "cpu": v[4], "memory_gb": v[5] }), source: "queries/get_machine.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": {}, "required": [], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "anyOf": [{ "type": "object", "properties": { "id": { "type": ["string", "null"] }, "created_at": { "type": "string" }, "os": { "type": ["string", "null"] }, "arch": { "type": ["string", "null"] }, "cpu": { "type": ["string", "null"] }, "memory_gb": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] } }, "required": ["id", "created_at", "os", "arch", "cpu", "memory_gb"] }, { "type": "null" }] } } });
// src/usage/queries/get_meta.sql
var sql12 = `select value
from meta
where key = ?`;
var raw12 = `select value
from meta
where key = :key
`;
var params12 = ["key"];
var get_meta_default = defineSqliteQuery({ sql: raw12, params: params12, cardinality: "maybeOne", readOnly: true, text: sql12, order: ["key"], inputs: { "key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [["value", "text"]], row: (v) => ({ "value": v[0] }), source: "queries/get_meta.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "key": { "type": "string" } }, "required": ["key"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "anyOf": [{ "type": "object", "properties": { "value": { "type": "string" } }, "required": ["value"] }, { "type": "null" }] } } });
// src/usage/queries/get_project.sql
var sql13 = `select id, repo_key, root, group_name, name, upload_id, created_at
from projects
where repo_key = ? and root = ?`;
var raw13 = `select id, repo_key, root, group_name, name, upload_id, created_at
from projects
where repo_key = :repo_key and root = :root
`;
var params13 = ["repo_key", "root"];
var get_project_default = defineSqliteQuery({ sql: raw13, params: params13, cardinality: "maybeOne", readOnly: true, text: sql13, order: ["repo_key", "root"], inputs: { "repo_key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "root": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [["id", "text"], ["repo_key", "text"], ["root", "text"], ["group_name", "text"], ["name", "text"], ["upload_id", "text"], ["created_at", "text"]], row: (v) => ({ "id": v[0], "repo_key": v[1], "root": v[2], "group_name": v[3], "name": v[4], "upload_id": v[5], "created_at": v[6] }), source: "queries/get_project.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "repo_key": { "type": "string" }, "root": { "type": "string" } }, "required": ["repo_key", "root"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "anyOf": [{ "type": "object", "properties": { "id": { "type": ["string", "null"] }, "repo_key": { "type": "string" }, "root": { "type": "string" }, "group_name": { "type": ["string", "null"] }, "name": { "type": "string" }, "upload_id": { "type": "string" }, "created_at": { "type": "string" } }, "required": ["id", "repo_key", "root", "group_name", "name", "upload_id", "created_at"] }, { "type": "null" }] } } });
// src/usage/queries/get_run_state.sql
var sql14 = `select state
from runs
where id = ?`;
var raw14 = `select state
from runs
where id = :id
`;
var params14 = ["id"];
var get_run_state_default = defineSqliteQuery({ sql: raw14, params: params14, cardinality: "maybeOne", readOnly: true, text: sql14, order: ["id"], inputs: { "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [["state", "text"]], row: (v) => ({ "state": v[0] }), source: "queries/get_run_state.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "anyOf": [{ "type": "object", "properties": { "state": { "type": "string" } }, "required": ["state"] }, { "type": "null" }] } } });
// src/usage/queries/insert_machine.sql
var sql15 = `insert into machines (id, created_at, os, arch, cpu, memory_gb)
values (?, ?, ?, ?, ?, ?)
on conflict do nothing`;
var raw15 = `insert into machines (id, created_at, os, arch, cpu, memory_gb)
values (:id, :created_at, :os, :arch, :cpu, :memory_gb)
on conflict do nothing
`;
var params15 = ["id", "created_at", "os", "arch", "cpu", "memory_gb"];
var insert_machine_default = defineSqliteQuery({ sql: raw15, params: params15, cardinality: "none", text: sql15, order: ["id", "created_at", "os", "arch", "cpu", "memory_gb"], inputs: { "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "created_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "os": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "arch": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "cpu": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "memory_gb": { "type": { "kind": "integer", "bits": 64 }, "nullable": true } }, columns: [], source: "queries/insert_machine.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "id": { "type": ["string", "null"] }, "created_at": { "type": "string" }, "os": { "type": ["string", "null"] }, "arch": { "type": ["string", "null"] }, "cpu": { "type": ["string", "null"] }, "memory_gb": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] } }, "required": ["created_at"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/insert_project.sql
var sql16 = `insert into projects (id, repo_key, root, name, upload_id, created_at)
values (?, ?, ?, ?, ?, ?)
on conflict do nothing`;
var raw16 = `insert into projects (id, repo_key, root, name, upload_id, created_at)
values (:id, :repo_key, :root, :name, :upload_id, :created_at)
on conflict do nothing
`;
var params16 = ["id", "repo_key", "root", "name", "upload_id", "created_at"];
var insert_project_default = defineSqliteQuery({ sql: raw16, params: params16, cardinality: "none", text: sql16, order: ["id", "repo_key", "root", "name", "upload_id", "created_at"], inputs: { "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "repo_key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "root": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "name": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "upload_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "created_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/insert_project.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "id": { "type": ["string", "null"] }, "repo_key": { "type": "string" }, "root": { "type": "string" }, "name": { "type": "string" }, "upload_id": { "type": "string" }, "created_at": { "type": "string" } }, "required": ["repo_key", "root", "name", "upload_id", "created_at"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/insert_run_file.sql
var sql17 = `insert into run_files (run_id, path, lines_added, lines_removed, reviewed)
values (?, ?, ?, ?, ?)`;
var raw17 = `insert into run_files (run_id, path, lines_added, lines_removed, reviewed)
values (:run_id, :path, :lines_added, :lines_removed, :reviewed)
`;
var params17 = ["run_id", "path", "lines_added", "lines_removed", "reviewed"];
var insert_run_file_default = defineSqliteQuery({ sql: raw17, params: params17, cardinality: "none", text: sql17, order: ["run_id", "path", "lines_added", "lines_removed", "reviewed"], inputs: { "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "path": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "lines_added": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "lines_removed": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "reviewed": { "type": { "kind": "integer", "bits": 64 }, "nullable": false } }, columns: [], source: "queries/insert_run_file.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "run_id": { "type": "string" }, "path": { "type": "string" }, "lines_added": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "lines_removed": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "reviewed": { "type": "integer", "format": "int64" } }, "required": ["run_id", "path", "reviewed"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
// src/usage/queries/insert_run_finding.sql
var sql18 = `insert into run_findings (run_id, severity, topic, count)
values (?, ?, ?, ?)`;
var raw18 = `insert into run_findings (run_id, severity, topic, count)
values (:run_id, :severity, :topic, :count)
`;
var params18 = ["run_id", "severity", "topic", "count"];
var insert_run_finding_default = defineSqliteQuery({ sql: raw18, params: params18, cardinality: "none", text: sql18, order: ["run_id", "severity", "topic", "count"], inputs: { "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "severity": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "topic": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "count": { "type": { "kind": "integer", "bits": 64 }, "nullable": false } }, columns: [], source: "queries/insert_run_finding.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "run_id": { "type": "string" }, "severity": { "type": "string" }, "topic": { "type": "string" }, "count": { "type": "integer", "format": "int64" } }, "required": ["run_id", "severity", "topic", "count"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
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
var list_failed_runs_with_pending_calls_default = defineSqliteQuery({ sql: raw19, params: params19, cardinality: "many", readOnly: true, text: sql19, order: ["failed", "pending"], inputs: { "failed": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "pending": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [["id", "text"]], row: (v) => ({ "id": v[0] }), source: "queries/list_failed_runs_with_pending_calls.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "failed": { "type": "string" }, "pending": { "type": "string" } }, "required": ["failed", "pending"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] } } } });
// src/usage/queries/list_pending_runs.sql
var sql20 = `select id, pid, heartbeat_at, started_at
from runs
where state = ?`;
var raw20 = `select id, pid, heartbeat_at, started_at
from runs
where state = :pending
`;
var params20 = ["pending"];
var list_pending_runs_default = defineSqliteQuery({ sql: raw20, params: params20, cardinality: "many", readOnly: true, text: sql20, order: ["pending"], inputs: { "pending": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [["id", "text"], ["pid", "int"], ["heartbeat_at", "text"], ["started_at", "text"]], row: (v) => ({ "id": v[0], "pid": v[1], "heartbeat_at": v[2], "started_at": v[3] }), source: "queries/list_pending_runs.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "pending": { "type": "string" } }, "required": ["pending"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "array", "items": { "type": "object", "properties": { "id": { "type": ["string", "null"] }, "pid": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "heartbeat_at": { "type": ["string", "null"] }, "started_at": { "type": "string" } }, "required": ["id", "pid", "heartbeat_at", "started_at"] } } } });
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
var recompute_run_totals_default = defineSqliteQuery({ sql: raw21, params: params21, cardinality: "none", text: sql21, order: ["run_id"], inputs: { "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "cast": "text", "nullable": false } }, columns: [], source: "queries/recompute_run_totals.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "run_id": { "type": "string" } }, "required": ["run_id"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } }, checks });
// src/usage/queries/set_meta.sql
var sql22 = `insert into meta (key, value)
values (?, ?)
on conflict (key) do update set value = excluded.value`;
var raw22 = `insert into meta (key, value)
values (:key, :value)
on conflict (key) do update set value = excluded.value
`;
var params22 = ["key", "value"];
var set_meta_default = defineSqliteQuery({ sql: raw22, params: params22, cardinality: "none", text: sql22, order: ["key", "value"], inputs: { "key": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "value": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false } }, columns: [], source: "queries/set_meta.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "key": { "type": ["string", "null"] }, "value": { "type": "string" } }, "required": ["value"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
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
var upsert_call_default = defineSqliteQuery({ sql: raw23, params: params23, cardinality: "none", text: sql23, order: ["id", "run_id", "seq", "operation", "label", "model", "state", "turns", "duration_ms", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "cost_known", "terminal_reason", "started_at", "ended_at"], inputs: { "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "run_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "seq": { "type": { "kind": "integer", "bits": 64 }, "nullable": false }, "operation": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "label": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "model": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "state": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "turns": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "duration_ms": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "input_tokens": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "output_tokens": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "cache_read_tokens": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "cache_write_tokens": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "cost_usd": { "type": { "kind": "float", "exponent_bits": 11, "mantissa_bits": 52, "infinity": true }, "nullable": true }, "cost_known": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "terminal_reason": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "started_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "ended_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true } }, columns: [], source: "queries/upsert_call.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "id": { "type": ["string", "null"] }, "run_id": { "type": "string" }, "seq": { "type": "integer", "format": "int64" }, "operation": { "type": "string" }, "label": { "type": ["string", "null"] }, "model": { "type": ["string", "null"] }, "state": { "type": "string" }, "turns": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "duration_ms": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "input_tokens": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "output_tokens": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "cache_read_tokens": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "cache_write_tokens": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "cost_usd": { "anyOf": [{ "type": "number", "format": "double" }, { "type": "null" }] }, "cost_known": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "terminal_reason": { "type": ["string", "null"] }, "started_at": { "type": "string" }, "ended_at": { "type": ["string", "null"] } }, "required": ["run_id", "seq", "operation", "state", "started_at"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });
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
var upsert_run_default = defineSqliteQuery({ sql: raw24, params: params24, cardinality: "none", text: sql24, order: ["id", "project_id", "machine_id", "command", "round", "target_kind", "pr_number", "branch", "base_sha", "head_sha", "commits", "files_changed", "lines_added", "lines_removed", "files_reviewed", "files_skipped", "wachiman_version", "provider", "provider_version", "model", "effort", "profile", "credential", "state", "pid", "heartbeat_at", "stop", "risk_level", "findings", "cost_usd", "unknown_cost_calls", "started_at", "ended_at", "imported"], inputs: { "id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "project_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "machine_id": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "command": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "round": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "target_kind": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "pr_number": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "branch": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "base_sha": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "head_sha": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "commits": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "files_changed": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "lines_added": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "lines_removed": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "files_reviewed": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "files_skipped": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "wachiman_version": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "provider": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "provider_version": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "model": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "effort": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "profile": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "credential": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "state": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "pid": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "heartbeat_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "stop": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "risk_level": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "findings": { "type": { "kind": "integer", "bits": 64 }, "nullable": true }, "cost_usd": { "type": { "kind": "float", "exponent_bits": 11, "mantissa_bits": 52, "infinity": true }, "nullable": false }, "unknown_cost_calls": { "type": { "kind": "integer", "bits": 64 }, "nullable": false }, "started_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": false }, "ended_at": { "type": { "kind": "text", "encoding": "UTF-8", "ill_formed": true }, "nullable": true }, "imported": { "type": { "kind": "integer", "bits": 64 }, "nullable": false } }, columns: [], source: "queries/upsert_run.sql", sqlcommenter: true, jsonSchema: { "input": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": { "id": { "type": ["string", "null"] }, "project_id": { "type": "string" }, "machine_id": { "type": "string" }, "command": { "type": "string" }, "round": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "target_kind": { "type": "string" }, "pr_number": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "branch": { "type": ["string", "null"] }, "base_sha": { "type": ["string", "null"] }, "head_sha": { "type": ["string", "null"] }, "commits": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "files_changed": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "lines_added": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "lines_removed": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "files_reviewed": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "files_skipped": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "wachiman_version": { "type": "string" }, "provider": { "type": "string" }, "provider_version": { "type": ["string", "null"] }, "model": { "type": ["string", "null"] }, "effort": { "type": ["string", "null"] }, "profile": { "type": ["string", "null"] }, "credential": { "type": "string" }, "state": { "type": "string" }, "pid": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "heartbeat_at": { "type": ["string", "null"] }, "stop": { "type": ["string", "null"] }, "risk_level": { "type": ["string", "null"] }, "findings": { "anyOf": [{ "type": "integer", "format": "int64" }, { "type": "null" }] }, "cost_usd": { "type": "number", "format": "double" }, "unknown_cost_calls": { "type": "integer", "format": "int64" }, "started_at": { "type": "string" }, "ended_at": { "type": ["string", "null"] }, "imported": { "type": "integer", "format": "int64" } }, "required": ["project_id", "machine_id", "command", "target_kind", "wachiman_version", "provider", "credential", "state", "cost_usd", "unknown_cost_calls", "started_at", "imported"], "additionalProperties": false }, "output": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "null" } } });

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
