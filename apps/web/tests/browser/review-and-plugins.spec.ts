import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Post-meeting Review, audio replay, notes refinement, and single-meeting plugins', () => {
	test('completes live meeting into Review with auto-tag, edits title/actions/notes/metadata, and switches audio tracks', async ({
		page,
		isolatedServer,
	}) => {
		// Create a tag first so AI post-meeting synthesis auto-matches it
		await fetch(`${isolatedServer.origin}/api/tags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '架构评审', color: 'blue' }),
		})

		await waitForBoot(page)

		// Record & finish a real live meeting into Review
		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '新建系列' }).click()
		await page.getByLabel('新系列名称').fill('双周架构例会')
		await page.getByRole('button', { name: '确认创建系列' }).click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 10_000 })

		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '结束并成稿' }).click()

		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('Rosō 双库存储与双擎转录评审定稿').first()).toBeVisible()

		// Rename completed meeting title in Review header
		await page.getByRole('button', { name: '修改会议标题' }).click()
		await page.getByLabel('编辑会议标题').fill('E2E 复盘定稿标题')
		await page.getByRole('button', { name: '保存标题' }).click()
		await expect(page.getByText('E2E 复盘定稿标题').first()).toBeVisible()

		// Verify auto-tagged toggle is pressed in Series & Tags card
		await expect(page.getByRole('button', { name: '架构评审' })).toHaveAttribute(
			'aria-pressed',
			'true',
		)

		// Toggle first Action Item in Review notes and confirm persistence
		const actionCheckbox = page.locator('[data-target="notes:actions"] [role="checkbox"]').first()
		await expect(actionCheckbox).toBeVisible()
		await actionCheckbox.click()
		await expect(actionCheckbox).toHaveAttribute('aria-checked', 'true')

		// Submit post-meeting note refinement annotation
		await page.getByRole('button', { name: '批注纪要' }).click()
		await page.getByRole('textbox', { name: '批注' }).fill('补充一条关于本地隔离端口的结论')
		await page.getByRole('button', { name: '提交批注' }).click()
		await expect(page.getByText('已提交 AI 精修 notes.md')).toBeVisible()

		// Switch audio tracks (mic <-> remote) and seek via chapter button & Transcript tab
		await expect(page.getByText('mic.wav · remote.wav')).toBeVisible()
		await page.getByRole('radio', { name: '远端' }).click()
		await page.getByRole('radio', { name: '我' }).click()

		await page.getByRole('radio', { name: '逐字稿' }).click()
		await expect(page.locator('article.roso-turn').first()).toBeVisible()
		await page.locator('article.roso-turn button').first().click()

		// Resume the completed meeting from Review header, continue recording, and finish again
		const priorTurnCount = await page.locator('article.roso-turn').count()
		await page.getByRole('button', { name: '继续录制' }).click()
		await expect(page.getByRole('button', { name: '结束', exact: true })).toBeVisible({
			timeout: 10_000,
		})
		await expect
			.poll(() => page.locator('article.roso-turn').count(), { timeout: 10_000 })
			.toBeGreaterThan(priorTurnCount)

		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '结束并成稿' }).click()
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible({ timeout: 10_000 })
	})

	test('runs single-meeting PPTX & follow-up email plugins, previews slides, reveals artifact, and applies note suggestion', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '插件交付物验收会',
		})

		await waitForBoot(page)
		await expect(page).toHaveTitle(/会议记录 — Rosō/)
		await page.getByRole('button', { name: '打开复盘' }).click()
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible()
		await expect(page).toHaveTitle(/插件交付物验收会 · 会议复盘 — Rosō/)

		// Artifacts tab shows Deliverables Studio and empty state initially
		await page.getByRole('radio', { name: '产物' }).click()
		await expect(page.getByTestId('deliverables-studio')).toBeVisible()
		await expect(page.getByText('尚未生成交付产物')).toBeVisible()

		// Run PPTX plugin directly from Deliverables Studio card
		await page
			.getByTestId('deliverables-studio')
			.getByRole('button', { name: /演示文稿 \(PPTX\)/ })
			.click()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await expect(page.getByText(/\.pptx/).first()).toBeVisible()

		// Slide pagination inside modal
		const dialog = page.getByRole('dialog')
		const nextSlide = dialog.getByRole('button', { name: '下一页' })
		if (await nextSlide.isEnabled()) {
			await nextSlide.click()
			await expect(dialog.getByText(/^02 \//)).toBeVisible()
			await dialog.getByRole('button', { name: '上一页' }).click()
			await expect(dialog.getByText(/^01 \//)).toBeVisible()
		}

		await page.getByRole('button', { name: '完成' }).click()

		// Reveal local artifact from Artifacts tab
		await expect(page.getByRole('radio', { name: /产物 · 1/ })).toBeVisible()
		await page.getByRole('button', { name: '定位本地文件' }).first().click()
		await expect(page.getByText(/本地路径：/)).toBeVisible()

		// Run Follow-up Email plugin from unified Export & Build menu
		await page.getByTestId('review-export-menu').click()
		await page.getByRole('menuitem', { name: '跟进邮件' }).click()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await page.getByRole('button', { name: '完成' }).click()
		await expect(page.getByRole('radio', { name: /产物 · 2/ })).toBeVisible()

		// Run PDF Report plugin directly from Deliverables Studio card
		await page
			.getByTestId('deliverables-studio')
			.getByRole('button', { name: /PDF 会议报告/ })
			.click()
		await page.getByRole('button', { name: '运行' }).click()
		await expect(page.getByRole('button', { name: '完成' })).toBeVisible({ timeout: 15_000 })
		await expect(page.getByText(/\.pdf/).first()).toBeVisible()
		await page.getByRole('button', { name: '完成' }).click()
		await expect(page.getByRole('radio', { name: /产物 · 3/ })).toBeVisible()

		// Run Export Document plugin ("导出文档") with modular selection, height-capped dialog & live in-dialog preview
		await page
			.getByTestId('deliverables-studio')
			.getByRole('button', { name: /导出文档/ })
			.click()
		const exportDialog = page.getByRole('dialog', { name: '导出文档' })
		await expect(exportDialog).toBeVisible()
		await expect(exportDialog.getByRole('checkbox', { name: '元数据（必备）' })).toBeDisabled()
		await expect(exportDialog.getByRole('checkbox', { name: '元数据（必备）' })).toBeChecked()
		await expect(exportDialog.getByRole('switch', { name: '显示时间戳' })).toBeChecked()
		await expect(exportDialog.getByRole('switch', { name: '开头包含 AI 总结' })).toBeChecked()
		await expect
			.poll(async () => {
				const modalBodyBox = await exportDialog.getByTestId('plugin-modal-body').boundingBox()
				const modulesCardBox = await exportDialog.getByTestId('export-modules-card').boundingBox()
				if (!modalBodyBox || !modulesCardBox) return -1
				return modulesCardBox.x - modalBodyBox.x
			})
			.toBeGreaterThanOrEqual(4)
		await exportDialog.getByRole('checkbox', { name: '风险与待确认' }).click()
		await exportDialog.getByRole('button', { name: '导出文档' }).click()
		await expect(exportDialog.getByRole('button', { name: '完成' })).toBeVisible({
			timeout: 20_000,
		})
		await expect(exportDialog.getByTestId('doc-preview-iframe')).toBeVisible()
		const dialogBox = await exportDialog.boundingBox()
		const viewport = page.viewportSize()
		expect(dialogBox).not.toBeNull()
		expect(viewport).not.toBeNull()
		if (dialogBox && viewport) {
			expect(dialogBox.height).toBeLessThanOrEqual(viewport.height * 0.88)
		}
		await exportDialog.getByRole('radio', { name: 'Markdown' }).click()
		await expect(
			exportDialog.getByRole('heading', { name: /AI 摘要|会议总览|会议逐字稿/ }).first(),
		).toBeVisible()
		await exportDialog.getByRole('button', { name: '调整选项' }).click()
		await expect(exportDialog.getByTestId('export-modules-card')).toBeVisible()
		await exportDialog.getByRole('button', { name: '取消' }).click()
		await expect(page.getByRole('radio', { name: /产物 · 4/ })).toBeVisible()

		// If plugin produced a note-suggestion card, verify one-click "交由 AI 修改" works
		const applySuggestionBtn = page.getByRole('button', { name: '交由 AI 修改' }).first()
		if (await applySuggestionBtn.isVisible()) {
			await applySuggestionBtn.click()
			await expect(page.getByText('已交由 AI 执行修订建议')).toBeVisible()
		}

		// Open Follow-up meeting modal from unified Export & Build menu
		await page.getByTestId('review-export-menu').click()
		await page.getByRole('menuitem', { name: '新建关联会议' }).click()
		await expect(page.getByRole('dialog', { name: '新建会议' })).toBeVisible()
		await page.getByRole('button', { name: '取消' }).click()

		// Review Insights Bar, AI Rewrite Notes, and Post-Meeting AI Copilot
		await expect(page.getByTestId('review-insights-bar')).toBeVisible()
		await page.getByRole('radio', { name: '纪要' }).click()
		await page.getByTestId('review-regenerate-notes').click()
		await page.getByRole('menuitem', { name: '高管一页纸摘要' }).click()
		await expect(page.getByText('AI 已重新生成终版纪要')).toBeVisible({ timeout: 10_000 })

		await page.getByRole('radio', { name: 'Rosō AI' }).click()
		await expect(page.getByTestId('review-copilot-panel')).toBeVisible()
		await page.getByRole('textbox', { name: '向 Rosō AI 提问' }).fill('总结关键结论')
		await page.getByRole('button', { name: '发送' }).click()
		await expect(page.getByRole('button', { name: '写入纪要' }).first()).toBeVisible({
			timeout: 10_000,
		})

		// Verify cross-meeting Actions page aggregates this meeting's actions, toggles done, and jumps back to Review
		await page.getByRole('button', { name: /行动待办/ }).click()
		await expect(page).toHaveURL(/\/actions$/)
		await expect(page.getByTestId('actions-view')).toBeVisible()
		const firstActionRow = page.getByTestId('action-row').first()
		await expect(firstActionRow).toBeVisible()
		await firstActionRow.getByRole('checkbox').click()
		await expect(page.getByText('已标记为完成')).toBeVisible()
		await page.getByRole('radio', { name: '已完成' }).click()
		await expect(page.getByTestId('action-row').first()).toBeVisible()
		await page.getByRole('button', { name: '查看复盘' }).first().click()
		await expect(page).toHaveURL(/\/review\//)

		// Return to Meetings library and verify Vault KPI strip + navigation to standalone Vault AI page
		await page.getByRole('button', { name: '会议记录', exact: true }).click()
		await expect(page.getByTestId('vault-kpi-strip')).toBeVisible()
		await page.getByTestId('meetings-open-vault-ai').click()
		await expect(page.getByTestId('vault-ai-view')).toBeVisible()
		await page.getByTestId('vault-ai-composer').fill('最近达成了什么共识？')
		await page.getByTestId('vault-ai-send-btn').click()
		await expect(page.getByTestId('vault-ai-answer')).toBeVisible({ timeout: 10_000 })
	})

	test('renders Review Overview subway timeline with speaker lane focus, inline detail expansion, and transcript jump', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '概览地铁线脉络验收会',
		})

		await waitForBoot(page)
		await page.getByRole('button', { name: '打开复盘' }).click()
		await expect(page.getByRole('radio', { name: '概览' })).toBeVisible()

		// Switch to Overview tab and verify multi-speaker subway rails & timeline rows render
		await page.getByRole('radio', { name: '概览' }).click()
		await expect(page.getByTestId('review-overview-pulse')).toBeVisible()
		await expect(page.getByTestId('pulse-lane-header').first()).toBeVisible()
		const initialRowCount = await page.getByTestId('pulse-timeline-row').count()
		expect(initialRowCount).toBeGreaterThan(0)

		// Click first speaker lane header to focus and toggle isolate ("仅看 TA")
		await page.getByTestId('pulse-lane-header').first().click()
		await expect(page.getByTestId('pulse-focused-pill')).toBeVisible()
		await page.getByTestId('pulse-isolate-btn').click()
		expect(await page.getByTestId('pulse-timeline-row').count()).toBeGreaterThan(0)
		await page.getByRole('button', { name: '取消聚焦说话人' }).click()
		await expect(page.getByTestId('pulse-focused-pill')).toHaveCount(0)

		// Expand first row inline detail drawer and jump directly into Transcript tab
		await page
			.getByTestId('pulse-timeline-row')
			.first()
			.getByTestId('pulse-opinion-pill')
			.first()
			.click()
		const detail = page.getByTestId('pulse-row-detail').first()
		await expect(detail).toBeVisible()
		await detail.getByRole('button', { name: '逐字稿' }).first().click()
		await expect(page.locator('article.roso-turn').first()).toBeVisible()
	})
})
