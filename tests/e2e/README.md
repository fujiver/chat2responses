# 真实 Codex E2E 测试（TypeScript）

这些测试驱动**真实的 Codex CLI**（`codex exec`）经 chat2responses 网关访问一个 mock 的 OpenAI Chat Completions SSE 上游。整个流程不会触碰真实的 `~/.codex`：Codex 始终使用临时目录作为 `CODEX_HOME`，其中只有测试生成的 `config.toml`。本地模式不需要 Docker，也不访问公网。

## 文件

| 文件 | 作用 |
| --- | --- |
| `tests/e2e/mockChatUpstream.ts` | 独立的 mock Chat Completions SSE 上游（`node:http`，无额外依赖）。提供 `POST /v1/chat/completions` 和 `GET /healthz`，把每个收到的请求记录为一行 JSONL。 |
| `tests/e2e/runCodexE2e.ts` | runner：查找 Codex，启动 mock（默认还会启动本地网关），写入临时 `CODEX_HOME/config.toml`，运行 `codex exec`，校验最终文本和捕获到的 Chat 请求。 |
| `tests/e2e/codex.e2e.test.ts` | Vitest 封装：每个场景一个 `test`，通过子进程调用 runner；没有 Codex 时自动 skip。 |
| `tests/e2e/README.md` | 本文档。 |

源码测试文件需要通过 `tsx` 运行（项目已安装）：

```powershell
npx tsx tests/e2e/runCodexE2e.ts --scenario text
```

## 场景

`--scenario` 支持：

| 场景 | mock 行为 | 期望最终文本 | 说明 |
| --- | --- | --- | --- |
| `text` | 直接流式返回文本。 | `E2E_TEXT_OK` |  |
| `function_tool` | 第一次请求（还没有 `role=tool` 消息）发起 function 工具调用；看到 `role=tool` 结果后返回最终文本。 | `E2E_FUNCTION_TOOL_OK` | 优先选 `exec_command`，否则选第一个非命名空间、且不是 custom 包装的函数工具。 |
| `namespace_tool` | 第一次请求调用扁平化后的命名空间工具（`goals__get_goal`，否则第一个含 `__` 的名称）；看到 `role=tool` 结果后返回最终文本。 | `E2E_NAMESPACE_TOOL_OK` | 若 Codex 没有暴露任何含 `__` 的工具，mock 记录 `action=namespace_tool_unavailable`，runner 打印 `SKIP:` 并以 0 退出。 |
| `mixed` | 先调用命名空间工具（若有），再调用 function 工具，最后返回最终文本。 | `E2E_MIXED_OK` |  |
| `custom_tool` | 可选场景：第一次请求返回 custom 工具（如 `exec`）的 function_call，arguments 为 `{"input":"text(\"E2E_CUSTOM_OK\")"}`；第二次请求要求 `role=tool` 的 content 是纯文本且含 `E2E_CUSTOM_OK`，然后返回最终文本。 | `E2E_CUSTOM_TOOL_OK` | 需要 Codex 实际露出 custom 工具（通常要 `--model-catalog` + 对应模型）。识别不到 custom 工具时 mock 记录 `action=skip`，runner 打印 `SKIP:` 并以 0 退出。 |

### mock 如何从 Chat 请求推断工具

网关把 Responses 的 `function` / `custom` / `namespace` 工具都扁平化成 Chat `function` 工具，所以 mock 只能根据请求里的 `tools` 和场景来推断：

- `function_tool`：优先 `exec_command`；否则第一个名称不含 `__` 且不像 custom 工具的函数；没有则 `action=function_tool_unavailable`。
- `namespace_tool`：优先 `goals__get_goal`；否则第一个名称含 `__` 的函数（尽量避开 custom 包装）；没有则 `action=namespace_tool_unavailable`。
- `custom_tool`：先找名称恰为 `exec` 的函数，再找 `<namespace>__exec`，最后找参数 schema 符合网关 custom 包装的函数——即 `parameters.properties` 只有 `input`（`type: "string"`，description 为 `Raw input for this custom tool.`），且 `required` 包含 `input`。都找不到则 `action=skip`。

`custom_tool` 第二轮对 `role=tool` 消息的限制：content 必须是字符串（不是 JSON part 数组），且包含 `E2E_CUSTOM_OK`。不符合时 mock 记录 `custom_tool_result_invalid` / `custom_tool_result_missing_marker` 并返回 `E2E_CUSTOM_TOOL_INVALID_RESULT`，runner 会以失败结束并给出 note 诊断。

