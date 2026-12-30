# chat2responses 开发方案（TypeScript + Node.js 版）

> 版本：v2（按需求方决定，由 Python/FastAPI 迁移为 TypeScript + Node.js；保持 YAML 契约与 Codex 行为不变）
> 目标部署：单机 Docker Compose + 一个 YAML 配置文件
> 核心场景：Codex CLI / Codex 桌面端把本网关当作 `wire_api = "responses"` 的模型供应商

## 1. 目标与已确认决策

构建一个 TypeScript + Node.js 网关：

- **下游**：接收 OpenAI Responses API 格式请求（`POST /v1/responses`，SSE 流式与同步 JSON），按 Codex 实际协议面兼容。
- **上游**：按渠道配置的 `api_format` 选择协议——`chat` 渠道转换为 OpenAI Chat Completions 格式并解析其 SSE；`responses` 渠道直通上游原生 Responses API（`POST {base_url}/responses`，请求与响应字节原样透传，只按 `upstream_model` 改写 `model`）。
- **再下发**：`chat` 渠道把 Chat 增量（文本、推理、工具调用）实时转换为 Responses SSE 事件（或聚合成同步响应）；`responses` 渠道把上游状态码、`Content-Type` 与 JSON/SSE 字节直接写回下游。
- **多渠道**：按 YAML 配置模型、渠道、优先级、权重、鉴权头与超时；支持同优先级加权轮询和首字前故障转移。
- **部署**：Docker Compose 单容器（Node 24 LTS 运行时）；所有应用配置在一个 YAML 中，只读挂载；支持 YAML 热重载（监听文件、有效变更自动生效），`server.host/port` 变更仍需重启。

已确认的决策：

| 决策点 | 结论 |
| --- | --- |
| 实现语言与运行时 | **TypeScript（strict）+ Node.js 24 LTS**，ESM；首次需求为 Python/FastAPI，后由需求方调整为 TS/Node，理由是长期维护与调整 |
| Web 框架 | Fastify 5；流式响应通过 `reply.hijack()` + `Readable.from()` + `pipeline` 直接写 HTTP 响应，保留对 SSE 的完全控制 |
| 上游 HTTP | undici 8（流式请求、连接/读取取消）；SSE 自行增量解析，不依赖额外 SSE 框架 |
| 配置校验 | `yaml` + `zod`（strict，未知字段报错，启动失败即拒绝启动） |
| 测试 | Vitest 5；本地 Node HTTP mock 上游；真实 Codex CLI E2E（独立 TS runner） |
| 上游协议 | 每个渠道可配 `api_format: chat`（默认，OpenAI Chat Completions 兼容）或 `responses`（上游原生 Responses API，直通透传）；同一模型可混用两种渠道；不直接实现 Anthropic/Gemini 原生协议 |
| 下游兼容范围 | 根据下游工具 **Codex** 的实际调用面裁剪（见第 2、3 节） |
| 下游鉴权 | **不需要**：不要求 `Authorization`/API Key；客户端携带任意 `Authorization` 或旧 `api_keys` 一律忽略、不校验；上游渠道仍使用各自 `api_key` |
| 配置生效 | **YAML 热重载**（需求追加）：监听挂载的配置文件，有效变更原子生效，在途请求/流不中断；无效配置保留旧配置；`server.host/port` 变更需重启 |
| 路由与容错 | 优先级分组 + 同组平滑加权轮询 + **chat 首个可见增量 / responses 首个非空响应体字节之前**故障转移；已开始下发后不中途换渠道 |
| 部署形态 | 单机 Docker Compose；不引入 Redis/Postgres；网关无跨请求持久状态 |
| 迁移策略 | 已完成：TS 版本通过单元/集成/真实 Codex/Docker 验证后，已删除 Python 运行代码、测试与工具链，仓库只保留 TS/Node 一套实现 |

## 2. Codex 兼容性实测结论

公开文档不足以保证“Codex 能用”，因此在本机用真实 Codex 做了抓包与 mock 交互验证。实测环境：`codex-cli 0.180.0-alpha.5.1`（Windows，`codex exec` 非交互模式）。这些结论直接驱动兼容范围。

### 2.1 抓到的请求

`POST /v1/responses`，`stream: true`，请求体顶层字段：

```json
{
  "model": "gpt-5.1-codex-mini",
  "stream": true,
  "input": [/* 消息与工具结果 item 数组 */],
  "tools": [/* 工具定义 */],
  "tool_choice": "auto",
  "parallel_tool_calls": true,
  "reasoning": {"effort": "low", "summary": "auto"},
  "store": false,
  "include": ["reasoning.encrypted_content"],
  "prompt_cache_key": "<thread id>",
  "client_metadata": {"root_turn_id": "...", "turn_id": "...", "x-codex-turn-metadata": "..."}
}
```

相关请求头：`Authorization: Bearer ...`、`User-Agent: codex_exec/0.180.0-alpha.5.1 ...`、`Originator: codex_exec`、`Session-Id`、`Thread-Id`、`X-Client-Request-Id`、`X-Codex-Beta-Features: remote_compaction_v2`、`X-Codex-Exclude: tools`、`X-Codex-Exclude-Stream-Fields: delta.sequence_number,reasoning.added.encrypted_content`、`X-Codex-Turn-Metadata`。

实际 `input` 是带 `id` 的 item 数组：

- `message`：`role` 为 `developer` / `user` / `assistant`，`content` 是 part 数组，文本 part 为 `{"type":"input_text","text":"..."}`；首轮就包含多段 developer 指令和 `<environment_context>`。
- function 工具调用闭环后，下一轮追加：
  - `{"type":"function_call","id":"fc_...","call_id":"call_...","name":"exec_command","arguments":"{\"cmd\": ...}","status":"completed"}`
  - `{"type":"function_call_output","id":"fco_...","call_id":"call_...","output":"<工具输出字符串>"}`
