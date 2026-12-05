import { describe, expect, test } from "bun:test";
import { encodeMessage, FrameParser, MAX_BODY_BYTES, MAX_HEADER_BYTES, JsonRpcClosed, JsonRpcConnection, JsonRpcRemoteError, JsonRpcTimeout } from "./jsonrpc";

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const frame = (message: unknown) => encodeMessage(message);

describe("encodeMessage", () => {
  test("writes Content-Length in bytes, not characters", () => {
    const bytes = encodeMessage({ jsonrpc: "2.0", method: "m", params: { s: "ñ€😀" } });
    const [header, body] = text(bytes).split("\r\n\r\n");
    expect(body).toBe('{"jsonrpc":"2.0","method":"m","params":{"s":"ñ€😀"}}');
    expect(header).toBe(`Content-Length: ${Buffer.byteLength(body)}`);
    expect(Buffer.byteLength(body)).toBeGreaterThan(body.length);
  });
});

describe("FrameParser", () => {
  test("yields one message per frame, several in one chunk", () => {
    const parser = new FrameParser();
    const chunk = Buffer.concat([frame({ id: 1 }), frame({ id: 2 }), frame({ id: 3 })]);
    expect(parser.push(chunk)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  test("waits for a header split across chunks", () => {
    const parser = new FrameParser();
    const whole = frame({ id: 7 });
    expect(parser.push(whole.subarray(0, 9))).toEqual([]);
    expect(parser.push(whole.subarray(9, 20))).toEqual([]);
    expect(parser.push(whole.subarray(20))).toEqual([{ id: 7 }]);
  });

  test("waits for a body split across chunks, even inside a multi-byte character", () => {
    const parser = new FrameParser();
    const whole = Buffer.from(frame({ id: 1, result: "añ€😀z" }));
    const cut = whole.indexOf(Buffer.from("€")) + 1;
    expect(parser.push(whole.subarray(0, cut))).toEqual([]);
    expect(parser.push(whole.subarray(cut))).toEqual([{ id: 1, result: "añ€😀z" }]);
  });

  test("one byte at a time gives the same messages", () => {
    const parser = new FrameParser();
    const whole = Buffer.concat([frame({ id: 1, result: "é" }), frame({ method: "x" })]);
    const out: unknown[] = [];
    for (const byte of whole) out.push(...parser.push(Uint8Array.of(byte)));
    expect(out).toEqual([{ id: 1, result: "é" }, { method: "x" }]);
  });

  test("a header in any case, with an extra header, is read", () => {
    const parser = new FrameParser();
    const body = '{"id":5}';
    const raw = `content-length: ${body.length}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${body}`;
    expect(parser.push(Buffer.from(raw))).toEqual([{ id: 5 }]);
  });

  test("a frame with a bad body or no length is skipped and counted, and the next one is read", () => {
    const parser = new FrameParser();
    const bad = Buffer.from("Content-Length: 3\r\n\r\n{x}");
    const noLength = Buffer.from("X-Other: 1\r\n\r\n");
    expect(parser.push(Buffer.concat([bad, noLength, frame({ id: 9 })]))).toEqual([{ id: 9 }]);
    expect(parser.malformed).toBe(2);
  });

  test("a header that never ends is dropped and counted, and the parser stays usable", () => {
    const parser = new FrameParser();
    expect(parser.push(Buffer.alloc(MAX_HEADER_BYTES + 1, "a"))).toEqual([]);
    expect(parser.malformed).toBe(1);
    expect(parser.push(frame({ id: 1 }))).toEqual([{ id: 1 }]);
  });

  test("a declared body above the cap is dropped and counted, and the parser stays usable", () => {
    const parser = new FrameParser();
    expect(parser.push(Buffer.from(`Content-Length: ${MAX_BODY_BYTES + 1}\r\n\r\n{`))).toEqual([]);
    expect(parser.malformed).toBe(1);
    expect(parser.push(frame({ id: 2 }))).toEqual([{ id: 2 }]);
  });
});

/** A connection whose writes are decoded into messages. */
function harness() {
  const written: ReturnType<typeof JSON.parse>[] = [];
  const out = new FrameParser();
  const conn = new JsonRpcConnection((bytes) => written.push(...out.push(bytes)));
  const feed = (message: unknown) => conn.feed(frame(message));
  return { conn, written, feed };
}

describe("JsonRpcConnection", () => {
  test("correlates a response to its request by id, out of order", async () => {
    const { conn, written, feed } = harness();
    const a = conn.request("a", { n: 1 }, 1000);
    const b = conn.request("b", undefined, 1000);
    expect(written.map((m) => [m.id, m.method])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(written[0]).toMatchObject({ jsonrpc: "2.0", params: { n: 1 } });
    feed({ jsonrpc: "2.0", id: 2, result: "B" });
    feed({ jsonrpc: "2.0", id: 1, result: "A" });
    expect(await a).toBe("A");
    expect(await b).toBe("B");
  });

  test("an error response rejects with its code and message", async () => {
    const { conn, feed } = harness();
    const p = conn.request("a", null, 1000);
    feed({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "boom" } });
    const error = (await p.catch((e) => e)) as JsonRpcRemoteError;
    expect(error).toBeInstanceOf(JsonRpcRemoteError);
    expect(error.code).toBe(-32603);
    expect(error.message).toContain("boom");
  });

  test("a request that gets no answer times out, sends a cancel and ignores a late answer", async () => {
    const { conn, written, feed } = harness();
    const error = await conn.request("slow", null, 20).catch((e) => e);
    expect(error).toBeInstanceOf(JsonRpcTimeout);
    expect(written.at(-1)).toMatchObject({ method: "$/cancelRequest", params: { id: 1 } });
    feed({ jsonrpc: "2.0", id: 1, result: "late" });
    expect(conn.pending).toBe(0);
  });

  test("notify sends a message without an id", () => {
    const { conn, written } = harness();
    conn.notify("initialized", {});
    expect(written).toEqual([{ jsonrpc: "2.0", method: "initialized", params: {} }]);
  });

  test("a notification from the server reaches the handler, and unknown ids are ignored", () => {
    const { conn, feed } = harness();
    const seen: unknown[] = [];
    conn.onNotification = (method, params) => seen.push([method, params]);
    feed({ jsonrpc: "2.0", method: "window/logMessage", params: { message: "hi" } });
    feed({ jsonrpc: "2.0", id: 99, result: null });
    expect(seen).toEqual([["window/logMessage", { message: "hi" }]]);
  });

  test("server requests are answered with a null result", () => {
    const { written, feed } = harness();
    feed({ jsonrpc: "2.0", id: "p1", method: "client/registerCapability", params: { registrations: [] } });
    feed({ jsonrpc: "2.0", id: 12, method: "window/workDoneProgress/create", params: { token: "t" } });
    feed({ jsonrpc: "2.0", id: 13, method: "window/showMessageRequest", params: {} });
    expect(written).toEqual([
      { jsonrpc: "2.0", id: "p1", result: null },
      { jsonrpc: "2.0", id: 12, result: null },
      { jsonrpc: "2.0", id: 13, result: null },
    ]);
  });

  test("workspace/configuration is answered with one null per item", () => {
    const { written, feed } = harness();
    feed({ jsonrpc: "2.0", id: 4, method: "workspace/configuration", params: { items: [{ section: "gopls" }, { section: "x" }, {}] } });
    feed({ jsonrpc: "2.0", id: 5, method: "workspace/configuration", params: {} });
    expect(written).toEqual([
      { jsonrpc: "2.0", id: 4, result: [null, null, null] },
      { jsonrpc: "2.0", id: 5, result: [] },
    ]);
  });

  test("closing rejects the pending requests and later requests", async () => {
    const { conn } = harness();
    const pending = conn.request("a", null, 1000);
    conn.close("the server exited");
    expect(await pending.catch((e) => e)).toBeInstanceOf(JsonRpcClosed);
    expect(await conn.request("b", null, 1000).catch((e) => e)).toBeInstanceOf(JsonRpcClosed);
    expect(conn.closed).toBe(true);
  });

  test("a write that throws closes the request instead of throwing", async () => {
    const conn = new JsonRpcConnection(() => {
      throw new Error("EPIPE");
    });
    expect(await conn.request("a", null, 1000).catch((e) => e)).toBeInstanceOf(JsonRpcClosed);
    expect(() => conn.notify("x")).not.toThrow();
  });
});
