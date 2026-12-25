import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SubstrateClient } from '../shared/substrateClient.ts'
import { SubstrateHttpError } from '../shared/substrateContract.ts'
import type {
	AudioTrack,
	ComputeTranscribeEngine,
	MeetingDocKind,
	MeetingStatus,
	TranscriptTurn,
} from '../shared/types.ts'

export interface CliResult {
	code: number
	stdout: string
}

export interface RunCliOptions {
	stdin?: string
	fetchImpl?: typeof fetch
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
	const idx = argv.indexOf(flag)
	if (idx < 0) return undefined
	const next = argv[idx + 1]
	if (next === undefined || next.startsWith('--')) return undefined
	return next
}

function hasFlag(argv: readonly string[], flag: string): boolean {
	return argv.includes(flag)
}

function parseOptionalInt(raw: string | undefined, label: string): number | undefined {
	if (raw === undefined) return undefined
	const num = Number(raw)
	if (!Number.isInteger(num)) {
		throw new Error(`Invalid integer for ${label}: ${raw}`)
	}
	return num
}

function parseOptionalNumber(raw: string | undefined, label: string): number | undefined {
	if (raw === undefined) return undefined
	const num = Number(raw)
	if (!Number.isFinite(num)) {
		throw new Error(`Invalid number for ${label}: ${raw}`)
	}
	return num
}

function parseCsvFlag(raw: string | undefined): string[] | undefined {
	if (raw === undefined) return undefined
	return raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)
}

function parseMeetingWriteFlags(
	argv: readonly string[],
	allowNullReset: boolean,
): { ok: true; payload: Record<string, unknown> } | { ok: false; stdout: string } {
	const parseOptionalJsonFlag = (flag: string) => {
		const raw = readFlag(argv, flag)
		if (!raw) return { ok: true as const, value: undefined }
		try {
			return { ok: true as const, value: JSON.parse(raw) as unknown }
		} catch {
			return { ok: false as const, stdout: `Invalid JSON in ${flag}` }
		}
	}
	const attendees = parseOptionalJsonFlag('--attendees-json')
	if (!attendees.ok) return attendees
	const metadata = parseOptionalJsonFlag('--metadata-json')
	if (!metadata.ok) return metadata

	const agendaFile = readFlag(argv, '--agenda-file')
	const agenda = agendaFile ? readFileSync(agendaFile, 'utf8') : readFlag(argv, '--agenda')
	const tagNames = parseCsvFlag(readFlag(argv, '--tags'))
	const ifMatchRevision = parseOptionalInt(readFlag(argv, '--if-rev'), '--if-rev')
	const title = readFlag(argv, '--title')
	const scene = readFlag(argv, '--scene')
	const status = readFlag(argv, '--status')
	const mode = readFlag(argv, '--mode')
	const rawStart = readFlag(argv, '--start')
	const rawEnd = readFlag(argv, '--end')
	const attendance = readFlag(argv, '--attendance')
	const seriesName = readFlag(argv, '--series')
	const rawSeriesId = readFlag(argv, '--series-id')
	const description = readFlag(argv, '--description')

	const nullable = (val: string | undefined) => (allowNullReset && val === 'null' ? null : val)
	return {
		ok: true,
		payload: {
			...(title ? { title } : {}),
			...(scene ? { scene } : {}),
			...(status ? { status } : {}),
			...(mode ? { mode } : {}),
			...(allowNullReset
				? {
						...(rawStart !== undefined ? { scheduledStartAt: nullable(rawStart) } : {}),
						...(rawEnd !== undefined ? { scheduledEndAt: nullable(rawEnd) } : {}),
						...(rawSeriesId !== undefined ? { seriesId: nullable(rawSeriesId) } : {}),
					}
				: {
						...(rawStart ? { scheduledStartAt: rawStart } : {}),
						...(rawEnd ? { scheduledEndAt: rawEnd } : {}),
						...(rawSeriesId ? { seriesId: rawSeriesId } : {}),
					}),
			...(attendance ? { attendance } : {}),
			...(seriesName ? { seriesName } : {}),
			...(tagNames ? { tagNames } : {}),
			...(attendees.value !== undefined ? { attendees: attendees.value } : {}),
			...(agenda !== undefined ? { agenda } : {}),
			...(description !== undefined ? { description } : {}),
			...(metadata.value !== undefined ? { metadata: metadata.value } : {}),
			...(ifMatchRevision !== undefined ? { ifMatchRevision } : {}),
		},
	}
}

