# 部署指南

适用形态：单机 Docker Compose（单容器、单 worker），或直接以 `node dist/index.js --config ...` 运行。所有业务配置来自一个 YAML 文件（容器内固定为 `/app/config/config.yaml`）；保存修改后的 YAML 后，网关通过 watch 轮询（约 1 秒内）自动热重载并原子生效，无需重启。`server.host` / `server.port` 的变化不会重绑监听端口，仍需重启容器（见第 3、5 节）。

> 本文档中的命令默认在仓库根目录执行。本次交付已完成 Docker 镜像构建、容器健康检查、真实 Codex 经容器网关的端到端验证与容器内 YAML 热重载验证；实际结果记录在第 9 节末尾及 [development-plan.md](development-plan.md) 第 14 节，供目标环境复核。

## 1. 部署前准备

- **Docker 与 Compose**：Docker Engine + Docker Compose v2（使用 `docker compose` 子命令）；Linux 上普通用户需有权限访问 Docker 守护进程。
- **Node.js（仅本地运行/构建时需要）**：`package.json` 要求 Node `^22.19.0`、`^24.0.0` 或 `>=26.0.0`（`undici` 8 与 `vitest` 5 等依赖约束的交集）；**推荐 Node 24 LTS**。Docker 镜像使用 `node:24-slim`，无需在宿主机额外安装 Node。
- **代码**：把仓库（含 `Dockerfile`、`.dockerignore`、`compose.yaml`、`package.json`、`package-lock.json`、`tsconfig.json`、`tsconfig.build.json`、`src/`、`config/config.example.yaml`）放到目标机器。
- **配置文件（必做）**：

  ```bash
  cp config/config.example.yaml config/config.yaml
  ```

  按实际环境编辑至少以下内容：
   - `models[].name`：下游模型名（需与 Codex 的 `model` 一致）；
   - 各渠道 `base_url`（`http(s)://...`，通常以 `/v1` 结尾，网关按 `api_format` 追加 `/chat/completions` 或 `/responses`）、`api_key`、`upstream_model`（缺省为下游模型名）、`priority` / `weight` / `enabled`；
   - 各渠道 `api_format`（可选，默认 `chat`）：`chat` 走 Chat Completions 转换；`responses` 直通上游原生 Responses API（请求/SSE 不做协议转换，`POST {base_url}/responses`，仅按 `upstream_model` 改写 `model`）；同一模型可混用两种格式；
  - 超时、`include_usage`、`max_tokens_field`、`reasoning_field` 等按上游能力调整。
- **启动时**配置错误：进程会把 `Configuration error: ...` 打印到 stderr 并以退出码 `2` 退出（不会带着不完整配置继续启动）。**运行中**热重载遇到无效 YAML、校验失败或文件暂时不可读/被删除时不会退出：网关保留旧配置、记录错误日志，修正并再次保存后即可重新生效（见第 3 节）。
- **配置文件必须存在且是普通文件**：`config/config.yaml` 不入库、不进入镜像（`.gitignore` 与 `.dockerignore` 均已排除）。`compose.yaml` 挂载的是整个 `./config` 目录（只读）到 `/app/config`；若启动时文件缺失，容器内读不到配置会直接按配置错误退出（不会使用任何默认配置）；运行中删除或暂时不可读则按热重载读取失败处理（保留旧配置并记录错误）。不要把它改成挂载不存在的单文件路径——Docker 会把缺失的宿主机路径创建成目录，导致同样或更隐蔽的读取错误。
- **网络**：
  - 构建阶段：构建机需能拉取 `node:24-slim` 并访问 npm 包源（或内网镜像源）；纯离线场景见第 7 节；
  - 运行阶段：容器需能访问每个渠道 `base_url` 的主机与端口；网关本身不需要访问公网，也不依赖 Redis / PostgreSQL。
- **端口**：默认发布宿主机 `18080` 到容器 `18080`；若已被占用，可只改宿主机侧映射（见第 5 节）。
- **架构**：镜像按 CPU 架构区分（`linux/amd64`、`linux/arm64` 等），镜像与目标机器架构必须一致；在匹配架构的机器上构建，或使用 Buildx（见第 7 节）。

## 2. 依赖安装与构建

### 2.1 本地 Node.js 运行

```bash
npm ci
npm run build
node dist/index.js --config config/config.yaml
```

- `npm ci` 严格按 `package-lock.json` 安装依赖（含构建/测试所需的 devDependencies：`typescript`、`tsx`、`vitest`）。不要删除或手改 `package-lock.json`；若 `package.json` 与 lock 不一致，`npm ci` 会直接失败。
- `npm run build` 调用 `tsc -p tsconfig.build.json`，把 `src/` 编译到 `dist/`；`npm run typecheck` 可在不产出文件的情况下做类型检查。
- CLI 入口为 `node dist/index.js --config PATH`，`--config` 必需；`package.json` 的 `npm start` 等价于 `node dist/index.js --config config/config.yaml`，仅适合配置文件就在默认相对路径的场景。生产建议直接使用 `node dist/index.js --config <绝对路径>`，便于进程管理器和信号（SIGINT/SIGTERM）直接控制 Node 进程。
- 监听地址与端口只来自 YAML 的 `server.host` / `server.port`；配置错误时输出 `Configuration error: ...` 到 stderr，退出码 `2`。
- 开发时可用 `npm run dev`（`tsx src/index.ts --config config/config.yaml`）；它依赖 devDependencies，仅用于本地开发，生产请使用编译后的 `dist/`。
- **生产只保留运行依赖**：可在构建完成后再执行 `npm ci --omit=dev`（或 `npm prune --omit=dev`）。`dist/` 不会受影响；之后需确保运行环境仍具备 `dist/`、`package.json`、`package-lock.json` 与生产 `node_modules`。运行时可设置 `NODE_ENV=production`（镜像已默认设置）。
- 若 npm 提示 `EBADENGINE`，说明 Node 版本不满足依赖要求：请升级到 Node 24 LTS，或至少 Node 22.19+。

