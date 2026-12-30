# 接口契约与并行开发约束（TypeScript + Node.js，v2）

本文件是 **TypeScript + Node.js** 版本的接口契约，覆盖 YAML 配置（含热重载）、HTTP 契约、Responses↔Chat 协议转换与 Codex 兼容行为。需求方要求长期以 TypeScript 维护，并追加了 YAML 热重载能力；仓库当前只包含 TS/Node 实现与对应测试，不再包含 Python 运行代码。

## 0. 技术栈与工具链

- Node.js `^22.19.0 || ^24.0.0 || >=26.0.0`（Docker 使用 24 LTS；为 undici 8 与 Vitest 5 等依赖约束的交集），ESM（`"type": "module"`），TypeScript 5.9 strict，`module`/`moduleResolution` 均为 `NodeNext`。
- 运行时依赖：`fastify`、`undici`、`yaml`、`zod`（已安装，版本见 `package.json`/`package-lock.json`）；开发依赖：`typescript`、`tsx`、`vitest`、`@types/node`。不要新增依赖。
- 源码在 `src/`，测试在 `tests/`；相对导入必须带 `.js` 后缀（例如 `import { GatewayError } from "../errors.js"`），由 TypeScript 编译到 `dist/`。
- 常用命令（项目根目录）：`npm run typecheck`、`npm run build`、`npx vitest run tests/unit/<file>.test.ts`、`npm test`。`tsx` 可直接运行 TS 脚本（如 `npx tsx tests/e2e/runCodexE2e.ts ...`）。
- 不要运行 `git`、不要运行 `npm install`/改 `package.json`/`package-lock.json`（主会话管理依赖）。需要新依赖时在汇报里提出。
- 不要修改其他子会话的 TS 文件或 `package.json`/lockfile；不要启动长期占用固定端口的服务（测试用 `127.0.0.1:0` 或 0 端口）。

## 1. 文件所有权

| 所有者 | 独占文件 |
| --- | --- |
| 主会话（lead） | `package.json`、`package-lock.json`、`tsconfig.json`、`tsconfig.build.json`、`vitest.config.ts`、`src/errors.ts`、`src/config.ts`、`src/protocol/types.ts`、`config/config.example.yaml`、`docs/development-plan.md`、`docs/contracts.md`、`.gitignore` |
| `ts-protocol-request` | `src/protocol/request.ts`、`tests/unit/request.test.ts`、`tests/unit/toolRegistry.test.ts` |
| `ts-protocol-stream` | `src/protocol/stream.ts`、`tests/unit/stream.test.ts` |
| `ts-upstream-routing` | `src/router.ts`、`src/upstream.ts`、`tests/unit/router.test.ts`、`tests/unit/upstream.test.ts` |
| `ts-api-runtime` | `src/app.ts`、`src/configWatcher.ts`（可选）、`src/index.ts`、`tests/unit/app.test.ts` |
| `ts-integration-tests` | `tests/helpers/**`（TS 的 mock Chat 上游、SSE/配置辅助）、`tests/integration/**`（TS） |
| `ts-e2e-codex` | `tests/e2e/**`（TS 的 mock、runner、Vitest 包装、README） |
| `ts-devops-docs` | `Dockerfile`、`.dockerignore`、`compose.yaml`、`README.md`、`docs/deployment.md`、`docs/codex-setup.md` |

`tests/` 下只包含 TS 测试；Vitest 收集 `tests/**/*.test.ts`。

## 2. 共享类型与配置（已实现）

- `src/errors.ts`：`GatewayError`（`statusCode/code/errorType/param/toBody()`）、`ModelNotFoundError`、`NoChannelAvailableError`、`UpstreamError`（`channelId/upstreamStatus/retryable`）。所有层抛这些错误，HTTP 层统一序列化为 `{"error":{"message","type","param","code"}}`。网关不产生 `401` 错误。
- `src/config.ts`：`ConfigError`、类型 `AppConfig`、`ServerConfig`、`ModelConfig`、`ChannelConfig`、`ApiKeyConfig`，以及 `loadConfig(path)`、`findModel(config,name)`、`RESERVED_EXTRA_BODY`。YAML 字段名保持 snake_case；加载后对象使用 camelCase（`baseUrl`、`apiKey`、`upstreamModel`、`priority`、`weight`、`enabled`、`authHeader`、`authPrefix`、`connectTimeoutSec`、`firstByteTimeoutSec`、`idleTimeoutSec`、`includeUsage`、`maxTokensField`、`reasoningField`、`extraHeaders`、`extraBody`）。`server.logLevel`、`server.host/port` 同理；`server.api_keys` 是可选兼容字段，加载进 `server.apiKeys` 但不参与任何鉴权。`loadConfig` 同步读取/展开 `${VAR}`/严格校验，失败抛 `ConfigError`。
- `src/protocol/types.ts`：
  ```ts
  type ToolKind = "function" | "custom";
  interface ToolTarget { kind; originalName; chatName; namespace: string | null }
  class ToolRegistry {
    addFunction(name: string, namespace?: string | null): ToolTarget
    addCustom(name: string, namespace?: string | null): ToolTarget
    resolve(chatName: string): ToolTarget | undefined
    find(name: string, namespace?: string | null, kind?: ToolKind | null): ToolTarget | undefined
    chatNameFor(name: string, namespace?: string | null, kind?: ToolKind | null): string | undefined
    targets(): IterableIterator<ToolTarget>
    readonly size: number
  }
  interface RequestPlan { model: string; stream: boolean; chatPayload: Record<string, unknown>; tools: ToolRegistry; maxOutputTokens: number | null; responseId: string }
  interface ToolCallDelta { index: number; id: string | null; name: string | null; argumentsDelta: string }
  interface ChatChunk { contentDelta: string; reasoningDelta: string; toolCallDeltas: ToolCallDelta[]; finishReason: string | null; usage: Record<string, unknown> | null }
  function newId(prefix: string): string
  function newResponseId(): string
  ```
