/**
 * What the questions behind `WACHIMAN_EXP_QUESTIONS` share: which files are production source, and which added
 * lines are code. Every step is a linear scan; `applies` runs over untrusted added lines.
 */

/** Added lines longer than this are minified or generated code: they select nothing. */
export const MAX_LINE = 500;

export const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|php)$/i;

/** Tests, specs, fixtures and mocks, in the layouts of JS, Python, Ruby, Go, Java and C# projects. */
export const TEST_FILE =
  /(?:\.(?:test|spec|stories)\.|(?:^|\/)(?:__tests__|__spec__|tests?|specs?|e2e|fixtures?|__mocks__|testdata|src\/test)\/|_(?:test|spec)\.[a-z]+$|(?:^|\/)test_[^/]*\.py$|(?:Tests?|IT)\.(?:java|kt|cs|swift)$)/i;

const LINE_COMMENT = /^\s*(?:\/\/|#|--)/;
const TRIPLE = /^\s*(?:"""|''')/;

const closesBlock = (line: string) => !LINE_COMMENT.test(line) && line.trimEnd().endsWith("*/");

function closesTriple(line: string, delimiter: string): boolean {
  const end = line.trimEnd();
  // A string that starts here (`y = """`, `f(""" `, `x, """`, `{"k": """`) is an opener, not a closer; docstring prose may hold any other character.
  return end.endsWith(delimiter) && !/[=(,{[:]\s*[rRbBfFuU]{0,2}$/.test(end.slice(0, -3));
}

/**
 * `lines` with every comment line, every line inside a block comment or a docstring, and every line over
 * `MAX_LINE` characters replaced by an empty string, so positions are kept. A comment is recognised at the start
 * of a line (`//`, `#`, `--`, `/*`, `*`, a triple-quoted string): code that follows a block comment on its own
 * line is not looked at.
 *
 * The added lines of every hunk of a file arrive as one flat list, without the context lines between them, so an
 * opener whose closer is an unchanged line is never closed here. A block comment or docstring therefore starts
 * only when an added line later in the list holds a plausible closer; an opener with no closer blanks its own
 * line only. Without that rule one added `/**` would blank every later hunk of the file. A plausible closer
 * ends its line (the block-comment terminator, or a triple quote that does not start a string, as `y = """` does) and is
 * not a line comment, so a glob pattern, a terminator inside a `//` comment and `y = """` are not closers. Two
 * limits remain, because the list has no
 * hunk boundaries: a lone docstring closer whose opener is an unchanged line is read as an opener when a later
 * added line holds a closer, and the lines between them are then hidden; and a closer that belongs to another
 * comment closes the wrong one. Both only hide code from an experimental hint.
 */
export function codeLines(lines: readonly string[]): string[] {
  const lastBlockClose = lines.findLastIndex(closesBlock);
  const lastTriple: Record<string, number> = {
    '"""': lines.findLastIndex((line) => closesTriple(line, '"""')),
    "'''": lines.findLastIndex((line) => closesTriple(line, "'''")),
  };
  let block = false;
  let triple: string | undefined;
  return lines.map((line, i) => {
    let comment = false;
    if (block) {
      comment = true;
      if (closesBlock(line)) block = false;
    } else if (triple) {
      comment = true;
      if (closesTriple(line, triple)) triple = undefined;
    } else if (/^\s*\/\*/.test(line)) {
      comment = true;
      if (!line.includes("*/", line.indexOf("/*") + 2) && lastBlockClose > i) block = true;
    } else if (TRIPLE.test(line)) {
      comment = true;
      const delimiter = line.trimStart().slice(0, 3);
      if (line.indexOf(delimiter, line.indexOf(delimiter) + 3) === -1 && (lastTriple[delimiter] ?? -1) > i) triple = delimiter;
    } else if (LINE_COMMENT.test(line) || /^\s*\*/.test(line)) {
      comment = true;
    }
    return comment || line.length > MAX_LINE ? "" : line;
  });
}

export function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n++;
  return n;
}

const LITERAL_OR_COMMENT = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*|\/\*.*?(?:\*\/|$)/g;

/**
 * `line` with every trailing `//` or `/*` comment blanked and every string literal that opens and closes on the
 * line replaced by `""` when empty, by `"<label>"` when `label` names its content, and by `"x"` otherwise. A
 * question can then match code without matching words inside strings or comments, and still tell an empty value
 * from a set one. It works one line at a time, so a literal spread over lines is left as it is.
 */
export function maskLiterals(line: string, label?: (content: string) => string | undefined): string {
  return line.replace(LITERAL_OR_COMMENT, (token) => {
    if (token.startsWith("/")) return " ";
    const content = token.slice(1, -1);
    if (content === "") return '""';
    const named = label?.(content);
    return named === undefined ? '"x"' : `"${named}"`;
  });
}
