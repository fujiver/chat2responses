/**
 * Integration tests for channel priority, weighted round-robin and pre-first-chunk failover.
 */
import { describe, expect, it } from "vitest";
import {
  Reply,
  deltaChunk,
  errorReply,
  sse,
  startMockUpstream,
  textChunks,
  usageChunk,
  type Scenario,
} from "../helpers/mockChatUpstream.js";
import {
  DEFAULT_API_KEY,
  Gateway,
  GatewayResponse,
  assertErrorEnvelope,
  makeChannel,
  makeRequest,
  startGateway,
} from "../helpers/support.js";
import { assertSseInvariants, parseSse } from "../helpers/sse.js";

const AUTH = { Authorization: `Bearer ${DEFAULT_API_KEY}` };
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

function scenarioText(text: string): Scenario {
  return () => sse([...textChunks([text]), usageChunk(USAGE)]);
}

function responseText(response: GatewayResponse): string {
  const body = response.json();
  expect(body.output[0].type).toBe("message");
  return body.output[0].content[0].text;
}

async function post(
  gateway: Gateway,
  options: { stream?: boolean; model?: string } = {},
): Promise<GatewayResponse> {
  const { stream = false, model } = options;
  const body = makeRequest("hi", { stream, ...(model !== undefined ? { model } : {}) });
  return gateway.post("/v1/responses", body, { headers: AUTH });
}

