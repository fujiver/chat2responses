/**
 * Integration tests for YAML hot reload: a real gateway created from a temp
 * YAML path with a short polling interval, real UpstreamClient, and local mock
 * Chat upstreams.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { describe, expect, it, onTestFinished } from "vitest";
import { createApp } from "../../src/app.js";
import {
  slowTextChunks,
  sse,
  startMockUpstream,
  textScenario,
} from "../helpers/mockChatUpstream.js";
import {
  DEFAULT_MODEL,
  Gateway,
  buildConfig,
  makeChannel,
  makeRequest,
  startGateway,
  type ChannelInput,
  type ModelInput,
} from "../helpers/support.js";
import { assertSseInvariants, parseSse } from "../helpers/sse.js";

const OLD_KEY = "sk-old-gateway-key";
const NEW_KEY = "sk-new-gateway-key";

let revision = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RewriteOptions {
  channels?: ChannelInput[] | null;
  models?: ModelInput[];
  apiKey?: string;
  logLevel?: string;
}

/**
 * Rewrite the YAML file with a varying trailing comment. The comment is a
 * YAML no-op but guarantees that both mtime and file size change, so the
 * polling watcher observes the update even on coarse filesystem timestamp
 * granularity (e.g. Windows).
 */
async function rewriteConfig(path: string, options: RewriteOptions): Promise<void> {
  revision += 1;
  const text = stringifyYaml(
    buildConfig(options.channels ?? null, {
      models: options.models,
      apiKey: options.apiKey,
      logLevel: options.logLevel,
    }),
  );
  await writeFile(path, `${text}\n# revision ${revision}-${Date.now()}\n`, "utf8");
}

/** Valid YAML that fails schema validation (unknown top-level field). */
async function writeSchemaInvalidConfig(path: string, options: RewriteOptions): Promise<void> {
  revision += 1;
  const doc = buildConfig(options.channels ?? null, {
    models: options.models,
    apiKey: options.apiKey,
  });
  doc.unexpected_top_level = true;
  await writeFile(path, `${stringifyYaml(doc)}\n# revision ${revision}-${Date.now()}\n`, "utf8");
}

async function writeBrokenYaml(path: string): Promise<void> {
  revision += 1;
  await writeFile(
    path,
    `server: [unclosed\nmodels: []\n# revision ${revision}-${Date.now()}\n`,
    "utf8",
  );
}

