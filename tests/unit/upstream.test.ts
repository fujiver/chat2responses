import http from "node:http";
import type { AddressInfo } from "node:net";
import { TextDecoder } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig, ChannelConfig } from "../../src/config.js";
import { GatewayError, UpstreamError } from "../../src/errors.js";
import type { ChatChunk, ToolCallDelta } from "../../src/protocol/types.js";
import { ToolRegistry } from "../../src/protocol/types.js";
import { Router } from "../../src/router.js";
import {
  UpstreamClient,
  type NegotiatedRequest,
  type OpenedStream,
  type OpenedResponsesStream,
  type UpstreamBodyLike,
  type UpstreamClientOptions,
  type UpstreamRequestOptions,
  type UpstreamResponseLike,
} from "../../src/upstream.js";

const DONE = "data: [DONE]\n\n";
const cleanupFunctions: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFunctions.length > 0) {
    const cleanup = cleanupFunctions.pop()!;
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  aborted: boolean;
}

interface RequestContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  body: string;
  index: number;
}

type ServerHandler = (context: RequestContext) => void | Promise<void>;

interface TestServer {
  url: string;
  port: number;
  requests: CapturedRequest[];
  readonly activeConnections: number;
  close(): Promise<void>;
}

async function createServer(handler: ServerHandler): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const record: CapturedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        aborted: false,
      };
      const index = requests.length;
      requests.push(record);
      res.on("close", () => {
        if (!res.writableEnded) record.aborted = true;
      });
      Promise.resolve(handler({ req, res, body: record.body, index })).catch(() => {
        try {
          res.destroy();
        } catch {
          // Ignore.
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  let activeConnections = 0;
  server.on("connection", (socket) => {
    activeConnections += 1;
    socket.on("close", () => {
      activeConnections -= 1;
    });
  });
  let closed = false;
  const testServer: TestServer = {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    get activeConnections() {
      return activeConnections;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  cleanupFunctions.push(() => testServer.close());
  return testServer;
}

function createClient(config: AppConfig, options: UpstreamClientOptions = {}): UpstreamClient {
  const client = new UpstreamClient(config, options);
  cleanupFunctions.push(() => client.close());
  return client;
}

function makeChannel(
  id: string,
  baseUrl: string,
  overrides: Partial<ChannelConfig> = {},
): ChannelConfig {
  return {
    id,
    apiFormat: "chat",
    baseUrl,
    apiKey: "sk-test-secret",
    upstreamModel: "upstream-model",
    priority: 0,
    weight: 1,
    enabled: true,
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    connectTimeoutSec: 5,
    firstByteTimeoutSec: 5,
    idleTimeoutSec: 5,
    includeUsage: true,
    maxTokensField: "max_tokens",
    reasoningField: "reasoning_content",
    extraHeaders: {},
    extraBody: {},
    ...overrides,
  };
}

function makeConfig(...channels: ChannelConfig[]): AppConfig {
  return {
    server: {
      host: "127.0.0.1",
      port: 18080,
      apiKeys: [{ name: "local", key: "gateway-test-key" }],
      logLevel: "INFO",
    },
    models: [{ name: "test-model", channels }],
  };
}

function makePlan(
  options: {
    model?: string;
    payload?: Record<string, unknown>;
    maxOutputTokens?: number | null;
    stream?: boolean;
  } = {},
) {
  return {
    model: options.model ?? "test-model",
    stream: options.stream ?? true,
    chatPayload: options.payload ?? { messages: [{ role: "user", content: "hello" }] },
    tools: new ToolRegistry(),
    maxOutputTokens: options.maxOutputTokens ?? null,
    responseId: "resp_test",
  };
}

function chatDelta(
  delta: Record<string, unknown> = {},
  finishReason: string | null = null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "upstream-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  };
}

function sseEvent(payload: unknown, options: { event?: string; sep?: string } = {}): string {
  const sep = options.sep ?? "\n";
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  const lines: string[] = [];
  if (options.event !== undefined) lines.push(`event: ${options.event}${sep}`);
  for (const line of data.split("\n")) lines.push(`data: ${line}${sep}`);
  lines.push(sep);
  return lines.join("");
}

function writeSse(res: http.ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  res.flushHeaders();
}

function sendSse(res: http.ServerResponse, body: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(body);
}

function sendStatus(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

/** Write headers and part of a body without ending it, keeping the stream open. */
function stallWithStatus(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.write(body);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Delay for `ms`, or resolve early (false) when the client closes the connection. */
function pause(context: RequestContext, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const { req, res } = context;
    if (res.destroyed) {
      resolve(false);
      return;
    }
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      req.removeListener("aborted", onClose);
      req.socket.removeListener("close", onClose);
      res.removeListener("close", onClose);
      resolve(value);
    };
    const onClose = (): void => finish(false);
    req.once("aborted", onClose);
    req.socket.once("close", onClose);
    res.once("close", onClose);
    timer = setTimeout(() => finish(true), ms);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await delay(5);
  }
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject");
}

async function readAll(opened: OpenedStream): Promise<ChatChunk[]> {
  const chunks: ChatChunk[] = [];
  try {
    for await (const chunk of opened.chunks) chunks.push(chunk);
  } finally {
    await opened.close();
  }
  return chunks;
}

class FakeBody implements UpstreamBodyLike {
  destroyed = false;
  private readonly chunks: Array<string | Uint8Array>;

  constructor(chunks: Array<string | Uint8Array>) {
    this.chunks = chunks;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    for (const chunk of this.chunks) {
      if (this.destroyed) return;
      yield typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    }
  }

  destroy(): void {
    this.destroyed = true;
  }
}

function fakeResponse(
  body: UpstreamBodyLike,
  statusCode = 200,
): UpstreamResponseLike {
  return { statusCode, headers: {}, body };
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function pathStartsWith(req: http.IncomingMessage, prefix: string): boolean {
  return (req.url ?? "").startsWith(`/${prefix}/`);
}

// ---------------------------------------------------------------------------
// Request construction
// ---------------------------------------------------------------------------

describe("UpstreamClient request construction", () => {
  it("uses controlled fields, extra headers/body and never mutates the plan", async () => {
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
    });
    const payload: Record<string, unknown> = {
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.25,
      top_p: 0.9,
      tools: [
        {
          type: "function",
          function: { name: "lookup", parameters: { type: "object" } },
        },
      ],
      tool_choice: "auto",
      parallel_tool_calls: true,
      response_format: { type: "json_object" },
    };
    const plan = makePlan({ payload, maxOutputTokens: 256 });
    const originalPayload = structuredClone(payload);
    const primary = makeChannel("primary", `${server.url}/primary/`, {
      apiKey: "sk-upstream-secret",
      upstreamModel: "up-model",
      includeUsage: true,
      maxTokensField: "max_completion_tokens",
      extraHeaders: {
        "X-Vendor-Hint": "trace-42",
        "X-Api-Version": "2024-01",
        Accept: "application/xml",
        "Content-Type": "text/plain",
        Authorization: "Bearer wrong",
      },
      extraBody: { vendor_knob: { mode: "fast" }, seed: 7 },
    });

    const client = createClient(makeConfig(primary));
    const opened = await client.open(plan);
    const chunks = await readAll(opened);
    expect(opened.channel.id).toBe("primary");
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["ok"]);

    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request.method).toBe("POST");
    expect(request.url).toBe("/primary/chat/completions");
    expect(request.headers.authorization).toBe("Bearer sk-upstream-secret");
    expect(request.headers["x-vendor-hint"]).toBe("trace-42");
    expect(request.headers["x-api-version"]).toBe("2024-01");
    expect(request.headers.accept).toBe("text/event-stream");
    expect(request.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body.model).toBe("up-model");
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.max_completion_tokens).toBe(256);
    expect("max_tokens" in body).toBe(false);
    for (const [key, value] of Object.entries(payload)) {
      expect(body[key]).toEqual(value);
    }
    expect(body.vendor_knob).toEqual({ mode: "fast" });
    expect(body.seed).toBe(7);
    const expectedKeys = [
      ...Object.keys(payload),
      "vendor_knob",
      "seed",
      "model",
      "stream",
      "stream_options",
      "max_completion_tokens",
    ].sort();
    expect(Object.keys(body).sort()).toEqual(expectedKeys);
    for (const forbidden of [
      "previous_response_id",
      "store",
      "reasoning",
      "include",
      "conversation",
      "prompt_cache_key",
      "background",
    ]) {
      expect(forbidden in body).toBe(false);
    }

    // The plan is never modified by request construction or streaming.
    expect(plan.chatPayload).toEqual(originalPayload);
    expect(plan.maxOutputTokens).toBe(256);
    expect(plan.model).toBe("test-model");
    expect(plan.responseId).toBe("resp_test");
  });

  it("omits optional controlled fields and auth when not configured", async () => {
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
    });
    const primary = makeChannel("primary", `${server.url}/primary`, {
      apiKey: "",
      upstreamModel: null,
      includeUsage: false,
      maxTokensField: "max_tokens",
      extraHeaders: { "X-Custom": "1" },
    });
    const client = createClient(makeConfig(primary));
    const opened = await client.open(makePlan());
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["ok"]);

    const request = server.requests[0];
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers["x-custom"]).toBe("1");
    expect(JSON.parse(request.body)).toEqual({
      messages: [{ role: "user", content: "hello" }],
      model: "test-model",
      stream: true,
    });
  });

  for (const [prefix, expected] of [
    ["Token ", "Token raw-key"],
    ["", "raw-key"],
  ] as const) {
    it(`uses a custom auth header and prefix (${JSON.stringify(prefix)})`, async () => {
      const server = await createServer(({ res }) => {
        sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
      });
      const primary = makeChannel("primary", `${server.url}/primary`, {
        apiKey: "raw-key",
        authHeader: "X-API-Key",
        authPrefix: prefix,
      });
      const client = createClient(makeConfig(primary));
      const chunks = await readAll(await client.open(makePlan()));
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["ok"]);

      const request = server.requests[0];
      expect(request.headers["x-api-key"]).toBe(expected);
      expect(request.headers.authorization).toBeUndefined();
    });
  }

  it("fails immediately with upstream_request_invalid when the body cannot be serialized", async () => {
    const primary = makeChannel("primary", "https://primary.test/v1", {
      extraBody: { huge: BigInt(1) },
    });
    let calls = 0;
    const client = createClient(makeConfig(primary), {
      request: async () => {
        calls += 1;
        return fakeResponse(new FakeBody([]));
      },
    });

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(500);
    expect(typed.code).toBe("upstream_request_invalid");
    expect(typed.errorType).toBe("server_error");
    expect(typed.channelId).toBe("primary");
    expect(typed.retryable).toBe(false);
    expect(calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Chat SSE parsing
// ---------------------------------------------------------------------------

describe("UpstreamClient Chat SSE parsing", () => {
  it("parses fragmented CRLF, comments, multi-line data, usage tail and stops at [DONE]", async () => {
    const crlf = "\r\n";
    const rawBody = [
      `: keepalive${crlf}${crlf}`,
      `data: ${JSON.stringify(chatDelta({ role: "assistant" }))}${crlf}${crlf}`,
      `event: message${crlf}`,
      `data: {"choices": [{"index": 0, "delta":${crlf}`,
      `data: {"content": "你好"},"finish_reason": null}]}${crlf}${crlf}`,
      `id: 7${crlf}`,
      `data: {"choices":[{"index":0,"delta":{"content":"!"},"finish_reason":null}]}${crlf}${crlf}`,
      `data: {"id":"x","choices":[]}${crlf}${crlf}`,
      `data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}${crlf}${crlf}`,
      `data: {"id":"x","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}${crlf}${crlf}`,
      `data: [DONE]${crlf}${crlf}`,
      `data: {"choices":[{"index":0,"delta":{"content":"after-done"}}]}${crlf}${crlf}`,
    ].join("");
    // Feed one byte at a time: splits UTF-8 sequences, CRLF pairs and JSON lines.
    const bytes = Buffer.from(rawBody, "utf8");
    const byteChunks = Array.from(bytes, (byte) => Uint8Array.of(byte));
    const fakeBody = new FakeBody(byteChunks);
    let calls = 0;
    const primary = makeChannel("primary", "https://primary.test/v1");
    const client = createClient(makeConfig(primary), {
      request: async () => {
        calls += 1;
        return fakeResponse(fakeBody);
      },
    });

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("primary");
    const chunks = await readAll(opened);

    expect(chunks).toHaveLength(4);
    expect(chunks[0].contentDelta).toBe("你好");
    expect(chunks[0].reasoningDelta).toBe("");
    expect(chunks[0].finishReason).toBeNull();
    expect(chunks[1].contentDelta).toBe("!");
    expect(chunks[2].contentDelta).toBe("");
    expect(chunks[2].finishReason).toBe("stop");
    expect(chunks[2].toolCallDeltas).toEqual([]);
    expect(chunks[3].contentDelta).toBe("");
    expect(chunks[3].finishReason).toBeNull();
    expect(chunks[3].usage).toEqual({
      prompt_tokens: 3,
      completion_tokens: 4,
      total_tokens: 7,
    });
    expect(chunks.every((chunk) => !chunk.contentDelta.includes("after-done"))).toBe(true);
    expect(calls).toBe(1);
    expect(fakeBody.destroyed).toBe(true);
  });

  it("emits tool call id/name only the first non-empty time and accumulates arguments", async () => {
    const events = [
      sseEvent(
        chatDelta({
          tool_calls: [
            {
              index: 0,
              id: "call_0",
              type: "function",
              function: { name: "get_weather", arguments: "" },
            },
          ],
        }),
      ),
      // Metadata repeated with no argument delta: nothing new to emit.
      sseEvent(
        chatDelta({
          tool_calls: [
            {
              index: 0,
              id: "call_0",
              type: "function",
              function: { name: "get_weather", arguments: "" },
            },
          ],
        }),
      ),
      sseEvent(
        chatDelta({
          tool_calls: [
            {
              index: 0,
              id: "call_other",
              function: { name: "other_name", arguments: '{"city":' },
            },
          ],
        }),
      ),
      sseEvent(
        chatDelta({
          tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }],
        }),
      ),
      sseEvent(
        chatDelta({
          tool_calls: [
            {
              index: 1,
              id: "call_1",
              function: { name: "lookup", arguments: "{}" },
            },
          ],
        }),
      ),
      sseEvent(chatDelta({}, "tool_calls")),
      DONE,
    ];
    const server = await createServer(({ res }) => {
      sendSse(res, events.join(""));
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );

    const opened = await client.open(makePlan());
    const chunks = await readAll(opened);

    const expectedDeltas: ToolCallDelta[][] = [
      [{ index: 0, id: "call_0", name: "get_weather", argumentsDelta: "" }],
      [{ index: 0, id: null, name: null, argumentsDelta: '{"city":' }],
      [{ index: 0, id: null, name: null, argumentsDelta: '"Paris"}' }],
      [{ index: 1, id: "call_1", name: "lookup", argumentsDelta: "{}" }],
      [],
    ];
    expect(chunks.map((chunk) => chunk.toolCallDeltas)).toEqual(expectedDeltas);
    expect(chunks[chunks.length - 1].finishReason).toBe("tool_calls");
  });

  it("serializes object/list tool arguments compactly", async () => {
    const events = [
      sseEvent(
        chatDelta({
          tool_calls: [
            {
              index: 0,
              id: "call_obj",
              function: { name: "lookup", arguments: { city: "北京", days: [1, 2] } },
            },
          ],
        }),
      ),
      DONE,
    ];
    const server = await createServer(({ res }) => {
      sendSse(res, events.join(""));
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const chunks = await readAll(await client.open(makePlan()));
    expect(chunks[0].toolCallDeltas).toEqual([
      {
        index: 0,
        id: "call_obj",
        name: "lookup",
        argumentsDelta: '{"city":"北京","days":[1,2]}',
      },
    ]);
  });

  for (const [label, ending] of [
    ["[DONE]", DONE],
    ["EOF", ""],
  ] as const) {
    it(`treats role-only, empty-choices and keepalive chunks as invisible (${label})`, async () => {
      const roleOnlyStream =
        ": ping\n\n" +
        sseEvent(chatDelta({ role: "assistant" })) +
        sseEvent({ id: "x", choices: [] }) +
        ending;
      const server = await createServer(({ req, res }) => {
        if (pathStartsWith(req, "primary")) {
          sendSse(res, roleOnlyStream);
        } else {
          sendSse(res, sseEvent(chatDelta({ content: "from backup" })) + DONE);
        }
      });
      const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
      const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
      const client = createClient(makeConfig(primary, backup));

      const opened = await client.open(makePlan());
      expect(opened.channel.id).toBe("backup");
      const chunks = await readAll(opened);
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["from backup"]);
      expect(server.requests.map((request) => request.url)).toEqual([
        "/primary/chat/completions",
        "/backup/chat/completions",
      ]);
    });
  }

  it("maps a stream that ends without any visible chunk to upstream_unavailable", async () => {
    const roleOnlyStream =
      sseEvent(chatDelta({ role: "assistant" })) + sseEvent({ choices: [] });
    const server = await createServer(({ res }) => {
      sendSse(res, roleOnlyStream);
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(502);
    expect(typed.code).toBe("upstream_unavailable");
    expect(typed.errorType).toBe("server_error");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("primary");
    expect(typed.message).toContain("stream ended early");
  });

  it("treats finish_reason-only and usage-only tail chunks as visible", async () => {
    const events = [
      sseEvent(chatDelta({}, "stop")),
      sseEvent({
        id: "x",
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }),
      DONE,
    ];
    const server = await createServer(({ res }) => {
      sendSse(res, events.join(""));
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("primary");
    const chunks = await readAll(opened);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].finishReason).toBe("stop");
    expect(chunks[0].contentDelta).toBe("");
    expect(chunks[1].usage).toEqual({
      prompt_tokens: 1,
      completion_tokens: 2,
      total_tokens: 3,
    });
    expect(chunks[1].finishReason).toBeNull();
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
    ]);
  });

  for (const [field, other] of [
    ["reasoning_content", "reasoning"],
    ["reasoning", "reasoning_content"],
    ["custom_reason", "reasoning_content"],
  ] as const) {
    it(`honors configurable reasoningField ${field}`, async () => {
      const events = [
        sseEvent(chatDelta({ [other]: "ignored" })),
        sseEvent(chatDelta({ [field]: "think" })),
        sseEvent(chatDelta({ [field]: "-more", content: "answer" })),
        DONE,
      ];
      const server = await createServer(({ res }) => {
        sendSse(res, events.join(""));
      });
      const channel = makeChannel("primary", `${server.url}/primary`, {
        reasoningField: field,
      });
      const client = createClient(makeConfig(channel));
      const chunks = await readAll(await client.open(makePlan()));

      expect(chunks.map((chunk) => chunk.reasoningDelta)).toEqual(["think", "-more"]);
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["", "answer"]);
    });
  }

  it("ignores reasoning entirely when reasoningField is null", async () => {
    const events = [
      sseEvent(chatDelta({ reasoning_content: "secret thought" })),
      sseEvent({ choices: [{ index: 0, delta: {}, finish_reason: null }], reasoning_content: "top" }),
      sseEvent(chatDelta({ content: "final" })),
      DONE,
    ];
    const server = await createServer(({ res }) => {
      sendSse(res, events.join(""));
    });
    const channel = makeChannel("primary", `${server.url}/primary`, {
      reasoningField: null,
    });
    const client = createClient(makeConfig(channel));
    const chunks = await readAll(await client.open(makePlan()));

    expect(chunks).toHaveLength(1);
    expect(chunks[0].contentDelta).toBe("final");
    expect(chunks[0].reasoningDelta).toBe("");
  });

  it("falls back to top-level reasoning only when no delta reasoning was seen", async () => {
    const events = [
      sseEvent({
        id: "x",
        choices: [{ index: 0, delta: {}, finish_reason: null }],
        reasoning_content: "top",
      }),
      sseEvent({
        id: "x",
        choices: [{ index: 0, delta: { reasoning_content: "delta" }, finish_reason: null }],
        reasoning_content: "ignored-top",
      }),
      DONE,
    ];
    const server = await createServer(({ res }) => {
      sendSse(res, events.join(""));
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const chunks = await readAll(await client.open(makePlan()));
    expect(chunks.map((chunk) => chunk.reasoningDelta)).toEqual(["top", "delta"]);
  });

  it("flushes a final SSE event without a trailing blank line at EOF", async () => {
    const body =
      'data: {"choices":[{"index":0,"delta":{"content":"tail"}}]}';
    const server = await createServer(({ res }) => {
      sendSse(res, body);
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const chunks = await readAll(await client.open(makePlan()));
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["tail"]);
  });

  it("skips role-only chunks before the first visible chunk on the same channel", async () => {
    const server = await createServer(async ({ res }) => {
      writeSse(res);
      res.write(sseEvent(chatDelta({ role: "assistant" })));
      await delay(20);
      res.write(sseEvent(chatDelta({ content: "first visible" })));
      res.end(DONE);
    });
    const primary = makeChannel("primary", `${server.url}/primary`);
    const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
    const client = createClient(makeConfig(primary, backup));

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("primary");
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["first visible"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Failover boundaries
// ---------------------------------------------------------------------------

describe("UpstreamClient failover", () => {
  for (const status of [408, 429, 500, 503]) {
    it(`fails over on retryable HTTP ${status} and closes the primary stream`, async () => {
      const server = await createServer(({ req, res }) => {
        if (pathStartsWith(req, "primary")) {
          // Keep the body open: the client must release it without reading it.
          stallWithStatus(res, status, '{"error":{"message":"primary failed"}}');
        } else {
          sendSse(res, sseEvent(chatDelta({ content: "from backup" })) + DONE);
        }
      });
      const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
      const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
      const client = createClient(makeConfig(primary, backup));

      const opened = await client.open(makePlan());
      expect(opened.channel.id).toBe("backup");
      const chunks = await readAll(opened);
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["from backup"]);
      expect(server.requests.map((request) => request.url)).toEqual([
        "/primary/chat/completions",
        "/backup/chat/completions",
      ]);
      await waitFor(() => server.requests[0].aborted);
    });
  }

  for (const [status, expectedStatus, expectedCode, expectedType] of [
    [400, 400, "upstream_bad_request", "invalid_request_error"],
    [401, 502, "upstream_auth_error", "server_error"],
    [403, 502, "upstream_auth_error", "server_error"],
    [404, 404, "upstream_model_not_found", "invalid_request_error"],
    [405, 400, "upstream_rejected", "invalid_request_error"],
    [422, 400, "upstream_rejected", "invalid_request_error"],
  ] as const) {
    it(`fails immediately without failover on non-retryable HTTP ${status}`, async () => {
      const server = await createServer(({ req, res }) => {
        if (pathStartsWith(req, "primary")) {
          stallWithStatus(
            res,
            status,
            '{"error":{"message":"SECRET-UPSTREAM-BODY sk-test-secret"}}',
          );
        } else {
          sendSse(res, sseEvent(chatDelta({ content: "must not be used" })) + DONE);
        }
      });
      const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
      const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
      const client = createClient(makeConfig(primary, backup));

      const error = await captureError(client.open(makePlan()));
      expect(error).toBeInstanceOf(UpstreamError);
      const typed = error as UpstreamError;
      expect(typed.statusCode).toBe(expectedStatus);
      expect(typed.code).toBe(expectedCode);
      expect(typed.errorType).toBe(expectedType);
      expect(typed.channelId).toBe("primary");
      expect(typed.upstreamStatus).toBe(status);
      expect(typed.retryable).toBe(false);
      expect(typed.param).toBeNull();
      expect(typed.message).not.toContain("sk-test-secret");
      expect(typed.message).not.toContain("SECRET-UPSTREAM-BODY");
      expect(typed.message).toContain("primary");
      // The backup channel must never be called for a non-retryable 4xx.
      expect(server.requests.map((request) => request.url)).toEqual([
        "/primary/chat/completions",
      ]);
      await waitFor(() => server.requests[0].aborted);
    });
  }

  it("maps exhaustion of all 429 channels to rate_limit_exceeded", async () => {
    const server = await createServer(({ res }) => {
      stallWithStatus(res, 429, '{"error":{"message":"slow down"}}');
    });
    const a = makeChannel("a", `${server.url}/a`, { priority: 0 });
    const b = makeChannel("b", `${server.url}/b`, { priority: 1 });
    const client = createClient(makeConfig(a, b));

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(429);
    expect(typed.code).toBe("rate_limit_exceeded");
    expect(typed.errorType).toBe("server_error");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("a");
    expect(typed.message).toContain("b");
    expect(typed.message).toContain("HTTP 429");
    expect(typed.message).not.toContain("sk-test-secret");
    expect(server.requests.map((request) => request.url)).toEqual([
      "/a/chat/completions",
      "/b/chat/completions",
    ]);
    await waitFor(() => server.requests.every((request) => request.aborted));
  });

  for (const status of [408, 500, 503]) {
    it(`maps exhausted HTTP ${status} channels to upstream_unavailable`, async () => {
      const server = await createServer(({ res }) => {
        stallWithStatus(res, status, '{"error":{"message":"down"}}');
      });
      const a = makeChannel("a", `${server.url}/a`, { priority: 0 });
      const b = makeChannel("b", `${server.url}/b`, { priority: 1 });
      const client = createClient(makeConfig(a, b));

      const error = await captureError(client.open(makePlan()));
      expect(error).toBeInstanceOf(UpstreamError);
      const typed = error as UpstreamError;
      expect(typed.statusCode).toBe(502);
      expect(typed.code).toBe("upstream_unavailable");
      expect(typed.errorType).toBe("server_error");
      expect(typed.retryable).toBe(false);
      expect(typed.message).toContain(`HTTP ${status}`);
      expect(server.requests.map((request) => request.url)).toEqual([
        "/a/chat/completions",
        "/b/chat/completions",
      ]);
      await waitFor(() => server.requests.every((request) => request.aborted));
    });
  }

  it("maps mixed 429 and 503 exhaustion to upstream_unavailable", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "a")) {
        stallWithStatus(res, 429, '{"error":{"message":"failed"}}');
      } else {
        stallWithStatus(res, 503, '{"error":{"message":"failed"}}');
      }
    });
    const a = makeChannel("a", `${server.url}/a`, { priority: 0 });
    const b = makeChannel("b", `${server.url}/b`, { priority: 1 });
    const client = createClient(makeConfig(a, b));

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(502);
    expect(typed.code).toBe("upstream_unavailable");
    expect(typed.message).toContain("HTTP 429");
    expect(typed.message).toContain("HTTP 503");
    expect(server.requests.map((request) => request.url)).toEqual([
      "/a/chat/completions",
      "/b/chat/completions",
    ]);
  });

  it("maps exhausted first-byte timeouts to upstream_timeout and releases both streams", async () => {
    const server = await createServer(({ res }) => {
      // Only a keepalive comment; never a visible chunk.
      writeSse(res);
      res.write(": keepalive\n\n");
    });
    const a = makeChannel("a", `${server.url}/a`, {
      priority: 0,
      firstByteTimeoutSec: 0.1,
      connectTimeoutSec: 0.05,
      idleTimeoutSec: 0.1,
    });
    const b = makeChannel("b", `${server.url}/b`, {
      priority: 1,
      firstByteTimeoutSec: 0.1,
      connectTimeoutSec: 0.05,
      idleTimeoutSec: 0.1,
    });
    const client = createClient(makeConfig(a, b));

    const started = Date.now();
    const error = await captureError(client.open(makePlan()));
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(504);
    expect(typed.code).toBe("upstream_timeout");
    expect(typed.errorType).toBe("server_error");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("a");
    expect(typed.message).toContain("b");
    expect(typed.message).toContain("timed out");
    expect(typed.message).not.toContain("sk-test-secret");
    expect(elapsed).toBeLessThan(1500);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/a/chat/completions",
      "/b/chat/completions",
    ]);
    await waitFor(() => server.requests.every((request) => request.aborted));
  });

  it("maps mixed timeout and 429 exhaustion to upstream_unavailable", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "a")) {
        writeSse(res);
        res.write(": keepalive\n\n");
      } else {
        stallWithStatus(res, 429, '{"error":{"message":"slow down"}}');
      }
    });
    const a = makeChannel("a", `${server.url}/a`, {
      priority: 0,
      firstByteTimeoutSec: 0.1,
      connectTimeoutSec: 0.05,
    });
    const b = makeChannel("b", `${server.url}/b`, { priority: 1 });
    const client = createClient(makeConfig(a, b));

    const started = Date.now();
    const error = await captureError(client.open(makePlan()));
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(502);
    expect(typed.code).toBe("upstream_unavailable");
    expect(typed.message).toContain("timeout");
    expect(typed.message).toContain("HTTP 429");
    expect(elapsed).toBeLessThan(1500);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/a/chat/completions",
      "/b/chat/completions",
    ]);
    await waitFor(() => server.requests.every((request) => request.aborted));
  });

  it("fails over on connection refusal", async () => {
    const deadPort = await freePort();
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "backup ok" })) + DONE);
    });
    const primary = makeChannel("primary", `http://127.0.0.1:${deadPort}/primary`, {
      priority: 0,
    });
    const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
    const client = createClient(makeConfig(primary, backup));

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("backup");
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["backup ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/backup/chat/completions",
    ]);
  });

  it("classifies undici connect timeout errors as timeouts", async () => {
    const connectTimeout = Object.assign(new Error("connect timed out"), {
      name: "ConnectTimeoutError",
      code: "UND_ERR_CONNECT_TIMEOUT",
    });
    let calls = 0;
    const client = createClient(
      makeConfig(
        makeChannel("a", "https://a.test/v1", { priority: 0 }),
        makeChannel("b", "https://b.test/v1", { priority: 1 }),
      ),
      {
        request: async () => {
          calls += 1;
          throw connectTimeout;
        },
      },
    );

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(504);
    expect(typed.code).toBe("upstream_timeout");
    expect(typed.message).toContain("a");
    expect(typed.message).toContain("b");
    expect(typed.message).toContain("timeout");
    expect(calls).toBe(2);
  });

  it("maps exhausted connection errors to upstream_unavailable without leaking secrets", async () => {
    let calls = 0;
    const client = createClient(
      makeConfig(
        makeChannel("a", "https://a.test/v1", { priority: 0 }),
        makeChannel("b", "https://b.test/v1", { priority: 1 }),
      ),
      {
        request: async () => {
          calls += 1;
          throw new Error("connection refused for key sk-test-secret");
        },
      },
    );

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(502);
    expect(typed.code).toBe("upstream_unavailable");
    expect(typed.retryable).toBe(false);
    expect(typed.message).not.toContain("sk-test-secret");
    expect(typed.message).toContain("a");
    expect(typed.message).toContain("b");
    expect(calls).toBe(2);
  });

  it("fails over on first-byte timeout after a role-only chunk and closes the primary", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "primary")) {
        writeSse(res);
        res.write(sseEvent(chatDelta({ role: "assistant" })));
      } else {
        sendSse(res, sseEvent(chatDelta({ content: "backup ok" })) + DONE);
      }
    });
    const primary = makeChannel("primary", `${server.url}/primary`, {
      priority: 0,
      firstByteTimeoutSec: 0.1,
      connectTimeoutSec: 0.1,
    });
    const backup = makeChannel("backup", `${server.url}/backup`, {
      priority: 1,
      firstByteTimeoutSec: 2,
    });
    const client = createClient(makeConfig(primary, backup));

    const started = Date.now();
    const opened = await client.open(makePlan());
    const elapsed = Date.now() - started;
    expect(opened.channel.id).toBe("backup");
    expect(elapsed).toBeLessThan(1500);
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["backup ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
      "/backup/chat/completions",
    ]);
    await waitFor(() => server.requests[0].aborted);
  });

  it("covers waiting for response headers with the first-byte timeout", async () => {
    const server = await createServer(async (context) => {
      if (pathStartsWith(context.req, "primary")) {
        const open = await pause(context, 2000);
        if (open && !context.res.destroyed) {
          sendSse(context.res, sseEvent(chatDelta({ content: "too late" })) + DONE);
        }
      } else {
        sendSse(context.res, sseEvent(chatDelta({ content: "backup ok" })) + DONE);
      }
    });
    const primary = makeChannel("primary", `${server.url}/primary`, {
      priority: 0,
      firstByteTimeoutSec: 0.1,
      connectTimeoutSec: 0.1,
    });
    const backup = makeChannel("backup", `${server.url}/backup`, {
      priority: 1,
      firstByteTimeoutSec: 2,
    });
    const client = createClient(makeConfig(primary, backup));

    const started = Date.now();
    const opened = await client.open(makePlan());
    const elapsed = Date.now() - started;
    expect(opened.channel.id).toBe("backup");
    expect(elapsed).toBeLessThan(1500);
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["backup ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
      "/backup/chat/completions",
    ]);
    await waitFor(() => server.requests[0].aborted);
  });

  it("raises upstream_timeout on idle timeout mid-stream and never fails over", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "primary")) {
        writeSse(res);
        res.write(sseEvent(chatDelta({ content: "first" })));
      } else {
        sendSse(res, sseEvent(chatDelta({ content: "must not be used" })) + DONE);
      }
    });
    const primary = makeChannel("primary", `${server.url}/primary`, {
      priority: 0,
      firstByteTimeoutSec: 2,
      idleTimeoutSec: 0.1,
    });
    const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
    const client = createClient(makeConfig(primary, backup));

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("primary");
    const iterator = opened.chunks[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value?.contentDelta).toBe("first");

    const started = Date.now();
    const error = await captureError(iterator.next());
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(504);
    expect(typed.code).toBe("upstream_timeout");
    expect(typed.errorType).toBe("server_error");
    expect(typed.channelId).toBe("primary");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("primary");
    expect(elapsed).toBeGreaterThanOrEqual(0.05 * 1000);
    expect(elapsed).toBeLessThan(1500);
    // Once OpenedStream was returned, errors are surfaced by chunks, not failover.
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
    ]);
    await waitFor(() => server.requests[0].aborted);
    await opened.close();
  });

  it("does not reset the idle timeout on keepalive/role-only traffic", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "primary")) {
        writeSse(res);
        res.write(sseEvent(chatDelta({ content: "first" })));
        const interval = setInterval(() => {
          if (!res.destroyed) {
            res.write(": keepalive\n\n");
            res.write(sseEvent(chatDelta({ role: "assistant" })));
          }
        }, 20);
        res.once("close", () => clearInterval(interval));
      } else {
        sendSse(res, sseEvent(chatDelta({ content: "must not be used" })) + DONE);
      }
    });
    const primary = makeChannel("primary", `${server.url}/primary`, {
      priority: 0,
      firstByteTimeoutSec: 2,
      idleTimeoutSec: 0.1,
    });
    const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
    const client = createClient(makeConfig(primary, backup));

    const opened = await client.open(makePlan());
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.contentDelta).toBe("first");

    const started = Date.now();
    const error = await captureError(iterator.next());
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(504);
    expect(typed.code).toBe("upstream_timeout");
    expect(elapsed).toBeLessThan(700);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
    ]);
    await waitFor(() => server.requests[0].aborted);
    await opened.close();
  });

  for (const [badEvent, expectedFragment] of [
    [sseEvent({ error: { message: "boom sk-test-secret" } }), "boom ***"],
    [sseEvent("rate limited", { event: "error" }), "rate limited"],
    [sseEvent({ message: "bad gateway" }, { event: "error" }), "bad gateway"],
  ] as const) {
    it(`raises stream errors after open from chunks without failover (${expectedFragment})`, async () => {
      const server = await createServer(({ req, res }) => {
        if (pathStartsWith(req, "primary")) {
          sendSse(
            res,
            sseEvent(chatDelta({ content: "hi" })) + badEvent + DONE,
          );
        } else {
          sendSse(res, sseEvent(chatDelta({ content: "must not be used" })) + DONE);
        }
      });
      const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
      const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
      const client = createClient(makeConfig(primary, backup));

      const opened = await client.open(makePlan());
      expect(opened.channel.id).toBe("primary");
      const iterator = opened.chunks[Symbol.asyncIterator]();
      expect((await iterator.next()).value?.contentDelta).toBe("hi");
      const error = await captureError(iterator.next());
      expect(error).toBeInstanceOf(UpstreamError);
      const typed = error as UpstreamError;
      expect(typed.statusCode).toBe(502);
      expect(typed.code).toBe("upstream_stream_error");
      expect(typed.errorType).toBe("server_error");
      expect(typed.channelId).toBe("primary");
      // Parser errors are marked retryable=False; failover is only possible before open returns.
      expect(typed.retryable).toBe(false);
      expect(typed.message).toContain(expectedFragment);
      expect(typed.message).not.toContain("sk-test-secret");
      expect(server.requests.map((request) => request.url)).toEqual([
        "/primary/chat/completions",
      ]);
      await opened.close();
    });
  }

  it("yields content before a later embedded error from the same raw chunk", async () => {
    // A single socket read can contain the visible chunk and a later error
    // object together. open() must return on the visible chunk and the error
    // must surface from the next chunk iteration, without failover.
    const rawChunk =
      sseEvent(chatDelta({ role: "assistant" })) +
      sseEvent(chatDelta({ content: "hi" })) +
      sseEvent({ error: { message: "boom upstream exploded" } }) +
      sseEvent(chatDelta({ content: "more" }));
    const calls: string[] = [];
    const client = createClient(
      makeConfig(
        makeChannel("primary", "https://primary.test/v1", { priority: 0 }),
        makeChannel("backup", "https://backup.test/v1", { priority: 1 }),
      ),
      {
        request: async (url) => {
          calls.push(url);
          if (url.includes("primary.test")) {
            return fakeResponse(new FakeBody([Buffer.from(rawChunk, "utf8")]));
          }
          return fakeResponse(
            new FakeBody([sseEvent(chatDelta({ content: "must not be used" })) + DONE]),
          );
        },
      },
    );

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("primary");
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.contentDelta).toBe("hi");
    const error = await captureError(iterator.next());
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(502);
    expect(typed.code).toBe("upstream_stream_error");
    expect(typed.errorType).toBe("server_error");
    expect(typed.channelId).toBe("primary");
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("boom upstream exploded");
    expect(calls).toHaveLength(1);
    await opened.close();
  });

  it("fails over when an embedded error appears before the first visible chunk", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "primary")) {
        writeSse(res);
        // Keep the response open so the client must release it on failover.
        res.write(sseEvent({ error: { message: "boom" } }));
      } else {
        sendSse(res, sseEvent(chatDelta({ content: "backup ok" })) + DONE);
      }
    });
    const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
    const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
    const client = createClient(makeConfig(primary, backup));

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("backup");
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["backup ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/primary/chat/completions",
      "/backup/chat/completions",
    ]);
    await waitFor(() => server.requests[0].aborted);
  });

  for (const nonSseBody of [
    '{"error": {"message": "upstream exploded"}}',
    '{"id":"chatcmpl-1","object":"chat.completion","choices":[{"message":{"role":"assistant","content":"hi"}}]}',
  ]) {
    it(`fails over on HTTP 200 non-SSE body (${nonSseBody.slice(0, 24)}...)`, async () => {
      const server = await createServer(({ req, res }) => {
        if (pathStartsWith(req, "primary")) {
          sendStatus(res, 200, nonSseBody);
        } else {
          sendSse(res, sseEvent(chatDelta({ content: "backup ok" })) + DONE);
        }
      });
      const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
      const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
      const client = createClient(makeConfig(primary, backup));

      const opened = await client.open(makePlan());
      expect(opened.channel.id).toBe("backup");
      const chunks = await readAll(opened);
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["backup ok"]);
      expect(server.requests.map((request) => request.url)).toEqual([
        "/primary/chat/completions",
        "/backup/chat/completions",
      ]);
    });
  }

  it("maps a single channel's HTTP 200 embedded error to upstream_unavailable", async () => {
    const server = await createServer(({ res }) => {
      sendStatus(
        res,
        200,
        '{"error": {"message": "upstream exploded sk-test-secret"}}',
      );
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );

    const error = await captureError(client.open(makePlan()));
    expect(error).toBeInstanceOf(UpstreamError);
    const typed = error as UpstreamError;
    expect(typed.statusCode).toBe(502);
    expect(typed.code).toBe("upstream_unavailable");
    expect(typed.message).toContain("primary");
    expect(typed.message).not.toContain("sk-test-secret");
    expect(server.requests).toHaveLength(1);
  });

  for (const badEvent of [
    "data: {not valid json}\n\n",
    "data: [1, 2]\n\n",
    'data: "plain string"\n\n',
  ]) {
    it(`fails over on malformed SSE before the first chunk (${badEvent.trim().slice(0, 20)})`, async () => {
      const server = await createServer(({ req, res }) => {
        if (pathStartsWith(req, "primary")) {
          writeSse(res);
          res.write(badEvent);
        } else {
          sendSse(res, sseEvent(chatDelta({ content: "backup ok" })) + DONE);
        }
      });
      const primary = makeChannel("primary", `${server.url}/primary`, { priority: 0 });
      const backup = makeChannel("backup", `${server.url}/backup`, { priority: 1 });
      const client = createClient(makeConfig(primary, backup));

      const opened = await client.open(makePlan());
      expect(opened.channel.id).toBe("backup");
      const chunks = await readAll(opened);
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["backup ok"]);
      expect(server.requests.map((request) => request.url)).toEqual([
        "/primary/chat/completions",
        "/backup/chat/completions",
      ]);
      await waitFor(() => server.requests[0].aborted);
    });
  }

  it("tries router candidates in order, once each", async () => {
    const server = await createServer(({ req, res }) => {
      if (pathStartsWith(req, "a")) {
        sendStatus(res, 500, "down");
      } else if (pathStartsWith(req, "b")) {
        sendStatus(res, 503, "down");
      } else {
        sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
      }
    });
    const channels = [
      makeChannel("a", `${server.url}/a`, { priority: 0, weight: 1 }),
      makeChannel("b", `${server.url}/b`, { priority: 0, weight: 1 }),
      makeChannel("c", `${server.url}/c`, { priority: 1, weight: 1 }),
    ];
    const client = createClient(makeConfig(...channels));

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("c");
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/a/chat/completions",
      "/b/chat/completions",
      "/c/chat/completions",
    ]);
  });

  it("uses an injected router and its state", async () => {
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
    });
    const channels = [
      makeChannel("first", `${server.url}/first`, { priority: 0 }),
      makeChannel("second", `${server.url}/second`, { priority: 0 }),
    ];
    const config = makeConfig(...channels);
    const router = new Router(config);
    // Advance the shared router once; the next selection must start at "second".
    expect(router.candidates("test-model").map((item) => item.id)).toEqual([
      "first",
      "second",
    ]);

    const client = createClient(config, { router });
    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("second");
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/second/chat/completions",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Cleanup and idempotent close
// ---------------------------------------------------------------------------