function readTextPayload(argv: readonly string[], options?: RunCliOptions): string {
	const inlineText = readFlag(argv, '--text')
	if (inlineText !== undefined) return inlineText
	const filePath = readFlag(argv, '--file')
	if (filePath) return readFileSync(filePath, 'utf8')
	if (hasFlag(argv, '--stdin')) {
		return options?.stdin !== undefined ? options.stdin : readFileSync(0, 'utf8')
	}
	throw new Error('Provide content via --text <str>, --file <path>, or --stdin')
}

function readJsonPayload(argv: readonly string[], options?: RunCliOptions): unknown {
	const filePath = readFlag(argv, '--file')
	let raw: string
	if (filePath) {
		raw = readFileSync(filePath, 'utf8')
	} else if (hasFlag(argv, '--stdin')) {
		raw = options?.stdin !== undefined ? options.stdin : readFileSync(0, 'utf8')
	} else {
		throw new Error('Provide JSON payload via --file <path> or --stdin')
	}
	try {
		return JSON.parse(raw)
	} catch {
		throw new Error('Invalid JSON payload')
	}
}

function extractPositionalArgs(argv: readonly string[]): string[] {
	const out: string[] = []
	const booleanFlags = new Set(['--json', '--stdin', '--allow-track-drop', '--help', '-h'])
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i]
		if (!token) continue
		if (token.startsWith('--') || token === '-h') {
			if (!booleanFlags.has(token)) {
				i += 1
			}
			continue
		}
		out.push(token)
	}
	return out
}

function formatHelp(): string {
	return [
		'roso - local-first stateless meeting intelligence CLI',
		'',
		'Global flags: [--url <daemonUrl>] [--json] [--if-rev <n>]',
		'Exit codes: 0 = ok, 2 = 409 Conflict (CAS_MISMATCH / RECORDING_ACTIVE), 1 = error',
		'',
		'Usage:',
		'  roso live',
		'  roso settings show',
		'  roso workspace rebuild',
		'  roso meetings list [--q <q>] [--status pre|live|paused|completed] [--series <id>] [--tag <id>]',
		'                     [--scheduled-from <iso>] [--scheduled-to <iso>] [--created-from <iso>] [--created-to <iso>]',
		'                     [--updated-since <iso>] [--cursor <c>] [--sort scheduled|scheduled_asc|updated_asc] [--limit <n>] [--offset <n>]',
		'  roso meetings resolve <externalKey>',
		'  roso meetings show <idOrKey> [--include meta,context,notes,actions,entities,transcript] [--transcript-offset <n>] [--transcript-limit <n>]',
		'  roso meetings create <title> [--scene <scene>] [--mode dual|mic|remote]',
		'  roso meetings upsert --external-key <key> [--title <t>] [--scene <s>] [--status pre|completed] [--mode dual|mic|remote]',
		'                       [--start <iso>] [--end <iso>] [--attendance attending|tentative|declined] [--series <name>] [--series-id <id>]',
		'                       [--tags <a,b>] [--attendees-json <json>] [--agenda-file <path>] [--description <str>] [--metadata-json <json>] [--if-rev <n>]',
		'  roso meetings update <idOrKey> [--title <t>] [--scene <s>] [--status pre|completed] [--mode dual|mic|remote]',
		'                       [--start <iso|null>] [--end <iso|null>] [--attendance attending|tentative|declined] [--series <name>] [--series-id <id|null>]',
		'                       [--tags <a,b>] [--agenda <str>] [--agenda-file <path>] [--description <str>] [--attendees-json <json>] [--metadata-json <json>] [--if-rev <n>]',
		'  roso meetings start|pause|resume|end <idOrKey>',
		'  roso audio inspect <idOrKey>',
		'  roso compute transcribe <idOrKey> --track mic|remote --engine mai|kiwy|gemini [--from-ms <n>] [--to-ms <n>] [--hotwords <a,b>] [--language <lang>]',
		'  roso transcript get <idOrKey> [--offset <n>] [--limit <n>] [--track mic|remote]',
		'  roso transcript put <idOrKey> --if-rev <n> (--file <jsonPath> | --stdin) [--allow-track-drop]',
		'  roso transcript patch <idOrKey> (--file <jsonPath> | --stdin) [--if-rev <n>]',
		'  roso notes get <idOrKey>',
		'  roso notes put <idOrKey> --if-rev <n> (--file <jsonPath> | --stdin)',
		'  roso docs list <idOrKey> [--kind context|report|asr-diff|note]',
		'  roso docs get <idOrKey> <slug>',
		'  roso docs put <idOrKey> <slug> --kind context|report|asr-diff|note (--text <str> | --file <path> | --stdin)',
		'                [--title <title>] [--source <src>] [--sort-order <n>] [--source-transcript-rev <n>] [--if-rev <n>]',
		'  roso docs rm <idOrKey> <slug> --if-rev <n>',
		'  roso actions list [--status open|done|dismissed|all] [--owner <name>] [--series <id>] [--updated-since <iso>] [--limit <n>]',
		'  roso actions set <idOrKey> <actionId> [--done true|false] [--dismissed true|false]',
		'  roso actions batch <idOrKey> [--done true|false] [--dismissed true|false] [--ids a1,a2] [--only-open true|false]',
		'  roso people list [--q <query>]',
		'  roso people upsert --name <name> [--title <t>] [--background <bg>] [--email <e>] [--avatar <url>] [--aliases <a,b>] [--color <c>]',
		'  roso people delete <personId>',
		'  roso tags list | create <name> [--color <c>] | delete <tagId>',
		'  roso series list | create <name> [--color <c>] [--description <d>] | delete <seriesId> | merge <sourceId> <targetId>',
		'  roso glossary get | add <term1> [term2 ...] [--terms <a,b>]',
		'  roso search <query> [--scope all|meta|content] [--limit <n>]',
		'  roso plugins list | run <pluginId> <commandId> <meetingId[,meetingId2]>',
	].join('\n')
}

