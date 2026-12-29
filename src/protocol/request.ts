/**
 * Responses API -> Chat Completions request translation.
 *
 * Only protocol mapping lives here: no network I/O, no Fastify and no config.
 * See `docs/contracts.md` section 3 for the frozen behaviour.
 */
import { GatewayError } from "../errors.js";
import {
  ToolRegistry,
  newResponseId,
  type RequestPlan,
  type ToolKind,
  type ToolTarget,
} from "./types.js";

type JsonObject = Record<string, unknown>;

const ALLOWED_ROLES = new Set(["system", "developer", "user", "assistant"]);
const TEXT_PART_TYPES = new Set(["input_text", "output_text", "text"]);
const TOOL_CHOICE_STRINGS = new Set(["auto", "none", "required"]);

const CUSTOM_INPUT_PARAMETERS: JsonObject = {
  type: "object",
  properties: {
    input: {
      type: "string",
      description: "Raw input for this custom tool.",
    },
  },
  required: ["input"],
  additionalProperties: false,
};

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** True for JSON-object-like values (not null, arrays, dates or class instances). */
function isRecord(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(message: string, param: string | null, code = "invalid_request"): GatewayError {
  return new GatewayError(message, { statusCode: 400, code, param });
}

/** Python-ish repr used only in diagnostics. */
function describeValue(value: unknown): string {
  if (value === undefined) return "None";
  if (value === null) return "None";
  if (typeof value === "string") {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isNonEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** Deep-copy a JSON-like value so callers cannot mutate the translated plan. */
function deepCopy<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepCopy(item)) as unknown as T;
  }
  if (isRecord(value)) {
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = deepCopy(item);
    }
    return result as T;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Compact JSON for tool outputs
// ---------------------------------------------------------------------------

function assertJsonSafe(value: unknown, param: string, seen: Set<object>): void {
  if (value === null) return;
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (!Number.isFinite(value)) {
        throw fail("Tool output must be JSON serializable.", param);
      }
      return;
    case "object":
      break;
    default:
      // undefined, function, symbol, bigint
      throw fail("Tool output must be JSON serializable.", param);
  }
  const objectValue = value as object;
  if (seen.has(objectValue)) {
    throw fail("Tool output must be JSON serializable.", param);
  }
  seen.add(objectValue);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonSafe(item, param, seen);
  } else if (isRecord(value)) {
    for (const key of Object.keys(value)) assertJsonSafe(value[key], param, seen);
  } else {
    throw fail("Tool output must be JSON serializable.", param);
  }
  seen.delete(objectValue);
}

function compactJson(value: unknown, param: string): string {
  assertJsonSafe(value, param, new Set<object>());
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw fail("Tool output must be JSON serializable.", param);
  }
  if (serialized === undefined) {
    throw fail("Tool output must be JSON serializable.", param);
  }
  return serialized;
}

// ---------------------------------------------------------------------------
// Message content
// ---------------------------------------------------------------------------

function isTextPartType(partType: unknown): partType is string {
  return typeof partType === "string" && TEXT_PART_TYPES.has(partType);
}

function textParts(content: unknown, role: string, param: string): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) {
    throw fail(
      `Message content for role '${role}' must be a string or an array of content parts.`,
      param,
    );
  }
  const texts: string[] = [];
  content.forEach((part, index) => {
    const partParam = `${param}[${index}]`;
    if (!isRecord(part)) {
      throw fail("Each message content part must be an object.", partParam);
    }
    const partType = part.type;
    if (isTextPartType(partType)) {
      const text = part.text;
      if (typeof text !== "string") {
        throw fail("Text content parts require a string 'text' field.", `${partParam}.text`);
      }
      texts.push(text);
      return;
    }
    if (partType === "input_image") {
      throw fail("Image content parts are only supported in user messages.", partParam);
    }
    throw fail(`Unsupported message content part type: ${describeValue(partType)}.`, partParam);
  });
  return texts;
}

