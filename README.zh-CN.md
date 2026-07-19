# oh-my-agent-platform（中文）

> English: [README.md](./README.md)

一个可自部署的多用户平台，在隔离容器里运行**编码 Agent**。每个用户拥有一个独属的持久容器；容器内，每个会话作为一个短命的 runtime 进程运行。平台经一层很薄的传输桥与这些 runtime 通信——它**不含任何 agent 代码**，只做管道。

它与 [oh-my-agent-core](https://github.com/77zane/oh-my-agent-core)（受支持的 runtime 之一）配套，但**完全解耦**：平台仓库里没有一行 agent-core 源码——容器镜像从 agent-core 的独立 GitHub 仓库构建它，正如它从 npm 安装 `pi`。

## 平台操作与 Skill 全流程

以下截图展示了 Agent Platform 的操作界面，以及在隔离工作区中安装 Skill、通过真实任务调用 Skill，直至任务成功完成的全过程。

### 1. 安装 Skill

![在 Agent Platform 工作区中安装 Skill](./docs/images/platform-skill-install.png)

### 2. 调用 Skill 执行实际任务

![调用已安装的 Skill 并查看执行过程](./docs/images/platform-skill-execution.png)

### 3. Skill 执行完成

![Skill 成功完成任务](./docs/images/platform-skill-result.png)

## 架构

三层，每层都不需要知道下层的内部：

```
Web UI (React)  ──►  Driver 层（各 runtime 方言 → 统一接口）
       │                       UI 里没有任何 runtime 相关代码
平台后端 (Hono)  ──►  鉴权 · 每用户一个 Docker 容器 · 通配 proxy
       │  HTTP  ══════════════ 容器边界 ══════════════
Runtime Host（容器内）  ──►  直通桥 · 进程池 · SSE 重放 · Files API
       │  stdio (NDJSON)
Runtime 进程  ──►  一会话一个：  agent-core  ·  pi
```

- **Driver 层**（`packages/web/src/drivers`）把各 runtime 的方言（事件、历史、配置）归一成一个 `RuntimeDriver` 接口 + `DriverEvent` 联合类型，聊天 UI 因此与 runtime 无关。接入新 runtime = 新增一个 driver 文件，UI 不改。
- **Runtime Host**（`packages/runtime-host`）跑在容器内，暴露直通桥（`/bridge/proc/:key/{ensure,call,events}`）把 runtime 的 stdio 转成 HTTP+SSE，外加操作卷的 Files API。它被构建进容器镜像，不在宿主机运行。
- **Runtime** 一会话一个进程。目前有 `agent-core` 和 `pi`。

三层信息模型：**Runtime → Workspace → Session**。一个 workspace 绑定一种 runtime、持有共享的模型凭据，其下会话继承。

## Monorepo 结构

```
packages/
├── web/           React UI + driver 层（drivers/{pi,agent-core}.ts, shared.ts）
├── api/           Hono 后端：鉴权、Docker 生命周期、通配 proxy、会话注册表
├── client/        带类型的平台 SDK
└── runtime-host/  容器内 Host + 直通桥 + Files API + Dockerfile
    └── docs/      运行时契约、消费指南、指令通道设计
```

## 快速开始

```bash
npm install

# 构建容器镜像（从 GitHub 克隆 agent-core，从 npm 安装 pi）
npm run image                       # docker build ... -t agent-core:dev packages/runtime-host

npm run dev                         # 启动 web (5173) + api
# API 端口可配置；若 4000 被占：  PORT=4100 API_PORT=4100 npm run dev
```

打开 http://127.0.0.1:5173 ，注册 → 选 runtime → 新建 Workspace → 新建 Session → 点齿轮配模型（baseURL / apiKey / model，按 workspace）→ 对话。

依赖：Node 20+、Docker（Desktop）在运行。

## 常用命令

```bash
npm run check          # 所有 workspace 类型检查
npm run image          # (重)建 runtime 容器镜像
npm run test:e2e       # Playwright 端到端
docker ps              # 用户 runtime 容器
```

## 许可

[MIT](./LICENSE)
