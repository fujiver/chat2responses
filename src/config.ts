/**
 * YAML configuration schema and loader.
 *
 * Configuration lives in one YAML file (mounted read-only into the container).
 * Every gateway setting is declared there; optional `${ENV_VAR}` placeholders
 * may be used for secret values and are expanded at load time. The gateway
 * watches the file for changes (see `src/configWatcher.ts`).
 *
 * Invalid configuration throws ConfigError with a readable message; the service
 * must refuse to start rather than run with partial configuration.
 */
import { readFileSync } from "node:fs";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z, type ZodIssue } from "zod";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL";

export interface ApiKeyConfig {
  name: string;
  key: string;
}

export interface ServerConfig {
  host: string;
  port: number;
  apiKeys: ApiKeyConfig[];
  logLevel: LogLevel;
}

export type MaxTokensField = "max_tokens" | "max_completion_tokens";
export type UpstreamApiFormat = "chat" | "responses";

export interface ChannelConfig {
  id: string;
  /** Upstream API shape: Chat Completions (translated) or Responses (passed through). */
  apiFormat: UpstreamApiFormat;
  baseUrl: string;
  apiKey: string;
  upstreamModel: string | null;
  priority: number;
  weight: number;
  enabled: boolean;
  authHeader: string;
  authPrefix: string;
  connectTimeoutSec: number;
  firstByteTimeoutSec: number;
  idleTimeoutSec: number;
  includeUsage: boolean;
  maxTokensField: MaxTokensField;
  reasoningField: string | null;
  extraHeaders: Record<string, string>;
  extraBody: Record<string, unknown>;
}

export interface ModelConfig {
  name: string;
  channels: ChannelConfig[];
}

export interface AppConfig {
  server: ServerConfig;
  models: ModelConfig[];
}

export const RESERVED_EXTRA_BODY = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "response_format",
]);

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export const LOG_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] as const;

const apiKeySchema = z
  .object({
    name: z.string().min(1),
    key: z.string().min(1),
  })
  .strict();

const serverSchema = z
  .object({
    host: z.string().min(1).default("0.0.0.0"),
    port: z.number().int().min(1).max(65535).default(18080),
    // Deprecated and ignored: downstream requests are not authenticated. Kept
    // optional so existing YAML files that still carry api_keys keep loading.
    api_keys: z.array(apiKeySchema).optional(),
    log_level: z.enum(LOG_LEVELS).default("INFO"),
  })
  .strict();

function validBaseUrl(value: string): boolean {
  const normalized = value.trim().replace(/\/+$/, "");
  return /^https?:\/\/[^\s/]+/i.test(normalized);
}

const channelSchema = z
  .object({
    id: z.string().min(1),
    api_format: z.enum(["chat", "responses"]).default("chat"),
    base_url: z.string().min(1).refine(validBaseUrl, "base_url must start with http:// or https:// and include a host"),
    api_key: z.string().default(""),
    upstream_model: z.string().nullable().optional(),
    priority: z.number().int().min(0).default(0),
    weight: z.number().int().min(1).default(1),
    enabled: z.boolean().default(true),
    auth_header: z
      .string()
      .min(1)
      .refine((value) => value.trim().length > 0, "auth_header must not be empty (use an empty api_key to disable auth)")
      .default("Authorization"),
    auth_prefix: z.string().default("Bearer "),
    connect_timeout_sec: z.number().positive().default(10),
    first_byte_timeout_sec: z.number().positive().default(60),
    idle_timeout_sec: z.number().positive().default(120),
    include_usage: z.boolean().default(true),
    max_tokens_field: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
    reasoning_field: z.string().nullable().optional(),
    extra_headers: z.record(z.string(), z.string()).default({}),
    extra_body: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const key of Object.keys(value.extra_body)) {
      if (RESERVED_EXTRA_BODY.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: `extra_body must not override protocol-controlled field '${key}'`,
          path: ["extra_body", key],
        });
      }
    }
  });