describe("priority, weighted round-robin and failover", () => {
  it.each([false, true])("fails over on upstream 500 (stream=%s)", async (stream) => {
    const primary = await startMockUpstream(() => errorReply(500, "primary exploded"));
    const backup = await startMockUpstream(scenarioText("BACKUP"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0, api_key: "sk-primary-secret" }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1, api_key: "sk-backup-secret" }),
      ],
    });

    const response = await post(gw, { stream });

    expect(response.status, response.text).toBe(200);
    if (stream) {
      const events = parseSse(response.text);
      const terminal = assertSseInvariants(events);
      expect(terminal.type).toBe("response.completed");
      expect(terminal.data.response.output[0].content[0].text).toBe("BACKUP");
    } else {
      expect(responseText(response)).toBe("BACKUP");
    }
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
    expect(primary.snapshot()[0]!.header("authorization")).toBe("Bearer sk-primary-secret");
    expect(backup.snapshot()[0]!.header("authorization")).toBe("Bearer sk-backup-secret");
    expect(response.text).not.toContain("sk-primary-secret");
    expect(response.text).not.toContain("sk-backup-secret");
  });

  it("fails over on upstream 429", async () => {
    const primary = await startMockUpstream(() =>
      errorReply(429, "rate limited", { errorType: "rate_limit_error" }),
    );
    const backup = await startMockUpstream(scenarioText("BACKUP_AFTER_429"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0 }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const response = await post(gw);

    expect(response.status, response.text).toBe(200);
    expect(responseText(response)).toBe("BACKUP_AFTER_429");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
  });

  it("fails over when the primary aborts before the first visible chunk", async () => {
    // HTTP 200 with only a role chunk, then the connection drops: still eligible for failover.
    const primary = await startMockUpstream(
      () => new Reply({ chunks: [deltaChunk({ role: "assistant" })], abortAfter: 1 }),
    );
    const backup = await startMockUpstream(scenarioText("BACKUP_AFTER_EARLY_ABORT"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0 }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const response = await post(gw);

    expect(response.status, response.text).toBe(200);
    expect(responseText(response)).toBe("BACKUP_AFTER_EARLY_ABORT");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
  });

  it("fails over when the primary emits an error object before a visible chunk", async () => {
    const primary = await startMockUpstream(() =>
      sse([
        deltaChunk({ role: "assistant" }),
        { error: { message: "early upstream boom", type: "server_error" } },
      ]),
    );
    const backup = await startMockUpstream(scenarioText("BACKUP_AFTER_INLINE_ERROR"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0 }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const response = await post(gw);

    expect(response.status, response.text).toBe(200);
    expect(responseText(response)).toBe("BACKUP_AFTER_INLINE_ERROR");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
  });

  it("fails over when the primary misses the first-byte timeout", async () => {
    const primary = await startMockUpstream(
      () => sse(textChunks(["TOO_LATE"]), { delayBefore: 1.2 }),
    );
    const backup = await startMockUpstream(scenarioText("BACKUP_AFTER_TIMEOUT"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, {
          id: "primary",
          priority: 0,
          first_byte_timeout_sec: 0.25,
          connect_timeout_sec: 1,
          idle_timeout_sec: 2,
        }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const started = Date.now();
    const response = await post(gw);
    const elapsed = Date.now() - started;

    expect(response.status, response.text).toBe(200);
    expect(responseText(response)).toBe("BACKUP_AFTER_TIMEOUT");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
    expect(elapsed, `gateway waited for the slow primary instead of timing out: ${elapsed}ms`).toBeLessThan(1000);
  });

  it.each([false, true])("does not retry a non-transferable upstream 400 (stream=%s)", async (stream) => {
    const primary = await startMockUpstream(() =>
      errorReply(400, "bad request from upstream", {
        errorType: "invalid_request_error",
        code: "bad_request",
      }),
    );
    const backup = await startMockUpstream(scenarioText("SHOULD_NOT_BE_USED"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0, api_key: "sk-primary-secret" }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const response = await post(gw, { stream });

    const error = assertErrorEnvelope(response, 400, { code: "upstream_bad_request" });
    expect(error.message).not.toContain("sk-primary-secret");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot(), "a non-retryable 400 must not trigger failover").toEqual([]);
  });

  it.each([
    [401, 502, "upstream_auth_error"],
    [403, 502, "upstream_auth_error"],
    [404, 404, "upstream_model_not_found"],
    [422, 400, "upstream_rejected"],
  ] as const)(
    "maps non-transferable upstream %i to status %i / %s",
    async (upstreamStatus, expectedStatus, expectedCode) => {
      const primary = await startMockUpstream(() =>
        errorReply(upstreamStatus, `upstream ${upstreamStatus}`),
      );
      const backup = await startMockUpstream(scenarioText("SHOULD_NOT_BE_USED"));
      const gw = await startGateway({
        channels: [
          makeChannel(primary.baseUrl, { id: "primary", priority: 0 }),
          makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
        ],
      });

      const response = await post(gw);

      assertErrorEnvelope(response, expectedStatus, { code: expectedCode });
      expect(primary.snapshot()).toHaveLength(1);
      expect(backup.snapshot()).toEqual([]);
    },
  );

  it("maps all channels failing with 5xx to 502 upstream_unavailable", async () => {
    const primary = await startMockUpstream(() => errorReply(500, "boom primary"));
    const backup = await startMockUpstream(() => errorReply(503, "boom backup"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0, api_key: "sk-primary-secret" }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1, api_key: "sk-backup-secret" }),
      ],
    });

    const response = await post(gw);

    const error = assertErrorEnvelope(response, 502, {
      code: "upstream_unavailable",
      errorType: "server_error",
    });
    expect(error.message).not.toContain("sk-primary-secret");
    expect(error.message).not.toContain("sk-backup-secret");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
  });

  it("maps all channels failing with 429 to 429 rate_limit_exceeded", async () => {
    const primary = await startMockUpstream(() => errorReply(429, "rate limited primary"));
    const backup = await startMockUpstream(() => errorReply(429, "rate limited backup"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0 }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const response = await post(gw);

    assertErrorEnvelope(response, 429, { code: "rate_limit_exceeded", errorType: "server_error" });
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
  });

  it("maps all channels timing out to 504 upstream_timeout", async () => {
    const stall = () => sse(textChunks(["NEVER"]), { delayBefore: 0.8 });
    const primary = await startMockUpstream(stall);
    const backup = await startMockUpstream(stall);
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, {
          id: "primary",
          priority: 0,
          first_byte_timeout_sec: 0.2,
          connect_timeout_sec: 1,
        }),
        makeChannel(backup.baseUrl, {
          id: "backup",
          priority: 1,
          first_byte_timeout_sec: 0.2,
          connect_timeout_sec: 1,
        }),
      ],
    });

    const started = Date.now();
    const response = await post(gw);
    const elapsed = Date.now() - started;

    assertErrorEnvelope(response, 504, { code: "upstream_timeout", errorType: "server_error" });
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
    expect(elapsed).toBeLessThan(1500);
  });

  it("returns an HTTP error (no SSE) when all channels fail before the stream starts", async () => {
    const primary = await startMockUpstream(() => errorReply(500, "boom"));
    const backup = await startMockUpstream(() => errorReply(500, "boom again"));
    const gw = await startGateway({
      channels: [
        makeChannel(primary.baseUrl, { id: "primary", priority: 0 }),
        makeChannel(backup.baseUrl, { id: "backup", priority: 1 }),
      ],
    });

    const response = await gw.post(
      "/v1/responses",
      makeRequest("hi", { stream: true }),
      { headers: AUTH },
    );

    expect(response.headers.get("content-type") ?? "").toMatch(/^application\/json/);
    assertErrorEnvelope(response, 502, { code: "upstream_unavailable", errorType: "server_error" });
    expect(response.text).not.toContain("event:");
    expect(primary.snapshot()).toHaveLength(1);
    expect(backup.snapshot()).toHaveLength(1);
  });

  it("distributes same-priority requests with smooth weighted round-robin", async () => {
    const heavy = await startMockUpstream(scenarioText("HEAVY"));
    const light = await startMockUpstream(scenarioText("LIGHT"));
    const gw = await startGateway({
      channels: [
        makeChannel(heavy.baseUrl, { id: "heavy", priority: 0, weight: 2 }),
        makeChannel(light.baseUrl, { id: "light", priority: 0, weight: 1 }),
      ],
    });

    const texts: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const response = await post(gw);
      expect(response.status, response.text).toBe(200);
      texts.push(responseText(response));
    }

    expect(texts.filter((text) => text === "HEAVY")).toHaveLength(4);
    expect(texts.filter((text) => text === "LIGHT")).toHaveLength(2);
    expect(heavy.snapshot()).toHaveLength(4);
    expect(light.snapshot()).toHaveLength(2);
  });
});
