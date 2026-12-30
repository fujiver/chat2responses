/**
 * HTTP runtime for the chat2responses gateway.
 *
 * `createApp` wires Fastify 5 around three collaborators:
 *  - configuration (`AppConfig`, or a YAML path loaded synchronously),
 *  - an upstream client (`UpstreamLike`; tests inject a fake, production uses
 *    `UpstreamClient`),
 *  - the protocol modules (`translateRequest`, `ResponsesStreamTranslator`,
 *    `collectResponse`), reached lazily through `protocolAdapters` so tests
 *    can replace the seams without touching protocol internals.
 *
 * Lifecycle contract (docs/contracts.md section 6):
 *  - Downstream requests are not authenticated: no Authorization header is
 *    required, and any Authorization / api_keys value sent by a client is
 *    ignored (never validated). Legacy server.api_keys in YAML is ignored too.
 *  - `upstream.open(plan)` is awaited before any response bytes are written.
 *  - SSE is written only after the upstream stream is opened, through
 *    `reply.hijack()` + `writeHead` + `pipeline(Readable.from(...), reply.raw)`.
 *  - `opened.close()` runs exactly once on success, failure and client
 *    disconnect; the `finally` block of the SSE generator owns it.
 *  - `upstream.close()` runs from Fastify's `onClose` hook.
 *  - YAML hot reload: when the app was created from a config path (default
 *    `watch: true`), a polling watcher reloads the file, atomically swaps the
 *    config used by new requests (models/channels, log level), and
 *    notifies the upstream via `updateConfig?.(config)`. In-flight requests
 *    keep using the stream they already opened. Failed reloads keep the old
 *    config and only log one line.
 */
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { loadConfig, type AppConfig, type LogLevel } from "./config.js";
import { GatewayError, type ErrorEnvelope } from "./errors.js";
import type { ChatChunk, RequestPlan } from "./protocol/types.js";
import {
  UpstreamClient,
  type NegotiatedRequest,
  type OpenedNegotiatedStream,
  type OpenedStream,
} from "./upstream.js";
import { watchConfigFile, type ConfigWatcher } from "./configWatcher.js";

/** Global request body limit (Codex contexts can exceed Fastify's 1 MiB default). */
export const BODY_LIMIT_BYTES = 64 * 1024 * 1024;

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  "X-Accel-Buffering": "no",
} as const;

/** Structural view of an opened upstream stream (see `src/upstream.ts`). */
export interface OpenedStreamLike {
  readonly channel?: unknown;
  readonly chunks: AsyncIterable<ChatChunk>;
  close(): Promise<void>;
}

/** Structural view of the upstream client; fakes implement this in tests. */
export interface UpstreamLike {
  open(plan: RequestPlan): Promise<OpenedStreamLike>;
  close(): Promise<void>;
  /** Optional hot-reload hook: adopt a newly loaded config for future requests. */
  updateConfig?(config: AppConfig): void;
  /**
   * Relay upstream `GET {baseUrl}/models`. When omitted (e.g. simple test
   * fakes), `/v1/models` falls back to the configured downstream model names.
   */
  listModels?(): Promise<Record<string, unknown>>;
  /**
   * Route a raw Responses request across chat-format and responses-format
   * channels. Real `UpstreamClient` implements this; simple fakes without it
   * take the legacy translate-then-open path (chat only).
   */
  openNegotiated?(input: NegotiatedRequest): Promise<OpenedNegotiatedStream>;
}

export interface CreateAppOptions {
  /** Injected upstream (tests); defaults to a real `UpstreamClient`. */
  upstream?: UpstreamLike;
  /** `false` silences Fastify/pino (tests). Otherwise the YAML log level applies. */
  logger?: boolean;
  /**
   * Watch the YAML file for changes. Defaults to true when `config` is a path,
   * false when an already loaded `AppConfig` object is passed.
   */
  watch?: boolean;
  /** Poll interval for `fs.watchFile` (tests use a few tens of ms). */
  watchIntervalMs?: number;
}

export interface StreamTranslatorLike {
  translate(
    chunks: AsyncIterable<ChatChunk>,
  ): AsyncGenerator<Record<string, unknown>, void, unknown>;
}

/** Minimal logger surface used by the business lifecycle log lines. */
export interface LoggerLike {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
  error(payload: Record<string, unknown>, message: string): void;
}

// ---------------------------------------------------------------------------
// Protocol seams
// ---------------------------------------------------------------------------

