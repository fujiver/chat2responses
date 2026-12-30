/**
 * Unit tests for the Fastify HTTP runtime (`src/app.ts`) and CLI (`src/index.ts`).
 *
 * Most API behaviour is exercised with scripted protocol seams so the runtime
 * owns the assertions (auth, error envelope, SSE framing, upstream lifecycle,
 * cancellation, hot reload). Additional suites run the real request/stream
 * protocol modules with a fake upstream. SSE tests use a real listening
 * server and `fetch` (never `app.inject`, which buffers the whole body).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  BODY_LIMIT_BYTES,
  createApp,
  encodeSseStream,
  pinoLevelFor,
  protocolAdapters,
  type CreateAppOptions,
  type LoggerLike,
  type UpstreamLike,
} from "../../src/app.js";
import {
  type AppConfig,
  type ChannelConfig,
  type LogLevel,
} from "../../src/config.js";
import { GatewayError, UpstreamError } from "../../src/errors.js";
import {
  ToolRegistry,
  type ChatChunk,
  type RequestPlan,
} from "../../src/protocol/types.js";
import { runCli } from "../../src/index.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
const hasRealRequest = existsSync(path.join(SRC_DIR, "protocol", "request.ts"));
const hasRealStream = existsSync(path.join(SRC_DIR, "protocol", "stream.ts"));
const TSX_CLI = path.join(PROJECT_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const canSpawnCli = existsSync(TSX_CLI) && existsSync(path.join(PROJECT_ROOT, "src", "index.ts"));

const AUTH = { authorization: "Bearer sk-test-key" };

// ---------------------------------------------------------------------------
// Cleanup bookkeeping
// ---------------------------------------------------------------------------

const openApps: FastifyInstance[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat2responses-app-"));
  tempDirs.push(dir);
  return dir;
}

async function closeTracked(app: FastifyInstance): Promise<void> {
  const index = openApps.indexOf(app);
  if (index >= 0) openApps.splice(index, 1);
  await app.close();
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app === undefined) continue;
    try {
      await app.close();
    } catch {
      // Best-effort cleanup; the test body already reported what mattered.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir === undefined) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 3000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result !== undefined && result !== false) return result;
    } catch (error) {
      last = error;
    }
    await sleep(10);
  }
  throw new Error(`${label} not met within ${timeoutMs}ms${last === undefined ? "" : `: ${String(last)}`}`);
}

// ---------------------------------------------------------------------------
// Configuration, fakes and helpers
// ---------------------------------------------------------------------------

const BASE_CHANNEL: ChannelConfig = {
  id: "primary",
  apiFormat: "chat",
  baseUrl: "https://upstream.invalid/v1",
  apiKey: "sk-upstream-not-used",
  upstreamModel: null,
  priority: 0,
  weight: 1,
  enabled: true,
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  connectTimeoutSec: 10,
  firstByteTimeoutSec: 60,
  idleTimeoutSec: 120,
  includeUsage: true,
  maxTokensField: "max_tokens",
  reasoningField: "reasoning_content",
  extraHeaders: {},
  extraBody: {},
};

function makeConfig(
  options: {
    keys?: readonly string[];
    modelNames?: readonly string[];
    host?: string;
    port?: number;
    logLevel?: LogLevel;
  } = {},
): AppConfig {
  const keys = options.keys ?? ["sk-test-key"];
  const names = options.modelNames ?? ["gpt-test", "gpt-second"];
  return {
    server: {
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 18080,
      apiKeys: keys.map((key, index) => ({ name: `key-${index}`, key })),
      logLevel: options.logLevel ?? "INFO",
    },
    models: names.map((name) => ({ name, channels: [{ ...BASE_CHANNEL, extraHeaders: {}, extraBody: {} }] })),
  };
}

interface YamlOptions {
  keys?: readonly string[];
  modelNames?: readonly string[];
  host?: string;
  port?: number;
  logLevel?: string;
}

function configYaml(options: YamlOptions = {}): string {
  const keys = options.keys ?? ["sk-file-key"];
  const names = options.modelNames ?? ["gpt-file"];
  const lines: string[] = [
    "server:",
    `  host: "${options.host ?? "127.0.0.1"}"`,
    `  port: ${options.port ?? 9099}`,
    `  log_level: "${options.logLevel ?? "INFO"}"`,
    "  api_keys:",
  ];
  for (const [index, key] of keys.entries()) {
    lines.push(`    - name: "key-${index}"`, `      key: "${key}"`);
  }
  lines.push("models:");
  for (const name of names) {
    lines.push(
      `  - name: "${name}"`,
      "    channels:",
      '      - id: "primary"',
      '        base_url: "https://upstream.invalid/v1"',
      '        api_key: "sk-upstream-not-used"',
    );
  }
  return `${lines.join("\n")}\n`;
}

class FakeOpened {
  readonly channel: { id: string };
  readonly chunks: AsyncIterable<ChatChunk>;
  closeCount = 0;

  constructor(chunks: AsyncIterable<ChatChunk>, channelId = "fake-channel") {
    this.chunks = chunks;
    this.channel = { id: channelId };
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

class FakeUpstream implements UpstreamLike {
  readonly plans: RequestPlan[] = [];
  readonly updatedConfigs: AppConfig[] = [];
  closed = 0;
  private readonly opened: FakeOpened | undefined;
  private readonly openError: unknown;

  constructor(opened?: FakeOpened, openError?: unknown) {
    this.opened = opened;
    this.openError = openError;
  }

  async open(plan: RequestPlan): Promise<FakeOpened> {
    this.plans.push(plan);
    if (this.openError !== undefined) throw this.openError;
    if (this.opened === undefined) throw new Error("FakeUpstream: no opened stream configured");
    return this.opened;
  }

  async close(): Promise<void> {
    this.closed += 1;
  }

  updateConfig(config: AppConfig): void {
    this.updatedConfigs.push(config);
  }
}

function makeApp(
  config: AppConfig | string,
  options: CreateAppOptions = {},
): FastifyInstance {
  const app = createApp(config, { logger: false, ...options });
  openApps.push(app);
  return app;
}

function chunk(partial: Partial<ChatChunk> = {}): ChatChunk {
  return {
    contentDelta: "",
    reasoningDelta: "",
    toolCallDeltas: [],
    finishReason: null,
    usage: null,
    ...partial,
  };
}

async function* iterate<T>(items: Iterable<T>): AsyncGenerator<T> {
  for (const item of items) yield item;
}

interface Tracker {
  exhausted?: boolean;
  closed?: boolean;
}

function trackedChunks(
  items: Iterable<ChatChunk>,
  tracker: Tracker,
): AsyncIterable<ChatChunk> {
  return (async function* () {
    try {
      for (const item of items) yield item;
      tracker.exhausted = true;
    } finally {
      tracker.closed = true;
    }
  })();
}

function makePlan(overrides: Partial<RequestPlan> = {}): RequestPlan {
  return {
    model: "gpt-test",
    stream: false,
    chatPayload: { messages: [{ role: "user", content: "stub" }] },
    tools: new ToolRegistry(),
    maxOutputTokens: null,
    responseId: "resp_fake",
    ...overrides,
  };
}

interface ScriptedTranslator {
  translate(
    chunks: AsyncIterable<ChatChunk>,
  ): AsyncGenerator<Record<string, unknown>, void, unknown>;
}

interface ProtocolScript {
  plan?: RequestPlan;
  translateError?: unknown;
  translator?: (plan: RequestPlan) => ScriptedTranslator;
  events?: Array<Record<string, unknown>>;
  streamException?: unknown;
  consumeChunks?: boolean;
  collected?: Record<string, unknown>;
  collectError?: unknown;
  translatorChunks?: AsyncIterable<ChatChunk> | null;
  collectChunks?: AsyncIterable<ChatChunk> | null;
  translateBodies?: unknown[];
}

/** Replace the three protocol seams with scripted doubles. */
function installFakeProtocol(script: ProtocolScript): ProtocolScript {
  vi.spyOn(protocolAdapters, "translateRequest").mockImplementation(async (body: unknown) => {
    script.translateBodies?.push(body);
    if (script.translateError !== undefined) throw script.translateError;
    if (script.plan !== undefined) return script.plan;
    const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const model = typeof record.model === "string" ? record.model : "gpt-test";
    return makePlan({ model, stream: record.stream === true });
  });
  vi.spyOn(protocolAdapters, "createTranslator").mockImplementation(async (plan: RequestPlan) => {
    if (script.translator !== undefined) return script.translator(plan);
    return {
      translate(chunks: AsyncIterable<ChatChunk>) {
        script.translatorChunks = chunks;
        return (async function* () {
          if (script.consumeChunks === true) {
            for await (const _chunk of chunks) {
              // drain the scripted upstream
            }
          }
          for (const event of script.events ?? []) yield event;
          if (script.streamException !== undefined) throw script.streamException;
        })();
      },
    };
  });
  vi.spyOn(protocolAdapters, "collectResponse").mockImplementation(async (_plan, chunks) => {
    script.collectChunks = chunks;
    if (script.consumeChunks === true) {
      for await (const _chunk of chunks) {
        // drain the scripted upstream
      }
    }
    if (script.collectError !== undefined) throw script.collectError;
    return (
      script.collected ?? {
        id: "resp_fake",
        object: "response",
        status: "completed",
        output: [],
        usage: null,
      }
    );
  });
  return script;
}