const modelSchema = z
  .object({
    name: z.string().min(1),
    channels: z.array(channelSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = value.channels.map((channel) => channel.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: "custom",
        message: `model '${value.name}': channel ids must be unique`,
        path: ["channels"],
      });
    }
    if (!value.channels.some((channel) => channel.enabled)) {
      ctx.addIssue({
        code: "custom",
        message: `model '${value.name}': at least one channel must be enabled`,
        path: ["channels"],
      });
    }
  });

const appSchema = z
  .object({
    server: serverSchema,
    models: z.array(modelSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const names = value.models.map((model) => model.name);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: "custom", message: "models names must be unique", path: ["models"] });
    }
  });

type RawChannel = z.infer<typeof channelSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Expand `${NAME}` placeholders; missing variables are a hard error. */
function expandEnv(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_PATTERN, (_match, name: string) => {
      const resolved = process.env[name];
      if (resolved === undefined) {
        throw new ConfigError(`Environment variable '${name}' referenced by the config is not set.`);
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandEnv(item)]));
  }
  return value;
}

function toChannelConfig(raw: RawChannel): ChannelConfig {
  const upstreamModel = raw.upstream_model === undefined || raw.upstream_model === null ? null : raw.upstream_model.trim() || null;
  let reasoningField: string | null;
  if (raw.reasoning_field === undefined) reasoningField = "reasoning_content";
  else if (raw.reasoning_field === null) reasoningField = null;
  else reasoningField = raw.reasoning_field.trim() || null;

  return {
    id: raw.id,
    apiFormat: raw.api_format,
    baseUrl: raw.base_url.trim().replace(/\/+$/, ""),
    apiKey: raw.api_key,
    upstreamModel,
    priority: raw.priority,
    weight: raw.weight,
    enabled: raw.enabled,
    authHeader: raw.auth_header.trim(),
    authPrefix: raw.auth_prefix,
    connectTimeoutSec: raw.connect_timeout_sec,
    firstByteTimeoutSec: raw.first_byte_timeout_sec,
    idleTimeoutSec: raw.idle_timeout_sec,
    includeUsage: raw.include_usage,
    maxTokensField: raw.max_tokens_field,
    reasoningField,
    extraHeaders: { ...raw.extra_headers },
    extraBody: { ...raw.extra_body },
  };
}

function formatIssues(issues: ZodIssue[]): string {
  return issues
    .map((issue) => {
      const location = issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>";
      return `  - ${location}: ${issue.message}`;
    })
    .join("\n");
}

/** Read, expand and validate the YAML config at `path`. */
export function loadConfig(path: string): AppConfig {
  let rawText: string;
  try {
    rawText = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`Cannot read config file '${path}': ${error instanceof Error ? error.message : String(error)}`);
  }

  let data: unknown;
  try {
    data = parseYaml(rawText);
  } catch (error) {
    const reason = error instanceof YAMLParseError ? error.message : String(error);
    throw new ConfigError(`Invalid YAML in '${path}': ${reason}`);
  }
  if (!isRecord(data)) {
    throw new ConfigError(`Config file '${path}' must contain a YAML mapping at the top level.`);
  }

  const expanded = expandEnv(data);
  const result = appSchema.safeParse(expanded);
  if (!result.success) {
    throw new ConfigError(`Invalid configuration:\n${formatIssues(result.error.issues)}`);
  }

  const parsed = result.data;
  return {
    server: {
      host: parsed.server.host,
      port: parsed.server.port,
      apiKeys: (parsed.server.api_keys ?? []).map((item) => ({ name: item.name, key: item.key })),
      logLevel: parsed.server.log_level,
    },
    models: parsed.models.map((model) => ({
      name: model.name,
      channels: model.channels.map(toChannelConfig),
    })),
  };
}

/** Return the configured model by downstream name. */
export function findModel(config: AppConfig, name: string): ModelConfig | undefined {
  return config.models.find((model) => model.name === name);
}
