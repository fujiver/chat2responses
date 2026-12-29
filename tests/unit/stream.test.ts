/**
 * Unit tests for ChatChunk -> Responses SSE stream translation.
 *
 * Covers the Responses event sequence, usage, custom/namespace tools and
 * TypeScript async-generator early-return/cleanup cases.
 */
import { describe, it, expect } from "vitest";
import { GatewayError, UpstreamError } from "../../src/errors.js";
import { collectResponse, ResponsesStreamTranslator } from "../../src/protocol/stream.js";
import {
  ToolRegistry,
  type ChatChunk,
  type RequestPlan,
  type ToolCallDelta,
} from "../../src/protocol/types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Event = Record<string, any>;

const TERMINAL_TYPES = new Set(["response.completed", "response.failed", "response.incomplete"]);
const ZERO_USAGE = {
  input_tokens: 0,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 0,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 0,
};
const REQUIRED_RESPONSE_KEYS = [
  "id",
  "object",
  "created_at",
  "status",
  "error",
  "incomplete_details",
  "instructions",
  "model",
  "output",
  "parallel_tool_calls",
  "previous_response_id",
  "reasoning",
  "store",
  "temperature",
  "text",
  "tool_choice",
  "tools",
  "top_p",
  "truncation",
  "usage",
  "metadata",
];

function makePlan(
  options: {
    responseId?: string;
    model?: string;
    chatPayload?: Record<string, unknown>;
  } = {},
): RequestPlan {
  return {
    model: options.model ?? "test-model",
    stream: true,
    chatPayload: options.chatPayload ?? { messages: [{ role: "user", content: "hi" }] },
    tools: new ToolRegistry(),
    maxOutputTokens: null,
    responseId: options.responseId ?? "resp_stream_test",
  };
}

function makeChunk(options: Partial<ChatChunk> = {}): ChatChunk {
  return {
    contentDelta: options.contentDelta ?? "",
    reasoningDelta: options.reasoningDelta ?? "",
    toolCallDeltas: options.toolCallDeltas ?? [],
    finishReason: options.finishReason ?? null,
    usage: options.usage ?? null,
  };
}

function toolDelta(
  index: number,
  overrides: Partial<Omit<ToolCallDelta, "index">> = {},
): ToolCallDelta {
  return {
    index,
    id: overrides.id ?? null,
    name: overrides.name ?? null,
    argumentsDelta: overrides.argumentsDelta ?? "",
  };
}

async function* chunkIter(chunks: ChatChunk[]): AsyncGenerator<ChatChunk> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function collectEvents(
  source: AsyncIterable<Record<string, unknown>>,
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of source) {
    events.push(event as Event);
  }
  return events;
}

async function translateEvents(
  plan: RequestPlan,
  source: AsyncIterable<ChatChunk>,
): Promise<Event[]> {
  const translator = new ResponsesStreamTranslator(plan);
  return collectEvents(translator.translate(source));
}

function eventTypes(events: Event[]): string[] {
  return events.map((event) => event.type);
}

function eventsOf(events: Event[], type: string): Event[] {
  return events.filter((event) => event.type === type);
}

function assertEnvelope(events: Event[]): void {
  expect(events.map((event) => event.sequence_number)).toEqual(
    events.map((_, index) => index),
  );
  for (const event of events) {
    expect(typeof event.type).toBe("string");
    expect(Number.isInteger(event.sequence_number)).toBe(true);
  }
}

function assertSingleTerminal(events: Event[], expectedType: string): void {
  const terminalTypes = events
    .filter((event) => TERMINAL_TYPES.has(event.type))
    .map((event) => event.type);
  expect(terminalTypes).toEqual([expectedType]);
  expect(events[events.length - 1]?.type).toBe(expectedType);
}