### 2.2 Docker 镜像构建

```bash
docker compose build
# 或直接构建并启动：
docker compose up -d --build
```

`Dockerfile` 是多阶段构建：

| 阶段 | 内容 |
| --- | --- |
| `build` | 复制 `package.json` / `package-lock.json` 后 `npm ci --include=dev`；复制 `tsconfig.json`、`tsconfig.build.json`、`src/` 后 `npm run build` |
| `prod-deps` | 复制 `package.json` / `package-lock.json` 后 `npm ci --omit=dev`，只产出生产依赖 |
| `runtime` | 基于 `node:24-slim`，仅复制 `node_modules`（生产依赖）、`dist`、`package.json`；创建 uid/gid 10001 的 `app` 用户；不包含 `config/`、`tests/`、`docs/`、`src/` |

- 依赖层先于源码层复制，修改 `src/` 时可复用依赖安装层缓存；仅当 `package.json` / `package-lock.json` 变化时才重新 `npm ci`。
- 运行镜像**不包含 devDependencies**（如 `typescript`、`tsx`、`vitest`）。
- **内网 npm 源**：`Dockerfile` 的 `build` 与 `prod-deps` 阶段声明了可选 `ARG NPM_CONFIG_REGISTRY`，npm 会自动把它当作 registry 配置读取。可在命令行传入：

  ```bash
  docker compose build --build-arg NPM_CONFIG_REGISTRY=https://registry.npm.example.com
  docker compose up -d
  ```

  或在 `compose.yaml` 的 `build.args` 中设置（文件内已有注释示例）。不传时使用 npm 默认源。该参数只影响构建阶段，不进入 runtime 阶段。
- **npm 缓存/离线说明**：仓库没有额外的离线依赖包、npm 缓存目录或专用离线安装脚本；`Dockerfile` 默认在 `build` / `prod-deps` 阶段通过 `npm ci` 从 npm 源（或 `NPM_CONFIG_REGISTRY`）下载依赖，**不使用宿主机的 npm 缓存**。Docker 层缓存仅能复用未变化的依赖安装层。完全离线从零构建所需的基础镜像与依赖获取方式见第 7 节；优先推荐导入预构建镜像。

### 2.3 首次启动（Compose）

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail 100 gateway
```

- `docker compose ps` 在容器通过健康检查后显示 `healthy`（首次健康检查受 `start_period` 与 `interval` 影响，需要等待）。
- 启动后可直接检查：`curl -i http://127.0.0.1:18080/healthz`，预期 `200` 且 body 为 `{"status":"ok"}`。

## 3. 配置修改与热重载

1. 编辑并保存 `config/config.yaml`（无需重新构建镜像，也无需重启；文件通过只读 bind mount 进入容器）。
2. 网关通过 watch 轮询（默认间隔 1 秒，约 1 秒内生效）检测文件变化，重新加载并原子替换配置快照：
   - `models` / `channels`、`server.log_level` 等配置对新请求生效，`GET /v1/models` 反映新的模型列表（下游调用不需要 `api_keys`；旧配置中保留的 `api_keys` 会被接受但忽略）；
   - 在途请求与流式响应继续使用开始时的旧配置快照完成，不中断；
   - Docker bind mount 下同样通过文件轮询检测；编辑器先写临时文件再原子替换的保存方式也可用。
3. 可选：保存前/后也可用一次性容器或本机命令校验配置（不会启动服务，也不影响正在运行的网关）。镜像内有编译好的 `dist/config.js`，可直接调用 `loadConfig`：

   ```bash
   docker compose run --rm --no-deps gateway node -e "import('./dist/config.js').then(m => { m.loadConfig('/app/config/config.yaml'); console.log('config OK'); }).catch(err => { console.error(err.message); process.exit(1); })"
   ```

   - 命令退出码为 0 且输出 `config OK` 表示配置可加载；失败时打印 `ConfigError` 信息并以非零退出（YAML 语法、未知字段、重复 key/name、至少一个 enabled 渠道、`base_url` 非法、`${VAR}` 缺失等）。
   - 该命令在 `/app` 工作目录下执行，只加载配置，不监听端口、不启动 Fastify；它读取的是当前文件，不能替代网关自身热重载的日志判断。
   - 若 YAML 使用了 `${VAR}`，执行校验时容器内必须能看到这些变量，例如 `docker compose run --rm --no-deps -e UPSTREAM_API_KEY gateway node -e "..."`；或者在 `compose.yaml` 中配置 `environment`。
   - 本地 Node 环境（已 `npm run build`）可在仓库根目录执行同样的校验：`node -e "import('./dist/config.js').then(m => { m.loadConfig('config/config.yaml'); console.log('config OK'); }).catch(err => { console.error(err.message); process.exit(1); })"`。
4. **热重载失败时的行为**：无效 YAML、校验失败或文件暂时不可读/被删除时，网关保留旧配置、记录错误日志、服务不崩溃；修正文件并再次保存即可重新生效。可在 `docker compose logs gateway` 中查看配置加载失败原因（日志记录失败原因，不包含密钥或完整配置内容）。
5. **何时仍需重启/重建容器**：
   - `server.host` / `server.port` 变化：不会被热重载重绑监听端口（日志会警告；同一次配置中的其他字段照常热重载生效），需 `docker compose restart gateway` 或 `docker compose up -d`；若改 `server.port`，还必须同步 `compose.yaml` 的 `ports` 与 `healthcheck` 端口（见第 5 节）。
   - 修改了 `compose.yaml`（端口、挂载、healthcheck 等）：需 `docker compose up -d` 重新创建容器，`restart` 不会重新读取 Compose 文件。
   - 升级或重建镜像：按第 8 节执行。
   - 修改 `${VAR}` 对应的环境变量值：需以新环境变量重启/重建进程或容器（仅保存 YAML 不会改变运行中进程的环境）。
   - 注意：如果是**启动或重启时**配置无效，容器会启动失败并在 `restart: unless-stopped` 下反复重启；运行中的热重载失败不会导致退出。建议保留一份可用的旧配置以便回滚。

