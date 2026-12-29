# chat2responses

面向 Codex CLI / Codex 桌面端的无状态协议网关：对下游提供 OpenAI **Responses API**（`POST /v1/responses`，支持 SSE 流式与同步 JSON），对上游调用一个或多个 **OpenAI Chat Completions 兼容**渠道，并完成流式协议转换、路由与首字前故障转移。

实现语言为 **TypeScript + Node.js（Fastify）**，ESM、strict 模式；源码在 `src/`，由 `tsc` 编译到 `dist/`。

## 特性

- **协议转换**：Responses ↔ Chat 请求/响应双向转换，覆盖文本、推理摘要、`function` / `custom` / `namespace` 工具调用、并行工具调用、工具结果回传、`tool_choice`、`max_output_tokens`、`temperature` / `top_p`、`text.format`（`json_object` / `json_schema`）。
- **模型列表转接**：`GET /v1/models` 会向上游每个启用的渠道请求 `{base_url}/models`（沿用各自 `api_key`/鉴权头/超时），按配置顺序合并 `data` 并按模型 id 去重返回；某个渠道失败会被跳过，全部失败时返回统一错误 envelope。
- **多渠道路由**：按 `priority` 分级，同优先级内按 `weight` 平滑加权轮询；仅在拿到首个可见增量之前做故障转移（建连失败、超时、HTTP 408/429/5xx、首字前流中断或非法响应）。流开始后的上游错误以 `response.failed` 结束当前响应，不切换渠道。
- **下游免鉴权**：调用 `/v1/responses`、`/v1/models` 不需要 API Key；不携带 `Authorization` 或携带任意 Bearer / Basic / 任意字符串都一律忽略、不校验。旧 YAML 中的 `server.api_keys` 可保留但不再生效；只有上游渠道使用 `api_key`。
- **无状态**：不保存响应，不依赖 Redis / Postgres，单容器即可运行；Codex 每轮在 `input` 中携带完整上下文。
- **配置即文件 + 热重载**：一个 YAML 管理模型与上游渠道；支持 `${VAR}` 占位符；保存修改后的文件后，网关通过 watch 轮询（约 1 秒内）自动重新加载并原子生效，无需重启（`server.host` / `server.port` 例外，见下文）。
- **安全与部署**：容器非 root 运行（uid 10001）、配置只读挂载、日志不记录 Authorization/密钥/完整 prompt；Node.js 多阶段镜像（仅生产依赖）、Node 内置 `fetch` 健康检查，无外部数据库或缓存依赖。

## 架构与请求流

```text
Codex / 任意 Responses 客户端
      │  POST /v1/responses（Authorization 可选且被忽略）
      ▼
Fastify 网关（src/）
  解析 JSON → 请求转换（Responses → Chat，RequestPlan）→ 路由选择渠道
      │
      │  POST {base_url}/chat/completions（stream=true，携带上游渠道密钥）
      ▼
一个或多个 OpenAI Chat Completions 兼容上游
      │  Chat SSE
      ▼
网关：逐事件解析上游 SSE → 实时转换为 Responses SSE 事件 / 同步响应
```

主要模块：

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | CLI 入口：`node dist/index.js --config PATH`，监听与优雅退出 |
| `src/app.ts` | Fastify 运行时：路由（免鉴权）、SSE 编码、统一错误处理、热重载 |
| `src/config.ts` | YAML 加载、`${VAR}` 展开与严格校验 |
| `src/errors.ts` | 统一错误模型与错误 envelope |
| `src/protocol/request.ts` | Responses 请求 → `RequestPlan` 转换 |
| `src/protocol/stream.ts` | `ChatChunk` 流 → Responses SSE / 同步响应转换 |
| `src/protocol/types.ts` | 共享类型与 `ToolRegistry` |
| `src/router.ts` | 候选渠道与平滑加权轮询 |
| `src/upstream.ts` | 上游 HTTP/SSE、上游 `/models` 转接、超时与首字前故障转移 |
| `src/configWatcher.ts` | YAML 轮询监听、去抖与串行重载 |

详细契约见 [docs/contracts.md](docs/contracts.md)。

## 快速开始

要求 **Node.js `^22.19.0`、`^24.0.0` 或 `>=26.0.0`**（`package.json` 的 `engines`，为 `undici` 8 与 `vitest` 5 等依赖约束的交集）；**推荐直接使用 Node 24 LTS**（Docker 镜像即 `node:24-slim`）。也可以使用 Docker Engine + Docker Compose v2。

### 1. 准备配置文件（必做）

`config/config.yaml` 不入库。先复制示例，再按实际环境修改 `models[].name` 与各渠道的 `base_url` / `api_key` / `upstream_model`：