function parseSse(text: string): Array<{ event: string; data: Record<string, any> }> {
  const frames = text.split("\n\n").filter((frame) => frame.length > 0);
  return frames.map((frame) => {
    const lines = frame.split("\n");
    expect(lines).toHaveLength(2);
    const [eventLine, dataLine] = lines;
    expect(eventLine.startsWith("event: ")).toBe(true);
    expect(dataLine.startsWith("data: ")).toBe(true);
    const event = eventLine.slice("event: ".length);
    const data = JSON.parse(dataLine.slice("data: ".length)) as Record<string, any>;
    expect(data.type).toBe(event);
    return { event, data };
  });
}

function assertEnvelopePayload(
  payload: any,
  expected: { code?: string; errorType?: string },
): Record<string, any> {
  expect(Object.keys(payload)).toEqual(["error"]);
  const error = payload.error as Record<string, any>;
  expect(Object.keys(error).sort()).toEqual(["code", "message", "param", "type"]);
  expect(typeof error.message).toBe("string");
  expect(error.message.length).toBeGreaterThan(0);
  expect(typeof error.code).toBe("string");
  expect(error.code.length).toBeGreaterThan(0);
  if (expected.code !== undefined) expect(error.code).toBe(expected.code);
  if (expected.errorType !== undefined) expect(error.type).toBe(expected.errorType);
  return error;
}

function expectInjectEnvelope(
  res: { statusCode: number; json(): any },
  expected: { status: number; code?: string; errorType?: string },
): Record<string, any> {
  expect(res.statusCode).toBe(expected.status);
  return assertEnvelopePayload(res.json(), expected);
}

async function expectFetchEnvelope(
  res: Response,
  expected: { status: number; code?: string; errorType?: string },
): Promise<Record<string, any>> {
  expect(res.status).toBe(expected.status);
  return assertEnvelopePayload(await res.json(), expected);
}

function headerValue(
  headers: Record<string, string | number | string[] | undefined>,
  name: string,
): string {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(", ");
  return value === undefined ? "" : String(value);
}

interface CapturedLog {
  log: LoggerLike;
  records: Array<{ level: string; payload: Record<string, unknown>; message: string }>;
}

function captureLog(): CapturedLog {
  const records: CapturedLog["records"] = [];
  const make = (level: string) => (payload: Record<string, unknown>, message: string) => {
    records.push({ level, payload, message });
  };
  return {
    log: { info: make("info"), warn: make("warn"), error: make("error") },
    records,
  };
}

function writeConfig(file: string, options: YamlOptions): void {
  writeFileSync(file, configYaml(options), "utf8");
}

async function waitForModels(
  app: FastifyInstance,
  key: string,
  expectedIds: readonly string[],
  timeoutMs = 3000,
): Promise<void> {
  await waitUntil(
    async () => {
      const res = await app.inject({
        method: "GET",
        url: "/v1/models",
        headers: { authorization: `Bearer ${key}` },
      });
      if (res.statusCode !== 200) return false;
      const body = res.json() as { data?: Array<{ id?: string }> };
      const ids = (body.data ?? []).map((item) => item.id);
      return JSON.stringify(ids) === JSON.stringify([...expectedIds]);
    },
    timeoutMs,
    `models ${expectedIds.join(",")} for key ${key}`,
  );
}

// ---------------------------------------------------------------------------
// Health, models and auth-free behavior
// ---------------------------------------------------------------------------

