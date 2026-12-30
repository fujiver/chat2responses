import { describe, expect, it } from "vitest";
import type { AppConfig, ChannelConfig, ModelConfig } from "../../src/config.js";
import { ModelNotFoundError, NoChannelAvailableError } from "../../src/errors.js";
import { Router } from "../../src/router.js";

function channel(id: string, overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    id,
    apiFormat: "chat",
    baseUrl: `https://${id}.test/v1`,
    apiKey: "sk-channel-secret",
    upstreamModel: null,
    priority: 0,
    weight: 1,
    enabled: true,
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    connectTimeoutSec: 10,
    firstByteTimeoutSec: 60,
    idleTimeoutSec: 120,
    includeUsage: true,
    maxTokensField: "max_tokens",
    reasoningField: "reasoning_content",
    extraHeaders: {},
    extraBody: {},
    ...overrides,
  };
}

function model(name: string, ...channels: ChannelConfig[]): ModelConfig {
  return { name, channels };
}

function config(...models: ModelConfig[]): AppConfig {
  return {
    server: {
      host: "127.0.0.1",
      port: 18080,
      apiKeys: [{ name: "local", key: "gateway-test-key" }],
      logLevel: "INFO",
    },
    models,
  };
}

function counts(values: string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

describe("Router", () => {
  it("raises ModelNotFoundError for an unknown model", () => {
    const router = new Router(config(model("known", channel("a"))));

    let error: unknown;
    try {
      router.candidates("missing");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ModelNotFoundError);
    const typed = error as ModelNotFoundError;
    expect(typed.model).toBe("missing");
    expect(typed.statusCode).toBe(404);
    expect(typed.code).toBe("model_not_found");
    expect(typed.param).toBe("model");
  });

  it("raises NoChannelAvailableError when every channel is disabled", () => {
    // Config validation prevents this state; Router still has to defend against it.
    const disabledModel = model(
      "disabled",
      channel("a", { enabled: false }),
      channel("b", { enabled: false }),
    );
    const router = new Router(config(disabledModel));

    let error: unknown;
    try {
      router.candidates("disabled");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(NoChannelAvailableError);
    const typed = error as NoChannelAvailableError;
    expect(typed.model).toBe("disabled");
    expect(typed.statusCode).toBe(503);
    expect(typed.code).toBe("no_channel_available");
  });

  it("raises NoChannelAvailableError for a model with an empty channel list", () => {
    const router = new Router(config(model("empty")));

    expect(() => router.candidates("empty")).toThrow(NoChannelAvailableError);
  });

  it("follows priority groups and skips disabled channels", () => {
    const router = new Router(
      config(
        model(
          "m",
          channel("p2", { priority: 2, weight: 1 }),
          channel("p0", { priority: 0, weight: 1 }),
          channel("p1a", { priority: 1, weight: 2 }),
          channel("p0-disabled", { priority: 0, weight: 9, enabled: false }),
          channel("p1b", { priority: 1, weight: 1 }),
        ),
      ),
    );

    const first = router.candidates("m");
    expect(first.map((item) => item.id)).toEqual(["p0", "p1a", "p1b", "p2"]);
    expect(first.map((item) => item.priority)).toEqual([0, 1, 1, 2]);
    expect(first.some((item) => item.id === "p0-disabled")).toBe(false);

    // Smooth WRR for weights 2:1 yields p1a, p1b, p1a, ...
    const second = router.candidates("m");
    expect(second.map((item) => item.id)).toEqual(["p0", "p1b", "p1a", "p2"]);
    expect(second.map((item) => item.priority)).toEqual([0, 1, 1, 2]);
    const third = router.candidates("m");
    expect(third.map((item) => item.id)).toEqual(["p0", "p1a", "p1b", "p2"]);
    expect(third.map((item) => item.priority)).toEqual([0, 1, 1, 2]);
  });

  it("distributes the first slot with nginx smooth weighted round-robin (3:1)", () => {
    const router = new Router(
      config(model("m", channel("a", { weight: 3 }), channel("b", { weight: 1 }))),
    );

    const firsts = Array.from({ length: 8 }, () => router.candidates("m")[0].id);
    expect(firsts).toEqual(["a", "a", "b", "a", "a", "a", "b", "a"]);
    expect(counts(firsts)).toEqual({ a: 6, b: 2 });
  });

  it("orders remaining channels by weight descending, then configuration order", () => {
    const channels = [
      channel("a", { weight: 1 }),
      channel("b", { weight: 5 }),
      channel("c", { weight: 5 }),
      channel("d", { weight: 2 }),
    ];
    const router = new Router(config(model("m", ...channels)));
    const configPosition = new Map(channels.map((item, index) => [item.id, index]));
    const weight = new Map(channels.map((item) => [item.id, item.weight]));

    const firsts: string[] = [];
    for (let round = 0; round < 13; round += 1) {
      const ordered = router.candidates("m").map((item) => item.id);
      const first = ordered[0];
      firsts.push(first);
      const expectedTail = channels
        .map((item) => item.id)
        .filter((id) => id !== first)
        .sort(
          (left, right) =>
            weight.get(right)! - weight.get(left)! ||
            configPosition.get(left)! - configPosition.get(right)!,
        );
      expect(ordered.slice(1)).toEqual(expectedTail);
    }

    // One full period is sum(weights) = 13 selections, with exact proportions.
    expect(counts(firsts)).toEqual({ a: 1, b: 5, c: 5, d: 2 });
  });

  it("breaks equal-weight ties by configuration order", () => {
    const router = new Router(
      config(
        model("m", channel("first"), channel("second"), channel("third")),
      ),
    );

    const firsts = Array.from({ length: 6 }, () => router.candidates("m")[0].id);
    expect(firsts).toEqual(["first", "second", "third", "first", "second", "third"]);
  });

  it("advances every priority group on every call", () => {
    const router = new Router(
      config(
        model(
          "m",
          channel("high", { priority: 0, weight: 1 }),
          channel("low-a", { priority: 1, weight: 1 }),
          channel("low-b", { priority: 1, weight: 1 }),
        ),
      ),
    );

    const orders = Array.from({ length: 3 }, () =>
      router.candidates("m").map((item) => item.id),
    );
    expect(orders[0]).toEqual(["high", "low-a", "low-b"]);
    expect(orders[1]).toEqual(["high", "low-b", "low-a"]);
    expect(orders[2]).toEqual(["high", "low-a", "low-b"]);
  });

  it("maintains routing state per model", () => {
    const router = new Router(
      config(
        model("m1", channel("m1-a"), channel("m1-b")),
        model("m2", channel("m2-a"), channel("m2-b")),
      ),
    );

    expect(router.candidates("m1")[0].id).toBe("m1-a");
    // Advancing m1 must not advance m2's round-robin state.
    expect(router.candidates("m2")[0].id).toBe("m2-a");
    expect(router.candidates("m1")[0].id).toBe("m1-b");
    expect(router.candidates("m2")[0].id).toBe("m2-b");
    expect(router.candidates("m1")[0].id).toBe("m1-a");
    expect(router.candidates("m2")[0].id).toBe("m2-a");
  });

  it("returns fresh deep-copied snapshots on every call", () => {
    const router = new Router(
      config(
        model(
          "m",
          channel("a", { weight: 1, priority: 0 }),
          channel("b", { weight: 2, priority: 1 }),
        ),
      ),
    );

    const first = router.candidates("m");
    const second = router.candidates("m");
    expect(first).not.toBe(second);
    expect(first.length).toBe(second.length);
    for (let index = 0; index < first.length; index += 1) {
      expect(first[index]).not.toBe(second[index]);
    }

    first.length = 0;
    expect(router.candidates("m")).toHaveLength(2);

    const mutated = router.candidates("m");
    const expectedWeights = Object.fromEntries(mutated.map((item) => [item.id, item.weight]));
    const expectedPriorities = Object.fromEntries(
      mutated.map((item) => [item.id, item.priority]),
    );
    mutated[0].weight = 99;
    mutated[0].priority = 99;
    mutated[0].enabled = false;
    mutated[0].extraHeaders["X-Mutated"] = "yes";

    const fresh = router.candidates("m");
    expect(Object.fromEntries(fresh.map((item) => [item.id, item.weight]))).toEqual(
      expectedWeights,
    );
    expect(Object.fromEntries(fresh.map((item) => [item.id, item.priority]))).toEqual(
      expectedPriorities,
    );
    expect(fresh.every((item) => item.enabled)).toBe(true);
    expect(fresh.every((item) => item.extraHeaders["X-Mutated"] === undefined)).toBe(true);
  });

  it("is not affected by config mutations after construction", () => {
    const firstModel = model(
      "m",
      channel("a", { weight: 1, extraBody: { nested: { value: 1 } } }),
      channel("b", { weight: 1 }),
    );
    const appConfig = config(firstModel);
    const router = new Router(appConfig);

    appConfig.models[0].channels[0].weight = 50;
    appConfig.models[0].channels[0].extraBody["nested"] = { value: 999 };
    appConfig.models[0].channels.push(channel("late", { priority: 0, weight: 1 }));

    for (let round = 0; round < 4; round += 1) {
      const ordered = router.candidates("m");
      expect(new Set(ordered.map((item) => item.id))).toEqual(new Set(["a", "b"]));
      expect(
        Object.fromEntries(ordered.map((item) => [item.id, item.weight])),
      ).toEqual({ a: 1, b: 1 });
      expect(ordered.find((item) => item.id === "a")?.extraBody).toEqual({
        nested: { value: 1 },
      });
    }
  });

  it("keeps balanced state under many (microtask-concurrent) calls", async () => {
    const router = new Router(
      config(model("m", channel("a"), channel("b"), channel("c"))),
    );

    const firsts = await Promise.all(
      Array.from({ length: 60 }, () => Promise.resolve().then(() => router.candidates("m")[0].id)),
    );
    // 60 calls / 3 equal-weight channels: lost or duplicated updates would skew this.
    expect(counts(firsts)).toEqual({ a: 20, b: 20, c: 20 });
  });
});
