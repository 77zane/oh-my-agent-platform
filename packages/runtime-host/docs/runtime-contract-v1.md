# Runtime Contract v1

> 状态：**已冻结（frozen）**　版本：`1.6`　日期：2026-07-06
> 本版本起的破坏性变更必须升 major 并经双方评审（见 §9）。
>
> 版本历史：`1.0`（2026-07-04 冻结）→ `1.1`（2026-07-05：新增 Files API，见 §7.1；
> `/info.host` 新增可选 `features` 数组）→ `1.2`（2026-07-05：新增 skill 清单与
> 模型列表端点，见 §4.5——补上 1.0 冻结时能力矩阵已声明 `skills`/`modelSwitch`
> 却缺失的查询端点）→ `1.3`（2026-07-05，为接入第二个 runtime（pi）扩充：
> steer 语义 §5.1、ask 的 confirm/select/input 形状 §6、fork §4.6、
> 会话改名 §4.1、`config.thinkingLevel` §4.2、新能力键 `fork`/`thinkingLevel`）
> → `1.4`（2026-07-05：配置补读取侧 `GET config`、自动压缩/自动重试开关、
> `abort` 的 `scope` 参数、skill 的确定性调用约定 §6.1，新能力键
> `autoCompaction`/`autoRetry`）→ `1.5`（2026-07-06：**指令通道** §4.7——控制面
> 自描述清单 `GET commands` 与通用调用 `POST command`，消灭消费方手抄指令清单；
> 设计动机与职责边界见同目录 `design-command-channel.md`；新错误码
> `unknown_command`）→ `1.6`（2026-07-06：pi 独有能力按 §4.7 约定升格入契约——
> `bash`/`export-html`/`steering-mode`/`follow-up-mode` 指令与同名能力键；
> 消费方零改动自动获得）。均为向后兼容的 minor 追加。
>
> 消费方开发指引（非规范件）见同目录 `platform-consumption-guide.md`。
>
> 本文档是 oh-my-agent-platform 的 **L1 运行时契约**：平台后端 / Web UI 与用户容器内
> Runtime Host 之间的唯一接口。平台侧按本文档消费，容器侧按本文档实现，
> 双方不依赖对方任何代码。冻结后的破坏性变更必须升 major（见 §9）。

---

## 1. 术语与拓扑

```
Web UI / Client SDK
      │ HTTP
Platform Backend（Docker 生命周期：ensure/start/stop/…，已有）
      │ HTTP + SSE（本契约覆盖的边界，容器端口默认 7070）
┌─ 用户容器（一人一容器一持久卷）──────────────────────────┐
│  Runtime Host（常驻守护进程，实现本契约）                  │
│    ├─ Runtime Adapter: agent-core（首发）                  │
│    ├─ Runtime Adapter: pi（后续）                          │
│    └─ Runtime Adapter: opencode（后续）                    │
│  各 Runtime 实例（Host 按会话 spawn 的子进程）             │
└────────────────────────────────────────────────────────────┘
```

| 术语 | 含义 |
|---|---|
| **Runtime Host（Host）** | 容器内常驻 HTTP 服务，本契约的实现者 |
| **Runtime** | 一种 agent 运行时类型（`agent-core` / `pi` / `opencode`） |
| **Workspace** | 工作区：一个工作目录 + **创建时绑定且不可变的 runtimeType**。跨 runtime 强隔离——换 runtime 必须新建 workspace |
| **Session** | 一段持久化对话，归属于唯一 workspace（runtime 由此继承），重启容器可恢复。同 workspace 的多个 session 共享工作目录中的文件，但对话状态互不相通 |
| **Turn** | 一次用户输入触发的完整执行（含多步工具调用），会话内串行 |
| **Item** | turn 产出的一个可渲染单元（一条消息 / 一次工具调用），UI 的渲染粒度 |
| **Ask** | runtime 反向请求人类决策（工具审批、提问），阻塞当前 turn |

## 2. 通用约定