describe("health, models and auth-free behavior", () => {
  it("serves healthz without auth and ignores a bad Authorization header", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    const plain = await app.inject({ method: "GET", url: "/healthz" });
    const badHeader = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { authorization: "Basic nope" },
    });
    expect(plain.statusCode).toBe(200);
    expect(plain.json()).toEqual({ status: "ok" });
    expect(badHeader.statusCode).toBe(200);
    expect(badHeader.json()).toEqual({ status: "ok" });
    expect(upstream.plans).toHaveLength(0);
  });

  const ignoredAuthCases: Array<[string, Record<string, string>]> = [
    ["missing", {}],
    ["basic", { authorization: "Basic sk-test-key" }],
    ["token", { authorization: "Token sk-test-key" }],
    ["wrong key", { authorization: "Bearer wrong-key" }],
    ["scheme without credentials", { authorization: "Bearer" }],
    ["empty credentials", { authorization: "Bearer " }],
    ["missing scheme", { authorization: "sk-test-key" }],
    ["internal spaces", { authorization: "Bearer sk  local key" }],
  ];

  it.each(ignoredAuthCases)("models ignores Authorization and needs none: %s", async (_label, headers) => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({ method: "GET", url: "/v1/models", headers });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      object: "list",
      data: [
        { id: "gpt-test", object: "model", created: 0, owned_by: "chat2responses" },
        { id: "gpt-second", object: "model", created: 0, owned_by: "chat2responses" },
      ],
    });
    expect(headerValue(res.headers, "www-authenticate")).toBe("");
    expect(upstream.plans).toHaveLength(0);
  });

  it("models returns configured models in YAML order without any auth header", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig({ modelNames: ["gpt-zeta", "gpt-alpha"] }), { upstream });
    const res = await app.inject({
      method: "GET",
      url: "/v1/models",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      object: "list",
      data: [
        { id: "gpt-zeta", object: "model", created: 0, owned_by: "chat2responses" },
        { id: "gpt-alpha", object: "model", created: 0, owned_by: "chat2responses" },
      ],
    });
  });

  it("accepts and ignores legacy server.apiKeys values", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig({ keys: ["sk local key"] }), { upstream });
    const accepted = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer sk  local key" },
    });
    const noHeader = await app.inject({
      method: "GET",
      url: "/v1/models",
    });
    expect(accepted.statusCode).toBe(200);
    expect(noHeader.statusCode).toBe(200);
    expect(headerValue(accepted.headers, "www-authenticate")).toBe("");
  });

  const ignoredResponseAuthCases: Array<[string, Record<string, string>]> = [
    ["missing", {}],
    ["wrong scheme", { authorization: "Basic sk-test-key" }],
    ["wrong key", { authorization: "Bearer wrong-key" }],
    ["empty bearer", { authorization: "Bearer " }],
  ];

  it.each(ignoredResponseAuthCases)(
    "responses needs no auth and ignores supplied credentials: %s",
    async (_label, headers) => {
      const script = installFakeProtocol({ translateBodies: [] });
      const upstream = new FakeUpstream(new FakeOpened(iterate([])));
      const app = makeApp(makeConfig(), { upstream });
      const res = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: JSON.stringify({ model: "gpt-test", input: "hi" }),
        headers: { ...headers, "content-type": "application/json" },
      });
      expect(res.statusCode).toBe(200);
      expect(script.translateBodies).toHaveLength(1);
      expect(upstream.plans).toHaveLength(1);
      expect(upstream.plans[0]?.model).toBe("gpt-test");
    },
  );

  it("parses malformed JSON without requiring auth and returns 400 even with arbitrary credentials", async () => {
    const script = installFakeProtocol({});
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });

    for (const headers of [{}, { authorization: "Bearer wrong-key" }, { authorization: "Basic nope" }]) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: "{this is not json",
        headers: { ...headers, "content-type": "application/json" },
      });
      expectInjectEnvelope(res, {
        status: 400,
        code: "invalid_json",
        errorType: "invalid_request_error",
      });
      expect(headerValue(res.headers, "www-authenticate")).toBe("");
    }
    expect(upstream.plans).toHaveLength(0);
    expect(script.translateBodies).toBeUndefined();
  });

  it("relays the upstream /models result when the upstream client implements listModels", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const relayed = {
      object: "list",
      data: [
        { id: "upstream-alpha", object: "model" },
        { id: "upstream-beta", object: "model" },
      ],
    };
    let calls = 0;
    (upstream as unknown as { listModels: () => Promise<Record<string, unknown>> }).listModels =
      async () => {
        calls += 1;
        return relayed;
      };
    const app = makeApp(makeConfig(), { upstream });

    const res = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer anything" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(relayed);
    expect(calls).toBe(1);
  });

  it("maps upstream listModels failures through the unified error envelope", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    (upstream as unknown as { listModels: () => Promise<Record<string, unknown>> }).listModels =
      async () => {
        throw new UpstreamError("All upstream channels failed to list models.", {
          statusCode: 502,
          code: "upstream_unavailable",
          errorType: "server_error",
        });
      };
    const app = makeApp(makeConfig(), { upstream });

    const res = await app.inject({ method: "GET", url: "/v1/models" });

    expectInjectEnvelope(res, {
      status: 502,
      code: "upstream_unavailable",
      errorType: "server_error",
    });
  });

  it("leaves unknown routes to the default 404", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({
      method: "GET",
      url: "/v1/responses/whatever",
      headers: AUTH,
    });
    expect(res.statusCode).toBe(404);
    expect(upstream.plans).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Body validation and translation error mapping
// ---------------------------------------------------------------------------

describe("body validation and translation errors", () => {
  const invalidJsonCases: Array<[string, string]> = [
    ["empty body", ""],
    ["truncated object", "{not json"],
    ["incomplete array", "[1, 2"],
    ["plain text", "not-json"],
  ];

  it.each(invalidJsonCases)(
    "maps invalid JSON to 400 invalid_json: %s",
    async (_label, raw) => {
      const script = installFakeProtocol({});
      const upstream = new FakeUpstream(new FakeOpened(iterate([])));
      const app = makeApp(makeConfig(), { upstream });
      const res = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: raw,
        headers: { ...AUTH, "content-type": "application/json" },
      });
      expectInjectEnvelope(res, {
        status: 400,
        code: "invalid_json",
        errorType: "invalid_request_error",
      });
      const contentType = headerValue(res.headers, "content-type");
      expect(contentType.startsWith("application/json")).toBe(true);
      expect(contentType).not.toContain("text/event-stream");
      expect(upstream.plans).toHaveLength(0);
      expect(script.translateBodies).toBeUndefined();
    },
  );

  const nonObjectCases: Array<[string, string]> = [
    ["array", "[]"],
    ["string", '"hello"'],
    ["number", "123"],
    ["null", "null"],
    ["boolean", "true"],
  ];

  it.each(nonObjectCases)(
    "maps non-object JSON to 400 invalid_request: %s",
    async (_label, raw) => {
      const script = installFakeProtocol({});
      const upstream = new FakeUpstream(new FakeOpened(iterate([])));
      const app = makeApp(makeConfig(), { upstream });
      const res = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: raw,
        headers: { ...AUTH, "content-type": "application/json" },
      });
      expectInjectEnvelope(res, {
        status: 400,
        code: "invalid_request",
        errorType: "invalid_request_error",
      });
      expect(upstream.plans).toHaveLength(0);
      expect(script.translateBodies).toBeUndefined();
    },
  );

  it("maps unsupported content types to the 400 invalid_request envelope", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: "model=gpt-test",
      headers: { ...AUTH, "content-type": "application/x-www-form-urlencoded" },
    });
    expectInjectEnvelope(res, {
      status: 400,
      code: "invalid_request",
      errorType: "invalid_request_error",
    });
    expect(headerValue(res.headers, "content-type")).toContain("application/json");
    expect(upstream.plans).toHaveLength(0);
  });

  it("maps a translateRequest GatewayError before opening the upstream", async () => {
    const script = installFakeProtocol({
      translateError: new GatewayError("messages must not be empty", {
        statusCode: 400,
        code: "invalid_request",
        param: "input",
      }),
      translateBodies: [],
    });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    const body = { model: "gpt-test", input: [], stream: true };
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify(body),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    const error = expectInjectEnvelope(res, {
      status: 400,
      code: "invalid_request",
      errorType: "invalid_request_error",
    });
    expect(error.param).toBe("input");
    expect(headerValue(res.headers, "content-type")).not.toContain("text/event-stream");
    expect(upstream.plans).toHaveLength(0);
    expect(script.translateBodies).toEqual([body]);
  });
});

// ---------------------------------------------------------------------------
// Non-streaming orchestration and lifecycle
// ---------------------------------------------------------------------------

