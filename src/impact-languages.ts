/**
 * The language rules of the impact lookups (`impact.ts`), all in one table: what a declaration looks
 * like, what "reachable from another file" means, what a field that carries a type looks like, and
 * how a literal list and its members are written. Line regexes only, never a parser. A rule that
 * cannot be written cleanly as a line regex is left out, and the lookup it feeds is then reported as
 * not covered for that language (`unsupportedOf`) instead of guessing.
 *
 * The three lookups, in the order of `docs/reviews.md`:
 *   definitions  a changed name and the places that use it       (`declarations`, `exported`)
 *   fields       a changed type, the field that carries it       (`field`)
 *   lists        a member added to a literal list                (`lists`)
 */
import { IDENT, escapeRe } from "./evidence";

export type LookupId = "definitions" | "fields" | "lists";

/** Stands for a string literal in a line's shape, so that a pattern never reads the literal's text. */
export const L = "\u0001";

export interface Decl {
  /** The name is group 1. */
  re: RegExp;
  typeLike: boolean;
}

export interface DeclarationRules {
  /** Tried first on a hunk header: a method with a receiver (Go). The name is group 1. */
  receiverMethod?: RegExp;
  /** Alternation of keywords that precede a declared name (`function\*?|class|interface`). */
  keywords: string;
  /** Alternation of the keywords of `keywords` that declare a type. */
  typeKeywords: string;
  /** Alternation of the keywords that declare a variable or constant (`const|let|var`). */
  variables?: string;
  /** A method with no keyword, in a hunk header only: `load(`. The name is group 1. */
  method?: RegExp;
  /** Declarations the keywords cannot express, on added lines and in hunk headers. The name is group 1. */
  extra: Decl[];
}

/** A member of an enum written as a bare identifier, which another file names as `Enum::Name`, `Enum.NAME` or `case NAME`. */
export interface EnumBody {
  /** The line that opens the enum; the enum's name is group 1. */
  opener: RegExp;
  /** The names a line contributes as enum members, or `undefined` when it is not a member line. */
  members(line: string): string[] | undefined;
  /** Lines inside the body that neither break a run nor count (attributes, annotations, comments). */
  skip: RegExp;
  /** A line of another file that names `member` of `owner` in a list-like position. */
  use(member: string, owner: string): RegExp;
}

export interface ListRules {
  /** A line of string literals only: `| "a"`, `"a",`. */
  literalLines: boolean;
  /** An indented `Name = "a"` line: an enum body or a const block. */
  valueLines: boolean;
  /** The keys of a map written one per line: `"a": x` only, or also `a_b: x`. */
  keyLines: "any" | "quoted" | false;
  /** Lists written on one line; each pattern is made of `L` and punctuation. */
  inline: RegExp[];
  /** Enum members that are bare identifiers. */
  enumBody?: EnumBody;
}

export interface Language {
  id: string;
  label: string;
  extensions: string[];
  declarations: DeclarationRules;
  /** Whether `name`, declared in the lines of its file, can be reached from another file. */
  exported(name: string, lines: string[]): boolean;
  /** A line that declares a field of `type`; the field's name is the first group that matched. */
  field?(type: string): RegExp;
  lists?: ListRules;
  /** A test-file pattern for what `isTestFile` does not recognise. */
  testFile?: RegExp;
}

const re = (source: string, flags?: string) => new RegExp(source, flags);

const inlineUnion = re(`${L}(?:\\s*\\|\\s*${L})+`);
const inlineArray = re(`\\[\\s*${L}(?:\\s*,\\s*${L})+\\s*,?\\s*\\]`);
const callOf = (names: string) => re(`(?:${names})\\(\\s*${L}(?:\\s*,\\s*${L})+\\s*,?\\s*\\)`);

/** A name followed by an optional argument list, the shape of one enum entry. */
const entryNames = (line: string, uppercase: RegExp): string[] | undefined => {
  const bare = line
    .replace(/\/\/.*$/, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\{[^}]*\}/g, "")
    .trim()
    .replace(/[,;]\s*$/, "");
  if (bare === "") return undefined;
  const names = bare.split(",").map((s) => s.trim());
  return names.every((n) => uppercase.test(n)) ? names : undefined;
};

// ---------------------------------------------------------------------------------------------
// TypeScript and JavaScript (and the script of Vue and Svelte files)
// ---------------------------------------------------------------------------------------------

