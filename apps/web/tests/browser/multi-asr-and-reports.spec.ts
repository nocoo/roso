import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Review Multi-Model Secondary ASR & External Deep Reports', () => {
	test('renders lazy-fetched external verified reports and deletes via CAS', async ({
		page,
		isolatedServer,
	}) => {
		const meeting = await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '外部深报验证会议',
		})

		// External agent writes a verified deep report via stateless substrate REST API
		const putRes = await fetch(
			`${isolatedServer.origin}/api/meetings/${meeting.id}/documents/workiq-deep-report`,
			{
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					kind: 'report',
					title: 'WorkIQ 外部核实深度报告',
					source: 'workiq-agent',
					content: '## 关键核实结论\n\n- 架构边界已确认：**Rosō 专注会议基座**。',
				}),
			},
		)
		expect(putRes.ok).toBe(true)

		await waitForBoot(page)
		await page.getByRole('button', { name: '打开复盘' }).click()

		// Report summary card appears without body initially (lazy fetch)
		const section = page.getByTestId('external-reports-section')
		await expect(section).toBeVisible()
		await expect(section.getByText('WorkIQ 外部核实深度报告')).toBeVisible()
		await expect(section.getByText('workiq-agent')).toBeVisible()
		await expect(section.getByText('rev 1')).toBeVisible()
		await expect(page.getByTestId('external-report-body-workiq-deep-report')).toHaveCount(0)

		// Click to expand -> lazy fetches & renders sanitized Markdown
		await page.getByTestId('external-report-toggle-workiq-deep-report').click()
		const body = page.getByTestId('external-report-body-workiq-deep-report')
		await expect(body).toBeVisible()
		await expect(body.getByText('Rosō 专注会议基座')).toBeVisible()

		// Delete via CAS button -> card disappears and API returns 404
		await page.getByTestId('external-report-delete-workiq-deep-report').click()
		await expect(section).toHaveCount(0)
		const checkDeleted = await fetch(
			`${isolatedServer.origin}/api/meetings/${meeting.id}/documents/workiq-deep-report`,
		)
		expect(checkDeleted.status).toBe(404)
	})

	test('runs Multi-ASR secondary compute, saves diff doc, fuses, handles 409 stale CAS retry, and updates transcript', async ({
		page,
		isolatedServer,
	}) => {
		const meeting = await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '多模型二次转录验收会',
		})

		await waitForBoot(page)
		await page.getByRole('button', { name: '打开复盘' }).click()

		// Open Multi-ASR dialog from Transcript tab
		await page.getByRole('radio', { name: '逐字稿' }).click()
		await page.getByTestId('review-open-multi-asr').click()

		const dialog = page.getByTestId('multi-asr-dialog')
		await expect(dialog).toBeVisible()
		await expect(dialog.getByText('16kHz WAV')).toBeVisible()

		// Run selected secondary ASR engines (stateless compute)
		await dialog.getByTestId('multi-asr-run-btn').click()
		await expect(dialog.getByTestId('multi-asr-result-kiwy')).toBeVisible({ timeout: 10_000 })
		await expect(dialog.getByTestId('multi-asr-apply-kiwy')).toBeVisible({ timeout: 10_000 })

		// Save bounded diff doc (asr-diff-latest) and confirm persistence
		await dialog.getByTestId('multi-asr-save-diff-btn').click()
		await expect
			.poll(async () => {
				const res = await fetch(
					`${isolatedServer.origin}/api/meetings/${meeting.id}/documents/asr-diff-latest`,
				)
				return res.status
			})
			.toBe(200)

		// Run stateless AI fusion & inspect preview
		await dialog.getByTestId('multi-asr-fuse-btn').click()
		await expect(dialog.getByTestId('multi-asr-fused-preview')).toBeVisible({ timeout: 10_000 })

		// Simulate concurrent external transcript edit so modal's pinned revision triggers 409 CAS
		const txRes = await fetch(`${isolatedServer.origin}/api/meetings/${meeting.id}/transcript`)
		const txData = (await txRes.json()) as { revision: number }
		const patchRes = await fetch(`${isolatedServer.origin}/api/meetings/${meeting.id}/transcript`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				ifMatchRevision: txData.revision,
				ops: [
					{
						op: 'insert_turn',
						turn: {
							id: 'ext-concurrent-1',
							track: 'mic',
							speaker: '我',
							text: 'Concurrent external edit',
							startMs: 50,
							endMs: 120,
						},
					},
				],
			}),
		})
		expect(patchRes.ok).toBe(true)

		// Attempt to apply fused transcript with stale pinned revision -> surfaces CAS conflict banner
		await dialog.getByTestId('multi-asr-apply-fused-btn').click()
		await expect(dialog.getByTestId('multi-asr-stale-banner')).toBeVisible()

		// Refresh pinned revision and retry -> succeeds and closes dialog cleanly
		await dialog.getByTestId('multi-asr-refresh-retry-btn').click()
		await expect(dialog).toHaveCount(0)

		// Verify transcript revision incremented cleanly and mic concurrent turn survived
		const afterTxRes = await fetch(`${isolatedServer.origin}/api/meetings/${meeting.id}/transcript`)
		const afterTx = (await afterTxRes.json()) as {
			revision: number
			turns: Array<{ id: string; track: string }>
		}
		expect(afterTx.revision).toBeGreaterThan(txData.revision + 1)
		expect(afterTx.turns.some((t) => t.id === 'ext-concurrent-1')).toBe(true)
	})
})
