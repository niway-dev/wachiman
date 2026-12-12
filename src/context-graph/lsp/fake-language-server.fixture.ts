/**
 * A language server for tests, run with `bun`. It speaks just enough LSP for the client: initialize, didOpen,
 * definition, implementation, references, shutdown, exit. `FAKE_LSP_MODE` picks how it misbehaves; `FAKE_LSP_LOG` is a file
 * where it appends what it received (one JSON object per line) so a test can read it back. It has its own
 * framing on purpose: the client's parser is under test and must not check itself.
 */
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_LSP_MODE ?? "normal";
let definitionCalls = 0;
const logFile = process.env.FAKE_LSP_LOG;
const log = (entry: unknown) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\n");
};
log({ started: { pid: process.pid, args: process.argv.slice(2), mode, env: process.env } });
if (mode === "crash") process.exit(3);

let root = "file:///unknown";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(message: unknown): Promise<void> {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const bytes = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  if (mode !== "split") {
    process.stdout.write(bytes);
    return;
  }
  const headerEnd = bytes.indexOf("\r\n\r\n");
  const accent = bytes.indexOf(Buffer.from("é"));
  const cuts = [3, headerEnd + 2, ...(accent > 0 ? [accent + 1] : [bytes.length - 1])];
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    process.stdout.write(bytes.subarray(from, cut));
    from = cut;
    await sleep(15);
  }
}

const at = (path: string, line: number, character: number) => ({
  uri: `${root}/${path}`,
  range: { start: { line, character }, end: { line, character: character + 3 } },
});

type Wire = ReturnType<typeof JSON.parse>;

async function handle(m: Wire): Promise<void> {
  log({ received: m });
  switch (m.method) {
    case "initialize":
      if (mode === "no-initialize") return;
      root = m.params.rootUri;
      await send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          capabilities: { definitionProvider: true, implementationProvider: true, referencesProvider: true, textDocumentSync: 1 },
          serverInfo: { name: "fake-é" },
        },
      });
      return;
    case "initialized":
      if (mode === "server-requests") {
        await send({
          jsonrpc: "2.0",
          id: "s1",
          method: "workspace/configuration",
          params: { items: [{ section: "a" }, { section: "b" }] },
        });
        await send({ jsonrpc: "2.0", id: "s2", method: "client/registerCapability", params: { registrations: [] } });
        await send({ jsonrpc: "2.0", id: "s3", method: "window/workDoneProgress/create", params: { token: "t" } });
      }
      return;
    case "textDocument/definition": {
      if (mode === "no-answers") return;
      if (mode === "alternate" && ++definitionCalls % 2 === 1) return;
      if (mode === "error") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "no package for this file" } });
      if (mode === "version-error") {
        return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "go.work requires go >= 1.27.4" } });
      }
      // Only the first answer is slow: the server loads the package of the first file it is asked about.
      if (mode === "slow-first" && definitionCalls++ === 0) await sleep(300);
      if (mode === "null") return send({ jsonrpc: "2.0", id: m.id, result: null });
      if (mode === "single") return send({ jsonrpc: "2.0", id: m.id, result: at("pkg/util.go", 9, 5) });
      if (mode === "links") {
        const target = at("pkg/util.go", 9, 5);
        return send({
          jsonrpc: "2.0",
          id: m.id,
          result: [
            {
              originSelectionRange: target.range,
              targetUri: target.uri,
              targetRange: { start: { line: 8, character: 0 }, end: { line: 20, character: 1 } },
              targetSelectionRange: target.range,
            },
          ],
        });
      }
      return send({ jsonrpc: "2.0", id: m.id, result: [at("pkg/util.go", 9, 5)] });
    }
    case "textDocument/implementation":
      if (mode === "no-answers") return;
      if (mode === "error") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "no package for this file" } });
      return send({ jsonrpc: "2.0", id: m.id, result: [at("pkg/impl.go", 4, 2), at("pkg/other_impl.go", 11, 2)] });
    case "textDocument/references":
      if (mode === "no-answers") return;
      return send({ jsonrpc: "2.0", id: m.id, result: [at("a.go", 2, 4), at("pkg/b.go", 7, 1)] });
    case "shutdown":
      return send({ jsonrpc: "2.0", id: m.id, result: null });
    case "exit":
      if (mode === "ignore-exit") return;
      process.exit(0);
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end === -1) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString("latin1"))?.[1]);
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
    buffer = buffer.subarray(end + 4 + length);
    void handle(JSON.parse(body));
  }
});
process.stdin.on("end", () => process.exit(0));
