import { expect, test } from '@playwright/test'

test('completes full Basalt meeting lifecycle: create, live transcript & workspace, selection note, copilot, review PPTX plugin, and settings', async ({
	page,
}) => {
	await page.goto('/')
	await expect(page.getByText('Daemon 运行中')).toBeVisible()
	await expect(page.getByRole('button', { name: '新建会议' }).first()).toBeVisible()

	// 0a. Open dedicated Tags Management page via sidebar entry and create a candy-colored tag
	await page.getByRole('button', { name: '标签管理' }).click()
	await expect(page.getByRole('heading', { name: '新建标签' })).toBeVisible()
	await page.getByLabel('新标签名称').fill('架构评审')
	await page.getByRole('radio', { name: '晴空蓝' }).click()
	await page.getByRole('button', { name: '添加标签' }).click()
	await expect(page.getByText('已创建标签「架构评审」')).toBeVisible()
	await page.getByRole('button', { name: '会议库' }).click()

	// 0b. Start a meeting with default start-time title, then discard recording via end dialog
	await page.getByRole('button', { name: '新建会议' }).first().click()
	await page.getByRole('button', { name: '开始录制' }).click()
	await expect(page.getByText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} 会议/).first()).toBeVisible()
	await page.getByRole('button', { name: '结束', exact: true }).click()
	await page.getByRole('button', { name: '放弃录制' }).click()
	await expect(page.getByText('已放弃本次录制，未保存音频与纪要')).toBeVisible()
	await expect(page.getByRole('button', { name: '新建会议' }).first()).toBeVisible()

	// 1. Create a meeting, create a series inline on the spot, and start recording
	await page.getByRole('button', { name: '新建会议' }).first().click()
	await page.getByRole('button', { name: '新建系列' }).click()
	await page.getByLabel('新系列名称').fill('双周架构例会')
	await page.getByRole('button', { name: '确认创建系列' }).click()
	await expect(page.getByText('双周架构例会').first()).toBeVisible()
	await page.getByRole('button', { name: '开始录制' }).click()

	// 2. Verify live recording view, live turns, Roso auto-updated live title, and AI single-writer Workspace
	await expect(page.getByText('录制中').first()).toBeVisible()
	await expect(page.getByText('Live Workspace')).toBeVisible()
	await expect(page.getByText(/app\.sqlite/).first()).toBeVisible({ timeout: 12_000 })
	await expect(page.getByText('SQLite 双库与 MAI 双擎评审').first()).toBeVisible({
		timeout: 12_000,
	})
	await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 12_000 })

	// 3. Toggle opt-in translation (pressed state)
	const trToggle = page.getByRole('button', { name: '实时翻译' })
	await expect(trToggle).toHaveAttribute('aria-pressed', 'false')
	await trToggle.click()
	await expect(trToggle).toHaveAttribute('aria-pressed', 'true')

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
	await expect(page.getByText('Rosō 双库存储与双擎转录评审定稿').first()).toBeVisible()
	await page.getByRole('button', { name: '修改会议标题' }).click()
	await page.getByLabel('编辑会议标题').fill('E2E 手动定稿标题')
	await page.getByRole('button', { name: '保存标题' }).click()
	await expect(page.getByText('E2E 手动定稿标题').first()).toBeVisible()
	await page.getByRole('button', { name: '生成 PPTX' }).click()
	await page.getByRole('button', { name: '运行' }).click()
	await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
	await expect(page.getByText(/\.pptx/).first()).toBeVisible()
	await page.getByRole('button', { name: '完成' }).click()

	// 6b. Return to Meetings library, confirm AI auto-tagged the meeting and tag quick-filter works
	await page.getByRole('button', { name: '会议库' }).click()
	await expect(page.getByText('双周架构例会').first()).toBeVisible()
	await page.locator('.tag-filter-bar').getByRole('button', { name: '架构评审' }).click()
	await expect(page.getByText('E2E 手动定稿标题').first()).toBeVisible()

	// 7. Persist Settings in app.sqlite
	await page.getByRole('button', { name: '设置' }).click()
	await expect(page.getByLabel('翻译模型 Base URL', { exact: true })).toHaveValue(
		'http://127.0.0.1:3425/v1',
	)
	await expect(page.getByLabel('翻译模型', { exact: true })).toHaveValue('group/coding')
	await page.getByLabel('新热词').fill('ScreenCaptureKit2')
	await page.getByRole('button', { name: '添加热词' }).click()
	await expect(page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' })).toBeVisible()
	await page.getByRole('button', { name: '保存' }).click()
	await expect(page.getByText('设置已写入 app.sqlite')).toBeVisible()
})