describe("non-streaming orchestration", () => {
  it("returns the collected JSON and closes opened exactly once", async () => {
    const tracker: Tracker = {};
    const opened = new FakeOpened(trackedChunks([chunk()], tracker), "chan-nonstream");
    const upstream = new FakeUpstream(opened);
    const script = installFakeProtocol({
      consumeChunks: true,
      collected: {
        id: "resp_fake",
        object: "response",
        status: "completed",
        output: [],
        usage: null,
      },
    });
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(200);
    expect(headerValue(res.headers, "content-type").startsWith("application/json")).toBe(true);
    expect(res.json()).toEqual(script.collected);
    expect(upstream.plans).toHaveLength(1);
    expect(upstream.plans[0]!.model).toBe("gpt-test");
    expect(upstream.plans[0]!.stream).toBe(false);
    expect(script.collectChunks).toBe(opened.chunks);
    expect(opened.closeCount).toBe(1);
    expect(tracker.closed).toBe(true);
    expect(upstream.closed).toBe(0);
  });

  it("maps a collectResponse GatewayError to JSON and closes opened", async () => {
    installFakeProtocol({
      collectError: new UpstreamError("Upstream stream failed.", {
        statusCode: 502,
        code: "upstream_stream_error",
        retryable: false,
      }),
    });
    const opened = new FakeOpened(iterate([]), "chan-error");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expectInjectEnvelope(res, {
      status: 502,
      code: "upstream_stream_error",
      errorType: "server_error",
    });
    expect(headerValue(res.headers, "content-type").startsWith("application/json")).toBe(true);
    expect(opened.closeCount).toBe(1);
    expect(upstream.closed).toBe(0);
  });

  it("returns a generic 500 for an unexpected collect failure and closes opened", async () => {
    installFakeProtocol({
      collectError: new Error("internal detail sk-not-for-client"),
    });
    const opened = new FakeOpened(iterate([]), "chan-boom");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: {
        message: "Internal server error.",
        type: "server_error",
        param: null,
        code: "internal_error",
      },
    });
    expect(res.body).not.toContain("sk-not-for-client");
    expect(res.body).not.toContain("internal detail");
    expect(opened.closeCount).toBe(1);
  });

  const openErrorCases: Array<[number, string]> = [
    [429, "rate_limit_exceeded"],
    [502, "upstream_unavailable"],
    [504, "upstream_timeout"],
    [404, "model_not_found"],
  ];

  it.each(openErrorCases)(
    "maps an upstream.open failure (%i %s) to JSON without starting SSE",
    async (status, code) => {
      installFakeProtocol({});
      const upstream = new FakeUpstream(
        undefined,
        new UpstreamError("upstream failed", { statusCode: status, code }),
      );
      const app = makeApp(makeConfig(), { upstream });
      const res = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }),
        headers: { ...AUTH, "content-type": "application/json" },
      });
      expectInjectEnvelope(res, { status, code, errorType: "server_error" });
      const contentType = headerValue(res.headers, "content-type");
      expect(contentType.startsWith("application/json")).toBe(true);
      expect(contentType).not.toContain("text/event-stream");
      expect(res.body).not.toContain("event:");
      expect(res.body).not.toContain("data:");
      expect(upstream.plans).toHaveLength(1);
      expect(upstream.closed).toBe(0);
    },
  );

  it("returns a generic 500 for an unexpected open failure without leaking details", async () => {
    installFakeProtocol({});
    const upstream = new FakeUpstream(
      undefined,
      new Error("boom with secret sk-upstream-secret and upstream body"),
    );
    const app = makeApp(makeConfig(), { upstream });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: {
        message: "Internal server error.",
        type: "server_error",
        param: null,
        code: "internal_error",
      },
    });
    expect(res.body).not.toContain("sk-upstream-secret");
    expect(res.body).not.toContain("upstream body");
    expect(upstream.plans).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Streaming encoding, failure propagation, cancellation
// ---------------------------------------------------------------------------

describe("SSE streaming", () => {
  it("writes SSE headers, frames, sequence and unique terminal, and closes opened", async () => {
    const events: Array<Record<string, unknown>> = [
      {
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp_fake", status: "in_progress" },
      },
      {
        type: "response.in_progress",
        sequence_number: 1,
        response: { id: "resp_fake", status: "in_progress" },
      },
      {
        type: "response.output_text.delta",
        sequence_number: 2,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "你好，世界",
      },
      {
        type: "response.output_item.added",
        sequence_number: 3,
        output_index: 1,
        item: { id: "fc_1", type: "function_call", status: "in_progress", name: "get_weather" },
      },
      {
        type: "response.completed",
        sequence_number: 4,
        response: {
          id: "resp_fake",
          object: "response",
          status: "completed",
          output: [],
          usage: null,
        },
      },
    ];
    const script = installFakeProtocol({ events, consumeChunks: true });
    const tracker: Tracker = {};
    const opened = new FakeOpened(
      trackedChunks([chunk(), chunk()], tracker),
      "chan-stream",
    );
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const text = await res.text();
    const parsed = parseSse(text);
    expect(parsed.map((frame) => frame.event)).toEqual(events.map((event) => event.type));
    expect(parsed.map((frame) => frame.data)).toEqual(events);
    expect(parsed.map((frame) => frame.data.sequence_number)).toEqual([0, 1, 2, 3, 4]);
    expect(text).toContain("你好，世界");
    expect(text).not.toContain("\\u4f60");
    const terminals = parsed
      .map((frame) => frame.event)
      .filter((event) => event === "response.completed" || event === "response.failed");
    expect(terminals).toEqual(["response.completed"]);
    expect(script.translatorChunks).toBe(opened.chunks);
    expect(opened.closeCount).toBe(1);
    expect(tracker.closed).toBe(true);
    expect(upstream.closed).toBe(0);
  });

  it("forwards a response.failed event once and closes opened", async () => {
    const events: Array<Record<string, unknown>> = [
      {
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp_fake", status: "in_progress" },
      },
      {
        type: "response.failed",
        sequence_number: 1,
        response: {
          id: "resp_fake",
          status: "failed",
          error: {
            code: "upstream_stream_error",
            type: "server_error",
            message: "stream broke",
          },
          output: [],
        },
      },
    ];
    installFakeProtocol({ events, consumeChunks: true });
    const opened = new FakeOpened(iterate([chunk()]), "chan-failed");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const parsed = parseSse(text);
    expect(parsed.map((frame) => frame.event)).toEqual(["response.created", "response.failed"]);
    expect(parsed.map((frame) => frame.data.sequence_number)).toEqual([0, 1]);
    expect(parsed.filter((frame) => frame.event === "response.failed")).toHaveLength(1);
    expect(text).toContain("event: response.failed");
    expect(opened.closeCount).toBe(1);
    expect(upstream.closed).toBe(0);
  });

  it("closes opened and logs one failure when the translator throws mid-stream", async () => {
    installFakeProtocol({
      events: [
        {
          type: "response.created",
          sequence_number: 0,
          response: { id: "resp_fake" },
        },
      ],
      streamException: new Error("translator blew up"),
    });
    const opened = new FakeOpened(iterate([]), "chan-err");
    const captured = captureLog();
    let closedOnce: Promise<void> | undefined;
    const closeOpened = (): Promise<void> => {
      closedOnce ??= opened.close();
      return closedOnce;
    };
    const frames: Buffer[] = [];
    const gen = encodeSseStream({
      plan: makePlan({ stream: true }),
      opened,
      channelId: "chan-err",
      startedAt: performance.now(),
      closeOpened,
      log: captured.log,
    });
    await expect(
      (async () => {
        for await (const frame of gen) frames.push(frame);
      })(),
    ).rejects.toThrow("translator blew up");

    expect(frames).toHaveLength(1);
    expect(frames[0]!.toString("utf8").startsWith("event: response.created\n")).toBe(true);
    expect(opened.closeCount).toBe(1);
    const failed = captured.records.filter((record) => record.message.startsWith("responses.failed"));
    expect(failed).toHaveLength(1);
    expect(failed[0]!.level).toBe("error");
    expect(failed[0]!.payload.error_code).toBe("internal_error");
    expect(captured.records.some((record) => record.message.startsWith("responses.complete"))).toBe(false);
  });

  it("runs finally and closes opened on an early iterator return without a failure event", async () => {
    vi.spyOn(protocolAdapters, "createTranslator").mockImplementation(async () => ({
      translate: () =>
        (async function* () {
          yield { type: "response.created", sequence_number: 0, response: { id: "resp_fake" } };
          await new Promise<void>(() => {
            // Block forever: the consumer must be able to stop via return().
          });
        })(),
    }));
    const opened = new FakeOpened(iterate([]), "chan-cancel");
    const captured = captureLog();
    let closedOnce: Promise<void> | undefined;
    const closeOpened = (): Promise<void> => {
      closedOnce ??= opened.close();
      return closedOnce;
    };
    const gen = encodeSseStream({
      plan: makePlan({ stream: true }),
      opened,
      channelId: "chan-cancel",
      startedAt: performance.now(),
      closeOpened,
      log: captured.log,
    });
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect((first.value as Buffer).toString("utf8").startsWith("event: response.created\n")).toBe(
      true,
    );
    expect(opened.closeCount).toBe(0);

    const result = await gen.return(undefined);
    expect(result.done).toBe(true);
    expect(opened.closeCount).toBe(1);
    expect(captured.records.map((record) => record.message.split(" ")[0])).toEqual([
      "responses.cancelled",
    ]);
    expect(captured.records[0]!.payload.error_code).toBe("cancelled");
  });

  it("closes opened promptly when the client aborts the SSE fetch", async () => {
    const hanging = new HangingChunks();
    const opened = new HangingOpened(hanging, "chan-disconnect");
    const upstream = new FakeUpstream(opened);
    installFakeProtocol({
      translator: () => ({
        translate: (chunks: AsyncIterable<ChatChunk>) =>
          (async function* () {
            yield {
              type: "response.created",
              sequence_number: 0,
              response: { id: "resp_fake", status: "in_progress" },
            };
            for await (const _chunk of chunks) {
              // Wait until the gateway aborts the upstream stream.
            }
          })(),
      }),
    });
    const app = makeApp(makeConfig(), { upstream });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes("event: response.created")) {
      const step = await reader.read();
      if (step.done) break;
      received += decoder.decode(step.value, { stream: true });
    }
    expect(received).toContain("event: response.created");
    expect(opened.closeCount).toBe(0);

    controller.abort();
    await waitUntil(() => (opened.closeCount >= 1 ? opened.closeCount : undefined), 3000, "opened.close after abort");
    expect(opened.closeCount).toBe(1);
    await sleep(80);
    expect(opened.closeCount).toBe(1);
    await reader.cancel().catch(() => {});
    await closeTracked(app);
    expect(upstream.closed).toBe(1);
  });
});

