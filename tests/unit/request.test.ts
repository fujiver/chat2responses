/**
 * Unit tests for Responses -> Chat request translation.
 *
 * Pure/offline: calls `translateRequest` directly and never touches Fastify or
 * the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayError } from "../../src/errors.js";
import { translateRequest } from "../../src/protocol/request.js";
import type { RequestPlan } from "../../src/protocol/types.js";

type JsonObject = Record<string, unknown>;

const RESPONSE_ID_RE = /^resp_[0-9a-f]{32}$/;
const VALID_CHAT_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

const CUSTOM_INPUT_PARAMETERS: JsonObject = {
  type: "object",
  properties: {
    input: {
      type: "string",
      description: "Raw input for this custom tool.",
    },
  },
  required: ["input"],
  additionalProperties: false,
};

let warnings: string[] = [];
let restoreWarn: (() => void) | undefined;

beforeEach(() => {
  warnings = [];
  const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  });
  restoreWarn = () => {
    spy.mockRestore();
  };
});

afterEach(() => {
  restoreWarn?.();
  restoreWarn = undefined;
});

function warningText(): string {
  return warnings.join("\n");
}

function makeBody(overrides: JsonObject = {}): JsonObject {
  return { model: "test-model", input: "hello", ...overrides };
}

function translate(overrides: JsonObject = {}): RequestPlan {
  return translateRequest(makeBody(overrides));
}

interface BadRequestExpectation {
  param?: string | null;
  code?: string;
}

function expectBadRequest(body: unknown, expected: BadRequestExpectation = {}): GatewayError {
  let caught: unknown;
  try {
    translateRequest(body);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GatewayError);
  expect(caught).not.toBeInstanceOf(TypeError);
  const error = caught as GatewayError;
  expect(error.statusCode).toBe(400);
  expect(error.code).toBe(expected.code ?? "invalid_request");
  expect(error.errorType).toBe("invalid_request_error");
  if ("param" in expected) {
    expect(error.param).toBe(expected.param);
  }
  expect(error.toBody()).toEqual({
    error: {
      message: error.message,
      type: "invalid_request_error",
      param: error.param,
      code: error.code,
    },
  });
  return error;
}

function messagesOf(plan: RequestPlan): JsonObject[] {
  return plan.chatPayload.messages as JsonObject[];
}

function chatToolsOf(plan: RequestPlan): JsonObject[] {
  return plan.chatPayload.tools as JsonObject[];
}

function toolNamesOf(plan: RequestPlan): string[] {
  return chatToolsOf(plan).map((tool) => (tool.function as JsonObject).name as string);
}

function firstToolCalls(plan: RequestPlan): JsonObject[] {
  return messagesOf(plan)[0].tool_calls as JsonObject[];
}

function callArguments(call: JsonObject): unknown {
  return (call.function as JsonObject).arguments;
}

// ---------------------------------------------------------------------------
// Basic plan / top-level validation
// ---------------------------------------------------------------------------

describe("basic plan and top-level validation", () => {
  it("builds a minimal request plan", () => {
    const plan = translate();

    expect(plan.model).toBe("test-model");
    expect(plan.stream).toBe(false);
    expect(plan.chatPayload).toEqual({ messages: [{ role: "user", content: "hello" }] });
    expect(plan.maxOutputTokens).toBeNull();
    expect(plan.tools.size).toBe(0);
    expect(plan.responseId).toMatch(RESPONSE_ID_RE);
    expect(warnings).toEqual([]);
  });

  it("rejects empty/missing input when no messages are produced", () => {
    expectBadRequest({ model: "m" }, { param: "input" });
    expectBadRequest({ model: "m", input: [] }, { param: "input" });
    expectBadRequest({ model: "m", input: [{ type: "reasoning" }] }, { param: "input" });
  });

  it("generates a new response id per request", () => {
    const first = translate();
    const second = translate();
    expect(first.responseId).not.toBe(second.responseId);
    expect(first.responseId).toMatch(RESPONSE_ID_RE);
    expect(second.responseId).toMatch(RESPONSE_ID_RE);
  });

  for (const body of [null, [], "hello", 42, true]) {
    it(`rejects non-object body ${JSON.stringify(body)}`, () => {
      expectBadRequest(body, { param: null });
    });
  }

  const invalidModelBodies: JsonObject[] = [
    { input: "hello" },
    { model: "", input: "hello" },
    { model: "   ", input: "hello" },
    { model: null, input: "hello" },
    { model: 123, input: "hello" },
    { model: ["m"], input: "hello" },
  ];
  for (const body of invalidModelBodies) {
    it(`rejects invalid model in ${JSON.stringify(body)}`, () => {
      expectBadRequest(body, { param: "model" });
    });
  }

  for (const value of [true, false]) {
    it(`copies stream=${value}`, () => {
      expect(translate({ stream: value }).stream).toBe(value);
    });
  }

  for (const value of [1, 0, "true", null, [], {}]) {
    it(`rejects non-boolean stream ${JSON.stringify(value)}`, () => {
      expectBadRequest(makeBody({ stream: value }), { param: "stream" });
    });
  }

  const statefulCases: Array<[string, unknown]> = [
    ["previous_response_id", "resp_123"],
    ["previous_response_id", 1],
    ["conversation", "conv_123"],
    ["conversation", { id: "conv_123" }],
    ["background", true],
  ];
  for (const [field, value] of statefulCases) {
    it(`rejects unsupported stateful field ${field}=${JSON.stringify(value)}`, () => {
      expectBadRequest(makeBody({ [field]: value }), { param: field });
    });
  }

  const emptyStatefulCases: Array<[string, unknown]> = [
    ["previous_response_id", null],
    ["previous_response_id", ""],
    ["conversation", null],
    ["conversation", ""],
    ["conversation", []],
    ["conversation", {}],
    ["background", false],
    ["background", null],
  ];
  for (const [field, value] of emptyStatefulCases) {
    it(`accepts empty stateful field ${field}=${JSON.stringify(value)}`, () => {
      const plan = translate({ [field]: value });
      expect(plan.chatPayload).toEqual({ messages: [{ role: "user", content: "hello" }] });
    });
  }

  for (const value of [1, 0, "true", [], {}]) {
    it(`rejects non-boolean background ${JSON.stringify(value)}`, () => {
      expectBadRequest(makeBody({ background: value }), { param: "background" });
    });
  }

  it("ignores unknown top-level fields and private Codex fields", () => {
    const body = makeBody({
      store: true,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "low", summary: "auto" },
      prompt_cache_key: "thread-1",
      client_metadata: { turn_id: "1" },
      metadata: { anything: "kept-out" },
      truncation: "auto",
      user: "user-1",
      safety_identifier: "safe-1",
      service_tier: "auto",
      stream_options: { include_usage: true },
      unknown_future_field: { nested: [1, 2, 3] },
      max_tokens: 100,
      max_completion_tokens: 100,
    });
    const plan = translateRequest(body);
    expect(plan.chatPayload).toEqual({ messages: [{ role: "user", content: "hello" }] });
  });
});

// ---------------------------------------------------------------------------
// Input: strings, messages, system/developer merging, content parts
// ---------------------------------------------------------------------------

describe("input string and messages", () => {
  it("turns an input string into a user message without trimming", () => {
    const plan = translate({ input: "  keep whitespace\n" });
    expect(plan.chatPayload.messages).toEqual([
      { role: "user", content: "  keep whitespace\n" },
    ]);
  });

  for (const value of [null, 123, 1.5, true, { role: "user" }]) {
    it(`rejects invalid input type ${JSON.stringify(value)}`, () => {
      expectBadRequest(makeBody({ input: value }), { param: "input" });
    });
  }

  for (const item of ["text", 1, null, [], true]) {
    it(`rejects non-object input item ${JSON.stringify(item)}`, () => {
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0]" });
    });
  }

  it("accepts a message without type when role is present", () => {
    const plan = translate({ input: [{ role: "user", content: "hi" }] });
    expect(messagesOf(plan)).toEqual([{ role: "user", content: "hi" }]);
  });

  const badRoles: JsonObject[] = [
    { type: "message" },
    { type: "message", role: "tool", content: "x" },
    { type: "message", role: null, content: "x" },
    { type: "message", role: 123, content: "x" },
  ];
  for (const item of badRoles) {
    it(`rejects unsupported message role in ${JSON.stringify(item)}`, () => {
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].role" });
    });
  }

  const badContents: JsonObject[] = [
    { type: "message", role: "user" },
    { type: "message", role: "user", content: null },
    { type: "message", role: "assistant", content: 123 },
    { type: "message", role: "user", content: { type: "input_text", text: "x" } },
  ];
  for (const item of badContents) {
    it(`rejects invalid message content in ${JSON.stringify(item)}`, () => {
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].content" });
    });
  }
});

describe("system/developer merging and instructions", () => {
  it("merges instructions and system/developer messages into one first system message", () => {
    const body = makeBody({
      instructions: "You are helpful.",
      input: [
        { type: "message", role: "user", content: "u1" },
        { type: "message", role: "developer", content: "d1" },
        { type: "message", role: "system", content: "s1" },
        { type: "message", role: "assistant", content: "a1" },
        {
          type: "message",
          role: "developer",
          content: [
            { type: "input_text", text: "d2a" },
            { type: "input_text", text: "d2b" },
          ],
        },
        { type: "message", role: "user", content: "u2" },
      ],
    });
    expect(messagesOf(translateRequest(body))).toEqual([
      { role: "system", content: "You are helpful.\n\nd1\n\ns1\n\nd2a\n\nd2b" },
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
    ]);
  });

  it("ignores empty system texts and empty instructions", () => {
    const body = makeBody({
      instructions: "",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "" }] },
        { type: "message", role: "system", content: "" },
        { type: "message", role: "user", content: "hello" },
      ],
    });
    expect(messagesOf(translateRequest(body))).toEqual([
      { role: "user", content: "hello" },
    ]);
  });

  it("produces a system-only message when only instructions are present", () => {
    const plan = translateRequest({ model: "m", instructions: "sys" });
    expect(messagesOf(plan)).toEqual([{ role: "system", content: "sys" }]);
  });

  for (const value of [123, ["sys"], { text: "sys" }, true]) {
    it(`rejects non-string instructions ${JSON.stringify(value)}`, () => {
      expectBadRequest(makeBody({ instructions: value }), { param: "instructions" });
    });
  }
});

describe("message content parts", () => {
  it("merges multiple assistant text parts with newlines", () => {
    const plan = translate({
      input: [
        {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "Hello" },
            { type: "text", text: "world" },
            { type: "output_text", text: "!" },
          ],
        },
      ],
    });
    expect(messagesOf(plan)).toEqual([{ role: "assistant", content: "Hello\nworld\n!" }]);
  });

  it("merges multiple user text parts with newlines", () => {
    const plan = translate({
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "hello" },
            { type: "output_text", text: "world" },
            { type: "text", text: "!" },
          ],
        },
      ],
    });
    expect(messagesOf(plan)).toEqual([{ role: "user", content: "hello\nworld\n!" }]);
  });

  it("keeps text/image ordering for mixed user content", () => {
    const content = [
      { type: "input_text", text: "look" },
      { type: "input_image", image_url: "https://example.com/a.png" },
      { type: "text", text: "and" },
      {
        type: "input_image",
        image_url: { url: "https://example.com/b.png", detail: "high" },
      },
    ];
    const plan = translate({
      input: [{ type: "message", role: "user", content }],
    });
    expect(messagesOf(plan)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          { type: "text", text: "and" },
          {
            type: "image_url",
            image_url: { url: "https://example.com/b.png", detail: "high" },
          },
        ],
      },
    ]);
  });

  it("omits null image detail", () => {
    const plan = translate({
      input: [
        {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_image",
              image_url: { url: "https://example.com/a.png", detail: null },
            },
          ],
        },
      ],
    });
    expect(messagesOf(plan)[0].content).toEqual([
      { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    ]);
  });

  it("ignores file_id when image_url is provided", () => {
    const plan = translate({
      input: [
        {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_image",
              file_id: "file-123",
              image_url: "https://example.com/a.png",
            },
          ],
        },
      ],
    });
    expect(messagesOf(plan)[0].content).toEqual([
      { type: "image_url", image_url: { url: "https://example.com/a.png" } },
    ]);
  });

  const invalidImages: Array<[JsonObject, string]> = [
    [{ type: "input_image", file_id: "file-123" }, "input[0].content[0]"],
    [{ type: "input_image" }, "input[0].content[0]"],
    [{ type: "input_image", image_url: "" }, "input[0].content[0].image_url"],
    [{ type: "input_image", image_url: 123 }, "input[0].content[0].image_url"],
    [{ type: "input_image", image_url: {} }, "input[0].content[0].image_url.url"],
    [
      { type: "input_image", image_url: { url: 123 } },
      "input[0].content[0].image_url.url",
    ],
    [
      { type: "input_image", image_url: { url: "https://x", detail: 1 } },
      "input[0].content[0].image_url.detail",
    ],
  ];
  for (const [part, param] of invalidImages) {
    it(`rejects invalid input_image ${JSON.stringify(part)}`, () => {
      const item = { type: "message", role: "user", content: [part] };
      expectBadRequest(makeBody({ input: [item] }), { param });
    });
  }

  for (const role of ["assistant", "system", "developer"]) {
    it(`only allows input_image in user messages (${role})`, () => {
      const item = {
        type: "message",
        role,
        content: [{ type: "input_image", image_url: "https://example.com/a.png" }],
      };
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].content[0]" });
    });
  }

  const badParts: Array<[unknown, string]> = [
    ["text", "input[0].content[0]"],
    [{ type: "input_file", file_id: "f" }, "input[0].content[0]"],
    [{ type: "refusal", refusal: "no" }, "input[0].content[0]"],
    [{ type: "input_text" }, "input[0].content[0].text"],
    [{ type: "input_text", text: 123 }, "input[0].content[0].text"],
    [{ text: "no type" }, "input[0].content[0]"],
  ];
  for (const [part, param] of badParts) {
    it(`rejects malformed/unsupported user content part ${JSON.stringify(part)}`, () => {
      const item = { type: "message", role: "user", content: [part] };
      expectBadRequest(makeBody({ input: [item] }), { param });
    });
  }

  for (const role of ["assistant", "system", "developer"]) {
    it(`validates non-user content parts (${role})`, () => {
      expectBadRequest(
        makeBody({
          input: [{ type: "message", role, content: [{ type: "input_text" }] }],
        }),
        { param: "input[0].content[0].text" },
      );
      expectBadRequest(
        makeBody({ input: [{ type: "message", role, content: ["text"] }] }),
        { param: "input[0].content[0]" },
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Input: tool calls, tool outputs, reasoning and unknown items
// ---------------------------------------------------------------------------

describe("function calls and outputs", () => {
  it("round-trips a function call and its output", () => {
    const body = makeBody({
      tools: [
        {
          type: "function",
          name: "exec_command",
          description: "Run a command",
          parameters: { type: "object", properties: { cmd: { type: "string" } } },
        },
      ],
      input: [
        {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "exec_command",
          arguments: '{"cmd":"ls"}',
          status: "completed",
        },
        {
          type: "function_call_output",
          id: "fco_1",
          call_id: "call_1",
          output: "file.txt",
          status: "completed",
        },
      ],
    });
    expect(messagesOf(translateRequest(body))).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "exec_command", arguments: '{"cmd":"ls"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "file.txt" },
    ]);
  });

  for (const callItem of [
    { type: "function_call", call_id: "c", name: "f" },
    { type: "function_call", call_id: "c", name: "f", arguments: "" },
  ]) {
    it(`defaults empty/missing function arguments to "{}" (${JSON.stringify(callItem)})`, () => {
      const plan = translate({ input: [callItem] });
      expect(callArguments(firstToolCalls(plan)[0])).toBe("{}");
    });
  }

  for (const badArguments of [null, 123, [], { a: 1 }]) {
    it(`rejects non-string function arguments ${JSON.stringify(badArguments)}`, () => {
      const item = {
        type: "function_call",
        call_id: "c",
        name: "f",
        arguments: badArguments,
      };
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].arguments" });
    });
  }

  it("passes function_call arguments through verbatim without parsing", () => {
    const plan = translate({
      input: [
        { type: "function_call", call_id: "c", name: "whatever", arguments: '{ "a" : 1 }' },
      ],
    });
    expect(callArguments(firstToolCalls(plan)[0])).toBe('{ "a" : 1 }');
    expectBadRequest(
      makeBody({
        input: [{ type: "function_call", call_id: "c", name: "f", arguments: { a: 1 } }],
      }),
      { param: "input[0].arguments" },
    );
  });

  for (const badCallId of [null, "", 123, [], {}, true]) {
    it(`requires a string call_id on function_call (${JSON.stringify(badCallId)})`, () => {
      const item = { type: "function_call", call_id: badCallId, name: "f" };
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].call_id" });
    });
  }

  it("requires call_id to be present on function_call", () => {
    expectBadRequest(makeBody({ input: [{ type: "function_call", name: "f" }] }), {
      param: "input[0].call_id",
    });
  });

  for (const badName of [null, "", 123, []]) {
    it(`requires a non-empty string name on function_call (${JSON.stringify(badName)})`, () => {
      const item = { type: "function_call", call_id: "c", name: badName };
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].name" });
    });
  }

  it("requires call item namespace to be a string", () => {
    const item = { type: "function_call", call_id: "c", name: "f", namespace: 123 };
    expectBadRequest(makeBody({ input: [item] }), { param: "input[0].namespace" });
  });

  it("falls back to the original name for unregistered history tool calls", () => {
    const plan = translate({
      input: [
        { type: "function_call", call_id: "c1", name: "unregistered", arguments: "{}" },
        {
          type: "function_call",
          call_id: "c2",
          name: "get_goal",
          namespace: "goals",
          arguments: "{}",
        },
      ],
    });
    const names = firstToolCalls(plan).map((call) => (call.function as JsonObject).name);
    expect(names).toEqual(["unregistered", "get_goal"]);
  });

  it("uses the registered flattened chat name for namespaced history calls", () => {
    const plan = translate({
      tools: [
        {
          type: "namespace",
          name: "goals",
          tools: [{ type: "function", name: "get_goal" }],
        },
      ],
      input: [
        {
          type: "function_call",
          call_id: "c1",
          namespace: "goals",
          name: "get_goal",
          arguments: "{}",
        },
      ],
    });
    expect((firstToolCalls(plan)[0].function as JsonObject).name).toBe("goals__get_goal");
  });

  it("falls back when history item kind mismatches the registered kind", () => {
    const plan = translate({
      tools: [{ type: "custom", name: "apply.patch" }],
      input: [{ type: "function_call", call_id: "c1", name: "apply.patch", arguments: "{}" }],
    });
    expect((firstToolCalls(plan)[0].function as JsonObject).name).toBe("apply.patch");
  });
});

describe("custom tool calls", () => {
  const rawInput = '*** Begin Patch\n+中文 "quoted"\n*** End Patch';

  it("wraps custom_tool_call input as compact JSON", () => {
    const body = makeBody({
      tools: [{ type: "custom", name: "apply_patch" }],
      input: [
        {
          type: "custom_tool_call",
          call_id: "call_2",
          name: "apply_patch",
          input: rawInput,
          status: "completed",
        },
      ],
    });
    const call = firstToolCalls(translateRequest(body))[0];
    expect(call.id).toBe("call_2");
    expect(call.type).toBe("function");
    expect((call.function as JsonObject).name).toBe("apply_patch");
    const args = callArguments(call) as string;
    expect(args).toBe(JSON.stringify({ input: rawInput }));
    expect(args).toContain("中文");
    expect(args).not.toContain("\\u");
    expect(JSON.parse(args)).toEqual({ input: rawInput });
  });

  it("uses an empty string for a missing custom_tool_call input", () => {
    const plan = translate({
      input: [{ type: "custom_tool_call", call_id: "c", name: "apply_patch" }],
    });
    expect(callArguments(firstToolCalls(plan)[0])).toBe('{"input":""}');
  });

  for (const badInput of [null, 123, [], { input: "x" }]) {
    it(`rejects non-string custom_tool_call input ${JSON.stringify(badInput)}`, () => {
      const item = { type: "custom_tool_call", call_id: "c", name: "apply_patch", input: badInput };
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].input" });
    });
  }

  it("resolves namespaced custom calls and falls back for unknown names", () => {
    const plan = translate({
      tools: [
        {
          type: "namespace",
          name: "patch",
          tools: [{ type: "custom", name: "apply" }],
        },
      ],
      input: [
        {
          type: "custom_tool_call",
          call_id: "c1",
          namespace: "patch",
          name: "apply",
          input: "raw",
        },
        {
          type: "custom_tool_call",
          call_id: "c2",
          name: "unknown_custom",
          input: "raw",
        },
      ],
    });
    const names = firstToolCalls(plan).map((call) => (call.function as JsonObject).name);
    expect(names).toEqual(["patch__apply", "unknown_custom"]);
  });
});

describe("tool call ordering and flushing", () => {
  it("merges consecutive parallel tool calls into one assistant message", () => {
    const body = makeBody({
      tools: [
        { type: "function", name: "exec_command" },
        { type: "custom", name: "apply_patch" },
      ],
      input: [
        {
          type: "function_call",
          call_id: "call_1",
          name: "exec_command",
          arguments: '{"cmd":"one"}',
        },
        { type: "custom_tool_call", call_id: "call_2", name: "apply_patch", input: "patch text" },
        { type: "function_call_output", call_id: "call_1", output: "one" },
        { type: "custom_tool_call_output", call_id: "call_2", output: "two" },
        {
          type: "function_call",
          call_id: "call_3",
          name: "exec_command",
          arguments: "{}",
        },
        { type: "function_call_output", call_id: "call_3", output: "three" },
      ],
    });
    const messages = messagesOf(translateRequest(body));
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "tool",
      "assistant",
      "tool",
    ]);
    const firstCalls = messages[0].tool_calls as JsonObject[];
    const secondCalls = messages[3].tool_calls as JsonObject[];
    expect(firstCalls).toHaveLength(2);
    expect(firstCalls[0].id).toBe("call_1");
    expect((firstCalls[0].function as JsonObject).name).toBe("exec_command");
    expect(firstCalls[1].id).toBe("call_2");
    expect((firstCalls[1].function as JsonObject).name).toBe("apply_patch");
    expect((firstCalls[1].function as JsonObject).arguments).toBe('{"input":"patch text"}');
    expect(messages[1]).toEqual({ role: "tool", tool_call_id: "call_1", content: "one" });
    expect(messages[2]).toEqual({ role: "tool", tool_call_id: "call_2", content: "two" });
    expect(secondCalls).toHaveLength(1);
    expect(secondCalls[0].id).toBe("call_3");
    expect(messages[4]).toEqual({ role: "tool", tool_call_id: "call_3", content: "three" });
  });

  it("flushes consecutive tool calls when a non-call item appears", () => {
    const body = makeBody({
      input: [
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
        { type: "message", role: "user", content: "wait" },
        { type: "function_call", call_id: "c2", name: "f", arguments: "{}" },
      ],
    });
    const messages = messagesOf(translateRequest(body));
    expect(messages.map((message) => message.role)).toEqual(["assistant", "user", "assistant"]);
    expect((messages[0].tool_calls as JsonObject[])[0].id).toBe("c1");
    expect((messages[2].tool_calls as JsonObject[])[0].id).toBe("c2");
  });

  it("does not send reasoning items but flushes tool calls at reasoning boundaries", () => {
    const body = makeBody({
      input: [
        { type: "message", role: "user", content: "hi" },
        {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "hmm" }],
        },
        { type: "message", role: "assistant", content: "ok" },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
        { type: "reasoning" },
        { type: "function_call", call_id: "c2", name: "f", arguments: "{}" },
      ],
    });
    const messages = messagesOf(translateRequest(body));
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
    ]);
    expect(messages[0]).toEqual({ role: "user", content: "hi" });
    expect(messages[1]).toEqual({ role: "assistant", content: "ok" });
    expect((messages[2].tool_calls as JsonObject[])[0].id).toBe("c1");
    expect((messages[3].tool_calls as JsonObject[])[0].id).toBe("c2");
    expect(JSON.stringify(messages)).not.toContain("reasoning");
  });

  it("still produces messages for input containing only a tool call or only tool output", () => {
    const onlyCall = messagesOf(
      translate({
        input: [{ type: "function_call", call_id: "c1", name: "f", arguments: "{}" }],
      }),
    );
    expect(onlyCall).toHaveLength(1);
    expect(onlyCall[0].role).toBe("assistant");
    expect((onlyCall[0].tool_calls as JsonObject[])[0].id).toBe("c1");

    const onlyOutput = messagesOf(
      translate({
        input: [{ type: "function_call_output", call_id: "c1", output: "result" }],
      }),
    );
    expect(onlyOutput).toEqual([{ role: "tool", tool_call_id: "c1", content: "result" }]);
  });
});

describe("unknown input item types", () => {
  const items: JsonObject[] = [
    { type: "item_reference", id: "msg_1" },
    { type: "web_search_call", id: "ws_1" },
    { type: "local_shell_call", call_id: "c1" },
    { type: "computer_call", call_id: "c1" },
    { type: "bogus_item" },
    { type: 123 },
    { foo: "bar" },
  ];
  for (const item of items) {
    it(`rejects unknown input item ${JSON.stringify(item)}`, () => {
      expectBadRequest(makeBody({ input: [item] }), { param: "input" });
    });
  }
});

describe("tool outputs", () => {
  const serializationCases: Array<[unknown, string]> = [
    ["plain text", "plain text"],
    [{ a: 1, b: "中文" }, '{"a":1,"b":"中文"}'],
    [[1, 2, 3], "[1,2,3]"],
    [42, "42"],
    [true, "true"],
    [null, "null"],
  ];
  for (const [output, expected] of serializationCases) {
    it(`serializes tool output ${JSON.stringify(output)}`, () => {
      const plan = translate({
        input: [{ type: "function_call_output", call_id: "c1", output }],
      });
      expect(messagesOf(plan)).toEqual([
        { role: "tool", tool_call_id: "c1", content: expected },
      ]);
    });
  }

  for (const itemType of ["function_call_output", "custom_tool_call_output"]) {
    it(`joins pure input_text parts for ${itemType} instead of JSON encoding them`, () => {
      const output = [
        { type: "input_text", text: "Script completed..." },
        { type: "input_text", text: "All checks passed." },
      ];
      const plan = translate({ input: [{ type: itemType, call_id: "call_1", output }] });
      expect(messagesOf(plan)).toEqual([
        {
          role: "tool",
          tool_call_id: "call_1",
          content: "Script completed...\nAll checks passed.",
        },
      ]);
    });
  }

  for (const itemType of ["function_call_output", "custom_tool_call_output"]) {
    for (const partType of ["input_text", "output_text", "text"]) {
      it(`recognizes ${partType} parts for ${itemType}`, () => {
        const output = [{ type: partType, text: "line" }];
        const plan = translate({ input: [{ type: itemType, call_id: "call_1", output }] });
        expect(messagesOf(plan)[0].content).toBe("line");
      });
    }
  }

  for (const itemType of ["function_call_output", "custom_tool_call_output"]) {
    it(`treats an empty part array as empty string for ${itemType}`, () => {
      const plan = translate({ input: [{ type: itemType, call_id: "call_1", output: [] }] });
      expect(messagesOf(plan)[0].content).toBe("");
    });
  }

  for (const itemType of ["function_call_output", "custom_tool_call_output"]) {
    const nonTextOutputs: unknown[] = [
      [
        { type: "input_text", text: "text part" },
        { type: "input_image", image_url: "https://example.com/a.png" },
      ],
      [{ type: "input_text" }],
      [{ type: "input_text", text: 123 }],
      ["plain string"],
      [1, 2],
      [{ type: "unknown", text: "same shape but unsupported" }],
      { type: "input_text", text: "object, not a list" },
    ];
    for (const output of nonTextOutputs) {
      it(`falls back to compact JSON for ${itemType} output ${JSON.stringify(output)}`, () => {
        const plan = translate({
          input: [{ type: itemType, call_id: "call_1", output }],
        });
        expect(messagesOf(plan)[0].content).toBe(JSON.stringify(output));
      });
    }
  }

  it("uses empty string for a missing output and rejects non-serializable outputs", () => {
    const plan = translate({ input: [{ type: "function_call_output", call_id: "c1" }] });
    expect(messagesOf(plan)[0].content).toBe("");

    expectBadRequest(
      makeBody({
        input: [
          {
            type: "function_call_output",
            call_id: "c1",
            output: { x: () => 1 },
          },
        ],
      }),
      { param: "input[0].output" },
    );
    expectBadRequest(
      makeBody({
        input: [{ type: "function_call_output", call_id: "c1", output: Number.NaN }],
      }),
      { param: "input[0].output" },
    );
    expectBadRequest(
      makeBody({
        input: [
          {
            type: "function_call_output",
            call_id: "c1",
            output: Number.POSITIVE_INFINITY,
          },
        ],
      }),
      { param: "input[0].output" },
    );

    const cyclic: JsonObject = {};
    cyclic.self = cyclic;
    expectBadRequest(
      makeBody({
        input: [{ type: "function_call_output", call_id: "c1", output: cyclic }],
      }),
      { param: "input[0].output" },
    );
  });

  const missingCallIds: JsonObject[] = [
    { type: "function_call_output", output: "x" },
    { type: "function_call_output", call_id: "", output: "x" },
    { type: "function_call_output", call_id: 123, output: "x" },
    { type: "function_call_output", call_id: null, output: "x" },
    { type: "custom_tool_call_output", output: "x" },
  ];
  for (const item of missingCallIds) {
    it(`requires call_id on tool output ${JSON.stringify(item)}`, () => {
      expectBadRequest(makeBody({ input: [item] }), { param: "input[0].call_id" });
    });
  }

  it("maps custom_tool_call_output to a tool message with compact JSON", () => {
    const plan = translate({
      input: [
        {
          type: "custom_tool_call_output",
          call_id: "call_9",
          output: { ok: true, items: [1, 2] },
        },
      ],
    });
    expect(messagesOf(plan)).toEqual([
      { role: "tool", tool_call_id: "call_9", content: '{"ok":true,"items":[1,2]}' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Tools: function / custom / namespace registration
// ---------------------------------------------------------------------------

describe("function and custom tool conversion", () => {
  it("converts function tools and registers the target", () => {
    const parameters = {
      type: "object",
      properties: { cmd: { type: "string" } },
      required: ["cmd"],
    };
    const plan = translate({
      tools: [
        {
          type: "function",
          id: "tool-ignored",
          status: "completed",
          name: "exec_command",
          description: "Run a command",
          parameters,
          strict: true,
        },
      ],
    });
    expect(chatToolsOf(plan)[0]).toEqual({
      type: "function",
      function: {
        name: "exec_command",
        description: "Run a command",
        parameters,
        strict: true,
      },
    });
    expect(plan.tools.size).toBe(1);
    const target = plan.tools.find("exec_command", null, "function");
    expect(target).toBeDefined();
    expect(target!.chatName).toBe("exec_command");
    expect(target!.kind).toBe("function");
  });

  it("applies function tool defaults and omits strict=false/description=null", () => {
    const plan = translate({
      tools: [
        { type: "function", name: "first", strict: false },
        { type: "function", name: "second", parameters: null, description: null },
      ],
    });
    const [first, second] = chatToolsOf(plan);
    expect(first).toEqual({
      type: "function",
      function: { name: "first", parameters: { type: "object", properties: {} } },
    });
    expect(first.function as JsonObject).not.toHaveProperty("strict");
    expect(second).toEqual({
      type: "function",
      function: { name: "second", parameters: { type: "object", properties: {} } },
    });
    expect(second.function as JsonObject).not.toHaveProperty("description");
  });

  it("deep-copies function tool parameters", () => {
    const parameters: JsonObject = {
      type: "object",
      properties: { cmd: { type: "string" } },
    };
    const plan = translate({ tools: [{ type: "function", name: "f", parameters }] });
    ((parameters.properties as JsonObject).cmd as JsonObject).type = "number";
    const outputParameters = (chatToolsOf(plan)[0].function as JsonObject).parameters as JsonObject;
    expect(((outputParameters.properties as JsonObject).cmd as JsonObject).type).toBe("string");
  });

  const malformedFunctions: Array<[JsonObject, string]> = [
    [{ type: "function" }, "tools[0].name"],
    [{ type: "function", name: "" }, "tools[0].name"],
    [{ type: "function", name: 123 }, "tools[0].name"],
    [{ type: "function", name: "f", description: 123 }, "tools[0].description"],
    [{ type: "function", name: "f", parameters: "bad" }, "tools[0].parameters"],
    [{ type: "function", name: "f", parameters: [] }, "tools[0].parameters"],
    [{ type: "function", name: "f", strict: "yes" }, "tools[0].strict"],
    [{ type: "function", name: "f", strict: 1 }, "tools[0].strict"],
  ];
  for (const [tool, param] of malformedFunctions) {
    it(`rejects malformed function tool ${JSON.stringify(tool)}`, () => {
      expectBadRequest(makeBody({ tools: [tool] }), { param });
    });
  }

  it("converts custom tools with the fixed input schema", () => {
    const plan = translate({
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          description: "Apply a patch.",
          format: { type: "grammar", syntax: "lark", definition: "..." },
        },
      ],
    });
    const chatTool = chatToolsOf(plan)[0];
    expect(chatTool).toEqual({
      type: "function",
      function: {
        name: "apply_patch",
        description: "Apply a patch.",
        parameters: CUSTOM_INPUT_PARAMETERS,
      },
    });
    expect(chatTool.function as JsonObject).not.toHaveProperty("strict");
    expect((chatTool.function as JsonObject).parameters).not.toBe(CUSTOM_INPUT_PARAMETERS);
    const target = plan.tools.find("apply_patch", null, "custom");
    expect(target).toBeDefined();
    expect(target!.kind).toBe("custom");
    expect(target!.chatName).toBe("apply_patch");
  });

  it("omits description for custom tools without one", () => {
    const plan = translate({ tools: [{ type: "custom", name: "apply_patch" }] });
    expect(chatToolsOf(plan)[0]).toEqual({
      type: "function",
      function: { name: "apply_patch", parameters: CUSTOM_INPUT_PARAMETERS },
    });
  });

  const malformedCustoms: Array<[JsonObject, string]> = [
    [{ type: "custom" }, "tools[0].name"],
    [{ type: "custom", name: "" }, "tools[0].name"],
    [{ type: "custom", name: "x", description: 123 }, "tools[0].description"],
  ];
  for (const [tool, param] of malformedCustoms) {
    it(`rejects malformed custom tool ${JSON.stringify(tool)}`, () => {
      expectBadRequest(makeBody({ tools: [tool] }), { param });
    });
  }
});

describe("duplicate tools and namespaces", () => {
  const duplicateCases: Array<{ tools: JsonObject[]; param: string }> = [
    {
      tools: [
        { type: "function", name: "f" },
        { type: "function", name: "f" },
      ],
      param: "tools[1].name",
    },
    {
      tools: [
        { type: "function", name: "f" },
        { type: "custom", name: "f" },
      ],
      param: "tools[1].name",
    },
    {
      tools: [
        {
          type: "namespace",
          name: "ns",
          tools: [{ type: "function", name: "f" }],
        },
        {
          type: "namespace",
          name: "ns",
          tools: [{ type: "function", name: "f" }],
        },
      ],
      param: "tools[1].tools[0].name",
    },
  ];
  for (const { tools, param } of duplicateCases) {
    it(`rejects duplicate tools with duplicate_tool (${param})`, () => {
      expectBadRequest(makeBody({ tools }), { param, code: "duplicate_tool" });
    });
  }

  it("converts namespaced tools and drops unsupported nested tools with warnings", () => {
    const body = makeBody({
      tools: [
        {
          type: "namespace",
          name: "goals",
          description: "Goal tools",
          tools: [
            {
              type: "function",
              name: "get_goal",
              description: "Get a goal",
              parameters: { type: "object", properties: {} },
            },
            { type: "custom", name: "set_goal", description: "Set a goal" },
            { type: "web_search" },
            {
              type: "namespace",
              name: "nested",
              tools: [{ type: "function", name: "inner" }],
            },
          ],
        },
      ],
    });
    const plan = translateRequest(body);
    expect(toolNamesOf(plan)).toEqual(["goals__get_goal", "goals__set_goal"]);
    expect(Array.from(plan.tools.targets()).map((target) => target.chatName)).toEqual(
      toolNamesOf(plan),
    );
    expect(plan.tools.size).toBe(2);
    expect(plan.tools.find("get_goal", "goals", "function")).toBeDefined();
    expect(plan.tools.find("set_goal", "goals", "custom")).toBeDefined();
    expect(plan.tools.find("get_goal")).toBeUndefined();
    expect(plan.tools.find("goals")).toBeUndefined();
    expect((chatToolsOf(plan)[1].function as JsonObject).parameters).toEqual(
      CUSTOM_INPUT_PARAMETERS,
    );
    expect(((chatToolsOf(plan)[0].function as JsonObject).description as string).length).toBeGreaterThan(0);
    const text = warningText();
    expect(text).toContain("web_search");
    expect(text).toContain("nested");
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });

  const malformedNamespaces: Array<[JsonObject, string]> = [
    [{ type: "namespace", tools: [] }, "tools[0].name"],
    [{ type: "namespace", name: "", tools: [] }, "tools[0].name"],
    [{ type: "namespace", name: 123, tools: [] }, "tools[0].name"],
    [{ type: "namespace", name: "ns" }, "tools[0].tools"],
    [{ type: "namespace", name: "ns", tools: {} }, "tools[0].tools"],
    [
      { type: "namespace", name: "ns", tools: ["not-an-object"] },
      "tools[0].tools[0]",
    ],
    [
      { type: "namespace", name: "ns", tools: [{ type: "function" }] },
      "tools[0].tools[0].name",
    ],
    [
      { type: "namespace", name: "ns", tools: [{ type: "custom" }] },
      "tools[0].tools[0].name",
    ],
  ];
  for (const [tool, param] of malformedNamespaces) {
    it(`rejects malformed namespace tool ${JSON.stringify(tool)}`, () => {
      expectBadRequest(makeBody({ tools: [tool] }), { param });
    });
  }
});

describe("unsupported tools and cleanup", () => {
  it("drops unsupported top-level tools with warnings", () => {
    const plan = translate({
      tools: [
        { type: "web_search" },
        { type: "function", name: "kept" },
        { type: "file_search" },
        { name: "no-type" },
      ],
    });
    expect(toolNamesOf(plan)).toEqual(["kept"]);
    expect(plan.tools.size).toBe(1);
    const text = warningText();
    expect(text).toContain("web_search");
    expect(text).toContain("file_search");
    expect(text).not.toContain("no-type");
  });

  it("drops tools/tool_choice/parallel_tool_calls when no supported tools remain", () => {
    const plan = translate({
      tools: [{ type: "web_search" }, { type: "image_generation" }],
      tool_choice: "auto",
      parallel_tool_calls: true,
    });
    expect(plan.chatPayload).toEqual({ messages: [{ role: "user", content: "hello" }] });
    expect(plan.chatPayload).not.toHaveProperty("tools");
    expect(plan.chatPayload).not.toHaveProperty("tool_choice");
    expect(plan.chatPayload).not.toHaveProperty("parallel_tool_calls");
    expect(plan.tools.size).toBe(0);
  });

  for (const choice of ["auto", "none"]) {
    it(`cleans tool_choice=${choice} when tools is empty`, () => {
      const plan = translate({ tools: [], tool_choice: choice, parallel_tool_calls: true });
      expect(plan.chatPayload).toEqual({ messages: [{ role: "user", content: "hello" }] });
    });
  }

  it("rejects tool_choice=required when no supported tools are available", () => {
    expectBadRequest(
      makeBody({ tools: [{ type: "web_search" }], tool_choice: "required" }),
      { param: "tool_choice" },
    );
    expectBadRequest(makeBody({ tools: [], tool_choice: "required" }), {
      param: "tool_choice",
    });
    expectBadRequest(
      { model: "m", input: "hello", tool_choice: "required" },
      { param: "tool_choice" },
    );
  });

  for (const rawTools of ["bad", {}, 123, true]) {
    it(`rejects non-array tools ${JSON.stringify(rawTools)}`, () => {
      expectBadRequest(makeBody({ tools: rawTools }), { param: "tools" });
    });
  }

  it("rejects non-object tool entries", () => {
    expectBadRequest(makeBody({ tools: ["not-an-object"] }), { param: "tools[0]" });
  });

  it("treats tools=null as no tools", () => {
    const plan = translate({ tools: null, tool_choice: null, parallel_tool_calls: null });
    expect(plan.chatPayload).toEqual({ messages: [{ role: "user", content: "hello" }] });
  });
});

// ---------------------------------------------------------------------------
// Tool choice and parallel_tool_calls
// ---------------------------------------------------------------------------

describe("tool_choice", () => {
  for (const choice of ["auto", "none", "required"]) {
    it(`forwards string tool_choice=${choice} when tools exist`, () => {
      const plan = translate({
        tools: [{ type: "function", name: "f" }],
        tool_choice: choice,
      });
      expect(plan.chatPayload.tool_choice).toBe(choice);
    });
  }

  for (const badChoice of ["sometimes", "", 123, [], true, { name: "f" }]) {
    it(`rejects invalid tool_choice ${JSON.stringify(badChoice)}`, () => {
      expectBadRequest(
        makeBody({
          tools: [{ type: "function", name: "f" }],
          tool_choice: badChoice,
        }),
        { param: "tool_choice" },
      );
    });
  }

  it("resolves object tool_choice for function and custom tools", () => {
    const tools = [
      { type: "function", name: "exec_command" },
      { type: "custom", name: "apply_patch" },
    ];
    const functionPlan = translate({
      tools,
      tool_choice: { type: "function", name: "exec_command" },
    });
    expect(functionPlan.chatPayload.tool_choice).toEqual({
      type: "function",
      function: { name: "exec_command" },
    });

    const customPlan = translate({
      tools,
      tool_choice: { type: "custom", name: "apply_patch" },
    });
    expect(customPlan.chatPayload.tool_choice).toEqual({
      type: "function",
      function: { name: "apply_patch" },
    });
  });

  const namespacedChoices: Array<["function" | "custom", string, string]> = [
    ["function", "get_goal", "goals__get_goal"],
    ["custom", "set_goal", "goals__set_goal"],
  ];
  for (const [choiceType, name, expected] of namespacedChoices) {
    it(`flattens namespaced tool_choice for ${choiceType} ${name}`, () => {
      const tools = [
        {
          type: "namespace",
          name: "goals",
          tools: [
            { type: "function", name: "get_goal" },
            { type: "custom", name: "set_goal" },
          ],
        },
      ];
      const plan = translate({
        tools,
        tool_choice: { type: choiceType, name, namespace: "goals" },
      });
      expect(plan.chatPayload.tool_choice).toEqual({
        type: "function",
        function: { name: expected },
      });
    });
  }

  const badReferences: Array<{ tools: JsonObject[]; choice: JsonObject; param: string }> = [
    {
      tools: [{ type: "function", name: "f" }],
      choice: { type: "function", name: "missing" },
      param: "tool_choice",
    },
    {
      tools: [{ type: "custom", name: "apply_patch" }],
      choice: { type: "function", name: "apply_patch" },
      param: "tool_choice",
    },
    {
      tools: [{ type: "function", name: "f" }],
      choice: { type: "function", name: "f", namespace: "ns" },
      param: "tool_choice",
    },
    {
      tools: [{ type: "function", name: "f" }],
      choice: { type: "function", name: "f", namespace: 123 },
      param: "tool_choice.namespace",
    },
  ];
  for (const { tools, choice, param } of badReferences) {
    it(`rejects tool_choice reference ${JSON.stringify(choice)}`, () => {
      expectBadRequest(makeBody({ tools, tool_choice: choice }), { param });
    });
  }

  it("rejects object tool_choice without tools", () => {
    expectBadRequest(
      makeBody({ tool_choice: { type: "function", name: "f" } }),
      { param: "tool_choice" },
    );
  });

  const malformedChoices: Array<[JsonObject, string]> = [
    [{ type: "function" }, "tool_choice.name"],
    [{ type: "function", name: 123 }, "tool_choice.name"],
    [{ type: "web_search", name: "web_search" }, "tool_choice"],
    [{ name: "f" }, "tool_choice"],
  ];
  for (const [choice, param] of malformedChoices) {
    it(`rejects malformed object tool_choice ${JSON.stringify(choice)}`, () => {
      expectBadRequest(
        makeBody({
          tools: [{ type: "function", name: "f" }],
          tool_choice: choice,
        }),
        { param },
      );
    });
  }

  it("rejects tool_choice pointing at a dropped builtin tool", () => {
    expectBadRequest(
      makeBody({
        tools: [{ type: "web_search" }, { type: "function", name: "f" }],
        tool_choice: { type: "function", name: "web_search" },
      }),
      { param: "tool_choice" },
    );
  });
});

describe("parallel_tool_calls", () => {
  for (const value of [true, false]) {
    it(`forwards parallel_tool_calls=${value} when tools exist`, () => {
      const plan = translate({
        tools: [{ type: "function", name: "f" }],
        parallel_tool_calls: value,
      });
      expect(plan.chatPayload.parallel_tool_calls).toBe(value);
    });
  }

  it("omits parallel_tool_calls when missing or null", () => {
    const missing = translate({ tools: [{ type: "function", name: "f" }] });
    expect(missing.chatPayload).not.toHaveProperty("parallel_tool_calls");
    const explicitNull = translate({
      tools: [{ type: "function", name: "f" }],
      parallel_tool_calls: null,
    });
    expect(explicitNull.chatPayload).not.toHaveProperty("parallel_tool_calls");
  });

  for (const value of [1, 0, "true", [], {}]) {
    it(`rejects non-boolean parallel_tool_calls ${JSON.stringify(value)}`, () => {
      expectBadRequest(makeBody({ parallel_tool_calls: value }), {
        param: "parallel_tool_calls",
      });
    });
  }
});

describe("registry/payload tools correspondence", () => {
  it("maps registry targets and payload tools one-to-one, resolving collisions", () => {
    const plan = translate({
      tools: [
        { type: "function", name: "ns__tool" },
        {
          type: "namespace",
          name: "ns",
          tools: [
            { type: "function", name: "tool" },
            { type: "custom", name: "apply" },
          ],
        },
        { type: "custom", name: "apply_patch" },
        { type: "web_search" },
      ],
    });
    const payloadNames = toolNamesOf(plan);
    expect(payloadNames).toHaveLength(4);
    expect(plan.tools.size).toBe(4);
    expect(new Set(payloadNames).size).toBe(payloadNames.length);
    for (const name of payloadNames) {
      expect(name).toMatch(VALID_CHAT_NAME_RE);
    }
    const targets = Array.from(plan.tools.targets());
    expect(targets.map((target) => target.chatName)).toEqual(payloadNames);
    for (const target of targets) {
      expect(plan.tools.resolve(target.chatName)).toBe(target);
      expect(plan.tools.find(target.originalName, target.namespace, target.kind)).toBe(target);
    }
    expect(plan.tools.find("tool", "ns")!.chatName).not.toBe("ns__tool");
  });
});

// ---------------------------------------------------------------------------
// Token limits, sampling parameters and text.format
// ---------------------------------------------------------------------------

describe("max_output_tokens", () => {
  it("carries max_output_tokens on the plan only", () => {
    const plan = translate({ max_output_tokens: 1024 });
    expect(plan.maxOutputTokens).toBe(1024);
    expect(plan.chatPayload).not.toHaveProperty("max_output_tokens");
    expect(plan.chatPayload).not.toHaveProperty("max_tokens");
    expect(plan.chatPayload).not.toHaveProperty("max_completion_tokens");

    expect(translate({ max_output_tokens: null }).maxOutputTokens).toBeNull();
    expect(translate().maxOutputTokens).toBeNull();
  });

  for (const badLimit of [0, -1, -100, true, false, "1024", 1.5, [], {}]) {
    it(`rejects non-positive/non-integer max_output_tokens ${JSON.stringify(badLimit)}`, () => {
      expectBadRequest(makeBody({ max_output_tokens: badLimit }), {
        param: "max_output_tokens",
      });
    });
  }

  it("accepts 1.0 as the integer 1 (JS numbers have no int/float distinction)", () => {
    expect(translate({ max_output_tokens: 1.0 }).maxOutputTokens).toBe(1);
  });
});

describe("temperature and top_p", () => {
  for (const name of ["temperature", "top_p"] as const) {
    for (const value of [0, 1, 0.7, 2]) {
      it(`forwards ${name}=${value}`, () => {
        const plan = translate({ [name]: value });
        expect(plan.chatPayload[name]).toBe(value);
      });
    }
  }

  for (const name of ["temperature", "top_p"] as const) {
    it(`omits ${name} when null or missing`, () => {
      const explicitNull = translate({ [name]: null });
      expect(explicitNull.chatPayload).not.toHaveProperty(name);
      const missing = translate();
      expect(missing.chatPayload).not.toHaveProperty(name);
    });
  }

  const badSamplingValues: unknown[] = [
    true,
    false,
    "0.5",
    [],
    {},
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (const name of ["temperature", "top_p"] as const) {
    for (const value of badSamplingValues) {
      it(`rejects invalid ${name}=${String(value)}`, () => {
        expectBadRequest(makeBody({ [name]: value }), { param: name });
      });
    }
  }
});

describe("text.format", () => {
  it("treats text.format.type=text as a no-op and ignores verbosity", () => {
    const plan = translate({
      text: { type: "text", format: { type: "text" }, verbosity: "low" },
    });
    expect(plan.chatPayload).not.toHaveProperty("response_format");
    expect(plan.chatPayload).not.toHaveProperty("text");
  });

  it("treats missing/null/empty text formats as no-ops", () => {
    expect(translate().chatPayload).not.toHaveProperty("response_format");
    expect(translate({ text: null }).chatPayload).not.toHaveProperty("response_format");
    expect(translate({ text: {} }).chatPayload).not.toHaveProperty("response_format");
    expect(translate({ text: { format: null } }).chatPayload).not.toHaveProperty(
      "response_format",
    );
  });

  it("maps json_object format", () => {
    const plan = translate({ text: { format: { type: "json_object" } } });
    expect(plan.chatPayload.response_format).toEqual({ type: "json_object" });
  });

  it("maps a full json_schema format", () => {
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const plan = translate({
      text: {
        format: {
          type: "json_schema",
          name: "answer_format",
          schema,
          strict: true,
          description: "Structured answer",
        },
        verbosity: "high",
      },
    });
    expect(plan.chatPayload.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "answer_format",
        schema,
        strict: true,
        description: "Structured answer",
      },
    });
  });

  it("omits null json_schema fields and keeps strict=false", () => {
    const withFalse = translate({
      text: {
        format: {
          type: "json_schema",
          name: "fmt",
          schema: { type: "object" },
          strict: false,
          description: null,
        },
      },
    });
    expect(withFalse.chatPayload.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "fmt", schema: { type: "object" }, strict: false },
    });

    const minimal = translate({
      text: {
        format: {
          type: "json_schema",
          name: "fmt",
          schema: { type: "object" },
        },
      },
    });
    expect(minimal.chatPayload.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "fmt", schema: { type: "object" } },
    });
  });

  const invalidFormats: Array<[unknown, string]> = [
    ["json_object", "text"],
    [123, "text"],
    [[], "text"],
    [{ format: "json_object" }, "text.format"],
    [{ format: 123 }, "text.format"],
    [{ format: {} }, "text.format.type"],
    [{ format: { type: "json" } }, "text.format.type"],
    [{ format: { type: "json_schema" } }, "text.format.name"],
    [{ format: { type: "json_schema", name: "" } }, "text.format.name"],
    [{ format: { type: "json_schema", name: 1 } }, "text.format.name"],
    [{ format: { type: "json_schema", name: "n" } }, "text.format.schema"],
    [
      { format: { type: "json_schema", name: "n", schema: "bad" } },
      "text.format.schema",
    ],
    [
      { format: { type: "json_schema", name: "n", schema: {}, strict: "yes" } },
      "text.format.strict",
    ],
    [
      { format: { type: "json_schema", name: "n", schema: {}, description: 1 } },
      "text.format.description",
    ],
  ];
  for (const [text, param] of invalidFormats) {
    it(`rejects invalid text format ${JSON.stringify(text)}`, () => {
      expectBadRequest(makeBody({ text }), { param });
    });
  }
});

// ---------------------------------------------------------------------------
// Full payload shape / whitelist
// ---------------------------------------------------------------------------

describe("full chat payload whitelist", () => {
  it("contains only allowed Chat fields and never private/Responses fields", () => {
    const body: JsonObject = {
      model: "gpt-5.1-codex-mini",
      stream: true,
      input: [
        { type: "message", role: "developer", content: "be nice" },
        { type: "message", role: "user", content: "hello" },
      ],
      tools: [
        { type: "function", name: "exec_command", parameters: { type: "object" } },
        { type: "custom", name: "apply_patch" },
      ],
      tool_choice: "auto",
      parallel_tool_calls: true,
      temperature: 0.2,
      top_p: 0.9,
      max_output_tokens: 2048,
      text: { format: { type: "json_object" } },
      instructions: "system prompt",
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "low", summary: "auto" },
      prompt_cache_key: "thread-123",
      client_metadata: { turn_id: "t1" },
      metadata: { k: "v" },
      truncation: "auto",
      stream_options: { include_usage: true },
      service_tier: "auto",
      user: "u1",
      safety_identifier: "s1",
      max_tokens: 100,
      max_completion_tokens: 100,
      some_future_field: { x: 1 },
    };
    const plan = translateRequest(body);
    const payload = plan.chatPayload;

    const allowed = [
      "messages",
      "tools",
      "tool_choice",
      "parallel_tool_calls",
      "temperature",
      "top_p",
      "response_format",
    ];
    expect(Object.keys(payload).sort()).toEqual([...allowed].sort());

    for (const forbidden of [
      "model",
      "stream",
      "stream_options",
      "max_tokens",
      "max_completion_tokens",
      "max_output_tokens",
      "include",
      "reasoning",
      "store",
      "instructions",
      "previous_response_id",
      "metadata",
    ]) {
      expect(payload).not.toHaveProperty(forbidden);
    }

    expect(plan.model).toBe("gpt-5.1-codex-mini");
    expect(plan.stream).toBe(true);
    expect(plan.maxOutputTokens).toBe(2048);
    expect(messagesOf(plan)).toEqual([
      { role: "system", content: "system prompt\n\nbe nice" },
      { role: "user", content: "hello" },
    ]);
    expect(payload.tool_choice).toBe("auto");
    expect(payload.parallel_tool_calls).toBe(true);
    expect(payload.temperature).toBe(0.2);
    expect(payload.top_p).toBe(0.9);
    expect(payload.response_format).toEqual({ type: "json_object" });
    expect(toolNamesOf(plan)).toEqual(["exec_command", "apply_patch"]);
    expect(plan.tools.size).toBe(2);
  });
});
