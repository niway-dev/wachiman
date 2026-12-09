/** Defuses `<diff>` / `</diff>` tags inside untrusted diff content so it cannot break out of its wrapper. */
export const defuseDiffTags = (text: string) => text.replace(/<(\/?)\s*diff\s*>/gi, "&lt;$1diff&gt;");