**关于 `${VAR}` 占位符**：YAML 中的任意 `${VAR}` 在每次加载配置时从当前进程环境展开，缺失会导致启动失败或热重载失败（保留旧配置）。仓库自带的 `compose.yaml` 不向容器传递任何业务环境变量。若需要该功能，可在本机 `compose.yaml` 的 `gateway.environment` 中显式传入（可在宿主机 shell 或仓库根目录 `.env` 中提供值）：

```yaml
    environment:
      UPSTREAM_API_KEY: "${UPSTREAM_API_KEY}"
```

这不是默认配置的一部分，仅在使用占位符时才需要添加；修改 `compose.yaml` 的环境变量后执行 `docker compose up -d` 重建容器。修改变量的值不会因保存 YAML 而生效，必须重启/重建容器。本地 Node 运行时，对应变量直接来自启动进程的环境（如 `$env:UPSTREAM_API_KEY` / `export UPSTREAM_API_KEY`），修改后需重启 Node 进程。

## 4. 日志与健康检查

- **日志**：容器内日志由 Fastify/pino 写 stdout/stderr，由 Docker 收集，不落盘到容器文件系统：

  ```bash
  docker compose logs -f gateway
  docker compose logs --tail 200 gateway
  ```

  日志级别由 YAML `server.log_level` 控制（`DEBUG`/`INFO`/`WARNING`/`ERROR`/`CRITICAL`，映射到 pino 级别）；保存 YAML 后经热重载对后续请求/日志生效，无需重启。日志包含请求开始/完成（模型、stream、渠道 id、耗时、错误 code 等业务字段）以及 Fastify 默认请求日志；不记录 Authorization、api key、完整 messages/prompt 或完整上游错误 body，也不逐 token 打日志。配置热重载成功/失败本身会记录在网关日志中（不包含密钥或完整配置内容）。
- **镜像健康检查**（`Dockerfile` 的 `HEALTHCHECK` 与 `compose.yaml` 一致）：容器内用 **Node 内置 `fetch`** 请求 `http://127.0.0.1:18080/healthz`，不依赖 curl/wget/Python；HTTP 2xx 时进程退出 0，否则退出 1。Docker 的 healthcheck `timeout=5s` 会在探测卡住时终止它。默认 `interval=30s`、`timeout=5s`、`start_period=5s`、`retries=3`。
- **手工检查**：

  ```bash
  curl -i http://127.0.0.1:18080/healthz
  docker compose ps
  ```

- healthcheck 探测的是**容器内**的 `127.0.0.1:18080`；如果把 YAML `server.port` 改成其他端口而没同步 healthcheck，容器会一直显示 `unhealthy`，即使从宿主机经端口映射可以访问（见下一节）。

## 5. 端口、暴露面与上游网络

### 5.1 端口映射

- 默认端口为 **18080**（YAML `server.port`、`Dockerfile` 的 `EXPOSE`/`HEALTHCHECK` 与 `compose.yaml` 的 `ports: "18080:18080"`/healthcheck 一致）。
- **只改宿主机端口**（最常用，YAML 不用动）：例如把 `compose.yaml` 的 `ports` 改为 `"28080:18080"`，然后 `docker compose up -d`。容器内仍监听 18080，healthcheck 无需修改；客户端/Codex 改用 `http://127.0.0.1:28080/v1`。
- **改 YAML 的 `server.port`**（例如改为 9090）：热重载不会重绑监听端口（日志会警告），必须同步修改并重启/重建容器：
  1. `compose.yaml` 的 `ports: ["9090:9090"]`（或 `"28080:9090"` 等映射）；
  2. `compose.yaml` 的 `healthcheck` 命令中的端口（`http://127.0.0.1:9090/healthz`）；
  3. 然后 `docker compose up -d` 重新创建或重启容器。

  `Dockerfile` 中的 `EXPOSE 18080` 与 `HEALTHCHECK` 只是镜像默认值；使用 `compose.yaml` 时会以 Compose 的端口映射和 healthcheck 为准。若在 Compose 之外直接 `docker run` 镜像并改了 YAML 端口，则还需自行覆盖 `-p` 与健康检查/重新构建镜像，否则镜像默认健康检查会探测错误端口。
- `server.host` 在容器内应保持 `0.0.0.0`；若改成 `127.0.0.1`，端口映射将无法访问容器内服务。热重载不会改变已绑定的监听地址/端口，修改 `server.host` / `server.port` 后必须重启/重建容器。本地直接用 `node dist/index.js` 运行时可把 `server.host` 设为 `127.0.0.1` 仅允许本机访问，同样需要重启进程。
- **缩小暴露面**：网关**没有下游鉴权**，请求不带或携带任意 `Authorization` 都会照常处理。因此只应让本机、受信网络或反向代理访问；公网/多租户部署必须在前面加鉴权层（反向代理、API 网关、VPN 等），或把端口发布改为 `"127.0.0.1:18080:18080"` 并配合防火墙限制来源。

### 5.2 上游网络

- 容器内的 `127.0.0.1` 指向容器自身，不是宿主机。`base_url` 不能写 `http://127.0.0.1:...` 来访问宿主机上的上游：
  - Docker Desktop（Windows/macOS）：可用 `http://host.docker.internal:<port>/v1`；
  - Linux：可用宿主机在 docker 网桥上的 IP、局域网 IP，或为 service 添加 `extra_hosts: ["host.docker.internal:host-gateway"]` 后使用 `host.docker.internal`；
  - 上游在其他主机/容器：使用容器网络内可解析的 DNS 名或 IP。