describe("UpstreamClient config hot reload", () => {
  it("sends new requests through the new channels and credentials after updateConfig", async () => {
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
    });
    const oldConfig = makeConfig(
      makeChannel("old", `${server.url}/old`, { apiKey: "old-key" }),
    );
    const newConfig = makeConfig(
      makeChannel("new", `${server.url}/new`, { apiKey: "new-key" }),
    );
    const client = createClient(oldConfig);

    const first = await client.open(makePlan());
    expect(first.channel.id).toBe("old");
    await readAll(first);

    client.updateConfig(newConfig);

    const second = await client.open(makePlan());
    expect(second.channel.id).toBe("new");
    await readAll(second);

    expect(server.requests.map((request) => request.url)).toEqual([
      "/old/chat/completions",
      "/new/chat/completions",
    ]);
    expect(server.requests[0].headers.authorization).toBe("Bearer old-key");
    expect(server.requests[1].headers.authorization).toBe("Bearer new-key");
    await waitFor(() => server.activeConnections === 0);
  });

  it("keeps an already-opened stream running on its old channel after updateConfig", async () => {
    let releaseSecond: (() => void) | undefined;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const server = await createServer(async (context) => {
      if (pathStartsWith(context.req, "old")) {
        writeSse(context.res);
        context.res.write(sseEvent(chatDelta({ content: "old-1" })));
        await secondGate;
        if (!context.res.destroyed) {
          context.res.write(sseEvent(chatDelta({ content: "old-2" })));
          context.res.end(DONE);
        }
      } else {
        sendSse(context.res, sseEvent(chatDelta({ content: "new-ok" })) + DONE);
      }
    });
    const client = createClient(
      makeConfig(makeChannel("old", `${server.url}/old`, { apiKey: "old-key" })),
    );
    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("old");
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.contentDelta).toBe("old-1");

    client.updateConfig(
      makeConfig(makeChannel("new", `${server.url}/new`, { apiKey: "new-key" })),
    );

    // The old response is neither aborted nor replaced by the new candidate.
    expect(server.requests[0].aborted).toBe(false);
    expect(server.activeConnections).toBeGreaterThanOrEqual(1);
    releaseSecond!();
    expect((await iterator.next()).value?.contentDelta).toBe("old-2");
    expect((await iterator.next()).done).toBe(true);
    await opened.close();

    // Its per-stream Agent is destroyed once the old stream is finished.
    await waitFor(() => server.activeConnections === 0);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/old/chat/completions",
    ]);

    const nextOpened = await client.open(makePlan());
    expect(nextOpened.channel.id).toBe("new");
    const chunks = await readAll(nextOpened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["new-ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/old/chat/completions",
      "/new/chat/completions",
    ]);
  });

  it("lets an in-flight open finish on the old channel while later opens use the new config", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const server = await createServer(async (context) => {
      if (pathStartsWith(context.req, "old")) {
        writeSse(context.res);
        context.res.write(sseEvent(chatDelta({ role: "assistant" })));
        await firstGate;
        if (!context.res.destroyed) {
          context.res.write(sseEvent(chatDelta({ content: "old-answer" })));
          context.res.end(DONE);
        }
      } else {
        sendSse(context.res, sseEvent(chatDelta({ content: "new-ok" })) + DONE);
      }
    });
    const client = createClient(
      makeConfig(makeChannel("old", `${server.url}/old`)),
    );

    const opening = client.open(makePlan());
    await waitFor(() => server.requests.length === 1);
    client.updateConfig(makeConfig(makeChannel("new", `${server.url}/new`)));
    releaseFirst!();

    const opened = await opening;
    expect(opened.channel.id).toBe("old");
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["old-answer"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/old/chat/completions",
    ]);

    const nextOpened = await client.open(makePlan());
    expect(nextOpened.channel.id).toBe("new");
    const nextChunks = await readAll(nextOpened);
    expect(nextChunks.map((chunk) => chunk.contentDelta)).toEqual(["new-ok"]);
    expect(server.requests.map((request) => request.url)).toEqual([
      "/old/chat/completions",
      "/new/chat/completions",
    ]);
    await waitFor(() => server.activeConnections === 0);
  });

  it("releases Agents and sockets across repeated reloads", async () => {
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "ok" })) + DONE);
    });
    const client = createClient(
      makeConfig(makeChannel("gen-0", `${server.url}/gen-0`)),
    );

    for (let generation = 1; generation <= 8; generation += 1) {
      client.updateConfig(
        makeConfig(makeChannel(`gen-${generation}`, `${server.url}/gen-${generation}`)),
      );
      const opened = await client.open(makePlan());
      expect(opened.channel.id).toBe(`gen-${generation}`);
      const chunks = await readAll(opened);
      expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["ok"]);
    }

    // Reloading without any in-flight request must not create resources either.
    client.updateConfig(makeConfig(makeChannel("gen-final", `${server.url}/gen-final`)));
    expect(server.requests).toHaveLength(8);
    await waitFor(() => server.activeConnections === 0);
    const internals = client as unknown as { liveAgents: Set<unknown> };
    expect(internals.liveAgents.size).toBe(0);

    const opened = await client.open(makePlan());
    expect(opened.channel.id).toBe("gen-final");
    await readAll(opened);
    await waitFor(() => server.activeConnections === 0);
  });
});