function parseImageUrl(part: JsonObject, param: string): JsonObject {
  const imageUrl = part.image_url;
  if (imageUrl === null || imageUrl === undefined) {
    if (part.file_id !== null && part.file_id !== undefined) {
      throw fail(
        "input_image with only 'file_id' is not supported; provide 'image_url'.",
        param,
      );
    }
    throw fail("input_image requires an 'image_url' field.", param);
  }
  if (typeof imageUrl === "string") {
    if (!imageUrl) {
      throw fail("input_image 'image_url' must not be empty.", `${param}.image_url`);
    }
    return { url: imageUrl };
  }
  if (isRecord(imageUrl)) {
    const url = imageUrl.url;
    if (typeof url !== "string" || !url) {
      throw fail(
        "input_image 'image_url.url' must be a non-empty string.",
        `${param}.image_url.url`,
      );
    }
    const result: JsonObject = { url };
    const detail = imageUrl.detail;
    if (detail !== null && detail !== undefined) {
      if (typeof detail !== "string") {
        throw fail(
          "input_image 'image_url.detail' must be a string.",
          `${param}.image_url.detail`,
        );
      }
      result.detail = detail;
    }
    return result;
  }
  throw fail(
    "input_image 'image_url' must be a string or an object.",
    `${param}.image_url`,
  );
}

function userContent(content: unknown, param: string): string | JsonObject[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw fail(
      "Message content for role 'user' must be a string or an array of content parts.",
      param,
    );
  }
  const texts: string[] = [];
  const elements: JsonObject[] = [];
  let hasImage = false;
  content.forEach((part, index) => {
    const partParam = `${param}[${index}]`;
    if (!isRecord(part)) {
      throw fail("Each message content part must be an object.", partParam);
    }
    const partType = part.type;
    if (isTextPartType(partType)) {
      const text = part.text;
      if (typeof text !== "string") {
        throw fail("Text content parts require a string 'text' field.", `${partParam}.text`);
      }
      texts.push(text);
      elements.push({ type: "text", text });
      return;
    }
    if (partType === "input_image") {
      elements.push({ type: "image_url", image_url: parseImageUrl(part, partParam) });
      hasImage = true;
      return;
    }
    throw fail(`Unsupported message content part type: ${describeValue(partType)}.`, partParam);
  });
  if (hasImage) return elements;
  return texts.join("\n");
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function registerTool(
  registry: ToolRegistry,
  kind: ToolKind,
  name: unknown,
  namespace: string | null,
  param: string,
): ToolTarget {
  if (typeof name !== "string" || name.length === 0) {
    throw fail("Tool 'name' must be a non-empty string.", `${param}.name`);
  }
  try {
    if (kind === "function") return registry.addFunction(name, namespace);
    return registry.addCustom(name, namespace);
  } catch {
    const namespaceInfo = namespace !== null ? ` in namespace ${describeValue(namespace)}` : "";
    throw fail(
      `Duplicate tool definition for name ${describeValue(name)}${namespaceInfo}.`,
      `${param}.name`,
      "duplicate_tool",
    );
  }
}

function functionChatTool(
  tool: JsonObject,
  registry: ToolRegistry,
  namespace: string | null,
  param: string,
): JsonObject {
  const target = registerTool(registry, "function", tool.name, namespace, param);
  const fn: JsonObject = { name: target.chatName };
  const description = tool.description;
  if (description !== null && description !== undefined) {
    if (typeof description !== "string") {
      throw fail("Tool 'description' must be a string.", `${param}.description`);
    }
    fn.description = description;
  }
  const parameters = tool.parameters;
  if (parameters === null || parameters === undefined) {
    fn.parameters = { type: "object", properties: {} };
  } else {
    if (!isRecord(parameters)) {
      throw fail("Tool 'parameters' must be a JSON object.", `${param}.parameters`);
    }
    fn.parameters = deepCopy(parameters);
  }
  const strict = tool.strict;
  if (strict !== null && strict !== undefined) {
    if (typeof strict !== "boolean") {
      throw fail("Tool 'strict' must be a boolean.", `${param}.strict`);
    }
    if (strict) fn.strict = true;
  }
  return { type: "function", function: fn };
}