- 从容器验证连通性（示例，仅检查 DNS/TCP/TLS，不带密钥）：

  ```bash
  docker compose exec gateway node -e "fetch('https://api.example.com/v1/models').then(r => { console.log('HTTP', r.status); process.exit(0); }).catch(err => { console.error(err.message); process.exit(1); })"
  ```

  该请求不带密钥，仅用于 DNS/TCP/TLS 连通性检查；即使上游返回 `401` 等 HTTP 状态也说明网络可达（脚本打印状态并以 0 退出）；`fetch` 抛错（DNS 失败、连接被拒、TLS 失败等）才说明网络不可达。
- 确认容器内的 DNS 解析、出站防火墙/安全组、上游 TLS 证书均正常。YAML 中没有代理配置项；若出站必须经过代理，需要在 Docker 网络/宿主机层解决并在修改后实测。
- `base_url` 末尾斜杠会被归一化，网关按渠道 `api_format` 追加 `/chat/completions`（`chat`，默认）或 `/responses`（`responses`），因此 `base_url` 通常应写为 `https://host/v1`（或供应商要求的等价前缀）。

## 6. 密钥与文件权限

- `config/config.yaml` 含上游渠道 `api_key`（以及可能保留的旧式 `api_keys` 兼容字段）：已在 `.gitignore` 和 `.dockerignore` 中排除；镜像不复制该文件（运行时只读挂载）。不要提交到版本库，不要放进镜像层。
- 容器以非 root 用户 `app`（uid/gid `10001`）运行，挂载的配置文件必须对该 uid **可读**，`config` 目录必须对该 uid **可进入**：
  - Linux 推荐：把文件属主设为 10001，例如 `sudo chown 10001:10001 config/config.yaml && sudo chmod 600 config/config.yaml`，并保证目录可进入（如 `chmod 755 config`）；
  - 或使用 `chmod 640` + 属组 10001（保持文件不全局可读）；
  - Windows Docker Desktop 的 bind mount 通常由桌面端做权限映射，一般无需额外调整；若出现读取被拒，优先检查共享盘/文件权限与杀软拦截。
- 优先限制宿主机端口暴露（见 5.1）。
- 若用 `${VAR}` 通过环境变量传密钥，注意环境变量可通过容器 inspect 看到；`.env` 也需防止泄露。无论如何都不要把密钥写入 `compose.yaml` 提交到版本库。
- 镜像运行用户对 `/app` 下的应用文件与空的 `/app/config` 目录有读权限；应用不需要对配置文件有写权限，也不需要任何持久化卷。

## 7. 离线 / 内网环境

### 7.1 推荐：导入预构建镜像

在有网络且与目标架构一致的构建机上构建并导出：

```bash
docker compose build
docker save chat2responses:local -o chat2responses-image.tar
```

> `compose.yaml` 中 `image: chat2responses:local` 是构建产物的固定标签；`docker save/load` 与 `docker compose up --no-build` 都依赖这个标签。

把 tar 传到目标机器后导入并启动：

```bash
docker load -i chat2responses-image.tar
docker compose up -d --no-build
```

说明：

- 目标机器需有 `compose.yaml`、`config/config.yaml` 与已导入的 `chat2responses:local` 镜像；`--no-build` 路径不会使用 `src/`、`package.json`、`Dockerfile` 等构建输入，但保留完整仓库便于后续升级与排查。若 `up` 提示找不到镜像，先确认 `docker images` 中存在 `chat2responses:local` 且标签一致。
- **架构**：镜像按 CPU 架构区分，amd64 镜像不能在 arm64 上运行。在匹配架构的机器上构建；或使用 Buildx（若已安装）分别构建：

  ```bash
  docker buildx build --platform linux/amd64 -t chat2responses:local --load .
  docker buildx build --platform linux/arm64 -t chat2responses:local --load .
  ```

  导出前可用 `docker image inspect chat2responses:local --format '{{.Os}}/{{.Architecture}}'` 核对。
- 若要在目标机器上**离线重新构建**（而不仅是导入成品镜像），需同时备好：
  1. 基础镜像 `node:24-slim`：在联网机器 `docker pull node:24-slim` 后 `docker save node:24-slim -o node24-slim.tar`，目标机器 `docker load -i node24-slim.tar`（或让 Docker daemon 能从内网镜像仓库拉取同名镜像）；
  2. npm 生产/构建依赖：需要 npm 源可达或重新配置离线缓存方案（见 7.2、7.3）。仅有基础镜像不足以离线构建。

### 7.2 内网构建（有内网包源/镜像仓库）

- 基础镜像 `FROM node:24-slim` 必须能从内网仓库拉到，或在目标机本地已有同名镜像（可先 `docker tag <内网镜像> node:24-slim`，或配置 Docker daemon 的 registry mirror）。
- npm 依赖通过构建参数指向内网源（`build` 与 `prod-deps` 两个阶段都会用到）：

  ```bash
  docker compose build --build-arg NPM_CONFIG_REGISTRY=https://registry.npm.example.com
  docker compose up -d
  ```

  也可在 `compose.yaml` 的 `build.args.NPM_CONFIG_REGISTRY` 中固化该值。构建参数只影响构建阶段，不会写入运行镜像的业务配置。
- 也可以在内网先把镜像推到仓库，目标机 `docker compose pull` 后用 `docker compose up -d --no-build`（需把 `compose.yaml` 的 `image` 改为可拉取的仓库名，且注意本机 `build` 配置与拉取的交互）。

### 7.3 npm 离线缓存：仓库不提供的部分

仓库**不提供**离线依赖包、npm 缓存目录或离线安装脚本；默认 `Dockerfile` 在构建阶段通过 `npm ci` 从 npm 源下载依赖，且不使用宿主机 npm 缓存。如果必须在完全离线环境里从头构建镜像，可自行采用以下任一方式（均需修改/扩展构建配置或外部基础设施，不属于当前仓库脚本）：

