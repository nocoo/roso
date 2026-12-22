import type { MeetingDetail } from '../../src/shared/types.ts'
import { expect, test, waitForBoot } from './support.ts'

const FORBIDDEN_INTERNAL_NLE_TOKENS = [
	'low_margin',
	'short_span',
	'uncovered',
	'no_punct',
	'cut.auto',
	'cut.ai',
	'cut.user',
	'take.asr',
	'transcriptRevision',
	'pcmSha256',
]

async function assertZeroInternalNleLeakage(page: import('@playwright/test').Page): Promise<void> {
	const visibleText = await page.evaluate(() => document.body.innerText)
	for (const token of FORBIDDEN_INTERNAL_NLE_TOKENS) {
		expect(visibleText, `Internal NLE token "${token}" must never leak into user UI`).not.toContain(
			token,
		)
	}
}

test.describe('NLE Timeline: live tail stability, zero diagnostic leakage, and localized re-ASR takes', () => {
	test('keeps committed live transcript rows mounted across async enrichments, supports live speaker override, and hides internal NLE metadata', async ({
		page,
	}) => {
		const pageErrors: string[] = []
		page.on('pageerror', (err) => pageErrors.push(err.message))

		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.getByText('录制中').first()).toBeVisible()

		// Wait for at least two committed turns to arrive
		const turnLocator = page.locator('article.roso-turn')
		await expect
			.poll(async () => turnLocator.count(), { timeout: 12_000 })
			.toBeGreaterThanOrEqual(2)

		// Capture stable DOM element reference of the first committed turn before triggering async translation enrichment
		const firstTurnId = await turnLocator.first().getAttribute('data-turn-id')
		expect(firstTurnId).toBeTruthy()
		await page.evaluate((tid) => {
			const el = document.querySelector(`article.roso-turn[data-turn-id="${tid}"]`)
			if (el) {
				;(window as unknown as Record<string, unknown>).__rosoStableTurnEl = el
			}
		}, firstTurnId)

		// Enable live translation so async turns_enriched / transcript_updated events stream into the active NLE view
		const stage = page.locator('.roso-live-stage')
		const trTrigger = stage.getByTestId('translation-settings-trigger')
		await trTrigger.click()
		await page.getByRole('switch', { name: '开启实时翻译' }).click()
		await page.getByRole('button', { name: '完成' }).click()
		await expect(page.locator('.roso-translation').first()).toBeVisible({ timeout: 10_000 })

		// Surviving committed row must keep its exact DOM node (no flicker/remount on async enrichments)
		const sameDomNode = await page.evaluate((tid) => {
			const current = document.querySelector(`article.roso-turn[data-turn-id="${tid}"]`)
			const saved = (window as unknown as Record<string, unknown>).__rosoStableTurnEl
			return Boolean(current && saved && current === saved)
		}, firstTurnId)
		expect(sameDomNode).toBe(true)

		// Live speaker override (cut.user lane) via delegated speaker popover
		await turnLocator.first().getByTestId('transcript-speaker-chip').click()
		const assignInput = page.getByTestId('speaker-assign-input')
		await expect(assignInput).toBeVisible()
		await assignInput.fill('Alice Lin')
		await page.keyboard.press('Enter')
		await expect(turnLocator.first()).toContainText('Alice Lin', { timeout: 8_000 })

		// Ensure zero internal NLE diagnostics (confidence, lane names, flags) leak into live DOM
		await assertZeroInternalNleLeakage(page)

		// End and save meeting cleanly into Review view
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '结束并成稿' }).click()
		await expect(page.getByTestId('review-insights-bar')).toBeVisible({ timeout: 15_000 })
		await assertZeroInternalNleLeakage(page)
		expect(pageErrors).toEqual([])
	})

	test('verifies post-meeting localized re-ASR preview/apply, optimistic locking, citation fence, and NLE persistence in Review UI', async ({
		page,
		isolatedServer,
	}) => {
		const pageErrors: string[] = []
		page.on('pageerror', (err) => pageErrors.push(err.message))

		const origin = isolatedServer.origin
		// Seed a meeting with enough PCM chunks so we have both workspace-cited and uncited turns
		const createRes = await fetch(`${origin}/api/meetings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				title: 'NLE 非破坏时间轴复盘测试',
				scene: '技术评审',
				mode: 'dual',
				agenda: '验证局部重转录、引用围栏与说话人覆盖持久化',
			}),
		})
		expect(createRes.ok).toBe(true)
		const { meeting: created } = (await createRes.json()) as { meeting: MeetingDetail }
		expect((await fetch(`${origin}/api/meetings/${created.id}/start`, { method: 'POST' })).ok).toBe(
			true,
		)
		const tone = Buffer.alloc(32000 * 2) // 2.0s per chunk at 16kHz
		for (let i = 0; i < 32000; i++) {
			tone.writeInt16LE(Math.round(Math.sin(i * 0.15) * 6000), i * 2)
		}
		const pcmBase64 = tone.toString('base64')
		// Ingest 16.0s per track so mock turns (e.g. 12.0s..13.2s) sit strictly inside verified WAV bounds
		for (let i = 0; i < 8; i++) {
			await fetch(`${origin}/api/meetings/${created.id}/ingest-pcm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ track: 'mic', pcmBase64 }),
			})
			await fetch(`${origin}/api/meetings/${created.id}/ingest-pcm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ track: 'remote', pcmBase64 }),
			})
		}
		// Wait briefly for mock live STT to commit at least 4 turns across both tracks
		await expect
			.poll(
				async () => {
					const r = await fetch(`${origin}/api/meetings/${created.id}`)
					const d = (await r.json()) as { meeting: MeetingDetail }
					return d.meeting.turns.length
				},
				{ timeout: 10_000 },
			)
			.toBeGreaterThanOrEqual(4)

		const endRes = await fetch(`${origin}/api/meetings/${created.id}/end`, { method: 'POST' })
		expect(endRes.ok).toBe(true)
		const seeded = ((await endRes.json()) as { meeting: MeetingDetail }).meeting

		// Fetch canonical detail from daemon to inspect persisted turns & revision
		const detailRes = await fetch(`${origin}/api/meetings/${seeded.id}`)
		expect(detailRes.ok).toBe(true)
		const { meeting } = (await detailRes.json()) as { meeting: MeetingDetail }
		const protectedTurn = meeting.turns.find((t) => t.refined)
		const editableTurns = meeting.turns.filter((t) => !t.refined)
		expect(editableTurns.length).toBeGreaterThanOrEqual(2)
		const targetTurn = editableTurns[0]
		const fencedTurn = editableTurns[1]
		if (!targetTurn || !fencedTurn) {
			throw new Error('Expected at least 2 unrefined editable turns')
		}

		// Open Review view for the seeded meeting directly and switch to Transcript tab
		await waitForBoot(page)
		await page.goto(`/review/${seeded.id}`)
		await expect(page.getByTestId('review-insights-bar')).toBeVisible({ timeout: 10_000 })
		await page.getByRole('radio', { name: '逐字稿' }).click()
		await expect(page.locator(`article.roso-turn[data-turn-id="${targetTurn.id}"]`)).toBeVisible()
		await assertZeroInternalNleLeakage(page)

		// 0. Refined (text.user-protected) turn is rejected with 409 PROTECTED_ROW
		if (protectedTurn) {
			const protectedRes = await fetch(
				`${origin}/api/meetings/${seeded.id}/turns/${protectedTurn.id}/retranscribe/preview`,
				{ method: 'POST' },
			)
			expect(protectedRes.status).toBe(409)
			const protectedBody = (await protectedRes.json()) as { ok: false; error: string }
			expect(protectedBody.error).toBe('PROTECTED_ROW')
		}

		// 1. Preview localized take.asr on targetTurn
		const previewRes = await fetch(
			`${origin}/api/meetings/${seeded.id}/turns/${targetTurn.id}/retranscribe/preview`,
			{ method: 'POST' },
		)
		expect(previewRes.status).toBe(200)
		const preview = (await previewRes.json()) as {
			ok: true
			previewId: string
			expectedRevision: number
			originalText: string
			previewText: string
		}
		expect(preview.ok).toBe(true)
		expect(preview.previewId).toBeTruthy()
		expect(preview.previewText).toContain('SQLite')

		// 2. Stale revision must fail with HTTP 409 STALE_REVISION
		const staleApplyRes = await fetch(
			`${origin}/api/meetings/${seeded.id}/turns/${targetTurn.id}/retranscribe/apply`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					previewId: preview.previewId,
					expectedRevision: preview.expectedRevision + 99,
				}),
			},
		)
		expect(staleApplyRes.status).toBe(409)

		// 3. Apply localized take.asr with exact revision -> updates live Review DOM over WebSocket
		const applyRes = await fetch(
			`${origin}/api/meetings/${seeded.id}/turns/${targetTurn.id}/retranscribe/apply`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					previewId: preview.previewId,
					expectedRevision: preview.expectedRevision,
				}),
			},
		)
		expect(applyRes.status).toBe(200)
		const applied = (await applyRes.json()) as {
			ok: true
			revision: number
			turns: MeetingDetail['turns']
		}
		expect(applied.ok).toBe(true)
		expect(applied.revision).toBe(preview.expectedRevision + 1)

		await expect(page.locator(`article.roso-turn[data-turn-id="${targetTurn.id}"]`)).toContainText(
			'zero-secret Entra auth is verified',
			{ timeout: 8_000 },
		)

		// 4. Replaying a consumed previewId must return HTTP 404
		const replayApplyRes = await fetch(
			`${origin}/api/meetings/${seeded.id}/turns/${targetTurn.id}/retranscribe/apply`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					previewId: preview.previewId,
					expectedRevision: preview.expectedRevision,
				}),
			},
		)
		expect(replayApplyRes.status).toBe(404)

		// 5. Add user annotation on fencedTurn -> citation fence must block re-ASR with 409 FENCED_TURN_PROTECTED
		const annRes = await fetch(`${origin}/api/meetings/${seeded.id}/annotations`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				scope: 'transcript',
				targetId: fencedTurn.id,
				quote: fencedTurn.text.slice(0, 40),
				note: '关键架构决定，锁定此条记录',
			}),
		})
		expect(annRes.status).toBe(201)

		const fencedPreviewRes = await fetch(
			`${origin}/api/meetings/${seeded.id}/turns/${fencedTurn.id}/retranscribe/preview`,
			{ method: 'POST' },
		)
		expect(fencedPreviewRes.status).toBe(409)
		const fencedBody = (await fencedPreviewRes.json()) as { ok: false; error: string }
		expect(fencedBody.error).toBe('FENCED_TURN_PROTECTED')

		// 6. Apply cut.user speaker override on targetTurn, reload Review page, and verify both take.asr & cut.user persist
		const overrideRes = await fetch(`${origin}/api/meetings/${seeded.id}/speaker-override`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				track: targetTurn.track,
				currentSpeaker: targetTurn.speaker,
				targetSpeaker: 'Grace Chen',
				scope: 'single_turn',
				turnId: targetTurn.id,
			}),
		})
		expect(overrideRes.status).toBe(200)

		await page.reload()
		await expect(page.getByTestId('review-insights-bar')).toBeVisible({ timeout: 10_000 })
		await page.getByRole('radio', { name: '逐字稿' }).click()
		const persistedTurn = page.locator(`article.roso-turn[data-turn-id="${targetTurn.id}"]`)
		await expect(persistedTurn).toContainText('Grace Chen')
		await expect(persistedTurn).toContainText('zero-secret Entra auth is verified')
		await assertZeroInternalNleLeakage(page)
		expect(pageErrors).toEqual([])
	})

	test('preserves scroll offset within 1px under virtualized stress and leaks zero internal NLE diagnostics', async ({
		page,
	}) => {
		const pageErrors: string[] = []
		page.on('pageerror', (err) => pageErrors.push(err.message))

		await page.route('**/api/**', (route) => route.abort())
		await page.goto('/?offline=1&stress=2000')
		await expect(page.getByTestId('standalone-offline-badge')).toBeVisible()
		await expect(page.getByText('2000 条')).toBeVisible()
		await expect(page.locator('article.roso-turn').first()).toBeVisible()

		const scroller = page.getByTestId('virtual-transcript-live')
		await expect(scroller).toBeVisible()
		// Wait until initial auto-scroll-to-bottom has settled on the 2,000-turn virtual viewport
		await expect
			.poll(
				async () =>
					scroller.evaluate((el) => el.scrollHeight > el.clientHeight * 4 && el.scrollTop > 0),
				{
					timeout: 10_000,
				},
			)
			.toBe(true)

		// Scroll up to mid-transcript and measure drift across 1.2s of live stress ticks
		const targetScrollTop = await scroller.evaluate((el) => {
			el.scrollTop = Math.floor(el.scrollHeight * 0.4)
			return el.scrollTop
		})
		await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()

		await page.waitForTimeout(1_200)
		const afterScrollTop = await scroller.evaluate((el) => el.scrollTop)
		expect(Math.abs(afterScrollTop - targetScrollTop)).toBeLessThanOrEqual(1)

		await assertZeroInternalNleLeakage(page)
		expect(pageErrors).toEqual([])
	})
})
