/**
 * Integration tests for health, model listing, auth-free requests and request validation.
 */
import { describe, expect, it } from "vitest";
import { startMockUpstream } from "../helpers/mockChatUpstream.js";
import {
  DEFAULT_API_KEY,
  DEFAULT_MODEL,
  Gateway,
  assertErrorEnvelope,
  makeChannel,
  makeRequest,
  startGateway,
} from "../helpers/support.js";

describe("health, /v1/models, auth-free requests and request validation", () => {
  it("healthz needs no auth and does not touch upstream", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.get("/healthz");

    expect(response.status).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(mock.snapshot()).toEqual([]);
  });

  it("models needs no Authorization and ignores client-supplied credentials", async () => {
    const mock = await startMockUpstream();
    mock.upstreamModels = ["upstream-alpha", "upstream-beta"];
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const authorizationHeaders: Array<string | undefined> = [
      undefined,
      "Bearer definitely-wrong",
      "Basic dXNlcjpwYXNz",
      "Bearer",
      "Bearer ",
      `Token ${DEFAULT_API_KEY}`,
      `bearer ${DEFAULT_API_KEY}`,
      `Bearer ${DEFAULT_API_KEY}`,
    ];
    for (const authorization of authorizationHeaders) {
      const headers: Record<string, string> =
        authorization === undefined ? {} : { Authorization: authorization };
      const response = await gw.get("/v1/models", { headers });
      expect(response.status).toBe(200);
      expect(response.json().data.map((model: any) => model.id)).toEqual(mock.upstreamModels);
    }

    const upstreamCalls = mock.snapshot();
    expect(upstreamCalls).toHaveLength(authorizationHeaders.length);
    expect(upstreamCalls.every((call) => call.method === "GET" && call.path === "/v1/models")).toBe(true);
  });

  it("models ignores legacy server.api_keys credentials", async () => {
    const mock = await startMockUpstream();
    mock.upstreamModels = ["legacy-upstream-model"];
    const gw = await startGateway({
      channels: [makeChannel(mock.baseUrl)],
      apiKey: "legacy-gateway-key",
    });

    const response = await gw.get("/v1/models", {
      headers: { Authorization: "Bearer legacy-gateway-key" },
    });

    expect(response.status).toBe(200);
    expect(response.json().data.map((model: any) => model.id)).toEqual(["legacy-upstream-model"]);
  });

  it("models relays and merges upstream /models lists in config order", async () => {
    const mockA = await startMockUpstream();
    const mockB = await startMockUpstream();
    mockA.upstreamModels = ["shared-model", "alpha-model"];
    mockB.upstreamModels = ["shared-model", "beta-model"];
    const gw = await startGateway({
      models: [
        { name: "gpt-5.1-codex-mini", channels: [makeChannel(mockA.baseUrl, { id: "c-a" })] },
        { name: "second-model", channels: [makeChannel(mockB.baseUrl, { id: "c-b", upstream_model: null })] },
      ],
    });

    const response = await gw.get("/v1/models", { headers: Gateway.auth() });

    expect(response.status).toBe(200);
    const payload = response.json();
    expect(payload.object).toBe("list");
    expect(payload.data.map((model: any) => model.id)).toEqual([
      "shared-model",
      "alpha-model",
      "beta-model",
    ]);
    for (const [mock, secret] of [
      [mockA, "sk-upstream-primary"],
      [mockB, "sk-upstream-primary"],
    ] as const) {
      const call = mock.snapshot().find((item) => item.method === "GET" && item.path === "/v1/models");
      expect(call).toBeDefined();
      expect(call!.header("authorization")).toBe(`Bearer ${secret}`);
    }
  });

  it("responses needs no Authorization and ignores client-supplied credentials", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const withoutAuth = await gw.post("/v1/responses", makeRequest("hi"));
    expect(withoutAuth.status).toBe(200);
    expect(withoutAuth.json().object).toBe("response");

    const withBadAuth = await gw.post("/v1/responses", makeRequest("hi"), {
      headers: { Authorization: "Bearer definitely-wrong" },
    });
    expect(withBadAuth.status).toBe(200);
    expect(withBadAuth.json().object).toBe("response");
    expect(mock.snapshot()).toHaveLength(2);
  });

  it("invalid JSON body is 400", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.postRaw("/v1/responses", "{this is not json", {
      headers: { ...Gateway.auth(), "Content-Type": "application/json" },
    });

    const error = assertErrorEnvelope(response, 400);
    expect(["invalid_json", "invalid_request"]).toContain(error.code);
    expect(mock.snapshot()).toEqual([]);
  });

  it("non-object JSON body is 400", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.postRaw("/v1/responses", JSON.stringify(["not", "an", "object"]), {
      headers: { ...Gateway.auth(), "Content-Type": "application/json" },
    });

    const error = assertErrorEnvelope(response, 400);
    expect(["invalid_json", "invalid_request"]).toContain(error.code);
    expect(mock.snapshot()).toEqual([]);
  });

  it("request validation errors happen before upstream", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });
    const auth = Gateway.auth();

    // Missing model.
    let response = await gw.post("/v1/responses", { input: "hi" }, { headers: auth });
    assertErrorEnvelope(response, 400, { param: "model" });

    // Empty input array.
    response = await gw.post("/v1/responses", { model: DEFAULT_MODEL, input: [] }, { headers: auth });
    assertErrorEnvelope(response, 400);

    // Unsupported input item type.
    response = await gw.post(
      "/v1/responses",
      { model: DEFAULT_MODEL, input: [{ type: "item_reference", id: "x" }] },
      { headers: auth },
    );
    const error = assertErrorEnvelope(response, 400);
    expect(error.param).toBe("input");

    // previous_response_id is explicitly rejected when set (stateless).
    response = await gw.post(
      "/v1/responses",
      { ...makeRequest("hi"), previous_response_id: "resp_123" },
      { headers: auth },
    );
    assertErrorEnvelope(response, 400);

    expect(mock.snapshot()).toEqual([]);
  });

  it("unknown model is 404 without upstream call", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.post(
      "/v1/responses",
      makeRequest("hi", { model: "model-that-does-not-exist" }),
      { headers: Gateway.auth() },
    );

    const error = assertErrorEnvelope(response, 404, {
      code: "model_not_found",
      errorType: "invalid_request_error",
      param: "model",
    });
    expect(error.message).toContain("model-that-does-not-exist");
    expect(mock.snapshot()).toEqual([]);
  });

  it("unknown route is 404", async () => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.get("/v1/responses/whatever", { headers: Gateway.auth() });

    expect(response.status).toBe(404);
    expect(mock.snapshot()).toEqual([]);
  });

  it.each([
    ["string", "yes"],
    ["number", 1],
    ["null", null],
  ])("stream field must be bool (%s)", async (_label, badStream) => {
    const mock = await startMockUpstream();
    const gw = await startGateway({ channels: [makeChannel(mock.baseUrl)] });

    const response = await gw.post(
      "/v1/responses",
      { ...makeRequest("hi"), stream: badStream },
      { headers: Gateway.auth() },
    );

    assertErrorEnvelope(response, 400);
    expect(mock.snapshot()).toEqual([]);
  });
});