/**
 * Thin lazy adapters around the protocol modules.
 *
 * The real modules are imported dynamically on each call (ESM caches them),
 * which keeps app construction free of protocol side effects and lets tests
 * replace these three seams with `vi.spyOn`. In production they always reach
 * the real `src/protocol/request.ts` / `src/protocol/stream.ts` code.
 */
export const protocolAdapters = {
  async translateRequest(body: unknown): Promise<RequestPlan> {
    const mod = await import("./protocol/request.js");
    return mod.translateRequest(body);
  },
  async createTranslator(plan: RequestPlan): Promise<StreamTranslatorLike> {
    const mod = await import("./protocol/stream.js");
    return new mod.ResponsesStreamTranslator(plan);
  },
  async collectResponse(
    plan: RequestPlan,
    chunks: AsyncIterable<ChatChunk>,
  ): Promise<Record<string, unknown>> {
    const mod = await import("./protocol/stream.js");
    return mod.collectResponse(plan, chunks);
  },
} satisfies {
  translateRequest(body: unknown): Promise<RequestPlan>;
  createTranslator(plan: RequestPlan): Promise<StreamTranslatorLike>;
  collectResponse(
    plan: RequestPlan,
    chunks: AsyncIterable<ChatChunk>,
  ): Promise<Record<string, unknown>>;
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envelope(
  message: string,
  code: string,
  errorType = "invalid_request_error",
): ErrorEnvelope {
  return { error: { message, type: errorType, param: null, code } };
}

const INTERNAL_ERROR_MESSAGE = "Internal server error.";

function serverErrorBody(): ErrorEnvelope {
  return envelope(INTERNAL_ERROR_MESSAGE, "internal_error", "server_error");
}

/** Convert once; repeated calls return the same promise (idempotent close). */
function onceAsync(fn: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (pending === undefined) {
      pending = Promise.resolve().then(fn);
    }
    return pending;
  };
}

/** Map YAML log levels to pino levels (CRITICAL -> fatal, WARNING -> warn). */
const PINO_LEVELS: Record<LogLevel, string> = {
  DEBUG: "debug",
  INFO: "info",
  WARNING: "warn",
  ERROR: "error",
  CRITICAL: "fatal",
};

export function pinoLevelFor(level: LogLevel): string {
  return PINO_LEVELS[level] ?? "info";
}

function formatField(value: string | boolean | null | undefined): string {
  return value === null || value === undefined ? "-" : String(value);
}

interface LifecycleFields {
  model: string | null;
  stream: boolean | null;
  channel: string | null;
  elapsedMs: number;
  errorCode: string | null;
}

/**
 * One business lifecycle line per event. The payload carries structured
 * fields for log processors; the message mirrors the historical key=value
 * format so operators can grep it. Prompt text, credentials and upstream
 * error bodies are never passed here.
 */
function emitLifecycle(
  log: LoggerLike,
  level: "info" | "warn" | "error",
  event: "start" | "complete" | "failed" | "cancelled",
  fields: LifecycleFields,
): void {
  const errorCode = fields.errorCode ?? "-";
  const message =
    `responses.${event} model=${formatField(fields.model)} ` +
    `stream=${formatField(fields.stream)} ` +
    `channel=${formatField(fields.channel)} ` +
    `elapsed_ms=${fields.elapsedMs.toFixed(1)} ` +
    `error_code=${errorCode}`;
  const payload: Record<string, unknown> = {
    model: fields.model,
    stream: fields.stream,
    channel: fields.channel,
    elapsed_ms: Number(fields.elapsedMs.toFixed(1)),
    error_code: errorCode,
  };
  log[level](payload, message);
}

