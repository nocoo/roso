import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Boot, navigation, shell chrome, and global FTS5 search', () => {
	test('renders empty states across views, toggles sidebar collapse, and switches themes', async ({
		page,
	}) => {
		await waitForBoot(page)

		// Empty Meetings library
		await expect(page.getByText('还没有会议记录')).toBeVisible()
		await expect(page.getByRole('button', { name: '批量选择' })).toBeHidden()

		// Empty Upcoming calendar view defaults to Day view
		await page.getByRole('button', { name: '待开日程' }).click()
		await expect(page.getByTestId('upcoming-view')).toBeVisible()
		await expect(page.getByTestId('calendar-grid')).toBeVisible()
		await expect(page.getByText('点击日程查看详情')).toBeVisible()

		// Idle Live view renders actionable Quick Start Lobby
		await page.getByRole('button', { name: '实时录制' }).click()
		await expect(page.getByTestId('live-start-lobby')).toBeVisible()
		await expect(page.getByTestId('live-quick-start')).toBeVisible()

		// Empty Actions view
		await page.getByRole('button', { name: '行动待办' }).click()
		await expect(page.getByTestId('actions-view')).toBeVisible()
		await expect(page.getByText('暂无未完成的行动待办')).toBeVisible()

		// Empty Tags & Series view
		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page.getByText('还没有任何标签')).toBeVisible()
		await expect(page.getByText('还没有会议系列')).toBeVisible()

		// Split Settings views reachable directly from System sidebar
		await page.getByRole('button', { name: '通用设置' }).click()
		await expect(page.getByRole('heading', { name: '工作区' })).toBeVisible()
		await page.getByRole('button', { name: '模型与翻译' }).click()
		await expect(page.getByRole('heading', { name: '语言模型' })).toBeVisible()
		await page.getByRole('button', { name: '语音与音频' }).click()
		await expect(page.getByRole('heading', { name: '语音转录' })).toBeVisible()
		await page.getByRole('button', { name: 'AI 接入' }).click()
		await expect(page.locator('#set-open-platform')).toBeVisible()

		// Sidebar collapse & expand + unified rightward 2-column debug monitor popover (no tab switching)
		const dockTrigger = page.getByRole('button', { name: '系统与 AI 监控面板' })
		await expect(dockTrigger).toBeVisible()
		await dockTrigger.click()
		const monitorPop = page.getByTestId('system-monitor-popover')
		await expect(monitorPop).toBeVisible()
		await expect(monitorPop.getByText('系统与 AI 实时监控')).toBeVisible()
		await expect(monitorPop.getByRole('tab')).toHaveCount(0)
		const perfSection = monitorPop.getByTestId('system-monitor-perf-section')
		const telemSection = monitorPop.getByTestId('system-monitor-telemetry-section')
		await expect(perfSection).toBeVisible()
		await expect(telemSection).toBeVisible()
		await expect(perfSection.getByText('Daemon RSS')).toBeVisible()
		await expect(telemSection.getByRole('button', { name: '精校' })).toBeVisible()
		// Verify both sections render side-by-side in a wide panel expanding to the right
		const perfBox = await perfSection.boundingBox()
		const telemBox = await telemSection.boundingBox()
		expect(perfBox && telemBox).toBeTruthy()
		if (perfBox && telemBox) {
			expect(telemBox.x).toBeGreaterThan(perfBox.x + perfBox.width - 2)
		}
		await telemSection.getByRole('button', { name: '精校' }).click()
		await expect(telemSection.getByText(/暂无该分类的 AI 请求记录/)).toBeVisible()
		await page.keyboard.press('Escape')

		await page.getByRole('button', { name: '收起侧栏' }).click()
		await expect(page.getByRole('button', { name: '展开侧栏' })).toBeVisible()
		const railTrigger = page.getByRole('button', { name: /系统监控 · Daemon 运行中/ })
		await expect(railTrigger).toBeVisible()
		await railTrigger.click()
		await expect(page.getByText('系统与 AI 实时监控')).toBeVisible()
		await page.keyboard.press('Escape')

		await page.getByRole('button', { name: '展开侧栏' }).click()
		await expect(page.getByRole('button', { name: '收起侧栏' })).toBeVisible()

		// Sidebar brand logo image loads cleanly and static favicon assets are served
		const sidebarLogo = page.getByTestId('sidebar-logo').first()
		await expect(sidebarLogo).toBeVisible()
		const logoReady = await sidebarLogo.evaluate(
			(el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0,
		)
		expect(logoReady).toBe(true)
		for (const assetPath of ['/favicon.ico', '/favicon-32.png', '/apple-touch-icon.png']) {
			const res = await page.request.get(assetPath)
			expect(res.status(), assetPath).toBe(200)
			expect(res.headers()['content-type'] ?? '').toMatch(/^image\//)
		}

		// Header ProjectLinks (GitHub + hexly.ai) appear before ThemeToggle
		const githubLink = page.getByRole('link', { name: /GitHub 仓库/ })
		const hexlyLink = page.getByRole('link', { name: /Rosō on hexly\.ai/ })
		await expect(githubLink).toBeVisible()
		await expect(githubLink).toHaveAttribute('href', 'https://github.com/nocoo/roso')
		await expect(githubLink).toHaveAttribute('target', '_blank')
		await expect(hexlyLink).toBeVisible()
		await expect(hexlyLink).toHaveAttribute('href', 'https://hexly.ai/projects/roso')
		await expect(hexlyLink).toHaveAttribute('target', '_blank')

		// Header ThemeToggle cycles theme and updates <html>.dark
		const themeBtn = page.getByRole('button', { name: /切换/ }).first()
		const initialDark = await page.locator('html').evaluate((el) => el.classList.contains('dark'))
		await themeBtn.click()
		// Click up to 3 times until dark class flips (light -> dark -> system)
		let flipped = false
		for (let i = 0; i < 3; i++) {
			const nowDark = await page.locator('html').evaluate((el) => el.classList.contains('dark'))
			if (nowDark !== initialDark) {
				flipped = true
				break
			}
			await themeBtn.click()
		}
		expect(flipped).toBe(true)

		// Top-right language switcher toggles UI between ZH and EN and persists to /api/settings
		const localeBtn = page.getByTestId('locale-toggle')
		await expect(localeBtn).toBeVisible()
		await localeBtn.click()
		await expect(page.locator('html')).toHaveAttribute('lang', 'en')
		await expect(page.getByRole('button', { name: 'Upcoming', exact: true })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Live Session', exact: true })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Meetings', exact: true })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Actions', exact: true })).toBeVisible()
		await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible()
		await expect(
			page.getByRole('button', { name: 'Models & Translation', exact: true }),
		).toBeVisible()
		await expect(page.getByRole('button', { name: 'Speech & Audio', exact: true })).toBeVisible()
		await expect(page.getByRole('button', { name: 'AI Integrations', exact: true })).toBeVisible()

		const settingsAfterEn = await (await page.request.get('/api/settings')).json()
		expect(settingsAfterEn.settings.locale).toBe('en')

		await localeBtn.click()
		await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
		await expect(page.getByRole('button', { name: '会议记录' })).toBeVisible()
	})

	test('searches meetings via CommandPalette FTS5, filters library, handles no-match state, and jumps directly', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, {
			title: '数据库架构评审',
			finalTitle: 'SQLite 双库存储架构定稿',
			agenda: '确认 app.sqlite 权限隔离',
		})
		await seedCompletedMeeting(isolatedServer.origin, {
			title: '季度产品路线图',
			finalTitle: 'Q4 桌面端路线图评审',
			scene: '周会',
			mode: 'mic',
		})

		await waitForBoot(page)
		await expect(page.getByText('SQLite 双库存储架构定稿').first()).toBeVisible()
		await expect(page.getByText('Q4 桌面端路线图评审').first()).toBeVisible()

		// Open CommandPalette from top-left SidebarSearch button
		await page.getByRole('button', { name: /搜索会议/ }).click()
		const searchInput = page.getByPlaceholder('搜索会议标题、摘要、逐字稿或跳转页面…')
		await expect(searchInput).toBeVisible()

		// Apply filter to Meetings library with a keyword unique to meeting 2
		await searchInput.fill('路线图')
		await page.getByText('在会议记录中筛选「路线图」').click()
		await expect(page.getByText('搜索：路线图')).toBeVisible()
		await expect(
			page.locator('.roso-meeting-row', { hasText: 'Q4 桌面端路线图评审' }),
		).toBeVisible()
		await expect(
			page.locator('.roso-meeting-row', { hasText: 'SQLite 双库存储架构定稿' }),
		).toHaveCount(0)

		// Clear filter restores full list
		await page.getByRole('button', { name: '清除筛选' }).click()
		await expect(
			page.locator('.roso-meeting-row', { hasText: 'SQLite 双库存储架构定稿' }),
		).toBeVisible()

		// Open via keyboard shortcut (Meta+K / Control+K) and test zero-match empty state
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
		await expect(searchInput).toBeVisible()
		await searchInput.fill('不存在的关键词XYZ')
		await page.getByText('在会议记录中筛选「不存在的关键词XYZ」').click()
		await expect(page.getByText('没有匹配「不存在的关键词XYZ」的会议')).toBeVisible()
		await page.getByRole('button', { name: '清除筛选' }).first().click()
		await expect(page.getByText('SQLite 双库存储架构定稿').first()).toBeVisible()

		// Direct jump to Review from CommandPalette search result
		await page.getByRole('button', { name: /搜索会议/ }).click()
		await searchInput.fill('路线图')
		await page.getByRole('option', { name: /Q4 桌面端路线图评审/ }).click()
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible()
		await expect(page.getByText('Q4 桌面端路线图评审').first()).toBeVisible()

		// Search by meeting content (transcript keyword not in title) and jump straight to Transcript tab
		await page.getByRole('button', { name: /搜索会议/ }).click()
		await searchInput.fill('权限隔离')
		await expect(page.getByTestId('global-search-hit').first()).toBeVisible()
		await page.getByRole('radio', { name: '元信息' }).click()
		await expect(page.getByTestId('global-search-hit').first()).toContainText(
			'SQLite 双库存储架构定稿',
		)
		await page.getByRole('radio', { name: '全部' }).click()

		// Search transcript-only phrase from MockSttProvider and verify direct jump to Transcript tab
		await searchInput.fill('存会议状态')
		const contentHit = page.getByTestId('global-search-hit').first()
		await expect(contentHit).toBeVisible()
		await expect(contentHit).toContainText('逐字稿')
		await contentHit.click()
		await expect(page.getByRole('radio', { name: '逐字稿' })).toHaveAttribute(
			'aria-checked',
			'true',
		)
	})

	test('manages History API back/forward, top breadcrumbs across views, and Review title-left back button', async ({
		page,
		isolatedServer,
	}) => {
		const seeded = await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '架构历史回退评审',
		})

		await waitForBoot(page)
		const breadcrumb = page.getByRole('navigation', { name: '面包屑导航' })

		// 1. Verify top breadcrumbs and URLs across all 4 lifecycle partitions
		await expect(page).toHaveURL(/\/$/)
		await expect(breadcrumb).toContainText('沉淀')
		await expect(breadcrumb).toContainText('会议记录')

		await page.getByRole('button', { name: '待开日程' }).click()
		await expect(page).toHaveURL(/\/upcoming$/)
		await expect(breadcrumb).toContainText('筹备')
		await expect(breadcrumb).toContainText('待开日程')

		await page.getByRole('button', { name: '实时录制' }).click()
		await expect(page).toHaveURL(/\/live$/)
		await expect(breadcrumb).toContainText('现场')
		await expect(breadcrumb).toContainText('实时录制')

		await page.getByRole('button', { name: '行动待办' }).click()
		await expect(page).toHaveURL(/\/actions$/)
		await expect(breadcrumb).toContainText('沉淀')
		await expect(breadcrumb).toContainText('行动待办')

		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page).toHaveURL(/\/tags$/)
		await expect(breadcrumb).toContainText('沉淀')
		await expect(breadcrumb).toContainText('标签与系列')

		await page.getByRole('button', { name: '云端同步', exact: true }).click()
		await expect(page).toHaveURL(/\/sync$/)
		await expect(breadcrumb).toContainText('系统')
		await expect(breadcrumb).toContainText('云端同步')

		await page.getByRole('button', { name: '通用设置' }).click()
		await expect(page).toHaveURL(/\/settings\/general$/)
		await expect(breadcrumb).toContainText('系统')
		await expect(breadcrumb).toContainText('通用设置')

		await page.getByRole('button', { name: 'AI 接入' }).click()
		await expect(page).toHaveURL(/\/settings\/integrations$/)
		await expect(breadcrumb).toContainText('系统')
		await expect(breadcrumb).toContainText('AI 接入')

		// 2. Navigate back to Meetings and enter Review (Sidebar keeps Meetings active)
		await page.getByRole('button', { name: '会议记录', exact: true }).click()
		await expect(page).toHaveURL(/\/$/)
		await page.getByRole('button', { name: '打开复盘' }).click()

		await expect(page).toHaveURL(new RegExp(`/review/${seeded.id}$`))
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible()
		await expect(page.getByRole('button', { name: '会议记录', exact: true })).toHaveAttribute(
			'aria-current',
			'page',
		)
		await expect(breadcrumb).toContainText('沉淀')
		await expect(breadcrumb.getByRole('link', { name: '会议记录' })).toHaveAttribute('href', '/')
		await expect(breadcrumb).toContainText('架构历史回退评审')

		// 3. Back button sits to the left of the Review title and triggers browser back/forward cleanly
		const backBtn = page.getByTestId('page-back-button')
		await expect(backBtn).toBeVisible()
		const backBox = await backBtn.boundingBox()
		const titleBox = await page.getByText('架构历史回退评审').nth(1).boundingBox()
		expect(backBox).not.toBeNull()
		expect(titleBox).not.toBeNull()
		if (backBox && titleBox) {
			expect(backBox.x).toBeLessThan(titleBox.x)
		}

		await backBtn.click()
		await expect(page).toHaveURL(/\/$/)
		await expect(page.getByRole('button', { name: '打开复盘' })).toBeVisible()

		await page.goForward()
		await expect(page).toHaveURL(new RegExp(`/review/${seeded.id}$`))
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible()

		await page.goBack()
		await expect(page).toHaveURL(/\/$/)

		await page.goForward()
		await expect(page).toHaveURL(new RegExp(`/review/${seeded.id}$`))

		// 4. Breadcrumb link navigates in-app to Meetings and supports browser Back
		await breadcrumb.getByRole('link', { name: '会议记录' }).click()
		await expect(page).toHaveURL(/\/$/)
		await page.goBack()
		await expect(page).toHaveURL(new RegExp(`/review/${seeded.id}$`))

		// 5. Reload directly on Review URL preserves the Review page
		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await expect(page).toHaveURL(new RegExp(`/review/${seeded.id}$`))
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible()
		await expect(breadcrumb).toContainText('架构历史回退评审')

		// 6. Fresh direct entry to /review/:id without prior in-app history still falls back to Meetings
		await page.goto(`/review/${seeded.id}`)
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await page.getByTestId('page-back-button').click()
		await expect(page).toHaveURL(/\/$/)
		await expect(breadcrumb).toContainText('会议记录')
	})
})