describe("UpstreamClient cleanup", () => {
  it("closes the upstream connection when OpenedStream is closed before consumption", async () => {
    const server = await createServer(({ res }) => {
      writeSse(res);
      res.write(sseEvent(chatDelta({ content: "first" })));
      // Never end: the client must close this response.
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const opened = await client.open(makePlan());
    const record = server.requests[0];
    expect(record.aborted).toBe(false);

    await opened.close();
    await waitFor(() => record.aborted);
    await opened.close();
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(true);
  });

  it("stops iteration and closes the upstream connection when closed mid-stream", async () => {
    const server = await createServer(async (context) => {
      writeSse(context.res);
      context.res.write(sseEvent(chatDelta({ content: "first" })));
      const open = await pause(context, 5000);
      if (open && !context.res.destroyed) {
        context.res.write(sseEvent(chatDelta({ content: "second" })));
        context.res.end(DONE);
      }
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const opened = await client.open(makePlan());
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.contentDelta).toBe("first");
    const record = server.requests[0];
    expect(record.aborted).toBe(false);

    await opened.close();
    await waitFor(() => record.aborted);
    await opened.close();
    expect((await iterator.next()).done).toBe(true);
  });

  it("cleans up when the consumer breaks out of the chunks iteration", async () => {
    const server = await createServer(({ res }) => {
      writeSse(res);
      res.write(sseEvent(chatDelta({ content: "first" })));
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const opened = await client.open(makePlan());

    const seen: string[] = [];
    for await (const chunk of opened.chunks) {
      seen.push(chunk.contentDelta);
      break;
    }
    expect(seen).toEqual(["first"]);
    const record = server.requests[0];
    await waitFor(() => record.aborted);
    await opened.close();
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(true);
  });

  it("releases the stream at normal completion and client.close is idempotent", async () => {
    const server = await createServer(({ res }) => {
      sendSse(res, sseEvent(chatDelta({ content: "done" })) + DONE);
    });
    const fakeBody = new FakeBody([sseEvent(chatDelta({ content: "done" })) + DONE]);
    let calls = 0;
    const client = new UpstreamClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
      {
        request: async () => {
          calls += 1;
          return fakeResponse(fakeBody);
        },
      },
    );
    cleanupFunctions.push(() => client.close());

    const opened = await client.open(makePlan());
    const chunks = await readAll(opened);
    expect(chunks.map((chunk) => chunk.contentDelta)).toEqual(["done"]);
    expect(calls).toBe(1);
    expect(fakeBody.destroyed).toBe(true);
    await opened.close();

    await client.close();
    await client.close();
  });

  it("client.close releases an active opened stream and is idempotent", async () => {
    const server = await createServer(({ res }) => {
      writeSse(res);
      res.write(sseEvent(chatDelta({ content: "first" })));
    });
    const client = createClient(
      makeConfig(makeChannel("primary", `${server.url}/primary`)),
    );
    const opened = await client.open(makePlan());
    const record = server.requests[0];
    expect(record.aborted).toBe(false);

    await client.close();
    await waitFor(() => record.aborted);
    await client.close();
    await opened.close();
    const iterator = opened.chunks[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Upstream /models relay
// ---------------------------------------------------------------------------

function modelListBody(ids: string[]): FakeBody {
  return new FakeBody([
    JSON.stringify({
      object: "list",
      data: ids.map((id) => ({ id, object: "model", created: 1, owned_by: "test" })),
    }),
  ]);
}

describe("UpstreamClient listModels", () => {
  it("GETs each unique upstream /models with its own auth, merges and de-duplicates ids in config order", async () => {
    const a = makeChannel("a", "https://a.test/v1", { apiKey: "sk-a", extraHeaders: { "X-Test": "a" } });
    const b = makeChannel("b", "https://b.test/v1", { apiKey: "sk-b" });
    const duplicateA = makeChannel("a-copy", "https://a.test/v1", {
      apiKey: "sk-a",
      extraHeaders: { "X-Test": "a" },
    });
    const bad = makeChannel("bad", "https://bad.test/v1", { apiKey: "sk-bad" });
    const bodies: FakeBody[] = [];
    const calls: Array<{ url: string; options: UpstreamRequestOptions }> = [];
    const client = createClient(makeConfig(a, b, duplicateA, bad), {
      request: async (url, options) => {
        calls.push({ url, options });
        if (url === "https://a.test/v1/models") {
          const body = modelListBody(["shared", "alpha"]);
          bodies.push(body);
          return fakeResponse(body);
        }
        if (url === "https://b.test/v1/models") {
          const body = modelListBody(["shared", "beta"]);
          bodies.push(body);
          return fakeResponse(body);
        }
        const body = new FakeBody(["upstream unavailable"]);
        bodies.push(body);
        return fakeResponse(body, 503);
      },
    });

    const result = await client.listModels();

    expect(result.object).toBe("list");
    expect((result.data as Array<{ id: string }>).map((model) => model.id)).toEqual([
      "shared",
      "alpha",
      "beta",
    ]);
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => call.url).sort()).toEqual([
      "https://a.test/v1/models",
      "https://b.test/v1/models",
      "https://bad.test/v1/models",
    ]);
    for (const call of calls) {
      expect(call.options.method).toBe("GET");
      expect(call.options.body).toBeUndefined();
      expect(call.options.headers.Accept).toBe("application/json");
      expect(call.options.headers["Content-Type"]).toBeUndefined();
    }
    const callA = calls.find((call) => call.url === "https://a.test/v1/models")!;
    expect(callA.options.headers.Authorization).toBe("Bearer sk-a");
    expect(callA.options.headers["X-Test"]).toBe("a");
    const callB = calls.find((call) => call.url === "https://b.test/v1/models")!;
    expect(callB.options.headers.Authorization).toBe("Bearer sk-b");
    expect(bodies.every((body) => body.destroyed)).toBe(true);
  });

  it("uses the reloaded channels for listModels after updateConfig", async () => {
    const oldChannel = makeChannel("old", "https://old.test/v1", { apiKey: "sk-old" });
    const newChannel = makeChannel("new", "https://new.test/v1", { apiKey: "sk-new" });
    const calls: Array<{ url: string; auth: string | undefined }> = [];
    const client = createClient(makeConfig(oldChannel), {
      request: async (url, options) => {
        calls.push({ url, auth: options.headers.Authorization });
        return fakeResponse(modelListBody([url.includes("old.test") ? "old-model" : "new-model"]));
      },
    });

    const first = await client.listModels();
    expect((first.data as Array<{ id: string }>).map((model) => model.id)).toEqual(["old-model"]);

    client.updateConfig(makeConfig(newChannel));
    const second = await client.listModels();
    expect((second.data as Array<{ id: string }>).map((model) => model.id)).toEqual(["new-model"]);
    expect(calls).toEqual([
      { url: "https://old.test/v1/models", auth: "Bearer sk-old" },
      { url: "https://new.test/v1/models", auth: "Bearer sk-new" },
    ]);
  });

  it("maps all-rate-limited, all-timeout and all-auth failures to GatewayError envelopes", async () => {
    const primary = makeChannel("primary", "https://primary.test/v1");
    const rateLimited = createClient(makeConfig(primary), {
      request: async () => fakeResponse(new FakeBody([]), 429),
    });
    const rateError = (await captureError(rateLimited.listModels())) as UpstreamError;
    expect(rateError).toBeInstanceOf(UpstreamError);
    expect({ status: rateError.statusCode, code: rateError.code }).toEqual({
      status: 429,
      code: "rate_limit_exceeded",
    });

    const timedOut = createClient(makeConfig(primary), {
      request: async () => {
        const error = new Error("connect timeout");
        error.name = "ConnectTimeoutError";
        throw error;
      },
    });
    const timeoutError = (await captureError(timedOut.listModels())) as UpstreamError;
    expect({ status: timeoutError.statusCode, code: timeoutError.code }).toEqual({
      status: 504,
      code: "upstream_timeout",
    });

    const unauthorized = createClient(makeConfig(primary), {
      request: async () => fakeResponse(new FakeBody([]), 401),
    });
    const authError = (await captureError(unauthorized.listModels())) as UpstreamError;
    expect({ status: authError.statusCode, code: authError.code }).toEqual({
      status: 502,
      code: "upstream_auth_error",
    });
  });

  it("maps invalid /models responses and mixed failures to upstream_unavailable without leaking bodies", async () => {
    const primary = makeChannel("primary", "https://primary.test/v1");
    const client = createClient(makeConfig(primary), {
      request: async () =>
        fakeResponse(
          new FakeBody([JSON.stringify({ models: [], secret: "raw-upstream-body-marker" })]),
        ),
    });
    const error = (await captureError(client.listModels())) as UpstreamError;
    expect(error).toBeInstanceOf(UpstreamError);
    expect({ status: error.statusCode, code: error.code }).toEqual({
      status: 502,
      code: "upstream_unavailable",
    });
    expect(error.message).not.toContain("raw-upstream-body-marker");
  });

  it("rejects with 503 when no enabled channel exists or the client is closed", async () => {
    const disabled = makeChannel("disabled", "https://disabled.test/v1", { enabled: false });
    const noChannel = createClient(makeConfig(disabled), {
      request: async () => fakeResponse(modelListBody(["never"])),
    });
    const noChannelError = (await captureError(noChannel.listModels())) as UpstreamError;
    expect({ status: noChannelError.statusCode, code: noChannelError.code }).toEqual({
      status: 503,
      code: "no_channel_available",
    });

    const client = createClient(makeConfig(makeChannel("primary", "https://primary.test/v1")), {
      request: async () => fakeResponse(modelListBody(["never"])),
    });
    await client.close();
    const closedError = (await captureError(client.listModels())) as UpstreamError;
    expect({ status: closedError.statusCode, code: closedError.code }).toEqual({
      status: 503,
      code: "upstream_unavailable",
    });
  });
});

// ---------------------------------------------------------------------------
// Dual-format negotiation (chat / responses pass-through)
// ---------------------------------------------------------------------------

async function readBytes(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of chunks) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

describe("UpstreamClient openNegotiated", () => {
  it("passes raw Responses requests to {baseUrl}/responses, mapping only the model and relaying raw SSE bytes", async () => {
    const channel = makeChannel("resp", "https://resp.test/v1", {
      apiFormat: "responses",
      upstreamModel: "upstream-resp-model",
      apiKey: "sk-resp",
      extraHeaders: { "X-Resp": "1" },
    });
    const rawSse = Buffer.from(
      [
        'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_up"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"delta":"hi"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","sequence_number":2,"response":{"id":"resp_up","status":"completed","output":[]}}\n\n',
      ].join(""),
      "utf8",
    );
    const upstreamBody = new FakeBody([
      new Uint8Array(0),
      rawSse.subarray(0, 13),
      rawSse.subarray(13),
    ]);
    let capturedUrl = "";
    let capturedOptions: UpstreamRequestOptions | undefined;
    const client = createClient(makeConfig(channel), {
      request: async (url, options) => {
        capturedUrl = url;
        capturedOptions = options;
        const response = fakeResponse(upstreamBody, 200);
        response.headers = { "content-type": "text/event-stream; charset=utf-8" };
        return response;
      },
    });
    const rawBody: Record<string, unknown> = {
      model: "test-model",
      stream: true,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      instructions: "keep me",
      previous_response_id: "resp_prev",
      store: true,
      custom_extra: { nested: true },
    };
    let chatPlanCalls = 0;
    const input: NegotiatedRequest = {
      model: "test-model",
      stream: true,
      rawBody,
      makeChatPlan: () => {
        chatPlanCalls += 1;
        throw new Error("chat plan must not be built for responses channels");
      },
    };

    const opened = await client.openNegotiated(input);

    expect(opened.kind).toBe("responses");
    if (opened.kind !== "responses") throw new Error("expected a responses stream");
    expect(opened.channel.id).toBe("resp");
    expect(opened.statusCode).toBe(200);
    expect(opened.contentType).toBe("text/event-stream; charset=utf-8");
    expect((await readBytes(opened.chunks)).equals(rawSse)).toBe(true);
    expect(upstreamBody.destroyed).toBe(true);
    expect(chatPlanCalls).toBe(0);

    expect(capturedUrl).toBe("https://resp.test/v1/responses");
    expect(capturedOptions!.method).toBe("POST");
    expect(capturedOptions!.headers.Authorization).toBe("Bearer sk-resp");
    expect(capturedOptions!.headers["X-Resp"]).toBe("1");
    expect(capturedOptions!.headers.Accept).toBe("text/event-stream");
    expect(capturedOptions!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(capturedOptions!.body!)).toEqual({
      ...rawBody,
      model: "upstream-resp-model",
    });
    await opened.close();
    await opened.close();
  });

  it("uses JSON accept headers for non-streaming responses channels and keeps raw JSON bytes", async () => {
    const channel = makeChannel("resp", "https://resp.test/v1", {
      apiFormat: "responses",
      upstreamModel: null,
      extraBody: { reasoning: { effort: "high" } },
      apiKey: "sk-resp",
    });
    const rawJson = Buffer.from(
      JSON.stringify({ id: "resp_up", object: "response", status: "completed", output: [] }),
      "utf8",
    );
    let capturedOptions: UpstreamRequestOptions | undefined;
    const client = createClient(makeConfig(channel), {
      request: async (_url, options) => {
        capturedOptions = options;
        const response = fakeResponse(new FakeBody([rawJson]), 200);
        response.headers = { "content-type": "application/json" };
        return response;
      },
    });
    const rawBody: Record<string, unknown> = {
      model: "test-model",
      input: "hi",
      stream: false,
      instructions: "keep me",
    };

    const opened = await client.openNegotiated({
      model: "test-model",
      stream: false,
      rawBody,
      makeChatPlan: () => {
        throw new Error("chat plan must not be built");
      },
    });

    expect(opened.kind).toBe("responses");
    if (opened.kind !== "responses") throw new Error("expected a responses stream");
    expect(opened.contentType).toBe("application/json");
    expect((await readBytes(opened.chunks)).equals(rawJson)).toBe(true);
    expect(capturedOptions!.headers.Accept).toBe("application/json");
    expect(JSON.parse(capturedOptions!.body!)).toEqual({
      reasoning: { effort: "high" },
      ...rawBody,
    });
  });

  it("fails over from a responses channel to a chat channel and only then builds the Chat plan", async () => {
    const responses = makeChannel("resp-primary", "https://resp.test/v1", {
      apiFormat: "responses",
      priority: 0,
    });
    const chat = makeChannel("chat-backup", "https://chat.test/v1", { priority: 1 });
    const calls: string[] = [];
    const chatSse = sseEvent(chatDelta({ content: "FROM_CHAT" })) + DONE;
    const client = createClient(makeConfig(responses, chat), {
      request: async (url) => {
        calls.push(url);
        if (url === "https://resp.test/v1/responses") {
          return fakeResponse(new FakeBody(["busy"]), 503);
        }
        if (url === "https://chat.test/v1/chat/completions") {
          return fakeResponse(new FakeBody([chatSse]));
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    let chatPlanCalls = 0;
    const opened = await client.openNegotiated({
      model: "test-model",
      stream: true,
      rawBody: { model: "test-model", input: "hi", stream: true },
      makeChatPlan: () => {
        chatPlanCalls += 1;
        return makePlan({ stream: true });
      },
    });

    expect(calls).toEqual([
      "https://resp.test/v1/responses",
      "https://chat.test/v1/chat/completions",
    ]);
    expect(chatPlanCalls).toBe(1);
    expect(opened.kind).toBe("chat");
    if (opened.kind !== "chat") throw new Error("expected a chat stream");
    const chunks = await readAll(opened.stream);
    expect(chunks.map((chunk) => chunk.contentDelta).join("")).toContain("FROM_CHAT");
    await opened.stream.close();
  });

  it("fails over from a chat channel to a responses channel and relays its raw body", async () => {
    const chat = makeChannel("chat-primary", "https://chat.test/v1", { priority: 0 });
    const responses = makeChannel("resp-backup", "https://resp.test/v1", {
      apiFormat: "responses",
      priority: 1,
    });
    const rawSse = Buffer.from(
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"FROM_RESP"}\n\n',
      "utf8",
    );
    const calls: string[] = [];
    const client = createClient(makeConfig(chat, responses), {
      request: async (url) => {
        calls.push(url);
        if (url === "https://chat.test/v1/chat/completions") {
          return fakeResponse(new FakeBody(["busy"]), 503);
        }
        if (url === "https://resp.test/v1/responses") {
          const response = fakeResponse(new FakeBody([rawSse]), 200);
          response.headers = { "content-type": "text/event-stream" };
          return response;
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });
    let chatPlanCalls = 0;
    const opened = await client.openNegotiated({
      model: "test-model",
      stream: true,
      rawBody: { model: "test-model", input: "hi", stream: true },
      makeChatPlan: () => {
        chatPlanCalls += 1;
        return makePlan({ stream: true });
      },
    });

    expect(calls).toEqual([
      "https://chat.test/v1/chat/completions",
      "https://resp.test/v1/responses",
    ]);
    expect(chatPlanCalls).toBe(1);
    expect(opened.kind).toBe("responses");
    if (opened.kind !== "responses") throw new Error("expected a responses stream");
    expect((await readBytes(opened.chunks)).equals(rawSse)).toBe(true);
  });

  it("skips Chat-incompatible requests for chat channels and serves them from a later responses channel", async () => {
    const chat = makeChannel("chat-primary", "https://chat.test/v1", { priority: 0 });
    const responses = makeChannel("resp-backup", "https://resp.test/v1", {
      apiFormat: "responses",
      priority: 1,
    });
    const rawBody = Buffer.from(
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_prev_ok"}}\n\n',
      "utf8",
    );
    const calls: string[] = [];
    const client = createClient(makeConfig(chat, responses), {
      request: async (url) => {
        calls.push(url);
        const response = fakeResponse(new FakeBody([rawBody]), 200);
        response.headers = { "content-type": "text/event-stream" };
        return response;
      },
    });
    let chatPlanCalls = 0;
    const opened = await client.openNegotiated({
      model: "test-model",
      stream: true,
      rawBody: {
        model: "test-model",
        input: "hi",
        stream: true,
        previous_response_id: "resp_prev",
      },
      makeChatPlan: () => {
        chatPlanCalls += 1;
        throw new GatewayError("'previous_response_id' is not supported.", {
          statusCode: 400,
          code: "invalid_request",
          param: "previous_response_id",
        });
      },
    });

    expect(chatPlanCalls).toBe(1);
    expect(calls).toEqual(["https://resp.test/v1/responses"]);
    expect(opened.kind).toBe("responses");
    if (opened.kind !== "responses") throw new Error("expected a responses stream");
    expect((await readBytes(opened.chunks)).equals(rawBody)).toBe(true);
  });

  it("propagates Chat translation failures when no responses channel accepts the raw request", async () => {
    const chat = makeChannel("chat", "https://chat.test/v1");
    const calls: string[] = [];
    const client = createClient(makeConfig(chat), {
      request: async (url) => {
        calls.push(url);
        return fakeResponse(new FakeBody(["never"]), 200);
      },
    });
    const error = await captureError(
      client.openNegotiated({
        model: "test-model",
        stream: true,
        rawBody: { model: "test-model", input: "hi", stream: true },
        makeChatPlan: () => {
          throw new GatewayError("translation failed", {
            statusCode: 400,
            code: "invalid_request",
            param: "input",
          });
        },
      }),
    );

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).statusCode).toBe(400);
    expect((error as GatewayError).param).toBe("input");
    expect(calls).toEqual([]);
  });

  it("does not fail over on a non-retryable 4xx from a responses channel", async () => {
    const responses = makeChannel("resp-primary", "https://resp.test/v1", {
      apiFormat: "responses",
      priority: 0,
    });
    const chat = makeChannel("chat-backup", "https://chat.test/v1", { priority: 1 });
    const calls: string[] = [];
    let chatPlanCalls = 0;
    const client = createClient(makeConfig(responses, chat), {
      request: async (url) => {
        calls.push(url);
        return fakeResponse(new FakeBody(["bad request"]), 400);
      },
    });
    const error = (await captureError(
      client.openNegotiated({
        model: "test-model",
        stream: true,
        rawBody: { model: "test-model", input: "hi", stream: true },
        makeChatPlan: () => {
          chatPlanCalls += 1;
          return makePlan();
        },
      }),
    )) as UpstreamError;

    expect(error).toBeInstanceOf(UpstreamError);
    expect({ status: error.statusCode, code: error.code }).toEqual({
      status: 400,
      code: "upstream_bad_request",
    });
    expect(calls).toEqual(["https://resp.test/v1/responses"]);
    expect(chatPlanCalls).toBe(0);
  });

  it("fails over to the next responses channel when the first byte times out", async () => {
    const slow = makeChannel("slow", "https://slow.test/v1", {
      apiFormat: "responses",
      priority: 0,
      firstByteTimeoutSec: 0.03,
    });
    const fast = makeChannel("fast", "https://fast.test/v1", {
      apiFormat: "responses",
      priority: 1,
    });
    const rawBody = Buffer.from('data: {"type":"response.completed"}\n\n', "utf8");
    const calls: string[] = [];
    const client = createClient(makeConfig(slow, fast), {
      request: async (url, options) => {
        calls.push(url);
        if (url.startsWith("https://slow.test/")) {
          return await new Promise<UpstreamResponseLike>((_resolve, reject) => {
            const abort = (): void => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            };
            if (options.signal.aborted) abort();
            else options.signal.addEventListener("abort", abort, { once: true });
          });
        }
        const response = fakeResponse(new FakeBody([rawBody]), 200);
        response.headers = { "content-type": "text/event-stream" };
        return response;
      },
    });

    const opened = await client.openNegotiated({
      model: "test-model",
      stream: true,
      rawBody: { model: "test-model", input: "hi", stream: true },
      makeChatPlan: () => {
        throw new Error("no chat channel in this config");
      },
    });

    expect(calls).toEqual([
      "https://slow.test/v1/responses",
      "https://fast.test/v1/responses",
    ]);
    expect(opened.kind).toBe("responses");
    if (opened.kind !== "responses") throw new Error("expected a responses stream");
    expect(opened.channel.id).toBe("fast");
    expect((await readBytes(opened.chunks)).equals(rawBody)).toBe(true);
  });

  it("surfaces a mid-stream raw failure after the first byte as upstream_stream_error", async () => {
    const channel = makeChannel("resp", "https://resp.test/v1", { apiFormat: "responses" });
    let destroyed = false;
    const failingBody: UpstreamBodyLike = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          yield Buffer.from("first");
          throw new Error("socket reset by peer");
        })();
      },
      destroy() {
        destroyed = true;
      },
    };
    const client = createClient(makeConfig(channel), {
      request: async () => {
        const response = fakeResponse(failingBody, 200);
        response.headers = { "content-type": "text/event-stream" };
        return response;
      },
    });
    const opened = await client.openNegotiated({
      model: "test-model",
      stream: true,
      rawBody: { model: "test-model", input: "hi", stream: true },
      makeChatPlan: () => {
        throw new Error("chat plan must not be built");
      },
    });
    if (opened.kind !== "responses") throw new Error("expected a responses stream");
    const iterator = opened.chunks[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(Buffer.from(first.value!).toString("utf8")).toBe("first");

    const error = (await captureError(iterator.next())) as UpstreamError;
    expect(error).toBeInstanceOf(UpstreamError);
    expect({ status: error.statusCode, code: error.code }).toEqual({
      status: 502,
      code: "upstream_stream_error",
    });
    expect(destroyed).toBe(true);
    await opened.close();
    await opened.close();
  });

  it("chat-only open() ignores responses-format channels", async () => {
    const responses = makeChannel("resp-primary", "https://resp.test/v1", {
      apiFormat: "responses",
      priority: 0,
    });
    const chat = makeChannel("chat-backup", "https://chat.test/v1", { priority: 1 });
    const calls: string[] = [];
    const chatSse = sseEvent(chatDelta({ content: "CHAT_ONLY" })) + DONE;
    const client = createClient(makeConfig(responses, chat), {
      request: async (url) => {
        calls.push(url);
        return fakeResponse(new FakeBody([chatSse]));
      },
    });

    const opened = await client.open(makePlan());
    const chunks = await readAll(opened);

    expect(calls).toEqual(["https://chat.test/v1/chat/completions"]);
    expect(chunks.map((chunk) => chunk.contentDelta).join("")).toContain("CHAT_ONLY");
  });
});
