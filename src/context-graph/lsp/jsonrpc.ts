/**
 * JSON-RPC 2.0 over a byte stream with `Content-Length` framing, as the Language Server Protocol uses it
 * (ADR 0074 decision 3). Written by hand: ADR 0002 allows no library for it.
 *
 * Two parts. `FrameParser` turns bytes into messages and knows nothing else. `JsonRpcConnection` sends
 * requests and notifications, matches each response to its request by id, times a request out, and answers
 * the requests a server sends to its client. It does not own a process: the caller feeds it the server's
 * stdout and gives it a function that writes to the server's stdin.
 */

const HEADER_END = Buffer.from("\r\n\r\n");
/** A header block longer than this, with no end in sight, is not a header. */
export const MAX_HEADER_BYTES = 8 * 1024;
/** A body longer than this is not an answer to a definition or references request. */
export const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** The bytes of one message: its header, a blank line, then the JSON body whose length the header gives in bytes. */
export function encodeMessage(message: unknown): Uint8Array {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

export class FrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  /** Frames dropped: no usable length, a body that is not JSON, or a size that cannot be right. */
  malformed = 0;

  /** Adds bytes and returns every message they completed, in order. Bytes of a half-received frame wait. */
  push(chunk: Uint8Array): unknown[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    for (;;) {
      const end = this.buffer.indexOf(HEADER_END);
      if (end === -1) {
        if (this.buffer.length > MAX_HEADER_BYTES) {
          this.buffer = Buffer.alloc(0);
          this.malformed++;
        }
        return messages;
      }
      const header = this.buffer.subarray(0, end).toString("latin1");
      const length = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(header)?.[1];
      const bodyStart = end + HEADER_END.length;
      if (length === undefined) {
        this.buffer = this.buffer.subarray(bodyStart);
        this.malformed++;
        continue;
      }
      const size = Number(length);
      if (size > MAX_BODY_BYTES) {
        // The stream cannot be re-synchronised after this, so nothing in it can be trusted.
        this.buffer = Buffer.alloc(0);
        this.malformed++;
        return messages;
      }
      if (this.buffer.length < bodyStart + size) return messages;
      const body = this.buffer.subarray(bodyStart, bodyStart + size);
      this.buffer = this.buffer.subarray(bodyStart + size);
      try {
        messages.push(JSON.parse(body.toString("utf8")));
      } catch {
        this.malformed++;
      }
    }
  }
}

/** The server answered the request with an error. */
export class JsonRpcRemoteError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(`language server error ${code}: ${message}`);
  }
}

/** No answer inside the time given. */
export class JsonRpcTimeout extends Error {
  constructor(method: string, ms: number) {
    super(`${method} got no answer in ${ms} ms`);
  }
}

/** The connection ended, or a write to it failed, before the answer came. */
export class JsonRpcClosed extends Error {
  constructor(reason: string) {
    super(reason);
  }
}

interface Pending {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class JsonRpcConnection {
  private nextId = 1;
  private readonly waiting = new Map<number | string, Pending>();
  private readonly parser = new FrameParser();
  private closedReason: string | undefined;
  /** Called for each notification the server sends (logMessage, publishDiagnostics, progress). */
  onNotification: (method: string, params: unknown) => void = () => {};

  constructor(private readonly write: (bytes: Uint8Array) => void) {}

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  /** Requests sent and not yet answered, timed out or rejected. */
  get pending(): number {
    return this.waiting.size;
  }

  /** Bytes of the server's stdout, in any split. */
  feed(chunk: Uint8Array): void {
    for (const message of this.parser.push(chunk)) this.handle(message);
  }

  /** Resolves with the result, or rejects with `JsonRpcRemoteError`, `JsonRpcTimeout` or `JsonRpcClosed`. */
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closedReason !== undefined) return Promise.reject(new JsonRpcClosed(this.closedReason));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.waiting.delete(id)) return;
        // Tells the server it may stop working on it; an answer that arrives anyway is dropped.
        this.notify("$/cancelRequest", { id });
        reject(new JsonRpcTimeout(method, timeoutMs));
      }, timeoutMs);
      this.waiting.set(id, { method, resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  /** Ends the connection: every pending request and every later one rejects with `JsonRpcClosed`. */
  close(reason: string): void {
    if (this.closedReason !== undefined) return;
    this.closedReason = reason;
    for (const [id, pending] of this.waiting) {
      clearTimeout(pending.timer);
      this.waiting.delete(id);
      pending.reject(new JsonRpcClosed(reason));
    }
  }

  private send(message: unknown): void {
    if (this.closedReason !== undefined) return;
    try {
      this.write(encodeMessage(message));
    } catch (error) {
      this.close(`write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handle(message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    const m = message as { id?: number | string | null; method?: unknown; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    if (typeof m.method === "string") {
      if (m.id === undefined || m.id === null) this.onNotification(m.method, m.params);
      else this.answerServerRequest(m.id, m.method, m.params);
      return;
    }
    if (m.id === undefined || m.id === null) return;
    const pending = this.waiting.get(m.id);
    if (pending === undefined) return;
    this.waiting.delete(m.id);
    clearTimeout(pending.timer);
    if (m.error !== undefined) pending.reject(new JsonRpcRemoteError(m.error.code ?? 0, m.error.message ?? ""));
    else pending.resolve(m.result ?? null);
  }

  /**
   * A server may block on a request of its own until the client answers. This client has no settings, no
   * dynamic registrations and no progress UI, so the answer is always "nothing": a null per configuration item,
   * null for everything else.
   */
  private answerServerRequest(id: number | string, method: string, params: unknown): void {
    let result: unknown = null;
    if (method === "workspace/configuration") {
      const items = (params as { items?: unknown } | null)?.items;
      result = Array.isArray(items) ? items.map(() => null) : [];
    }
    this.send({ jsonrpc: "2.0", id, result });
  }
}
