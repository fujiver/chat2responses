/**
 * Unit tests for the shared ToolRegistry name mapping.
 *
 * Covers the frozen `src/protocol/types.ts` ToolRegistry implementation.
 */
import { describe, expect, it } from "vitest";
import { GatewayError } from "../../src/errors.js";
import {
  CHAT_TOOL_NAME_MAX,
  ToolRegistry,
  type ToolTarget,
} from "../../src/protocol/types.js";

const VALID_CHAT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

interface LooseRegistry {
  addFunction(name: unknown, namespace?: unknown): ToolTarget;
  addCustom(name: unknown, namespace?: unknown): ToolTarget;
}

function loose(registry: ToolRegistry): LooseRegistry {
  return registry as unknown as LooseRegistry;
}

function capturePlainError(fn: () => unknown): unknown {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(GatewayError);
  return caught;
}

describe("ToolRegistry registration and lookup", () => {
  it("adds a top-level function and keeps its valid name", () => {
    const registry = new ToolRegistry();
    const target = registry.addFunction("exec_command");

    expect(target).toEqual({
      kind: "function",
      originalName: "exec_command",
      chatName: "exec_command",
      namespace: null,
    });
    expect(registry.resolve("exec_command")).toBe(target);
    expect(registry.find("exec_command")).toBe(target);
    expect(registry.chatNameFor("exec_command")).toBe("exec_command");
  });

  it("adds a custom tool and records its kind", () => {
    const registry = new ToolRegistry();
    const target = registry.addCustom("apply_patch");

    expect(target.kind).toBe("custom");
    expect(target.originalName).toBe("apply_patch");
    expect(target.chatName).toBe("apply_patch");
    expect(target.namespace).toBeNull();
    expect(registry.resolve("apply_patch")).toBe(target);
    expect(registry.find("apply_patch", null, "custom")).toBe(target);
  });

  it("flattens namespaced functions with a double underscore", () => {
    const registry = new ToolRegistry();
    const target = registry.addFunction("get_goal", "goals");

    expect(target.kind).toBe("function");
    expect(target.originalName).toBe("get_goal");
    expect(target.namespace).toBe("goals");
    expect(target.chatName).toBe("goals__get_goal");
    expect(registry.resolve("goals__get_goal")).toBe(target);
    expect(registry.find("get_goal", "goals")).toBe(target);
    expect(registry.chatNameFor("get_goal", "goals")).toBe("goals__get_goal");
  });

  it("keeps kind and namespace on namespaced custom tools", () => {
    const registry = new ToolRegistry();
    const target = registry.addCustom("apply", "patch");

    expect(target.kind).toBe("custom");
    expect(target.namespace).toBe("patch");
    expect(target.chatName).toBe("patch__apply");
  });

  it("sanitizes characters that are invalid in Chat function names", () => {
    const registry = new ToolRegistry();

    const plain = registry.addFunction("foo.bar baz");
    const namespaced = registry.addCustom("tool.x/y", "my ns");

    expect(plain.chatName).toBe("foo_bar_baz");
    expect(namespaced.chatName).toBe("my_ns__tool_x_y");
    expect(plain.originalName).toBe("foo.bar baz");
    expect(namespaced.originalName).toBe("tool.x/y");
    expect(plain.chatName).toMatch(VALID_CHAT_NAME);
    expect(namespaced.chatName).toMatch(VALID_CHAT_NAME);
  });

  it("sanitizes a name made only of invalid characters", () => {
    const registry = new ToolRegistry();
    const target = registry.addFunction("...");

    expect(target.chatName).toBe("_");
    expect(target.chatName).toMatch(VALID_CHAT_NAME);
  });

  it("normalizes an empty namespace to top level", () => {
    const registry = new ToolRegistry();
    const fn = registry.addFunction("tool", "");
    const custom = registry.addCustom("other", "");

    expect(fn.namespace).toBeNull();
    expect(fn.chatName).toBe("tool");
    expect(registry.find("tool")).toBe(fn);
    expect(custom.namespace).toBeNull();
    expect(custom.chatName).toBe("other");
    expect(registry.find("other", null, "custom")).toBe(custom);
  });

  it("filters find/chatNameFor by namespace and kind", () => {
    const registry = new ToolRegistry();
    const target = registry.addFunction("tool");

    expect(registry.find("tool", null, "function")).toBe(target);
    expect(registry.find("tool", null, "custom")).toBeUndefined();
    expect(registry.chatNameFor("tool", null, "function")).toBe("tool");
    expect(registry.chatNameFor("tool", null, "custom")).toBeUndefined();
    expect(registry.find("tool", "ns")).toBeUndefined();
    expect(registry.chatNameFor("tool", "ns")).toBeUndefined();
    expect(registry.find("missing")).toBeUndefined();
    expect(registry.chatNameFor("missing")).toBeUndefined();
  });

  it("returns undefined from resolve for unknown chat names", () => {
    const registry = new ToolRegistry();
    registry.addFunction("tool");

    expect(registry.resolve("other")).toBeUndefined();
    expect(registry.resolve("ns__tool")).toBeUndefined();
    expect(registry.resolve("")).toBeUndefined();
  });

  it("allows the same name in different namespaces", () => {
    const registry = new ToolRegistry();
    const top = registry.addFunction("tool");
    const goals = registry.addFunction("tool", "goals");
    const other = registry.addCustom("tool", "other");

    expect(registry.size).toBe(3);
    expect(new Set([top.chatName, goals.chatName, other.chatName]).size).toBe(3);
    expect(registry.find("tool")).toBe(top);
    expect(registry.find("tool", "goals")).toBe(goals);
    expect(registry.find("tool", "other")).toBe(other);
    expect(registry.find("tool", "other", "function")).toBeUndefined();
    expect(registry.find("tool", "other", "custom")).toBe(other);
  });

  it("tracks targets and size in insertion order", () => {
    const registry = new ToolRegistry();
    const first = registry.addFunction("exec_command");
    const second = registry.addCustom("apply_patch");
    const third = registry.addFunction("get_goal", "goals");
    const fourth = registry.addCustom("apply", "patch");

    expect(registry.size).toBe(4);
    expect(Array.from(registry.targets())).toEqual([first, second, third, fourth]);
    expect(Array.from(registry.targets())).toEqual(Array.from(registry.targets()));
  });
});

