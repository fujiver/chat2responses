# Codex 接入说明

本文说明如何把 Codex（CLI / 桌面端）接到 chat2responses 网关。网关接收 OpenAI Responses API（`wire_api = "responses"`），再转换为上游 Chat Completions 调用。本项目为 **TypeScript + Node.js（Fastify）** 实现，运行方式与验证命令见 [README](../README.md)。

## 1. 前置条件

1. 网关已启动并监听 `http://127.0.0.1:18080`（本地 Node：`npm ci && npm run build && npm start`；或 Docker：`docker compose up -d --build`，详见 [README](../README.md)）。可用 `curl -s http://127.0.0.1:18080/healthz` 确认。
   - 本地运行需 Node `^22.19.0`、`^24.0.0` 或 `>=26.0.0`（`package.json` engines，依赖约束的交集），推荐 Node 24 LTS（镜像使用 `node:24-slim`）。
2. `config/config.yaml` 中已配置：
   - 一个与 Codex `model` 同名的模型：`models[].name`，以及它的至少一个可用上游渠道；
   - 无需配置 `server.api_keys`：下游调用不需要鉴权，请求携带的 `Authorization`（无论正确、错误或缺失）一律不校验，旧配置中的 `api_keys` 也会被忽略。
3. 本机有 Codex CLI / 桌面端，并使用 `wire_api = "responses"` 的 HTTP 配置。项目实测环境为 `codex-cli 0.180.0-alpha.5.1`；不同 Codex 版本可能新增字段或工具类型，行为以实际版本为准。

示例 YAML（只列接入相关部分，完整字段见 [config/config.example.yaml](../config/config.example.yaml)，字段说明可参考 [src/config.ts](../src/config.ts)）：

```yaml
server:
  host: "0.0.0.0"
  port: 18080
  log_level: "INFO"

models:
  - name: "gpt-5.1-codex-mini"          # Codex 请求里的 model 必须等于此值
    channels:
      - id: "primary"
        base_url: "https://api.example.com/v1"   # 网关自动追加 /chat/completions
        api_key: "${UPSTREAM_API_KEY}"           # 上游渠道密钥
        upstream_model: "deepseek-v4-pro"        # 实际发给上游的模型名
        priority: 0
        weight: 3
      - id: "backup"
        base_url: "https://backup.example.com/v1"
        api_key: "${UPSTREAM_BACKUP_KEY}"
        upstream_model: "deepseek-v4-pro"
        priority: 1
        weight: 1
        enabled: true

  - name: "gpt-5.1-codex"               # 可选的第二个下游模型
    channels:
      - id: "primary"
        base_url: "https://api.example.com/v1"
        api_key: "${UPSTREAM_API_KEY}"
        upstream_model: "deepseek-v4-reasoner"
```

> 若 YAML 中使用 `${VAR}`，这些变量必须在**网关进程/容器内**可见（本地 Node 运行需在启动它的环境变量中导出；Docker Compose 下需通过 `environment` / `env_file` 传入），否则启动会因配置错误失败；运行中热重载遇到缺失变量会保留旧配置并记录错误。修改这些环境变量的值需要重启/重建网关进程或容器（仅保存 YAML 不会改变进程环境）。示例中的 `base_url`、`upstream_model` 与 key 均为占位值，请替换为真实上游信息。

## 2. 配置 Codex

Codex 默认读取 `~/.codex/config.toml`（Windows 通常为 `%USERPROFILE%\.codex\config.toml`）。在文件中加入（或合并）以下内容：

```toml
model = "gpt-5.1-codex-mini"
model_provider = "chat2responses"

[model_providers.chat2responses]
name = "chat2responses"
base_url = "http://127.0.0.1:18080/v1"
env_key = "CHAT2RESPONSES_API_KEY"
wire_api = "responses"
```

字段含义：

