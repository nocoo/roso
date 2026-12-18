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

		// 3. Open lazy full-screen whiteboard modal -> chunk loads on demand and Mico canvas renders
		await page.getByTestId('open-whiteboard-viewer-btn').click()
		const dialog = page.getByTestId('whiteboard-fullscreen-dialog')
		await expect(dialog).toBeVisible({ timeout: 10_000 })
		await expect(page.getByTestId('whiteboard-canvas-root')).toBeVisible()
		await expect.poll(() => requestedUrls.some((u) => /WhiteboardViewerModal/i.test(u))).toBe(true)

		// 3a. Verify true full-screen viewport coverage and Mico visual primitives
		const vpSize = page.viewportSize()
		const dialogBox = await dialog.boundingBox()
		expect(vpSize && dialogBox).toBeTruthy()
		if (vpSize && dialogBox) {
			expect(dialogBox.width).toBeGreaterThanOrEqual(vpSize.width - 2)
			expect(dialogBox.height).toBeGreaterThanOrEqual(vpSize.height - 2)
		}
		await expect(dialog.locator('.roso-wb-aurora')).toBeVisible()
		await expect(dialog.locator('.roso-wb-frame-surface').first()).toBeVisible()
		await expect(dialog.locator('.roso-wb-sticky.roso-wb-jelly').first()).toBeVisible()

		// 3b. Verify smooth wheel zoom (gentle delta changes zoom smoothly without jumping 12%+)
		const zoomPctEl = page.getByTestId('whiteboard-zoom-pct')
		const parseZoomPct = async () =>
			Number.parseInt(((await zoomPctEl.textContent()) ?? '').replace('%', ''), 10)
		const initialZoom = await parseZoomPct()
		const canvasBox = await page.getByTestId('whiteboard-canvas-root').boundingBox()
		expect(canvasBox).toBeTruthy()
		if (canvasBox) {
			await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2)
			await page.mouse.wheel(0, -25)
			await expect.poll(parseZoomPct).toBeGreaterThan(initialZoom)
			const afterGentleWheel = await parseZoomPct()
			expect(afterGentleWheel - initialZoom).toBeLessThanOrEqual(8)

			// 3c. Verify canvas drag-to-pan updates viewport transform smoothly
			const vpGroup = page.getByTestId('whiteboard-viewport-group')
			const transformBeforePan = await vpGroup.getAttribute('transform')
			await page.mouse.move(
				canvasBox.x + canvasBox.width * 0.5,
				canvasBox.y + canvasBox.height * 0.5,
			)
			await page.mouse.down()
			await page.mouse.move(
				canvasBox.x + canvasBox.width * 0.5 + 120,
				canvasBox.y + canvasBox.height * 0.5 + 60,
				{ steps: 5 },
			)
			await page.mouse.up()
			const transformAfterPan = await vpGroup.getAttribute('transform')
			expect(transformAfterPan).not.toBe(transformBeforePan)

			// 3d. Verify minimap is visible and click-to-pan updates viewport transform
			const minimap = page.getByTestId('whiteboard-minimap')
			await expect(minimap).toBeVisible()
			const mmBox = await minimap.boundingBox()
			expect(mmBox).toBeTruthy()
			if (mmBox) {
				await page.mouse.click(mmBox.x + mmBox.width * 0.85, mmBox.y + mmBox.height * 0.8)
				const transformAfterMinimap = await vpGroup.getAttribute('transform')
				expect(transformAfterMinimap).not.toBe(transformAfterPan)
			}
		}

		// 3e. Verify zoom +/- controls work, then Fit (F) centers board cleanly for interaction tests
		const beforeBtnZoom = await parseZoomPct()
		await page.getByTestId('whiteboard-zoom-in').click()
		await expect.poll(parseZoomPct).toBeGreaterThan(beforeBtnZoom)
		await page.getByTestId('whiteboard-zoom-out').click()
		await page.keyboard.press('f')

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
