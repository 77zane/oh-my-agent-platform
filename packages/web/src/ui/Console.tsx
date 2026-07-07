/**
 * 直驱会话视图：中栏正规聊天 UI（不是终端）。
 *
 * 会话相关（prompt/历史/流式回复/工具调用）→ 正规聊天气泡渲染；
 * 其他原生指令（/bash /get_tree …）→ 原样回包，作为一条独立的"指令输出"卡片。
 * driver 把 pi 事件方言翻译成通用聊天条目（会话相关统一在前端 driver 完成）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { Boxes, ChevronDown, ChevronRight, Cpu, Loader2, MessageSquarePlus, Plus, Send, Settings, Square, Terminal, Trash2, Wrench } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  CONSOLE_RUNTIMES,
  createConsoleSession,
  createConsoleWorkspace,
  deleteConsoleSessionRecord,
  deleteConsoleWorkspace,
  dropProc,
  getDriver,
  listConsoleSessions,
  listConsoleWorkspaces,
  parseNativeInput,
  type ChatMessage,
  type ChatPart,
  type ConsoleSession,
  type ConsoleWorkspace,
  type DriverEvent,
  type ModelInfo,
} from '../drivers/index.js'

// ── 左栏：三层树 Runtime → Workspace → Session（浏览无副作用，选中 Session 才拉起） ──

export function ConsoleSection({
  selectedSessionId,
  onSelectSession,
  reloadKey,
}: {
  selectedSessionId: string | null
  onSelectSession: (session: ConsoleSession | null) => void
  reloadKey: number
}) {
  const [workspaces, setWorkspaces] = useState<ConsoleWorkspace[]>([])
  const [sessions, setSessions] = useState<ConsoleSession[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(CONSOLE_RUNTIMES.map((r) => `rt:${r.type}`)))
  const [busy, setBusy] = useState(false)

  async function refresh() {
    try {
      const [ws, ss] = await Promise.all([listConsoleWorkspaces(), listConsoleSessions()])
      setWorkspaces(ws)
      setSessions(ss)
      // 新建的 workspace 默认展开
      setExpanded((cur) => {
        const next = new Set(cur)
        for (const w of ws) next.add(`ws:${w.id}`)
        return next
      })
    } catch {
      setWorkspaces([])
      setSessions([])
    }
  }

  useEffect(() => {
    void refresh()
  }, [reloadKey])

  const toggle = (key: string) =>
    setExpanded((cur) => {
      const next = new Set(cur)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })

  async function addWorkspace(runtimeType: string) {
    setBusy(true)
    try {
      await createConsoleWorkspace(runtimeType)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function addSession(workspace: ConsoleWorkspace) {
    setBusy(true)
    try {
      const session = await createConsoleSession(workspace.id)
      await refresh()
      onSelectSession(session)
    } finally {
      setBusy(false)
    }
  }

  async function removeWorkspace(workspace: ConsoleWorkspace) {
    if (!window.confirm(`删除 Workspace「${workspace.name}」及其下所有会话？`)) return
    await deleteConsoleWorkspace(workspace.id)
    await refresh()
  }

  async function removeSession(session: ConsoleSession) {
    if (!window.confirm(`删除会话「${session.name}」？`)) return
    await dropProc(session)
    await deleteConsoleSessionRecord(session.id)
    if (selectedSessionId === session.id) onSelectSession(null)
    await refresh()
  }

  const wsByRuntime = (rt: string) => workspaces.filter((w) => w.runtimeType === rt)
  const sessionsOf = (wsId: string) => sessions.filter((s) => s.workspaceId === wsId)

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1">
      {CONSOLE_RUNTIMES.map((runtime) => {
        const rtKey = `rt:${runtime.type}`
        const rtOpen = expanded.has(rtKey)
        return (
          <div key={runtime.type}>
            <Row indent={0} open={rtOpen} onToggle={() => toggle(rtKey)} icon={<Cpu className="size-3.5" />} label={runtime.label}
              action={
                <button type="button" title="新建 Workspace" className="text-sidebar-muted hover:text-sidebar-foreground" onClick={() => void addWorkspace(runtime.type)} disabled={busy}>
                  <Plus className="size-3.5" aria-hidden={true} />
                </button>
              }
            />
            {rtOpen
              ? wsByRuntime(runtime.type).map((ws) => {
                  const wsKey = `ws:${ws.id}`
                  const wsOpen = expanded.has(wsKey)
                  return (
                    <div key={ws.id}>
                      <Row indent={1} open={wsOpen} onToggle={() => toggle(wsKey)} icon={<Boxes className="size-3.5" />} label={ws.name}
                        onRemove={() => void removeWorkspace(ws)}
                        action={
                          <button type="button" title="新建会话" className="text-sidebar-muted hover:text-sidebar-foreground" onClick={() => void addSession(ws)} disabled={busy}>
                            <MessageSquarePlus className="size-3.5" aria-hidden={true} />
                          </button>
                        }
                      />
                      {wsOpen
                        ? sessionsOf(ws.id).map((s) => (
                            <Row key={s.id} indent={2} icon={<Terminal className="size-3.5" />} label={s.name}
                              active={selectedSessionId === s.id}
                              onClick={() => onSelectSession(s)}
                              onRemove={() => void removeSession(s)}
                            />
                          ))
                        : null}
                      {wsOpen && !sessionsOf(ws.id).length ? <p className="py-1 pl-12 text-[11px] text-sidebar-muted">无会话</p> : null}
                    </div>
                  )
                })
              : null}
            {rtOpen && !wsByRuntime(runtime.type).length ? <p className="py-1 pl-9 text-[11px] text-sidebar-muted">无 Workspace，点 + 新建</p> : null}
          </div>
        )
      })}
    </div>
  )
}

/** 树行：缩进 + 可选折叠箭头 + 图标 + 名称 + 悬停操作/删除 */
function Row({
  indent,
  open,
  onToggle,
  onClick,
  icon,
  label,
  active,
  action,
  onRemove,
}: {
  indent: number
  open?: boolean
  onToggle?: () => void
  onClick?: () => void
  icon: React.ReactNode
  label: string
  active?: boolean
  action?: React.ReactNode
  onRemove?: () => void
}) {
  const hasToggle = onToggle !== undefined
  return (
    <div
      className={cn(
        'group flex items-center gap-1 rounded px-2 py-1 text-sm',
        active ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/50',
      )}
      style={{ paddingLeft: 8 + indent * 14 }}
    >
      {hasToggle ? (
        <button type="button" className="text-sidebar-muted" onClick={onToggle}>
          {open ? <ChevronDown className="size-3.5" aria-hidden={true} /> : <ChevronRight className="size-3.5" aria-hidden={true} />}
        </button>
      ) : (
        <span className="w-3.5" />
      )}
      <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={onClick ?? onToggle}>
        <span className="shrink-0 text-sidebar-muted">{icon}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
      {action ? <span className="opacity-60 hover:opacity-100">{action}</span> : null}
      {onRemove ? (
        <button type="button" className="invisible text-sidebar-muted hover:text-sidebar-foreground group-hover:visible" onClick={onRemove} title="删除">
          <Trash2 className="size-3.5" aria-hidden={true} />
        </button>
      ) : null}
    </div>
  )
}

