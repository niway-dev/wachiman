/**
 * Making text Wachiman did not write safe where the review body puts it (docs/features/review-comment.md).
 * A model's finding title, body, file path, provider error text and needs-a-person line all reach
 * GitHub Markdown: HTML comments can forge engine markers, `<details>` can close collapsed blocks,
 * images and HTML media tags trigger automatic fetches via GitHub's Camo proxy, and `@mentions`
 * ping arbitrary accounts or bots.
 */

const ZWSP = "\u200b";

/**
 * Defuses HTML comments in text a model wrote, so it cannot forge the incremental marker or a
 * signature: `<!--` becomes `&lt;!--` and `-->` becomes `--&gt;`. Markdown shows both as before.
 * `engine.ts` re-exports it. This file imports nothing from the engine, so it is safe to load first.
 */
export const neutralise = (text: string) => text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");

/** `<details` and `</details>` become `&lt;details` and `&lt;/details>`: model text cannot open or close a collapsed block. */
export const defuseDetails = (text: string) => text.replace(/<(\/?)details/gi, "&lt;$1details");

/** HTML tags that can fetch external URLs or embed active content in Markdown/HTML5 renderers. */
const MEDIA_HTML_TAG = /<(\/?)(img|image|picture|source|svg|video|audio|iframe|embed|object|input)(?=[\s/>]|$)/gi;

/**
 * Single-pass matcher: skip real `http(s)://` URLs with a dotted host verbatim (so links such as
 * `https://www.npmjs.com/package/@clack/prompts` stay clickable), and defuse `@` and HTML entity
 * mentions (`&#64;`, `&#x40;`, `&commat;`) outside words.
 */
const URL_OR_MENTION =
  /https?:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:[/?#][^\s<>)"'\]]*)?|(?:@|&#0*64;|&#[xX]0*40;|&commat;)(?=[A-Za-z0-9])/gi;

/**
 * Sanitises model-authored GitHub Markdown unconditionally (including inside code spans and fences,
 * so parser differentials between this helper and GitHub's cmark-gfm renderer cannot bypass it):
 * - defuses HTML comments (`<!--`, `-->`);
 * - defuses Markdown image openers (`![` -> `!\u200b[`) and HTML media/embed tags (`<img` -> `<\u200bimg`);
 * - defuses `@mentions` and HTML entity mentions outside words and dotted-host `http(s)://` URLs.
 * Normal `[text](url)` links, emails, sibling refs (`member@sha`), and workflow refs stay intact.
 */
export function sanitiseMarkdown(text: string): string {
  return neutralise(text)
    .replace(MEDIA_HTML_TAG, `<${ZWSP}$1$2`)
    .replaceAll("![", `!${ZWSP}[`)
    .replace(URL_OR_MENTION, (match, offset: number, str: string) => {
      if (match.slice(0, 4).toLowerCase() === "http") return match;
      if (offset > 0 && /[A-Za-z0-9_]/.test(str[offset - 1]!)) return match;
      return `${match}${ZWSP}`;
    });
}

/** A line break of any kind: LF, CR, the Unicode line and paragraph separators, NEL, vertical tab, form feed. */
const BREAKS = new RegExp(`[${String.raw`\r\n`}${String.fromCharCode(0x2028, 0x2029, 0x85)}${String.raw`\v\f`}]+`);

/**
 * Joins the lines of `text` with one space each, dropping the whitespace around every break. It
 * splits on the breaks and trims each piece; a regex with `\s*` padding around the breaks would
 * backtrack quadratically on a long run of spaces that holds no break.
 */
const oneLineOf = (text: string) =>
  text
    .split(BREAKS)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== "")
    .join(" ");

/**
 * One cell of a Markdown table, from text Wachiman did not write: one line, no leading or trailing
 * space, no comment that could pass for a marker, no live image/media tag/mention, and no pipe or
 * backtick that a renderer would read as syntax. The backslash is doubled first, so a backslash in
 * the text cannot cancel the escape placed before a pipe or a backtick. Every table cell with such
 * text goes through here.
 */
export const escapeCell = (text: string) =>
  defuseDetails(sanitiseMarkdown(oneLineOf(text)))
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`");