- 工具名扁平化/冲突/截断规则已由 `ToolRegistry` 实现，其他模块不要另写映射。`ChatChunk` 的五个字段都由上游客户端填满（无值用空串/`[]`/`null`）。

## 3. 请求转换 `ts-protocol-request`

```ts
// src/protocol/request.ts
export function translateRequest(body: unknown): RequestPlan;
```

行为要求如下：

- `body` 非对象、`model` 缺失/空、`stream` 非布尔、`input` 非法、空 messages、`previous_response_id`/`conversation` 非空、`background: true`、非法 content/role/item、非法 `tool_choice` → `GatewayError(400)`（`param` 指向相关字段）。未知顶层字段、`store`、`include`、`reasoning`、`prompt_cache_key`、`client_metadata`、`metadata`、`truncation`、`user`、`safety_identifier`、`service_tier`、`stream_options` 忽略。
- `input` 字符串 → user 消息。`instructions` 与 role 为 `system`/`developer` 的消息文本按出现顺序合并为首位一条 system 消息（段落用 `\n\n` 连接，空串忽略）；其余消息保持相对顺序。
- 消息 part：文本支持 `input_text`/`output_text`/`text`；user 的 `input_image` 带 `image_url`（字符串或 `{url, detail}`）→ Chat `{"type":"image_url","image_url":{...}}`，与文本 part 混排；`file_id`-only 图片、`input_file`、未知 part/role → 400。user/assistant 多文本 part 用 `\n` 连接；assistant 不支持图片；system/developer 的 part 用 `\n\n` 连接。
- `function_call` / `custom_tool_call`：连续的 call item 合并到一条 assistant `tool_calls` 消息（遇到 reasoning/消息/工具输出等其它 item 时 flush；reasoning 被忽略但仍作为 flush 边界）；`call_id` 必填；`function_call.arguments` 原样（空串按 `"{}"`）；`custom_tool_call.input` 包装成紧凑 JSON `{"input": <字符串>}`；名字用 `tools.chatNameFor(name, namespace, kind)`，找不到回退原始 `name`。纯工具调用 assistant 消息不填 content 或 content 为 null；`tool_calls[i] = {id, type:"function", function:{name, arguments}}`。
- `function_call_output` / `custom_tool_call_output` → `{role:"tool", tool_call_id, content}`。output 为字符串原样；为**纯** `input_text`/`output_text`/`text` part 数组时拼接 text（`\n`，空数组为空串）；其它值为紧凑 JSON 字符串（`JSON.stringify`，无多余空格；非 ASCII 不强制转义）。
- `reasoning` item 忽略；其它未知 item 类型 → 400（`param: "input"`）；`function_call_output` 的 `output` 缺失按空串。
- 工具转换：
  - `function`：`tools.addFunction(name, namespace)`；Chat function 对象含 `name`（chatName）、`description`（若有）、`parameters`（缺省 `{"type":"object","properties":{}}`）；`strict` 仅在为 `true` 时发送。
  - `custom`：`tools.addCustom(name, namespace)`；作为 Chat function，参数固定 `{"type":"object","properties":{"input":{"type":"string","description":"Raw input for this custom tool."}},"required":["input"],"additionalProperties":false}`；description 可用原描述。
  - `namespace`（`{type:"namespace", name, tools:[...]}`）：嵌套的 `function`/`custom` 用同一 namespace 注册并转成 Chat function；嵌套的其它类型丢弃并 warning；namespace 本身不单独注册。
  - 顶层其它工具类型（web_search 等内置工具）丢弃并 `console.warn` 或 logger warning（不报错）。处理完无可用工具时省略 `tools`、`tool_choice`、`parallel_tool_calls`；若原 `tool_choice === "required"` 则 400。
  - `tool_choice`：`auto/none/required` 字符串原样；对象只支持 `{type:"function"|"custom", name, namespace?}`，查 registry 转成 Chat `{"type":"function","function":{"name":chatName}}`；找不到/不支持 → 400。`parallel_tool_calls` 原样（有工具时）。
  - 重复名字：`ToolRegistry.add*` 抛普通 Error → 转为 `GatewayError(400, code:"duplicate_tool")`。
- `maxOutputTokens`：`max_output_tokens` 正整数才接受，否则 400；缺省/null → null。`temperature`/`top_p` 原样进 payload。`text.format`：`text` 无操作；`json_object` → `response_format:{"type":"json_object"}`；`json_schema`（name/schema/strict?/description?）→ `response_format:{"type":"json_schema","json_schema":{...}}`（省略 undefined）；其它类型 400。`text.verbosity` 忽略。
- `chatPayload` 只允许这些键：`messages`（必有）、`tools`、`tool_choice`、`parallel_tool_calls`、`temperature`、`top_p`、`response_format`。绝不放 `model`、`stream`、`stream_options`、`max_tokens`、`max_completion_tokens`。
- `RequestPlan`：`model/stream/chatPayload/tools/maxOutputTokens/responseId`（`newResponseId()`）。
- 测试（`tests/unit/request.test.ts`、`tests/unit/toolRegistry.test.ts`）：覆盖输入形态、工具、错误分支、工具名扁平化/冲突/反向查找。错误断言检查 `GatewayError` 的 statusCode/code/param 或 `toBody()`。