class HangingChunks implements AsyncIterable<ChatChunk> {
  private readonly queue: ChatChunk[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  end(): void {
    this.ended = true;
    this.wake?.();
    this.wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<ChatChunk> {
    for (;;) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

class HangingOpened extends FakeOpened {
  readonly hanging: HangingChunks;

  constructor(hanging: HangingChunks, channelId: string) {
    super(hanging, channelId);
    this.hanging = hanging;
  }

  override async close(): Promise<void> {
    await super.close();
    this.hanging.end();
  }
}

// ---------------------------------------------------------------------------
// Lifespan, config loading, body limit, log level mapping
// ---------------------------------------------------------------------------

describe("app lifecycle and configuration", () => {
  it("closes the upstream from the onClose hook", async () => {
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    expect(upstream.closed).toBe(0);
    await closeTracked(app);
    expect(upstream.closed).toBe(1);
  });

  it("loads config from a YAML path (string), serves its models and ignores api_keys", async () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.yaml");
    writeConfig(configPath, {
      keys: ["sk-file-key"],
      modelNames: ["gpt-file"],
      host: "127.0.0.1",
      port: 9099,
      logLevel: "DEBUG",
    });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(configPath, { upstream, watch: false });
    const accepted = await app.inject({ method: "GET", url: "/v1/models" });
    expect(accepted.statusCode).toBe(200);
    expect((accepted.json() as { data: Array<{ id: string }> }).data.map((item) => item.id)).toEqual([
      "gpt-file",
    ]);
    const withIgnoredAuth = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: AUTH,
    });
    expect(withIgnoredAuth.statusCode).toBe(200);
    expect((withIgnoredAuth.json() as { data: Array<{ id: string }> }).data.map((item) => item.id)).toEqual([
      "gpt-file",
    ]);
    expect(upstream.closed).toBe(0);
  });

  it("maps YAML log levels to pino levels", () => {
    expect(pinoLevelFor("DEBUG")).toBe("debug");
    expect(pinoLevelFor("INFO")).toBe("info");
    expect(pinoLevelFor("WARNING")).toBe("warn");
    expect(pinoLevelFor("ERROR")).toBe("error");
    expect(pinoLevelFor("CRITICAL")).toBe("fatal");
  });

  it("uses a global body limit of at least 32 MiB", async () => {
    expect(BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(32 * 1024 * 1024);
    installFakeProtocol({});
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream });
    const bigInput = "a".repeat(2 * 1024 * 1024);
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: bigInput, stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Hot reload (YAML watcher)
// ---------------------------------------------------------------------------

type ReloadableApp = FastifyInstance & { reloadConfig(): Promise<void> };

describe("YAML hot reload", () => {
  it("applies new models and log level for new requests and notifies the upstream", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.yaml");
    writeConfig(file, { keys: ["sk-old-key"], modelNames: ["gpt-old"], logLevel: "WARNING" });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    // No `watch` option: a string path watches by default.
    const app = makeApp(file, { upstream, watchIntervalMs: 30 });

    await waitForModels(app, "ignored", ["gpt-old"], 1500);

    writeConfig(file, {
      keys: ["sk-new-key"],
      modelNames: ["gpt-new-a", "gpt-new-b"],
      logLevel: "DEBUG",
    });
    await waitForModels(app, "sk-new-key", ["gpt-new-a", "gpt-new-b"], 3000);

    const noAuth = await app.inject({ method: "GET", url: "/v1/models" });
    expect(noAuth.statusCode).toBe(200);
    const withIgnoredAuth = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer sk-old-key" },
    });
    expect(withIgnoredAuth.statusCode).toBe(200);

    expect(upstream.updatedConfigs.length).toBeGreaterThanOrEqual(1);
    const updated = upstream.updatedConfigs.at(-1)!;
    expect(updated.models.map((model) => model.name)).toEqual(["gpt-new-a", "gpt-new-b"]);
    expect(updated.server.logLevel).toBe("DEBUG");

    await closeTracked(app);
    expect(upstream.closed).toBe(1);
  });

  it("keeps the old config on an invalid reload and recovers after the file is fixed", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.yaml");
    writeConfig(file, { keys: ["sk-stable"], modelNames: ["gpt-stable"], logLevel: "WARNING" });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(file, { upstream, watchIntervalMs: 30 });
    await waitForModels(app, "sk-stable", ["gpt-stable"], 1500);

    // Structurally valid YAML, semantically invalid (empty models) with a new key.
    writeFileSync(
      file,
      [
        "server:",
        '  host: "127.0.0.1"',
        "  port: 18080",
        "  api_keys:",
        '    - name: "bad"',
        '      key: "sk-broken-key"',
        "models: []",
        "",
      ].join("\n"),
      "utf8",
    );
    // Trigger the attempt deterministically through the exposed reload seam;
    // the watcher itself is covered by the polling tests and the CLI process tests.
    await (app as ReloadableApp).reloadConfig();
    const stillOld = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer sk-stable" },
    });
    expect(stillOld.statusCode).toBe(200);
    expect((stillOld.json() as { data: Array<{ id: string }> }).data.map((item) => item.id)).toEqual([
      "gpt-stable",
    ]);
    const brokenKey = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer sk-broken-key" },
    });
    expect(brokenKey.statusCode).toBe(200);
    expect((brokenKey.json() as { data: Array<{ id: string }> }).data.map((item) => item.id)).toEqual([
      "gpt-stable",
    ]);
    expect(upstream.updatedConfigs).toHaveLength(0);

    writeConfig(file, { keys: ["sk-fixed-key"], modelNames: ["gpt-fixed"] });
    await waitForModels(app, "sk-fixed-key", ["gpt-fixed"], 3000);
    expect(upstream.updatedConfigs).toHaveLength(1);
    expect(upstream.updatedConfigs[0]!.models.map((model) => model.name)).toEqual(["gpt-fixed"]);
  });

  it("keeps the old config while the file is missing and reloads when it returns", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.yaml");
    writeConfig(file, { keys: ["sk-stable"], modelNames: ["gpt-stable"] });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(file, { upstream, watchIntervalMs: 30 });
    await waitForModels(app, "sk-stable", ["gpt-stable"], 1500);

    unlinkSync(file);
    await (app as ReloadableApp).reloadConfig();
    const stillOld = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer sk-stable" },
    });
    expect(stillOld.statusCode).toBe(200);
    expect(upstream.updatedConfigs).toHaveLength(0);

    writeConfig(file, { keys: ["sk-returned"], modelNames: ["gpt-returned"] });
    await waitForModels(app, "sk-returned", ["gpt-returned"], 3000);
    expect(upstream.updatedConfigs).toHaveLength(1);
  });

  it("does not interrupt an in-flight SSE stream when the config reloads", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.yaml");
    writeConfig(file, { keys: ["sk-old"], modelNames: ["gpt-old"] });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    installFakeProtocol({
      translator: () => ({
        translate: () =>
          (async function* () {
            yield {
              type: "response.created",
              sequence_number: 0,
              response: { id: "resp_fake", status: "in_progress" },
            };
            await gate;
            yield {
              type: "response.completed",
              sequence_number: 1,
              response: { id: "resp_fake", status: "completed", output: [], usage: null },
            };
          })(),
      }),
    });
    const opened = new FakeOpened(iterate([chunk()]), "chan-inflight");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(file, { upstream, watchIntervalMs: 30 });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer sk-old", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-old", input: "hi", stream: true }),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: response.created")) {
      const step = await reader.read();
      if (step.done) break;
      text += decoder.decode(step.value, { stream: true });
    }
    expect(text).toContain("event: response.created");
    expect(opened.closeCount).toBe(0);

    writeConfig(file, { keys: ["sk-new"], modelNames: ["gpt-new"] });
    // `app.inject` can hit the still-running server while the SSE response is open.
    await waitForModels(app, "sk-new", ["gpt-new"], 3000);
    expect(opened.closeCount).toBe(0);
    expect(upstream.plans).toHaveLength(1);

    releaseGate();
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      text += decoder.decode(step.value, { stream: true });
    }
    text += decoder.decode();
    const parsed = parseSse(text);
    expect(parsed.map((frame) => frame.event)).toEqual([
      "response.created",
      "response.completed",
    ]);
    expect(opened.closeCount).toBe(1);
    expect(upstream.closed).toBe(0);
    await closeTracked(app);
    expect(upstream.closed).toBe(1);
  });

  it("stops watching when watch is false, but an explicit reloadConfig still works", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.yaml");
    writeConfig(file, { keys: ["sk-old"], modelNames: ["gpt-old"] });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(file, { upstream, watch: false, watchIntervalMs: 30 });
    await waitForModels(app, "sk-old", ["gpt-old"], 1500);

    writeConfig(file, { keys: ["sk-new"], modelNames: ["gpt-new"] });
    await sleep(300);
    const stale = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: "Bearer sk-new" },
    });
    expect(stale.statusCode).toBe(200);
    expect((stale.json() as { data: Array<{ id: string }> }).data.map((item) => item.id)).toEqual(["gpt-old"]);
    expect(upstream.updatedConfigs).toHaveLength(0);

    await (app as ReloadableApp).reloadConfig();
    await waitForModels(app, "sk-new", ["gpt-new"], 1000);
    expect(upstream.updatedConfigs).toHaveLength(1);
  });

  it("stops the watcher on app.close so later file changes do not reload", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "config.yaml");
    writeConfig(file, { keys: ["sk-old"], modelNames: ["gpt-old"] });
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(file, { upstream, watchIntervalMs: 30 });
    await waitForModels(app, "sk-old", ["gpt-old"], 1500);
    await closeTracked(app);
    expect(upstream.closed).toBe(1);

    writeConfig(file, { keys: ["sk-after-close"], modelNames: ["gpt-after-close"] });
    await sleep(250);
    expect(upstream.updatedConfigs).toHaveLength(0);
    expect(upstream.closed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// CLI (in-process paths that do not start a server)
// ---------------------------------------------------------------------------

function captureStd(stream: "stdout" | "stderr"): { text(): string } {
  const chunks: string[] = [];
  const target = stream === "stdout" ? process.stdout : process.stderr;
  vi.spyOn(target, "write").mockImplementation(
    ((chunk: unknown): boolean => {
      chunks.push(
        typeof chunk === "string"
          ? chunk
          : Buffer.from(chunk as Uint8Array).toString("utf8"),
      );
      return true;
    }) as never,
  );
  return { text: () => chunks.join("") };
}

describe("CLI argument handling", () => {
  it("prints usage with --config and returns 0 for --help", async () => {
    const stdout = captureStd("stdout");
    const code = await runCli(["--help"]);
    expect(code).toBe(0);
    expect(stdout.text()).toContain("--config");
  });

  it("returns 2 for a missing or invalid --config option", async () => {
    const stderr = captureStd("stderr");
    const missingFlag = await runCli([]);
    const missingValue = await runCli(["--config"]);
    const unknown = await runCli(["--bogus"]);
    expect(missingFlag).toBe(2);
    expect(missingValue).toBe(2);
    expect(unknown).toBe(2);
    expect(stderr.text()).toContain("--config");
  });

  it("returns 2 with a clear Configuration error for a missing config file", async () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "does-not-exist.yaml");
    const stderr = captureStd("stderr");
    const code = await runCli(["--config", missing]);
    expect(code).toBe(2);
    const text = stderr.text();
    expect(text).toContain("Configuration error:");
    expect(text).not.toContain("Traceback");
    expect(text).not.toMatch(/\n\s+at /);
  });

  it("returns 2 for an invalid YAML config", async () => {
    const dir = makeTempDir();
    const bad = path.join(dir, "bad.yaml");
    writeFileSync(bad, "server:\n  port: [\n", "utf8");
    const stderr = captureStd("stderr");
    const code = await runCli(["--config", bad]);
    expect(code).toBe(2);
    expect(stderr.text()).toContain("Configuration error:");
  });
});