- 命名空间工具返回与回传的 item 形如：
  - `{"type":"function_call","id":"fc_...","call_id":"call_...","namespace":"goals","name":"get_goal","arguments":"{}","status":"completed"}`
  - 下一轮 Codex 原样带回 `namespace`；Codex 能路由到对应命名空间工具，说明网关输出用 `function_call.namespace` 重建是正确的。
- Codex **不依赖** `previous_response_id`、`store=true` 或 `GET /v1/responses/{id}`；`store: false` 且输入每轮完整携带。这是选择“无状态”的直接依据。

工具定义：

- `{"type":"function","name":"exec_command","description":"...","strict":false,"parameters":{...}}`
- `{"type":"namespace","name":"message_user","description":"...","tools":[{"type":"function","name":"request_user_input",...}]}`
- 在带本地模型目录（`tool_mode: code_mode_only`）的 Codex 中，发送的是 `{"type":"custom","name":"exec","description":"Run JavaScript ...","format":...}` + `wait` 函数。`apply_patch` 等自由文本工具同样走 `custom` 类型。

### 2.2 已实测的 SSE 交互

- 基础事件集：`response.created`、`response.output_item.added`、`response.content_part.added`、`response.output_text.delta/done`、`response.content_part.done`、`response.output_item.done`、`response.function_call_arguments.delta/done`、`response.completed`。
- **reasoning summary**：mock 发送 `response.reasoning_summary_part.added`、`response.reasoning_summary_text.delta/done`、`response.reasoning_summary_part.done`、reasoning 的 `output_item.done`，Codex 正常显示推理摘要并完成工具调用闭环；第二轮请求回传 `{"type":"reasoning","id":"...","summary":[...],"content":null,"encrypted_content":null}`。因此请求转换忽略 reasoning item、响应侧不伪造 `encrypted_content`，与真实 Codex 行为一致。
- **custom 工具**：mock 发送 `custom_tool_call` 的 added / `custom_tool_call_input.delta` / `.done` / output_item.done 后，Codex 实际执行了 `exec`（JS 脚本）并回传：
  - `{"type":"custom_tool_call","id":"ctc_...","call_id":"...","name":"exec","input":"text(\"hello from custom exec\")","status":"completed"}`
  - `{"type":"custom_tool_call_output","id":"ctco_...","call_id":"...","output":[{"type":"input_text","text":"Script completed\n..."},{"type":"input_text","text":"hello from custom exec"}]}`
  关键点：`custom_tool_call_output.output` 可能是**纯文本 part 数组**，请求转换必须拼接文本，而不是把整个数组序列化成 JSON 送给 Chat 上游。
- Codex 二进制中存在 reasoning summary、custom tool input、`response.failed` 的处理字符串，但未发现 `response.incomplete` / `response.reasoning_text.delta` 的处理；v1 终止事件只用 `response.completed` 和 `response.failed`，正常结束即使 `finish_reason=length` 也发 completed。

### 2.3 之外仍要注意的点

- Codex 请求 `include: ["reasoning.encrypted_content"]`，但 Chat 上游没有可回传的加密推理；网关不伪造它，reasoning 只作为 summary 展示，`reasoning` item 在多轮请求中被忽略。
- 远程压缩：请求头声明了 beta feature，但未见实际调用；v1 不实现 `/v1/responses/compact`，Codex 需要压缩时应回退客户端本地压缩（必须在 E2E 阶段验证，未验证前不算承诺）。
- WebSocket 传输（`responses_websockets`）不支持；Codex 侧使用 HTTP `wire_api = "responses"`。
- `prompt_cache_key`、`client_metadata`、`reasoning`、`include` 等非 Chat 字段不会转发上游，避免兼容上游因未知字段返回 400；供应商特性走渠道级 `extra_body`/`extra_headers`。
- 以上 reasoning/custom 验证是对 Codex 直接 mock 的协议面；经本网关完整链路的验证由集成测试与真实 Codex E2E 完成。

## 3. 兼容范围

### 3.1 纳入 v1

- `POST /v1/responses`：`stream=true`（SSE）与 `stream=false`（同步 JSON）；`GET /v1/models`（转接上游 `{base_url}/models` 并合并去重）；`GET /healthz`。
- 上游渠道格式（新增）：每个渠道可配 `api_format: "chat"`（默认，经 Chat 转换）或 `"responses"`（原生 Responses API 直通）。`responses` 渠道将下游请求体原样 POST 到 `{base_url}/responses`（仅按 `upstream_model` 改写 `model`，`extra_body` 只补缺失键），把上游 2xx 状态码、`Content-Type` 与 JSON/SSE 字节直接透传；同一模型可混用两种格式，按统一优先级/权重选择并在首字前故障转移；只有实际尝试到 `chat` 渠道时才惰性执行 Chat 转换，因此 Chat 不兼容的请求仍可能由后续 `responses` 渠道直通成功。
- 请求：`input` 字符串或 item 数组；role `system`/`developer`/`user`/`assistant`；文本 part `input_text`/`output_text`/`text`；user 图片 `input_image`（`image_url` 形式）；工具历史 `function_call`、`function_call_output`、`custom_tool_call`、`custom_tool_call_output`；工具定义 `function`、`custom` 及包含 function/custom 的 `namespace` 分组；并行工具调用。
- 请求字段：`instructions`、`tool_choice`（字符串或指定 function/custom）、`parallel_tool_calls`、`max_output_tokens`、`temperature`、`top_p`、`text.format`（text/json_object/json_schema）；忽略 `reasoning`/`store`/`include`/`metadata` 等非 Chat 字段。
- 响应：SSE 文本、reasoning summary、function_call、custom_tool_call 的 added/delta/done；`response.created`/`in_progress`/`completed`/`failed`；同步 JSON 响应对象与流式 `completed.response` 同构；usage（prompt/completion/total/cached/reasoning，缺失为零值结构）。
- 工具输出 id 前缀 `msg_`/`rs_`/`fc_`/`ctc_`，调用关联 id 为 `call_...`；namespace 用 `namespace` 字段还原。
- 下游免鉴权（任意 Authorization/api_keys 忽略）、统一错误 envelope、单 YAML 配置、Docker Compose 部署。