## 4. 流式/非流式响应转换 `ts-protocol-stream`

```ts
// src/protocol/stream.ts
export class ResponsesStreamTranslator {
  constructor(plan: RequestPlan);
  async *translate(chunks: AsyncIterable<ChatChunk>): AsyncGenerator<Record<string, unknown>, void, unknown>;
}
export async function collectResponse(plan: RequestPlan, chunks: AsyncIterable<ChatChunk>): Promise<Record<string, unknown>>;
```

事件是可直接 `JSON.stringify` 的普通对象，均含 `type` 与从 0 递增的 `sequence_number`。`collectResponse` 返回 `response.completed.response` 或抛出 `UpstreamError(502, code:"upstream_stream_error", retryable:false)`。行为要求：

1. 开始先 `yield response.created`，再 `response.in_progress`（`response`: `status="in_progress"`、`output=[]`、`usage=null`），之后才 `for await` 消费 chunks。
2. 文本：首个 contentDelta 惰性发 `response.output_item.added`（item `{id:"msg_...",type:"message",status:"in_progress",role:"assistant",content:[]}`）→ `response.content_part.added`（content_index 0, part `{type:"output_text",text:"",annotations:[]}`）→ 每个 delta 一个 `response.output_text.delta`；结束时 `response.output_text.done` → `response.content_part.done` → `response.output_item.done`（item completed，完整 content part）。
3. 推理：首个 reasoningDelta 惰性发 `response.output_item.added`（item `{id:"rs_...",type:"reasoning",summary:[]}`）→ `response.reasoning_summary_part.added`（summary_index 0, part `{type:"summary_text",text:""}`）→ 每个 delta 一个 `response.reasoning_summary_text.delta`；结束时 `response.reasoning_summary_text.done`（text）→ `response.reasoning_summary_part.done`（part）→ `response.output_item.done`（item `{id,type:"reasoning",summary:[{type:"summary_text",text}]}`）。不输出 `encrypted_content`。
4. 工具：按 `ToolCallDelta.index` 聚合；每个 index 的 `id`/`name` 取首次非空值，后续重复忽略；`argumentsDelta` 累加。最终 `plan.tools.resolve(chatName)` 还原 target（找不到按普通 function）：
   - function（含 namespace）：item `{id:"fc_...",type:"function_call",status:"in_progress",call_id: <上游 id 或 newId("call")>, name: target.originalName, namespace?: target.namespace, arguments:""}`。name 首次可知时发 `output_item.added`；此时 name 之前已缓冲的参数片段要逐段补发 `response.function_call_arguments.delta`；之后每个参数片段实时发 delta。结束时发 `response.function_call_arguments.done`（完整 arguments）→ `output_item.done`（completed、完整 arguments）。`namespace` 只在非 null 时出现。
   - custom：item `{id:"ctc_...",type:"custom_tool_call",status:"in_progress",call_id,name,namespace?,input:""}`。结束时可一次性发 `response.custom_tool_call_input.delta`（整段 input，非空才发）+ `.done`（input）→ `output_item.done`（completed、input）。input 为对完整 arguments 做 `JSON.parse` 后取字符串 `input`；非 JSON/无 input/input 非字符串/空 arguments 都回退为原始 arguments 字符串。namespace custom 同样带回 namespace。
5. 一个 chunk 可同时带 reasoning/content/tool；按“reasoning → content → tool”处理；item 创建顺序决定 `output_index`，之后不变。并行 tool calls 各自独立。
6. 正常结束（chunks 迭代完成）：按 item 创建顺序 finalize 所有消息/推理/工具 item，然后发唯一终止事件 `response.completed`（`response.status="completed"`、`output` 为全部完整 item）。不要因 `finish_reason` 提前停止消费——usage-only 尾块可能在其后，必须读到异步迭代结束。即使 `finish_reason="length"` 也发 completed，不发 `response.incomplete`。
7. 流中异常（chunks 抛出任意非取消错误）：停止消费，若已发过创建事件则发唯一 `response.failed`，`response.status="failed"`、`response.error={code:"upstream_stream_error",type:"server_error",message}`，不再发 completed；`output` 可为已经 finalize 的 item 或 `[]`，`usage=null`。不要发两次终止事件。消费方提前关闭迭代器（`return()`，如客户端断开）时不能把 `return()` 当成流失败事件；确保 `finally` 能执行（由 API 层关闭 opened）。
8. `response.completed.response.usage`：`input_tokens`←`prompt_tokens`、`input_tokens_details.cached_tokens`←`prompt_tokens_details.cached_tokens`、`output_tokens`←`completion_tokens`、`output_tokens_details.reasoning_tokens`←`completion_tokens_details.reasoning_tokens`、`total_tokens`（缺失用 input+output）；缺失值一律 0，但结构必须完整。上游 usage 只在最后一个 chunk 给出也要正确读到。
9. 所有 response 对象使用同一组字段：`id`（plan.responseId）、`object:"response"`、`created_at`（unix 秒）、`status`、`error`、`incomplete_details:null`、`instructions:null`、`model`（plan.model）、`output`、`parallel_tool_calls`（payload 值，缺省 true）、`previous_response_id:null`、`reasoning:{"effort":null,"summary":null}`、`store:false`、`temperature`（payload 值或 null）、`text:{"format":{"type":"text"}}`、`tool_choice`（payload 值，缺省 "auto"）、`tools:[]`、`top_p`、`truncation:"disabled"`、`usage`、`metadata:{}`。created/in_progress 的 usage 为 null。
10. 消息/推理/工具 item id 前缀 `msg_`/`rs_`/`fc_`/`ctc_`（`newId`）；`call_id` 与 item id 独立；上游 Chat tool_call id 缺失时合成 `call_...`。
11. 空流：created/in_progress 后直接 completed，`output=[]`，usage 为零值结构。
12. `collectResponse(plan, chunks)` 用同一套翻译逻辑；若最终是 failed，则按第 4 节开头抛 `UpstreamError`；取消/提前关闭照常传播。不得修改 plan/chunks。抛出 UpstreamError 的 `message` 使用 failed 事件里的 error.message。

