#!/usr/bin/env node
/**
 * Real Codex CLI end-to-end runner for chat2responses (TypeScript).
 *
 * Two modes
 * ---------
 * Local (default)
 *     Starts the standalone mock Chat SSE upstream and a local gateway
 *     (`node <tsx cli> src/index.ts --config <temp YAML>`), then runs
 *     `codex exec` against the gateway using a temporary `CODEX_HOME`.
 *
 * External gateway (`--gateway-url URL`)
 *     Only starts the mock upstream (listens on 0.0.0.0 by default, port 18090
 *     by default) and runs Codex against the already running gateway. The
 *     external gateway's config must point one of its channels at the mock,
 *     e.g. `http://host.docker.internal:18090/v1`. The runner never touches the
 *     real `~/.codex`: Codex always runs with `CODEX_HOME` pointing into a temp
 *     directory.
 *
 * Exit codes: 0 on PASS or when Codex is unavailable / a scenario is not
 * applicable (prints a clear `SKIP:` line); 1 on failure (prints actionable
 * diagnostics); 2 on CLI usage errors. Run `--help` for options.
 */
import {
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import {
  CUSTOM_RESULT_MARKER,
  FINAL_TEXT,
  SCENARIOS,
  UNAVAILABLE_TEXT,
  type Scenario,
} from "./mockChatUpstream.js";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(E2E_DIR, "..", "..");
const MOCK_SCRIPT = path.join(E2E_DIR, "mockChatUpstream.ts");
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const GATEWAY_ENTRY = path.join(REPO_ROOT, "src", "index.ts");

const UPSTREAM_MODEL = "e2e-mock-model";
const DEFAULT_MODEL = "gpt-5.1-codex-mini";
const NAMESPACE_UNAVAILABLE_TEXT = UNAVAILABLE_TEXT.namespace_tool;

const PROMPTS: Record<Scenario, string> = {
  text: "Reply with exactly the single token E2E_TEXT_OK and nothing else.",
  function_tool:
    "Run `echo e2e` with your shell tool, then reply with exactly E2E_FUNCTION_TOOL_OK.",
  namespace_tool:
    "Call the get_goal tool from the goals namespace, then reply with exactly E2E_NAMESPACE_TOOL_OK.",
  mixed:
    "Call a goal tool first, then run `echo e2e` with your shell tool, then reply with exactly E2E_MIXED_OK.",
  custom_tool:
    'Use your exec tool to run text("E2E_CUSTOM_OK"), then reply with exactly E2E_CUSTOM_TOOL_OK.',
};

// Responses/Codex-only top-level fields that must never appear in the Chat
// Completions request the gateway sends upstream.
const FORBIDDEN_CHAT_TOP_LEVEL = new Set([
  "input",
  "instructions",
  "store",
  "include",
  "reasoning",
  "prompt_cache_key",
  "client_metadata",
  "metadata",
  "truncation",
  "text",
  "previous_response_id",
  "conversation",
  "background",
  "max_output_tokens",
  "safety_identifier",
  "service_tier",
  "prompt_cache_retention",
]);
const FORBIDDEN_UPSTREAM_HEADERS = new Set([
  "originator",
  "session-id",
  "thread-id",
  "x-client-request-id",
  "x-codex-turn-metadata",
]);
const CHAT_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Scenario cannot be exercised in this environment (reported as SKIP, exit 0). */
export class SkipRun extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkipRun";
  }
}

/** Something did not behave as expected (reported with diagnostics, exit 1). */
export class E2EFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "E2EFailure";
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function tailText(text: string, limit = 3000): string {
  if (text.length <= limit) return text;
  return `...${text.slice(-limit)}`;
}

function tail(pathname: string, limit = 3000): string {
  try {
    return tailText(readFileSync(pathname, "utf8"), limit);
  } catch {
    return "<missing>";
  }
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
}

function isFile(pathname: string): boolean {
  try {
    return statSync(pathname).isFile();
  } catch {
    return false;
  }
}

function looksLikeJsonPartArray(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[")) return false;
  try {
    return Array.isArray(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

/** Resolve a candidate the way `shutil.which` would (including PATHEXT on Windows). */
function which(command: string): string | null {
  if (command.length === 0) return null;
  const hasSeparator =
    command.includes("/") || command.includes("\\") || /^[A-Za-z]:/.test(command);
  if (hasSeparator) {
    return isFile(command) ? path.resolve(command) : null;
  }
  const pathEnv = process.env.PATH ?? "";
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter((extension) => extension.length > 0)
      : [""];
  const hasExtension = path.extname(command).length > 0;
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.replace(/^"|"$/g, "").trim();
    if (dir.length === 0) continue;
    const base = path.join(dir, command);
    if (isFile(base)) return base;
    if (process.platform === "win32" && !hasExtension) {
      for (const extension of extensions) {
        const candidate = `${base}${extension}`;
        if (isFile(candidate)) return candidate;
        const lower = `${base}${extension.toLowerCase()}`;
        if (isFile(lower)) return lower;
      }
    }
  }
  return null;
}

/**
 * Codex executable lookup order: `--codex-bin`, then `$CODEX_BIN`, then
 * `codex` on PATH. Returns an absolute path or null.
 */
export function resolveCodexBin(cliValue: string | null | undefined): string | null {
  const candidates: string[] = [];
  if (cliValue !== null && cliValue !== undefined && cliValue.length > 0) {
    candidates.push(cliValue);
  }
  const envValue = process.env.CODEX_BIN;
  if (envValue !== undefined && envValue.length > 0) candidates.push(envValue);
  for (const candidate of candidates) {
    const resolved = which(candidate);
    if (resolved !== null) return resolved;
  }
  return which("codex");
}

// ---------------------------------------------------------------------------
// Process and HTTP readiness helpers
// ---------------------------------------------------------------------------

interface ManagedProcess {
  name: string;
  child: ChildProcess;
  logPath: string;
  spawnError: Error | null;
}

function hasExited(managed: ManagedProcess): boolean {
  return (
    managed.spawnError !== null ||
    managed.child.exitCode !== null ||
    managed.child.signalCode !== null
  );
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolveExit) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: boolean): void => {
      if (timer !== undefined) clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      resolveExit(value);
    };
    const onExit = (): void => finish(true);
    const onError = (): void => finish(true);
    child.once("exit", onExit);
    child.once("error", onError);
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

function forceKillTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // best effort
      }
    }
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // best effort
  }
}

