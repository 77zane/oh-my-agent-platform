# 用户容器镜像：Runtime Host + 双 runtime（agent-core 从 GitHub 构建 + pi npm 发行版）。
# 平台以此镜像 spawn 每个用户的容器，容器内 Host 实现 Runtime Contract / 直通桥。
#
# agent-core 与本平台完全解耦：不 vendor 其源码，构建时从独立开源仓库克隆。
# 构建上下文 = 本目录（packages/runtime-host）：
#   docker build -f packages/runtime-host/Dockerfile -t agent-core:dev packages/runtime-host

FROM node:24-slim AS build
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# runtime：agent-core（从独立仓库 oh-my-agent-core 克隆并构建为 js）
ARG AGENT_CORE_REPO=https://github.com/77zane/oh-my-agent-core.git
ARG AGENT_CORE_REF=main
RUN git clone --depth 1 --branch "$AGENT_CORE_REF" "$AGENT_CORE_REPO" /build/agent-core
WORKDIR /build/agent-core
RUN pnpm install --frozen-lockfile \
  && pnpm exec tsc -p tsconfig.build.json \
  && node -e "require('fs').existsSync('dist/main.js')||process.exit(1)"

# Runtime Host（本仓库 packages/runtime-host，构建上下文即本目录）
WORKDIR /build/runtime-host
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm exec tsc -p tsconfig.build.json \
  && node -e "require('fs').existsSync('dist/main.js')||process.exit(1)"

FROM node:24-slim
RUN corepack enable
ENV NODE_ENV=production

# Host 运行时依赖 + 产物
WORKDIR /app/host
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /build/runtime-host/dist ./dist

# runtime：agent-core 运行时依赖 + 产物（package.json/lock 取自克隆构建）
WORKDIR /app/agent-core
COPY --from=build /build/agent-core/package.json /build/agent-core/pnpm-lock.yaml /build/agent-core/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /build/agent-core/dist ./dist

# runtime：pi（npm 发行版，构建产物直接可跑；Host 经 PI_ENTRY 发现并注册）
RUN npm install -g @earendil-works/pi-coding-agent@0.80.3

# 平台运维约定：非 root 用户 agent，持久卷挂 /home/agent
RUN useradd -ms /bin/bash agent \
  && mkdir -p /home/agent/workspaces /home/agent/uploads /home/agent/downloads /home/agent/.runtime \
  && chown -R agent:agent /home/agent /app
USER agent

ENV USER_RUNTIME_PORT=7070 \
    USER_RUNTIME_ROOT=/home/agent \
    AGENT_CORE_ENTRY=/app/agent-core/dist/main.js \
    PI_ENTRY=/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
EXPOSE 7070

HEALTHCHECK --interval=10s --timeout=2s --start-period=3s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.USER_RUNTIME_PORT||7070)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 绝对路径：平台创建容器时会把 WorkingDir 设为 /home/agent
CMD ["node", "/app/host/dist/main.js"]