测试（`tests/unit/stream.test.ts`）：覆盖文本、空流、reasoning+content 顺序、单 chunk 多类型、function 增量/并行/namespace、custom 解包与回退、未知工具、usage 多种输入/尾块、length、异常→failed、提前 return/取消、collect 成功/失败。

## 5. 路由与上游客户端 `ts-upstream-routing`

```ts
// src/router.ts
export class Router {
  constructor(config: AppConfig);
  candidates(model: string): ChannelConfig[];
}

// src/upstream.ts
export interface UpstreamClientOptions {
  router?: Router;
  // 允许增加仅测试用的注入项（如 dispatcher/request 函数）；生产默认使用真实 undici HTTP
}
export interface OpenedStream {
  readonly channel: ChannelConfig;
  readonly chunks: AsyncIterable<ChatChunk>;
  close(): Promise<void>;
}
export interface NegotiatedRequest {
  model: string;
  stream: boolean;
  rawBody: Record<string, unknown>;      // 下游 Responses JSON，原样传入，不得修改
  makeChatPlan: () => RequestPlan | Promise<RequestPlan>; // 仅实际尝试 chat 渠道时调用；可抛 GatewayError
}
export interface OpenedChatStream {
  readonly kind: "chat";
  readonly plan: RequestPlan;
  readonly stream: OpenedStream;
}
export interface OpenedResponsesStream {
  readonly kind: "responses";
  readonly channel: ChannelConfig;
  readonly statusCode: number;           // 上游 2xx 状态码
  readonly contentType: string | null;    // 上游 content-type
  readonly chunks: AsyncIterable<Uint8Array>; // 原始 body 字节，首个非空 chunk 已预读
  close(): Promise<void>;
}
export type OpenedNegotiatedStream = OpenedChatStream | OpenedResponsesStream;
export class UpstreamClient {
  constructor(config: AppConfig, options?: UpstreamClientOptions);
  open(plan: RequestPlan): Promise<OpenedStream>; // 仅 chat 格式渠道
  openNegotiated(input: NegotiatedRequest): Promise<OpenedNegotiatedStream>;
  listModels(): Promise<Record<string, unknown>>; // 转接各启用上游的 GET {baseUrl}/models
  updateConfig(config: AppConfig): void; // 热重载：原子替换配置与 Router，供后续新请求使用
  close(): Promise<void>;
}
```

要求如下：

- 路由：未知模型 → `ModelNotFoundError`；模型存在但无 enabled 渠道 → `NoChannelAvailableError`。`candidates` 返回快照副本（修改返回值不影响内部状态/配置）：按 `priority` 升序分组；组内用 nginx 式平滑加权轮询选第一个，其余按 weight 降序、配置顺序稳定排序；再拼下一优先级组。每个优先级组每次调用推进一步 SWRR（状态按 model 维护、并发安全）。权重 3:1 的期望起始序列为 `A,A,B,A`。
- chat 上游：`POST {channel.baseUrl}/chat/completions`，`Accept: text/event-stream`、`Content-Type: application/json`、鉴权头（`authHeader: authPrefix + apiKey`，apiKey 为空则不发）、`extraHeaders`（同名受控头优先），通过 undici（或等价可流式读取的实现）发送。仅 `apiFormat === "chat"`（未设置按 chat 处理）的渠道走这里。
- chat 请求体：先放 `channel.extraBody`，再复制 `plan.chatPayload`，最后设置 `model = channel.upstreamModel ?? plan.model`、`stream = true`、`stream_options = {include_usage:true}`（仅 includeUsage）、按 `channel.maxTokensField` 放 `max_tokens`/`max_completion_tokens`（maxOutputTokens 非空时）；不得修改 plan；残留的 `stream_options` 与 token 字段不要透传。
- SSE 解析：增量 UTF-8 解码，逐事件惰性处理；支持 data 多行合并、CRLF、注释/event/id、`[DONE]`、EOF 无空行尾事件、usage-only 尾块、空 choices、role-only/keepalive（跳过）、`reasoningField` 可配（null 关闭）、`tool_calls` 增量（id/name 首次非空、arguments 累加）、chunk 顶层 reasoning 兜底、内嵌 `error` 对象、200 但非 SSE 的响应。**必须逐事件产出**：同一网络读取里出现“可见 content 后紧跟内嵌 error”时，先让消费方拿到 content，下一次迭代才抛错；不能在 open 预读阶段吞掉已解析的 content。
- `open(plan)`：仅在所有候选中筛选 `apiFormat === "chat"` 的渠道按顺序尝试（responses 渠道不参与）；每个渠道最多一次；直到拿到第一个可见 ChatChunk（content/reasoning 非空、tool_call delta、finish_reason 或 usage）才 resolve；空 role-only/keepalive 跳过。此前的连接错误、超时、HTTP 408/429/5xx、流早断/内嵌 error/非法 SSE 都关闭该渠道连接并转下一候选。非可转移 4xx 不转移，立即映射为下游错误。返回之后流内错误不换渠道，由 `chunks` 迭代抛 `UpstreamError`。
- `openNegotiated(input)`：按 `router.candidates(input.model)` 的完整顺序（两种格式统一按优先级/权重）逐个尝试，每个渠道最多一次。`apiFormat === "responses"`：
  - URL 为 `POST {baseUrl}/responses`，请求头沿用 `extraHeaders` + 渠道鉴权头（`authHeader: authPrefix + apiKey`），并设置 `Accept: text/event-stream`（`input.stream === true`）或 `application/json`，`Content-Type: application/json`；不转发下游请求头（包括下游 Authorization）。
  - 请求体为 `{...channel.extraBody, ...input.rawBody, model: channel.upstreamModel ?? input.model}`：下游原始 Responses JSON 原样保留（含 `previous_response_id`、`store`、`instructions`、tools、未知字段等），只按渠道映射 `model`；`extraBody` 只补下游未提供的键；不得修改 `input.rawBody`。
  - 仅接受上游 2xx 且读到**首个非空 body chunk** 后才算打开成功（0 长度 chunk 跳过，流在首字节前结束算可转移失败）。返回原始字节流、2xx 状态码与上游 `Content-Type`；不解析、不改写 SSE/JSON。此前的连接错误、超时、408/429/5xx、首字节前断流/错误均关闭该渠道并转下一候选；不可转移 4xx 立即映射为下游错误，不换渠道。返回后流中错误不再换渠道，由原始 `chunks` 抛出（`UpstreamError` 502 `upstream_stream_error` 或 504 `upstream_timeout`）；空闲超时按 `idleTimeoutSec` 实测并释放连接。
  - `apiFormat === "chat"`：仅在真正尝试到 chat 候选时**惰性**调用一次 `input.makeChatPlan()`；转换抛 `GatewayError` 时跳过所有 chat 候选（不发起 chat 上游请求），继续尝试后续 responses 候选（它们直接接收 rawBody）。若最终没有任何渠道成功：有上游可转移失败则按 `allChannelsFailed` 返回；否则存在转换错误则抛该转换错误；否则 `NoChannelAvailableError`。`openNegotiated` 使用返回时的 Router 候选快照，`updateConfig` 后新调用使用新配置。