export async function runCli(
	argv: readonly string[],
	daemonUrl: string,
	options?: RunCliOptions,
): Promise<CliResult> {
	const jsonMode = hasFlag(argv, '--json')
	const positionals = extractPositionalArgs(argv)
	const [cmd, sub, arg1, arg2, arg3] = positionals

	if (!cmd || argv.includes('--help') || argv.includes('-h')) {
		return { code: 0, stdout: formatHelp() }
	}

	const client = new SubstrateClient({
		baseUrl: daemonUrl,
		fetchImpl: options?.fetchImpl,
	})

	const ok = (payload: unknown): CliResult => ({
		code: 0,
		stdout: JSON.stringify(payload),
	})

	try {
		if (cmd === 'live') {
			return ok(await client.request('GET', '/api/live'))
		}

		if (cmd === 'settings' && sub === 'show') {
			return ok(await client.request('GET', '/api/settings'))
		}

		if (cmd === 'workspace' && sub === 'rebuild') {
			return ok(await client.request('POST', '/api/workspace/rebuild'))
		}

		if (cmd === 'meetings') {
			if (sub === 'list') {
				const status = readFlag(argv, '--status') as MeetingStatus | undefined
				const sort = readFlag(argv, '--sort') as
					'scheduled' | 'scheduled_asc' | 'updated_asc' | undefined
				return ok(
					await client.listMeetings({
						q: readFlag(argv, '--q'),
						status,
						seriesId: readFlag(argv, '--series'),
						tagId: readFlag(argv, '--tag'),
						scheduledFrom: readFlag(argv, '--scheduled-from'),
						scheduledTo: readFlag(argv, '--scheduled-to'),
						createdFrom: readFlag(argv, '--created-from'),
						createdTo: readFlag(argv, '--created-to'),
						updatedSince: readFlag(argv, '--updated-since'),
						cursor: readFlag(argv, '--cursor'),
						sort,
						limit: parseOptionalInt(readFlag(argv, '--limit'), '--limit'),
						offset: parseOptionalInt(readFlag(argv, '--offset'), '--offset'),
					}),
				)
			}

			if (sub === 'resolve' && arg1) {
				return ok(await client.getMeetingByExternalKey(arg1))
			}

			if (sub === 'create' && arg1) {
				const scene = readFlag(argv, '--scene')
				const mode = readFlag(argv, '--mode')
				return ok(
					await client.request('POST', '/api/meetings', {
						title: arg1,
						...(scene ? { scene } : {}),
						...(mode ? { mode } : {}),
					}),
				)
			}

			if (sub === 'upsert') {
				const externalKey = readFlag(argv, '--external-key')
				if (!externalKey) {
					return { code: 1, stdout: 'Missing required --external-key' }
				}
				const parsed = parseMeetingWriteFlags(argv, false)
				if (!parsed.ok) return { code: 1, stdout: parsed.stdout }
				return ok(await client.upsertMeeting({ externalKey, ...parsed.payload }))
			}

			if (sub === 'update' && arg1) {
				const meetingId = await client.resolveIdOrExternalKey(arg1)
				const parsed = parseMeetingWriteFlags(argv, true)
				if (!parsed.ok) return { code: 1, stdout: parsed.stdout }
				return ok(await client.updateMeeting(meetingId, parsed.payload))
			}

			if (sub === 'show' && arg1) {
				const meetingId = await client.resolveIdOrExternalKey(arg1)
				const include = parseCsvFlag(readFlag(argv, '--include'))
				const transcriptOffset = parseOptionalInt(
					readFlag(argv, '--transcript-offset'),
					'--transcript-offset',
				)
				const transcriptLimit = parseOptionalInt(
					readFlag(argv, '--transcript-limit'),
					'--transcript-limit',
				)
				return ok(
					await client.getMeeting(meetingId, {
						include,
						transcriptOffset,
						transcriptLimit,
					}),
				)
			}

			if ((sub === 'start' || sub === 'pause' || sub === 'resume' || sub === 'end') && arg1) {
				const meetingId = await client.resolveIdOrExternalKey(arg1)
				return ok(
					await client.request('POST', `/api/meetings/${encodeURIComponent(meetingId)}/${sub}`),
				)
			}
		}

		if (cmd === 'audio' && sub === 'inspect' && arg1) {
			const meetingId = await client.resolveIdOrExternalKey(arg1)
			return ok(await client.getMeetingAudio(meetingId))
		}

		if (cmd === 'compute' && sub === 'transcribe' && arg1) {
			const meetingId = await client.resolveIdOrExternalKey(arg1)
			const track = readFlag(argv, '--track') as AudioTrack | undefined
			const engine = readFlag(argv, '--engine') as ComputeTranscribeEngine | undefined
			if (!track || !engine) {
				return { code: 1, stdout: 'Missing required --track and --engine flags' }
			}
			const fromMs = parseOptionalNumber(readFlag(argv, '--from-ms'), '--from-ms')
			const toMs = parseOptionalNumber(readFlag(argv, '--to-ms'), '--to-ms')
			const hotwords = parseCsvFlag(readFlag(argv, '--hotwords'))
			const language = readFlag(argv, '--language')
			return ok(
				await client.computeTranscribe(meetingId, {
					track,
					engine,
					...(fromMs !== undefined ? { fromMs } : {}),
					...(toMs !== undefined ? { toMs } : {}),
					...(hotwords !== undefined ? { hotwords } : {}),
					...(language ? { language } : {}),
				}),
			)
		}

		if (cmd === 'transcript' && arg1) {
			const meetingId = await client.resolveIdOrExternalKey(arg1)
			if (sub === 'get') {
				const offset = parseOptionalInt(readFlag(argv, '--offset'), '--offset')
				const limit = parseOptionalInt(readFlag(argv, '--limit'), '--limit')
				const track = readFlag(argv, '--track') as AudioTrack | undefined
				return ok(await client.getTranscript(meetingId, { offset, limit, track }))
			}
			if (sub === 'put') {
				const ifMatchRevision = parseOptionalInt(readFlag(argv, '--if-rev'), '--if-rev')
				if (ifMatchRevision === undefined) {
					return { code: 1, stdout: 'Missing required --if-rev <n> for transcript put' }
				}
				const payload = readJsonPayload(argv, options)
				const turns = Array.isArray(payload)
					? (payload as TranscriptTurn[])
					: payload &&
						  typeof payload === 'object' &&
						  Array.isArray((payload as { turns?: unknown }).turns)
						? ((payload as { turns: TranscriptTurn[] }).turns as TranscriptTurn[])
						: null
				if (!turns) {
					return {
						code: 1,
						stdout: 'Transcript JSON must be an array of turns or { turns: [...] }',
					}
				}
				const allowTrackDrop =
					hasFlag(argv, '--allow-track-drop') ||
					(payload &&
						typeof payload === 'object' &&
						(payload as { allowTrackDrop?: unknown }).allowTrackDrop === true)
				return ok(
					await client.putTranscript(meetingId, {
						ifMatchRevision,
						completeSnapshot: true,
						...(allowTrackDrop ? { allowTrackDrop: true } : {}),
						turns,
					}),
				)
			}
			if (sub === 'patch') {
				const ifMatchRevision = parseOptionalInt(readFlag(argv, '--if-rev'), '--if-rev')
				const payload = readJsonPayload(argv, options)
				const ops = Array.isArray(payload)
					? payload
					: payload &&
						  typeof payload === 'object' &&
						  Array.isArray((payload as { ops?: unknown }).ops)
						? (payload as { ops: unknown[] }).ops
						: null
				if (!ops) {
					return { code: 1, stdout: 'Patch JSON must be an array of ops or { ops: [...] }' }
				}
				const bodyRev =
					ifMatchRevision !== undefined
						? ifMatchRevision
						: payload &&
							  typeof payload === 'object' &&
							  typeof (payload as { ifMatchRevision?: unknown }).ifMatchRevision === 'number'
							? ((payload as { ifMatchRevision: number }).ifMatchRevision as number)
							: undefined
				return ok(
					await client.patchTranscript(meetingId, {
						...(bodyRev !== undefined ? { ifMatchRevision: bodyRev } : {}),
						ops,
					}),
				)
			}
		}

		if (cmd === 'notes' && arg1) {
			const meetingId = await client.resolveIdOrExternalKey(arg1)
			if (sub === 'get') {
				return ok(await client.getNotes(meetingId))
			}
			if (sub === 'put') {
				const ifMatchRevision = parseOptionalInt(readFlag(argv, '--if-rev'), '--if-rev')
				if (ifMatchRevision === undefined) {
					return { code: 1, stdout: 'Missing required --if-rev <n> for notes put' }
				}
				const payload = readJsonPayload(argv, options)
				if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
					return { code: 1, stdout: 'Notes JSON must be an object' }
				}
				const rec = payload as Record<string, unknown>
				return ok(
					await client.putNotes(meetingId, {
						ifMatchRevision,
						overview: typeof rec.overview === 'string' ? rec.overview : '',
						decisions: Array.isArray(rec.decisions) ? (rec.decisions as string[]) : [],
						actions: Array.isArray(rec.actions)
							? (rec.actions as Array<{
									id?: string
									text: string
									owner?: string
									done?: boolean
								}>)
							: [],
						...(Array.isArray(rec.risks) ? { risks: rec.risks as string[] } : {}),
						...(Array.isArray(rec.chapters)
							? { chapters: rec.chapters as Array<{ at: number; label: string }> }
							: {}),
						...(typeof rec.sourceTranscriptRevision === 'number'
							? { sourceTranscriptRevision: rec.sourceTranscriptRevision }
							: {}),
					}),
				)
			}
		}

		if (cmd === 'docs' && arg1) {
			const meetingId = await client.resolveIdOrExternalKey(arg1)
			if (sub === 'list') {
				const kind = readFlag(argv, '--kind') as MeetingDocKind | undefined
				return ok(await client.listDocuments(meetingId, { kind }))
			}
			if (sub === 'get' && arg2) {
				return ok(await client.getDocument(meetingId, arg2))
			}
			if (sub === 'put' && arg2) {
				const kind = readFlag(argv, '--kind') as MeetingDocKind | undefined
				if (!kind) {
					return { code: 1, stdout: 'Missing required --kind for docs put' }
				}
				const content = readTextPayload(argv, options)
				const title = readFlag(argv, '--title')
				const source = readFlag(argv, '--source')
				const sortOrder = parseOptionalInt(readFlag(argv, '--sort-order'), '--sort-order')
				const sourceTranscriptRevision = parseOptionalInt(
					readFlag(argv, '--source-transcript-rev'),
					'--source-transcript-rev',
				)
				const ifMatchRevision = parseOptionalInt(readFlag(argv, '--if-rev'), '--if-rev')
				return ok(
					await client.putDocument(meetingId, arg2, {
						kind,
						content,
						...(title ? { title } : {}),
						...(source ? { source } : {}),
						...(sortOrder !== undefined ? { sortOrder } : {}),
						...(sourceTranscriptRevision !== undefined ? { sourceTranscriptRevision } : {}),
						...(ifMatchRevision !== undefined ? { ifMatchRevision } : {}),
					}),
				)
			}
			if (sub === 'rm' && arg2) {
				const ifMatchRevision = parseOptionalInt(readFlag(argv, '--if-rev'), '--if-rev')
				if (ifMatchRevision === undefined) {
					return { code: 1, stdout: 'Missing required --if-rev <n> for docs rm' }
				}
				return ok(await client.deleteDocument(meetingId, arg2, ifMatchRevision))
			}
		}

		if (cmd === 'actions') {
			if (sub === 'list') {
				const status = readFlag(argv, '--status') as
					'open' | 'done' | 'dismissed' | 'all' | undefined
				return ok(
					await client.listActions({
						status,
						owner: readFlag(argv, '--owner'),
						seriesId: readFlag(argv, '--series'),
						updatedSince: readFlag(argv, '--updated-since'),
						limit: parseOptionalInt(readFlag(argv, '--limit'), '--limit'),
					}),
				)
			}
			if (sub === 'set' && arg1 && arg2) {
				const meetingId = await client.resolveIdOrExternalKey(arg1)
				const doneRaw = readFlag(argv, '--done')
				const dismissedRaw = readFlag(argv, '--dismissed')
				if (
					doneRaw !== 'true' &&
					doneRaw !== 'false' &&
					dismissedRaw !== 'true' &&
					dismissedRaw !== 'false'
				) {
					return { code: 1, stdout: 'Provide --done true|false or --dismissed true|false' }
				}
				return ok(
					await client.setActionStatus(meetingId, arg2, {
						...(doneRaw === 'true' || doneRaw === 'false' ? { done: doneRaw === 'true' } : {}),
						...(dismissedRaw === 'true' || dismissedRaw === 'false'
							? { dismissed: dismissedRaw === 'true' }
							: {}),
					}),
				)
			}
			if (sub === 'batch' && arg1) {
				const meetingId = await client.resolveIdOrExternalKey(arg1)
				const doneRaw = readFlag(argv, '--done')
				const dismissedRaw = readFlag(argv, '--dismissed')
				const onlyOpenRaw = readFlag(argv, '--only-open')
				const actionIds = parseCsvFlag(readFlag(argv, '--ids'))
				if (
					doneRaw !== 'true' &&
					doneRaw !== 'false' &&
					dismissedRaw !== 'true' &&
					dismissedRaw !== 'false'
				) {
					return { code: 1, stdout: 'Provide --done true|false or --dismissed true|false' }
				}
				return ok(
					await client.batchSetActionsStatus(meetingId, {
						...(doneRaw === 'true' || doneRaw === 'false' ? { done: doneRaw === 'true' } : {}),
						...(dismissedRaw === 'true' || dismissedRaw === 'false'
							? { dismissed: dismissedRaw === 'true' }
							: {}),
						...(actionIds && actionIds.length > 0 ? { actionIds } : {}),
						...(onlyOpenRaw === 'true' || onlyOpenRaw === 'false'
							? { onlyOpen: onlyOpenRaw === 'true' }
							: {}),
					}),
				)
			}
		}

		if (cmd === 'people') {
			if (sub === 'list') {
				const q = readFlag(argv, '--q')
				const qs = q ? `?q=${encodeURIComponent(q)}` : ''
				return ok(await client.request('GET', `/api/people${qs}`))
			}
			if (sub === 'upsert') {
				const name = readFlag(argv, '--name')
				if (!name) return { code: 1, stdout: 'Missing required --name' }
				const title = readFlag(argv, '--title')
				const background = readFlag(argv, '--background')
				const email = readFlag(argv, '--email')
				const avatar = readFlag(argv, '--avatar')
				const aliases = parseCsvFlag(readFlag(argv, '--aliases'))
				const color = readFlag(argv, '--color')
				return ok(
					await client.request('POST', '/api/people', {
						name,
						...(title ? { title } : {}),
						...(background ? { background } : {}),
						...(email ? { email } : {}),
						...(avatar ? { avatar } : {}),
						...(aliases ? { aliases } : {}),
						...(color ? { color } : {}),
					}),
				)
			}
			if (sub === 'delete' && arg1) {
				return ok(await client.request('DELETE', `/api/people/${encodeURIComponent(arg1)}`))
			}
		}

		if (cmd === 'tags') {
			if (sub === 'list') return ok(await client.request('GET', '/api/tags'))
			if (sub === 'create' && arg1) {
				const color = readFlag(argv, '--color')
				return ok(
					await client.request('POST', '/api/tags', { name: arg1, ...(color ? { color } : {}) }),
				)
			}
			if (sub === 'delete' && arg1) {
				return ok(await client.request('DELETE', `/api/tags/${encodeURIComponent(arg1)}`))
			}
		}

		if (cmd === 'series') {
			if (sub === 'list') return ok(await client.request('GET', '/api/series'))
			if (sub === 'create' && arg1) {
				const color = readFlag(argv, '--color')
				const description = readFlag(argv, '--description')
				return ok(
					await client.request('POST', '/api/series', {
						name: arg1,
						...(color ? { color } : {}),
						...(description ? { description } : {}),
					}),
				)
			}
			if (sub === 'delete' && arg1) {
				return ok(await client.request('DELETE', `/api/series/${encodeURIComponent(arg1)}`))
			}
			if (sub === 'merge' && arg1 && arg2) {
				return ok(
					await client.request('POST', `/api/series/${encodeURIComponent(arg1)}/merge`, {
						targetSeriesId: arg2,
					}),
				)
			}
		}

		if (cmd === 'glossary') {
			if (sub === 'get') return ok(await client.request('GET', '/api/glossary'))
			if (sub === 'add') {
				const flagTerms = parseCsvFlag(readFlag(argv, '--terms')) ?? []
				const posTerms = positionals.slice(2)
				const terms = [...flagTerms, ...posTerms].filter(Boolean)
				if (terms.length === 0) {
					return { code: 1, stdout: 'Provide at least one term for glossary add' }
				}
				return ok(await client.request('POST', '/api/glossary/terms', { terms }))
			}
		}

		if (cmd === 'search' && sub) {
			const params = new URLSearchParams()
			params.set('q', sub)
			const scope = readFlag(argv, '--scope')
			const limit = parseOptionalInt(readFlag(argv, '--limit'), '--limit')
			if (scope) params.set('scope', scope)
			if (limit !== undefined) params.set('limit', String(limit))
			return ok(await client.request('GET', `/api/search?${params.toString()}`))
		}

		if (cmd === 'plugins') {
			if (sub === 'list') {
				return ok(await client.request('GET', '/api/plugins'))
			}
			if (sub === 'run' && arg1 && arg2 && arg3) {
				const meetingIds = arg3
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean)
				const scope = meetingIds.length > 1 ? 'workspace' : 'meeting'
				return ok(
					await client.request('POST', `/api/plugins/${encodeURIComponent(arg1)}/run`, {
						commandId: arg2,
						scope,
						meetingIds,
					}),
				)
			}
		}

		return { code: 1, stdout: `Unknown command: ${argv.join(' ')}` }
	} catch (err) {
		if (err instanceof SubstrateHttpError) {
			const exitCode = err.status === 409 ? 2 : 1
			if (jsonMode) {
				return { code: exitCode, stdout: JSON.stringify(err.toJSON()) }
			}
			return {
				code: exitCode,
				stdout: `Daemon error: HTTP ${err.status} (${err.code}) ${err.message}${
					err.currentRevision !== undefined ? ` [currentRevision=${err.currentRevision}]` : ''
				}`,
			}
		}
		const message = err instanceof Error ? err.message : String(err)
		if (jsonMode) {
			return { code: 1, stdout: JSON.stringify({ error: 'CLI_ERROR', message }) }
		}
		return { code: 1, stdout: message }
	}
}

const isEntrypoint =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
	const args = process.argv.slice(2)
	const urlIdx = args.indexOf('--url')
	let daemonUrl = `http://127.0.0.1:${process.env.ROSO_DAEMON_PORT ?? 37068}`
	if (urlIdx >= 0) {
		const val = args[urlIdx + 1]
		if (!val || val.startsWith('-')) {
			console.error('Missing value for --url')
			process.exit(1)
		}
		daemonUrl = val
	}
	const cleanedArgs = urlIdx >= 0 ? args.filter((_, i) => i !== urlIdx && i !== urlIdx + 1) : args
	runCli(cleanedArgs, daemonUrl).then((result) => {
		console.log(result.stdout)
		process.exit(result.code)
	})
}
