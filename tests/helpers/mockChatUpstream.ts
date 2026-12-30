/**
 * Local OpenAI Chat Completions SSE mock upstream for TypeScript integration tests.
 *
 * Node `node:http` server bound to an ephemeral port on 127.0.0.1. Every request
 * is recorded; a per-test scenario decides how to answer. SSE responses use
 * chunked transfer encoding with the terminating `0\r\n\r\n` chunk, except when
 * `abortAfter` simulates an upstream that dies in the middle of a stream (the
 * socket is closed without the terminating chunk, so the HTTP body is
 * incomplete, exactly like a dropped connection).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { onTestFinished } from "vitest";

// ---------------------------------------------------------------------------
// Recorded request / reply
// ---------------------------------------------------------------------------

export class RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly rawBody: Buffer;
  readonly receivedAt: number;
  streamClosedEarly = false;
  completed = false;

  constructor(init: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: unknown;
    rawBody: Buffer;
    receivedAt: number;
  }) {
    this.method = init.method;
    this.path = init.path;
    this.headers = init.headers;
    this.body = init.body;
    this.rawBody = init.rawBody;
    this.receivedAt = init.receivedAt;
  }

  /** Case-insensitive header lookup. */
  header(name: string, defaultValue?: string): string | undefined {
    const value = this.headers[name.toLowerCase()];
    return value !== undefined ? value : defaultValue;
  }

  get jsonBody(): Record<string, any> {
    if (typeof this.body !== "object" || this.body === null || Array.isArray(this.body)) {
      throw new Error(`request body is not a JSON object: ${this.rawBody.toString("utf8")}`);
    }
    return this.body as Record<string, any>;
  }
}

export interface ReplyInit {
  status?: number;
  chunks?: Iterable<unknown> | AsyncIterable<unknown> | null;
  body?: string | Uint8Array | null;
  contentType?: string | null;
  /** Seconds to wait after headers (and before the first chunk). */
  delayBefore?: number;
  /** Seconds to wait before every chunk after the first one. */
  delayBetween?: number;
  /** Cut the stream after this many chunks without the terminating chunk. */
  abortAfter?: number | null;
  includeDone?: boolean;
  headers?: Record<string, string>;
}

export class Reply {
  status: number;
  chunks: Iterable<unknown> | AsyncIterable<unknown> | null;
  body: string | Uint8Array | null;
  contentType: string | null;
  delayBefore: number;
  delayBetween: number;
  abortAfter: number | null;
  includeDone: boolean;
  headers: Record<string, string>;

  constructor(init: ReplyInit = {}) {
    this.status = init.status ?? 200;
    this.chunks = init.chunks ?? null;
    this.body = init.body ?? null;
    this.contentType = init.contentType ?? null;
    this.delayBefore = init.delayBefore ?? 0;
    this.delayBetween = init.delayBetween ?? 0;
    this.abortAfter = init.abortAfter ?? null;
    this.includeDone = init.includeDone ?? true;
    this.headers = init.headers ?? {};
  }
}

export type Scenario = (request: RecordedRequest) => Reply | Promise<Reply>;

// ---------------------------------------------------------------------------
// Chat chunk / reply builders
// ---------------------------------------------------------------------------

export function deltaChunk(
  delta: Record<string, unknown>,
  options: { finishReason?: string | null; model?: string; chunkId?: string } = {},
): Record<string, unknown> {
  return {
    id: options.chunkId ?? "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: options.model ?? "mock-model",
    choices: [{ index: 0, delta, finish_reason: options.finishReason ?? null }],
  };
}

export function usageChunk(
  usage: Record<string, unknown>,
  options: { model?: string; chunkId?: string } = {},
): Record<string, unknown> {
  return {
    id: options.chunkId ?? "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: options.model ?? "mock-model",
    choices: [],
    usage,
  };
}

/** Chunks for a plain assistant text reply (no usage chunk). */
export function textChunks(
  parts: Iterable<string>,
  options: { finishReason?: string; roleFirst?: boolean; trailingEmpty?: boolean } = {},
): Record<string, unknown>[] {
  const finishReason = options.finishReason ?? "stop";
  const roleFirst = options.roleFirst ?? true;
  const trailingEmpty = options.trailingEmpty ?? true;
  const chunks: Record<string, unknown>[] = [];
  if (roleFirst) chunks.push(deltaChunk({ role: "assistant" }));
  for (const part of parts) chunks.push(deltaChunk({ content: part }));
  if (trailingEmpty) chunks.push(deltaChunk({}, { finishReason }));
  return chunks;
}