- 超时：`connectTimeoutSec` 用于建连；`firstByteTimeoutSec` 在 chat 上覆盖“发起请求（含建连/等响应头）到首个可见 ChatChunk”，在 responses 上覆盖“发起请求到首个非空 body 字节”（含响应头与首字节等待）；`idleTimeoutSec` 覆盖流建立后相邻可见 chunk/字节块的等待（chat 的 role-only/keepalive 不重置 idle）。超时必须真正取消请求/读取，不能泄漏 socket/定时器。
- 错误映射：首字前不可转移：上游 400 → `GatewayError(400, code:"upstream_bad_request", errorType:"invalid_request_error")`；401/403 → `UpstreamError(502, code:"upstream_auth_error")`；404 → `UpstreamError(404, code:"upstream_model_not_found", errorType:"invalid_request_error")`；其它 4xx → `GatewayError(400, code:"upstream_rejected", errorType:"invalid_request_error")`。候选耗尽：纯 429 → `UpstreamError(429, code:"rate_limit_exceeded")`；纯超时 → 504 `upstream_timeout`；其余 → 502 `upstream_unavailable`；`errorType:"server_error"`、`retryable:false`。消息可含渠道 id/上游状态码/截断摘要，必须脱敏 apiKey，不得整段回传上游 body。流中/后续错误用 `UpstreamError(502, code:"upstream_stream_error")`；流中 idle 用 504 `upstream_timeout`。200 非 SSE 可视为可转移失败（code `upstream_bad_response` 等）。
- `OpenedStream.close()`、`OpenedResponsesStream.close()`、`UpstreamClient.close()` 幂等；失败尝试、正常结束、提前关闭都要释放连接/定时器/Agent。`chunks` 迭代结束或被 `return()` 时应自行清理资源。
- 热重载：`updateConfig(config)` 同步、原子地替换内部配置与 Router。新请求使用新渠道/新上游凭据；已打开的流和在途 `open` 继续使用旧 channel/连接直到自然结束，不被打断；无效配置由 API 层在调用前拦截（updateConfig 只接收校验通过的新 AppConfig）。重复重载不能泄漏 Agent/连接/定时器（可按请求/流创建并随关闭清理，或退役旧 Agent 待无引用后关闭）。`close()` 负责最终全部清理。
- `listModels()`：对当前配置中所有 enabled 渠道（按 endpoint+凭据+extraHeaders 去重，保持配置顺序）并发 `GET {baseUrl}/models`（沿用该渠道 `authHeader/authPrefix/apiKey` 与 `extraHeaders`，`Accept: application/json`，不带请求体）；连接/总耗时受该渠道 `connectTimeoutSec` 与 `firstByteTimeoutSec` 约束，连接与临时 Agent 必须清理。把各成功响应的 `data` 数组合并、按模型 `id` 去重（先出现者保留）、最终返回 `{object:"list", data:[...]}`；单个渠道失败（HTTP 非 2xx、超时、连接错误、非 JSON、缺少 `data` 数组、响应过大）跳过，只要至少一个成功就返回结果。全部失败时抛 `UpstreamError`：全部超时→504 `upstream_timeout`；全部 429→429 `rate_limit_exceeded`；全部 401/403→502 `upstream_auth_error`；其它→502 `upstream_unavailable`；消息只含渠道 id/HTTP 状态摘要，不能包含上游响应体。无启用渠道→503 `no_channel_available`；client 已关闭→503 `upstream_unavailable`。`updateConfig` 之后新调用必须使用新配置；在途 `listModels` 使用调用开始时的配置快照。
- 测试（`tests/unit/router.test.ts`、`tests/unit/upstream.test.ts`）：用本地临时 HTTP 服务器（`node:http` 监听 `127.0.0.1:0`、chunked 响应、可控延迟/中断）或注入实现；不得访问公网或真实密钥。覆盖上述路由、请求构造、SSE 解析、逐事件惰性产物（同一读取 content+error）、转移、超时与清理。测试不要求模拟 TCP 黑洞。