function assertResponseCore(
  response: Event,
  plan: RequestPlan,
  status: string,
): void {
  expect(Object.keys(response).sort()).toEqual([...REQUIRED_RESPONSE_KEYS].sort());
  expect(response.id).toBe(plan.responseId);
  expect(response.object).toBe("response");
  expect(Number.isInteger(response.created_at)).toBe(true);
  expect(response.status).toBe(status);
  expect(response.model).toBe(plan.model);
  expect(response.store).toBe(false);
  expect(response.previous_response_id).toBeNull();
  expect(response.incomplete_details).toBeNull();
  expect(response.metadata).toEqual({});
  expect(response.truncation).toBe("disabled");
  expect(Array.isArray(response.tools)).toBe(true);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("ResponsesStreamTranslator", () => {
  it("streams text deltas with full event sequence, fields and usage", async () => {
    const plan = makePlan({ responseId: "resp_text" });
    const rawUsage = {
      prompt_tokens: 12,
      completion_tokens: 5,
      total_tokens: 17,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    };
    const chunks = [
      makeChunk({ contentDelta: "Hel" }),
      makeChunk({ contentDelta: "lo" }),
      makeChunk({ contentDelta: " world" }),
      makeChunk({ finishReason: "stop" }),
      makeChunk({ usage: rawUsage }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");
    expect(events.some((event) => String(event.type).includes("reasoning"))).toBe(false);

    const created = events[0]!.response;
    const inProgress = events[1]!.response;
    assertResponseCore(created, plan, "in_progress");
    assertResponseCore(inProgress, plan, "in_progress");
    expect(created.usage).toBeNull();
    expect(created.output).toEqual([]);
    expect(inProgress.usage).toBeNull();
    expect(inProgress.output).toEqual([]);
    expect(created).toEqual(inProgress);

    const added = events[2]!;
    const msgId = added.item.id;
    expect(msgId.startsWith("msg_")).toBe(true);
    expect(added.output_index).toBe(0);
    expect(added.item).toEqual({
      id: msgId,
      type: "message",
      status: "in_progress",
      role: "assistant",
      content: [],
    });

    const partAdded = events[3]!;
    expect(partAdded.item_id).toBe(msgId);
    expect(partAdded.output_index).toBe(0);
    expect(partAdded.content_index).toBe(0);
    expect(partAdded.part).toEqual({ type: "output_text", text: "", annotations: [] });

    const deltas = events.slice(4, 7);
    expect(deltas.map((event) => event.delta)).toEqual(["Hel", "lo", " world"]);
    for (const event of deltas) {
      expect(event.type).toBe("response.output_text.delta");
      expect(event.item_id).toBe(msgId);
      expect(event.output_index).toBe(0);
      expect(event.content_index).toBe(0);
    }

    const textDone = events[7]!;
    expect(textDone.item_id).toBe(msgId);
    expect(textDone.output_index).toBe(0);
    expect(textDone.content_index).toBe(0);
    expect(textDone.text).toBe("Hello world");

    const partDone = events[8]!;
    expect(partDone.item_id).toBe(msgId);
    expect(partDone.output_index).toBe(0);
    expect(partDone.content_index).toBe(0);
    expect(partDone.part).toEqual({ type: "output_text", text: "Hello world", annotations: [] });

    const itemDone = events[9]!;
    expect(itemDone.output_index).toBe(0);
    const doneItem = itemDone.item;
    expect(doneItem).toEqual({
      id: msgId,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Hello world", annotations: [] }],
    });

    const completed = events[events.length - 1]!.response;
    assertResponseCore(completed, plan, "completed");
    expect(completed.error).toBeNull();
    expect(completed.output).toEqual([doneItem]);
    expect(completed.usage).toEqual({
      input_tokens: 12,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 2 },
      total_tokens: 17,
    });
  });

  it("empty stream emits created, in_progress, completed with zero usage", async () => {
    const plan = makePlan({ responseId: "resp_empty" });
    const events = await translateEvents(plan, chunkIter([]));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");
    expect(events[0]!.response.status).toBe("in_progress");
    expect(events[1]!.response.status).toBe("in_progress");
    expect(events[0]!.response.output).toEqual([]);
    expect(events[0]!.response.usage).toBeNull();

    const completed = events[events.length - 1]!.response;
    assertResponseCore(completed, plan, "completed");
    expect(completed.output).toEqual([]);
    expect(completed.error).toBeNull();
    expect(completed.usage).toEqual(ZERO_USAGE);
  });

  it("reasoning and content interleave with items in creation order", async () => {
    const plan = makePlan({ responseId: "resp_mix" });
    const chunks = [
      makeChunk({ reasoningDelta: "Think ", contentDelta: "A" }),
      makeChunk({ reasoningDelta: "more", contentDelta: "B" }),
      makeChunk({ contentDelta: "C" }),
      makeChunk({ finishReason: "stop" }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.reasoning_summary_text.delta",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");
    expect(JSON.stringify(events)).not.toContain("encrypted_content");
    expect(events.some((event) => String(event.type).includes("reasoning_text"))).toBe(false);

    const reasoningAdded = events[2]!;
    const rsId = reasoningAdded.item.id;
    expect(rsId.startsWith("rs_")).toBe(true);
    expect(reasoningAdded.output_index).toBe(0);
    expect(reasoningAdded.item).toEqual({ id: rsId, type: "reasoning", summary: [] });
    expect("encrypted_content" in reasoningAdded.item).toBe(false);

    const summaryPartAdded = events[3]!;
    expect(summaryPartAdded.item_id).toBe(rsId);
    expect(summaryPartAdded.output_index).toBe(0);
    expect(summaryPartAdded.summary_index).toBe(0);
    expect(summaryPartAdded.part).toEqual({ type: "summary_text", text: "" });

    const firstReasoningDelta = events[4]!;
    expect(firstReasoningDelta.item_id).toBe(rsId);
    expect(firstReasoningDelta.output_index).toBe(0);
    expect(firstReasoningDelta.summary_index).toBe(0);
    expect(firstReasoningDelta.delta).toBe("Think ");

    const messageAdded = events[5]!;
    const msgId = messageAdded.item.id;
    expect(msgId.startsWith("msg_")).toBe(true);
    expect(msgId).not.toBe(rsId);
    expect(messageAdded.output_index).toBe(1);
    expect(messageAdded.item.type).toBe("message");
    expect(messageAdded.item.status).toBe("in_progress");

    const contentPartAdded = events[6]!;
    expect(contentPartAdded.item_id).toBe(msgId);
    expect(contentPartAdded.output_index).toBe(1);
    expect(contentPartAdded.content_index).toBe(0);
    expect(contentPartAdded.part).toEqual({ type: "output_text", text: "", annotations: [] });

    expect(events[7]!.type).toBe("response.output_text.delta");
    expect(events[7]!.item_id).toBe(msgId);
    expect(events[7]!.output_index).toBe(1);
    expect(events[7]!.delta).toBe("A");

    expect(events[8]!.type).toBe("response.reasoning_summary_text.delta");
    expect(events[8]!.item_id).toBe(rsId);
    expect(events[8]!.output_index).toBe(0);
    expect(events[8]!.summary_index).toBe(0);
    expect(events[8]!.delta).toBe("more");
    expect(events[9]!.item_id).toBe(msgId);
    expect(events[9]!.delta).toBe("B");
    expect(events[10]!.item_id).toBe(msgId);
    expect(events[10]!.delta).toBe("C");

    const reasoningTextDone = events[11]!;
    expect(reasoningTextDone.item_id).toBe(rsId);
    expect(reasoningTextDone.output_index).toBe(0);
    expect(reasoningTextDone.summary_index).toBe(0);
    expect(reasoningTextDone.text).toBe("Think more");

    const reasoningPartDone = events[12]!;
    expect(reasoningPartDone.item_id).toBe(rsId);
    expect(reasoningPartDone.output_index).toBe(0);
    expect(reasoningPartDone.summary_index).toBe(0);
    expect(reasoningPartDone.part).toEqual({ type: "summary_text", text: "Think more" });

    const reasoningItemDone = events[13]!;
    expect(reasoningItemDone.output_index).toBe(0);
    expect(reasoningItemDone.item).toEqual({
      id: rsId,
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Think more" }],
    });

    const textDone = events[14]!;
    expect(textDone.item_id).toBe(msgId);
    expect(textDone.text).toBe("ABC");
    expect(events[15]!.item_id).toBe(msgId);
    expect(events[15]!.part).toEqual({
      type: "output_text",
      text: "ABC",
      annotations: [],
    });
    const messageItemDone = events[16]!;
    expect(messageItemDone.output_index).toBe(1);
    expect(messageItemDone.item).toEqual({
      id: msgId,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "ABC", annotations: [] }],
    });

    const completed = events[events.length - 1]!.response;
    expect(completed.output).toEqual([reasoningItemDone.item, messageItemDone.item]);
    expect(completed.usage).toEqual(ZERO_USAGE);
  });

  it("streams function call arguments incrementally", async () => {
    const plan = makePlan({ responseId: "resp_fn" });
    const target = plan.tools.addFunction("get_weather");
    const chunks = [
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_upstream",
            name: target.chatName,
            argumentsDelta: '{"ci',
          }),
        ],
      }),
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_upstream",
            name: target.chatName,
            argumentsDelta: 'ty":',
          }),
        ],
      }),
      makeChunk({
        toolCallDeltas: [toolDelta(0, { argumentsDelta: '"Paris"}' })],
      }),
      makeChunk({ finishReason: "tool_calls" }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const added = events[2]!;
    const fcId = added.item.id;
    expect(fcId.startsWith("fc_")).toBe(true);
    expect(added.output_index).toBe(0);
    expect(added.item).toEqual({
      id: fcId,
      type: "function_call",
      status: "in_progress",
      call_id: "call_upstream",
      name: "get_weather",
      arguments: "",
    });
    expect("namespace" in added.item).toBe(false);
    expect(added.item.call_id).not.toBe(added.item.id);

    const deltas = events.slice(3, 6);
    expect(deltas.map((event) => event.delta)).toEqual(['{"ci', 'ty":', '"Paris"}']);
    for (const event of deltas) {
      expect(event.item_id).toBe(fcId);
      expect(event.output_index).toBe(0);
    }

    const argumentsDone = events[6]!;
    expect(argumentsDone.item_id).toBe(fcId);
    expect(argumentsDone.output_index).toBe(0);
    expect(argumentsDone.arguments).toBe('{"city":"Paris"}');

    const itemDone = events[7]!;
    expect(itemDone.output_index).toBe(0);
    const doneItem = itemDone.item;
    expect(doneItem).toEqual({
      id: fcId,
      type: "function_call",
      status: "completed",
      call_id: "call_upstream",
      name: "get_weather",
      arguments: '{"city":"Paris"}',
    });

    const completed = events[events.length - 1]!.response;
    expect(completed.output).toEqual([doneItem]);
    expect(completed.usage).toEqual(ZERO_USAGE);
  });

  it("emits a function argument delta before upstream completes", async () => {
    const plan = makePlan();
    plan.tools.addFunction("get_weather");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gateResolved = false;

    async function* source(): AsyncGenerator<ChatChunk> {
      yield makeChunk({
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_gate",
            name: "get_weather",
            argumentsDelta: '{"city":',
          }),
        ],
      });
      await gate;
      gateResolved = true;
      yield makeChunk({ toolCallDeltas: [toolDelta(0, { argumentsDelta: '"Paris"}' })] });
    }

    const translator = new ResponsesStreamTranslator(plan);
    const agen = translator.translate(source());

    const prefix: Event[] = [];
    for (let index = 0; index < 4; index += 1) {
      const step = await agen.next();
      if (!step.done) prefix.push(step.value as Event);
    }
    expect(eventTypes(prefix)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
    ]);
    expect(prefix[prefix.length - 1]!.delta).toBe('{"city":');
    expect(gateResolved).toBe(false);

    release();
    const rest = await collectEvents(agen);
    expect(eventTypes(rest)).toEqual([
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    const allEvents = [...prefix, ...rest];
    assertEnvelope(allEvents);
    assertSingleTerminal(allEvents, "response.completed");
    expect(
      eventsOf(allEvents, "response.function_call_arguments.delta").map(
        (event) => event.delta,
      ),
    ).toEqual(['{"city":', '"Paris"}']);
    const itemIds = new Set(
      allEvents
        .filter((event) => String(event.type).startsWith("response.function_call_arguments"))
        .map((event) => event.item_id),
    );
    expect(itemIds.size).toBe(1);
  });

  it("buffers argument fragments until the tool name arrives, then flushes them as deltas", async () => {
    const plan = makePlan({ responseId: "resp_late_name" });
    const target = plan.tools.addFunction("late_tool");
    const chunks = [
      // Name is unknown: fragments and the upstream id are buffered.
      makeChunk({
        toolCallDeltas: [toolDelta(0, { id: "call_late", argumentsDelta: '{"a":' })],
      }),
      makeChunk({ toolCallDeltas: [toolDelta(0, { argumentsDelta: "1}" })] }),
      // Name arrives in a later chunk with no new fragment.
      makeChunk({
        toolCallDeltas: [toolDelta(0, { name: target.chatName })],
      }),
      makeChunk({ finishReason: "tool_calls" }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const added = events[2]!;
    expect(added.output_index).toBe(0);
    expect(added.item).toEqual({
      id: added.item.id,
      type: "function_call",
      status: "in_progress",
      call_id: "call_late",
      name: "late_tool",
      arguments: "",
    });
    expect(added.item.id.startsWith("fc_")).toBe(true);
    expect(
      eventsOf(events, "response.function_call_arguments.delta").map(
        (event) => event.delta,
      ),
    ).toEqual(['{"a":', "1}"]);
    const done = events[5]!;
    expect(done.arguments).toBe('{"a":1}');
    expect(events[6]!.item.arguments).toBe('{"a":1}');
    expect(events[events.length - 1]!.response.output).toEqual([events[6]!.item]);
  });

  it("keeps parallel tool calls independent with creation-order output indexes", async () => {
    const plan = makePlan({ responseId: "resp_parallel" });
    plan.tools.addFunction("left");
    plan.tools.addFunction("right");
    const chunks = [
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, { id: "call_left", name: "left", argumentsDelta: '{"a":' }),
          toolDelta(1, { id: "call_right", name: "right", argumentsDelta: '{"b":' }),
        ],
      }),
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, { argumentsDelta: "1}" }),
          toolDelta(1, { argumentsDelta: "2}" }),
        ],
      }),
      makeChunk({
        toolCallDeltas: [
          // Repeated/different id and name for an existing index are ignored.
          toolDelta(0, { id: "call_ignored", name: "ignored_name", argumentsDelta: "" }),
        ],
      }),
      makeChunk({ finishReason: "tool_calls" }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const leftAdded = events[2]!;
    const rightAdded = events[4]!;
    const leftId = leftAdded.item.id;
    const rightId = rightAdded.item.id;
    expect(leftId.startsWith("fc_")).toBe(true);
    expect(rightId.startsWith("fc_")).toBe(true);
    expect(leftId).not.toBe(rightId);
    expect(leftAdded.output_index).toBe(0);
    expect(rightAdded.output_index).toBe(1);
    expect(leftAdded.item.name).toBe("left");
    expect(leftAdded.item.call_id).toBe("call_left");
    expect(rightAdded.item.name).toBe("right");
    expect(rightAdded.item.call_id).toBe("call_right");

    const deltas = eventsOf(events, "response.function_call_arguments.delta");
    expect(deltas.map((event) => [event.item_id, event.delta])).toEqual([
      [leftId, '{"a":'],
      [rightId, '{"b":'],
      [leftId, "1}"],
      [rightId, "2}"],
    ]);
    for (const event of deltas) {
      const expectedIndex = event.item_id === leftId ? 0 : 1;
      expect(event.output_index).toBe(expectedIndex);
    }

    const [leftArgsDone, leftItemDone, rightArgsDone, rightItemDone] = events.slice(8, 12);
    expect(leftArgsDone!.item_id).toBe(leftId);
    expect(leftArgsDone!.output_index).toBe(0);
    expect(leftArgsDone!.arguments).toBe('{"a":1}');
    expect(leftItemDone!.output_index).toBe(0);
    expect(leftItemDone!.item.name).toBe("left");
    expect(leftItemDone!.item.call_id).toBe("call_left");
    expect(leftItemDone!.item.arguments).toBe('{"a":1}');
    expect(leftItemDone!.item.status).toBe("completed");

    expect(rightArgsDone!.item_id).toBe(rightId);
    expect(rightArgsDone!.output_index).toBe(1);
    expect(rightArgsDone!.arguments).toBe('{"b":2}');
    expect(rightItemDone!.output_index).toBe(1);
    expect(rightItemDone!.item.name).toBe("right");
    expect(rightItemDone!.item.call_id).toBe("call_right");
    expect(rightItemDone!.item.arguments).toBe('{"b":2}');

    const completed = events[events.length - 1]!.response;
    expect(completed.output).toEqual([leftItemDone!.item, rightItemDone!.item]);
  });

  it("restores the original name and namespace for namespaced functions", async () => {
    const plan = makePlan({ responseId: "resp_ns" });
    const target = plan.tools.addFunction("get_goal", "goals");
    expect(target.chatName).toBe("goals__get_goal");
    const chunks = [
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, { id: "call_ns", name: target.chatName, argumentsDelta: "{}" }),
        ],
      }),
      makeChunk({ finishReason: "tool_calls" }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const addedItem = events[2]!.item;
    expect(addedItem.type).toBe("function_call");
    expect(addedItem.name).toBe("get_goal");
    expect(addedItem.namespace).toBe("goals");
    expect(addedItem.arguments).toBe("");
    expect(addedItem.call_id).toBe("call_ns");
    expect(addedItem.id.startsWith("fc_")).toBe(true);

    const doneItem = events[5]!.item;
    expect(doneItem.type).toBe("function_call");
    expect(doneItem.name).toBe("get_goal");
    expect(doneItem.namespace).toBe("goals");
    expect(doneItem.arguments).toBe("{}");
    expect(doneItem.status).toBe("completed");
    expect(doneItem.call_id).toBe("call_ns");
    expect(doneItem.id).toBe(addedItem.id);
    // The flattened upstream name must never leak to the downstream client.
    expect(JSON.stringify(events)).not.toContain("goals__get_goal");
  });

  it("restores namespace for namespaced custom tools and emits custom items", async () => {
    const plan = makePlan({ responseId: "resp_ns_custom" });
    const target = plan.tools.addCustom("apply_patch", "patches");
    expect(target.chatName).toBe("patches__apply_patch");
    const chunks = [
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_patch",
            name: target.chatName,
            argumentsDelta: JSON.stringify({ input: "*** Begin Patch" }),
          }),
        ],
      }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.custom_tool_call_input.delta",
      "response.custom_tool_call_input.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const addedItem = events[2]!.item;
    expect(addedItem.type).toBe("custom_tool_call");
    expect(addedItem.name).toBe("apply_patch");
    expect(addedItem.namespace).toBe("patches");
    expect(addedItem.input).toBe("");
    expect(addedItem.call_id).toBe("call_patch");
    expect(addedItem.id.startsWith("ctc_")).toBe(true);

    const doneItem = events[5]!.item;
    expect(doneItem.type).toBe("custom_tool_call");
    expect(doneItem.status).toBe("completed");
    expect(doneItem.name).toBe("apply_patch");
    expect(doneItem.namespace).toBe("patches");
    expect(doneItem.input).toBe("*** Begin Patch");
    expect(doneItem.call_id).toBe("call_patch");
    expect(doneItem.id).toBe(addedItem.id);
    expect(JSON.stringify(events)).not.toContain("patches__apply_patch");
  });

  it("unwraps custom tool input and emits input events at the end", async () => {
    const plan = makePlan({ responseId: "resp_custom" });
    const target = plan.tools.addCustom("apply_patch");
    const expectedInput = "*** Begin Patch\n+hello\n*** End Patch";
    const rawArguments = JSON.stringify({ input: expectedInput });
    const split = Math.floor(rawArguments.length / 2);
    const chunks = [
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_patch",
            name: target.chatName,
            argumentsDelta: rawArguments.slice(0, split),
          }),
        ],
      }),
      makeChunk({
        toolCallDeltas: [toolDelta(0, { argumentsDelta: rawArguments.slice(split) })],
      }),
      makeChunk({ finishReason: "tool_calls" }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.custom_tool_call_input.delta",
      "response.custom_tool_call_input.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");
    // Custom tools must not use the function-call event family.
    expect(events.some((event) => String(event.type).includes("function_call"))).toBe(false);

    const added = events[2]!;
    const ctcId = added.item.id;
    expect(ctcId.startsWith("ctc_")).toBe(true);
    expect(added.output_index).toBe(0);
    expect(added.item).toEqual({
      id: ctcId,
      type: "custom_tool_call",
      status: "in_progress",
      call_id: "call_patch",
      name: "apply_patch",
      input: "",
    });
    expect("namespace" in added.item).toBe(false);

    const inputDelta = events[3]!;
    expect(inputDelta.item_id).toBe(ctcId);
    expect(inputDelta.output_index).toBe(0);
    expect(inputDelta.delta).toBe(expectedInput);

    const inputDone = events[4]!;
    expect(inputDone.item_id).toBe(ctcId);
    expect(inputDone.output_index).toBe(0);
    expect(inputDone.input).toBe(expectedInput);

    const itemDone = events[5]!;
    expect(itemDone.output_index).toBe(0);
    const doneItem = itemDone.item;
    expect(doneItem).toEqual({
      id: ctcId,
      type: "custom_tool_call",
      status: "completed",
      call_id: "call_patch",
      name: "apply_patch",
      input: expectedInput,
    });
    expect("arguments" in doneItem).toBe(false);
    expect(events[events.length - 1]!.response.output).toEqual([doneItem]);
    expect(events[events.length - 1]!.response.usage).toEqual(ZERO_USAGE);
  });

  const customFallbackCases: Array<[string, string]> = [
    ["not-json{", "not-json{"],
    ['{"other":"value"}', '{"other":"value"}'],
    ['{"input":123}', '{"input":123}'],
    ['["input"]', '["input"]'],
    ['{"input":""}', ""],
    ["", ""],
  ];

  for (const [rawArguments, expectedInput] of customFallbackCases) {
    it(`falls back to raw arguments for custom input ${JSON.stringify(rawArguments)}`, async () => {
      const plan = makePlan();
      const target = plan.tools.addCustom("apply_patch");
      const chunks = [
        makeChunk({
          toolCallDeltas: [
            toolDelta(0, {
              id: "call_fallback",
              name: target.chatName,
              argumentsDelta: rawArguments,
            }),
          ],
        }),
      ];
      const events = await translateEvents(plan, chunkIter(chunks));

      const expectedTypes = [
        "response.created",
        "response.in_progress",
        "response.output_item.added",
      ];
      if (expectedInput) {
        expectedTypes.push("response.custom_tool_call_input.delta");
      }
      expectedTypes.push(
        "response.custom_tool_call_input.done",
        "response.output_item.done",
        "response.completed",
      );
      expect(eventTypes(events)).toEqual(expectedTypes);
      assertEnvelope(events);
      assertSingleTerminal(events, "response.completed");

      if (expectedInput) {
        const inputDelta = eventsOf(events, "response.custom_tool_call_input.delta")[0]!;
        expect(inputDelta.delta).toBe(expectedInput);
      }
      const inputDone = eventsOf(events, "response.custom_tool_call_input.done")[0]!;
      expect(inputDone.input).toBe(expectedInput);
      const itemDone = eventsOf(events, "response.output_item.done")[0]!;
      expect(itemDone.item.input).toBe(expectedInput);
      expect(itemDone.item.status).toBe("completed");
    });
  }

  it("falls back to a plain function with a synthesized call_id for unknown tools", async () => {
    const plan = makePlan({ responseId: "resp_unknown" });
    expect(plan.tools.size).toBe(0);
    const chunks = [
      makeChunk({
        toolCallDeltas: [toolDelta(0, { name: "mystery_tool", argumentsDelta: '{"q":' })],
      }),
      makeChunk({ toolCallDeltas: [toolDelta(0, { argumentsDelta: "1}" })] }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const added = events[2]!.item;
    expect(added.type).toBe("function_call");
    expect(added.name).toBe("mystery_tool");
    expect("namespace" in added).toBe(false);
    expect(added.id.startsWith("fc_")).toBe(true);
    expect(added.call_id.startsWith("call_")).toBe(true);
    expect(added.call_id).not.toBe(added.id);

    const doneItem = events[6]!.item;
    expect(doneItem.type).toBe("function_call");
    expect(doneItem.name).toBe("mystery_tool");
    expect("namespace" in doneItem).toBe(false);
    expect(doneItem.arguments).toBe('{"q":1}');
    expect(doneItem.call_id).toBe(added.call_id);
    expect(doneItem.id).toBe(added.id);
    expect(
      eventsOf(events, "response.function_call_arguments.delta").map(
        (event) => event.delta,
      ),
    ).toEqual(['{"q":', "1}"]);
  });

  it("processes reasoning, then content, then tools within a single chunk", async () => {
    const plan = makePlan({ responseId: "resp_order" });
    const target = plan.tools.addFunction("lookup");
    const chunks = [
      makeChunk({
        reasoningDelta: "plan ",
        contentDelta: "answer",
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_lookup",
            name: target.chatName,
            argumentsDelta: '{"k":',
          }),
        ],
      }),
      makeChunk({ toolCallDeltas: [toolDelta(0, { argumentsDelta: '"v"}' })] }),
    ];
    const events = await translateEvents(plan, chunkIter(chunks));

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");

    const addedEvents = eventsOf(events, "response.output_item.added");
    expect(addedEvents.map((event) => [event.output_index, event.item.type])).toEqual([
      [0, "reasoning"],
      [1, "message"],
      [2, "function_call"],
    ]);
    const completed = events[events.length - 1]!.response;
    expect(completed.output.map((item: Event) => item.type)).toEqual([
      "reasoning",
      "message",
      "function_call",
    ]);
    expect(completed.output.map((item: Event) => item.id)).toEqual(
      addedEvents.map((event) => event.item.id),
    );
  });

  it("finish_reason=length still completes and reads a usage-only tail chunk", async () => {
    const plan = makePlan({ responseId: "resp_length" });
    const usage = {
      prompt_tokens: 20,
      completion_tokens: 8,
      total_tokens: 28,
      prompt_tokens_details: { cached_tokens: 5 },
      completion_tokens_details: { reasoning_tokens: 3 },
    };
    let consumedTail = false;

    async function* source(): AsyncGenerator<ChatChunk> {
      yield makeChunk({ contentDelta: "Partial answer" });
      yield makeChunk({ finishReason: "length" });
      yield makeChunk({ usage });
      consumedTail = true;
    }

    const events = await translateEvents(plan, source());

    expect(consumedTail).toBe(true);
    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");
    expect(eventTypes(events)).not.toContain("response.incomplete");

    const completed = events[events.length - 1]!.response;
    assertResponseCore(completed, plan, "completed");
    expect(completed.incomplete_details).toBeNull();
    expect(completed.error).toBeNull();
    expect(completed.usage).toEqual({
      input_tokens: 20,
      input_tokens_details: { cached_tokens: 5 },
      output_tokens: 8,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 28,
    });
    const message = completed.output[0];
    expect(message.status).toBe("completed");
    expect(message.content[0].text).toBe("Partial answer");
  });

  const usageCases: Array<
    [string, Record<string, unknown> | null, boolean, Record<string, unknown>]
  > = [
    ["absent usage chunk", null, false, ZERO_USAGE],
    ["empty usage object", {}, true, ZERO_USAGE],
    [
      "only prompt/completion tokens",
      { prompt_tokens: 7, completion_tokens: 4 },
      true,
      {
        input_tokens: 7,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 4,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 11,
      },
    ],
    [
      "full usage with details",
      {
        prompt_tokens: 100,
        completion_tokens: 25,
        total_tokens: 130,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens_details: { reasoning_tokens: 6 },
      },
      true,
      {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens: 25,
        output_tokens_details: { reasoning_tokens: 6 },
        total_tokens: 130,
      },
    ],
    [
      "null total and null/empty details",
      {
        prompt_tokens: 3,
        completion_tokens: 2,
        total_tokens: null,
        prompt_tokens_details: null,
        completion_tokens_details: {},
      },
      true,
      {
        input_tokens: 3,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 5,
      },
    ],
    [
      "numeric strings, floats, invalid and boolean values",
      {
        prompt_tokens: "7",
        completion_tokens: 4.9,
        total_tokens: "not-a-number",
        prompt_tokens_details: { cached_tokens: "2" },
        completion_tokens_details: { reasoning_tokens: true },
      },
      true,
      {
        input_tokens: 7,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens: 4,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 11,
      },
    ],
  ];

  for (const [label, rawUsage, includeUsageChunk, expectedUsage] of usageCases) {
    it(`maps usage correctly: ${label}`, async () => {
      const plan = makePlan();
      const chunks = [makeChunk({ contentDelta: "x" }), makeChunk({ finishReason: "stop" })];
      if (includeUsageChunk) {
        chunks.push(makeChunk({ usage: rawUsage }));
      }
      const events = await translateEvents(plan, chunkIter(chunks));

      assertSingleTerminal(events, "response.completed");
      const completed = events[events.length - 1]!.response;
      expect(completed.usage).toEqual(expectedUsage);
    });
  }

  it("keeps the last non-null usage when later chunks have no usage", async () => {
    const plan = makePlan();
    const events = await translateEvents(
      plan,
      chunkIter([
        makeChunk({ contentDelta: "x", usage: { prompt_tokens: 2, completion_tokens: 1 } }),
        makeChunk({ finishReason: "stop" }),
        makeChunk({ usage: { prompt_tokens: 10, completion_tokens: 5 } }),
        makeChunk({ finishReason: "stop", usage: null }),
      ]),
    );

    expect(events[events.length - 1]!.response.usage).toEqual({
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 15,
    });
  });

  it("emits response.failed exactly once when the stream throws, and no completed", async () => {
    const plan = makePlan({ responseId: "resp_fail" });
    plan.tools.addFunction("get_weather");

    async function* source(): AsyncGenerator<ChatChunk> {
      yield makeChunk({ contentDelta: "partial" });
      yield makeChunk({
        toolCallDeltas: [
          toolDelta(0, { id: "call_1", name: "get_weather", argumentsDelta: '{"x"' }),
        ],
      });
      throw new Error("upstream exploded");
    }

    const events = await translateEvents(plan, source());
    const types = eventTypes(events);

    expect(types[types.length - 1]).toBe("response.failed");
    expect(types.filter((type) => type === "response.failed")).toHaveLength(1);
    expect(types).not.toContain("response.completed");
    expect(types).not.toContain("response.incomplete");
    expect(types).not.toContain("response.output_item.done");
    expect(types).not.toContain("response.output_text.done");
    expect(types).not.toContain("response.function_call_arguments.done");
    assertEnvelope(events);
    assertSingleTerminal(events, "response.failed");

    const failedResponse = events[events.length - 1]!.response;
    assertResponseCore(failedResponse, plan, "failed");
    expect(failedResponse.error).toEqual({
      code: "upstream_stream_error",
      type: "server_error",
      message: "upstream exploded",
    });
    expect(failedResponse.output).toEqual([]);
    expect(failedResponse.usage).toBeNull();
    expect(Object.keys(failedResponse).sort()).toEqual(
      Object.keys(events[0]!.response).sort(),
    );
    expect(failedResponse.id).toBe(events[0]!.response.id);
  });

  it("emits failed only after created/in_progress when the source throws before any chunk", async () => {
    const plan = makePlan({ responseId: "resp_early_fail" });

    async function* source(): AsyncGenerator<ChatChunk> {
      const fail = true;
      if (fail) {
        throw new Error("connect lost");
      }
      yield makeChunk();
    }

    const events = await translateEvents(plan, source());

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.failed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.failed");
    const failedResponse = events[events.length - 1]!.response;
    assertResponseCore(failedResponse, plan, "failed");
    expect(failedResponse.error.message).toBe("connect lost");
    expect(failedResponse.output).toEqual([]);
    expect(failedResponse.usage).toBeNull();
  });

  it("does not emit response.failed or a terminal event when the consumer breaks out", async () => {
    const plan = makePlan();
    plan.tools.addFunction("get_weather");
    let cleanupRan = false;

    async function* source(): AsyncGenerator<ChatChunk> {
      try {
        yield makeChunk({
          toolCallDeltas: [
            toolDelta(0, {
              id: "call_gate",
              name: "get_weather",
              argumentsDelta: '{"city":',
            }),
          ],
        });
        // The translator is suspended at a yield while the source waits here;
        // a consumer break must close the source without waiting for this.
        await new Promise<void>(() => {});
        yield makeChunk({
          toolCallDeltas: [toolDelta(0, { argumentsDelta: '"Paris"}' })],
        });
      } finally {
        cleanupRan = true;
      }
    }

    const seen: Event[] = [];
    for await (const event of new ResponsesStreamTranslator(plan).translate(source())) {
      seen.push(event as Event);
      if (seen.length === 4) break;
    }

    expect(eventTypes(seen)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
    ]);
    expect(cleanupRan).toBe(true);
    expect(seen.some((event) => event.type === "response.failed")).toBe(false);
    expect(seen.some((event) => TERMINAL_TYPES.has(event.type))).toBe(false);
  });

  it("propagates explicit return() without failed even when upstream cleanup throws", async () => {
    const plan = makePlan();
    let cleanupRan = false;

    async function* source(): AsyncGenerator<ChatChunk> {
      try {
        yield makeChunk({ contentDelta: "a" });
        await new Promise<void>(() => {});
        yield makeChunk({ contentDelta: "b" });
      } finally {
        cleanupRan = true;
        throw new Error("cleanup boom");
      }
    }

    const agen = new ResponsesStreamTranslator(plan).translate(source());
    const seen: Event[] = [];
    for (let index = 0; index < 5; index += 1) {
      const step = await agen.next();
      if (!step.done) seen.push(step.value as Event);
    }
    expect(eventTypes(seen)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
    ]);

    const result = await agen.return(undefined);
    expect(result.done).toBe(true);
    expect(cleanupRan).toBe(true);
    expect(seen.some((event) => event.type === "response.failed")).toBe(false);
    expect(seen.some((event) => TERMINAL_TYPES.has(event.type))).toBe(false);
    expect((await agen.next()).done).toBe(true);
  });

  it("early return after created does not pull chunks or emit a terminal event", async () => {
    const plan = makePlan();
    let pulled = false;

    async function* source(): AsyncGenerator<ChatChunk> {
      try {
        pulled = true;
        yield makeChunk({ contentDelta: "x" });
      } finally {
        // The generator body never started, so this finally never runs.
      }
    }

    const agen = new ResponsesStreamTranslator(plan).translate(source());
    const first = await agen.next();
    expect(first.done).toBe(false);
    expect((first.value as Event).type).toBe("response.created");

    const result = await agen.return(undefined);
    expect(result.done).toBe(true);
    expect(pulled).toBe(false);
    expect((await agen.next()).done).toBe(true);
    expect(eventTypes([first.value as Event])).toEqual(["response.created"]);
  });

  it("is reusable and starts each run with independent state and sequence numbers", async () => {
    const plan = makePlan();
    const target = plan.tools.addFunction("get_weather");
    const translator = new ResponsesStreamTranslator(plan);
    const source = (): AsyncIterable<ChatChunk> =>
      chunkIter([
        makeChunk({
          contentDelta: "Hello",
          toolCallDeltas: [
            toolDelta(0, {
              id: "call_1",
              name: target.chatName,
              argumentsDelta: '{"city":"Paris"}',
            }),
          ],
        }),
      ]);

    const first = await collectEvents(translator.translate(source()));
    const second = await collectEvents(translator.translate(source()));

    for (const events of [first, second]) {
      assertEnvelope(events);
      assertSingleTerminal(events, "response.completed");
      expect(events[0]!.sequence_number).toBe(0);
      expect(events[0]!.response.id).toBe(plan.responseId);
    }
    const firstIds = eventsOf(first, "response.output_item.added").map(
      (event) => event.item.id,
    );
    const secondIds = eventsOf(second, "response.output_item.added").map(
      (event) => event.item.id,
    );
    expect(firstIds).toHaveLength(2);
    expect(firstIds[0]!.startsWith("msg_")).toBe(true);
    expect(firstIds[1]!.startsWith("fc_")).toBe(true);
    expect(firstIds).not.toEqual(secondIds);
    expect(first[first.length - 1]!.response.output.map((item: Event) => item.name)).toEqual([
      undefined,
      "get_weather",
    ]);
  });

  it("created/in_progress carry all contract fields and mirror plan payload values", async () => {
    const defaultPlan = makePlan();
    const defaultEvents = await translateEvents(defaultPlan, chunkIter([]));
    const defaultCreated = defaultEvents[0]!.response;
    const defaultInProgress = defaultEvents[1]!.response;
    assertResponseCore(defaultCreated, defaultPlan, "in_progress");
    assertResponseCore(defaultInProgress, defaultPlan, "in_progress");
    expect(defaultCreated).toMatchObject({
      error: null,
      output: [],
      usage: null,
      parallel_tool_calls: true,
      tool_choice: "auto",
      temperature: null,
      top_p: null,
      text: { format: { type: "text" } },
      reasoning: { effort: null, summary: null },
      instructions: null,
      tools: [],
    });
    expect(defaultInProgress).toEqual(defaultCreated);

    const customPlan = makePlan({
      responseId: "resp_fields",
      model: "custom-model",
      chatPayload: {
        messages: [{ role: "user", content: "hi" }],
        parallel_tool_calls: false,
        tool_choice: "required",
        temperature: 0.25,
        top_p: 0.8,
      },
    });
    const events = await translateEvents(
      customPlan,
      chunkIter([makeChunk({ contentDelta: "hi" })]),
    );
    for (const event of [
      ...eventsOf(events, "response.created"),
      ...eventsOf(events, "response.in_progress"),
    ]) {
      expect(event.response).toMatchObject({
        id: "resp_fields",
        model: "custom-model",
        parallel_tool_calls: false,
        tool_choice: "required",
        temperature: 0.25,
        top_p: 0.8,
      });
    }
    const completed = events[events.length - 1]!.response;
    expect(completed).toMatchObject({
      id: "resp_fields",
      model: "custom-model",
      status: "completed",
      parallel_tool_calls: false,
      tool_choice: "required",
      temperature: 0.25,
      top_p: 0.8,
    });
  });

  it("tool deltas without a name create no output item", async () => {
    const plan = makePlan();
    const events = await translateEvents(
      plan,
      chunkIter([
        makeChunk({
          toolCallDeltas: [
            toolDelta(0, { id: "call_early", argumentsDelta: '{"x":' }),
            toolDelta(1, { argumentsDelta: "1}" }),
          ],
        }),
        makeChunk({ finishReason: "tool_calls" }),
      ]),
    );

    expect(eventTypes(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.completed",
    ]);
    assertEnvelope(events);
    assertSingleTerminal(events, "response.completed");
    const completed = events[events.length - 1]!.response;
    expect(completed.output).toEqual([]);
    expect(completed.usage).toEqual(ZERO_USAGE);
  });
});

