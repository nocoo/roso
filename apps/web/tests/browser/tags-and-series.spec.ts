import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Tags management and cross-view tag filtering', () => {
	test('creates, edits, reorders, persists, and deletes shared workspace tags', async ({
		page,
	}) => {
		await waitForBoot(page)
		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page.getByRole('heading', { name: '新建标签' })).toBeVisible()

		// Create first tag
		await page.getByLabel('新标签名称').fill('架构评审')
		await page
			.getByRole('radiogroup', { name: '选择标签颜色' })
			.getByRole('radio', { name: '晴空蓝' })
			.click()
		await page.getByRole('button', { name: '添加标签' }).click()
		await expect(page.getByText('已创建标签「架构评审」')).toBeVisible()

		// Create second tag
		await page.getByLabel('新标签名称').fill('客户访谈')
		await page
			.getByRole('radiogroup', { name: '选择标签颜色' })
			.getByRole('radio', { name: '柠檬黄' })
			.click()
		await page.getByRole('button', { name: '添加标签' }).click()
		await expect(page.getByText('已创建标签「客户访谈」')).toBeVisible()

		// Inline edit second tag name & color
		await page.getByRole('button', { name: '编辑标签 客户访谈' }).click()
		await page.getByLabel('编辑标签名称').fill('深度访谈')
		await page
			.getByRole('radiogroup', { name: '编辑标签颜色' })
			.getByRole('radio', { name: '青瓷绿' })
			.click()
		await page.getByRole('button', { name: '保存标签修改' }).click()
		await expect(page.getByText('已更新标签「深度访谈」')).toBeVisible()

		// Move second tag up to position 0
		await page.getByRole('button', { name: '上移 深度访谈' }).click()
		await expect(page.getByRole('button', { name: '上移 深度访谈' })).toBeDisabled()

		// Reload and confirm order + edited name persisted in roso.sqlite
		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await page.getByRole('button', { name: '标签与系列' }).click()
		const listItems = page.locator('ul.divide-y > li')
		await expect(listItems.nth(0)).toContainText('深度访谈')
		await expect(listItems.nth(1)).toContainText('架构评审')

		// Delete a tag
		await page.getByRole('button', { name: '删除标签 架构评审' }).click()
		await expect(page.getByText('已删除标签「架构评审」')).toBeVisible()
		await expect(page.locator('ul.divide-y > li')).toHaveCount(1)

		// Create, edit color/name, and delete a meeting series in the unified Tags & Series view
		await page.getByLabel('新会议系列名称').fill('双周技术评审')
		await page.getByLabel('新会议系列说明').fill('架构与关键决策双周会')
		await page
			.getByRole('radiogroup', { name: '新会议系列配色' })
			.getByRole('radio', { name: '青瓷绿' })
			.click()
		await page.getByRole('button', { name: '新建系列' }).click()
		await expect(page.getByText('已创建系列「双周技术评审」')).toBeVisible()
		await expect(page.getByTestId('series-list-item')).toHaveCount(1)

		await page.getByRole('button', { name: '编辑系列 双周技术评审' }).click()
		await page.getByLabel('编辑系列名称').fill('架构双周评审')
		await page
			.getByRole('radiogroup', { name: '编辑系列配色' })
			.getByRole('radio', { name: '草莓粉' })
			.click()
		await page.getByRole('button', { name: '保存' }).click()
		await expect(page.getByText('已更新系列「架构双周评审」')).toBeVisible()

		await page.getByRole('button', { name: '删除系列 架构双周评审' }).click()
		await expect(page.getByText('已删除系列「架构双周评审」')).toBeVisible()
		await expect(page.getByTestId('series-list-item')).toHaveCount(0)
	})

	test('filters Meetings library when clicking tag usage count in Tags view', async ({
		page,
		isolatedServer,
	}) => {
		const tagRes = await fetch(`${isolatedServer.origin}/api/tags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '研发周会', color: 'violet' }),
		})
		const { tag } = (await tagRes.json()) as { tag: { id: string } }

		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '前端周会同步',
			tagIds: [tag.id],
		})
		const untagged = await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '未打标讨论会',
		})
		// Explicitly clear any AI auto-applied tag on the second meeting so count is strictly 1
		await fetch(`${isolatedServer.origin}/api/meetings/${untagged.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ tagIds: [] }),
		})

		await waitForBoot(page)
		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page.getByRole('button', { name: '1 场会议' })).toBeVisible()

		// Jump straight to Meetings library filtered by that tag
		await page.getByRole('button', { name: '1 场会议' }).click()
		await expect(page.getByText('前端周会同步').first()).toBeVisible()
		await expect(page.getByText('未打标讨论会')).toBeHidden()

		// Toggle back to All
		await page.locator('.tag-filter-bar').getByRole('button', { name: '全部' }).click()
		await expect(page.getByText('未打标讨论会').first()).toBeVisible()
	})

	test('keeps 30+ meeting series bounded inside viewport and scrollable across Select, Combobox, Dialog, and Tags views', async ({
		page,
		isolatedServer,
	}) => {
		await page.setViewportSize({ width: 1280, height: 720 })

		const colors = ['rose', 'amber', 'teal', 'blue', 'violet', 'slate'] as const
		let lastSeriesId = ''
		for (let i = 1; i <= 30; i += 1) {
			const num = String(i).padStart(2, '0')
			const res = await fetch(`${isolatedServer.origin}/api/series`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					name: `Series ${num} Weekly Sync`,
					color: colors[i % colors.length],
					description: i === 30 ? 'Final series in long list' : undefined,
				}),
			})
			const data = (await res.json()) as { seriesItem: { id: string } }
			if (i === 30) lastSeriesId = data.seriesItem.id
		}

		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: 'Series 30 Sync Notes',
			seriesId: lastSeriesId,
		})
		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: 'Unassigned Meeting Notes',
		})

		await waitForBoot(page)

		// 1. MeetingsView detail inspector SeriesPicker (<Select>): stays within viewport & scrolls to Series 30
		const detailSelect = page.getByRole('combobox', { name: '详情所属系列' })
		await detailSelect.click()
		const listbox = page.getByRole('listbox')
		await expect(listbox).toBeVisible()
		const selectGeom = await listbox.evaluate((el) => {
			const rect = el.getBoundingClientRect()
			const viewport = el.querySelector<HTMLElement>('[data-radix-select-viewport]')
			return {
				top: Math.round(rect.top),
				bottom: Math.round(rect.bottom),
				viewportHeight: window.innerHeight,
				scrollHeight: viewport?.scrollHeight ?? 0,
				clientHeight: viewport?.clientHeight ?? 0,
			}
		})
		expect(selectGeom.top).toBeGreaterThanOrEqual(0)
		expect(selectGeom.bottom).toBeLessThanOrEqual(selectGeom.viewportHeight)
		expect(selectGeom.scrollHeight).toBeGreaterThan(selectGeom.clientHeight)

		// Scroll down with mouse wheel inside the Select viewport to reach & select Series 30
		const listboxBox = await listbox.boundingBox()
		expect(listboxBox).not.toBeNull()
		if (listboxBox) {
			await page.mouse.move(
				listboxBox.x + listboxBox.width / 2,
				listboxBox.y + listboxBox.height / 2,
			)
			await page.mouse.wheel(0, 1200)
		}
		const option30 = page.getByRole('option', { name: 'Series 30 Weekly Sync' })
		await option30.scrollIntoViewIfNeeded()
		await expect(option30).toBeVisible()
		await page.keyboard.press('Escape')

		// 2. MeetingsView New Meeting <Dialog> SeriesPicker (<Select> inside modal Dialog): stays bounded & scrollable
		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('combobox', { name: '所属系列' }).click()
		const dialogListbox = page.getByRole('listbox')
		await expect(dialogListbox).toBeVisible()
		const dialogSelectGeom = await dialogListbox.evaluate((el) => {
			const rect = el.getBoundingClientRect()
			const viewport = el.querySelector<HTMLElement>('[data-radix-select-viewport]')
			return {
				top: Math.round(rect.top),
				bottom: Math.round(rect.bottom),
				viewportHeight: window.innerHeight,
				scrollHeight: viewport?.scrollHeight ?? 0,
				clientHeight: viewport?.clientHeight ?? 0,
			}
		})
		expect(dialogSelectGeom.top).toBeGreaterThanOrEqual(0)
		expect(dialogSelectGeom.bottom).toBeLessThanOrEqual(dialogSelectGeom.viewportHeight)
		expect(dialogSelectGeom.scrollHeight).toBeGreaterThan(dialogSelectGeom.clientHeight)
		await page.keyboard.press('Escape')
		await page.keyboard.press('Escape')

		// 3. MeetingsView FilterBar SeriesFilterCombobox: opens bounded, scrolls, searches & filters Series 30
		const filterCombo = page.getByRole('combobox', { name: '按系列筛选' })
		await filterCombo.click()
		const cmdList = page.locator('[cmdk-list]').last()
		await expect(cmdList).toBeVisible()
		const comboGeom = await cmdList.evaluate((el) => {
			const panel = el.closest<HTMLElement>('.basalt-floating') ?? el
			const rect = panel.getBoundingClientRect()
			return {
				top: Math.round(rect.top),
				bottom: Math.round(rect.bottom),
				viewportHeight: window.innerHeight,
				scrollHeight: el.scrollHeight,
				clientHeight: el.clientHeight,
			}
		})
		expect(comboGeom.top).toBeGreaterThanOrEqual(0)
		expect(comboGeom.bottom).toBeLessThanOrEqual(comboGeom.viewportHeight)
		expect(comboGeom.scrollHeight).toBeGreaterThan(comboGeom.clientHeight)

		await page.getByPlaceholder('搜索系列…').fill('Series 30')
		await page.getByRole('option', { name: /Series 30 Weekly Sync/ }).click()
		await expect(page.getByText('Series 30 Sync Notes').first()).toBeVisible()
		await expect(page.getByText('Unassigned Meeting Notes')).toBeHidden()
		await page.getByRole('button', { name: '清除系列筛选' }).click()
		await expect(page.getByText('Unassigned Meeting Notes').first()).toBeVisible()

		// 4. ActionsView SeriesFilterCombobox: opens bounded & scrollable
		await page.getByRole('button', { name: '行动待办' }).click()
		await page.getByRole('combobox', { name: '按系列筛选' }).click()
		const actionsCmdList = page.locator('[cmdk-list]').last()
		await expect(actionsCmdList).toBeVisible()
		const actionsGeom = await actionsCmdList.evaluate((el) => {
			const panel = el.closest<HTMLElement>('.basalt-floating') ?? el
			const rect = panel.getBoundingClientRect()
			return {
				top: Math.round(rect.top),
				bottom: Math.round(rect.bottom),
				viewportHeight: window.innerHeight,
				scrollHeight: el.scrollHeight,
				clientHeight: el.clientHeight,
			}
		})
		expect(actionsGeom.top).toBeGreaterThanOrEqual(0)
		expect(actionsGeom.bottom).toBeLessThanOrEqual(actionsGeom.viewportHeight)
		expect(actionsGeom.scrollHeight).toBeGreaterThan(actionsGeom.clientHeight)
		await page.keyboard.press('Escape')

		// 5. Tags & Series management page: scrolls down to the 30th series and filters by search
		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page.getByTestId('series-list-item')).toHaveCount(30)
		const lastRow = page.getByTestId('series-list-item').last()
		await lastRow.scrollIntoViewIfNeeded()
		await expect(lastRow).toBeVisible()
		const lastRowBox = await lastRow.boundingBox()
		expect(lastRowBox).not.toBeNull()
		expect(Math.round((lastRowBox?.y ?? 0) + (lastRowBox?.height ?? 0))).toBeLessThanOrEqual(720)

		await page.getByLabel('搜索会议系列').fill('Series 30')
		await expect(page.getByTestId('series-list-item')).toHaveCount(1)
		await expect(page.getByTestId('series-list-item').first()).toContainText(
			'Series 30 Weekly Sync',
		)
	})
})
