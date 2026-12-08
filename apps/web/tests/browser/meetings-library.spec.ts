import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Meetings library, metadata editing, and batch multi-select plugins', () => {
	test('edits meeting metadata, renames completed title inline, and creates follow-up meeting', async ({
		page,
		isolatedServer,
	}) => {
		const tagRes = await fetch(`${isolatedServer.origin}/api/tags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '发布评审', color: 'teal' }),
		})
		expect(tagRes.ok).toBe(true)

		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '核心版本评审',
			mode: 'dual',
		})

		await waitForBoot(page)
		await expect(page.getByText('核心版本评审').first()).toBeVisible()
		await expect(page.getByText('audio/ mic.wav · remote.wav')).toBeVisible()

		// Inline create series from detail pane & assign tag
		await page.getByRole('button', { name: '新建系列' }).click()
		await page.getByLabel('新系列名称').fill('版本例会系列')
		await page.getByRole('button', { name: '确认创建系列' }).click()
		await expect(page.getByText('已关联到系列')).toBeVisible()

		// Toggle tag off then back on in detail pane (auto-tagged on completion)
		const tagToggle = page.locator('dd').getByRole('button', { name: '发布评审' })
		await expect(tagToggle).toHaveAttribute('aria-pressed', 'true')
		await tagToggle.click()
		await expect(tagToggle).toHaveAttribute('aria-pressed', 'false')
		await tagToggle.click()
		await expect(tagToggle).toHaveAttribute('aria-pressed', 'true')

		// Inline rename completed meeting title (and verify Escape cancels first)
		await page.getByRole('button', { name: '修改会议标题' }).click()
		await page.getByLabel('编辑会议标题').fill('临时放弃的名称')
		await page.getByLabel('编辑会议标题').press('Escape')
		await expect(page.getByRole('heading', { name: '核心版本评审' })).toBeVisible()

		await page.getByRole('button', { name: '修改会议标题' }).click()
		await page.getByLabel('编辑会议标题').fill('核心版本评审 v2')
		await page.getByRole('button', { name: '保存标题' }).click()
		await expect(page.getByText('会议标题已更新')).toBeVisible()

		// Persist across reload
		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await expect(page.getByText('核心版本评审 v2').first()).toBeVisible()
		await expect(page.getByText('版本例会系列').first()).toBeVisible()

		// Create follow-up mic-only meeting linked to parent
		await page.getByRole('button', { name: '新建关联会议' }).click()
		await page.getByLabel('标题', { exact: true }).fill('后续跟进会')
		await page.getByRole('radio', { name: '纯麦' }).click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.getByText('关联 核心版本评审 v2 · 纯麦录制')).toBeVisible()
		await expect(page.getByLabel('麦克风电平')).toBeVisible()
		await expect(page.getByLabel('系统音频电平')).toBeHidden()

		// End follow-up cleanly
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
		await expect(page.getByText('已放弃本次录制，未保存音频与纪要')).toBeVisible()
	})

	test('toggles batch multi-select mode and executes cross-meeting weekly digest & PPTX plugins', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '后端同步会 A' })
		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '前端同步会 B' })

		await waitForBoot(page)

		// Multi-select checkboxes hidden by default
		await expect(page.getByRole('checkbox', { name: /选择 后端同步会 A/ })).toBeHidden()

		// Enter multi-select mode
		await page.getByRole('button', { name: '批量选择' }).click()
		await expect(page.getByRole('checkbox', { name: /选择 后端同步会 A/ })).toBeVisible()

		// Select all visible meetings
		await page.getByRole('button', { name: '全选', exact: true }).click()
		await expect(page.getByText('已选 2 场')).toBeVisible()

		// Run cross-meeting weekly-report digest plugin
		await page.getByRole('button', { name: '汇总待办' }).click()
		await expect(page.getByText('跨 2 场会议运行插件')).toBeVisible()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await expect(page.getByText(/\.md/).first()).toBeVisible()
		await page.getByRole('button', { name: '完成' }).click()

		// Run cross-meeting PPTX deck plugin
		await page.getByRole('button', { name: '生成汇报 PPTX' }).click()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await expect(page.getByText(/\.pptx/).first()).toBeVisible()
		await page.getByRole('button', { name: '完成' }).click()

		// Exit multi-select mode hides checkboxes again
		await page.getByRole('button', { name: '退出多选' }).click()
		await expect(page.getByRole('checkbox', { name: /选择 后端同步会 A/ })).toBeHidden()
	})
})
