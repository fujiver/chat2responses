/**
 * Integration tests for client disconnect / in-flight cancellation cleaning up
 * upstream connections (real TCP gateway -> mock upstream).
 *
 * The gateway runs as a real HTTP server; the client uses `fetch` with an
 * AbortController / body cancellation so the TCP connection really goes away
 * mid-stream (an inject-style client would buffer the body instead).
 */
import { describe, expect, it } from "vitest";
import {
  sse,
  slowTextChunks,
  startMockUpstream,
  type MockUpstream,
  type RecordedRequest,
  type Scenario,
} from "../helpers/mockChatUpstream.js";
import { Gateway, makeChannel, makeRequest, startGateway } from "../helpers/support.js";

function slowChatScenario(): Scenario {
  // ~20 seconds of continuous deltas every 50ms; the test disconnects after the first one.
  return () => sse(slowTextChunks(400, { text: "tick" }), { delayBetween: 0.05, includeDone: true });
}

async function waitForUpstreamDisconnect(
  mock: MockUpstream,
  recorded: RecordedRequest,
  timeoutMs = 8000,
): Promise<void> {
  const closed = await mock.waitUntil(() => recorded.streamClosedEarly, timeoutMs);
  expect(
    closed,
    `gateway did not close the upstream HTTP connection after the downstream went away; ` +
      `record=${JSON.stringify({ streamClosedEarly: recorded.streamClosedEarly, completed: recorded.completed })}`,
  ).toBe(true);
  expect(recorded.completed).toBe(false);
}

async function openResponse(gateway: Gateway, body: unknown, controller: AbortController): Promise<Response> {
  return gateway.fetch("/v1/responses", {
    method: "POST",
    headers: { ...Gateway.auth(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
}

async function waitForUpstreamRequest(mock: MockUpstream): Promise<RecordedRequest> {
  expect(await mock.waitForRequests(1, 5000)).toBe(true);
  return mock.snapshot()[0]!;
}

describe("client disconnect cleanup", () => {
  it("closes the upstream connection after the client disconnects following a visible delta", async () => {
    const mock = await startMockUpstream(slowChatScenario());
    const gw = await startGateway({
      channels: [makeChannel(mock.baseUrl, { idle_timeout_sec: 30 })],
    });
    const controller = new AbortController();
    const response = await openResponse(
      gw,
      makeRequest("stream forever", { stream: true }),
      controller,
    );
    expect(response.status).toBe(200);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    try {
      while (!seen.includes("response.output_text.delta")) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) seen += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted by the test after the delta was observed.
    }
    expect(seen).toContain("response.output_text.delta");

    await reader.cancel().catch(() => {});
    controller.abort();

    const recorded = await waitForUpstreamRequest(mock);
    await waitForUpstreamDisconnect(mock, recorded);
  });

  it("closes the upstream connection when the in-flight downstream request is aborted", async () => {
    const mock = await startMockUpstream(slowChatScenario());
    const gw = await startGateway({
      channels: [makeChannel(mock.baseUrl, { idle_timeout_sec: 30 })],
    });
    const controller = new AbortController();
    const response = await openResponse(
      gw,
      makeRequest("stream forever", { stream: true }),
      controller,
    );
    expect(response.status).toBe(200);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    try {
      while (!seen.includes("response.output_text.delta")) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) seen += decoder.decode(value, { stream: true });
      }
    } catch {
      // ignore
    }
    expect(seen).toContain("response.output_text.delta");

    // Abort the fetch without explicitly cancelling the body reader; the pending
    // read rejects and the gateway must tear down the upstream connection.
    controller.abort();
    try {
      await reader.read();
    } catch {
      // expected AbortError
    }
    await reader.cancel().catch(() => {});

    const recorded = await waitForUpstreamRequest(mock);
    await waitForUpstreamDisconnect(mock, recorded);
  });

  it("still cleans up when the client disconnects before consuming the first visible delta", async () => {
    const mock = await startMockUpstream(slowChatScenario());
    const gw = await startGateway({
      channels: [makeChannel(mock.baseUrl, { idle_timeout_sec: 30 })],
    });
    const controller = new AbortController();
    const response = await openResponse(
      gw,
      makeRequest("stream forever", { stream: true }),
      controller,
    );
    expect(response.status).toBe(200);

    // Disconnect as soon as the response has started, without consuming any
    // output_text delta.
    controller.abort();
    await response.body?.cancel().catch(() => {});

    const recorded = await waitForUpstreamRequest(mock);
    await waitForUpstreamDisconnect(mock, recorded);
  });
});
