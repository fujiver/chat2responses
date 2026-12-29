/**
 * Translate normalized Chat Completions chunks into Responses SSE events.
 *
 * The translator owns the Responses-side state machine only: it consumes an
 * `AsyncIterable<ChatChunk>` and yields plain JSON-serializable event objects.
 * It has no network, Fastify or upstream-SSE dependency; the caller is
 * responsible for encoding events as `event:`/`data:` frames and for closing
 * the upstream stream.
 */
import { UpstreamError } from "../errors.js";
import {
  newId,
  type ChatChunk,
  type RequestPlan,
  type ToolCallDelta,
  type ToolKind,
} from "./types.js";

const TERMINAL_EVENTS = new Set(["response.completed", "response.failed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Best-effort non-throwing conversion used for upstream usage numbers.
 * Mirrors the Python `_as_int` helper: null/bool/non-numeric values fall back
 * to the supplied default, floats truncate toward zero and numeric strings
 * are parsed as signed decimal integers.
 */
function asInt(value: unknown, defaultValue: number | null): number | null {
  if (value === null || value === undefined || typeof value === "boolean") {
    return defaultValue;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return defaultValue;
    return Math.trunc(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return defaultValue;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isNaN(parsed) ? defaultValue : parsed;
  }
  return defaultValue;
}

/**
 * Map a raw Chat Completions usage object to the Responses shape.
 *
 * Missing values (including a completely absent usage object) become zeros
 * while the full nested structure is always emitted.
 */
function mapUsage(raw: unknown): Record<string, unknown> {
  const usage = isRecord(raw) ? raw : {};
  const promptDetails = isRecord(usage["prompt_tokens_details"])
    ? usage["prompt_tokens_details"]
    : {};
  const completionDetails = isRecord(usage["completion_tokens_details"])
    ? usage["completion_tokens_details"]
    : {};

  const inputTokens = asInt(usage["prompt_tokens"], 0) ?? 0;
  const outputTokens = asInt(usage["completion_tokens"], 0) ?? 0;
  let totalTokens = asInt(usage["total_tokens"], null);
  if (totalTokens === null) {
    totalTokens = inputTokens + outputTokens;
  }

  return {
    input_tokens: inputTokens,
    input_tokens_details: {
      cached_tokens: asInt(promptDetails["cached_tokens"], 0) ?? 0,
    },
    output_tokens: outputTokens,
    output_tokens_details: {
      reasoning_tokens: asInt(completionDetails["reasoning_tokens"], 0) ?? 0,
    },
    total_tokens: totalTokens,
  };
}

/**
 * Extract `{"input": "<raw>"}` produced for custom tools.
 *
 * Falls back to the raw argument string when it is not JSON, is not an
 * object, has no `input` field, or the `input` value is not a string.
 */
function unwrapCustomInput(rawArguments: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return rawArguments;
  }
  if (isRecord(parsed) && typeof parsed["input"] === "string") {
    return parsed["input"];
  }
  return rawArguments;
}

function errorMessage(exc: unknown): string {
  if (exc instanceof Error) {
    return exc.message || exc.name || "Error";
  }
  if (typeof exc === "string") {
    return exc || "Error";
  }
  if (exc === null || exc === undefined) {
    return "Error";
  }
  try {
    const text = String(exc);
    return text || "Error";
  } catch {
    return "Error";
  }
}

interface MessageState {
  state: "message";
  id: string;
  outputIndex: number;
  textParts: string[];
}

interface ReasoningState {
  state: "reasoning";
  id: string;
  outputIndex: number;
  textParts: string[];
}

interface ToolState {
  state: "tool";
  index: number;
  upstreamId: string | null;
  chatName: string | null;
  arguments: string[];
  outputIndex: number | null;
  toolKind: ToolKind | null;
  name: string | null;
  namespace: string | null;
  itemId: string | null;
  callId: string | null;
}

type ItemState = MessageState | ReasoningState | ToolState;

/** Mutable state for a single translation run. */
class StreamRun {
  private readonly plan: RequestPlan;
  private readonly createdAt: number;
  private sequence = 0;
  private readonly items: ItemState[] = [];
  private message: MessageState | null = null;
  private reasoning: ReasoningState | null = null;
  private readonly tools = new Map<number, ToolState>();
  private usageRaw: unknown = null;
  private readonly completed: Record<string, unknown>[] = [];

  constructor(plan: RequestPlan) {
    this.plan = plan;
    this.createdAt = Math.floor(Date.now() / 1000);
  }

  // ------------------------------------------------------------------ events
  private event(type: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
    const event: Record<string, unknown> = {
      type,
      sequence_number: this.sequence,
    };
    this.sequence += 1;
    Object.assign(event, fields);
    return event;
  }

  private response(
    status: string,
    options: {
      output?: Record<string, unknown>[];
      usage?: Record<string, unknown> | null;
      error?: Record<string, unknown> | null;
    } = {},
  ): Record<string, unknown> {
    const payload = isRecord(this.plan.chatPayload) ? this.plan.chatPayload : {};
    const parallelToolCalls = payload["parallel_tool_calls"] ?? true;
    const toolChoice = payload["tool_choice"] ?? "auto";
    return {
      id: this.plan.responseId,
      object: "response",
      created_at: this.createdAt,
      status,
      error: options.error ?? null,
      incomplete_details: null,
      instructions: null,
      model: this.plan.model,
      output: options.output ?? [],
      parallel_tool_calls: parallelToolCalls,
      previous_response_id: null,
      reasoning: { effort: null, summary: null },
      store: false,
      temperature: payload["temperature"] ?? null,
      text: { format: { type: "text" } },
      tool_choice: toolChoice,
      tools: [],
      top_p: payload["top_p"] ?? null,
      truncation: "disabled",
      usage: options.usage ?? null,
      metadata: {},
    };
  }

  createdEvent(): Record<string, unknown> {
    return this.event("response.created", {
      response: this.response("in_progress"),
    });
  }

  progressEvent(): Record<string, unknown> {
    return this.event("response.in_progress", {
      response: this.response("in_progress"),
    });
  }

  completedEvent(): Record<string, unknown> {
    return this.event("response.completed", {
      response: this.response("completed", {
        output: [...this.completed],
        usage: mapUsage(this.usageRaw),
      }),
    });
  }

  failedEvent(exc: unknown): Record<string, unknown> {
    return this.event("response.failed", {
      response: this.response("failed", {
        output: [...this.completed],
        usage: null,
        error: {
          code: "upstream_stream_error",
          type: "server_error",
          message: errorMessage(exc),
        },
      }),
    });
  }

  // --------------------------------------------------------------- chunk in
  processChunk(chunk: ChatChunk): Record<string, unknown>[] {
    if (chunk.usage !== null && chunk.usage !== undefined) {
      this.usageRaw = chunk.usage;
    }
    const events: Record<string, unknown>[] = [];
    // A single chunk may carry all three kinds; fixed order:
    // reasoning -> content -> tool calls.
    if (chunk.reasoningDelta) {
      events.push(...this.consumeReasoning(chunk.reasoningDelta));
    }
    if (chunk.contentDelta) {
      events.push(...this.consumeContent(chunk.contentDelta));
    }
    for (const delta of chunk.toolCallDeltas ?? []) {
      events.push(...this.consumeToolDelta(delta));
    }
    return events;
  }

  private consumeContent(delta: string): Record<string, unknown>[] {
    const events: Record<string, unknown>[] = [];
    let message = this.message;
    if (message === null) {
      message = {
        state: "message",
        id: newId("msg"),
        outputIndex: this.items.length,
        textParts: [],
      };
      this.message = message;
      this.items.push(message);
      events.push(
        this.event("response.output_item.added", {
          output_index: message.outputIndex,
          item: {
            id: message.id,
            type: "message",
            status: "in_progress",
            role: "assistant",
            content: [],
          },
        }),
      );
      events.push(
        this.event("response.content_part.added", {
          item_id: message.id,
          output_index: message.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }),
      );
    }
    message.textParts.push(delta);
    events.push(
      this.event("response.output_text.delta", {
        item_id: message.id,
        output_index: message.outputIndex,
        content_index: 0,
        delta,
      }),
    );
    return events;
  }

  private consumeReasoning(delta: string): Record<string, unknown>[] {
    const events: Record<string, unknown>[] = [];
    let reasoning = this.reasoning;
    if (reasoning === null) {
      reasoning = {
        state: "reasoning",
        id: newId("rs"),
        outputIndex: this.items.length,
        textParts: [],
      };
      this.reasoning = reasoning;
      this.items.push(reasoning);
      events.push(
        this.event("response.output_item.added", {
          output_index: reasoning.outputIndex,
          item: { id: reasoning.id, type: "reasoning", summary: [] },
        }),
      );
      events.push(
        this.event("response.reasoning_summary_part.added", {
          item_id: reasoning.id,
          output_index: reasoning.outputIndex,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        }),
      );
    }
    reasoning.textParts.push(delta);
    events.push(
      this.event("response.reasoning_summary_text.delta", {
        item_id: reasoning.id,
        output_index: reasoning.outputIndex,
        summary_index: 0,
        delta,
      }),
    );
    return events;
  }

  private consumeToolDelta(delta: ToolCallDelta): Record<string, unknown>[] {
    let state = this.tools.get(delta.index);
    if (state === undefined) {
      state = {
        state: "tool",
        index: delta.index,
        upstreamId: null,
        chatName: null,
        arguments: [],
        outputIndex: null,
        toolKind: null,
        name: null,
        namespace: null,
        itemId: null,
        callId: null,
      };
      this.tools.set(delta.index, state);
    }

    // First non-empty id/name wins; later repeats are ignored.
    if (!state.upstreamId && delta.id) {
      state.upstreamId = delta.id;
    }
    if (!state.chatName && delta.name) {
      state.chatName = delta.name;
    }

    const fragment = delta.argumentsDelta || "";
    if (fragment) {
      state.arguments.push(fragment);
    }

    const events: Record<string, unknown>[] = [];
    if (state.outputIndex === null && state.chatName) {
      // The item can only be typed once we know the tool name, because the
      // registry decides between function_call and custom_tool_call.
      events.push(...this.createToolItem(state));
    } else if (state.outputIndex !== null && state.toolKind === "function" && fragment) {
      events.push(this.toolDeltaEvent(state, fragment));
    }
    return events;
  }

  private createToolItem(state: ToolState): Record<string, unknown>[] {
    if (state.chatName === null) return [];
    const target = this.plan.tools.resolve(state.chatName);
    let toolKind: ToolKind;
    let name: string;
    let namespace: string | null;
    if (target !== undefined) {
      toolKind = target.kind;
      name = target.originalName;
      namespace = target.namespace;
    } else {
      // Unknown upstream tool name: degrade to a plain function call.
      toolKind = "function";
      name = state.chatName;
      namespace = null;
    }
    state.toolKind = toolKind;
    state.name = name;
    state.namespace = namespace;
    state.outputIndex = this.items.length;
    state.itemId = newId(toolKind === "custom" ? "ctc" : "fc");
    state.callId = state.upstreamId || newId("call");
    this.items.push(state);

    const item: Record<string, unknown> = {
      id: state.itemId,
      type: toolKind === "custom" ? "custom_tool_call" : "function_call",
      status: "in_progress",
      call_id: state.callId,
      name,
    };
    if (namespace !== null) {
      item["namespace"] = namespace;
    }
    if (toolKind === "custom") {
      item["input"] = "";
    } else {
      item["arguments"] = "";
    }

    const events: Record<string, unknown>[] = [
      this.event("response.output_item.added", {
        output_index: state.outputIndex,
        item,
      }),
    ];
    if (toolKind === "function") {
      // Flush any argument fragments that arrived before the name was known,
      // preserving each fragment as its own delta event.
      for (const fragment of state.arguments) {
        if (fragment) {
          events.push(this.toolDeltaEvent(state, fragment));
        }
      }
    }
    return events;
  }

  private toolDeltaEvent(state: ToolState, delta: string): Record<string, unknown> {
    return this.event("response.function_call_arguments.delta", {
      item_id: state.itemId,
      output_index: state.outputIndex,
      delta,
    });
  }

  // -------------------------------------------------------------- finalize
  finalizeAll(): Record<string, unknown>[] {
    const events: Record<string, unknown>[] = [];
    // Finalize in item creation order; output_index never changes.
    for (const item of this.items) {
      events.push(...this.finalizeItem(item));
    }
    return events;
  }

  private finalizeItem(item: ItemState): Record<string, unknown>[] {
    if (item.state === "message") {
      const fullText = item.textParts.join("");
      const doneItem: Record<string, unknown> = {
        id: item.id,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: fullText, annotations: [] }],
      };
      const events = [
        this.event("response.output_text.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: 0,
          text: fullText,
        }),
        this.event("response.content_part.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: fullText, annotations: [] },
        }),
        this.event("response.output_item.done", {
          output_index: item.outputIndex,
          item: doneItem,
        }),
      ];
      this.completed.push(doneItem);
      return events;
    }

    if (item.state === "reasoning") {
      const fullText = item.textParts.join("");
      const doneItem: Record<string, unknown> = {
        id: item.id,
        type: "reasoning",
        summary: [{ type: "summary_text", text: fullText }],
      };
      const events = [
        this.event("response.reasoning_summary_text.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          summary_index: 0,
          text: fullText,
        }),
        this.event("response.reasoning_summary_part.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          summary_index: 0,
          part: { type: "summary_text", text: fullText },
        }),
        this.event("response.output_item.done", {
          output_index: item.outputIndex,
          item: doneItem,
        }),
      ];
      this.completed.push(doneItem);
      return events;
    }

    // Tool call item.
    if (item.outputIndex === null || item.itemId === null) {
      return [];
    }
    const outputIndex = item.outputIndex;
    const itemId = item.itemId;
    const fullArguments = item.arguments.join("");
    let doneItem: Record<string, unknown>;

    if (item.toolKind === "custom") {
      const inputValue = unwrapCustomInput(fullArguments);
      doneItem = {
        id: itemId,
        type: "custom_tool_call",
        status: "completed",
        call_id: item.callId,
        name: item.name,
      };
      if (item.namespace !== null) {
        doneItem["namespace"] = item.namespace;
      }
      doneItem["input"] = inputValue;

      const events: Record<string, unknown>[] = [];
      if (inputValue) {
        events.push(
          this.event("response.custom_tool_call_input.delta", {
            item_id: itemId,
            output_index: outputIndex,
            delta: inputValue,
          }),
        );
      }
      events.push(
        this.event("response.custom_tool_call_input.done", {
          item_id: itemId,
          output_index: outputIndex,
          input: inputValue,
        }),
      );
      events.push(
        this.event("response.output_item.done", {
          output_index: outputIndex,
          item: doneItem,
        }),
      );
      this.completed.push(doneItem);
      return events;
    }

    doneItem = {
      id: itemId,
      type: "function_call",
      status: "completed",
      call_id: item.callId,
      name: item.name,
    };
    if (item.namespace !== null) {
      doneItem["namespace"] = item.namespace;
    }
    doneItem["arguments"] = fullArguments;

    const events = [
      this.event("response.function_call_arguments.done", {
        item_id: itemId,
        output_index: outputIndex,
        arguments: fullArguments,
      }),
      this.event("response.output_item.done", {
        output_index: outputIndex,
        item: doneItem,
      }),
    ];
    this.completed.push(doneItem);
    return events;
  }
}