## 本地模式（默认）

```powershell
# 从仓库根目录执行；本机 Codex 不在 PATH 上，需设置 CODEX_BIN
$env:CODEX_BIN = "C:\Users\Administrator\AppData\Local\OpenAI\Codex\bin\d4f3af0af09861c7\codex.exe"
npx tsx tests/e2e/runCodexE2e.ts --scenario text
npx tsx tests/e2e/runCodexE2e.ts --scenario function_tool
npx tsx tests/e2e/runCodexE2e.ts --scenario namespace_tool
npx tsx tests/e2e/runCodexE2e.ts --scenario mixed
```

runner 会：

1. 在 `127.0.0.1` 的临时空闲端口上分别启动 mock 上游和网关（即使传了 `--port 0`，也由 runner 分配空闲端口）；
2. 写一份临时网关 YAML，其中唯一渠道指向 mock；用
   `node node_modules/tsx/dist/cli.mjs src/index.ts --config <临时 YAML>` 启动网关
   （需要项目源码与 `tsx` 可用，无需先 `npm run build`）；
3. 等待 mock 与网关的 `/healthz` 返回 200；
4. 写 `<temp>/codex_home/config.toml`：
   `wire_api = "responses"`、`base_url = http://127.0.0.1:<port>/v1`、
   `env_key = "GATEWAY_API_KEY"`（默认值，可用 `--gateway-env-key` 改），
   并把任意非空占位值（由 `--gateway-api-key` 提供，默认 `sk-local-change-me`）只注入 Codex 子进程的环境变量；
   **网关不校验 Authorization，这个值不需要与 YAML 中任何字段对应**（临时 YAML 里仍可保留旧式 `api_keys`，仅用于覆盖“被忽略”的兼容行为）；
5. 运行：

   ```
   codex exec --skip-git-repo-check --ephemeral --json --color never \
       -s read-only -m <model> -C <workdir> \
       --output-last-message <temp>/last_message.txt "<prompt>"
   ```

6. 校验 Codex 退出码、最终消息以及 mock 记录的 Chat 请求；成功打印
   `PASS scenario=...` 并删除临时目录。失败时保留临时目录并打印诊断。

### 查找 Codex 可执行文件

优先级：`--codex-bin` > 环境变量 `CODEX_BIN` > `PATH` 中的 `codex`（Windows 下按 `PATHEXT` 查找 `codex.exe` 等）。都找不到时 runner 打印清晰的 `SKIP:` 并以 0 退出；Vitest 中对应测试自动 skip。本机 Codex 不在 `PATH` 上，请把 `CODEX_BIN` 指向它：

```powershell
$env:CODEX_BIN = "C:\Users\Administrator\AppData\Local\OpenAI\Codex\bin\d4f3af0af09861c7\codex.exe"
```

（`bin` 下的哈希目录会随 Codex 安装变化，runner 不硬编码它。）

### 常用参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--scenario NAME` | `text` | `text` / `function_tool` / `namespace_tool` / `mixed` / `custom_tool` |
| `--timeout SECONDS` | `180` | Codex 运行超时（秒） |
| `--startup-timeout SECONDS` | `30` | mock / 网关就绪等待时间 |
| `--model MODEL` | `gpt-5.1-codex-mini` | 传给 `codex -m` 和临时网关 YAML 的模型名 |
| `--model-catalog PATH` | 无 | 写入临时 `config.toml` 的 `model_catalog_json`（用于 custom 工具） |
| `--codex-bin PATH` | 无 | Codex 可执行文件 |
| `--gateway-api-key KEY` | `$E2E_GATEWAY_API_KEY` 或 `sk-local-change-me` | 仅作为占位值注入 Codex 环境变量（并写入临时 YAML 的旧式 `api_keys` 以验证其被忽略）；网关不校验；可省略 |
| `--gateway-env-key NAME` | `GATEWAY_API_KEY` | Codex 读取占位 Authorization 环境变量的名字 |
| `--mock-api-key KEY` | `sk-mock-upstream-key` | mock 要求的 key，同时写进临时网关渠道配置 |
| `--mock-host HOST` | 本地 `127.0.0.1`；外部模式 `0.0.0.0` | mock 绑定地址 |
| `--mock-port PORT` | 本地空闲端口；外部模式 `18090` | mock 绑定端口 |
| `--workdir DIR` | 空临时目录 | Codex 工作目录 |
| `--prompt TEXT` | 按场景内置 | 覆盖提示词 |
| `--keep-temp` | 关 | 即使成功也保留临时目录 |
| `--gateway-url URL` | 无 | 外部网关模式（见下文） |
| `-h`, `--help` |  | 打印帮助 |