const typescript: Language = {
  id: "typescript",
  label: "TypeScript",
  extensions: ["ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte"],
  declarations: {
    keywords: "function\\*?|class|interface|type|enum",
    typeKeywords: "class|interface|type|enum",
    variables: "const|let|var",
    method: re(
      `^\\s*(?:(?:public|private|protected|static|async|override|readonly|get|set|export|default)\\s+)*\\*?\\s*(${IDENT})\\s*(?:<[^>()]*>)?\\(`,
    ),
    extra: [],
  },
  exported: (name, lines) => {
    const n = escapeRe(name);
    const res = [
      re(`^\\s*export\\s+(?:declare\\s+)?(?:default\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|const|let|var|namespace)\\s+${n}\\b`),
      re(`^\\s*export\\s*\\{[^}]*\\b${n}\\b`),
      re(`^\\s*export\\s+default\\s+${n}\\b`),
    ];
    return lines.some((l) => res.some((r) => r.test(l)));
  },
  field: (type) =>
    re(
      `^\\s*(?:(?:public|private|protected|readonly|static|declare|pub(?:\\([^)]*\\))?)\\s+)*(${IDENT})[?!]?\\s*:\\s*(?:(?:null|undefined)\\s*\\|\\s*)?(?:readonly\\s+)?(?:Array<|ReadonlyArray<|Optional\\[|List\\[|\\[)?${escapeRe(type)}\\b`,
    ),
  lists: { literalLines: true, valueLines: true, keyLines: "any", inline: [inlineUnion, inlineArray] },
};

// ---------------------------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------------------------

const go: Language = {
  id: "go",
  label: "Go",
  extensions: ["go"],
  declarations: {
    receiverMethod: re(`\\bfunc\\s*\\([^)]*\\)\\s*(${IDENT})\\s*\\(`),
    keywords: "func|type",
    typeKeywords: "type",
    variables: "const|var",
    extra: [],
  },
  exported: (name, lines) =>
    /^[A-Z]/.test(name) &&
    lines.some((l) => re(`^\\s*(?:(?:func\\s+(?:\\([^)]*\\)\\s*)?|type\\s+|var\\s+|const\\s+)${escapeRe(name)}\\b|${escapeRe(name)}\\b)`).test(l)),
  field: (type) =>
    re(`^\\s*(${IDENT})\\s+(?:\\*|\\[\\]\\*?|\\*\\[\\])?(?:\\w+\\.)?${escapeRe(type)}\\b(?:\\s+\`[^\`]*\`)?\\s*(?://.*)?$`),
  lists: { literalLines: true, valueLines: true, keyLines: "any", inline: [inlineUnion, inlineArray] },
};

// ---------------------------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------------------------

const python: Language = {
  id: "python",
  label: "Python",
  extensions: ["py"],
  declarations: {
    keywords: "def|class",
    typeKeywords: "class",
    extra: [{ re: re(`^(${IDENT})\\s*(?::[^=]+)?=(?!=)`), typeLike: false }],
  },
  // A top-level name without a leading underscore. A method or a nested name is reached through its class.
  exported: (name, lines) => !name.startsWith("_") && lines.some((l) => re(`^(?:async\\s+)?(?:def|class)\\s+${escapeRe(name)}\\b|^${escapeRe(name)}\\s*[=:]`).test(l)),
  // A class-body annotation: a dataclass or pydantic field. A parameter line ends with a comma and does not match.
  field: (type) =>
    re(
      `^\\s*(${IDENT})\\s*:\\s*(?:(?:Optional|List|list|Sequence|Set|set|frozenset|Final|ClassVar|Iterable|tuple|Tuple)\\[)*(?:None\\s*\\|\\s*)?${escapeRe(type)}\\b[\\]\\s]*(?:\\|\\s*None\\s*)?(?:=(?!=).*)?(?:#.*)?$`,
    ),
  // `class X(Enum)` members `A = "a"` are value lines; `Literal["a", "b"]` is an inline or a multi-line list.
  lists: { literalLines: true, valueLines: true, keyLines: "quoted", inline: [inlineArray] },
  testFile: /_test\.py$/,
};

// ---------------------------------------------------------------------------------------------
// Rust
// ---------------------------------------------------------------------------------------------

const rustVariant = /^[A-Z][A-Za-z0-9_]*$/;