/**
 * Responses SSE event translator for one request plan.
 *
 * A fresh run object is created per `translate()` call, so translator
 * instances are reusable and never share mutable state between streams.
 */
export class ResponsesStreamTranslator {
  private readonly plan: RequestPlan;

  constructor(plan: RequestPlan) {
    this.plan = plan;
  }

  async *translate(
    chunks: AsyncIterable<ChatChunk>,
  ): AsyncGenerator<Record<string, unknown>, void, unknown> {
    const run = new StreamRun(this.plan);
    let iterator: AsyncIterator<ChatChunk> | null = null;
    let exhausted = false;
    try {
      yield run.createdEvent();
      yield run.progressEvent();
      try {
        iterator = chunks[Symbol.asyncIterator]();
        for (;;) {
          const step = await iterator.next();
          if (step.done) {
            exhausted = true;
            break;
          }
          for (const event of run.processChunk(step.value)) {
            yield event;
          }
        }

        for (const event of run.finalizeAll()) {
          yield event;
        }
        yield run.completedEvent();
      } catch (exc) {
        // Every stream/upstream failure maps to a single response.failed.
        // Consumer-side cancellation (iterator.return()) does not throw into
        // this block, so it never becomes response.failed.
        yield run.failedEvent(exc);
      }
    } finally {
      // Close the upstream chunk iterator on consumer cancellation or failure.
      // Errors while closing are suppressed: a cancellation must not turn
      // into a response.failed event, and a failure already emitted failed.
      if (!exhausted && iterator !== null && typeof iterator.return === "function") {
        try {
          await iterator.return();
        } catch {
          // best-effort cleanup only
        }
      }
    }
  }
}

