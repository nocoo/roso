import { expect, test, waitForBoot } from './support.ts'

async function mcpCall(
	origin: string,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const res = await fetch(`${origin}/mcp`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name, arguments: args },
		}),
	})
	expect(res.ok).toBe(true)
	const json = (await res.json()) as {
		error?: { code: number; message: string }
		result?: { content?: Array<{ text: string }>; isError?: boolean }
	}
	expect(json.error).toBeUndefined()
	expect(json.result?.isError).not.toBe(true)
	return JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
}

test.describe('Actions Full-Width Layout & Per-Meeting Batch Complete / Dismiss', () => {
	test('uses full-width split layout and supports per-meeting complete-all, dismiss-all, and restore', async ({
		page,
		isolatedServer,
	}) => {
		const m1 = (await mcpCall(isolatedServer.origin, 'upsert_meeting', {
			externalKey: 'cal:e2e-actions-1',
			title: '架构评审复盘',
			status: 'completed',
			seriesName: 'Architecture Sync',
		})) as { meeting: { id: string } }
		await mcpCall(isolatedServer.origin, 'put_notes', {
			meetingId: m1.meeting.id,
			ifMatchRevision: 0,
			overview: 'Reviewed architecture milestones',
			decisions: ['Adopt split triage layout'],
			actions: [
				{ id: 'a1-1', text: 'Verify API contract', owner: 'Alice', done: false },
				{ id: 'a1-2', text: 'Update rollout checklist', owner: 'Bob', done: false },
				{ id: 'a1-3', text: 'Close migration ticket', owner: 'Alice', done: false },
			],
		})

		const m2 = (await mcpCall(isolatedServer.origin, 'upsert_meeting', {
			externalKey: 'cal:e2e-actions-2',
			title: '行业播客学习记录',
			status: 'completed',
			seriesName: 'Podcast Notes',
		})) as { meeting: { id: string } }
		await mcpCall(isolatedServer.origin, 'put_notes', {
			meetingId: m2.meeting.id,
			ifMatchRevision: 0,
			overview: 'Podcast takeaway summary',
			decisions: [],
			actions: [
				{ id: 'a2-1', text: 'Noisy podcast follow-up 1', done: false },
				{ id: 'a2-2', text: 'Noisy podcast follow-up 2', done: false },
			],
		})

		await waitForBoot(page)

		await page
			.getByRole('navigation', { name: '主导航' })
			.getByRole('button', { name: /行动待办/ })
			.click()
		await expect(page).toHaveURL(/\/actions$/)
		await expect(page.getByTestId('actions-view')).toBeVisible()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(2)
		await expect(page.getByTestId('action-row')).toHaveCount(5)

		// Verify full-width split layout fills the view horizontally (no narrow max-w-4xl right gap)
		const viewBox = await page.getByTestId('actions-view').boundingBox()
		const gridBox = await page.getByTestId('actions-split-grid').boundingBox()
		const indexBox = await page.getByTestId('actions-meeting-index').boundingBox()
		const paneBox = await page.getByTestId('actions-list-pane').boundingBox()
		expect(viewBox && gridBox && indexBox && paneBox).toBeTruthy()
		if (viewBox && gridBox && indexBox && paneBox) {
			expect(gridBox.width).toBeGreaterThanOrEqual(viewBox.width - 4)
			// Side-by-side split on desktop viewport
			expect(paneBox.x).toBeGreaterThan(indexBox.x + indexBox.width - 2)
			expect(paneBox.x + paneBox.width).toBeGreaterThanOrEqual(viewBox.x + viewBox.width - 8)
		}

		// Left meeting index filters to a single meeting and toggles back to all
		await page.getByTestId('actions-index-item').filter({ hasText: '架构评审复盘' }).click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(1)
		await expect(page.getByTestId('action-row')).toHaveCount(3)
		await page.getByTestId('actions-index-all').click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(2)

		// Batch dismiss all open actions for Podcast meeting -> disappears from Open immediately
		const podcastGroup = page
			.getByTestId('action-meeting-group')
			.filter({ hasText: '行业播客学习记录' })
		await podcastGroup.getByTestId('meeting-actions-dismiss-all').click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(1)
		await expect(page.getByTestId('action-row')).toHaveCount(3)

		// Switch to Dismissed tab -> verify 2 dismissed actions appear and can be restored in batch
		await page.getByRole('radio', { name: '已忽略' }).click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(1)
		await expect(page.getByTestId('action-row')).toHaveCount(2)
		await page.getByTestId('meeting-actions-restore-all').click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(0)

		// Back to Open -> both meetings present again; batch complete Architecture Sync
		await page.getByRole('radio', { name: '未完成' }).click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(2)
		const archGroup = page.getByTestId('action-meeting-group').filter({ hasText: '架构评审复盘' })
		await archGroup.getByTestId('meeting-actions-complete-all').click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(1)
		await expect(page.getByTestId('action-row')).toHaveCount(2)

		// Verify Done tab has all 3 completed Architecture Sync items
		await page.getByRole('radio', { name: '已完成' }).click()
		await expect(page.getByTestId('action-meeting-group')).toHaveCount(1)
		await expect(page.getByTestId('action-row')).toHaveCount(3)
	})
})