| 字段 | 说明 |
| --- | --- |
| `model` | 下游模型名，必须与 YAML 中某个 `models[].name` 完全一致（区分大小写） |
| `model_provider` | 指向下面定义的 provider 名 `chat2responses` |
| `name` | provider 的显示名，可保持 `chat2responses` |
| `base_url` | 网关地址的 `/v1` 前缀，**必须包含 `/v1`**；Codex 会在其后追加 `/responses`。网关不在本机或端口不是 18080 时替换为实际地址 |
| `env_key` | Codex 读取该环境变量，并把其值作为 `Authorization: Bearer <value>` 发送。网关不校验下游鉴权，因此**变量只需存在且非空，值可以是任意占位符**；此处设为 `CHAT2RESPONSES_API_KEY`（变量名也可自定，但必须与启动 Codex 时实际设置的环境变量名一致） |
| `wire_api` | 必须为 `"responses"`，使 Codex 使用 Responses 协议（SSE） |

## 3. 设置 Codex 环境变量（任意非空占位值）

`CHAT2RESPONSES_API_KEY` 仅为满足 Codex provider 的 `env_key` 要求，值不会被网关校验，任意非空字符串即可（不要填真实上游密钥）。如果使用的 Codex 版本/配置允许省略 `env_key`，也可以不设置该变量。

PowerShell（仅当前会话有效）：

```powershell
$env:CHAT2RESPONSES_API_KEY = "unused"
```

bash / zsh：

```bash
export CHAT2RESPONSES_API_KEY="unused"
```

然后从同一终端/环境中启动 Codex。若修改了 `config/config.yaml` 的模型或上游渠道，保存后网关会在约 1 秒内自动热重载（无需重启或重建），新请求即使用新配置；在途请求/流继续使用旧配置快照完成。若改的是 `server.host` / `server.port`（其他字段照常生效）或 `${VAR}` 对应的环境变量值，仍需重启/重建网关。

## 4. 模型名与上游映射

- Codex 只认识一个模型名：`config.toml` 的 `model` / 命令行指定的模型；它必须等于某个 `models[].name`。
- 请求到达网关后，对每个 `api_format: chat` 候选渠道使用 `channel.upstream_model`（缺省或空串时为下游模型名）调用上游 `POST {base_url}/chat/completions`；`api_format: responses` 渠道调用 `POST {base_url}/responses` 并透传（见 4.1）。因此下游模型名与上游真实模型名解耦，例如 `gpt-5.1-codex-mini` → `deepseek-v4-pro`。
- 同一模型可配多个渠道：`priority` 数字越小越先尝试；同一 `priority` 内按 `weight` 平滑加权轮询分摊流量；只有在首字前失败（chat 为首个可见增量之前、responses 为首个非空响应体字节之前；含建连失败、超时、408/429/5xx、首字前流中断或非法响应）才会切换到下一候选。`enabled: false` 的渠道不参与。
- 切换到另一个模型：把 `config.toml` 的 `model` 改成另一个 `models[].name`（例如上面的 `gpt-5.1-codex`）后重新启动 Codex 即可，无需新增 provider。
- 若要接多个不同的网关实例，可再定义一组 `[model_providers.<name>]`，并把 `model_provider` 指向其中一个。
- `GET /v1/models` 会转接各启用渠道的 `GET {base_url}/models`（合并、去重后返回），因此看到的是**上游模型名**，不保证等于 YAML 中可路由的 `models[].name`。核对 Codex 可用模型名仍以 YAML `models[].name` 为准；Codex 主流程不依赖该端点。

### 4.1 上游格式：`api_format: chat` / `responses`

每个渠道新增可选字段 `api_format`，默认 `chat`：

```yaml
models:
  - name: "deepseek-flash"            # 下游/Codex 请求里的 model
    channels:
      - id: "native-responses"        # 上游原生 Responses API
        api_format: "responses"
        base_url: "https://api.example.com/v1"
        api_key: "${UPSTREAM_API_KEY}"
        upstream_model: "DeepSeek-V4.1-Flash"
        priority: 0
        weight: 1
      - id: "chat-fallback"           # 可选的 Chat 兼容上游（可混用）
        api_format: "chat"
        base_url: "https://chat.example.com/v1"
        api_key: "${UPSTREAM_CHAT_KEY}"
        upstream_model: "DeepSeek-V4.1-Flash"
        priority: 1
        weight: 1
```

