/**
 * Integration tests for the streaming /v1/responses path (SSE event translation).
 */
import { describe, expect, it } from "vitest";
import {
  Reply,
  deltaChunk,
  sse,
  startMockUpstream,
  textChunks,
  toolCallChunks,
  usageChunk,
} from "../helpers/mockChatUpstream.js";
import {
  CUSTOM_TOOL,
  FUNCTION_TOOL,
  NAMESPACE_TOOL,
  DEFAULT_API_KEY,
  DEFAULT_MODEL,
  Gateway,
  makeChannel,
  makeRequest,
  startGateway,
} from "../helpers/support.js";
import { SSEEvent, assertSseInvariants, parseSse, typesOf } from "../helpers/sse.js";

const AUTH = { Authorization: `Bearer ${DEFAULT_API_KEY}` };

const USAGE = {
  prompt_tokens: 10,
  completion_tokens: 4,
  total_tokens: 14,
  prompt_tokens_details: { cached_tokens: 2 },
  completion_tokens_details: { reasoning_tokens: 1 },
};

const ZERO_USAGE = {
  input_tokens: 0,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 0,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 0,
};

async function streamRequest(
  gateway: Gateway,
  body: unknown,
): Promise<{ events: SSEEvent[]; terminal: SSEEvent }> {
  const response = await gateway.post("/v1/responses", body, { headers: AUTH });
  expect(response.status, response.text).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-cache");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const events = parseSse(response.text);
  const terminal = assertSseInvariants(events);
  return { events, terminal };
}

function indexOf(events: SSEEvent[], eventType: string, after = -1): number {
  for (let index = 0; index < events.length; index += 1) {
    if (index > after && events[index]!.type === eventType) return index;
  }
  throw new Error(`event ${JSON.stringify(eventType)} not found after index ${after}`);
}