function customChatTool(
  tool: JsonObject,
  registry: ToolRegistry,
  namespace: string | null,
  param: string,
): JsonObject {
  const target = registerTool(registry, "custom", tool.name, namespace, param);
  const fn: JsonObject = { name: target.chatName };
  const description = tool.description;
  if (description !== null && description !== undefined) {
    if (typeof description !== "string") {
      throw fail("Tool 'description' must be a string.", `${param}.description`);
    }
    fn.description = description;
  }
  fn.parameters = deepCopy(CUSTOM_INPUT_PARAMETERS);
  return { type: "function", function: fn };
}

function namespaceChatTools(
  tool: JsonObject,
  registry: ToolRegistry,
  param: string,
): JsonObject[] {
  const namespace = tool.name;
  if (typeof namespace !== "string" || namespace.length === 0) {
    throw fail("Namespace tool 'name' must be a non-empty string.", `${param}.name`);
  }
  const nestedTools = tool.tools;
  if (!Array.isArray(nestedTools)) {
    throw fail("Namespace tool 'tools' must be an array.", `${param}.tools`);
  }
  const result: JsonObject[] = [];
  nestedTools.forEach((nested, index) => {
    const nestedParam = `${param}.tools[${index}]`;
    if (!isRecord(nested)) {
      throw fail("Each nested tool must be an object.", nestedParam);
    }
    const nestedType = nested.type;
    if (nestedType === "function") {
      result.push(functionChatTool(nested, registry, namespace, nestedParam));
    } else if (nestedType === "custom") {
      result.push(customChatTool(nested, registry, namespace, nestedParam));
    } else {
      const nestedName = nested.name;
      const nameInfo =
        typeof nestedName === "string" && nestedName.length > 0
          ? ` (name ${describeValue(nestedName)})`
          : "";
      console.warn(
        `Ignoring unsupported nested tool type ${describeValue(nestedType)}${nameInfo} in namespace ${describeValue(namespace)}.`,
      );
    }
  });
  return result;
}

function convertTools(rawTools: unknown): { registry: ToolRegistry; chatTools: JsonObject[] } {
  const registry = new ToolRegistry();
  const chatTools: JsonObject[] = [];
  if (rawTools === null || rawTools === undefined) {
    return { registry, chatTools };
  }
  if (!Array.isArray(rawTools)) {
    throw fail("'tools' must be an array.", "tools");
  }
  rawTools.forEach((tool, index) => {
    const param = `tools[${index}]`;
    if (!isRecord(tool)) {
      throw fail("Each tool must be an object.", param);
    }
    const toolType = tool.type;
    if (toolType === "function") {
      chatTools.push(functionChatTool(tool, registry, null, param));
    } else if (toolType === "custom") {
      chatTools.push(customChatTool(tool, registry, null, param));
    } else if (toolType === "namespace") {
      chatTools.push(...namespaceChatTools(tool, registry, param));
    } else {
      console.warn(`Ignoring unsupported Responses tool type ${describeValue(toolType)}.`);
    }
  });
  return { registry, chatTools };
}