/**
 * Aggregate the stream into the final `response.completed.response` object.
 *
 * A failed stream (or a stream that ends without any terminal event) raises
 * `UpstreamError(502, code="upstream_stream_error", retryable=false)`.
 */
export async function collectResponse(
  plan: RequestPlan,
  chunks: AsyncIterable<ChatChunk>,
): Promise<Record<string, unknown>> {
  const translator = new ResponsesStreamTranslator(plan);
  let terminal: Record<string, unknown> | null = null;
  for await (const event of translator.translate(chunks)) {
    if (typeof event["type"] === "string" && TERMINAL_EVENTS.has(event["type"])) {
      terminal = event;
    }
  }

  if (terminal === null) {
    // Defensive: the translator always yields a terminal event unless it was
    // cancelled (in which case the cancellation propagates instead).
    throw new UpstreamError("Upstream stream ended without a terminal response event.", {
      statusCode: 502,
      code: "upstream_stream_error",
      retryable: false,
      channelId: null,
    });
  }

  if (terminal["type"] === "response.failed") {
    const response = isRecord(terminal["response"]) ? terminal["response"] : {};
    const error = isRecord(response["error"]) ? response["error"] : {};
    const rawMessage = error["message"];
    const message =
      typeof rawMessage === "string" && rawMessage.length > 0
        ? rawMessage
        : "Upstream stream failed.";
    throw new UpstreamError(message, {
      statusCode: 502,
      code: "upstream_stream_error",
      retryable: false,
      channelId: null,
    });
  }

  return terminal["response"] as Record<string, unknown>;
}