class Processes {
  private readonly entries: ManagedProcess[] = [];

  start(
    name: string,
    command: string,
    args: string[],
    logPath: string,
    options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
  ): ManagedProcess {
    mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = openSync(logPath, "w");
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: options.cwd ?? REPO_ROOT,
        env: options.env ?? process.env,
        stdio: ["ignore", fd, fd],
        windowsHide: true,
      });
    } finally {
      closeSync(fd);
    }
    const entry: ManagedProcess = { name, child, logPath, spawnError: null };
    child.on("error", (error) => {
      entry.spawnError = error;
    });
    this.entries.push(entry);
    return entry;
  }

  async stopAll(): Promise<void> {
    for (const entry of [...this.entries].reverse()) {
      if (hasExited(entry)) continue;
      try {
        entry.child.kill();
      } catch {
        // best effort
      }
      const exited = await waitForExit(entry.child, 8000);
      if (!exited) {
        forceKillTree(entry.child);
        await waitForExit(entry.child, 5000);
      }
    }
    this.entries.length = 0;
  }
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once("error", (error) => {
      rejectPort(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        rejectPort(new Error("could not allocate a free TCP port"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) rejectPort(error);
        else resolvePort(port);
      });
    });
  });
}

async function waitHttp(
  url: string,
  timeoutSec: number,
  proc?: ManagedProcess,
): Promise<void> {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    if (proc !== undefined && hasExited(proc)) {
      const code = proc.child.exitCode;
      const signal = proc.child.signalCode;
      const spawnError = proc.spawnError?.message ?? "none";
      throw new E2EFailure(
        `process '${proc.name}' exited (code=${String(code)}, signal=${String(signal)}, spawn_error=${spawnError}) ` +
          `before ${url} became ready; log tail:\n${tail(proc.logPath)}`,
      );
    }
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(1000),
        headers: { connection: "close" },
      });
      await response.arrayBuffer().catch(() => undefined);
      if (response.status === 200) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new E2EFailure(
    `timed out waiting for ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

// ---------------------------------------------------------------------------
// Generated configs
// ---------------------------------------------------------------------------

function writeGatewayConfig(
  configPath: string,
  options: {
    gatewayPort: number;
    gatewayApiKey: string;
    mockPort: number;
    mockApiKey: string;
    model: string;
  },
): void {
  const config = {
    server: {
      host: "127.0.0.1",
      port: options.gatewayPort,
      log_level: "INFO",
      api_keys: [{ name: "e2e-codex", key: options.gatewayApiKey }],
    },
    models: [
      {
        name: options.model,
        channels: [
          {
            id: "mock",
            base_url: `http://127.0.0.1:${options.mockPort}/v1`,
            api_key: options.mockApiKey,
            upstream_model: UPSTREAM_MODEL,
            priority: 0,
            weight: 1,
            enabled: true,
            auth_header: "Authorization",
            auth_prefix: "Bearer ",
            connect_timeout_sec: 5,
            first_byte_timeout_sec: 30,
            idle_timeout_sec: 120,
            include_usage: true,
            max_tokens_field: "max_tokens",
            reasoning_field: "reasoning_content",
            extra_headers: {},
            extra_body: {},
          },
        ],
      },
    ],
  };
  writeFileSync(configPath, stringifyYaml(config, { lineWidth: 0 }), "utf8");
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function writeCodexConfig(
  configPath: string,
  options: {
    model: string;
    baseUrl: string;
    envKey: string;
    modelCatalog: string | null;
  },
): void {
  const lines = [
    "# Generated by tests/e2e/runCodexE2e.ts for a temporary CODEX_HOME only.",
    `model = ${tomlString(options.model)}`,
    'model_provider = "chat2responses_e2e"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
  ];
  if (options.modelCatalog !== null) {
    lines.push(`model_catalog_json = ${tomlString(options.modelCatalog)}`);
  }
  lines.push(
    "",
    "[model_providers.chat2responses_e2e]",
    'name = "chat2responses e2e"',
    `base_url = ${tomlString(options.baseUrl)}`,
    `env_key = ${tomlString(options.envKey)}`,
    'wire_api = "responses"',
    "",
  );
  writeFileSync(configPath, lines.join("\n"), "utf8");
}