describe("collectResponse", () => {
  it("returns the completed response matching the stream path without mutating the plan", async () => {
    const plan = makePlan({ responseId: "resp_collect" });
    plan.tools.addFunction("get_weather");
    const usage = {
      prompt_tokens: 9,
      completion_tokens: 4,
      total_tokens: 13,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 1 },
    };
    const chunks = [
      makeChunk({ contentDelta: "Hello" }),
      makeChunk({
        toolCallDeltas: [
          toolDelta(0, {
            id: "call_1",
            name: "get_weather",
            argumentsDelta: '{"city":"Paris"}',
          }),
        ],
      }),
      makeChunk({ finishReason: "stop", usage }),
    ];
    const payloadSnapshot = clone(plan.chatPayload);
    const responseIdSnapshot = plan.responseId;

    const streamEvents = await translateEvents(plan, chunkIter(chunks));
    assertSingleTerminal(streamEvents, "response.completed");
    const streamResponse = streamEvents[streamEvents.length - 1]!.response;

    const result = await collectResponse(plan, chunkIter(chunks));

    expect(typeof result).toBe("object");
    expect("type" in result).toBe(false);
    expect(result.object).toBe("response");
    expect(result.status).toBe("completed");
    expect(result.id).toBe(plan.responseId);
    expect(result.model).toBe(plan.model);
    expect(result.error).toBeNull();
    expect(result.usage).toEqual({
      input_tokens: 9,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens: 4,
      output_tokens_details: { reasoning_tokens: 1 },
      total_tokens: 13,
    });
    const output = result.output as Event[];
    expect(output.map((item) => item.type)).toEqual(["message", "function_call"]);
    expect(output[0]!.content[0].text).toBe("Hello");
    expect(output[1]!.name).toBe("get_weather");
    expect(output[1]!.arguments).toBe('{"city":"Paris"}');
    expect(output[0]!.id.startsWith("msg_")).toBe(true);
    expect(output[1]!.id.startsWith("fc_")).toBe(true);

    // Same translation as the streaming completed event (generated ids and
    // created_at naturally differ per run).
    expect(Object.keys(result).sort()).toEqual(Object.keys(streamResponse).sort());
    for (const key of Object.keys(streamResponse)) {
      if (key === "output" || key === "created_at") continue;
      expect(result[key]).toEqual(streamResponse[key]);
    }
    const withoutIds = (items: Event[]): Event[] =>
      items.map((item) => {
        const copy = { ...item };
        delete copy.id;
        return copy;
      });
    expect(withoutIds(output)).toEqual(withoutIds(streamResponse.output));

    // Neither the plan nor its payload may be mutated.
    expect(plan.chatPayload).toEqual(payloadSnapshot);
    expect(plan.responseId).toBe(responseIdSnapshot);
    expect(plan.tools.size).toBe(1);
  });

  it("raises UpstreamError(502 upstream_stream_error) on a failed stream", async () => {
    const plan = makePlan({ responseId: "resp_collect_fail" });

    async function* source(): AsyncGenerator<ChatChunk> {
      yield makeChunk({ contentDelta: "x" });
      throw new Error("boom");
    }

    let caught: unknown;
    try {
      await collectResponse(plan, source());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UpstreamError);
    const error = caught as UpstreamError;
    expect(error).toBeInstanceOf(GatewayError);
    expect(error.statusCode).toBe(502);
    expect(error.code).toBe("upstream_stream_error");
    expect(error.errorType).toBe("server_error");
    expect(error.retryable).toBe(false);
    expect(error.channelId).toBeNull();
    expect(error.message).toBe("boom");
    expect(error.toBody()).toEqual({
      error: {
        message: "boom",
        type: "server_error",
        param: null,
        code: "upstream_stream_error",
      },
    });
  });
});