describe("streaming /v1/responses", () => {
  it("streams the text event sequence, frames and completion", async () => {
    const scenario = () => {
      const chunks = textChunks(["Hel", "lo"]);
      chunks.push(usageChunk(USAGE));
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(gw, makeRequest("Say hi", { stream: true }));

    expect(typesOf(events)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(terminal.type).toBe("response.completed");

    const created = events[0]!.data.response;
    const inProgress = events[1]!.data.response;
    const completed = terminal.data.response;
    expect(created.id).toBe(inProgress.id);
    expect(inProgress.id).toBe(completed.id);
    expect(created.id.startsWith("resp_")).toBe(true);
    for (const partial of [created, inProgress]) {
      expect(partial.status).toBe("in_progress");
      expect(partial.output).toEqual([]);
      expect(partial.usage).toBeNull();
    }
    expect(inProgress.object).toBe("response");
    expect(created.model).toBe(DEFAULT_MODEL);

    const addedItem = events[2]!.data.item;
    expect(addedItem.type).toBe("message");
    expect(addedItem.role).toBe("assistant");
    expect(addedItem.status).toBe("in_progress");
    expect(addedItem.id.startsWith("msg_")).toBe(true);
    expect(addedItem.content).toEqual([]);
    expect(events[2]!.data.output_index).toBe(0);

    const partAdded = events[3]!.data;
    expect(partAdded.item_id).toBe(addedItem.id);
    expect(partAdded.output_index).toBe(0);
    expect(partAdded.content_index).toBe(0);
    expect(partAdded.part).toEqual({ type: "output_text", text: "", annotations: [] });

    const deltas = [events[4]!.data, events[5]!.data];
    expect(deltas.map((delta: any) => delta.delta)).toEqual(["Hel", "lo"]);
    for (const delta of deltas) {
      expect(delta.item_id).toBe(addedItem.id);
      expect(delta.output_index).toBe(0);
      expect(delta.content_index).toBe(0);
    }

    const textDone = events[6]!.data;
    expect(textDone.text).toBe("Hello");
    expect(textDone.item_id).toBe(addedItem.id);
    expect(textDone.content_index).toBe(0);

    const partDone = events[7]!.data;
    expect(partDone.part).toEqual({ type: "output_text", text: "Hello", annotations: [] });

    const itemDone = events[8]!.data.item;
    expect(itemDone.id).toBe(addedItem.id);
    expect(itemDone.type).toBe("message");
    expect(itemDone.status).toBe("completed");
    expect(itemDone.content).toEqual([{ type: "output_text", text: "Hello", annotations: [] }]);

    expect(completed.status).toBe("completed");
    expect(completed.output).toEqual([itemDone]);
    expect(completed.usage).toEqual({
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens: 4,
      output_tokens_details: { reasoning_tokens: 1 },
      total_tokens: 14,
    });
    expect(completed.error).toBeNull();
    expect(typesOf(events)).not.toContain("response.failed");
    expect(typesOf(events).filter((type) => type === "response.completed")).toHaveLength(1);
    expect(mock.errors).toEqual([]);
  });

  it("finish_reason=length still completes without an incomplete event", async () => {
    const scenario = () => {
      const chunks = textChunks(["partial"], { finishReason: "length" });
      chunks.push(usageChunk(USAGE));
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(gw, makeRequest("hi", { stream: true }));

    expect(terminal.type).toBe("response.completed");
    expect(terminal.data.response.status).toBe("completed");
    expect(terminal.data.response.output[0].content[0].text).toBe("partial");
    expect(typesOf(events)).not.toContain("response.incomplete");
  });

  it("outputs an empty completed response for role-only + finish chunks", async () => {
    const scenario = () =>
      sse([deltaChunk({ role: "assistant" }), deltaChunk({}, { finishReason: "stop" })]);
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(gw, makeRequest("hi", { stream: true }));

    expect(typesOf(events)).toEqual(["response.created", "response.in_progress", "response.completed"]);
    const completed = terminal.data.response;
    expect(completed.status).toBe("completed");
    expect(completed.output).toEqual([]);
    expect(completed.usage).toEqual(ZERO_USAGE);
  });

  it("streams reasoning summary events before text and finalizes items in creation order", async () => {
    const scenario = () => {
      const chunks = [
        deltaChunk({ role: "assistant" }),
        deltaChunk({ reasoning_content: "Think " }),
        deltaChunk({ reasoning_content: "hard" }),
        deltaChunk({ content: "Answer" }),
        deltaChunk({ content: "!" }),
        deltaChunk({}, { finishReason: "stop" }),
        usageChunk(USAGE),
      ];
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(gw, makeRequest("hi", { stream: true }));
    const types = typesOf(events);
    expect(types[0]).toBe("response.created");
    expect(types[1]).toBe("response.in_progress");
    expect(types[types.length - 1]).toBe("response.completed");

    const reasoningAddedIdx = indexOf(events, "response.output_item.added");
    const reasoningItem = events[reasoningAddedIdx]!.data.item;
    expect(reasoningItem.type).toBe("reasoning");
    expect(reasoningItem.id.startsWith("rs_")).toBe(true);
    expect(reasoningItem.summary).toEqual([]);
    expect(events[reasoningAddedIdx]!.data.output_index).toBe(0);

    const partAddedIdx = indexOf(events, "response.reasoning_summary_part.added", reasoningAddedIdx);
    const partAdded = events[partAddedIdx]!.data;
    expect(partAdded.item_id).toBe(reasoningItem.id);
    expect(partAdded.output_index).toBe(0);
    expect(partAdded.summary_index).toBe(0);
    expect(partAdded.part).toEqual({ type: "summary_text", text: "" });

    const reasoningDeltas = events
      .filter((event) => event.type === "response.reasoning_summary_text.delta")
      .map((event) => event.data);
    expect(reasoningDeltas.map((delta: any) => delta.delta)).toEqual(["Think ", "hard"]);
    for (const delta of reasoningDeltas) {
      expect(delta.item_id).toBe(reasoningItem.id);
      expect(delta.summary_index).toBe(0);
    }

    const summaryDoneIdx = indexOf(events, "response.reasoning_summary_text.done", partAddedIdx);
    expect(events[summaryDoneIdx]!.data.text).toBe("Think hard");
    expect(events[summaryDoneIdx]!.data.item_id).toBe(reasoningItem.id);

    const partDoneIdx = indexOf(events, "response.reasoning_summary_part.done", summaryDoneIdx);
    expect(events[partDoneIdx]!.data.part).toEqual({ type: "summary_text", text: "Think hard" });

    const reasoningDoneIdx = indexOf(events, "response.output_item.done", partDoneIdx);
    const reasoningDoneItem = events[reasoningDoneIdx]!.data.item;
    expect(reasoningDoneItem.id).toBe(reasoningItem.id);
    expect(reasoningDoneItem.type).toBe("reasoning");
    expect(reasoningDoneItem.summary).toEqual([{ type: "summary_text", text: "Think hard" }]);

    const messageAddedIdx = indexOf(events, "response.output_item.added", reasoningAddedIdx);
    const messageItem = events[messageAddedIdx]!.data.item;
    expect(messageItem.type).toBe("message");
    expect(events[messageAddedIdx]!.data.output_index).toBe(1);

    const textDeltas = events
      .filter((event) => event.type === "response.output_text.delta")
      .map((event) => event.data);
    expect(textDeltas.map((delta: any) => delta.delta)).toEqual(["Answer", "!"]);
    // Reasoning deltas must be streamed before the first visible answer text.
    const lastReasoningDeltaIdx = Math.max(
      ...events
        .map((event, index) => (event.type === "response.reasoning_summary_text.delta" ? index : -1))
        .filter((index) => index >= 0),
    );
    const firstTextDeltaIdx = indexOf(events, "response.output_text.delta");
    expect(lastReasoningDeltaIdx).toBeLessThan(firstTextDeltaIdx);

    // Open items are finalized in creation order (reasoning was created first).
    const messageDoneCandidates = events
      .map((event, index) => ({ index, event }))
      .filter(
        ({ event }) =>
          event.type === "response.output_item.done" && event.data.item?.type === "message",
      );
    expect(messageDoneCandidates).toHaveLength(1);
    const messageDoneIdx = messageDoneCandidates[0]!.index;
    const messageDoneItem = messageDoneCandidates[0]!.event.data.item;
    expect(messageDoneIdx).toBeGreaterThan(messageAddedIdx);
    expect(messageDoneItem.content[0].text).toBe("Answer!");
    expect(reasoningDoneIdx).toBeLessThan(messageDoneIdx);

    const completed = terminal.data.response;
    expect(completed.status).toBe("completed");
    expect(completed.output.map((item: any) => item.type)).toEqual(["reasoning", "message"]);
    expect(completed.output[0].summary).toEqual([{ type: "summary_text", text: "Think hard" }]);
    expect(completed.output[1].content[0].text).toBe("Answer!");
    const serialized = JSON.stringify(events.map((event) => event.data));
    expect(serialized).not.toContain("encrypted_content");
    expect(completed.usage.output_tokens_details.reasoning_tokens).toBe(1);
  });

  it("supports a configurable reasoning field and disabling reasoning", async () => {
    const scenario = () => {
      const chunks = [
        deltaChunk({ role: "assistant" }),
        deltaChunk({ reasoning: "alt field thinking" }),
        deltaChunk({ reasoning_content: "secret reasoning", content: "visible" }),
        deltaChunk({}, { finishReason: "stop" }),
      ];
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({
      channels: [makeChannel(mock.baseUrl, { reasoning_field: "reasoning" })],
    });

    const first = await streamRequest(gw, makeRequest("hi", { stream: true }));
    expect(
      first.events
        .filter((event) => event.type === "response.reasoning_summary_text.delta")
        .map((event) => event.data.delta),
    ).toEqual(["alt field thinking"]);
    expect(first.terminal.data.response.output[0].type).toBe("reasoning");
    expect(first.terminal.data.response.output[1].content[0].text).toBe("visible");

    // Reasoning disabled: neither reasoning_content nor reasoning produces events.
    mock.reset();
    mock.setScenario(scenario);
    const gw2 = await startGateway({
      channels: [makeChannel(mock.baseUrl, { reasoning_field: null })],
    });
    const second = await streamRequest(gw2, makeRequest("hi", { stream: true }));
    expect(typesOf(second.events)).not.toContain("response.reasoning_summary_text.delta");
    expect(typesOf(second.events)).toContain("response.output_item.added");
    const serialized = JSON.stringify(second.events.map((event) => event.data));
    expect(serialized).not.toContain("secret reasoning");
    expect(serialized).not.toContain("alt field thinking");
    expect(second.terminal.data.response.output[0].content[0].text).toBe("visible");
  });

  it("emits response.failed (not completed) when the upstream cuts the stream mid-way", async () => {
    const scenario = () => {
      const chunks = [
        deltaChunk({ role: "assistant" }),
        deltaChunk({ content: "partial " }),
        deltaChunk({ content: "answer" }),
        deltaChunk({}, { finishReason: "stop" }),
      ];
      return new Reply({ chunks, abortAfter: 3 });
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(gw, makeRequest("hi", { stream: true }));
    const types = typesOf(events);

    expect(types.slice(0, 2)).toEqual(["response.created", "response.in_progress"]);
    expect(types).toContain("response.output_item.added");
    expect(types.filter((type) => type === "response.output_text.delta").length).toBeGreaterThanOrEqual(1);
    const textDeltas = events
      .filter((event) => event.type === "response.output_text.delta")
      .map((event) => event.data.delta)
      .join("");
    expect(textDeltas).toBe("partial answer");

    expect(terminal.type).toBe("response.failed");
    const failed = terminal.data.response;
    expect(failed.status).toBe("failed");
    expect(failed.error.code).toBe("upstream_stream_error");
    expect(failed.error.type).toBe("server_error");
    expect(typeof failed.error.message).toBe("string");
    expect(failed.error.message.length).toBeGreaterThan(0);
    expect(types).not.toContain("response.completed");
    expect(types.filter((type) => type === "response.failed")).toHaveLength(1);
    expect(types).not.toContain("response.output_item.done");
    expect(mock.errors).toEqual([]);
  });

  it("emits response.failed when an error object appears inside the stream", async () => {
    const scenario = () => {
      const chunks: unknown[] = [
        deltaChunk({ role: "assistant" }),
        deltaChunk({ content: "hi" }),
        { error: { message: "boom upstream exploded", type: "server_error", code: "upstream_error" } },
        deltaChunk({ content: "more" }),
      ];
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(gw, makeRequest("hi", { stream: true }));
    const types = typesOf(events);

    expect(terminal.type).toBe("response.failed");
    expect(types).not.toContain("response.completed");
    expect(terminal.data.response.status).toBe("failed");
    expect(terminal.data.response.error.code).toBe("upstream_stream_error");
    expect(terminal.data.response.error.message).toContain("boom upstream exploded");
    expect(mock.errors).toEqual([]);
  });

  it("translates function tool call events", async () => {
    const scenario = (request: any) => {
      const body = request.jsonBody;
      // Upstream must see the tool as a plain Chat function tool.
      expect(body.tools).toEqual([
        {
          type: "function",
          function: {
            name: "exec_command",
            description: FUNCTION_TOOL.description,
            parameters: FUNCTION_TOOL.parameters,
          },
        },
      ]);
      expect(body.tool_choice).toBe("auto");
      expect(body.parallel_tool_calls).toBe(true);
      expect(body.tools[0].function).not.toHaveProperty("strict");
      const chunks = toolCallChunks([
        {
          id: "call_abc",
          name: "exec_command",
          arguments: ['{"cmd":', '"ls -la"', "}"],
        },
      ]);
      chunks.push(usageChunk(USAGE));
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(
      gw,
      makeRequest("list files", {
        stream: true,
        tools: [FUNCTION_TOOL],
        tool_choice: "auto",
        parallel_tool_calls: true,
      }),
    );
    const types = typesOf(events);
    expect(types[0]).toBe("response.created");
    expect(types[1]).toBe("response.in_progress");
    expect(types[types.length - 1]).toBe("response.completed");

    const addedIdx = indexOf(events, "response.output_item.added");
    const added = events[addedIdx]!.data;
    const item = added.item;
    expect(item.type).toBe("function_call");
    expect(item.id.startsWith("fc_")).toBe(true);
    expect(item.id).not.toBe("call_abc");
    expect(item.call_id).toBe("call_abc");
    expect(item.name).toBe("exec_command");
    expect(item.status).toBe("in_progress");
    expect(item.arguments).toBe("");
    expect(item).not.toHaveProperty("namespace");
    expect(added.output_index).toBe(0);

    const deltaEvents = events
      .filter((event) => event.type === "response.function_call_arguments.delta")
      .map((event) => event.data);
    expect(deltaEvents.map((delta: any) => delta.delta).join("")).toBe('{"cmd":"ls -la"}');
    for (const delta of deltaEvents) {
      expect(delta.item_id).toBe(item.id);
      expect(delta.output_index).toBe(0);
    }

    const argsDoneIdx = indexOf(events, "response.function_call_arguments.done", addedIdx);
    const argsDone = events[argsDoneIdx]!.data;
    expect(argsDone.arguments).toBe('{"cmd":"ls -la"}');
    expect(argsDone.item_id).toBe(item.id);
    expect(argsDone.output_index).toBe(0);

    const itemDoneIdx = indexOf(events, "response.output_item.done", argsDoneIdx);
    const doneItem = events[itemDoneIdx]!.data.item;
    expect(doneItem.status).toBe("completed");
    expect(doneItem.arguments).toBe('{"cmd":"ls -la"}');
    expect(doneItem.call_id).toBe("call_abc");
    expect(doneItem.name).toBe("exec_command");
    expect(doneItem.id).toBe(item.id);

    const completed = terminal.data.response;
    expect(completed.status).toBe("completed");
    expect(completed.output).toEqual([doneItem]);
    expect(completed.output[0].type).toBe("function_call");
    expect(mock.errors).toEqual([]);
  });

  it("preserves order and ids for parallel tool calls", async () => {
    const scenario = () =>
      sse(
        toolCallChunks([
          { id: "call_one", name: "exec_command", arguments: ['{"cmd":', '"one"}'] },
          { id: "call_two", name: "exec_command", arguments: ['{"cmd":"two"}'] },
        ]),
      );
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(
      gw,
      makeRequest("two things", { stream: true, tools: [FUNCTION_TOOL] }),
    );

    const added = events
      .filter((event) => event.type === "response.output_item.added")
      .map((event) => event.data);
    expect(added.map((entry: any) => entry.output_index)).toEqual([0, 1]);
    expect(added.map((entry: any) => entry.item.call_id)).toEqual(["call_one", "call_two"]);
    expect(added.every((entry: any) => entry.item.type === "function_call")).toBe(true);
    expect(added.every((entry: any) => entry.item.name === "exec_command")).toBe(true);

    const completed = terminal.data.response;
    expect(completed.output.map((item: any) => item.call_id)).toEqual(["call_one", "call_two"]);
    expect(completed.output.map((item: any) => item.arguments)).toEqual(['{"cmd":"one"}', '{"cmd":"two"}']);
    const ids = completed.output.map((item: any) => item.id).sort();
    expect(new Set(ids).size).toBe(2);
    expect(mock.errors).toEqual([]);
  });

  it("wraps custom tool arguments upstream and unwraps the input downstream", async () => {
    const rawPatch = "*** Begin Patch\n*** Add File: hello.txt\n+hello 世界\n*** End Patch";

    const scenario = (request: any) => {
      const body = request.jsonBody;
      expect(body.tools).toEqual([
        {
          type: "function",
          function: {
            name: "apply_patch",
            description: CUSTOM_TOOL.description,
            parameters: {
              type: "object",
              properties: { input: { type: "string", description: "Raw input for this custom tool." } },
              required: ["input"],
              additionalProperties: false,
            },
          },
        },
      ]);
      const args = JSON.stringify({ input: rawPatch });
      const cut1 = Math.floor(args.length / 3);
      const cut2 = Math.floor((2 * args.length) / 3);
      const chunks = toolCallChunks([
        {
          id: "call_patch_1",
          name: "apply_patch",
          arguments: [args.slice(0, cut1), args.slice(cut1, cut2), args.slice(cut2)],
        },
      ]);
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(
      gw,
      makeRequest("apply a patch", { stream: true, tools: [CUSTOM_TOOL] }),
    );
    const types = typesOf(events);
    expect(types).not.toContain("response.function_call_arguments.delta");
    expect(types).not.toContain("response.function_call_arguments.done");

    const addedIdx = indexOf(events, "response.output_item.added");
    const item = events[addedIdx]!.data.item;
    expect(item.type).toBe("custom_tool_call");
    expect(item.id.startsWith("ctc_")).toBe(true);
    expect(item.call_id).toBe("call_patch_1");
    expect(item.name).toBe("apply_patch");
    expect(item.status).toBe("in_progress");
    expect(item.input).toBe("");
    expect(item).not.toHaveProperty("namespace");

    const inputDeltaEvents = events
      .filter((event) => event.type === "response.custom_tool_call_input.delta")
      .map((event) => event.data);
    expect(inputDeltaEvents.length).toBeGreaterThan(0);
    expect(inputDeltaEvents.map((delta: any) => delta.delta).join("")).toBe(rawPatch);
    for (const delta of inputDeltaEvents) {
      expect(delta.item_id).toBe(item.id);
      expect(delta.output_index).toBe(0);
    }

    const inputDoneIdx = indexOf(events, "response.custom_tool_call_input.done", addedIdx);
    expect(events[inputDoneIdx]!.data.input).toBe(rawPatch);
    expect(events[inputDoneIdx]!.data.item_id).toBe(item.id);

    const doneIdx = indexOf(events, "response.output_item.done", addedIdx);
    expect(doneIdx).toBeGreaterThan(inputDoneIdx);
    const doneItem = events[doneIdx]!.data.item;
    expect(doneItem.type).toBe("custom_tool_call");
    expect(doneItem.status).toBe("completed");
    expect(doneItem.input).toBe(rawPatch);
    expect(doneItem.call_id).toBe("call_patch_1");
    expect(doneItem.name).toBe("apply_patch");
    expect(doneItem).not.toHaveProperty("arguments");

    const completed = terminal.data.response;
    expect(completed.output).toEqual([doneItem]);
    expect(completed.output[0].type).toBe("custom_tool_call");
    expect(mock.errors).toEqual([]);
  });

  it("falls back to raw arguments when custom tool arguments are not JSON", async () => {
    const rawArguments = "not json at all {{{";

    const scenario = () =>
      sse(toolCallChunks([{ id: "call_patch_raw", name: "apply_patch", arguments: rawArguments }]));
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(
      gw,
      makeRequest("patch", { stream: true, tools: [CUSTOM_TOOL] }),
    );
    const doneItems = events
      .filter((event) => event.type === "response.output_item.done")
      .map((event) => event.data.item);
    expect(doneItems).toHaveLength(1);
    expect(doneItems[0].type).toBe("custom_tool_call");
    expect(doneItems[0].input).toBe(rawArguments);
    expect(terminal.data.response.output[0].input).toBe(rawArguments);
    expect(mock.errors).toEqual([]);
  });

  it("flattens namespace tool names upstream and restores the namespace downstream", async () => {
    const scenario = (request: any) => {
      const body = request.jsonBody;
      const tools = body.tools;
      expect(tools).toHaveLength(1);
      const fn = tools[0].function;
      expect(tools[0].type).toBe("function");
      expect(fn.name).toBe("goals__get_goal");
      expect(fn.name.replaceAll("__", "").replaceAll("_", "")).toMatch(/^[A-Za-z0-9]+$/);
      expect(tools[0]).not.toHaveProperty("namespace");
      expect(fn).not.toHaveProperty("namespace");
      expect(fn.description).toBe("Return the current goal.");
      expect(fn.parameters).toEqual({ type: "object", properties: {} });
      expect(body).not.toHaveProperty("exec_command");
      const chunks = toolCallChunks([
        { id: "call_goal_1", name: fn.name, arguments: "{}" },
      ]);
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(
      gw,
      makeRequest("what is my goal", { stream: true, tools: [NAMESPACE_TOOL], tool_choice: "auto" }),
    );
    const added = events
      .filter((event) => event.type === "response.output_item.added")
      .map((event) => event.data);
    expect(added).toHaveLength(1);
    const item = added[0]!.item;
    expect(item.type).toBe("function_call");
    expect(item.name).toBe("get_goal");
    expect(item.namespace).toBe("goals");
    expect(item.call_id).toBe("call_goal_1");
    expect(item.id.startsWith("fc_")).toBe(true);

    const doneItem = events.find((event) => event.type === "response.output_item.done")!.data.item;
    expect(doneItem.namespace).toBe("goals");
    expect(doneItem.name).toBe("get_goal");
    expect(doneItem.arguments).toBe("{}");

    const completed = terminal.data.response;
    expect(completed.output).toEqual([doneItem]);
    expect(completed.output[0].namespace).toBe("goals");
    expect(mock.errors).toEqual([]);
  });

  it("restores a namespaced custom tool as a custom_tool_call", async () => {
    const namespacedCustom: Record<string, any> = {
      type: "namespace",
      name: "patch",
      tools: [{ type: "custom", name: "apply_patch", description: "apply" }],
    };
    const rawPatch = "*** Begin Patch\n+hi\n*** End Patch";

    const scenario = (request: any) => {
      const fn = request.jsonBody.tools[0].function;
      expect(fn.name).toBe("patch__apply_patch");
      const chunks = toolCallChunks([
        {
          id: "call_ns_patch",
          name: fn.name,
          arguments: JSON.stringify({ input: rawPatch }),
        },
      ]);
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const { events, terminal } = await streamRequest(
      gw,
      makeRequest("patch it", { stream: true, tools: [namespacedCustom] }),
    );
    const doneItem = events.find((event) => event.type === "response.output_item.done")!.data.item;
    expect(doneItem.type).toBe("custom_tool_call");
    expect(doneItem.name).toBe("apply_patch");
    expect(doneItem.namespace).toBe("patch");
    expect(doneItem.input).toBe(rawPatch);
    expect(doneItem.call_id).toBe("call_ns_patch");
    expect(terminal.data.response.output).toEqual([doneItem]);
    expect(mock.errors).toEqual([]);
  });
});