- 所有请求/响应 body 为 `application/json; charset=utf-8`；SSE 流为 `text/event-stream`。
- 时间戳一律毫秒 epoch（number）。id 一律 string，由 Host 生成，对平台不透明。
- 错误响应统一为 `{ "error": { "code": string, "message": string } }`，HTTP 状态码见 §8。
- **前向兼容规则（对消费方的硬性要求）**：遇到未知的事件类型、未知字段、未知能力键，
  必须忽略而不是报错。这是 minor 版本可以加东西的前提。
- **消费形态不设限**：本契约只规定线上协议（REST 端点 + SSE 事件）与消费方的协议行为
  （前向兼容、能力门控、应答形状）。同一端点以什么形态呈现——UI 控件、聊天框斜杠命令、
  CLI、脚本——是消费方的自由；本文中的"UI"均泛指消费方，不构成对呈现形式的要求。
  （例：`POST …/compact` 可以是一个按钮，也可以是输入框拦截 `/compact` 后发起的同一调用。）

## 3. 发现与能力声明

### `GET /health`

`200 {"status":"ok"}`。平台用于容器就绪探测。

### `GET /info`

```jsonc
{
  "contractVersion": "1.2",
  "host": { "version": "0.1.0", "features": ["files"] },   // features: Host 级能力（v1.1 起，可选字段）
  "runtimes": [
    {
      "type": "agent-core",            // 稳定标识，创建会话时引用
      "displayName": "Agent Core",
      "version": "0.1.0",
      "capabilities": { /* 见下，布尔矩阵 */ }
    }
  ]
}
```

**能力矩阵键**（v1 定义集；UI 按能力渲染功能，缺失的键按 `false` 处理）：

| 键 | 含义 |
|---|---|
| `streamingDeltas` | 支持 `item.delta` 逐字流式（否则只有整块 `item.completed`） |
| `reasoning` | 会产出 reasoning 类型内容 |
| `tools` | 会产出工具调用 item |
| `toolApproval` | 支持工具审批 ask（`kind: "tool_approval"`） |
| `alwaysApprove` | 审批应答支持 `always: true`（本会话不再询问该工具） |
| `followUpQueue` | turn 进行中可继续发消息（排队） |
| `steer` | 运行中转向：消息注入进行中的 turn 而非排队（语义见 §5.1，v1.3 起有定义） |
| `fork` | 从会话某节点分叉出新会话（`POST …/fork`，见 §4.6，v1.3） |
| `thinkingLevel` | 支持推理强度调节（`PUT …/config` 的 `thinkingLevel`，v1.3） |
| `compaction` | 支持手动压缩（`POST …/compact`） |
| `rollback` | 支持回滚（`POST …/rollback`） |
| `sessionTree` | 支持会话树视图（`GET …/tree`） |
| `skills` | 支持 skill 系统（清单经 `GET …/skills` 可查，见 §4.5） |
| `mcp` | 支持 MCP 工具注入 |
| `modelSwitch` | 支持运行时切换模型（`PUT …/config` 的 `model`；模型列表见 §4.5） |
| `autoCompaction` | 自动压缩可开关（`config.autoCompaction`，v1.4） |
| `autoRetry` | 自动重试可开关（`config.autoRetry`）且支持取消进行中的重试等待（`abort` 的 `scope:"retry"`，v1.4） |
| `providerSwitch` | 支持运行时切换供应商凭据（`PUT …/config` 的 `provider`） |
| `reconnect` | 支持断线重连（`POST …/reconnect`） |
| `attachments` | 支持图片等附件输入（v1 所有 runtime 均为 false，预留） |
| `bash` | 容器内直接执行 shell，不经模型（指令 `bash`，§4.7，v1.6） |
| `exportHtml` | 会话导出 HTML（指令 `export-html`，§4.7，v1.6） |
| `steeringMode` | steer 插队时机模式可调（指令 `steering-mode`，§4.7，v1.6） |
| `followUpMode` | follow-up 排队行为模式可调（指令 `follow-up-mode`，§4.7，v1.6） |

## 4. Workspace 与会话管理

### 4.0 Workspace（runtime 隔离的强制点）

