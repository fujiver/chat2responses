/**
 * Shared protocol data types and tool-name registry.
 *
 * Frozen contract between request translation, stream translation, the upstream
 * client and the HTTP layer. No I/O and no Fastify dependency belongs here.
 */
import { createHash, randomUUID } from "node:crypto";

export type ToolKind = "function" | "custom";

export const CHAT_TOOL_NAME_MAX = 64;

export interface ToolTarget {
  readonly kind: ToolKind;
  readonly originalName: string;
  readonly chatName: string;
  readonly namespace: string | null;
}

/**
 * Bidirectional map between Responses tools and Chat function names.
 *
 * Chat Completions has no namespace tool type and restricts function names to
 * `[A-Za-z0-9_-]{1,64}`. Namespaced functions/custom tools are flattened as
 * `<namespace>__<name>` (sanitized, hashed and truncated to 64 characters when
 * required); collisions get a deterministic hash suffix. The registry lets the
 * stream translator turn a Chat tool call name back into the original name,
 * namespace and target kind.
 *
 * Tool identity is `(namespace, name)`; duplicates throw.
 */
export class ToolRegistry {
  private readonly byKey = new Map<string, ToolTarget>();
  private readonly byChat = new Map<string, ToolTarget>();

  private static identity(namespace: string | null, name: string): string {
    return `${namespace ?? ""}\u001f${name}`;
  }

  private static digest(namespace: string | null, name: string, salt = 0): string {
    return createHash("sha1")
      .update(`${namespace ?? ""}\u001f${name}\u001f${salt}`)
      .digest("hex")
      .slice(0, 8);
  }

  private register(kind: ToolKind, name: string, namespace: string | null = null): ToolTarget {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("tool name must be a non-empty string");
    }
    const ns = namespace !== null && namespace !== undefined && namespace !== "" ? namespace : null;
    if (ns !== null && typeof ns !== "string") {
      throw new Error("tool namespace must be a string");
    }
    const key = ToolRegistry.identity(ns, name);
    if (this.byKey.has(key)) {
      throw new Error(`duplicate tool definition: namespace=${JSON.stringify(ns)} name=${JSON.stringify(name)}`);
    }

    const base = ns === null ? name : `${ns}__${name}`;
    let candidate = base.replace(/[^A-Za-z0-9_-]+/g, "_") || "tool";
    if (candidate.length > CHAT_TOOL_NAME_MAX) {
      const digest = ToolRegistry.digest(ns, name);
      candidate = `${candidate.slice(0, CHAT_TOOL_NAME_MAX - 9)}_${digest}`;
    }
    if (this.byChat.has(candidate)) {
      let salt = 0;
      for (;;) {
        const suffix = `_${ToolRegistry.digest(ns, name, salt)}`;
        candidate = `${candidate.slice(0, CHAT_TOOL_NAME_MAX - suffix.length)}${suffix}`;
        if (!this.byChat.has(candidate)) break;
        salt += 1;
      }
    }

    const target: ToolTarget = { kind, originalName: name, chatName: candidate, namespace: ns };
    this.byKey.set(key, target);
    this.byChat.set(candidate, target);
    return target;
  }

  addFunction(name: string, namespace: string | null = null): ToolTarget {
    return this.register("function", name, namespace);
  }

  addCustom(name: string, namespace: string | null = null): ToolTarget {
    return this.register("custom", name, namespace);
  }

  resolve(chatName: string): ToolTarget | undefined {
    return this.byChat.get(chatName);
  }

  find(name: string, namespace: string | null = null, kind: ToolKind | null = null): ToolTarget | undefined {
    const target = this.byKey.get(ToolRegistry.identity(namespace ?? null, name));
    if (target === undefined || (kind !== null && target.kind !== kind)) return undefined;
    return target;
  }

  chatNameFor(name: string, namespace: string | null = null, kind: ToolKind | null = null): string | undefined {
    return this.find(name, namespace, kind)?.chatName;
  }

  targets(): IterableIterator<ToolTarget> {
    return this.byKey.values();
  }

  get size(): number {
    return this.byKey.size;
  }
}

/**
 * Result of translating a Responses request into a Chat request.
 *
 * `chatPayload` contains only Chat Completions fields owned by protocol
 * translation: `messages`, optional `tools`/`tool_choice`/`parallel_tool_calls`/
 * `temperature`/`top_p`/`response_format`. It must NOT contain `model`,
 * `stream`, `stream_options`, `max_tokens` or `max_completion_tokens`; the
 * upstream client adds those per channel. `maxOutputTokens` is carried
 * separately for the same reason.
 */
export interface RequestPlan {
  model: string;
  stream: boolean;
  chatPayload: Record<string, unknown>;
  tools: ToolRegistry;
  maxOutputTokens: number | null;
  responseId: string;
}

/**
 * One Chat Completions streaming tool-call delta.
 *
 * `id` and `name` carry the first non-empty value seen for the logical
 * tool-call index; later repeats must be ignored by the stream translator.
 * `argumentsDelta` is an incremental fragment of the JSON argument string.
 */
export interface ToolCallDelta {
  index: number;
  id: string | null;
  name: string | null;
  argumentsDelta: string;
}

/** Normalized representation of one upstream Chat Completions stream chunk. */
export interface ChatChunk {
  contentDelta: string;
  reasoningDelta: string;
  toolCallDeltas: ToolCallDelta[];
  finishReason: string | null;
  usage: Record<string, unknown> | null;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function newResponseId(): string {
  return newId("resp");
}
