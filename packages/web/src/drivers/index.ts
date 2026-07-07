/**
 * driver 注册表：runtimeType → RuntimeDriver。
 * 接入新 runtime = 新增一个 driver 文件并在此登记，视图零改动。
 */

import { agentCoreDriver } from './agent-core.js'
import { piDriver } from './pi.js'
import type { RuntimeDriver } from './shared.js'

const DRIVERS: Record<string, RuntimeDriver> = {
  pi: piDriver,
  'agent-core': agentCoreDriver,
}

/** 直驱支持的 runtime（左栏树 runtime 层数据源） */
export const CONSOLE_RUNTIMES: Array<{ type: string; label: string }> = [
  { type: 'agent-core', label: 'agent-core' },
  { type: 'pi', label: 'pi' },
]

export function getDriver(runtimeType: string): RuntimeDriver {
  const driver = DRIVERS[runtimeType]
  if (!driver) throw new Error(`no driver for runtime: ${runtimeType}`)
  return driver
}

export * from './shared.js'