UI 的三层导航即 `runtimes[]`（§3）→ Workspace → Session。**runtime 的选择只发生在
创建 workspace 时**；session 从 workspace 继承 runtime，Host 强制此约束——这保证了
不同 runtime 的状态天然隔离，切换 runtime 必然从全新 workspace 开始。

Workspace 对象：

```jsonc
{ "workspaceId": "…", "name": "proj-a", "runtimeType": "agent-core",
  "path": "workspaces/<workspaceId>",       // 相对用户卷根，见 §7
  "sessionCount": 3, "createdAt": 0, "updatedAt": 0 }
```

| 端点 | 说明 |
|---|---|
| `POST /workspaces` | `{ name, runtimeType }` → `201 Workspace`（runtimeType 必须在 `/info` 声明过，否则 422） |
| `GET /workspaces` | 列表，`?runtimeType=` 可过滤 |
| `GET /workspaces/:id` | 详情 |
| `DELETE /workspaces/:id` | 删除 → `200 { deleted: true }`；仍有 session 时 `409 workspace_not_empty`，`?force=true` 级联删除 |

### 4.1 Session

Session 对象（REST 响应通用形状）：

```jsonc
{
  "sessionId": "…",
  "workspaceId": "…",
  "runtimeType": "agent-core",   // 冗余字段，恒等于所属 workspace 的 runtimeType
  "title": "…",                  // 可空；Host/runtime 可自动生成
  "model": "deepseek-v4-flash",
  "state": "idle" | "busy" | "waiting_ask" | "dead",
  "createdAt": 0, "updatedAt": 0
}
```

| 端点 | 说明 |
|---|---|
| `POST /sessions` | 创建。body：`{ workspaceId, config? }`（config 同 §4.2；**无 runtimeType 参数**，继承自 workspace）→ `201 Session` |
| `GET /sessions` | 列表，`?workspaceId=` 过滤，按 `updatedAt` 降序 |
| `GET /sessions/:id` | 详情 |
| `PATCH /sessions/:id` | 改名。body `{ "title": string }` → `200 Session`（v1.3；Host 级实现，无能力门控） |
| `DELETE /sessions/:id` | 删除（停实例 + 删持久化记录）→ `200 { deleted: true }` |
| `GET /sessions/:id/items` | **历史回放**（UI 打开会话时渲染用），分页见下 |
| `GET /sessions/:id/stats` | `{ turnCount, usage: {inputTokens, outputTokens, totalTokens} }`（成本口径见 §5.3 TurnStats 说明） |

`GET /sessions/:id/items` 分页：`?after=<itemId>&limit=<n>`，按时间正序（旧→新）；
`limit` 默认 200、上限 1000；响应 `{ "items": [...], "hasMore": boolean }`。
`after` 为上一页最后一个 itemId，省略则从头开始。

**打开会话与实例激活（非规范性说明）**：浏览三层树只涉及 §3/§4 的 REST 读，无任何副作用。
UI 打开一个 session 的标准动作是 `GET items` 渲染历史 + 检查 `state`（`busy/waiting_ask`
则 `reconnect` 接流并拉 `pending-asks`）。runtime 实例何时 spawn/回收是 Host 的实现自由
（通常在首次 `chat` 时惰性拉起、空闲超时回收）；**切换 UI 视图不影响实例**——后台 turn
继续执行，`state` 供 UI 打"运行中"角标。

### 4.2 会话配置（能力门控见各字段）

**`PUT /sessions/:id/config`**（部分更新：只发要改的字段）：

```jsonc
{ "model": "…",                                   // modelSwitch
  "provider": { "protocol": "gateway"|"openai-compatible"|"anthropic",
                "baseURL": "…", "apiKey": "…" },   // providerSwitch
  "thinkingLevel": "off"|"low"|"medium"|"high",   // thinkingLevel（v1.3）
  "autoCompaction": true,                          // autoCompaction（v1.4）
  "autoRetry": true                                // autoRetry（v1.4）
}
```

**`GET /sessions/:id/config`**（v1.4；无能力门控，Host 级）→ 当前生效配置：

