/**
 * Integration tests for multi-turn tool loops (function, namespace, custom)
 * end to end through the real gateway.
 */
import { describe, expect, it } from "vitest";
import {
  sse,
  startMockUpstream,
  textChunks,
  toolCallChunks,
  usageChunk,
} from "../helpers/mockChatUpstream.js";
import {
  CUSTOM_TOOL,
  DEFAULT_API_KEY,
  FUNCTION_TOOL,
  NAMESPACE_TOOL,
  Gateway,
  assertNoCodexFields,
  makeChannel,
  makeRequest,
  startGateway,
  userMessage,
} from "../helpers/support.js";
import { SSEEvent, assertSseInvariants, parseSse } from "../helpers/sse.js";

const AUTH = { Authorization: `Bearer ${DEFAULT_API_KEY}` };
const USAGE = {
  prompt_tokens: 20,
  completion_tokens: 7,
  total_tokens: 27,
  prompt_tokens_details: { cached_tokens: 5 },
  completion_tokens_details: { reasoning_tokens: 2 },
};

async function postStream(
  gateway: Gateway,
  body: unknown,
): Promise<{ events: SSEEvent[]; terminal: SSEEvent }> {
  const response = await gateway.post("/v1/responses", body, { headers: AUTH });
  expect(response.status, response.text).toBe(200);
  const events = parseSse(response.text);
  const terminal = assertSseInvariants(events);
  return { events, terminal };
}

function completedOutput(terminal: SSEEvent): any[] {
  return terminal.data.response.output;
}