describe("ToolRegistry conflicts and validation", () => {
  it("rejects duplicate top-level names across kinds", () => {
    const registry = new ToolRegistry();
    registry.addFunction("exec_command");

    capturePlainError(() => registry.addFunction("exec_command"));
    capturePlainError(() => registry.addCustom("exec_command"));
    expect(registry.size).toBe(1);
  });

  it("rejects duplicate namespaced names across kinds", () => {
    const registry = new ToolRegistry();
    registry.addFunction("get_goal", "goals");

    capturePlainError(() => registry.addFunction("get_goal", "goals"));
    capturePlainError(() => registry.addCustom("get_goal", "goals"));
    expect(registry.size).toBe(1);
  });

  it("rejects empty or non-string names for both kinds", () => {
    const registry = new ToolRegistry();
    const raw = loose(registry);
    for (const badName of ["", null, 123, ["tool"]]) {
      capturePlainError(() => raw.addFunction(badName));
      capturePlainError(() => raw.addCustom(badName));
    }
    expect(registry.size).toBe(0);
  });

  it("rejects a non-string namespace", () => {
    const registry = new ToolRegistry();
    capturePlainError(() => loose(registry).addFunction("tool", 123));
    expect(registry.size).toBe(0);
  });
});

describe("ToolRegistry truncation and collisions", () => {
  it("truncates long names to the maximum with a deterministic hash suffix", () => {
    expect(CHAT_TOOL_NAME_MAX).toBe(64);
    const registry = new ToolRegistry();
    const longName = "a".repeat(100);
    const target = registry.addFunction(longName);

    expect(target.originalName).toBe(longName);
    expect(target.chatName).toHaveLength(CHAT_TOOL_NAME_MAX);
    expect(target.chatName).toMatch(VALID_CHAT_NAME);
    expect(target.chatName.startsWith("a".repeat(55))).toBe(true);
    expect(target.chatName).not.toBe(longName);
    expect(target.chatName).not.toBe(longName.slice(0, CHAT_TOOL_NAME_MAX));
    expect(registry.resolve(target.chatName)).toBe(target);

    const similarlyNamed = new ToolRegistry().addFunction("a".repeat(99) + "b");
    expect(similarlyNamed.chatName).not.toBe(target.chatName);

    // Registering the same long name in a fresh registry is deterministic.
    const again = new ToolRegistry().addFunction(longName);
    expect(again.chatName).toBe(target.chatName);
  });

  it("truncates long namespaced names with a hash suffix", () => {
    const registry = new ToolRegistry();
    const target = registry.addFunction("b".repeat(80), "n".repeat(20));

    expect(target.namespace).toBe("n".repeat(20));
    expect(target.chatName).toHaveLength(CHAT_TOOL_NAME_MAX);
    expect(target.chatName).toMatch(VALID_CHAT_NAME);
    expect(registry.resolve(target.chatName)).toBe(target);
  });

  it("gives a colliding flat/namespaced name a hash suffix", () => {
    const registry = new ToolRegistry();
    const flat = registry.addFunction("ns__tool");
    const namespaced = registry.addFunction("tool", "ns");

    expect(flat.chatName).toBe("ns__tool");
    expect(namespaced.chatName).not.toBe(flat.chatName);
    expect(namespaced.chatName.startsWith("ns__tool_")).toBe(true);
    expect(namespaced.chatName.length).toBeLessThanOrEqual(CHAT_TOOL_NAME_MAX);
    expect(namespaced.chatName).toMatch(VALID_CHAT_NAME);
    expect(registry.resolve(flat.chatName)).toBe(flat);
    expect(registry.resolve(namespaced.chatName)).toBe(namespaced);
    expect(registry.chatNameFor("tool", "ns")).toBe(namespaced.chatName);
    expect(registry.size).toBe(2);
  });

  it("gives a colliding sanitized name a hash suffix", () => {
    const registry = new ToolRegistry();
    const first = registry.addFunction("a b");
    const second = registry.addFunction("a.b");

    expect(first.chatName).toBe("a_b");
    expect(second.chatName).not.toBe(first.chatName);
    expect(second.chatName.startsWith("a_b_")).toBe(true);
    expect(registry.resolve(first.chatName)).toBe(first);
    expect(registry.resolve(second.chatName)).toBe(second);
  });

  it("resolves collisions deterministically", () => {
    const build = (): string[] => {
      const registry = new ToolRegistry();
      return [
        registry.addFunction("ns__tool").chatName,
        registry.addFunction("tool", "ns").chatName,
        registry.addFunction("a b").chatName,
        registry.addFunction("a.b").chatName,
      ];
    };
    const firstNames = build();
    const secondNames = build();
    expect(firstNames).toEqual(secondNames);
    expect(new Set(firstNames).size).toBe(firstNames.length);
  });

  it("keeps many sanitization collisions unique and bounded", () => {
    const registry = new ToolRegistry();
    const names = ["a_b", "a b", "a.b", "a/b", "a:b", "a@b"];
    const targets = names.map((name) => registry.addFunction(name));

    const chatNames = targets.map((target) => target.chatName);
    expect(new Set(chatNames).size).toBe(chatNames.length);
    expect(chatNames.every((name) => VALID_CHAT_NAME.test(name))).toBe(true);
    expect(chatNames.every((name) => name.length <= CHAT_TOOL_NAME_MAX)).toBe(true);
    expect(targets.map((target) => target.originalName)).toEqual(names);
    for (const target of targets) {
      expect(registry.resolve(target.chatName)).toBe(target);
    }
  });
});
