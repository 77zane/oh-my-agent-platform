import { expect, test } from '@playwright/test'
import Docker from 'dockerode'

const baseURL = process.env.AGENT_E2E_BASE_URL
const apiKey = process.env.AGENT_E2E_API_KEY
const model = process.env.AGENT_E2E_MODEL
const protocol = process.env.AGENT_E2E_PROVIDER_PROTOCOL ?? 'openai-compatible'

test.use({
  screenshot: 'off',
  trace: 'off',
  video: 'off',
})

test.describe('real Agent Core runtime (contract v1.6)', () => {
  test.skip(
    !baseURL || !apiKey || !model,
    'Set AGENT_E2E_BASE_URL, AGENT_E2E_API_KEY and AGENT_E2E_MODEL to run this test.',
  )

  let userId: string | undefined
  let workspaceId: string | undefined
  let sessionId: string | undefined

  test.afterEach(async ({ page }) => {
    const api = page.context().request
    if (sessionId) {
      await api.delete(`/api/runtime/sessions/${sessionId}`).catch(() => undefined)
    }
    if (workspaceId) {
      await api.delete(`/api/runtime/workspaces/${workspaceId}?force=true`).catch(() => undefined)
    }
    if (userId) {
      await cleanupRuntime(userId)
    }
  })

  test('runs a browser chat against the real runtime image', async ({ page }) => {
    test.setTimeout(300_000)

    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const marker = `E2E_OK_${runId.replace(/[^a-zA-Z0-9]/g, '_')}`
    const email = `agent-e2e-${runId}@example.test`
    const password = `AgentE2E-${runId}!`

    await page.goto('/')
    await page.locator('button').last().click()
    await page.locator('input').nth(0).fill('Agent E2E')
    await page.locator('input').nth(1).fill(email)
    await page.locator('input').nth(2).fill(password)
    await page.locator('form button[type="submit"]').click()
    await expect(page.locator('textarea')).toBeVisible({ timeout: 60_000 })

    const api = page.context().request
    const meResponse = await api.get('/api/me')
    expect(meResponse.ok()).toBeTruthy()
    userId = ((await meResponse.json()) as { userId: string }).userId

    // ── 发现（经通配 proxy）：v1.5 + 双 runtime ──
    const infoResponse = await api.get('/api/runtime/info', { timeout: 120_000 })
    expect(infoResponse.ok()).toBeTruthy()
    const info = (await infoResponse.json()) as {
      contractVersion: string
      host: { features?: string[] }
      runtimes: Array<{ type: string; capabilities: Record<string, boolean> }>
    }
    expect(info.contractVersion).toBe('1.6')
    expect(info.host.features).toContain('files')
    expect(info.runtimes.some((runtime) => runtime.type === 'agent-core')).toBeTruthy()
    expect(info.runtimes.some((runtime) => runtime.type === 'pi')).toBeTruthy()
    const agentCore = info.runtimes.find((runtime) => runtime.type === 'agent-core')!
    expect(agentCore.capabilities.autoCompaction).toBe(true)
    expect(agentCore.capabilities.fork).toBe(false)

    const workspaceResponse = await api.post('/api/runtime/workspaces', {
      data: {
        name: `e2e-${runId}`,
        runtimeType: 'agent-core',
      },
    })
    expect(workspaceResponse.ok()).toBeTruthy()
    workspaceId = ((await workspaceResponse.json()) as { workspaceId: string }).workspaceId

    const sessionResponse = await api.post('/api/runtime/sessions', {
      data: { workspaceId },
    })
    expect(sessionResponse.ok()).toBeTruthy()
    sessionId = ((await sessionResponse.json()) as { sessionId: string }).sessionId

    // ── v1.4 config 读写：脱敏 + 开关 ──
    const configResponse = await api.put(`/api/runtime/sessions/${sessionId}/config`, {
      data: {
        model,
        provider: {
          protocol,
          baseURL,
          apiKey,
        },
      },
    })
    expect(configResponse.ok()).toBeTruthy()
    const configText = await configResponse.text()
    expect(configText).not.toContain(apiKey!)

    // ── v1.5 指令通道：自描述清单（预过滤）+ 通用调用 ──
    const commandsResponse = await api.get(`/api/runtime/sessions/${sessionId}/commands`)
    expect(commandsResponse.ok()).toBeTruthy()
    const commandList = ((await commandsResponse.json()) as {
      commands: Array<{ name: string; params: Array<{ name: string }> }>
    }).commands
    const commandNames = commandList.map((command) => command.name)
    expect(commandNames).toContain('rollback')
    expect(commandNames).toContain('provider')
    expect(commandNames).not.toContain('fork') // agent-core 能力预过滤

    const commandRun = await api.post(`/api/runtime/sessions/${sessionId}/command`, {
      data: { name: 'rename', args: { name: `e2e-cmd-${runId}` } },
    })
    expect(commandRun.ok()).toBeTruthy()
    const commandResult = (await commandRun.json()) as { result: { title?: string } }
    expect(commandResult.result.title).toBe(`e2e-cmd-${runId}`)

    const unknownCommand = await api.post(`/api/runtime/sessions/${sessionId}/command`, {
      data: { name: 'no-such-command' },
    })
    expect(unknownCommand.status()).toBe(404)

    const getConfigResponse = await api.get(`/api/runtime/sessions/${sessionId}/config`)
    expect(getConfigResponse.ok()).toBeTruthy()
    const configView = (await getConfigResponse.json()) as {
      model: string
      provider: { apiKey: string | null } | null
      autoCompaction?: boolean
      autoRetry?: boolean
    }
    expect(configView.model).toBe(model)
    expect(configView.provider?.apiKey ?? '').toContain('***')
    expect(configView.autoCompaction).toBe(true)
    expect(configView.autoRetry).toBe(true)
    expect(JSON.stringify(configView)).not.toContain(apiKey!)

    // ── v1.2：models / skills ──
    const modelsResponse = await api.get(`/api/runtime/sessions/${sessionId}/models`)
    expect(modelsResponse.ok()).toBeTruthy()
    const models = (await modelsResponse.json()) as { models: Array<{ id: string }> }
    expect(models.models.length).toBeGreaterThan(0)

    const skillsResponse = await api.get(`/api/runtime/sessions/${sessionId}/skills`)
    expect(skillsResponse.ok()).toBeTruthy()
    expect(Array.isArray(((await skillsResponse.json()) as { skills: unknown[] }).skills)).toBeTruthy()

    // ── v1.3：改名 / fork 门控 ──
    const renameResponse = await api.patch(`/api/runtime/sessions/${sessionId}`, {
      data: { title: `e2e 改名 ${runId}` },
    })
    expect(renameResponse.ok()).toBeTruthy()
    expect(((await renameResponse.json()) as { title: string | null }).title).toBe(`e2e 改名 ${runId}`)

    const forkResponse = await api.post(`/api/runtime/sessions/${sessionId}/fork`, { data: {} })
    expect(forkResponse.status()).toBe(409) // agent-core 声明 fork:false → not_supported

    // ── v1.4：abort scope=retry ──
    const abortRetryResponse = await api.post(`/api/runtime/sessions/${sessionId}/abort`, {
      data: { scope: 'retry' },
    })
    expect(abortRetryResponse.ok()).toBeTruthy()

    // ── 浏览器真实对话 ──
    await page.reload()
    await expect(page.locator('textarea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('body')).toContainText(`e2e-${runId}`)

    await page.locator('textarea').fill(`Reply with exactly ${marker}. Do not call tools. Do not add anything else.`)
    await page.locator('footer button').click()

    await expect
      .poll(
        async () => {
          if (!sessionId) return false
          const itemsResponse = await api.get(`/api/runtime/sessions/${sessionId}/items`)
          if (!itemsResponse.ok()) return false
          const payload = (await itemsResponse.json()) as {
            items: Array<{
              role?: string
              status: string
              content: Array<{ type: string; text?: string }>
            }>
          }
          return payload.items.some(
            (item) =>
              item.role === 'assistant' &&
              item.status === 'completed' &&
              item.content.some((part) => part.type === 'text' && part.text?.includes(marker)),
          )
        },
        {
          intervals: [1_000, 2_000, 5_000],
          timeout: 180_000,
        },
      )
      .toBe(true)

    await expect(page.getByText(marker, { exact: true })).toBeVisible({ timeout: 30_000 })

    // ── stats：真实 token 用量 ──
    const statsResponse = await api.get(`/api/runtime/sessions/${sessionId}/stats`)
    expect(statsResponse.ok()).toBeTruthy()
    const stats = (await statsResponse.json()) as { turnCount: number; usage: { totalTokens: number } }
    expect(stats.turnCount).toBeGreaterThan(0)
    expect(stats.usage.totalTokens).toBeGreaterThan(0)
  })
})

async function cleanupRuntime(userId: string): Promise<void> {
  const docker = new Docker()
  const safeUserId = safeDockerName(userId)
  const container = docker.getContainer(`agent-core-${safeUserId}`)

  try {
    const info = await container.inspect()
    if (info.State?.Running) {
      await container.stop({ t: 5 })
    }
    await container.remove()
  } catch {
    // The test may fail before a runtime is created.
  }

  await docker.getVolume(`agent-core-${safeUserId}-data`).remove().catch(() => undefined)
}

function safeDockerName(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'user'
}
