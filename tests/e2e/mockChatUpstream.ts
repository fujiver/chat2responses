#!/usr/bin/env node
/**
 * Standalone mock OpenAI Chat Completions SSE upstream for real Codex E2E runs.
 *
 * Run it directly (no build step needed):
 *
 *   npx tsx tests/e2e/mockChatUpstream.ts --host 127.0.0.1 --port 18090 \
 *       --scenario function_tool --record-file requests.jsonl \
 *       --api-key sk-mock-upstream-key
 *
 * It serves `POST /v1/chat/completions` (and `GET /healthz`), speaks plain
 * OpenAI Chat Completions SSE and records every received request as one JSON
 * line in the record file (including a synthetic `action` field describing what
 * the scenario decided to do).
 *
 * Scenarios
 * ---------
 * `text`
 *     Always answers with the final text `E2E_TEXT_OK`.
 * `function_tool`
 *     First request (no `role=tool` message yet) asks for a function tool call
 *     (`exec_command` when the client offers it, otherwise the first
 *     non-namespaced non-custom function tool). Once a `role=tool` message is
 *     present it answers `E2E_FUNCTION_TOOL_OK`.
 * `namespace_tool`
 *     First request calls the flattened namespace tool `goals__get_goal` (or
 *     the first flattened name containing `__`). If the request has no
 *     namespace tool at all it answers `E2E_NAMESPACE_TOOL_UNAVAILABLE` and
 *     records `action=namespace_tool_unavailable` so the runner can report a
 *     skip. Once the tool result is present it answers `E2E_NAMESPACE_TOOL_OK`.
 * `mixed`
 *     Calls a namespace tool first (when offered), then a function tool, then
 *     answers `E2E_MIXED_OK`.
 * `custom_tool` (optional)
 *     Chat Completions has no `custom` tool type: the gateway flattens a
 *     Responses custom tool into a function tool with the custom wrapper schema
 *     (`properties.input` string, `required: ["input"]`, fixed description) and
 *     its Chat function name. The mock looks for a function tool named `exec`
 *     (or `<namespace>__exec`), then for the first function tool carrying the
 *     custom wrapper schema. When none is found it records `action=skip` and
 *     answers `E2E_CUSTOM_TOOL_UNAVAILABLE` so the runner skips. Otherwise the
 *     first round returns a tool call whose arguments are
 *     `{"input":"text(\"E2E_CUSTOM_OK\")"}`; the second round requires the
 *     `role=tool` message to be plain text containing `E2E_CUSTOM_OK` (not a
 *     JSON part array) and then answers `E2E_CUSTOM_TOOL_OK`.
 */
