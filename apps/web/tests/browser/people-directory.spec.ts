import { expect, test, waitForBoot } from './support.ts'

const TINY_PNG_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII='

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

test.describe('People Directory, Candy Avatars, MCP Avatar Injection & Live Linking', () => {
	test('manages people directory, injects MCP avatars, shows candy avatars, links in live session, and displays unified hover card', async ({
		page,
		isolatedServer,
	}) => {
		// 1. Inject two people via MCP: one with a base64 PNG photo avatar, one without (candy hash avatar)
		const aliceRes = await mcpCall(isolatedServer.origin, 'upsert_person', {
			name: 'Alice Chen',
			aliases: ['Alice'],
			title: 'Principal Architect',
			background: 'Leads local-first audio & MCP platform',
			email: 'alice@example.com',
			avatarBase64: TINY_PNG_BASE64,
			avatarMimeType: 'image/png',
		})
		const alice = aliceRes.person as { id: string; avatar?: string }
		expect(alice.avatar).toMatch(/^\/api\/people\/per-.*\/avatar\?v=/)

		await mcpCall(isolatedServer.origin, 'upsert_person', {
			name: 'Bob Lin',
			title: 'Staff Product Manager',
			background: 'Owns meeting calendar & experience',
			email: 'bob@example.com',
		})

		// 2. Schedule an upcoming meeting referencing Alice by alias and Bob by name -> auto-inherits avatar & metadata
		const start = new Date()
		start.setHours(14, 0, 0, 0)
		const end = new Date(start.getTime() + 45 * 60_000)
		await mcpCall(isolatedServer.origin, 'upsert_meeting', {
			externalKey: 'cal:e2e-people-1',
			title: '人物目录联调评审会',
			scene: '技术评审',
			agenda: '评审 Silvermoon 与 SOX 架构升级方案',
			scheduledStartAt: start.toISOString(),
			scheduledEndAt: end.toISOString(),
			attendees: [{ name: 'Alice' }, { name: 'Bob Lin' }],
		})
		await mcpCall(isolatedServer.origin, 'put_meeting_doc', {
			externalKey: 'cal:e2e-people-1',
			slug: 'brief',
			kind: 'context',
			title: '会前背景',
			content: '#### 术语\nSOX、Silvermoon、MAI-Transcribe-2',
		})

		await waitForBoot(page)

		// 3. Open People Directory page from Sidebar
		await page
			.getByRole('navigation', { name: '主导航' })
			.getByRole('button', { name: /人物目录/ })
			.click()
		await expect(page).toHaveURL(/\/people$/)
		await expect(page.getByTestId('people-view')).toBeVisible()

		const cards = page.getByTestId('person-directory-card')
		await expect(cards).toHaveCount(2)

		// Top row cards must have top clearance inside the scroll container so ring-1/ring-2 is never clipped
		const scrollerBox = await page.getByTestId('people-scroll-body').boundingBox()
		const firstCardBox = await cards.first().boundingBox()
		expect(scrollerBox).toBeTruthy()
		expect(firstCardBox).toBeTruthy()
		if (scrollerBox && firstCardBox) {
			expect(firstCardBox.y - scrollerBox.y).toBeGreaterThanOrEqual(4)
		}

		// Alice shows photo avatar; Bob shows deterministic candy fallback
		const aliceCard = cards.filter({ hasText: 'Alice Chen' })
		await expect(aliceCard.getByTestId('person-avatar')).toHaveAttribute('data-has-photo', 'true')
		const bobCard = cards.filter({ hasText: 'Bob Lin' })
		await expect(bobCard.getByTestId('person-avatar')).toHaveAttribute('data-has-photo', 'false')
		const bobTone = await bobCard.getByTestId('person-avatar').getAttribute('data-candy-tone')
		expect(bobTone).toBeTruthy()

		// Create a third and fourth person from UI dialog to verify 4-column compact desktop grid
		await page.getByTestId('new-person-btn').click()
		await page.getByLabel('人物姓名').fill('Clara Wu')
		await page.getByLabel('人物职位').fill('Design Lead')
		await page.getByLabel('人物背景').fill('Responsible for Basalt design language')
		await page.getByTestId('person-editor-submit-btn').click()
		await expect(page.getByTestId('person-directory-card')).toHaveCount(3)

		await mcpCall(isolatedServer.origin, 'upsert_person', {
			name: 'David Zhou',
			title: 'Engineering Manager',
			background: 'Owns audio capture reliability',
			email: 'david@example.com',
		})
		await page.reload()
		await expect(page.getByTestId('person-directory-card')).toHaveCount(4)
		// Desktop (>= 1280px) renders 4 compact cards across a single row
		const gridCols = await page
			.getByTestId('people-grid')
			.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
		expect(gridCols).toBe(4)

		// 4. Open Upcoming Calendar -> attendee cards reuse Alice's photo avatar & show HoverCard on hover
		await page.getByRole('button', { name: '待开日程' }).click()
		await expect(page).toHaveURL(/\/upcoming$/)
		const inspector = page.getByTestId('upcoming-inspector')
		await expect(inspector).toContainText('Alice Chen')
		const aliceAttendeeCard = inspector
			.getByTestId('attendee-card')
			.filter({ hasText: 'Alice Chen' })
		await expect(aliceAttendeeCard.getByTestId('person-avatar')).toHaveAttribute(
			'data-has-photo',
			'true',
		)
		await aliceAttendeeCard.hover()
		const hoverCard = page.getByTestId('person-hover-card')
		await expect(hoverCard).toBeVisible()
		await expect(hoverCard).toContainText('Principal Architect')
		await expect(hoverCard).toContainText('Leads local-first audio & MCP platform')
		await expect(hoverCard).toContainText('alice@example.com')

		// 5. Start recording -> LiveView shows attendee avatars, allows linking Clara live, and binding active speaker to Alice with avatar & hover card
		await page.getByTestId('upcoming-start-recording-btn').click()
		await expect(page.getByRole('button', { name: '结束', exact: true })).toBeVisible({
			timeout: 15_000,
		})

		const attendeesBar = page.getByTestId('live-attendees-bar')
		await expect(attendeesBar).toBeVisible()
		await expect(attendeesBar.getByTestId('live-attendee-avatar')).toHaveCount(2)

		// Rosō AI extracts meeting hotwords from pre-meeting context + attendees and surfaces them in LiveView
		const liveAiHotwords = page.getByTestId('live-ai-hotwords')
		await expect(liveAiHotwords).toBeVisible({ timeout: 10_000 })
		await expect(liveAiHotwords).toContainText('Alice Chen')
		await expect(liveAiHotwords).toContainText('Silvermoon')

		// Link Clara Wu live mid-meeting via the Link button
		await page.getByTestId('live-link-attendee-trigger').click()
		await page.getByTestId('live-link-person-option').filter({ hasText: 'Clara Wu' }).click()
		await expect(attendeesBar.getByTestId('live-attendee-avatar')).toHaveCount(3)

		// Collapsed attendee stack must NOT trigger hover cards; click to expand leftward, then hover Clara
		await attendeesBar.getByTestId('live-attendees-stack').hover()
		await page.waitForTimeout(300)
		await expect(page.getByTestId('person-hover-card')).toHaveCount(0)

		await attendeesBar.getByTestId('live-attendees-stack').click()
		const expandedTray = page.getByTestId('live-attendees-tray')
		await expect(expandedTray).toBeVisible()
		await expect(expandedTray.getByTestId('live-attendee-avatar')).toHaveCount(3)

		await expandedTray.getByTestId('live-attendee-avatar').last().hover()
		await expect(page.getByTestId('person-hover-card')).toBeVisible()
		await expect(page.getByTestId('person-hover-card')).toContainText('Design Lead')

		await page.getByTestId('live-attendees-collapse').click()
		await expect(expandedTray).toHaveCount(0)

		// Wait for mock STT remote speaker pill ("远端-1"), search by keyword in unified input, auto-match Alice Chen & bind via Enter
		const remoteTrigger = page
			.getByTestId('stage-speaker-trigger')
			.filter({ hasText: '远端-1' })
			.first()
		await expect(remoteTrigger).toBeVisible({ timeout: 15_000 })
		await remoteTrigger.click()
		const assignInput = page.getByTestId('speaker-assign-input')
		await expect(assignInput).toBeVisible()
		await assignInput.fill('Alice')
		await expect(page.getByTestId('speaker-auto-match-hint')).toContainText('Alice Chen')
		await assignInput.press('Enter')
		const aliceTrigger = page
			.getByTestId('stage-speaker-trigger')
			.filter({ hasText: 'Alice Chen' })
			.first()
		await expect(aliceTrigger).toBeVisible({ timeout: 15_000 })
		await expect(aliceTrigger).not.toContainText('远端')
		await expect(aliceTrigger.getByTestId('person-avatar')).toHaveAttribute(
			'data-has-photo',
			'true',
		)
		await aliceTrigger.hover()
		await expect(page.getByTestId('person-hover-card')).toBeVisible()
		await expect(page.getByTestId('person-hover-card')).toContainText('Principal Architect')

		// 6. End meeting -> enter Review -> link speaker post-meeting via keyword search & verify persistence
		await page.getByRole('button', { name: '结束', exact: true }).click()
		await page.getByRole('button', { name: '结束并成稿' }).click()
		await expect(page).toHaveURL(/\/review\//, { timeout: 20_000 })

		const reviewLinkBtn = page.getByTestId('review-speaker-link-btn').first()
		await expect(reviewLinkBtn).toBeVisible({ timeout: 10_000 })
		await reviewLinkBtn.click()
		const reviewInput = page.getByTestId('speaker-assign-input')
		await reviewInput.fill('Bob')
		await expect(page.getByTestId('speaker-auto-match-hint')).toContainText('Bob Lin')
		await reviewInput.press('Enter')
		const bobSpeakerChip = page
			.getByTestId('review-speaker-chip-btn')
			.filter({ hasText: 'Bob Lin' })
			.first()
		await expect(bobSpeakerChip).toBeVisible()
		await expect(bobSpeakerChip).not.toContainText('远端')
		await expect(bobSpeakerChip.getByTestId('person-avatar')).toBeVisible()
		// Move pointer off the previous reviewLinkBtn position so the newly expanded chip receives pointerenter
		await page.mouse.move(0, 0)
		await bobSpeakerChip.hover()
		await expect(page.getByTestId('person-hover-card')).toBeVisible()
		await expect(page.getByTestId('person-hover-card')).toContainText('Staff Product Manager')

		// Switch to transcript tab -> click transcript speaker chip -> search by title keyword "Design" -> bind Clara Wu
		await page.getByRole('radio', { name: '逐字稿' }).click()
		const turnSpeakerChip = page.getByTestId('transcript-speaker-chip').first()
		await expect(turnSpeakerChip).toBeVisible()
		await turnSpeakerChip.click()
		const turnInput = page.getByTestId('speaker-assign-input')
		await turnInput.fill('Design Lead')
		await page.getByTestId('speaker-bind-person-option').filter({ hasText: 'Clara Wu' }).click()
		const updatedTurnChip = page.getByTestId('transcript-speaker-chip').first()
		await expect(updatedTurnChip).toContainText('Clara Wu')
		await expect(updatedTurnChip).not.toContainText('远端')
		await expect(updatedTurnChip.getByTestId('person-avatar')).toBeVisible()
	})
})