// ── 中栏：聊天视图 ──

/** 指令输出：非会话指令的原样回包，作为独立卡片 */
interface CommandLog {
  id: number
  input: string
  output?: string
  error?: string
  pending?: boolean
}

/** 时间线条目：聊天消息或指令输出，按发生顺序交织 */
type Timeline = ({ t: 'msg' } & ChatMessage) | ({ t: 'cmd' } & CommandLog)

const HISTORY_MODE_NOTICE = '就绪。直接输入 = 与模型对话；/命令 key=value = 原生指令（原样回写）。'

export function ConsoleView({ session }: { session: ConsoleSession }) {
  // 按会话 runtimeType 选 driver；视图只经此接口调用，对 runtime 方言零知识
  const driver = useMemo(() => getDriver(session.runtimeType), [session.runtimeType])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [commands, setCommands] = useState<CommandLog[]>([])
  const [order, setOrder] = useState<Array<{ t: 'msg' | 'cmd'; id: string | number }>>([])
  const [input, setInput] = useState('')
  const [ready, setReady] = useState(false)
  const [sending, setSending] = useState(false)
  const [banner, setBanner] = useState<string | null>(null)
  const [needsCreds, setNeedsCreds] = useState(false)
  /** 运行态：由 turn_start(→true)/turn_end/error(→false) 事件驱动，不靠 sendPrompt await */
  const [running, setRunning] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const cmdId = useRef(0)
  const msgId = useRef(0)
  const lastSeq = useRef(0)
  const closeEvents = useRef<(() => void) | null>(null)
  const handleSynced = useRef(Boolean(session.handle))
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const timeline = useMemo<Timeline[]>(() => {
    const msgMap = new Map(messages.map((m) => [m.id, m]))
    const cmdMap = new Map(commands.map((c) => [c.id, c]))
    const out: Timeline[] = []
    for (const ref of order) {
      if (ref.t === 'msg') {
        const m = msgMap.get(ref.id as string)
        if (m) out.push({ t: 'msg', ...m })
      } else {
        const c = cmdMap.get(ref.id as number)
        if (c) out.push({ t: 'cmd', ...c })
      }
    }
    return out
  }, [messages, commands, order])

  const pushMsg = (message: ChatMessage) => {
    setMessages((current) => [...current, message])
    setOrder((current) => [...current, { t: 'msg', id: message.id }])
  }
  const pushCmd = (log: CommandLog) => {
    setCommands((current) => [...current, log])
    setOrder((current) => [...current, { t: 'cmd', id: log.id }])
  }
  const patchCmd = (id: number, patch: Partial<CommandLog>) =>
    setCommands((current) => current.map((c) => (c.id === id ? { ...c, ...patch } : c)))

  /** 流式：追加到最后一个 live assistant 气泡，没有则新建 */
  function appendDelta(kind: 'text' | 'reasoning', delta: string) {
    setMessages((current) => {
      const last = current[current.length - 1]
      if (last?.live && last.role === 'assistant') {
        const parts = [...last.parts]
        const tail = parts[parts.length - 1]
        if (tail && tail.kind === kind) parts[parts.length - 1] = { ...tail, text: (tail.text ?? '') + delta }
        else parts.push({ kind, text: delta })
        return [...current.slice(0, -1), { ...last, parts }]
      }
      const id = `live-${++msgId.current}`
      queueMicrotask(() => setOrder((o) => [...o, { t: 'msg', id }]))
      return [...current, { id, role: 'assistant', parts: [{ kind, text: delta }], live: true }]
    })
  }

  function finalizeLive() {
    setMessages((current) => current.map((m) => (m.live ? { ...m, live: false } : m)))
  }

  function upsertToolStart(callId: string, name: string, args: unknown) {
    setMessages((current) => {
      const last = current[current.length - 1]
      const part: ChatPart = { kind: 'tool', toolName: name, toolInput: args }
      if (last?.live && last.role === 'assistant') {
        return [...current.slice(0, -1), { ...last, parts: [...last.parts, part] }]
      }
      const id = `live-${++msgId.current}`
      queueMicrotask(() => setOrder((o) => [...o, { t: 'msg', id }]))
      return [...current, { id, role: 'assistant', parts: [part], live: true }]
    })
  }

  function completeToolResult(callId: string, name: string, output: string, isError: boolean) {
    setMessages((current) =>
      current.map((m) => {
        if (!m.parts.some((p) => p.kind === 'tool' && p.toolName === name && p.toolOutput === undefined)) return m
        const parts = m.parts.map((p) =>
          p.kind === 'tool' && p.toolName === name && p.toolOutput === undefined ? { ...p, toolOutput: output, toolError: isError } : p,
        )
        return { ...m, parts }
      }),
    )
  }

  /** 消费 driver 归一后的事件（视图对 runtime 方言零知识） */
  function onDriverEvent(seq: number, event: DriverEvent | null) {
    lastSeq.current = Math.max(lastSeq.current, seq)
    if (!event) return
    switch (event.kind) {
      case 'turn_start':
        setRunning(true)
        break
      case 'delta':
        appendDelta(event.channel, event.text)
        break
      case 'tool_start':
        upsertToolStart(event.callId, event.name, event.input)
        break
      case 'tool_end':
        completeToolResult(event.callId, event.name, event.output, event.isError)
        break
      case 'turn_end':
        finalizeLive()
        setRunning(false)
        break
      case 'error':
        finalizeLive()
        setRunning(false)
        setBanner(`模型调用失败：${event.message}`)
        break
      case 'retry':
        setBanner(`模型调用失败，正在自动重试（第 ${event.attempt}/${event.maxAttempts} 次）：${event.message}`)
        break
    }
  }

  async function stop() {
    try {
      await driver.abort(session)
      setRunning(false)
      setBanner('已停止当前生成。')
    } catch (error) {
      setBanner(error instanceof Error ? error.message : String(error))
    }
  }

  function subscribe() {
    closeEvents.current?.()
    closeEvents.current = driver.openEvents(session, lastSeq.current, onDriverEvent)
  }

  useEffect(() => {
    let cancelled = false
    setMessages([])
    setCommands([])
    setOrder([])
    setReady(false)
    setRunning(false)
    void (async () => {
      try {
        const creds = await driver.hasCreds(session)
        if (cancelled) return
        setNeedsCreds(!creds)
        await driver.ensureProc(session, { withCreds: creds })
        if (cancelled) return
        subscribe()
        const [, history] = await Promise.all([
          driver.syncHandle(session).then((h) => h && (handleSynced.current = true)),
          driver.loadHistory(session).catch(() => []),
        ])
        if (cancelled) return
        if (history.length) {
          setMessages(history)
          setOrder(history.map((m) => ({ t: 'msg', id: m.id })))
        }
        setReady(true)
        setBanner(creds ? null : '尚未配置模型凭据：先用 /provider <baseURL> <apiKey> <model> [anthropic] 注入。')
      } catch (error) {
        setBanner(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => {
      cancelled = true
      closeEvents.current?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })
  }, [timeline])

  const suggestions = useMemo(() => {
    if (!input.startsWith('/') || input.includes(' ')) return []
    const prefix = input.slice(1).toLowerCase()
    const providerCmd = [{ name: 'provider', hint: '<baseURL> <apiKey> <model> [anthropic] — 注入模型凭据' }]
    // 前缀过滤后全量返回（下拉容器自身可滚动），不截断，避免藏掉合法指令
    return [...providerCmd, ...driver.nativeCommands].filter((c) => c.name.toLowerCase().startsWith(prefix))
  }, [input, driver])

  async function send() {
    const value = input.trim()
    if (!value || sending || !ready) return

    const isProvider = value.startsWith('/provider ')
    const native = value.startsWith('/') && !isProvider ? parseNativeInput(value) : null
    const isPrompt = !value.startsWith('/') || (!!native && !('error' in native) && native.payload.type === 'prompt')
    // 未配凭据时的对话请求：直接拦截并给出明确指引（否则 pi 会静默失败）
    if (needsCreds && isPrompt) {
      setBanner('尚未配置模型凭据，无法对话。请先执行 /provider <baseURL> <apiKey> <model> [anthropic]。')
      return
    }

    setInput('')
    setSending(true)
    setBanner(null)
    try {
      // driver 命令：凭据注入
      if (isProvider) {
        const [, baseURL, apiKey, model, protocol] = value.split(/\s+/)
        if (!baseURL || !apiKey || !model) {
          setBanner('用法：/provider <baseURL> <apiKey> <model> [anthropic]')
          return
        }
        const id = ++cmdId.current
        pushCmd({ id, input: '/provider（注入凭据）', pending: true })
        const raw = await driver.setProvider(session, { baseURL, apiKey, model, ...(protocol === 'anthropic' ? { protocol: 'anthropic' as const } : {}) })
        // pi 注入会重启进程 → 事件序号归零；重新订阅
        lastSeq.current = 0
        subscribe()
        setNeedsCreds(false)
        patchCmd(id, { output: raw, pending: false })
        return
      }

      if (native && 'error' in native) {
        setBanner(native.error)
        return
      }
      // 会话对话（prompt）：渲染成聊天气泡；回复经事件流拼接
      if (isPrompt) {
        const text = native ? String(native.payload.message ?? value) : value
        const payload = native ? native.payload : { type: 'prompt', message: value }
        pushMsg({ id: `u-${++msgId.current}`, role: 'user', parts: [{ kind: 'text', text }] })
        try {
          await driver.sendPrompt(session, payload as Record<string, unknown>)
          if (!handleSynced.current) void driver.syncHandle(session).then((h) => h && (handleSynced.current = true))
        } catch (err) {
          setBanner(`发送失败：${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      // 其余原生指令：原样回写指令输出卡片
      const id = ++cmdId.current
      pushCmd({ id, input: value, pending: true })
      const result = await driver.runNative(session, (native as { payload: Record<string, unknown> }).payload)
      patchCmd(id, { output: result.raw, pending: false, ...(result.ok ? {} : { error: result.error }) })
    } catch (error) {
      setBanner(error instanceof Error ? error.message : String(error))
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b px-5">
        <div className="min-w-0">
          <p className="flex items-center gap-2 truncate text-sm font-medium">
            {session.name}
            <Badge variant="outline" className="text-[10px]">
              直驱 · {session.runtimeType}
            </Badge>
          </p>
          <p className="truncate text-xs text-muted-foreground">{session.handle ?? '新会话（首次对话后建立会话文件）'}</p>
        </div>
        <div className="flex items-center gap-2">
          {!ready ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden={true} /> : null}
          <Button variant="ghost" size="icon" title="模型设置（本工作区）" onClick={() => setSettingsOpen(true)}>
            <Settings className="size-4" aria-hidden={true} />
          </Button>
        </div>
      </header>

      {settingsOpen ? (
        <WorkspaceModelSettings
          session={session}
          onClose={() => setSettingsOpen(false)}
          onSaved={(msg) => {
            setSettingsOpen(false)
            setNeedsCreds(false)
            lastSeq.current = 0 // pi 重启进程后事件序号归零
            subscribe()
            setBanner(msg)
          }}
        />
      ) : null}

      {banner ? (
        <div className={cn('border-b px-5 py-2 text-xs', needsCreds ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400' : 'bg-destructive/10 text-destructive')}>
          {banner}
        </div>
      ) : null}

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {timeline.length ? (
          <div className="mx-auto grid max-w-3xl gap-4">
            {timeline.map((entry) =>
              entry.t === 'msg' ? <MessageBubble key={`m-${entry.id}`} message={entry} /> : <CommandCard key={`c-${entry.id}`} log={entry} />,
            )}
          </div>
        ) : (
          <div className="flex h-full min-h-64 items-center justify-center text-sm text-muted-foreground">
            {ready ? HISTORY_MODE_NOTICE : '正在连接会话…'}
          </div>
        )}
      </div>

      <footer className="shrink-0 border-t p-4">
        {suggestions.length ? (
          <div className="mx-auto mb-2 max-h-64 max-w-3xl overflow-y-auto rounded-md border bg-card p-1">
            {suggestions.map((command) => (
              <button
                key={command.name}
                type="button"
                className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent"
                onClick={() => setInput(`/${command.name} `)}
              >
                <span className="font-mono">/{command.name}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{command.hint}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="mx-auto max-w-3xl rounded-lg border bg-card p-2">
          <textarea
            className="min-h-16 w-full resize-none bg-transparent px-2 py-1.5 text-sm outline-none"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void send()
              }
            }}
            placeholder="输入消息与模型对话；/命令 key=value 执行原生指令"
          />
          <div className="flex items-center justify-end">
            {running ? (
              <Button size="sm" variant="destructive" onClick={() => void stop()}>
                <Square className="size-3.5" aria-hidden={true} />
                停止
              </Button>
            ) : (
              <Button size="sm" disabled={!ready || sending || !input.trim()} onClick={() => void send()}>
                {sending ? <Loader2 className="size-4 animate-spin" aria-hidden={true} /> : <Send className="size-4" aria-hidden={true} />}
                发送
              </Button>
            )}
          </div>
        </div>
      </footer>
    </section>
  )
}

// ── workspace 级模型设置面板 ──

function WorkspaceModelSettings({
  session,
  onClose,
  onSaved,
}: {
  session: ConsoleSession
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const driver = useMemo(() => getDriver(session.runtimeType), [session.runtimeType])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [protocol, setProtocol] = useState<'openai' | 'anthropic'>('openai')
  const [baseURL, setBaseURL] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [apiKeyMasked, setApiKeyMasked] = useState<string | null>(null)
  const [model, setModel] = useState('')
  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelsErr, setModelsErr] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const cfg = await driver.getConfig(session).catch(() => null)
      if (cancelled) return
      if (cfg) {
        setProtocol(cfg.protocol)
        setBaseURL(cfg.baseURL)
        setModel(cfg.model)
        setApiKeyMasked(cfg.apiKeyMasked)
      }
      setLoading(false)
      // 模型列表尽力而为，失败降级手输
      driver
        .listModels(session)
        .then((list) => !cancelled && setModels(list))
        .catch(() => !cancelled && setModelsErr(true))
    })()
    return () => {
      cancelled = true
    }
  }, [driver, session])

  async function save() {
    if (!baseURL.trim() || !model.trim()) {
      setError('baseURL 和 model 必填')
      return
    }
    if (!apiKey.trim() && !apiKeyMasked) {
      setError('首次配置需填 apiKey')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await driver.setProvider(session, {
        protocol,
        baseURL: baseURL.trim(),
        model: model.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), // 留空 = 保持已有
      })
      onSaved(`模型设置已保存（本工作区）：${model.trim()}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="border-b bg-card px-5 py-4">
      <div className="mx-auto max-w-3xl">
        <div className="mb-3 flex items-center justify-between">
          <p className="text-sm font-semibold">
            模型设置 <span className="text-xs font-normal text-muted-foreground">· 作用于整个工作区，其下所有会话继承</span>
          </p>
          <Button variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>

        {loading ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden={true} /> 读取当前配置…
          </div>
        ) : (
          <div className="grid gap-3 text-sm">
            <label className="grid gap-1">
              <span className="text-xs text-muted-foreground">协议</span>
              <select
                className="h-9 rounded-md border bg-background px-2"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as 'openai' | 'anthropic')}
              >
                <option value="openai">OpenAI Chat 兼容</option>
                <option value="anthropic">Anthropic 兼容</option>
              </select>
            </label>

            <label className="grid gap-1">
              <span className="text-xs text-muted-foreground">baseURL</span>
              <input
                className="h-9 rounded-md border bg-background px-3 font-mono text-xs"
                value={baseURL}
                onChange={(e) => setBaseURL(e.target.value)}
                placeholder="https://api.deepseek.com/anthropic"
              />
            </label>

            <label className="grid gap-1">
              <span className="text-xs text-muted-foreground">apiKey {apiKeyMasked ? `（当前 ${apiKeyMasked}，留空保持不变）` : ''}</span>
              <input
                className="h-9 rounded-md border bg-background px-3 font-mono text-xs"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={apiKeyMasked ? '留空保持不变' : 'sk-...'}
              />
            </label>

            <label className="grid gap-1">
              <span className="text-xs text-muted-foreground">
                模型 {modelsErr ? '（列表获取失败，可手输）' : models.length ? `（${models.length} 个可选，也可手输）` : ''}
              </span>
              <input
                className="h-9 rounded-md border bg-background px-3 font-mono text-xs"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="deepseek-v4-flash"
                list="ws-model-options"
              />
              <datalist id="ws-model-options">
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ?? m.id}
                  </option>
                ))}
              </datalist>
            </label>

            {error ? <p className="text-xs text-destructive">{error}</p> : null}

            <div className="flex items-center justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>
                取消
              </Button>
              <Button size="sm" onClick={() => void save()} disabled={saving}>
                {saving ? <Loader2 className="size-4 animate-spin" aria-hidden={true} /> : null}
                保存
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function MessageBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === 'user'
  return (
    <div className={cn('flex', isUser ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'max-w-[85%] space-y-2 rounded-2xl px-4 py-2.5 text-sm',
          isUser ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
        )}
      >
        {message.parts.map((part, index) => (
          <PartView key={index} part={part} />
        ))}
        {message.live ? <span className="ml-0.5 inline-block animate-pulse">▌</span> : null}
      </div>
    </div>
  )
}

function PartView({ part }: { part: ChatPart }) {
  if (part.kind === 'text') return <div className="whitespace-pre-wrap break-words">{part.text}</div>
  if (part.kind === 'reasoning')
    return <div className="whitespace-pre-wrap break-words border-l-2 border-current/30 pl-2 text-xs italic opacity-70">{part.text}</div>
  return (
    <div className="rounded-lg border bg-background/50 p-2 text-xs">
      <div className="flex items-center gap-1.5 font-medium">
        <Wrench className="size-3.5" aria-hidden={true} />
        {part.toolName}
      </div>
      {part.toolInput !== undefined ? (
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all text-muted-foreground">{JSON.stringify(part.toolInput)}</pre>
      ) : null}
      {part.toolOutput !== undefined ? (
        <pre className={cn('mt-1 overflow-x-auto whitespace-pre-wrap break-all', part.toolError ? 'text-destructive' : 'text-foreground/80')}>
          {part.toolOutput.length > 800 ? `${part.toolOutput.slice(0, 800)}…` : part.toolOutput}
        </pre>
      ) : (
        <div className="mt-1 flex items-center gap-1 text-muted-foreground">
          <Loader2 className="size-3 animate-spin" aria-hidden={true} /> 执行中…
        </div>
      )}
    </div>
  )
}

function CommandCard({ log }: { log: CommandLog }) {
  const [open, setOpen] = useState(true)
  return (
    <div className="rounded-lg border bg-card text-xs">
      <button type="button" className="flex w-full items-center gap-1.5 px-3 py-2 text-left font-mono font-medium" onClick={() => setOpen((v) => !v)}>
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} aria-hidden={true} />
        <Terminal className="size-3.5 shrink-0" aria-hidden={true} />
        <span className="min-w-0 flex-1 truncate">{log.input}</span>
        {log.pending ? <Loader2 className="size-3.5 animate-spin" aria-hidden={true} /> : null}
      </button>
      {open && log.output !== undefined ? (
        <pre className="overflow-x-auto whitespace-pre-wrap break-all border-t px-3 py-2 font-mono text-muted-foreground">
          {log.output.length > 4000 ? `${log.output.slice(0, 4000)}…` : log.output}
        </pre>
      ) : null}
      {open && log.error ? <div className="border-t px-3 py-2 text-destructive">{log.error}</div> : null}
    </div>
  )
}