// ---------------------------------------------------------------------------
// Real protocol modules
// ---------------------------------------------------------------------------

describe.skipIf(!hasRealRequest)("real request translation through the app", () => {
  const realRequestErrorCases: Array<[string, Record<string, unknown>]> = [
    ["empty model", { model: "", input: "hi" }],
    ["stream not bool", { model: "gpt-test", input: "hi", stream: "yes" }],
    ["background", { model: "gpt-test", input: "hi", background: true }],
    ["previous response id", { model: "gpt-test", input: "hi", previous_response_id: "resp_prev" }],
    ["unknown input item", { model: "gpt-test", input: [{ type: "item_reference", id: "x" }] }],
    ["unknown role", { model: "gpt-test", input: [{ type: "message", role: "tool", content: "x" }] }],
    [
      "unsupported content part",
      {
        model: "gpt-test",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_file", file_id: "file_x" }],
          },
        ],
      },
    ],
    ["unknown tool choice", { model: "gpt-test", input: "hi", tool_choice: "bogus" }],
  ];

  it.each(realRequestErrorCases)(
    "maps a real translateRequest error to 400: %s",
    async (_label, body) => {
      const upstream = new FakeUpstream(new FakeOpened(iterate([])));
      const app = makeApp(makeConfig(), { upstream, watch: false });
      const res = await app.inject({
        method: "POST",
        url: "/v1/responses",
        payload: JSON.stringify(body),
        headers: { ...AUTH, "content-type": "application/json" },
      });
      const error = expectInjectEnvelope(res, {
        status: 400,
        errorType: "invalid_request_error",
      });
      expect(error.param).not.toBeNull();
      expect(headerValue(res.headers, "content-type")).not.toContain("text/event-stream");
      expect(upstream.plans).toHaveLength(0);
    },
  );

  it("translates a valid request and reaches the upstream with the expected plan", async () => {
    const collected = {
      id: "resp_fake",
      object: "response",
      status: "completed",
      output: [],
    };
    vi.spyOn(protocolAdapters, "collectResponse").mockResolvedValue(collected);
    const upstream = new FakeUpstream(new FakeOpened(iterate([])));
    const app = makeApp(makeConfig(), { upstream, watch: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({
        model: "gpt-test",
        input: "hello",
        instructions: "be brief",
        max_output_tokens: 32,
      }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(collected);
    expect(upstream.plans).toHaveLength(1);
    const plan = upstream.plans[0]!;
    expect(plan.model).toBe("gpt-test");
    expect(plan.stream).toBe(false);
    expect(plan.maxOutputTokens).toBe(32);
    expect(plan.chatPayload.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hello" },
    ]);
  });
});