## 6. HTTP 运行时 `ts-api-runtime`

```ts
// src/app.ts
export interface UpstreamLike {
  open(plan: RequestPlan): Promise<OpenedStream>;
  openNegotiated?(input: NegotiatedRequest): Promise<OpenedNegotiatedStream>; // 真实 UpstreamClient 实现；缺省走旧的先转换再 open 路径（仅 chat fake）
  listModels?(): Promise<Record<string, unknown>>; // 实现时 /v1/models 转接上游；省略则回退静态配置列表（仅测试 fake 用）
  updateConfig?(config: AppConfig): void; // 热重载时调用；fake 未实现时可忽略
  close(): Promise<void>;
}
export interface CreateAppOptions {
  upstream?: UpstreamLike;  // 缺省 new UpstreamClient(config)
  logger?: boolean;          // false 时关闭 Fastify 日志（测试用）
  watch?: boolean;           // 配置文件热重载；config 为字符串路径时默认 true，传 AppConfig 对象时默认 false
  watchIntervalMs?: number;  // 文件轮询间隔，默认 500~1000ms；测试可传 30~50ms
}
export function createApp(config: AppConfig | string, options?: CreateAppOptions): FastifyInstance;

// src/index.ts
// node dist/index.js --config PATH  /  npx tsx src/index.ts --config PATH
```

要求：

- `createApp`：字符串路径先 `loadConfig`；`upstream` 未提供时 `new UpstreamClient(config)`；注册 Fastify `onClose` 钩子调用 `upstream.close()`（幂等）。`logger` 缺省按 `config.server.logLevel` 映射到 pino 级别（CRITICAL→fatal、WARNING→warn、其余小写）；`logger:false` 关闭日志。全局 bodyLimit 至少 32 MiB（Codex 上下文可能超过 Fastify 默认 1 MiB）。不使用 Fastify 内置 schema 校验来改变错误格式。
- CLI `src/index.ts`：解析 `--config PATH`（必需）；配置错误在 stderr 输出清晰信息（`Configuration error: ...`）并以退出码 2 结束，不打印整栈；成功则 `app.listen({host: config.server.host, port: config.server.port})`，监听失败非零退出。host/port 只来自 YAML。收到 SIGINT/SIGTERM 可优雅 `app.close()`。
- **下游免鉴权**：`/v1/responses`、`/v1/models`、`/healthz` 均不需要 `Authorization` 或任何 API Key。请求不携带 `Authorization`、携带错误的 Bearer、Basic/Token 或任意带空格的字符串时，网关一律忽略该头，不校验、不拒绝、不返回 401 / `WWW-Authenticate`；旧配置中的 `server.api_keys` 同样不生效。请求照常进入 JSON 解析与协议转换，非法 JSON 仍得到 400。上游渠道的 `api_key`/`auth_header`/`auth_prefix` 仍然生效。 
- 路由：
  - `GET /healthz` → 200 `{"status":"ok"}`。