```powershell
cp config/config.example.yaml config/config.yaml
```

下游调用不需要配置任何 `api_keys`；示例只要求替换上游地址与上游渠道 `api_key`。不要提交真实上游密钥。

> 若 `config/config.yaml` 不存在，Compose 挂载的是整个 `./config` 目录，容器内看到的是“目录中缺少文件”，服务会在启动时按配置错误退出，而不会得到一份默认配置。镜像本身不包含 `config/`。

### 2. 本地运行（Node.js）

```powershell
# 首次：按 package-lock.json 安装依赖（含构建/测试需要的 devDependencies）
npm ci

# 编译 TypeScript 到 dist/
npm run build

# 启动网关（package.json 的 start 脚本等价于下一条命令）
npm start
# 或显式指定配置路径：
node dist/index.js --config config/config.yaml
```

- `--config PATH` 必需；监听地址与端口只来自 YAML 的 `server.host` / `server.port`（默认 `0.0.0.0:18080`）。
- 配置错误时，进程把 `Configuration error: ...` 输出到 stderr 并以退出码 `2` 退出（不会带着不完整配置继续启动）。
- 开发时可直接运行 TypeScript（需已安装 devDependencies）：

  ```powershell
  npm run dev
  ```

  它通过 `tsx` 运行 `src/index.ts --config config/config.yaml`，仅适合本地开发；生产请使用编译后的 `dist/`。
- 生产环境只装运行依赖时，请先在别处完成 `npm run build`，再执行 `npm ci --omit=dev` 后运行 `node dist/index.js --config <路径>`；详见 [docs/deployment.md](docs/deployment.md)。

### 3. Docker Compose

```powershell
docker compose up -d --build
docker compose ps
```

`compose.yaml` 中 service 名为 `gateway`，镜像标签 `chat2responses:local`，映射 `18080:18080`，并把 `./config` 以只读方式挂载到 `/app/config`；容器以非 root 用户 `app`（uid/gid 10001）运行，固定读取 `/app/config/config.yaml`。健康检查使用 Node 内置 `fetch` 请求 `/healthz`。

若构建机使用内网 npm 源：

```powershell
docker compose build --build-arg NPM_CONFIG_REGISTRY=https://registry.npm.example.com
docker compose up -d
```

保存修改后的 `config/config.yaml` 无需重启或重建容器：网关通过 watch 轮询（约 1 秒内）自动重新加载并原子生效；新请求使用新配置，在途请求/流继续按旧配置快照完成。无效 YAML、校验失败或文件暂时不可读/被删除时会保留旧配置并记录错误日志，服务不崩溃；修正后再次保存即可生效。

若修改了 YAML 的 `server.host` / `server.port`，监听地址与端口不会热重绑（日志会警告），仍需重启/重建容器；改 `server.port` 时还必须同步修改 `compose.yaml` 的 `ports` 映射与 `healthcheck` 中的端口。详见 [docs/deployment.md](docs/deployment.md)。离线环境导入预构建镜像、升级回滚与排障也见该文档。

### 4. 验证

```bash
curl -s http://127.0.0.1:18080/healthz
# {"status":"ok"}

curl -s http://127.0.0.1:18080/v1/models
# 返回上游 {base_url}/models 的模型列表（多个渠道合并去重），例如：
# {"object":"list","data":[{"id":"DeepSeek-V4.1-Flash","object":"model",...}]}
```

网关不校验下游凭据：不携带 `Authorization` 或携带任意值都会正常返回，不会得到 `401`。`/v1/models` 反映上游 `/models` 的结果，其中 id 是上游模型名，不保证与 YAML 中用于调用网关的 `models[].name` 相同；调用 `/v1/responses` 时仍须使用 YAML 的 `models[].name`。

## YAML 配置要点

完整字段、默认值与注释以 [config/config.example.yaml](config/config.example.yaml) 和 [src/config.ts](src/config.ts) 为准，这里只列结构要点：