### 3.2 明确不支持（v1）

- （`chat` 渠道）`previous_response_id`、`conversation`、`store` 的服务端语义、`GET/DELETE /v1/responses/{id}`、响应列表与检索；这些字段在 `responses` 渠道上会原样透传给上游，是否支持由上游决定。
- Files API、`input_file` / `file_id`、`input_image.file_id`、容器/代码解释器托管、MCP 服务端托管调用。
- （`chat` 渠道）内置工具类型（`web_search`、`file_search`、`computer_use_preview`、`image_generation`、`code_interpreter`、`local_shell` 等）丢弃并 warning，不转发；`tool_choice` 显式指向被丢弃工具时 400。`responses` 渠道不改写 tools，原样交给上游，由上游支持情况决定。
- （`chat` 渠道的网关转换）`background: true`、流式续传 `starting_after`、`response.incomplete`（见 2.2 的取舍）；`responses` 渠道按上游原始事件透传，网关不合成这些事件。
- `/v1/responses/compact` 远程压缩；上游原生 Anthropic/Gemini 协议；WebSocket；浏览器 CORS；多租户配额/计费；Redis 共享限流；YAML 热加载。
- `chat` 渠道上游非 SSE 响应（即使 `stream=true` 返回整段 JSON）：按上游错误处理并在首字前尝试下一渠道。`responses` 渠道只要求 2xx 且存在响应体，状态码/`Content-Type`/字节原样透传，不校验其是否为合法 SSE 或 Responses JSON。

## 4. 总体架构

```text
Codex / 任意 Responses 客户端
        │  POST /v1/responses (JSON；stream=true 时期望 SSE)
        ▼
┌──────────────────────── Fastify (src/app.ts) ─────────────────────────┐
│ JSON body（不校验下游 Authorization）→ Router.candidates(model)       │
│   ▼                                                                    │
│ UpstreamClient.openNegotiated：逐个渠道尝试（优先级+SWRR，首字前转移） │
│   ├─ api_format=chat：按需 translateRequest → POST /chat/completions   │
│   │    OpenedStream(ChatChunk) → ResponsesStreamTranslator → SSE       │
│   └─ api_format=responses：不改写地 POST /responses（仅映射 model）    │
│        OpenedResponsesStream(raw bytes/status/content-type) → 原样透传 │
│   ▼                                                                    │
│ hijack + writeHead + pipeline(Readable.from(…), raw)；非流式则聚合后返回 │
└────────────────────────────────────────────────────────────────────────┘
        │  chat 渠道：POST {baseUrl}/chat/completions
        │  responses 渠道：POST {baseUrl}/responses
        ▼
OpenAI Chat Completions 兼容上游 / 原生 Responses 上游（同一模型可混用）
```

源码模块：

| 模块 | 职责 |
| --- | --- |
| `src/errors.ts` | 共享错误类型与 Responses/OpenAI 错误 envelope |
| `src/config.ts` | YAML 加载、`${VAR}` 展开、zod 校验与 camelCase 配置类型 |
| `src/protocol/types.ts` | `ToolRegistry`、`RequestPlan`、`ChatChunk`、id 生成 |
| `src/protocol/request.ts` | Responses 请求 → Chat 请求 |
| `src/protocol/stream.ts` | Chat chunk 流 → Responses SSE 事件 / `collectResponse` |
| `src/router.ts` | 优先级分组 + 平滑加权轮询候选排序 |
| `src/upstream.ts` | undici 上游请求、双格式协商与 Responses 直通透传、Chat SSE 增量解析、上游 `/models` 转接、超时、首字前故障转移 |
| `src/app.ts` | Fastify 应用工厂、路由、SSE 管线、错误与日志（不校验下游 Authorization） |
| `src/index.ts` | CLI `--config PATH`、启动与优雅关闭 |

设计要点：

1. **协议与网络解耦**：请求映射、流式状态机、上游/路由、HTTP 层可独立单测；协议层不依赖 Fastify/undici。
2. **故障转移边界明确**：`UpstreamClient.openNegotiated` 在 chat 渠道拿到第一条可见 ChatChunk、或在 responses 渠道拿到上游 2xx 与首个非空响应体字节之前不 resolve；返回后由 API 写字节，chat 流中错误以 `response.failed` 结束，responses 透传流中错误只终止下游流，均不中途换渠道。
3. **逐事件惰性解析**：SSE 解析不能把一次网络读取中的多个事件批量处理；内容后紧跟 error 时必须先让消费方拿到已解析的 content。这是早期实现曾出现、TS 版必须持续覆盖的回归点。
4. **无状态**：没有响应存储；Codex 每轮携带完整 input；无 Redis/Postgres。
5. **名称重映射集中**：namespace/custom 的扁平化、去冲突、反向还原只由 `ToolRegistry` 负责。
6. **配置即文件**：`config/config.yaml` 是唯一应用配置；`${VAR}` 仅作值占位符，启动时展开，缺失即失败；TS 配置对象为 camelCase，YAML 字段保持 snake_case 兼容。
7. **流式背压与断开**：Fastify `hijack` 后用 `Readable.from(asyncGenerator)` + `pipeline` 接到 `reply.raw`；客户端断开会销毁 source，`finally` 中关闭上游连接；不能把 `return()` 误发成 `response.failed`。

