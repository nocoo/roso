import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { DEFAULT_LARKY_ENV_PATH, DEFAULT_MAGPIE_PROVIDERS_PATH } from '../src/server/appSettings.ts'
import { createDaemon } from '../src/server/index.ts'
import { MockLlmProvider, MockSttProvider } from '../src/server/providers.ts'
import { composeTimeline } from '../src/server/timeline.ts'
import type { MeetingDetail, PluginRunRecord } from '../src/shared/types.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = resolve(SCRIPT_DIR, '..')
const REPO_ROOT = resolve(WEB_ROOT, '../..')

function parseEnvFile(filePath: string): Record<string, string> {
	const out: Record<string, string> = {}
	if (!existsSync(filePath)) return out
	for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
		const line = rawLine.trim()
		if (!line || line.startsWith('#')) continue
		const eq = line.indexOf('=')
		if (eq <= 0) continue
		const key = line
			.slice(0, eq)
			.replace(/^export\s+/, '')
			.trim()
		const val = line
			.slice(eq + 1)
			.trim()
			.replace(/^['"]|['"]$/g, '')
		out[key] = val
	}
	return out
}

function readArg(argv: readonly string[], flag: string): string | undefined {
	const idx = argv.indexOf(flag)
	return idx >= 0 ? argv[idx + 1] : undefined
}

function extractM4aDualPcm(options: {
	m4aPath: string
	startSec: number
	durationSec: number
	scratchDir: string
}): { micPcm: Buffer; remotePcm: Buffer } {
	const tracksJsonPath = options.m4aPath.replace(/\.m4a$/i, '.tracks.json')
	let micStreamIdx = 1
	let remoteStreamIdx = 0
	if (existsSync(tracksJsonPath)) {
		const tracks = JSON.parse(readFileSync(tracksJsonPath, 'utf8')) as {
			mic?: number
			system?: number
		}
		if (typeof tracks.system === 'number' && tracks.system >= 1) {
			remoteStreamIdx = tracks.system - 1
		}
		if (typeof tracks.mic === 'number' && tracks.mic >= 1) {
			micStreamIdx = tracks.mic - 1
		}
	}

	const micOut = join(options.scratchDir, 'mic.s16le')
	const remOut = join(options.scratchDir, 'remote.s16le')

	for (const [streamIdx, outPath] of [
		[micStreamIdx, micOut],
		[remoteStreamIdx, remOut],
	] as const) {
		execFileSync(
			'ffmpeg',
			[
				'-y',
				'-v',
				'error',
				'-ss',
				String(options.startSec),
				'-t',
				String(options.durationSec),
				'-i',
				options.m4aPath,
				'-map',
				`0:a:${streamIdx}`,
				'-ac',
				'1',
				'-ar',
				'16000',
				'-f',
				's16le',
				outPath,
			],
			{ timeout: 30_000 },
		)
	}

	// Append 1.2s of trailing silence so SilenceSegmenter commits the final spoken utterance cleanly
	const trailingSilence = Buffer.alloc(16000 * 2 * 1.2)
	return {
		micPcm: Buffer.concat([readFileSync(micOut), trailingSilence]),
		remotePcm: Buffer.concat([readFileSync(remOut), trailingSilence]),
	}
}

function buildSyntheticDualPcm(durationSec: number): { micPcm: Buffer; remotePcm: Buffer } {
	const totalSamples = Math.max(16000, Math.floor(durationSec * 16000))
	const mic = Buffer.alloc(totalSamples * 2)
	const rem = Buffer.alloc(totalSamples * 2)
	for (let i = 0; i < totalSamples; i++) {
		mic.writeInt16LE(Math.round(Math.sin(i * 0.21) * 5500), i * 2)
		rem.writeInt16LE(Math.round(Math.sin(i * 0.14) * 5200), i * 2)
	}
	return { micPcm: mic, remotePcm: rem }
}

async function main() {
	const argv = process.argv.slice(2)
	const useMock = argv.includes('--mock')
	const confirmed = argv.includes('--confirm-provider-usage')
	if (!useMock && !confirmed) {
		console.error(
			'Refusing to invoke live STT (Gemini / Larky MAI) / Magpie without --confirm-provider-usage (or pass --mock).',
		)
		process.exit(1)
	}

	const m4aPath = readArg(argv, '--m4a')
	const startSec = Number(readArg(argv, '--start-sec') ?? 10)
	const durationSec = Number(readArg(argv, '--duration-sec') ?? 40)
	const speed = Math.max(0.5, Number(readArg(argv, '--speed') ?? 1.25))
	const llmModelArg = readArg(argv, '--llm-model')
	const envFile = readArg(argv, '--env-file')
	const extraEnv = envFile ? parseEnvFile(envFile) : {}

	const staticDir = resolve(WEB_ROOT, 'dist')
	if (!existsSync(join(staticDir, 'index.html'))) {
		console.error('apps/web/dist/index.html missing; run `bun run build` first.')
		process.exit(1)
	}

	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const runOutDir = join(REPO_ROOT, 'evals', 'runs', stamp)
	mkdirSync(runOutDir, { recursive: true })

	const tempVaultDir = mkdtempSync(join(tmpdir(), 'roso-replay-vault-'))
	const scratchAudioDir = mkdtempSync(join(tmpdir(), 'roso-replay-pcm-'))

	const daemon = createDaemon({
		workspaceDir: tempVaultDir,
		staticDir,
		...(useMock
			? {
					magpieProvidersPath: null,
					larkyEnvPath: null,
					sttProvider: new MockSttProvider(),
					llmProvider: new MockLlmProvider(),
				}
			: {
					magpieProvidersPath:
						process.env.MAGPIE_PROVIDERS_PATH?.trim() || DEFAULT_MAGPIE_PROVIDERS_PATH,
					larkyEnvPath: process.env.LARKY_ENV_PATH?.trim() || DEFAULT_LARKY_ENV_PATH,
				}),
	})

	daemon.server.listen(0, '127.0.0.1')
	await once(daemon.server, 'listening')
	const addr = daemon.server.address()
	if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral port')
	const baseUrl = `http://127.0.0.1:${addr.port}`

	const browser = await chromium.launch({ headless: true })
	const pageErrors: string[] = []
	const t0 = performance.now()

	try {
		if (!useMock) {
			const sttProvider =
				readArg(argv, '--stt') ??
				process.env.ROSO_STT_PROVIDER ??
				extraEnv.ROSO_STT_PROVIDER ??
				'gemini'
			const geminiApiKey = (process.env.GEMINI_API_KEY ?? extraEnv.GEMINI_API_KEY ?? '').trim()
			const geminiBaseUrl = (
				process.env.GEMINI_API_BASE_URL ??
				extraEnv.GEMINI_API_BASE_URL ??
				'https://generativelanguage.googleapis.com/v1beta'
			).trim()
			const streamingModel = (
				process.env.GEMINI_STT_STREAMING_MODEL ??
				extraEnv.GEMINI_STT_STREAMING_MODEL ??
				'gemini-transcribe-live-1'
			).trim()
			const batchModel = (
				process.env.GEMINI_STT_BATCH_MODEL ??
				extraEnv.GEMINI_STT_BATCH_MODEL ??
				'gemini-transcribe-1'
			).trim()
			const larkyBaseUrl = (
				process.env.LARKY_MAI_BASE_URL ??
				extraEnv.LARKY_MAI_BASE_URL ??
				''
			).trim()
			const larkyApiKey = (process.env.LARKY_API_KEY ?? extraEnv.LARKY_API_KEY ?? '').trim()

			const cfgRes = await fetch(`${baseUrl}/api/settings`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					llm: {
						baseUrl: process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1',
						model: llmModelArg ?? process.env.MAGPIE_MODEL ?? 'group/workflow',
						apiKey: process.env.MAGPIE_API_KEY ?? 'magpie',
						reasoningEffort: 'low',
					},
					stt:
						sttProvider === 'mai'
							? {
									provider: 'mai',
									...(larkyBaseUrl ? { maiBaseUrl: larkyBaseUrl } : {}),
									...(larkyApiKey ? { maiApiKey: larkyApiKey } : {}),
								}
							: {
									provider: 'gemini',
									baseUrl: geminiBaseUrl,
									...(geminiApiKey ? { apiKey: geminiApiKey } : {}),
									streamingModel,
									batchModel,
								},
				}),
			})
			if (!cfgRes.ok) throw new Error(`Failed to configure settings: HTTP ${cfgRes.status}`)
		}

		const { micPcm, remotePcm } = m4aPath
			? extractM4aDualPcm({
					m4aPath,
					startSec,
					durationSec,
					scratchDir: scratchAudioDir,
				})
			: buildSyntheticDualPcm(useMock ? 4 : durationSec)

		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
		page.on('pageerror', (err) => pageErrors.push(err.message))

		await page.goto(baseUrl)
		await page.getByRole('button', { name: '新建会议' }).first().click()
		const meetingTitle = m4aPath
			? `真实双轨回放 · ${basename(m4aPath, '.m4a')}`
			: '合成双轨回放自测'
		await page.getByLabel('标题').fill(meetingTitle)
		await page.getByRole('button', { name: '开始录制' }).click()
		await page.getByText('录制中').first().waitFor({ timeout: 15_000 })

		const listRes = await fetch(`${baseUrl}/api/meetings`)
		const { meetings } = (await listRes.json()) as { meetings: Array<{ id: string }> }
		const meetingId = meetings[0]?.id
		if (!meetingId) throw new Error('Meeting was not created')

		// Stream 200ms (3200 samples = 6400 bytes) PCM frames across both tracks
		const chunkBytes = 3200 * 2
		const totalBytes = Math.max(micPcm.byteLength, remotePcm.byteLength)
		const frameIntervalMs = useMock ? 25 : Math.round(200 / speed)

		for (let offset = 0; offset < totalBytes; offset += chunkBytes) {
			const micSlice = micPcm.subarray(offset, Math.min(micPcm.byteLength, offset + chunkBytes))
			const remSlice = remotePcm.subarray(
				offset,
				Math.min(remotePcm.byteLength, offset + chunkBytes),
			)

			const uploads: Promise<Response>[] = []
			if (micSlice.byteLength > 0) {
				uploads.push(
					fetch(`${baseUrl}/api/meetings/${meetingId}/ingest-pcm`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							track: 'mic',
							pcmBase64: micSlice.toString('base64'),
						}),
					}),
				)
			}
			if (remSlice.byteLength > 0) {
				uploads.push(
					fetch(`${baseUrl}/api/meetings/${meetingId}/ingest-pcm`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							track: 'remote',
							pcmBase64: remSlice.toString('base64'),
						}),
					}),
				)
			}
			await Promise.all(uploads)
			await new Promise((r) => setTimeout(r, frameIntervalMs))
		}

		// Allow in-flight streaming turn completions & periodic Workspace tool calls to settle
		await new Promise((r) => setTimeout(r, useMock ? 300 : 4000))
		await page.screenshot({ path: join(runOutDir, '01-live-workspace.png') })

		// Submit a live Selection-Note revision
		const annStart = performance.now()
		const annRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/annotations`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				scope: 'workspace',
				targetId: 'summary',
				quote: '会议重点',
				note: '请基于当前转录提炼一条明确的后续行动项写入摘要',
			}),
		})
		if (!annRes.ok) throw new Error(`Annotation submit failed: HTTP ${annRes.status}`)

		// Poll until annotation reaches 'applied'
		let detailAfterAnn: MeetingDetail | null = null
		const annDeadline = Date.now() + (useMock ? 5_000 : 45_000)
		while (Date.now() < annDeadline) {
			const dRes = await fetch(`${baseUrl}/api/meetings/${meetingId}`)
			const { meeting } = (await dRes.json()) as { meeting: MeetingDetail }
			if (meeting.annotations[0]?.status === 'applied') {
				detailAfterAnn = meeting
				break
			}
			await new Promise((r) => setTimeout(r, 500))
		}
		const annotationLatencyMs = Math.round(performance.now() - annStart)
		await page.screenshot({ path: join(runOutDir, '02-note-applied.png') })

		// End meeting -> runs MAI-Transcribe-2.5 calibration + Magpie post-meeting notes synthesis
		const endRes = await fetch(`${baseUrl}/api/meetings/${meetingId}/end`, {
			method: 'POST',
		})
		if (!endRes.ok) throw new Error(`End meeting failed: HTTP ${endRes.status}`)
		const { meeting: completed } = (await endRes.json()) as { meeting: MeetingDetail }

		await page.goto(`${baseUrl}/review/${meetingId}`)
		await page.getByText(/notes\.md · 终版/).waitFor({ timeout: 10_000 })
		await page.screenshot({ path: join(runOutDir, '03-post-review.png') })

		// Run Python 3 stdio JSON-RPC pptx-deck plugin
		const pptxRes = await fetch(`${baseUrl}/api/plugins/pptx-deck/run`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				commandId: 'generate-meeting-pptx',
				scope: 'meeting',
				meetingIds: [meetingId],
				inputs: { audience: '团队同步', maxSlides: 6 },
			}),
		})
		if (!pptxRes.ok) throw new Error(`PPTX plugin failed: HTTP ${pptxRes.status}`)
		const { run: pptxRun } = (await pptxRes.json()) as { run: PluginRunRecord }

		await page.getByRole('radio', { name: /产物/ }).click()
		await page.waitForTimeout(400)
		await page.screenshot({ path: join(runOutDir, '04-pptx-artifact.png') })

		const micTurns = completed.turns.filter((t) => t.track === 'mic')
		const remoteTurns = completed.turns.filter((t) => t.track === 'remote')
		const distinctSpeakers = [...new Set(completed.turns.map((t) => t.speaker))]
		const slidesResult = pptxRun.results.find((r) => r.kind === 'slides')
		const fileResult = pptxRun.results.find((r) => r.kind === 'file')
		const journalState = daemon.vault.getCaptureJournalState(meetingId)
		const tl = daemon.vault.loadMeetingTimeline(meetingId)
		const oracle = composeTimeline(tl.blocks, tl.clips)
		const sqlEqualsComposeTimeline =
			completed.turns.length === oracle.length &&
			completed.turns.every(
				(t, i) =>
					t.id === oracle[i]?.id && t.text === oracle[i]?.text && t.speaker === oracle[i]?.speaker,
			)
		const monotonicPerTrackTimestamps = [micTurns, remoteTurns].every((list) =>
			list.every((t, i) => i === 0 || t.startMs >= (list[i - 1]?.startMs ?? 0)),
		)
		const consecutiveDuplicateTurns = completed.turns.filter(
			(t, i) =>
				i > 0 &&
				t.track === completed.turns[i - 1]?.track &&
				t.text.trim().length > 0 &&
				t.text.trim() === completed.turns[i - 1]?.text.trim(),
		).length

		const report = {
			timestamp: new Date().toISOString(),
			mode: useMock ? 'mock' : 'live-mai-magpie',
			sourceAudio: m4aPath ? basename(m4aPath) : 'synthetic',
			clipWindowSec: { startSec, durationSec },
			totalElapsedMs: Math.round(performance.now() - t0),
			checks: {
				hasDualAudioFiles: completed.hasAudio.mic && completed.hasAudio.remote,
				totalCommittedTurns: completed.turns.length,
				micTurnCount: micTurns.length,
				remoteTurnCount: remoteTurns.length,
				distinctSpeakers,
				sqlEqualsComposeTimeline,
				monotonicPerTrackTimestamps,
				consecutiveDuplicateTurns,
				captureJournalHasUnresolved: journalState.hasUnresolved,
				workspaceRevision: completed.workspace.revision,
				timelineNodeCount: completed.workspace.timelineNodes.length,
				executiveDecisionsCount: completed.workspace.executiveSummary.decisions.length,
				executiveActionsCount: completed.workspace.executiveSummary.actions.length,
				annotationApplied: detailAfterAnn?.annotations[0]?.status === 'applied',
				annotationLatencyMs,
				postNotesOverviewLength: completed.notes.overview.length,
				postNotesDecisionsCount: completed.notes.decisions.length,
				postNotesActionsCount: completed.notes.actions.length,
				pptxPluginSucceeded: pptxRun.status === 'succeeded',
				pptxSlidesGenerated: slidesResult?.kind === 'slides' ? slidesResult.slides.length : 0,
				pptxFileBytes: fileResult?.kind === 'file' ? fileResult.sizeBytes : 0,
				browserPageErrors: pageErrors.length,
			},
			passed:
				completed.hasAudio.mic &&
				completed.hasAudio.remote &&
				completed.turns.length > 0 &&
				sqlEqualsComposeTimeline &&
				monotonicPerTrackTimestamps &&
				(useMock || consecutiveDuplicateTurns === 0) &&
				!journalState.hasUnresolved &&
				detailAfterAnn?.annotations[0]?.status === 'applied' &&
				completed.notes.overview.length > 0 &&
				pptxRun.status === 'succeeded' &&
				pageErrors.length === 0,
			artifactsDir: runOutDir,
		}

		writeFileSync(join(runOutDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
		console.log(JSON.stringify(report, null, 2))

		if (!report.passed) {
			process.exitCode = 1
		}
	} finally {
		await browser.close()
		await daemon.close()
		rmSync(tempVaultDir, { recursive: true, force: true })
		rmSync(scratchAudioDir, { recursive: true, force: true })
	}
}

main().catch((err) => {
	console.error(err)
	process.exit(1)
})
