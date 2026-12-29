/**
 * Shared helpers for TypeScript integration tests: YAML config builders,
 * Responses API request builders, gateways that launch the real Fastify app on
 * an ephemeral port, and OpenAI error-envelope assertions.
 *
 * Shared by the integration suites; keeps temp configs and servers isolated.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { FastifyInstance } from "fastify";
import { onTestFinished } from "vitest";
import { createApp } from "../../src/app.js";

export const DEFAULT_API_KEY = "sk-gateway-test-key";
export const DEFAULT_MODEL = "test-model";
export const DEFAULT_UPSTREAM_MODEL = "mock-upstream-model";

export type ChannelInput = Record<string, any>;
export interface ModelInput {
  name: string;
  channels: ChannelInput[];
}

export function makeChannel(baseUrl: string, overrides: ChannelInput = {}): ChannelInput {
  const channel: ChannelInput = {
    id: "primary",
    base_url: baseUrl,
    api_key: "sk-upstream-primary",
    upstream_model: DEFAULT_UPSTREAM_MODEL,
    priority: 0,
    weight: 1,
    enabled: true,
    auth_header: "Authorization",
    auth_prefix: "Bearer ",
    connect_timeout_sec: 5,
    first_byte_timeout_sec: 10,
    idle_timeout_sec: 10,
    include_usage: true,
    max_tokens_field: "max_tokens",
    reasoning_field: "reasoning_content",
    extra_headers: {},
    extra_body: {},
  };
  Object.assign(channel, overrides);
  return channel;
}

export interface BuildConfigOptions {
  models?: ModelInput[];
  model?: string;
  apiKey?: string;
  logLevel?: string;
  host?: string;
  port?: number;
}

export function buildConfig(channels: ChannelInput[] | null = null, options: BuildConfigOptions = {}): Record<string, any> {
  const {
    models: modelsOption,
    model = DEFAULT_MODEL,
    apiKey = DEFAULT_API_KEY,
    logLevel = "WARNING",
    host = "127.0.0.1",
    port = 18080,
  } = options;
  const models: ModelInput[] = modelsOption ?? [{ name: model, channels: [...(channels ?? [])] }];
  return {
    server: {
      host,
      port,
      log_level: logLevel,
      api_keys: [{ name: "tests", key: apiKey }],
    },
    models,
  };
}

export async function writeConfig(
  path: string,
  channels: ChannelInput[] | null = null,
  options: BuildConfigOptions = {},
): Promise<string> {
  await writeFile(path, stringifyYaml(buildConfig(channels, options)), "utf8");
  return path;
}

// ---------------------------------------------------------------------------
// Downstream (Responses API) request builders
// ---------------------------------------------------------------------------

export function userMessage(text: string): Record<string, any> {
  return { role: "user", content: [{ type: "input_text", text }] };
}

export interface MakeRequestOptions {
  model?: string;
  stream?: boolean | null;
  tools?: unknown[] | null;
  input?: unknown;
  instructions?: string | null;
  [key: string]: unknown;
}

export function makeRequest(prompt = "Say hi", options: MakeRequestOptions = {}): Record<string, any> {
  const {
    model = DEFAULT_MODEL,
    stream = false,
    tools,
    input,
    instructions,
    ...extra
  } = options;
  const body: Record<string, any> = {
    model,
    input: input === undefined || input === null ? [userMessage(prompt)] : input,
  };
  if (stream !== null && stream !== undefined) body.stream = stream;
  if (tools !== undefined && tools !== null) body.tools = tools;
  if (instructions !== undefined && instructions !== null) body.instructions = instructions;
  Object.assign(body, extra);
  return body;
}

export const FUNCTION_TOOL: Record<string, any> = {
  type: "function",
  name: "exec_command",
  description: "Run a command in the local shell.",
  parameters: {
    type: "object",
    properties: { cmd: { type: "string" } },
    required: ["cmd"],
  },
};

export const CUSTOM_TOOL: Record<string, any> = {
  type: "custom",
  name: "apply_patch",
  description: "Apply a freeform patch to the workspace.",
};

export const NAMESPACE_TOOL: Record<string, any> = {
  type: "namespace",
  name: "goals",
  description: "Goal management tools.",
  tools: [
    {
      type: "function",
      name: "get_goal",
      description: "Return the current goal.",
      parameters: { type: "object", properties: {} },
    },
  ],
};

// ---------------------------------------------------------------------------
// Envelope / field assertions
// ---------------------------------------------------------------------------

/** Fields that Codex / the Responses API may send but that must never reach a Chat upstream. */
export const CODEX_PRIVATE_TOP_LEVEL: ReadonlySet<string> = new Set([
  "input",
  "instructions",
  "store",
  "include",
  "reasoning",
  "prompt_cache_key",
  "client_metadata",
  "metadata",
  "truncation",
  "text",
  "previous_response_id",
  "conversation",
  "background",
  "safety_identifier",
  "service_tier",
  "prompt_cache_retention",
  "max_output_tokens",
]);