function convertToolChoice(
  rawChoice: unknown,
  registry: ToolRegistry,
  hasTools: boolean,
): string | JsonObject | null {
  if (rawChoice === null || rawChoice === undefined) return null;
  if (typeof rawChoice === "string") {
    if (!TOOL_CHOICE_STRINGS.has(rawChoice)) {
      throw fail(`Unsupported tool_choice value: ${describeValue(rawChoice)}.`, "tool_choice");
    }
    if (!hasTools) {
      if (rawChoice === "required") {
        throw fail(
          "tool_choice 'required' cannot be used when no supported tools are available.",
          "tool_choice",
        );
      }
      return null;
    }
    return rawChoice;
  }
  if (isRecord(rawChoice)) {
    const choiceType = rawChoice.type;
    if (choiceType !== "function" && choiceType !== "custom") {
      throw fail(
        `Unsupported tool_choice type: ${describeValue(choiceType)}.`,
        "tool_choice",
      );
    }
    const name = rawChoice.name;
    if (typeof name !== "string" || name.length === 0) {
      throw fail("tool_choice requires a non-empty string 'name'.", "tool_choice.name");
    }
    const namespace = rawChoice.namespace;
    if (
      namespace !== null &&
      namespace !== undefined &&
      typeof namespace !== "string"
    ) {
      throw fail("tool_choice 'namespace' must be a string.", "tool_choice.namespace");
    }
    const ns = typeof namespace === "string" && namespace !== "" ? namespace : null;
    const target = registry.find(name, ns, choiceType);
    if (target === undefined) {
      const where = ns !== null ? ` in namespace ${describeValue(ns)}` : "";
      throw fail(
        `tool_choice references unknown tool ${describeValue(name)}${where}.`,
        "tool_choice",
      );
    }
    return { type: "function", function: { name: target.chatName } };
  }
  throw fail("'tool_choice' must be a string or an object.", "tool_choice");
}

// ---------------------------------------------------------------------------
// Input items
// ---------------------------------------------------------------------------

function toolCallItem(
  item: JsonObject,
  registry: ToolRegistry,
  param: string,
  kind: ToolKind,
): JsonObject {
  const callId = item.call_id;
  if (typeof callId !== "string" || callId.length === 0) {
    throw fail("Tool call item requires a non-empty string 'call_id'.", `${param}.call_id`);
  }
  const name = item.name;
  if (typeof name !== "string" || name.length === 0) {
    throw fail("Tool call item requires a non-empty string 'name'.", `${param}.name`);
  }
  const namespace = item.namespace;
  if (
    namespace !== null &&
    namespace !== undefined &&
    typeof namespace !== "string"
  ) {
    throw fail("Tool call item 'namespace' must be a string.", `${param}.namespace`);
  }
  const ns = typeof namespace === "string" && namespace !== "" ? namespace : null;
  const chatName = registry.chatNameFor(name, ns, kind) ?? name;
  let args: string;
  if (kind === "function") {
    if (!hasOwn(item, "arguments")) {
      args = "{}";
    } else {
      const rawArguments = item.arguments;
      if (typeof rawArguments !== "string") {
        throw fail("function_call 'arguments' must be a string.", `${param}.arguments`);
      }
      args = rawArguments || "{}";
    }
  } else {
    let rawInput: unknown = "";
    if (hasOwn(item, "input")) {
      rawInput = item.input;
      if (typeof rawInput !== "string") {
        throw fail("custom_tool_call 'input' must be a string.", `${param}.input`);
      }
    }
    args = JSON.stringify({ input: rawInput });
  }
  return {
    id: callId,
    type: "function",
    function: { name: chatName, arguments: args },
  };
}

function isPureTextPart(part: unknown): part is { type: string; text: string } {
  return (
    isRecord(part) &&
    isTextPartType(part.type) &&
    typeof part.text === "string"
  );
}

function toolOutputItem(item: JsonObject, param: string): JsonObject {
  const callId = item.call_id;
  if (typeof callId !== "string" || callId.length === 0) {
    throw fail("Tool output item requires a non-empty string 'call_id'.", `${param}.call_id`);
  }
  let content: string;
  if (!hasOwn(item, "output") || item.output === undefined) {
    content = "";
  } else {
    const output = item.output;
    if (typeof output === "string") {
      content = output;
    } else if (Array.isArray(output) && output.every(isPureTextPart)) {
      // Codex sends custom_tool_call_output as a list of pure text parts;
      // extract and join the text instead of JSON-encoding the parts.
      content = output.map((part) => part.text).join("\n");
    } else {
      content = compactJson(output, `${param}.output`);
    }
  }
  return { role: "tool", tool_call_id: callId, content };
}