describe.skipIf(!hasRealStream)("real stream translation through the app", () => {
  it("returns a real collected response and closes opened", async () => {
    const chunks: ChatChunk[] = [
      chunk({ contentDelta: "Hi " }),
      chunk({ contentDelta: "there" }),
      chunk({ finishReason: "stop" }),
      chunk({ usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }),
    ];
    const tracker: Tracker = {};
    const opened = new FakeOpened(trackedChunks(chunks, tracker), "chan-collect");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream, watch: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(200);
    expect(headerValue(res.headers, "content-type").startsWith("application/json")).toBe(true);
    const body = res.json() as Record<string, any>;
    expect(body.id).toMatch(/^resp_/);
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output[0].type).toBe("message");
    expect(body.output[0].content[0].text).toBe("Hi there");
    expect(body.usage.input_tokens).toBe(4);
    expect(body.usage.output_tokens).toBe(2);
    expect(body.usage.total_tokens).toBe(6);
    expect(opened.closeCount).toBe(1);
    expect(tracker.closed).toBe(true);
  });

  it("turns a real upstream stream failure into a single response.failed event", async () => {
    async function* failingChunks(): AsyncGenerator<ChatChunk> {
      yield chunk({ contentDelta: "partial" });
      throw new UpstreamError("connection dropped", {
        statusCode: 502,
        code: "upstream_unavailable",
      });
    }
    const opened = new FakeOpened(failingChunks(), "chan-fail");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream, watch: false });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const parsed = parseSse(await res.text());
    const events = parsed.map((frame) => frame.data);
    expect(events.map((event) => event.sequence_number)).toEqual(
      events.map((_event, index) => index),
    );
    const last = events.at(-1)!;
    expect(last.type).toBe("response.failed");
    expect(last.response.error.code).toBe("upstream_stream_error");
    expect(
      events.filter((event) => event.type === "response.completed" || event.type === "response.failed"),
    ).toHaveLength(1);
    expect(opened.closeCount).toBe(1);
    expect(upstream.closed).toBe(0);
  });

  it("returns 502 JSON for a real collectResponse failure and closes opened", async () => {
    async function* failingChunks(): AsyncGenerator<ChatChunk> {
      yield chunk({ contentDelta: "partial" });
      throw new UpstreamError("upstream stream failed", {
        statusCode: 502,
        code: "upstream_unavailable",
      });
    }
    const opened = new FakeOpened(failingChunks(), "chan-collect-fail");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream, watch: false });
    const res = await app.inject({
      method: "POST",
      url: "/v1/responses",
      payload: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
      headers: { ...AUTH, "content-type": "application/json" },
    });
    expectInjectEnvelope(res, {
      status: 502,
      code: "upstream_stream_error",
      errorType: "server_error",
    });
    expect(headerValue(res.headers, "content-type").startsWith("application/json")).toBe(true);
    expect(headerValue(res.headers, "content-type")).not.toContain("text/event-stream");
    expect(opened.closeCount).toBe(1);
    expect(upstream.closed).toBe(0);
  });
});