/** Assert the gateway-built Chat request contains no Responses/Codex-only top-level fields. */
export function assertNoCodexFields(chatBody: Record<string, any>): void {
  if (typeof chatBody !== "object" || chatBody === null || Array.isArray(chatBody)) {
    throw new Error(`chat request body is not an object: ${JSON.stringify(chatBody)}`);
  }
  const leaked = Object.keys(chatBody)
    .filter((key) => CODEX_PRIVATE_TOP_LEVEL.has(key))
    .sort();
  if (leaked.length > 0) {
    throw new Error(`Responses/Codex-only fields leaked to the Chat upstream: ${leaked.join(", ")}`);
  }
  const allowed = new Set([
    "model",
    "messages",
    "stream",
    "stream_options",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "temperature",
    "top_p",
    "response_format",
    "max_tokens",
    "max_completion_tokens",
  ]);
  const extra = Object.keys(chatBody)
    .filter((key) => !allowed.has(key))
    .sort();
  if (extra.length > 0) {
    throw new Error(`unexpected Chat upstream top-level fields: ${extra.join(", ")}`);
  }
}

export interface GatewayResponse {
  status: number;
  headers: Headers;
  text: string;
  json(): any;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Assert an OpenAI-style HTTP error envelope and return its `error` object.
 */
export function assertErrorEnvelope(
  response: GatewayResponse,
  status: number,
  options: { code?: string; errorType?: string; param?: unknown } = {},
): Record<string, any> {
  if (response.status !== status) {
    throw new Error(`expected HTTP ${status}, got ${response.status}: ${response.text.slice(0, 400)}`);
  }
  let body: unknown;
  try {
    body = response.json();
  } catch {
    throw new Error(`error response is not JSON: ${JSON.stringify(response.text.slice(0, 400))}`);
  }
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !("error" in body)) {
    throw new Error(`unexpected error envelope keys: ${JSON.stringify(body)}`);
  }
  const error = body.error;
  if (!isPlainObject(error)) throw new Error(`error field is not an object: ${JSON.stringify(error)}`);
  const keys = Object.keys(error).sort().join(",");
  if (keys !== "code,message,param,type") {
    throw new Error(`unexpected error fields: ${JSON.stringify(error)}`);
  }
  if (typeof error.message !== "string" || error.message.length === 0) {
    throw new Error(`error.message must be a non-empty string: ${JSON.stringify(error)}`);
  }
  if (typeof error.type !== "string" || error.type.length === 0) {
    throw new Error(`error.type must be a non-empty string: ${JSON.stringify(error)}`);
  }
  if (typeof error.code !== "string" || error.code.length === 0) {
    throw new Error(`error.code must be a non-empty string: ${JSON.stringify(error)}`);
  }
  if (options.code !== undefined && error.code !== options.code) {
    throw new Error(`expected error code ${JSON.stringify(options.code)}, got ${JSON.stringify(error.code)}: ${JSON.stringify(error)}`);
  }
  if (options.errorType !== undefined && error.type !== options.errorType) {
    throw new Error(`expected error type ${JSON.stringify(options.errorType)}, got ${JSON.stringify(error.type)}: ${JSON.stringify(error)}`);
  }
  if (Object.prototype.hasOwnProperty.call(options, "param") && error.param !== options.param) {
    throw new Error(`expected error param ${JSON.stringify(options.param)}, got ${JSON.stringify(error.param)}: ${JSON.stringify(error)}`);
  }
  return error;
}

