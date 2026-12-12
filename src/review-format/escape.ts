/** Making untrusted text safe for GitHub Markdown (docs/features/review-comment.md). */

const ZWSP = "\u200b";

/**
 * Defuses HTML comments in text a model wrote, so it cannot forge the incremental marker or a
 * signature: `<!--` becomes `&lt;!--` and `-->` becomes `--&gt;`. Markdown shows both as before.
 * `engine.ts` re-exports it. This file imports nothing from the engine, so it is safe to load first.
 */
export const neutralise = (text: string) => text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");

/** `<details` and `</details>` become `&lt;details` and `&lt;/details>`: model text cannot open or close a collapsed block. */
export const defuseDetails = (text: string) => text.replace(/<(\/?)details/gi, "&lt;$1details");

const MEDIA_HTML_TAG = /<(\/?)(img|image|picture|source|svg|video|audio|iframe|embed|object|input)(?=[\s/>]|$)/gi;

/** See docs/features/review-comment.md ("Decisions"). */
const URL_OR_MENTION =
  /https?:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:[/?#][^\s<>)"'\]`*~]*)?|(?:@|&#0*64;|&#[xX]0*40;|&commat;)(?=[A-Za-z0-9])/gi;

const MENTION_IN_URL = /(?:@|&#0*64;|&#[xX]0*40;|&commat;)(?=[A-Za-z0-9])/gi;

/** See docs/architecture.md ("Posted text is checked") and docs/features/review-comment.md ("Decisions"). */
export function sanitiseMarkdown(text: string): string {
  return neutralise(text)
    .replace(MEDIA_HTML_TAG, `<${ZWSP}$1$2`)
    .replaceAll("![", `!${ZWSP}[`)
    .replace(URL_OR_MENTION, (match, offset: number, str: string) => {
      if (match.slice(0, 4).toLowerCase() === "http") {
        return match.replace(MENTION_IN_URL, (m, i: number, url: string) => {
          const prev = i > 0 ? url[i - 1]! : "";
          if (m === "@" && (prev === "/" || prev === "?" || /[A-Za-z0-9]/.test(prev))) return m;
          return `${m}${ZWSP}`;
        });
      }
      if (offset > 0 && /[A-Za-z0-9]/.test(str[offset - 1]!)) return match;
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
