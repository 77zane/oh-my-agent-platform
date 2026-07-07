# 平台消费指南（Runtime Contract v1.6）

> 读者：Agent Platform 的开发者/开发 Agent。
> 性质：**非规范件**——规范是 `runtime-contract-v1.md`（冻结 v1.6）。本文是推荐的
> 消费架构：照做可以把"契约升级 → 平台跟着改代码"的成本压到接近零；不照做只要
> 满足契约对消费方的三条硬性要求（前向兼容 / 能力门控 / 应答形状）也完全合法。

## 1. 总体架构：平台侧不应含协议知识

```
UI（呈现层）
 │  调用
contract-client（唯一协议知识来源：类型 + 薄 SDK + 命令清单）
 │  HTTP
平台后端（鉴权网关：一条通配转发路由，无协议知识）
 │  HTTP+SSE ══ 容器边界 ══
Runtime Host（契约实现者）
```

核心原则：**全系统只有一次协议翻译（Host 内部：stdio → 契约）**。平台后端不做协议
适配，只做它的本职——鉴权与转发。

### 1.1 后端：把逐端点 proxy 收敛成一条通配路由

现状（每个契约端点一条转发路由）是不必要的：契约每升 minor 就欠一批路由。收敛为：

```ts
// 唯一的 runtime 相关路由，之后永不再改
app.all("/api/runtime/*", async (c) => {
  const userId = await requireCurrentUserId(c, auth);      // 平台的本职：鉴权
  const path = c.req.path.replace(/^\/api\/runtime/, "");  // 剥前缀
  return proxyToRuntime(userId, path, c.req.raw);          // 原样转发（含 SSE 流）
});
```

注意事项：
- SSE 转发要透传 body 流并删除 `content-length`/`content-encoding` 响应头（现有
  `proxyRuntimeHostResponse` 的做法即可）；
- `Last-Event-ID` 请求头透传（reconnect 依赖）；
- 文件下载（`GET /files/download`）同样是流式透传；
- 平台自己的 API（注册登录、user-runtime 生命周期）保持独立命名空间，与本路由无关。

### 1.2 前端：所有消费统一走 contract-client

contract-client 是 runtime-host 工程发布的包（规划中，结构如下）；发布前平台可先
按同样思路自建，后续替换成官方包：

```
contract-client/
├── types.ts      # 契约类型：事件/Item/能力矩阵/各端点请求响应形状
└── client.ts     # 薄 SDK：每个契约端点一个带类型的方法（fetch 可注入）
```

> v1.4 时代这里还有 `manifest.ts`（前端手抄的控制面命令清单）。v1.5 起**删除**：
> 指令清单由 Host 自描述（`GET …/commands`，契约 §4.7），消费方运行时拉取。

UI 控件和输入框斜杠命令**调用同一个 client 方法**——它们只是同一 REST 调用的不同皮肤
（契约 §2"消费形态不设限"）。

## 2. 双通道消费模型（契约 §6.1）

| | 控制面 | 数据面 |
|---|---|---|
| 载体 | 契约 REST 端点 | `POST …/chat` 的消息文本 |
| 内容 | 对系统的操作：配置/中断/回滚/fork/压缩/查询 | 说给模型的话：普通消息、skill、模板 |
| 识别者 | Host + runtime 适配器（类型化） | runtime 内部（文本解析或模型自主） |
| 应答 | 结构化 JSON | SSE 事件流（模型产出） |
| 进入对话历史 | 否 | 是 |
| 消耗模型调用 | 否 | 是 |
| 凭据可否经过 | 可（config 端点，脱敏回显） | **绝对禁止**（会进历史并发给模型供应商） |

**判断口诀：跟模型说的话走 chat，对系统做的事走端点。**

## 3. 输入框斜杠命令：路由规则与数据源（v1.5 形态）

补全候选来自两张**运行时拉取**的表：指令清单（`GET …/commands`，控制面，Host 已按
能力预过滤）+ skills 清单（`GET …/skills`，数据面）。路由三级：

```
/xxx 命中指令清单
   ├─ UI 覆盖表有此名 → 打开对应 UI（例：tree/rollback → 树面板，fork → 分叉流程）
   └─ 无覆盖 → 按 CommandDescriptor.params 位置解析参数
        → POST …/command { name, args } → 成功后盲刷可见资源（会话/树/列表/配置）
/xxx 命中 skills 清单
   → 改写为 "/skill:xxx <参数>" 原文发 chat（runtime 确定性执行，契约 §6.1）
都未命中
   → 原文发 chat（当普通消息）
```

