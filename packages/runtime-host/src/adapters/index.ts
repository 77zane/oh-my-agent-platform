/**
 * 适配器注册点：Host 启动时 import 本模块完成全部 runtime 注册。
 * 新增 runtime：实现 RuntimeDescriptor 后在这里 register 一行。
 */

import { registerRuntime } from "../runtimes.ts";
import { agentCoreRuntime } from "./agent-core.ts";
import { piAvailable, piRuntime } from "./pi.ts";

registerRuntime(agentCoreRuntime);
// pi 是可选 runtime：PI_ENTRY 指向其 rpc-entry 且存在时才注册（镜像可不带 pi）
if (piAvailable()) registerRuntime(piRuntime);