详细函数签名、字段和错误映射见 [docs/contracts.md](contracts.md)。

## 5. 公开 API 契约

| 方法与路径 | 下游鉴权 | 说明 |
| --- | --- | --- |
| `POST /v1/responses` | 不需要 | 主端点；Responses JSON；`stream` 缺省 false；Authorization 被忽略 |
| `GET /v1/models` | 不需要 | 转接各启用上游的 `GET {base_url}/models`，按配置顺序合并并按 id 去重；Authorization 被忽略；返回的是上游模型 id（不等于网关可路由的 `models[].name`） |
| `GET /healthz` | 否 | 存活检查 |

错误统一为 `{"error":{"message","type","param","code"}}`。网关不产生 401。状态码：400 请求/转换不合法（含 `invalid_json`、`invalid_request`、`duplicate_tool`）或上游拒绝请求；404 模型未配置或上游模型不存在；429 所有可用渠道均因限流失败；502 上游失败/鉴权失败/不可用；503 无可用渠道（`no_channel_available`）；504 上游超时；500 未预期内部错误。SSE 开始后发生的上游错误 HTTP 状态仍为 200，只以唯一的 `response.failed` 结束。

SSE 事件集合：`response.created`、`response.in_progress`、文本 `output_text.delta/done`、推理 `reasoning_summary_*`、工具 `function_call_arguments_*` / `custom_tool_call_input_*`、`output_item.added/done`、`content_part.added/done`，最终唯一 `response.completed` 或 `response.failed`。所有事件含 `type` 和递增 `sequence_number`。

## 6. 关键转换规则摘要

| Responses 侧 | Chat 侧 | 备注 |
| --- | --- | --- |
| `instructions` + system/developer 消息文本 | 首位一条 `system` 消息 | 按出现顺序合并，空串忽略 |
| user/assistant 文本 message | `user` / `assistant` 消息 | part 合并（user/assistant `\n`；system 段落 `\n\n`） |
| `input_image`（user，有 `image_url`） | `image_url` part | 仅 vision 上游可用；`file_id` 形式不支持 |
| `function_call` / 连续多个 | assistant `tool_calls`（连续 call 合并） | Chat 名字经 registry 映射；`arguments` 原样 |
| `custom_tool_call` | assistant `tool_calls`，arguments=`{"input": raw}` | 上游按 function 调用，回来还原为 custom |
| `function_call_output` / `custom_tool_call_output` | `role=tool` 消息 | 字符串原样；纯文本 part 数组合并文本（Codex custom 实测）；其它 JSON 紧凑序列化 |
| `reasoning` item | 忽略 | 不伪造 encrypted reasoning |
| `tools.function` + namespace 内 function/custom | Chat function，名字 `${ns}__${name}`（必要时 hash/截断/去冲突） | 返回时写回 `function_call.namespace` / `custom_tool_call.namespace` |
| `tools.custom` | Chat function，固定 `input` 包装 schema | 返回时转成 `custom_tool_call.input` |
| 内置工具类型 | 丢弃（warning） | `tool_choice` 冲突时 400 |
| `tool_choice` 对象 | `{"type":"function","function":{"name":chatName}}` | function/custom 都这样指定 |
| `max_output_tokens` | `max_tokens` 或 `max_completion_tokens`（渠道配置） | 由 UpstreamClient 填 |
| `temperature` / `top_p` | 同名转发 | 仅当请求提供 |
| `text.format=json_schema/json_object` | `response_format` | 形状转换 |
| `store`/`include`/`reasoning`/`prompt_cache_key` 等 | 不转发 | 上游兼容性优先 |
| Chat `reasoning_content`（字段名可配） | reasoning summary 事件 | `reasoningField: null` 可关闭 |
| Chat `delta.tool_calls` | function_call / custom_tool_call item | 按 index 聚合，流式 arguments |
| Chat `finish_reason` | 正常结束统一 completed | 不发 incomplete |
| Chat usage | Responses usage 结构 | 缺失时零值结构 |

## 7. YAML 配置设计

字段、默认值和注释见 [config/config.example.yaml](../config/config.example.yaml) 与 [src/config.ts](../src/config.ts)。结构：

```yaml
server:
  host: "0.0.0.0"
  port: 18080
  log_level: "INFO"
models:
  - name: "gpt-5.1-codex-mini"
    channels:
      - id: "primary"
        api_format: "chat"                       # chat | responses
        base_url: "https://api.example.com/v1"   # chat 追加 /chat/completions；responses 追加 /responses
        api_key: "..."
        upstream_model: "deepseek-v4-pro"
        priority: 0
        weight: 3
        enabled: true
        auth_header: "Authorization"
        auth_prefix: "Bearer "
        connect_timeout_sec: 10
        first_byte_timeout_sec: 60
        idle_timeout_sec: 120
        include_usage: true
        max_tokens_field: "max_tokens"           # 或 max_completion_tokens
        reasoning_field: "reasoning_content"     # 或 reasoning / null
        extra_headers: {}
        extra_body: {}
```

