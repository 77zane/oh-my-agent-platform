# 集成说明：用真实 agent-core 镜像替换 mock runtime-image

> **v1.3 更新（2026-07-05）**：镜像现在内置**两个 runtime**——`agent-core` 与 `pi`
> （`/info.runtimes[]` 有两项）。平台 UI 零改动即可看到 pi 分组；按能力矩阵渲染差异：
> pi 有 `steer/fork/thinkingLevel`、无 `rollback/toolApproval`。契约 v1.3 新增：
> chat `mode:"steer"`、ask 的 `confirm/select/input` 形状（respond 用 `value` 字段）、
> `POST …/fork`、`PATCH /sessions/:id`（改 title）、`config.thinkingLevel`。
> pi 会话用模型前必须先 `PUT config` 注入 provider（容器内 pi 无任何默认凭据）。

> **v1.2 更新（2026-07-05）**：契约新增 `GET /sessions/:id/skills` 与
> `GET /sessions/:id/models`（§4.5），容器侧已实现。平台侧待办：
> 1. 后端 proxy 补这两条路由（照抄现有 stats/tree 的转发模式即可）；
> 2. Client SDK 补 `config` / `compact` / `rollback` / `tree` / `skills` / `models` 方法
>    （契约 v1.0 就有前四个端点，SDK 一直没写）；
> 3. UI 模型配置入口：`GET models` 填下拉框 + `PUT config` 提交（§4.2，apiKey 回显已脱敏）；
>    models 上游不可达时应容忍 500 并允许手输模型 id。

> 读者：oh-my-agent-platform 的开发 Agent。
> 前置：Runtime Contract v1.1（`docs/runtime-contract-v1.md`，冻结）。
> 结论：**契约是唯一裁判**。本文列出 mock（`packages/api/runtime-image/server.py`）
> 与真实 Runtime Host 的行为差异——凡 mock 偏离契约之处，请修平台侧对 mock 的依赖，而非要求真实 Host 迁就。

## 1. 镜像替换方式

真实镜像由 agent-core 仓库根目录的 `Dockerfile` 构建：

```bash
cd <agent-core-repo>
docker build -t agent-core:dev .
```

与 mock 镜像的运维约定完全对齐：监听 `USER_RUNTIME_PORT`（默认 7070）、数据根
`USER_RUNTIME_ROOT=/home/agent`（平台挂持久卷）、非 root 用户 `agent`、自带
`HEALTHCHECK`（`GET /health`）、预建 `workspaces/ uploads/ downloads/ .runtime/`。
`DockerUserRuntimeProvider` 无需任何改动，替换镜像 tag 即可。

**模型凭据**：容器内无任何内置凭据。会话通过 `PUT /sessions/:id/config` 注入
`{ model, provider: { protocol, baseURL, apiKey } }`（契约 §4.2），apiKey 只落用户卷、
响应与事件流中一律脱敏。也可用环境变量 `AGENT_CORE_COMPAT_BASE_URL/_API_KEY/_MODEL`
（或 `AI_GATEWAY_API_KEY`）给容器设默认供应商——平台侧二选一。

## 2. 真实 Host 相对 mock 的行为差异（平台侧需适配）

| # | 端点 | mock 行为 | 真实 Host（契约口径） | 平台侧动作 |
|---|---|---|---|---|
| 1 | `GET /info` | `contractVersion: "1.0"`，无 `host.features` | `"1.1"` + `host.features: ["files"]` | 无需改（客户端只校验 major=1）；files UI 可选按 features 门控 |
| 2 | `POST /sessions/:id/respond`（askId 无效） | `409 busy` | `409 ask_not_pending`（§8） | 若 UI 按 code 分支，改为按 HTTP 409 处理或兼容两码 |
| 3 | `POST /sessions`（workspaceId 不存在） | `422 invalid_request` | `404 workspace_not_found`（§8） | 同上 |
| 4 | `POST /sessions/:id/compact` | `{ compacted, events: [...] }` | `{ compacted }`（§4.4；过程事件走打开的 SSE 流） | 不得依赖响应里的 `events` |
| 5 | `202` 排队响应 | `position` 恒为 1 | 真实队列位次 | 无需改 |
| 6 | `respond` 后会话状态 | 立即 `idle` | turn 继续执行（`busy`），完成后才 `idle` | UI 不得假设 respond 即结束；以事件流为准 |
| 7 | chat SSE | 一次性合成整段后下发 | 真流式：`item.delta` 逐字、含心跳 `: ping`、工具审批会真的挂起等待 respond | 按契约 §5 已实现的 UI 无需改 |
| 8 | `GET /sessions/:id/stats` | 词数伪造 | 真实 token 用量；`turnCount` = 活动路径用户消息数 | 无需改 |
| 9 | 会话持久性 | 全量 JSON 快照 | JSONL 树 + Host 索引（`.runtime/` 下），容器重启后列表/历史/回滚均可恢复 | 无需改 |

未列出的端点（workspaces/sessions CRUD、items 分页、tree、rollback、reconnect、
pending-asks、abort、files 全套）两侧行为一致，且以 v1.1 文档为准（若干响应体
在 v1.1 中已明确化：`DELETE → { deleted: true }`、`rollback → { rolledBack, nodeId }`）。

## 3. 验收建议

1. `docker build -t agent-core:dev .` 后直接跑平台现有 e2e / playwright 套件；
2. 真流式下 turn 耗时是真实模型延迟（秒级），测试超时相应放宽；
3. 首轮对话前需配置凭据（见 §1），否则 turn 会以 `error` 事件 + `turn.completed(error)` 结束——这本身也是可测的契约行为。

## 4. 契约版本

本次为 minor 升级 `1.0 → 1.1`（新增 Files API §7.1、`host.features`、错误码表补全、
响应体明确化），v1.0 语义零变更。平台仓库引用的契约副本请同步到 v1.1。
