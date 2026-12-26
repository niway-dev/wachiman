/** One chance to answer, then one correction if that answer was invalid. */
export const CLOSING_ATTEMPTS = 2;
/** One step to answer and one for the provider to finish. */
export const CLOSING_STEPS = 2;
/** Below this much time left, a closing message would be killed before it answered. */
export const CLOSING_MIN_MS = 20_000;

export function closingMessage(diagnostic?: string): string {
  const why = diagnostic ? ` Your last reply was not accepted: ${diagnostic}.` : "";
  return `Your reading time is over: do not call any tool.${why} Reply now with ONLY the single valid JSON object for the schema you were given, from what you have already read. Report only what you verified; where the schema lets you mark something as not checked, do that for whatever you did not reach instead of guessing. No prose, no markdown fences.`;
}