校验规则（zod strict）：顶层/模型/渠道未知字段报错；模型名唯一；同模型 channel id 唯一；至少一个 enabled 渠道；旧式 `server.api_keys` 可省略，若保留则仅按 `{name,key}` 数组校验后忽略、不参与鉴权（示例已不含该字段）；`base_url` 必须 `http(s)://` 且带 host；`priority>=0`、`weight>=1`、三个超时 >0；`extra_body` 不能覆盖协议受控字段；`${VAR}` 缺失、文件不可读/YAML 语法错误/校验错误都让启动失败并打印定位。`host`/`port`/`log_level` 均来自 YAML；配置目录只读挂载。

热重载语义：`createApp` 以 YAML 路径启动时挂载文件监听（`fs.watchFile` 轮询，兼容 Docker 目录 bind mount；去抖 + 串行 reload）。有效变更后原子切换当前配置，`models`/`channels`、`logLevel` 等对新请求立即生效（`api_keys` 字段已不参与鉴权）；在途请求/流继续使用已获取的 opened/旧快照完成，不中断。`server.host`/`server.port` 变更不重绑监听，只记录 warning，需重启容器。无效 YAML、校验失败或文件暂时不可读时记录错误、**保留旧配置**、进程不崩溃；修复保存后下一次变更可再次生效。`app.close()` 停止监听。监听间隔默认 500~1000ms，测试可注入 30~50ms。日志只记录成功/失败摘要，不输出密钥或完整配置。

## 8. 路由、故障转移、超时

1. 候选顺序：按 `priority` 升序分组；组内平滑加权轮询（nginx 式）选起始渠道，其余按 weight 降序 + 配置顺序；每个优先级组每次调用推进一步（状态按模型维护、并发安全）；再拼下一优先级组。
2. 尝试流程：按候选顺序请求，每渠道最多一次；空 role-only/keepalive 不视为成功；拿到第一条可见增量（content、reasoning、tool_call、finish_reason、usage）后 `open` 才 resolve。
3. 触发转移（仅首字前）：建连失败、首字/读取超时、HTTP 408/429/5xx、首个可见增量前断流或内嵌 error、非法 SSE、200 非 SSE。
4. 不转移：其它 4xx（400/401/403/404/422 等），立即按契约映射返回；不浪费其它渠道。
5. 取消与断开：客户端断开时 pipeline 销毁 source，generator 提前 return，`finally` 关闭 opened；不记为渠道故障、不重试。
6. 超时三层：`connectTimeoutSec` 建连（undici Agent）；`firstByteTimeoutSec` 覆盖发起请求到首个可见 chunk（含等响应头）；`idleTimeoutSec` 覆盖建立后相邻可见 chunk 等待（role-only/keepalive 不重置）；超时必须取消请求并清理定时器/连接。
7. 全部候选耗尽：纯 429→429、纯超时→504、其余→502；错误消息可含渠道 id/状态码/截断摘要，必须脱敏 apiKey。
8. v1 不做被动健康检查/熔断。

## 9. 安全与运维

- 下游**免鉴权**：不要求也不校验 `Authorization`/API Key，任意客户端凭据头一律忽略；旧配置的 `server.api_keys` 可保留但被忽略。网关没有内置访问控制，应只部署在本机/受信内网，公网或多租户场景必须在反向代理/API 网关/VPN 层做鉴权并限制 18080 的暴露面。
- 不记录 Authorization、apiKey、messages/prompt、完整上游错误体；错误对下游不泄漏堆栈/密钥。
- Fastify `bodyLimit` 至少 32 MiB，适配 Codex 大上下文；不启用 CORS、不暴露 API 文档页。
- 容器多阶段构建只复制运行产物；非 root 运行（uid/gid 10001）；YAML 只读挂载；不需要 Docker socket。
- `/healthz` 供 Docker healthcheck；日志到 stdout/stderr；pino 级别来自 YAML 并随热重载更新（`app.log.level`）。
- 热重载失败必须是“降级”而非崩溃：旧配置继续服务；监听继续工作；只有启动时首次加载失败才拒绝启动（退出码非零）。
- 单容器单进程；更高并发先横向复制独立网关实例（无共享状态）。
- 依赖锁定 `package-lock.json`；Docker 构建用 `npm ci`；支持可选 npm registry 构建参数，内网/离线文档给出镜像导入导出与 npm 缓存思路。

## 10. 测试与验收

| 层级 | 范围 | 方式 | 通过标准 |
| --- | --- | --- | --- |
| 类型检查与构建 | 全部 src/tests 类型、`tsc` 产 dist | `npm run typecheck`、`npm run build` | 无错误 |
| 单元测试 | ToolRegistry、请求转换、流式状态机、非流式聚合、配置、路由/加权、上游 SSE/超时/转移、Fastify 免鉴权行为与错误 | Vitest + 本地 Node HTTP mock/fake upstream | 全部通过；不访问公网 |
| 集成测试 | 真实 Fastify 网关 + 真实 upstream/router/协议 + 本地 mock Chat SSE 上游 | Vitest + 真实 TCP | 覆盖端点、免鉴权/忽略 Authorization 与旧 api_keys、文本/reasoning、function/custom/namespace 闭环、并行工具、优先级与首字前转移、流中失败、断开清理；与旧 55 项行为等价 |
| 热重载 | 临时 YAML + 短轮询间隔启动真实网关；改 models/channels、非法配置、修复后生效、在途长流不中断、关闭后停止监听 | 单测 + 集成测试（真实文件监听） | 有效变更对新请求生效（任意/缺失 Authorization 仍被忽略）；无效配置保留旧配置；修复后恢复；在途流不失败；无悬挂 watcher |
| 真实 Codex E2E | 临时 `CODEX_HOME` 的 Codex CLI 经网关与 mock Chat 上游：text、function_tool、namespace_tool、mixed；可选 custom_tool（code-mode `exec`） | `tests/e2e/runCodexE2e.ts`（tsx）+ Vitest 包装 | Codex 正常退出、最终文本符合预期、mock 收到正确 Chat 请求与工具结果；不碰真实 `~/.codex` |
| Docker | `docker compose build/up`、只读 YAML 挂载、healthz、真实 Codex 经容器网关 text + 工具闭环 | Compose + E2E runner `--gateway-url` 外部模式 | 镜像构建成功、容器 healthy、外部模式 E2E 通过、日志无密钥 |
| 迁移收尾 | 删除 Python 运行代码、测试、配置、虚拟环境；文档/命令/脚本一致 | 人工检查 + 全量复跑 | 仓库只保留 TS/Node 实现与相关文档，无失效引用 |

