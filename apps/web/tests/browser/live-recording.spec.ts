import { expect, test, waitForBoot } from './support.ts'

test.describe('Live meeting recording, parallel translation, annotations, entities, and Copilot', () => {
	test('starts with default timestamp title, cancels end dialog, and discards recording cleanly', async ({
		page,
	}) => {
		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.getByText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} 会议/).first()).toBeVisible()

		// Open end dialog and cancel back to live meeting
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '继续开会' }).click()
		await expect(page.getByText('Live Workspace')).toBeVisible()

		// Re-open and discard recording
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
		await expect(page.getByText('已放弃本次录制，未保存音频与纪要')).toBeVisible()
		await expect(page.getByText('还没有会议记录')).toBeVisible()

		// Also verify starting directly from the /live Quick Start Lobby without bouncing back to Meetings
		await page.getByRole('button', { name: '实时录制' }).click()
		await expect(page.getByTestId('live-start-lobby')).toBeVisible()
		await page.getByLabel('快速录制标题').fill('大厅快速开录验证')
		await page.getByRole('button', { name: '立即开始录制' }).click()
		await expect(page.getByText('大厅快速开录验证').first()).toBeVisible({ timeout: 10_000 })
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
		await expect(page.getByText('还没有会议记录')).toBeVisible()
	})

	test('streams live transcript, highlights glossary, pauses/resumes, toggles live translation & language, and toggles workspace action', async ({
		page,
	}) => {
		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()

		// Wait for live turns, glossary highlight, auto-updated title, and workspace timeline
		await expect(page.getByText('录制中').first()).toBeVisible()
		await expect(page.getByText(/app\.sqlite/).first()).toBeVisible({ timeout: 10_000 })
		await expect(page.locator('mark.roso-term').first()).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('SQLite 双库与 MAI 双擎评审').first()).toBeVisible({
			timeout: 10_000,
		})
		await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 10_000 })

		// Toggle Action Item inside Live Workspace executive summary
		const firstActionCheckbox = page.locator('.roso-workspace-doc [role="checkbox"]').first()
		await expect(firstActionCheckbox).toBeVisible()
		const beforeChecked = await firstActionCheckbox.getAttribute('aria-checked')
		await firstActionCheckbox.click()
		await expect(firstActionCheckbox).toHaveAttribute(
			'aria-checked',
			beforeChecked === 'true' ? 'false' : 'true',
		)

		// Verify top broadcast banner absorbs status+timer and shows compact multicolor agent capsules
		const stage = page.locator('.roso-live-stage')
		await expect(stage).toBeVisible()
		await expect(stage.locator('.roso-stage-ring')).toBeAttached()
		await expect(stage.locator('.roso-stage-glow-q')).toBeAttached()
		const ringMaskComposite = await stage
			.locator('.roso-stage-ring')
			.evaluate((el) => getComputedStyle(el).maskComposite)
		expect(ringMaskComposite).not.toBe('exclude')
		await expect(stage.getByTestId('stage-speaker-rail')).toBeVisible()
		const railOverflowY = await stage
			.getByTestId('stage-speaker-rail')
			.evaluate((el) => getComputedStyle(el).overflowY)
		expect(railOverflowY).toBe('hidden')
		await expect(stage).toContainText('录制中')
		await expect(stage).toContainText('转录')
		await expect(stage).toContainText('精校')
		await expect(stage).toContainText('整理')
		await expect(stage.getByTestId('agent-capsule-stt')).toHaveClass(/is-agent-stt/)
		await expect(stage.getByTestId('agent-capsule-batch')).toHaveClass(/is-agent-batch/)
		await expect(stage.getByTestId('agent-capsule-workspace')).toHaveClass(/is-agent-workspace/)
		await expect(stage.getByTestId('agent-capsule-translation')).toHaveClass(/is-agent-translation/)
		const capsuleBgAnims = await stage.locator('.roso-agent-capsule').evaluateAll((els) =>
			els.map((el) => ({
				anim: getComputedStyle(el).animationName,
				after: getComputedStyle(el, '::after').content,
			})),
		)
		for (const item of capsuleBgAnims) {
			expect(item.anim).toBe('none')
			expect(item.after).toBe('none')
		}
		await expect(stage).not.toContainText('mock-stt')
		await expect(stage).not.toContainText('mock-batch')

		// Clicking an agent capsule opens a detail popover showing concrete model metadata
		await stage.getByTestId('agent-capsule-batch').click()
		await expect(page.getByText('Batch 精校上屏 Agent')).toBeVisible()
		await expect(page.getByText('mock-batch')).toBeVisible()
		await page.keyboard.press('Escape')

		// Verify seamless top-dashed staging band (no side/bottom border clipping, fixed 4-line height) & API timeline
		const liveCache = page.getByTestId('transcript-live-cache')
		await expect(liveCache).toBeVisible()
		const cacheGeometry = await liveCache.evaluate((el) => {
			const style = getComputedStyle(el)
			const rect = el.getBoundingClientRect()
			const scroller = el.closest('[data-testid="virtual-transcript-live"]')
			const scrollerRect = scroller?.getBoundingClientRect()
			return {
				borderRadius: style.borderRadius,
				borderTopStyle: style.borderTopStyle,
				borderRightStyle: style.borderRightStyle,
				borderBottomStyle: style.borderBottomStyle,
				borderLeftStyle: style.borderLeftStyle,
				height: Math.round(rect.height),
				leftGap: scrollerRect ? Math.abs(rect.left - scrollerRect.left) : -1,
				rightGap:
					scroller && scrollerRect
						? Math.abs(scrollerRect.left + scroller.clientWidth - rect.right)
						: -1,
				hasHeadTitle: Boolean(el.querySelector('.roso-transcript-cache-head')),
			}
		})
		expect(cacheGeometry.borderRadius).toBe('0px')
		expect(cacheGeometry.borderTopStyle).toBe('dashed')
		expect(cacheGeometry.borderRightStyle).toBe('none')
		expect(cacheGeometry.borderBottomStyle).toBe('none')
		expect(cacheGeometry.borderLeftStyle).toBe('none')
		expect(cacheGeometry.height).toBeGreaterThanOrEqual(136)
		expect(cacheGeometry.height).toBeLessThanOrEqual(144)
		expect(cacheGeometry.leftGap).toBeLessThanOrEqual(1)
		expect(cacheGeometry.rightGap).toBeLessThanOrEqual(1)
		expect(cacheGeometry.hasHeadTitle).toBe(false)
		const apiTimeline = page.getByTestId('console-api-timeline')
		await expect(apiTimeline).toBeVisible()
		const firstCall = apiTimeline.getByTestId('console-api-call').first()
		await expect(firstCall).toBeVisible({ timeout: 10_000 })
		await expect(firstCall.locator('[data-phase="start"]')).toHaveCount(1)
		await expect(firstCall.locator('[data-phase="wait"]')).toHaveCount(1)
		await expect(firstCall.locator('[data-phase="end"]')).toHaveCount(1)

		// Open compact translation settings dialog from top banner, enable translation & pick English
		const trTrigger = stage.getByTestId('translation-settings-trigger')
		await expect(trTrigger).toHaveAttribute('aria-pressed', 'false')
		await trTrigger.click()
		await expect(page.getByText('实时翻译设置')).toBeVisible()
		await page.getByRole('switch', { name: '开启实时翻译' }).click()
		await page.getByRole('combobox', { name: '目标语言' }).click()
		await page.getByRole('option', { name: 'English' }).click()
		await page.getByRole('button', { name: '完成' }).click()

		await expect(trTrigger).toHaveAttribute('aria-pressed', 'true')
		await expect(trTrigger).toContainText('EN')
		await stage.getByTestId('agent-capsule-translation').click()
		await expect(page.getByText('group/coding')).toBeVisible()
		await page.keyboard.press('Escape')
		// Translation directly replaces source text paragraphs inside .roso-turn-paragraphs.roso-translation
		const translatedBlock = page
			.locator('.roso-turn-paragraphs.roso-translation[data-translated="true"]')
			.first()
		await expect(translatedBlock).toBeVisible({ timeout: 10_000 })
		const translatedTurnParagraphContainers = await translatedBlock
			.locator('xpath=ancestor::article[1]')
			.locator('.roso-turn-paragraphs')
			.count()
		expect(translatedTurnParagraphContainers).toBe(1)

		// Turn translation back off via dialog
		await trTrigger.click()
		await page.getByRole('switch', { name: '开启实时翻译' }).click()
		await page.getByRole('button', { name: '完成' }).click()
		await expect(trTrigger).toHaveAttribute('aria-pressed', 'false')
		await expect(page.locator('.roso-translation')).toHaveCount(0)

		// Toggle Gemini 4 Live Voice Interpretation, hot-swap language, mute/unmute, and disable cleanly
		const ltTrigger = stage.getByTestId('live-translate-trigger')
		await expect(ltTrigger).toHaveAttribute('aria-pressed', 'false')
		await ltTrigger.click()
		await page.getByTestId('live-translate-switch').click()
		await expect(ltTrigger).toHaveAttribute('aria-pressed', 'true')
		await expect(stage.getByTestId('live-translate-ribbon')).toBeVisible()
		await page.getByTestId('live-translate-lang-en').click()
		await expect(ltTrigger).toContainText('EN')
		await page.keyboard.press('Escape')

		const ltMute = stage.getByTestId('live-translate-mute')
		await expect(ltMute).toHaveAttribute('aria-pressed', 'false')
		await ltMute.click()
		await expect(ltMute).toHaveAttribute('aria-pressed', 'true')
		await ltMute.click()
		await expect(ltMute).toHaveAttribute('aria-pressed', 'false')

		await ltTrigger.click()
		await page.getByTestId('live-translate-switch').click()
		await expect(ltTrigger).toHaveAttribute('aria-pressed', 'false')
		await expect(stage.getByTestId('live-translate-ribbon')).toHaveCount(0)
		await page.keyboard.press('Escape')

		// Pause & Resume recording
		await page.getByRole('button', { name: '暂停' }).click()
		await expect(page.getByText('已暂停').first()).toBeVisible()
		await expect(page.getByText(/音频推流已挂起/)).toBeVisible()
		await page.getByRole('button', { name: '继续' }).click()
		await expect(page.getByText('录制中').first()).toBeVisible()

		// Cleanly discard
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
	})

	test('applies selection notes, propagates entity renames across transcript, and pushes Copilot answer to timeline', async ({
		page,
	}) => {
		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 10_000 })

		// 1. Submit transcript term correction note
		await page.getByRole('button', { name: '写第一条批注' }).click()
		await page.getByRole('textbox', { name: '批注' }).fill('是 RosoVault 不是 roso.sqlite')
		await page.getByRole('button', { name: '提交批注' }).click()
		await expect(page.getByText('已应用').first()).toBeVisible({ timeout: 10_000 })

		// 2. Annotate entity chip to rename speaker and verify propagation (strips "远端-1" and shows avatar + hover card)
		await expect(page.getByRole('heading', { name: '人物与名称' })).toBeVisible()
		await page.locator('.entity-chip', { hasText: '远端-1' }).click()
		await page.getByRole('textbox', { name: '批注' }).fill('改名为刘伟，关联为远端-1，负责 OMTS')
		await page.getByRole('button', { name: '提交批注' }).click()
		const liuWeiEntity = page.locator('.entity-chip', { hasText: '刘伟' })
		await expect(liuWeiEntity).toBeVisible({ timeout: 10_000 })
		await expect(liuWeiEntity).not.toContainText('远端-1')
		await expect(liuWeiEntity.getByTestId('person-avatar')).toBeVisible()
		const liuWeiTurnChip = page
			.getByTestId('transcript-speaker-chip')
			.filter({ hasText: '刘伟' })
			.first()
		await expect(liuWeiTurnChip).toBeVisible({ timeout: 10_000 })
		await expect(liuWeiTurnChip).not.toContainText('远端-1')
		await expect(liuWeiTurnChip.getByTestId('person-avatar')).toBeVisible()

		// 3. Read-only Rosō AI quick prompt + custom question + push answer into timeline
		await page.getByRole('radio', { name: 'Rosō AI' }).click()
		await page.getByRole('button', { name: '当前已经达成了哪些核心结论？' }).click()
		await expect(page.getByRole('button', { name: '加入时间线' }).first()).toBeVisible({
			timeout: 10_000,
		})
		await page.getByLabel('提问').fill('配置保存在哪里？')
		await page.getByRole('button', { name: '发送' }).click()
		await expect(page.getByText(/app\.sqlite/).last()).toBeVisible({ timeout: 10_000 })

		await page.getByRole('button', { name: '加入时间线' }).last().click()
		await expect(page.getByText('已交给 AI 写入时间线')).toBeVisible()

		// 4. Collapse and re-expand Annotations / Rosō AI panel, and verify annotation cards never clip vertically
		await page.getByRole('button', { name: '收起批注面板' }).click()
		await expect(page.getByRole('button', { name: '展开批注面板' })).toBeVisible()
		await expect(page.getByRole('radio', { name: 'Rosō AI' })).toBeHidden()
		await page.getByRole('button', { name: '展开批注面板' }).click()
		await expect(page.getByRole('radio', { name: 'Rosō AI' })).toBeVisible()
		await page.getByRole('radio', { name: /^批注/ }).click()
		await expect(page.getByTestId('annotation-card')).toHaveCount(3, { timeout: 10_000 })
		const clippedCardCount = await page.getByTestId('annotation-card').evaluateAll((cards) => {
			return cards.filter((card) => card.scrollHeight > card.clientHeight + 1).length
		})
		expect(clippedCardCount).toBe(0)

		// Verify full-width fixed-height (132px) live caption broadcast bar sits above the 3-column grid
		const stageBox = await page.locator('.roso-live-stage').boundingBox()
		const gridBox = await page.getByTestId('live-columns-grid').boundingBox()
		expect(Math.round(stageBox?.height ?? 0)).toBeGreaterThanOrEqual(128)
		expect(Math.round(stageBox?.height ?? 0)).toBeLessThanOrEqual(136)
		expect(stageBox?.y ?? 0).toBeLessThan(gridBox?.y ?? 0)
		expect(Math.abs((stageBox?.width ?? 0) - (gridBox?.width ?? 0))).toBeLessThanOrEqual(4)

		// Cleanly discard
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
	})

	test('applies study-course Live Workspace template without Action Items', async ({ page }) => {
		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('combobox', { name: '场景' }).click()
		await page.getByRole('option', { name: '学习课程' }).click()
		await page.getByRole('button', { name: '开始录制' }).click()

		await expect(page.getByText('课程摘要')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('核心知识点')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('关键概念与人物')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('Action Items')).toHaveCount(0)

		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
	})

	test('allows correcting active speaker from top banner dropdown and scrubbing synced timeline rail', async ({
		page,
	}) => {
		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()

		// Wait for initial turns and workspace timeline node
		await expect(page.locator('[data-turn-id]').first()).toBeVisible({ timeout: 10_000 })
		await expect(page.getByText('核心议题梳理')).toBeVisible({ timeout: 10_000 })

		// 1. Click speaker pill inside top banner and override active speaker to Xiaolin
		const speakerTrigger = page.getByTestId('stage-speaker-trigger').first()
		await expect(speakerTrigger).toBeVisible({ timeout: 10_000 })
		await speakerTrigger.click()
		await expect(page.getByText('纠正当前说话人')).toBeVisible()
		await page.getByLabel('自定义说话人').fill('Xiaolin')
		await page.getByRole('button', { name: '应用' }).click()
		await expect(page.getByText(/Xiaolin/).first()).toBeVisible({ timeout: 10_000 })

		// 2. Verify vertical meeting timeline rail renders voiced density bars and scrubs/resets cleanly
		const rail = page.getByTestId('meeting-timeline-rail')
		const track = page.getByTestId('meeting-timeline-track')
		const resetBtn = page.getByTestId('timeline-reset-live')
		await expect(rail).toBeVisible()
		await expect(rail.locator('.roso-rail-bar.is-voiced').first()).toBeVisible({ timeout: 10_000 })
		await expect(resetBtn).toHaveClass(/is-live/)

		// Scrub near the top (00:00) -> detaches live follow -> click reset -> returns to live follow
		const trackBox = await track.boundingBox()
		expect(trackBox).not.toBeNull()
		if (trackBox) {
			await page.mouse.click(trackBox.x + trackBox.width / 2, trackBox.y + 6)
		}
		await expect(resetBtn).toHaveClass(/is-detached/)
		const detachedBox = await resetBtn.boundingBox()
		expect(Math.round(detachedBox?.height ?? 0)).toBeLessThanOrEqual(24)
		await resetBtn.click()
		await expect(resetBtn).toHaveClass(/is-live/)

		// 3. Verify Live Workspace timeline nodes are ordered chronologically (00:00 -> latest)
		const nodeTimes = await page
			.locator('.roso-timeline [data-node-id][data-start-ms]')
			.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-start-ms') ?? 0)))
		for (let i = 1; i < nodeTimes.length; i++) {
			expect(nodeTimes[i]).toBeGreaterThanOrEqual(nodeTimes[i - 1] ?? 0)
		}

		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
	})

	test('keeps medium-width live layout crisp without vertical pill wrapping or wasted workspace gutters', async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1024, height: 800 })
		await waitForBoot(page)

		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.locator('[data-turn-id]').first()).toBeVisible({ timeout: 10_000 })
		await expect(page.locator('.roso-block').first()).toBeVisible({ timeout: 10_000 })

		// 1. No horizontal page overflow at 1024px medium width, and subtitle stays strictly single-line
		const overflow1024 = await page.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		)
		expect(overflow1024).toBeLessThanOrEqual(1)
		const subtitleHeight1024 = await page
			.locator('[data-slot="page-header"] p')
			.first()
			.evaluate((el) => Math.round(el.getBoundingClientRect().height))
		expect(subtitleHeight1024).toBeLessThanOrEqual(28)

		// 2. Speaker pills and emotion badges in transcript headers stay single-line (never squished vertically)
		const speakerHeights = await page
			.locator('.roso-turn-head .roso-speaker')
			.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
		expect(speakerHeights.length).toBeGreaterThan(0)
		for (const h of speakerHeights) {
			expect(h).toBeLessThanOrEqual(26)
		}

		const emotionHeights = await page
			.locator('.roso-turn-head [data-testid="turn-emotion-badge"]')
			.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
		for (const h of emotionHeights) {
			expect(h).toBeLessThanOrEqual(26)
		}

		// 3. Transcript turns span flush edge-to-edge with zero border-radius, and Workspace blocks use full width
		const turnGeometry = await page
			.locator('.roso-turn')
			.first()
			.evaluate((el) => {
				const style = getComputedStyle(el)
				const turnRect = el.getBoundingClientRect()
				const scroller = el.parentElement
				const scrollerRect = scroller?.getBoundingClientRect()
				const paneRect = el.closest('.roso-live-pane')?.getBoundingClientRect()
				return {
					borderRadius: style.borderRadius,
					leftGap: scrollerRect ? Math.abs(turnRect.left - scrollerRect.left) : -1,
					rightClientGap:
						scroller && scrollerRect
							? Math.abs(scrollerRect.left + scroller.clientWidth - turnRect.right)
							: -1,
					paneRightGap:
						paneRect && scrollerRect ? Math.abs(paneRect.right - scrollerRect.right) : -1,
				}
			})
		expect(turnGeometry.borderRadius).toBe('0px')
		expect(turnGeometry.leftGap).toBeLessThanOrEqual(1)
		expect(turnGeometry.rightClientGap).toBeLessThanOrEqual(1)
		expect(turnGeometry.paneRightGap).toBeLessThanOrEqual(1)

		// All visible live panels use flush direct panel bodies so scrollports never show top/bottom cutoff gaps
		const bodyPaddings = await page
			.locator('[data-testid="live-columns-grid"] > .roso-live-pane > [data-live-panel-body]')
			.evaluateAll((bodies) =>
				bodies.map((el) => {
					const s = getComputedStyle(el)
					return { top: s.paddingTop, bottom: s.paddingBottom }
				}),
			)
		expect(bodyPaddings).toEqual([
			{ top: '0px', bottom: '0px' },
			{ top: '0px', bottom: '0px' },
		])

		const blockRatio = await page
			.locator('.roso-block')
			.first()
			.evaluate((el) => {
				const style = getComputedStyle(el)
				const padX = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight)
				const innerWidth = el.getBoundingClientRect().width - padX
				const content = el.firstElementChild?.getBoundingClientRect().width ?? 0
				return innerWidth > 0 ? content / innerWidth : 0
			})
		expect(blockRatio).toBeGreaterThanOrEqual(0.95)

		// 4. At 1024px (medium width < 55rem), right rail hides in favor of compact bottom launcher bar + spacious Dialog
		const visiblePaneBoxes = await page
			.locator('[data-testid="live-columns-grid"] > .roso-live-pane')
			.evaluateAll((els) =>
				els.map((el) => {
					const r = el.getBoundingClientRect()
					return {
						x: Math.round(r.x),
						y: Math.round(r.y),
						w: Math.round(r.width),
						h: Math.round(r.height),
					}
				}),
			)
		expect(visiblePaneBoxes.length).toBe(2)
		expect(
			Math.abs((visiblePaneBoxes[0]?.y ?? 0) - (visiblePaneBoxes[1]?.y ?? 0)),
		).toBeLessThanOrEqual(2)
		expect(visiblePaneBoxes[0]?.h ?? 0).toBeGreaterThanOrEqual(340)
		await expect(page.locator('.roso-live-rail-card')).toBeHidden()
		const narrowBar = page.getByTestId('live-narrow-assistant-bar')
		await expect(narrowBar).toBeVisible()
		const narrowBarBox = await narrowBar.boundingBox()
		expect(Math.round(narrowBarBox?.height ?? 0)).toBeLessThanOrEqual(56)

		// Opening Rosō AI from narrow launcher presents a spacious dialog & preserves conversation across close/reopen
		await page.getByTestId('narrow-open-copilot').click()
		const assistantDialog = page.getByTestId('live-assistant-dialog')
		await expect(assistantDialog).toBeVisible()
		const dialogBox = await assistantDialog.boundingBox()
		expect(Math.round(dialogBox?.height ?? 0)).toBeGreaterThanOrEqual(420)
		await assistantDialog.getByRole('button', { name: '当前已经达成了哪些核心结论？' }).click()
		await expect(assistantDialog.getByRole('button', { name: '加入时间线' }).first()).toBeVisible({
			timeout: 10_000,
		})
		await page.keyboard.press('Escape')
		await expect(assistantDialog).toBeHidden()
		await page.getByTestId('narrow-open-copilot').click()
		await expect(assistantDialog.getByRole('button', { name: '加入时间线' }).first()).toBeVisible()
		await page.keyboard.press('Escape')

		// 5. At narrow width (860px), stacked cards stay full-height, subtitle stays single-line, and launcher stays visible
		await page.setViewportSize({ width: 860, height: 800 })
		const overflow860 = await page.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		)
		expect(overflow860).toBeLessThanOrEqual(1)
		const subtitleHeight860 = await page
			.locator('[data-slot="page-header"] p')
			.first()
			.evaluate((el) => Math.round(el.getBoundingClientRect().height))
		expect(subtitleHeight860).toBeLessThanOrEqual(28)
		const stackedHeights = await page
			.locator('[data-testid="live-columns-grid"] > .roso-live-pane')
			.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
		expect(stackedHeights[0] ?? 0).toBeGreaterThanOrEqual(320)
		expect(stackedHeights[1] ?? 0).toBeGreaterThanOrEqual(320)
		await expect(narrowBar).toBeVisible()

		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '放弃录制' }).click()
	})

	test('shows 20s AI auto-end confirmation dialog, supports keep-recording cancel and immediate end-and-summarize', async ({
		page,
	}) => {
		let simulateSilence = false
		const wsRoutes: Array<{ send: (data: string) => void }> = []
		await page.routeWebSocket(/\/api\/ws$/, (ws) => {
			const server = ws.connectToServer()
			wsRoutes.push(ws)
			server.onMessage((msg) => {
				if (simulateSilence && typeof msg === 'string') {
					try {
						const ev = JSON.parse(msg) as { type?: string }
						if (ev.type === 'transcript_interim' || ev.type === 'transcript_committed') return
					} catch {
						// ignore
					}
				}
				ws.send(msg)
			})
			ws.onMessage((msg) => server.send(msg))
		})

		await waitForBoot(page)
		await page.getByRole('button', { name: '新建会议' }).first().click()
		await page.getByRole('button', { name: '开始录制' }).click()
		await expect(page.locator('[data-turn-id]').first()).toBeVisible({ timeout: 10_000 })

		const meetingId = new URL(page.url()).pathname.split('/').pop() ?? ''
		expect(meetingId).toMatch(/^mtg-/)
		const activeWs = wsRoutes[wsRoutes.length - 1]
		expect(activeWs).toBeDefined()

		// 1. Simulate silence + AI farewell auto_end_prompt event -> modal opens with 20s countdown & reason
		simulateSilence = true
		activeWs?.send(
			JSON.stringify({
				type: 'auto_end_prompt',
				meetingId,
				reason: '检测到参会者道别并宣布本次会议结束',
				countdownSec: 20,
				autoEndAtMs: Date.now() + 20_000,
			}),
		)
		const dialog = page.getByTestId('auto-end-dialog')
		await expect(dialog).toBeVisible()
		await expect(dialog).toContainText('检测到参会者道别并宣布本次会议结束')
		await expect(page.getByTestId('auto-end-confirm-btn')).toContainText(/结束并总结 \(\d+s\)/)

		// 2. Clicking "继续录制" calls /keep-alive and dismisses dialog cleanly while staying live
		await page.getByTestId('auto-end-keep-btn').click()
		await expect(dialog).toBeHidden()
		await expect(page.getByRole('button', { name: '结束', exact: true })).toBeVisible()

		// 3. Re-open prompt and click "结束并总结" -> ends meeting and transitions to Review view
		activeWs?.send(
			JSON.stringify({
				type: 'auto_end_prompt',
				meetingId,
				reason: '参会者再次道别，声音已停止',
				countdownSec: 20,
				autoEndAtMs: Date.now() + 20_000,
			}),
		)
		await expect(dialog).toBeVisible()
		await page.getByTestId('auto-end-confirm-btn').click()
		await expect(dialog).toBeHidden()
		await expect(page).toHaveURL(new RegExp(`/review/${meetingId}$`), { timeout: 10_000 })
		await expect(page.getByText(/notes\.md · 终版/)).toBeVisible({ timeout: 10_000 })
	})
})
