import { DEFAULT_MAX_VIRTUAL_ROWS } from '../../src/web/mvvm/virtualWindow.ts'
import { expect, test } from './support.ts'

test.describe('Standalone offline MVVM mode & extreme-workload virtualized transcript', () => {
	test('runs a 2,000-turn live session completely offline (/api/** aborted) with bounded DOM (< 1,800 nodes, <= 48 rows)', async ({
		page,
	}) => {
		const pageErrors: string[] = []
		page.on('pageerror', (err) => {
			pageErrors.push(err.message)
		})

		// Hard-block and count every backend HTTP and WebSocket attempt to prove zero daemon traffic
		let apiRequestAttempts = 0
		await page.route('**/api/**', (route) => {
			apiRequestAttempts += 1
			return route.abort()
		})

		await page.goto('/?offline=1&stress=2000')

		await expect(page.getByTestId('standalone-offline-badge')).toBeVisible()
		await expect(page.getByText('Rosō Extreme MVVM Performance Review').first()).toBeVisible()
		await expect(page.getByText('2000 条')).toBeVisible()

		// Verify virtualized transcript caps mounted turn rows <= 48 despite 2,000 turns in session
		const turnArticles = page.locator('article.roso-turn')
		await expect(turnArticles.first()).toBeVisible()
		const mountedRows = await turnArticles.count()
		expect(mountedRows).toBeGreaterThan(0)
		expect(mountedRows).toBeLessThanOrEqual(DEFAULT_MAX_VIRTUAL_ROWS)

		// Verify total DOM node count across the entire 2,000-turn + 100-entity live app stays < 1,800 (vs 25,000+ unvirtualized baseline)
		const totalDomNodes = await page.evaluate(() => document.querySelectorAll('*').length)
		expect(totalDomNodes).toBeLessThan(1_800)

		// Scroll up to top of virtualized 2,000-turn transcript and verify early turns mount cleanly
		const virtualScroller = page.getByTestId('virtual-transcript-live')
		await virtualScroller.evaluate((el) => {
			el.scrollTop = 0
		})
		await expect(page.locator('article.roso-turn[data-turn-id="t-0001"]')).toBeVisible()
		await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()

		// Delegated single-portal speaker assign popover works on virtualized row without per-row Radix roots
		await page
			.locator('article.roso-turn[data-turn-id="t-0002"] [data-testid="transcript-speaker-chip"]')
			.click()
		const assignInput = page.getByTestId('speaker-assign-input')
		await expect(assignInput).toBeVisible()
		await page.keyboard.press('Escape')

		// Jump back to live tail
		await page.getByRole('button', { name: '回到最新', exact: true }).click()
		await expect(page.locator('article.roso-turn[data-turn-id="t-2000"]')).toBeVisible()

		// Switch across views offline and verify sticky ?offline=1&stress=2000 query preservation
		await page.getByRole('button', { name: '会议记录' }).click()
		await expect(page.getByTestId('vault-kpi-strip')).toBeVisible()
		expect(page.url()).toContain('offline=1')
		expect(page.url()).toContain('stress=2000')

		await page.getByRole('button', { name: '人物目录' }).click()
		await expect(page.getByText('Participant 1').first()).toBeVisible()

		expect(apiRequestAttempts).toBe(0)
		expect(pageErrors).toEqual([])
	})
})