- 搭建可访问的内网 npm registry（支持 `npm ci` 所需全部 tarball），通过 `NPM_CONFIG_REGISTRY` 指向它；这是相对最容易维护的方式；
- 或自行修改 Dockerfile，把在**与目标镜像架构一致**的机器上准备好的 npm 离线缓存/依赖目录通过 `COPY` 放入构建阶段，并使用 `npm ci --offline`（需确保 `package-lock.json` 与缓存内容一致）。当前 Dockerfile 不包含此步骤；
- 在宿主机离线安装时，`npm ci --offline` 只有在本地 npm 缓存已包含全部锁定依赖时才可用；仓库不附带该缓存，不保证开箱可用。

## 8. Compose 升级与重建

- **代码/镜像升级**：

  ```bash
  docker compose up -d --build
  ```

  Compose 会重新构建镜像，并在镜像变化时重建容器。只想重建镜像时可先 `docker compose build` 再 `docker compose up -d --no-build`。
- **导入新镜像后升级**：

  ```bash
  docker load -i chat2responses-image.tar
  docker compose up -d --no-build
  ```

  若容器没有变化，可用 `docker compose up -d --no-build --force-recreate` 强制重建。
- **仅配置变更**：保存 YAML 后自动热重载，无需 `docker compose restart`，也无需重建镜像；先按第 3 节做配置校验更稳妥。若改的是 `server.host` / `server.port` 或 `${VAR}` 对应的环境变量值，仍按第 3、5 节重启/重建容器。
- **本地 Node 升级**：停止旧进程 → 更新代码与 `package-lock.json` → `npm ci && npm run build` → 用 `node dist/index.js --config ...` 重新启动。不要在生产环境用 `npm run dev` 长期运行。
- **回滚**：升级前可保留旧镜像标签（例如 `docker tag chat2responses:local chat2responses:previous`），回滚时重新 `docker tag chat2responses:previous chat2responses:local` 并 `docker compose up -d --no-build --force-recreate`；或重新导入旧 tar。配置层面保留一份可用的旧 `config/config.yaml`：覆盖保存后热重载即可回滚（无需重启；若涉及 `server.host` / `server.port` 或环境变量，仍需重启/重建）。
- **停止**：`docker compose down` 删除容器与网络；bind mount 的 `config/` 不受影响，也没有需要保留的命名卷（无 Redis/Postgres/数据库）。配置错误时 `down` 后再 `up -d` 也会重新加载配置。

## 9. Docker 验证步骤与本次验证结果

> 以下是可在目标环境复核的验证清单；本次交付已在本机按这些步骤完成构建、运行、热重载与真实 Codex 外部模式 E2E，结果见本节末尾。

1. **静态校验 Compose**（文档编写阶段已执行，结果无错误）：

   ```bash
   docker compose config
   ```

   应无错误输出，`services.gateway` 的端口、只读挂载、Node healthcheck、`no-new-privileges` 与预期一致。
2. **构建**：`docker compose build`（有内网源时带 `--build-arg NPM_CONFIG_REGISTRY=...`）；确认构建日志中的依赖安装来自预期源、`npm run build` 成功、两个 `npm ci` 阶段均通过。
3. **镜像属性**：

   ```bash
   docker image inspect chat2responses:local --format '{{.Os}}/{{.Architecture}}'
   docker run --rm --entrypoint sh chat2responses:local -c 'id -u; ls -la /app; test -f /app/config/config.yaml && echo CONFIG_IN_IMAGE || echo NO_CONFIG_IN_IMAGE; test -d /app/node_modules/vitest && echo DEV_DEPS_PRESENT || echo NO_DEV_DEPS'
   ```

   预期：uid 为 `10001`；`/app` 下有 `dist/`、`node_modules/`、`package.json` 与空的 `config/` 目录，**没有** `src/`、`tests/`、`docs/`，**没有** `config.yaml`（输出 `NO_CONFIG_IN_IMAGE`）；运行镜像不包含 vitest 等 devDependencies（输出 `NO_DEV_DEPS`）。
4. **启动与健康**：

   ```bash
   docker compose up -d
   docker compose ps
   docker compose logs --tail 100 gateway
   curl -s http://127.0.0.1:18080/healthz
   ```

   预期：`gateway` 状态 `healthy`，`/healthz` 返回 `{"status":"ok"}`；日志显示进程监听 `server.host:server.port`（来自 YAML），无配置错误。
5. **模型列表转接（无需鉴权，Authorization 会被忽略）**：`/v1/models` 会请求每个启用渠道的 `{base_url}/models` 并合并去重，因此这里看到的是**上游模型列表**。

   ```bash
   curl -i http://127.0.0.1:18080/v1/models
   curl -i -H "Authorization: Bearer anything" http://127.0.0.1:18080/v1/models
   ```

   两个请求都应返回 200；`data` 是上游 `/models` 的合并结果（按 YAML 渠道顺序、按 id 去重），其中的 id 是上游模型名，不一定等于 YAML 的下游 `models[].name`；调用 `/v1/responses` 仍需使用配置的 `models[].name`。网关不校验下游凭据，不会返回 401。
6. **转发功能**（需把 YAML 的上游指向真实可用的 Chat SSE 上游或测试用 mock 上游）：

   ```bash
   # 非流式
   curl -sS -H "Content-Type: application/json" \
     -d '{"model":"<YAML 中的模型名>","input":"Say hello","stream":false}' \
     http://127.0.0.1:18080/v1/responses

   # 流式：观察 response.created … response.completed 事件序列
   curl -N -sS -H "Content-Type: application/json" \
     -d '{"model":"<YAML 中的模型名>","input":"Say hello","stream":true}' \
     http://127.0.0.1:18080/v1/responses
   ```

   预期：非流式返回 `object="response"` 的 JSON；流式以唯一终止事件（`response.completed` 或失败时的 `response.failed`）结束；流式已开始后上游异常时以 `response.failed` 结束（HTTP 状态仍为 200）。