消费方约定（详见 `design-command-channel.md`）：

- **零逐指令代码**：通用消费器写一次；契约新增指令后前端零改动自动出现（毛坯形态）。
- **UI 覆盖表是消费方唯一自维护的表**，且只记录"自己做的决定"（哪些指令已用专门 UI
  消费）。忘了登记的后果是多显示一条毛坯指令（冗余、可见），而非用户看不见（缺失）。
- **禁止维护第二份支持性数据**："runtime 支持什么"以预过滤清单与能力矩阵为唯一事实源；
  适配器谎报能力属违约，修适配器（smoke 测试兜底），不在前端打补丁。
- 调用成功后**盲刷**当前可见资源，不做逐指令影响面知识。

## 4. 变更成本表（按变化类型）

| 变化 | runtime-host 侧 | contract-client | 平台代码 |
|---|---|---|---|
| 新增一个 runtime（能力落在现有键内） | 加适配器 | 不变 | **零改动**（/info 数据驱动，UI 树自动多分组） |
| runtime 新增 prompt 级指令（skill/模板） | 不变 | 不变 | **零改动**（skills 清单是数据，补全自动出现） |
| 契约新增控制面指令（v1.5 起） | 注册表加一条 + 文档 | 不变 | **零改动**（指令清单是数据，斜杠补全自动出现毛坯形态） |
| 契约新增端点/能力键（minor） | 实现 + 文档 | 发 minor 版本 | **升级依赖版本即可**（通配 proxy 不改）。不升级也不坏，只是新能力不可见 |
| 契约破坏性变更（major） | 双方评审 | major | 按迁移说明改 |

## 5. 能力矩阵驱动渲染：当前两个 runtime 的差异

| 能力键 | agent-core | pi | UI 含义 |
|---|---|---|---|
| `toolApproval`/`alwaysApprove` | ✓ | ✗ | 审批对话框只对 agent-core 出现 |
| `steer` | ✗ | ✓ | 运行中"转向"发送按钮只对 pi 出现 |
| `rollback` + `sessionTree` | ✓ | ✗（tree ✓） | 树内回滚操作只对 agent-core |
| `fork` | ✗ | ✓ | 分叉按钮只对 pi |
| `thinkingLevel` | ✗ | ✓ | 推理强度选择只对 pi |
| `autoCompaction`/`autoRetry` | ✓ | ✓ | 会话设置里的两个开关 |
| `bash`/`exportHtml`/`steeringMode`/`followUpMode`（v1.6） | ✗ | ✓ | 指令通道毛坯形态自动出现，无专门 UI |
| 其余（streaming/compaction/skills/model…） | ✓ | ✓ | 通用 |

**不要写死 runtime 名字判断**（`if (type === "pi")`）——一律按能力键判断，将来第三个
runtime 进来才是零改动。

## 6. 必做清单（当前欠账，按优先级）

1. proxy 收敛为通配路由（§1.1）——做完永久还清"欠路由"类债务；
2. 模型配置入口：`GET …/models` 填选择器 + `PUT …/config` 提交 + `GET …/config`
   回显（v1.4 新增读取侧；apiKey 已脱敏可直接展示）；
3. 输入框斜杠命令层（§3）：manifest 部分先手写常量表，官方包发布后替换；
4. 会话头部展示 stats（`GET …/stats`，token 用量）；改名（`PATCH /sessions/:id`）；
   删除会话/工作区入口（SDK 已有方法）；
5. `retry.scheduled` 事件的"取消重试"按钮（`POST abort` body `{scope:"retry"}`，v1.4）；
6. ask 的 `confirm`/`select`/`input` 三种对话框（v1.3；pi 装扩展后会用到，未知 kind
   兜底展示 payload JSON + 拒绝按钮）。

## 7. 反模式（不要做）

- ❌ 给契约开"任意指令透传隧道"（raw-command 直发 runtime 方言）——方言会漏到前端，
  契约失去意义。注意 v1.5 指令通道（§4.7）**不是**这个：清单中每条指令都是契约
  定义的操作，经适配器类型化翻译，runtime 独有能力入清单必须走契约升版；
- ❌ 前端维护"某 runtime 其实不支持 X"的补丁表——支持性事实源只有能力矩阵与
  预过滤清单，适配器谎报属违约，修适配器；
- ❌ 凭据走 chat 文本；
- ❌ 平台后端逐端点写转发路由；
- ❌ UI 按 runtime 名字硬编码分支（用能力键）；
- ❌ 依赖 mock server.py 的行为细节（以契约为准，mock 偏离清单见 integration-notes）。