// ---------------------------------------------------------------------------
// Record validation
// ---------------------------------------------------------------------------

function readRecords(recordFile: string): JsonObject[] {
  if (!existsSync(recordFile)) return [];
  const records: JsonObject[] = [];
  for (const line of readFileSync(recordFile, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (isRecord(value)) records.push(value);
    } catch {
      // ignore a torn/partial line
    }
  }
  return records;
}

export interface ValidateRecordsOptions {
  finalText: string;
  mockApiKey: string;
  expectedUpstreamModel: string | null;
}

/**
 * Validate the Chat requests the gateway sent to the mock; returns a summary
 * string. Throws SkipRun when the scenario could not be exercised and
 * E2EFailure when the gateway/Codex behaved incorrectly.
 */
export function validateRecords(
  records: JsonObject[],
  scenario: Scenario,
  options: ValidateRecordsOptions,
): string {
  if (records.length === 0) {
    throw new E2EFailure(
      "mock upstream received no Chat requests: the gateway never reached the mock. " +
        "Check the channel base_url and the gateway log.",
    );
  }

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const action = String(record.action ?? "");
    if (
      action === "bad_request" ||
      action === "auth_failed" ||
      action === "body_too_large" ||
      action.startsWith("scenario_error")
    ) {
      throw new E2EFailure(
        `mock upstream rejected request #${index}: action=${JSON.stringify(action)}`,
      );
    }
    const rawHeaders = isRecord(record.headers) ? record.headers : {};
    const headers: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
      headers[key.toLowerCase()] = value;
    }
    const body = record.body;
    if (!isRecord(body)) {
      throw new E2EFailure(
        `request #${index}: body is not a JSON object: ${truncate(JSON.stringify(body), 500)}`,
      );
    }
    const leaked = Object.keys(body)
      .filter((key) => FORBIDDEN_CHAT_TOP_LEVEL.has(key))
      .sort();
    if (leaked.length > 0) {
      throw new E2EFailure(
        `request #${index}: Codex/Responses-only fields leaked to the Chat upstream: ${JSON.stringify(leaked)}`,
      );
    }
    const messages = body.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new E2EFailure(`request #${index}: Chat request has no messages`);
    }
    if (body.stream !== true) {
      throw new E2EFailure(
        `request #${index}: gateway must call the Chat upstream with stream=true`,
      );
    }
    if (
      options.expectedUpstreamModel !== null &&
      body.model !== options.expectedUpstreamModel
    ) {
      throw new E2EFailure(
        `request #${index}: upstream model is ${JSON.stringify(body.model)}, expected ${JSON.stringify(options.expectedUpstreamModel)}`,
      );
    }
    if (headers.authorization !== `Bearer ${options.mockApiKey}`) {
      throw new E2EFailure(
        `request #${index}: upstream Authorization header does not carry the configured mock key ` +
          `(got ${JSON.stringify(headers.authorization)})`,
      );
    }
    if (headers.accept !== "text/event-stream") {
      throw new E2EFailure(
        `request #${index}: upstream Accept header is ${JSON.stringify(headers.accept)}`,
      );
    }
    const leakedHeaders = Object.keys(headers)
      .filter(
        (key) =>
          key.startsWith("x-codex") || FORBIDDEN_UPSTREAM_HEADERS.has(key),
      )
      .sort();
    if (leakedHeaders.length > 0) {
      throw new E2EFailure(
        `request #${index}: Codex client headers leaked upstream: ${JSON.stringify(leakedHeaders)}`,
      );
    }

    const rawTools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = new Set<string>();
    for (const tool of rawTools) {
      if (
        !isRecord(tool) ||
        tool.type !== "function" ||
        !isRecord(tool.function)
      ) {
        throw new E2EFailure(
          `request #${index}: unexpected tool shape sent to Chat upstream: ${truncate(JSON.stringify(tool), 500)}`,
        );
      }
      if (Object.hasOwn(tool, "namespace") || Object.hasOwn(tool.function, "namespace")) {
        throw new E2EFailure(
          `request #${index}: Chat tool still carries a namespace field: ${truncate(JSON.stringify(tool), 500)}`,
        );
      }
      const name = tool.function.name;
      if (typeof name !== "string" || !CHAT_TOOL_NAME_RE.test(name)) {
        throw new E2EFailure(
          `request #${index}: invalid flattened Chat tool name ${JSON.stringify(name)}`,
        );
      }
      toolNames.add(name);
    }

    const callIds = new Set<string>();
    for (const message of messages) {
      if (!isRecord(message)) {
        throw new E2EFailure(
          `request #${index}: non-object message in Chat request`,
        );
      }
      const role = message.role;
      if (
        role !== "system" &&
        role !== "user" &&
        role !== "assistant" &&
        role !== "tool"
      ) {
        throw new E2EFailure(
          `request #${index}: unexpected Chat message role ${JSON.stringify(role)}`,
        );
      }
      if (role === "assistant") {
        const toolCalls = Array.isArray(message.tool_calls)
          ? message.tool_calls
          : [];
        for (const call of toolCalls) {
          if (!isRecord(call) || call.type !== "function") {
            throw new E2EFailure(
              `request #${index}: unexpected assistant tool_call shape: ${truncate(JSON.stringify(call), 500)}`,
            );
          }
          const functionTool = isRecord(call.function) ? call.function : {};
          const name = functionTool.name;
          if (typeof name !== "string" || !CHAT_TOOL_NAME_RE.test(name)) {
            throw new E2EFailure(
              `request #${index}: invalid tool_call.function.name ${JSON.stringify(name)}`,
            );
          }
          const toolArguments = functionTool.arguments;
          if (typeof toolArguments !== "string") {
            throw new E2EFailure(
              `request #${index}: tool_call arguments must be a JSON string`,
            );
          }
          if (call.id) callIds.add(String(call.id));
          if (toolNames.size > 0 && !toolNames.has(name)) {
            throw new E2EFailure(
              `request #${index}: assistant tool_call name ${JSON.stringify(name)} is not among the ` +
                `declared tools ${JSON.stringify([...toolNames].sort())}`,
            );
          }
        }
      } else if (role === "tool") {
        const toolCallId = message.tool_call_id;
        if (
          !toolCallId ||
          typeof toolCallId !== "string" ||
          !callIds.has(toolCallId)
        ) {
          throw new E2EFailure(
            `request #${index}: role=tool message has tool_call_id ${JSON.stringify(toolCallId)} ` +
              "with no matching assistant tool_call",
          );
        }
        const content = message.content;
        if (typeof content !== "string") {
          throw new E2EFailure(
            `request #${index}: role=tool content must be a string`,
          );
        }
        if (scenario === "custom_tool" && looksLikeJsonPartArray(content)) {
          throw new E2EFailure(
            `request #${index}: custom_tool role=tool content is a JSON part array instead of plain text: ${truncate(content, 300)}`,
          );
        }
      }
    }
  }

  const actions = records.map((record) => String(record.action ?? ""));
  const lastRecord = records[records.length - 1];
  const lastBody = isRecord(lastRecord.body) ? lastRecord.body : {};
  const lastMessages = Array.isArray(lastBody.messages)
    ? lastBody.messages.filter(isRecord)
    : [];
  const lastToolMessages = lastMessages.filter(
    (message) => message.role === "tool",
  );
  const lastAssistantCalls = lastMessages
    .filter((message) => message.role === "assistant")
    .flatMap((message) =>
      Array.isArray(message.tool_calls)
        ? message.tool_calls.filter(isRecord)
        : [],
    );
  const expectedText = FINAL_TEXT[scenario];

  if (!options.finalText.includes(expectedText)) {
    if (
      scenario === "custom_tool" &&
      actions.some((action) => action.startsWith("custom_tool_result_"))
    ) {
      const invalid = records.filter(
        (record) =>
          typeof record.action === "string" &&
          record.action.startsWith("custom_tool_result_"),
      );
      const details = invalid
        .map(
          (record) =>
            `action=${JSON.stringify(record.action)} note=${JSON.stringify(record.note ?? null)}`,
        )
        .join("; ");
      throw new E2EFailure(
        `custom tool result did not pass the mock's plain-text/marker checks (${details}); ` +
          `final message: ${JSON.stringify(options.finalText)}`,
      );
    }
    if (
      scenario === "namespace_tool" &&
      (actions.includes("namespace_tool_unavailable") ||
        options.finalText.includes(NAMESPACE_UNAVAILABLE_TEXT))
    ) {
      throw new SkipRun(
        "Codex did not expose any namespace tool (flattened name containing '__') in its /v1/responses tools; " +
          "cannot exercise the namespace_tool scenario with this Codex build/profile. " +
          "This is an environment/tool-surface limitation, not a gateway failure.",
      );
    }
    if (
      scenario === "custom_tool" &&
      (actions.includes("skip") ||
        options.finalText.includes(UNAVAILABLE_TEXT.custom_tool))
    ) {
      throw new SkipRun(
        "Codex did not expose a custom tool (e.g. the 'exec' custom tool) in its /v1/responses tools; " +
          "pass --model-catalog PATH with a model catalog that enables custom tools " +
          "(and a matching --model) to exercise custom_tool. " +
          "This is an environment/tool-surface limitation, not a gateway failure.",
      );
    }
    throw new E2EFailure(
      `final message does not contain the expected marker ${JSON.stringify(expectedText)}; ` +
        `actual final message: ${JSON.stringify(options.finalText)}`,
    );
  }

  if (
    scenario === "function_tool" ||
    scenario === "namespace_tool" ||
    scenario === "mixed" ||
    scenario === "custom_tool"
  ) {
    const toolCallsMade = actions.filter((action) =>
      action.startsWith("tool_call:"),
    );
    if (toolCallsMade.length === 0) {
      throw new E2EFailure(
        `Codex never completed a tool-call round trip; mock actions: ${JSON.stringify(actions)}`,
      );
    }
    const calledNames = toolCallsMade.map((action) =>
      action.slice("tool_call:".length),
    );
    if (
      scenario === "function_tool" &&
      !calledNames.some((name) => !name.includes("__"))
    ) {
      throw new E2EFailure(
        `expected a non-namespaced function tool call, got: ${JSON.stringify(calledNames)}`,
      );
    }
    if (
      scenario === "namespace_tool" &&
      !calledNames.some((name) => name.includes("__"))
    ) {
      throw new E2EFailure(
        `expected a flattened namespace tool call (name containing '__'), got: ${JSON.stringify(calledNames)}`,
      );
    }
    if (actions[actions.length - 1] !== "final_text") {
      throw new E2EFailure(
        `last mock action was ${JSON.stringify(actions[actions.length - 1])}, expected final_text; actions=${JSON.stringify(actions)}`,
      );
    }
    if (lastToolMessages.length === 0) {
      throw new E2EFailure(
        "final Codex turn did not include the role=tool tool result for the mock",
      );
    }
    if (lastAssistantCalls.length === 0) {
      throw new E2EFailure(
        "final Codex turn did not include the assistant tool_calls history for the mock",
      );
    }
    if (
      !lastToolMessages.some(
        (message) =>
          typeof message.content === "string" && message.content.length > 0,
      )
    ) {
      throw new E2EFailure(
        "role=tool message forwarded to the mock has empty content",
      );
    }
    if (scenario === "namespace_tool") {
      const calledInLast = new Set(
        lastAssistantCalls.map((call) => {
          const functionTool = isRecord(call.function) ? call.function : {};
          return functionTool.name;
        }),
      );
      if (
        ![...calledInLast].some(
          (name) => typeof name === "string" && name.includes("__"),
        )
      ) {
        throw new E2EFailure(
          `assistant.tool_calls did not use the flattened namespace name: ${JSON.stringify([...calledInLast])}`,
        );
      }
    }
    if (scenario === "custom_tool") {
      const assistantNames = lastAssistantCalls.map((call) => {
        const functionTool = isRecord(call.function) ? call.function : {};
        return typeof functionTool.name === "string" ? functionTool.name : null;
      });
      const customToolNames = new Set(calledNames);
      if (
        !assistantNames.some(
          (name) => name !== null && customToolNames.has(name),
        )
      ) {
        throw new E2EFailure(
          `assistant.tool_calls in the final turn did not use the custom tool call name: ` +
            `calls=${JSON.stringify(assistantNames)} mock_custom_tools=${JSON.stringify([...customToolNames])}`,
        );
      }
      for (const message of lastToolMessages) {
        if (typeof message.content !== "string") {
          throw new E2EFailure(
            "custom_tool role=tool content must be a plain string",
          );
        }
        if (looksLikeJsonPartArray(message.content)) {
          throw new E2EFailure(
            `custom_tool role=tool content is a JSON part array instead of plain text: ${truncate(message.content, 300)}`,
          );
        }
      }
      if (
        !lastToolMessages.some(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes(CUSTOM_RESULT_MARKER),
        )
      ) {
        const previews = lastToolMessages.map((message) =>
          typeof message.content === "string"
            ? message.content.slice(0, 200)
            : String(message.content),
        );
        throw new E2EFailure(
          `custom_tool role=tool content does not contain ${CUSTOM_RESULT_MARKER}; got: ${JSON.stringify(previews)}`,
        );
      }
    }
  } else if (actions[actions.length - 1] !== "final_text") {
    throw new E2EFailure(
      `last mock action was ${JSON.stringify(actions[actions.length - 1])}, expected final_text; actions=${JSON.stringify(actions)}`,
    );
  }

  return (
    `actions=${JSON.stringify(actions)} requests=${records.length} final_text=${JSON.stringify(options.finalText)} ` +
    `last_turn_tool_messages=${lastToolMessages.length}`
  );
}