function channelIdOf(opened: OpenedStreamLike): string | null {
  const channel = opened.channel;
  if (typeof channel === "object" && channel !== null) {
    const id = (channel as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

/** Normalize raw pass-through chunks to Buffers for Readable/pipeline. */
async function* bufferChunks(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Buffer, void, unknown> {
  for await (const chunk of chunks) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

function failedEventCode(event: Record<string, unknown>): string {
  const response = event.response;
  if (isRecord(response)) {
    const error = response.error;
    if (isRecord(error)) {
      const code = error.code;
      if (typeof code === "string" && code.length > 0) return code;
    }
  }
  return "upstream_stream_error";
}

// ---------------------------------------------------------------------------
// SSE encoding
// ---------------------------------------------------------------------------

export interface SseStreamOptions {
  plan: RequestPlan;
  opened: OpenedStreamLike;
  channelId: string | null;
  /** `performance.now()` captured when the request started. */
  startedAt: number;
  /** Idempotent closer for `opened`, shared with the disconnect listener. */
  closeOpened: () => Promise<void>;
  log: LoggerLike;
  /** True once the downstream client has gone away. */
  isClientClosed?: () => boolean;
}

/**
 * Encode translated Responses events as SSE frames.
 *
 * Frame shape: `event: <type>\ndata: <JSON.stringify(event)>\n\n`, UTF-8, with
 * non-ASCII characters left unescaped. Completion/failure/cancellation logging
 * happens here (at most once), never per token. `opened` is closed in
 * `finally`; an early `return()` from the consumer runs `finally` without
 * being mistaken for a failure or a completion.
 */
export async function* encodeSseStream(
  options: SseStreamOptions,
): AsyncGenerator<Buffer, void, unknown> {
  const { plan, opened, channelId, startedAt, closeOpened, log, isClientClosed } = options;
  const fields = (errorCode: string | null): LifecycleFields => ({
    model: plan.model,
    stream: plan.stream,
    channel: channelId,
    elapsedMs: performance.now() - startedAt,
    errorCode,
  });
  let failedCode: string | null = null;
  let finalLogged = false;
  try {
    const translator = await protocolAdapters.createTranslator(plan);
    for await (const event of translator.translate(opened.chunks)) {
      const eventType = typeof event.type === "string" ? event.type : "";
      if (eventType === "response.failed") failedCode = failedEventCode(event);
      yield Buffer.from(
        `event: ${eventType}\ndata: ${JSON.stringify(event)}\n\n`,
        "utf8",
      );
    }
    if (isClientClosed?.() === true) {
      emitLifecycle(log, "info", "cancelled", fields("cancelled"));
    } else if (failedCode === null) {
      emitLifecycle(log, "info", "complete", fields(null));
    } else {
      emitLifecycle(log, "warn", "failed", fields(failedCode));
    }
    finalLogged = true;
  } catch (error) {
    if (isClientClosed?.() === true) {
      emitLifecycle(log, "info", "cancelled", fields("cancelled"));
    } else {
      emitLifecycle(log, "error", "failed", fields(failedCode ?? "internal_error"));
    }
    finalLogged = true;
    throw error;
  } finally {
    if (!finalLogged) {
      // The consumer stopped pulling (client disconnect / pipeline destroyed
      // the source) before the stream reached a terminal event.
      emitLifecycle(log, "info", "cancelled", fields("cancelled"));
    }
    await closeOpened();
  }
}

// ---------------------------------------------------------------------------
// Error description for unexpected failures (never sent to the client)
// ---------------------------------------------------------------------------

/**
 * Redact configured credentials and cap the size of an unexpected error's
 * message/stack before it reaches the server log. Gateway errors are mapped
 * to envelopes and never logged with their message.
 */
function buildRedactor(config: AppConfig): (text: string) => string {
  const secrets = new Set<string>();
  for (const item of config.server.apiKeys) secrets.add(item.key);
  for (const model of config.models) {
    for (const channel of model.channels) {
      if (channel.apiKey) secrets.add(channel.apiKey);
    }
  }
  return (text: string): string => {
    let result = text;
    for (const secret of secrets) {
      if (secret.length > 0) result = result.split(secret).join("***");
    }
    return result.length > 2000 ? `${result.slice(0, 2000)}...` : result;
  };
}

function describeUnexpectedError(
  error: unknown,
  redact: (text: string) => string,
): Record<string, unknown> {
  if (error instanceof Error) {
    const rawCode = (error as { code?: unknown }).code;
    return {
      name: error.name,
      code: typeof rawCode === "string" ? rawCode : null,
      message: redact(error.message),
      stack: error.stack === undefined ? null : redact(error.stack),
    };
  }
  return { message: redact(String(error)) };
}

/** One-line, redacted, length-capped reason for a failed config reload. */
function summarizeReloadError(error: unknown, redact: (text: string) => string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = redact(raw).replace(/\s+/g, " ").trim();
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

function countChannels(config: AppConfig): number {
  let total = 0;
  for (const model of config.models) total += model.channels.length;
  return total;
}

/**
 * Exactly one log record per reload attempt. Successful reloads report the
 * generation and the new model/channel counts; host/port changes do not move
 * the listener and are surfaced as a warning on that same record.
 */
function emitReloadSuccess(
  log: LoggerLike,
  config: AppConfig,
  generation: number,
  listenerChanged: boolean,
): void {
  const models = config.models.length;
  const channels = countChannels(config);
  const payload: Record<string, unknown> = {
    outcome: "ok",
    generation,
    models,
    channels,
    log_level: config.server.logLevel,
    host_port_changed: listenerChanged,
  };
  let message =
    `config.reload ok generation=${generation} models=${models} ` +
    `channels=${channels} log_level=${config.server.logLevel}`;
  if (listenerChanged) {
    payload.requested_host = config.server.host;
    payload.requested_port = config.server.port;
    message +=
      ` host_port_changed=true requested_host=${config.server.host} ` +
      `requested_port=${config.server.port}`;
    log.warn(payload, message);
    return;
  }
  log.info(payload, message);
}

function emitReloadFailure(
  log: LoggerLike,
  generation: number,
  configPath: string,
  reason: string,
): void {
  log.error(
    { outcome: "failed", generation, path: configPath, error: reason },
    `config.reload failed generation=${generation} path=${configPath} error=${reason}`,
  );
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

interface RuntimeState {
  config: AppConfig;
  generation: number;
}

export function createApp(
  config: AppConfig | string,
  options: CreateAppOptions = {},
): FastifyInstance {
  const configPath = typeof config === "string" ? config : null;
  const cfg = configPath !== null ? loadConfig(configPath) : (config as AppConfig);
  const upstream: UpstreamLike = options.upstream ?? new UpstreamClient(cfg);
  const logger = options.logger === false ? false : { level: pinoLevelFor(cfg.server.logLevel) };
  let state: RuntimeState = {
    config: cfg,
    generation: 1,
  };

  const app: FastifyInstance = Fastify({
    bodyLimit: BODY_LIMIT_BYTES,
    logger,
  });

  /**
   * Load the YAML file again and apply it to future requests. Never throws:
   * every failure produces one reload log and keeps the previous state.
   */
  const applyReload = async (): Promise<void> => {
    if (configPath === null) return;
    const log = app.log as unknown as LoggerLike;
    const activeGeneration = state.generation;
    const activeConfig = state.config;

    let nextConfig: AppConfig;
    try {
      nextConfig = loadConfig(configPath);
    } catch (error) {
      emitReloadFailure(
        log,
        activeGeneration,
        configPath,
        summarizeReloadError(error, buildRedactor(activeConfig)),
      );
      return;
    }

    const listenerChanged =
      nextConfig.server.host !== activeConfig.server.host ||
      nextConfig.server.port !== activeConfig.server.port;
    try {
      upstream.updateConfig?.(nextConfig);
    } catch (error) {
      // The upstream rejected the new configuration; keep the old snapshot so
      // routing stays consistent with what the upstream is using.
      emitReloadFailure(
        log,
        activeGeneration,
        configPath,
        summarizeReloadError(error, buildRedactor(nextConfig)),
      );
      return;
    }

    const nextGeneration = activeGeneration + 1;
    // Single assignment: a request observes either the complete old snapshot
    // or the complete new one, never a mix of models.
    state = {
      config: nextConfig,
      generation: nextGeneration,
    };
    if (options.logger !== false) {
      try {
        (app.log as unknown as { level: string }).level = pinoLevelFor(
          nextConfig.server.logLevel,
        );
      } catch {
        // Log level is best-effort; the new config is already active.
      }
    }
    emitReloadSuccess(log, nextConfig, nextGeneration, listenerChanged);
  };

  // String config paths watch by default; AppConfig objects have no file.
  const watcher: ConfigWatcher | null =
    configPath !== null && (options.watch ?? true)
      ? watchConfigFile({
          path: configPath,
          intervalMs: options.watchIntervalMs,
          onTrigger: applyReload,
        })
      : null;

  app.decorate("reloadConfig", async (): Promise<void> => {
    if (configPath === null) return;
    if (watcher !== null) {
      await watcher.reload();
    } else {
      await applyReload();
    }
  });

  app.addHook("onClose", async () => {
    watcher?.close();
    await upstream.close();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof GatewayError) {
      return reply.code(error.statusCode).send(error.toBody());
    }

    // Fastify content-type parser / body-limit failures arrive here instead
    // of in the route handler. Normalize them to the shared envelope instead
    // of Fastify's default `{statusCode, error, message}` shape.
    const fastifyError = error as { code?: unknown };
    const code = typeof fastifyError.code === "string" ? fastifyError.code : "";
    if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
      emitLifecycle(
        request.log as unknown as LoggerLike,
        "warn",
        "failed",
        { model: null, stream: null, channel: null, elapsedMs: 0, errorCode: "invalid_json" },
      );
      return reply.code(400).send(envelope("Request body is not valid JSON.", "invalid_json"));
    }
    if (
      code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" ||
      code === "FST_ERR_CTP_INVALID_CONTENT_LENGTH" ||
      code === "FST_ERR_CTP_BODY_TOO_LARGE"
    ) {
      const tooLarge = code === "FST_ERR_CTP_BODY_TOO_LARGE";
      const message = tooLarge
        ? "Request body is too large."
        : code === "FST_ERR_CTP_INVALID_MEDIA_TYPE"
          ? "Unsupported Content-Type. Use application/json."
          : "Invalid request body.";
      emitLifecycle(
        request.log as unknown as LoggerLike,
        "warn",
        "failed",
        { model: null, stream: null, channel: null, elapsedMs: 0, errorCode: "invalid_request" },
      );
      return reply.code(tooLarge ? 413 : 400).send(envelope(message, "invalid_request"));
    }

    // Unknown failure: log a redacted description (never sent to the client)
    // and answer with the generic 500 envelope.
    request.log.error(
      { err: describeUnexpectedError(error, buildRedactor(state.config)) },
      "Unhandled error while processing request",
    );
    return reply.code(500).send(serverErrorBody());
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  app.get("/v1/models", async () => {
    if (typeof upstream.listModels === "function") {
      return upstream.listModels();
    }
    return {
      object: "list",
      data: state.config.models.map((model) => ({
        id: model.name,
        object: "model",
        created: 0,
        owned_by: "chat2responses",
      })),
    };
  });

  app.post(
    "/v1/responses",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const startedAt = performance.now();
      let model: string | null = null;
      let streamFlag: boolean | null = null;
      let channelId: string | null = null;
      let closeOpened: (() => Promise<void>) | null = null;
      let handedOffToSse = false;

      const log = request.log as unknown as LoggerLike;

      try {
        const body: unknown = request.body;
        if (!isRecord(body)) {
          throw new GatewayError("Request body must be a JSON object.", {
            statusCode: 400,
            code: "invalid_request",
            errorType: "invalid_request_error",
          });
        }

        const negotiate = upstream.openNegotiated?.bind(upstream);
        let negotiated: OpenedNegotiatedStream;
        if (negotiate !== undefined) {
          // Minimal envelope needed before any upstream call: an upstream may
          // be a raw Responses channel, so full Chat conversion is lazy.
          const rawModel = body.model;
          if (typeof rawModel !== "string" || rawModel.trim().length === 0) {
            throw new GatewayError("'model' is required and must be a non-empty string.", {
              statusCode: 400,
              code: "invalid_request",
              errorType: "invalid_request_error",
              param: "model",
            });
          }
          if (
            Object.prototype.hasOwnProperty.call(body, "stream") &&
            typeof body.stream !== "boolean"
          ) {
            throw new GatewayError("'stream' must be a boolean.", {
              statusCode: 400,
              code: "invalid_request",
              errorType: "invalid_request_error",
              param: "stream",
            });
          }
          model = rawModel;
          streamFlag = body.stream === true;
          emitLifecycle(log, "info", "start", {
            model,
            stream: streamFlag,
            channel: null,
            elapsedMs: 0,
            errorCode: null,
          });
          negotiated = await negotiate({
            model: rawModel,
            stream: streamFlag,
            rawBody: body,
            makeChatPlan: () => protocolAdapters.translateRequest(body),
          });
        } else {
          // Compatibility path for injected upstreams without openNegotiated.
          const translated = await protocolAdapters.translateRequest(body);
          model = translated.model;
          streamFlag = translated.stream;
          emitLifecycle(log, "info", "start", {
            model,
            stream: streamFlag,
            channel: null,
            elapsedMs: 0,
            errorCode: null,
          });
          const opened = await upstream.open(translated);
          negotiated = {
            kind: "chat",
            plan: translated,
            stream: opened as unknown as OpenedStream,
          };
        }

        if (negotiated.kind === "chat") {
          const plan = negotiated.plan;
          const opened = negotiated.stream;
          model = plan.model;
          streamFlag = plan.stream;
          channelId = channelIdOf(opened);
          const close = onceAsync(() => opened.close());
          closeOpened = close;

          if (plan.stream) {
            const raw = reply.raw;
            let clientClosed = false;
            // Node's async-generator cleanup cannot interrupt an await on the
            // upstream chunk iterator; closing the opened stream on socket
            // close makes real upstream streams abort and lets the generator's
            // finally run. `onceAsync` keeps opened.close() to a single call.
            const onRawClose = (): void => {
              if (!raw.writableFinished) {
                clientClosed = true;
                void close().catch(() => {
                  // The generator's finally will surface close failures; this
                  // listener only triggers cancellation.
                });
              }
            };
            raw.once("close", onRawClose);

            reply.hijack();
            raw.writeHead(200, SSE_HEADERS);
            handedOffToSse = true;
            try {
              const source = Readable.from(
                encodeSseStream({
                  plan,
                  opened,
                  channelId,
                  startedAt,
                  closeOpened: close,
                  log,
                  isClientClosed: () => clientClosed,
                }),
                { objectMode: false },
              );
              await pipeline(source, raw);
              return reply;
            } catch {
              // The SSE generator already logged the failure (or cancellation);
              // headers are on the wire, so the only safe action is to stop.
              return reply;
            } finally {
              raw.off("close", onRawClose);
            }
          }

          let result: Record<string, unknown>;
          try {
            result = await protocolAdapters.collectResponse(plan, opened.chunks);
          } finally {
            await close();
          }
          emitLifecycle(log, "info", "complete", {
            model,
            stream: streamFlag,
            channel: channelId,
            elapsedMs: performance.now() - startedAt,
            errorCode: null,
          });
          return reply.send(result);
        }

        // Responses-format channel: relay the upstream body as-is. Only the
        // model field was mapped to upstream_model inside UpstreamClient.
        const rawOpened = negotiated;
        channelId = rawOpened.channel.id;
        const close = onceAsync(() => rawOpened.close());
        closeOpened = close;

        if (streamFlag) {
          const raw = reply.raw;
          const headers: Record<string, string> = {
            "Content-Type": rawOpened.contentType ?? "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
          };
          let clientClosed = false;
          const onRawClose = (): void => {
            if (!raw.writableFinished) {
              clientClosed = true;
              void close().catch(() => {
                // The stream implementation also surfaces cleanup failures.
              });
            }
          };
          raw.once("close", onRawClose);

          reply.hijack();
          raw.writeHead(rawOpened.statusCode, headers);
          handedOffToSse = true;
          try {
            const source = Readable.from(bufferChunks(rawOpened.chunks), { objectMode: false });
            await pipeline(source, raw);
            if (!clientClosed) {
              emitLifecycle(log, "info", "complete", {
                model,
                stream: streamFlag,
                channel: channelId,
                elapsedMs: performance.now() - startedAt,
                errorCode: null,
              });
            }
            return reply;
          } catch (error) {
            emitLifecycle(log, clientClosed ? "info" : "warn", clientClosed ? "cancelled" : "failed", {
              model,
              stream: streamFlag,
              channel: channelId,
              elapsedMs: performance.now() - startedAt,
              errorCode: clientClosed
                ? "cancelled"
                : error instanceof GatewayError
                  ? error.code
                  : "upstream_stream_error",
            });
            return reply;
          } finally {
            raw.off("close", onRawClose);
            await close().catch(() => {
              // The stream has already ended or been aborted.
            });
          }
        }

        const parts: Buffer[] = [];
        try {
          for await (const chunk of rawOpened.chunks) {
            parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
        } finally {
          await close();
        }
        emitLifecycle(log, "info", "complete", {
          model,
          stream: streamFlag,
          channel: channelId,
          elapsedMs: performance.now() - startedAt,
          errorCode: null,
        });
        return reply
          .code(rawOpened.statusCode)
          .header("Content-Type", rawOpened.contentType ?? "application/json")
          .send(Buffer.concat(parts));
      } catch (error) {
        if (handedOffToSse) {
          // Never turn a post-hijack error into an HTTP error.
          return reply;
        }
        if (closeOpened !== null) {
          try {
            await closeOpened();
          } catch {
            // Preserve the original failure below.
          }
        }
        if (error instanceof GatewayError) {
          emitLifecycle(log, "warn", "failed", {
            model,
            stream: streamFlag,
            channel: channelId,
            elapsedMs: performance.now() - startedAt,
            errorCode: error.code,
          });
        } else {
          emitLifecycle(log, "error", "failed", {
            model,
            stream: streamFlag,
            channel: channelId,
            elapsedMs: performance.now() - startedAt,
            errorCode: "internal_error",
          });
        }
        throw error;
      }
    },
  );

  return app;
}

export type { FastifyInstance };
