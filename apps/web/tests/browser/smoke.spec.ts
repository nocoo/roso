import { expect, test } from '@playwright/test'

test('completes full Glissé meeting lifecycle: create, live transcript & workspace, selection note, copilot, review PPTX plugin, and settings', async ({
	page,
}) => {
	await page.goto('/')
	await expect(page.getByText('Daemon 运行中')).toBeVisible()
	await expect(page.getByRole('button', { name: '新建会议' })).toBeVisible()

	// 1. Create and start a dual-track meeting
	await page.getByRole('button', { name: '新建会议' }).click()
	await page.getByLabel('标题').fill('E2E Glissé 双轨架构评审')
	await page.getByRole('button', { name: '开始录制' }).click()

	// 2. Verify live recording view, live turns, and AI single-writer Workspace evolution
	await expect(page.getByText('录制中').first()).toBeVisible()
	await expect(page.getByText('Live Workspace')).toBeVisible()
	await expect(page.getByText(/app\.sqlite/).first()).toBeVisible({ timeout: 12_000 })
	await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 12_000 })

	// 3. Toggle opt-in translation
	const trSwitch = page.getByRole('switch')
	await expect(trSwitch).toHaveAttribute('aria-checked', 'false')
	await trSwitch.click()
	await expect(trSwitch).toHaveAttribute('aria-checked', 'true')

	// 4. Submit a selection/block Note and verify AI applies it
	await page.getByRole('button', { name: '写第一条批注' }).click()
	await page.getByRole('textbox', { name: '批注' }).fill('是 RosoVault 不是 roso.sqlite')
	await page.getByRole('button', { name: '提交批注' }).click()
	await expect(page.getByText('已应用')).toBeVisible({ timeout: 10_000 })

	// 4b. Annotate an entity in the Live Workspace names area and verify rename + speaker propagation
	await expect(page.getByRole('heading', { name: '人物与名称' })).toBeVisible()
	await page.locator('.entity-chip', { hasText: '远端-1' }).click()
	await page.getByRole('textbox', { name: '批注' }).fill('改名为刘伟，关联为远端-1，负责 OMTS')
	await page.getByRole('button', { name: '提交批注' }).click()
	await expect(page.locator('.entity-chip', { hasText: '刘伟' })).toBeVisible({ timeout: 10_000 })
	await expect(page.getByText('远端-1 (刘伟)').first()).toBeVisible({ timeout: 10_000 })

	// 5. Ask read-only Copilot
	await page.getByRole('radio', { name: 'Copilot' }).click()
	await page.getByLabel('提问').fill('配置保存在哪里？')
	await page.getByRole('button', { name: '发送' }).click()
	await expect(page.getByText('加入时间线')).toBeVisible({ timeout: 10_000 })

	// 6. End meeting -> transition to Post-Meeting Review -> run Python PPTX plugin
	await page.getByRole('button', { name: '结束', exact: true }).click()
	await page.getByRole('button', { name: '结束并成稿' }).click()

	await expect(page.getByText(/notes\.md · 终版/)).toBeVisible({ timeout: 10_000 })
	await page.getByRole('button', { name: '生成 PPTX' }).click()
	await page.getByRole('button', { name: '运行' }).click()
	await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
	await expect(page.getByText(/\.pptx/).first()).toBeVisible()
	await page.getByRole('button', { name: '完成' }).click()

	// 7. Persist Settings in app.sqlite
	await page.getByRole('button', { name: '设置' }).click()
	await page.getByLabel('新热词').fill('ScreenCaptureKit2')
	await page.getByRole('button', { name: '添加热词' }).click()
	await expect(page.getByRole('button', { name: 'ScreenCaptureKit2' })).toBeVisible()
	await page.getByRole('button', { name: '保存' }).click()
	await expect(page.getByText('设置已写入 app.sqlite')).toBeVisible()
})
