/**
 * Integration tests for the non-streaming /v1/responses path
 * (real gateway -> mock Chat upstream over real TCP).
 */
import { describe, expect, it } from "vitest";
import {
  deltaChunk,
  sse,
  startMockUpstream,
  textChunks,
  usageChunk,
} from "../helpers/mockChatUpstream.js";
import {
  DEFAULT_API_KEY,
  DEFAULT_MODEL,
  DEFAULT_UPSTREAM_MODEL,
  Gateway,
  makeChannel,
  makeRequest,
  startGateway,
  userMessage,
} from "../helpers/support.js";

const USAGE = {
  prompt_tokens: 12,
  completion_tokens: 5,
  total_tokens: 17,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 3 },
};

const ZERO_USAGE = {
  input_tokens: 0,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 0,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 0,
};

describe("non-streaming /v1/responses", () => {
  it("maps text response/usage and builds the upstream Chat request", async () => {
    const scenario = () => {
      const chunks = textChunks(["Hello", " world"]);
      chunks.push(usageChunk(USAGE));
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({
      channels: [
        makeChannel(mock.baseUrl, {
          extra_headers: { "X-Test-Header": "abc" },
          extra_body: { provider_flag: true, top_k: 7 },
        }),
      ],
    });

    const requestBody = makeRequest("hi", {
      stream: false,
      instructions: "You are a test assistant.",
      input: [
        { role: "developer", content: [{ type: "input_text", text: "Dev rule" }] },
        userMessage("Hi there"),
      ],
      max_output_tokens: 321,
      temperature: 0.2,
      top_p: 0.9,
      // Codex-style fields that must be ignored and never forwarded upstream.
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: { effort: "low", summary: "auto" },
      prompt_cache_key: "thread-1",
      client_metadata: { turn: "1" },
      metadata: { trace: "x" },
      truncation: "auto",
      text: { verbosity: "low" },
      service_tier: "default",
    });

    const response = await gw.post("/v1/responses", requestBody, { headers: Gateway.auth() });

    expect(response.status, response.text).toBe(200);
    expect(response.headers.get("content-type") ?? "").toMatch(/^application\/json/);
    const body = response.json();

    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.model).toBe(DEFAULT_MODEL);
    expect(body.id.startsWith("resp_")).toBe(true);
    expect(body.store).toBe(false);
    expect(body.error).toBeNull();
    expect(body.incomplete_details).toBeNull();
    expect(body.previous_response_id).toBeNull();
    expect(Number.isInteger(body.created_at)).toBe(true);
    for (const key of [
      "id",
      "object",
      "created_at",
      "status",
      "error",
      "incomplete_details",
      "model",
      "output",
      "parallel_tool_calls",
      "previous_response_id",
      "store",
      "usage",
    ]) {
      expect(body, `missing response field ${key}`).toHaveProperty(key);
    }

    expect(body.output).toHaveLength(1);
    const item = body.output[0];
    expect(item.type).toBe("message");
    expect(item.role).toBe("assistant");
    expect(item.status).toBe("completed");
    expect(item.id.startsWith("msg_")).toBe(true);
    expect(item.content).toEqual([{ type: "output_text", text: "Hello world", annotations: [] }]);

    expect(body.usage).toEqual({
      input_tokens: 12,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 17,
    });

    // --- upstream request captured by the mock ---
    expect(mock.errors).toEqual([]);
    const requests = mock.snapshot();
    expect(requests).toHaveLength(1);
    const recorded = requests[0]!;
    expect(recorded.method).toBe("POST");
    expect(recorded.path.endsWith("/chat/completions")).toBe(true);
    expect(recorded.path).toBe("/v1/chat/completions");
    expect(recorded.header("authorization")).toBe("Bearer sk-upstream-primary");
    expect(recorded.header("accept")).toBe("text/event-stream");
    expect(recorded.header("content-type") ?? "").toMatch(/^application\/json/);
    expect(recorded.header("x-test-header")).toBe("abc");

    const upstream = recorded.jsonBody;
    expect(upstream.model).toBe(DEFAULT_UPSTREAM_MODEL);
    expect(upstream.stream).toBe(true);
    expect(upstream.stream_options).toEqual({ include_usage: true });
    expect(upstream.max_tokens).toBe(321);
    expect(upstream.temperature).toBe(0.2);
    expect(upstream.top_p).toBe(0.9);
    expect(upstream.provider_flag).toBe(true);
    expect(upstream.top_k).toBe(7);
    expect(upstream.messages).toEqual([
      { role: "system", content: "You are a test assistant.\n\nDev rule" },
      { role: "user", content: "Hi there" },
    ]);
    for (const forbidden of [
      "input",
      "store",
      "include",
      "reasoning",
      "prompt_cache_key",
      "client_metadata",
      "metadata",
      "truncation",
      "text",
      "max_output_tokens",
      "instructions",
      "service_tier",
    ]) {
      expect(upstream, `Codex/Responses-only field ${forbidden} leaked to Chat upstream`).not.toHaveProperty(
        forbidden,
      );
    }
    expect(upstream).not.toHaveProperty("tools");
    expect(upstream).not.toHaveProperty("tool_choice");
  });

  it("reports zero usage without usage chunk and honors channel overrides", async () => {
    const mock = await startMockUpstream(() => sse(textChunks(["Hi"])));
    const gw = await startGateway({
      channels: [
        makeChannel(mock.baseUrl, {
          api_key: "sk-secret-upstream",
          auth_header: "X-API-Key",
          auth_prefix: "",
          max_tokens_field: "max_completion_tokens",
          include_usage: false,
          reasoning_field: null,
        }),
      ],
    });

    const response = await gw.post(
      "/v1/responses",
      makeRequest("Hi", { max_output_tokens: 77 }),
      { headers: Gateway.auth() },
    );

    expect(response.status, response.text).toBe(200);
    expect(response.json().usage).toEqual(ZERO_USAGE);
    expect(response.json().output[0].content[0].text).toBe("Hi");

    expect(mock.errors).toEqual([]);
    const recorded = mock.snapshot()[0]!;
    expect(recorded.header("x-api-key")).toBe("sk-secret-upstream");
    expect(recorded.header("authorization")).toBeUndefined();
    const upstream = recorded.jsonBody;
    expect(upstream.max_completion_tokens).toBe(77);
    expect(upstream).not.toHaveProperty("max_tokens");
    expect(upstream).not.toHaveProperty("stream_options");
  });

  it("upstream model defaults to downstream model and empty api key omits auth", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({
      channels: [makeChannel(mock.baseUrl, { api_key: "", upstream_model: null })],
    });

    const response = await gw.post("/v1/responses", makeRequest("Hi"), {
      headers: { Authorization: `Bearer ${DEFAULT_API_KEY}` },
    });

    expect(response.status, response.text).toBe(200);
    const recorded = mock.snapshot()[0]!;
    expect(recorded.jsonBody.model).toBe(DEFAULT_MODEL);
    expect(recorded.header("authorization")).toBeUndefined();
  });

  it("forwards text.format json_schema as response_format", async () => {
    const mock = await startMockUpstream(() => sse(textChunks(['{"answer": 42}'])));
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });
    const schema = {
      type: "object",
      properties: { answer: { type: "integer" } },
      required: ["answer"],
    };

    const response = await gw.post(
      "/v1/responses",
      makeRequest("answer", {
        text: {
          format: { type: "json_schema", name: "answer_schema", schema, strict: true },
        },
      }),
      { headers: { Authorization: `Bearer ${DEFAULT_API_KEY}` } },
    );

    expect(response.status, response.text).toBe(200);
    expect(response.json().output[0].content[0].text).toBe('{"answer": 42}');
    const upstream = mock.snapshot()[0]!.jsonBody;
    expect(upstream.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "answer_schema", schema, strict: true },
    });
  });

  it("exposes reasoning deltas as reasoning summary items", async () => {
    const scenario = () => {
      const chunks = [
        deltaChunk({ role: "assistant" }),
        deltaChunk({ reasoning_content: "Think " }),
        deltaChunk({ reasoning_content: "hard" }),
        deltaChunk({ content: "Answer" }),
        deltaChunk({}, { finishReason: "stop" }),
        usageChunk(USAGE),
      ];
      return sse(chunks);
    };
    const mock = await startMockUpstream(scenario);
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.post("/v1/responses", makeRequest("Hi"), {
      headers: { Authorization: `Bearer ${DEFAULT_API_KEY}` },
    });

    expect(response.status, response.text).toBe(200);
    const body = response.json();
    expect(body.output).toHaveLength(2);
    const [reasoningItem, messageItem] = body.output;
    expect(reasoningItem.type).toBe("reasoning");
    expect(reasoningItem.id.startsWith("rs_")).toBe(true);
    expect(reasoningItem.summary).toEqual([{ type: "summary_text", text: "Think hard" }]);
    expect(reasoningItem).not.toHaveProperty("encrypted_content");
    expect(messageItem.type).toBe("message");
    expect(messageItem.content[0].text).toBe("Answer");
    expect(body.usage.output_tokens_details.reasoning_tokens).toBe(3);
  });
});
