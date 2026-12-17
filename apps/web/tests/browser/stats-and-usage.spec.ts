import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Resource stats page and review usage visualization', () => {
	test('displays workspace resource & API stats, filters by range/scene, and links to/from review usage card', async ({
		page,
		isolatedServer,
	}) => {
		const m1 = await seedCompletedMeeting(isolatedServer.origin, {
			title: '核心架构资源评审',
			finalTitle: '核心架构资源评审',
			scene: '技术评审',
			mode: 'dual',
		})
		const m2 = await seedCompletedMeeting(isolatedServer.origin, {
			title: '产品迭代周会同步',
			finalTitle: '产品迭代周会同步',
			scene: '周会',
			mode: 'mic',
		})

		await waitForBoot(page)

		// Navigate via sidebar nav item to /stats
		await page.getByRole('button', { name: '资源统计' }).click()
		await expect(page).toHaveURL(/\/stats$/)
		await expect(page.getByTestId('stats-view')).toBeVisible()
		await expect(page.getByText('会议与总时长')).toBeVisible()
		await expect(page.getByText('Token 总消耗')).toBeVisible()
		await expect(page.getByTestId('stats-category-card')).toBeVisible()
		await expect(page.getByTestId('stats-trend-card')).toBeVisible()
		await expect(page.getByTestId('stats-models-card')).toBeVisible()
		await expect(page.getByTestId('stats-scenes-card')).toBeVisible()
		await expect(page.getByTestId('stats-meetings-table')).toBeVisible()

		const table = page.getByTestId('stats-meetings-table')
		await expect(table.getByRole('button', { name: m1.title })).toBeVisible()
		await expect(table.getByRole('button', { name: m2.title })).toBeVisible()

		// Verify Per-Meeting Resource Usage card is never vertically crushed/clipped and the body scrolls cleanly
		const tableOverflow = await table.evaluate((el) => el.scrollHeight - el.clientHeight)
		expect(tableOverflow).toBeLessThanOrEqual(1)
		const scrollMetrics = await page.getByTestId('stats-scroll-body').evaluate((el) => {
			el.scrollTop = el.scrollHeight
			return {
				scrollHeight: el.scrollHeight,
				clientHeight: el.clientHeight,
				scrollTop: el.scrollTop,
			}
		})
		expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight)
		expect(scrollMetrics.scrollTop).toBeGreaterThan(0)

		// Switch range and scene filters
		await page.getByRole('radio', { name: '7 天' }).click()
		await expect(table.getByRole('button', { name: m1.title })).toBeVisible()

		await page.getByRole('combobox', { name: '按场景筛选' }).click()
		await page.getByRole('option', { name: '技术评审' }).click()
		await expect(table.getByRole('button', { name: m1.title })).toBeVisible()
		await expect(table.getByRole('button', { name: m2.title })).toHaveCount(0)

		await page.getByRole('combobox', { name: '按场景筛选' }).click()
		await page.getByRole('option', { name: '全部场景' }).click()
		await expect(table.getByRole('button', { name: m2.title })).toBeVisible()

		// Switch category metric and meeting sort order
		const categoryCard = page.getByTestId('stats-category-card')
		await categoryCard.getByRole('radio', { name: 'Tokens' }).click()
		await categoryCard.getByRole('radio', { name: '耗时' }).click()
		await table.getByRole('radio', { name: 'Tokens' }).click()

		// Click meeting row to jump into Review view
		await table.getByRole('button', { name: m1.title }).click()
		await expect(page).toHaveURL(new RegExp(`/review/${m1.id}$`))

		// Review page renders compact resource usage visualization card
		const usageCard = page.getByTestId('review-usage-card')
		await expect(usageCard).toBeVisible()
		await expect(usageCard.getByText('资源消耗')).toBeVisible()
		await expect(usageCard.getByText('API 请求')).toBeVisible()
		await expect(usageCard.getByText('Token 消耗')).toBeVisible()
		await expect(usageCard.getByText('文本长度')).toBeVisible()
		await expect(usageCard.getByText('音频与产物')).toBeVisible()

		// Switch metric inside Review card
		await usageCard.getByRole('radio', { name: 'Tokens' }).click()
		await usageCard.getByRole('radio', { name: '耗时' }).click()

		// Navigate back to /stats via card shortcut
		await usageCard.getByRole('button', { name: '全部统计' }).click()
		await expect(page).toHaveURL(/\/stats$/)
		await expect(page.getByTestId('stats-view')).toBeVisible()
	})
})
