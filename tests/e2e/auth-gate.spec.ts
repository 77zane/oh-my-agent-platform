import { expect, test } from '@playwright/test'

const mojibakePattern = /閿|锟|茂|驴|陆|鑼|┐|�/

test.describe('登录门禁', () => {
  test.beforeEach(async ({ request }) => {
    await expect
      .poll(async () => (await request.get('/api/health')).status(), {
        timeout: 15_000,
      })
      .toBe(200)
  })

  test('未登录时显示中文登录页', async ({ page }) => {
    await page.goto('/')

    await expect(page.getByRole('heading', { name: 'Agent Platform' })).toBeVisible()
    await expect(page.getByText('登录账号')).toBeVisible()
    await expect(page.getByLabel('邮箱')).toBeVisible()
    await expect(page.getByLabel('密码')).toBeVisible()
    await expect(page.getByRole('button', { name: '登录' })).toBeVisible()
    await expect(page.getByRole('button', { name: '去注册' })).toBeVisible()

    await expect(page.locator('body')).not.toContainText(mojibakePattern)
  })

  test('可以切换到注册表单', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: '去注册' }).click()

    await expect(page.getByText('创建账号')).toBeVisible()
    await expect(page.getByLabel('昵称')).toBeVisible()
    await expect(page.getByRole('button', { name: '注册并进入' })).toBeVisible()
    await expect(page.getByRole('button', { name: '去登录' })).toBeVisible()
    await expect(page.locator('body')).not.toContainText(mojibakePattern)
  })

  test('未登录访问 /api/me 会返回 401', async ({ request }) => {
    const response = await request.get('/api/me')
    const payload = await response.json()

    expect(response.status()).toBe(401)
    expect(payload).toEqual({
      error: {
        code: 'unauthorized',
        message: '请先登录。',
      },
    })
  })
})