function buildMessages(body: JsonObject, registry: ToolRegistry): JsonObject[] {
  const systemParts: string[] = [];
  const instructions = body.instructions;
  if (instructions !== null && instructions !== undefined) {
    if (typeof instructions !== "string") {
      throw fail("'instructions' must be a string.", "instructions");
    }
    if (instructions) systemParts.push(instructions);
  }

  const messages: JsonObject[] = [];
  const pendingCalls: JsonObject[] = [];
  const flushCalls = (): void => {
    if (pendingCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: pendingCalls.splice(0, pendingCalls.length),
      });
    }
  };

  let rawInput: unknown;
  if (!hasOwn(body, "input")) {
    rawInput = [];
  } else {
    rawInput = body.input;
    if (rawInput === null || rawInput === undefined) {
      throw fail("'input' must be a string or an array of items.", "input");
    }
  }

  if (typeof rawInput === "string") {
    messages.push({ role: "user", content: rawInput });
  } else if (Array.isArray(rawInput)) {
    rawInput.forEach((item, index) => {
      const param = `input[${index}]`;
      if (!isRecord(item)) {
        throw fail("Each input item must be an object.", param);
      }
      let itemType: unknown = item.type;
      if (itemType === null || itemType === undefined) {
        itemType = hasOwn(item, "role") ? "message" : null;
      }
      if (itemType === "message") {
        flushCalls();
        const role = item.role;
        if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) {
          throw fail(`Unsupported message role: ${describeValue(role)}.`, `${param}.role`);
        }
        if (
          !hasOwn(item, "content") ||
          item.content === null ||
          item.content === undefined
        ) {
          throw fail("Message item requires a 'content' field.", `${param}.content`);
        }
        const content = item.content;
        const contentParam = `${param}.content`;
        if (role === "system" || role === "developer") {
          for (const text of textParts(content, role, contentParam)) {
            if (text) systemParts.push(text);
          }
        } else if (role === "user") {
          messages.push({ role: "user", content: userContent(content, contentParam) });
        } else {
          messages.push({
            role: "assistant",
            content: textParts(content, role, contentParam).join("\n"),
          });
        }
      } else if (itemType === "function_call" || itemType === "custom_tool_call") {
        const kind: ToolKind = itemType === "function_call" ? "function" : "custom";
        pendingCalls.push(toolCallItem(item, registry, param, kind));
      } else if (
        itemType === "function_call_output" ||
        itemType === "custom_tool_call_output"
      ) {
        flushCalls();
        messages.push(toolOutputItem(item, param));
      } else if (itemType === "reasoning") {
        // Reasoning items are not sent upstream. They still terminate a run of
        // consecutive tool-call items, per the "flush on any other item" rule.
        flushCalls();
      } else {
        throw fail(`Unsupported input item type: ${describeValue(itemType)}.`, "input");
      }
    });
  } else {
    throw fail("'input' must be a string or an array of items.", "input");
  }

  flushCalls();
  if (systemParts.length > 0) {
    messages.unshift({ role: "system", content: systemParts.join("\n\n") });
  }
  if (messages.length === 0) {
    throw fail(
      "The input did not produce any messages; provide at least one message, " +
        "tool call, or tool output.",
      "input",
    );
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Top-level parameters
// ---------------------------------------------------------------------------

function parseMaxOutputTokens(body: JsonObject): number | null {
  const value = body.max_output_tokens;
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw fail("'max_output_tokens' must be a positive integer.", "max_output_tokens");
  }
  return value;
}

function parseNumber(body: JsonObject, name: "temperature" | "top_p"): number | null {
  if (!hasOwn(body, name)) return null;
  const value = body[name];
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") {
    throw fail(`'${name}' must be a number.`, name);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw fail(`'${name}' must be a finite number.`, name);
    }
    return value;
  }
  throw fail(`'${name}' must be a number.`, name);
}

