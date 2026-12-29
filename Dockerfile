# chat2responses 网关镜像（TypeScript + Node.js / Fastify）。
# 基础镜像为 Debian slim 版 Node 24 LTS，可在常规联网环境构建；
# 需要内网 npm 源时传入 --build-arg NPM_CONFIG_REGISTRY=<registry URL>。
#
# 阶段划分：
#   build      安装含 devDependencies 的依赖（编译需要 tsc），把 src/ 编译到 dist/
#   prod-deps  只安装生产依赖，最终运行镜像不包含 devDependencies
#   runtime    只复制 node_modules、dist、package.json，以非 root 用户运行
#
# 说明：config/、tests/、docs/ 不进入镜像；配置在运行时由 compose 以只读方式挂载。

FROM node:24-slim AS build

WORKDIR /app

# 可选：内网 npm 源。示例：
#   docker compose build --build-arg NPM_CONFIG_REGISTRY=https://registry.npm.example.com
# 不传时使用 npm 默认源（package-lock.json 中的 resolved 地址会随 registry 配置替换）。
ARG NPM_CONFIG_REGISTRY

# 显式安装 devDependencies：npm run build 需要 typescript。
ENV NODE_ENV=development

COPY package.json package-lock.json ./
RUN npm ci --include=dev

# 只复制编译所需文件；tsconfig.build.json 继承 tsconfig.json。
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim AS prod-deps

WORKDIR /app

# 同一构建参数同样作用于生产依赖安装阶段；该 ARG 不进入 runtime 阶段。
ARG NPM_CONFIG_REGISTRY

ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-slim AS runtime

WORKDIR /app

# 生产模式；开启 source map 以便异常栈定位到 TypeScript 源码（dist 内含 .js.map）。
ENV NODE_ENV=production \
    NODE_OPTIONS=--enable-source-maps

# 非 root 运行用户（固定 uid/gid，便于宿主机控制挂载配置的读权限）。
# /app/config 是空目录，运行时由 compose 只读挂载 ./config；镜像内不包含 config.yaml。
RUN groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --home-dir /app --no-create-home --shell /usr/sbin/nologin app \
    && mkdir -p /app/config \
    && chown -R app:app /app

# 运行时仅包含生产依赖、编译产物与 package.json。
COPY --from=prod-deps --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --from=build --chown=app:app /app/package.json ./package.json

USER app

# 注意：此处端口与 YAML server.port 默认值 18080 一致；若改 YAML 端口，需同步
# compose 端口映射与本 HEALTHCHECK 中的端口。
EXPOSE 18080

# 仅用 Node 内置 fetch 探测 /healthz，不依赖 curl/wget。
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:18080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# 配置固定从 /app/config/config.yaml 读取（compose 只读挂载 ./config 目录）。
CMD ["node", "dist/index.js", "--config", "/app/config/config.yaml"]