- `api_format: "chat"`：走上游 `/chat/completions`，由网关做 Responses↔Chat 转换（工具扁平化、SSE 转事件等）；`include_usage`、`max_tokens_field`、`reasoning_field` 等仅在此模式生效。
- `api_format: "responses"`：网关把 Codex 的请求体（只把 `model` 替换为 `upstream_model`，缺省则保持原模型名）原样 POST 到 `{base_url}/responses`；上游的状态码、`Content-Type` 与 JSON/SSE 字节直接透传，**不改写 SSE 事件、不扁平化工具名、不剥离 `previous_response_id`/`store` 等字段**。因此 Codex 的 `function`、`namespace`、`custom` 等工具能否使用，完全取决于上游 Responses 实现是否原生支持。
- 同一模型可同时配置 chat 与 responses 渠道：路由按 `priority`/`weight` 统一排序；某渠道在首字前失败会尝试下一候选（即使改变格式）。只有实际尝试到 chat 渠道时才把请求转换为 Chat；如果请求无法转换为 Chat（例如带 `previous_response_id` 且先遇到 chat 渠道），网关仍会继续尝试后续 responses 渠道。
- responses 渠道透传成功后若流中途断开，网关只终止下游连接，不会注入 `response.failed`；上游自己发送的事件原样到达。非流式 responses 响应会先收齐上游 body 再回传，收集中途失败仍返回 JSON 错误 envelope。
- `GET /v1/models` 对两种格式渠道一致：请求 `{base_url}/models` 并合并去重；responses 上游需要提供该端点才能被列出。

## 5. 工具兼容范围

以下转换规则适用于 `api_format: chat` 渠道：网关按 Responses 协议接收工具定义，并在发往 Chat 上游时做名称扁平化，返回时还原。`api_format: responses` 渠道不做这类转换，工具定义与工具调用原样透传给上游/下游。Codex 常见工具在 Chat 转换模式下：

| Codex / Responses 侧 | 网关处理 |
| --- | --- |
| `function` 工具（如 `exec_command`、`write_stdin`、`view_image`） | 作为 Chat function 发送（`parameters` 缺省为 `{"type":"object","properties":{}}`，`strict` 仅在为 `true` 时发送）；返回时重建为 `function_call`，保留原始名字；支持流式参数增量 |
| `namespace` 分组工具（如 `goals`、`message_user` 下的 function/custom） | 嵌套工具扁平化为 `<namespace>__<name>` 后发送；非法字符替换为 `_`，超过 64 字符时截断并附加确定性 hash，冲突时再附加 hash 后缀。返回时还原为带 `namespace` 字段的 `function_call` / `custom_tool_call`，Codex 能据此路由回对应命名空间工具 |
| `custom` 工具（如自由文本入参的 `apply_patch`；Codex 0.180 在模型元数据支持时还可能发送 `exec`，伴随 `wait` 等 function 工具） | 作为**带 `{"input": string}` 参数的 Chat function** 发送；返回时还原为 `custom_tool_call` 及 `input` 字符串，流式时在结束时发出 `custom_tool_call_input.delta/done`（input 非空才发 delta） |
| 工具调用历史 `function_call` / `function_call_output` / `custom_tool_call` / `custom_tool_call_output` | 转回 Chat 的 assistant `tool_calls` 与 `role=tool` 消息；连续的工具调用合并到同一条 assistant 消息 |
| 工具结果（`*_call_output.output`） | 字符串原样作为 `role=tool` 的 `content`；当它是**纯文本 part 数组**（`input_text` / `output_text` / `text`，如 Codex custom 工具执行后的多段结果）时，按 `\n` 拼接为单个文本字符串（**文本化**，不序列化成 JSON）；空数组为空串；其它值（对象、混合 part、图片等）转成紧凑 JSON 字符串 |
| 并行工具调用 | 支持 `parallel_tool_calls` 透传，多个 `tool_calls` 按 index 聚合成独立输出项 |
| `tool_choice` | `auto` / `none` / `required` 透传；指定 function/custom（可带 namespace）时转为对应的 Chat function 名称；找不到或不支持则返回 400 |
| 文本 / system / developer / instructions | `instructions` 与 system/developer 消息文本按出现顺序合并为首位一条 system 消息，其余消息保持相对顺序；未知顶层字段忽略 |
| 推理摘要 | 上游推理字段（按渠道 `reasoning_field` 配置，默认 `reasoning_content`）转成 reasoning summary 事件展示；请求中的 `reasoning` item 忽略，不伪造 `encrypted_content` |
| 图片输入 | 仅 user 消息中带 `image_url` 的 `input_image` 会转为 Chat `image_url` part；上游需支持视觉 |