// ---------------------------------------------------------------------------
// Gateway handle
// ---------------------------------------------------------------------------

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

export class Gateway {
  readonly app: FastifyInstance;
  readonly configPath: string;
  readonly baseUrl: string;

  private closed = false;

  constructor(app: FastifyInstance, configPath: string, baseUrl: string) {
    this.app = app;
    this.configPath = configPath;
    this.baseUrl = baseUrl;
  }

  static auth(key: string = DEFAULT_API_KEY): Record<string, string> {
    return { Authorization: `Bearer ${key}` };
  }

  /** Raw fetch against the gateway (for streaming/disconnect tests). */
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, init);
  }

  async request(
    method: string,
    path: string,
    options: { headers?: Record<string, string>; body?: unknown; rawBody?: string } = {},
  ): Promise<GatewayResponse> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    let body: string | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
      if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/json";
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      if (!hasHeader(headers, "content-type")) headers["Content-Type"] = "application/json";
    }
    const response = await fetch(`${this.baseUrl}${path}`, { method, headers, body });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      json: () => JSON.parse(text),
    };
  }

  get(path: string, options: { headers?: Record<string, string> } = {}): Promise<GatewayResponse> {
    return this.request("GET", path, options);
  }

  post(
    path: string,
    body: unknown,
    options: { headers?: Record<string, string> } = {},
  ): Promise<GatewayResponse> {
    return this.request("POST", path, { headers: options.headers, body });
  }

  postRaw(
    path: string,
    rawBody: string,
    options: { headers?: Record<string, string> } = {},
  ): Promise<GatewayResponse> {
    return this.request("POST", path, { headers: options.headers, rawBody });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.app.close();
    } finally {
      const configDir = this.configPath.replace(/[\\/][^\\/]+$/, "");
      await rm(configDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export interface GatewayOptions extends BuildConfigOptions {
  channels?: ChannelInput[] | null;
  /** Hot-reload toggle passed through to `createApp` (string paths default to true there). */
  watch?: boolean;
  /** Poll interval in milliseconds for hot reload. */
  watchIntervalMs?: number;
}

/**
 * Build and start a real Fastify gateway (real config/router/upstream/request/
 * stream) listening on an ephemeral 127.0.0.1 port. Automatically closed when
 * the current test finishes.
 */
export async function startGateway(options: GatewayOptions = {}): Promise<Gateway> {
  const tmpDir = await mkdtemp(join(tmpdir(), "chat2responses-it-"));
  const configPath = join(tmpDir, "gateway-config.yaml");
  await writeConfig(configPath, options.channels ?? null, {
    models: options.models,
    model: options.model,
    apiKey: options.apiKey,
    logLevel: options.logLevel,
    host: options.host,
    port: options.port,
  });

  let app: FastifyInstance | undefined;
  try {
    app = createApp(configPath, {
      logger: false,
      ...(options.watch !== undefined ? { watch: options.watch } : {}),
      ...(options.watchIntervalMs !== undefined ? { watchIntervalMs: options.watchIntervalMs } : {}),
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error(`gateway did not bind to a TCP port: ${JSON.stringify(address)}`);
    }
    const gateway = new Gateway(app, configPath, `http://127.0.0.1:${address.port}`);
    onTestFinished(async () => {
      await gateway.close();
    });
    return gateway;
  } catch (error) {
    if (app) {
      try {
        await app.close();
      } catch {
        // ignore
      }
    }
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