// ---------------------------------------------------------------------------
// Codex execution
// ---------------------------------------------------------------------------

interface CodexRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCodex(
  codexBin: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutSec: number;
  },
): Promise<CodexRunResult> {
  return new Promise<CodexRunResult>((resolveRun, rejectRun) => {
    let child: ChildProcess;
    try {
      child = spawn(codexBin, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectRun(
        new E2EFailure(`failed to start Codex (${codexBin}): ${errorMessage(error)}`),
      );
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // best effort
      }
      killTimer = setTimeout(() => {
        forceKillTree(child);
      }, 2000);
      killTimer.unref?.();
    }, options.timeoutSec * 1000);

    const cleanup = (): void => {
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
    };

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRun(
        new E2EFailure(`failed to start Codex (${codexBin}): ${error.message}`),
      );
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (timedOut) {
        rejectRun(
          new E2EFailure(
            `Codex timed out after ${options.timeoutSec}s; stdout tail:\n${tailText(stdout, 2000)}\n` +
              `stderr tail:\n${tailText(stderr, 2000)}`,
          ),
        );
        return;
      }
      resolveRun({ code: code ?? (signal !== null ? 1 : 0), stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// CLI options
// ---------------------------------------------------------------------------

export interface RunnerOptions {
  scenario: Scenario;
  gatewayUrl: string | null;
  gatewayApiKey: string;
  gatewayEnvKey: string;
  model: string;
  modelCatalog: string | null;
  codexBin: string | null;
  mockHost: string | null;
  mockPort: number | null;
  mockApiKey: string;
  timeout: number;
  startupTimeout: number;
  workdir: string | null;
  prompt: string | null;
  keepTemp: boolean;
}

const USAGE = `Usage: npx tsx tests/e2e/runCodexE2e.ts [options]

Run real Codex CLI against chat2responses (local gateway by default, or an
already running gateway with --gateway-url).

Options:
  --scenario NAME          ${SCENARIOS.join(" | ")} (default: text)
  --gateway-url URL        use an already running gateway at this base URL
                           (only the mock upstream is started; mock defaults to
                           0.0.0.0:18090 and must be reachable from the gateway)
  --gateway-api-key KEY    placeholder injected into Codex's env and the temp YAML's
                           legacy api_keys; the gateway does not validate it
                           (default: $E2E_GATEWAY_API_KEY or sk-local-change-me)
  --gateway-env-key NAME   env var Codex reads that placeholder from (default: GATEWAY_API_KEY)
  --model MODEL            model name passed to Codex and the temp gateway config
                           (default: ${DEFAULT_MODEL})
  --model-catalog PATH     write model_catalog_json = PATH into the temp
                           CODEX_HOME/config.toml (needed for custom_tool)
  --codex-bin PATH         Codex executable (default: $CODEX_BIN, then codex on PATH)
  --mock-host HOST         mock bind address (local default 127.0.0.1; external default 0.0.0.0)
  --mock-port PORT         mock port (local default free port; external default 18090)
  --mock-api-key KEY       upstream key configured on mock and gateway channel
                           (default: sk-mock-upstream-key)
  --timeout SECONDS        Codex run timeout (default: 180)
  --startup-timeout SEC    mock/gateway readiness timeout (default: 30)
  --workdir DIR            Codex working directory (default: empty temp dir)
  --prompt TEXT            override the scenario prompt
  --keep-temp              keep the temp CODEX_HOME/log directory even on success
  -h, --help               show this help`;

function parseInteger(name: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(
      `${name} must be a non-negative integer, got ${JSON.stringify(value)}`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} is out of range: ${JSON.stringify(value)}`);
  }
  return parsed;
}

function parsePositiveSeconds(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `${name} must be a positive number of seconds, got ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

/** Parse runner CLI arguments; returns null when help was requested. */
export function parseRunnerArgs(argv: string[]): RunnerOptions | null {
  const options: RunnerOptions = {
    scenario: "text",
    gatewayUrl: null,
    gatewayApiKey: process.env.E2E_GATEWAY_API_KEY ?? "sk-local-change-me",
    gatewayEnvKey: "GATEWAY_API_KEY",
    model: DEFAULT_MODEL,
    modelCatalog: null,
    codexBin: null,
    mockHost: null,
    mockPort: null,
    mockApiKey: "sk-mock-upstream-key",
    timeout: 180,
    startupTimeout: 30,
    workdir: null,
    prompt: null,
    keepTemp: false,
  };

  const takeValue = (
    name: string,
    inline: string | null,
    index: number,
  ): [string, number] => {
    const value = inline ?? argv[index + 1];
    if (value === undefined) throw new Error(`missing value for ${name}`);
    return [value, inline === null ? index + 1 : index];
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "-h" || raw === "--help") return null;
    if (!raw.startsWith("--")) throw new Error(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const name = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? null : raw.slice(eq + 1);
    let value: string;
    switch (name) {
      case "--scenario":
        [value, index] = takeValue(name, inline, index);
        if (!SCENARIOS.includes(value as Scenario)) {
          throw new Error(
            `unknown scenario ${JSON.stringify(value)} (choose from ${SCENARIOS.join(", ")})`,
          );
        }
        options.scenario = value as Scenario;
        break;
      case "--gateway-url":
        [value, index] = takeValue(name, inline, index);
        if (value.trim().length === 0) {
          throw new Error("--gateway-url must not be empty");
        }
        options.gatewayUrl = value;
        break;
      case "--gateway-api-key":
        [value, index] = takeValue(name, inline, index);
        options.gatewayApiKey = value;
        break;
      case "--gateway-env-key":
        [value, index] = takeValue(name, inline, index);
        if (value.length === 0) throw new Error("--gateway-env-key must not be empty");
        options.gatewayEnvKey = value;
        break;
      case "--model":
        [value, index] = takeValue(name, inline, index);
        if (value.length === 0) throw new Error("--model must not be empty");
        options.model = value;
        break;
      case "--model-catalog":
        [value, index] = takeValue(name, inline, index);
        if (value.length === 0) throw new Error("--model-catalog must not be empty");
        options.modelCatalog = value;
        break;
      case "--codex-bin":
        [value, index] = takeValue(name, inline, index);
        options.codexBin = value.length > 0 ? value : null;
        break;
      case "--mock-host":
        [value, index] = takeValue(name, inline, index);
        if (value.trim().length === 0) throw new Error("--mock-host must not be empty");
        options.mockHost = value;
        break;
      case "--mock-port":
        [value, index] = takeValue(name, inline, index);
        options.mockPort = parseInteger(name, value);
        if (options.mockPort > 65535) {
          throw new Error(`--mock-port must be between 0 and 65535, got ${options.mockPort}`);
        }
        break;
      case "--mock-api-key":
        [value, index] = takeValue(name, inline, index);
        options.mockApiKey = value;
        break;
      case "--timeout":
        [value, index] = takeValue(name, inline, index);
        options.timeout = parsePositiveSeconds(name, value);
        break;
      case "--startup-timeout":
        [value, index] = takeValue(name, inline, index);
        options.startupTimeout = parsePositiveSeconds(name, value);
        break;
      case "--workdir":
        [value, index] = takeValue(name, inline, index);
        if (value.length === 0) throw new Error("--workdir must not be empty");
        options.workdir = value;
        break;
      case "--prompt":
        [value, index] = takeValue(name, inline, index);
        options.prompt = value;
        break;
      case "--keep-temp":
        if (inline !== null) {
          throw new Error("--keep-temp does not take a value");
        }
        options.keepTemp = true;
        break;
      default:
        throw new Error(`unrecognized argument: ${raw}`);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------

export async function runRunner(options: RunnerOptions): Promise<number> {
  const codexBin = resolveCodexBin(options.codexBin);
  if (codexBin === null) {
    console.log(
      "SKIP: Codex CLI not found (looked at --codex-bin, $CODEX_BIN and 'codex' on PATH).\n" +
        "      Install Codex or point CODEX_BIN at the binary, e.g.\n" +
        "      CODEX_BIN=C:\\Users\\Administrator\\AppData\\Local\\OpenAI\\Codex\\bin\\<hash>\\codex.exe",
    );
    return 0;
  }

  let modelCatalog: string | null = null;
  if (options.modelCatalog !== null) {
    modelCatalog = path.resolve(options.modelCatalog);
    if (!isFile(modelCatalog)) {
      console.log(
        `FAIL scenario=${options.scenario}: --model-catalog ${JSON.stringify(modelCatalog)} does not exist or is not a file`,
      );
      return 1;
    }
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), "chat2responses_e2e_"));
  const procs = new Processes();
  const logPaths = new Map<string, string>();
  const recordsPath = path.join(tempDir, "mock_chat_requests.jsonl");
  const codexHome = path.join(tempDir, "codex_home");
  const workdir = options.workdir
    ? path.resolve(options.workdir)
    : path.join(tempDir, "workdir");
  const lastMessagePath = path.join(tempDir, "last_message.txt");
  const external = options.gatewayUrl !== null;

  let codexResult: CodexRunResult | null = null;
  let exitCode = 1;
  let summary = "";

  try {
    mkdirSync(workdir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });

    let gatewayUrl: string;
    let mockHost: string;
    let mockPort: number;
    if (external) {
      gatewayUrl = (options.gatewayUrl as string).replace(/\/+$/, "");
      mockHost = options.mockHost ?? "0.0.0.0";
      mockPort = options.mockPort ?? 18090;
    } else {
      mockHost = options.mockHost ?? "127.0.0.1";
      mockPort = options.mockPort ?? (await freePort());
      const gatewayPort = await freePort();
      gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
    }

    if (!existsSync(TSX_CLI)) {
      throw new E2EFailure(
        `tsx CLI not found at ${TSX_CLI}; run 'npm install' in ${REPO_ROOT} first`,
      );
    }

    const mockLog = path.join(tempDir, "mock.log");
    logPaths.set("mock", mockLog);
    const mockProc = procs.start(
      "mock",
      process.execPath,
      [
        TSX_CLI,
        MOCK_SCRIPT,
        "--host",
        mockHost,
        "--port",
        String(mockPort),
        "--scenario",
        options.scenario,
        "--record-file",
        recordsPath,
        "--api-key",
        options.mockApiKey,
      ],
      mockLog,
      { cwd: REPO_ROOT },
    );
    await waitHttp(
      `http://127.0.0.1:${mockPort}/healthz`,
      options.startupTimeout,
      mockProc,
    );

    if (external) {
      console.log(
        `[runner] external gateway mode: mock is listening on ${mockHost}:${mockPort}; the running gateway ` +
          `channel base_url must point here (e.g. http://host.docker.internal:${mockPort}/v1)`,
      );
      await waitHttp(`${gatewayUrl}/healthz`, 10);
    } else {
      if (!existsSync(GATEWAY_ENTRY)) {
        throw new E2EFailure(
          `gateway entry not found at ${GATEWAY_ENTRY} (local mode needs the TypeScript backend sources)`,
        );
      }
      const gatewayPort = Number(new URL(gatewayUrl).port);
      const gatewayConfig = path.join(tempDir, "gateway.yaml");
      writeGatewayConfig(gatewayConfig, {
        gatewayPort,
        gatewayApiKey: options.gatewayApiKey,
        mockPort,
        mockApiKey: options.mockApiKey,
        model: options.model,
      });
      const gatewayLog = path.join(tempDir, "gateway.log");
      logPaths.set("gateway", gatewayLog);
      const gatewayProc = procs.start(
        "gateway",
        process.execPath,
        [TSX_CLI, GATEWAY_ENTRY, "--config", gatewayConfig],
        gatewayLog,
        { cwd: REPO_ROOT, env: process.env },
      );
      await waitHttp(`${gatewayUrl}/healthz`, options.startupTimeout, gatewayProc);
    }
    console.log(`[runner] gateway ready at ${gatewayUrl}`);

    writeCodexConfig(path.join(codexHome, "config.toml"), {
      model: options.model,
      baseUrl: `${gatewayUrl}/v1`,
      envKey: options.gatewayEnvKey,
      modelCatalog,
    });
    const codexEnv: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codexHome };
    codexEnv[options.gatewayEnvKey] = options.gatewayApiKey;
    const prompt = options.prompt ?? PROMPTS[options.scenario];
    const codexArgs = [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "--color",
      "never",
      "-s",
      "read-only",
      "-m",
      options.model,
      "-C",
      workdir,
      "--output-last-message",
      lastMessagePath,
      prompt,
    ];
    console.log(
      `[runner] running Codex scenario=${options.scenario} model=${options.model} timeout=${options.timeout}s`,
    );
    codexResult = await runCodex(codexBin, codexArgs, {
      cwd: workdir,
      env: codexEnv,
      timeoutSec: options.timeout,
    });

    writeFileSync(path.join(tempDir, "codex_stdout.txt"), codexResult.stdout, "utf8");
    writeFileSync(path.join(tempDir, "codex_stderr.txt"), codexResult.stderr, "utf8");
    if (codexResult.code !== 0) {
      throw new E2EFailure(
        `Codex exited with code ${codexResult.code}\nstdout tail:\n${tailText(codexResult.stdout, 2000)}\n` +
          `stderr tail:\n${tailText(codexResult.stderr, 2000)}`,
      );
    }
    if (!existsSync(lastMessagePath)) {
      throw new E2EFailure(
        "Codex exited 0 but did not write --output-last-message",
      );
    }
    const finalText = readFileSync(lastMessagePath, "utf8").trim();
    const records = readRecords(recordsPath);
    summary = validateRecords(records, options.scenario, {
      finalText,
      mockApiKey: options.mockApiKey,
      expectedUpstreamModel: external ? null : UPSTREAM_MODEL,
    });
    if (!external) {
      const gatewayLog = logPaths.get("gateway");
      if (gatewayLog !== undefined) {
        const gatewayLogText = readFileSync(gatewayLog, "utf8");
        if (
          options.gatewayApiKey.length > 0 &&
          gatewayLogText.includes(options.gatewayApiKey)
        ) {
          throw new E2EFailure(
            "gateway log contains the downstream gateway API key",
          );
        }
        if (
          options.mockApiKey.length > 0 &&
          gatewayLogText.includes(options.mockApiKey)
        ) {
          throw new E2EFailure(
            "gateway log contains the upstream channel API key",
          );
        }
      }
    }
    console.log(`PASS scenario=${options.scenario} ${summary}`);
    exitCode = 0;
  } catch (error) {
    if (error instanceof SkipRun) {
      console.log(`SKIP: ${error.message}`);
      exitCode = 0;
    } else if (error instanceof E2EFailure) {
      console.log(`FAIL scenario=${options.scenario}: ${error.message}`);
      exitCode = 1;
    } else {
      console.log(
        `FAIL scenario=${options.scenario}: unexpected ${errorMessage(error)}`,
      );
      if (error instanceof Error && error.stack !== undefined) {
        console.log(error.stack);
      }
      exitCode = 1;
    }
  } finally {
    // Give the mock a moment to flush its last record before terminating it.
    await sleep(200);
    await procs.stopAll();
    if (exitCode !== 0 || options.keepTemp) {
      console.log(
        `[runner] temp dir kept for diagnostics: ${tempDir}`,
      );
    } else {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  }

  if (exitCode !== 0) {
    console.log("---- diagnostics ----");
    if (codexResult !== null) {
      console.log(`codex exit code: ${codexResult.code}`);
      console.log(
        `codex stdout tail:\n${tailText(codexResult.stdout, 2000)}`,
      );
      console.log(
        `codex stderr tail:\n${tailText(codexResult.stderr, 2000)}`,
      );
    }
    for (const [name, logPath] of logPaths) {
      console.log(`${name} log tail:\n${tail(logPath)}`);
    }
    const records = readRecords(recordsPath);
    console.log(`mock requests recorded: ${records.length}`);
    records.forEach((record, index) => {
      const body = isRecord(record.body) ? record.body : {};
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const roles = messages.map((message) =>
        isRecord(message) && typeof message.role === "string"
          ? message.role
          : "?",
      );
      console.log(
        `  #${index} action=${JSON.stringify(record.action)} roles=${JSON.stringify(roles)} note=${JSON.stringify(record.note ?? null)}`,
      );
    });
    for (const extra of ["codex_stdout.txt", "codex_stderr.txt"]) {
      const extraPath = path.join(tempDir, extra);
      if (existsSync(extraPath) && codexResult !== null) {
        console.log(`${extra} tail:\n${tail(extraPath)}`);
      }
    }
  }
  return exitCode;
}

async function main(): Promise<number> {
  let options: RunnerOptions | null;
  try {
    options = parseRunnerArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[runner] ${errorMessage(error)}`);
    console.error(USAGE);
    return 2;
  }
  if (options === null) {
    console.log(USAGE);
    return 0;
  }
  return await runRunner(options);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
