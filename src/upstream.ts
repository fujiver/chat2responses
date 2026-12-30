/**
 * OpenAI Chat Completions upstream client.
 *
 * Every upstream request asks for `stream=true` and decodes the Chat SSE wire
 * format into `ChatChunk` objects. `UpstreamClient.open` walks the candidate
 * channels returned by the router and only returns after the first *visible*
 * chunk from some channel, so all failover decisions happen before the
 * downstream response has started.
 */
import { TextDecoder } from "node:util";
import { Agent, request as undiciRequest } from "undici";
import type { Dispatcher } from "undici";
import type { AppConfig, ChannelConfig } from "./config.js";
import { NoChannelAvailableError, UpstreamError } from "./errors.js";
import type { ChatChunk, RequestPlan, ToolCallDelta } from "./protocol/types.js";
import { Router } from "./router.js";

const MAX_ERROR_MESSAGE_LEN = 300;
const MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024;
const SSE_FIELDS = new Set(["data", "event", "id", "retry"]);

// ---------------------------------------------------------------------------
// Test-only injection points
// ---------------------------------------------------------------------------

export interface UpstreamRequestOptions {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  dispatcher: Dispatcher;
  signal: AbortSignal;
  headersTimeout: number;
  bodyTimeout: number;
}

export interface UpstreamBodyLike extends AsyncIterable<Uint8Array | string> {
  destroy?(error?: Error): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface UpstreamResponseLike {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: UpstreamBodyLike;
}

export type UpstreamRequestFn = (
  url: string,
  options: UpstreamRequestOptions,
) => Promise<UpstreamResponseLike>;

export interface UpstreamClientOptions {
  router?: Router;
  /** Test-only: replace the underlying undici request function. */
  request?: UpstreamRequestFn;
  /** Test-only: share an externally owned dispatcher instead of internal Agents. */
  dispatcher?: Dispatcher;
}

export interface OpenedStream {
  readonly channel: ChannelConfig;
  readonly chunks: AsyncIterable<ChatChunk>;
  close(): Promise<void>;
}

/** Input for one downstream Responses request that may hit chat or responses channels. */
export interface NegotiatedRequest {
  model: string;
  stream: boolean;
  /** Original parsed downstream Responses JSON (never mutated). */
  rawBody: Record<string, unknown>;
  /**
   * Lazily convert the raw body into a Chat RequestPlan. Only called when a
   * channel with `apiFormat === "chat"` is actually reached; responses-format
   * channels never need a Chat translation.
   */
  makeChatPlan: () => RequestPlan | Promise<RequestPlan>;
}

export interface OpenedChatStream {
  readonly kind: "chat";
  readonly plan: RequestPlan;
  readonly stream: OpenedStream;
}

/** Raw pass-through stream from an upstream Responses API channel. */
export interface OpenedResponsesStream {
  readonly kind: "responses";
  readonly channel: ChannelConfig;
  /** Upstream 2xx status code to relay. */
  readonly statusCode: number;
  /** Upstream content-type header (or null when absent). */
  readonly contentType: string | null;
  /** Raw upstream body bytes; the first non-empty chunk is already buffered. */
  readonly chunks: AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

export type OpenedNegotiatedStream = OpenedChatStream | OpenedResponsesStream;

// ---------------------------------------------------------------------------
// Default transport
// ---------------------------------------------------------------------------

const defaultRequest: UpstreamRequestFn = async (url, options) => {
  const response = await undiciRequest(url, {
    method: options.method,
    headers: options.headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
    dispatcher: options.dispatcher,
    signal: options.signal,
    headersTimeout: options.headersTimeout,
    bodyTimeout: options.bodyTimeout,
  });
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body: response.body as unknown as UpstreamBodyLike,
  };
};

// ---------------------------------------------------------------------------
// Retryable per-channel failures
// ---------------------------------------------------------------------------

type FailureCause = "http" | "timeout" | "connection" | "upstream" | "stream";

class RetryableFailure {
  readonly cause: FailureCause;
  readonly channelId: string;
  readonly upstreamStatus: number | null;
  readonly detail: string;

  constructor(
    cause: FailureCause,
    channelId: string,
    upstreamStatus: number | null = null,
    detail = "",
  ) {
    this.cause = cause;
    this.channelId = channelId;
    this.upstreamStatus = upstreamStatus;
    this.detail = detail;
  }

  get summary(): string {
    if (this.upstreamStatus !== null) {
      return `HTTP ${this.upstreamStatus}`;
    }
    switch (this.cause) {
      case "timeout":
        return "timeout";
      case "connection":
        return "connection error";
      case "upstream":
        return "upstream error";
      case "stream":
        return "stream ended early";
      default:
        return this.detail || this.cause;
    }
  }
}

// ---------------------------------------------------------------------------
// Request construction
// ---------------------------------------------------------------------------

/**
 * Build outgoing headers. Extra headers are applied first, then the auth
 * header, then the protocol-controlled headers, all case-insensitively so a
 * same-named controlled header always wins and no duplicate spelling leaks out.
 */
function buildHeaders(channel: ChannelConfig): Record<string, string> {
  const headers = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(channel.extraHeaders)) {
    headers.set(name.toLowerCase(), [name, value]);
  }
  if (channel.apiKey) {
    headers.set(channel.authHeader.toLowerCase(), [
      channel.authHeader,
      `${channel.authPrefix}${channel.apiKey}`,
    ]);
  }
  headers.set("accept", ["Accept", "text/event-stream"]);
  headers.set("content-type", ["Content-Type", "application/json"]);
  return Object.fromEntries([...headers.values()]);
}

/** Headers for `GET {baseUrl}/models`: same extra/auth headers, JSON accept. */
function buildModelListHeaders(channel: ChannelConfig): Record<string, string> {
  const headers = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(channel.extraHeaders)) {
    headers.set(name.toLowerCase(), [name, value]);
  }
  if (channel.apiKey) {
    headers.set(channel.authHeader.toLowerCase(), [
      channel.authHeader,
      `${channel.authPrefix}${channel.apiKey}`,
    ]);
  }
  headers.set("accept", ["Accept", "application/json"]);
  return Object.fromEntries([...headers.values()]);
}

/** Headers for direct `POST {baseUrl}/responses` pass-through. */
function buildResponsesHeaders(channel: ChannelConfig, stream: boolean): Record<string, string> {
  const headers = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(channel.extraHeaders)) {
    headers.set(name.toLowerCase(), [name, value]);
  }
  if (channel.apiKey) {
    headers.set(channel.authHeader.toLowerCase(), [
      channel.authHeader,
      `${channel.authPrefix}${channel.apiKey}`,
    ]);
  }
  headers.set("accept", ["Accept", stream ? "text/event-stream" : "application/json"]);
  headers.set("content-type", ["Content-Type", "application/json"]);
  return Object.fromEntries([...headers.values()]);
}

/**
 * Body for a Responses-format channel: original downstream body passed through
 * unchanged except for the channel's model mapping. `extra_body` only fills
 * keys not already present in the downstream body.
 */