| 位置 | 要点 |
| --- | --- |
| `server.host` / `server.port` | 监听地址与端口，默认 `0.0.0.0:18080`；容器内保持 `0.0.0.0` 才能被端口映射访问，缩小暴露面应改 Compose 端口发布地址或加反向代理 |
| `server.log_level` | `DEBUG` / `INFO` / `WARNING` / `ERROR` / `CRITICAL`；映射到 Fastify/pino 日志级别 |
| `server.api_keys[]`（已废弃） | 下游调用不再鉴权，可省略；为兼容旧配置仍可保留，但加载后会被忽略、不校验请求。示例配置不再包含该字段 |
| `models[].name` | 下游模型名：Codex / `/v1/responses` 请求里的 `model`；必须唯一（`/v1/models` 返回的是上游 `/models` 的模型列表，不是这些名字） |
| `models[].channels[]` | 该模型的上游渠道；`id` 在模型内唯一，`base_url` 以 `http://` 或 `https://` 开头并带 host（网关自动追加 `/chat/completions`），`api_key` 为空时不发送上游鉴权头 |
| `upstream_model` | 实际发给上游的模型名；缺省或空串时使用下游模型名 |
| `priority` / `weight` / `enabled` | `priority` 越小越优先；同 `priority` 内按 `weight`（≥ 1）加权轮询；每个模型至少一个渠道 `enabled` |
| 超时 | `connect_timeout_sec` 建连；`first_byte_timeout_sec` 从发起请求到首个可见增量；`idle_timeout_sec` 流建立后相邻 chunk 间隔 |
| 兼容开关 | `include_usage`、`max_tokens_field`（`max_tokens` / `max_completion_tokens`）、`reasoning_field`（默认 `reasoning_content`，`null` 关闭） |
| 附加项 | `auth_header` / `auth_prefix`（**仅用于上游渠道**）、`extra_headers`、`extra_body`（`extra_body` 不可覆盖协议受控字段：`model`、`messages`、`stream`、`stream_options`、`tools`、`tool_choice`、`parallel_tool_calls`、`max_tokens`、`max_completion_tokens`、`temperature`、`top_p`、`response_format`） |

- 所有键名与层级严格校验（未知字段直接报错），拼错不会静默生效；`base_url` 非法、超时 ≤ 0、`weight` < 1、模型名或 channel id 重复、模型无启用渠道等，要么在启动时使进程失败退出，要么在热重载时使本次加载失败并保留旧配置。
- 任意字符串值可写成 `${ENV_VAR}`；每次加载配置时展开，变量缺失会导致启动失败或热重载失败（保留旧配置）。在容器中部署时，需要自行把这些变量传入容器（Compose 默认不传业务环境变量，可按 `compose.yaml` 内注释使用 `environment`）；修改环境变量的值需要重启/重建进程或容器，仅保存 YAML 不会改变运行中进程的环境。
- **热重载**：保存 `config/config.yaml` 后，网关通过 watch 轮询（默认间隔 1 秒，约 1 秒内生效）自动重新加载并原子生效，无需重启或重建容器。`models` / `channels`、`server.log_level` 等配置对新请求生效；在途请求/流继续使用旧配置快照完成，不中断。Docker bind mount 下同样通过文件轮询检测，编辑器先写临时文件再原子替换的保存方式也可用。
- **热重载失败**：无效 YAML、校验失败或文件暂时不可读/被删除时，网关保留旧配置、记录错误日志、服务不崩溃；修复文件并再次保存即可重新生效。`server.host` / `server.port` 变化不会重绑监听端口（日志会警告，同一次配置中的其他字段照常生效），需重启容器。

## Codex 接入（最小片段）

在 Codex 的 `config.toml` 中加入：

```toml
model = "gpt-5.1-codex-mini"
model_provider = "chat2responses"

[model_providers.chat2responses]
name = "chat2responses"
base_url = "http://127.0.0.1:18080/v1"
env_key = "CHAT2RESPONSES_API_KEY"
wire_api = "responses"
```

`model` 必须是 YAML 中 `models[].name` 之一。网关不校验下游鉴权；`env_key` 是 Codex provider 配置要求的“读取密钥的环境变量名”，只需设置任意非空值即可（Codex 会把它作为 `Authorization: Bearer` 发送，网关忽略）。例如 PowerShell 当前会话：

```powershell
$env:CHAT2RESPONSES_API_KEY = "unused"
```

Codex 会向 `base_url` 追加 `/responses`，因此 `base_url` 必须包含 `/v1`。这里的 `CHAT2RESPONSES_API_KEY` 可以是任意非空占位值，不需要与任何 YAML 字段对应。修改 `config/config.yaml` 中的模型或渠道并保存后，网关会在约 1 秒内自动热重载，无需重启（`server.host` / `server.port` 变更仍需重启）。更完整的说明、多渠道/多模型示例、工具兼容范围与常见问题见 [docs/codex-setup.md](docs/codex-setup.md)。

## 接口与错误状态码