describe.skipIf(!(hasRealRequest && hasRealStream))("real request + stream full stack", () => {
  it("streams a Chinese text response after the real request translation", async () => {
    const chunks: ChatChunk[] = [
      chunk({ contentDelta: "你好" }),
      chunk({ finishReason: "stop" }),
      chunk({ usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }),
    ];
    const opened = new FakeOpened(iterate(chunks), "chan-full");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream, watch: false });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-test", input: "打个招呼", stream: true }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const parsed = parseSse(text);
    const events = parsed.map((frame) => frame.data);
    expect(events.map((event) => event.sequence_number)).toEqual(
      events.map((_event, index) => index),
    );
    expect(events[0]!.type).toBe("response.created");
    expect(events.at(-1)!.type).toBe("response.completed");
    expect(
      events.filter((event) => event.type === "response.completed" || event.type === "response.failed"),
    ).toHaveLength(1);
    const final = events.at(-1)!.response;
    expect(final.output[0].content[0].text).toBe("你好");
    expect(final.model).toBe("gpt-test");
    expect(upstream.plans).toHaveLength(1);
    expect(upstream.plans[0]!.chatPayload.messages).toEqual([
      { role: "user", content: "打个招呼" },
    ]);
    expect(text).toContain("你好");
    expect(opened.closeCount).toBe(1);
  });

  it("streams text and function-call events end to end", async () => {
    const chunks: ChatChunk[] = [
      chunk({ contentDelta: "Hello " }),
      chunk({ contentDelta: "世界" }),
      chunk({
        toolCallDeltas: [
          { index: 0, id: "call_abc", name: "get_weather", argumentsDelta: '{"city":' },
        ],
      }),
      chunk({
        toolCallDeltas: [{ index: 0, id: null, name: null, argumentsDelta: '"北京"}' }],
        finishReason: "tool_calls",
      }),
      chunk({ usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }),
    ];
    const tracker: Tracker = {};
    const opened = new FakeOpened(trackedChunks(chunks, tracker), "chan-real");
    const upstream = new FakeUpstream(opened);
    const app = makeApp(makeConfig(), { upstream, watch: false });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-test",
        input: "weather?",
        stream: true,
        tools: [
          {
            type: "function",
            name: "get_weather",
            description: "Get weather",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const text = await res.text();
    const parsed = parseSse(text);
    const events = parsed.map((frame) => frame.data);
    expect(events.map((event) => event.sequence_number)).toEqual(
      events.map((_event, index) => index),
    );
    expect(events[0]!.type).toBe("response.created");
    expect(events[1]!.type).toBe("response.in_progress");
    expect(events.at(-1)!.type).toBe("response.completed");
    expect(
      events.filter((event) => event.type === "response.completed" || event.type === "response.failed"),
    ).toHaveLength(1);
    const textDeltas = events
      .filter((event) => event.type === "response.output_text.delta")
      .map((event) => String(event.delta))
      .join("");
    expect(textDeltas).toBe("Hello 世界");
    expect(events.some((event) => event.type === "response.function_call_arguments.delta")).toBe(
      true,
    );
    const final = events.at(-1)!.response;
    expect(final.id).toBe(events[0]!.response.id);
    expect(final.status).toBe("completed");
    expect(final.output.map((item: any) => item.type)).toEqual(["message", "function_call"]);
    expect(final.output[0].content[0].text).toBe("Hello 世界");
    const functionCall = final.output[1];
    expect(functionCall.name).toBe("get_weather");
    expect(functionCall.arguments).toBe('{"city":"北京"}');
    expect(functionCall.call_id).toBe("call_abc");
    expect(final.usage.input_tokens).toBe(3);
    expect(final.usage.output_tokens).toBe(5);
    expect(final.usage.total_tokens).toBe(8);
    expect(text).toContain("Hello 世界");
    expect(opened.closeCount).toBe(1);
    expect(tracker.closed).toBe(true);
    expect(upstream.closed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// CLI process: startup, hot reload logs and listener stability
// ---------------------------------------------------------------------------

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      const body = await res.text();
      if (res.status === 200) {
        expect(body).toContain("ok");
        return;
      }
      last = res.status;
    } catch (error) {
      last = error;
    }
    await sleep(50);
  }
  throw new Error(`gateway at ${url} was not ready within ${timeoutMs}ms: ${String(last)}`);
}

async function waitForText(
  read: () => string,
  needle: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (read().includes(needle)) return;
    await sleep(50);
  }
  throw new Error(`log output did not contain ${JSON.stringify(needle)} within ${timeoutMs}ms`);
}

describe.skipIf(!canSpawnCli)("CLI process with hot reload", () => {
  it(
    "logs one line per reload, keeps the listener on host/port changes and never logs keys",
    async () => {
      const dir = makeTempDir();
      const file = path.join(dir, "config.yaml");
      const port = await getFreePort();
      const newPort = port >= 65535 ? port - 1 : port + 1;
      writeConfig(file, {
        keys: ["sk-cli-secret"],
        modelNames: ["gpt-cli"],
        host: "127.0.0.1",
        port,
        logLevel: "INFO",
      });

      const child = spawn(process.execPath, [TSX_CLI, "src/index.ts", "--config", file], {
        cwd: PROJECT_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data: string) => {
        stdout += data;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (data: string) => {
        stderr += data;
      });
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });

      try {
        await waitForHttp(`http://127.0.0.1:${port}/healthz`, 15000);

        // Invalid config: one failure log, old config stays active.
        writeFileSync(
          file,
          'server:\n  host: "127.0.0.1"\n  port: 1\n  api_keys:\n    - name: "bad"\n      key: "sk-cli-broken"\nmodels: []\n',
          "utf8",
        );
        await waitForText(() => stdout, "config.reload failed", 10000);
        const stillOld = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(stillOld.status).toBe(200);
        await stillOld.arrayBuffer();

        // Valid config with new key/models and a different port: listener stays.
        writeConfig(file, {
          keys: ["sk-cli-new-secret"],
          modelNames: ["gpt-cli-a", "gpt-cli-b"],
          host: "127.0.0.1",
          port: newPort,
          logLevel: "INFO",
        });
        await waitForText(() => stdout, "config.reload ok generation=2", 10000);
        await waitForText(() => stdout, "host_port_changed=true", 2000);

        const health = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(health.status).toBe(200);
        await health.arrayBuffer();

        const reloadLines = stdout
          .split(/\r?\n/)
          .filter((line) => line.includes("config.reload"));
        expect(reloadLines).toHaveLength(2);
        const combined = stdout + stderr;
        expect(combined).not.toContain("sk-cli-secret");
        expect(combined).not.toContain("sk-cli-new-secret");
        expect(combined).not.toContain("sk-cli-broken");
        expect(combined).not.toContain("sk-upstream-not-used");
      } finally {
        child.kill();
        await Promise.race([exited, sleep(3000)]);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    },
    30_000,
  );

  it(
    "applies a reloaded log_level to new requests",
    async () => {
      const dir = makeTempDir();
      const file = path.join(dir, "config.yaml");
      const port = await getFreePort();
      writeConfig(file, {
        keys: ["sk-level-key"],
        modelNames: ["gpt-level"],
        host: "127.0.0.1",
        port,
        logLevel: "ERROR",
      });

      const child = spawn(process.execPath, [TSX_CLI, "src/index.ts", "--config", file], {
        cwd: PROJECT_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (data: string) => {
        stdout += data;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (data: string) => {
        stderr += data;
      });
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });

      try {
        // Health check succeeds while INFO request logging is suppressed.
        await waitForHttp(`http://127.0.0.1:${port}/healthz`, 15000);
        await sleep(150);
        expect(stdout).not.toContain("incoming request");

        // Raise the level to INFO; the success line itself must now be visible
        // and subsequent requests must be logged.
        writeConfig(file, {
          keys: ["sk-level-key"],
          modelNames: ["gpt-level-a", "gpt-level-b"],
          host: "127.0.0.1",
          port,
          logLevel: "INFO",
        });
        await waitForText(() => stdout, "config.reload ok generation=2", 10000);
        const health = await fetch(`http://127.0.0.1:${port}/healthz`);
        expect(health.status).toBe(200);
        await health.arrayBuffer();
        await waitForText(() => stdout, "incoming request", 3000);
        expect(stdout + stderr).not.toContain("sk-level-key");
      } finally {
        child.kill();
        await Promise.race([exited, sleep(3000)]);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    },
    30_000,
  );
});
