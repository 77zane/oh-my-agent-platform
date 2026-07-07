# Runtime Host

用户容器内的常驻守护进程：实现 **Runtime Contract**（docs/runtime-contract-v1.md，冻结 v1.3），
把多个 agent runtime 适配成平台可消费的统一 HTTP+SSE 面。

```
平台后端 ──HTTP+SSE（契约）──▶ Runtime Host
                                ├─ adapters/agent-core ──spawn──▶ ../agent-core（NDJSON stdio）
                                └─ adapters/pi         ──spawn──▶ pi rpc（NDJSON stdio）
```

- 对平台：唯一接口是契约文档，平台不依赖本仓库任何代码
- 对 runtime：唯一接口是"子进程 + 各自的 stdio 协议"，经 `AGENT_CORE_ENTRY` / `PI_ENTRY` 发现
- 新增 runtime：实现 `src/runtimes.ts` 的 RuntimeDescriptor，在 `src/adapters/index.ts` 注册一行

## 开发

```bash
pnpm install
pnpm host        # 起 Host（默认 7070；runtime 用兄弟目录的源码跑）
pnpm smoke       # 契约验收：host-smoke(37) + pi-smoke(19)，需模型凭据环境变量
pnpm typecheck
```

## 镜像

镜像与 agent-core 解耦：构建时从独立仓库 [oh-my-agent-core](https://github.com/77zane/oh-my-agent-core) 克隆，不 vendor 其源码；pi 从 npm 安装。在平台根目录：

```bash
npm run image
# 等价于：docker build -f packages/runtime-host/Dockerfile -t agent-core:dev packages/runtime-host
# 可选 --build-arg AGENT_CORE_REF=<分支/标签> 固定 agent-core 版本
```