说明：`namespace` 中嵌套的非 function/custom 类型会被丢弃并记录 warning；`custom` 工具在进入模型上下文时以 `input` 参数包装，模型需按该 schema 产生调用。

**关于 Codex 0.180 的 custom `exec` 与结果文本化**：当 Codex 使用带 `tool_mode: code_mode_only` 等特性的本地模型目录时，发出的可能不是 `apply_patch`，而是 `{"type":"custom","name":"exec", ...}`（运行 JavaScript 的自由文本工具）。网关把它包装成 Chat function 交给上游；mock/模型返回 `custom_tool_call` 后 Codex 实际执行 `exec`，并在下一轮以 `custom_tool_call_output` 回传一个**纯文本 part 数组**（例如 `Script completed...` 与脚本输出两段 `input_text`）。网关会按 `\n` 拼接这些文本 part，作为纯文本 `role=tool` 消息送回上游（不是把整个数组 JSON 序列化），从而完成多轮工具闭环。是否出现 `exec` 取决于 Codex 版本及其模型目录，不能保证所有安装都发出该工具。

## 6. 已知不支持项

- **无状态语义**：`previous_response_id`、`conversation` 非空会被拒绝（400）；`store` 被忽略且响应中恒为 `false`；`GET/DELETE /v1/responses/{id}` 不存在。
- **内置/托管工具**：`web_search`、`file_search`、`computer_use_preview`、`image_generation`、`code_interpreter`、`local_shell` 等请求中出现时丢弃并记录 warning，不转发上游；`tool_choice` 显式指向被丢弃的工具时返回 400。Codex 若开启 web_search 等功能，模型看不到该工具，需要依赖 Codex 自身的本地工具或关闭相关功能。
- **文件与 MCP**：Files API、`input_file`、`input_image.file_id` / `file_id` 输入、MCP 服务端托管调用均不支持。
- **远程压缩**：不实现 `/v1/responses/compact`；Codex 在长上下文需要压缩时若调用该端点会收到 404，可能回退到客户端本地压缩（未作为承诺，取决于 Codex 版本）。
- **其他协议面**：不支持 `background: true`、流式续传 `starting_after`、`response.incomplete`（即使上游 `finish_reason=length` 也以 `response.completed` 结束）、WebSocket 传输（`responses_websockets` 不承诺）、响应列表/检索、浏览器 CORS。
- **推理回传**：不伪造 `reasoning.encrypted_content`；`include` 中的 encrypted content 不产生上游字段。上游推理内容（按渠道 `reasoning_field` 配置，默认 `reasoning_content`）只转换为 reasoning summary 事件展示；下一轮请求中的 `reasoning` item 被忽略，上游模型看不到上一轮推理。`reasoning` 请求参数本身不转发。
- **上游协议**：上游必须是 OpenAI Chat Completions 兼容的 SSE（`stream=true`）；不支持上游以整段 JSON 响应流式请求；不支持上游原生 Anthropic/Gemini 协议，也不做上游 key 透传。
- 非 Chat 顶层字段（`store`、`include`、`reasoning`、`prompt_cache_key`、`client_metadata`、`metadata`、`truncation`、`user`、`service_tier` 等）会被忽略而非转发；需要供应商特性时用渠道级 `extra_body` / `extra_headers`（不可覆盖协议受控字段）。