## `custom_tool` 与模型目录

Responses API 的 `custom` 工具在 Chat Completions 里没有对应类型，网关将其扁平化为带 `input` 参数的 function 工具。Codex 是否发出 custom 工具取决于它的模型信息：某些模型（例如模型目录中 `tool_mode = "code_only"` 的 `deepseek-flash`）会暴露 `exec` 这样的 custom 工具。

`--model-catalog PATH` 只是把传入的绝对路径写进**临时** `CODEX_HOME/config.toml` 的顶层键：

```toml
model_catalog_json = "C:\\Users\\Administrator\\.codex\\models.json"
```

runner 只读取该目录文件供 Codex 使用，不会修改它，也不会读取或写入真实 `~/.codex` 的其他内容。本机可用如下命令验证（Codex 0.180 已实测通过）：

```powershell
$env:CODEX_BIN = "C:\Users\Administrator\AppData\Local\OpenAI\Codex\bin\d4f3af0af09861c7\codex.exe"
npx tsx tests/e2e/runCodexE2e.ts --scenario custom_tool `
    --model deepseek-flash `
    --model-catalog C:/Users/Administrator/.codex/models.json
```

实测时 mock 看到 Chat 工具名 `exec`（custom 包装 schema），第二轮收到纯文本 `role=tool` 内容：

```
Script completed
Wall time 0.0 seconds
Output:

E2E_CUSTOM_OK
```

若没有传 `--model-catalog`（或当前模型/Codex 版本不暴露 custom 工具），mock 记录 `action=skip` 并返回 `E2E_CUSTOM_TOOL_UNAVAILABLE`，runner 打印 `SKIP:` 并以 0 退出。

## 外部网关模式（例如 Docker Compose 网关）

先单独启动网关（例如 `docker compose up`），并确保它的某个渠道指向 mock：

```powershell
$env:CODEX_BIN = "C:\Users\Administrator\AppData\Local\OpenAI\Codex\bin\d4f3af0af09861c7\codex.exe"
npx tsx tests/e2e/runCodexE2e.ts `
    --gateway-url http://127.0.0.1:18080 `
    --scenario function_tool
```

此模式下 runner **只启动 mock 上游**，不启动网关。mock 默认绑定 `0.0.0.0:18090`（与网关默认端口 18080 错开），以便容器内的网关访问：

- 网关渠道的 `base_url` 必须是容器能访问到的地址，例如：
  - Docker Desktop（Windows / macOS）：`http://host.docker.internal:18090/v1`
  - Linux bridge 网络：`http://172.17.0.1:18090/v1`（或宿主机局域网 IP）
- 网关该渠道的 `api_key` 必须与 `--mock-api-key`（默认 `sk-mock-upstream-key`）一致；
- 网关不校验下游 `Authorization`；即使不传 `--gateway-api-key`，Codex 也会带一个默认占位值，网关照常处理；
- 宿主机的网关端口要发布到 `--gateway-url` 指向的地址（compose 默认映射到宿主机 `18080`）；
- 宿主机防火墙需允许容器访问 mock 端口；若网关容器跑在 `network_mode: host` 等特殊网络，请相应调整 `--mock-host` / `--mock-port` 和渠道地址。

如果网关在 `--gateway-url/healthz` 不可达，runner 会给出明确失败信息。若 Codex 已完成但 mock 没记录到任何请求，诊断会提示：网关没有指向 mock，或防火墙拦截了到 mock 端口的入站连接。外部模式下 runner 不会校验网关日志中的 key 泄漏（日志在容器里），也不要求上游模型名固定为 `e2e-mock-model`（由外部网关配置决定）。

## 通过 Vitest 运行

```powershell
$env:CODEX_BIN = "C:\Users\Administrator\AppData\Local\OpenAI\Codex\bin\d4f3af0af09861c7\codex.exe"
npx vitest run tests/e2e/codex.e2e.test.ts
```