7. **配置来源与热重载验证**：确认只读挂载生效（`docker compose exec gateway sh -c 'cat /app/config/config.yaml >/dev/null && echo readable'`）。修改 YAML（例如新增一个模型或调整渠道）并保存，**不要重启容器**；等待约 1 秒后，用 `GET /v1/models` 或新请求确认新配置已生效，并用 `docker compose logs gateway` 确认没有配置加载失败日志。再保存一次无效 YAML，确认网关仍按旧配置响应、日志记录错误且容器不退出；修复后再保存，确认恢复加载。涉及 `server.host` / `server.port` 的变更需按第 5 节重启。容器内不应存在镜像层里的旧配置。
8. **日志检查**：`docker compose logs gateway` 中不应出现 Authorization 头、api key、完整 prompt/messages 或完整上游错误 body。
9. **Codex 端到端**（本次交付已执行；runner 为 TS，用 `npx tsx` 运行）：runner 默认本地模式会自起 mock 上游与临时网关；验证容器网关时用外部网关模式：

   ```bash
   npx tsx tests/e2e/runCodexE2e.ts \
     --gateway-url http://127.0.0.1:18080 \
     --model "<YAML 中的模型名>" \
     --scenario text
   ```

   - 外部模式下 runner 默认在宿主机 `0.0.0.0:18090` 启动 mock Chat 上游（`--mock-port` 可改；默认与网关 18080 错开），并只运行 Codex；它不会改容器内配置。需先把网关某个渠道的 `base_url` 指向该 mock（Docker Desktop：`http://host.docker.internal:18090/v1`；Linux 需让容器能访问宿主机，例如为 Compose 服务添加 `extra_hosts: ["host.docker.internal:host-gateway"]` 后使用同一地址），并让该渠道的 `api_key` 等于 runner 的 `--mock-api-key`（默认 `sk-mock-upstream-key`）。这两项在 YAML 中保存后由热重载自动生效（约 1 秒内），无需重启网关；验证完成后把 `base_url` 与 `api_key` 恢复为真实上游并保存，同样自动生效。
   - `--scenario` 可选 `text` | `function_tool` | `namespace_tool` | `mixed` | `custom_tool`。`custom_tool`（Codex 0.180 的 custom 工具，如 `exec`）需额外传入本地模型目录 `--model-catalog <path>`，并用 `--model` 指定与模型目录匹配的模型名；否则或 Codex 未发出 custom 工具时会 `SKIP`。`namespace_tool` 在当前 Codex 未提供 namespace 工具时同样 `SKIP`。
   - runner 会给 Codex 使用临时 `CODEX_HOME`，不修改真实 `~/.codex`；缺 Codex 时打印 `SKIP` 并退出 0，失败时退出 1 并打印 mock 请求与日志摘要。mock 收到的每个请求是否带上了协议不允许泄漏的字段、工具名是否合法等，由 runner 校验。Codex 不在 PATH 时用 `--codex-bin <路径>` 或设置 `CODEX_BIN`。
   - 也可先按 [codex-setup.md](codex-setup.md) 手动配置 Codex 做手工验证。

### 本次交付验证记录

- `docker compose config` 通过；`docker compose build` 成功构建 `chat2responses:local`；镜像以用户 `app`（uid 10001）运行，runtime 镜像仅含生产依赖、`dist/`、`node_modules/` 与 `package.json`，不含 `config.yaml`。
- 下游免鉴权版本验证时，宿主机 `18080` 被一个仍在运行的旧版 `node dist/index.js` 进程占用（非本次启动，未终止），因此用临时 Compose override 将宿主端口发布为 `28080`（容器内仍监听 18080，本文件默认仍为 `18080:18080`）；容器以只读挂载 `./config` 运行并达到 `healthy`，`GET http://127.0.0.1:28080/healthz` 返回 `{"status":"ok"}`。
- 免鉴权检查：对容器网关 `GET /v1/models` 不带 Authorization、错误 Bearer、Basic、空 Bearer、任意 Bearer 均返回 200；`POST /v1/responses` 不带 Authorization 与带错误 Bearer 均返回 200（非流式输出 `E2E_TEXT_OK`）。
- 在真实 Codex CLI 0.180.0-alpha.5.1 下，用外部网关模式经 `http://127.0.0.1:28080` 的容器网关（未传 `--gateway-api-key`，YAML 无 api_keys，Codex 仍发送占位 Authorization）跑通 `text`、`function_tool`、`namespace_tool`、`mixed`，并以 `deepseek-flash` + `--model-catalog` 跑通 `custom_tool`（最终 `E2E_CUSTOM_TOOL_OK`；mock 默认端口为错开的 18090）。随后不重启容器修改挂载 YAML 新增 `reloaded-model`，日志出现 `config.reload ok generation=2 models=3 channels=3`（该次热重载验证时 `/v1/models` 仍为静态列表构建）。
- 容器日志扫描未出现占位 Authorization 值、上游渠道 key 或 `Authorization` 头。
- `/v1/models` 改接上游后的复核：`tests/unit` + `tests/integration` 共 569 项通过；真实 Codex 5 个 E2E 场景通过；用当前真实配置上游经临时端口 28090 的网关闭环请求无 Authorization 的 `/v1/models` 返回 200 与 30 个上游模型 id（含 `DeepSeek-V4.1-Flash`）。运行在宿主机 18080 上的旧进程需重启以加载该构建。
- 双格式上游（`api_format: responses`）复核：`tests/unit` + `tests/integration` 共 584 项通过（新增 10 项 `openNegotiated` 单测与 5 项真实 HTTP 透传集成测试）；真实 Codex E2E `text`/`function_tool`/`namespace_tool`/`mixed` 4 项通过（本机当前 Codex 构建不再暴露 custom 工具，`custom_tool` 被 runner 标记为 SKIP）。透传功能用本地 mock Responses 上游经真实 HTTP 验证，未对真实第三方 Responses 上游联调，本次也未重建 Docker 镜像。
- 本机 Docker Hub 直连受限且默认镜像站 `docker.aityp.com` 返回 401；验证时从可用镜像站拉取 `node:24-slim` 并打标准标签完成本地构建。Dockerfile 未写死私有镜像，目标环境可直接使用官方源、镜像站或第 7 节的内网/离线方案。