## 7. 常见问题

### 7.1 Codex 提示模型元数据缺失/未知模型警告

例如启动或请求时出现类似 “Model metadata for `xxx` not found” 的告警，或提示使用了 fallback 元数据。这通常是 Codex 客户端对**非其内置模型名**的告警，不代表网关请求失败。判断标准是：

- 网关日志显示请求成功、SSE 以 `response.completed` 结束；
- Codex 能正常输出并继续对话/工具调用。

若希望减少此类告警，可把 `models[].name` 设为 Codex 认识的模型名（示例中的 `gpt-5.1-codex-mini`），实际上游模型通过 `upstream_model` 映射。若要在 Codex 中启用 `custom` 工具（如 `exec`），则可能需要通过本地模型目录/`model_catalog_json` 提供相应模型元数据（E2E runner 用 `--model-catalog` 实现），具体以 Codex 版本为准；元数据告警本身与网关 4xx/5xx 错误无关。

### 7.2 携带任意 Authorization / api_key 会发生什么

- 网关不会返回 `401 invalid_api_key`：不携带 `Authorization`、携带错误的 Bearer、Basic/Token 或任意字符串都会正常处理；旧 YAML 中的 `server.api_keys` 也不再校验。你在请求里传的 key 不会影响结果，也不会出现在网关日志中。
- 若 Codex 报“缺少环境变量”之类错误，确认启动它的进程/终端里为 `config.toml` 中 `env_key` 指定的变量设置了任意非空值；这与网关配置无关。
- 若修改 YAML 后上游路由未变化（或 `/v1/models` 未反映新渠道的上游列表），按第 7.3 节等待热重载并查看 `config.reload failed` 日志。

### 7.3 404 model_not_found

- `config.toml` 的 `model` 必须与 YAML 中某个 `models[].name` 完全一致（区分大小写，注意前后空格）。
- 修改 YAML 并保存后等待热重载生效（无需重启），核对 `config.toml` 的 `model` 与 YAML `models[].name` 一致；或通过上游路由/日志确认热重载成功。注意 `GET /v1/models` 返回的是上游列表，不能用它核对下游可路由模型名；若网关日志显示热重载失败，先修正配置再保存。
- 若 `/responses` 本身返回 404，检查 `base_url` 是否包含 `/v1`，以及 Codex 是否真的把请求发到了网关（而不是旧配置中的其他地址）。

### 7.4 400 / 429 / 502 / 503 / 504

- `400`：请求转换失败（非法 JSON、不支持的 input item/content part、`previous_response_id`/`conversation` 非空、`background: true`、`tool_choice` 指向被丢弃或未知工具、重复工具等），错误 JSON 中的 `param` / `code` 可定位问题；Codex 历史里可能带回不支持的 item 或内置工具调用。上游 400 会映射为 `upstream_bad_request`，其它不可转移 4xx 为 `upstream_rejected`（检查 `include_usage`、`max_tokens_field`、`reasoning_field`，供应商特有参数放 `extra_body`）。
- `429 rate_limit_exceeded`：所有候选渠道都因限流（429）失败。降低并发或增加渠道。
- `502`：可能是 `upstream_auth_error`（上游 401/403）、`upstream_unavailable`（建连/DNS/TLS 失败、上游 408/5xx、首字前流中断或非法响应等，候选耗尽），或非流式请求流内失败 `upstream_stream_error`。检查渠道 `base_url` 是否从网关进程/容器可达、上游 key 与 `auth_header`/`auth_prefix`、上游是否返回 5xx。
- `503 no_channel_available`：模型没有启用的渠道（通常会被配置校验提前拦截；运行中保存的配置若校验失败会保留旧配置）。检查 `enabled` 并保存，等待热重载生效；若日志显示热重载失败则先修正配置。
- `504 upstream_timeout`：所有候选在上游建连或首字前超时，或非流式请求流中空闲超时。检查上游延迟与 `connect_timeout_sec` / `first_byte_timeout_sec` / `idle_timeout_sec`；首字前的超时会自动尝试下一候选。
- `500 internal_error`：未预期的内部错误；查看网关日志定位，响应不会泄漏堆栈或密钥。