export interface MockToolCall {
  id: string;
  name: string;
  arguments?: string | string[];
}

/**
 * Chunks for one or more streamed Chat tool calls. The first fragment carries
 * the id and function name, the rest only index and argument text, mirroring
 * real OpenAI streaming.
 */
export function toolCallChunks(
  calls: MockToolCall[],
  options: { finishReason?: string; roleFirst?: boolean } = {},
): Record<string, unknown>[] {
  const finishReason = options.finishReason ?? "tool_calls";
  const roleFirst = options.roleFirst ?? true;
  const chunks: Record<string, unknown>[] = [];
  if (roleFirst) chunks.push(deltaChunk({ role: "assistant" }));
  calls.forEach((call, index) => {
    const rawArguments = call.arguments ?? "";
    let parts: string[];
    if (typeof rawArguments === "string") {
      parts = [rawArguments];
    } else {
      parts = [...rawArguments];
    }
    if (parts.length === 0) parts = [""];
    const first = {
      index,
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: parts[0] },
    };
    chunks.push(deltaChunk({ tool_calls: [first] }));
    for (const part of parts.slice(1)) {
      chunks.push(deltaChunk({ tool_calls: [{ index, function: { arguments: part } }] }));
    }
  });
  chunks.push(deltaChunk({}, { finishReason }));
  return chunks;
}

export function sse(
  chunks: Iterable<unknown> | AsyncIterable<unknown>,
  options: Omit<ReplyInit, "chunks"> = {},
): Reply {
  return new Reply({ ...options, chunks });
}

export function jsonReply(
  status: number,
  payload: unknown,
  options: Omit<ReplyInit, "status" | "body" | "contentType"> = {},
): Reply {
  return new Reply({
    ...options,
    status,
    body: JSON.stringify(payload),
    contentType: "application/json",
  });
}

export function errorReply(
  status: number,
  message = "mock upstream error",
  options: { errorType?: string; code?: string | null } = {},
): Reply {
  const error: Record<string, unknown> = {
    message,
    type: options.errorType ?? "server_error",
  };
  if (options.code !== undefined && options.code !== null) error.code = options.code;
  return jsonReply(status, { error });
}

/** A long generator of text deltas used for slow-stream / disconnect tests. */
export function* slowTextChunks(
  count = 200,
  options: { text?: string; finishReason?: string } = {},
): Generator<Record<string, unknown>, void, void> {
  const text = options.text ?? "tick";
  yield deltaChunk({ role: "assistant" });
  for (let index = 0; index < count; index += 1) {
    yield deltaChunk({ content: `${text}${index} ` });
  }
  yield deltaChunk({}, { finishReason: options.finishReason ?? "stop" });
}

/** A scenario that answers every request with a plain streamed text reply. */
export function textScenario(
  text = "Hello from mock",
  options: { usage?: Record<string, unknown> | null } = {},
): Scenario {
  return () => {
    const chunks = textChunks([text]);
    if (options.usage !== undefined && options.usage !== null) {
      chunks.push(usageChunk(options.usage));
    }
    return sse(chunks);
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function toAsyncIterable(source: Iterable<unknown> | AsyncIterable<unknown>): AsyncIterable<unknown> {
  const maybeAsync = source as AsyncIterable<unknown>;
  if (typeof maybeAsync[Symbol.asyncIterator] === "function") return maybeAsync;
  return {
    async *[Symbol.asyncIterator]() {
      yield* source as Iterable<unknown>;
    },
  };
}

function encodeChunk(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  if (typeof chunk === "string") return Buffer.from(`data: ${chunk}\n\n`, "utf8");
  return Buffer.from(`data: ${JSON.stringify(chunk)}\n\n`, "utf8");
}

function waitDelay(ms: number, res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || res.destroyed) {
      resolve();
      return;
    }
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      res.off("close", onClose);
      resolve();
    }, ms);
    res.once("close", onClose);
  });
}

