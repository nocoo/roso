import { test as base, expect, type Page } from '@playwright/test'
import {
	type BrowserServer,
	E2E_BASE_PORT,
	startBrowserServer,
} from '../../scripts/browser-server.ts'
import type { MeetingDetail, MeetingScene, RecordingMode } from '../../src/shared/types.ts'

export { expect }

export const test = base.extend<{
	isolatedServer: BrowserServer
}>({
	isolatedServer: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature requires destructuring
		async ({}, use, testInfo) => {
			const server = await startBrowserServer(E2E_BASE_PORT + testInfo.workerIndex)
			try {
				await use(server)
			} finally {
				await server.close()
			}
		},
		{ auto: true },
	],
	baseURL: async ({ isolatedServer }, use) => {
		await use(isolatedServer.origin)
	},
})

function buildToneBase64(samples = 1600): string {
	const buf = Buffer.alloc(samples * 2)
	for (let i = 0; i < samples; i++) {
		buf.writeInt16LE(Math.round(Math.sin(i * 0.25) * 6000), i * 2)
	}
	return buf.toString('base64')
}

export async function waitForBoot(page: Page): Promise<void> {
	await page.goto('/')
	await expect(page.getByText('Daemon 运行中')).toBeVisible()
}

export async function seedCompletedMeeting(
	origin: string,
	options: {
		title?: string
		scene?: MeetingScene
		mode?: RecordingMode
		agenda?: string
		seriesId?: string
		tagIds?: string[]
		finalTitle?: string
	} = {},
): Promise<MeetingDetail> {
	const mode = options.mode ?? 'dual'
	const createRes = await fetch(`${origin}/api/meetings`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			title: options.title ?? '架构评审同步',
			scene: options.scene ?? '技术评审',
			mode,
			agenda: options.agenda ?? '确认 app.sqlite 与双轨录音架构',
			...(options.seriesId ? { seriesId: options.seriesId } : {}),
			...(options.tagIds ? { tagIds: options.tagIds } : {}),
		}),
	})
	if (!createRes.ok) throw new Error(`seed create failed: ${createRes.status}`)
	const { meeting: created } = (await createRes.json()) as { meeting: MeetingDetail }

	const startRes = await fetch(`${origin}/api/meetings/${created.id}/start`, { method: 'POST' })
	if (!startRes.ok) throw new Error(`seed start failed: ${startRes.status}`)

	const pcmBase64 = buildToneBase64(1600)
	for (let i = 0; i < 4; i++) {
		await fetch(`${origin}/api/meetings/${created.id}/ingest-pcm`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ track: 'mic', pcmBase64 }),
		})
		if (mode === 'dual') {
			await fetch(`${origin}/api/meetings/${created.id}/ingest-pcm`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ track: 'remote', pcmBase64 }),
			})
		}
	}

	const endRes = await fetch(`${origin}/api/meetings/${created.id}/end`, { method: 'POST' })
	if (!endRes.ok) throw new Error(`seed end failed: ${endRes.status}`)
	let detail = ((await endRes.json()) as { meeting: MeetingDetail }).meeting

	if (options.finalTitle) {
		const patchRes = await fetch(`${origin}/api/meetings/${created.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: options.finalTitle }),
		})
		if (!patchRes.ok) throw new Error(`seed rename failed: ${patchRes.status}`)
		detail = ((await patchRes.json()) as { meeting: MeetingDetail }).meeting
	}

	return detail
}