```jsonc
{ "model": "…",
  "provider": { "protocol": "…", "baseURL": "…"|null, "apiKey": "sk-***cdef"|null } | null,
  "thinkingLevel": "…",      // runtime 无此概念时省略
  "autoCompaction": true,     // 同上
  "autoRetry": true           // 同上
}
```

两者应答都回显配置，**apiKey 必须脱敏**（如 `sk-***cdef`）。密钥全程不得出现在日志、
事件流、持久化会话记录中。runtime 不支持的字段：能力矩阵未声明时消费方不应发送，
Host 收到则忽略并在应答中省略该字段。

### 4.3 会话树（能力门控：`sessionTree` / `rollback`）

- `GET /sessions/:id/tree` → `{ nodes: [{ id, parentId, kind, role?, preview, onActivePath }], leafId }`
- `POST /sessions/:id/rollback` body `{ "nodeId": "…" | null }`（null = 回到空会话）
  → `200 { rolledBack: true, nodeId }`。回滚后继续对话形成新分支，历史节点不删除。

### 4.4 压缩（能力门控：`compaction`）

`POST /sessions/:id/compact` body `{ "instructions"?: "…" }` → `200 { compacted: boolean }`。
过程事件（`compaction.*`）走当时打开的事件流（若有）。

### 4.5 Skill 清单与模型列表（v1.2 新增）

- `GET /sessions/:id/skills`（能力门控：`skills`）→ `200 { "skills": [{ "name": string, "description": string }] }`。
  runtime 无 skill 时返回空数组。
- `GET /sessions/:id/models`（能力门控：`modelSwitch`）→
  `200 { "models": [{ "id": string, "name"?: string, "contextWindow"?: number, "maxTokens"?: number }] }`。
  按会话**当前 provider** 查询其可用模型（供 UI 做模型选择器；先 `PUT config` 配 provider
  再查询）。上游模型服务不可达时 `500 runtime_error`，UI 应容忍并允许手输模型 id。

### 4.6 分叉（能力门控：`fork`，v1.3 新增）

`POST /sessions/:id/fork` body `{ "nodeId"?: string | null }`（分叉点，省略/null =
当前叶）→ `201 Session`（同 workspace 下的新会话，携带分叉点之前的完整上下文）。
与 §4.3 rollback 的区别：rollback 在**原会话树内**改写活动路径；fork 产生**新会话**，
原会话不受影响。runtime 可只支持其一（如 agent-core 支持 rollback、pi 支持 fork），
UI 按能力矩阵渲染对应操作。

### 4.7 指令通道：控制面自描述与通用调用（v1.5 新增）

设计目标：**消费方零逐指令代码**。Host 是指令清单的唯一事实源；契约新增控制面
指令后，照 §6.1 路由建议实现的消费方**无需任何改动**即可发现并调用（毛坯形态）。
动机与职责边界详见 `design-command-channel.md`。

- **`GET /sessions/:id/commands`**（Host 级，无能力门控）→
  `200 { "commands": [CommandDescriptor] }`。
  **按会话所属 runtime 的能力矩阵预过滤**：能力未声明的指令不出现在应答中。
  消费方拿到即可用，禁止再维护第二份支持性数据。

  ```jsonc
  // CommandDescriptor
  { "name": "rollback",                       // 指令名（消费方斜杠命令名）
    "description": "回滚会话到指定节点",
    "capability": "rollback",                 // 对应能力键；无门控的指令缺省
    "params": [                               // 位置有序；消费方按序解析输入参数
      { "name": "nodeId", "type": "string", "required": false,
        "description": "目标节点 id；省略 = 回滚到空会话" } ] }
  ```

  `params[].type` ∈ `"string" | "boolean" | "enum"`（enum 附 `values: string[]`）。
  最后一个 string 参数吸收剩余输入（含空格）。