function parseResponseFormat(body: JsonObject): JsonObject | null {
  const rawText = body.text;
  if (rawText === null || rawText === undefined) return null;
  if (!isRecord(rawText)) {
    throw fail("'text' must be an object.", "text");
  }
  const rawFormat = rawText.format;
  if (rawFormat === null || rawFormat === undefined) return null;
  if (!isRecord(rawFormat)) {
    throw fail("'text.format' must be an object.", "text.format");
  }
  const formatType = rawFormat.type;
  if (formatType === "text") return null;
  if (formatType === "json_object") return { type: "json_object" };
  if (formatType === "json_schema") {
    const name = rawFormat.name;
    if (typeof name !== "string" || name.length === 0) {
      throw fail("'text.format.name' must be a non-empty string.", "text.format.name");
    }
    const schema = rawFormat.schema;
    if (!isRecord(schema)) {
      throw fail("'text.format.schema' must be a JSON object.", "text.format.schema");
    }
    const jsonSchema: JsonObject = { name, schema: deepCopy(schema) };
    const strict = rawFormat.strict;
    if (strict !== null && strict !== undefined) {
      if (typeof strict !== "boolean") {
        throw fail("'text.format.strict' must be a boolean.", "text.format.strict");
      }
      jsonSchema.strict = strict;
    }
    const description = rawFormat.description;
    if (description !== null && description !== undefined) {
      if (typeof description !== "string") {
        throw fail("'text.format.description' must be a string.", "text.format.description");
      }
      jsonSchema.description = description;
    }
    return { type: "json_schema", json_schema: jsonSchema };
  }
  throw fail(`Unsupported text.format type: ${describeValue(formatType)}.`, "text.format.type");
}

export function translateRequest(body: unknown): RequestPlan {
  if (!isRecord(body)) {
    throw fail("The request body must be a JSON object.", null);
  }

  const model = body.model;
  if (typeof model !== "string" || model.trim().length === 0) {
    throw fail("'model' is required and must be a non-empty string.", "model");
  }

  let stream: boolean;
  if (hasOwn(body, "stream")) {
    const rawStream = body.stream;
    if (typeof rawStream !== "boolean") {
      throw fail("'stream' must be a boolean.", "stream");
    }
    stream = rawStream;
  } else {
    stream = false;
  }

  for (const name of ["previous_response_id", "conversation"] as const) {
    if (isNonEmpty(body[name])) {
      throw fail(
        `'${name}' is not supported; this gateway is stateless and expects the full ` +
          "conversation in 'input' on every request.",
        name,
      );
    }
  }

  const background = body.background;
  if (background !== null && background !== undefined) {
    if (typeof background !== "boolean") {
      throw fail("'background' must be a boolean.", "background");
    }
    if (background) {
      throw fail("Background responses are not supported.", "background");
    }
  }

  const { registry, chatTools } = convertTools(body.tools);
  const hasTools = registry.size > 0;

  const messages = buildMessages(body, registry);
  const toolChoice = convertToolChoice(body.tool_choice, registry, hasTools);

  let parallelToolCalls: boolean | null = null;
  const rawParallel = body.parallel_tool_calls;
  if (rawParallel !== null && rawParallel !== undefined) {
    if (typeof rawParallel !== "boolean") {
      throw fail("'parallel_tool_calls' must be a boolean.", "parallel_tool_calls");
    }
    parallelToolCalls = rawParallel;
  }

  const maxOutputTokens = parseMaxOutputTokens(body);
  const temperature = parseNumber(body, "temperature");
  const topP = parseNumber(body, "top_p");
  const responseFormat = parseResponseFormat(body);

  const chatPayload: JsonObject = { messages };
  if (hasTools) {
    chatPayload.tools = chatTools;
    if (toolChoice !== null) chatPayload.tool_choice = toolChoice;
    if (parallelToolCalls !== null) chatPayload.parallel_tool_calls = parallelToolCalls;
  }
  if (temperature !== null) chatPayload.temperature = temperature;
  if (topP !== null) chatPayload.top_p = topP;
  if (responseFormat !== null) chatPayload.response_format = responseFormat;

  return {
    model,
    stream,
    chatPayload,
    tools: registry,
    maxOutputTokens,
    responseId: newResponseId(),
  };
}