- `GET /v1/models`：当上游客户端提供 `listModels()`（真实 `UpstreamClient` 总是提供）时直接返回其结果——即上游 `{baseUrl}/models` 的合并去重列表，格式 `{object:"list", data:[...]}`，列表中的 id 是上游模型名，**不保证等于** YAML 的 `models[].name`；上游错误按 `UpstreamError` 统一 envelope 返回（429/502/503/504），不泄漏上游 body。仅当注入的 fake 没有 `listModels` 时回退到按 YAML 顺序返回静态配置模型（测试/嵌入兼容路径，不属于线上行为）。下游 Authorization 仍然忽略。
  - `POST /v1/responses`：`body` 由 Fastify JSON parser 解析；非法 JSON → 400 `invalid_json`（在 error handler 中把 Fastify 的 `FST_ERR_CTP_INVALID_JSON_BODY`/parser 错误映射成统一 envelope）。随后：
    - 若 `upstream.openNegotiated` 存在（真实 `UpstreamClient` 总是存在）：先做最小 envelope 校验——`model` 必须是非空字符串（否则 `GatewayError` 400 `invalid_request`，param `model`），若提供 `stream` 必须是 boolean（否则 400，param `stream`）；记一条 `responses.start` 日志（model/stream）后调用 `upstream.openNegotiated({model, stream, rawBody: body, makeChatPlan: () => protocolAdapters.translateRequest(body)})`。**不在 openNegotiated 之前调用 translateRequest**，因此 responses 渠道可以直通 Chat 不兼容的字段。
    - 若 `upstream.openNegotiated` 不存在（仅注入的简单 fake）：保持旧路径 `translateRequest(body)` → 记 start 日志 → `upstream.open(plan)`，并把结果视为 `{kind:"chat", plan, stream}`。
    - `openNegotiated` 的返回值决定下游处理；`kind === "chat"` 走下面 Chat 路径，`kind === "responses"` 走原始透传路径。`open`/`openNegotiated` **必须在下游开始写任何响应字节前完成**，首字前错误走统一 JSON 错误响应；渠道 id 用返回的 channel id（chat 用 stream.channel.id，responses 用 channel.id），并用 `onceAsync` 保证 `close()` 只调用一次。
    - Chat + `stream === true`：`reply.hijack()` + `reply.raw.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control":"no-cache", "X-Accel-Buffering":"no" })`；用 `Readable.from(<async generator，把每个 event 编成 `event: <type>\ndata: <JSON.stringify(event)>\n\n` 的 UTF-8 Buffer/字符串>)` 通过 `node:stream/promises` 的 `pipeline` 接到 `reply.raw`。客户端断开时 pipeline 会销毁 source，确保 `finally` 中 `await opened.close()`。生成器不要吞掉迭代器提前 return 的错误；上游异常由翻译器转成 `response.failed` 事件。编码不额外转义非 ASCII。
    - Chat + `stream === false`：`try { result = await collectResponse(plan, opened.chunks); } finally { await opened.close(); }`；`reply.send(result)`（200 JSON）。此路径所有错误都发生在发送前，由统一错误处理输出。
    - Responses + `stream === true`：在 `openNegotiated` 已经取得首字节后，`reply.hijack()` + `raw.writeHead(opened.statusCode, {"Content-Type": opened.contentType ?? "text/event-stream; charset=utf-8", "Cache-Control":"no-cache", "X-Accel-Buffering":"no"})`；把原始 `opened.chunks` 归一为 Buffer 后经 `Readable.from` + `pipeline` 原样写入 `reply.raw`。不得添加 `event:`/`data:` 包装、解析或重写字节；上游发什么就透传什么。客户端断开时通过 `raw` 的 `close` 事件调用 `opened.close()`，`finally` 再次幂等关闭。成功结束记 `responses.complete`（带 channel id 与耗时）；流中断/空闲超时只终止下游连接并记 `responses.failed`（不向下游注入 `response.failed` 事件）。上游 JSON/SSE 自带的 `response.failed` 事件原样透传。
    - Responses + `stream === false`：在发送前用 `for await` 收齐 `opened.chunks` 所有 Buffer（并 `finally` 关闭），然后 `reply.code(opened.statusCode).header("Content-Type", opened.contentType ?? "application/json").send(Buffer.concat(...))`；上游状态码/Content-Type/字节原样回传。收集中途失败（流中错误/空闲超时）尚未发送任何字节，走统一错误处理（`UpstreamError` 502/504 envelope）。
  - 日志中 `model` 仍为下游请求模型名（不是 `upstream_model`），`channel` 为实际命中的渠道 id；透传的原始响应体/SSE 字节除用户已有内容外不得额外打印 token 日志。
  - 其它路径 404 可采用 Fastify 默认，或统一 envelope；不要影响已列端点。
- 错误处理：`setErrorHandler` 对 `GatewayError` 输出 `exc.toBody()` 与 `statusCode`；Fastify JSON 解析/空 body/不支持 content-type 的错误映射为 400 统一 envelope（`invalid_json`/`invalid_request`，超 bodyLimit 为 413）；其它未预期错误记录 `app.log.error` 后返回 500 `{"error":{"message":"Internal server error.","type":"server_error","param":null,"code":"internal_error"}}`，不得泄漏堆栈/密钥。`/v1/responses` 流式开始后的错误不能变成 HTTP 错误。 
- 日志：Fastify/pino 默认请求日志可保留（不记录请求体/头）；业务生命周期用 `app.log.info/warn` 记录 `model/stream/channel/elapsed_ms/error_code` 等，每次请求最多 start + 一次完成/失败日志；禁止记录 Authorization、apiKey、messages/prompt、完整上游错误体；不要每 token 打日志。`logger:false` 时应安静（测试）。
- **配置热重载**（追加需求）：当 `config` 为 YAML 路径且 `watch !== false` 时，`createApp` 启动文件监听（建议 `fs.watchFile` 轮询以兼容 Docker 目录 bind mount；去抖 + 串行 reload），并在 `app.close()` 时停止。有效变更后原子切换到新配置（供 `/v1/models` 和新请求读取的当前配置快照），调用 `upstream.updateConfig?.(newConfig)`，更新日志级别（pino），并记录一条 `config.reload ok` 日志（含 generation、模型/渠道数量），host/port 变化时在同一日志中带 warning 标记。在途请求/流继续使用各自启动时拿到的 opened/旧配置，不被打断。`server.host`/`server.port` 的变化不重绑监听，只记录 warning，保持进程启动时的监听地址（其他字段照常生效）；文档说明端口变更需重启。若读取失败、YAML 错误、校验失败或 updateConfig 异常：记录 `config.reload failed` 错误（含可用的失败原因，**保留旧配置**，进程不崩溃；文件修好后下一次变更可再次成功加载。日志不得包含密钥或完整配置内容。`watchIntervalMs` 默认合理值（500~1000ms），可注入较小值用于测试；`createApp` 传入 AppConfig 对象时默认不监听，避免测试/嵌入场景后台句柄不释放。可把监听/重载逻辑放在 `src/configWatcher.ts`。
- 测试 `tests/unit/app.test.ts`：用 `createApp(config, { upstream: fake, logger: false })`；SSE 测试用真实监听 `app.listen({port:0, host:"127.0.0.1"})` 并解析 `fetch`/undici 的 SSE 响应（`app.inject` 会缓冲，不用于流式背压/断开测试）。用注入 fake upstream 覆盖：无鉴权与忽略任意 Authorization/`api_keys`、`/v1/models`（含 fake 提供/不提供 `listModels` 两条路径及其错误 envelope）；非法 JSON/非对象；转换错误映射；stream=true 帧格式/头/事件顺序/唯一终止；stream=false JSON；`upstream.open` 失败时未开始 SSE 且 JSON 错误（含 UpstreamError 429/504 等）；`collectResponse`/流翻译失败；opened.close 在成功/失败/断开时被调用；未预期错误 500；`onClose` 关闭 upstream；CLI 可执行 `--help`/缺配置退出码（可选）。还要有一个用真实 request/stream 模块 + fake upstream 的全链路 SSE 用例。
- 注意：Fastify 下 `app.close()` 触发 onClose 是正常测试清理。