- 每个场景一个 `test`，测试超时 240 秒，runner 内部 `--timeout 180`。
- 没有 Codex 时测试自动 skip（import runner 的 `resolveCodexBin` 检测）。
- runner 以 0 退出并输出 `SKIP:`（例如 `namespace_tool` 没有命名空间工具、`custom_tool` 没有 custom 工具）时，对应测试标记为 skipped。
- `custom_tool` 测试只在存在模型目录时运行：优先使用环境变量 `CODEX_MODEL_CATALOG` 指向的文件，否则尝试 `~/.codex/models.json`（存在且是文件才用）；模型默认 `deepseek-flash`，可用 `CODEX_CUSTOM_MODEL` 覆盖。缺少模型目录时该测试 skip。

```powershell
# 可选：显式指定 custom 测试使用的模型目录和模型
$env:CODEX_MODEL_CATALOG = "C:/Users/Administrator/.codex/models.json"
$env:CODEX_CUSTOM_MODEL = "deepseek-flash"
```

每个场景都会创建独立的临时网关 + mock + Codex 进程，耗时数十秒；并行运行多个测试文件时端口均为临时空闲端口，不冲突。

## 手动运行 mock

mock 也可以单独运行（例如调试手动配置的网关）：

```powershell
npx tsx tests/e2e/mockChatUpstream.ts `
    --host 127.0.0.1 --port 18090 --scenario namespace_tool `
    --record-file .\mock_requests.jsonl --api-key sk-mock-upstream-key
```

`--record-file` 每行一个 JSON 对象，字段为：

| 字段 | 含义 |
| --- | --- |
| `timestamp` | Unix 秒（浮点） |
| `path` | 请求路径（含可能的 query，原样记录） |
| `headers` | 小写 header 名到值的映射 |
| `body` | 解析后的 Chat 请求 JSON（非法 JSON 时为 `null`） |
| `action` | 场景决定：`final_text`、`tool_call:<name>`、`*_unavailable`、`skip`、`custom_tool_result_invalid`、`custom_tool_result_missing_marker`、`bad_request`、`auth_failed`、`scenario_error:...` 等 |
| `call` | mock 发出的工具调用 `{id, name, arguments}`，没有则为 `null` |
| `note` | 诊断说明（例如 `skip` / 校验失败的原因），没有则为 `null` |

mock 的 SSE 响应包含角色块、文本/工具调用增量、`finish_reason`（`stop` / `tool_calls`）、带 `prompt_tokens` 等字段的 usage 尾块，最后以 `data: [DONE]` 结束；与旧版夹具的协议格式一致。

## 断言与诊断

runner 对记录的 Chat 请求检查（失败即退出码 1）：

- 至少收到一个 Chat 请求；mock 未拒绝（`bad_request`/`auth_failed`/`scenario_error` 等）；
- 请求体没有 Codex/Responses 私有顶层字段（`input`、`instructions`、`store`、`include`、`reasoning`、`prompt_cache_key`、`client_metadata`、`metadata`、`truncation`、`text`、`previous_response_id`、`conversation`、`background`、`max_output_tokens`、`safety_identifier`、`service_tier`、`prompt_cache_retention`）；
- `stream=true`，本地模式上游模型为 `e2e-mock-model`；`Authorization: Bearer <mock-api-key>`、`Accept: text/event-stream`；
- 没有 `x-codex*` 或 `originator`/`session-id`/`thread-id`/`x-client-request-id`/`x-codex-turn-metadata` 等 Codex 客户端 header 泄漏给上游；
- 每个工具都是合法的 Chat `function` 工具，没有残留 `namespace` 字段，扁平化后的名称符合 `^[A-Za-z0-9_-]{1,64}$`；
- assistant `tool_calls` 的 `id` 与后续 `role=tool` 的 `tool_call_id` 匹配，工具名在声明的工具列表内，`arguments` 是字符串；
- 场景要求的工具调用轮次与最终文本；`custom_tool` 额外要求 `role=tool` content 是纯文本（不是 JSON part 数组）且含 `E2E_CUSTOM_OK`；
- 本地模式下网关日志不得包含 Codex 携带的占位 Authorization 值或 mock 上游渠道 key。

失败时 runner 打印诊断并保留临时目录（`[runner] temp dir kept for diagnostics: ...`），内容包括：Codex stdout/stderr 末尾、mock 日志末尾、网关日志末尾、mock 记录的请求数量与每条请求的 `action` / roles / note、`codex_stdout.txt` / `codex_stderr.txt` 末尾。成功时可加 `--keep-temp` 保留临时目录做检查（`codex_home/config.toml`、`gateway.yaml`、`mock_chat_requests.jsonl`、日志等）。