/** Poll a condition with retries instead of sleeping a fixed amount. */
async function waitFor(
  description: string,
  condition: () => Promise<boolean>,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      if (await condition()) return;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await sleep(50);
  }
  const detail =
    lastError instanceof Error ? `: ${lastError.message}` : lastError !== undefined ? `: ${String(lastError)}` : "";
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}${detail}`);
}

async function responseText(gateway: Gateway, headers: Record<string, string>, model?: string): Promise<string> {
  const body = makeRequest("hi", model !== undefined ? { model } : {});
  const response = await gateway.post("/v1/responses", body, { headers });
  if (response.status !== 200) return `<HTTP ${response.status}: ${response.text}>`;
  return response.json().output[0].content[0].text;
}

describe("YAML hot reload", () => {
  it("reloads channels and models for new requests, ignoring Authorization headers", async () => {
    const mockA = await startMockUpstream(textScenario("FROM_A"));
    const mockB = await startMockUpstream(textScenario("FROM_B"));
    mockA.upstreamModels = ["from-a-model"];
    mockB.upstreamModels = ["from-b-model"];
    const oldAuth = { Authorization: `Bearer ${OLD_KEY}` };
    const newAuth = { Authorization: `Bearer ${NEW_KEY}` };
    const gw = await startGateway({
      channels: [makeChannel(mockA.baseUrl, { id: "a" })],
      apiKey: OLD_KEY,
      watch: true,
      watchIntervalMs: 50,
    });

    const initialModels = await gw.get("/v1/models", { headers: oldAuth });
    expect(initialModels.status, initialModels.text).toBe(200);
    expect(initialModels.json().data.map((model: any) => model.id)).toEqual(["from-a-model"]);
    expect(await responseText(gw, oldAuth)).toBe("FROM_A");
    await rewriteConfig(gw.configPath, {
      apiKey: NEW_KEY,
      models: [
        { name: DEFAULT_MODEL, channels: [makeChannel(mockB.baseUrl, { id: "b" })] },
        { name: "reloaded-model", channels: [makeChannel(mockB.baseUrl, { id: "b-extra" })] },
      ],
    });

    await waitFor("reloaded channel to serve mock B", async () => (await responseText(gw, newAuth)) === "FROM_B");
    const requestsToAAtReload = mockA.snapshot().length;

    // Authorization is never validated: missing, old, new or arbitrary headers
    // all see the reloaded models list.
    for (const headers of [{}, oldAuth, newAuth, { Authorization: "WaTeVer" }]) {
      const models = await gw.get("/v1/models", { headers });
      expect(models.status, models.text).toBe(200);
      expect(models.json().data.map((model: any) => model.id)).toEqual(["from-b-model"]);
    }
    const anonymousPost = await gw.post("/v1/responses", makeRequest("hi"), {});
    expect(anonymousPost.status, anonymousPost.text).toBe(200);
    expect(anonymousPost.json().output[0].content[0].text).toBe("FROM_B");

    const extra = await gw.post(
      "/v1/responses",
      makeRequest("hi", { model: "reloaded-model" }),
      { headers: newAuth },
    );
    expect(extra.status, extra.text).toBe(200);
    expect(extra.json().output[0].content[0].text).toBe("FROM_B");

    // Streaming requests also follow the reloaded channel.
    const streamResponse = await gw.post(
      "/v1/responses",
      makeRequest("hi", { stream: true }),
      { headers: newAuth },
    );
    expect(streamResponse.status, streamResponse.text).toBe(200);
    const terminal = assertSseInvariants(parseSse(streamResponse.text));
    expect(terminal.type).toBe("response.completed");
    expect(terminal.data.response.output[0].content[0].text).toBe("FROM_B");

    // No request after the reload went to the old channel.
    expect(mockA.snapshot()).toHaveLength(requestsToAAtReload);
    expect(mockB.snapshot().length).toBeGreaterThanOrEqual(3);
  });

  it("keeps the old config while the YAML is syntactically invalid, then applies a fixed config", async () => {
    const mockA = await startMockUpstream(textScenario("FROM_A"));
    const mockB = await startMockUpstream(textScenario("FROM_B"));
    mockA.upstreamModels = ["from-a-model"];
    mockB.upstreamModels = ["from-b-model"];
    const oldAuth = { Authorization: `Bearer ${OLD_KEY}` };
    const newAuth = { Authorization: `Bearer ${NEW_KEY}` };
    const gw = await startGateway({
      channels: [makeChannel(mockA.baseUrl, { id: "a" })],
      apiKey: OLD_KEY,
      watch: true,
      watchIntervalMs: 50,
    });
    expect(await responseText(gw, oldAuth)).toBe("FROM_A");

    await writeBrokenYaml(gw.configPath);

    // Probe across several watch intervals: the old config must keep serving.
    for (let index = 0; index < 8; index += 1) {
      await sleep(70);
      const models = await gw.get("/v1/models", { headers: oldAuth });
      expect(models.status, models.text).toBe(200);
      expect(await responseText(gw, oldAuth)).toBe("FROM_A");
    }
    // The reloaded config has not taken effect while the file is invalid.
    const notYet = await gw.get("/v1/models", { headers: newAuth });
    expect(notYet.status, notYet.text).toBe(200);
    expect(notYet.json().data.map((model: any) => model.id)).toEqual(["from-a-model"]);
    expect(mockB.snapshot()).toEqual([]);

    // Fix the file: the watcher keeps polling and applies the new config.
    await rewriteConfig(gw.configPath, {
      apiKey: NEW_KEY,
      channels: [makeChannel(mockB.baseUrl, { id: "b" })],
    });
    await waitFor("fixed config to take effect", async () => (await responseText(gw, newAuth)) === "FROM_B");

    const modelsAfterFix = await gw.get("/v1/models", {});
    expect(modelsAfterFix.status, modelsAfterFix.text).toBe(200);
    expect(modelsAfterFix.json().data.map((model: any) => model.id)).toEqual(["from-b-model"]);
    expect(mockB.snapshot().length).toBeGreaterThanOrEqual(1);
  });

  it("keeps the old config on schema validation errors, then applies a fixed config", async () => {
    const mockA = await startMockUpstream(textScenario("FROM_A"));
    const mockB = await startMockUpstream(textScenario("FROM_B"));
    mockA.upstreamModels = ["from-a-model"];
    mockB.upstreamModels = ["from-b-model"];
    const oldAuth = { Authorization: `Bearer ${OLD_KEY}` };
    const newAuth = { Authorization: `Bearer ${NEW_KEY}` };
    const gw = await startGateway({
      channels: [makeChannel(mockA.baseUrl, { id: "a" })],
      apiKey: OLD_KEY,
      watch: true,
      watchIntervalMs: 50,
    });
    expect(await responseText(gw, oldAuth)).toBe("FROM_A");

    await writeSchemaInvalidConfig(gw.configPath, {
      apiKey: NEW_KEY,
      channels: [makeChannel(mockB.baseUrl, { id: "b" })],
    });

    for (let index = 0; index < 8; index += 1) {
      await sleep(70);
      const response = await gw.get("/v1/models", { headers: oldAuth });
      expect(response.status, response.text).toBe(200);
      expect(await responseText(gw, oldAuth)).toBe("FROM_A");
    }
    const notYet = await gw.get("/v1/models", { headers: newAuth });
    expect(notYet.status, notYet.text).toBe(200);
    expect(notYet.json().data.map((model: any) => model.id)).toEqual(["from-a-model"]);
    expect(mockB.snapshot()).toEqual([]);

    await rewriteConfig(gw.configPath, {
      apiKey: NEW_KEY,
      channels: [makeChannel(mockB.baseUrl, { id: "b" })],
    });
    await waitFor("fixed config to take effect", async () => (await responseText(gw, newAuth)) === "FROM_B");
    const modelsAfterFix = await gw.get("/v1/models", {});
    expect(modelsAfterFix.status, modelsAfterFix.text).toBe(200);
    expect(modelsAfterFix.json().data.map((model: any) => model.id)).toEqual(["from-b-model"]);
    expect(mockB.snapshot().length).toBeGreaterThanOrEqual(1);
  });

  it("lets an in-flight long stream finish while a reload takes effect for new requests", async () => {
    const chunksCount = 60;
    const slowScenario = () => sse(slowTextChunks(chunksCount, { text: "tick" }), { delayBetween: 0.02 });
    const mockA = await startMockUpstream(slowScenario);
    const mockB = await startMockUpstream(textScenario("FROM_B"));
    mockB.upstreamModels = ["from-b-model"];
    const oldAuth = { Authorization: `Bearer ${OLD_KEY}` };
    const newAuth = { Authorization: `Bearer ${NEW_KEY}` };
    const gw = await startGateway({
      channels: [makeChannel(mockA.baseUrl, { id: "a" })],
      apiKey: OLD_KEY,
      watch: true,
      watchIntervalMs: 50,
    });

    let streamSettled = false;
    const streamPromise = gw.post(
      "/v1/responses",
      makeRequest("long", { stream: true }),
      { headers: oldAuth },
    );
    streamPromise.then(
      () => {
        streamSettled = true;
      },
      () => {
        streamSettled = true;
      },
    );
    expect(await mockA.waitForRequests(1, 5000)).toBe(true);
    const recorded = mockA.snapshot()[0]!;

    // Reload to mock B + an extra model while the mock A stream is still running.
    await rewriteConfig(gw.configPath, {
      apiKey: NEW_KEY,
      models: [
        { name: DEFAULT_MODEL, channels: [makeChannel(mockB.baseUrl, { id: "b" })] },
        { name: "reloaded-model", channels: [makeChannel(mockB.baseUrl, { id: "b-extra" })] },
      ],
    });
    await waitFor("reloaded config to be active", async () => {
      const response = await gw.get("/v1/models", { headers: newAuth });
      if (response.status !== 200) return false;
      const ids = (response.json().data as Array<{ id: string }>).map((model) => model.id);
      return ids.includes("from-b-model");
    });

    // The old stream is still in flight when the new config becomes active.
    expect(recorded.completed).toBe(false);
    expect(streamSettled).toBe(false);

    // New requests already use the new channel.
    const fresh = await gw.post("/v1/responses", makeRequest("hi"), { headers: newAuth });
    expect(fresh.status, fresh.text).toBe(200);
    expect(fresh.json().output[0].content[0].text).toBe("FROM_B");

    // The old stream finishes naturally with its complete content.
    const streamResponse = await streamPromise;
    expect(streamResponse.status, streamResponse.text).toBe(200);
    const events = parseSse(streamResponse.text);
    const terminal = assertSseInvariants(events);
    expect(terminal.type).toBe("response.completed");
    const expectedText = Array.from({ length: chunksCount }, (_, index) => `tick${index} `).join("");
    expect(terminal.data.response.output[0].content[0].text).toBe(expectedText);
    // Polling `/v1/models` before the reload lands may GET mock A's model list,
    // but the in-flight conversation must have been the only chat request.
    const chatRequestsToA = mockA.snapshot().filter((request) => request.method === "POST");
    expect(chatRequestsToA).toHaveLength(1);
    expect(chatRequestsToA[0]!.completed).toBe(true);
  });

  it("stops watching the config file after app.close()", async () => {
    const mockA = await startMockUpstream(textScenario("FROM_A"));
    const mockB = await startMockUpstream(textScenario("FROM_B"));
    const dir = await mkdtemp(join(tmpdir(), "chat2responses-reload-close-"));
    const configPath = join(dir, "config.yaml");
    await writeFile(
      configPath,
      stringifyYaml(buildConfig([makeChannel(mockA.baseUrl, { id: "a" })], { apiKey: OLD_KEY })),
      "utf8",
    );

    const app = createApp(configPath, { logger: false, watch: true, watchIntervalMs: 50 });
    await app.listen({ host: "127.0.0.1", port: 0 });
    onTestFinished(async () => {
      try {
        await app.close();
      } catch {
        // already closed by the test
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    });

    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("gateway did not bind");
    const initial = await fetch(`http://127.0.0.1:${address.port}/v1/models`);
    expect(initial.status).toBe(200);
    await app.close();

    // Observe whether any reload activity still happens after close: a leaked
    // watcher would call the app logger on its next poll.
    const logged: string[] = [];
    const log = app.log as unknown as Record<string, (...args: unknown[]) => void>;
    for (const method of ["info", "warn", "error"]) {
      log[method] = (...args: unknown[]) => {
        logged.push(`${method} ${args.map((arg) => String(arg)).join(" ")}`);
      };
    }

    await rewriteConfig(configPath, {
      apiKey: NEW_KEY,
      channels: [makeChannel(mockB.baseUrl, { id: "b" })],
    });
    await sleep(400);

    expect(logged).toEqual([]);
    expect(mockB.snapshot()).toEqual([]);
  });
});