describe("tool loops end to end", () => {
  it("function tool call round trip", async () => {
    const callId = "call_exec_1";
    const args = '{"cmd":"echo hi"}';
    const checks = { secondTurn: false };

    const scenario = (request: any) => {
      const body = request.jsonBody;
      assertNoCodexFields(body);
      const messages = body.messages;
      const toolMessages = messages.filter((message: any) => message.role === "tool");
      expect(toolMessages.length).toBeLessThanOrEqual(1);
      if (toolMessages.length === 0) {
        expect(body.tools[0].function.name).toBe("exec_command");
        const chunks = toolCallChunks([
          {
            id: callId,
            name: "exec_command",
            arguments: ['{"cmd":', '"echo hi"}'],
          },
        ]);
        chunks.push(usageChunk(USAGE));
        return sse(chunks);
      }

      // --- second turn: Codex-style function_call + function_call_output were translated ---
      expect(messages[0]).toEqual({ role: "system", content: "You are a coding agent." });
      const assistant = messages.filter((message: any) => message.role === "assistant");
      expect(assistant).toHaveLength(1);
      expect([null, undefined, ""]).toContain(assistant[0].content);
      expect(assistant[0].tool_calls).toEqual([
        {
          id: callId,
          type: "function",
          function: { name: "exec_command", arguments: args },
        },
      ]);
      expect(toolMessages).toHaveLength(1);
      const toolMessage = toolMessages[0];
      expect(toolMessage.tool_call_id).toBe(callId);
      expect(toolMessage.content).toBe("hi\n");
      expect(messages.indexOf(assistant[0])).toBeLessThan(messages.indexOf(toolMessage));
      const userMessages = messages.filter((message: any) => message.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(messages.indexOf(userMessages[0])).toBeLessThan(messages.indexOf(assistant[0]));
      checks.secondTurn = true;
      return sse([...textChunks(["TOOL_OK"]), usageChunk(USAGE)]);
    };

    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    // Turn 1: model asks for a function tool call.
    const turn1Body = makeRequest("run echo hi in the shell", {
      stream: true,
      tools: [FUNCTION_TOOL],
      instructions: "You are a coding agent.",
    });
    const first = await postStream(gw, turn1Body);
    const output1 = completedOutput(first.terminal);
    expect(output1).toHaveLength(1);
    const functionCall = output1[0];
    expect(functionCall.type).toBe("function_call");
    expect(functionCall.call_id).toBe(callId);
    expect(functionCall.name).toBe("exec_command");
    expect(functionCall.arguments).toBe(args);

    // Turn 2: client sends the complete history including the tool result.
    const turn2Body = makeRequest("x", {
      stream: true,
      tools: [FUNCTION_TOOL],
      instructions: "You are a coding agent.",
      input: [
        userMessage("run echo hi in the shell"),
        {
          type: "function_call",
          id: functionCall.id,
          call_id: callId,
          name: functionCall.name,
          arguments: functionCall.arguments,
          status: "completed",
        },
        { type: "function_call_output", id: "fco_1", call_id: callId, output: "hi\n" },
      ],
    });
    const second = await postStream(gw, turn2Body);
    expect(second.terminal.type).toBe("response.completed");
    const output2 = completedOutput(second.terminal);
    expect(output2).toHaveLength(1);
    expect(output2[0].type).toBe("message");
    expect(output2[0].content[0].text).toBe("TOOL_OK");
    expect(second.events.map((event) => event.type)).toContain("response.output_text.delta");

    expect(checks.secondTurn).toBe(true);
    expect(mock.errors, mock.errors.join("; ")).toEqual([]);
    expect(mock.snapshot()).toHaveLength(2);
  });

  it("namespace tool call round trip", async () => {
    const callId = "call_goal_1";
    const flattenedName = "goals__get_goal";
    const checks = { secondTurn: false };

    const scenario = (request: any) => {
      const body = request.jsonBody;
      assertNoCodexFields(body);
      const toolNames = body.tools.map((tool: any) => tool.function.name);
      expect(toolNames).toEqual([flattenedName]);
      const messages = body.messages;
      const toolMessages = messages.filter((message: any) => message.role === "tool");
      if (toolMessages.length === 0) {
        const chunks = toolCallChunks([
          {
            id: callId,
            name: flattenedName,
            arguments: ['{"goal":', '"ship it"}'],
          },
        ]);
        return sse(chunks);
      }

      expect(toolMessages).toHaveLength(1);
      const assistant = messages.filter((message: any) => message.role === "assistant");
      expect(assistant).toHaveLength(1);
      expect(assistant[0].tool_calls).toEqual([
        {
          id: callId,
          type: "function",
          function: { name: flattenedName, arguments: '{"goal":"ship it"}' },
        },
      ]);
      expect(toolMessages[0].tool_call_id).toBe(callId);
      expect(toolMessages[0].content).toBe('{"goal":"ship it"}');
      expect(messages.indexOf(assistant[0])).toBeLessThan(messages.indexOf(toolMessages[0]));
      checks.secondTurn = true;
      return sse(textChunks(["GOAL_OK"]));
    };

    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const turn1 = makeRequest("get my goal", { stream: true, tools: [NAMESPACE_TOOL] });
    const first = await postStream(gw, turn1);
    const functionCall = completedOutput(first.terminal)[0];
    expect(functionCall.type).toBe("function_call");
    expect(functionCall.namespace).toBe("goals");
    expect(functionCall.name).toBe("get_goal");
    expect(functionCall.call_id).toBe(callId);
    expect(functionCall.arguments).toBe('{"goal":"ship it"}');

    const turn2 = makeRequest("x", {
      stream: true,
      tools: [NAMESPACE_TOOL],
      input: [
        userMessage("get my goal"),
        {
          type: "function_call",
          id: functionCall.id,
          call_id: callId,
          namespace: "goals",
          name: "get_goal",
          arguments: functionCall.arguments,
          status: "completed",
        },
        {
          type: "function_call_output",
          id: "fco_goal",
          call_id: callId,
          output: '{"goal":"ship it"}',
        },
      ],
    });
    const second = await postStream(gw, turn2);
    const output2 = completedOutput(second.terminal);
    expect(output2[0].type).toBe("message");
    expect(output2[0].content[0].text).toBe("GOAL_OK");
    expect(checks.secondTurn).toBe(true);
    expect(mock.errors, mock.errors.join("; ")).toEqual([]);
    expect(mock.snapshot()).toHaveLength(2);
  });

  it("custom tool call round trip", async () => {
    const callId = "call_patch_1";
    const rawPatch = "*** Begin Patch\n*** Add File: 中文.txt\n+hello\n*** End Patch";
    const checks = { secondTurn: false };

    const scenario = (request: any) => {
      const body = request.jsonBody;
      assertNoCodexFields(body);
      const messages = body.messages;
      const toolMessages = messages.filter((message: any) => message.role === "tool");
      if (toolMessages.length === 0) {
        const args = JSON.stringify({ input: rawPatch });
        const chunks = toolCallChunks([{ id: callId, name: "apply_patch", arguments: args }]);
        return sse(chunks);
      }

      const assistant = messages.filter((message: any) => message.role === "assistant");
      expect(assistant).toHaveLength(1);
      const toolCalls = assistant[0].tool_calls;
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].id).toBe(callId);
      expect(toolCalls[0].type).toBe("function");
      expect(toolCalls[0].function.name).toBe("apply_patch");
      const args = toolCalls[0].function.arguments;
      expect(JSON.parse(args)).toEqual({ input: rawPatch });
      expect(args.includes("\\u")).toBe(false);
      expect(toolMessages[0].tool_call_id).toBe(callId);
      expect(toolMessages[0].content).toBe("patched");
      checks.secondTurn = true;
      return sse(textChunks(["PATCH_OK"]));
    };

    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const turn1 = makeRequest("apply this patch", { stream: true, tools: [CUSTOM_TOOL] });
    const first = await postStream(gw, turn1);
    const customCall = completedOutput(first.terminal)[0];
    expect(customCall.type).toBe("custom_tool_call");
    expect(customCall.call_id).toBe(callId);
    expect(customCall.name).toBe("apply_patch");
    expect(customCall.input).toBe(rawPatch);
    expect(customCall).not.toHaveProperty("arguments");

    const turn2 = makeRequest("x", {
      stream: true,
      tools: [CUSTOM_TOOL],
      input: [
        userMessage("apply this patch"),
        {
          type: "custom_tool_call",
          id: customCall.id,
          call_id: callId,
          name: "apply_patch",
          input: rawPatch,
          status: "completed",
        },
        { type: "custom_tool_call_output", id: "ctco_1", call_id: callId, output: "patched" },
      ],
    });
    const second = await postStream(gw, turn2);
    const output2 = completedOutput(second.terminal);
    expect(output2[0].type).toBe("message");
    expect(output2[0].content[0].text).toBe("PATCH_OK");
    expect(checks.secondTurn).toBe(true);
    expect(mock.errors, mock.errors.join("; ")).toEqual([]);
    expect(mock.snapshot()).toHaveLength(2);
  });

  it("builds a valid Chat sequence for tool-only input with parallel calls and JSON output", async () => {
    const seen: { roles?: string[] } = {};

    const scenario = (request: any) => {
      const body = request.jsonBody;
      assertNoCodexFields(body);
      const messages = body.messages;
      const roles = messages.map((message: any) => message.role);
      seen.roles = roles;
      expect(roles).toEqual(["system", "assistant", "tool", "tool"]);
      expect(messages[0]).toEqual({ role: "system", content: "system rule" });
      const assistant = messages[1];
      expect([null, undefined, ""]).toContain(assistant.content);
      expect(assistant.tool_calls).toEqual([
        { id: "call_a", type: "function", function: { name: "exec_command", arguments: '{"cmd":"a"}' } },
        { id: "call_b", type: "function", function: { name: "exec_command", arguments: '{"cmd":"b"}' } },
      ]);
      expect(messages[2].role).toBe("tool");
      expect(messages[2].tool_call_id).toBe("call_a");
      expect(JSON.parse(messages[2].content)).toEqual({ exit_code: 0, stdout: "hi" });
      expect(messages[3].role).toBe("tool");
      expect(messages[3].tool_call_id).toBe("call_b");
      expect(messages[3].content).toBe("plain text output");
      return sse(textChunks(["PARALLEL_OK"]));
    };

    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const body = makeRequest("x", {
      stream: false,
      tools: [FUNCTION_TOOL],
      instructions: "system rule",
      input: [
        {
          type: "function_call",
          id: "fc_a",
          call_id: "call_a",
          name: "exec_command",
          arguments: '{"cmd":"a"}',
          status: "completed",
        },
        {
          type: "function_call",
          id: "fc_b",
          call_id: "call_b",
          name: "exec_command",
          arguments: '{"cmd":"b"}',
          status: "completed",
        },
        {
          type: "function_call_output",
          id: "fco_a",
          call_id: "call_a",
          output: { exit_code: 0, stdout: "hi" },
        },
        {
          type: "function_call_output",
          id: "fco_b",
          call_id: "call_b",
          output: "plain text output",
        },
      ],
    });
    const response = await gw.post("/v1/responses", body, { headers: AUTH });
    expect(response.status, response.text).toBe(200);
    expect(response.json().output[0].content[0].text).toBe("PARALLEL_OK");
    expect(seen.roles).toEqual(["system", "assistant", "tool", "tool"]);
    expect(mock.errors, mock.errors.join("; ")).toEqual([]);
  });
});