- **`POST /sessions/:id/command`** body `{ "name": string, "args"?: object }` →
  `200 { "result": … }`（`result` 为对应操作的响应体；`fork` 为新会话 Session 视图时
  伴随 `201`）。语义与专用端点**严格等价**（`{"name":"compact"}` ≡ `POST …/compact`）；
  专用端点继续有效，本端点是其**命名别名层**，供通用消费器使用。
  - 指令名不存在 → `404 unknown_command`
  - 指令存在但该会话 runtime 能力未声明 → `409 not_supported`
  - args 校验失败 → `422 invalid_request`

- **v1.5 指令初始集**（随契约演进追加；等价操作列为规范）：

  | name | capability | params | 等价操作 |
  |---|---|---|---|
  | `compact` | `compaction` | `instructions?: string` | `POST …/compact` |
  | `rollback` | `rollback` | `nodeId?: string` | `POST …/rollback` |
  | `fork` | `fork` | `nodeId?: string` | `POST …/fork` |
  | `tree` | `sessionTree` | — | `GET …/tree` |
  | `model` | `modelSwitch` | `model: string` | `PUT …/config` |
  | `provider` | `providerSwitch` | `protocol?: enum, baseURL?: string, apiKey?: string, model?: string` | `PUT …/config`（protocol 缺省 `openai-compatible`） |
  | `thinking` | `thinkingLevel` | `level: enum(off/low/medium/high)` | `PUT …/config` |
  | `auto-compaction` | `autoCompaction` | `enabled: boolean` | `PUT …/config` |
  | `auto-retry` | `autoRetry` | `enabled: boolean` | `PUT …/config` |
  | `rename` | — | `name: string` | `PATCH /sessions/:id` |
  | `stats` | — | — | `GET …/stats` |
  | `bash`（v1.6） | `bash` | `command: string` | 无专用端点；result = `{ output, exitCode?, cancelled, truncated }`，不经模型、不进对话历史 |
  | `export-html`（v1.6） | `exportHtml` | — | 无专用端点；result = `{ path }`（容器内路径，可经 Files API 下载） |
  | `steering-mode`（v1.6） | `steeringMode` | `mode: enum(all/one-at-a-time)` | 无专用端点；result = `{ mode }` |
  | `follow-up-mode`（v1.6） | `followUpMode` | `mode: enum(all/one-at-a-time)` | 无专用端点；result = `{ mode }` |

  > v1.6 起指令通道允许**无专用端点**的指令（指令通道本身即其唯一契约形态），
  > result 形状在上表列明。这不改变"方言不直发"的原则：这些指令仍是契约定义的
  > 操作，能力键门控 + 适配器类型化翻译一体适用。

- 本通道**不是**任意指令透传隧道：清单中每条指令都是契约定义的操作（有条文、
  参数 schema、能力键，经适配器类型化翻译）。runtime 独有能力入清单必须走契约
  升版，方言不得直发。数据面（skills、`/skill:`、未知斜杠透传进 chat）不受影响。

## 5. 对话与事件流

### 5.1 `POST /sessions/:id/chat`

body：`{ "message": string, "mode"?: "auto" | "steer" }`（`mode` 为 v1.3 新增，默认 `auto`）。

- 会话空闲：响应即 **SSE 流**（见 §5.3），流承载本 turn（及流打开期间排队的后续 turn）
  的全部事件，**队列清空后流正常结束**。
- 会话忙（有 turn 进行中）：
  - `mode: "auto"`（默认）：runtime 有 `followUpQueue` 能力 →
    `202 { "queued": true, "position": n }`，**不开新流**——排队 turn 的事件出现在
    当前已打开的那条流上。无该能力则 `409 busy`。
  - `mode: "steer"`（能力门控：`steer`，v1.3）：消息**注入进行中的 turn**（打断当前
    工具执行/生成，转向新指令），不产生新 turn → `202 { "steered": true }`，事件继续
    走当前流。无 `steer` 能力则 `409 not_supported`。会话空闲时 `mode: "steer"`
    退化为普通 prompt（即等同 `auto`）。

### 5.2 控制端点

