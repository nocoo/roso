import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Standalone Vault AI Page', () => {
	test('supports scoped multi-turn Q&A, tool retrieval trace, persistence across reload, citation jump, and thread management', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, {
			title: '边缘网关架构评审',
			finalTitle: '边缘网关架构评审',
			scene: '技术评审',
		})
		await seedCompletedMeeting(isolatedServer.origin, {
			title: 'Q4 交付节奏周会',
			finalTitle: 'Q4 交付节奏周会',
			scene: '周会',
		})

		await waitForBoot(page)
		await expect(page.getByRole('heading', { name: '会议记录' })).toBeVisible()

		// Navigate to standalone Vault AI page from sidebar
		await page.getByRole('button', { name: '知识库 AI' }).first().click()
		await expect(page.getByTestId('vault-ai-view')).toBeVisible()
		await expect(page).toHaveURL(/\/vault-ai/)

		// Switch analysis mode and inspect scope panel
		await page.getByRole('radio', { name: '待办追踪' }).click()
		await page.getByTestId('vault-ai-scope-toggle').click()
		await expect(page.getByTestId('vault-ai-scope-panel')).toBeVisible()

		// Send first question and verify assistant reply + tool retrieval trace + citations
		await page.getByTestId('vault-ai-composer').fill('汇总所有未完成行动项和核心决议')
		await page.getByTestId('vault-ai-send-btn').click()
		await expect(page.getByTestId('vault-ai-assistant-message')).toHaveCount(1, { timeout: 10_000 })
		await expect(page.getByTestId('vault-ai-trace-toggle').first()).toBeVisible()
		await page.getByTestId('vault-ai-trace-toggle').first().click()
		await expect(page.getByTestId('vault-ai-citation-btn').first()).toBeVisible()

		// Multi-turn follow-up in the same thread
		await page.getByTestId('vault-ai-composer').fill('再对比一下这两场会议的风险点')
		await page.getByTestId('vault-ai-send-btn').click()
		await expect(page.getByTestId('vault-ai-assistant-message')).toHaveCount(2, { timeout: 10_000 })
		await expect(page.getByTestId('vault-ai-thread-item')).toHaveCount(1)

		// Reload page and confirm full conversation history is persisted in SQLite
		await page.reload()
		await expect(page.getByTestId('vault-ai-view')).toBeVisible()
		await expect(page.getByTestId('vault-ai-assistant-message')).toHaveCount(2, { timeout: 10_000 })

		// Regenerate last assistant response
		await page.getByTestId('vault-ai-regenerate-btn').last().click()
		await expect(page.getByText('已重新生成回答')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByTestId('vault-ai-assistant-message')).toHaveCount(2)

		// Click a citation pill to jump directly into Review
		await page.getByTestId('vault-ai-citation-btn').first().click()
		await expect(page).toHaveURL(/\/review\//)

		// Return to Meetings library, multi-select 1 meeting, and launch scoped Vault AI analysis
		await page.getByRole('button', { name: '会议记录', exact: true }).click()
		await page.getByRole('button', { name: '批量选择' }).click()
		await page.getByRole('checkbox', { name: '选择 边缘网关架构评审' }).click()
		await page.getByTestId('batch-vault-ai-btn').click()
		await expect(page.getByTestId('vault-ai-view')).toBeVisible()
		await expect(page.getByTestId('vault-ai-thread-item')).toHaveCount(2)
		await expect(page.getByTestId('vault-ai-pick-meetings-btn')).toContainText('已指定 1 场会议')

		// Delete the newly created thread from thread actions menu
		const firstItem = page.getByTestId('vault-ai-thread-item').first()
		await firstItem.getByRole('button', { name: '对话操作' }).click()
		await page.getByRole('menuitem', { name: '删除对话' }).click()
		await page.getByRole('button', { name: '删除', exact: true }).click()
		await expect(page.getByTestId('vault-ai-thread-item')).toHaveCount(1)
	})

	test('queries scheduled calendar meetings via query_schedule tool and jumps pre-meeting citations to Upcoming calendar', async ({
		page,
		isolatedServer,
	}) => {
		const start = new Date()
		start.setHours(15, 0, 0, 0)
		const end = new Date(start.getTime() + 45 * 60_000)

		const createRes = await fetch(`${isolatedServer.origin}/api/meetings/upsert`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				externalKey: 'cal:vault-ai-sched-1',
				title: 'Silvermoon 架构规划日程',
				scene: '技术评审',
				agenda: '确定 Silvermoon 里程碑与负责人',
				scheduledStartAt: start.toISOString(),
				scheduledEndAt: end.toISOString(),
				attendance: 'attending',
				attendees: [{ name: 'Qihong Wang', title: 'Principal EM' }],
			}),
		})
		expect(createRes.ok).toBeTruthy()

		await waitForBoot(page)
		await page.getByRole('button', { name: '知识库 AI' }).first().click()
		await expect(page.getByTestId('vault-ai-view')).toBeVisible()

		await page.getByTestId('vault-ai-composer').fill('查询今天和本周的待开日程有哪些需要准备？')
		await page.getByTestId('vault-ai-send-btn').click()
		await expect(page.getByTestId('vault-ai-assistant-message')).toHaveCount(1, { timeout: 10_000 })

		// Tool trace shows schedule query step
		const traceToggle = page.getByTestId('vault-ai-trace-toggle').first()
		await expect(traceToggle).toBeVisible()
		await traceToggle.click()
		await expect(page.getByTestId('vault-ai-view')).toContainText('查询日程')

		// Clicking the upcoming scheduled meeting citation opens Upcoming calendar with it selected
		const schedCitation = page
			.getByTestId('vault-ai-citation-btn')
			.filter({ hasText: 'Silvermoon 架构规划日程' })
			.first()
		await expect(schedCitation).toBeVisible()
		await schedCitation.click()
		await expect(page).toHaveURL(/\/upcoming$/)
		await expect(page.getByTestId('upcoming-inspector')).toContainText('Silvermoon 架构规划日程')
	})
})