import {
  appendFileSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Scenario =
  | "text"
  | "function_tool"
  | "namespace_tool"
  | "mixed"
  | "custom_tool";

export const SCENARIOS: readonly Scenario[] = [
  "text",
  "function_tool",
  "namespace_tool",
  "mixed",
  "custom_tool",
];

export const FINAL_TEXT: Record<Scenario, string> = {
  text: "E2E_TEXT_OK",
  function_tool: "E2E_FUNCTION_TOOL_OK",
  namespace_tool: "E2E_NAMESPACE_TOOL_OK",
  mixed: "E2E_MIXED_OK",
  custom_tool: "E2E_CUSTOM_TOOL_OK",
};

export const UNAVAILABLE_TEXT = {
  function_tool: "E2E_FUNCTION_TOOL_UNAVAILABLE",
  namespace_tool: "E2E_NAMESPACE_TOOL_UNAVAILABLE",
  custom_tool: "E2E_CUSTOM_TOOL_UNAVAILABLE",
} as const;

/** Marker that the custom tool call asks Codex to produce and echo back. */
export const CUSTOM_RESULT_MARKER = "E2E_CUSTOM_OK";
/** Minimal JavaScript passed as the `exec` custom tool's raw input. */
export const CUSTOM_TOOL_INPUT_JS = `text("${CUSTOM_RESULT_MARKER}")`;
/** Chat `function.arguments` for the flattened custom tool. */
export const CUSTOM_TOOL_ARGUMENTS = JSON.stringify({ input: CUSTOM_TOOL_INPUT_JS });
/** Fixed description used by the gateway when flattening a custom tool. */
export const CUSTOM_WRAPPER_DESCRIPTION = "Raw input for this custom tool.";
/** Final text used when the custom tool result failed the plain-text checks. */
export const CUSTOM_INVALID_RESULT_TEXT = "E2E_CUSTOM_TOOL_INVALID_RESULT";

export const UPSTREAM_MODEL = "e2e-mock-model";

const CHAT_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const SSE_CHUNK_DELAY_MS = 5;

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

// ---------------------------------------------------------------------------
// Chat chunk builders (OpenAI Chat Completions streaming format)
// ---------------------------------------------------------------------------

/** OpenAI `function` tool objects from a Chat request body (in request order). */
export function chatFunctionTools(body: JsonObject): JsonObject[] {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const result: JsonObject[] = [];
  for (const tool of tools) {
    if (isRecord(tool) && tool.type === "function" && isRecord(tool.function)) {
      result.push(tool.function);
    }
  }
  return result;
}

/** Valid Chat function names declared by a Chat request body. */
export function chatToolNames(body: JsonObject): string[] {
  const names: string[] = [];
  for (const functionTool of chatFunctionTools(body)) {
    const name = functionTool.name;
    if (typeof name === "string" && name.length > 0) names.push(name);
  }
  return names;
}

function chunk(
  delta: JsonObject,
  finishReason: string | null = null,
  chunkId = "chatcmpl-e2e",
): JsonObject {
  return {
    id: chunkId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: UPSTREAM_MODEL,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(chunkId = "chatcmpl-e2e"): JsonObject {
  return {
    id: chunkId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: UPSTREAM_MODEL,
    choices: [],
    usage: {
      prompt_tokens: 42,
      completion_tokens: 7,
      total_tokens: 49,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

function textChunks(text: string): JsonObject[] {
  const middle = Math.max(1, Math.floor(text.length / 2));
  return [
    chunk({ role: "assistant" }),
    chunk({ content: text.slice(0, middle) }),
    chunk({ content: text.slice(middle) }),
    chunk({}, "stop"),
    usageChunk(),
  ];
}

function toolCallChunks(call: PlannedCall): JsonObject[] {
  return [
    chunk({ role: "assistant" }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        },
      ],
    }),
    chunk({}, "tool_calls"),
    usageChunk(),
  ];
}

// ---------------------------------------------------------------------------
// Tool selection from the (already flattened) Chat request
// ---------------------------------------------------------------------------

/**
 * True when `parameters` matches the fixed schema the gateway emits for
 * Responses custom tools:
 * `{"type":"object","properties":{"input":{"type":"string","description":"Raw input for this custom tool."}},"required":["input"],"additionalProperties":false}`.
 */
function hasCustomWrapperParameters(parameters: unknown): boolean {
  if (!isRecord(parameters)) return false;
  const properties = parameters.properties;
  if (!isRecord(properties)) return false;
  const keys = Object.keys(properties);
  if (keys.length !== 1 || keys[0] !== "input") return false;
  const input = properties.input;
  if (!isRecord(input) || input.type !== "string") return false;
  if (input.description !== CUSTOM_WRAPPER_DESCRIPTION) return false;
  const required = parameters.required;
  return Array.isArray(required) && required.includes("input");
}

/**
 * Infer whether a flattened Chat function tool came from a Responses custom
 * tool. Chat requests carry no tool-kind marker, so this uses the known Codex
 * `exec` tool name first and the gateway's fixed custom wrapper schema second.
 */
export function isCustomToolFunction(functionTool: JsonObject): boolean {
  const name = functionTool.name;
  if (typeof name === "string" && (name === "exec" || name.endsWith("__exec"))) {
    return true;
  }
  return hasCustomWrapperParameters(functionTool.parameters);
}

function functionToolNamed(body: JsonObject, name: string): JsonObject {
  const found = chatFunctionTools(body).find((fn) => fn.name === name);
  if (!found) throw new Error(`declared tool ${name} disappeared from request`);
  return found;
}

function selectFunctionTool(body: JsonObject): JsonObject | null {
  const candidates = chatFunctionTools(body).filter(
    (fn) =>
      typeof fn.name === "string" &&
      fn.name.length > 0 &&
      CHAT_TOOL_NAME_RE.test(fn.name) &&
      !isCustomToolFunction(fn),
  );
  return (
    candidates.find((fn) => fn.name === "exec_command") ??
    candidates.find((fn) => !String(fn.name).includes("__")) ??
    null
  );
}

function selectNamespaceTool(body: JsonObject): JsonObject | null {
  const candidates = chatFunctionTools(body).filter(
    (fn) => typeof fn.name === "string" && fn.name.includes("__"),
  );
  return (
    candidates.find((fn) => fn.name === "goals__get_goal") ??
    candidates.find((fn) => !isCustomToolFunction(fn)) ??
    candidates[0] ??
    null
  );
}

function selectCustomTool(body: JsonObject): JsonObject | null {
  const candidates = chatFunctionTools(body).filter(
    (fn) => typeof fn.name === "string" && fn.name.length > 0,
  );
  return (
    candidates.find((fn) => fn.name === "exec") ??
    candidates.find((fn) => String(fn.name).endsWith("__exec")) ??
    candidates.find((fn) => hasCustomWrapperParameters(fn.parameters)) ??
    null
  );
}

/** Arguments that satisfy the function's likely JSON schema (same as old mock). */
function argumentsFor(functionTool: JsonObject): string {
  const parameters = isRecord(functionTool.parameters) ? functionTool.parameters : {};
  const properties = isRecord(parameters.properties) ? parameters.properties : {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  if (Object.hasOwn(properties, "cmd")) {
    const cmdSchema = isRecord(properties.cmd) ? properties.cmd : {};
    return JSON.stringify({ cmd: cmdSchema.type === "array" ? ["echo", "e2e"] : "echo e2e" });
  }
  const args: JsonObject = {};
  for (const field of required) {
    if (typeof field !== "string") continue;
    const rawSchema = properties[field];
    const schema = isRecord(rawSchema) ? rawSchema : {};
    const kind = schema.type;
    if (kind === "string") args[field] = "e2e";
    else if (kind === "integer" || kind === "number") args[field] = 1;
    else if (kind === "boolean") args[field] = true;
    else if (kind === "array") args[field] = [];
    else if (kind === "object") args[field] = {};
  }
  return JSON.stringify(args);
}

// ---------------------------------------------------------------------------
// Scenario logic
// ---------------------------------------------------------------------------

function sanitizeMessages(body: JsonObject): JsonObject[] {
  const raw = Array.isArray(body.messages) ? body.messages : [];
  return raw
    .filter(isRecord)
    .filter((message) =>
      ["system", "developer", "user", "assistant", "tool"].includes(
        typeof message.role === "string" ? message.role : "",
      ),
    );
}

function calledToolNames(messages: JsonObject[]): string[] {
  const called: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (!isRecord(call)) continue;
      const functionTool = isRecord(call.function) ? call.function : {};
      if (typeof functionTool.name === "string") called.push(functionTool.name);
    }
  }
  return called;
}

function looksLikeJsonPartArray(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith("[")) return false;
  try {
    return Array.isArray(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

export interface PlannedCall {
  id: string;
  name: string;
  arguments: string;
}

export interface MockPlan {
  action: string;
  chunks: JsonObject[];
  call?: PlannedCall;
  note?: string;
}

function toolCallPlan(call: PlannedCall): MockPlan {
  return {
    action: `tool_call:${call.name}`,
    call,
    chunks: toolCallChunks(call),
  };
}

/** Decide what to answer for one Chat request (pure function, exported for tests). */
export function planResponse(scenario: Scenario, body: JsonObject): MockPlan {
  const messages = sanitizeMessages(body);
  const toolMessages = messages.filter((message) => message.role === "tool");
  const names = chatToolNames(body);
  const functionTool = selectFunctionTool(body);
  const functionName = typeof functionTool?.name === "string" ? functionTool.name : null;
  const namespaceTool = selectNamespaceTool(body);
  const namespaceName =
    typeof namespaceTool?.name === "string" ? namespaceTool.name : null;
  const customTool = selectCustomTool(body);
  const customName = typeof customTool?.name === "string" ? customTool.name : null;

  switch (scenario) {
    case "text":
      return { action: "final_text", chunks: textChunks(FINAL_TEXT.text) };

    case "function_tool": {
      if (functionName === null || functionTool === null) {
        return {
          action: "function_tool_unavailable",
          chunks: textChunks(UNAVAILABLE_TEXT.function_tool),
          note: "no non-namespaced function tool found in request tools",
        };
      }
      if (toolMessages.length === 0) {
        return toolCallPlan({
          id: "call_e2e_function_1",
          name: functionName,
          arguments: argumentsFor(functionTool),
        });
      }
      return {
        action: "final_text",
        chunks: textChunks(FINAL_TEXT.function_tool),
      };
    }

    case "namespace_tool": {
      if (namespaceName === null || namespaceTool === null) {
        return {
          action: "namespace_tool_unavailable",
          chunks: textChunks(UNAVAILABLE_TEXT.namespace_tool),
          note: "no flattened tool name containing '__' found in request tools",
        };
      }
      if (toolMessages.length === 0) {
        return toolCallPlan({
          id: "call_e2e_namespace_1",
          name: namespaceName,
          arguments: argumentsFor(namespaceTool),
        });
      }
      return {
        action: "final_text",
        chunks: textChunks(FINAL_TEXT.namespace_tool),
      };
    }

    case "mixed": {
      const called = new Set(calledToolNames(messages));
      if (
        namespaceName !== null &&
        namespaceTool !== null &&
        !called.has(namespaceName)
      ) {
        return toolCallPlan({
          id: "call_e2e_mixed_ns_1",
          name: namespaceName,
          arguments: argumentsFor(namespaceTool),
        });
      }
      if (
        functionName !== null &&
        functionTool !== null &&
        !called.has(functionName) &&
        names.includes(functionName)
      ) {
        return toolCallPlan({
          id: "call_e2e_mixed_fn_1",
          name: functionName,
          arguments: argumentsFor(functionTool),
        });
      }
      return { action: "final_text", chunks: textChunks(FINAL_TEXT.mixed) };
    }

    case "custom_tool": {
      if (customName === null || customTool === null) {
        return {
          action: "skip",
          chunks: textChunks(UNAVAILABLE_TEXT.custom_tool),
          note:
            "no custom tool recognized in request tools (expected 'exec'/'<namespace>__exec' or the custom wrapper schema)",
        };
      }
      if (toolMessages.length === 0) {
        return toolCallPlan({
          id: "call_e2e_custom_1",
          name: customName,
          arguments: CUSTOM_TOOL_ARGUMENTS,
        });
      }
      const resultMessage =
        toolMessages.find((message) => message.tool_call_id === "call_e2e_custom_1") ??
        toolMessages[toolMessages.length - 1];
      const content = resultMessage.content;
      if (typeof content !== "string") {
        return {
          action: "custom_tool_result_invalid",
          chunks: textChunks(CUSTOM_INVALID_RESULT_TEXT),
          note: "role=tool content is not a plain string",
        };
      }
      if (looksLikeJsonPartArray(content)) {
        return {
          action: "custom_tool_result_invalid",
          chunks: textChunks(CUSTOM_INVALID_RESULT_TEXT),
          note: "role=tool content is a JSON part array instead of plain text",
        };
      }
      if (!content.includes(CUSTOM_RESULT_MARKER)) {
        return {
          action: "custom_tool_result_missing_marker",
          chunks: textChunks(CUSTOM_INVALID_RESULT_TEXT),
          note: `role=tool content does not contain ${CUSTOM_RESULT_MARKER}: ${JSON.stringify(content.slice(0, 400))}`,
        };
      }
      return {
        action: "final_text",
        chunks: textChunks(FINAL_TEXT.custom_tool),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

interface MockState {
  scenario: Scenario;
  recordFile: string;
  apiKey: string | null;
  requestCount: number;
}

type Logger = (line: string) => void;

function recordRequest(state: MockState, record: JsonObject): void {
  const line = JSON.stringify(record);
  mkdirSync(dirname(state.recordFile), { recursive: true });
  appendFileSync(state.recordFile, `${line}\n`, "utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
    Connection: "close",
  });
  res.end(body);
}

function headersObject(req: IncomingMessage): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") result[key.toLowerCase()] = value;
    else if (Array.isArray(value)) result[key.toLowerCase()] = value.join(", ");
  }
  return result;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) rejectBody(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
      else resolveBody(Buffer.concat(chunks));
    });
    req.on("error", rejectBody);
  });
}

async function streamSse(
  res: ServerResponse,
  chunks: JsonObject[],
  emit: Logger,
): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "close",
  });
  res.flushHeaders();
  let aborted = false;
  res.on("close", () => {
    aborted = true;
  });
  try {
    for (const item of chunks) {
      if (aborted || res.destroyed || res.writableEnded) break;
      res.write(`data: ${JSON.stringify(item)}\n\n`);
      await sleep(SSE_CHUNK_DELAY_MS);
    }
    if (!aborted && !res.destroyed && !res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  } catch (error) {
    emit(`[mock] SSE write failed: ${errorMessage(error)}`);
    res.destroy();
  }
}