async function writeChunk(res: ServerResponse, payload: Buffer): Promise<void> {
  if (res.destroyed) return;
  const ok = res.write(payload);
  if (!ok) {
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        res.off("error", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
      res.once("error", done);
    });
  }
}

export class MockUpstream {
  scenario: Scenario;
  /** Scenario for POST …/responses (raw Responses pass-through channels); null = 404. */
  responsesScenario: Scenario | null = null;
  requests: RecordedRequest[] = [];
  errors: string[] = [];
  /** Model ids returned by the mock's `GET /v1/models` endpoint. */
  upstreamModels: string[] = ["mock-upstream-model"];

  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly hostValue: string;
  private portValue = 0;
  private closed = false;

  private constructor(scenario: Scenario, host: string) {
    this.scenario = scenario;
    this.hostValue = host;
    this.server = createServer((req, res) => this.handleRequest(req, res));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    // Keep late socket errors from crashing the test process.
    this.server.on("error", () => {});
  }

  static async start(scenario?: Scenario, host = "127.0.0.1"): Promise<MockUpstream> {
    const mock = new MockUpstream(scenario ?? textScenario(), host);
    await mock.listen();
    onTestFinished(async () => {
      await mock.close();
    });
    return mock;
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, this.hostValue);
    });
    this.portValue = (this.server.address() as AddressInfo).port;
  }

  get host(): string {
    return this.hostValue;
  }

  get port(): number {
    return this.portValue;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.port}/v1`;
  }

  setScenario(scenario: Scenario): void {
    this.scenario = scenario;
  }

  reset(): void {
    this.requests.length = 0;
    this.errors.length = 0;
  }

  snapshot(): RecordedRequest[] {
    return [...this.requests];
  }

  async waitForRequests(count: number, timeoutMs = 5000): Promise<boolean> {
    return this.waitUntil(() => this.requests.length >= count, timeoutMs);
  }

  async waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return predicate();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    try {
      (this.server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  // -- request handling --------------------------------------------------

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("error", () => {});
    res.on("error", () => {});
    req.on("end", () => {
      void this.dispatch(req, res, Buffer.concat(chunks));
    });
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, rawBody: Buffer): Promise<void> {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    let body: unknown = null;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        body = null;
      }
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    }
    const record = new RecordedRequest({
      method,
      path,
      headers,
      body,
      rawBody,
      receivedAt: Date.now(),
    });
    this.requests.push(record);

    try {
      if (method === "POST") {
        let reply: Reply;
        const normalizedPath = path.replace(/\/+$/, "");
        const selectedScenario = normalizedPath.endsWith("/responses")
          ? this.responsesScenario
          : this.scenario;
        if (selectedScenario === null) {
          reply = errorReply(404, "not found", { errorType: "invalid_request_error" });
        } else {
          try {
            const result = await selectedScenario(record);
            if (!(result instanceof Reply)) {
              throw new TypeError(`scenario must return Reply, got ${typeof result}`);
            }
            reply = result;
          } catch (error) {
            const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
            this.errors.push(`scenario failed: ${detail}`);
            reply = errorReply(500, `scenario failed: ${detail}`);
          }
        }
        await this.sendReply(reply, record, res);
      } else if (method === "GET") {
        const normalized = path.replace(/\/+$/, "");
        if (normalized === "/healthz" || normalized === "/health") {
          await this.sendReply(jsonReply(200, { status: "ok" }), record, res);
        } else if (normalized === "/v1/models" || normalized === "/models") {
          await this.sendReply(
            jsonReply(200, {
              object: "list",
              data: this.upstreamModels.map((id) => ({
                id,
                object: "model",
                created: 1700000000,
                owned_by: "mock-upstream",
              })),
            }),
            record,
            res,
          );
        } else {
          await this.sendReply(errorReply(404, "not found", { errorType: "invalid_request_error" }), record, res);
        }
      } else {
        await this.sendReply(errorReply(405, "method not allowed", { errorType: "invalid_request_error" }), record, res);
      }
    } catch (error) {
      if (this.errors.length === 0 || !this.errors[this.errors.length - 1]?.startsWith("scenario failed")) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.errors.push(`mock failed: ${detail}`);
      }
      try {
        if (!res.headersSent) {
          await this.sendReply(errorReply(500, "mock upstream failure"), record, res);
        } else if (!res.destroyed) {
          res.destroy();
        }
      } catch {
        // ignore
      }
    }
  }

  private async sendReply(reply: Reply, record: RecordedRequest, res: ServerResponse): Promise<void> {
    // Plain (non-SSE) response.
    if (reply.chunks === null) {
      let body: Buffer;
      if (reply.body === null) body = Buffer.alloc(0);
      else if (typeof reply.body === "string") body = Buffer.from(reply.body, "utf8");
      else body = Buffer.from(reply.body);
      res.writeHead(reply.status, {
        "Content-Type": reply.contentType ?? "application/json",
        "Content-Length": String(body.length),
        Connection: "close",
        ...reply.headers,
      });
      res.once("finish", () => {
        record.completed = true;
      });
      res.end(body.length > 0 ? body : undefined);
      if (!res.destroyed) {
        await new Promise<void>((resolve) => {
          if (res.writableFinished) {
            resolve();
            return;
          }
          res.once("finish", () => resolve());
          res.once("close", () => resolve());
        });
      }
      if (res.destroyed && !res.writableFinished && !record.completed) {
        record.streamClosedEarly = true;
      }
      return;
    }

    // Streaming SSE response.
    let intentionalAbort = false;
    let clientClosed = false;
    res.once("close", () => {
      if (!res.writableFinished && !intentionalAbort) {
        clientClosed = true;
        record.streamClosedEarly = true;
      }
    });
    res.once("finish", () => {
      record.completed = true;
    });

    res.writeHead(reply.status, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "close",
      "Transfer-Encoding": "chunked",
      ...reply.headers,
    });
    res.flushHeaders();

    if (reply.delayBefore > 0) {
      await waitDelay(reply.delayBefore * 1000, res);
    }
    if (clientClosed || res.destroyed) {
      record.streamClosedEarly = true;
      return;
    }

    let aborted = false;
    let sent = 0;
    const iterator = toAsyncIterable(reply.chunks)[Symbol.asyncIterator]();
    try {
      for (;;) {
        if (reply.abortAfter !== null && sent >= reply.abortAfter) {
          aborted = true;
          break;
        }
        const next = await iterator.next();
        if (next.done) break;
        if (reply.delayBetween > 0 && sent > 0) {
          await waitDelay(reply.delayBetween * 1000, res);
          if (clientClosed || res.destroyed) {
            record.streamClosedEarly = true;
            try {
              await iterator.return?.();
            } catch {
              // ignore
            }
            return;
          }
        }
        const payload = encodeChunk(next.value);
        await writeChunk(res, payload);
        if (clientClosed || res.destroyed) {
          record.streamClosedEarly = true;
          try {
            await iterator.return?.();
          } catch {
            // ignore
          }
          return;
        }
        sent += 1;
      }

      if (!aborted) {
        if (reply.includeDone) {
          await writeChunk(res, Buffer.from("data: [DONE]\n\n", "utf8"));
          if (clientClosed || res.destroyed) {
            record.streamClosedEarly = true;
            return;
          }
        }
        res.end();
        await new Promise<void>((resolve) => {
          if (res.writableFinished) {
            resolve();
            return;
          }
          res.once("finish", () => resolve());
          res.once("close", () => resolve());
        });
        if (clientClosed && !record.completed) record.streamClosedEarly = true;
      } else {
        // Intentionally drop the connection without the terminating chunk.
        // Give the client a brief moment to consume the already-written chunks
        // before the incomplete body is reported; otherwise a client that reads
        // headers+data+EOF in one go may discard the buffered visible chunks.
        await waitDelay(25, res);
        if (clientClosed || res.destroyed) {
          record.streamClosedEarly = true;
          return;
        }
        intentionalAbort = true;
        if (res.socket && !res.socket.destroyed) {
          res.socket.end();
        } else {
          res.destroy();
        }
      }
    } catch {
      // The downstream (gateway) closed while we were writing.
      record.streamClosedEarly = true;
      try {
        await iterator.return?.();
      } catch {
        // ignore
      }
      if (!res.destroyed) res.destroy();
    }
  }
}

/** Start a mock upstream; it is automatically closed when the current test finishes. */
export async function startMockUpstream(scenario?: Scenario, host = "127.0.0.1"): Promise<MockUpstream> {
  return MockUpstream.start(scenario, host);
}