| 端点 | 说明 |
|---|---|
| `POST /sessions/:id/abort` | 中断 → `200 { aborted: boolean }`。body 可选 `{ "scope": "turn"\|"retry" }`（v1.4，默认 `turn`）：`turn` 中断当前 turn 与排队队列；`retry` 只取消进行中的重试等待（配合 `retry.scheduled` 事件的"取消重试"操作，能力门控 `autoRetry`） |
| `POST /sessions/:id/respond` | 应答 ask，见 §6 |
| `GET /sessions/:id/pending-asks` | 未决 ask 列表（UI 刷新后恢复对话框用） |
| `POST /sessions/:id/reconnect` | 断线重连，见 §5.5 |

### 5.3 事件流格式

SSE 帧：`id:` 为 Host 分配的会话内单调递增序号（供重连），`event:` 为事件类型，
`data:` 为 JSON。空注释行（`: ping`）为心跳，UI 忽略。所有事件 data 都含
`timestamp` 与 `sessionId`（下表省略）。

| event | data 载荷 | 说明 |
|---|---|---|
| `turn.started` | `{ turnId }` | |
| `item.started` | `{ turnId, item: Item }` | Item 形状见 §5.4 |
| `item.delta` | `{ itemId, delta: { type: "text"\|"reasoning", text } }` | 能力 `streamingDeltas` |
| `item.completed` | `{ turnId, item: Item }` | 终态 Item（含完整内容） |
| `ask.requested` | `{ askId, kind, payload }` | 见 §6，turn 挂起 |
| `ask.resolved` | `{ askId }` | 已应答（含其他端应答），UI 关对话框 |
| `turn.completed` | `{ turnId, stopReason: "completed"\|"aborted"\|"error", stats: TurnStats }` | |
| `compaction.started` / `compaction.completed` | `{ trigger, ok?, detail? }` | |
| `retry.scheduled` | `{ attempt, maxAttempts, delayMs, reason }` | |
| `error` | `{ scope: "turn"\|"session", code?, message }` | turn 级错误随后必有 `turn.completed(error)` |

`TurnStats`：`{ durationMs, inputTokens, outputTokens, totalTokens,
contextTokens?, contextWindow?, costUsd? }`（`?` 项 runtime 无数据可省略）。
**成本口径**：v1 中 Host 一律省略 `costUsd`，计费由平台按 token 用量 × 自己的价格表
计算（价格数据不属于容器侧职责）。字段保留供未来 minor 版本启用。

### 5.4 Item 模型

```jsonc
{
  "itemId": "…",
  "kind": "message" | "tool_call",
  "role": "user" | "assistant",        // tool_call 恒为 assistant
  "status": "in_progress" | "completed" | "failed",
  "parentItemId": null,                 // 预留：子 agent 产物挂父 tool_call
  "content": [ ContentPart, … ]
}
```

`ContentPart`（union，按 `type` 区分）：

```jsonc
{ "type": "text",        "text": "…" }
{ "type": "reasoning",   "text": "…" }
{ "type": "tool_call",   "callId": "…", "name": "bash", "arguments": { … } }
{ "type": "tool_result", "callId": "…", "output": "…", "isError": false }
```

约定：一次工具调用 = 一个 `kind:"tool_call"` 的 Item，started 时含 `tool_call` part，
completed 时**追加** `tool_result` part（`status` 反映成败）。用户消息由 Host 在
turn 开始时合成一个 `kind:"message", role:"user"` 的 `item.completed`（UI 无需自己回显）。

### 5.5 重连（能力门控：`reconnect`）

`POST /sessions/:id/reconnect`，可带 `Last-Event-ID` 头（值为 §5.3 的序号）。
响应为 SSE 流：先重放序号大于 Last-Event-ID 的缓冲事件，再接续实时事件。
Host 至少缓冲**当前未完成 turn 的全部事件**。会话空闲时 reconnect 返回
`204 No Content`（无流可接）。

## 6. Ask / Respond（人类介入）

`ask.requested` 的 `kind` 决定 `payload` 与应答形状（`tool_approval` 为 v1.0 定义，
`confirm`/`select`/`input` 为 v1.3 定义——对应 pi 等 runtime 的扩展 UI 请求）：

