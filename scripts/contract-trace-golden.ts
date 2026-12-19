// Prints the batch prompts of test/contract-trace-batch.ts. Usage: bun scripts/contract-trace-golden.ts [on] > test/fixtures/contract-trace-on.txt
// `on` sets the switch `WACHIMAN_EXP_CONTRACT_TRACE` on the context. test/fixtures/contract-trace-off.txt was generated without it from
// origin/feat/data-path-questions b6a4be99, before the trace rule existed: never regenerate it; the off prompts must keep every byte.
import { tracePrompts } from "../test/contract-trace-batch";

process.stdout.write(tracePrompts(process.argv[2] === "on"));