## 7. YAML 配置

YAML 结构、字段、默认值、校验规则与 `config/config.example.yaml`、`src/config.ts` 一致。`server.api_keys` 可省略（示例不再包含），若旧配置仍保留则按 `{name,key}` 数组校验后加载、但不用于鉴权；models name 唯一；同模型 channel id 唯一、至少一个 enabled；`channels[].api_format` 可选值为 `chat`（默认）或 `responses`；`base_url` 以 http(s) 开头并带 host；priority≥0、weight≥1、三个超时>0；`extra_body` 不可覆盖受控字段；未知字段报错。字符串支持 `${VAR}` 并在加载时展开，缺失即 `ConfigError`。

配置生效方式（热重载）：启动加载后持续监听同一 YAML 文件；保存有效配置后新请求自动生效（models、channels、logLevel 等），在途请求/流不中断；`server.host`/`server.port` 变更不重绑监听，需重启进程/容器；无效配置被拒绝并保留旧配置；删除文件视为读取失败并保留旧配置；重启始终可以完整应用包括端口在内的所有配置。

## 8. 测试与验收

- 各实现者写好自己的单元测试并全部通过。测试不访问公网、不读真实 `~/.codex`、不依赖执行顺序；端口用临时/0。
- 集成测试（`tests/helpers/**`、`tests/integration/**/*.test.ts`）：真实启动 Fastify 网关 + 本地 Node mock Chat SSE 上游（mock 额外提供 `GET /v1/models`，可按测试设置返回的模型 id 列表，并可配置 `responsesScenario` 提供 `POST /v1/responses` 的 JSON/SSE 响应），覆盖端点、`/v1/models` 上游转接（多渠合并、去重、配置顺序、渠道鉴权头与下游 Authorization 忽略）、无鉴权/忽略任意 Authorization 与旧 `api_keys`、同步文本/usage、SSE 文本/reasoning/工具、function/custom/namespace 闭环、并行工具调用、优先级与首字前转移（成功/失败/不可转移 4xx/全部失败映射）、流中失败 `response.failed`、客户端断开清理、open 错误不开始 SSE、上游请求体不含 Codex 私有字段、热重载等行为；以及 `tests/integration/responsesPassthrough.test.ts`：responses 渠道原始 SSE/JSON 字节透传、状态码/Content-Type 透传、仅映射 model、下游 Authorization 不转发、上游渠道鉴权、responses→chat 与 chat→responses 混合故障转移、Chat 不兼容请求经 responses 候选成功、全部 responses 渠道失败的错误 envelope 与不泄漏上游 body。
- 热重载测试（`ts-api-runtime` 单测 + `ts-integration-tests` 集成）：以临时 YAML + 短轮询间隔（约 50ms）启动真实 `createApp`，修改文件后等待生效：models 列表/新渠道对新请求生效、请求时的 Authorization 头（含旧/新任意值或缺失）仍被忽略；非法 YAML 或校验失败时旧配置继续服务、修复后再次生效；已开始的长流在重载后继续完成；`app.close()` 后不再重载、无悬挂 watcher 句柄；重载失败/成功日志不含密钥。写入/等待需对文件系统时间戳粒度健壮（轮询等待条件而非固定 sleep）。
- 真实 Codex E2E（`tests/e2e/**`）：运行方式 `npx tsx tests/e2e/runCodexE2e.ts --scenario text|function_tool|namespace_tool|mixed|custom_tool ...`；支持 `--gateway-url` 外部网关模式（Docker 用，mock 默认监听 0.0.0.0:18090，网关容器通过 `host.docker.internal:18090` 访问；默认错开网关的 18080）、`--codex-bin` 或 `CODEX_BIN` 查找、临时 `CODEX_HOME`（不碰真实 `~/.codex`）、无 Codex 时清晰 SKIP 并以 0 退出（Vitest 中自动 skip）、失败时保留诊断。`custom_tool` 场景在传入 `--model-catalog` 且模型目录使 Codex 发出 `custom` 工具（如 `exec`）时，mock 返回该工具调用、断言 Codex 执行后 `role=tool` 的消息 content 为纯文本，再返回最终文本；若 Codex 未提供 custom 工具则 SKIP。
- 全量验证命令：`npm run typecheck`、`npm run build`、`npm test`（`CODEX_BIN` 可用时包含真实 Codex E2E）、`docker compose build/up`、真实 Codex Docker 外部模式与容器热重载验证。

## 9. 子会话最终汇报格式

中文简短汇报：新增/修改文件；实现/迁移的行为；实际执行的测试命令与通过/失败数量；偏离契约之处；未验证/阻塞项。不要只写“已完成”，也不要贴整份源码。发现别人模块的 bug：不要越权修改，汇报给 lead（附最小复现/断言与实际差异）。