async function handleRequest(
  state: MockState,
  req: IncomingMessage,
  res: ServerResponse,
  emit: Logger,
): Promise<void> {
  const rawPath = req.url ?? "/";
  const pathname = rawPath.split("?")[0].replace(/\/+$/, "") || "/";

  if (req.method === "GET") {
    if (pathname === "/healthz" || pathname === "/health") {
      sendJson(res, 200, { status: "ok" });
    } else if (pathname === "/v1/models" || pathname === "/models") {
      sendJson(res, 200, {
        object: "list",
        data: [
          {
            id: UPSTREAM_MODEL,
            object: "model",
            created: 1700000000,
            owned_by: "mock-upstream",
          },
        ],
      });
    } else {
      sendJson(res, 404, {
        error: { message: "not found", type: "invalid_request_error" },
      });
    }
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, {
      error: { message: "method not allowed", type: "invalid_request_error" },
    });
    return;
  }

  let raw: Buffer;
  try {
    raw = await readRequestBody(req);
  } catch (error) {
    recordRequest(state, {
      timestamp: Date.now() / 1000,
      path: rawPath,
      headers: headersObject(req),
      body: null,
      action: "body_too_large",
      call: null,
      note: errorMessage(error),
    });
    sendJson(res, 413, {
      error: { message: "request body too large", type: "invalid_request_error" },
    });
    return;
  }

  const headers = headersObject(req);
  let body: unknown = {};
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      body = null;
    }
  }
  const now = Date.now() / 1000;

  if (!isRecord(body) || !pathname.endsWith("/chat/completions")) {
    recordRequest(state, {
      timestamp: now,
      path: rawPath,
      headers,
      body,
      action: "bad_request",
      call: null,
      note: null,
    });
    sendJson(res, 400, {
      error: {
        message: "expected JSON Chat Completions request",
        type: "invalid_request_error",
      },
    });
    return;
  }

  if (state.apiKey !== null && headers.authorization !== `Bearer ${state.apiKey}`) {
    recordRequest(state, {
      timestamp: now,
      path: rawPath,
      headers,
      body,
      action: "auth_failed",
      call: null,
      note: null,
    });
    emit(
      `[mock] auth_failed headers.authorization=${JSON.stringify(headers.authorization)}`,
    );
    sendJson(res, 401, {
      error: { message: "invalid upstream api key", type: "authentication_error" },
    });
    return;
  }

  let plan: MockPlan;
  try {
    plan = planResponse(state.scenario, body);
  } catch (error) {
    const action = `scenario_error:${errorMessage(error)}`;
    recordRequest(state, {
      timestamp: now,
      path: rawPath,
      headers,
      body,
      action,
      call: null,
      note: null,
    });
    emit(`[mock] scenario error: ${action}`);
    sendJson(res, 500, {
      error: { message: `scenario error: ${errorMessage(error)}`, type: "server_error" },
    });
    return;
  }

  state.requestCount += 1;
  const count = state.requestCount;
  recordRequest(state, {
    timestamp: now,
    path: rawPath,
    headers,
    body,
    action: plan.action,
    call: plan.call ?? null,
    note: plan.note ?? null,
  });
  const messageCount = Array.isArray(body.messages) ? body.messages.length : 0;
  emit(
    `[mock] #${count} action=${plan.action} model=${JSON.stringify(body.model)} messages=${messageCount} tools=${JSON.stringify(chatToolNames(body))}`,
  );

  await streamSse(res, plan.chunks, emit);
}