const rust: Language = {
  id: "rust",
  label: "Rust",
  extensions: ["rs"],
  declarations: {
    keywords: "fn|struct|enum|trait|type|union",
    typeKeywords: "struct|enum|trait|type|union",
    variables: "const|static",
    extra: [],
  },
  exported: (name, lines) =>
    lines.some((l) =>
      re(`^\\s*pub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:unsafe\\s+)?(?:fn|struct|enum|trait|type|const|static|union)\\s+(?:mut\\s+)?${escapeRe(name)}\\b`).test(l),
    ),
  field: (type) =>
    re(
      `^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(${IDENT})\\s*:\\s*(?:&(?:'\\w+\\s+)?(?:mut\\s+)?)?(?:(?:Option|Vec|Box|Arc|Rc|VecDeque|HashSet|BTreeSet|Cow)<)*${escapeRe(type)}\\b[>\\s]*,?\\s*(?://.*)?$`,
    ),
  lists: {
    literalLines: true,
    valueLines: false,
    keyLines: false,
    inline: [inlineArray],
    enumBody: {
      opener: re(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?enum\\s+(${IDENT})`),
      // `Name,` `Name(u32),` `Name { code: u32 },` and `Name = 3,`
      members: (line) => {
        const bare = line.replace(/\/\/.*$/, "").replace(/\([^)]*\)/g, "").replace(/\{[^}]*\}/g, "").replace(/=\s*[^,]+/, "").replace(/,\s*$/, "").trim();
        return rustVariant.test(bare) ? [bare] : undefined;
      },
      skip: /^\s*(?:#\[.*\]|\/\/.*|\/\*.*\*\/)?\s*$/,
      use: (member, owner) => re(`\\b${escapeRe(owner)}::${escapeRe(member)}\\b`),
    },
  },
  testFile: /_test\.rs$/,
};

// ---------------------------------------------------------------------------------------------
// Kotlin
// ---------------------------------------------------------------------------------------------

const KT_ATTRS = "(?:@\\w+(?:\\([^)]*\\))?\\s+)*";
const KT_ENTRY = /^[A-Z][A-Za-z0-9_]*$/;

const kotlin: Language = {
  id: "kotlin",
  label: "Kotlin",
  extensions: ["kt"],
  declarations: {
    keywords: "class|interface|object|typealias",
    typeKeywords: "class|interface|object|typealias",
    variables: "val|var",
    extra: [{ re: re(`\\bfun\\s+(?:<[^>]*>\\s*)?(?:[\\w.<>?]+\\.)?(${IDENT})\\s*\\(`), typeLike: false }],
  },
  // `private` and `internal` are not exported. A property is only top-level when it starts the line.
  exported: (name, lines) => {
    const decl = re(
      `^(\\s*)(${KT_ATTRS}(?:[a-z]+\\s+)*)(fun|class|interface|object|typealias|val|var)\\s+(?:<[^>]*>\\s*)?(?:[\\w.<>?]+\\.)?${escapeRe(name)}\\b`,
    );
    return lines.some((l) => {
      const m = l.match(decl);
      if (!m || /\b(?:private|internal)\b/.test(m[2])) return false;
      return !/^(?:val|var)$/.test(m[3]) || m[1] === "";
    });
  },
  field: (type) =>
    re(
      `(?:^|[(,])\\s*(?:(?:private|protected|internal|public|override|lateinit|open|abstract|final|const|vararg|@\\w+(?:\\([^)]*\\))?)\\s+)*(?:val|var)\\s+(${IDENT})\\s*:\\s*(?:(?:List|Set|MutableList|MutableSet|Collection|Array|Iterable|Sequence)<(?:out\\s+)?)?${escapeRe(type)}(?![\\w.$])`,
    ),
  lists: {
    literalLines: true,
    valueLines: false,
    keyLines: false,
    inline: [callOf("listOf|setOf|arrayOf|mutableListOf|mutableSetOf")],
    enumBody: {
      opener: re(`^\\s*(?:(?:public|internal|private|protected)\\s+)?enum\\s+class\\s+(${IDENT})`),
      members: (line) => entryNames(line, KT_ENTRY),
      skip: /^\s*(?:@\w+.*|\/\/.*|\/\*.*\*\/)?\s*$/,
      use: (member, owner) => re(`\\b${escapeRe(owner)}\\.${escapeRe(member)}\\b|(?<![\\w$.])${escapeRe(member)}\\s*(?:,[^>]*)?->`),
    },
  },
  testFile: /(?:Test|Tests|IT)\.kt$|(^|\/)src\/(?:test|androidTest|commonTest|jvmTest)\//,
};

// ---------------------------------------------------------------------------------------------
// Swift
// ---------------------------------------------------------------------------------------------

const SWIFT_ATTRS = "(?:@\\w+(?:\\([^)]*\\))?\\s+)*";

const swift: Language = {
  id: "swift",
  label: "Swift",
  extensions: ["swift"],
  declarations: {
    keywords: "func|struct|class|enum|protocol|typealias|actor|extension",
    typeKeywords: "struct|class|enum|protocol|typealias|actor|extension",
    variables: "let|var",
    extra: [],
  },
  // `private` and `fileprivate` are not exported; the default, `internal`, reaches the whole module.
  exported: (name, lines) => {
    const decl = re(
      `^(\\s*)(${SWIFT_ATTRS}(?:[a-z]+(?:\\(set\\))?\\s+)*)(func|struct|class|enum|protocol|typealias|actor|extension|let|var)\\s+${escapeRe(name)}\\b`,
    );
    return lines.some((l) => {
      const m = l.match(decl);
      if (!m || /\b(?:private|fileprivate)\b/.test(m[2])) return false;
      return !/^(?:let|var)$/.test(m[3]) || m[1] === "";
    });
  },
  field: (type) =>
    re(
      `^\\s*(?:(?:private|fileprivate|internal|public|open|static|final|lazy|weak|unowned|@\\w+(?:\\([^)]*\\))?)(?:\\(set\\))?\\s+)*(?:let|var)\\s+(${IDENT})\\s*:\\s*(?:\\[|Array<|Set<|Optional<)?${escapeRe(type)}(?![\\w.$])`,
    ),
  lists: {
    literalLines: true,
    valueLines: false,
    keyLines: "quoted",
    inline: [inlineArray],
    enumBody: {
      opener: re(`^\\s*(?:(?:public|private|fileprivate|internal|open|indirect|final)\\s+)*enum\\s+(${IDENT})`),
      // `case a, b`, `case a = "x"`, `case a(Int)`; a `case .a:` in a switch ends with a colon or starts with a dot.
      members: (line) => {
        const m = line.match(/^\s*(?:indirect\s+)?case\s+(.+?)\s*(?:\/\/.*)?$/);
        if (!m) return undefined;
        const parts = m[1].replace(/=\s*(?:"[^"]*"|[^,]+)/g, "").replace(/\([^)]*\)/g, "").split(",").map((s) => s.trim());
        return parts.every((p) => new RegExp(`^${IDENT}$`).test(p)) ? parts : undefined;
      },
      skip: /^\s*(?:@\w+.*|\/\/.*|\/\*.*\*\/)?\s*$/,
      use: (member, owner) => re(`\\bcase\\b[^:]*(?<![\\w$])\\.${escapeRe(member)}\\b|\\b${escapeRe(owner)}\\.${escapeRe(member)}\\b`),
    },
  },
  testFile: /Tests?\.swift$|(^|\/)\w*Tests\//,
};

// ---------------------------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------------------------

const JAVA_MODS = "(?:(?:public|private|protected|static|final|abstract|synchronized|default|native|sealed|non-sealed|strictfp)\\s+|@\\w+(?:\\([^)]*\\))?\\s+)*";
const JAVA_NOT_A_CALL = "(?!(?:new|return|else|throw|case|yield|await)\\b)";
/** A method's return type and name, with `new`, `return` and the like ruled out: `public Money price(`. Modifiers are group 1 when captured. */
const javaMethod = (name: string, captureModifiers = false) =>
  re(`^\\s*(${captureModifiers ? "" : "?:"}${JAVA_MODS})(?:<[^>]+>\\s+)?${JAVA_NOT_A_CALL}[\\w.<>\\[\\],? ]+?\\s+(${name})\\s*\\(`);
const JAVA_WRAP = "(?:(?:List|Set|Collection|Optional|Iterable)<|Map<[\\w.]+,\\s*)?";
const JAVA_ENTRY = /^[A-Z][A-Za-z0-9_]*$/;

const java: Language = {
  id: "java",
  label: "Java",
  extensions: ["java"],
  declarations: {
    keywords: "class|interface|enum|record",
    typeKeywords: "class|interface|enum|record",
    method: javaMethod(IDENT),
    extra: [
      { re: javaMethod(IDENT), typeLike: false },
      { re: re(`\\b(?:static\\s+final|final\\s+static)\\s+[\\w.<>\\[\\],? ]+?\\s+(${IDENT})\\s*=`), typeLike: false },
    ],
  },
  // `private` is not exported; package-private and public reach the other files of the package.
  exported: (name, lines) => {
    const n = escapeRe(name);
    const type = re(`^\\s*(${JAVA_MODS})(?:class|interface|enum|record|@interface)\\s+${n}\\b`);
    const method = javaMethod(n, true);
    const constant = re(`^\\s*(${JAVA_MODS})[\\w.<>\\[\\],? ]+?\\s+${n}\\s*=`);
    return lines.some((l) => {
      const t = l.match(type) ?? l.match(method) ?? (/\bstatic\b/.test(l) && /\bfinal\b/.test(l) ? l.match(constant) : null);
      return t !== null && !/\bprivate\b/.test(t[1]);
    });
  },
  field: (type) => {
    const t = `${JAVA_WRAP}${escapeRe(type)}(?:<[^>]*>)?>?(?:\\[\\])?`;
    return re(
      `^\\s*(?:@\\w+(?:\\([^)]*\\))?\\s+)*(?:public|private|protected)\\s+(?:(?:static|final|volatile|transient)\\s+)*${t}\\s+(${IDENT})\\s*[;=]` +
        `|[(,]\\s*(?:final\\s+)?${t}\\s+(${IDENT})\\s*(?=[,)])` +
        `|^\\s*(?:final\\s+)?${t}\\s+(${IDENT})\\s*[,)]\\s*(?://.*)?$`,
    );
  },
  lists: {
    literalLines: true,
    valueLines: false,
    keyLines: false,
    inline: [callOf("List\\.of|Set\\.of|Arrays\\.asList")],
    enumBody: {
      opener: re(`^\\s*(?:(?:public|private|protected|static|final)\\s+)*enum\\s+(${IDENT})`),
      members: (line) => entryNames(line, JAVA_ENTRY),
      skip: /^\s*(?:@\w+.*|\/\/.*|\/\*.*\*\/)?\s*$/,
      use: (member, owner) => re(`\\b${escapeRe(owner)}\\.${escapeRe(member)}\\b|\\bcase\\s+(?:[\\w.]+\\s*,\\s*)*${escapeRe(member)}\\b`),
    },
  },
  testFile: /(?:Test|Tests|IT)\.java$|(^|\/)src\/test\//,
};

// ---------------------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------------------

export const LANGUAGES: Language[] = [typescript, go, python, rust, kotlin, swift, java];

const BY_EXTENSION = new Map(LANGUAGES.flatMap((lang) => lang.extensions.map((ext) => [ext, lang] as const)));

/** The language of a path, or `undefined` when its extension is outside the table. */
export const languageOf = (path: string, table?: Language[]): Language | undefined => {
  const ext = path.match(/\.([A-Za-z0-9]+)$/)?.[1];
  if (!ext) return undefined;
  return table ? table.find((l) => l.extensions.includes(ext)) : BY_EXTENSION.get(ext);
};

/** Whether the language has a rule for a lookup. */
export const supports = (lang: Language, lookup: LookupId): boolean =>
  lookup === "definitions" ? true : lookup === "fields" ? lang.field !== undefined : lang.lists !== undefined;

const NO_LOOKUP: Record<LookupId, string> = { definitions: "definition", fields: "field", lists: "list" };

export interface Unsupported {
  lookup: LookupId;
  language: string;
  files: string[];
}

/** For each lookup the language has no rule for, the changed files of that language, so a review can say what it did not look up. */
export function unsupportedOf(filenames: string[], table: Language[] = LANGUAGES): Unsupported[] {
  const found = new Map<string, Unsupported>();
  for (const file of filenames) {
    const lang = languageOf(file, table);
    if (!lang) continue;
    for (const lookup of Object.keys(NO_LOOKUP) as LookupId[]) {
      if (supports(lang, lookup)) continue;
      const key = `${lookup}:${lang.id}`;
      if (!found.has(key)) found.set(key, { lookup, language: lang.label, files: [] });
      found.get(key)!.files.push(file);
    }
  }
  return [...found.values()];
}

/** One sentence per lookup: `No list lookup for Kotlin files (src/A.kt).` */
export function unsupportedSentences(unsupported: Unsupported[]): string[] {
  const byLookup = new Map<LookupId, Unsupported[]>();
  for (const u of unsupported) byLookup.set(u.lookup, [...(byLookup.get(u.lookup) ?? []), u]);
  return [...byLookup.entries()].map(([lookup, items]) => {
    const parts = items.map((u) => `${u.language} files (${u.files.slice(0, 3).join(", ")}${u.files.length > 3 ? ", …" : ""})`);
    return `No ${NO_LOOKUP[lookup]} lookup for ${parts.join(" and ")}.`;
  });
}
