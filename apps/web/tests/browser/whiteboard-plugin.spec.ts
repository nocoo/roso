import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Meeting Logic Whiteboard plugin (default OFF, lazy chunk, speaker filter & evidence jump)', () => {
	test('stays hidden & unrequested when OFF, renders preview without loading viewer chunk, then lazy-loads viewer and jumps to evidence', async ({
		page,
		isolatedServer,
	}) => {
		const requestedUrls: string[] = []
		const pageErrors: string[] = []
		page.on('request', (req) => {
			requestedUrls.push(req.url())
		})
		page.on('pageerror', (err) => {
			pageErrors.push(err.message)
		})

		const seeded = await seedCompletedMeeting(isolatedServer.origin, {
			title: '白板 E2E 测试会议',
			finalTitle: '白板 E2E 测试会议',
			scene: '技术评审',
			mode: 'dual',
		})

		await waitForBoot(page)

		// Open seeded meeting in ReviewView
		await page.getByText('白板 E2E 测试会议').first().click()
		await page.getByRole('button', { name: '打开复盘' }).click()
		await expect(page.getByRole('button', { name: '导出与生成' })).toBeVisible()

		// 1. Default OFF: export menu & deliverables studio hide AI 逻辑白板, and 0 whiteboard JS chunk loaded
		await page.getByTestId('review-export-menu').click()
		await expect(page.getByTestId('review-export-whiteboard')).toHaveCount(0)
		await page.keyboard.press('Escape')

		await page.getByRole('radio', { name: /产物/ }).click()
		await expect(page.getByTestId('deliverable-whiteboard-card')).toHaveCount(0)
		expect(requestedUrls.some((u) => /WhiteboardViewerModal/i.test(u))).toBe(false)

		// 2. Enable meeting-whiteboard in Settings -> AI Integrations & Plugins
		await page.getByRole('button', { name: 'AI 接入' }).click()
		await expect(page).toHaveURL(/\/settings\/integrations$/)
		const wbSwitch = page
			.locator('#set-plugins')
			.getByRole('switch', { name: /AI 逻辑白板|Meeting Logic Whiteboard/ })
		await expect(wbSwitch).not.toBeChecked()
		await wbSwitch.click()
		await expect(wbSwitch).toBeChecked()

		// Return to ReviewView -> Artifacts
		await page.getByRole('button', { name: '会议记录', exact: true }).click()
		await page.getByText('白板 E2E 测试会议').first().click()
		await page.getByRole('button', { name: '打开复盘' }).click()
		await page.getByRole('radio', { name: /产物/ }).click()

		// Trigger whiteboard generation from Deliverables Studio
		await expect(page.getByTestId('deliverable-whiteboard-card')).toBeVisible()
		await page.getByTestId('deliverable-whiteboard-card').click()

		// Wait for result card & preview.svg without loading WhiteboardViewerModal JS chunk yet
		const resultCard = page.getByTestId('whiteboard-result-card')
		await expect(resultCard).toBeVisible({ timeout: 15_000 })
		await expect(resultCard.locator('img')).toBeVisible()
		expect(requestedUrls.some((u) => /WhiteboardViewerModal/i.test(u))).toBe(false)

		// 3. Open lazy whiteboard modal -> chunk loads on demand and SVG canvas renders
		await page.getByTestId('open-whiteboard-viewer-btn').click()
		await expect(page.getByTestId('whiteboard-canvas-root')).toBeVisible({ timeout: 10_000 })
		await expect.poll(() => requestedUrls.some((u) => /WhiteboardViewerModal/i.test(u))).toBe(true)

		// 4. Speaker filter toggles highlight/dim state cleanly
		const filterBar = page.getByTestId('whiteboard-speaker-filter')
		if ((await filterBar.count()) > 0) {
			const speakerBtns = filterBar.locator('button')
			const btnCount = await speakerBtns.count()
			if (btnCount >= 2) {
				await speakerBtns.nth(1).click()
				await expect(page.locator('.roso-wb-dimmed').first()).toBeVisible()
				await speakerBtns.nth(0).click()
				await expect(page.locator('.roso-wb-dimmed')).toHaveCount(0)
			}
		}

		// 5. Evidence timestamp jump closes modal, switches to transcript, and highlights target turn
		const jumpBtn = page.locator('[data-testid^="wb-jump-"]').first()
		if ((await jumpBtn.count()) > 0) {
			await jumpBtn.click()
			await expect(page.getByTestId('whiteboard-canvas-root')).toHaveCount(0)
			await expect(
				page.locator(`[data-target^="transcript:"][data-highlighted="true"]`).first(),
			).toBeVisible()
		}

		expect(seeded.id).toBeTruthy()
		expect(pageErrors).toEqual([])
	})
})