export interface MockServerOptions {
  scenario: Scenario;
  recordFile: string;
  apiKey?: string | null;
  host?: string;
  port?: number;
  /** Suppress console logging (useful for in-process tests). */
  quiet?: boolean;
}

export interface RunningMock {
  host: string;
  port: number;
  url: string;
  server: Server;
  close(): Promise<void>;
}

/** Start the mock server in-process. Resolves once it is listening. */
export async function startMockServer(
  options: MockServerOptions,
): Promise<RunningMock> {
  const state: MockState = {
    scenario: options.scenario,
    recordFile: options.recordFile,
    apiKey: options.apiKey ?? null,
    requestCount: 0,
  };
  const emit: Logger = options.quiet
    ? () => {}
    : (line) => {
        console.log(line);
      };

  const server = createServer((req, res) => {
    void handleRequest(state, req, res, emit).catch((error) => {
      emit(`[mock] internal error: ${errorMessage(error)}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { message: "mock internal error", type: "server_error" },
        });
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port ?? 18090, options.host ?? "127.0.0.1");
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock server did not report a TCP address");
  }
  return {
    host: address.address,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    server,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) rejectClose(error);
          else resolveClose();
        });
        server.closeAllConnections();
      }),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface MockCliOptions {
  host: string;
  port: number;
  scenario: Scenario;
  recordFile: string;
  apiKey: string | null;
}

const USAGE = `Usage: npx tsx tests/e2e/mockChatUpstream.ts [options]

Options:
  --host HOST             bind address (default: 127.0.0.1; use 0.0.0.0 for Docker)
  --port PORT             bind port, 0 picks a free port (default: 18090)
  --scenario NAME         ${SCENARIOS.join(" | ")} (default: text)
  --record-file PATH      JSONL file to append requests to (default: mock_chat_requests.jsonl)
  --api-key KEY           require 'Authorization: Bearer <KEY>' on chat requests
  -h, --help              show this help`;

/** Parse mock CLI arguments; returns null when help was requested. */
export function parseMockArgs(argv: string[]): MockCliOptions | null {
  let host = "127.0.0.1";
  let port = 18090;
  let scenario: string = "text";
  let recordFile = "mock_chat_requests.jsonl";
  let apiKey: string | null = null;

  const takeValue = (name: string, inline: string | null, index: number): [string, number] => {
    if (inline !== null) return [inline, index];
    const next = argv[index + 1];
    if (next === undefined) throw new Error(`missing value for ${name}`);
    return [next, index + 1];
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "-h" || raw === "--help") return null;
    if (!raw.startsWith("--")) throw new Error(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const name = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? null : raw.slice(eq + 1);
    let value: string;
    switch (name) {
      case "--host":
        [value, index] = takeValue(name, inline, index);
        if (value.trim() === "") throw new Error("--host must not be empty");
        host = value;
        break;
      case "--port": {
        [value, index] = takeValue(name, inline, index);
        if (!/^\d+$/.test(value)) throw new Error(`--port must be an integer, got ${JSON.stringify(value)}`);
        port = Number(value);
        if (port > 65535) throw new Error(`--port must be between 0 and 65535, got ${port}`);
        break;
      }
      case "--scenario":
        [value, index] = takeValue(name, inline, index);
        scenario = value;
        break;
      case "--record-file":
        [value, index] = takeValue(name, inline, index);
        if (value.length === 0) throw new Error("--record-file must not be empty");
        recordFile = value;
        break;
      case "--api-key":
        [value, index] = takeValue(name, inline, index);
        apiKey = value;
        break;
      default:
        throw new Error(`unrecognized argument: ${raw}`);
    }
  }

  if (!SCENARIOS.includes(scenario as Scenario)) {
    throw new Error(
      `unknown scenario ${JSON.stringify(scenario)} (choose from ${SCENARIOS.join(", ")})`,
    );
  }
  return {
    host,
    port,
    scenario: scenario as Scenario,
    recordFile: resolve(recordFile),
    apiKey,
  };
}

async function main(): Promise<number> {
  let options: MockCliOptions | null;
  try {
    options = parseMockArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[mock] ${errorMessage(error)}`);
    console.error(USAGE);
    return 2;
  }
  if (options === null) {
    console.log(USAGE);
    return 0;
  }

  let running: RunningMock;
  try {
    running = await startMockServer(options);
  } catch (error) {
    console.error(
      `[mock] cannot bind ${options.host}:${options.port}: ${errorMessage(error)}`,
    );
    return 1;
  }
  console.log(
    `[mock] listening on http://${running.host}:${running.port} scenario=${options.scenario} record_file=${options.recordFile}`,
  );
  await new Promise<void>((resolveExit) => {
    const shutdown = (): void => {
      void running
        .close()
        .catch(() => {})
        .finally(() => resolveExit());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