| 方法与路径 | 下游鉴权 | 说明 |
| --- | --- | --- |
| `POST /v1/responses` | 不需要 | 主端点，请求体为 Responses JSON；`stream` 缺省为 `false`；`stream=true` 返回 `text/event-stream` SSE；携带的 Authorization 会被忽略 |
| `GET /v1/models` | 不需要 | 转接上游 `GET {base_url}/models`，按 YAML 配置顺序合并并去重返回（`object: "list"`）；携带的 Authorization 会被忽略；上游全部失败时返回 429/502/504 错误 envelope |
| `GET /healthz` | 不需要 | 存活检查，返回 `{"status":"ok"}` |

网关不校验下游请求的 `Authorization` 或任何客户端 API Key；请求体仍会被解析，非法 JSON 返回 `400`。错误统一为 OpenAI 风格 envelope：`{"error":{"message","type","param","code"}}`；上游错误消息只包含渠道 id、上游状态码等摘要，不返回完整上游响应体，也不泄漏密钥。常见状态码与 `code`：

- `400`：请求或转换不合法（`invalid_json` / `invalid_request` 等），或上游拒绝请求（上游 400 → `upstream_bad_request`；其它不可转移的 4xx → `upstream_rejected`）；
- `404`：模型未配置（`model_not_found`）、上游模型不存在（`upstream_model_not_found`），或未实现的路径；
- `/v1/models` 转接失败：上游 `/models` 全部 429 → `429 rate_limit_exceeded`；全部超时 → `504 upstream_timeout`；全部 401/403 → `502 upstream_auth_error`；其它全部失败（含上游不支持 `/models` 的 404、非 JSON/缺少 `data`）→ `502 upstream_unavailable`，错误消息不包含上游响应体；
- `429`：所有可用候选渠道都因限流（429）失败（`rate_limit_exceeded`）；
- `502`：上游不可用或候选耗尽（`upstream_unavailable`，如建连/DNS/TLS 失败、上游 408/5xx、首字前流中断或非法响应等）；上游鉴权失败（上游 401/403 → `upstream_auth_error`，不转移）；非流式请求在拿到首字后流内失败（`upstream_stream_error`）；
- `503`：模型没有可用的启用渠道（`no_channel_available`；配置校验通常已在启动时拦截，运行时作兜底）；
- `504`：所有候选渠道超时（`upstream_timeout`，建连或首字超时耗尽；非流式流中空闲超时也为此状态）；
- `500`：未预期内部错误（`internal_error`，不泄漏堆栈或密钥）。

网关不返回 `401`；上游渠道的 401/403 会被映射为 `502 upstream_auth_error`。流式请求一旦已开始下发（HTTP 200 + SSE），后续上游错误不再改变 HTTP 状态，而是以唯一的 `response.failed` 事件结束（`response.error.code = "upstream_stream_error"`、`type = "server_error"`），不再发 `response.completed`。非流式请求的错误均在发送响应前发生，返回上述 JSON 错误。

SSE 事件集合：`response.created`、`response.in_progress`、文本 `output_text.delta/done`、推理 `reasoning_summary_*`、工具 `function_call_arguments_*` / `custom_tool_call_input_*`，以及 `output_item.added/done`、`content_part.added/done` 等，最终以 `response.completed` 或 `response.failed` 结束；所有事件含 `type` 与从 0 递增的 `sequence_number`。完整字段见 [docs/contracts.md](docs/contracts.md) 第 4 节。

## 测试

测试基于 Vitest（`tests/**/*.test.ts`）；单元与集成测试不访问公网，使用本地 mock 上游或注入的假上游。

```powershell
npm test                 # 全部 Vitest 测试（含 tests/e2e 中可自动跳过的 Codex 用例）
npm run test:unit
npm run test:integration
npm run test:e2e
npm run typecheck
```

真实 Codex 端到端由 `tests/e2e/runCodexE2e.ts` 提供：默认本地模式会自动拉起 mock Chat 上游与临时网关，使用临时 `CODEX_HOME`（不触碰真实 `~/.codex`）；找不到 Codex CLI 时打印 `SKIP` 并以 0 退出。运行器是 TypeScript，用 `npx tsx` 直接执行：

```powershell
# 场景可选：text（默认）| function_tool | namespace_tool | mixed | custom_tool
npx tsx tests/e2e/runCodexE2e.ts --scenario text
npx tsx tests/e2e/runCodexE2e.ts --scenario function_tool

# Codex 不在 PATH 时：--codex-bin <路径>，或设置环境变量 CODEX_BIN
$env:CODEX_BIN = "C:\path\to\codex.exe"
npx tsx tests/e2e/runCodexE2e.ts --scenario text

# custom_tool 场景（Codex 0.180 的 custom `exec` 等）需要本地模型目录与匹配的模型名，且 Codex 实际发出 custom 工具：
npx tsx tests/e2e/runCodexE2e.ts --scenario custom_tool --model-catalog <models.json 路径> --model <模型目录中的模型名>
```