## 10. 排障清单

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 容器启动即退出/反复重启，日志有 `Configuration error:`（仅启动/重启时发生；运行中的热重载失败不会让容器退出） | `config/config.yaml` 不存在或路径被挂成了目录；YAML 语法错误；字段拼错（未知字段被拒绝）；模型无启用渠道；`base_url` 非 http(s)；`priority`/`weight`/超时非法；`${VAR}` 未传入；文件对 uid 10001 不可读 | 看 `docker compose logs gateway` 的定位信息；确认挂载的是 `./config` 目录且文件存在；`chmod`/`chown`；按第 3 节用一次性容器做配置加载校验 |
| 本地 `node dist/index.js` 启动即退出，输出 `Configuration error:` | `--config` 路径不存在/拼错；YAML 非法；`${VAR}` 未在当前 shell 设置 | 检查 `--config` 路径；在该 shell 用第 3 节校验命令加载配置；确认变量已导出（`$env:VAR` / `export VAR`） |
| 保存 YAML 后新配置未生效，日志有配置加载/热重载错误（旧配置仍可服务） | YAML 无效；校验失败（未知字段、模型名或 channel id 重复、无启用渠道、`base_url` 或超时非法、`${VAR}` 缺失）；文件暂时不可读/无权限/被删除；保存后尚未到下次轮询（约 1 秒内）；编辑或挂载了错误的文件 | 网关会保留旧配置且不退出；等待约 1 秒重试；按日志修正文件并再次保存即可生效；确认容器内读到的文件与宿主机编辑的是同一份（`docker compose exec gateway sh -c 'cat /app/config/config.yaml'`）；不要用重启来掩盖校验错误 |
| 修改 `server.port` / `server.host` 后监听未变化，日志有警告 | 热重载不会重绑监听地址/端口，需重启/重建容器 | 同步 `compose.yaml` 的 `ports` 与 healthcheck 端口后 `docker compose up -d`；只改宿主机端口时无需改 YAML/healthcheck，改完 Compose 映射后 `docker compose up -d` 重建即可 |
| 修改 `${VAR}` 对应的环境变量值后未生效 | 进程环境在启动时固定；保存 YAML 只会按当前进程环境重新展开占位符 | 以新环境变量重启/重建进程或容器（Compose：`docker compose up -d`，必要时 `--force-recreate`）；本地 Node 需重启进程 |
| 容器 `unhealthy`，但宿主机 curl 能通 | YAML `server.port` 改了但未同步 Compose healthcheck/未重启容器（热重载不会重绑端口）；或把端口发布映射理解成了容器端口变更 | 同步 `ports` 与 healthcheck 端口并重启/重建（`docker compose up -d`）；只改宿主机端口时无需改 healthcheck |
| 宿主机无法访问端口 | 只绑定了 `127.0.0.1` 或防火墙拦截；容器仍在启动/已退出 | `docker compose ps`、`ss -ltnp`/`netstat` 查看监听与发布；查看日志 |
| 宿主机端口被占用 | 18080 已被其他程序使用 | 改端口映射（如 `"28080:18080"`，YAML 不用改），或停用占用进程 |
| `npm ci` 失败（本地或 `docker compose build`） | Node 版本过低（`undici` 8 需 Node ≥ 22.19，推荐 24 LTS）；`package.json` 与 `package-lock.json` 不一致；npm 源不可达/需认证；内网构建未传 `NPM_CONFIG_REGISTRY` | 核对 `node -v`、lock 文件是否完整；检查网络与 npm 源；Docker 构建时传 `--build-arg NPM_CONFIG_REGISTRY=...`；不要手改 lock 文件 |
| `npm run build` 失败 | TypeScript 报错；devDependencies 被省略（例如只执行了 `npm ci --omit=dev`）；缺少 `tsconfig*.json` | 在完整依赖环境下重新 `npm ci` 后再 `npm run build`；Docker 构建阶段已安装 devDependencies，查看构建日志中的具体编译错误 |
| Docker 构建拉取基础镜像失败 | 无法访问 Docker Hub / 内网镜像仓库未配置 | 配置 registry mirror，或预拉取/导入 `node:24-slim` 并打同名 tag（见第 7 节） |
| 携带任意/错误 `Authorization` 仍返回 200，或未携带 `Authorization` 也能调用 | 设计如此：下游免鉴权，Authorization 头与旧 `server.api_keys` 一律忽略、不校验 | 无需配置下游 key（旧配置里的 `api_keys` 可删除）；如需访问控制，请在反向代理/API 网关/VPN/网络层实现，并限制 18080 的暴露面 |
| `404 model_not_found` | 请求的 `model` 不是任何 `models[].name`（大小写/空格/拼写）；注意 `GET /v1/models` 返回的是上游模型 id，不能直接当作网关路由名；新模型保存后尚未被热重载或配置无效仍保留旧配置 | 核对 YAML 中 `models[].name` 与 Codex `model`；等待约 1 秒后再试；查看网关日志中的热重载错误；不要把上游 `/models` 返回的名字当成可路由名 |
| `GET /v1/models` 返回 429/502/503/504 错误 envelope | `/v1/models` 需要上游提供 `GET {base_url}/models`；全部启用渠道均失败（上游不支持该端点返回 404、上游 401/403、超时、限流或返回非 OpenAI 列表格式）时不会回退静态列表 | 从容器内测试上游 `{base_url}/models` 与渠道鉴权；查看错误消息中的渠道 id/HTTP 状态摘要；修正上游端点或配置后保存即可热重载（模型列表不缓存） |
| 其他 `404`（`/v1/responses/compact`、`GET /v1/responses/{id}` 等） | 这些端点/语义未实现；或客户端 `base_url` 少了 `/v1` 导致打错路径 | 属于已知边界；核对 `base_url` 必须带 `/v1` |
| `400 invalid_json` / `400 invalid_request` | 请求体不是合法 JSON；非对象请求体；请求转换不合法（不支持 input item/content part/tool 类型、`previous_response_id`/`conversation` 非空、`background: true`、重复工具、`tool_choice` 指向未知或被丢弃工具等） | 看错误 JSON 的 `code`/`param`/`message`；减少不支持的输入或内置工具 |
| `400 upstream_bad_request` / `upstream_rejected` | 上游返回 400（或其它不可转移 4xx）：常见于上游不支持 `stream_options.include_usage`、`max_tokens`/`max_completion_tokens` 字段选择错误、推理字段名不符，或期望的供应商参数未提供 | 依次调整渠道 `include_usage`（false）、`max_tokens_field`、`reasoning_field`，用 `extra_body`/`extra_headers` 补供应商特性（不可覆盖协议受控字段） |
| `429 rate_limit_exceeded` | 所有候选渠道都返回 429（纯限流耗尽） | 降低并发、等待配额恢复、增加渠道或提高其 `priority` 靠前 |
| `503 no_channel_available` | 模型没有启用的上游渠道（配置校验通常已提前拦截；运行中修改配置若未通过校验则会保留旧配置） | 核对 `enabled` 并保存；等待热重载生效；若日志显示热重载失败则先修正配置错误 |
| `502 upstream_unavailable` | 所有候选渠道在首字前失败（建连失败、DNS/TLS、408/5xx、首字前流中断、上游 200 但非 SSE/非法 SSE 等；纯 429 耗尽返回 429、纯超时耗尽返回 504） | 从容器内测上游连通性；若上游是本机服务，检查 `base_url` 是否误写 `127.0.0.1`；检查上游 5xx/配额与网络；看网关日志中的渠道 id 与上游状态 |
| `502 upstream_auth_error` | 上游返回 401/403（属于不可转移错误，不会换渠道） | 核对渠道 `api_key`、`auth_header`/`auth_prefix` 与上游账号权限 |
| `502 upstream_stream_error`（非流式响应） | 非流式请求在拿到首字后上游流中断、流内 error 或非法事件；`collectResponse` 聚合失败 | 看网关日志定位渠道与错误码；检查上游 SSE 稳定性；重试由客户端发起（网关不重试已开始消费的流） |
| `504 upstream_timeout` | 所有候选超时（建连慢、首个可见增量超过 `first_byte_timeout_sec`），或非流式请求在流中空闲超过 `idle_timeout_sec` | 检查上游延迟与网络；适当增大 `connect_timeout_sec` / `first_byte_timeout_sec` / `idle_timeout_sec`；首字前的超时会自动转移下一候选 |
| HTTP 200，但流中出现 `response.failed`（chat 渠道） | 流已开始后上游中断、流内 error、或超过 `idle_timeout_sec` | 查看网关日志定位渠道与错误码；调大 `idle_timeout_sec`；重试由客户端发起（网关不会续传或换渠道） |
| `api_format: responses` 渠道返回 400/404，或工具/字段行为与 chat 模式不同 | responses 渠道直接透传 Codex 原始 Responses 请求（仅改 `model`），不经过网关的 Chat 转换、工具名扁平化和字段清理；上游可能不支持某些 tools/字段（如 `namespace`/`custom`） | 核对 `upstream_model` 与上游是否原生支持 Responses 及这些工具/字段；必要时把该渠道改为 `api_format: chat`；查看上游日志/错误与网关错误 envelope 的渠道 id/上游状态码 |
| `api_format: responses` 渠道透传中断，下游没有 `response.failed` | responses 渠道不改写事件，上游断开时网关只终止下游流（上游自己的 `response.failed` 会原样透传） | 重试由客户端发起；检查上游稳定性与 `idle_timeout_sec`；需要网关统一合成终止事件时改用 chat 渠道；非流式响应中途失败会返回 JSON 错误 envelope |
| `500 internal_error` | 未预期的内部错误 | 查看网关错误日志（日志保留堆栈，但响应不泄漏堆栈/密钥）；必要时带上请求时间、模型与日志片段反馈，但不要粘贴密钥 |
| 容器内访问不到宿主机上的上游 | 在 `base_url` 里写了容器内的 `127.0.0.1`，或宿主机防火墙拦截 | 改用 `host.docker.internal` / 宿主机网桥 IP / 局域网 IP；Linux 追加 `extra_hosts: ["host.docker.internal:host-gateway"]`；按 5.2 节用 Node `fetch` 从容器内验证 |
| 启动或保存后提示未知字段/配置校验失败 | YAML 拼写错误、字段放错层级，或违反唯一性/范围约束（模型名重复、`channel id` 重复、无启用渠道、非法超时、旧 `api_keys` 结构不合法等） | 对照 `config/config.example.yaml` 与 `src/config.ts` 修正；启动时失败需修好后重启；运行中保存后的热重载失败会保留旧配置，修好再保存即可生效；也可按第 3 节预先校验 |
| `Permission denied` 读配置 | 宿主机文件对容器 uid 10001 不可读，或目录无进入权限 | 启动时需修权限后重启；运行中表现为热重载失败并保留旧配置，调整属主/权限（见第 6 节）后再次保存或等待下次检测即可 |
| Windows 下挂载路径为空/权限异常 | Docker Desktop 文件共享、路径大小写或驱动器共享设置 | 在 Docker Desktop 设置中共享对应盘符/目录；用 `docker compose config` 确认解析后的宿主路径 |
| 日志出现大量 token 级输出或缺少诊断信息 | `log_level` 设置不当；或把请求日志误当成逐 token 流式日志 | 调整 `server.log_level`；按请求耗时、渠道 id、错误 code 定位；不要把日志级别调到 DEBUG 长期运行 |

> 排障时不要通过日志查找密钥值（日志不记录 key）；不要在公共渠道粘贴包含真实 key 的配置、`docker compose config` 输出或 `.env` 文件。
