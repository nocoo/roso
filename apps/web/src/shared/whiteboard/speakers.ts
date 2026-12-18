import type { MeetingDetail, WorkspaceEntity } from '../types.ts'
import type {
	WhiteboardColorToken,
	WhiteboardSpeakerIdentity,
	WhiteboardSpeakerIdentityKind,
} from './types.ts'

const PALETTE_CYCLE: readonly WhiteboardColorToken[] = ['blue', 'green', 'yellow', 'pink', 'ink']

const GENERIC_REMOTE_LABELS = new Set([
	'远端',
	'对方',
	'参会人',
	'未知',
	'speaker',
	'remote',
	'unknown',
	'guest',
])

function isGenericSpeakerLabel(raw: string): boolean {
	const cleaned = raw.trim().toLowerCase()
	if (!cleaned) return true
	if (GENERIC_REMOTE_LABELS.has(cleaned)) return true
	if (/^远端[-_\s]*\d+$/.test(cleaned)) return true
	if (/^speaker[-_\s]*\d+$/i.test(cleaned)) return true
	return false
}

export function makeSpeakerKey(
	meetingId: string,
	track: 'mic' | 'remote' | 'unknown',
	rawSpeaker: string,
): string {
	const normalizedRaw = rawSpeaker.trim() || 'unknown'
	return `${meetingId}::${track}::${normalizedRaw}`
}

function classifySpeakerIdentity(args: {
	track: 'mic' | 'remote' | 'unknown'
	rawSpeaker: string
	hasOverlapOnly: boolean
	entityBySpeakerLabel: ReadonlyMap<string, WorkspaceEntity>
}): WhiteboardSpeakerIdentityKind {
	if (args.hasOverlapOnly) return 'overlap'
	if (args.track === 'mic') return 'confirmed'
	if (args.entityBySpeakerLabel.has(args.rawSpeaker.trim())) return 'confirmed'
	if (isGenericSpeakerLabel(args.rawSpeaker)) return 'unknown_track'
	return 'candidate'
}

export function buildSpeakerCatalog(
	meeting: Pick<MeetingDetail, 'id' | 'turns' | 'workspace' | 'attendees'>,
): WhiteboardSpeakerIdentity[] {
	const entityByLabel = new Map<string, WorkspaceEntity>()
	const personEntities: WorkspaceEntity[] = []
	for (const entity of meeting.workspace.entities) {
		if (entity.kind === 'person') {
			personEntities.push(entity)
			if (entity.speakerLabel?.trim()) {
				entityByLabel.set(entity.speakerLabel.trim(), entity)
			}
		}
	}

	const stats = new Map<
		string,
		{
			track: 'mic' | 'remote'
			rawSpeaker: string
			turnCount: number
			durationMs: number
			nonOverlapCount: number
		}
	>()

	for (const turn of meeting.turns) {
		if (turn.final === false) continue
		const rawSpeaker = turn.speaker.trim() || (turn.track === 'mic' ? '我' : '远端')
		const key = makeSpeakerKey(meeting.id, turn.track, rawSpeaker)
		const durMs = Math.max(800, Math.max(0, turn.endMs - turn.startMs))
		const prev = stats.get(key)
		if (prev) {
			prev.turnCount += 1
			prev.durationMs += durMs
			if (!turn.overlap) prev.nonOverlapCount += 1
		} else {
			stats.set(key, {
				track: turn.track,
				rawSpeaker,
				turnCount: 1,
				durationMs: durMs,
				nonOverlapCount: turn.overlap ? 0 : 1,
			})
		}
	}

	const sortedSpeakers = [...stats.entries()].sort((a, b) => b[1].durationMs - a[1].durationMs)

	// Detect duplicate display names across distinct speakerKeys so the UI separates them clearly.
	const baseNames = new Map<string, number>()
	for (const [, info] of sortedSpeakers) {
		const matchedEntity = entityByLabel.get(info.rawSpeaker)
		const baseName = matchedEntity?.name.trim() || info.rawSpeaker
		baseNames.set(baseName, (baseNames.get(baseName) ?? 0) + 1)
	}

	const participants: WhiteboardSpeakerIdentity[] = []
	const seenDisplayNames = new Set<string>()
	let colorIdx = 0

	for (const [speakerKey, info] of sortedSpeakers) {
		const matchedEntity = entityByLabel.get(info.rawSpeaker)
		const baseName = matchedEntity?.name.trim() || info.rawSpeaker
		const isDuplicateName = (baseNames.get(baseName) ?? 0) > 1
		const displayName = isDuplicateName
			? `${baseName} (${info.track === 'mic' ? '本机' : info.rawSpeaker})`
			: baseName
		seenDisplayNames.add(baseName)
		seenDisplayNames.add(displayName)

		participants.push({
			speakerKey,
			displayName,
			track: info.track,
			rawSpeaker: info.rawSpeaker,
			identityKind: classifySpeakerIdentity({
				track: info.track,
				rawSpeaker: info.rawSpeaker,
				hasOverlapOnly: info.nonOverlapCount === 0,
				entityBySpeakerLabel: entityByLabel,
			}),
			colorToken: PALETTE_CYCLE[colorIdx % PALETTE_CYCLE.length] ?? 'blue',
			turnCount: info.turnCount,
			durationMs: info.durationMs,
		})
		colorIdx += 1
	}

	// Mentioned-only participants (from attendees or person entities who never spoke in turns)
	const mentionedCandidates = [
		...(meeting.attendees ?? []).map((a) => a.name.trim()),
		...personEntities.map((e) => e.name.trim()),
	].filter(Boolean)

	for (const name of mentionedCandidates) {
		if (seenDisplayNames.has(name)) continue
		seenDisplayNames.add(name)
		participants.push({
			speakerKey: makeSpeakerKey(meeting.id, 'unknown', `mentioned:${name}`),
			displayName: name,
			track: 'unknown',
			rawSpeaker: name,
			identityKind: 'mentioned_only',
			colorToken: 'ink',
			turnCount: 0,
			durationMs: 0,
		})
	}

	return participants
}