### 7.5 HTTP 200 但流以 `response.failed` 结束

流式响应一旦开始下发（HTTP 200 + SSE），后续上游错误不再变成 HTTP 错误，而是以唯一的 `response.failed` 事件结束（`response.error.code = "upstream_stream_error"`、`type = "server_error"`），不再发 `response.completed`。此时网关日志会记录渠道 id、错误码与耗时（不记录密钥/完整 prompt）。常见原因：上游流中断、流中空闲超时（`idle_timeout_sec`）、上游在流内返回 `error` 对象。已开始输出的内容不会重试；由客户端重新发起一轮请求。非流式请求遇到同类错误则返回 JSON 错误（`502 upstream_stream_error` 或超时的 `504 upstream_timeout`）。

### 7.6 Codex 无响应或连接失败

- 确认网关进程在运行且 `GET /healthz` 正常；Docker 下 `docker compose ps` 显示 healthy（热重载不会重绑监听端口：更新 YAML 的 `server.port` 后需同步 Compose 端口与 healthcheck，并重启/重建容器）。
- 确认 `base_url` 的主机和端口与网关实际发布的一致；仅本机访问时可用 `http://127.0.0.1:18080/v1`。
- **容器网关访问宿主机上的上游**：容器内的 `127.0.0.1` 指向容器自身，不是宿主机。应把渠道 `base_url` 改为容器可访问的地址：Docker Desktop（Windows/macOS）用 `http://host.docker.internal:<port>/v1`；Linux 可用 docker 网桥 IP/局域网 IP，或为 service 添加 `extra_hosts: ["host.docker.internal:host-gateway"]` 后使用 `host.docker.internal`。从容器内可用 Node `fetch` 验证连通性（见 [deployment.md](deployment.md) 第 5.2 节）。
- 首字阶段慢或失败时查看网关告警日志；上游在首个可见增量前失败会自动尝试下一候选渠道。若所有候选均失败，按 7.4 节检查上游可达性、鉴权与状态码。

### 7.7 为什么 custom 工具要经 Chat function 包装

Chat Completions 的工具协议只有 `function` 类型（参数是 JSON Schema），没有 Responses 的 `custom` 工具（自由文本入参）类型。为了让任意 Chat 兼容上游都能调用 custom 工具，网关在发往上游时把它包装成一个普通 Chat function：

- 参数固定为 `{"type":"object","properties":{"input":{"type":"string","description":"Raw input for this custom tool."}},"required":["input"],"additionalProperties":false}`；原始工具名（含 namespace）经 `ToolRegistry` 扁平化为合法 Chat 名称，名称过长或冲突时截断/加 hash，流返回时再依据 registry 还原原始 name、namespace 与 `custom` 类型；
- 模型按普通 function 调用，`arguments` 为 `{"input":"<原始自由文本>"}`；解析后取字符串 `input` 作为 `custom_tool_call.input`。若上游返回的 `arguments` 不是合法 JSON、缺少 `input`、`input` 不是字符串或 `arguments` 为空，则回退为**原始 arguments 字符串**作为 input（不丢内容，但不保证是模型本意）；
- 下一轮 Codex 回传的 `custom_tool_call` 与 `custom_tool_call_output` 再分别转成 Chat 的 assistant `tool_calls` 与 `role=tool` 消息，形成与普通 function 相同的闭环；
- namespace 内的 custom 工具同样按 `<namespace>__<name>` 扁平化，返回的 `custom_tool_call` 会带 `namespace` 字段，Codex 才能路由回对应工具。