- `custom_tool` 与 `namespace_tool` 在 Codex 当前版本未提供对应工具时会打印 `SKIP` 并正常退出；`--model-catalog` 写入临时 `config.toml` 的 `model_catalog_json`，用于让 Codex 提供 custom 工具（如 `exec`），同时需用 `--model` 指定与模型目录匹配的模型名。
- Docker 网关可用外部网关模式验证（`--gateway-url` 等）；完整步骤见 [docs/deployment.md](docs/deployment.md) 第 9 节。
- E2E 工具链是为测试服务的，runner 默认仍会给 Codex 注入一个占位用的 `GATEWAY_API_KEY` 环境变量；网关不会校验它。

## 文档

- [docs/development-plan.md](docs/development-plan.md)：目标、范围、架构与并行开发方案
- [docs/contracts.md](docs/contracts.md)：接口契约、转换规则、错误与事件语义
- [docs/deployment.md](docs/deployment.md)：部署、npm 构建、内网源、离线镜像、配置变更、日志、端口与上游网络、排障
- [docs/codex-setup.md](docs/codex-setup.md)：Codex `config.toml`、环境变量、模型映射、工具兼容与常见问题

## 已知边界

- **下游无内置鉴权**：网关不校验 `Authorization` 或 API Key；任何能访问 `18080` 的客户端都可以调用。只应部署在本机/受信网络；公网或多租户部署必须在反向代理、API 网关或 VPN 层做访问控制并限制来源。上游渠道的 `api_key` 仍按 YAML 发送到上游。
- **无状态**：不保存响应；不支持 `previous_response_id`、`conversation`、`store` 的服务端语义（前两者非空会被拒绝，`store` 被忽略），也没有 `GET/DELETE /v1/responses/{id}`、响应列表/检索。请求中的 `store`、`include`、`reasoning`、`prompt_cache_key`、`client_metadata`、`metadata` 等字段被忽略，不转发上游。
- **内置/托管工具**：`web_search`、`file_search`、`computer_use_preview`、`image_generation`、`code_interpreter`、`local_shell` 等请求中出现时被丢弃并记录 warning（不报错），不转发上游；若 `tool_choice` 显式指向被丢弃的工具则返回 `400`。Codex 侧开启这类工具时，模型将看不到它们。
- **文件与 MCP**：不支持 Files API、`input_file`、`input_image.file_id`、`file_id` 形式输入；不支持 MCP 服务端托管调用。
- **远程压缩**：不实现 `/v1/responses/compact`；Codex 触发压缩时该端点会返回 404（是否回退到客户端本地压缩取决于 Codex 版本，未作为承诺）。
- **其他协议面**：不支持 `background: true`、流式续传 `starting_after`、`response.incomplete`（上游 `finish_reason=length` 也以 `response.completed` 结束）、WebSocket 传输（`responses_websockets` 不承诺）、浏览器 CORS、多租户配额/计费。
- **配置热重载范围**：YAML 保存后自动热重载其余配置（models/channels、log_level 等）；`server.host` / `server.port` 不会重绑监听端口（其余字段照常生效），变更需重启容器；`${VAR}` 对应的实际环境变量值变更也需重启/重建进程或容器；旧配置中的 `server.api_keys` 被接受但忽略。
- **推理内容**：不伪造 `reasoning.encrypted_content`；上游推理字段（按渠道 `reasoning_field` 配置，默认 `reasoning_content`）只转换为 reasoning summary 事件，多轮请求中的 `reasoning` item 被忽略。
- **上游要求**：上游必须按 OpenAI Chat Completions SSE 返回（`stream=true`）；返回整段 JSON 的上游会被当作首字前失败处理（可转移到下一候选，候选耗尽返回 `502`）。
- **`/v1/models` 要求**：上游需提供 `GET {base_url}/models`（OpenAI 兼容格式 `{object:"list", data:[{id:...}]}`）才能列出模型；上游列表中的 id 不等于网关可路由的 `models[].name`，模型映射仍以 YAML 为准。没有可用渠道或全部 `/models` 失败时返回错误 envelope，不会回退到静态配置列表。
- **图片**：仅支持 user 消息中带 `image_url` 的 `input_image`，且取决于上游是否支持视觉。
- **请求体大小**：Fastify 全局 bodyLimit 已放宽（至少 32 MiB），以容纳 Codex 的大上下文；仍建议客户端避免发送超大请求。
- 单容器单 worker；更高并发请横向复制独立网关实例（不提供共享状态/限流）。Node 以单进程运行（不启用 cluster），由容器编排负责多实例。