| kind | payload | respond body |
|---|---|---|
| `tool_approval` | `{ toolName, input }` | `{ askId, approved: boolean, always?: boolean, reason?: string }` |
| `confirm`（v1.3） | `{ title, message? }` | `{ askId, approved: boolean }` |
| `select`（v1.3） | `{ title, options: string[] }` | `{ askId, value: string \| null }`（null = 取消） |
| `input`（v1.3） | `{ title, placeholder?, prefill?, multiline? }` | `{ askId, value: string \| null }`（null = 取消） |

`POST /sessions/:id/respond` → `200 {}`；askId 不存在或已应答 → `409 ask_not_pending`。
ask 未决期间会话 `state = "waiting_ask"`；abort 会话会自动以拒绝/取消语义清空未决 ask。
runtime 侧带超时的 ask 超时后 Host 发 `ask.resolved`（UI 关对话框）。
UI 对未知 kind 的兜底：展示 payload JSON + 提供"拒绝/取消"操作。

### 6.1 双通道消费模型与 skill 的确定性调用（v1.4 约定）

本契约的操作面分两个通道，消费方必须区分（详见消费指南 §2）：

- **控制面**：本文档定义的全部 REST 端点——对系统的操作（配置/中断/回滚/查询等），
  带外执行、结构化应答、不进入对话历史、不消耗模型调用。
- **数据面**：`POST …/chat`——发给模型的内容。**runtime 私有指令走此通道透传**：
  消费方把用户输入原文发出即可，识别与执行发生在 runtime 内部。

数据面透传的确定性约定（能力门控：`skills`）：消息文本以 **`/skill:<name>`** 开头时
（`<name>` 为 `GET …/skills` 清单中的 name，空格后为参数），runtime **必须确定性地**
调用对应 skill（非模型自由裁量）。名字未命中清单时按普通消息处理。
自然语言触发（模型按 skill 描述自主加载）不受影响，两种方式并存。

> 消费方的输入框路由建议（v1.5 起）：`/xxx` 命中指令清单（`GET …/commands`，
> 已预过滤）→ 消费方有 UI 覆盖则打开对应 UI，否则按 params schema 解析参数走
> `POST …/command`；命中 skills 清单 → 改写为 `/skill:xxx` 原文发 chat；
> 都未命中 → 原文发 chat。

## 7. 文件布局（用户卷）

```
/home/agent/
├── workspaces/
│   └── <workspaceId>/     # 一个 workspace 一个目录（runtime 绑定见 §4.0）
├── uploads/  downloads/   # 平台 ↔ 容器文件交换（经 §7.1 Files API 操作）
└── .runtime/              # 各 runtime 私有状态，平台不得触碰
    ├── host/              # Host 索引：workspace/session 元数据与绑定关系
    └── agent-core/sessions/   # 例：agent-core 的 JSONL 会话树
```

Host 的索引（workspace ↔ runtimeType 绑定、sessionId → workspace/路径/元数据）持久化在
`.runtime/host/` 下，是绑定关系的**事实源**；容器重启后 `GET /workspaces`、`GET /sessions`
必须仍能列出全部数据。平台可缓存这些列表并叠加自己的展示元数据，但不另行维护绑定关系。

### 7.1 Files API（v1.1 新增，Host 级能力 `files`）

Host 是容器内唯一服务，平台的文件管理 UI 经由这组端点访问用户卷。
声明方式：`/info.host.features` 含 `"files"`。所有 `path` 均为**相对用户根的相对路径**
（`""` 表示根），Host 必须拒绝越界路径（`422 invalid_request`）。
`.runtime/` 的隐藏由**平台侧**负责（Host 不特殊处理，与 mock 行为一致）。

