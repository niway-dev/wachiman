/**
 * A tiny mock of the Anthropic Messages API for test/provider-isolation.test.ts. It runs as its
 * own process so both `spawnSync` controls and async adapter calls can talk to a loopback server.
 * Usage: bun mock-anthropic.ts <requests.jsonl> <control-file>
 *
 * Every `/messages` request body is appended to the log as one JSON string per line. The control
 * file holds either a plain file path (backwards-compatible single Read) or a JSON script:
 *   { "reads"?: string[], "structuredOutput"?: unknown, "text"?: string }
 * Tool calls are only issued when the request advertises the matching tool (`Read`,
 * `StructuredOutput`), so auxiliary requests receive a plain text reply. Prints `PORT=<n>` once it
 * listens.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const [log, control] = process.argv.slice(2);

interface MockScript {
  reads?: string[];
  structuredOutput?: unknown;
  text?: string;
}

interface ContentBlock {
  type?: string;
  name?: string;
}

interface RequestBody {
  stream?: boolean;
  model?: string;
  tools?: Array<{ name?: string }>;
  messages?: Array<{ role?: string; content?: string | ContentBlock[] }>;
}

function readScript(): MockScript {
  if (!existsSync(control)) return {};
  const raw = readFileSync(control, "utf8").trim();
  if (raw === "") return {};
  if (raw.startsWith("{")) return JSON.parse(raw) as MockScript;
  return { reads: [raw] };
}

function sse(events: Array<[string, object]>) {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

let msgSeq = 0;

function reply(body: RequestBody) {
  const script = readScript();
  const toolNames = new Set((body.tools ?? []).map((t) => t.name).filter((n): n is string => typeof n === "string"));

  let readsIssued = 0;
  let structuredIssued = false;
  for (const msg of body.messages ?? []) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_use" && block.name === "Read") readsIssued++;
      if (block.type === "tool_use" && block.name === "StructuredOutput") structuredIssued = true;
    }
  }

  let content: { type: "tool_use"; id: string; name: string; input: unknown } | { type: "text"; text: string };
  let stopReason: "tool_use" | "end_turn";

  if (script.reads && readsIssued < script.reads.length && toolNames.has("Read")) {
    content = {
      type: "tool_use",
      id: `toolu_read_${readsIssued + 1}`,
      name: "Read",
      input: { file_path: script.reads[readsIssued] },
    };
    stopReason = "tool_use";
  } else if (script.structuredOutput !== undefined && !structuredIssued && toolNames.has("StructuredOutput")) {
    content = {
      type: "tool_use",
      id: "toolu_structured_1",
      name: "StructuredOutput",
      input: script.structuredOutput,
    };
    stopReason = "tool_use";
  } else {
    content = { type: "text", text: script.text ?? "ok" };
    stopReason = "end_turn";
  }

  const message = {
    id: `msg_${++msgSeq}`,
    type: "message",
    role: "assistant",
    model: body.model ?? "claude-sonnet-5-5",
    content: [content],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };

  if (!body.stream) return new Response(JSON.stringify(message), { headers: { "content-type": "application/json" } });

  const start = { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } };
  const block =
    content.type === "tool_use" ? { type: "tool_use", id: content.id, name: content.name, input: {} } : { type: "text", text: "" };
  const delta =
    content.type === "tool_use"
      ? { type: "input_json_delta", partial_json: JSON.stringify(content.input) }
      : { type: "text_delta", text: content.text };

  return new Response(
    sse([
      ["message_start", { type: "message_start", message: start }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: block }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ]),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const text = await req.text();
    if (!new URL(req.url).pathname.includes("/messages")) {
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }
    appendFileSync(log, `${JSON.stringify(text)}\n`);
    return reply(JSON.parse(text) as RequestBody);
  },
});
console.log(`PORT=${server.port}`);