function buildResponsesBody(
  channel: ChannelConfig,
  input: NegotiatedRequest,
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...channel.extraBody, ...input.rawBody };
  body["model"] = channel.upstreamModel ?? input.model;
  return body;
}

/** Build the outgoing body without mutating the plan or channel config. */
function buildBody(channel: ChannelConfig, plan: RequestPlan): Record<string, unknown> {
  // Start from extra_body, then the protocol payload, then controlled fields.
  const body: Record<string, unknown> = { ...channel.extraBody, ...plan.chatPayload };
  body["model"] = channel.upstreamModel ?? plan.model;
  body["stream"] = true;
  delete body["stream_options"];
  if (channel.includeUsage) {
    body["stream_options"] = { include_usage: true };
  }
  delete body["max_tokens"];
  delete body["max_completion_tokens"];
  if (plan.maxOutputTokens !== null && plan.maxOutputTokens !== undefined) {
    body[channel.maxTokensField] = plan.maxOutputTokens;
  }
  return body;
}

function serializeBody(body: Record<string, unknown>): string {
  const text = JSON.stringify(body);
  if (typeof text !== "string") {
    throw new TypeError("request body could not be serialized");
  }
  return text;
}

function upstreamUrl(channel: ChannelConfig): string {
  return `${channel.baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

function modelListUrl(channel: ChannelConfig): string {
  return `${channel.baseUrl.replace(/\/+$/, "")}/models`;
}

function responsesUrl(channel: ChannelConfig): string {
  return `${channel.baseUrl.replace(/\/+$/, "")}/responses`;
}

/** First value of a response header, matched case-insensitively. */
function responseHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return null;
}

/** Yield raw upstream body chunks without interpreting them. */
async function* iterateRawBody(
  body: UpstreamBodyLike,
): AsyncGenerator<Uint8Array, void, unknown> {
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done) return;
      if (step.value === undefined) continue;
      yield typeof step.value === "string" ? Buffer.from(step.value, "utf8") : step.value;
    }
  } finally {
    try {
      await iterator.return?.();
    } catch {
      // The response body may already be closed/destroyed.
    }
  }
}

/**
 * Enabled channels that should be queried for `GET /v1/models`, de-duplicated
 * by upstream endpoint and credentials while preserving config order.
 */
function uniqueModelListChannels(config: AppConfig): ChannelConfig[] {
  const seen = new Set<string>();
  const channels: ChannelConfig[] = [];
  for (const model of config.models) {
    for (const channel of model.channels) {
      if (!channel.enabled) continue;
      const extraHeaders = Object.keys(channel.extraHeaders)
        .sort()
        .map((name) => [name, channel.extraHeaders[name]]);
      const key = JSON.stringify([
        channel.baseUrl,
        channel.apiKey,
        channel.authHeader,
        channel.authPrefix,
        extraHeaders,
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      channels.push(channel);
    }
  }
  return channels;
}

// ---------------------------------------------------------------------------
// HTTP status mapping
// ---------------------------------------------------------------------------

function failureForStatus(channel: ChannelConfig, status: number): RetryableFailure | UpstreamError {
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return new RetryableFailure("http", channel.id, status, `HTTP ${status}`);
  }
  if (status >= 400 && status < 500) {
    return nonRetryableHttpError(channel, status);
  }
  // Unexpected non-2xx (e.g. a redirect we do not follow) is treated as transient.
  return new RetryableFailure("http", channel.id, status, `unexpected HTTP ${status}`);
}

function nonRetryableHttpError(channel: ChannelConfig, status: number): UpstreamError {
  const common = {
    channelId: channel.id,
    upstreamStatus: status,
    retryable: false,
  };
  if (status === 400) {
    return new UpstreamError(
      `Upstream channel '${channel.id}' rejected the request (HTTP 400).`,
      {
        statusCode: 400,
        code: "upstream_bad_request",
        errorType: "invalid_request_error",
        ...common,
      },
    );
  }
  if (status === 401 || status === 403) {
    return new UpstreamError(
      `Upstream channel '${channel.id}' rejected authentication (HTTP ${status}).`,
      {
        statusCode: 502,
        code: "upstream_auth_error",
        errorType: "server_error",
        ...common,
      },
    );
  }
  if (status === 404) {
    return new UpstreamError(
      `Upstream channel '${channel.id}' reported the model as not found (HTTP 404).`,
      {
        statusCode: 404,
        code: "upstream_model_not_found",
        errorType: "invalid_request_error",
        ...common,
      },
    );
  }
  return new UpstreamError(
    `Upstream channel '${channel.id}' rejected the request (HTTP ${status}).`,
    {
      statusCode: 400,
      code: "upstream_rejected",
      errorType: "invalid_request_error",
      ...common,
    },
  );
}

function allChannelsFailed(model: string, failures: RetryableFailure[]): UpstreamError {
  const detail = failures.map((failure) => `${failure.channelId}: ${failure.summary}`).join("; ");
  if (failures.every((failure) => failure.cause === "http" && failure.upstreamStatus === 429)) {
    return new UpstreamError(
      `All upstream channels for model '${model}' were rate limited: ${detail}.`,
      {
        statusCode: 429,
        code: "rate_limit_exceeded",
        errorType: "server_error",
        retryable: false,
      },
    );
  }
  if (failures.every((failure) => failure.cause === "timeout")) {
    return new UpstreamError(
      `All upstream channels for model '${model}' timed out: ${detail}.`,
      {
        statusCode: 504,
        code: "upstream_timeout",
        errorType: "server_error",
        retryable: false,
      },
    );
  }
  return new UpstreamError(
    `All upstream channels failed for model '${model}': ${detail}.`,
    {
      statusCode: 502,
      code: "upstream_unavailable",
      errorType: "server_error",
      retryable: false,
    },
  );
}

function allModelListsFailed(failures: RetryableFailure[]): UpstreamError {
  const detail = failures.map((failure) => `${failure.channelId}: ${failure.summary}`).join("; ");
  if (failures.length > 0 && failures.every((failure) => failure.cause === "timeout")) {
    return new UpstreamError(`All upstream channels timed out while listing models: ${detail}.`, {
      statusCode: 504,
      code: "upstream_timeout",
      errorType: "server_error",
      retryable: false,
    });
  }
  if (
    failures.length > 0 &&
    failures.every((failure) => failure.cause === "http" && failure.upstreamStatus === 429)
  ) {
    return new UpstreamError(`All upstream channels were rate limited while listing models: ${detail}.`, {
      statusCode: 429,
      code: "rate_limit_exceeded",
      errorType: "server_error",
      retryable: false,
    });
  }
  if (
    failures.length > 0 &&
    failures.every(
      (failure) =>
        failure.cause === "http" &&
        (failure.upstreamStatus === 401 || failure.upstreamStatus === 403),
    )
  ) {
    return new UpstreamError(`Upstream authentication failed while listing models: ${detail}.`, {
      statusCode: 502,
      code: "upstream_auth_error",
      errorType: "server_error",
      retryable: false,
    });
  }
  return new UpstreamError(`All upstream channels failed to list models: ${detail}.`, {
    statusCode: 502,
    code: "upstream_unavailable",
    errorType: "server_error",
    retryable: false,
  });
}

// ---------------------------------------------------------------------------
// Chat SSE decoding
// ---------------------------------------------------------------------------

interface SSEEvent {
  event: string | null;
  data: string;
}

interface ToolState {
  id: string | null;
  name: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python-like truthiness for JSON values (empty dict/list are falsy). */
function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

class SseParser {
  private readonly channel: ChannelConfig;
  private readonly decoder: TextDecoder;
  private buffer = "";
  private eventType: string | null = null;
  private dataLines: string[] = [];
  private sawSseField = false;
  private rawMode = false;
  private rawLines: string[] = [];
  private sawInput = false;

  constructor(channel: ChannelConfig) {
    this.channel = channel;
    this.decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  }

  feed(data: Uint8Array): SSEEvent[] {
    const events: SSEEvent[] = [];
    let text = this.decoder.decode(data, { stream: true });
    text = this.stripBom(text);
    this.feedText(text, events, false);
    return events;
  }

  finish(): SSEEvent[] {
    const events: SSEEvent[] = [];
    let text = this.decoder.decode();
    text = this.stripBom(text);
    this.feedText(text, events, true);
    this.dispatch(events);
    if (this.rawMode) {
      throw rawBodyError(this.channel, this.rawLines.join("\n").trim());
    }
    return events;
  }

  private stripBom(text: string): string {
    if (text && !this.sawInput) {
      this.sawInput = true;
      if (text.startsWith("\uFEFF")) return text.slice(1);
    } else if (text) {
      this.sawInput = true;
    }
    return text;
  }

  private feedText(text: string, events: SSEEvent[], final: boolean): void {
    this.buffer += text;
    for (;;) {
      const crIndex = this.buffer.indexOf("\r");
      const lfIndex = this.buffer.indexOf("\n");
      let index: number;
      if (crIndex === -1) index = lfIndex;
      else if (lfIndex === -1) index = crIndex;
      else index = Math.min(crIndex, lfIndex);
      if (index === -1) break;

      let line: string;
      if (this.buffer[index] === "\r") {
        if (index + 1 === this.buffer.length) {
          if (!final) {
            // Could be the first half of CRLF split across feeds.
            break;
          }
          line = this.buffer.slice(0, index);
          this.buffer = "";
        } else if (this.buffer[index + 1] === "\n") {
          line = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 2);
        } else {
          line = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 1);
        }
      } else {
        line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
      }
      this.consumeLine(line, events);
    }

    if (final && this.buffer) {
      const line = this.buffer;
      this.buffer = "";
      this.consumeLine(line, events);
    }
  }

  private consumeLine(line: string, events: SSEEvent[]): void {
    if (this.rawMode) {
      this.rawLines.push(line);
      return;
    }
    if (line === "") {
      this.dispatch(events);
      return;
    }
    if (line.startsWith(":")) {
      // SSE comment / keepalive.
      this.sawSseField = true;
      return;
    }

    const colon = line.indexOf(":");
    const fieldName = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (SSE_FIELDS.has(fieldName)) {
      this.sawSseField = true;
      if (colon !== -1 && value.startsWith(" ")) {
        value = value.slice(1);
      }
      if (fieldName === "event") {
        this.eventType = value;
      } else if (fieldName === "data") {
        this.dataLines.push(value);
      }
      // id/retry are accepted and ignored.
      return;
    }

    if (!this.sawSseField) {
      // The first non-blank line is not an SSE field: this is a plain
      // (JSON, HTML, ...) body, not an event stream. Collect it until EOF so
      // an embedded error object can be described accurately.
      this.rawMode = true;
      this.rawLines.push(line);
    }
  }

  private dispatch(events: SSEEvent[]): void {
    if (this.dataLines.length === 0) {
      this.eventType = null;
      return;
    }
    const data = this.dataLines.join("\n");
    const eventType = this.eventType;
    this.dataLines = [];
    this.eventType = null;
    events.push({ event: eventType, data });
  }
}

function chunkFromEvent(
  event: SSEEvent,
  channel: ChannelConfig,
  toolStates: Map<number, ToolState>,
): ChatChunk | null {
  const data = event.data.trim();
  if (event.event === "error") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw embeddedError(channel, data);
    }
    throw embeddedError(channel, parsed);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    throw new UpstreamError(
      `Upstream channel '${channel.id}' sent an invalid JSON SSE event.`,
      {
        statusCode: 502,
        code: "upstream_stream_error",
        errorType: "server_error",
        channelId: channel.id,
        retryable: false,
      },
    );
  }
  if (!isRecord(payload)) {
    throw new UpstreamError(
      `Upstream channel '${channel.id}' sent a non-object JSON SSE event.`,
      {
        statusCode: 502,
        code: "upstream_stream_error",
        errorType: "server_error",
        channelId: channel.id,
        retryable: false,
      },
    );
  }
  if (isTruthy(payload["error"])) {
    throw embeddedError(channel, payload);
  }
  return payloadToChunk(payload, channel, toolStates);
}

type EventOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "skip" }
  | { readonly kind: "chunk"; readonly chunk: ChatChunk };

function processSseEvent(
  event: SSEEvent,
  channel: ChannelConfig,
  toolStates: Map<number, ToolState>,
): EventOutcome {
  const data = event.data.trim();
  if (!data) return { kind: "skip" };
  if (data === "[DONE]") return { kind: "done" };
  const chunk = chunkFromEvent(event, channel, toolStates);
  if (chunk === null) return { kind: "skip" };
  return { kind: "chunk", chunk };
}

async function* parseChatChunks(
  body: UpstreamBodyLike,
  channel: ChannelConfig,
): AsyncGenerator<ChatChunk, void, unknown> {
  const parser = new SseParser(channel);
  const toolStates = new Map<number, ToolState>();
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      if (step.value === undefined) continue;
      const bytes =
        typeof step.value === "string" ? Buffer.from(step.value, "utf8") : step.value;
      // Process events lazily: one raw read may contain a visible chunk
      // followed by another event (e.g. an embedded upstream error or
      // [DONE]). We must yield the visible chunk before looking at the next
      // event, so open() can return and later errors surface from chunks
      // instead of triggering failover.
      for (const event of parser.feed(bytes)) {
        const outcome = processSseEvent(event, channel, toolStates);
        if (outcome.kind === "done") return;
        if (outcome.kind === "chunk") yield outcome.chunk;
      }
    }
    for (const event of parser.finish()) {
      const outcome = processSseEvent(event, channel, toolStates);
      if (outcome.kind === "done") return;
      if (outcome.kind === "chunk") yield outcome.chunk;
    }
  } finally {
    try {
      await iterator.return?.();
    } catch {
      // The response body may already be closed/destroyed; resources are
      // released by the owning attempt either way.
    }
  }
}

function payloadToChunk(
  payload: Record<string, unknown>,
  channel: ChannelConfig,
  toolStates: Map<number, ToolState>,
): ChatChunk | null {
  const contentParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolDeltas: ToolCallDelta[] = [];
  let finishReason: string | null = null;
  let deltaReasoningSeen = false;

  const rawUsage = payload["usage"];
  const usage = isRecord(rawUsage) && Object.keys(rawUsage).length > 0 ? rawUsage : null;

  const choices = payload["choices"];
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      const delta = choice["delta"];
      if (isRecord(delta)) {
        const content = textValue(delta["content"]);
        if (content) contentParts.push(content);
        const reasoning = channel.reasoningField
          ? textValue(delta[channel.reasoningField])
          : "";
        if (reasoning) {
          reasoningParts.push(reasoning);
          deltaReasoningSeen = true;
        }
        collectToolCalls(delta, toolStates, toolDeltas);
      }
      const reason = choice["finish_reason"];
      if (finishReason === null && typeof reason === "string" && reason) {
        finishReason = reason;
      }
    }
  }

  // Some compatible servers put the reasoning field on the chunk itself.
  if (!deltaReasoningSeen && channel.reasoningField) {
    const topLevelReasoning = textValue(payload[channel.reasoningField]);
    if (topLevelReasoning) reasoningParts.push(topLevelReasoning);
  }

  if (
    contentParts.length === 0 &&
    reasoningParts.length === 0 &&
    toolDeltas.length === 0 &&
    finishReason === null &&
    usage === null
  ) {
    return null;
  }

  return {
    contentDelta: contentParts.join(""),
    reasoningDelta: reasoningParts.join(""),
    toolCallDeltas: toolDeltas,
    finishReason,
    usage,
  };
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (isRecord(part) && typeof part["text"] === "string") {
        parts.push(part["text"]);
      }
    }
    return parts.join("");
  }
  return "";
}

function toolIndex(rawCall: Record<string, unknown>, position: number): number {
  const value = rawCall["index"];
  if (typeof value === "boolean") return position;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return position;
}

function collectToolCalls(
  delta: Record<string, unknown>,
  toolStates: Map<number, ToolState>,
  toolDeltas: ToolCallDelta[],
): void {
  const rawCalls = delta["tool_calls"];
  if (!Array.isArray(rawCalls)) return;
  rawCalls.forEach((rawCall, position) => {
    if (!isRecord(rawCall)) return;
    const index = toolIndex(rawCall, position);
    let state = toolStates.get(index);
    if (state === undefined) {
      state = { id: null, name: null };
      toolStates.set(index, state);
    }

    let newId: string | null = null;
    const rawId = rawCall["id"];
    if (typeof rawId === "string" && rawId && state.id === null) {
      state.id = rawId;
      newId = rawId;
    }

    let newName: string | null = null;
    let argumentsDelta = "";
    const functionValue = rawCall["function"];
    if (isRecord(functionValue)) {
      const rawName = functionValue["name"];
      if (typeof rawName === "string" && rawName && state.name === null) {
        state.name = rawName;
        newName = rawName;
      }
      const rawArguments = functionValue["arguments"];
      if (typeof rawArguments === "string") {
        argumentsDelta = rawArguments;
      } else if (isRecord(rawArguments) || Array.isArray(rawArguments)) {
        argumentsDelta = JSON.stringify(rawArguments);
      }
    }

    if (newId === null && newName === null && !argumentsDelta) {
      // Nothing new for the translator (e.g. a metadata-only repeat).
      return;
    }
    toolDeltas.push({
      index,
      id: newId,
      name: newName,
      argumentsDelta,
    });
  });
}

// ---------------------------------------------------------------------------
// Upstream error formatting
// ---------------------------------------------------------------------------

function extractErrorMessage(payload: unknown): string {
  if (isRecord(payload)) {
    let body: unknown = payload["error"];
    if (!isRecord(body) && typeof body !== "string") {
      body = payload;
    }
    if (isRecord(body)) {
      for (const key of ["message", "msg", "detail", "type", "code"]) {
        const value = body[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
      return "unspecified upstream error";
    }
    if (typeof body === "string" && body.trim()) return body.trim();
    return "unspecified upstream error";
  }
  if (typeof payload === "string" && payload.trim()) return payload.trim();
  return "unspecified upstream error";
}

function sanitizeErrorMessage(text: string, channel: ChannelConfig): string {
  let message = text.trim();
  if (channel.apiKey) {
    message = message.split(channel.apiKey).join("***");
  }
  const characters = Array.from(message);
  if (characters.length > MAX_ERROR_MESSAGE_LEN) {
    message = `${characters.slice(0, MAX_ERROR_MESSAGE_LEN - 3).join("")}...`;
  }
  return message || "unspecified upstream error";
}

function embeddedError(channel: ChannelConfig, payload: unknown): UpstreamError {
  const message = sanitizeErrorMessage(extractErrorMessage(payload), channel);
  return new UpstreamError(
    `Upstream channel '${channel.id}' reported an error: ${message}`,
    {
      statusCode: 502,
      code: "upstream_stream_error",
      errorType: "server_error",
      channelId: channel.id,
      retryable: false,
    },
  );
}

function rawBodyError(channel: ChannelConfig, raw: string): UpstreamError {
  if (raw) {
    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsedOk = false;
    }
    if (parsedOk && isRecord(parsed) && isTruthy(parsed["error"])) {
      return embeddedError(channel, parsed);
    }
  }
  return new UpstreamError(
    `Upstream channel '${channel.id}' returned a non-SSE response; expected a Chat Completions event stream.`,
    {
      statusCode: 502,
      code: "upstream_bad_response",
      errorType: "server_error",
      channelId: channel.id,
      retryable: false,
    },
  );
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function errorName(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.name || cause.constructor?.name || "Error";
  }
  return typeof cause;
}

function isTimeoutError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const record = cause as { code?: unknown; name?: unknown };
  return (
    record.code === "UND_ERR_CONNECT_TIMEOUT" ||
    record.code === "UND_ERR_HEADERS_TIMEOUT" ||
    record.code === "UND_ERR_BODY_TIMEOUT" ||
    record.name === "ConnectTimeoutError" ||
    record.name === "HeadersTimeoutError" ||
    record.name === "BodyTimeoutError"
  );
}

function formatSeconds(seconds: number): string {
  return String(seconds);
}

// ---------------------------------------------------------------------------
// Opened stream
// ---------------------------------------------------------------------------

interface ChannelAttempt {
  channel: ChannelConfig;
  inner: AsyncGenerator<ChatChunk, void, unknown>;
  first: ChatChunk;
  /** Cancel the request, destroy the body, close the iterator and the Agent. Idempotent. */
  release(): Promise<void>;
}

class OpenedStreamImpl implements OpenedStream {
  readonly channel: ChannelConfig;
  readonly chunks: AsyncIterable<ChatChunk>;
  private readonly attempt: ChannelAttempt;
  private readonly run: AsyncGenerator<ChatChunk, void, unknown>;
  private closePromise: Promise<void> | null = null;
  private releasePromise: Promise<void> | null = null;
  private closing = false;

  constructor(attempt: ChannelAttempt) {
    this.attempt = attempt;
    this.channel = attempt.channel;
    this.run = this.iterate();
    const iterator = this.run;
    this.chunks = {
      [Symbol.asyncIterator]: (): AsyncIterator<ChatChunk> => ({
        next: () => iterator.next(),
        return: async (value?: unknown) => {
          this.closing = true;
          const released = this.release();
          try {
            const result = await iterator.return(value as void);
            await released;
            return result;
          } catch {
            await released;
            return { done: true, value: undefined };
          }
        },
        throw: (cause?: unknown) => iterator.throw(cause),
      }),
    };
  }

  private async *iterate(): AsyncGenerator<ChatChunk, void, unknown> {
    try {
      yield this.attempt.first;
      for (;;) {
        const result = await this.nextWithIdleTimeout();
        if (result.done) return;
        yield result.value;
      }
    } catch (cause) {
      if (this.closing) return;
      if (cause instanceof UpstreamError) throw cause;
      throw new UpstreamError(
        `Upstream channel '${this.channel.id}' stream failed: ${errorName(cause)}.`,
        {
          statusCode: 502,
          code: "upstream_stream_error",
          errorType: "server_error",
          channelId: this.channel.id,
          retryable: false,
        },
      );
    } finally {
      await this.release();
    }
  }

  private nextWithIdleTimeout(): Promise<IteratorResult<ChatChunk>> {
    const pending = this.attempt.inner.next();
    const idleMs = Math.max(1, this.channel.idleTimeoutSec * 1000);
    return new Promise<IteratorResult<ChatChunk>>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // Actually cancel the upstream request/read and release its socket.
        void this.release();
        pending.catch(() => {
          // The pending read rejects after the abort; it is intentionally
          // ignored because the idle-timeout error below is the surfaced one.
        });
        reject(
          new UpstreamError(
            `Upstream channel '${this.channel.id}' produced no data for ${formatSeconds(this.channel.idleTimeoutSec)}s.`,
            {
              statusCode: 504,
              code: "upstream_timeout",
              errorType: "server_error",
              channelId: this.channel.id,
              retryable: false,
            },
          ),
        );
      }, idleMs);

      pending.then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        },
        (cause: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(cause);
        },
      );
    });
  }

  /** Release the attempt exactly once. Idempotent. */
  private release(): Promise<void> {
    if (this.releasePromise === null) {
      this.releasePromise = this.attempt.release();
    }
    return this.releasePromise;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closing = true;
    const released = this.release();
    this.closePromise = (async () => {
      try {
        await this.run.return(undefined);
      } catch {
        // Closing an already-finished/aborted generator can throw; resources
        // were already released above.
      }
      await released;
    })();
    return this.closePromise;
  }
}

interface RawChannelAttempt {
  channel: ChannelConfig;
  statusCode: number;
  contentType: string | null;
  inner: AsyncGenerator<Uint8Array, void, unknown>;
  first: Uint8Array;
  release(): Promise<void>;
}

class OpenedResponsesStreamImpl implements OpenedResponsesStream {
  readonly kind = "responses" as const;
  readonly channel: ChannelConfig;
  readonly statusCode: number;
  readonly contentType: string | null;
  readonly chunks: AsyncIterable<Uint8Array>;
  private readonly attempt: RawChannelAttempt;
  private readonly run: AsyncGenerator<Uint8Array, void, unknown>;
  private closePromise: Promise<void> | null = null;
  private releasePromise: Promise<void> | null = null;
  private closing = false;

  constructor(attempt: RawChannelAttempt) {
    this.attempt = attempt;
    this.channel = attempt.channel;
    this.statusCode = attempt.statusCode;
    this.contentType = attempt.contentType;
    this.run = this.iterate();
    const iterator = this.run;
    this.chunks = {
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: () => iterator.next(),
        return: async (value?: unknown) => {
          this.closing = true;
          const released = this.release();
          try {
            const result = await iterator.return(value as void);
            await released;
            return result;
          } catch {
            await released;
            return { done: true, value: undefined };
          }
        },
        throw: (cause?: unknown) => iterator.throw(cause),
      }),
    };
  }

  private async *iterate(): AsyncGenerator<Uint8Array, void, unknown> {
    try {
      yield this.attempt.first;
      for (;;) {
        const result = await this.nextWithIdleTimeout();
        if (result.done) return;
        yield result.value;
      }
    } catch (cause) {
      if (this.closing) return;
      if (cause instanceof UpstreamError) throw cause;
      throw new UpstreamError(
        `Upstream channel '${this.channel.id}' stream failed: ${errorName(cause)}.`,
        {
          statusCode: 502,
          code: "upstream_stream_error",
          errorType: "server_error",
          channelId: this.channel.id,
          retryable: false,
        },
      );
    } finally {
      await this.release();
    }
  }

  private nextWithIdleTimeout(): Promise<IteratorResult<Uint8Array>> {
    const pending = this.attempt.inner.next();
    const idleMs = Math.max(1, this.channel.idleTimeoutSec * 1000);
    return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void this.release();
        pending.catch(() => {
          // The aborted read rejects; the idle-timeout error below wins.
        });
        reject(
          new UpstreamError(
            `Upstream channel '${this.channel.id}' produced no data for ${formatSeconds(this.channel.idleTimeoutSec)}s.`,
            {
              statusCode: 504,
              code: "upstream_timeout",
              errorType: "server_error",
              channelId: this.channel.id,
              retryable: false,
            },
          ),
        );
      }, idleMs);

      pending.then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        },
        (cause: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(cause);
        },
      );
    });
  }

  private release(): Promise<void> {
    if (this.releasePromise === null) {
      this.releasePromise = this.attempt.release();
    }
    return this.releasePromise;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closing = true;
    const released = this.release();
    this.closePromise = (async () => {
      try {
        await this.run.return(undefined);
      } catch {
        // Resources were already released above.
      }
      await released;
    })();
    return this.closePromise;
  }
}

// ---------------------------------------------------------------------------
// Upstream client
// ---------------------------------------------------------------------------

export class UpstreamClient {
  private config: AppConfig;
  private router: Router;
  private readonly requestFn: UpstreamRequestFn;
  private readonly injectedDispatcher: Dispatcher | undefined;
  /** Agents owned by in-flight attempts / open streams, one Agent per attempt. */
  private readonly liveAgents = new Set<Agent>();
  /** Release callbacks of opened streams/attempts, invoked by close(). */
  private readonly liveReleases = new Set<() => Promise<void>>();
  private closePromise: Promise<void> | null = null;
  private closed = false;

  constructor(config: AppConfig, options: UpstreamClientOptions = {}) {
    this.config = config;
    this.router = options.router ?? new Router(config);
    this.requestFn = options.request ?? defaultRequest;
    this.injectedDispatcher = options.dispatcher;
  }

  /**
   * Atomically replace the routing configuration. New requests use the new
   * Router/channels; in-flight opens and already-opened streams keep the
   * channel snapshot, connection and Agent they started with and are never
   * interrupted. Their per-attempt Agents are destroyed when they finish, so
   * repeated reloads do not leak resources.
   */
  updateConfig(config: AppConfig): void {
    this.config = config;
    this.router = new Router(config);
  }

  /**
   * Relay the upstream OpenAI-compatible `GET {baseUrl}/models` endpoint.
   *
   * Every enabled channel (de-duplicated by endpoint + credentials) is queried
   * in parallel with its own auth headers and timeouts. Successful `data`
   * arrays are merged in config order and de-duplicated by model id; a failing
   * channel is skipped as long as another succeeds. If none succeed, a
   * GatewayError envelope is thrown (429/504/502) instead of leaking upstream
   * response bodies.
   */
  async listModels(): Promise<Record<string, unknown>> {
    if (this.closed) {
      throw new UpstreamError("Upstream client is closed.", {
        statusCode: 503,
        code: "upstream_unavailable",
        errorType: "server_error",
        retryable: false,
      });
    }
    const channels = uniqueModelListChannels(this.config);
    if (channels.length === 0) {
      throw new UpstreamError("No enabled upstream channel is available to list models.", {
        statusCode: 503,
        code: "no_channel_available",
        errorType: "server_error",
        retryable: false,
      });
    }

    const results = await Promise.all(
      channels.map(async (channel) => {
        try {
          return { ok: true as const, data: await this.fetchModelList(channel) };
        } catch (cause) {
          const failure =
            cause instanceof RetryableFailure
              ? cause
              : new RetryableFailure("connection", channel.id, null, errorName(cause));
          return { ok: false as const, failure };
        }
      }),
    );

    const failures: RetryableFailure[] = [];
    const seen = new Set<string>();
    const data: unknown[] = [];
    let succeeded = 0;
    for (const result of results) {
      if (!result.ok) {
        failures.push(result.failure);
        continue;
      }
      succeeded += 1;
      for (const entry of result.data) {
        if (isRecord(entry) && typeof entry.id === "string" && entry.id.length > 0) {
          if (seen.has(entry.id)) continue;
          seen.add(entry.id);
        }
        data.push(entry);
      }
    }
    if (succeeded === 0) throw allModelListsFailed(failures);
    return { object: "list", data };
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new UpstreamError("Upstream client is closed.", {
        statusCode: 503,
        code: "upstream_unavailable",
        errorType: "server_error",
        retryable: false,
      });
    }
  }

  /**
   * Chat-only entry point: try chat-format candidate channels until one yields
   * a visible Chat chunk. Responses-format channels are not attempted here;
   * the HTTP layer uses `openNegotiated` for mixed-format routing.
   */
  async open(plan: RequestPlan): Promise<OpenedStream> {
    this.ensureOpen();
    const candidates = this.router
      .candidates(plan.model)
      .filter((channel) => (channel.apiFormat ?? "chat") === "chat");
    if (candidates.length === 0) {
      throw new NoChannelAvailableError(plan.model);
    }

    const failures: RetryableFailure[] = [];
    for (const channel of candidates) {
      this.ensureOpen();
      try {
        return await this.tryOpenChatChannel(channel, plan);
      } catch (cause) {
        if (cause instanceof RetryableFailure) {
          failures.push(cause);
          continue;
        }
        throw cause;
      }
    }

    if (failures.length === 0) {
      throw new NoChannelAvailableError(plan.model);
    }
    throw allChannelsFailed(plan.model, failures);
  }

  /**
   * Open one downstream Responses request against the highest-priority
   * candidate that succeeds. Each candidate channel's `apiFormat` selects the
   * upstream protocol:
   *  - `chat`: lazily translate the raw body via `makeChatPlan()` and use the
   *    existing Chat SSE → Responses conversion pipeline;
   *  - `responses`: POST the raw body (only `model` mapped) to `{baseUrl}/responses`
   *    and return its raw body stream for direct pass-through.
   * Candidate order, weights and pre-first-byte failover are shared across both
   * formats. A Chat translation failure skips chat candidates and still allows
   * later responses-format candidates to accept the raw request.
   */
  async openNegotiated(input: NegotiatedRequest): Promise<OpenedNegotiatedStream> {
    this.ensureOpen();
    const candidates = this.router.candidates(input.model);
    if (candidates.length === 0) {
      throw new NoChannelAvailableError(input.model);
    }

    const failures: RetryableFailure[] = [];
    let chatPlan: RequestPlan | null = null;
    let chatPlanResolved = false;
    let chatPlanError: unknown;
    for (const channel of candidates) {
      this.ensureOpen();
      if ((channel.apiFormat ?? "chat") === "responses") {
        try {
          return await this.tryOpenResponsesChannel(channel, input);
        } catch (cause) {
          if (cause instanceof RetryableFailure) {
            failures.push(cause);
            continue;
          }
          throw cause;
        }
      }

      if (!chatPlanResolved) {
        chatPlanResolved = true;
        try {
          chatPlan = await input.makeChatPlan();
        } catch (cause) {
          chatPlanError = cause;
        }
      }
      if (chatPlan === null) {
        // This request is not valid for Chat channels; a later responses-format
        // candidate can still accept the raw Responses body.
        continue;
      }
      try {
        const stream = await this.tryOpenChatChannel(channel, chatPlan);
        return { kind: "chat", plan: chatPlan, stream };
      } catch (cause) {
        if (cause instanceof RetryableFailure) {
          failures.push(cause);
          continue;
        }
        throw cause;
      }
    }

    if (failures.length > 0) {
      throw allChannelsFailed(input.model, failures);
    }
    if (chatPlanError !== undefined) {
      throw chatPlanError;
    }
    throw new NoChannelAvailableError(input.model);
  }

  private async tryOpenChatChannel(
    channel: ChannelConfig,
    plan: RequestPlan,
  ): Promise<OpenedStream> {
    let headers: Record<string, string>;
    let bodyString: string;
    try {
      headers = buildHeaders(channel);
      bodyString = serializeBody(buildBody(channel, plan));
    } catch {
      throw new UpstreamError(
        `Failed to serialize the upstream request for channel '${channel.id}'.`,
        {
          statusCode: 500,
          code: "upstream_request_invalid",
          errorType: "server_error",
          channelId: channel.id,
          retryable: false,
        },
      );
    }
    const attempt = await this.openChannel(channel, headers, bodyString);
    return new OpenedStreamImpl(attempt);
  }

  private async tryOpenResponsesChannel(
    channel: ChannelConfig,
    input: NegotiatedRequest,
  ): Promise<OpenedResponsesStream> {
    let headers: Record<string, string>;
    let bodyString: string;
    try {
      headers = buildResponsesHeaders(channel, input.stream);
      bodyString = serializeBody(buildResponsesBody(channel, input));
    } catch {
      throw new UpstreamError(
        `Failed to serialize the upstream request for channel '${channel.id}'.`,
        {
          statusCode: 500,
          code: "upstream_request_invalid",
          errorType: "server_error",
          channelId: channel.id,
          retryable: false,
        },
      );
    }
    const attempt = await this.openRawResponseChannel(channel, headers, bodyString);
    return new OpenedResponsesStreamImpl(attempt);
  }

  /** Close all internally owned HTTP agents. Idempotent. */
  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    const releases = [...this.liveReleases];
    this.closePromise = (async () => {
      // Release open streams first (aborting requests, destroying bodies and
      // their Agents), then destroy any remaining in-flight Agents.
      await Promise.allSettled(releases.map((release) => release()));
      const agents = [...this.liveAgents];
      this.liveAgents.clear();
      await Promise.allSettled(
        agents.map((agent) => (agent.destroyed ? Promise.resolve() : agent.destroy())),
      );
    })();
    return this.closePromise;
  }

  /** One GET {baseUrl}/models attempt. Throws RetryableFailure on any failure. */
  private async fetchModelList(channel: ChannelConfig): Promise<unknown[]> {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = Math.max(1, channel.firstByteTimeoutSec * 1000);
    const timeoutFailure = (): RetryableFailure =>
      new RetryableFailure(
        "timeout",
        channel.id,
        null,
        `timed out after ${formatSeconds(channel.firstByteTimeoutSec)}s`,
      );
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // The failure is surfaced by the request/body read below.
      }
    }, timeoutMs);

    let response: UpstreamResponseLike | undefined;
    let agent: Agent | undefined;
    try {
      let dispatcher: Dispatcher;
      if (this.injectedDispatcher !== undefined) {
        dispatcher = this.injectedDispatcher;
      } else {
        const connectTimeoutMs = Math.max(1, Math.round(channel.connectTimeoutSec * 1000));
        agent = new Agent({
          connectTimeout: connectTimeoutMs,
          headersTimeout: 0,
          bodyTimeout: 0,
        });
        this.liveAgents.add(agent);
        dispatcher = agent;
      }

      try {
        response = await this.requestFn(modelListUrl(channel), {
          method: "GET",
          headers: buildModelListHeaders(channel),
          dispatcher,
          signal: controller.signal,
          headersTimeout: 0,
          bodyTimeout: 0,
        });
      } catch (cause) {
        if (timedOut || isTimeoutError(cause)) throw timeoutFailure();
        throw new RetryableFailure("connection", channel.id, null, errorName(cause));
      }

      if (timedOut) throw timeoutFailure();
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new RetryableFailure("http", channel.id, response.statusCode, `HTTP ${response.statusCode}`);
      }

      const body = response.body;
      if (typeof body.on === "function") {
        body.on("error", () => {
          // The async iterator below reports read failures separately.
        });
      }

      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of body) {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
          total += buffer.length;
          if (total > MAX_MODELS_RESPONSE_BYTES) {
            throw new RetryableFailure("upstream", channel.id, response.statusCode, "models response too large");
          }
          chunks.push(buffer);
          if (timedOut) throw timeoutFailure();
        }
      } catch (cause) {
        if (cause instanceof RetryableFailure) throw cause;
        if (timedOut || isTimeoutError(cause)) throw timeoutFailure();
        throw new RetryableFailure("connection", channel.id, response.statusCode, errorName(cause));
      }
      if (timedOut) throw timeoutFailure();

      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new RetryableFailure("upstream", channel.id, response.statusCode, "invalid models JSON");
      }
      if (!isRecord(parsed) || !Array.isArray(parsed.data)) {
        throw new RetryableFailure("upstream", channel.id, response.statusCode, "invalid models response");
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
      try {
        response?.body.destroy?.();
      } catch {
        // Ignore cleanup failures.
      }
      if (agent !== undefined) {
        this.liveAgents.delete(agent);
        if (!agent.destroyed) {
          try {
            await agent.destroy();
          } catch {
            // Ignore cleanup failures.
          }
        }
      }
    }
  }

  /**
   * Open a POST {baseUrl}/responses request and wait for the first non-empty
   * raw body chunk. Everything before that point is eligible for failover;
   * the returned attempt exposes raw bytes only.
   */
  private async openRawResponseChannel(
    channel: ChannelConfig,
    headers: Record<string, string>,
    bodyString: string,
  ): Promise<RawChannelAttempt> {
    const controller = new AbortController();
    let firstByteTimer: ReturnType<typeof setTimeout> | undefined;
    let firstByteExpired = false;
    let response: UpstreamResponseLike | undefined;
    let inner: AsyncGenerator<Uint8Array, void, unknown> | undefined;
    let agent: Agent | undefined;
    let releasePromise: Promise<void> | null = null;
    const timeoutFailure = (): RetryableFailure =>
      new RetryableFailure(
        "timeout",
        channel.id,
        null,
        `timed out after ${formatSeconds(channel.firstByteTimeoutSec)}s`,
      );

    const clearFirstByteTimer = (): void => {
      if (firstByteTimer !== undefined) {
        clearTimeout(firstByteTimer);
        firstByteTimer = undefined;
      }
    };

    const destroyAgent = async (): Promise<void> => {
      if (agent === undefined) return;
      const current = agent;
      agent = undefined;
      this.liveAgents.delete(current);
      if (current.destroyed) return;
      try {
        await current.destroy();
      } catch {
        // Ignore cleanup failures.
      }
    };

    const release = (): Promise<void> => {
      if (releasePromise !== null) return releasePromise;
      releasePromise = (async () => {
        clearFirstByteTimer();
        try {
          controller.abort();
        } catch {
          // Ignore abort failures.
        }
        try {
          response?.body.destroy?.();
        } catch {
          // Ignore cleanup failures.
        }
        if (inner !== undefined) {
          try {
            await inner.return(undefined);
          } catch {
            // The generator may already have failed/completed.
          }
        }
        await destroyAgent();
      })();
      return releasePromise;
    };

    firstByteTimer = setTimeout(() => {
      firstByteExpired = true;
      try {
        controller.abort();
      } catch {
        // The first-byte error is surfaced through the catch blocks below.
      }
    }, Math.max(1, channel.firstByteTimeoutSec * 1000));

    let dispatcher: Dispatcher;
    if (this.injectedDispatcher !== undefined) {
      dispatcher = this.injectedDispatcher;
    } else {
      const connectTimeoutMs = Math.max(1, Math.round(channel.connectTimeoutSec * 1000));
      agent = new Agent({
        connectTimeout: connectTimeoutMs,
        headersTimeout: 0,
        bodyTimeout: 0,
      });
      this.liveAgents.add(agent);
      dispatcher = agent;
    }

    try {
      response = await this.requestFn(responsesUrl(channel), {
        method: "POST",
        headers,
        body: bodyString,
        dispatcher,
        signal: controller.signal,
        headersTimeout: 0,
        bodyTimeout: 0,
      });
    } catch (cause) {
      await release();
      if (firstByteExpired || isTimeoutError(cause)) throw timeoutFailure();
      throw new RetryableFailure("connection", channel.id, null, errorName(cause));
    }

    const body = response.body;
    if (typeof body.on === "function") {
      body.on("error", () => {
        // The async iterator / pending reads report the failure separately.
      });
    }

    if (firstByteExpired) {
      await release();
      throw timeoutFailure();
    }

    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      await release();
      throw failureForStatus(channel, status);
    }

    inner = iterateRawBody(body);
    let first: Uint8Array | null = null;
    try {
      for (;;) {
        const step = await inner.next();
        if (step.done) {
          throw new RetryableFailure("stream", channel.id, null, "stream ended before the first byte");
        }
        if (step.value.length === 0) {
          if (firstByteExpired) throw timeoutFailure();
          continue;
        }
        first = step.value;
        break;
      }
    } catch (cause) {
      await release();
      if (cause instanceof RetryableFailure) throw cause;
      if (firstByteExpired) throw timeoutFailure();
      if (cause instanceof UpstreamError) {
        throw new RetryableFailure("upstream", channel.id, null, cause.message);
      }
      throw new RetryableFailure("connection", channel.id, null, errorName(cause));
    }

    if (firstByteExpired) {
      await release();
      throw timeoutFailure();
    }
    if (first === null) {
      await release();
      throw timeoutFailure();
    }

    clearFirstByteTimer();
    const attemptRelease = release;
    const trackedRelease = async (): Promise<void> => {
      try {
        await attemptRelease();
      } finally {
        this.liveReleases.delete(trackedRelease);
      }
    };
    this.liveReleases.add(trackedRelease);
    return {
      channel,
      statusCode: status,
      contentType: responseHeader(response.headers, "content-type"),
      inner,
      first,
      release: trackedRelease,
    };
  }

  private async openChannel(
    channel: ChannelConfig,
    headers: Record<string, string>,
    bodyString: string,
  ): Promise<ChannelAttempt> {
    const controller = new AbortController();
    let firstByteTimer: ReturnType<typeof setTimeout> | undefined;
    let firstByteExpired = false;
    let response: UpstreamResponseLike | undefined;
    let inner: AsyncGenerator<ChatChunk, void, unknown> | undefined;
    let agent: Agent | undefined;
    let releasePromise: Promise<void> | null = null;

    const clearFirstByteTimer = (): void => {
      if (firstByteTimer !== undefined) {
        clearTimeout(firstByteTimer);
        firstByteTimer = undefined;
      }
    };

    const destroyAgent = async (): Promise<void> => {
      if (agent === undefined) return;
      const current = agent;
      agent = undefined;
      this.liveAgents.delete(current);
      if (current.destroyed) return;
      try {
        await current.destroy();
      } catch {
        // Ignore cleanup failures.
      }
    };

    const release = (): Promise<void> => {
      if (releasePromise !== null) return releasePromise;
      releasePromise = (async () => {
        clearFirstByteTimer();
        try {
          controller.abort();
        } catch {
          // Ignore abort failures.
        }
        try {
          response?.body.destroy?.();
        } catch {
          // Ignore cleanup failures.
        }
        if (inner !== undefined) {
          try {
            await inner.return(undefined);
          } catch {
            // The generator may already have failed/completed.
          }
        }
        await destroyAgent();
      })();
      return releasePromise;
    };

    firstByteTimer = setTimeout(() => {
      firstByteExpired = true;
      try {
        controller.abort();
      } catch {
        // The first-byte error is surfaced through the catch blocks below.
      }
    }, Math.max(1, channel.firstByteTimeoutSec * 1000));

    let dispatcher: Dispatcher;
    if (this.injectedDispatcher !== undefined) {
      dispatcher = this.injectedDispatcher;
    } else {
      // One Agent per attempt/stream: its connect timeout belongs to this
      // channel, and it is destroyed as soon as this attempt/stream ends, so
      // config hot reloads cannot leak Agents or sockets.
      const connectTimeoutMs = Math.max(1, Math.round(channel.connectTimeoutSec * 1000));
      agent = new Agent({
        connectTimeout: connectTimeoutMs,
        headersTimeout: 0,
        bodyTimeout: 0,
      });
      this.liveAgents.add(agent);
      dispatcher = agent;
    }

    try {
      response = await this.requestFn(upstreamUrl(channel), {
        method: "POST",
        headers,
        body: bodyString,
        dispatcher,
        signal: controller.signal,
        headersTimeout: 0,
        bodyTimeout: 0,
      });
    } catch (cause) {
      await release();
      if (firstByteExpired || isTimeoutError(cause)) {
        throw new RetryableFailure(
          "timeout",
          channel.id,
          null,
          `timed out after ${formatSeconds(channel.firstByteTimeoutSec)}s`,
        );
      }
      throw new RetryableFailure("connection", channel.id, null, errorName(cause));
    }

    // Keep an error listener attached for the entire body lifetime so an abort
    // or early destroy can never surface as an unhandled 'error' event.
    const body = response.body;
    if (typeof body.on === "function") {
      body.on("error", () => {
        // The async iterator / pending reads report the failure separately.
      });
    }

    if (firstByteExpired) {
      await release();
      throw new RetryableFailure(
        "timeout",
        channel.id,
        null,
        `timed out after ${formatSeconds(channel.firstByteTimeoutSec)}s`,
      );
    }

    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      await release();
      const failure = failureForStatus(channel, status);
      if (failure instanceof UpstreamError) throw failure;
      throw failure;
    }

    inner = parseChatChunks(body, channel);
    let firstStep: IteratorResult<ChatChunk>;
    try {
      firstStep = await inner.next();
    } catch (cause) {
      await release();
      if (firstByteExpired) {
        throw new RetryableFailure(
          "timeout",
          channel.id,
          null,
          `timed out after ${formatSeconds(channel.firstByteTimeoutSec)}s`,
        );
      }
      if (cause instanceof UpstreamError) {
        throw new RetryableFailure("upstream", channel.id, null, cause.message);
      }
      throw new RetryableFailure("connection", channel.id, null, errorName(cause));
    }

    if (firstByteExpired) {
      await release();
      throw new RetryableFailure(
        "timeout",
        channel.id,
        null,
        `timed out after ${formatSeconds(channel.firstByteTimeoutSec)}s`,
      );
    }
    if (firstStep.done) {
      await release();
      throw new RetryableFailure(
        "stream",
        channel.id,
        null,
        "stream ended before the first visible chunk",
      );
    }

    clearFirstByteTimer();
    const attemptRelease = release;
    const trackedRelease = async (): Promise<void> => {
      try {
        await attemptRelease();
      } finally {
        this.liveReleases.delete(trackedRelease);
      }
    };
    this.liveReleases.add(trackedRelease);
    return {
      channel,
      inner,
      first: firstStep.value,
      release: trackedRelease,
    };
  }
}
