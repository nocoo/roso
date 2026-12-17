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

		// Create follow-up mic-only meeting linked to parent, then toggle live capture mode in bottom-left dock
		await page.getByRole('button', { name: '新建关联会议' }).click()
		await page.getByLabel('标题', { exact: true }).fill('后续跟进会')
		await page.getByRole('radio', { name: 'Mic' }).click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.getByText('关联 核心版本评审 v2 · Mic 麦克风')).toBeVisible()
		const captureDock = page.getByTestId('audio-capture-dock')
		await expect(captureDock).toBeVisible()
		await expect(captureDock.getByTestId('capture-mode-mic')).toHaveAttribute(
			'aria-pressed',
			'true',
		)
		await expect(captureDock.getByLabel('麦克风电平')).toBeVisible()

		// Toggle live to Speaker and Mix right from the bottom-left dock
		await captureDock.getByTestId('capture-mode-remote').click()
		await expect(captureDock.getByTestId('capture-mode-remote')).toHaveAttribute(
			'aria-pressed',
			'true',
		)
		await expect(page.getByText('关联 核心版本评审 v2 · Speaker 扬声器')).toBeVisible()
		await captureDock.getByTestId('capture-mode-dual').click()
		await expect(captureDock.getByTestId('capture-mode-dual')).toHaveAttribute(
			'aria-pressed',
			'true',
		)
		await expect(page.getByText('关联 核心版本评审 v2 · Mix 双轨')).toBeVisible()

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

		// Run cross-meeting weekly-report digest plugin via Deliverables menu
		await page.getByTestId('batch-deliverables-menu').click()
		await page.getByRole('menuitem', { name: '汇总待办周报' }).click()
		await expect(page.getByText('跨 2 场会议运行插件')).toBeVisible()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await expect(page.getByText(/\.md/).first()).toBeVisible()
		await page.getByRole('button', { name: '完成' }).click()

		// Run cross-meeting PPTX deck plugin via Deliverables menu
		await page.getByTestId('batch-deliverables-menu').click()
		await page.getByRole('menuitem', { name: '合并汇报 PPTX' }).click()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await expect(page.getByText(/\.pptx/).first()).toBeVisible()
		await page.getByRole('button', { name: '完成' }).click()

		// Exit multi-select mode hides checkboxes again
		await page.getByRole('button', { name: '退出多选' }).click()
		await expect(page.getByRole('checkbox', { name: /选择 后端同步会 A/ })).toBeHidden()
	})

	test('keeps horizontal button heights uniform and deletes single & batch meetings with confirmation', async ({
		page,
		isolatedServer,
	}) => {
		const tagRes = await fetch(`${isolatedServer.origin}/api/tags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '架构决策', color: 'blue' }),
		})
		expect(tagRes.ok).toBe(true)

		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '待单删会议 Alpha' })
		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '待批删会议 Beta' })
		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '待批删会议 Gamma' })

		await waitForBoot(page)

		// Verify horizontal button heights on MeetingsView (PageHeader, FilterBar, detail Footer)
		const headerHeights = await Promise.all([
			page.getByRole('button', { name: '批量选择' }).boundingBox(),
			page.getByRole('button', { name: '新建会议' }).first().boundingBox(),
		])
		expect(
			Math.abs((headerHeights[0]?.height ?? 0) - (headerHeights[1]?.height ?? 0)),
		).toBeLessThanOrEqual(0.5)

		const filterButtons = await page
			.locator('.tag-filter-bar button')
			.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
		expect(filterButtons.length).toBeGreaterThanOrEqual(2)
		expect(Math.max(...filterButtons) - Math.min(...filterButtons)).toBeLessThanOrEqual(0.5)

		const footerHeights = await Promise.all([
			page.getByRole('button', { name: '删除', exact: true }).boundingBox(),
			page.getByRole('button', { name: '继续录制' }).boundingBox(),
			page.getByRole('button', { name: '新建关联会议' }).boundingBox(),
			page.getByRole('button', { name: '打开复盘' }).boundingBox(),
		])
		const footerHValues = footerHeights.map((b) => b?.height ?? 0)
		const footerYValues = footerHeights.map((b) => b?.y ?? 0)
		expect(Math.max(...footerHValues) - Math.min(...footerHValues)).toBeLessThanOrEqual(0.5)
		expect(Math.max(...footerYValues) - Math.min(...footerYValues)).toBeLessThanOrEqual(0.5)

		// Check Tags & Series horizontal button row heights (including Toolbar move arrows)
		await page.getByRole('button', { name: '标签与系列' }).click()
		const tagRowHeights = await page
			.locator('ul li button')
			.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))
		expect(tagRowHeights.length).toBeGreaterThanOrEqual(4)
		expect(Math.max(...tagRowHeights) - Math.min(...tagRowHeights)).toBeLessThanOrEqual(0.5)

		// Return to Meetings library, verify compact row height + sync status badge, and test single meeting delete
		await page.getByRole('button', { name: '会议记录' }).click()
		await expect(page.getByTestId('meeting-sync-badge').first()).toContainText('未同步')
		const rowHeights = await page
			.locator('.roso-meeting-row')
			.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
		expect(rowHeights.length).toBeGreaterThanOrEqual(3)
		for (const h of rowHeights) {
			expect(h).toBeLessThanOrEqual(68)
		}

		await page.getByRole('button', { name: '云端同步', exact: true }).click()
		await expect(page.getByTestId('cloud-sync-view')).toBeVisible()
		await expect(page.getByTestId('sync-kpi-strip')).toBeVisible()
		await expect(page.getByTestId('sync-local-meeting-row')).toHaveCount(3)
		await expect(page.getByTestId('sync-page-login-btn')).toBeVisible()

		await page.getByRole('button', { name: '会议记录' }).click()
		await page.getByRole('button', { name: /待单删会议 Alpha/ }).click()
		await page.getByRole('button', { name: '删除', exact: true }).click()
		await expect(page.getByText('删除「待单删会议 Alpha」？')).toBeVisible()
		await expect(page.getByText(/云端副本也会一并永久删除且不可取消/)).toBeVisible()
		await page.getByRole('button', { name: '确认删除' }).click()
		await expect(page.getByText('已删除会议「待单删会议 Alpha」')).toBeVisible()
		await expect(page.getByText('待单删会议 Alpha')).toBeHidden()

		// Test batch selection bar heights + batch delete
		await page.getByRole('button', { name: '批量选择' }).click()
		await page.getByRole('button', { name: '全选', exact: true }).click()
		const batchBarHeights = await Promise.all([
			page.getByRole('button', { name: '取消全选', exact: true }).boundingBox(),
			page.getByTestId('batch-deliverables-menu').boundingBox(),
			page.getByRole('button', { name: '删除所选' }).boundingBox(),
			page.getByRole('button', { name: '退出批量选择' }).boundingBox(),
		])
		const batchHValues = batchBarHeights.map((b) => b?.height ?? 0)
		expect(Math.max(...batchHValues) - Math.min(...batchHValues)).toBeLessThanOrEqual(0.5)

		await page.getByRole('button', { name: '删除所选' }).click()
		await expect(page.getByText('删除已选的 2 场会议？')).toBeVisible()
		await page.getByRole('button', { name: /确认删除 \(2\)/ }).click()
		await expect(page.getByText('已删除 2 场会议')).toBeVisible()
		await expect(page.getByText('还没有会议记录')).toBeVisible()

		await page.reload()
		await expect(page.getByText('还没有会议记录')).toBeVisible()
	})

	test('shows scheduled Up Next pre-meetings with attendees and starts live recording in one click', async ({
		page,
		isolatedServer,
	}) => {
		const upsertRes = await fetch(`${isolatedServer.origin}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:e2e-upnext-1',
				title: 'Q4 开放平台对齐会',
				scheduledStartAt: '2026-12-18T10:00:00.000Z',
				scheduledEndAt: '2026-12-18T11:00:00.000Z',
				seriesName: '架构双周会',
				agenda: '对齐 MCP 与会前同步工作流',
				attendees: [
					{ name: 'Alice', role: 'PM' },
					{ name: 'Bob', role: 'Eng' },
				],
			}),
		})
		expect(upsertRes.status).toBe(201)

		await waitForBoot(page)

		const upNext = page.getByTestId('up-next-list')
		await expect(upNext).toBeVisible()
		await expect(upNext).toContainText('Q4 开放平台对齐会')
		await expect(upNext).toContainText('2 人')

		// Detail pane shows schedule window and attendees
		await expect(page.getByText('Alice、Bob')).toBeVisible()

		// Open dedicated Upcoming prep workspace, schedule another meeting, and start recording
		await page.getByRole('button', { name: '筹备管理' }).click()
		await expect(page).toHaveURL(/\/upcoming$/)
		await expect(page.getByTestId('upcoming-view')).toBeVisible()
		await expect(page.getByText('Alice · PM')).toBeVisible()

		await page.getByRole('button', { name: '预约会议' }).click()
		await page.getByLabel('预约会议标题').fill('新预约架构对齐')
		await page.getByLabel('预约参会人').fill('Carol (Arch)')
		await page.getByRole('button', { name: '保存日程' }).click()
		await expect(page.getByText('已预约「新预约架构对齐」')).toBeVisible()
		await expect(page.getByTestId('upcoming-meeting-row')).toHaveCount(2)

		// One-click start from Upcoming enters live recording view
		await page
			.getByTestId('upcoming-meeting-row')
			.first()
			.getByRole('button', { name: '开始录制' })
			.click()
		await expect(page.getByRole('button', { name: '结束', exact: true })).toBeVisible({
			timeout: 15_000,
		})
	})
})