E2E 的 Codex 可通过 `--codex-bin`/`CODEX_BIN` 指定（本机不在 PATH）；无 Codex 时清晰 SKIP 并以 0 退出；Vitest 中自动 skip。测试不依赖固定端口（`127.0.0.1:0` 等）。

## 11. 并行实施：TypeScript 迁移用 7 个子会话

### 11.1 为什么是 7 个

- TS 迁移的核心实现面仍是三个独立可并行模块：请求转换、流式转换、上游+路由；共享类型/配置/错误由主会话先完成并冻结，避免互相等待。
- HTTP 运行时（Fastify 接线与 SSE pipeline）单独由一人负责，可用 fake upstream 自测，不与网络实现耦合。
- 测试面在 TS 迁移中明显变大：**集成测试夹具 + 55 项行为迁移**与**真实 Codex E2E 夹具**（含临时 CODEX_HOME、CLI、自定义工具场景、Docker 外部模式）可以独立进行，各给一个子会话比捏在一个 QA 会话里更快、更清晰；再加上 Docker/文档更新。7 个是当前上限 8 下兼顾并行度与交接成本的选择。此前 Python 阶段为 6 个（QA 合并）；TS 迁移把 QA 拆成集成与 E2E 两个。

### 11.2 分工

| # | 子会话 | 负责内容 | 独占文件 |
| --- | --- | --- | --- |
| 1 | `ts-protocol-request` | Responses→RequestPlan（消息/工具/历史/JSON schema/校验/错误） | `src/protocol/request.ts`、`tests/unit/request.test.ts`、`tests/unit/toolRegistry.test.ts` |
| 2 | `ts-protocol-stream` | ChatChunk 流→Responses SSE；文本/推理/function/custom；collectResponse | `src/protocol/stream.ts`、`tests/unit/stream.test.ts` |
| 3 | `ts-upstream-routing` | undici 上游客户端、惰性 SSE 解析、超时、首字前转移；优先级 + SWRR 路由 | `src/router.ts`、`src/upstream.ts`、`tests/unit/router.test.ts`、`tests/unit/upstream.test.ts` |
| 4 | `ts-api-runtime` | Fastify 应用工厂、免鉴权路由、SSE pipeline、错误/日志、models/healthz、CLI、应用生命周期、**YAML 热重载监听与运行时切换** | `src/app.ts`、`src/configWatcher.ts`（可选）、`src/index.ts`、`tests/unit/app.test.ts` |
| 5 | `ts-integration-tests` | TS mock Chat 上游、SSE/配置辅助、集成测试（端点/流式/工具循环/容错/断开/**热重载**） | `tests/helpers/**`、`tests/integration/**` |
| 6 | `ts-e2e-codex` | TS mock 上游与真实 Codex runner、custom_tool 场景、Docker 外部模式支持、E2E README | `tests/e2e/**` |
| 7 | `ts-devops-docs` | Node Dockerfile、Compose、.dockerignore、README、部署与 Codex 文档 | `Dockerfile`、`.dockerignore`、`compose.yaml`、`README.md`、`docs/deployment.md`、`docs/codex-setup.md` |

主会话（lead）负责：TS 工程骨架/依赖/`tsconfig`/Vitest 配置、共享 config/errors/types、TS 契约与方案、启动 7 个子会话、整合审查、删除 Python 残留、全量测试、Docker + 真实 Codex 外部模式验证、最终提交。

实施期间需求方追加了“YAML 热重载”，主会话通过契约更新把它纳入 `ts-upstream-routing`（`updateConfig`）、`ts-api-runtime`（watcher/切换/回滚）、`ts-integration-tests`（热重载集成用例）和 `ts-devops-docs`（文档口径）的职责，没有增加新的子会话。

### 11.3 并行开发规则

- 所有子会话先读 `docs/contracts.md`、`src/errors.ts`、`src/config.ts`、`src/protocol/types.ts`；迁移期间曾以旧 Python 实现作行为对照（现已删除），TS 代码不 import/启动 Python 进程。
- 只写自己名下文件；不运行 git；不改 `package.json`/lockfile；不安装依赖；发现问题汇报 lead，不越权修改他人模块。
- 测试必须离线、可重复、不依赖固定端口/执行顺序；不访问真实 `~/.codex`。
- 子会话完成定义：代码 + 自己的测试通过（或明确说明依赖模块未就绪的项）+ 实际命令/结果 + 风险与偏差。

### 11.4 整合顺序

1. 主会话建 TS 骨架、安装依赖、冻结契约（已完成）。
2. 并行启动 7 个子会话；期间主会话更新方案、准备 Node 基础镜像，不重复实现其负责文件。
3. 子会话产出后主会话逐层验证：类型检查/构建 → 协议单测 → 上游/路由单测 → API 单测 → `ts-integration-tests` 集成测试（真实模块） → 真实 Codex E2E（含 custom_tool 可能性） → Docker 构建/Compose/外部模式 E2E。
4. 修复跨层问题（只改必要文件，复查契约一致性）；拒绝/缩减与契约不符的测试。
5. 验证热重载（已完成）：真实文件监听下修改 keys/models/channels、非法配置回滚、在途流不中断、Docker 容器内 bind mount 热重载。
6. 删除 Python 残留（已完成：`app/`、`tests/**/*.py`、`pyproject.toml`、`.venv`、pytest 缓存、`.research` 等），更新 `.gitignore` 与文档，无失效引用。
7. 最终从干净状态复跑：`npm run typecheck`、`npm run build`、`npm test`（unit+integration，E2E 视 Codex 可用性）、`docker compose build/up` 冒烟、真实 Codex 经容器网关的外部模式、容器热重载。
8. 提交并汇报，附测试数量、镜像和 E2E 实际结果、已知边界（实际结果见第 14 节）。

## 12. 交付物清单

- 源码：`src/`（Fastify 运行时 + 协议转换 + 路由/上游 + 配置/错误/类型）。
- 工程：`package.json`、`package-lock.json`、`tsconfig.json`、`tsconfig.build.json`、`vitest.config.ts`。
- 配置：`config/config.example.yaml`（本地 `config/config.yaml` 不入库）。
- 容器：`Dockerfile`、`.dockerignore`、`compose.yaml`。
- 测试：`tests/unit/`、`tests/integration/`、`tests/e2e/`（含 mock/runner/README）。
- 文档：`README.md`、`docs/development-plan.md`、`docs/contracts.md`、`docs/deployment.md`、`docs/codex-setup.md`。
- 最终仓库不含 Python 实现/测试、`pyproject.toml`、`.venv`、`.research` 等迁移或研究残留。

## 13. 风险与待验证项

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| Node/TS 流式实现细节（Readable 背压、Fastify hijack、undici body 取消） | 半截流、连接泄漏、客户端断开处理错误 | 契约明确 pipeline 与惰性解析；集成测试覆盖断开/流中错误；真实 Codex/Docker 端到端复核 |
| 下游免鉴权带来的暴露风险 | 任何能访问 18080 的客户端都可调用模型网关、消耗上游配额 | 仅绑定本机/受信网络；公网或多租户部署在反向代理/API 网关/VPN 层做鉴权并限制来源；文档与 Compose 注释明确提示 |
| Codex 版本差异（新字段/事件/工具类型、namespace 工具可能不出现） | 兼容面变化/E2E skip | 请求侧容忍未知顶层字段；响应按实测事件；E2E 在缺少 namespace/custom 工具时清晰 skip；保留 direct-mock 验证记录 |
| custom 工具经 Chat 包装后的真实模型表现 | 上游模型不理解 `{"input": ...}` 包装或 freeform 内容 | 包装 schema 固定并在契约/文档说明；本地 mock 验证映射；真实模型效果取决于上游，需实际渠道验收 |
| 远程压缩/长会话 | Codex 可能调用未实现的 `/responses/compact` | v1 不实现，触发时 404；E2E/文档标注未验证及前置条件，后续按需扩展 |
| `response.incomplete` 不被当前 Codex 处理 | 截断被当正常结束 | v1 统一 completed；记录为已知边界；后续按 Codex 版本支持情况再引入 |
| npm 依赖/Node 版本兼容（undici 8 需 ≥22.19；Vitest 5 支持 22.12+/24/26+，交集为 `^22.19 || ^24 || >=26`） | 构建/运行失败 | `engines` 声明为交集；Docker 固定 `node:24-slim`；`package-lock.json` + `npm ci`；本机 Node 27 与 Docker Node 24 都实测 |
| Docker 基础镜像拉取受网络/镜像站影响 | 本地构建受阻 | 本机已确认 Docker Hub 直连受限；通过可用镜像站拉取 `node:24-slim` 并打标准标签完成本地验证，Dockerfile 不写死私有镜像；文档给镜像导入/内网源方案 |
| 迁移期间新旧文件/文档混杂（已处理） | 失效引用、重复实现 | 已统一删除 Python 残留并清理旧命令/旧测试引用；当前仓库只保留 TS 命令 |
| Fastify JSON 错误/404 默认格式与统一 envelope 不一致 | 客户端解析错误差异 | 契约要求 JSON parser 错误映射统一 envelope；404 可默认；单测覆盖非法 JSON/空 body/不支持 content-type |

## 14. 当前实施状态

截至最终验证（2026-12-29）：

- **实现状态**：已完全切换为 TypeScript + Node.js。运行时为 Fastify 5.12.10 + undici 8.14.1 + zod 4.6.7 + yaml 2.9.1；TypeScript 5.9.3（strict，ESM/NodeNext）；测试为 Vitest 5.1.2。本机开发运行时为 Node 27.0.0-alpha.0.5.0，Docker 运行时为 `node:24-slim`（Node v24.24.0）。Python 实现、18 个 Python 测试文件、`pyproject.toml`、`.venv`、pytest/ruff 缓存与 `.research` 研究文件均已删除；最终仓库只保留 TS/Node 实现与文档。
- **静态验证**：`npm run typecheck` exit 0；`npm run build` exit 0，生成 `dist/index.js` 等产物。
- **测试结果**：加入“上游渠道 `api_format: chat | responses` 双格式”后，`npm run typecheck`、`npm run build` 通过；`tests/unit` + `tests/integration` 共 14 个文件、**584 项全部通过**（0 失败、0 跳过，约 5.1s），构成为单元 519 项（请求转换 297、ToolRegistry 21、流式转换 36、路由 12、上游客户端 80、Fastify 运行时/热重载/CLI 73）+ 集成 65 项（含热重载 5 项、Responses 透传 5 项）；真实 Codex E2E `tests/e2e/codex.e2e.test.ts`：`text`、`function_tool`、`namespace_tool`、`mixed` **4 项通过**，`custom_tool` 因本机更新后的 Codex/模型目录不再暴露 custom 工具而 **SKIP**（runner 明确报告为环境工具面限制）；无 Codex 时 E2E 自动 skip，其余测试仍全部通过。
- **免鉴权验证**：单元与集成测试覆盖“无 Authorization、错误 Bearer、Basic/Token、空 Bearer、带空格的任意值”均不返回 401，`/v1/models` 与 `/v1/responses` 正常处理；旧式 `server.api_keys` 可加载但被忽略；携带任意 Authorization 的重载后请求同样被忽略。真实容器验证：不带 Authorization、错误 Bearer、Basic、空 Bearer、任意 Bearer 访问 `/v1/models` 均返回 200；不带 Authorization 与带错误 Bearer 的 `/v1/responses` 均返回 200（`E2E_TEXT_OK`）。
- **热重载验证**：单元测试 6 项 + 集成测试 5 项（真实临时 YAML、短轮询间隔）通过：修改 `models`/`channels` 后新请求走新渠道、`/v1/models`（转接上游后）反映新渠道的上游列表，任意/缺失 Authorization 仍被忽略；非法 YAML 与 schema 校验失败时保留旧配置，修复后自动生效；在途慢速长流在重载期间完整完成；`app.close()` 后 watcher 停止。真实 Docker 容器内额外验证：修改挂载的 `config/config.yaml` 新增 `reloaded-model` 后无需重启，日志出现 `config.reload ok generation=2 models=3 channels=3`（该次验证时 `/v1/models` 尚未改为上游转接）。
- **`/v1/models` 转接验证**：单测/集成覆盖各启用渠道并发 `GET {baseUrl}/models`（渠道鉴权头、Accept JSON、无请求体）、按配置顺序合并并按 id 去重、失败渠道跳过、全部失败映射 429/504/502（503 无渠道/已关闭）、非法响应不回传上游 body、`updateConfig` 后使用新渠道、下游 Authorization 仍忽略；真实配置上游（30 个模型）经临时端口 28090 的网关闭环验证：无 Authorization `GET /v1/models` 返回 200，包含 `DeepSeek-V4.1-Flash` 等 30 个上游模型 id。注意运行在 18080 上的旧进程需重启后才会加载该功能。
- **上游双格式验证**：单元测试新增 10 项覆盖 `openNegotiated`：responses 渠道的 `POST {baseUrl}/responses` URL/渠道鉴权/原始 JSON 请求体（仅按 `upstreamModel` 改写 `model`）、原始 SSE 与 JSON 字节透传、`Accept` 随 `stream` 切换、responses↔chat 双向首字前故障转移与惰性 Chat 转换、Chat 不兼容请求跳过 chat 候选后由 responses 候选成功、无 responses 候选成功时抛出原始 Chat 转换错误、responses 渠道不可转移 4xx 不换渠道、首个非空字节超时后转移、流中断映射 `upstream_stream_error`、chat-only `open()` 忽略 responses 渠道。集成测试新增 5 项（真实 Fastify + 真实 UpstreamClient + 本地 mock Responses 上游）：下游原始 SSE 字节/状态/`Content-Type` 原样回传且上游只收到映射后的 `model` 与渠道密钥（下游 Authorization 不转发）、非流式上游 JSON 字节原样回传、responses 主渠道 503 后 chat 备渠道转换成功、chat 主渠道对 `previous_response_id` 转换失败后 responses 备渠道原样透传成功、全部 responses 渠道失败映射 429 且错误消息不泄漏上游 body。未对真实第三方 Responses 上游做在线联调（使用本地 mock 经真实 HTTP 验证透传）；该功能尚未重新构建/验证 Docker 镜像。
- **Docker 验证**：`docker compose build` 成功构建 `chat2responses:local`（Node 24 多阶段、非 root、仅生产依赖，runtime 镜像不含 config）；容器以只读挂载 `./config` 启动并达到 `healthy`。验证时宿主机 `18080` 被一个仍在运行的旧版 `node dist/index.js` 进程占用（不是本次启动，未终止），因此用临时 Compose override 将宿主端口发布为 `28080`（容器内仍监听 18080，`compose.yaml` 默认仍为 `18080:18080`），`GET http://127.0.0.1:28080/healthz` 返回 `{"status":"ok"}`。容器日志扫描未出现占位 Authorization、上游 key。
- **真实 Codex + Docker E2E**：经 `http://127.0.0.1:28080` 的容器网关以外部模式运行 `tests/e2e/runCodexE2e.ts`（未传 `--gateway-api-key`，网关配置也没有 api_keys，Codex 仍会发送占位 Authorization），`text`、`function_tool`、`namespace_tool`、`mixed` 四个场景全部 PASS；以 `deepseek-flash` + `--model-catalog C:/Users/Administrator/.codex/models.json` 运行 `custom_tool`（Codex code-mode custom `exec`）也 PASS（2 轮请求，最终 `E2E_CUSTOM_TOOL_OK`；mock 默认端口为错开的 18090）。本地模式 5 个场景同样全部 PASS。
- **待人工确认的边界**：本机 Docker Hub 直连受限且默认镜像站 `docker.aityp.com` 返回 401，验证时从可用镜像站拉取 `node:24-slim` 后打标准标签完成构建；Dockerfile/Compose 未写死私有镜像，目标环境可按 docs/deployment.md 配置 npm 源或导入镜像。远程压缩、`response.incomplete`、真实上游模型对 custom 包装与 `reasoning_field` 的适配仍按第 13 节作为已知边界，由真实渠道验收。