| 端点 | 请求 | 响应 |
|---|---|---|
| `GET /files?path=` | — | `200 { "path": string, "items": FileEntry[] }`（目录不存在返回空 items） |
| `GET /files/download?path=` | — | `200 application/octet-stream`；非文件 `404 file_not_found` |
| `POST /files/folder` | `{ "path": string }` | `201 FileEntry`（幂等，含中间目录） |
| `POST /files/upload` | `{ "path"?: string, "name": string, "contentBase64": string }` | `201 FileEntry`（覆盖同名文件） |
| `PUT /files/rename` | `{ "path": string, "name": string }` | `200 FileEntry`；源缺失 `404`，目标已存在 `409 file_exists` |
| `DELETE /files?path=` | — | `200 { "deleted": boolean }`（目标不存在为 `false`）；根路径 `422` |

```jsonc
// FileEntry
{ "name": string, "type": "file" | "directory", "size": number, "modifiedAt": number /* ms epoch */ }
```

`name` 不得含路径分隔符或为 `.`/`..`（`422 invalid_request`）。

## 8. 错误码

| HTTP | code | 场景 |
|---|---|---|
| 404 | `session_not_found` | |
| 404 | `workspace_not_found` | （v1.1 起明列；v1.0 实现即如此） |
| 404 | `file_not_found` | Files API：源路径不存在（v1.1） |
| 404 | `unknown_command` | 指令通道：指令名不存在（§4.7，v1.5） |
| 409 | `workspace_not_empty` | 删除仍有 session 的 workspace 且未 `force`（见 §4.0；v1.1 起明列） |
| 409 | `file_exists` | Files API：rename 目标已存在（v1.1） |
| 409 | `busy` | 无队列能力时对忙会话发 chat；忙时改配置/压缩/回滚 |
| 409 | `ask_not_pending` | respond 的 askId 不存在或已应答（§6；v1.1 起明列） |
| 409 | `not_supported` | 调用了能力矩阵未声明的端点 |
| 422 | `invalid_request` | body 校验失败 |
| 500 | `runtime_error` | runtime 实例崩溃等；Host 应附 message |
| 503 | `runtime_starting` | 实例尚未就绪，可重试 |

## 9. 版本策略

- `contractVersion` 语义化：**加**事件/字段/能力键/可选端点 = minor；**改语义或删** = major。
- 平台在 `/info` 读到不认识的 major 时应拒绝对接并提示升级。
- 本文档冻结后存放于 agent-core 仓库 `docs/`，平台仓库引用副本；改动走双方评审。

---

## 附录 A：agent-core 的能力声明（v1 实况）

```jsonc
{ "streamingDeltas": true, "reasoning": true, "tools": true,
  "toolApproval": true, "alwaysApprove": true, "followUpQueue": true,
  "steer": false, "compaction": true, "rollback": true, "sessionTree": true,
  "skills": true, "mcp": true, "modelSwitch": true, "providerSwitch": true,
  "reconnect": true, "attachments": false }
```

## 附录 B：agent-core 私有协议 → 契约事件映射（适配器实现依据）

| agent-core NDJSON | 契约 |
|---|---|
| `turn_start` / `turn_end` | `turn.started` / `turn.completed`（usage → stats） |
| `text_start/delta/end` | message Item 的 `item.started` / `item.delta` / `item.completed` |
| `reasoning_*` | 同上，delta.type = `reasoning`（并入同一 message Item 的 content） |
| `tool_call_start` / `tool_call_end` | tool_call Item 的 started / completed（追加 tool_result part） |
| 反向请求 `tool_approval` / `request_response` | `ask.requested(kind=tool_approval)` / `POST respond` |
| `compaction_start/end`、`retry_scheduled`、`error` | 同名事件直译 |
| `get_messages`（活动路径消息） | `GET /sessions/:id/items`（适配器翻译 ModelMessage → Item） |
| `list_sessions/get_entries/get_tree/rollback/compact/set_model/set_provider` | §4 对应 REST 端点 |
| `ready` + 命令清单 | Host 启动实例时消费，不出容器 |

## 附录 C：已决议事项（1.0 冻结时拍板）

1. items 分页：`after` + `limit`（默认 200/上限 1000）+ `hasMore`，正文 §4.1 为准；
2. costUsd：v1 由平台按 token 用量自算，Host 省略该字段（§5.3）；
3. uploads/downloads：**不纳入契约**，平台侧直接操作用户卷（§7 仅作目录约定）。
