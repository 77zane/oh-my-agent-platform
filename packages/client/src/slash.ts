/**
 * 输入框斜杠路由的通用解析件（消费指南 §3，契约 v1.5）。
 * 指令定义不在前端——清单经 GET /sessions/:id/commands 运行时拉取（Host 自描述）；
 * 本文件只有解析逻辑：斜杠拆分 + 按 CommandDescriptor.params 做位置参数解析。
 */

import type { CommandDescriptor, CommandParam } from './runtime-contract.js'

/** 解析 "/name args" → { name, args }；非斜杠输入返回 null */
export function parseSlashInput(input: string): { name: string; args: string } | null {
  if (!input.startsWith('/')) return null
  const spaceIndex = input.indexOf(' ')
  const name = (spaceIndex === -1 ? input.slice(1) : input.slice(1, spaceIndex)).trim()
  const args = spaceIndex === -1 ? '' : input.slice(spaceIndex + 1).trim()
  if (!name) return null
  return { name, args }
}

/** 一条指令的用法字符串（错误提示与补全展示共用） */
export function commandUsage(descriptor: CommandDescriptor): string {
  const parts = descriptor.params.map((p) => {
    const label = p.type === 'enum' && p.values ? p.values.join('|') : p.name
    return p.required ? `<${label}>` : `[${label}]`
  })
  return ['/' + descriptor.name, ...parts].join(' ')
}

export type ParsedCommandArgs = { ok: true; args: Record<string, unknown> } | { ok: false; error: string }

/**
 * 按 params 位置解析输入参数（契约 §4.7）：
 * - 可选 enum 参数：token 不在 values 内时跳过该参数（不消费 token）
 * - 最后一个 string 参数吸收剩余全部输入（含空格）
 * - boolean 接受 true/false/on/off/1/0
 */
export function parseCommandArgs(descriptor: CommandDescriptor, input: string): ParsedCommandArgs {
  const tokens = input.split(/\s+/).filter(Boolean)
  const args: Record<string, unknown> = {}
  let cursor = 0

  const fail = () => ({ ok: false as const, error: `用法：${commandUsage(descriptor)}` })

  for (let i = 0; i < descriptor.params.length; i++) {
    const param = descriptor.params[i] as CommandParam
    const isLast = i === descriptor.params.length - 1
    const token = tokens[cursor]

    if (token === undefined) {
      if (param.required) return fail()
      continue
    }

    if (param.type === 'enum') {
      if (param.values?.includes(token)) {
        args[param.name] = token
        cursor += 1
      } else if (param.required) {
        return fail()
      }
      // 可选 enum 未命中：跳过参数，token 留给下一个参数
      continue
    }

    if (param.type === 'boolean') {
      const truthy = ['true', 'on', '1'].includes(token.toLowerCase())
      const falsy = ['false', 'off', '0'].includes(token.toLowerCase())
      if (!truthy && !falsy) return fail()
      args[param.name] = truthy
      cursor += 1
      continue
    }

    // string：最后一个参数吸收剩余输入
    if (isLast) {
      args[param.name] = tokens.slice(cursor).join(' ')
      cursor = tokens.length
    } else {
      args[param.name] = token
      cursor += 1
    }
  }

  return { ok: true, args }
}