因此上游模型只需按 `input` 字符串参数产生 JSON 调用即可，无需上游原生支持 custom 工具；代价是模型必须遵循这层包装 schema，且自由文本会经过一次 JSON 字符串转义/还原。这也是 E2E 中 mock 以 `{"input":"..."}` 形式返回工具调用、并验证 Codex 执行后 `role=tool` 内容为纯文本的原因。

## 8. 接入验证与 E2E（TypeScript）

以下命令用于接入验证；真实 Codex E2E 已由本次交付验证（结果见 [development-plan.md](development-plan.md) 第 14 节）。

先确认网关与模型列表正常（无需 Authorization）：

```bash
curl -s http://127.0.0.1:18080/healthz
curl -s http://127.0.0.1:18080/v1/models
```

真实 Codex 端到端测试由 TypeScript runner `tests/e2e/runCodexE2e.ts` 提供，直接以 `tsx` 运行（无需虚拟环境或 Python）：

```powershell
# 本地模式（默认）：自动启动 mock Chat 上游 + 临时网关，Codex 使用临时 CODEX_HOME
npx tsx tests/e2e/runCodexE2e.ts --scenario text
npx tsx tests/e2e/runCodexE2e.ts --scenario function_tool
npx tsx tests/e2e/runCodexE2e.ts --scenario namespace_tool
npx tsx tests/e2e/runCodexE2e.ts --scenario mixed

# custom 工具场景（Codex 0.180 的 custom exec 等），需要本地模型目录与匹配的模型名
npx tsx tests/e2e/runCodexE2e.ts --scenario custom_tool --model-catalog <models.json 路径> --model <模型目录中的模型名>

# Codex 不在 PATH 时：--codex-bin <路径>，或设置环境变量 CODEX_BIN
$env:CODEX_BIN = "C:\path\to\codex.exe"
npx tsx tests/e2e/runCodexE2e.ts --scenario text

# 通过 Vitest 运行 e2e 用例（无 Codex 时自动跳过）
npm run test:e2e
```

- 场景可选 `text`（默认）| `function_tool` | `namespace_tool` | `mixed` | `custom_tool`。`namespace_tool` / `custom_tool` 在当前 Codex 未提供对应工具时会打印 `SKIP` 并正常退出；`custom_tool` 需配合 `--model-catalog`（写入临时 `config.toml` 的 `model_catalog_json`）与匹配的 `--model` 让 Codex 发出 custom 工具（如 `exec`）。
- 本地模式不会访问真实 `~/.codex`；找不到 Codex CLI 时打印 `SKIP` 并以 0 退出，失败时退出 1 并保留诊断信息。
- 外部网关模式（如验证 Docker Compose 网关）使用 `--gateway-url`（另可传 `--mock-api-key`、`--model`；`--gateway-api-key` 仅为兼容保留、不会被网关校验）：

  ```powershell
  npx tsx tests/e2e/runCodexE2e.ts `
    --gateway-url http://127.0.0.1:18080 `
    --model "<YAML 中的模型名>" `
    --scenario function_tool
  ```

  外部模式下 runner 只在宿主机启动 mock Chat 上游（默认 `0.0.0.0:18090`，与网关默认端口 18080 错开），不改容器内配置。需先把网关某个渠道的 `base_url` 指向该 mock（Docker Desktop：`http://host.docker.internal:18090/v1`；Linux 见 7.6 节），并让渠道 `api_key` 等于 `--mock-api-key`（默认 `sk-mock-upstream-key`）；这两项保存后由热重载自动生效（约 1 秒内，无需重启网关）。验证完成后恢复真实上游配置并保存，同样自动生效。完整容器验证步骤与排障见 [deployment.md](deployment.md)。
