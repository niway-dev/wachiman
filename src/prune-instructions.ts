/**
 * `WACHIMAN_EXP_PRELOAD` (experimental): a repository instruction file without the sections scoped to parts of
 * the repository a batch does not touch. Each dropped section leaves its heading behind, with the file to read.
 * A section that names no path, extension or tool is general and stays. So does a rules section, unless its
 * headings or every one of its rule sentences name a path.
 */

interface Section {
  /** 0 for the text before the first heading. */
  level: number;
  title: string;
  /** The heading line and the body up to the next heading. */
  text: string[];
  /** The headings above it, the document title (H1) aside. */
  parents: string[];
}

function sectionsOf(content: string): Section[] {
  const out: Section[] = [{ level: 0, title: "", text: [], parents: [] }];
  const stack: { level: number; title: string }[] = [];
  let fence: string | null = null;
  for (const line of content.split("\n")) {
    const mark = line.match(/^\s{0,3}(```|~~~)/)?.[1];
    if (mark) fence = fence === null ? mark : fence === mark ? null : fence;
    const heading = fence === null ? line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/) : null;
    if (heading) {
      const level = heading[1]!.length;
      while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
      out.push({ level, title: heading[2]!, text: [line], parents: stack.filter((s) => s.level > 1).map((s) => s.title) });
      stack.push({ level, title: heading[2]! });
    } else out.at(-1)!.text.push(line);
  }
  return out;
}

/** Extensions a mention can name. Markdown is absent on purpose: a mention of a document is a pointer, not a scope. */
const EXTENSIONS =
  "ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|rb|swift|c|h|cpp|cs|php|scala|vue|svelte|css|scss|sql|sh|json|yml|yaml|toml|tf|proto";
const FILE_NAME = new RegExp(`^[\\w.@\\[\\]()-]*[\\w\\])]\\.(?:${EXTENSIONS})$`);
const BARE_EXTENSION = new RegExp(`^\\*{0,2}\\.(${EXTENSIONS})$`);

const JS = ["ts", "tsx", "js", "jsx", "mjs", "cjs"];
const TOOLS: [RegExp, string[]][] = [
  [/\b(eslint|prettier|tsc|vitest|jest|typescript|bun (run|test))\b/i, JS],
  [/\b(pytest|ruff|mypy|python)\b/i, ["py"]],
  [/\b(golang|golangci(-lint)?|gofmt|go (test|vet|build))\b/i, ["go"]],
  [/\b(rspec|rubocop|ruby|rails)\b/i, ["rb"]],
  [/\b(gradle|maven|junit)\b/i, ["java", "kt", "kts"]],
  [/\b(cargo|clippy|rustfmt|rustc)\b/i, ["rs"]],
];

interface Mentions {
  /** Paths, file names, globs and extensions. */
  paths: { value: string; extension?: string }[];
  tools: string[][];
  /** Backticked single words: a directory of a changed file among them keeps a section, but none scopes one. */
  words: string[];
}

function mentionsOf(text: string): Mentions {
  const out: Mentions = { paths: [], tools: [], words: [] };
  for (const [pattern, extensions] of TOOLS) if (pattern.test(text)) out.tools.push(extensions);
  const quoted = [...text.matchAll(/`([^`\n]+)`|\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? m[2]!);
  const bare = text.replace(/`[^`\n]+`|\]\([^)\s]+\)/g, " ").split(/\s+/);
  const read = (raw: string, marked: boolean) => {
    if (/:\/\/|^mailto:|^#/.test(raw)) return;
    const token = raw
      .replace(/^[("'*_@[]+(?=[\w./])|[)"'.,;:!?_\]]+$/g, "")
      .replace(/:\d+(-\d+)?$/, "")
      .replace(/<[^>]*>/g, "*")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "");
    // A document is a pointer, and `Node.js` in prose is a product, not a file.
    if (token === "" || /\.mdx?$/.test(token) || (!marked && /^[A-Z]\w*\.js$/.test(token))) return;
    const extension = token.match(BARE_EXTENSION)?.[1];
    if (extension) out.paths.push({ value: token, extension });
    else if (token.includes("/")) {
      const looksLikePath = marked || token.endsWith("/") || token.includes("*") || FILE_NAME.test(token.split("/").at(-1)!);
      if (looksLikePath && /^[\w.@*{},[\]()$-]+(\/[\w.@*{},[\]()$-]*)+$/.test(token)) out.paths.push({ value: token.replace(/\/+$/, "") });
    } else if (FILE_NAME.test(token)) out.paths.push({ value: token });
    else if (marked && /^[\w-]{3,}$/.test(token)) out.words.push(token);
  };
  for (const span of quoted) for (const word of span.split(/\s+/)) read(word, true);
  for (const word of bare) read(word, false);
  return out;
}

function touches(mentions: Mentions, changed: readonly string[]): boolean {
  const extensions = new Set(changed.map((f) => f.slice(f.lastIndexOf(".") + 1)));
  if (mentions.tools.some((tool) => tool.some((e) => extensions.has(e)))) return true;
  const directories = new Set(changed.flatMap((f) => f.split("/").slice(0, -1)));
  if (mentions.words.some((w) => directories.has(w))) return true;
  return mentions.paths.some(({ value, extension }) => {
    if (extension) return extensions.has(extension);
    if (value.includes("*") || value.includes("{")) {
      const glob = new Bun.Glob(value.replace(/\/+$/, ""));
      const under = new Bun.Glob(`${value.replace(/\/\*+$/, "")}/**`);
      return changed.some((f) => glob.match(f) || under.match(f));
    }
    return changed.some((f) => f === value || f.startsWith(`${value}/`) || f.endsWith(`/${value}`) || f.includes(`/${value}/`));
  });
}

const RULE_HEADING = /\b(review|security|secrets?|rules?|invariants|never|must)\b/i;
const RULE_TEXT = /\b(never|must|forbidden|do not|don't|required|security|secrets?|credentials?|review(s|ing|er)?)\b/i;

/** Bullets, table rows and paragraphs of a section's body. */
function blocksOf(lines: readonly string[]): string[] {
  const out: string[] = [];
  let open = false;
  for (const line of lines) {
    if (line.trim() === "") open = false;
    else if (/^\s*([-*+]\s|\d+\.\s|\|)/.test(line) || !open) {
      out.push(line);
      open = true;
    } else out[out.length - 1] += `\n${line}`;
  }
  return out;
}

function keeps(section: Section, changed: readonly string[]): boolean {
  if (section.level === 0 || section.level === 1) return true;
  const headings = [...section.parents, section.title].join("\n");
  const body = section.text.slice(1);
  const own = mentionsOf(section.text.join("\n"));
  const above = mentionsOf(headings);
  const all: Mentions = {
    paths: [...own.paths, ...above.paths],
    tools: [...own.tools, ...above.tools],
    words: [...own.words, ...above.words],
  };
  if (all.paths.length === 0 && all.tools.length === 0) return true;
  if (touches(all, changed)) return true;
  const rulesByHeading = RULE_HEADING.test(headings);
  const rules = blocksOf(body)
    .flatMap((block) => block.split(/(?<=[.!?])\s+/))
    .filter((sentence) => rulesByHeading || RULE_TEXT.test(sentence));
  if (rules.length === 0) return false;
  // A rules section goes only when all of it is about paths outside the change: by its headings, or rule by rule.
  // A path in a neighbouring sentence ("`main.ts` pins this") does not scope the rule.
  if (above.paths.length > 0) return false;
  return rules.some((rule) => mentionsOf(rule).paths.length === 0);
}

/** `content` with the sections outside `changed` replaced by one list of their headings; unchanged when none is. */
export function pruneInstructions(content: string, path: string, changed: readonly string[]): string {
  const dropped: string[] = [];
  const kept: string[] = [];
  for (const section of sectionsOf(content)) {
    if (keeps(section, changed)) kept.push(...section.text);
    else dropped.push(section.title);
  }
  if (dropped.length === 0) return content;
  const note = `Sections left out here because they are about parts of the repository outside this change: ${dropped.map((t) => `"${t}"`).join(", ")}. Read them in ${path} if you need them.`;
  const out = `${kept.join("\n").trimEnd()}\n\n${note}${content.endsWith("\n") ? "\n" : ""}`;
  return out.length < content.length ? out : content;
}
