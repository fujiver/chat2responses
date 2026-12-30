/**
 * Integration tests for responses-format upstream channels (raw pass-through)
 * and mixed-format channel failover through the real Fastify gateway + real
 * UpstreamClient + local mock upstreams.
 */
import { describe, expect, it } from "vitest";
import { Reply, startMockUpstream, textScenario } from "../helpers/mockChatUpstream.js";
import {
  DEFAULT_MODEL,
  assertErrorEnvelope,
  makeChannel,
  makeRequest,
  startGateway,
} from "../helpers/support.js";

const UPSTREAM_MODEL = "upstream-resp-model";

function rawResponsesSse(): Buffer {
  return Buffer.from(
    [
      'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_up","object":"response","status":"in_progress","output":[]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_up","output_index":0,"content_index":0,"delta":"RAW"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","sequence_number":2,"response":{"id":"resp_up","object":"response","status":"completed","output":[]}}\n\n',
    ].join(""),
    "utf8",
  );
}

function rawRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: DEFAULT_MODEL,
    stream: true,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    instructions: "keep me",
    store: true,
    custom_field: { nested: [1, 2, 3] },
    ...overrides,
  };
}

describe("responses-format upstream pass-through", () => {
  it("relays raw Responses SSE, replaces model and uses the channel's upstream credentials", async () => {
    const mock = await startMockUpstream();
    const rawSse = rawResponsesSse();
    mock.responsesScenario = () =>
      new Reply({ chunks: [rawSse.subarray(0, 31), rawSse.subarray(31)], includeDone: false });
    const gw = await startGateway({
      channels: [
        makeChannel(mock.baseUrl, {
          id: "resp-primary",
          api_format: "responses",
          upstream_model: UPSTREAM_MODEL,
          api_key: "sk-resp-upstream",
          priority: 0,
        }),
      ],
    });
    const requestBody = rawRequest();

    const response = await gw.fetch("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer downstream-ignored",
      },
      body: JSON.stringify(requestBody),
    });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("text/event-stream");
    expect(Buffer.from(text, "utf8").equals(rawSse)).toBe(true);

    const recorded = mock.snapshot().filter((item) => item.path.endsWith("/responses"));
    expect(recorded).toHaveLength(1);
    const call = recorded[0]!;
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/v1/responses");
    expect(call.header("authorization")).toBe("Bearer sk-resp-upstream");
    expect(call.header("accept")).toBe("text/event-stream");
    expect(call.header("content-type")).toBe("application/json");
    expect(call.jsonBody).toEqual({ ...requestBody, model: UPSTREAM_MODEL });
  });

  it("relays a non-streaming upstream Responses JSON response without re-encoding", async () => {
    const mock = await startMockUpstream();
    const upstreamResponse = {
      id: "resp_up_json",
      object: "response",
      status: "completed",
      model: UPSTREAM_MODEL,
      output: [
        {
          id: "msg_up_json",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "RAW_JSON", annotations: [] }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      custom_pass_through: "preserved",
    };
    mock.responsesScenario = () =>
      new Reply({
        status: 200,
        body: JSON.stringify(upstreamResponse),
        contentType: "application/json; charset=utf-8",
      });
    const gw = await startGateway({
      channels: [
        makeChannel(mock.baseUrl, {
          id: "resp-primary",
          api_format: "responses",
          upstream_model: UPSTREAM_MODEL,
          api_key: "sk-resp-upstream",
        }),
      ],
    });
    const requestBody = rawRequest({ stream: false, previous_response_id: "resp_prev_kept" });

    const response = await gw.post("/v1/responses", requestBody, {});

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("application/json");
    expect(response.json()).toEqual(upstreamResponse);
    const call = mock.snapshot().find((item) => item.path.endsWith("/responses"))!;
    expect(call.header("accept")).toBe("application/json");
    expect(call.jsonBody).toEqual({
      ...requestBody,
      model: UPSTREAM_MODEL,
      stream: false,
      previous_response_id: "resp_prev_kept",
    });
  });

  it("fails over from a responses primary to a chat backup and translates lazily", async () => {
    const mockChat = await startMockUpstream(textScenario("FROM_CHAT_BACKUP"));
    const mockResp = await startMockUpstream();
    mockResp.responsesScenario = () =>
      new Reply({
        status: 503,
        body: JSON.stringify({ error: { message: "responses upstream busy" } }),
        contentType: "application/json",
      });
    const gw = await startGateway({
      channels: [
        makeChannel(mockResp.baseUrl, {
          id: "resp-primary",
          api_format: "responses",
          upstream_model: UPSTREAM_MODEL,
          api_key: "sk-resp-upstream",
          priority: 0,
        }),
        makeChannel(mockChat.baseUrl, {
          id: "chat-backup",
          api_key: "sk-chat-upstream",
          priority: 1,
        }),
      ],
    });

    const response = await gw.post("/v1/responses", makeRequest("hi"), {});

    expect(response.status, response.text).toBe(200);
    expect(response.json().object).toBe("response");
    expect(response.json().output[0].content[0].text).toBe("FROM_CHAT_BACKUP");
    expect(mockResp.snapshot().some((item) => item.path === "/v1/responses")).toBe(true);
    expect(mockChat.snapshot().some((item) => item.path === "/v1/chat/completions")).toBe(true);
  });

  it("serves Chat-incompatible raw input via a responses backup channel with the upstream model mapped", async () => {
    const mockChat = await startMockUpstream(textScenario("SHOULD_NOT_BE_USED"));
    const mockResp = await startMockUpstream();
    const rawSse = rawResponsesSse();
    mockResp.responsesScenario = () =>
      new Reply({ chunks: [rawSse], includeDone: false });
    const gw = await startGateway({
      channels: [
        makeChannel(mockChat.baseUrl, {
          id: "chat-primary",
          api_key: "sk-chat-upstream",
          priority: 0,
        }),
        makeChannel(mockResp.baseUrl, {
          id: "resp-backup",
          api_format: "responses",
          upstream_model: UPSTREAM_MODEL,
          api_key: "sk-resp-upstream",
          priority: 1,
        }),
      ],
    });
    // Chat translation rejects previous_response_id; the raw Responses backup
    // must still receive it unchanged (except for the model mapping).
    const requestBody = rawRequest({ previous_response_id: "resp_prev_kept" });

    const response = await gw.fetch("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody),
    });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(Buffer.from(text, "utf8").equals(rawSse)).toBe(true);
    expect(mockChat.snapshot()).toEqual([]);
    const calls = mockResp.snapshot().filter((item) => item.path.endsWith("/responses"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.jsonBody).toEqual({ ...requestBody, model: UPSTREAM_MODEL });
  });

  it("maps all failing responses channels to a gateway error envelope without leaking upstream bodies", async () => {
    const mock = await startMockUpstream();
    mock.responsesScenario = () =>
      new Reply({
        status: 429,
        body: JSON.stringify({ error: { message: "secret-upstream-body-marker" } }),
        contentType: "application/json",
      });
    const gw = await startGateway({
      channels: [
        makeChannel(mock.baseUrl, {
          id: "resp-primary",
          api_format: "responses",
          api_key: "sk-resp-upstream",
        }),
      ],
    });

    const response = await gw.post("/v1/responses", makeRequest("hi", { stream: false }), {});

    const error = assertErrorEnvelope(response, 429, {
      code: "rate_limit_exceeded",
      errorType: "server_error",
    });
    expect(response.text).not.toContain("secret-upstream-body-marker");
    expect(error.message).not.toContain("sk-resp-upstream");
  });
});
