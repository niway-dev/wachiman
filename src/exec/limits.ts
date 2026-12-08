/** The limits of `wachiman local --exec`. A leaf module: the prompt text of `lenses.ts` and the sandbox both read them. */

/** The prompt tells the agent to start at most this many commands per call. */
export const EXEC_MAX_COMMANDS = 5;
/** The wall-clock limit of one command, in seconds: in the prompt, and as Claude Code's Bash timeout. */
export const EXEC_COMMAND_TIMEOUT_S = 30;
