import { createHash, randomUUID } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
	applyExternalContextUpdate,
	type ContextUpdateInput,
	canonicalJsonEqual,
	hasUnclosedCodeFence,
	isDataImageUrl,
	MAX_GLOSSARY_ADD_BATCH,
	MAX_MCP_RESOURCE_BYTES,
	MAX_METADATA_BYTES,
	normalizeAttendance,
	normalizeAttendees,
	normalizeAvatarField,
	normalizeCandyTone,
	normalizeExternalKey,
	normalizePersonAliases,
	normalizeSeriesColor,
	normalizeUtcIso,
	OpenPlatformConflictError,
	OpenPlatformNotFoundError,
	OpenPlatformPayloadTooLargeError,
	OpenPlatformValidationError,
	parseAvatarImagePayload,
	parseExternalContextSections,
	pickNextSeriesColor,
	serializeExternalContextTail,
	shallowMergeMetadata,
	truncateUtf8WithNotice,
	validateScheduledRange,
} from '../shared/contextSections.ts'
import { applyActionStatusTarget, normalizeActionStatusTarget } from '../shared/actionStatus.ts'
import { mergeMeetingHotwords } from '../shared/meetingBrief.ts'
import type {
	ActionItem,
	ActionStatusFilter,
	ActionStatusPatch,
	AggregatedActionItem,
	AudioTrack,
	BatchActionStatusPatch,
	CandyAvatarTone,
	ExternalContextSection,
	LocalSyncBlobItem,
	LocalSyncInventory,
	LocalSyncMeetingItem,
	MeetingAttendance,
	MeetingAttendee,
	MeetingDetail,
	MeetingDocKind,
	MeetingDocRecord,
	MeetingDocSummary,
	MeetingDocTombstone,
	MeetingResourceHashes,
	MeetingRevisions,
	MeetingScene,
	MeetingSeries,
	MeetingStatus,
	MeetingSummary,
	MeetingSyncStatus,
	MeetingUsageSummary,
	PersonProfile,
	PluginRunRecord,
	PostMeetingNotes,
	ReasoningEffort,
	RecordingMode,
	RosoProgressState,
	SearchMatchSource,
	SearchScope,
	StatsRange,
	TagColor,
	TranscriptTurn,
	TranslationSettings,
	TurnParalinguistics,
	UsageEventInput,
	UsageEventRecord,
	UserAnnotation,
	VaultAiCitation,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
	VaultAiThreadSyncStatus,
	VaultAiToolTrace,
	VaultSearchHit,
	WorkspaceDocument,
	WorkspaceEntity,
	WorkspaceTag,
	WorkspaceUsageStats,
} from '../shared/types.ts'
import { MEETING_ATTENDANCES, SERIES_COLORS, TAG_COLORS } from '../shared/types.ts'
import {
	formatDefaultMeetingTitle,
	normalizeMeetingDescription,
	parseGlossaryMarkdown,
	serializeContextToMarkdown,
	serializeGlossaryMarkdown,
	serializeNotesToMarkdown,
	serializeTranscriptToMarkdown,
	serializeWorkspaceToMarkdown,
} from '../shared/workspaceMarkdown.ts'
import { materializePlannedBlock, type PlannedBlockCommit } from './compute/batchWindowPlanner.ts'
import {
	computeMeetingResourceHashes,
	formatTurnClock,
	MAX_MEETING_DOC_BYTES,
	MAX_MEETING_DOCS_TOTAL_BYTES,
	normalizeAndValidateNotes,
	rewindProgressForTranscriptEdit,
	serializeMeetingDocToMarkdown,
	SubstrateValidationError,
	validateDocKind,
	validateDocSlug,
	validateDocWriteInput,
	validateTranscriptTurns,
} from './substrate/validators.ts'
import {
	AUTH_DEFAULT_MAX_SEGMENT_MS,
	AUTH_PREV_STITCH_MAX_GAP_MS,
} from './compute/authoritativeWindowPlanner.ts'
import {
	ALLOWED_TIMELINE_LANES,
	type AlternateTakeClip,
	type AlternateTakeTurn,
	type ComposeTimelineOptions,
	composeTimeline,
	composeTimelineWithDiagnostics,
	computeClipBasis,
	type CutPlan,
	type DiarSnapshot,
	estimatePieceSpans,
	type MediaBlock,
	msToSamples,
	type SampleSpan,
	samplesToEndMs,
	samplesToStartMs,
	synthesizeTimelineFromLegacyTurns,
	TIMELINE_SAMPLE_RATE,
	type TimelineAsset,
	type TimelineClip,
	type TimelineLaneKind,
	type TextFixClip,
	type TurnEnrichment,
	tokenizeLosslessPieces,
} from './timeline.ts'
import { getMeetingUsageSummary, getWorkspaceUsageStats, recordUsageEvent } from './usageStats.ts'
import {
	deleteMeetingFtsRow,
	deleteVaultAiFtsRow,
	extractNotesTextLines,
	extractWorkspaceTextLines,
	initializeVaultDatabase,
	rebuildMeetingFtsRow,
	rebuildVaultAiFtsRow,
} from './vaultSchema.ts'

const DEFAULT_GLOSSARY = [
	'Rosō',
	'Magpie',
	'group/workflow',
	'MAI-Transcribe-2.5',
	'roso.sqlite',
	'app.sqlite',
	'ScreenCaptureKit',
]

export interface CreateSeriesInput {
	name: string
	color?: TagColor
	description?: string
}

export interface UpdateSeriesInput {
	name?: string
	color?: TagColor
	description?: string
}

function parseJson<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== 'string' || !raw.trim()) return fallback
	try {
		return JSON.parse(raw) as T
	} catch {
		return fallback
	}
}

export interface MeetingAttendeeInput extends MeetingAttendee {
	avatarBase64?: string
	avatarMimeType?: string
}

export interface UpsertPersonInput {
	personId?: string
	name: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface UpdatePersonInput {
	name?: string
	aliases?: string[]
	avatar?: string | null
	avatarBase64?: string
	avatarMimeType?: string
	title?: string
	background?: string
	email?: string
	color?: CandyAvatarTone | null
}

export interface CreateMeetingInput {
	title?: string
	scene?: MeetingScene
	status?: 'pre' | 'completed'
	mode?: RecordingMode
	parentMeetingId?: string
	seriesId?: string
	tagIds?: string[]
	agenda?: string
	description?: string
	translation?: Partial<TranslationSettings>
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	externalKey?: string
	attendees?: MeetingAttendeeInput[]
	metadata?: Record<string, unknown>
}

export interface UpsertMeetingInput {
	externalKey: string
	title?: string
	scene?: MeetingScene
	status?: 'pre' | 'completed'
	mode?: RecordingMode
	seriesId?: string | null
	seriesName?: string
	tagIds?: string[]
	tagNames?: string[]
	agenda?: string
	description?: string
	scheduledStartAt?: string
	scheduledEndAt?: string
	attendance?: MeetingAttendance
	attendees?: MeetingAttendeeInput[]
	metadata?: Record<string, unknown>
	ifMatchRevision?: number
}

export interface UpsertMeetingResult {
	created: boolean
	changed: boolean
	skippedFields: string[]
	meeting: MeetingSummary
}

export interface OpenMeetingPatchInput {
	title?: string
	scene?: MeetingScene
	status?: 'pre' | 'completed'
	description?: string
	agenda?: string
	mode?: RecordingMode
	seriesId?: string | null
	seriesName?: string
	tagIds?: string[]
	tagNames?: string[]
	scheduledStartAt?: string | null
	scheduledEndAt?: string | null
	attendance?: MeetingAttendance
	attendees?: MeetingAttendeeInput[]
	metadata?: Record<string, unknown>
	context?: ContextUpdateInput
	ifMatchRevision?: number
}

export interface OpenMeetingPatchResult {
	changed: boolean
	skippedFields: string[]
	meeting: MeetingDetail
	contextSectionsCount?: number
}

export interface PutMeetingDocInput {
	slug: string
	kind: MeetingDocKind
	title?: string
	content: string
	source?: string
	sortOrder?: number
	sourceTranscriptRevision?: number
	ifMatchRevision?: number
}

export interface PutMeetingDocResult {
	created: boolean
	changed: boolean
	doc: MeetingDocRecord
}

export interface DeleteMeetingDocResult {
	deleted: boolean
	slug: string
	lastRevision: number
}

export interface TranscriptPageResult {
	revision: number
	totalTurns: number
	offset: number
	limit: number
	complete: boolean
	turns: TranscriptTurn[]
}

export type TranscriptPatchOp =
	| {
			op: 'update_turn'
			turnId: string
			patch: {
				text?: string
				speaker?: string
				translation?: string | null
				startMs?: number
				endMs?: number
				overlap?: boolean
				paralinguistics?: TurnParalinguistics | null
			}
	  }
	| {
			op: 'delete_turn'
			turnId: string
	  }
	| {
			op: 'insert_turn'
			turn: TranscriptTurn
	  }
	| {
			op: 'replace_window'
			track: AudioTrack
			fromMs: number
			toMs: number
			turns: TranscriptTurn[]
	  }

export interface PutMeetingTranscriptInput {
	ifMatchRevision: number
	completeSnapshot: true
	allowTrackDrop?: boolean
	turns: readonly TranscriptTurn[]
}

export interface PatchMeetingTranscriptInput {
	ifMatchRevision?: number
	ops: readonly TranscriptPatchOp[]
}

export interface PutMeetingNotesInput {
	ifMatchRevision?: number
	overview: string
	decisions: readonly string[]
	actions: readonly Partial<ActionItem>[]
	risks?: readonly string[]
	chapters?: ReadonlyArray<{ at: number; label: string }>
	sourceTranscriptRevision?: number
}

export type MeetingIncludeSection =
	'meta' | 'context' | 'notes' | 'actions' | 'entities' | 'transcript'

export interface ProjectedMeetingResult {
	meeting: Partial<MeetingDetail> & MeetingSummary
	contextMarkdown?: string
	transcriptTotal: number
	transcriptOffset: number
	transcriptLimit: number
}

export interface SetActionStatusResult {
	changed: boolean
	workspaceUpdated: boolean
	notesUpdated: boolean
	meeting: MeetingDetail
}

export interface BatchSetActionStatusResult extends SetActionStatusResult {
	updatedCount: number
}

export interface ListActionsOptions {
	status?: ActionStatusFilter
	seriesId?: string
	owner?: string
	updatedSince?: string
	limit?: number
}

export interface ListMeetingsOptions {
	query?: string
	tagId?: string | null
	seriesId?: string | null
	status?: MeetingStatus | null
	scene?: MeetingScene | null
	syncStatus?: MeetingSyncStatus | 'unsynced' | null
	updatedSince?: string | null
	cursor?: string | null
	scheduledFrom?: string | null
	scheduledTo?: string | null
	createdFrom?: string | null
	createdTo?: string | null
	externalKey?: string | null
	sort?: 'scheduled_asc' | 'updated_asc'
	limit?: number
	offset?: number
}

export interface MeetingsPage {
	meetings: MeetingSummary[]
	total: number
	hasMore: boolean
	nextCursor?: string
}

export interface VaultSqlMetrics {
	totalMeetings: number
	liveCount: number
	completedCount: number
	totalDurationSec: number
	totalTurns: number
	totalDecisions: number
	totalArtifacts: number
	seriesCount: number
	sceneBreakdown: Array<{ scene: MeetingScene; count: number }>
}

export type SyncEntityType = 'meeting' | 'tag' | 'series' | 'glossary' | 'vault_ai_thread'

export interface SyncEntityRow {
	entityType: SyncEntityType
	entityId: string
	cloudVersion: number
	dirty: boolean
	deletedAt: string | null
	contentSha256: string
	baseHashes?: MeetingResourceHashes
	updatedAt: string
}

export interface SyncBlobRow {
	meetingId: string
	kind: 'audio' | 'artifact'
	slot: string
	sha256: string
	mimeType: string
	sizeBytes: number
	codec: string
	uploaded: boolean
	localRelPath: string
	updatedAt: string
}

export interface SyncedMeetingBlobRef {
	kind: 'audio' | 'artifact'
	slot: string
	sha256: string
	mimeType: string
	sizeBytes: number
	codec: string
	relPath?: string
}

export interface SyncedMeetingBundle {
	schemaVersion: 3
	meeting: MeetingSummary
	turns: TranscriptTurn[]
	timelineBlocks: MediaBlock[]
	timelineLanes: TimelineClip[]
	workspace: WorkspaceDocument
	annotations: UserAnnotation[]
	notes: PostMeetingNotes
	pluginRuns: PluginRunRecord[]
	rosoProgress?: RosoProgressState
	revisions?: { meta: number; transcript: number; notes: number }
	docs: MeetingDocRecord[]
	docTombstones: MeetingDocTombstone[]
	blobs: SyncedMeetingBlobRef[]
}

function syncV3TurnFieldsMatch(exp: TranscriptTurn, got: TranscriptTurn): boolean {
	return (
		exp.id === got.id &&
		exp.track === got.track &&
		exp.speaker === got.speaker &&
		exp.text === got.text.trim() &&
		exp.startMs === got.startMs &&
		exp.endMs === got.endMs &&
		Boolean(exp.overlap) === Boolean(got.overlap) &&
		Boolean(exp.refined) === Boolean(got.refined)
	)
}

function hasOrderOnlyTimelineDivergence(
	composed: readonly TranscriptTurn[],
	storedTurns: readonly TranscriptTurn[],
): boolean {
	if (composed.length === 0 || composed.length !== storedTurns.length) return false
	if (composed.every((exp, idx) => syncV3TurnFieldsMatch(exp, storedTurns[idx]!))) {
		return false
	}
	const composedById = new Map<string, TranscriptTurn>()
	for (const exp of composed) {
		if (composedById.has(exp.id)) return false
		composedById.set(exp.id, exp)
	}
	const seenStoredIds = new Set<string>()
	for (const got of storedTurns) {
		if (seenStoredIds.has(got.id)) return false
		seenStoredIds.add(got.id)
		const exp = composedById.get(got.id)
		if (!exp || !syncV3TurnFieldsMatch(exp, got)) {
			return false
		}
	}
	return true
}

/**
 * Isolated ingress adapter converting transition-era v2 R2 bundles into native v3 NLE bundles.
 * Strictly validates native v3 bundles before mutation — malformed v3 NEVER silently synthesizes or wipes history.
 */
export function normalizeIncomingBundleToV3(raw: unknown): SyncedMeetingBundle {
	if (!raw || typeof raw !== 'object') {
		throw new OpenPlatformValidationError('INVALID_BUNDLE', 'Synced bundle must be an object')
	}
	const obj = raw as Record<string, unknown>
	const ver = obj.schemaVersion
	if (ver !== 3 && ver !== 2) {
		throw new OpenPlatformValidationError(
			'UNSUPPORTED_BUNDLE_VERSION',
			`Unsupported synced bundle schemaVersion: ${String(ver)}`,
		)
	}
	if (!Array.isArray(obj.turns)) {
		throw new OpenPlatformValidationError('INVALID_BUNDLE', 'Synced bundle turns must be an array')
	}
	if (obj.docs !== undefined && !Array.isArray(obj.docs)) {
		throw new OpenPlatformValidationError('INVALID_BUNDLE', 'Synced bundle docs must be an array')
	}
	if (obj.docTombstones !== undefined && !Array.isArray(obj.docTombstones)) {
		throw new OpenPlatformValidationError(
			'INVALID_BUNDLE',
			'Synced bundle docTombstones must be an array',
		)
	}
	if (!obj.workspace || typeof obj.workspace !== 'object' || Array.isArray(obj.workspace)) {
		throw new OpenPlatformValidationError('INVALID_BUNDLE', 'Synced bundle missing workspace')
	}
	if (!obj.notes || typeof obj.notes !== 'object' || Array.isArray(obj.notes)) {
		throw new OpenPlatformValidationError('INVALID_BUNDLE', 'Synced bundle missing notes')
	}

	const turns = obj.turns as TranscriptTurn[]
	const docs = (obj.docs ?? []) as MeetingDocRecord[]
	const docTombstones = (obj.docTombstones ?? []) as MeetingDocTombstone[]

	if (ver === 3) {
		if (!Array.isArray(obj.timelineBlocks) || !Array.isArray(obj.timelineLanes)) {
			throw new OpenPlatformValidationError(
				'INVALID_TIMELINE_BUNDLE',
				'Sync v3 bundle requires both timelineBlocks and timelineLanes arrays',
			)
		}
		const timelineBlocks = obj.timelineBlocks as MediaBlock[]
		const timelineLanes = obj.timelineLanes as TimelineClip[]

		if (timelineBlocks.length === 0 && turns.length > 0) {
			throw new OpenPlatformValidationError(
				'INVALID_TIMELINE_BUNDLE',
				'Sync v3 bundle has materialized turns without timelineBlocks',
			)
		}

		// Validate block structure and dense per-track piece ranges
		const byTrack: Record<AudioTrack, MediaBlock[]> = { mic: [], remote: [] }
		const seenSeqs = new Set<number>()
		for (const blk of timelineBlocks) {
			if (
				!blk ||
				typeof blk !== 'object' ||
				(blk.track !== 'mic' && blk.track !== 'remote') ||
				!Number.isInteger(blk.seq) ||
				blk.seq <= 0 ||
				seenSeqs.has(blk.seq) ||
				!Number.isInteger(blk.first) ||
				blk.first < 0 ||
				!Array.isArray(blk.pcm) ||
				blk.pcm.length !== 2 ||
				!Number.isFinite(blk.pcm[0]) ||
				!Number.isFinite(blk.pcm[1]) ||
				blk.pcm[0] < 0 ||
				blk.pcm[1] < blk.pcm[0] ||
				!Array.isArray(blk.pieces) ||
				blk.pieces.length === 0 ||
				!Array.isArray(blk.est) ||
				blk.est.length !== blk.pieces.length
			) {
				throw new OpenPlatformValidationError(
					'INVALID_TIMELINE_BLOCK',
					'Malformed MediaBlock in Sync v3 bundle',
				)
			}
			seenSeqs.add(blk.seq)
			byTrack[blk.track].push(blk)
		}
		for (const track of ['mic', 'remote'] as const) {
			const sorted = byTrack[track].sort((a, b) => a.first - b.first)
			let expectedFirst = 0
			for (const blk of sorted) {
				if (blk.first !== expectedFirst) {
					throw new OpenPlatformValidationError(
						'NON_DENSE_TIMELINE_BLOCKS',
						`Non-dense ${track} timeline blocks at piece ${blk.first} (expected ${expectedFirst})`,
					)
				}
				expectedFirst += blk.pieces.length
			}
		}

		const isValidSpan = (v: unknown): v is SampleSpan =>
			Array.isArray(v) &&
			v.length === 2 &&
			typeof v[0] === 'number' &&
			typeof v[1] === 'number' &&
			Number.isInteger(v[0]) &&
			Number.isInteger(v[1]) &&
			v[0] >= 0 &&
			v[1] >= v[0]

		const trackPieceCount: Record<AudioTrack, number> = {
			mic: byTrack.mic.reduce((acc, b) => acc + b.pieces.length, 0),
			remote: byTrack.remote.reduce((acc, b) => acc + b.pieces.length, 0),
		}

		for (const clip of timelineLanes) {
			if (
				!clip ||
				typeof clip !== 'object' ||
				(clip.track !== 'mic' && clip.track !== 'remote') ||
				!ALLOWED_TIMELINE_LANES.has(clip.kind) ||
				typeof clip.key !== 'string' ||
				!clip.key.trim() ||
				typeof clip.basis !== 'string' ||
				!clip.basis.trim() ||
				!clip.value ||
				typeof clip.value !== 'object'
			) {
				throw new OpenPlatformValidationError(
					'INVALID_TIMELINE_LANE',
					`Malformed timeline lane in synced bundle: ${String(clip?.kind)}`,
				)
			}
			const maxPieces = trackPieceCount[clip.track]
			const val = clip.value as unknown as Record<string, unknown>
			let payloadOk = true
			if (clip.kind === 'cut.auto' || clip.kind === 'cut.ai' || clip.kind === 'cut.user') {
				const base = isValidSpan(val.base) ? val.base : null
				payloadOk =
					base !== null &&
					base[1] > base[0] &&
					base[1] <= maxPieces &&
					Array.isArray(val.starts) &&
					val.starts.length > 0 &&
					val.starts.every(
						(st) =>
							Boolean(st) &&
							typeof st === 'object' &&
							typeof (st as Record<string, unknown>).id === 'string' &&
							Number.isInteger((st as Record<string, unknown>).at) &&
							Number((st as Record<string, unknown>).at) >= base[0] &&
							Number((st as Record<string, unknown>).at) < base[1],
					)
			} else if (clip.kind === 'text.user') {
				payloadOk =
					isValidSpan(val.base) &&
					val.base[1] > val.base[0] &&
					val.base[1] <= maxPieces &&
					typeof val.display === 'string'
			} else if (clip.kind === 'timing.align') {
				payloadOk =
					isValidSpan(val.base) &&
					val.base[1] > val.base[0] &&
					val.base[1] <= maxPieces &&
					Array.isArray(val.times) &&
					val.times.length === val.base[1] - val.base[0] &&
					val.times.every(isValidSpan)
			} else if (clip.kind === 'take.external' || clip.kind === 'take.asr') {
				payloadOk =
					isValidSpan(val.base) &&
					val.base[1] > val.base[0] &&
					val.base[1] <= maxPieces &&
					isValidSpan(val.pcm) &&
					Array.isArray(val.pieces) &&
					Array.isArray(val.times) &&
					val.pieces.length === val.times.length &&
					val.times.every(isValidSpan)
			} else if (clip.kind === 'acoustic.diar') {
				payloadOk =
					Array.isArray(val.covered) &&
					val.covered.every(isValidSpan) &&
					Array.isArray(val.activity) &&
					val.activity.every(
						(act) =>
							Array.isArray(act) &&
							act.length === 3 &&
							Number.isInteger(act[0]) &&
							Number.isInteger(act[1]) &&
							act[0] >= 0 &&
							act[1] >= act[0] &&
							typeof act[2] === 'string' &&
							act[2].length > 0,
					) &&
					Array.isArray(val.assignments) &&
					val.assignments.every(
						(asgn) =>
							Array.isArray(asgn) &&
							asgn.length === 2 &&
							typeof asgn[0] === 'string' &&
							asgn[0].length > 0 &&
							(asgn[1] === null || typeof asgn[1] === 'string'),
					)
			} else if (clip.kind === 'asset') {
				payloadOk =
					typeof val.sampleRate === 'number' &&
					val.sampleRate > 0 &&
					typeof val.samples === 'number' &&
					val.samples >= 0 &&
					(val.pcmSha256 === null || typeof val.pcmSha256 === 'string')
			}
			if (!payloadOk) {
				throw new OpenPlatformValidationError(
					'INVALID_TIMELINE_LANE_PAYLOAD',
					`Invalid ${clip.kind} payload on ${clip.track}:${clip.key}`,
				)
			}
		}

		if (timelineBlocks.length > 0) {
			const composed = composeTimeline(timelineBlocks, timelineLanes)
			if (composed.length !== turns.length) {
				throw new OpenPlatformValidationError(
					'INCONSISTENT_TIMELINE_PROJECTION',
					`Sync v3 turns (${turns.length}) do not match composed timeline (${composed.length})`,
				)
			}
			for (let i = 0; i < composed.length; i++) {
				const exp = composed[i]!
				const got = turns[i]!
				if (!syncV3TurnFieldsMatch(exp, got)) {
					throw new OpenPlatformValidationError(
						'INCONSISTENT_TIMELINE_PROJECTION',
						`Sync v3 turn mismatch at index ${i} (${got.id}): projection diverges from stored turns`,
					)
				}
			}
		}

		return {
			...(obj as unknown as SyncedMeetingBundle),
			schemaVersion: 3,
			turns,
			timelineBlocks,
			timelineLanes,
			docs,
			docTombstones,
		}
	}

	// Only legacy schemaVersion: 2 bundles synthesize Take 0 + cut.auto at ingress
	const synthesized = synthesizeTimelineFromLegacyTurns(turns)
	return {
		...(obj as unknown as SyncedMeetingBundle),
		schemaVersion: 3,
		turns,
		timelineBlocks: synthesized.blocks,
		timelineLanes: synthesized.clips,
		docs,
		docTombstones,
	}
}

export function extractMeetingMetaScalarsForHash(meeting: MeetingSummary): Record<string, unknown> {
	return {
		title: meeting.title,
		scene: meeting.scene,
		status: meeting.status,
		mode: meeting.mode,
		languages: meeting.languages,
		parentMeetingId: meeting.parentMeetingId ?? null,
		seriesId: meeting.seriesId ?? null,
		tagIds: [...meeting.tagIds].sort(),
		agenda: meeting.agenda,
		description: meeting.description,
		durationSec: meeting.durationSec,
		scheduledStartAt: meeting.scheduledStartAt ?? null,
		scheduledEndAt: meeting.scheduledEndAt ?? null,
		attendance: meeting.attendance ?? 'attending',
		externalKey: meeting.externalKey ?? null,
		attendees: meeting.attendees ?? [],
		translation: meeting.translation,
	}
}

export function computeBundleResourceHashes(bundle: SyncedMeetingBundle): MeetingResourceHashes {
	return computeMeetingResourceHashes({
		metaScalars: extractMeetingMetaScalarsForHash(bundle.meeting),
		metadata: bundle.meeting.metadata,
		turns: bundle.turns,
		timelineBlocks: bundle.timelineBlocks,
		timelineLanes: bundle.timelineLanes,
		notes: bundle.notes,
		docs: Array.isArray(bundle.docs) ? bundle.docs : [],
	})
}

function atomicWriteFileSync(targetPath: string, content: string): void {
	mkdirSync(dirname(targetPath), { recursive: true })
	const tmpPath = join(
		dirname(targetPath),
		`.${basename(targetPath)}.${randomUUID().slice(0, 8)}.tmp`,
	)
	try {
		writeFileSync(tmpPath, content, 'utf8')
		renameSync(tmpPath, targetPath)
	} catch (err) {
		try {
			rmSync(tmpPath, { force: true })
		} catch {
			// Best-effort temp cleanup
		}
		throw err
	}
}

function isSafeRelativeDirName(dirName: string): boolean {
	if (!dirName || dirName.length > 200) return false
	if (dirName.includes('..') || dirName.includes('/') || dirName.includes('\\')) return false
	return true
}

function isNotesPopulated(notes: Partial<PostMeetingNotes> | undefined): boolean {
	if (!notes) return false
	return (
		Boolean(notes.overview?.trim()) ||
		(Array.isArray(notes.decisions) && notes.decisions.length > 0) ||
		(Array.isArray(notes.actions) && notes.actions.length > 0) ||
		(Array.isArray(notes.risks) && notes.risks.length > 0) ||
		(Array.isArray(notes.chapters) && notes.chapters.length > 0)
	)
}

export interface SyncedVaultAiThreadBundle {
	schemaVersion: 1
	thread: {
		id: string
		title: string
		pinned: boolean
		mode: VaultAiMode
		reasoningEffort: ReasoningEffort
		scope: VaultAiScope
		createdAt: string
		updatedAt: string
	}
	messages: VaultAiMessage[]
}

export interface VaultSyncMutationEvent {
	entityType: SyncEntityType
	entityId: string
	op: 'upsert' | 'delete'
	immediate: boolean
}

function slugifyTitle(title: string): string {
	const cleaned = title
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
	return cleaned || 'meeting'
}

function formatDirStamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`
}

const DEFAULT_TAG_PALETTE: readonly TagColor[] = [
	'rose',
	'amber',
	'teal',
	'blue',
	'violet',
	'slate',
]

function parseRosoProgress(raw: unknown): RosoProgressState | undefined {
	if (typeof raw !== 'string' || !raw.trim() || raw.trim() === '{}') return undefined
	try {
		const parsed = JSON.parse(raw) as Partial<RosoProgressState>
		if (!parsed || typeof parsed !== 'object') return undefined
		const dirtyTurnIds = Array.isArray(parsed.dirtyTurnIds)
			? parsed.dirtyTurnIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
			: []
		return {
			...(typeof parsed.lastProcessedTurnId === 'string' && parsed.lastProcessedTurnId
				? { lastProcessedTurnId: parsed.lastProcessedTurnId }
				: {}),
			lastProcessedTurnSeq:
				typeof parsed.lastProcessedTurnSeq === 'number' ? parsed.lastProcessedTurnSeq : 0,
			incrementalRunsSinceConsolidation:
				typeof parsed.incrementalRunsSinceConsolidation === 'number'
					? parsed.incrementalRunsSinceConsolidation
					: 0,
			turnsSinceConsolidation:
				typeof parsed.turnsSinceConsolidation === 'number' ? parsed.turnsSinceConsolidation : 0,
			charsSinceConsolidation:
				typeof parsed.charsSinceConsolidation === 'number' ? parsed.charsSinceConsolidation : 0,
			annotationsSinceConsolidation:
				typeof parsed.annotationsSinceConsolidation === 'number'
					? parsed.annotationsSinceConsolidation
					: 0,
			...(dirtyTurnIds.length > 0 ? { dirtyTurnIds } : {}),
			...(parsed.notesStale ? { notesStale: true } : {}),
			...(typeof parsed.lastRunAt === 'string' && parsed.lastRunAt
				? { lastRunAt: parsed.lastRunAt }
				: {}),
			...(typeof parsed.lastConsolidatedAt === 'string' && parsed.lastConsolidatedAt
				? { lastConsolidatedAt: parsed.lastConsolidatedAt }
				: {}),
		}
	} catch {
		return undefined
	}
}

const MEETING_SUMMARY_SELECT_COLS = `
	m.id, m.title, m.scene, m.status, m.mode, m.languages, m.dir_name,
	m.parent_meeting_id, p.title AS parent_title,
	m.series_id, s.name AS series_name, s.color AS series_color,
	m.agenda, m.description, m.duration_sec, m.turn_count, m.artifact_count,
	m.meta_revision, m.transcript_revision,
	COALESCE(d.notes_revision, 0) AS notes_revision,
	COALESCE(d.workspace_revision, 1) AS workspace_revision,
	m.snippet, m.overview, m.decisions_json, m.translation_json,
	m.source_device_id, m.source_device_name,
	m.scheduled_start_at, m.scheduled_end_at, m.attendance, m.external_key,
	m.attendees_json, m.metadata_json,
	se.cloud_version AS sync_cloud_version, se.dirty AS sync_dirty, se.updated_at AS sync_updated_at,
	m.created_at, m.updated_at
`

function mapTurnRow(row: Record<string, unknown>): TranscriptTurn {
	const turn: TranscriptTurn = {
		id: String(row.id),
		at: String(row.at_clock),
		track: (row.track === 'mic' ? 'mic' : 'remote') as AudioTrack,
		speaker: String(row.speaker),
		text: String(row.text),
		startMs: Number(row.start_ms),
		endMs: Number(row.end_ms),
		final: Number(row.is_final) !== 0,
	}
	if (typeof row.translation === 'string' && row.translation.length > 0) {
		turn.translation = row.translation
	}
	if (Number(row.refined) !== 0) turn.refined = true
	if (Number(row.overlap) !== 0) turn.overlap = true
	if (typeof row.paralinguistics_json === 'string' && row.paralinguistics_json) {
		try {
			turn.paralinguistics = JSON.parse(row.paralinguistics_json) as TurnParalinguistics
		} catch {
			// Ignore malformed optional paralinguistics JSON
		}
	}
	return turn
}

function mapAnnotationRow(row: Record<string, unknown>): UserAnnotation {
	return {
		id: String(row.id),
		meetingId: String(row.meeting_id),
		scope: String(row.scope) as UserAnnotation['scope'],
		targetId: String(row.target_id),
		quote: String(row.quote),
		note: String(row.note),
		status: String(row.status) as UserAnnotation['status'],
		...(typeof row.result === 'string' && row.result ? { result: row.result } : {}),
		createdAt: String(row.created_at),
	}
}

function escapeLike(raw: string): string {
	return `%${raw.replace(/[%_\\]/g, '\\$&')}%`
}

function buildTrigramQuery(raw: string): string | null {
	if ([...raw].length < 3) return null
	return `"${raw.replaceAll('"', '""')}"`
}

export function extractSearchExcerpt(text: string, query: string, maxLen = 96): string {
	const clean = text.replace(/\s+/g, ' ').trim()
	if (!clean) return ''
	const lower = clean.toLowerCase()
	const q = query.trim().toLowerCase()
	const idx = q ? lower.indexOf(q) : -1
	if (idx < 0) return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
	const half = Math.floor((maxLen - q.length) / 2)
	const start = Math.max(0, idx - Math.max(16, half))
	const end = Math.min(clean.length, start + maxLen)
	const prefix = start > 0 ? '…' : ''
	const suffix = end < clean.length ? '…' : ''
	return `${prefix}${clean.slice(start, end)}${suffix}`
}

function computeMeetingSyncStatus(
	status: MeetingStatus,
	cloudVersion: number,
	dirty: number | null,
): MeetingSyncStatus {
	if (status === 'live' || status === 'paused') return 'live'
	if (cloudVersion > 0) return dirty === 0 ? 'synced' : 'pending'
	return 'local'
}

export function isLocalOnlyPluginRun(run: PluginRunRecord): boolean {
	if (run.localOnly) return true
	return run.results.some((r) => r.kind === 'viewer' && r.localOnly !== false)
}

export function countPluginRunDeliverables(run: PluginRunRecord): number {
	const count = run.results.filter((r) => r.kind === 'file' || r.kind === 'viewer').length
	if (count > 0) return count
	return run.status === 'succeeded' ? 1 : 0
}

export interface LiveMeetingTurnContext {
	meetingId: string
	title: string
	dirName: string
	snippet: string
	translation: TranslationSettings
	entities: WorkspaceEntity[]
	turnCount: number
	hasEn: boolean
	hasZh: boolean
	recentTurns: TranscriptTurn[]
	recentFinalByTrack: Record<AudioTrack, Array<{ seq: number; turn: TranscriptTurn }>>
}

export class WorkspaceVault {
	readonly rootDir: string
	private readonly db: DatabaseSync
	private txDepth = 0
	private localDevice: { id: string; name: string }
	private readonly mutationListeners = new Set<(event: VaultSyncMutationEvent) => void>()
	private readonly syncMutationGen = new Map<string, number>()
	private readonly stmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>()
	private readonly liveContexts = new Map<string, LiveMeetingTurnContext>()
	private readonly ftsDirtyMeetings = new Set<string>()
	private readonly transcriptMdDirtyMeetings = new Set<string>()

	constructor(rootDir: string, options?: { localDevice?: { id: string; name: string } }) {
		this.rootDir = rootDir
		this.localDevice = {
			id: options?.localDevice?.id ?? '',
			name: options?.localDevice?.name ?? '',
		}
		mkdirSync(join(rootDir, '.roso'), { recursive: true })
		mkdirSync(join(rootDir, '.roso', 'avatars'), { recursive: true })
		mkdirSync(join(rootDir, 'meetings'), { recursive: true })
		mkdirSync(join(rootDir, 'profiles'), { recursive: true })
		mkdirSync(join(rootDir, 'plugins'), { recursive: true })
		mkdirSync(join(rootDir, 'artifacts'), { recursive: true })

		const glossaryPath = join(rootDir, 'glossary.md')
		if (!existsSync(glossaryPath)) {
			writeFileSync(glossaryPath, serializeGlossaryMarkdown(DEFAULT_GLOSSARY), 'utf8')
		}

		this.db = new DatabaseSync(join(rootDir, '.roso', 'roso.sqlite'))
		initializeVaultDatabase(this.db, rootDir)
		this.failStaleRunningPluginRuns()
	}

	private avatarsDir(): string {
		const dir = join(this.rootDir, '.roso', 'avatars')
		mkdirSync(dir, { recursive: true })
		return dir
	}

	private removePersonAvatarFiles(personId: string): void {
		if (!/^[a-zA-Z0-9_-]+$/.test(personId)) return
		const dir = this.avatarsDir()
		for (const ext of ['png', 'jpg', 'webp', 'gif']) {
			const filePath = join(dir, `${personId}.${ext}`)
			if (existsSync(filePath)) {
				rmSync(filePath, { force: true })
			}
		}
	}

	private savePersonAvatarFile(
		personId: string,
		payload: { buffer: Buffer; mimeType: string; ext: string },
	): string {
		if (!/^[a-zA-Z0-9_-]+$/.test(personId)) {
			throw new OpenPlatformValidationError('INVALID_PERSON_ID', 'Invalid personId')
		}
		this.removePersonAvatarFiles(personId)
		const filePath = join(this.avatarsDir(), `${personId}.${payload.ext}`)
		writeFileSync(filePath, payload.buffer)
		const hash = createHash('sha256').update(payload.buffer).digest('hex').slice(0, 10)
		return `/api/people/${personId}/avatar?v=${hash}`
	}

	getPersonAvatarFile(personId: string): { buffer: Buffer; mimeType: string } | null {
		if (!/^[a-zA-Z0-9_-]+$/.test(personId)) return null
		const dir = this.avatarsDir()
		const candidates: Array<{ ext: string; mimeType: string }> = [
			{ ext: 'png', mimeType: 'image/png' },
			{ ext: 'jpg', mimeType: 'image/jpeg' },
			{ ext: 'webp', mimeType: 'image/webp' },
			{ ext: 'gif', mimeType: 'image/gif' },
		]
		for (const item of candidates) {
			const filePath = join(dir, `${personId}.${item.ext}`)
			if (existsSync(filePath)) {
				return { buffer: readFileSync(filePath), mimeType: item.mimeType }
			}
		}
		return null
	}

	setLocalDevice(device: { id: string; name: string }): void {
		this.localDevice = { id: device.id, name: device.name }
	}

	ensureMeetingSourceDevice(meetingId: string, deviceId: string, deviceName: string): void {
		if (!deviceId && !deviceName) return
		this.db
			.prepare(
				`UPDATE meetings
				 SET source_device_id = CASE WHEN source_device_id = '' THEN ? ELSE source_device_id END,
					 source_device_name = CASE WHEN source_device_name = '' THEN ? ELSE source_device_name END
				 WHERE id = ?`,
			)
			.run(deviceId, deviceName, meetingId)
	}

	private stmt(sql: string): ReturnType<DatabaseSync['prepare']> {
		let prepared = this.stmtCache.get(sql)
		if (!prepared) {
			prepared = this.db.prepare(sql)
			this.stmtCache.set(sql, prepared)
		}
		return prepared
	}

	invalidateLiveContext(meetingId?: string): void {
		if (meetingId) {
			this.liveContexts.delete(meetingId)
		} else {
			this.liveContexts.clear()
		}
	}

	private flushPendingFts(meetingId?: string): void {
		if (this.ftsDirtyMeetings.size === 0) return
		if (meetingId !== undefined) {
			if (!this.ftsDirtyMeetings.has(meetingId)) return
			this.transaction(() => {
				this.refreshFtsForMeeting(meetingId)
			})
			this.ftsDirtyMeetings.delete(meetingId)
			return
		}
		const targets = [...this.ftsDirtyMeetings]
		this.transaction(() => {
			for (const id of targets) {
				this.refreshFtsForMeeting(id)
			}
		})
		for (const id of targets) {
			this.ftsDirtyMeetings.delete(id)
		}
	}

	flushDerivedMeetingState(meetingId?: string): void {
		this.flushPendingFts(meetingId)
		if (this.transcriptMdDirtyMeetings.size > 0) {
			const targets =
				meetingId !== undefined
					? this.transcriptMdDirtyMeetings.has(meetingId)
						? [meetingId]
						: []
					: [...this.transcriptMdDirtyMeetings]
			for (const id of targets) {
				const meta = this.stmt('SELECT title, dir_name FROM meetings WHERE id = ?').get(id) as
					{ title: string; dir_name: string } | undefined
				if (!meta) {
					this.transcriptMdDirtyMeetings.delete(id)
					continue
				}
				const dir = this.meetingDir(meta.dir_name)
				if (!existsSync(dir)) {
					this.transcriptMdDirtyMeetings.delete(id)
					continue
				}
				atomicWriteFileSync(
					join(dir, 'transcript.md'),
					serializeTranscriptToMarkdown(meta.title, this.loadAllTurns(id)),
				)
				this.transcriptMdDirtyMeetings.delete(id)
			}
		}
	}

	runInTransaction<T>(fn: () => T): T {
		return this.transaction(fn)
	}

	private transaction<T>(fn: () => T): T {
		if (this.txDepth > 0) return fn()
		this.txDepth += 1
		this.db.exec('BEGIN IMMEDIATE')
		try {
			const result = fn()
			this.db.exec('COMMIT')
			return result
		} catch (err) {
			this.db.exec('ROLLBACK')
			this.liveContexts.clear()
			throw err
		} finally {
			this.txDepth -= 1
		}
	}

	meetingDir(dirName: string): string {
		return join(this.rootDir, 'meetings', dirName)
	}

	audioPath(dirName: string, track: 'mic' | 'remote'): string {
		return join(this.meetingDir(dirName), 'audio', `${track}.wav`)
	}

	compressedAudioPath(dirName: string, track: 'mic' | 'remote'): string {
		return join(this.meetingDir(dirName), 'audio', `${track}.m4a`)
	}

	resolveLocalAudioFile(
		dirName: string,
		track: 'mic' | 'remote',
	): { filePath: string; mimeType: string; codec: 'wav' | 'm4a' } | null {
		const wav = this.audioPath(dirName, track)
		if (existsSync(wav)) return { filePath: wav, mimeType: 'audio/wav', codec: 'wav' }
		const m4a = this.compressedAudioPath(dirName, track)
		if (existsSync(m4a)) return { filePath: m4a, mimeType: 'audio/mp4', codec: 'm4a' }
		return null
	}

	onSyncMutation(listener: (event: VaultSyncMutationEvent) => void): () => void {
		this.mutationListeners.add(listener)
		return () => {
			this.mutationListeners.delete(listener)
		}
	}

	private syncKey(entityType: SyncEntityType, entityId: string): string {
		return `${entityType}:${entityId}`
	}

	getSyncMutationGen(entityType: SyncEntityType, entityId: string): number {
		return this.syncMutationGen.get(this.syncKey(entityType, entityId)) ?? 0
	}

	markEntitySyncDirty(entityType: SyncEntityType, entityId: string, immediate = false): void {
		this.markSyncDirty(entityType, entityId, 'upsert', immediate)
	}

	private markSyncDirty(
		entityType: SyncEntityType,
		entityId: string,
		op: 'upsert' | 'delete',
		immediate = false,
		preserveLiveContext = false,
	): void {
		if (entityType === 'meeting' && !preserveLiveContext) {
			this.liveContexts.delete(entityId)
		}
		const key = this.syncKey(entityType, entityId)
		this.syncMutationGen.set(key, (this.syncMutationGen.get(key) ?? 0) + 1)
		const nowIso = new Date().toISOString()
		const deletedAt = op === 'delete' ? nowIso : null
		this.stmt(
			`INSERT INTO sync_entities (entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at)
			 VALUES (?, ?, 0, 1, ?, '', ?)
			 ON CONFLICT(entity_type, entity_id) DO UPDATE SET
				dirty = 1,
				deleted_at = excluded.deleted_at,
				updated_at = excluded.updated_at`,
		).run(entityType, entityId, deletedAt, nowIso)
		for (const listener of this.mutationListeners) {
			listener({ entityType, entityId, op, immediate })
		}
	}

	getGlossary(): string[] {
		try {
			return parseGlossaryMarkdown(readFileSync(join(this.rootDir, 'glossary.md'), 'utf8'))
		} catch {
			return []
		}
	}

	setGlossary(terms: readonly string[]): string[] {
		const md = serializeGlossaryMarkdown(terms)
		writeFileSync(join(this.rootDir, 'glossary.md'), md, 'utf8')
		this.markSyncDirty('glossary', 'default', 'upsert')
		return parseGlossaryMarkdown(md)
	}

	addGlossaryTerm(term: string): string[] {
		const clean = term.trim()
		const current = this.getGlossary()
		if (!clean || current.includes(clean)) return current
		return this.setGlossary([...current, clean])
	}

	addGlossaryTerms(rawTerms: readonly string[]): { added: string[]; terms: string[] } {
		if (!Array.isArray(rawTerms)) {
			throw new OpenPlatformValidationError('INVALID_GLOSSARY_TERMS', 'terms must be an array')
		}
		if (rawTerms.length > MAX_GLOSSARY_ADD_BATCH) {
			throw new OpenPlatformPayloadTooLargeError(
				'GLOSSARY_BATCH_TOO_LARGE',
				`terms batch cannot exceed ${MAX_GLOSSARY_ADD_BATCH} items`,
			)
		}
		const cleanBatch: string[] = []
		for (const item of rawTerms) {
			const clean = typeof item === 'string' ? item.trim() : ''
			if (!clean || clean.length > 120 || /[\r\n]/.test(clean)) {
				throw new OpenPlatformValidationError(
					'INVALID_GLOSSARY_TERMS',
					'each glossary term must be a non-empty single line up to 120 characters',
				)
			}
			cleanBatch.push(clean)
		}
		const current = this.getGlossary()
		const seen = new Set(current)
		const added: string[] = []
		for (const term of cleanBatch) {
			if (seen.has(term)) continue
			seen.add(term)
			added.push(term)
		}
		if (added.length === 0) {
			return { added: [], terms: current }
		}
		const terms = this.setGlossary([...current, ...added])
		return { added, terms }
	}

	stats(): { meetingCount: number; turnCount: number } {
		const row = this.db
			.prepare(
				'SELECT COUNT(*) AS meeting_count, COALESCE(SUM(turn_count), 0) AS turn_count FROM meetings',
			)
			.get() as { meeting_count: number; turn_count: number }
		return {
			meetingCount: Number(row.meeting_count),
			turnCount: Number(row.turn_count),
		}
	}

	vaultMetrics(): VaultSqlMetrics {
		const agg = this.db
			.prepare(
				`
				SELECT
					COUNT(*) AS total_meetings,
					SUM(CASE WHEN status IN ('live', 'paused') THEN 1 ELSE 0 END) AS live_count,
					SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
					COALESCE(SUM(duration_sec), 0) AS total_duration_sec,
					COALESCE(SUM(turn_count), 0) AS total_turns,
					COALESCE(SUM(json_array_length(decisions_json)), 0) AS total_decisions,
					COALESCE(SUM(artifact_count), 0) AS total_artifacts
				FROM meetings
			`,
			)
			.get() as Record<string, unknown>

		const seriesRow = this.db.prepare('SELECT COUNT(*) AS c FROM meeting_series').get() as {
			c: number
		}

		const sceneRows = this.db
			.prepare('SELECT scene, COUNT(*) AS c FROM meetings GROUP BY scene ORDER BY c DESC')
			.all() as Array<{ scene: string; c: number }>

		return {
			totalMeetings: Number(agg.total_meetings ?? 0),
			liveCount: Number(agg.live_count ?? 0),
			completedCount: Number(agg.completed_count ?? 0),
			totalDurationSec: Number(agg.total_duration_sec ?? 0),
			totalTurns: Number(agg.total_turns ?? 0),
			totalDecisions: Number(agg.total_decisions ?? 0),
			totalArtifacts: Number(agg.total_artifacts ?? 0),
			seriesCount: Number(seriesRow.c ?? 0),
			sceneBreakdown: sceneRows.map((r) => ({
				scene: r.scene as MeetingScene,
				count: Number(r.c),
			})),
		}
	}

	listTags(): WorkspaceTag[] {
		const rows = this.db
			.prepare(
				'SELECT id, name, color, sort_order, created_at FROM tags ORDER BY sort_order ASC, created_at ASC',
			)
			.all() as Array<Record<string, unknown>>
		return rows.map((r) => ({
			id: String(r.id),
			name: String(r.name),
			color: (TAG_COLORS.includes(String(r.color) as TagColor)
				? String(r.color)
				: 'blue') as TagColor,
			sortOrder: Number(r.sort_order),
			createdAt: String(r.created_at),
		}))
	}

	createTag(input: { name: string; color?: TagColor }): WorkspaceTag {
		const clean = input.name.trim().slice(0, 32)
		if (!clean) throw new Error('Tag name cannot be empty')
		const existing = this.db
			.prepare(
				'SELECT id, name, color, sort_order, created_at FROM tags WHERE name = ? COLLATE NOCASE',
			)
			.get(clean) as Record<string, unknown> | undefined
		if (existing) {
			return {
				id: String(existing.id),
				name: String(existing.name),
				color: (TAG_COLORS.includes(String(existing.color) as TagColor)
					? String(existing.color)
					: 'blue') as TagColor,
				sortOrder: Number(existing.sort_order),
				createdAt: String(existing.created_at),
			}
		}

		const countRow = this.db
			.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(sort_order), 0) AS max_order FROM tags')
			.get() as { cnt: number; max_order: number }
		const color: TagColor =
			input.color && TAG_COLORS.includes(input.color)
				? input.color
				: (DEFAULT_TAG_PALETTE[Number(countRow.cnt) % DEFAULT_TAG_PALETTE.length] ?? 'blue')
		const tag: WorkspaceTag = {
			id: `tag-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
			name: clean,
			color,
			sortOrder: Number(countRow.max_order) + 1,
			createdAt: new Date().toISOString(),
		}
		this.db
			.prepare('INSERT INTO tags (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
			.run(tag.id, tag.name, tag.color, tag.sortOrder, tag.createdAt)
		this.markSyncDirty('tag', tag.id, 'upsert')
		return tag
	}

	updateTag(tagId: string, patch: { name?: string; color?: TagColor }): WorkspaceTag | null {
		const existingRow = this.db
			.prepare('SELECT id, name, color, sort_order, created_at FROM tags WHERE id = ?')
			.get(tagId) as Record<string, unknown> | undefined
		if (!existingRow) return null
		const existing: WorkspaceTag = {
			id: String(existingRow.id),
			name: String(existingRow.name),
			color: (TAG_COLORS.includes(String(existingRow.color) as TagColor)
				? String(existingRow.color)
				: 'blue') as TagColor,
			sortOrder: Number(existingRow.sort_order),
			createdAt: String(existingRow.created_at),
		}
		const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 32) : existing.name
		if (!nextName) throw new Error('Tag name cannot be empty')
		const conflict = this.db
			.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE AND id != ?')
			.get(nextName, tagId) as { id: string } | undefined
		if (conflict) throw new Error('Tag name already exists')
		const nextColor: TagColor =
			patch.color && TAG_COLORS.includes(patch.color) ? patch.color : existing.color
		this.db
			.prepare('UPDATE tags SET name = ?, color = ? WHERE id = ?')
			.run(nextName, nextColor, tagId)
		this.markSyncDirty('tag', tagId, 'upsert')
		return { ...existing, name: nextName, color: nextColor }
	}

	reorderTags(orderedIds: readonly string[]): WorkspaceTag[] {
		const current = this.listTags()
		const byId = new Map(current.map((t) => [t.id, t]))
		const seen = new Set<string>()
		const finalOrder: WorkspaceTag[] = []
		for (const id of orderedIds) {
			const tag = byId.get(id)
			if (tag && !seen.has(id)) {
				seen.add(id)
				finalOrder.push(tag)
			}
		}
		for (const tag of current) {
			if (!seen.has(tag.id)) finalOrder.push(tag)
		}
		this.transaction(() => {
			const stmt = this.db.prepare('UPDATE tags SET sort_order = ? WHERE id = ?')
			finalOrder.forEach((tag, index) => {
				stmt.run(index + 1, tag.id)
				this.markSyncDirty('tag', tag.id, 'upsert')
			})
		})
		return this.listTags()
	}

	deleteTag(tagId: string): boolean {
		const res = this.db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
		const deleted = Number(res.changes) > 0
		if (deleted) {
			this.markSyncDirty('tag', tagId, 'delete', true)
		}
		return deleted
	}

	resolveOrCreateTagIds(tagNames: readonly string[] | undefined): string[] {
		if (!tagNames || tagNames.length === 0) return []
		const ids: string[] = []
		const seen = new Set<string>()
		for (const raw of tagNames) {
			const clean = raw.trim().slice(0, 32)
			if (!clean) continue
			const key = clean.toLowerCase()
			if (seen.has(key)) continue
			seen.add(key)
			ids.push(this.createTag({ name: clean }).id)
		}
		return this.normalizeTagIds(ids)
	}

	listTagsWithCounts(): Array<WorkspaceTag & { meetingCount: number }> {
		const rows = this.db
			.prepare('SELECT tag_id, COUNT(*) AS cnt FROM meeting_tags GROUP BY tag_id')
			.all() as Array<{ tag_id: string; cnt: number }>
		const counts = new Map(rows.map((r) => [r.tag_id, Number(r.cnt)]))
		return this.listTags().map((t) => ({ ...t, meetingCount: counts.get(t.id) ?? 0 }))
	}

	private normalizeTagIds(tagIds: readonly string[] | undefined): string[] {
		if (!tagIds || tagIds.length === 0) return []
		const wanted = new Set(tagIds)
		return this.listTags()
			.filter((t) => wanted.has(t.id))
			.map((t) => t.id)
	}

	private replaceMeetingTags(meetingId: string, tagIds: readonly string[]): void {
		this.db.prepare('DELETE FROM meeting_tags WHERE meeting_id = ?').run(meetingId)
		if (tagIds.length === 0) return
		const stmt = this.db.prepare(
			'INSERT OR IGNORE INTO meeting_tags (meeting_id, tag_id) VALUES (?, ?)',
		)
		for (const tid of tagIds) {
			stmt.run(meetingId, tid)
		}
	}

	private loadTagIdsByMeetings(meetingIds: readonly string[]): Map<string, string[]> {
		const map = new Map<string, string[]>()
		if (meetingIds.length === 0) return map
		// Chunk IN clauses to stay comfortably under SQLite's parameter limit (even for 5,000 meetings)
		const chunkSize = 400
		for (let i = 0; i < meetingIds.length; i += chunkSize) {
			const slice = meetingIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT mt.meeting_id, mt.tag_id
					 FROM meeting_tags mt
					 JOIN tags t ON t.id = mt.tag_id
					 WHERE mt.meeting_id IN (${placeholders})
					 ORDER BY t.sort_order ASC, t.created_at ASC`,
				)
				.all(...slice) as Array<{ meeting_id: string; tag_id: string }>
			for (const row of rows) {
				const list = map.get(row.meeting_id)
				if (list) {
					list.push(row.tag_id)
				} else {
					map.set(row.meeting_id, [row.tag_id])
				}
			}
		}
		return map
	}

	private loadDocSlugsByMeetings(meetingIds: readonly string[]): Map<string, string[]> {
		const map = new Map<string, string[]>()
		if (meetingIds.length === 0) return map
		const chunkSize = 400
		for (let i = 0; i < meetingIds.length; i += chunkSize) {
			const slice = meetingIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT meeting_id, slug
					 FROM meeting_docs
					 WHERE meeting_id IN (${placeholders})
					 ORDER BY kind ASC, sort_order ASC, updated_at DESC, slug ASC`,
				)
				.all(...slice) as Array<{ meeting_id: string; slug: string }>
			for (const row of rows) {
				const list = map.get(row.meeting_id)
				if (list) {
					list.push(row.slug)
				} else {
					map.set(row.meeting_id, [row.slug])
				}
			}
		}
		return map
	}

	private mapSeriesRow(r: Record<string, unknown>): MeetingSeries {
		const rawColor = typeof r.color === 'string' ? r.color : ''
		const color: TagColor = (SERIES_COLORS as readonly string[]).includes(rawColor)
			? (rawColor as TagColor)
			: 'violet'
		const createdAt = String(r.created_at)
		const updatedAt = typeof r.updated_at === 'string' && r.updated_at ? r.updated_at : createdAt
		return {
			id: String(r.id),
			name: String(r.name),
			color,
			description: typeof r.description === 'string' ? r.description : '',
			createdAt,
			updatedAt,
		}
	}

	listSeries(): MeetingSeries[] {
		const rows = this.db
			.prepare(
				'SELECT id, name, color, description, created_at, updated_at FROM meeting_series ORDER BY created_at DESC',
			)
			.all() as Array<Record<string, unknown>>
		return rows.map((r) => this.mapSeriesRow(r))
	}

	getSeries(seriesId: string): MeetingSeries | null {
		const row = this.db
			.prepare(
				'SELECT id, name, color, description, created_at, updated_at FROM meeting_series WHERE id = ?',
			)
			.get(seriesId) as Record<string, unknown> | undefined
		return row ? this.mapSeriesRow(row) : null
	}

	createSeries(input: string | CreateSeriesInput): MeetingSeries {
		const rawName = typeof input === 'string' ? input : input.name
		const clean = rawName.trim().slice(0, 80)
		if (!clean) {
			throw new OpenPlatformValidationError('INVALID_SERIES_NAME', 'Series name cannot be empty')
		}
		const existing = this.db
			.prepare(
				'SELECT id, name, color, description, created_at, updated_at FROM meeting_series WHERE name = ? COLLATE NOCASE',
			)
			.get(clean) as Record<string, unknown> | undefined
		if (existing) {
			return this.mapSeriesRow(existing)
		}

		const requestedColor = typeof input === 'string' ? undefined : input.color
		const color: TagColor =
			requestedColor !== undefined
				? normalizeSeriesColor(requestedColor)
				: pickNextSeriesColor(this.listSeries().map((s) => s.color))
		const description =
			typeof input === 'string' ? '' : (input.description ?? '').trim().slice(0, 1000)
		const nowIso = new Date().toISOString()
		const series: MeetingSeries = {
			id: `ser-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
			name: clean,
			color,
			description,
			createdAt: nowIso,
			updatedAt: nowIso,
		}
		this.db
			.prepare(
				'INSERT INTO meeting_series (id, name, color, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
			)
			.run(
				series.id,
				series.name,
				series.color,
				series.description,
				series.createdAt,
				series.updatedAt,
			)
		this.markSyncDirty('series', series.id, 'upsert')
		return series
	}

	updateSeries(seriesId: string, patch: UpdateSeriesInput): MeetingSeries | null {
		const existing = this.getSeries(seriesId)
		if (!existing) return null

		let nextName = existing.name
		if (patch.name !== undefined) {
			const clean = patch.name.trim().slice(0, 80)
			if (!clean) {
				throw new OpenPlatformValidationError('INVALID_SERIES_NAME', 'Series name cannot be empty')
			}
			const conflict = this.db
				.prepare('SELECT id FROM meeting_series WHERE name = ? COLLATE NOCASE AND id != ?')
				.get(clean, seriesId) as { id: string } | undefined
			if (conflict) {
				throw new OpenPlatformConflictError(
					'SERIES_NAME_CONFLICT',
					`Meeting series '${clean}' already exists`,
				)
			}
			nextName = clean
		}

		const nextColor = patch.color !== undefined ? normalizeSeriesColor(patch.color) : existing.color
		const nextDescription =
			patch.description !== undefined
				? patch.description.trim().slice(0, 1000)
				: existing.description

		if (
			nextName === existing.name &&
			nextColor === existing.color &&
			nextDescription === existing.description
		) {
			return existing
		}

		const updatedAt = new Date().toISOString()
		this.db
			.prepare(
				'UPDATE meeting_series SET name = ?, color = ?, description = ?, updated_at = ? WHERE id = ?',
			)
			.run(nextName, nextColor, nextDescription, updatedAt, seriesId)
		this.markSyncDirty('series', seriesId, 'upsert')
		return {
			...existing,
			name: nextName,
			color: nextColor,
			description: nextDescription,
			updatedAt,
		}
	}

	deleteSeries(seriesId: string): boolean {
		const res = this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(seriesId)
		const deleted = Number(res.changes) > 0
		if (deleted) {
			this.markSyncDirty('series', seriesId, 'delete', true)
		}
		return deleted
	}

	listSeriesWithCounts(): Array<MeetingSeries & { meetingCount: number }> {
		const rows = this.db
			.prepare(
				'SELECT series_id, COUNT(*) AS cnt FROM meetings WHERE series_id IS NOT NULL GROUP BY series_id',
			)
			.all() as Array<{ series_id: string; cnt: number }>
		const counts = new Map(rows.map((r) => [r.series_id, Number(r.cnt)]))
		return this.listSeries().map((s) => ({ ...s, meetingCount: counts.get(s.id) ?? 0 }))
	}

	mergeSeries(
		sourceSeriesId: string,
		targetSeriesId: string,
	): { target: MeetingSeries; movedMeetingIds: string[] } {
		if (sourceSeriesId === targetSeriesId) {
			throw new OpenPlatformValidationError(
				'SERIES_MERGE_SELF',
				'Cannot merge a meeting series into itself',
			)
		}
		const source = this.getSeries(sourceSeriesId)
		if (!source) {
			throw new OpenPlatformNotFoundError(
				'SERIES_NOT_FOUND',
				`Source meeting series not found: ${sourceSeriesId}`,
			)
		}
		const target = this.getSeries(targetSeriesId)
		if (!target) {
			throw new OpenPlatformNotFoundError(
				'SERIES_NOT_FOUND',
				`Target meeting series not found: ${targetSeriesId}`,
			)
		}
		const movedRows = this.db
			.prepare('SELECT id FROM meetings WHERE series_id = ?')
			.all(sourceSeriesId) as Array<{ id: string }>
		const movedMeetingIds = movedRows.map((r) => r.id)
		const nowIso = new Date().toISOString()

		this.transaction(() => {
			if (movedMeetingIds.length > 0) {
				this.db
					.prepare('UPDATE meetings SET series_id = ?, updated_at = ? WHERE series_id = ?')
					.run(targetSeriesId, nowIso, sourceSeriesId)
				for (const meetingId of movedMeetingIds) {
					this.refreshFtsForMeeting(meetingId)
					this.markSyncDirty('meeting', meetingId, 'upsert')
				}
			}
			this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(sourceSeriesId)
			this.markSyncDirty('series', sourceSeriesId, 'delete', true)
		})

		for (const meetingId of movedMeetingIds) {
			const updated = this.getMeetingSummary(meetingId)
			if (updated) {
				this.writeMeetingMetaAndContext(updated, this.loadAnnotationsForMeeting(meetingId))
			}
		}

		return {
			target: (this.getSeries(targetSeriesId) ?? target) as MeetingSeries,
			movedMeetingIds,
		}
	}

	private mapPersonRow(
		row: Record<string, unknown>,
		meetingCounts?: ReadonlyMap<string, number>,
	): PersonProfile {
		const id = String(row.id)
		const aliases = parseJson<string[]>(row.aliases_json, [])
		const avatar = String(row.avatar ?? '').trim()
		const title = String(row.title ?? '').trim()
		const background = String(row.background ?? '').trim()
		const email = String(row.email ?? '').trim()
		const rawColor = String(row.color ?? '').trim()
		return {
			id,
			name: String(row.name),
			aliases: Array.isArray(aliases) ? aliases : [],
			...(avatar ? { avatar } : {}),
			...(title ? { title } : {}),
			...(background ? { background } : {}),
			...(email ? { email } : {}),
			...(rawColor ? { color: rawColor as CandyAvatarTone } : {}),
			...(meetingCounts ? { meetingCount: meetingCounts.get(id) ?? 0 } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		}
	}

	private computePersonMeetingCounts(): Map<string, number> {
		const counts = new Map<string, number>()
		const rows = this.db
			.prepare("SELECT attendees_json FROM meetings WHERE attendees_json != '[]'")
			.all() as Array<{ attendees_json: string }>
		for (const row of rows) {
			const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
			const seen = new Set<string>()
			for (const att of attendees) {
				if (att?.personId && !seen.has(att.personId)) {
					seen.add(att.personId)
					counts.set(att.personId, (counts.get(att.personId) ?? 0) + 1)
				}
			}
		}
		return counts
	}

	listPeople(query?: string): PersonProfile[] {
		const counts = this.computePersonMeetingCounts()
		const rows = this.db
			.prepare(
				`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
				 FROM people
				 ORDER BY updated_at DESC, name COLLATE NOCASE ASC`,
			)
			.all() as Array<Record<string, unknown>>
		const all = rows.map((row) => this.mapPersonRow(row, counts))
		const q = query?.trim().toLowerCase()
		if (!q) return all
		return all.filter((p) => {
			const haystack = [p.name, ...p.aliases, p.title ?? '', p.background ?? '', p.email ?? '']
				.join('\n')
				.toLowerCase()
			return haystack.includes(q)
		})
	}

	getPerson(personId: string): PersonProfile | null {
		const row = this.db
			.prepare(
				`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
				 FROM people
				 WHERE id = ?`,
			)
			.get(personId) as Record<string, unknown> | undefined
		if (!row) return null
		return this.mapPersonRow(row, this.computePersonMeetingCounts())
	}

	private findMatchingPersonRow(criteria: {
		personId?: string
		email?: string
		name?: string
	}): PersonProfile | null {
		if (criteria.personId?.trim()) {
			const byId = this.getPerson(criteria.personId.trim())
			if (byId) return byId
		}
		const cleanEmail = criteria.email?.trim()
		if (cleanEmail) {
			const row = this.db
				.prepare(
					`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
					 FROM people
					 WHERE email = ? COLLATE NOCASE
					 LIMIT 1`,
				)
				.get(cleanEmail) as Record<string, unknown> | undefined
			if (row) return this.mapPersonRow(row)
		}
		const cleanName = criteria.name?.trim()
		if (cleanName) {
			const byExactName = this.db
				.prepare(
					`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
					 FROM people
					 WHERE name = ? COLLATE NOCASE
					 LIMIT 1`,
				)
				.get(cleanName) as Record<string, unknown> | undefined
			if (byExactName) return this.mapPersonRow(byExactName)

			const lower = cleanName.toLowerCase()
			const aliasCandidates = this.db
				.prepare(
					`SELECT id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at
					 FROM people
					 WHERE aliases_json != '[]'`,
				)
				.all() as Array<Record<string, unknown>>
			for (const row of aliasCandidates) {
				const profile = this.mapPersonRow(row)
				if (profile.aliases.some((a) => a.toLowerCase() === lower)) {
					return profile
				}
			}
		}
		return null
	}

	private resolvePersonAvatarValue(
		personId: string,
		input: {
			avatar?: string | null
			avatarBase64?: string
			avatarMimeType?: string
		},
		currentAvatar: string | undefined,
	): string | undefined {
		if (input.avatarBase64?.trim()) {
			const payload = parseAvatarImagePayload({
				base64: input.avatarBase64,
				mimeType: input.avatarMimeType,
			})
			return this.savePersonAvatarFile(personId, payload)
		}
		if (input.avatar === null) {
			this.removePersonAvatarFiles(personId)
			return undefined
		}
		if (input.avatar === undefined) {
			return currentAvatar
		}
		const normalized = normalizeAvatarField(input.avatar, 'avatar')
		if (!normalized) {
			this.removePersonAvatarFiles(personId)
			return undefined
		}
		if (isDataImageUrl(normalized)) {
			const payload = parseAvatarImagePayload({ dataUrl: normalized })
			return this.savePersonAvatarFile(personId, payload)
		}
		if (currentAvatar?.startsWith('/api/people/') && !normalized.startsWith('/api/people/')) {
			this.removePersonAvatarFiles(personId)
		}
		return normalized
	}

	private propagatePersonToMeetings(person: PersonProfile): void {
		const rows = this.db
			.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE ?')
			.all(`%${person.id}%`) as Array<{ id: string; attendees_json: string }>
		for (const row of rows) {
			const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
			let changed = false
			const next = attendees.map((att) => {
				if (att.personId !== person.id) return att
				const updated: MeetingAttendee = {
					personId: person.id,
					name: person.name,
					...(person.avatar ? { avatar: person.avatar } : {}),
					...(person.title ? { title: person.title } : {}),
					...(person.background
						? { background: person.background }
						: att.background
							? { background: att.background }
							: {}),
					...(person.email ? { email: person.email } : {}),
				}
				if (!canonicalJsonEqual(att, updated)) {
					changed = true
				}
				return updated
			})
			if (changed) {
				const nowIso = new Date().toISOString()
				this.db
					.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
					.run(JSON.stringify(next), nowIso, row.id)
				this.refreshFtsForMeeting(row.id)
				const summary = this.getMeetingSummary(row.id)
				if (summary) {
					writeFileSync(
						join(this.meetingDir(summary.dirName), 'meta.json'),
						`${JSON.stringify(summary, null, 2)}\n`,
						'utf8',
					)
				}
				this.markSyncDirty('meeting', row.id, 'upsert')
			}
		}
	}

	upsertPerson(input: UpsertPersonInput): {
		created: boolean
		changed: boolean
		person: PersonProfile
	} {
		const cleanName = input.name.trim()
		if (!cleanName || cleanName.length > 120) {
			throw new OpenPlatformValidationError('INVALID_PERSON_NAME', 'name must be 1..120 characters')
		}
		const cleanTitle = input.title !== undefined ? input.title.trim().slice(0, 256) : undefined
		const cleanBackground =
			input.background !== undefined ? input.background.trim().slice(0, 1000) : undefined
		const cleanEmail = input.email !== undefined ? input.email.trim().slice(0, 256) : undefined
		const cleanColor =
			input.color === null
				? null
				: input.color !== undefined
					? normalizeCandyTone(input.color)
					: undefined

		const existing = this.findMatchingPersonRow({
			personId: input.personId,
			email: cleanEmail,
			name: cleanName,
		})

		const nowIso = new Date().toISOString()
		if (!existing) {
			const id = `per-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
			const aliases =
				input.aliases !== undefined ? normalizePersonAliases(input.aliases, cleanName) : []
			const avatar = this.resolvePersonAvatarValue(
				id,
				{
					avatar: input.avatar,
					avatarBase64: input.avatarBase64,
					avatarMimeType: input.avatarMimeType,
				},
				undefined,
			)
			this.db
				.prepare(
					`INSERT INTO people (id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					cleanName,
					JSON.stringify(aliases),
					avatar ?? '',
					cleanTitle ?? '',
					cleanBackground ?? '',
					cleanEmail ?? '',
					cleanColor ?? '',
					nowIso,
					nowIso,
				)
			const created = this.getPerson(id) as PersonProfile
			return { created: true, changed: true, person: created }
		}

		const mergedAliases =
			input.aliases !== undefined
				? normalizePersonAliases([...existing.aliases, ...input.aliases], cleanName)
				: cleanName.toLowerCase() !== existing.name.toLowerCase()
					? normalizePersonAliases([...existing.aliases, existing.name], cleanName)
					: existing.aliases
		const nextAvatar = this.resolvePersonAvatarValue(
			existing.id,
			{
				avatar: input.avatar,
				avatarBase64: input.avatarBase64,
				avatarMimeType: input.avatarMimeType,
			},
			existing.avatar,
		)
		const nextTitle = cleanTitle !== undefined ? cleanTitle : (existing.title ?? '')
		const nextBackground =
			cleanBackground !== undefined ? cleanBackground : (existing.background ?? '')
		const nextEmail =
			cleanEmail !== undefined
				? existing.email && cleanEmail.toLowerCase() === existing.email.toLowerCase()
					? existing.email
					: cleanEmail
				: (existing.email ?? '')
		const nextColor =
			cleanColor === null ? '' : cleanColor !== undefined ? cleanColor : (existing.color ?? '')

		const changed =
			cleanName !== existing.name ||
			!canonicalJsonEqual(existing.aliases, mergedAliases) ||
			(nextAvatar ?? '') !== (existing.avatar ?? '') ||
			nextTitle !== (existing.title ?? '') ||
			nextBackground !== (existing.background ?? '') ||
			nextEmail !== (existing.email ?? '') ||
			nextColor !== (existing.color ?? '')

		if (!changed) {
			return {
				created: false,
				changed: false,
				person: this.getPerson(existing.id) as PersonProfile,
			}
		}

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE people
					 SET name = ?, aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, color = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					cleanName,
					JSON.stringify(mergedAliases),
					nextAvatar ?? '',
					nextTitle,
					nextBackground,
					nextEmail,
					nextColor,
					nowIso,
					existing.id,
				)
			const updated = this.getPerson(existing.id) as PersonProfile
			this.propagatePersonToMeetings(updated)
		})
		return { created: false, changed: true, person: this.getPerson(existing.id) as PersonProfile }
	}

	updatePerson(personId: string, patch: UpdatePersonInput): PersonProfile | null {
		const existing = this.getPerson(personId)
		if (!existing) return null

		const nextName = patch.name !== undefined ? patch.name.trim() : existing.name
		if (!nextName || nextName.length > 120) {
			throw new OpenPlatformValidationError('INVALID_PERSON_NAME', 'name must be 1..120 characters')
		}
		const nextAliases =
			patch.aliases !== undefined
				? normalizePersonAliases(patch.aliases, nextName)
				: normalizePersonAliases(existing.aliases, nextName)
		const nextTitle =
			patch.title !== undefined ? patch.title.trim().slice(0, 256) : (existing.title ?? '')
		const nextBackground =
			patch.background !== undefined
				? patch.background.trim().slice(0, 1000)
				: (existing.background ?? '')
		const nextEmail =
			patch.email !== undefined ? patch.email.trim().slice(0, 256) : (existing.email ?? '')
		const nextColor =
			patch.color === null
				? ''
				: patch.color !== undefined
					? normalizeCandyTone(patch.color)
					: (existing.color ?? '')
		const nextAvatar = this.resolvePersonAvatarValue(
			existing.id,
			{
				avatar: patch.avatar,
				avatarBase64: patch.avatarBase64,
				avatarMimeType: patch.avatarMimeType,
			},
			existing.avatar,
		)

		const changed =
			nextName !== existing.name ||
			!canonicalJsonEqual(existing.aliases, nextAliases) ||
			(nextAvatar ?? '') !== (existing.avatar ?? '') ||
			nextTitle !== (existing.title ?? '') ||
			nextBackground !== (existing.background ?? '') ||
			nextEmail !== (existing.email ?? '') ||
			nextColor !== (existing.color ?? '')

		if (!changed) return existing

		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE people
					 SET name = ?, aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, color = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextName,
					JSON.stringify(nextAliases),
					nextAvatar ?? '',
					nextTitle,
					nextBackground,
					nextEmail,
					nextColor,
					nowIso,
					existing.id,
				)
			const updated = this.getPerson(existing.id) as PersonProfile
			this.propagatePersonToMeetings(updated)
		})
		return this.getPerson(existing.id)
	}

	deletePerson(personId: string): boolean {
		const existing = this.getPerson(personId)
		if (!existing) return false
		this.transaction(() => {
			this.db.prepare('DELETE FROM people WHERE id = ?').run(personId)
			const rows = this.db
				.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE ?')
				.all(`%${personId}%`) as Array<{ id: string; attendees_json: string }>
			for (const row of rows) {
				const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
				let changed = false
				const next = attendees.map((att) => {
					if (att.personId !== personId) return att
					changed = true
					const rest: MeetingAttendee = {
						name: att.name,
						...(att.title ? { title: att.title } : {}),
						...(att.background ? { background: att.background } : {}),
						...(att.email ? { email: att.email } : {}),
						...(att.avatar && !att.avatar.startsWith(`/api/people/${personId}/`)
							? { avatar: att.avatar }
							: {}),
					}
					return rest
				})
				if (changed) {
					this.db
						.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
						.run(JSON.stringify(next), new Date().toISOString(), row.id)
					const summary = this.getMeetingSummary(row.id)
					if (summary) {
						writeFileSync(
							join(this.meetingDir(summary.dirName), 'meta.json'),
							`${JSON.stringify(summary, null, 2)}\n`,
							'utf8',
						)
					}
				}
			}
		})
		this.removePersonAvatarFiles(personId)
		return true
	}

	mergePeople(sourceId: string, targetId: string): PersonProfile {
		if (sourceId === targetId) {
			throw new OpenPlatformValidationError(
				'INVALID_MERGE',
				'Cannot merge a person into themselves',
			)
		}
		const source = this.getPerson(sourceId)
		const target = this.getPerson(targetId)
		if (!source || !target) {
			throw new OpenPlatformNotFoundError('PERSON_NOT_FOUND', 'Source or target person not found')
		}

		const mergedAliases = normalizePersonAliases(
			[...target.aliases, source.name, ...source.aliases],
			target.name,
		)
		let mergedAvatar = target.avatar
		if (!mergedAvatar && source.avatar) {
			if (source.avatar.startsWith(`/api/people/${sourceId}/`)) {
				const srcFile = this.getPersonAvatarFile(sourceId)
				if (srcFile) {
					const ext =
						srcFile.mimeType.split('/')[1] === 'jpeg'
							? 'jpg'
							: (srcFile.mimeType.split('/')[1] ?? 'png')
					mergedAvatar = this.savePersonAvatarFile(targetId, {
						buffer: srcFile.buffer,
						mimeType: srcFile.mimeType,
						ext,
					})
				}
			} else {
				mergedAvatar = source.avatar
			}
		}
		const mergedTitle = target.title || source.title || ''
		const mergedBackground = target.background || source.background || ''
		const mergedEmail = target.email || source.email || ''
		const mergedColor = target.color || source.color || ''
		const nowIso = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE people
					 SET aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, color = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					JSON.stringify(mergedAliases),
					mergedAvatar ?? '',
					mergedTitle,
					mergedBackground,
					mergedEmail,
					mergedColor,
					nowIso,
					targetId,
				)

			const rows = this.db
				.prepare('SELECT id, attendees_json FROM meetings WHERE attendees_json LIKE ?')
				.all(`%${sourceId}%`) as Array<{ id: string; attendees_json: string }>
			const updatedTarget = this.getPerson(targetId) as PersonProfile
			for (const row of rows) {
				const attendees = parseJson<MeetingAttendee[]>(row.attendees_json, [])
				const deduped: MeetingAttendee[] = []
				const seenTarget = new Set<string>()
				for (const att of attendees) {
					const pid = att.personId === sourceId ? targetId : att.personId
					if (pid === targetId) {
						if (seenTarget.has(targetId)) continue
						seenTarget.add(targetId)
						deduped.push({
							personId: targetId,
							name: updatedTarget.name,
							...(updatedTarget.avatar ? { avatar: updatedTarget.avatar } : {}),
							...(updatedTarget.title ? { title: updatedTarget.title } : {}),
							...(att.background || updatedTarget.background
								? { background: att.background || updatedTarget.background }
								: {}),
							...(updatedTarget.email ? { email: updatedTarget.email } : {}),
						})
					} else {
						deduped.push(att)
					}
				}
				this.db
					.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
					.run(JSON.stringify(deduped), nowIso, row.id)
				this.refreshFtsForMeeting(row.id)
				const summary = this.getMeetingSummary(row.id)
				if (summary) {
					writeFileSync(
						join(this.meetingDir(summary.dirName), 'meta.json'),
						`${JSON.stringify(summary, null, 2)}\n`,
						'utf8',
					)
				}
				this.markSyncDirty('meeting', row.id, 'upsert')
			}

			this.db.prepare('DELETE FROM people WHERE id = ?').run(sourceId)
		})
		this.removePersonAvatarFiles(sourceId)
		return this.getPerson(targetId) as PersonProfile
	}

	resolveAndSyncMeetingAttendees(rawAttendees: readonly MeetingAttendeeInput[]): MeetingAttendee[] {
		const normalized = normalizeAttendees(rawAttendees)
		const out: MeetingAttendee[] = []
		const nowIso = new Date().toISOString()

		for (let i = 0; i < normalized.length; i += 1) {
			const att = normalized[i] as MeetingAttendee
			const raw = rawAttendees[i]
			const avatarBase64 =
				raw && typeof raw === 'object' && typeof raw.avatarBase64 === 'string'
					? raw.avatarBase64
					: undefined
			const avatarMimeType =
				raw && typeof raw === 'object' && typeof raw.avatarMimeType === 'string'
					? raw.avatarMimeType
					: undefined

			const existing = this.findMatchingPersonRow({
				personId: att.personId,
				email: att.email,
				name: att.name,
			})

			if (!existing) {
				const id = `per-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
				const avatar = this.resolvePersonAvatarValue(
					id,
					{
						avatar: att.avatar,
						avatarBase64,
						avatarMimeType,
					},
					undefined,
				)
				this.db
					.prepare(
						`INSERT INTO people (id, name, aliases_json, avatar, title, background, email, color, created_at, updated_at)
						 VALUES (?, ?, '[]', ?, ?, ?, ?, '', ?, ?)`,
					)
					.run(
						id,
						att.name,
						avatar ?? '',
						att.title ?? '',
						att.background ?? '',
						att.email ?? '',
						nowIso,
						nowIso,
					)
				out.push({
					personId: id,
					name: att.name,
					...(avatar ? { avatar } : {}),
					...(att.title ? { title: att.title } : {}),
					...(att.background ? { background: att.background } : {}),
					...(att.email ? { email: att.email } : {}),
				})
				continue
			}

			const incomingAvatar =
				avatarBase64 || att.avatar
					? this.resolvePersonAvatarValue(
							existing.id,
							{ avatar: att.avatar, avatarBase64, avatarMimeType },
							existing.avatar,
						)
					: existing.avatar
			const nextDirAvatar = incomingAvatar ?? existing.avatar ?? ''
			const nextDirTitle = existing.title || att.title || ''
			const nextDirBg = existing.background || att.background || ''
			const nextDirEmail = existing.email || att.email || ''
			const nextAliases =
				att.name.toLowerCase() !== existing.name.toLowerCase() &&
				!existing.aliases.some((a) => a.toLowerCase() === att.name.toLowerCase())
					? normalizePersonAliases([...existing.aliases, att.name], existing.name)
					: existing.aliases

			if (
				nextDirAvatar !== (existing.avatar ?? '') ||
				nextDirTitle !== (existing.title ?? '') ||
				nextDirBg !== (existing.background ?? '') ||
				nextDirEmail !== (existing.email ?? '') ||
				!canonicalJsonEqual(existing.aliases, nextAliases)
			) {
				this.db
					.prepare(
						`UPDATE people
						 SET aliases_json = ?, avatar = ?, title = ?, background = ?, email = ?, updated_at = ?
						 WHERE id = ?`,
					)
					.run(
						JSON.stringify(nextAliases),
						nextDirAvatar,
						nextDirTitle,
						nextDirBg,
						nextDirEmail,
						nowIso,
						existing.id,
					)
			}

			const finalAvatar = incomingAvatar || existing.avatar
			const finalTitle = att.title || existing.title
			const finalBg = att.background || existing.background
			const finalEmail = att.email || existing.email

			out.push({
				personId: existing.id,
				name: existing.name,
				...(finalAvatar ? { avatar: finalAvatar } : {}),
				...(finalTitle ? { title: finalTitle } : {}),
				...(finalBg ? { background: finalBg } : {}),
				...(finalEmail ? { email: finalEmail } : {}),
			})
		}

		return out
	}

	linkPersonToMeeting(meetingId: string, personId: string): MeetingDetail | null {
		const existing = this.getMeetingSummary(meetingId)
		if (!existing) return null
		const person = this.getPerson(personId)
		if (!person) {
			throw new OpenPlatformNotFoundError('PERSON_NOT_FOUND', `Person not found: ${personId}`)
		}
		const current = existing.attendees ?? []
		const idx = current.findIndex(
			(a) =>
				a.personId === person.id ||
				a.name.trim().toLowerCase() === person.name.trim().toLowerCase() ||
				(person.email && a.email?.trim().toLowerCase() === person.email.trim().toLowerCase()),
		)
		const linkedEntry: MeetingAttendee = {
			personId: person.id,
			name: person.name,
			...(person.avatar ? { avatar: person.avatar } : {}),
			...(person.title ? { title: person.title } : {}),
			...(idx >= 0 && current[idx]?.background
				? { background: current[idx]?.background }
				: person.background
					? { background: person.background }
					: {}),
			...(person.email ? { email: person.email } : {}),
		}
		const next = [...current]
		if (idx >= 0) {
			next[idx] = linkedEntry
		} else {
			next.push(linkedEntry)
		}
		if (canonicalJsonEqual(current, next)) {
			return this.getMeeting(meetingId)
		}
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare('UPDATE meetings SET attendees_json = ?, updated_at = ? WHERE id = ?')
				.run(JSON.stringify(next), nowIso, meetingId)
			this.refreshFtsForMeeting(meetingId)
			const updated = this.getMeetingSummary(meetingId) as MeetingSummary
			writeFileSync(
				join(this.meetingDir(updated.dirName), 'meta.json'),
				`${JSON.stringify(updated, null, 2)}\n`,
				'utf8',
			)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})
		return this.getMeeting(meetingId)
	}

	updateMeetingAiHotwords(
		meetingId: string,
		hotwords: readonly string[],
		fingerprint?: string,
	): MeetingSummary | null {
		const existing = this.getMeetingSummary(meetingId)
		if (!existing) return null
		const cleaned = mergeMeetingHotwords([hotwords], 60)
		const prevHotwords = Array.isArray(existing.metadata?.aiHotwords)
			? existing.metadata.aiHotwords
			: []
		const prevFingerprint =
			typeof existing.metadata?.aiHotwordsFingerprint === 'string'
				? existing.metadata.aiHotwordsFingerprint
				: undefined
		const nextFingerprint = fingerprint ?? prevFingerprint
		if (
			canonicalJsonEqual(prevHotwords, cleaned) &&
			(fingerprint === undefined || prevFingerprint === nextFingerprint)
		) {
			return existing
		}
		const nowIso = new Date().toISOString()
		const buildPatch = (terms: string[]): Record<string, unknown> => ({
			aiHotwords: terms,
			...(nextFingerprint ? { aiHotwordsFingerprint: nextFingerprint } : {}),
			aiHotwordsUpdatedAt: nowIso,
		})
		let mergedMeta: Record<string, unknown>
		try {
			mergedMeta = shallowMergeMetadata(
				existing.metadata,
				buildPatch(cleaned),
				MAX_METADATA_BYTES,
			).merged
		} catch {
			// If external metadata is already near MAX_METADATA_BYTES, keep a compact subset without failing
			mergedMeta = shallowMergeMetadata(
				existing.metadata,
				buildPatch(cleaned.slice(0, 15)),
				MAX_METADATA_BYTES,
			).merged
		}
		this.transaction(() => {
			this.db
				.prepare('UPDATE meetings SET metadata_json = ?, updated_at = ? WHERE id = ?')
				.run(JSON.stringify(mergedMeta), nowIso, meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})
		const updated = this.getMeetingSummary(meetingId) as MeetingSummary
		writeFileSync(
			join(this.meetingDir(updated.dirName), 'meta.json'),
			`${JSON.stringify(updated, null, 2)}\n`,
			'utf8',
		)
		return updated
	}

	private queryMeetingsFtsIds(trigramQuery: string): string[] {
		if (this.ftsDirtyMeetings.size > 0) {
			this.flushPendingFts()
		}
		const rows = this.stmt('SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?').all(
			trigramQuery,
		) as Array<{ meeting_id: string }>
		return rows.map((r) => r.meeting_id)
	}

	private queryTagMeetingIds(likePattern: string): string[] {
		const rows = this.db
			.prepare(
				`SELECT DISTINCT mt.meeting_id
				 FROM tags t
				 JOIN meeting_tags mt ON mt.tag_id = t.id
				 WHERE t.name LIKE ? ESCAPE '\\'`,
			)
			.all(likePattern) as Array<{ meeting_id: string }>
		return rows.map((r) => r.meeting_id)
	}

	private querySeriesMeetingIds(likePattern: string): string[] {
		const rows = this.db
			.prepare(
				`SELECT m.id
				 FROM meeting_series ms
				 JOIN meetings m ON m.series_id = ms.id
				 WHERE ms.name LIKE ? ESCAPE '\\'`,
			)
			.all(likePattern) as Array<{ id: string }>
		return rows.map((r) => r.id)
	}

	private queryVaultAiFtsIds(trigramQuery: string): string[] {
		const rows = this.db
			.prepare('SELECT thread_id FROM vault_ai_fts WHERE vault_ai_fts MATCH ?')
			.all(trigramQuery) as Array<{ thread_id: string }>
		return rows.map((r) => r.thread_id)
	}

	private refreshVaultAiFts(threadId: string): void {
		rebuildVaultAiFtsRow(this.db, threadId)
	}

	private deleteVaultAiFts(threadId: string): void {
		deleteVaultAiFtsRow(this.db, threadId)
	}

	createMeeting(input: CreateMeetingInput): MeetingDetail {
		const now = new Date()
		const title = input.title?.trim() || formatDefaultMeetingTitle(now)
		const scene: MeetingScene = input.scene ?? '技术评审'
		const mode: RecordingMode = input.mode ?? 'dual'
		const iso = now.toISOString()
		const id = `mtg-${now.getTime().toString(36)}-${randomUUID().slice(0, 8)}`
		const dirName = `${formatDirStamp(now)}_${slugifyTitle(title)}_${id.slice(-4)}`
		const dir = this.meetingDir(dirName)

		const agenda = (input.agenda ?? '').trim()
		const description = input.description ? normalizeMeetingDescription(input.description) : ''
		const { scheduledStartAt, scheduledEndAt } = validateScheduledRange(
			input.scheduledStartAt,
			input.scheduledEndAt,
		)
		const externalKey =
			input.externalKey !== undefined ? normalizeExternalKey(input.externalKey) : undefined
		if (externalKey && this.findMeetingByExternalKey(externalKey)) {
			throw new OpenPlatformConflictError(
				'DUPLICATE_EXTERNAL_KEY',
				`Meeting with externalKey '${externalKey}' already exists`,
			)
		}
		const attendees =
			input.attendees !== undefined ? this.resolveAndSyncMeetingAttendees(input.attendees) : []
		const attendance: MeetingAttendance =
			input.attendance !== undefined ? normalizeAttendance(input.attendance) : 'attending'
		const metadata =
			input.metadata !== undefined
				? shallowMergeMetadata(undefined, input.metadata, MAX_METADATA_BYTES).merged
				: {}

		const parentRow = input.parentMeetingId
			? (this.db
					.prepare('SELECT id, title FROM meetings WHERE id = ?')
					.get(input.parentMeetingId) as { id: string; title: string } | undefined)
			: undefined
		const seriesRow = input.seriesId
			? (this.db
					.prepare('SELECT id, name, color FROM meeting_series WHERE id = ?')
					.get(input.seriesId) as { id: string; name: string; color: string } | undefined)
			: undefined
		const tagIds = this.normalizeTagIds(input.tagIds)
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))

		const preRenderedContextMd = this.renderSafeContextMarkdown({
			title,
			scene,
			agenda,
			description,
			parentTitle: parentRow?.title,
			seriesName: seriesRow?.name,
			tagNames: tagIds.map((tid) => tagNameMap.get(tid)).filter((v): v is string => Boolean(v)),
			annotations: [],
		})

		mkdirSync(join(dir, 'audio'), { recursive: true })
		mkdirSync(join(dir, 'artifacts'), { recursive: true })

		const translation: TranslationSettings = {
			enabled: input.translation?.enabled ?? false,
			targetLang: input.translation?.targetLang ?? 'zh',
			scope: input.translation?.scope ?? 'auto',
		}

		const workspace: WorkspaceDocument = {
			meetingId: id,
			revision: 1,
			executiveSummary: {
				overview: '',
				decisions: [],
				actions: [],
			},
			entities: [],
			timelineNodes: [],
		}

		const notes: PostMeetingNotes = {
			overview: '',
			decisions: [],
			actions: [],
			risks: [],
			chapters: [],
		}

		const initialStatus: MeetingStatus = input.status === 'completed' ? 'completed' : 'pre'
		const summary: MeetingSummary = {
			id,
			title,
			scene,
			status: initialStatus,
			mode,
			languages: '中文',
			dirName,
			parentMeetingId: parentRow?.id,
			parentTitle: parentRow?.title,
			seriesId: seriesRow?.id,
			seriesName: seriesRow?.name,
			...(seriesRow?.color && (SERIES_COLORS as readonly string[]).includes(seriesRow.color)
				? { seriesColor: seriesRow.color as TagColor }
				: {}),
			tagIds,
			agenda,
			description,
			durationSec: 0,
			turnCount: 0,
			artifactCount: 0,
			metaRevision: 1,
			transcriptRevision: 0,
			notesRevision: 0,
			workspaceRevision: 1,
			snippet: (description || agenda).split('\n')[0]?.slice(0, 90) || '等待录制与实时转录...',
			overview: '',
			decisions: [],
			translation,
			...(this.localDevice.id ? { sourceDeviceId: this.localDevice.id } : {}),
			...(this.localDevice.name ? { sourceDeviceName: this.localDevice.name } : {}),
			...(scheduledStartAt ? { scheduledStartAt } : {}),
			...(scheduledEndAt ? { scheduledEndAt } : {}),
			attendance,
			...(externalKey ? { externalKey } : {}),
			...(attendees.length > 0 ? { attendees } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
			syncStatus: 'local',
			createdAt: iso,
			updatedAt: iso,
		}

		writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
		writeFileSync(join(dir, 'context.md'), preRenderedContextMd, 'utf8')
		writeFileSync(join(dir, 'transcript.md'), serializeTranscriptToMarkdown(title, []), 'utf8')
		writeFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(workspace), 'utf8')
		writeFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(title, notes), 'utf8')

		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO meetings (
						id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
						series_id, agenda, description, duration_sec, turn_count, artifact_count,
						snippet, overview, decisions_json, translation_json, source_device_id, source_device_name,
						scheduled_start_at, scheduled_end_at, attendance, external_key, attendees_json, metadata_json,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					title,
					scene,
					summary.status,
					mode,
					summary.languages,
					dirName,
					parentRow?.id ?? null,
					seriesRow?.id ?? null,
					agenda,
					description,
					0,
					0,
					0,
					summary.snippet,
					'',
					'[]',
					JSON.stringify(translation),
					this.localDevice.id,
					this.localDevice.name,
					scheduledStartAt ?? null,
					scheduledEndAt ?? null,
					attendance,
					externalKey ?? null,
					JSON.stringify(attendees),
					JSON.stringify(metadata),
					iso,
					iso,
				)

			this.db
				.prepare(
					`INSERT INTO meeting_documents (meeting_id, workspace_json, notes_json, roso_progress_json, updated_at)
					 VALUES (?, ?, ?, '{}', ?)`,
				)
				.run(id, JSON.stringify(workspace), JSON.stringify(notes), iso)

			this.replaceMeetingTags(id, tagIds)
			this.refreshFtsForMeeting(id)
			this.markSyncDirty('meeting', id, 'upsert')
		})

		return {
			...summary,
			turns: [],
			workspace,
			annotations: [],
			notes,
			docs: [],
			pluginRuns: [],
			hasAudio: { mic: false, remote: false },
		}
	}

	private mapSummaryRow(
		row: Record<string, unknown>,
		tagIds: string[],
		docSlugs: string[] = [],
	): MeetingSummary {
		const parentId = typeof row.parent_meeting_id === 'string' ? row.parent_meeting_id : undefined
		const parentTitle = typeof row.parent_title === 'string' ? row.parent_title : undefined
		const seriesId = typeof row.series_id === 'string' ? row.series_id : undefined
		const seriesName = typeof row.series_name === 'string' ? row.series_name : undefined
		const rawSeriesColor = typeof row.series_color === 'string' ? row.series_color : undefined
		const seriesColor: TagColor | undefined =
			seriesId &&
			seriesName &&
			rawSeriesColor &&
			(SERIES_COLORS as readonly string[]).includes(rawSeriesColor)
				? (rawSeriesColor as TagColor)
				: undefined
		const rawAttendance = typeof row.attendance === 'string' ? row.attendance : ''
		const attendance: MeetingAttendance = (MEETING_ATTENDANCES as readonly string[]).includes(
			rawAttendance,
		)
			? (rawAttendance as MeetingAttendance)
			: 'attending'
		const status = String(row.status) as MeetingStatus
		const cloudVersion = Number(row.sync_cloud_version ?? 0)
		const dirty =
			row.sync_dirty === null || row.sync_dirty === undefined ? null : Number(row.sync_dirty)
		const syncStatus = computeMeetingSyncStatus(status, cloudVersion, dirty)
		const sourceDeviceId =
			typeof row.source_device_id === 'string' && row.source_device_id
				? row.source_device_id
				: undefined
		const sourceDeviceName =
			typeof row.source_device_name === 'string' && row.source_device_name
				? row.source_device_name
				: undefined
		const syncedAt =
			cloudVersion > 0 && typeof row.sync_updated_at === 'string' && row.sync_updated_at
				? row.sync_updated_at
				: undefined
		const scheduledStartAt =
			typeof row.scheduled_start_at === 'string' && row.scheduled_start_at
				? row.scheduled_start_at
				: undefined
		const scheduledEndAt =
			typeof row.scheduled_end_at === 'string' && row.scheduled_end_at
				? row.scheduled_end_at
				: undefined
		const externalKey =
			typeof row.external_key === 'string' && row.external_key ? row.external_key : undefined
		let attendees: MeetingAttendee[] = []
		if (typeof row.attendees_json === 'string' && row.attendees_json !== '[]') {
			try {
				const parsed = JSON.parse(row.attendees_json)
				if (Array.isArray(parsed)) attendees = parsed as MeetingAttendee[]
			} catch {
				attendees = []
			}
		}
		let metadata: Record<string, unknown> = {}
		if (typeof row.metadata_json === 'string' && row.metadata_json !== '{}') {
			try {
				const parsed = JSON.parse(row.metadata_json)
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					metadata = parsed as Record<string, unknown>
				}
			} catch {
				metadata = {}
			}
		}
		return {
			id: String(row.id),
			title: String(row.title),
			scene: String(row.scene) as MeetingScene,
			status,
			mode: String(row.mode) as RecordingMode,
			languages: String(row.languages),
			dirName: String(row.dir_name),
			parentMeetingId: parentId,
			parentTitle,
			seriesId: seriesId && seriesName ? seriesId : undefined,
			seriesName,
			...(seriesColor ? { seriesColor } : {}),
			tagIds,
			agenda: String(row.agenda),
			description: typeof row.description === 'string' ? row.description : '',
			durationSec: Number(row.duration_sec),
			turnCount: Number(row.turn_count ?? 0),
			artifactCount: Number(row.artifact_count),
			metaRevision: Number(row.meta_revision ?? 1),
			transcriptRevision: Number(row.transcript_revision ?? 0),
			notesRevision: Number(row.notes_revision ?? 0),
			workspaceRevision: Number(row.workspace_revision ?? 1),
			...(docSlugs.length > 0 ? { docSlugs } : {}),
			snippet: String(row.snippet),
			overview: String(row.overview),
			decisions: JSON.parse(String(row.decisions_json)) as string[],
			translation: JSON.parse(String(row.translation_json)) as TranslationSettings,
			...(sourceDeviceId ? { sourceDeviceId } : {}),
			...(sourceDeviceName ? { sourceDeviceName } : {}),
			...(scheduledStartAt ? { scheduledStartAt } : {}),
			...(scheduledEndAt ? { scheduledEndAt } : {}),
			attendance,
			...(externalKey ? { externalKey } : {}),
			...(attendees.length > 0 ? { attendees } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
			syncStatus,
			...(cloudVersion > 0 ? { syncVersion: cloudVersion } : {}),
			...(syncedAt ? { syncedAt } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		}
	}

	listMeetingsPage(options?: ListMeetingsOptions): MeetingsPage {
		const where: string[] = []
		const params: SQLInputValue[] = []

		if (options?.seriesId) {
			where.push('m.series_id = ?')
			params.push(options.seriesId)
		}
		if (options?.status) {
			where.push('m.status = ?')
			params.push(options.status)
		}
		if (options?.scene) {
			where.push('m.scene = ?')
			params.push(options.scene)
		}
		if (options?.tagId) {
			where.push(
				'EXISTS (SELECT 1 FROM meeting_tags mt WHERE mt.meeting_id = m.id AND mt.tag_id = ?)',
			)
			params.push(options.tagId)
		}
		if (options?.syncStatus === 'synced') {
			where.push(
				"m.status NOT IN ('live', 'paused') AND COALESCE(se.cloud_version, 0) > 0 AND COALESCE(se.dirty, 1) = 0",
			)
		} else if (options?.syncStatus === 'unsynced') {
			where.push(
				"m.status NOT IN ('live', 'paused') AND (COALESCE(se.cloud_version, 0) = 0 OR COALESCE(se.dirty, 1) != 0)",
			)
		} else if (options?.syncStatus === 'pending') {
			where.push(
				"m.status NOT IN ('live', 'paused') AND COALESCE(se.cloud_version, 0) > 0 AND COALESCE(se.dirty, 1) != 0",
			)
		} else if (options?.syncStatus === 'local') {
			where.push("m.status NOT IN ('live', 'paused') AND COALESCE(se.cloud_version, 0) = 0")
		} else if (options?.syncStatus === 'live') {
			where.push("m.status IN ('live', 'paused')")
		}
		if (options?.externalKey) {
			where.push('m.external_key = ?')
			params.push(normalizeExternalKey(options.externalKey))
		}
		if (options?.scheduledFrom) {
			where.push('m.scheduled_start_at IS NOT NULL AND m.scheduled_start_at >= ?')
			params.push(normalizeUtcIso(options.scheduledFrom, 'scheduledFrom'))
		}
		if (options?.scheduledTo) {
			where.push('m.scheduled_start_at IS NOT NULL AND m.scheduled_start_at <= ?')
			params.push(normalizeUtcIso(options.scheduledTo, 'scheduledTo'))
		}
		if (options?.createdFrom) {
			where.push('m.created_at >= ?')
			params.push(normalizeUtcIso(options.createdFrom, 'createdFrom'))
		}
		if (options?.createdTo) {
			where.push('m.created_at <= ?')
			params.push(normalizeUtcIso(options.createdTo, 'createdTo'))
		}
		let cursorUpdate: { updatedAt: string; id: string } | null = null
		if (options?.cursor) {
			const sep = options.cursor.lastIndexOf('|')
			if (sep <= 0 || sep >= options.cursor.length - 1) {
				throw new OpenPlatformValidationError(
					'INVALID_CURSOR',
					'cursor must have format "<updatedAt>|<id>"',
				)
			}
			const cursorUpdatedAt = normalizeUtcIso(options.cursor.slice(0, sep), 'cursor')
			const cursorId = options.cursor.slice(sep + 1)
			cursorUpdate = { updatedAt: cursorUpdatedAt, id: cursorId }
			where.push('(m.updated_at > ? OR (m.updated_at = ? AND m.id > ?))')
			params.push(cursorUpdatedAt, cursorUpdatedAt, cursorId)
		} else if (options?.updatedSince) {
			const since = normalizeUtcIso(options.updatedSince, 'updatedSince')
			where.push('m.updated_at >= ?')
			params.push(since)
		}

		const q = options?.query?.trim()
		if (q) {
			const likePattern = escapeLike(q)
			const trigramQuery = buildTrigramQuery(q)
			if (trigramQuery !== null) {
				const ftsIds = this.queryMeetingsFtsIds(trigramQuery)
				const tagIds = this.queryTagMeetingIds(likePattern)
				const seriesIds = this.querySeriesMeetingIds(likePattern)
				const candidateIds = [...new Set([...ftsIds, ...tagIds, ...seriesIds])]
				if (candidateIds.length === 0) {
					return { meetings: [], total: 0, hasMore: false }
				}
				if (candidateIds.length <= 500) {
					const placeholders = candidateIds.map(() => '?').join(', ')
					where.push(`m.id IN (${placeholders})`)
					params.push(...candidateIds)
				} else if (tagIds.length === 0 && seriesIds.length === 0) {
					where.push('m.id IN (SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?)')
					params.push(trigramQuery)
				} else {
					where.push(
						`m.id IN (
							SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?
							UNION
							SELECT mt.meeting_id FROM tags t JOIN meeting_tags mt ON mt.tag_id = t.id WHERE t.name LIKE ? ESCAPE '\\'
							UNION
							SELECT m2.id FROM meeting_series ms JOIN meetings m2 ON m2.series_id = ms.id WHERE ms.name LIKE ? ESCAPE '\\'
						)`,
					)
					params.push(trigramQuery, likePattern, likePattern)
				}
			} else {
				const metaAndContentClause = [
					"m.title LIKE ? ESCAPE '\\'",
					"m.scene LIKE ? ESCAPE '\\'",
					"m.description LIKE ? ESCAPE '\\'",
					"m.agenda LIKE ? ESCAPE '\\'",
					"m.snippet LIKE ? ESCAPE '\\'",
					"m.overview LIKE ? ESCAPE '\\'",
					"m.decisions_json LIKE ? ESCAPE '\\'",
					"m.attendees_json LIKE ? ESCAPE '\\'",
					"EXISTS (SELECT 1 FROM meeting_series ms WHERE ms.id = m.series_id AND ms.name LIKE ? ESCAPE '\\')",
					"EXISTS (SELECT 1 FROM meeting_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.meeting_id = m.id AND t.name LIKE ? ESCAPE '\\')",
					"EXISTS (SELECT 1 FROM transcript_turns tt WHERE tt.meeting_id = m.id AND (tt.text LIKE ? ESCAPE '\\' OR tt.translation LIKE ? ESCAPE '\\' OR tt.speaker LIKE ? ESCAPE '\\'))",
					"EXISTS (SELECT 1 FROM meeting_documents md WHERE md.meeting_id = m.id AND (md.notes_json LIKE ? ESCAPE '\\' OR md.workspace_json LIKE ? ESCAPE '\\'))",
					"EXISTS (SELECT 1 FROM meeting_docs mdoc WHERE mdoc.meeting_id = m.id AND (mdoc.title LIKE ? ESCAPE '\\' OR mdoc.content LIKE ? ESCAPE '\\'))",
					"EXISTS (SELECT 1 FROM annotations an WHERE an.meeting_id = m.id AND (an.note LIKE ? ESCAPE '\\' OR an.quote LIKE ? ESCAPE '\\'))",
				].join(' OR ')
				where.push(`(${metaAndContentClause})`)
				params.push(...Array.from({ length: 19 }, () => likePattern))
			}
		}

		const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
		const syncJoin =
			"LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL"
		const totalRow = this.db
			.prepare(`SELECT COUNT(*) AS c FROM meetings m ${syncJoin} ${whereSql}`)
			.get(...params) as { c: number }
		const total = Number(totalRow.c)

		const limit =
			typeof options?.limit === 'number' && options.limit > 0
				? Math.min(500, Math.floor(options.limit))
				: null
		const offset =
			typeof options?.offset === 'number' && options.offset > 0 ? Math.floor(options.offset) : 0

		const incrementalOrder = Boolean(options?.updatedSince || cursorUpdate)
		const explicitSort = options?.sort
		const scheduleOrder =
			!incrementalOrder &&
			(explicitSort === 'scheduled_asc' ||
				(explicitSort !== 'updated_asc' && Boolean(options?.scheduledFrom || options?.scheduledTo)))
		const orderBySql = incrementalOrder
			? 'ORDER BY m.updated_at ASC, m.id ASC'
			: scheduleOrder
				? 'ORDER BY CASE WHEN m.scheduled_start_at IS NULL THEN 1 ELSE 0 END ASC, m.scheduled_start_at ASC, m.id ASC'
				: explicitSort === 'updated_asc'
					? 'ORDER BY m.updated_at ASC, m.id ASC'
					: 'ORDER BY m.created_at DESC, m.id DESC'

		const effectiveOffset = cursorUpdate ? 0 : offset
		const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : ''
		const queryParams: SQLInputValue[] =
			limit !== null ? [...params, limit, effectiveOffset] : [...params]

		const rows = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 ${syncJoin}
				 ${whereSql}
				 ${orderBySql}
				 ${limitSql}`,
			)
			.all(...queryParams) as Array<Record<string, unknown>>

		const ids = rows.map((r) => String(r.id))
		const tagMap = this.loadTagIdsByMeetings(ids)
		const docSlugsMap = this.loadDocSlugsByMeetings(ids)
		const meetings = rows.map((row) => {
			const rid = String(row.id)
			return this.mapSummaryRow(row, tagMap.get(rid) ?? [], docSlugsMap.get(rid) ?? [])
		})
		const hasMore = limit !== null ? effectiveOffset + meetings.length < total : false
		const lastItem = meetings[meetings.length - 1]
		const nextCursor =
			incrementalOrder && hasMore && lastItem ? `${lastItem.updatedAt}|${lastItem.id}` : undefined

		return {
			meetings,
			total,
			hasMore,
			...(nextCursor ? { nextCursor } : {}),
		}
	}

	listMeetings(options?: ListMeetingsOptions): MeetingSummary[] {
		return this.listMeetingsPage(options).meetings
	}

	searchVault(query: string, options?: { scope?: SearchScope; limit?: number }): VaultSearchHit[] {
		const q = query.trim()
		if (!q) return []
		const scope: SearchScope = options?.scope ?? 'all'
		const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? 20)))
		const like = escapeLike(q)
		const lower = q.toLowerCase()
		const trigramQuery = buildTrigramQuery(q)
		const ftsIds = trigramQuery !== null ? this.queryMeetingsFtsIds(trigramQuery) : null

		const buildScopedIdFilter = (
			col: string,
			ids: readonly string[],
			includeSeries = false,
		): { clause: string; args: SQLInputValue[] } => {
			if (ids.length <= 500) {
				return { clause: `${col} IN (${ids.map(() => '?').join(', ')})`, args: [...ids] }
			}
			if (includeSeries) {
				return {
					clause: `${col} IN (
						SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?
						UNION
						SELECT m2.id FROM meeting_series ms JOIN meetings m2 ON m2.series_id = ms.id WHERE ms.name LIKE ? ESCAPE '\\'
					)`,
					args: [trigramQuery as string, like],
				}
			}
			return {
				clause: `${col} IN (SELECT meeting_id FROM meetings_fts WHERE meetings_fts MATCH ?)`,
				args: [trigramQuery as string],
			}
		}

		type HitAcc = {
			score: number
			sources: Set<SearchMatchSource>
			excerpt: string
			excerptPriority: number
			matchedTurn?: VaultSearchHit['matchedTurn']
		}
		const accMap = new Map<string, HitAcc>()
		const record = (
			meetingId: string,
			source: SearchMatchSource,
			weight: number,
			excerpt: string,
			priority: number,
			turn?: VaultSearchHit['matchedTurn'],
		) => {
			let acc = accMap.get(meetingId)
			if (!acc) {
				acc = { score: 0, sources: new Set(), excerpt: '', excerptPriority: -1 }
				accMap.set(meetingId, acc)
			}
			if (!acc.sources.has(source)) {
				acc.sources.add(source)
				acc.score += weight
			}
			if (excerpt && priority > acc.excerptPriority) {
				acc.excerpt = excerpt
				acc.excerptPriority = priority
			}
			if (turn && !acc.matchedTurn) {
				acc.matchedTurn = turn
			}
		}

		// 1. Metadata matches: title, scene, description, agenda, overview, decisions, series, tags
		if (scope === 'all' || scope === 'meta') {
			const metaCandidateIds =
				ftsIds !== null ? [...new Set([...ftsIds, ...this.querySeriesMeetingIds(like)])] : null
			const metaRows =
				metaCandidateIds !== null && metaCandidateIds.length === 0
					? []
					: (() => {
							const filter =
								metaCandidateIds !== null
									? buildScopedIdFilter('m.id', metaCandidateIds, true)
									: null
							const prefixWhere = filter ? `${filter.clause} AND ` : ''
							return this.db
								.prepare(
									`SELECT m.id, m.title, m.scene, m.description, m.agenda, m.overview, m.decisions_json, m.attendees_json, s.name AS series_name
									 FROM meetings m
									 LEFT JOIN meeting_series s ON s.id = m.series_id
									 WHERE ${prefixWhere}(
										m.title LIKE ? ESCAPE '\\'
										OR m.scene LIKE ? ESCAPE '\\'
										OR m.description LIKE ? ESCAPE '\\'
										OR m.agenda LIKE ? ESCAPE '\\'
										OR m.overview LIKE ? ESCAPE '\\'
										OR m.decisions_json LIKE ? ESCAPE '\\'
										OR m.attendees_json LIKE ? ESCAPE '\\'
										OR s.name LIKE ? ESCAPE '\\'
									 )
									 ORDER BY m.created_at DESC
									 LIMIT 80`,
								)
								.all(
									...(filter ? filter.args : []),
									like,
									like,
									like,
									like,
									like,
									like,
									like,
									like,
								) as Array<Record<string, unknown>>
						})()

			for (const r of metaRows) {
				const id = String(r.id)
				const title = String(r.title)
				const desc = String(r.description ?? '')
				const agenda = String(r.agenda ?? '')
				const overview = String(r.overview ?? '')
				const scene = String(r.scene ?? '')
				const attendeesRaw = String(r.attendees_json ?? '')
				const seriesName = typeof r.series_name === 'string' ? r.series_name : ''
				const decisions = JSON.parse(String(r.decisions_json || '[]')) as string[]
				const matchedDecision = decisions.find((d) => d.toLowerCase().includes(lower))

				if (title.toLowerCase().includes(lower)) {
					record(id, 'title', 100, extractSearchExcerpt(desc || overview || agenda || title, q), 20)
				}
				if (seriesName.toLowerCase().includes(lower)) {
					record(id, 'series', 65, seriesName, 40)
				}
				if (desc.toLowerCase().includes(lower)) {
					record(id, 'meta', 55, extractSearchExcerpt(desc, q), 60)
				} else if (agenda.toLowerCase().includes(lower)) {
					record(id, 'meta', 50, extractSearchExcerpt(agenda, q), 55)
				} else if (overview.toLowerCase().includes(lower)) {
					record(id, 'meta', 50, extractSearchExcerpt(overview, q), 58)
				} else if (matchedDecision) {
					record(id, 'meta', 52, extractSearchExcerpt(matchedDecision, q), 59)
				} else if (attendeesRaw.toLowerCase().includes(lower)) {
					const parsedAttendees = JSON.parse(attendeesRaw || '[]') as MeetingAttendee[]
					const matchedAtt = parsedAttendees.find((a) =>
						`${a.name} ${a.title ?? ''} ${a.background ?? ''} ${a.email ?? ''}`
							.toLowerCase()
							.includes(lower),
					)
					if (matchedAtt) {
						record(
							id,
							'meta',
							50,
							extractSearchExcerpt(
								[matchedAtt.name, matchedAtt.title, matchedAtt.background, matchedAtt.email]
									.filter(Boolean)
									.join(' '),
								q,
							),
							56,
						)
					}
				} else if (scene.toLowerCase().includes(lower)) {
					record(id, 'meta', 45, scene, 30)
				}
			}

			const tagRows = this.db
				.prepare(
					`SELECT mt.meeting_id, t.name
					 FROM tags t
					 JOIN meeting_tags mt ON mt.tag_id = t.id
					 WHERE t.name LIKE ? ESCAPE '\\'
					 LIMIT 80`,
				)
				.all(like) as Array<{ meeting_id: string; name: string }>
			for (const r of tagRows) {
				record(r.meeting_id, 'tag', 70, `#${r.name}`, 45)
			}
		}

		// 2. Content matches: transcript turns, notes, workspace blocks/entities, annotations
		if ((scope === 'all' || scope === 'content') && (ftsIds === null || ftsIds.length > 0)) {
			const contentFilter = ftsIds !== null ? buildScopedIdFilter('meeting_id', ftsIds) : null
			const prefixWhere = contentFilter ? `${contentFilter.clause} AND ` : ''
			const filterArgs = contentFilter ? contentFilter.args : []

			const turnRows = this.db
				.prepare(
					`SELECT meeting_id, id, at_clock, start_ms, speaker, text, translation
					 FROM transcript_turns
					 WHERE ${prefixWhere}(
						text LIKE ? ESCAPE '\\'
						OR translation LIKE ? ESCAPE '\\'
						OR speaker LIKE ? ESCAPE '\\'
					 )
					 ORDER BY seq ASC
					 LIMIT 200`,
				)
				.all(...filterArgs, like, like, like) as Array<Record<string, unknown>>

			for (const r of turnRows) {
				const mid = String(r.meeting_id)
				const text = String(r.text ?? '')
				const translation = typeof r.translation === 'string' ? r.translation : ''
				const speaker = String(r.speaker ?? '')
				const rawText = text.toLowerCase().includes(lower)
					? text
					: translation.toLowerCase().includes(lower)
						? translation
						: `${speaker}: ${text}`
				record(mid, 'transcript', 45, extractSearchExcerpt(rawText, q), 90, {
					id: String(r.id),
					at: String(r.at_clock),
					startMs: Number(r.start_ms),
					speaker,
				})
			}

			const docRows = this.db
				.prepare(
					`SELECT meeting_id, notes_json, workspace_json
					 FROM meeting_documents
					 WHERE ${prefixWhere}(
						notes_json LIKE ? ESCAPE '\\'
						OR workspace_json LIKE ? ESCAPE '\\'
					 )
					 LIMIT 80`,
				)
				.all(...filterArgs, like, like) as Array<{
				meeting_id: string
				notes_json: string
				workspace_json: string
			}>
			for (const r of docRows) {
				if (r.notes_json.toLowerCase().includes(lower)) {
					const lines = extractNotesTextLines(JSON.parse(r.notes_json) as Partial<PostMeetingNotes>)
					const hitLine = lines.find((line) => line.toLowerCase().includes(lower))
					if (hitLine) {
						record(r.meeting_id, 'notes', 55, extractSearchExcerpt(hitLine, q), 85)
					}
				}
				if (r.workspace_json.toLowerCase().includes(lower)) {
					const lines = extractWorkspaceTextLines(
						JSON.parse(r.workspace_json) as Partial<WorkspaceDocument>,
					)
					const hitLine = lines.find((line) => line.toLowerCase().includes(lower))
					if (hitLine) {
						record(r.meeting_id, 'workspace', 42, extractSearchExcerpt(hitLine, q), 75)
					}
				}
			}

			const annRows = this.db
				.prepare(
					`SELECT meeting_id, quote, note
					 FROM annotations
					 WHERE ${prefixWhere}(note LIKE ? ESCAPE '\\' OR quote LIKE ? ESCAPE '\\')
					 ORDER BY seq DESC
					 LIMIT 80`,
				)
				.all(...filterArgs, like, like) as Array<{
				meeting_id: string
				quote: string
				note: string
			}>
			for (const r of annRows) {
				const raw = r.note.toLowerCase().includes(lower) ? r.note : r.quote
				record(r.meeting_id, 'annotation', 38, extractSearchExcerpt(raw, q), 70)
			}

			const meetingDocRows = this.db
				.prepare(
					`SELECT meeting_id, title, content
					 FROM meeting_docs
					 WHERE ${prefixWhere}(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')
					 ORDER BY updated_at DESC
					 LIMIT 80`,
				)
				.all(...filterArgs, like, like) as Array<{
				meeting_id: string
				title: string
				content: string
			}>
			for (const r of meetingDocRows) {
				const raw = r.content.toLowerCase().includes(lower) ? r.content : r.title
				record(r.meeting_id, 'meta', 52, extractSearchExcerpt(raw, q), 57)
			}
		}

		if (accMap.size === 0) return []

		const candidateIds = [...accMap.keys()]
		const placeholders = candidateIds.map(() => '?').join(', ')
		const rows = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 WHERE m.id IN (${placeholders})`,
			)
			.all(...candidateIds) as Array<Record<string, unknown>>

		const tagMap = this.loadTagIdsByMeetings(candidateIds)
		const docSlugsMap = this.loadDocSlugsByMeetings(candidateIds)
		const hits: VaultSearchHit[] = []
		for (const row of rows) {
			const id = String(row.id)
			const acc = accMap.get(id)
			if (!acc) continue
			const meeting = this.mapSummaryRow(row, tagMap.get(id) ?? [], docSlugsMap.get(id) ?? [])
			hits.push({
				meeting,
				score: acc.score,
				matchedSources: [...acc.sources],
				excerpt: acc.excerpt || meeting.snippet || meeting.overview,
				...(acc.matchedTurn ? { matchedTurn: acc.matchedTurn } : {}),
			})
		}

		hits.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score
			return b.meeting.createdAt.localeCompare(a.meeting.createdAt)
		})
		return hits.slice(0, limit)
	}

	getMeeting(id: string): MeetingDetail | null {
		const row = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS},
					d.workspace_json, d.notes_json, d.roso_progress_json
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(id) as Record<string, unknown> | undefined
		if (!row) return null

		const tagMap = this.loadTagIdsByMeetings([id])
		const docs = this.listMeetingDocs(id)
		const summary = this.mapSummaryRow(
			row,
			tagMap.get(id) ?? [],
			docs.map((d) => d.slug),
		)

		const turnRows = this.db
			.prepare(
				`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
					is_final, refined, overlap, paralinguistics_json
				 FROM transcript_turns
				 WHERE meeting_id = ?
				 ORDER BY seq ASC`,
			)
			.all(id) as Array<Record<string, unknown>>
		const turns = turnRows.map(mapTurnRow)

		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations
				 WHERE meeting_id = ?
				 ORDER BY seq DESC`,
			)
			.all(id) as Array<Record<string, unknown>>
		const annotations = annRows.map(mapAnnotationRow)

		const runRows = this.db
			.prepare(
				`SELECT pr.run_json
				 FROM plugin_run_meetings prm
				 JOIN plugin_runs pr ON pr.run_id = prm.run_id
				 WHERE prm.meeting_id = ?
				 ORDER BY pr.created_at DESC`,
			)
			.all(id) as Array<{ run_json: string }>
		const pluginRuns = runRows.map((r) => JSON.parse(r.run_json) as PluginRunRecord)

		const rawWorkspace =
			typeof row.workspace_json === 'string'
				? (JSON.parse(row.workspace_json) as WorkspaceDocument)
				: {
						meetingId: id,
						revision: 1,
						executiveSummary: { overview: '', decisions: [], actions: [] },
						entities: [],
						timelineNodes: [],
					}
		const workspace: WorkspaceDocument = {
			...rawWorkspace,
			entities: Array.isArray(rawWorkspace.entities) ? rawWorkspace.entities : [],
		}
		const notes: PostMeetingNotes =
			typeof row.notes_json === 'string'
				? (JSON.parse(row.notes_json) as PostMeetingNotes)
				: { overview: '', decisions: [], actions: [], risks: [], chapters: [] }
		const rosoProgress = parseRosoProgress(row.roso_progress_json)

		return {
			...summary,
			turns,
			workspace,
			annotations,
			notes,
			docs,
			pluginRuns,
			hasAudio: {
				mic: Boolean(
					this.resolveLocalAudioFile(summary.dirName, 'mic') ||
					this.getSyncBlob(id, 'audio', 'mic'),
				),
				remote: Boolean(
					this.resolveLocalAudioFile(summary.dirName, 'remote') ||
					this.getSyncBlob(id, 'audio', 'remote'),
				),
			},
			...(rosoProgress ? { rosoProgress } : {}),
		}
	}

	getMeetingDocumentsByIds(
		meetingIds: readonly string[],
	): Map<
		string,
		{ notes: PostMeetingNotes; workspace: WorkspaceDocument; rosoProgress?: RosoProgressState }
	> {
		const map = new Map<
			string,
			{ notes: PostMeetingNotes; workspace: WorkspaceDocument; rosoProgress?: RosoProgressState }
		>()
		if (meetingIds.length === 0) return map
		const chunkSize = 400
		for (let i = 0; i < meetingIds.length; i += chunkSize) {
			const slice = meetingIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT meeting_id, workspace_json, notes_json, roso_progress_json
					 FROM meeting_documents
					 WHERE meeting_id IN (${placeholders})`,
				)
				.all(...slice) as Array<{
				meeting_id: string
				workspace_json: string
				notes_json: string
				roso_progress_json?: string
			}>
			for (const row of rows) {
				const id = row.meeting_id
				const rawWorkspace = JSON.parse(row.workspace_json) as WorkspaceDocument
				const workspace: WorkspaceDocument = {
					...rawWorkspace,
					entities: Array.isArray(rawWorkspace.entities) ? rawWorkspace.entities : [],
				}
				const notes = JSON.parse(row.notes_json) as PostMeetingNotes
				const rosoProgress = parseRosoProgress(row.roso_progress_json)
				map.set(id, { notes, workspace, ...(rosoProgress ? { rosoProgress } : {}) })
			}
		}
		return map
	}

	searchTranscriptTurns(options: {
		query: string
		meetingIds: readonly string[]
		limit?: number
	}): Array<{ meetingId: string; turn: TranscriptTurn }> {
		const q = options.query.trim()
		if (!q || options.meetingIds.length === 0) return []
		const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
		const trigramQuery = buildTrigramQuery(q)

		let candidateIds: string[] = [...options.meetingIds]
		if (trigramQuery !== null) {
			const ftsSet = new Set(this.queryMeetingsFtsIds(trigramQuery))
			candidateIds = candidateIds.filter((id) => ftsSet.has(id))
			if (candidateIds.length === 0) return []
		}

		const like = escapeLike(q)
		const orderIndex = new Map(candidateIds.map((id, idx) => [id, idx]))
		const matched: Array<{ meetingId: string; seq: number; turn: TranscriptTurn }> = []
		const chunkSize = 400
		for (let i = 0; i < candidateIds.length; i += chunkSize) {
			const slice = candidateIds.slice(i, i + chunkSize)
			const placeholders = slice.map(() => '?').join(', ')
			const rows = this.db
				.prepare(
					`SELECT meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
						text, translation, is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id IN (${placeholders})
					   AND (text LIKE ? ESCAPE '\\' OR translation LIKE ? ESCAPE '\\')
					 ORDER BY seq ASC`,
				)
				.all(...slice, like, like) as Array<Record<string, unknown>>
			for (const row of rows) {
				matched.push({
					meetingId: String(row.meeting_id),
					seq: Number(row.seq),
					turn: mapTurnRow(row),
				})
			}
		}

		matched.sort((a, b) => {
			const ordA = orderIndex.get(a.meetingId) ?? Number.MAX_SAFE_INTEGER
			const ordB = orderIndex.get(b.meetingId) ?? Number.MAX_SAFE_INTEGER
			if (ordA !== ordB) return ordA - ordB
			return a.seq - b.seq
		})
		return matched.slice(0, limit).map(({ meetingId, turn }) => ({ meetingId, turn }))
	}

	private mapMeetingDocRow(row: Record<string, unknown>): MeetingDocRecord {
		const content = String(row.content ?? '')
		const sourceRev =
			typeof row.source_transcript_revision === 'number'
				? Number(row.source_transcript_revision)
				: undefined
		return {
			meetingId: String(row.meeting_id),
			slug: String(row.slug),
			kind: String(row.kind) as MeetingDocKind,
			title: String(row.title ?? ''),
			content,
			source: String(row.source ?? ''),
			revision: Number(row.revision ?? 1),
			sortOrder: Number(row.sort_order ?? 0),
			byteLength: Buffer.byteLength(content, 'utf8'),
			...(sourceRev !== undefined ? { sourceTranscriptRevision: sourceRev } : {}),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
		}
	}

	listMeetingDocs(meetingId: string, options?: { kind?: MeetingDocKind }): MeetingDocRecord[] {
		const rows = options?.kind
			? (this.db
					.prepare(
						`SELECT meeting_id, slug, kind, title, content, source, revision, sort_order,
							source_transcript_revision, created_at, updated_at
						 FROM meeting_docs
						 WHERE meeting_id = ? AND kind = ?
						 ORDER BY sort_order ASC, created_at ASC, slug ASC`,
					)
					.all(meetingId, options.kind) as Array<Record<string, unknown>>)
			: (this.db
					.prepare(
						`SELECT meeting_id, slug, kind, title, content, source, revision, sort_order,
							source_transcript_revision, created_at, updated_at
						 FROM meeting_docs
						 WHERE meeting_id = ?
						 ORDER BY kind ASC, sort_order ASC, created_at ASC, slug ASC`,
					)
					.all(meetingId) as Array<Record<string, unknown>>)
		return rows.map((r) => this.mapMeetingDocRow(r))
	}

	listMeetingDocSummaries(
		meetingId: string,
		options?: { kind?: MeetingDocKind },
	): MeetingDocSummary[] {
		return this.listMeetingDocs(meetingId, options).map(({ content: _c, ...meta }) => meta)
	}

	getMeetingDoc(meetingId: string, slug: string): MeetingDocRecord | null {
		const cleanSlug = validateDocSlug(slug)
		const row = this.db
			.prepare(
				`SELECT meeting_id, slug, kind, title, content, source, revision, sort_order,
					source_transcript_revision, created_at, updated_at
				 FROM meeting_docs
				 WHERE meeting_id = ? AND slug = ?`,
			)
			.get(meetingId, cleanSlug) as Record<string, unknown> | undefined
		return row ? this.mapMeetingDocRow(row) : null
	}

	listMeetingDocTombstones(meetingId: string): MeetingDocTombstone[] {
		const rows = this.db
			.prepare(
				`SELECT slug, last_revision, deleted_at
				 FROM meeting_doc_tombstones
				 WHERE meeting_id = ?
				 ORDER BY slug ASC`,
			)
			.all(meetingId) as Array<{ slug: string; last_revision: number; deleted_at: string }>
		return rows.map((r) => ({
			slug: r.slug,
			lastRevision: Number(r.last_revision),
			deletedAt: r.deleted_at,
		}))
	}

	private buildContextSectionsFromDocs(meetingId: string): {
		sections: ExternalContextSection[]
		hasRawLegacy: boolean
		rawLegacyTail: string
	} {
		const contextDocs = this.listMeetingDocs(meetingId, { kind: 'context' })
		const rawLegacy = contextDocs.find((d) => d.source === 'legacy-context-corrupted')
		if (rawLegacy) {
			return {
				sections: [],
				hasRawLegacy: true,
				rawLegacyTail: rawLegacy.content,
			}
		}
		const sections: ExternalContextSection[] = contextDocs.map((d) => ({
			id: d.slug,
			title: d.title,
			updatedAt: d.updatedAt,
			content: d.content,
		}))
		return { sections, hasRawLegacy: false, rawLegacyTail: '' }
	}

	private writeMeetingDocFile(dirName: string, doc: MeetingDocRecord): void {
		const targetPath = join(this.meetingDir(dirName), 'docs', `${doc.slug}.md`)
		atomicWriteFileSync(targetPath, serializeMeetingDocToMarkdown(doc))
	}

	putMeetingDoc(meetingId: string, input: PutMeetingDocInput): PutMeetingDocResult {
		const meetingRow = this.db
			.prepare('SELECT id, dir_name FROM meetings WHERE id = ?')
			.get(meetingId) as { id: string; dir_name: string } | undefined
		if (!meetingRow) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		const currentDocs = this.listMeetingDocs(meetingId)
		const existing = currentDocs.find((d) => d.slug === input.slug.trim()) ?? null
		const existingOtherBytes = currentDocs
			.filter((d) => d.slug !== (existing?.slug ?? ''))
			.reduce((sum, d) => sum + d.byteLength, 0)

		const validated = validateDocWriteInput({
			slug: input.slug,
			kind: input.kind,
			title: input.title,
			content: input.content,
			source: input.source,
			sourceTranscriptRevision: input.sourceTranscriptRevision,
			existingOtherBytes,
		})

		const nowIso = new Date().toISOString()
		let created = false
		let changed = false
		let savedDoc: MeetingDocRecord | null = null
		const wasContext = existing?.kind === 'context'

		this.transaction(() => {
			const row = this.db
				.prepare(
					`SELECT meeting_id, slug, kind, title, content, source, revision, sort_order,
						source_transcript_revision, created_at, updated_at
					 FROM meeting_docs WHERE meeting_id = ? AND slug = ?`,
				)
				.get(meetingId, validated.slug) as Record<string, unknown> | undefined
			const cur = row ? this.mapMeetingDocRow(row) : null
			const currentRev = cur?.revision ?? 0

			if (input.ifMatchRevision !== undefined) {
				if (input.ifMatchRevision !== currentRev) {
					throw new OpenPlatformConflictError(
						'CAS_MISMATCH',
						`Document '${validated.slug}' revision mismatch: expected ${input.ifMatchRevision}, current is ${currentRev}`,
						currentRev,
					)
				}
			}

			const nextSortOrder =
				typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)
					? Math.round(input.sortOrder)
					: (cur?.sortOrder ?? currentDocs.length + 1)

			if (
				cur &&
				cur.kind === validated.kind &&
				cur.title === validated.title &&
				cur.content === validated.content &&
				cur.source === validated.source &&
				cur.sortOrder === nextSortOrder &&
				cur.sourceTranscriptRevision === validated.sourceTranscriptRevision
			) {
				savedDoc = cur
				return
			}

			const tombstone = this.db
				.prepare(
					'SELECT last_revision FROM meeting_doc_tombstones WHERE meeting_id = ? AND slug = ?',
				)
				.get(meetingId, validated.slug) as { last_revision: number } | undefined

			const nextRevision = cur
				? cur.revision + 1
				: Math.max(Number(tombstone?.last_revision ?? 0), 0) + 1
			const createdAt = cur?.createdAt ?? nowIso
			created = !cur
			changed = true

			this.db
				.prepare(
					`INSERT INTO meeting_docs (
						meeting_id, slug, kind, title, content, source, revision, sort_order,
						source_transcript_revision, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(meeting_id, slug) DO UPDATE SET
						kind = excluded.kind,
						title = excluded.title,
						content = excluded.content,
						source = excluded.source,
						revision = excluded.revision,
						sort_order = excluded.sort_order,
						source_transcript_revision = excluded.source_transcript_revision,
						updated_at = excluded.updated_at`,
				)
				.run(
					meetingId,
					validated.slug,
					validated.kind,
					validated.title,
					validated.content,
					validated.source,
					nextRevision,
					nextSortOrder,
					validated.sourceTranscriptRevision ?? null,
					createdAt,
					nowIso,
				)

			if (tombstone) {
				this.db
					.prepare('DELETE FROM meeting_doc_tombstones WHERE meeting_id = ? AND slug = ?')
					.run(meetingId, validated.slug)
			}

			this.db
				.prepare(
					'UPDATE meetings SET doc_generation = doc_generation + 1, updated_at = ? WHERE id = ?',
				)
				.run(nowIso, meetingId)

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')

			savedDoc = {
				meetingId,
				slug: validated.slug,
				kind: validated.kind,
				title: validated.title,
				content: validated.content,
				source: validated.source,
				revision: nextRevision,
				sortOrder: nextSortOrder,
				byteLength: validated.byteLength,
				...(validated.sourceTranscriptRevision !== undefined
					? { sourceTranscriptRevision: validated.sourceTranscriptRevision }
					: {}),
				createdAt,
				updatedAt: nowIso,
			}
		})

		const finalDoc = savedDoc as unknown as MeetingDocRecord
		if (changed) {
			this.writeMeetingDocFile(meetingRow.dir_name, finalDoc)
			if (finalDoc.kind === 'context' || wasContext) {
				const summary = this.getMeetingSummary(meetingId)
				if (summary) {
					this.writeMeetingMetaAndContext(summary, this.loadAnnotationsForMeeting(meetingId))
				}
			}
		}

		return { created, changed, doc: finalDoc }
	}

	deleteMeetingDoc(
		meetingId: string,
		slug: string,
		options?: { ifMatchRevision?: number },
	): DeleteMeetingDocResult {
		const cleanSlug = validateDocSlug(slug)
		const meetingRow = this.db
			.prepare('SELECT id, dir_name FROM meetings WHERE id = ?')
			.get(meetingId) as { id: string; dir_name: string } | undefined
		if (!meetingRow) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		const nowIso = new Date().toISOString()
		let lastRevision = 0
		let wasContext = false

		this.transaction(() => {
			const existing = this.db
				.prepare('SELECT kind, revision FROM meeting_docs WHERE meeting_id = ? AND slug = ?')
				.get(meetingId, cleanSlug) as { kind: string; revision: number } | undefined
			if (!existing) {
				throw new OpenPlatformNotFoundError(
					'DOC_NOT_FOUND',
					`Document '${cleanSlug}' not found in meeting '${meetingId}'`,
				)
			}
			const currentRev = Number(existing.revision)
			if (options?.ifMatchRevision !== undefined && options.ifMatchRevision !== currentRev) {
				throw new OpenPlatformConflictError(
					'CAS_MISMATCH',
					`Document '${cleanSlug}' revision mismatch: expected ${options.ifMatchRevision}, current is ${currentRev}`,
					currentRev,
				)
			}
			lastRevision = currentRev
			wasContext = existing.kind === 'context'

			this.db
				.prepare('DELETE FROM meeting_docs WHERE meeting_id = ? AND slug = ?')
				.run(meetingId, cleanSlug)
			this.db
				.prepare(
					`INSERT INTO meeting_doc_tombstones (meeting_id, slug, last_revision, deleted_at)
					 VALUES (?, ?, ?, ?)
					 ON CONFLICT(meeting_id, slug) DO UPDATE SET
						last_revision = MAX(meeting_doc_tombstones.last_revision, excluded.last_revision),
						deleted_at = excluded.deleted_at`,
				)
				.run(meetingId, cleanSlug, lastRevision, nowIso)
			this.db
				.prepare(
					'UPDATE meetings SET doc_generation = doc_generation + 1, updated_at = ? WHERE id = ?',
				)
				.run(nowIso, meetingId)

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		rmSync(join(this.meetingDir(meetingRow.dir_name), 'docs', `${cleanSlug}.md`), { force: true })
		if (wasContext) {
			const summary = this.getMeetingSummary(meetingId)
			if (summary) {
				this.writeMeetingMetaAndContext(summary, this.loadAnnotationsForMeeting(meetingId))
			}
		}

		return { deleted: true, slug: cleanSlug, lastRevision }
	}

	private refreshFtsForMeeting(id: string): void {
		rebuildMeetingFtsRow(this.db, id)
	}

	private deleteFtsForMeeting(id: string): void {
		deleteMeetingFtsRow(this.db, id)
	}

	private writeRosoNotesStaleFlag(meetingId: string, notesStale: boolean, updatedAt: string): void {
		const row = this.db
			.prepare('SELECT roso_progress_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { roso_progress_json?: string } | undefined
		if (!row) return
		const parsed = parseRosoProgress(row.roso_progress_json) ?? {
			lastProcessedTurnSeq: 0,
			incrementalRunsSinceConsolidation: 0,
			turnsSinceConsolidation: 0,
			charsSinceConsolidation: 0,
			annotationsSinceConsolidation: 0,
		}
		const next: RosoProgressState = notesStale
			? { ...parsed, notesStale: true }
			: (() => {
					const { notesStale: _drop, ...rest } = parsed
					return rest
				})()
		this.db
			.prepare(
				'UPDATE meeting_documents SET roso_progress_json = ?, updated_at = ? WHERE meeting_id = ?',
			)
			.run(JSON.stringify(next), updatedAt, meetingId)
	}

	updateMeetingStatus(
		id: string,
		patch: {
			status?: MeetingStatus
			mode?: RecordingMode
			durationSec?: number
			translation?: TranslationSettings
			languages?: string
		},
		options?: { setNotesStale?: boolean },
	): MeetingSummary | null {
		const row = this.db
			.prepare(
				'SELECT status, mode, duration_sec, translation_json, languages FROM meetings WHERE id = ?',
			)
			.get(id) as Record<string, unknown> | undefined
		if (!row) return null
		const status = patch.status ?? (String(row.status) as MeetingStatus)
		const mode = patch.mode ?? (String(row.mode) as RecordingMode)
		const durationSec = patch.durationSec ?? Number(row.duration_sec)
		const translation =
			patch.translation ?? (JSON.parse(String(row.translation_json)) as TranslationSettings)
		const languages = patch.languages ?? String(row.languages)
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET status = ?, mode = ?, duration_sec = ?, translation_json = ?, languages = ?,
					     meta_revision = meta_revision + 1, updated_at = ?
					 WHERE id = ?`,
				)
				.run(status, mode, durationSec, JSON.stringify(translation), languages, updatedAt, id)
			if (options?.setNotesStale !== undefined) {
				this.writeRosoNotesStaleFlag(id, options.setNotesStale, updatedAt)
			}
			this.markSyncDirty('meeting', id, 'upsert', status === 'completed')
		})

		if (status !== 'live') {
			this.flushDerivedMeetingState(id)
		}

		const summary = this.getMeetingSummary(id)
		if (summary) {
			writeFileSync(
				join(this.meetingDir(summary.dirName), 'meta.json'),
				`${JSON.stringify(summary, null, 2)}\n`,
				'utf8',
			)
			return summary
		}
		return null
	}

	getMeetingSummary(id: string): MeetingSummary | null {
		const row = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 WHERE m.id = ?`,
			)
			.get(id) as Record<string, unknown> | undefined
		if (!row) return null
		const tagMap = this.loadTagIdsByMeetings([id])
		const docSlugsMap = this.loadDocSlugsByMeetings([id])
		return this.mapSummaryRow(row, tagMap.get(id) ?? [], docSlugsMap.get(id) ?? [])
	}

	private renderSafeContextMarkdown(
		options: Parameters<typeof serializeContextToMarkdown>[0],
		expectedSections?: readonly ExternalContextSection[],
		preserveCorruptedTail = false,
	): string {
		const rendered = serializeContextToMarkdown(options)
		if (preserveCorruptedTail) {
			const upperOnly = serializeContextToMarkdown({ ...options, externalTail: undefined })
			if (
				hasUnclosedCodeFence(upperOnly) ||
				parseExternalContextSections(upperOnly).status !== 'empty'
			) {
				throw new OpenPlatformValidationError(
					'INVALID_CONTEXT',
					'Meeting metadata/agenda cannot contain unclosed fences or reserved markers',
				)
			}
			return rendered
		}
		if (hasUnclosedCodeFence(rendered)) {
			throw new OpenPlatformValidationError(
				'UNCLOSED_CODE_FENCE',
				'Context markdown cannot contain an unclosed Markdown code fence',
			)
		}
		const reparsed = parseExternalContextSections(rendered)
		if (expectedSections && expectedSections.length > 0) {
			if (reparsed.status !== 'ok' || !canonicalJsonEqual(reparsed.sections, expectedSections)) {
				throw new OpenPlatformValidationError(
					'INVALID_CONTEXT',
					'Meeting metadata/agenda would break external context sections in context.md',
				)
			}
		} else if (reparsed.status !== 'empty') {
			throw new OpenPlatformValidationError(
				'INVALID_CONTEXT',
				'Meeting metadata/agenda cannot contain reserved external context section markers',
			)
		}
		return rendered
	}

	private writeMeetingMetaAndContext(
		summary: MeetingSummary,
		annotations: UserAnnotation[],
		externalTailOverride?: string,
	): MeetingSummary {
		const dir = this.meetingDir(summary.dirName)
		const tagNameMap = new Map(this.listTags().map((t) => [t.id, t.name]))
		let externalTail = ''
		let externalTailVerbatim = false
		let expectedSections: ExternalContextSection[] | undefined
		if (externalTailOverride !== undefined) {
			externalTail = externalTailOverride
			expectedSections = parseExternalContextSections(externalTailOverride).sections
		} else {
			const ctxFromDocs = this.buildContextSectionsFromDocs(summary.id)
			if (ctxFromDocs.hasRawLegacy) {
				externalTail = ctxFromDocs.rawLegacyTail
				externalTailVerbatim = true
			} else if (ctxFromDocs.sections.length > 0) {
				const hasUnsafeSection = ctxFromDocs.sections.some(
					(sec) =>
						hasUnclosedCodeFence(sec.content) ||
						parseExternalContextSections(sec.content).status !== 'empty',
				)
				if (hasUnsafeSection) {
					externalTail = ctxFromDocs.sections
						.map((sec) => `## ${sec.title ?? sec.id}\n\n${sec.content.trim()}`)
						.join('\n\n')
					externalTailVerbatim = true
				} else {
					externalTail = serializeExternalContextTail(ctxFromDocs.sections)
					expectedSections = ctxFromDocs.sections
				}
			}
		}
		const renderedContext = this.renderSafeContextMarkdown(
			{
				title: summary.title,
				scene: summary.scene,
				agenda: summary.agenda,
				description: summary.description,
				parentTitle: summary.parentTitle,
				seriesName: summary.seriesName,
				tagNames: summary.tagIds
					.map((tid) => tagNameMap.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations,
				...(externalTail
					? {
							externalTail,
							...(externalTailVerbatim ? { externalTailVerbatim: true } : {}),
						}
					: {}),
			},
			expectedSections,
			externalTailVerbatim,
		)
		atomicWriteFileSync(join(dir, 'meta.json'), `${JSON.stringify(summary, null, 2)}\n`)
		atomicWriteFileSync(join(dir, 'context.md'), renderedContext)
		return summary
	}

	updateMeetingTitle(id: string, title: string): MeetingSummary | null {
		const clean = title.trim().slice(0, 120)
		if (!clean) return null
		return this.updateMeetingMeta(id, { title: clean })
	}

	updateMeetingMeta(
		id: string,
		patch: {
			title?: string
			description?: string
			seriesId?: string | null
			tagIds?: string[]
		},
	): MeetingSummary | null {
		const existing = this.getMeetingSummary(id)
		if (!existing) return null

		const nextTitle =
			typeof patch.title === 'string' && patch.title.trim()
				? patch.title.trim().slice(0, 120)
				: existing.title
		const nextDescription =
			typeof patch.description === 'string'
				? normalizeMeetingDescription(patch.description)
				: existing.description
		const nextSeriesId =
			patch.seriesId === undefined
				? (existing.seriesId ?? null)
				: patch.seriesId === null || patch.seriesId === ''
					? null
					: ((
							this.db.prepare('SELECT id FROM meeting_series WHERE id = ?').get(patch.seriesId) as
								{ id: string } | undefined
						)?.id ?? null)
		const nextTagIds = patch.tagIds === undefined ? null : this.normalizeTagIds(patch.tagIds)
		const nextSnippet = nextDescription ? nextDescription.slice(0, 90) : existing.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					'UPDATE meetings SET title = ?, description = ?, series_id = ?, snippet = ?, meta_revision = meta_revision + 1, updated_at = ? WHERE id = ?',
				)
				.run(nextTitle, nextDescription, nextSeriesId, nextSnippet, updatedAt, id)

			if (nextTagIds !== null) {
				this.replaceMeetingTags(id, nextTagIds)
			}
			this.refreshFtsForMeeting(id)
			this.markSyncDirty('meeting', id, 'upsert')
		})

		const updatedSummary = this.getMeetingSummary(id)
		if (!updatedSummary) return null

		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations WHERE meeting_id = ? ORDER BY seq DESC`,
			)
			.all(id) as Array<Record<string, unknown>>
		const annotations = annRows.map(mapAnnotationRow)

		this.writeMeetingMetaAndContext(updatedSummary, annotations)
		if (nextTitle !== existing.title) {
			const detail = this.getMeeting(id)
			if (detail) {
				const dir = this.meetingDir(detail.dirName)
				writeFileSync(
					join(dir, 'transcript.md'),
					serializeTranscriptToMarkdown(detail.title, detail.turns),
					'utf8',
				)
				writeFileSync(
					join(dir, 'notes.md'),
					serializeNotesToMarkdown(detail.title, detail.notes),
					'utf8',
				)
			}
		}
		return updatedSummary
	}

	saveRosoProgress(meetingId: string, progress: RosoProgressState): void {
		const row = this.db
			.prepare('SELECT roso_progress_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { roso_progress_json?: string } | undefined
		const existing = row ? parseRosoProgress(row.roso_progress_json) : undefined
		const next: RosoProgressState =
			progress.notesStale === undefined && existing?.notesStale
				? { ...progress, notesStale: true }
				: progress
		this.db
			.prepare(
				'UPDATE meeting_documents SET roso_progress_json = ?, updated_at = ? WHERE meeting_id = ?',
			)
			.run(JSON.stringify(next), new Date().toISOString(), meetingId)
	}

	getRosoProgress(meetingId: string): RosoProgressState | undefined {
		const row = this.db
			.prepare('SELECT roso_progress_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { roso_progress_json?: string } | undefined
		return row ? parseRosoProgress(row.roso_progress_json) : undefined
	}

	findMeetingByExternalKey(externalKey: string): MeetingSummary | null {
		const cleanKey = normalizeExternalKey(externalKey)
		const row = this.db
			.prepare(
				`SELECT
					${MEETING_SUMMARY_SELECT_COLS}
				 FROM meetings m
				 LEFT JOIN meetings p ON p.id = m.parent_meeting_id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 LEFT JOIN sync_entities se ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 WHERE m.external_key = ?`,
			)
			.get(cleanKey) as Record<string, unknown> | undefined
		if (!row) return null
		const id = String(row.id)
		const tagMap = this.loadTagIdsByMeetings([id])
		const docSlugsMap = this.loadDocSlugsByMeetings([id])
		return this.mapSummaryRow(row, tagMap.get(id) ?? [], docSlugsMap.get(id) ?? [])
	}

	resolveMeetingIdOrExternalKey(idOrKey: string): MeetingSummary | null {
		const trimmed = idOrKey.trim()
		if (!trimmed) return null
		return this.getMeetingSummary(trimmed) ?? this.findMeetingByExternalKey(trimmed)
	}

	private loadAnnotationsForMeeting(meetingId: string): UserAnnotation[] {
		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations WHERE meeting_id = ? ORDER BY seq DESC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		return annRows.map(mapAnnotationRow)
	}

	private syncContextDocsFromLegacySections(
		meetingId: string,
		sections: readonly ExternalContextSection[],
		nowIso: string,
	): void {
		const existingContextDocs = this.listMeetingDocs(meetingId, { kind: 'context' })
		const existingBySlug = new Map(existingContextDocs.map((d) => [d.slug, d]))
		const seenSlugs = new Set<string>()
		const upsertStmt = this.db.prepare(
			`INSERT INTO meeting_docs (
				meeting_id, slug, kind, title, content, source, revision, sort_order,
				source_transcript_revision, created_at, updated_at
			) VALUES (?, ?, 'context', ?, ?, ?, ?, ?, NULL, ?, ?)
			ON CONFLICT(meeting_id, slug) DO UPDATE SET
				kind = 'context',
				title = excluded.title,
				content = excluded.content,
				source = excluded.source,
				revision = excluded.revision,
				sort_order = excluded.sort_order,
				updated_at = excluded.updated_at`,
		)

		for (let idx = 0; idx < sections.length; idx++) {
			const sec = sections[idx]
			if (!sec) continue
			const slug = validateDocSlug(sec.id.trim().toLowerCase())
			seenSlugs.add(slug)
			const prev = existingBySlug.get(slug)
			const tombstone = this.db
				.prepare(
					'SELECT last_revision FROM meeting_doc_tombstones WHERE meeting_id = ? AND slug = ?',
				)
				.get(meetingId, slug) as { last_revision: number } | undefined
			const title = (sec.title ?? '').trim() || slug
			const content = sec.content.replace(/\r\n/g, '\n')
			const sortOrder = idx + 1
			const changed =
				!prev || prev.title !== title || prev.content !== content || prev.sortOrder !== sortOrder
			const nextRev = prev
				? changed
					? prev.revision + 1
					: prev.revision
				: Math.max(Number(tombstone?.last_revision ?? 0), 0) + 1
			const updatedAt = changed ? (sec.updatedAt ?? nowIso) : prev.updatedAt
			upsertStmt.run(
				meetingId,
				slug,
				title,
				content,
				prev?.source || 'external-context',
				nextRev,
				sortOrder,
				prev?.createdAt ?? updatedAt,
				updatedAt,
			)
			if (tombstone) {
				this.db
					.prepare('DELETE FROM meeting_doc_tombstones WHERE meeting_id = ? AND slug = ?')
					.run(meetingId, slug)
			}
		}

		for (const prev of existingContextDocs) {
			if (!seenSlugs.has(prev.slug)) {
				this.db
					.prepare('DELETE FROM meeting_docs WHERE meeting_id = ? AND slug = ?')
					.run(meetingId, prev.slug)
				this.db
					.prepare(
						`INSERT INTO meeting_doc_tombstones (meeting_id, slug, last_revision, deleted_at)
						 VALUES (?, ?, ?, ?)
						 ON CONFLICT(meeting_id, slug) DO UPDATE SET
							last_revision = MAX(meeting_doc_tombstones.last_revision, excluded.last_revision),
							deleted_at = excluded.deleted_at`,
					)
					.run(meetingId, prev.slug, prev.revision, nowIso)
			}
		}
		this.db
			.prepare('UPDATE meetings SET doc_generation = doc_generation + 1 WHERE id = ?')
			.run(meetingId)
	}

	private validateNonCaptureStatus(
		requested: MeetingStatus | undefined,
		current: MeetingStatus,
		isRecordingActive: boolean,
	): MeetingStatus {
		if (requested === undefined) return current
		if (requested !== 'pre' && requested !== 'completed') {
			throw new OpenPlatformValidationError(
				'INVALID_STATUS',
				`Status '${requested}' can only be set by capture lifecycle commands`,
			)
		}
		if (isRecordingActive || current === 'live' || current === 'paused') {
			throw new OpenPlatformConflictError(
				'RECORDING_ACTIVE',
				'Cannot mutate status while recording capture is active',
			)
		}
		return requested
	}

	upsertMeetingByExternalKey(
		input: UpsertMeetingInput,
		options?: { isRecordingActive?: boolean | ((summary: MeetingSummary) => boolean) },
	): UpsertMeetingResult {
		const externalKey = normalizeExternalKey(input.externalKey)
		const existing = this.findMeetingByExternalKey(externalKey)

		if (!existing) {
			if (input.status !== undefined && input.status !== 'pre' && input.status !== 'completed') {
				throw new OpenPlatformValidationError(
					'INVALID_STATUS',
					`Status '${String(input.status)}' is not valid on upsert`,
				)
			}
			validateScheduledRange(input.scheduledStartAt, input.scheduledEndAt)
			if (input.attendees !== undefined) {
				normalizeAttendees(input.attendees)
			}
			if (input.metadata !== undefined) {
				shallowMergeMetadata(undefined, input.metadata, MAX_METADATA_BYTES)
			}
			let seriesId = input.seriesId ?? undefined
			if (!seriesId && input.seriesName?.trim()) {
				seriesId = this.createSeries(input.seriesName).id
			}
			const resolvedTagIds =
				input.tagIds !== undefined || input.tagNames !== undefined
					? this.normalizeTagIds([
							...(input.tagIds ?? []),
							...this.resolveOrCreateTagIds(input.tagNames),
						])
					: undefined
			const created = this.createMeeting({
				title: input.title,
				scene: input.scene,
				status: input.status,
				mode: input.mode,
				seriesId,
				tagIds: resolvedTagIds,
				agenda: input.agenda,
				description: input.description,
				scheduledStartAt: input.scheduledStartAt,
				scheduledEndAt: input.scheduledEndAt,
				attendance: input.attendance,
				externalKey,
				attendees: input.attendees,
				metadata: input.metadata,
			})
			const summary = this.getMeetingSummary(created.id) as MeetingSummary
			return { created: true, changed: true, skippedFields: [], meeting: summary }
		}

		const currentMetaRev = existing.metaRevision ?? 1
		if (input.ifMatchRevision !== undefined && input.ifMatchRevision !== currentMetaRev) {
			throw new OpenPlatformConflictError(
				'CAS_MISMATCH',
				`Meeting metadata revision mismatch: expected ${input.ifMatchRevision}, current is ${currentMetaRev}`,
				currentMetaRev,
			)
		}

		const recordingActive =
			typeof options?.isRecordingActive === 'function'
				? options.isRecordingActive(existing)
				: (options?.isRecordingActive ??
					(existing.status === 'live' || existing.status === 'paused'))
		const skippedFields: string[] = []
		const nextStatus = this.validateNonCaptureStatus(input.status, existing.status, recordingActive)

		const nextTitle =
			typeof input.title === 'string' && input.title.trim()
				? input.title.trim().slice(0, 120)
				: existing.title
		const nextScene = input.scene ?? existing.scene
		let nextMode = existing.mode
		if (input.mode !== undefined) {
			if (recordingActive) {
				skippedFields.push('mode')
			} else {
				nextMode = input.mode
			}
		}
		const nextAgenda = input.agenda !== undefined ? input.agenda.trim() : existing.agenda
		const nextDescription =
			input.description !== undefined
				? normalizeMeetingDescription(input.description)
				: existing.description

		const range = validateScheduledRange(
			input.scheduledStartAt !== undefined ? input.scheduledStartAt : existing.scheduledStartAt,
			input.scheduledEndAt !== undefined ? input.scheduledEndAt : existing.scheduledEndAt,
		)
		const hasTagPatch = input.tagIds !== undefined || input.tagNames !== undefined
		const nextTagIds = hasTagPatch
			? this.normalizeTagIds([
					...(input.tagIds ?? []),
					...this.resolveOrCreateTagIds(input.tagNames),
				])
			: existing.tagIds
		const nextAttendees =
			input.attendees !== undefined
				? this.resolveAndSyncMeetingAttendees(input.attendees)
				: (existing.attendees ?? [])
		const nextAttendance: MeetingAttendance =
			input.attendance !== undefined
				? normalizeAttendance(input.attendance)
				: (existing.attendance ?? 'attending')
		const metaMerge = shallowMergeMetadata(existing.metadata, input.metadata, MAX_METADATA_BYTES)

		let nextSeriesId: string | null = existing.seriesId ?? null
		let nextSeriesName: string | undefined = existing.seriesName
		let pendingSeriesCreateName: string | undefined
		if (input.seriesId === null || input.seriesId === '') {
			nextSeriesId = null
			nextSeriesName = undefined
		} else if (input.seriesId !== undefined) {
			const serRow = this.db
				.prepare('SELECT id, name FROM meeting_series WHERE id = ?')
				.get(input.seriesId) as { id: string; name: string } | undefined
			nextSeriesId = serRow?.id ?? null
			nextSeriesName = serRow?.name
		} else if (input.seriesName?.trim()) {
			const existingSer = this.db
				.prepare('SELECT id, name FROM meeting_series WHERE LOWER(name) = LOWER(?)')
				.get(input.seriesName.trim().slice(0, 80)) as { id: string; name: string } | undefined
			if (existingSer) {
				nextSeriesId = existingSer.id
				nextSeriesName = existingSer.name
			} else {
				pendingSeriesCreateName = input.seriesName
				nextSeriesName = input.seriesName.trim().slice(0, 80)
			}
		}

		const tagNameMapPre = new Map(this.listTags().map((t) => [t.id, t.name]))
		const ctxFromDocs = this.buildContextSectionsFromDocs(existing.id)
		const preTail = ctxFromDocs.hasRawLegacy
			? ctxFromDocs.rawLegacyTail
			: ctxFromDocs.sections.length > 0
				? serializeExternalContextTail(ctxFromDocs.sections)
				: ''
		this.renderSafeContextMarkdown(
			{
				title: nextTitle,
				scene: nextScene,
				agenda: nextAgenda,
				description: nextDescription,
				parentTitle: existing.parentTitle,
				seriesName: nextSeriesName,
				tagNames: nextTagIds
					.map((tid) => tagNameMapPre.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations: this.loadAnnotationsForMeeting(existing.id),
				...(preTail
					? {
							externalTail: preTail,
							...(ctxFromDocs.hasRawLegacy ? { externalTailVerbatim: true } : {}),
						}
					: {}),
			},
			ctxFromDocs.hasRawLegacy ? undefined : ctxFromDocs.sections,
			ctxFromDocs.hasRawLegacy,
		)
		if (pendingSeriesCreateName) {
			nextSeriesId = this.createSeries(pendingSeriesCreateName).id
		}

		const tagsChanged = hasTagPatch && !canonicalJsonEqual(existing.tagIds, nextTagIds)
		const attendeesChanged =
			input.attendees !== undefined && !canonicalJsonEqual(existing.attendees ?? [], nextAttendees)
		const fieldsChanged =
			nextTitle !== existing.title ||
			nextScene !== existing.scene ||
			nextStatus !== existing.status ||
			nextMode !== existing.mode ||
			nextAgenda !== existing.agenda ||
			nextDescription !== existing.description ||
			(range.scheduledStartAt ?? undefined) !== existing.scheduledStartAt ||
			(range.scheduledEndAt ?? undefined) !== existing.scheduledEndAt ||
			nextAttendance !== (existing.attendance ?? 'attending') ||
			nextSeriesId !== (existing.seriesId ?? null) ||
			tagsChanged ||
			attendeesChanged ||
			metaMerge.changed

		if (!fieldsChanged) {
			return { created: false, changed: false, skippedFields, meeting: existing }
		}

		const nextSnippet = nextDescription
			? nextDescription.slice(0, 90)
			: nextAgenda
				? nextAgenda.split('\n')[0]?.slice(0, 90) || existing.snippet
				: existing.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET title = ?, scene = ?, status = ?, mode = ?, series_id = ?, agenda = ?, description = ?,
					     snippet = ?, scheduled_start_at = ?, scheduled_end_at = ?, attendance = ?,
					     attendees_json = ?, metadata_json = ?, meta_revision = meta_revision + 1, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					nextScene,
					nextStatus,
					nextMode,
					nextSeriesId,
					nextAgenda,
					nextDescription,
					nextSnippet,
					range.scheduledStartAt ?? null,
					range.scheduledEndAt ?? null,
					nextAttendance,
					JSON.stringify(nextAttendees),
					JSON.stringify(metaMerge.merged),
					updatedAt,
					existing.id,
				)
			if (hasTagPatch) {
				this.replaceMeetingTags(existing.id, nextTagIds)
			}
			this.refreshFtsForMeeting(existing.id)
			this.markSyncDirty('meeting', existing.id, 'upsert')
		})

		const updated = this.getMeetingSummary(existing.id) as MeetingSummary
		const annotations = this.loadAnnotationsForMeeting(existing.id)
		this.writeMeetingMetaAndContext(updated, annotations)
		if (nextTitle !== existing.title) {
			const detail = this.getMeeting(existing.id)
			if (detail) {
				const dir = this.meetingDir(detail.dirName)
				atomicWriteFileSync(
					join(dir, 'transcript.md'),
					serializeTranscriptToMarkdown(detail.title, detail.turns),
				)
				atomicWriteFileSync(
					join(dir, 'notes.md'),
					serializeNotesToMarkdown(detail.title, detail.notes),
				)
			}
		}
		return { created: false, changed: true, skippedFields, meeting: updated }
	}

	updateMeetingOpenMeta(
		idOrKey: string,
		patch: OpenMeetingPatchInput,
		options?: { isRecordingActive?: boolean | ((summary: MeetingSummary) => boolean) },
	): OpenMeetingPatchResult {
		const existing = this.resolveMeetingIdOrExternalKey(idOrKey)
		if (!existing) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${idOrKey}`)
		}
		const currentMetaRev = existing.metaRevision ?? 1
		if (patch.ifMatchRevision !== undefined && patch.ifMatchRevision !== currentMetaRev) {
			throw new OpenPlatformConflictError(
				'CAS_MISMATCH',
				`Meeting metadata revision mismatch: expected ${patch.ifMatchRevision}, current is ${currentMetaRev}`,
				currentMetaRev,
			)
		}

		const recordingActive =
			typeof options?.isRecordingActive === 'function'
				? options.isRecordingActive(existing)
				: (options?.isRecordingActive ??
					(existing.status === 'live' || existing.status === 'paused'))
		const skippedFields: string[] = []
		const nextStatus = this.validateNonCaptureStatus(patch.status, existing.status, recordingActive)

		const nextTitle =
			typeof patch.title === 'string' && patch.title.trim()
				? patch.title.trim().slice(0, 120)
				: existing.title
		let nextSeriesId: string | null = existing.seriesId ?? null
		if (patch.seriesId === null || patch.seriesId === '') {
			nextSeriesId = null
		} else if (patch.seriesId !== undefined) {
			nextSeriesId =
				(
					this.db.prepare('SELECT id FROM meeting_series WHERE id = ?').get(patch.seriesId) as
						{ id: string } | undefined
				)?.id ?? null
		} else if (patch.seriesName?.trim()) {
			nextSeriesId = this.createSeries(patch.seriesName).id
		}
		const hasTagPatch = patch.tagIds !== undefined || patch.tagNames !== undefined
		const nextTagIds = hasTagPatch
			? this.normalizeTagIds([
					...(patch.tagIds ?? []),
					...this.resolveOrCreateTagIds(patch.tagNames),
				])
			: existing.tagIds
		const metaMerge = shallowMergeMetadata(existing.metadata, patch.metadata, MAX_METADATA_BYTES)

		const nextScene = patch.scene !== undefined ? patch.scene : existing.scene
		const nextAgenda = patch.agenda !== undefined ? patch.agenda.trim() : existing.agenda
		const nextDescription =
			patch.description !== undefined
				? normalizeMeetingDescription(patch.description)
				: existing.description
		let nextMode = existing.mode
		if (patch.mode !== undefined) {
			if (recordingActive) {
				skippedFields.push('mode')
			} else {
				nextMode = patch.mode
			}
		}

		const candidateStart =
			patch.scheduledStartAt === null
				? undefined
				: patch.scheduledStartAt !== undefined
					? patch.scheduledStartAt
					: existing.scheduledStartAt
		const candidateEnd =
			patch.scheduledEndAt === null
				? undefined
				: patch.scheduledEndAt !== undefined
					? patch.scheduledEndAt
					: existing.scheduledEndAt
		const range = validateScheduledRange(candidateStart, candidateEnd)
		const nextScheduledStart = range.scheduledStartAt
		const nextScheduledEnd = range.scheduledEndAt
		const nextAttendees =
			patch.attendees !== undefined
				? this.resolveAndSyncMeetingAttendees(patch.attendees)
				: (existing.attendees ?? [])
		const attendeesChanged =
			patch.attendees !== undefined && !canonicalJsonEqual(existing.attendees ?? [], nextAttendees)
		const nextAttendance: MeetingAttendance =
			patch.attendance !== undefined
				? normalizeAttendance(patch.attendance)
				: (existing.attendance ?? 'attending')

		let contextUpdate: {
			sections: ExternalContextSection[]
			rawTail: string
			changed: boolean
			count: number
		} | null = null
		if (patch.context !== undefined) {
			const ctxFromDocs = this.buildContextSectionsFromDocs(existing.id)
			const currentTail = ctxFromDocs.hasRawLegacy
				? ctxFromDocs.rawLegacyTail
				: serializeExternalContextTail(ctxFromDocs.sections)
			const applied = applyExternalContextUpdate(currentTail, patch.context)
			contextUpdate = {
				sections: applied.sections,
				rawTail: applied.rawTail,
				changed: applied.changed,
				count: applied.sections.length,
			}
		}

		const tagsChanged = hasTagPatch && !canonicalJsonEqual(existing.tagIds, nextTagIds)
		const dbChanged =
			nextTitle !== existing.title ||
			nextScene !== existing.scene ||
			nextStatus !== existing.status ||
			nextSeriesId !== (existing.seriesId ?? null) ||
			tagsChanged ||
			nextMode !== existing.mode ||
			nextAgenda !== existing.agenda ||
			nextDescription !== existing.description ||
			nextScheduledStart !== existing.scheduledStartAt ||
			nextScheduledEnd !== existing.scheduledEndAt ||
			nextAttendance !== (existing.attendance ?? 'attending') ||
			attendeesChanged ||
			metaMerge.changed
		const anyChanged = dbChanged || Boolean(contextUpdate?.changed)

		if (!anyChanged) {
			const detail = this.getMeeting(existing.id) as MeetingDetail
			return {
				changed: false,
				skippedFields,
				meeting: detail,
				...(contextUpdate ? { contextSectionsCount: contextUpdate.count } : {}),
			}
		}

		const nextSnippet = nextDescription
			? nextDescription.slice(0, 90)
			: nextAgenda
				? nextAgenda.split('\n')[0]?.slice(0, 90) || existing.snippet
				: existing.snippet
		const updatedAt = new Date().toISOString()

		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET title = ?, scene = ?, status = ?, mode = ?, description = ?, agenda = ?, series_id = ?, snippet = ?,
					     scheduled_start_at = ?, scheduled_end_at = ?, attendance = ?, attendees_json = ?,
					     metadata_json = ?, meta_revision = meta_revision + CASE WHEN ? THEN 1 ELSE 0 END, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					nextScene,
					nextStatus,
					nextMode,
					nextDescription,
					nextAgenda,
					nextSeriesId,
					nextSnippet,
					nextScheduledStart ?? null,
					nextScheduledEnd ?? null,
					nextAttendance,
					JSON.stringify(nextAttendees),
					JSON.stringify(metaMerge.merged),
					dbChanged ? 1 : 0,
					updatedAt,
					existing.id,
				)
			if (hasTagPatch) {
				this.replaceMeetingTags(existing.id, nextTagIds)
			}
			if (contextUpdate?.changed) {
				this.syncContextDocsFromLegacySections(existing.id, contextUpdate.sections, updatedAt)
			}
			const updatedSummary = this.getMeetingSummary(existing.id) as MeetingSummary
			const annotations = this.loadAnnotationsForMeeting(existing.id)
			this.writeMeetingMetaAndContext(updatedSummary, annotations)
			this.refreshFtsForMeeting(existing.id)
			this.markSyncDirty('meeting', existing.id, 'upsert')
		})

		const detail = this.getMeeting(existing.id) as MeetingDetail
		if (contextUpdate?.changed) {
			for (const doc of detail.docs ?? []) {
				if (doc.kind === 'context') {
					this.writeMeetingDocFile(detail.dirName, doc)
				}
			}
		}
		if (nextTitle !== existing.title) {
			const dir = this.meetingDir(detail.dirName)
			atomicWriteFileSync(
				join(dir, 'transcript.md'),
				serializeTranscriptToMarkdown(detail.title, detail.turns),
			)
			atomicWriteFileSync(
				join(dir, 'notes.md'),
				serializeNotesToMarkdown(detail.title, detail.notes),
			)
		}
		return {
			changed: true,
			skippedFields,
			meeting: detail,
			...(contextUpdate ? { contextSectionsCount: contextUpdate.count } : {}),
		}
	}

	getMeetingRevisions(meetingId: string): MeetingRevisions | null {
		const row = this.db
			.prepare(
				`SELECT m.meta_revision, m.transcript_revision, m.doc_generation,
					COALESCE(d.notes_revision, 0) AS notes_revision,
					COALESCE(d.workspace_revision, 1) AS workspace_revision
				 FROM meetings m
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(meetingId) as Record<string, unknown> | undefined
		if (!row) return null
		return {
			metaRevision: Number(row.meta_revision ?? 1),
			transcriptRevision: Number(row.transcript_revision ?? 0),
			notesRevision: Number(row.notes_revision ?? 0),
			workspaceRevision: Number(row.workspace_revision ?? 1),
			docGeneration: Number(row.doc_generation ?? 0),
		}
	}

	getMeetingTranscriptPage(
		meetingId: string,
		options?: { offset?: number; limit?: number; track?: AudioTrack },
	): TranscriptPageResult | null {
		const mtg = this.db
			.prepare('SELECT id, transcript_revision FROM meetings WHERE id = ?')
			.get(meetingId) as { id: string; transcript_revision: number } | undefined
		if (!mtg) return null

		const offset = Math.max(0, Math.floor(options?.offset ?? 0))
		const limit = Math.min(1000, Math.max(1, Math.floor(options?.limit ?? 200)))
		const trackFilter = options?.track

		const countRow = trackFilter
			? (this.db
					.prepare('SELECT COUNT(*) AS c FROM transcript_turns WHERE meeting_id = ? AND track = ?')
					.get(meetingId, trackFilter) as { c: number })
			: (this.db
					.prepare('SELECT COUNT(*) AS c FROM transcript_turns WHERE meeting_id = ?')
					.get(meetingId) as { c: number })
		const totalTurns = Number(countRow.c)

		const rows = trackFilter
			? (this.db
					.prepare(
						`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
							is_final, refined, overlap, paralinguistics_json
						 FROM transcript_turns
						 WHERE meeting_id = ? AND track = ?
						 ORDER BY seq ASC
						 LIMIT ? OFFSET ?`,
					)
					.all(meetingId, trackFilter, limit, offset) as Array<Record<string, unknown>>)
			: (this.db
					.prepare(
						`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
							is_final, refined, overlap, paralinguistics_json
						 FROM transcript_turns
						 WHERE meeting_id = ?
						 ORDER BY seq ASC
						 LIMIT ? OFFSET ?`,
					)
					.all(meetingId, limit, offset) as Array<Record<string, unknown>>)

		const turns = rows.map(mapTurnRow)
		const complete = !trackFilter && offset === 0 && turns.length >= totalTurns
		return {
			revision: Number(mtg.transcript_revision ?? 0),
			totalTurns,
			offset,
			limit,
			complete,
			turns,
		}
	}

	private loadAllTurns(meetingId: string): TranscriptTurn[] {
		const rows = this.db
			.prepare(
				`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
					is_final, refined, overlap, paralinguistics_json
				 FROM transcript_turns
				 WHERE meeting_id = ?
				 ORDER BY seq ASC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		return rows.map(mapTurnRow)
	}

	private commitTranscriptReplacement(
		meetingId: string,
		meta: { title: string; dir_name: string; snippet: string; transcript_revision: number },
		existingTurns: readonly TranscriptTurn[],
		validatedTurns: readonly TranscriptTurn[],
		options?: { rewindProgress?: boolean },
	): { revision: number; turnCount: number; turns: TranscriptTurn[]; progressRewound: boolean } {
		const nowIso = new Date().toISOString()
		const nextRevision = Number(meta.transcript_revision ?? 0) + 1
		let progressRewound = false
		this.ftsDirtyMeetings.delete(meetingId)
		this.transcriptMdDirtyMeetings.delete(meetingId)
		this.liveContexts.delete(meetingId)

		this.db.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(meetingId)
		const stmt = this.db.prepare(
			`INSERT INTO transcript_turns (
				meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
				text, translation, is_final, refined, overlap, paralinguistics_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		validatedTurns.forEach((turn, idx) => {
			stmt.run(
				meetingId,
				turn.id,
				idx + 1,
				turn.track,
				turn.speaker,
				turn.at,
				turn.startMs,
				turn.endMs,
				turn.text,
				turn.translation ?? null,
				turn.final ? 1 : 0,
				turn.refined ? 1 : 0,
				turn.overlap ? 1 : 0,
				turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
			)
		})

		const hasEn = validatedTurns.some((t) => /[a-zA-Z]{4,}/.test(t.text))
		const hasZh = validatedTurns.some((t) => /[\u4e00-\u9fff]/.test(t.text))
		const languages = hasEn && hasZh ? '中英' : hasEn ? 'English' : '中文'
		const snippet = validatedTurns[validatedTurns.length - 1]?.text.slice(0, 90) || meta.snippet

		this.db
			.prepare(
				`UPDATE meetings
				 SET turn_count = ?, languages = ?, snippet = ?, transcript_revision = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(validatedTurns.length, languages, snippet, nextRevision, nowIso, meetingId)

		if (options?.rewindProgress) {
			const docRow = this.db
				.prepare(
					'SELECT roso_progress_json, notes_revision FROM meeting_documents WHERE meeting_id = ?',
				)
				.get(meetingId) as { roso_progress_json?: string; notes_revision?: number } | undefined
			const curProgress = parseRosoProgress(docRow?.roso_progress_json)
			const rewound = rewindProgressForTranscriptEdit(existingTurns, validatedTurns, curProgress)
			const prevDirty = curProgress?.dirtyTurnIds ?? []
			const nextDirty = rewound?.dirtyTurnIds ?? []
			const dirtyChanged =
				prevDirty.length !== nextDirty.length || prevDirty.some((id, idx) => id !== nextDirty[idx])
			const progressChanged =
				Boolean(rewound && curProgress) &&
				(rewound?.lastProcessedTurnSeq !== curProgress?.lastProcessedTurnSeq ||
					rewound?.lastProcessedTurnId !== curProgress?.lastProcessedTurnId ||
					dirtyChanged)
			if (progressChanged && rewound) {
				progressRewound = true
				const nextProgress: RosoProgressState =
					Number(docRow?.notes_revision ?? 0) > 0 ? { ...rewound, notesStale: true } : rewound
				this.db
					.prepare(
						'UPDATE meeting_documents SET roso_progress_json = ?, updated_at = ? WHERE meeting_id = ?',
					)
					.run(JSON.stringify(nextProgress), nowIso, meetingId)
			} else if (Number(docRow?.notes_revision ?? 0) > 0) {
				this.writeRosoNotesStaleFlag(meetingId, true, nowIso)
			}
		}

		this.refreshFtsForMeeting(meetingId)
		this.markSyncDirty('meeting', meetingId, 'upsert')

		return {
			revision: nextRevision,
			turnCount: validatedTurns.length,
			turns: [...validatedTurns],
			progressRewound,
		}
	}

	putMeetingTranscript(
		meetingId: string,
		input: PutMeetingTranscriptInput,
	): { revision: number; turnCount: number; turns: TranscriptTurn[]; progressRewound: boolean } {
		if (input.completeSnapshot !== true) {
			throw new SubstrateValidationError(
				'INCOMPLETE_SNAPSHOT',
				'PUT /transcript requires completeSnapshot: true to confirm full replacement',
			)
		}
		const meta = this.db
			.prepare('SELECT title, dir_name, snippet, transcript_revision FROM meetings WHERE id = ?')
			.get(meetingId) as
			{ title: string; dir_name: string; snippet: string; transcript_revision: number } | undefined
		if (!meta) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		let result:
			| { revision: number; turnCount: number; turns: TranscriptTurn[]; progressRewound: boolean }
			| undefined
		this.transaction(() => {
			const freshMeta = this.db
				.prepare('SELECT title, dir_name, snippet, transcript_revision FROM meetings WHERE id = ?')
				.get(meetingId) as {
				title: string
				dir_name: string
				snippet: string
				transcript_revision: number
			}
			const currentRev = Number(freshMeta.transcript_revision ?? 0)
			if (input.ifMatchRevision !== currentRev) {
				throw new OpenPlatformConflictError(
					'CAS_MISMATCH',
					`Transcript revision mismatch: expected ${input.ifMatchRevision}, current is ${currentRev}`,
					currentRev,
				)
			}
			const existingTurns = this.loadAllTurns(meetingId)
			const validatedTurns = validateTranscriptTurns(input.turns, {
				existingTurns,
				allowTrackDrop: input.allowTrackDrop,
			})
			this.syncExternalTurnsToNleLanes(meetingId, validatedTurns)
			const projectedTurns = this.composeProjectedTurnsInTx(meetingId, validatedTurns)
			result = this.commitTranscriptReplacement(
				meetingId,
				freshMeta,
				existingTurns,
				projectedTurns,
				{ rewindProgress: true },
			)
		})

		const finalResult = result as NonNullable<typeof result>
		atomicWriteFileSync(
			join(this.meetingDir(meta.dir_name), 'transcript.md'),
			serializeTranscriptToMarkdown(meta.title, finalResult.turns),
		)
		return finalResult
	}

	patchMeetingTranscript(
		meetingId: string,
		input: PatchMeetingTranscriptInput,
	): { revision: number; turnCount: number; turns: TranscriptTurn[]; progressRewound: boolean } {
		if (!Array.isArray(input.ops) || input.ops.length === 0) {
			throw new SubstrateValidationError(
				'EMPTY_PATCH_OPS',
				'PATCH /transcript requires at least one op',
			)
		}
		const meta = this.db
			.prepare('SELECT title, dir_name, snippet, transcript_revision FROM meetings WHERE id = ?')
			.get(meetingId) as
			{ title: string; dir_name: string; snippet: string; transcript_revision: number } | undefined
		if (!meta) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		let result:
			| { revision: number; turnCount: number; turns: TranscriptTurn[]; progressRewound: boolean }
			| undefined
		this.transaction(() => {
			const freshMeta = this.db
				.prepare('SELECT title, dir_name, snippet, transcript_revision FROM meetings WHERE id = ?')
				.get(meetingId) as {
				title: string
				dir_name: string
				snippet: string
				transcript_revision: number
			}
			const currentRev = Number(freshMeta.transcript_revision ?? 0)
			if (input.ifMatchRevision !== undefined && input.ifMatchRevision !== currentRev) {
				throw new OpenPlatformConflictError(
					'CAS_MISMATCH',
					`Transcript revision mismatch: expected ${input.ifMatchRevision}, current is ${currentRev}`,
					currentRev,
				)
			}

			const existingTurns = this.loadAllTurns(meetingId)
			let working = [...existingTurns]
			const touchedTracks = new Set<AudioTrack>()
			let hasStructuralWindowOp = false

			for (const op of input.ops) {
				if (op.op === 'update_turn') {
					const idx = working.findIndex((t) => t.id === op.turnId)
					if (idx < 0) {
						throw new OpenPlatformNotFoundError(
							'TURN_NOT_FOUND',
							`Turn '${op.turnId}' not found in meeting '${meetingId}'`,
						)
					}
					const prev = working[idx] as TranscriptTurn
					touchedTracks.add(prev.track)
					const next: TranscriptTurn = {
						...prev,
						...(op.patch.text !== undefined ? { text: op.patch.text } : {}),
						...(op.patch.speaker !== undefined ? { speaker: op.patch.speaker } : {}),
						...(op.patch.startMs !== undefined ? { startMs: op.patch.startMs } : {}),
						...(op.patch.endMs !== undefined ? { endMs: op.patch.endMs } : {}),
						...(op.patch.overlap !== undefined ? { overlap: op.patch.overlap } : {}),
					}
					if (op.patch.translation === null) {
						delete next.translation
					} else if (op.patch.translation !== undefined) {
						next.translation = op.patch.translation
					}
					if (op.patch.paralinguistics === null) {
						delete next.paralinguistics
					} else if (op.patch.paralinguistics !== undefined) {
						next.paralinguistics = op.patch.paralinguistics
					}
					working[idx] = next
				} else if (op.op === 'delete_turn') {
					const idx = working.findIndex((t) => t.id === op.turnId)
					if (idx < 0) {
						throw new OpenPlatformNotFoundError(
							'TURN_NOT_FOUND',
							`Turn '${op.turnId}' not found in meeting '${meetingId}'`,
						)
					}
					touchedTracks.add(working[idx]!.track)
					working.splice(idx, 1)
				} else if (op.op === 'insert_turn') {
					hasStructuralWindowOp = true
					touchedTracks.add(op.turn.track)
					working.push(op.turn)
				} else if (op.op === 'replace_window') {
					hasStructuralWindowOp = true
					touchedTracks.add(op.track)
					if (
						!Number.isFinite(op.fromMs) ||
						!Number.isFinite(op.toMs) ||
						op.fromMs < 0 ||
						op.toMs < op.fromMs
					) {
						throw new SubstrateValidationError(
							'INVALID_WINDOW',
							`Invalid replace_window range (${op.fromMs}..${op.toMs})`,
						)
					}
					for (const repTurn of op.turns) {
						if (repTurn.track !== op.track) {
							throw new SubstrateValidationError(
								'WINDOW_TRACK_MISMATCH',
								`Replacement turn '${repTurn.id}' track '${repTurn.track}' does not match window track '${op.track}'`,
							)
						}
					}
					working = working.filter(
						(t) => !(t.track === op.track && t.startMs >= op.fromMs && t.startMs < op.toMs),
					)
					working.push(...op.turns)
				}
			}

			const validatedTurns = validateTranscriptTurns(working, { allowTrackDrop: true })
			const appliedLocally = !hasStructuralWindowOp
				? this.tryCompileScopedPatchOpsInTx(meetingId, input.ops, existingTurns, validatedTurns)
				: false
			if (!appliedLocally) {
				this.syncExternalTurnsToNleLanes(meetingId, validatedTurns, touchedTracks)
			}
			const projectedTurns = this.composeProjectedTurnsInTx(meetingId, validatedTurns)
			result = this.commitTranscriptReplacement(
				meetingId,
				freshMeta,
				existingTurns,
				projectedTurns,
				{ rewindProgress: true },
			)
		})

		const finalResult = result as NonNullable<typeof result>
		atomicWriteFileSync(
			join(this.meetingDir(meta.dir_name), 'transcript.md'),
			serializeTranscriptToMarkdown(meta.title, finalResult.turns),
		)
		return finalResult
	}

	putMeetingNotes(
		meetingId: string,
		input: PutMeetingNotesInput,
		options?: { clearNotesStale?: boolean; setNotesStale?: boolean },
	): {
		notesRevision: number
		workspaceRevision: number
		notes: PostMeetingNotes
		workspace: WorkspaceDocument
	} {
		const row = this.db
			.prepare(
				`SELECT m.title, m.dir_name, m.description, m.agenda,
					d.workspace_json, d.notes_revision, d.workspace_revision
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(meetingId) as
			| {
					title: string
					dir_name: string
					description: string
					agenda: string
					workspace_json: string
					notes_revision: number
					workspace_revision: number
			  }
			| undefined
		if (!row) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		const normalizedNotes = normalizeAndValidateNotes(input)
		const updatedAt = new Date().toISOString()
		let nextNotesRev = 0
		let nextWsRev = 0
		let nextWorkspace: WorkspaceDocument | null = null

		this.transaction(() => {
			const fresh = this.db
				.prepare(
					'SELECT workspace_json, notes_revision, workspace_revision FROM meeting_documents WHERE meeting_id = ?',
				)
				.get(meetingId) as {
				workspace_json: string
				notes_revision: number
				workspace_revision: number
			}
			const currentNotesRev = Number(fresh.notes_revision ?? 0)
			if (input.ifMatchRevision !== undefined && input.ifMatchRevision !== currentNotesRev) {
				throw new OpenPlatformConflictError(
					'CAS_MISMATCH',
					`Notes revision mismatch: expected ${input.ifMatchRevision}, current is ${currentNotesRev}`,
					currentNotesRev,
				)
			}

			const ws = parseJson<WorkspaceDocument>(fresh.workspace_json, {
				meetingId,
				revision: 1,
				executiveSummary: { overview: '', decisions: [], actions: [] },
				entities: [],
				timelineNodes: [],
			})
			nextNotesRev = currentNotesRev + 1
			nextWsRev = Math.max(Number(fresh.workspace_revision ?? 1), ws.revision) + 1
			nextWorkspace = {
				...ws,
				revision: nextWsRev,
				executiveSummary: {
					overview: normalizedNotes.overview,
					decisions: normalizedNotes.decisions,
					actions: normalizedNotes.actions,
				},
			}

			const snippet =
				row.description ||
				normalizedNotes.overview.slice(0, 90) ||
				row.agenda.split('\n')[0]?.slice(0, 90) ||
				''

			this.db
				.prepare(
					`UPDATE meetings
					 SET overview = ?, decisions_json = ?, snippet = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					normalizedNotes.overview,
					JSON.stringify(normalizedNotes.decisions),
					snippet,
					updatedAt,
					meetingId,
				)

			this.db
				.prepare(
					`UPDATE meeting_documents
					 SET notes_json = ?, workspace_json = ?, notes_revision = ?, workspace_revision = ?, updated_at = ?
					 WHERE meeting_id = ?`,
				)
				.run(
					JSON.stringify(normalizedNotes),
					JSON.stringify(nextWorkspace),
					nextNotesRev,
					nextWsRev,
					updatedAt,
					meetingId,
				)

			if (options?.setNotesStale) {
				this.writeRosoNotesStaleFlag(meetingId, true, updatedAt)
			} else if (options?.clearNotesStale !== false) {
				this.writeRosoNotesStaleFlag(meetingId, false, updatedAt)
			}

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		const finalWs = nextWorkspace as unknown as WorkspaceDocument
		const dir = this.meetingDir(row.dir_name)
		atomicWriteFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(row.title, normalizedNotes))
		atomicWriteFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(finalWs))

		return {
			notesRevision: nextNotesRev,
			workspaceRevision: nextWsRev,
			notes: normalizedNotes,
			workspace: finalWs,
		}
	}

	getMeetingProjected(
		idOrKey: string,
		options?: {
			include?: readonly MeetingIncludeSection[]
			transcriptOffset?: number
			transcriptLimit?: number
		},
	): ProjectedMeetingResult | null {
		const summary = this.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) return null

		const includeSet = new Set<MeetingIncludeSection>(
			options?.include && options.include.length > 0
				? options.include
				: ['meta', 'context', 'notes', 'actions', 'entities'],
		)
		const transcriptOffset = Math.max(0, Math.floor(options?.transcriptOffset ?? 0))
		const transcriptLimit = Math.min(500, Math.max(1, Math.floor(options?.transcriptLimit ?? 100)))

		const countRow = this.db
			.prepare('SELECT COUNT(*) AS c FROM transcript_turns WHERE meeting_id = ?')
			.get(summary.id) as { c: number }
		const transcriptTotal = Number(countRow.c)

		const docRow =
			includeSet.has('notes') || includeSet.has('actions') || includeSet.has('entities')
				? (this.db
						.prepare(
							'SELECT workspace_json, notes_json, roso_progress_json FROM meeting_documents WHERE meeting_id = ?',
						)
						.get(summary.id) as
						| {
								workspace_json?: string
								notes_json?: string
								roso_progress_json?: string
						  }
						| undefined)
				: undefined

		const workspace =
			docRow?.workspace_json !== undefined
				? (JSON.parse(docRow.workspace_json) as WorkspaceDocument)
				: undefined
		const notes =
			docRow?.notes_json !== undefined
				? (JSON.parse(docRow.notes_json) as PostMeetingNotes)
				: undefined
		const rosoProgress = docRow ? parseRosoProgress(docRow.roso_progress_json) : undefined

		const turns = includeSet.has('transcript')
			? (
					this.db
						.prepare(
							`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
								is_final, refined, overlap, paralinguistics_json
							 FROM transcript_turns
							 WHERE meeting_id = ?
							 ORDER BY seq ASC
							 LIMIT ? OFFSET ?`,
						)
						.all(summary.id, transcriptLimit, transcriptOffset) as Array<Record<string, unknown>>
				).map(mapTurnRow)
			: undefined

		let contextMarkdown: string | undefined
		if (includeSet.has('context')) {
			try {
				contextMarkdown = readFileSync(join(this.meetingDir(summary.dirName), 'context.md'), 'utf8')
			} catch {
				contextMarkdown = ''
			}
		}

		const projected: Partial<MeetingDetail> & MeetingSummary = { ...summary }
		if (includeSet.has('notes') && notes) projected.notes = notes
		if ((includeSet.has('actions') || includeSet.has('entities')) && workspace) {
			projected.workspace = {
				...workspace,
				entities: includeSet.has('entities')
					? Array.isArray(workspace.entities)
						? workspace.entities
						: []
					: [],
				timelineNodes: includeSet.has('entities') ? workspace.timelineNodes : [],
			}
			if (!includeSet.has('notes') && notes) {
				projected.notes = notes
			}
		}
		if (turns) projected.turns = turns
		if (rosoProgress) projected.rosoProgress = rosoProgress

		return {
			meeting: projected,
			...(contextMarkdown !== undefined ? { contextMarkdown } : {}),
			transcriptTotal,
			transcriptOffset,
			transcriptLimit,
		}
	}

	readMeetingMarkdown(
		idOrKey: string,
		doc: 'context.md' | 'notes.md' | 'workspace.md' | 'transcript.md',
		options?: { maxBytes?: number; maxTurns?: number },
	): { content: string; truncated: boolean; meetingId: string } | null {
		const summary = this.resolveMeetingIdOrExternalKey(idOrKey)
		if (!summary) return null
		const maxBytes = options?.maxBytes ?? MAX_MCP_RESOURCE_BYTES
		const maxTurns = options?.maxTurns ?? 500

		let raw: string
		let turnTruncated = false
		if (doc === 'transcript.md') {
			const countRow = this.db
				.prepare('SELECT COUNT(*) AS c FROM transcript_turns WHERE meeting_id = ?')
				.get(summary.id) as { c: number }
			const totalTurns = Number(countRow.c)
			const turnRows = this.db
				.prepare(
					`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
						is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id = ?
					 ORDER BY seq ASC
					 LIMIT ?`,
				)
				.all(summary.id, maxTurns) as Array<Record<string, unknown>>
			turnTruncated = totalTurns > turnRows.length
			raw = serializeTranscriptToMarkdown(summary.title, turnRows.map(mapTurnRow))
			if (turnTruncated) {
				raw = `${raw.trimEnd()}\n\n> [truncated: showing first ${turnRows.length} of ${totalTurns} turns; use get_meeting with transcriptOffset/transcriptLimit for remaining turns]\n`
			}
		} else {
			try {
				raw = readFileSync(join(this.meetingDir(summary.dirName), doc), 'utf8')
			} catch {
				raw = ''
			}
		}

		const notice = `\n\n> [truncated at ${maxBytes} bytes; use get_meeting tool for paginated access]\n`
		const result = truncateUtf8WithNotice(raw, maxBytes, notice)
		return {
			content: result.content,
			truncated: turnTruncated || result.truncated,
			meetingId: summary.id,
		}
	}

	listAggregatedActions(
		options?: ListActionsOptions & {
			isNotesReady?: (input: {
				meetingId: string
				status: MeetingStatus
				notes: PostMeetingNotes
				rosoProgress?: RosoProgressState
			}) => boolean
		},
	): AggregatedActionItem[] {
		const statusFilter = options?.status ?? 'open'
		const ownerFilter = options?.owner?.trim().toLowerCase()
		const limit = Math.min(500, Math.max(1, Math.floor(options?.limit ?? 100)))
		const where: string[] = []
		const params: SQLInputValue[] = []

		if (options?.seriesId) {
			where.push('m.series_id = ?')
			params.push(options.seriesId)
		}
		if (options?.updatedSince) {
			where.push('m.updated_at >= ?')
			params.push(normalizeUtcIso(options.updatedSince, 'updatedSince'))
		}
		const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''

		const rows = this.db
			.prepare(
				`SELECT m.id, m.title, m.status, m.series_id, s.name AS series_name, m.updated_at,
					d.notes_json, d.workspace_json, d.roso_progress_json
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 LEFT JOIN meeting_series s ON s.id = m.series_id
				 ${whereSql}
				 ORDER BY m.updated_at DESC, m.id ASC`,
			)
			.all(...params) as Array<{
			id: string
			title: string
			status: MeetingStatus
			series_id: string | null
			series_name: string | null
			updated_at: string
			notes_json: string
			workspace_json: string
			roso_progress_json: string
		}>

		const items: AggregatedActionItem[] = []
		for (const row of rows) {
			let parsedNotes: PostMeetingNotes = {
				overview: '',
				decisions: [],
				actions: [],
				risks: [],
				chapters: [],
			}
			let notesActions: ActionItem[]
			let wsActions: ActionItem[] = []
			let rosoProgress: RosoProgressState | undefined
			try {
				const notes = JSON.parse(row.notes_json) as Partial<PostMeetingNotes>
				parsedNotes = {
					overview: notes.overview ?? '',
					decisions: Array.isArray(notes.decisions) ? notes.decisions : [],
					actions: Array.isArray(notes.actions) ? notes.actions : [],
					risks: Array.isArray(notes.risks) ? notes.risks : [],
					chapters: Array.isArray(notes.chapters) ? notes.chapters : [],
				}
				notesActions = parsedNotes.actions
			} catch {
				notesActions = []
			}
			try {
				const ws = JSON.parse(row.workspace_json) as Partial<WorkspaceDocument>
				if (Array.isArray(ws.executiveSummary?.actions)) wsActions = ws.executiveSummary.actions
			} catch {
				wsActions = []
			}
			if (row.roso_progress_json) {
				try {
					const rp = JSON.parse(row.roso_progress_json) as RosoProgressState
					if (rp && typeof rp === 'object') rosoProgress = rp
				} catch {
					rosoProgress = undefined
				}
			}

			const hasPopulatedNotes =
				parsedNotes.overview.trim().length > 0 ||
				parsedNotes.decisions.length > 0 ||
				parsedNotes.actions.length > 0 ||
				parsedNotes.risks.length > 0 ||
				parsedNotes.chapters.length > 0
			const notesReady = options?.isNotesReady
				? options.isNotesReady({
						meetingId: row.id,
						status: row.status,
						notes: parsedNotes,
						...(rosoProgress ? { rosoProgress } : {}),
					})
				: row.status === 'completed' && !rosoProgress?.notesStale && hasPopulatedNotes

			const merged = new Map<
				string,
				{ action: ActionItem; source: 'notes' | 'workspace' | 'both' }
			>()
			if (notesReady) {
				for (const act of notesActions) {
					if (!act?.id) continue
					merged.set(act.id, { action: act, source: 'notes' })
				}
				for (const act of wsActions) {
					if (!act?.id) continue
					const prev = merged.get(act.id)
					if (prev) {
						prev.source = 'both'
					} else {
						merged.set(act.id, { action: act, source: 'workspace' })
					}
				}
			} else {
				for (const act of wsActions) {
					if (!act?.id) continue
					merged.set(act.id, { action: act, source: 'workspace' })
				}
				for (const act of notesActions) {
					if (!act?.id) continue
					const prev = merged.get(act.id)
					if (prev) {
						prev.source = 'both'
					} else {
						merged.set(act.id, { action: act, source: 'notes' })
					}
				}
			}

			for (const entry of merged.values()) {
				const isDismissed = Boolean(entry.action.dismissed)
				const isDone = !isDismissed && Boolean(entry.action.done)
				if (statusFilter === 'open' && (isDone || isDismissed)) continue
				if (statusFilter === 'done' && !isDone) continue
				if (statusFilter === 'dismissed' && !isDismissed) continue
				if (ownerFilter) {
					const ownerText = (entry.action.owner ?? '').trim().toLowerCase()
					if (!ownerText.includes(ownerFilter)) continue
				}
				items.push({
					meetingId: row.id,
					meetingTitle: row.title,
					...(row.series_id && row.series_name
						? { seriesId: row.series_id, seriesName: row.series_name }
						: {}),
					meetingUpdatedAt: row.updated_at,
					action: entry.action,
					source: entry.source,
				})
				if (items.length >= limit) return items
			}
		}
		return items
	}

	setActionItemStatus(
		meetingId: string,
		actionId: string,
		input: boolean | ActionStatusPatch,
	): SetActionStatusResult {
		const row = this.db
			.prepare(
				`SELECT m.title, m.status, m.dir_name, m.overview, m.decisions_json, d.workspace_json, d.notes_json, d.roso_progress_json
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(meetingId) as
			| {
					title: string
					status: MeetingStatus
					dir_name: string
					overview: string
					decisions_json: string
					workspace_json: string
					notes_json: string
					roso_progress_json: string | null
			  }
			| undefined
		if (!row) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		const target = normalizeActionStatusTarget(input)
		const workspace = JSON.parse(row.workspace_json) as WorkspaceDocument
		const notes = JSON.parse(row.notes_json) as PostMeetingNotes
		const wsMatches = workspace.executiveSummary.actions.filter((a) => a.id === actionId)
		const notesMatches = notes.actions.filter((a) => a.id === actionId)

		if (wsMatches.length === 0 && notesMatches.length === 0) {
			throw new OpenPlatformNotFoundError(
				'ACTION_NOT_FOUND',
				`Action item '${actionId}' not found in meeting '${meetingId}'`,
			)
		}

		const wsText = wsMatches[0]?.text.trim().toLowerCase()
		const notesText = notesMatches[0]?.text.trim().toLowerCase()
		let updateWorkspace = wsMatches.length > 0
		let updateNotes = notesMatches.length > 0
		if (wsText !== undefined && notesText !== undefined && wsText !== notesText) {
			// Notes synthesis / regeneration often rewrites action phrasing under the same sequential ID.
			// Update only the authoritative source (matching listAggregatedActions) instead of failing.
			let notesStale = false
			if (row.roso_progress_json) {
				try {
					const parsed = JSON.parse(row.roso_progress_json) as RosoProgressState
					notesStale = Boolean(parsed.notesStale)
				} catch {
					notesStale = false
				}
			}
			const notesAuthoritative = row.status === 'completed' && !notesStale
			updateNotes = notesAuthoritative
			updateWorkspace = !notesAuthoritative
		}

		const wsNeedsUpdate =
			updateWorkspace && wsMatches.some((a) => applyActionStatusTarget(a, target).changed)
		const notesNeedsUpdate =
			updateNotes && notesMatches.some((a) => applyActionStatusTarget(a, target).changed)

		if (!wsNeedsUpdate && !notesNeedsUpdate) {
			return {
				changed: false,
				workspaceUpdated: false,
				notesUpdated: false,
				meeting: this.getMeeting(meetingId) as MeetingDetail,
			}
		}

		const updatedAt = new Date().toISOString()
		const nextWorkspace: WorkspaceDocument = wsNeedsUpdate
			? {
					...workspace,
					revision: workspace.revision + 1,
					executiveSummary: {
						...workspace.executiveSummary,
						actions: workspace.executiveSummary.actions.map((a) =>
							a.id === actionId ? applyActionStatusTarget(a, target).next : a,
						),
					},
				}
			: workspace
		const nextNotes: PostMeetingNotes = notesNeedsUpdate
			? {
					...notes,
					actions: notes.actions.map((a) =>
						a.id === actionId ? applyActionStatusTarget(a, target).next : a,
					),
				}
			: notes

		this.transaction(() => {
			this.db.prepare('UPDATE meetings SET updated_at = ? WHERE id = ?').run(updatedAt, meetingId)
			this.db
				.prepare(
					`UPDATE meeting_documents
					 SET workspace_json = ?, notes_json = ?,
					     workspace_revision = workspace_revision + CASE WHEN ? THEN 1 ELSE 0 END,
					     notes_revision = notes_revision + CASE WHEN ? THEN 1 ELSE 0 END,
					     updated_at = ?
					 WHERE meeting_id = ?`,
				)
				.run(
					JSON.stringify(nextWorkspace),
					JSON.stringify(nextNotes),
					wsNeedsUpdate ? 1 : 0,
					notesNeedsUpdate ? 1 : 0,
					updatedAt,
					meetingId,
				)
			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		const dir = this.meetingDir(row.dir_name)
		if (wsNeedsUpdate) {
			writeFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(nextWorkspace), 'utf8')
		}
		if (notesNeedsUpdate) {
			writeFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(row.title, nextNotes), 'utf8')
		}

		return {
			changed: true,
			workspaceUpdated: wsNeedsUpdate,
			notesUpdated: notesNeedsUpdate,
			meeting: this.getMeeting(meetingId) as MeetingDetail,
		}
	}

	batchSetActionItemsStatus(
		meetingId: string,
		patch: BatchActionStatusPatch,
	): BatchSetActionStatusResult {
		const row = this.db
			.prepare(
				`SELECT m.title, m.status, m.dir_name, d.workspace_json, d.notes_json, d.roso_progress_json
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(meetingId) as
			| {
					title: string
					status: MeetingStatus
					dir_name: string
					workspace_json: string
					notes_json: string
					roso_progress_json: string | null
			  }
			| undefined
		if (!row) {
			throw new OpenPlatformNotFoundError('MEETING_NOT_FOUND', `Meeting not found: ${meetingId}`)
		}

		const target = normalizeActionStatusTarget(patch)
		const workspace = JSON.parse(row.workspace_json) as WorkspaceDocument
		const notes = JSON.parse(row.notes_json) as PostMeetingNotes
		const explicitIds =
			Array.isArray(patch.actionIds) && patch.actionIds.length > 0 ? new Set(patch.actionIds) : null

		let notesStale = false
		if (row.roso_progress_json) {
			try {
				const parsed = JSON.parse(row.roso_progress_json) as RosoProgressState
				notesStale = Boolean(parsed.notesStale)
			} catch {
				notesStale = false
			}
		}
		const notesAuthoritative = row.status === 'completed' && !notesStale
		const wsTextById = new Map<string, string>()
		for (const a of workspace.executiveSummary.actions) {
			if (!wsTextById.has(a.id)) wsTextById.set(a.id, a.text.trim().toLowerCase())
		}
		const notesTextById = new Map<string, string>()
		for (const a of notes.actions) {
			if (!notesTextById.has(a.id)) notesTextById.set(a.id, a.text.trim().toLowerCase())
		}

		const shouldSelect = (item: ActionItem): boolean => {
			if (explicitIds) return explicitIds.has(item.id)
			const isDismissed = Boolean(item.dismissed)
			const isDone = !isDismissed && Boolean(item.done)
			if (patch.onlyOpen === true) return !isDone && !isDismissed
			if (patch.onlyOpen === false) return true
			if (target.done || target.dismissed) return !isDone && !isDismissed
			if (patch.dismissed === false) return isDismissed
			return true
		}

		const canUpdateInSource = (actionId: string, source: 'workspace' | 'notes'): boolean => {
			const wsText = wsTextById.get(actionId)
			const notesText = notesTextById.get(actionId)
			if (wsText !== undefined && notesText !== undefined && wsText !== notesText) {
				return source === 'notes' ? notesAuthoritative : !notesAuthoritative
			}
			return true
		}

		const changedIds = new Set<string>()
		let wsNeedsUpdate = false
		const nextWsActions = workspace.executiveSummary.actions.map((a) => {
			if (!shouldSelect(a) || !canUpdateInSource(a.id, 'workspace')) return a
			const applied = applyActionStatusTarget(a, target)
			if (!applied.changed) return a
			wsNeedsUpdate = true
			changedIds.add(a.id)
			return applied.next
		})

		let notesNeedsUpdate = false
		const nextNotesActions = notes.actions.map((a) => {
			if (!shouldSelect(a) || !canUpdateInSource(a.id, 'notes')) return a
			const applied = applyActionStatusTarget(a, target)
			if (!applied.changed) return a
			notesNeedsUpdate = true
			changedIds.add(a.id)
			return applied.next
		})

		if (!wsNeedsUpdate && !notesNeedsUpdate) {
			return {
				changed: false,
				updatedCount: 0,
				workspaceUpdated: false,
				notesUpdated: false,
				meeting: this.getMeeting(meetingId) as MeetingDetail,
			}
		}

		const updatedAt = new Date().toISOString()
		const nextWorkspace: WorkspaceDocument = wsNeedsUpdate
			? {
					...workspace,
					revision: workspace.revision + 1,
					executiveSummary: {
						...workspace.executiveSummary,
						actions: nextWsActions,
					},
				}
			: workspace
		const nextNotes: PostMeetingNotes = notesNeedsUpdate
			? {
					...notes,
					actions: nextNotesActions,
				}
			: notes

		this.transaction(() => {
			this.db.prepare('UPDATE meetings SET updated_at = ? WHERE id = ?').run(updatedAt, meetingId)
			this.db
				.prepare(
					`UPDATE meeting_documents
					 SET workspace_json = ?, notes_json = ?,
					     workspace_revision = workspace_revision + CASE WHEN ? THEN 1 ELSE 0 END,
					     notes_revision = notes_revision + CASE WHEN ? THEN 1 ELSE 0 END,
					     updated_at = ?
					 WHERE meeting_id = ?`,
				)
				.run(
					JSON.stringify(nextWorkspace),
					JSON.stringify(nextNotes),
					wsNeedsUpdate ? 1 : 0,
					notesNeedsUpdate ? 1 : 0,
					updatedAt,
					meetingId,
				)
			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		const dir = this.meetingDir(row.dir_name)
		if (wsNeedsUpdate) {
			writeFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(nextWorkspace), 'utf8')
		}
		if (notesNeedsUpdate) {
			writeFileSync(join(dir, 'notes.md'), serializeNotesToMarkdown(row.title, nextNotes), 'utf8')
		}

		return {
			changed: true,
			updatedCount: changedIds.size,
			workspaceUpdated: wsNeedsUpdate,
			notesUpdated: notesNeedsUpdate,
			meeting: this.getMeeting(meetingId) as MeetingDetail,
		}
	}

	deleteMeeting(id: string): boolean {
		const row = this.db.prepare('SELECT dir_name FROM meetings WHERE id = ?').get(id) as
			{ dir_name: string } | undefined
		if (!row) return false
		this.ftsDirtyMeetings.delete(id)
		this.transcriptMdDirtyMeetings.delete(id)
		this.liveContexts.delete(id)

		this.transaction(() => {
			this.db
				.prepare(
					`DELETE FROM plugin_runs
					 WHERE scope = 'meeting'
					   AND run_id IN (SELECT run_id FROM plugin_run_meetings WHERE meeting_id = ?)`,
				)
				.run(id)
			this.deleteFtsForMeeting(id)
			this.db.prepare('DELETE FROM sync_blobs WHERE meeting_id = ?').run(id)
			this.db.prepare('DELETE FROM meetings WHERE id = ?').run(id)
			this.markSyncDirty('meeting', id, 'delete', true)
		})

		rmSync(this.meetingDir(row.dir_name), { recursive: true, force: true })
		return true
	}

	getTurnById(meetingId: string, turnId: string): TranscriptTurn | null {
		const row = this.stmt(
			`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
				is_final, refined, overlap, paralinguistics_json
			 FROM transcript_turns
			 WHERE meeting_id = ? AND id = ?`,
		).get(meetingId, turnId) as Record<string, unknown> | undefined
		return row ? mapTurnRow(row) : null
	}

	hasPendingWorkspaceWork(meetingId: string): boolean {
		const row = this.stmt(
			`SELECT
				m.turn_count,
				d.roso_progress_json,
				(SELECT id FROM transcript_turns WHERE meeting_id = m.id ORDER BY seq DESC LIMIT 1) AS last_turn_id,
				EXISTS(SELECT 1 FROM annotations WHERE meeting_id = m.id AND status = 'pending') AS has_pending_ann
			 FROM meetings m
			 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
			 WHERE m.id = ?`,
		).get(meetingId) as
			| {
					turn_count: number
					roso_progress_json?: string
					last_turn_id?: string | null
					has_pending_ann: number
			  }
			| undefined
		if (!row) return false
		if (Number(row.has_pending_ann) !== 0) {
			return true
		}
		const progress = parseRosoProgress(row.roso_progress_json)
		const lastProcessedSeq = progress?.lastProcessedTurnSeq ?? 0
		if (Number(row.turn_count) > lastProcessedSeq) {
			return true
		}
		if (
			progress?.lastProcessedTurnId !== undefined &&
			(row.last_turn_id ?? undefined) !== progress.lastProcessedTurnId
		) {
			return true
		}
		return false
	}

	getLiveTurnContext(meetingId: string): LiveMeetingTurnContext | null {
		const cached = this.liveContexts.get(meetingId)
		if (cached) return cached

		const row = this.stmt(
			`SELECT m.title, m.dir_name, m.snippet, m.languages, m.turn_count, m.translation_json, d.workspace_json
			 FROM meetings m
			 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
			 WHERE m.id = ?`,
		).get(meetingId) as
			| {
					title: string
					dir_name: string
					snippet: string
					languages: string
					turn_count: number
					translation_json: string
					workspace_json?: string
			  }
			| undefined
		if (!row) return null

		const translation = parseJson<TranslationSettings>(row.translation_json, {
			enabled: false,
			targetLang: 'zh',
			scope: 'remote',
		})
		const workspace = parseJson<Partial<WorkspaceDocument>>(row.workspace_json ?? '{}', {})
		const entities = Array.isArray(workspace.entities) ? [...workspace.entities] : []

		const recentRows = this.stmt(
			`SELECT seq, id, track, speaker, at_clock, start_ms, end_ms, text, translation,
				is_final, refined, overlap, paralinguistics_json
			 FROM transcript_turns
			 WHERE meeting_id = ?
			 ORDER BY seq DESC
			 LIMIT 24`,
		).all(meetingId) as Array<Record<string, unknown>>
		const recentTurns = recentRows.reverse().map(mapTurnRow)

		const trackStmt = this.stmt(
			`SELECT seq, id, track, speaker, at_clock, start_ms, end_ms, text, translation,
				is_final, refined, overlap, paralinguistics_json
			 FROM transcript_turns
			 WHERE meeting_id = ? AND track = ? AND is_final = 1
			 ORDER BY seq DESC
			 LIMIT 8`,
		)
		const micRows = (trackStmt.all(meetingId, 'mic') as Array<Record<string, unknown>>).reverse()
		const remoteRows = (
			trackStmt.all(meetingId, 'remote') as Array<Record<string, unknown>>
		).reverse()

		const turnCount = Number(row.turn_count)
		const hasEn =
			turnCount > 0 &&
			(row.languages === '中英' ||
				row.languages === 'English' ||
				recentTurns.some((t) => /[a-zA-Z]{4,}/.test(t.text)))
		const hasZh =
			turnCount > 0 &&
			(row.languages === '中英' ||
				(row.languages === '中文' && !hasEn) ||
				recentTurns.some((t) => /[\u4e00-\u9fff]/.test(t.text)))

		const ctx: LiveMeetingTurnContext = {
			meetingId,
			title: row.title,
			dirName: row.dir_name,
			snippet: row.snippet,
			translation,
			entities,
			turnCount,
			hasEn,
			hasZh,
			recentTurns,
			recentFinalByTrack: {
				mic: micRows.map((r) => ({ seq: Number(r.seq), turn: mapTurnRow(r) })),
				remote: remoteRows.map((r) => ({ seq: Number(r.seq), turn: mapTurnRow(r) })),
			},
		}
		this.liveContexts.set(meetingId, ctx)
		return ctx
	}

	loadMeetingTimeline(meetingId: string): { blocks: MediaBlock[]; clips: TimelineClip[] } {
		const blockRows = this.db
			.prepare(
				`SELECT seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
				 FROM meeting_media_blocks
				 WHERE meeting_id = ?
				 ORDER BY seq ASC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		const blocks: MediaBlock[] = blockRows.map((r) => ({
			seq: Number(r.seq),
			track: (r.track === 'mic' ? 'mic' : 'remote') as AudioTrack,
			region: Number(r.region),
			first: Number(r.first_piece),
			pcm: [Number(r.lo_sample), Number(r.hi_sample)] as SampleSpan,
			pieces: JSON.parse(String(r.pieces_json)) as string[],
			est: JSON.parse(String(r.est_json)) as SampleSpan[],
		}))

		const laneRows = this.db
			.prepare(
				`SELECT track, lane, clip_key, basis, payload_json
				 FROM meeting_timeline_lanes
				 WHERE meeting_id = ?
				 ORDER BY track ASC, lane ASC, clip_key ASC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		const clips: TimelineClip[] = []
		for (const r of laneRows) {
			const kind = String(r.lane) as TimelineLaneKind
			if (!ALLOWED_TIMELINE_LANES.has(kind)) continue
			clips.push({
				track: (r.track === 'mic' ? 'mic' : 'remote') as AudioTrack,
				kind,
				key: String(r.clip_key),
				basis: String(r.basis),
				value: JSON.parse(String(r.payload_json)),
			} as TimelineClip)
		}
		return { blocks, clips }
	}

	getMaxMediaBlockSeq(meetingId: string): number {
		const row = this.stmt(
			'SELECT COALESCE(MAX(seq), 0) AS m FROM meeting_media_blocks WHERE meeting_id = ?',
		).get(meetingId) as { m: number } | undefined
		return Number(row?.m ?? 0)
	}

	getTrackNextRegion(meetingId: string, track: AudioTrack): number {
		const row = this.stmt(
			'SELECT MAX(region) AS m FROM meeting_media_blocks WHERE meeting_id = ? AND track = ?',
		).get(meetingId, track) as { m: number | null } | undefined
		return row && row.m !== null && Number.isFinite(Number(row.m)) ? Number(row.m) + 1 : 0
	}

	getMaxTurnSeq(meetingId: string): number {
		let maxSeq = 0
		const inspectId = (id: unknown) => {
			if (typeof id !== 'string') return
			const match = /^t-(\d+)$/.exec(id)
			if (match?.[1]) {
				const n = Number.parseInt(match[1], 10)
				if (n > maxSeq) maxSeq = n
			}
		}
		const turnRows = this.stmt('SELECT id FROM transcript_turns WHERE meeting_id = ?').all(
			meetingId,
		) as Array<{ id: string }>
		for (const r of turnRows) inspectId(r.id)
		const { clips } = this.loadMeetingTimeline(meetingId)
		for (const clip of clips) {
			if (clip.kind === 'cut.auto' || clip.kind === 'cut.ai' || clip.kind === 'cut.user') {
				for (const st of clip.value.starts) inspectId(st.id)
			} else if (clip.kind === 'take.external' || clip.kind === 'take.asr') {
				for (const tt of clip.value.turns ?? []) inspectId(tt.id)
			}
		}
		return maxSeq
	}

	sealTrackAsset(meetingId: string, track: AudioTrack, wavPath: string): void {
		if (!existsSync(wavPath)) return
		try {
			const buf = readFileSync(wavPath)
			if (buf.byteLength < 44) return
			const pcm = buf.subarray(44)
			const samples = Math.floor(pcm.byteLength / 2)
			const pcmSha256 = createHash('sha256').update(pcm).digest('hex')
			const asset: TimelineAsset = {
				samples,
				sampleRate: TIMELINE_SAMPLE_RATE,
				pcmSha256,
			}
			this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, 'asset', 'primary', ?, ?)`,
			).run(meetingId, track, computeClipBasis(asset), JSON.stringify(asset))
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
		} catch {
			// Best-effort asset digest seal
		}
	}

	getTrackNextPieceIndex(meetingId: string, track: AudioTrack): number {
		const row = this.stmt(
			`SELECT first_piece, pieces_json
			 FROM meeting_media_blocks
			 WHERE meeting_id = ? AND track = ?
			 ORDER BY first_piece DESC
			 LIMIT 1`,
		).get(meetingId, track) as { first_piece: number; pieces_json: string } | undefined
		if (!row) return 0
		try {
			const pieces = JSON.parse(row.pieces_json) as unknown[]
			return Number(row.first_piece) + (Array.isArray(pieces) ? pieces.length : 0)
		} catch {
			return Number(row.first_piece)
		}
	}

	private writeMeetingTimelineInTx(
		meetingId: string,
		blocks: readonly MediaBlock[],
		clips: readonly TimelineClip[],
	): void {
		this.db.prepare('DELETE FROM meeting_media_blocks WHERE meeting_id = ?').run(meetingId)
		this.db.prepare('DELETE FROM meeting_timeline_lanes WHERE meeting_id = ?').run(meetingId)
		const insertBlock = this.db.prepare(
			`INSERT INTO meeting_media_blocks (
				meeting_id, seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		for (const blk of blocks) {
			insertBlock.run(
				meetingId,
				blk.seq,
				blk.track,
				blk.region,
				blk.first,
				blk.pcm[0],
				blk.pcm[1],
				JSON.stringify(blk.pieces),
				JSON.stringify(blk.est),
			)
		}
		const insertLane = this.db.prepare(
			`INSERT INTO meeting_timeline_lanes (
				meeting_id, track, lane, clip_key, basis, payload_json
			) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		for (const clip of clips) {
			if (!ALLOWED_TIMELINE_LANES.has(clip.kind)) continue
			insertLane.run(
				meetingId,
				clip.track,
				clip.kind,
				clip.key,
				clip.basis,
				JSON.stringify(clip.value),
			)
		}
	}

	private reconcileGlobalTakePubSeqsInTx(meetingId: string): void {
		const { blocks, clips } = this.loadMeetingTimeline(meetingId)
		if (blocks.length === 0) return
		const multiTakeTurnIds = new Set<string>()
		for (const c of clips) {
			if ((c.kind === 'take.asr' || c.kind === 'take.external') && c.value.turns?.length) {
				for (const tt of c.value.turns) multiTakeTurnIds.add(tt.id)
			}
		}
		if (multiTakeTurnIds.size === 0) return

		const diags = composeTimelineWithDiagnostics(blocks, clips)
		if (diags.length <= 1) return

		const anchorDiags = diags.filter((d) => !multiTakeTurnIds.has(d.turn.id))
		const multiDiags = diags
			.filter((d) => multiTakeTurnIds.has(d.turn.id))
			.sort(
				(a, b) =>
					a.turn.startMs - b.turn.startMs ||
					a.samples[0] - b.samples[0] ||
					a.turn.id.localeCompare(b.turn.id),
			)

		const maxBlockSeq = Math.max(
			1,
			blocks[blocks.length - 1]?.seq ?? anchorDiags[anchorDiags.length - 1]?.blockSeq ?? 1,
		)
		const futureBlockCeiling = maxBlockSeq + 0.9
		const pubSeqByTurnId = new Map<string, number>()
		if (anchorDiags.length === 0) {
			multiDiags.forEach((d, idx) => {
				const pubSeq = Number(
					(((idx + 1) / (multiDiags.length + 1)) * futureBlockCeiling).toFixed(6),
				)
				pubSeqByTurnId.set(d.turn.id, pubSeq)
			})
		} else {
			const buckets: Array<typeof multiDiags> = Array.from(
				{ length: anchorDiags.length + 1 },
				() => [],
			)
			let aCursor = 0
			for (const md of multiDiags) {
				while (
					aCursor < anchorDiags.length &&
					anchorDiags[aCursor]!.turn.startMs <= md.turn.startMs
				) {
					aCursor += 1
				}
				buckets[aCursor]!.push(md)
			}
			for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
				const bucket = buckets[bIdx]!
				if (bucket.length === 0) continue
				const loBound = bIdx === 0 ? 0 : anchorDiags[bIdx - 1]!.blockSeq
				const rawHiBound =
					bIdx < anchorDiags.length ? anchorDiags[bIdx]!.blockSeq : futureBlockCeiling
				const hiBound =
					rawHiBound > loBound ? rawHiBound : Math.min(maxBlockSeq + 0.99, loBound + 0.45)
				for (let k = 0; k < bucket.length; k++) {
					const pubSeq = Number(
						(loBound + ((k + 1) / (bucket.length + 1)) * (hiBound - loBound)).toFixed(6),
					)
					pubSeqByTurnId.set(bucket[k]!.turn.id, pubSeq)
				}
			}
		}

		const upsertLane = this.stmt(
			`INSERT OR REPLACE INTO meeting_timeline_lanes (
				meeting_id, track, lane, clip_key, basis, payload_json
			) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		for (const c of clips) {
			if ((c.kind === 'take.asr' || c.kind === 'take.external') && c.value.turns?.length) {
				let changed = false
				const nextTurns = c.value.turns.map((tt) => {
					const desired = pubSeqByTurnId.get(tt.id)
					if (desired !== undefined && tt.pubSeq !== desired) {
						changed = true
						return { ...tt, pubSeq: desired }
					}
					return tt
				})
				if (changed) {
					const nextTake: AlternateTakeClip = { ...c.value, turns: nextTurns }
					upsertLane.run(
						meetingId,
						c.track,
						c.kind,
						c.key,
						computeClipBasis(nextTake),
						JSON.stringify(nextTake),
					)
				}
			}
		}
	}

	private composeProjectedTurnsInTx(
		meetingId: string,
		referenceTurns: readonly TranscriptTurn[],
	): TranscriptTurn[] {
		const { blocks, clips } = this.loadMeetingTimeline(meetingId)
		if (blocks.length === 0) return [...referenceTurns]
		const enrichments = new Map<string, TurnEnrichment>()
		for (const t of referenceTurns) {
			if (t.translation || t.paralinguistics) {
				enrichments.set(t.id, {
					...(t.translation ? { translation: t.translation } : {}),
					...(t.paralinguistics ? { paralinguistics: t.paralinguistics } : {}),
				})
			}
		}
		return composeTimeline(blocks, clips, { enrichments })
	}

	/**
	 * Collect turn IDs cited by user annotations or workspace timeline anchors.
	 * Automatic AI edits (diarization speaker merges, post-meeting timeline repairs) must NEVER alter fenced rows.
	 */
	getFencedTurnIds(meetingId: string): Set<string> {
		const fenced = new Set<string>()
		const annRows = this.db
			.prepare(
				"SELECT DISTINCT target_id FROM annotations WHERE meeting_id = ? AND scope = 'transcript'",
			)
			.all(meetingId) as Array<{ target_id: string }>
		for (const row of annRows) {
			if (row.target_id) fenced.add(row.target_id)
		}
		const wsRow = this.db
			.prepare('SELECT workspace_json FROM meeting_documents WHERE meeting_id = ?')
			.get(meetingId) as { workspace_json: string } | undefined
		if (wsRow?.workspace_json) {
			try {
				const ws = JSON.parse(wsRow.workspace_json) as WorkspaceDocument
				for (const node of ws.timelineNodes ?? []) {
					for (const blk of node.blocks ?? []) {
						for (const anchor of blk.anchors ?? []) {
							if (typeof anchor === 'string' && anchor) fenced.add(anchor)
						}
					}
				}
			} catch {
				// Ignore malformed workspace JSON
			}
		}
		return fenced
	}

	/**
	 * Compile scoped PATCH update_turn / delete_turn operations directly into local NLE clips
	 * (text.user / cut.user / scoped take.external) without deleting unrelated lanes on either track.
	 */
	private tryCompileScopedPatchOpsInTx(
		meetingId: string,
		ops: PatchMeetingTranscriptInput['ops'],
		existingTurns: readonly TranscriptTurn[],
		validatedTurns: readonly TranscriptTurn[],
	): boolean {
		const { blocks, clips } = this.loadMeetingTimeline(meetingId)
		if (blocks.length === 0) return false
		const diags = composeTimelineWithDiagnostics(blocks, clips)
		const diagById = new Map(diags.map((d) => [d.turn.id, d]))
		const existingById = new Map(existingTurns.map((t) => [t.id, t]))
		const validatedById = new Map(validatedTurns.map((t) => [t.id, t]))
		const pubSeqById = new Map(validatedTurns.map((t, idx) => [t.id, idx + 1]))

		const multiTakeClipByTurnId = new Map<
			string,
			TimelineClip & { kind: 'take.external' | 'take.asr' }
		>()
		for (const clip of clips) {
			if ((clip.kind === 'take.external' || clip.kind === 'take.asr') && clip.value.turns) {
				for (const tt of clip.value.turns) {
					multiTakeClipByTurnId.set(tt.id, clip)
				}
			}
		}

		for (const op of ops) {
			if (op.op !== 'update_turn' && op.op !== 'delete_turn') return false
			const diag = diagById.get(op.turnId)
			if (!diag || diag.afterPiece <= diag.firstPiece) return false
			if (
				(diag.sourceLane === 'take.external' || diag.sourceLane === 'take.asr') &&
				!multiTakeClipByTurnId.has(op.turnId)
			) {
				return false
			}
		}

		const upsertLane = this.stmt(
			`INSERT OR REPLACE INTO meeting_timeline_lanes (
				meeting_id, track, lane, clip_key, basis, payload_json
			) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		const mutatedMultiTakeClips = new Map<
			string,
			TimelineClip & { kind: 'take.external' | 'take.asr' }
		>()

		for (const op of ops) {
			if (op.op !== 'update_turn' && op.op !== 'delete_turn') continue
			const takeClip = multiTakeClipByTurnId.get(op.turnId)
			if (takeClip && takeClip.value.turns) {
				const clipMapKey = `${takeClip.track}:${takeClip.kind}:${takeClip.key}`
				const curClip = mutatedMultiTakeClips.get(clipMapKey) ?? {
					...takeClip,
					value: structuredClone(takeClip.value),
				}
				if (op.op === 'delete_turn') {
					curClip.value.turns = (curClip.value.turns ?? []).filter((tt) => tt.id !== op.turnId)
					if (curClip.value.turns.length === 0) {
						curClip.value.deleted = true
						curClip.value.pieces = []
						curClip.value.times = []
					}
				} else if (op.op === 'update_turn') {
					const next = validatedById.get(op.turnId)
					if (next) {
						const nextPieces: string[] = []
						const nextTimes: SampleSpan[] = []
						const nextTurns: AlternateTakeTurn[] = []
						for (const tt of curClip.value.turns ?? []) {
							const isTarget = tt.id === op.turnId
							const text = isTarget
								? next.text
								: curClip.value.pieces.slice(tt.first, tt.after).join('')
							const tok = tokenizeLosslessPieces(text)
							if (tok.length === 0) continue
							const startMs = isTarget ? next.startMs : tt.startMs
							const endMs = isTarget ? next.endMs : tt.endMs
							const lo = msToSamples(startMs ?? 0)
							const hi = Math.max(lo, msToSamples(endMs ?? startMs ?? 0))
							const firstIdx = nextPieces.length
							for (const p of tok) {
								nextPieces.push(p)
								nextTimes.push([lo, hi])
							}
							nextTurns.push({
								...tt,
								first: firstIdx,
								after: nextPieces.length,
								speaker: isTarget ? next.speaker : tt.speaker,
								...(startMs !== undefined ? { startMs } : {}),
								...(endMs !== undefined ? { endMs } : {}),
								...(isTarget ? { overlap: next.overlap } : {}),
							})
						}
						curClip.value.pieces = nextPieces
						curClip.value.times = nextTimes
						curClip.value.turns = nextTurns
					}
				}
				mutatedMultiTakeClips.set(clipMapKey, curClip)
				continue
			}

			if (op.op === 'delete_turn') {
				const diag = diagById.get(op.turnId)!
				const deletedClip: AlternateTakeClip = {
					base: [diag.firstPiece, diag.afterPiece],
					pcm: diag.samples,
					pieces: [],
					times: [],
					deleted: true,
				}
				upsertLane.run(
					meetingId,
					diag.track,
					'take.external',
					`patch-del-${diag.turn.id}`,
					computeClipBasis(deletedClip),
					JSON.stringify(deletedClip),
				)
				continue
			}
			if (op.op === 'update_turn') {
				const diag = diagById.get(op.turnId)!
				const prev = existingById.get(op.turnId)
				const next = validatedById.get(op.turnId)
				if (!prev || !next) continue

				const timeChanged = next.startMs !== prev.startMs || next.endMs !== prev.endMs
				const speakerChanged = next.speaker !== prev.speaker || next.overlap !== prev.overlap
				const textChanged = next.text !== prev.text

				if (timeChanged) {
					const tok = tokenizeLosslessPieces(next.text)
					const lo = msToSamples(next.startMs)
					const hi = Math.max(lo, msToSamples(next.endMs))
					const scopedTake: AlternateTakeClip = {
						base: [diag.firstPiece, diag.afterPiece],
						pcm: [lo, hi],
						pieces: tok,
						times: tok.map((): SampleSpan => [lo, hi]),
						turns: [
							{
								id: next.id,
								first: 0,
								after: tok.length,
								speaker: next.speaker,
								startMs: next.startMs,
								endMs: next.endMs,
								pubSeq: pubSeqById.get(next.id) ?? diag.blockSeq,
								...(next.overlap ? { overlap: true } : {}),
								...(next.refined ? { refined: true } : {}),
							},
						],
					}
					upsertLane.run(
						meetingId,
						diag.track,
						'take.external',
						`patch-upd-${next.id}`,
						computeClipBasis(scopedTake),
						JSON.stringify(scopedTake),
					)
					continue
				}

				if (speakerChanged) {
					const plan: CutPlan = {
						base: [diag.firstPiece, diag.afterPiece],
						starts: [
							{
								id: next.id,
								at: diag.firstPiece,
								voice: diag.voice,
								...(diag.personId ? { personId: diag.personId } : {}),
								speakerOverride: next.speaker,
								confidence: 1,
								flags: next.overlap ? ['overlap'] : [],
								...(next.overlap ? { overlap: true } : {}),
								...(next.refined ? { refined: true } : {}),
							},
						],
					}
					upsertLane.run(
						meetingId,
						diag.track,
						'cut.user',
						`u-spk-${next.id}`,
						computeClipBasis(plan),
						JSON.stringify(plan),
					)
				}

				if (textChanged) {
					const fix: TextFixClip = {
						base: [diag.firstPiece, diag.afterPiece],
						display: next.text,
					}
					upsertLane.run(
						meetingId,
						diag.track,
						'text.user',
						`u-txt-${next.id}`,
						computeClipBasis(fix),
						JSON.stringify(fix),
					)
				}
			}
		}

		for (const clip of mutatedMultiTakeClips.values()) {
			upsertLane.run(
				meetingId,
				clip.track,
				clip.kind,
				clip.key,
				computeClipBasis(clip.value),
				JSON.stringify(clip.value),
			)
		}
		return true
	}

	/**
	 * Non-destructively map external MCP PUT/PATCH turns onto NLE lanes while keeping
	 * existing Take 0 meeting_media_blocks 100% intact underneath.
	 */
	private syncExternalTurnsToNleLanes(
		meetingId: string,
		turns: readonly TranscriptTurn[],
		onlyTracks?: ReadonlySet<AudioTrack>,
	): void {
		const { blocks } = this.loadMeetingTimeline(meetingId)
		if (blocks.length === 0) {
			const { blocks: initBlocks, clips: initClips } = synthesizeTimelineFromLegacyTurns(turns)
			this.writeMeetingTimelineInTx(meetingId, initBlocks, initClips)
			return
		}

		// Preserve Take 0 blocks untouched; compile external turns into full-track take.external clips
		const totalByTrack: Record<AudioTrack, number> = { mic: 0, remote: 0 }
		const maxPcmByTrack: Record<AudioTrack, number> = { mic: 0, remote: 0 }
		for (const blk of blocks) {
			totalByTrack[blk.track] = Math.max(totalByTrack[blk.track], blk.first + blk.pieces.length)
			maxPcmByTrack[blk.track] = Math.max(maxPcmByTrack[blk.track], blk.pcm[1])
		}

		// Replace only prior take.external clips on touched tracks — preserve cut.user/cut.ai/text.user non-destructively underneath!
		const delLane = this.db.prepare(
			`DELETE FROM meeting_timeline_lanes
			 WHERE meeting_id = ? AND track = ? AND lane = 'take.external'`,
		)
		const upsertLane = this.db.prepare(
			`INSERT OR REPLACE INTO meeting_timeline_lanes (
				meeting_id, track, lane, clip_key, basis, payload_json
			) VALUES (?, ?, ?, ?, ?, ?)`,
		)

		// Map each turn's global publication index so interleaved dual-track order round-trips identically
		const pubSeqByTurn = new Map<TranscriptTurn, number>()
		turns.forEach((t, idx) => pubSeqByTurn.set(t, idx + 1))

		for (const track of ['mic', 'remote'] as const) {
			if (onlyTracks && !onlyTracks.has(track)) continue
			const trackTurns = turns.filter((t) => t.track === track)
			const baseEnd = totalByTrack[track]
			if (baseEnd === 0) {
				if (trackTurns.length === 0) continue
				// Track had no Take 0 blocks yet: append sealed Take 0 blocks for this new track
				let seq = this.getMaxMediaBlockSeq(meetingId)
				let first = 0
				const insertBlock = this.db.prepare(
					`INSERT INTO meeting_media_blocks (
						meeting_id, seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				for (const t of trackTurns) {
					const pieces = tokenizeLosslessPieces(t.text)
					if (pieces.length === 0) continue
					seq += 1
					const lo = msToSamples(t.startMs)
					const hi = Math.max(lo, msToSamples(t.endMs))
					const est: SampleSpan[] = pieces.map(() => [lo, hi])
					insertBlock.run(
						meetingId,
						seq,
						track,
						0,
						first,
						lo,
						hi,
						JSON.stringify(pieces),
						JSON.stringify(est),
					)
					const plan: CutPlan = {
						base: [first, first + pieces.length],
						starts: [
							{
								id: t.id,
								at: first,
								voice: null,
								speakerOverride: t.speaker,
								confidence: 1,
								flags: t.overlap ? ['overlap'] : [],
								...(t.overlap ? { overlap: true } : {}),
								...(t.refined ? { refined: true } : {}),
							},
						],
					}
					upsertLane.run(
						meetingId,
						track,
						'cut.auto',
						`b-${seq}`,
						computeClipBasis(plan),
						JSON.stringify(plan),
					)
					first += pieces.length
				}
				continue
			}

			delLane.run(meetingId, track)
			if (trackTurns.length === 0) {
				const deletedTake: AlternateTakeClip = {
					base: [0, baseEnd],
					pcm: [0, maxPcmByTrack[track]],
					pieces: [],
					times: [],
					deleted: true,
				}
				upsertLane.run(
					meetingId,
					track,
					'take.external',
					'mcp-full',
					computeClipBasis(deletedTake),
					JSON.stringify(deletedTake),
				)
				continue
			}

			const pieces: string[] = []
			const times: SampleSpan[] = []
			const takeTurns: AlternateTakeTurn[] = []
			let loAll = Number.POSITIVE_INFINITY
			let hiAll = 0
			for (const t of trackTurns) {
				const tok = tokenizeLosslessPieces(t.text)
				if (tok.length === 0) continue
				const firstIdx = pieces.length
				const lo = msToSamples(t.startMs)
				const hi = Math.max(lo, msToSamples(t.endMs))
				loAll = Math.min(loAll, lo)
				hiAll = Math.max(hiAll, hi)
				for (const p of tok) {
					pieces.push(p)
					times.push([lo, hi])
				}
				takeTurns.push({
					id: t.id,
					first: firstIdx,
					after: pieces.length,
					speaker: t.speaker,
					startMs: t.startMs,
					endMs: t.endMs,
					pubSeq: pubSeqByTurn.get(t) ?? 0,
					...(t.overlap ? { overlap: true } : {}),
					...(t.refined ? { refined: true } : {}),
				})
			}
			const fullTake: AlternateTakeClip = {
				base: [0, baseEnd],
				pcm: [Number.isFinite(loAll) ? loAll : 0, hiAll],
				pieces,
				times,
				turns: takeTurns,
			}
			upsertLane.run(
				meetingId,
				track,
				'take.external',
				'mcp-full',
				computeClipBasis(fullTake),
				JSON.stringify(fullTake),
			)
		}
	}

	/**
	 * O(1) live admission transaction: appends 1 immutable Take 0 block, 1 cut.auto clip,
	 * <=1 acoustic.diar snapshot, and k projected transcript_turns rows in one BEGIN IMMEDIATE.
	 */
	admitLiveBlock(
		meetingId: string,
		input: {
			block: MediaBlock
			autoPlan: CutPlan
			diarSnapshot?: DiarSnapshot | null
			projectedTurns: readonly TranscriptTurn[]
			suppressedEcho?: boolean
			deferDerived?: boolean
		},
	): { revision: number; turns: TranscriptTurn[]; inserted: boolean } {
		const ctx = this.getLiveTurnContext(meetingId)
		if (!ctx) return { revision: 0, turns: [], inserted: false }
		const deferDerived = input.deferDerived !== false
		let nextRevision = 0
		let inserted = false
		let nextTurnCount = ctx.turnCount
		let nextHasEn = ctx.hasEn
		let nextHasZh = ctx.hasZh
		let nextSnippet = ctx.snippet
		const committedEntries: Array<{ seq: number; turn: TranscriptTurn }> = []

		this.transaction(() => {
			const existingBlock = this.stmt(
				`SELECT track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
				 FROM meeting_media_blocks
				 WHERE meeting_id = ? AND seq = ?`,
			).get(meetingId, input.block.seq) as
				| {
						track: string
						region: number
						first_piece: number
						lo_sample: number
						hi_sample: number
						pieces_json: string
						est_json: string
				  }
				| undefined
			if (existingBlock) {
				const clipKey = `b-${input.block.seq}`
				const existingAuto = this.stmt(
					`SELECT payload_json FROM meeting_timeline_lanes
					 WHERE meeting_id = ? AND track = ? AND lane = 'cut.auto' AND clip_key = ?`,
				).get(meetingId, existingBlock.track, clipKey) as { payload_json: string } | undefined
				const existingDiar = this.stmt(
					`SELECT payload_json FROM meeting_timeline_lanes
					 WHERE meeting_id = ? AND track = ? AND lane = 'acoustic.diar' AND clip_key = ?`,
				).get(meetingId, existingBlock.track, clipKey) as { payload_json: string } | undefined
				const existingEcho = this.stmt(
					`SELECT payload_json FROM meeting_timeline_lanes
					 WHERE meeting_id = ? AND track = ? AND lane = 'take.external' AND clip_key = ?`,
				).get(meetingId, existingBlock.track, `echo-${clipKey}`) as
					{ payload_json: string } | undefined
				const expectedEchoJson = input.suppressedEcho
					? JSON.stringify({
							base: input.autoPlan.base,
							pcm: input.block.pcm,
							pieces: [],
							times: [],
							deleted: true,
						} satisfies AlternateTakeClip)
					: null

				const samePayload =
					existingBlock.track === input.block.track &&
					Number(existingBlock.region) === input.block.region &&
					Number(existingBlock.first_piece) === input.block.first &&
					Number(existingBlock.lo_sample) === input.block.pcm[0] &&
					Number(existingBlock.hi_sample) === input.block.pcm[1] &&
					existingBlock.pieces_json === JSON.stringify(input.block.pieces) &&
					existingBlock.est_json === JSON.stringify(input.block.est) &&
					existingAuto?.payload_json === JSON.stringify(input.autoPlan) &&
					(existingDiar?.payload_json ?? null) ===
						(input.diarSnapshot ? JSON.stringify(input.diarSnapshot) : null) &&
					(existingEcho?.payload_json ?? null) === expectedEchoJson
				if (!samePayload) {
					throw new OpenPlatformConflictError(
						'BLOCK_SEQ_CONFLICT',
						`MediaBlock seq ${input.block.seq} already exists with different payload`,
					)
				}
				const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
					meetingId,
				) as { transcript_revision: number } | undefined
				nextRevision = Number(revRow?.transcript_revision ?? 0)
				return
			}

			this.stmt(
				`INSERT INTO meeting_media_blocks (
					meeting_id, seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				meetingId,
				input.block.seq,
				input.block.track,
				input.block.region,
				input.block.first,
				input.block.pcm[0],
				input.block.pcm[1],
				JSON.stringify(input.block.pieces),
				JSON.stringify(input.block.est),
			)

			const clipKey = `b-${input.block.seq}`
			this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			).run(
				meetingId,
				input.block.track,
				'cut.auto',
				clipKey,
				computeClipBasis({ seq: input.block.seq, base: input.autoPlan.base }),
				JSON.stringify(input.autoPlan),
			)

			if (input.diarSnapshot) {
				this.stmt(
					`INSERT OR REPLACE INTO meeting_timeline_lanes (
						meeting_id, track, lane, clip_key, basis, payload_json
					) VALUES (?, ?, ?, ?, ?, ?)`,
				).run(
					meetingId,
					input.block.track,
					'acoustic.diar',
					clipKey,
					computeClipBasis({ seq: input.block.seq, pcm: input.block.pcm }),
					JSON.stringify(input.diarSnapshot),
				)
			}

			if (input.suppressedEcho) {
				const masked: AlternateTakeClip = {
					base: input.autoPlan.base,
					pcm: input.block.pcm,
					pieces: [],
					times: [],
					deleted: true,
				}
				this.stmt(
					`INSERT OR REPLACE INTO meeting_timeline_lanes (
						meeting_id, track, lane, clip_key, basis, payload_json
					) VALUES (?, ?, ?, ?, ?, ?)`,
				).run(
					meetingId,
					input.block.track,
					'take.external',
					`echo-${clipKey}`,
					computeClipBasis(masked),
					JSON.stringify(masked),
				)
			}

			const maxRow = this.stmt(
				'SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_turns WHERE meeting_id = ?',
			).get(meetingId) as { m: number }
			let rowSeq = Number(maxRow.m)

			const insertTurn = this.stmt(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			const turnsToInsert = input.suppressedEcho ? [] : input.projectedTurns
			for (const turn of turnsToInsert) {
				rowSeq += 1
				insertTurn.run(
					meetingId,
					turn.id,
					rowSeq,
					turn.track,
					turn.speaker,
					turn.at,
					turn.startMs,
					turn.endMs,
					turn.text,
					turn.translation ?? null,
					turn.final ? 1 : 0,
					turn.refined ? 1 : 0,
					turn.overlap ? 1 : 0,
					turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
				)
				nextTurnCount += 1
				committedEntries.push({ seq: rowSeq, turn })
				if (/[a-zA-Z]{4,}/.test(turn.text)) nextHasEn = true
				if (/[\u4e00-\u9fff]/.test(turn.text)) nextHasZh = true
				if (turn.text) nextSnippet = turn.text.slice(0, 90)
			}

			const languages = nextHasEn && nextHasZh ? '中英' : nextHasEn ? 'English' : '中文'
			this.stmt(
				`UPDATE meetings
				 SET snippet = ?, languages = ?, turn_count = ?, transcript_revision = transcript_revision + 1, updated_at = ?
				 WHERE id = ?`,
			).run(nextSnippet, languages, nextTurnCount, new Date().toISOString(), meetingId)

			const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
				meetingId,
			) as { transcript_revision: number } | undefined
			nextRevision = Number(revRow?.transcript_revision ?? 0)

			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
			inserted = true
		})

		if (!inserted) {
			return { revision: nextRevision, turns: [], inserted: false }
		}

		// Commit in-memory live cache strictly AFTER SQLite transaction succeeds
		ctx.turnCount = nextTurnCount
		ctx.hasEn = nextHasEn
		ctx.hasZh = nextHasZh
		ctx.snippet = nextSnippet
		for (const entry of committedEntries) {
			ctx.recentTurns.push(entry.turn)
			if (ctx.recentTurns.length > 24) ctx.recentTurns.shift()
			const trackList = ctx.recentFinalByTrack[entry.turn.track]
			trackList.push(entry)
			if (trackList.length > 8) trackList.shift()
		}

		if (!deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			atomicWriteFileSync(
				join(this.meetingDir(ctx.dirName), 'transcript.md'),
				serializeTranscriptToMarkdown(ctx.title, this.loadAllTurns(meetingId)),
			)
		}

		return { revision: nextRevision, turns: [...input.projectedTurns], inserted: true }
	}

	/**
	 * Atomically admit a batch of immutable Take 0 blocks (live Buffer-to-Batch commits or
	 * post-meeting recovery) in ONE SQLite BEGIN IMMEDIATE transaction with optional
	 * per-block suppressedEcho tombstones and atomic meeting_capture_journal idempotency.
	 */
	admitLiveBlocksBatch(
		meetingId: string,
		entries: ReadonlyArray<{
			block: MediaBlock
			autoPlan: CutPlan
			diarSnapshot?: DiarSnapshot | null
			projectedTurns: readonly TranscriptTurn[]
			suppressedEcho?: boolean
		}>,
		options?: {
			deferDerived?: boolean
			journal?: {
				track: AudioTrack
				region: number
				loSample: number
				hiSample: number
				windowHash: string
				settledToSample: number
				destinationPolicy: 'cloud_allowed' | 'local_only'
			}
		},
	): { revision: number; insertedCount: number; deduplicated?: boolean; turnIds?: string[] } {
		if (entries.length === 0) return { revision: 0, insertedCount: 0 }
		const ctx = this.getLiveTurnContext(meetingId)
		if (!ctx) return { revision: 0, insertedCount: 0 }

		const deferDerived = options?.deferDerived === true
		const journal = options?.journal
		let nextRevision = 0
		let insertedCount = 0
		let deduplicated = false
		let existingTurnIds: string[] | undefined
		let nextTurnCount = ctx.turnCount
		let nextHasEn = ctx.hasEn
		let nextHasZh = ctx.hasZh
		let nextSnippet = ctx.snippet
		const committedEntries: Array<{ seq: number; turn: TranscriptTurn }> = []

		this.transaction(() => {
			if (journal) {
				const prev = this.stmt(
					`SELECT window_hash, outcome, turn_ids_json
					 FROM meeting_capture_journal
					 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
				).get(meetingId, journal.track, journal.region, journal.loSample, journal.hiSample) as
					{ window_hash: string; outcome: string; turn_ids_json: string } | undefined
				if (prev) {
					if (prev.outcome === 'committed' && prev.window_hash === journal.windowHash) {
						deduplicated = true
						try {
							existingTurnIds = JSON.parse(prev.turn_ids_json) as string[]
						} catch {
							existingTurnIds = []
						}
						const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
							meetingId,
						) as { transcript_revision: number } | undefined
						nextRevision = Number(revRow?.transcript_revision ?? 0)
						return
					}
					if (prev.outcome !== 'unresolved') {
						throw new OpenPlatformConflictError(
							'CAPTURE_WINDOW_CONFLICT',
							`Capture journal window [${journal.loSample}, ${journal.hiSample}) already settled as ${prev.outcome} with different hash`,
						)
					}
				}
			}

			const maxRow = this.stmt(
				'SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_turns WHERE meeting_id = ?',
			).get(meetingId) as { m: number }
			let rowSeq = Number(maxRow.m)

			const insertBlock = this.stmt(
				`INSERT INTO meeting_media_blocks (
					meeting_id, seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			const upsertLane = this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			)
			const insertTurn = this.stmt(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)

			let seqStart: number | null = null
			let seqEnd: number | null = null
			const insertedTurnIds: string[] = []

			for (const entry of entries) {
				if (seqStart === null || entry.block.seq < seqStart) seqStart = entry.block.seq
				if (seqEnd === null || entry.block.seq > seqEnd) seqEnd = entry.block.seq
				insertBlock.run(
					meetingId,
					entry.block.seq,
					entry.block.track,
					entry.block.region,
					entry.block.first,
					entry.block.pcm[0],
					entry.block.pcm[1],
					JSON.stringify(entry.block.pieces),
					JSON.stringify(entry.block.est),
				)
				const clipKey = `b-${entry.block.seq}`
				upsertLane.run(
					meetingId,
					entry.block.track,
					'cut.auto',
					clipKey,
					computeClipBasis({ seq: entry.block.seq, base: entry.autoPlan.base }),
					JSON.stringify(entry.autoPlan),
				)
				if (entry.diarSnapshot) {
					upsertLane.run(
						meetingId,
						entry.block.track,
						'acoustic.diar',
						clipKey,
						computeClipBasis({ seq: entry.block.seq, pcm: entry.block.pcm }),
						JSON.stringify(entry.diarSnapshot),
					)
				}
				if (entry.suppressedEcho) {
					const masked: AlternateTakeClip = {
						base: entry.autoPlan.base,
						pcm: entry.block.pcm,
						pieces: [],
						times: [],
						deleted: true,
					}
					upsertLane.run(
						meetingId,
						entry.block.track,
						'take.external',
						`echo-${clipKey}`,
						computeClipBasis(masked),
						JSON.stringify(masked),
					)
				}
				if (!entry.suppressedEcho) {
					for (const turn of entry.projectedTurns) {
						rowSeq += 1
						insertTurn.run(
							meetingId,
							turn.id,
							rowSeq,
							turn.track,
							turn.speaker,
							turn.at,
							turn.startMs,
							turn.endMs,
							turn.text,
							turn.translation ?? null,
							turn.final ? 1 : 0,
							turn.refined ? 1 : 0,
							turn.overlap ? 1 : 0,
							turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
						)
						nextTurnCount += 1
						insertedTurnIds.push(turn.id)
						committedEntries.push({ seq: rowSeq, turn })
						if (/[a-zA-Z]{4,}/.test(turn.text)) nextHasEn = true
						if (/[\u4e00-\u9fff]/.test(turn.text)) nextHasZh = true
						if (turn.text) nextSnippet = turn.text.slice(0, 90)
					}
				}
				insertedCount += 1
			}

			const nowIso = new Date().toISOString()
			if (journal) {
				this.stmt(
					`INSERT INTO meeting_capture_journal (
						meeting_id, track, region, lo_sample, hi_sample, window_hash,
						outcome, settled_to_sample, seq_start, seq_end, turn_ids_json,
						destination_policy, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(meeting_id, track, region, lo_sample, hi_sample) DO UPDATE SET
						window_hash = excluded.window_hash,
						outcome = 'committed',
						settled_to_sample = excluded.settled_to_sample,
						seq_start = excluded.seq_start,
						seq_end = excluded.seq_end,
						turn_ids_json = excluded.turn_ids_json,
						destination_policy = excluded.destination_policy,
						updated_at = excluded.updated_at`,
				).run(
					meetingId,
					journal.track,
					journal.region,
					journal.loSample,
					journal.hiSample,
					journal.windowHash,
					journal.settledToSample,
					seqStart,
					seqEnd,
					JSON.stringify(insertedTurnIds),
					journal.destinationPolicy,
					nowIso,
					nowIso,
				)
			}

			const languages = nextHasEn && nextHasZh ? '中英' : nextHasEn ? 'English' : '中文'
			this.stmt(
				`UPDATE meetings
				 SET snippet = ?, languages = ?, turn_count = ?, transcript_revision = transcript_revision + 1, updated_at = ?
				 WHERE id = ?`,
			).run(nextSnippet, languages, nextTurnCount, nowIso, meetingId)

			const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
				meetingId,
			) as { transcript_revision: number } | undefined
			nextRevision = Number(revRow?.transcript_revision ?? 0)
			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
			existingTurnIds = insertedTurnIds
		})

		if (deduplicated) {
			return {
				revision: nextRevision,
				insertedCount: 0,
				deduplicated: true,
				turnIds: existingTurnIds,
			}
		}

		ctx.turnCount = nextTurnCount
		ctx.hasEn = nextHasEn
		ctx.hasZh = nextHasZh
		ctx.snippet = nextSnippet
		for (const entry of committedEntries) {
			ctx.recentTurns.push(entry.turn)
			if (ctx.recentTurns.length > 24) ctx.recentTurns.shift()
			const trackList = ctx.recentFinalByTrack[entry.turn.track]
			trackList.push(entry)
			if (trackList.length > 8) trackList.shift()
		}

		if (!deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			atomicWriteFileSync(
				join(this.meetingDir(ctx.dirName), 'transcript.md'),
				serializeTranscriptToMarkdown(ctx.title, this.loadAllTurns(meetingId)),
			)
		}
		return { revision: nextRevision, insertedCount, turnIds: existingTurnIds }
	}

	/**
	 * Single-transaction live publisher for Buffer-to-Batch windows:
	 * checks stable windowKey idempotency BEFORE allocating seq/first/turnId,
	 * materializes planned blocks + frozen cut.auto + optional echo mask + composeTimeline turns,
	 * and records meeting_capture_journal atomically in the same BEGIN IMMEDIATE transaction.
	 */
	publishLiveBatchWindow(
		meetingId: string,
		input: {
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			windowHash: string
			settledToSample: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
			calibrationStatus?: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
			owner?: 'realtime_take0' | 'batch'
			plans: readonly PlannedBlockCommit[]
			diarSnapshot?: DiarSnapshot | null
			deferDerived?: boolean
			insertChronologically?: boolean
			resolveSpeaker?: (info: {
				track: AudioTrack
				voice: string | null
				speakerOverride?: string
			}) => string
			isEchoBlock?: (info: {
				track: AudioTrack
				text: string
				startMs: number
				endMs: number
			}) => boolean
		},
	): {
		revision: number
		insertedCount: number
		deduplicated: boolean
		seqStart: number | null
		seqEnd: number | null
		turnIds: string[]
		committedTurns: TranscriptTurn[]
		admittedRows: Array<{
			turnId: string
			blockSeq: number
			track: AudioTrack
			region: number
			base: [number, number]
			pcm: SampleSpan
			speaker: string
			voice: string | null
			take0Text: string
		}>
		suppressedEchoTexts: string[]
	} {
		const ctx = this.getLiveTurnContext(meetingId)
		if (!ctx || input.plans.length === 0) {
			return {
				revision: 0,
				insertedCount: 0,
				deduplicated: false,
				seqStart: null,
				seqEnd: null,
				turnIds: [],
				committedTurns: [],
				admittedRows: [],
				suppressedEchoTexts: [],
			}
		}

		const deferDerived = input.deferDerived === true
		const calibrationStatus = input.calibrationStatus ?? 'done'
		const owner = input.owner ?? 'batch'
		let nextRevision = 0
		let insertedCount = 0
		let deduplicated = false
		let seqStart: number | null = null
		let seqEnd: number | null = null
		let resultTurnIds: string[] = []
		const committedEntries: Array<{ seq: number; turn: TranscriptTurn }> = []
		const admittedRows: Array<{
			turnId: string
			blockSeq: number
			track: AudioTrack
			region: number
			base: [number, number]
			pcm: SampleSpan
			speaker: string
			voice: string | null
			take0Text: string
		}> = []
		const suppressedEchoTexts: string[] = []
		let nextTurnCount = ctx.turnCount
		let nextHasEn = ctx.hasEn
		let nextHasZh = ctx.hasZh
		let nextSnippet = ctx.snippet

		const clipDiarToSpan = (diar: DiarSnapshot, pcm: SampleSpan): DiarSnapshot => {
			const [wLo, wHi] = pcm
			const covered: SampleSpan[] = []
			for (const [lo, hi] of diar.covered) {
				const cLo = Math.max(wLo, lo)
				const cHi = Math.min(wHi, hi)
				if (cHi > cLo) covered.push([cLo, cHi])
			}
			const activity: DiarSnapshot['activity'] = []
			const referenced = new Set<string>()
			for (const [lo, hi, run] of diar.activity) {
				const aLo = Math.max(wLo, lo)
				const aHi = Math.min(wHi, hi)
				if (aHi > aLo) {
					activity.push([aLo, aHi, run])
					referenced.add(run)
				}
			}
			const assignments: DiarSnapshot['assignments'] = []
			for (const [run, voice] of diar.assignments) {
				if (referenced.has(run)) assignments.push([run, voice])
			}
			return { covered, activity, assignments }
		}

		this.transaction(() => {
			const prev = this.stmt(
				`SELECT window_hash, outcome, seq_start, seq_end, turn_ids_json
				 FROM meeting_capture_journal
				 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
			).get(meetingId, input.track, input.region, input.loSample, input.hiSample) as
				| {
						window_hash: string
						outcome: string
						seq_start: number | null
						seq_end: number | null
						turn_ids_json: string
				  }
				| undefined
			if (prev) {
				if (prev.outcome === 'committed' && prev.window_hash === input.windowHash) {
					deduplicated = true
					seqStart = prev.seq_start !== null ? Number(prev.seq_start) : null
					seqEnd = prev.seq_end !== null ? Number(prev.seq_end) : null
					try {
						resultTurnIds = JSON.parse(prev.turn_ids_json) as string[]
					} catch {
						resultTurnIds = []
					}
					const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
						meetingId,
					) as { transcript_revision: number } | undefined
					nextRevision = Number(revRow?.transcript_revision ?? 0)
					return
				}
				if (prev.outcome !== 'unresolved') {
					throw new OpenPlatformConflictError(
						'CAPTURE_WINDOW_CONFLICT',
						`Capture journal window [${input.loSample}, ${input.hiSample}) already settled as ${prev.outcome} with different hash`,
					)
				}
			}

			// Enforce strict non-overlapping ownership across distinct intervals on the same (track, region)
			if (input.hiSample > input.loSample) {
				const overlapRow = this.stmt(
					`SELECT lo_sample, hi_sample, outcome
					 FROM meeting_capture_journal
					 WHERE meeting_id = ? AND track = ? AND region = ?
					   AND hi_sample > lo_sample
					   AND NOT (lo_sample = ? AND hi_sample = ?)
					   AND lo_sample < ? AND hi_sample > ?
					 LIMIT 1`,
				).get(
					meetingId,
					input.track,
					input.region,
					input.loSample,
					input.hiSample,
					input.hiSample,
					input.loSample,
				) as { lo_sample: number; hi_sample: number; outcome: string } | undefined
				if (overlapRow) {
					throw new OpenPlatformConflictError(
						'CAPTURE_WINDOW_OVERLAP',
						`Capture journal window [${input.loSample}, ${input.hiSample}) overlaps existing [${overlapRow.lo_sample}, ${overlapRow.hi_sample}) (${overlapRow.outcome})`,
					)
				}
			}

			const maxBlockRow = this.stmt(
				'SELECT COALESCE(MAX(seq), 0) AS m FROM meeting_media_blocks WHERE meeting_id = ?',
			).get(meetingId) as { m: number }
			let currentMaxBlockSeq = Number(maxBlockRow.m)
			const hadExistingBlocks = currentMaxBlockSeq > 0
			let anyChronologicalInsert = false

			const nextPieceRow = this.stmt(
				`SELECT COALESCE(MAX(first_piece + json_array_length(pieces_json)), 0) AS m
				 FROM meeting_media_blocks
				 WHERE meeting_id = ? AND track = ?`,
			).get(meetingId, input.track) as { m: number }
			let trackNextPiece = Number(nextPieceRow.m)

			const maxRow = this.stmt(
				'SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_turns WHERE meeting_id = ?',
			).get(meetingId) as { m: number }
			let rowSeq = Number(maxRow.m)

			const maxIdRow = this.stmt(
				`SELECT COALESCE(MAX(CAST(SUBSTR(id, 3) AS INTEGER)), 0) AS m
				 FROM transcript_turns
				 WHERE meeting_id = ? AND id GLOB 't-[0-9]*'`,
			).get(meetingId) as { m: number }
			const maxJournalIdRow = this.stmt(
				`SELECT COALESCE(MAX(CAST(SUBSTR(j.value, 3) AS INTEGER)), 0) AS m
				 FROM meeting_capture_journal cj, json_each(cj.turn_ids_json) j
				 WHERE cj.meeting_id = ? AND j.value GLOB 't-[0-9]*'`,
			).get(meetingId) as { m: number }
			let turnIdCounter = Math.max(
				rowSeq,
				currentMaxBlockSeq,
				Number(maxIdRow.m),
				Number(maxJournalIdRow.m),
			)
			const allocateTurnId = () => `t-${String(++turnIdCounter).padStart(3, '0')}`

			const insertBlock = this.stmt(
				`INSERT INTO meeting_media_blocks (
					meeting_id, seq, track, region, first_piece, lo_sample, hi_sample, pieces_json, est_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			const upsertLane = this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			)
			const insertTurn = this.stmt(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)

			const shiftExistingBlockSeqsFrom = (insertSeq: number): void => {
				this.stmt(
					'UPDATE meeting_media_blocks SET seq = -(seq + 1) WHERE meeting_id = ? AND seq >= ?',
				).run(meetingId, insertSeq)
				this.stmt(
					'UPDATE meeting_media_blocks SET seq = -seq WHERE meeting_id = ? AND seq < 0',
				).run(meetingId)
				this.stmt(
					`UPDATE meeting_capture_journal
					 SET seq_start = CASE WHEN seq_start >= ? THEN seq_start + 1 ELSE seq_start END,
					     seq_end = CASE WHEN seq_end >= ? THEN seq_end + 1 ELSE seq_end END
					 WHERE meeting_id = ? AND (seq_start >= ? OR seq_end >= ?)`,
				).run(insertSeq, insertSeq, meetingId, insertSeq, insertSeq)
				const takeLaneRows = this.stmt(
					`SELECT track, lane, clip_key, payload_json
					 FROM meeting_timeline_lanes
					 WHERE meeting_id = ? AND lane IN ('take.asr', 'take.external')`,
				).all(meetingId) as Array<{
					track: AudioTrack
					lane: 'take.asr' | 'take.external'
					clip_key: string
					payload_json: string
				}>
				for (const tr of takeLaneRows) {
					try {
						const parsed = JSON.parse(tr.payload_json) as AlternateTakeClip
						if (!parsed.turns || parsed.turns.length === 0) continue
						let mutated = false
						const nextTurns = parsed.turns.map((tt) => {
							if (typeof tt.pubSeq === 'number' && tt.pubSeq >= insertSeq) {
								mutated = true
								return { ...tt, pubSeq: tt.pubSeq + 1 }
							}
							return tt
						})
						if (mutated) {
							const nextTake: AlternateTakeClip = { ...parsed, turns: nextTurns }
							upsertLane.run(
								meetingId,
								tr.track,
								tr.lane,
								tr.clip_key,
								computeClipBasis(nextTake),
								JSON.stringify(nextTake),
							)
						}
					} catch {
						// ignore malformed take payload
					}
				}
				currentMaxBlockSeq += 1
			}

			const findInsertBlockSeqForPlan = (planLoSample: number): number | null => {
				if (!hadExistingBlocks && currentMaxBlockSeq === 0) return null
				if (input.insertChronologically) {
					const r = this.stmt(
						`SELECT MIN(seq) AS s FROM meeting_media_blocks
						 WHERE meeting_id = ? AND region = ? AND lo_sample > ?`,
					).get(meetingId, input.region, planLoSample) as { s: number | null } | undefined
					return r?.s !== null && r?.s !== undefined ? Number(r.s) : null
				}
				const sameTrack = this.stmt(
					`SELECT MIN(seq) AS s FROM meeting_media_blocks
					 WHERE meeting_id = ? AND region = ? AND track = ? AND lo_sample > ?`,
				).get(meetingId, input.region, input.track, planLoSample) as
					{ s: number | null } | undefined
				const crossTrack = this.stmt(
					`SELECT MIN(seq) AS s FROM meeting_media_blocks
					 WHERE meeting_id = ? AND region = ? AND lo_sample > ? AND lo_sample <= ?`,
				).get(meetingId, input.region, planLoSample, planLoSample + 120 * TIMELINE_SAMPLE_RATE) as
					{ s: number | null } | undefined
				const candidates = [sameTrack?.s, crossTrack?.s].filter(
					(v): v is number => v !== null && v !== undefined,
				)
				return candidates.length > 0 ? Math.min(...candidates.map(Number)) : null
			}

			const insertedTurnIds: string[] = []
			const pendingTurnInserts: Array<{
				turn: TranscriptTurn
				blockSeq: number
				track: AudioTrack
				region: number
				rowBase: [number, number]
				voice: string | null
			}> = []
			for (const plan of input.plans) {
				const insertAtSeq = findInsertBlockSeqForPlan(plan.pcm[0])
				let seq: number
				let insertedPlanChronologically = false
				if (insertAtSeq !== null && insertAtSeq <= currentMaxBlockSeq) {
					shiftExistingBlockSeqsFrom(insertAtSeq)
					for (const prev of pendingTurnInserts) {
						if (prev.blockSeq >= insertAtSeq) prev.blockSeq += 1
					}
					if (seqStart !== null && seqStart >= insertAtSeq) seqStart += 1
					if (seqEnd !== null && seqEnd >= insertAtSeq) seqEnd += 1
					seq = insertAtSeq
					insertedPlanChronologically = true
					anyChronologicalInsert = true
				} else {
					seq = ++currentMaxBlockSeq
				}
				const firstPiece = trackNextPiece
				trackNextPiece += plan.pieces.length
				if (seqStart === null || seq < seqStart) seqStart = seq
				if (seqEnd === null || seq > seqEnd) seqEnd = seq

				const { block, autoPlan } = materializePlannedBlock({
					plan,
					seq,
					firstPiece,
					allocateTurnId,
				})
				const resolvedAutoPlan: CutPlan = {
					base: autoPlan.base,
					starts: autoPlan.starts.map((st) => {
						const resolved = input.resolveSpeaker
							? input.resolveSpeaker({
									track: plan.track,
									voice: st.voice,
									speakerOverride: st.speakerOverride,
								})
							: st.speakerOverride?.trim() ||
								st.voice?.trim() ||
								(plan.track === 'mic' ? '我' : '远端')
						const defaultRendered = st.voice?.trim() || (plan.track === 'mic' ? '我' : '远端')
						return resolved !== defaultRendered ? { ...st, speakerOverride: resolved } : st
					}),
				}

				const rawText = block.pieces.join('').trim()
				const startMs = Math.floor((block.pcm[0] * 1000) / TIMELINE_SAMPLE_RATE)
				const endMs = Math.ceil((block.pcm[1] * 1000) / TIMELINE_SAMPLE_RATE)
				const suppressedEcho =
					input.isEchoBlock?.({ track: plan.track, text: rawText, startMs, endMs }) === true

				insertBlock.run(
					meetingId,
					block.seq,
					block.track,
					block.region,
					block.first,
					block.pcm[0],
					block.pcm[1],
					JSON.stringify(block.pieces),
					JSON.stringify(block.est),
				)
				const clipKey =
					insertedPlanChronologically || anyChronologicalInsert || input.insertChronologically
						? `b-f${block.first}`
						: `b-${block.seq}`
				upsertLane.run(
					meetingId,
					block.track,
					'cut.auto',
					clipKey,
					computeClipBasis({ seq: block.seq, base: resolvedAutoPlan.base }),
					JSON.stringify(resolvedAutoPlan),
				)
				if (input.diarSnapshot) {
					const blockDiar = clipDiarToSpan(input.diarSnapshot, block.pcm)
					upsertLane.run(
						meetingId,
						block.track,
						'acoustic.diar',
						clipKey,
						computeClipBasis({ seq: block.seq, pcm: block.pcm }),
						JSON.stringify(blockDiar),
					)
				}
				if (suppressedEcho) {
					suppressedEchoTexts.push(rawText)
					const masked: AlternateTakeClip = {
						base: resolvedAutoPlan.base,
						pcm: block.pcm,
						pieces: [],
						times: [],
						deleted: true,
					}
					upsertLane.run(
						meetingId,
						block.track,
						'take.external',
						`echo-${clipKey}`,
						computeClipBasis(masked),
						JSON.stringify(masked),
					)
				} else {
					const projectedTurns = composeTimeline(
						[block],
						[
							{
								track: block.track,
								kind: 'cut.auto',
								key: clipKey,
								basis: computeClipBasis({ seq: block.seq, base: resolvedAutoPlan.base }),
								value: resolvedAutoPlan,
							},
						],
					)
					for (let tIdx = 0; tIdx < projectedTurns.length; tIdx++) {
						const turn = projectedTurns[tIdx]!
						const st = resolvedAutoPlan.starts[tIdx]
						const stNext = resolvedAutoPlan.starts[tIdx + 1]
						const rowBase: [number, number] = st
							? [st.at, stNext ? stNext.at : resolvedAutoPlan.base[1]]
							: [resolvedAutoPlan.base[0], resolvedAutoPlan.base[1]]
						pendingTurnInserts.push({
							turn,
							blockSeq: block.seq,
							track: block.track,
							region: block.region,
							rowBase,
							voice: st?.voice ?? null,
						})
					}
				}
				insertedCount += 1
			}

			if (pendingTurnInserts.length > 0) {
				if (anyChronologicalInsert && rowSeq > 0) {
					const existingTurns = this.loadAllTurns(meetingId)
					this.reconcileGlobalTakePubSeqsInTx(meetingId)
					const projected = this.composeProjectedTurnsInTx(meetingId, [
						...existingTurns,
						...pendingTurnInserts.map((p) => p.turn),
					])
					this.stmt('DELETE FROM transcript_turns WHERE meeting_id = ?').run(meetingId)
					const seqById = new Map<string, number>()
					for (let idx = 0; idx < projected.length; idx++) {
						const pt = projected[idx]!
						const seq = idx + 1
						seqById.set(pt.id, seq)
						insertTurn.run(
							meetingId,
							pt.id,
							seq,
							pt.track,
							pt.speaker,
							pt.at,
							pt.startMs,
							pt.endMs,
							pt.text,
							pt.translation ?? null,
							pt.final ? 1 : 0,
							pt.refined ? 1 : 0,
							pt.overlap ? 1 : 0,
							pt.paralinguistics ? JSON.stringify(pt.paralinguistics) : null,
						)
						if (/[a-zA-Z]{4,}/.test(pt.text)) nextHasEn = true
						if (/[\u4e00-\u9fff]/.test(pt.text)) nextHasZh = true
					}
					nextTurnCount = projected.length
					const lastProj = projected[projected.length - 1]
					if (lastProj?.text) nextSnippet = lastProj.text.slice(0, 90)
					for (const item of pendingTurnInserts) {
						const {
							turn,
							blockSeq: itemBlockSeq,
							track: itemTrack,
							region: itemRegion,
							rowBase,
							voice,
						} = item
						const assignedSeq = seqById.get(turn.id) ?? nextTurnCount
						insertedTurnIds.push(turn.id)
						committedEntries.push({ seq: assignedSeq, turn })
						admittedRows.push({
							turnId: turn.id,
							blockSeq: itemBlockSeq,
							track: itemTrack,
							region: itemRegion,
							base: rowBase,
							pcm: [
								Math.round((turn.startMs * TIMELINE_SAMPLE_RATE) / 1000),
								Math.max(
									Math.round((turn.startMs * TIMELINE_SAMPLE_RATE) / 1000) + 1,
									Math.round((turn.endMs * TIMELINE_SAMPLE_RATE) / 1000),
								),
							],
							speaker: turn.speaker,
							voice,
							take0Text: turn.text,
						})
					}
				} else {
					for (const item of pendingTurnInserts) {
						const {
							turn,
							blockSeq: itemBlockSeq,
							track: itemTrack,
							region: itemRegion,
							rowBase,
							voice,
						} = item
						rowSeq += 1
						insertTurn.run(
							meetingId,
							turn.id,
							rowSeq,
							turn.track,
							turn.speaker,
							turn.at,
							turn.startMs,
							turn.endMs,
							turn.text,
							turn.translation ?? null,
							turn.final ? 1 : 0,
							turn.refined ? 1 : 0,
							turn.overlap ? 1 : 0,
							turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
						)
						nextTurnCount += 1
						insertedTurnIds.push(turn.id)
						committedEntries.push({ seq: rowSeq, turn })
						admittedRows.push({
							turnId: turn.id,
							blockSeq: itemBlockSeq,
							track: itemTrack,
							region: itemRegion,
							base: rowBase,
							pcm: [
								Math.round((turn.startMs * TIMELINE_SAMPLE_RATE) / 1000),
								Math.max(
									Math.round((turn.startMs * TIMELINE_SAMPLE_RATE) / 1000) + 1,
									Math.round((turn.endMs * TIMELINE_SAMPLE_RATE) / 1000),
								),
							],
							speaker: turn.speaker,
							voice,
							take0Text: turn.text,
						})
						if (/[a-zA-Z]{4,}/.test(turn.text)) nextHasEn = true
						if (/[\u4e00-\u9fff]/.test(turn.text)) nextHasZh = true
						if (turn.text) nextSnippet = turn.text.slice(0, 90)
					}
				}
			}

			const effectiveCalibrationStatus =
				insertedTurnIds.length === 0 && calibrationStatus === 'pending' ? 'done' : calibrationStatus
			const nowIso = new Date().toISOString()
			this.stmt(
				`INSERT INTO meeting_capture_journal (
					meeting_id, track, region, lo_sample, hi_sample, window_hash,
					outcome, settled_to_sample, seq_start, seq_end, turn_ids_json,
					destination_policy, calibration_status, retry_count, owner, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
				ON CONFLICT(meeting_id, track, region, lo_sample, hi_sample) DO UPDATE SET
					window_hash = excluded.window_hash,
					outcome = 'committed',
					settled_to_sample = excluded.settled_to_sample,
					seq_start = excluded.seq_start,
					seq_end = excluded.seq_end,
					turn_ids_json = excluded.turn_ids_json,
					destination_policy = excluded.destination_policy,
					calibration_status = excluded.calibration_status,
					owner = excluded.owner,
					updated_at = excluded.updated_at`,
			).run(
				meetingId,
				input.track,
				input.region,
				input.loSample,
				input.hiSample,
				input.windowHash,
				input.settledToSample,
				seqStart,
				seqEnd,
				JSON.stringify(insertedTurnIds),
				input.destinationPolicy,
				effectiveCalibrationStatus,
				owner,
				nowIso,
				nowIso,
			)

			const languages = nextHasEn && nextHasZh ? '中英' : nextHasEn ? 'English' : '中文'
			this.stmt(
				`UPDATE meetings
				 SET snippet = ?, languages = ?, turn_count = ?, transcript_revision = transcript_revision + 1, updated_at = ?
				 WHERE id = ?`,
			).run(nextSnippet, languages, nextTurnCount, nowIso, meetingId)

			const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
				meetingId,
			) as { transcript_revision: number } | undefined
			nextRevision = Number(revRow?.transcript_revision ?? 0)
			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
			resultTurnIds = insertedTurnIds
		})

		if (deduplicated) {
			return {
				revision: nextRevision,
				insertedCount: 0,
				deduplicated: true,
				seqStart,
				seqEnd,
				turnIds: resultTurnIds,
				committedTurns: [],
				admittedRows: [],
				suppressedEchoTexts: [],
			}
		}

		ctx.turnCount = nextTurnCount
		ctx.hasEn = nextHasEn
		ctx.hasZh = nextHasZh
		ctx.snippet = nextSnippet
		for (const entry of committedEntries) {
			ctx.recentTurns.push(entry.turn)
			if (ctx.recentTurns.length > 24) ctx.recentTurns.shift()
			const trackList = ctx.recentFinalByTrack[entry.turn.track]
			trackList.push(entry)
			if (trackList.length > 8) trackList.shift()
		}

		if (!deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			atomicWriteFileSync(
				join(this.meetingDir(ctx.dirName), 'transcript.md'),
				serializeTranscriptToMarkdown(ctx.title, this.loadAllTurns(meetingId)),
			)
		}

		return {
			revision: nextRevision,
			insertedCount,
			deduplicated: false,
			seqStart,
			seqEnd,
			turnIds: resultTurnIds,
			committedTurns: committedEntries.map((e) => e.turn),
			admittedRows,
			suppressedEchoTexts,
		}
	}

	/**
	 * Record a zero-block capture journal outcome (silence, muted, or unresolved gap)
	 * atomically inside SQLite with idempotency, non-overlapping ownership, and Fail-Closed protection.
	 */
	recordCaptureJournalOutcome(
		meetingId: string,
		entry: {
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			windowHash: string
			outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
			settledToSample: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
			calibrationStatus?: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
			owner?: 'realtime_take0' | 'batch' | 'silence' | 'muted' | 'unresolved'
		},
	): { deduplicated: boolean } {
		let deduplicated = false
		this.transaction(() => {
			const prev = this.stmt(
				`SELECT window_hash, outcome
				 FROM meeting_capture_journal
				 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
			).get(meetingId, entry.track, entry.region, entry.loSample, entry.hiSample) as
				{ window_hash: string; outcome: string } | undefined
			if (prev) {
				if (prev.outcome === entry.outcome && prev.window_hash === entry.windowHash) {
					deduplicated = true
					return
				}
				if (prev.outcome !== 'unresolved') {
					throw new OpenPlatformConflictError(
						'CAPTURE_WINDOW_CONFLICT',
						`Capture journal window [${entry.loSample}, ${entry.hiSample}) already finalized as ${prev.outcome}`,
					)
				}
			}
			if (entry.hiSample > entry.loSample) {
				const overlapRow = this.stmt(
					`SELECT lo_sample, hi_sample, outcome
					 FROM meeting_capture_journal
					 WHERE meeting_id = ? AND track = ? AND region = ?
					   AND hi_sample > lo_sample
					   AND NOT (lo_sample = ? AND hi_sample = ?)
					   AND lo_sample < ? AND hi_sample > ?
					 LIMIT 1`,
				).get(
					meetingId,
					entry.track,
					entry.region,
					entry.loSample,
					entry.hiSample,
					entry.hiSample,
					entry.loSample,
				) as { lo_sample: number; hi_sample: number; outcome: string } | undefined
				if (overlapRow) {
					throw new OpenPlatformConflictError(
						'CAPTURE_WINDOW_OVERLAP',
						`Capture journal window [${entry.loSample}, ${entry.hiSample}) overlaps existing [${overlapRow.lo_sample}, ${overlapRow.hi_sample}) (${overlapRow.outcome})`,
					)
				}
			}
			const nowIso = new Date().toISOString()
			const owner =
				entry.owner ??
				(entry.outcome === 'committed'
					? 'realtime_take0'
					: entry.outcome === 'silence'
						? 'silence'
						: entry.outcome === 'muted'
							? 'muted'
							: 'unresolved')
			const calibrationStatus = entry.calibrationStatus ?? 'done'
			this.stmt(
				`INSERT INTO meeting_capture_journal (
					meeting_id, track, region, lo_sample, hi_sample, window_hash,
					outcome, settled_to_sample, seq_start, seq_end, turn_ids_json,
					destination_policy, calibration_status, retry_count, owner, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, ?, 0, ?, ?, ?)
				ON CONFLICT(meeting_id, track, region, lo_sample, hi_sample) DO UPDATE SET
					window_hash = excluded.window_hash,
					outcome = excluded.outcome,
					settled_to_sample = excluded.settled_to_sample,
					destination_policy = excluded.destination_policy,
					calibration_status = excluded.calibration_status,
					owner = excluded.owner,
					updated_at = excluded.updated_at`,
			).run(
				meetingId,
				entry.track,
				entry.region,
				entry.loSample,
				entry.hiSample,
				entry.windowHash,
				entry.outcome,
				entry.settledToSample,
				entry.destinationPolicy,
				calibrationStatus,
				owner,
				nowIso,
				nowIso,
			)
		})
		return { deduplicated }
	}

	/**
	 * Load authoritative per-track capture progress (strictly contiguous settled prefix from 0),
	 * unresolved gaps, pending async calibrations, and persisted destination policy.
	 */
	getCaptureJournalState(meetingId: string): {
		settledThrough: Record<AudioTrack, number>
		allSpansByTrack: Record<AudioTrack, SampleSpan[]>
		unresolved: Array<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
		}>
		pendingCalibration: Array<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			turnIds: string[]
			calibrationStatus: 'pending' | 'retrying' | 'failed'
			retryCount: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
		}>
		hasUnresolved: boolean
		hasPendingCalibration: boolean
		hasLocalOnlyPolicy: boolean
		hasAnyRecord: boolean
	} {
		const rows = this.stmt(
			`SELECT track, region, lo_sample, hi_sample, outcome, settled_to_sample,
				turn_ids_json, destination_policy, calibration_status, retry_count
			 FROM meeting_capture_journal
			 WHERE meeting_id = ?
			 ORDER BY track ASC, lo_sample ASC, hi_sample ASC`,
		).all(meetingId) as Array<{
			track: AudioTrack
			region: number
			lo_sample: number
			hi_sample: number
			outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
			settled_to_sample: number
			turn_ids_json: string
			destination_policy: 'cloud_allowed' | 'local_only'
			calibration_status: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
			retry_count: number
		}>
		const settledThrough: Record<AudioTrack, number> = { mic: 0, remote: 0 }
		const trackSpans: Record<AudioTrack, Array<[number, number]>> = { mic: [], remote: [] }
		const unresolved: Array<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
		}> = []
		const pendingCalibration: Array<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
			turnIds: string[]
			calibrationStatus: 'pending' | 'retrying' | 'failed'
			retryCount: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
		}> = []
		let hasLocalOnlyPolicy = false
		for (const r of rows) {
			const lo = Number(r.lo_sample)
			const hi = Math.max(lo, Number(r.hi_sample), Number(r.settled_to_sample))
			if (hi > lo) {
				trackSpans[r.track].push([lo, hi])
			}
			if (r.outcome === 'unresolved') {
				unresolved.push({
					track: r.track,
					region: Number(r.region),
					loSample: lo,
					hiSample: Number(r.hi_sample),
					destinationPolicy: r.destination_policy,
				})
			}
			if (
				r.outcome === 'committed' &&
				(r.calibration_status === 'pending' ||
					r.calibration_status === 'retrying' ||
					r.calibration_status === 'failed')
			) {
				let turnIds: string[]
				try {
					turnIds = JSON.parse(r.turn_ids_json) as string[]
				} catch {
					turnIds = []
				}
				pendingCalibration.push({
					track: r.track,
					region: Number(r.region),
					loSample: lo,
					hiSample: Number(r.hi_sample),
					turnIds,
					calibrationStatus: r.calibration_status,
					retryCount: Number(r.retry_count ?? 0),
					destinationPolicy: r.destination_policy,
				})
			}
			if (r.destination_policy === 'local_only') {
				hasLocalOnlyPolicy = true
			}
		}

		// Compute strictly contiguous covered prefix from sample 0 (never jump over an unaccounted gap)
		for (const tr of ['mic', 'remote'] as const) {
			const sorted = trackSpans[tr].sort((a, b) => a[0] - b[0] || a[1] - b[1])
			let cursor = 0
			for (const [lo, hi] of sorted) {
				if (lo > cursor) break
				if (hi > cursor) cursor = hi
			}
			settledThrough[tr] = cursor
		}

		return {
			settledThrough,
			allSpansByTrack: trackSpans,
			unresolved,
			pendingCalibration,
			hasUnresolved: unresolved.length > 0,
			hasPendingCalibration: pendingCalibration.length > 0,
			hasLocalOnlyPolicy,
			hasAnyRecord: rows.length > 0,
		}
	}

	/**
	 * Atomically stamps `audioDestinationPolicy: 'local_only'` into the meeting's metadata JSON.
	 * Immediately anchors `hasMeetingLocalOnlyPolicy(meetingId) === true` across all live and post-restart paths.
	 */
	markMeetingLocalOnlyPolicy(meetingId: string): void {
		const row = this.stmt('SELECT metadata_json FROM meetings WHERE id = ?').get(meetingId) as
			{ metadata_json?: string | null } | undefined
		if (!row) return
		let meta: Record<string, unknown> = {}
		if (row.metadata_json) {
			try {
				const parsed = JSON.parse(row.metadata_json) as unknown
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					meta = parsed as Record<string, unknown>
				}
			} catch {
				meta = {}
			}
		}
		if (meta.audioDestinationPolicy === 'local_only') return
		meta.audioDestinationPolicy = 'local_only'
		this.stmt('UPDATE meetings SET metadata_json = ?, updated_at = ? WHERE id = ?').run(
			JSON.stringify(meta),
			new Date().toISOString(),
			meetingId,
		)
	}

	/**
	 * Policy query ONLY: returns true if this meeting is locked to `local_only` via metadata or journal.
	 * Separate from positive cloud audio egress authorization (`isCloudAudioAllowedForMeeting`).
	 */
	hasMeetingLocalOnlyPolicy(meetingId: string): boolean {
		const blocked = this.stmt(
			`SELECT 1 AS blocked FROM meeting_capture_journal
			 WHERE meeting_id = ? AND destination_policy = 'local_only'
			 LIMIT 1`,
		).get(meetingId) as { blocked?: number } | undefined
		if (blocked?.blocked) return true

		const metaRow = this.stmt('SELECT metadata_json FROM meetings WHERE id = ?').get(meetingId) as
			{ metadata_json?: string | null } | undefined
		if (metaRow?.metadata_json) {
			try {
				const meta = JSON.parse(metaRow.metadata_json) as Record<string, unknown>
				if (meta.audioDestinationPolicy === 'local_only') return true
			} catch {
				// ignore malformed metadata JSON
			}
		}
		return false
	}

	/**
	 * Strict fail-closed positive cloud audio egress authorization:
	 * - Always denies if `hasMeetingLocalOnlyPolicy(meetingId)` is true.
	 * - Whenever `options.track` is specified (actual audio egress), REQUIRES positive contiguous
	 *   `cloud_allowed` journal coverage over the entire physical span `[loSample, hiSample)` / `wavSamples`
	 *   (or `[0, max(asset.samples, maxHi))` with zero gaps and zero unresolved rows for M4A-only egress).
	 * - Unjournaled tracks/meetings ALWAYS fail closed when `options.track` or `requirePositiveJournal` is set.
	 */
	isCloudAudioAllowedForMeeting(
		meetingId: string,
		options?: {
			track?: AudioTrack
			loSample?: number
			hiSample?: number
			wavSamples?: number
			requirePositiveJournal?: boolean
			requireTrackAuthorization?: boolean
			/** Narrow escape hatch ONLY for explicitly authorized unresolved-gap recovery. */
			allowUnresolvedRecovery?: boolean
		},
	): boolean {
		if (this.hasMeetingLocalOnlyPolicy(meetingId)) return false

		// Meeting-level policy check without a specific track (e.g. live session policy inheritance)
		if (!options?.track) {
			if (options?.requirePositiveJournal) {
				const hasAllowed = this.stmt(
					`SELECT 1 AS ok FROM meeting_capture_journal
					 WHERE meeting_id = ? AND destination_policy = 'cloud_allowed' LIMIT 1`,
				).get(meetingId)
				return Boolean(hasAllowed)
			}
			return true
		}

		const rows = this.stmt(
			`SELECT lo_sample, hi_sample, outcome, destination_policy
			 FROM meeting_capture_journal
			 WHERE meeting_id = ? AND track = ? AND hi_sample > lo_sample
			 ORDER BY lo_sample ASC, hi_sample ASC`,
		).all(meetingId, options.track) as Array<{
			lo_sample: number
			hi_sample: number
			outcome: 'committed' | 'silence' | 'muted' | 'unresolved'
			destination_policy: 'cloud_allowed' | 'local_only'
		}>

		if (rows.length === 0) {
			return false
		}

		const allowUnresolved = Boolean(options.allowUnresolvedRecovery)
		const hasSpan = options.hiSample !== undefined || options.wavSamples !== undefined
		let checkLo: number
		let checkHi: number
		if (hasSpan) {
			checkLo = Math.max(0, Math.round(options.loSample ?? 0))
			checkHi = Math.max(checkLo, Math.round(options.hiSample ?? options.wavSamples ?? 0))
			if (checkHi <= checkLo) {
				return rows.every(
					(r) =>
						r.destination_policy === 'cloud_allowed' &&
						(allowUnresolved || r.outcome !== 'unresolved'),
				)
			}
		} else {
			if (
				rows.some(
					(r) =>
						r.destination_policy !== 'cloud_allowed' ||
						(!allowUnresolved && r.outcome === 'unresolved'),
				)
			) {
				return false
			}
			let maxRowHi = 0
			for (const r of rows) {
				if (Number(r.hi_sample) > maxRowHi) maxRowHi = Number(r.hi_sample)
			}
			let assetSamples = 0
			const assetRow = this.stmt(
				`SELECT payload_json FROM meeting_timeline_lanes
				 WHERE meeting_id = ? AND track = ? AND lane = 'asset'
				 LIMIT 1`,
			).get(meetingId, options.track) as { payload_json?: string } | undefined
			if (assetRow?.payload_json) {
				try {
					const asset = JSON.parse(assetRow.payload_json) as { samples?: number }
					if (typeof asset.samples === 'number' && Number.isFinite(asset.samples)) {
						assetSamples = Math.max(0, Math.round(asset.samples))
					}
				} catch {
					// ignore malformed asset JSON
				}
			}
			checkLo = 0
			checkHi = Math.max(maxRowHi, assetSamples)
			if (checkHi <= 0) return false
		}

		let covered = checkLo
		for (const r of rows) {
			const rLo = Number(r.lo_sample)
			const rHi = Number(r.hi_sample)
			const intersects = rLo < checkHi && rHi > checkLo
			if (r.destination_policy !== 'cloud_allowed') {
				if (intersects) return false
				continue
			}
			if (!allowUnresolved && r.outcome === 'unresolved') {
				if (intersects) return false
				continue
			}
			if (rHi <= covered) continue
			if (rLo > covered) return false
			covered = Math.max(covered, rHi)
			if (covered >= checkHi) break
		}
		return covered >= checkHi
	}

	/**
	 * Atomically split an existing `unresolved` journal row `[gapLo, gapHi)` into `[gapLo, resolvedHi)`
	 * and `[resolvedHi, gapHi)` so partial recovery NEVER erases an unrecognized voiced tail.
	 */
	splitUnresolvedCaptureGap(
		meetingId: string,
		input: {
			track: AudioTrack
			region: number
			gapLoSample: number
			gapHiSample: number
			resolvedHiSample: number
			destinationPolicy: 'cloud_allowed' | 'local_only'
			remainderHash: string
		},
	): boolean {
		const { track, region, gapLoSample, gapHiSample, resolvedHiSample, destinationPolicy } = input
		if (resolvedHiSample <= gapLoSample || resolvedHiSample >= gapHiSample) return false
		let split = false
		this.transaction(() => {
			const row = this.stmt(
				`SELECT outcome FROM meeting_capture_journal
				 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
			).get(meetingId, track, region, gapLoSample, gapHiSample) as { outcome: string } | undefined
			if (row?.outcome !== 'unresolved') return
			const nowIso = new Date().toISOString()
			this.stmt(
				`DELETE FROM meeting_capture_journal
				 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
			).run(meetingId, track, region, gapLoSample, gapHiSample)
			const ins = this.stmt(
				`INSERT INTO meeting_capture_journal (
					meeting_id, track, region, lo_sample, hi_sample, window_hash,
					outcome, settled_to_sample, seq_start, seq_end, turn_ids_json,
					destination_policy, calibration_status, retry_count, owner, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, 'unresolved', ?, NULL, NULL, '[]', ?, 'done', 0, 'unresolved', ?, ?)`,
			)
			ins.run(
				meetingId,
				track,
				region,
				gapLoSample,
				resolvedHiSample,
				`${input.remainderHash}:prefix`,
				resolvedHiSample,
				destinationPolicy,
				nowIso,
				nowIso,
			)
			ins.run(
				meetingId,
				track,
				region,
				resolvedHiSample,
				gapHiSample,
				`${input.remainderHash}:tail`,
				gapHiSample,
				destinationPolicy,
				nowIso,
				nowIso,
			)
			split = true
		})
		return split
	}

	/**
	 * Lightweight O(K) pre-planning fence lookup for Workflow-B1 calibration targets.
	 * Inspects only targeted annotation rows, workspace anchors, and override/take lanes
	 * (never scanning `acoustic.diar`).
	 */
	getCalibrationFencedTurnIds(
		meetingId: string,
		targets: ReadonlyArray<{ turnId: string; track: AudioTrack; base: SampleSpan }>,
	): Set<string> {
		const fenced = new Set<string>()
		if (targets.length === 0) return fenced

		const targetIds = new Set(targets.map((t) => t.turnId))
		const placeholders = targets.map(() => '?').join(', ')
		const annRows = this.db
			.prepare(
				`SELECT target_id FROM annotations
				 WHERE meeting_id = ? AND scope = 'transcript' AND target_id IN (${placeholders})`,
			)
			.all(meetingId, ...targets.map((t) => t.turnId)) as Array<{ target_id: string }>
		for (const r of annRows) fenced.add(String(r.target_id))

		const wsRow = this.stmt(
			'SELECT workspace_json FROM meeting_documents WHERE meeting_id = ?',
		).get(meetingId) as { workspace_json?: string | null } | undefined
		if (wsRow?.workspace_json) {
			try {
				const ws = JSON.parse(wsRow.workspace_json) as WorkspaceDocument
				for (const node of ws.timelineNodes ?? []) {
					for (const blk of node.blocks ?? []) {
						for (const anchor of blk.anchors ?? []) {
							if (targetIds.has(anchor)) fenced.add(anchor)
						}
					}
				}
			} catch {
				// ignore malformed workspace JSON
			}
		}

		const byTrack = new Map<AudioTrack, Array<{ turnId: string; base: SampleSpan }>>()
		for (const t of targets) {
			if (fenced.has(t.turnId)) continue
			const list = byTrack.get(t.track) ?? []
			list.push({ turnId: t.turnId, base: t.base })
			byTrack.set(t.track, list)
		}
		for (const [track, trackTargets] of byTrack) {
			const overrideRows = this.stmt(
				`SELECT payload_json
				 FROM meeting_timeline_lanes
				 WHERE meeting_id = ? AND track = ?
				   AND lane IN ('cut.user', 'text.user', 'take.asr', 'take.external')`,
			).all(meetingId, track) as Array<{ payload_json: string }>
			for (const r of overrideRows) {
				try {
					const val = JSON.parse(r.payload_json) as { base?: unknown }
					if (!Array.isArray(val.base) || val.base.length !== 2) continue
					const cb0 = Number(val.base[0])
					const cb1 = Number(val.base[1])
					for (const t of trackTargets) {
						if (cb0 < t.base[1] && t.base[0] < cb1) {
							fenced.add(t.turnId)
						}
					}
				} catch {
					// ignore corrupt JSON
				}
			}
		}
		return fenced
	}

	/**
	 * Mark persisted `local_only` destination policy in meeting metadata as well as journal
	 * so Cloud Sync bundles and post-restart checks remain fail-closed even without journal sync.
	 */
	stampMeetingLocalOnlyPolicy(meetingId: string): void {
		this.transaction(() => {
			const row = this.stmt('SELECT metadata_json FROM meetings WHERE id = ?').get(meetingId) as
				{ metadata_json?: string | null } | undefined
			if (!row) return
			let meta: Record<string, unknown> = {}
			if (row.metadata_json) {
				try {
					const parsed = JSON.parse(row.metadata_json)
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						meta = parsed as Record<string, unknown>
					}
				} catch {
					meta = {}
				}
			}
			if (meta.audioDestinationPolicy === 'local_only') return
			meta.audioDestinationPolicy = 'local_only'
			this.stmt('UPDATE meetings SET metadata_json = ?, updated_at = ? WHERE id = ?').run(
				JSON.stringify(meta),
				new Date().toISOString(),
				meetingId,
			)
		})
	}

	/**
	 * Update capture journal calibration state (`retrying` | `failed` | `done` | `skipped_fenced`).
	 */
	updateCaptureJournalCalibration(
		meetingId: string,
		windows: ReadonlyArray<{
			track: AudioTrack
			region: number
			loSample: number
			hiSample: number
		}>,
		update: {
			status: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
			incrementRetry?: boolean
		},
	): void {
		if (windows.length === 0) return
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			const stmt = this.stmt(
				`UPDATE meeting_capture_journal
				 SET calibration_status = ?,
				     retry_count = retry_count + ?,
				     updated_at = ?
				 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
			)
			for (const w of windows) {
				stmt.run(
					update.status,
					update.incrementRetry ? 1 : 0,
					nowIso,
					meetingId,
					w.track,
					w.region,
					w.loSample,
					w.hiSample,
				)
			}
		})
	}

	/**
	 * Dedicated bounded O(K) Workflow-B1 calibration commit.
	 * Writes first-time exact-row `take.asr` clips (+ optional `cut.ai` voice refinement)
	 * and updates ONLY targeted rows in `transcript_turns` in-place without full-meeting
	 * re-projection or scanning `acoustic.diar`, preserving every human, citation,
	 * existing-take, echo tombstone, and atomic cross-turn nudge-group fence.
	 */
	applyBatchCalibrationEdits(
		meetingId: string,
		input: {
			updates: ReadonlyArray<{
				turnId: string
				blockSeq: number
				track: AudioTrack
				base: [number, number]
				pcm: SampleSpan
				pieces: string[]
				times: SampleSpan[]
				provider: string
				model: string
				refinedVoice?: string | null
				refinedSpeakerOverride?: string
				nudgeGroup?: string[]
			}>
			journalWindows?: ReadonlyArray<{
				track: AudioTrack
				region: number
				loSample: number
				hiSample: number
			}>
			journalUpdates?: ReadonlyArray<{
				track: AudioTrack
				region: number
				loSample: number
				hiSample: number
				status: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
				incrementRetry?: boolean
			}>
			resolveSpeaker?: (info: {
				track: AudioTrack
				voice: string | null
				speakerOverride?: string
			}) => string
			deferDerived?: boolean
		},
	): {
		revision: number
		updatedTurns: TranscriptTurn[]
		skippedTurnIds: string[]
	} {
		const ctx = this.getLiveTurnContext(meetingId)
		if (!ctx || input.updates.length === 0) {
			return { revision: 0, updatedTurns: [], skippedTurnIds: [] }
		}

		const deferDerived = input.deferDerived !== false
		const updatedTurns: TranscriptTurn[] = []
		const skippedTurnIds: string[] = []
		let nextRevision = 0

		this.transaction(() => {
			// Gather cited turn IDs ONLY for targeted turns (O(K), never scanning all annotations)
			const targetIds = new Set(input.updates.map((u) => u.turnId))
			const citedTurns = new Set<string>()
			const placeholders = input.updates.map(() => '?').join(', ')
			const annRows = this.db
				.prepare(
					`SELECT target_id FROM annotations
					 WHERE meeting_id = ? AND scope = 'transcript' AND target_id IN (${placeholders})`,
				)
				.all(meetingId, ...input.updates.map((u) => u.turnId)) as Array<{ target_id: string }>
			for (const r of annRows) citedTurns.add(String(r.target_id))
			const wsRow = this.stmt(
				'SELECT workspace_json FROM meeting_documents WHERE meeting_id = ?',
			).get(meetingId) as { workspace_json?: string | null } | undefined
			if (wsRow?.workspace_json) {
				try {
					const ws = JSON.parse(wsRow.workspace_json) as WorkspaceDocument
					for (const node of ws.timelineNodes ?? []) {
						for (const blk of node.blocks ?? []) {
							for (const anchor of blk.anchors ?? []) {
								if (targetIds.has(anchor)) citedTurns.add(anchor)
							}
						}
					}
				} catch {
					// ignore malformed workspace JSON
				}
			}

			const nowIso = new Date().toISOString()
			const upsertLane = this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			)
			const updateTurnRow = this.stmt(
				`UPDATE transcript_turns
				 SET speaker = ?, at_clock = ?, start_ms = ?, end_ms = ?, text = ?,
				     translation = ?, paralinguistics_json = ?, refined = 1
				 WHERE meeting_id = ? AND id = ?`,
			)

			// Targeted O(K) lane fetch: ONLY override/take lanes + target blockSeq cut.auto/cut.ai (never acoustic.diar!)
			const clipsByTrack = new Map<AudioTrack, TimelineClip[]>()
			const blockKeysByTrack = new Map<AudioTrack, Set<string>>()
			for (const u of input.updates) {
				const set = blockKeysByTrack.get(u.track) ?? new Set<string>()
				set.add(`b-${u.blockSeq}`)
				blockKeysByTrack.set(u.track, set)
			}
			const loadTrackClips = (track: AudioTrack): TimelineClip[] => {
				const existing = clipsByTrack.get(track)
				if (existing) return existing
				const blockKeys = [...(blockKeysByTrack.get(track) ?? [])]
				const overrideRows = this.stmt(
					`SELECT track, lane, clip_key, basis, payload_json
					 FROM meeting_timeline_lanes
					 WHERE meeting_id = ? AND track = ?
					   AND lane IN ('cut.user', 'text.user', 'take.asr', 'take.external')`,
				).all(meetingId, track) as Array<{
					track: AudioTrack
					lane: TimelineLaneKind
					clip_key: string
					basis: string
					payload_json: string
				}>
				const cutRows =
					blockKeys.length > 0
						? (this.db
								.prepare(
									`SELECT track, lane, clip_key, basis, payload_json
									 FROM meeting_timeline_lanes
									 WHERE meeting_id = ? AND track = ?
									   AND lane IN ('cut.auto', 'cut.ai')
									   AND clip_key IN (${blockKeys.map(() => '?').join(', ')})`,
								)
								.all(meetingId, track, ...blockKeys) as Array<{
								track: AudioTrack
								lane: TimelineLaneKind
								clip_key: string
								basis: string
								payload_json: string
							}>)
						: []
				const parsed: TimelineClip[] = []
				for (const r of [...overrideRows, ...cutRows]) {
					try {
						parsed.push({
							track: r.track,
							kind: r.lane,
							key: r.clip_key,
							basis: r.basis,
							value: JSON.parse(r.payload_json),
						} as TimelineClip)
					} catch {
						// ignore corrupt clip JSON
					}
				}
				clipsByTrack.set(track, parsed)
				return parsed
			}

			const extractBase = (clip: TimelineClip): [number, number] | null => {
				const v = clip.value as { base?: unknown }
				if (Array.isArray(v.base) && v.base.length === 2) {
					return [Number(v.base[0]), Number(v.base[1])]
				}
				return null
			}

			// Phase 1: pre-validate ALL updates & enforce atomic nudge-group fencing BEFORE any mutation
			interface ValidatedUpdate {
				upd: (typeof input.updates)[number]
				cleanText: string
				currentTurnRow: Record<string, unknown>
			}
			const validated: ValidatedUpdate[] = []
			const rejectedIds = new Set<string>()
			for (const upd of input.updates) {
				const cleanText = upd.pieces.join('').trim()
				if (!cleanText || upd.pieces.length !== upd.times.length) {
					rejectedIds.add(upd.turnId)
					continue
				}
				const currentTurnRow = this.stmt(
					`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
						is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id = ? AND id = ?`,
				).get(meetingId, upd.turnId) as Record<string, unknown> | undefined
				if (!currentTurnRow || citedTurns.has(upd.turnId)) {
					rejectedIds.add(upd.turnId)
					continue
				}
				const trackClips = loadTrackClips(upd.track)
				let fenced = false
				let matchedCutClip: (TimelineClip & { kind: 'cut.auto' | 'cut.ai' }) | null = null
				let matchedStartIdx = -1
				for (const clip of trackClips) {
					const cb = extractBase(clip)
					if (!cb) continue
					if (!(cb[0] < upd.base[1] && upd.base[0] < cb[1])) continue
					if (
						clip.kind === 'cut.user' ||
						clip.kind === 'text.user' ||
						clip.kind === 'take.asr' ||
						clip.kind === 'take.external'
					) {
						fenced = true
						break
					}
					if (clip.kind === 'cut.auto' || clip.kind === 'cut.ai') {
						const idx = clip.value.starts.findIndex(
							(st) => st.id === upd.turnId && st.at === upd.base[0],
						)
						if (idx >= 0 && (!matchedCutClip || clip.kind === 'cut.ai')) {
							matchedCutClip = clip
							matchedStartIdx = idx
						}
					}
				}
				if (fenced || !matchedCutClip || matchedStartIdx < 0) {
					rejectedIds.add(upd.turnId)
					continue
				}
				const nextStart = matchedCutClip.value.starts[matchedStartIdx + 1]
				const exactAfter = nextStart ? nextStart.at : matchedCutClip.value.base[1]
				if (exactAfter !== upd.base[1]) {
					rejectedIds.add(upd.turnId)
					continue
				}
				validated.push({ upd, cleanText, currentTurnRow })
			}

			// Propagate rejection across connected nudge groups so cross-turn nudges commit or skip atomically
			let propagated = true
			while (propagated) {
				propagated = false
				for (const v of validated) {
					if (rejectedIds.has(v.upd.turnId)) continue
					const grp = v.upd.nudgeGroup
					if (!grp) continue
					const groupMissingOrRejected = grp.some((id) => rejectedIds.has(id) || !targetIds.has(id))
					if (groupMissingOrRejected) {
						for (const id of grp) {
							if (!rejectedIds.has(id)) {
								rejectedIds.add(id)
								propagated = true
							}
						}
					}
				}
			}

			for (const upd of input.updates) {
				if (rejectedIds.has(upd.turnId)) {
					skippedTurnIds.push(upd.turnId)
				}
			}

			// Phase 2: commit surviving updates cleanly
			for (const { upd, cleanText, currentTurnRow } of validated) {
				if (rejectedIds.has(upd.turnId)) continue

				const trackClips = loadTrackClips(upd.track)
				let matchedCutClip: (TimelineClip & { kind: 'cut.auto' | 'cut.ai' }) | null = null
				let matchedStartIdx = -1
				for (const clip of trackClips) {
					if (clip.kind !== 'cut.auto' && clip.kind !== 'cut.ai') continue
					const idx = clip.value.starts.findIndex(
						(st) => st.id === upd.turnId && st.at === upd.base[0],
					)
					if (idx >= 0 && (!matchedCutClip || clip.kind === 'cut.ai')) {
						matchedCutClip = clip
						matchedStartIdx = idx
					}
				}
				if (!matchedCutClip || matchedStartIdx < 0) {
					skippedTurnIds.push(upd.turnId)
					continue
				}
				const curStart = matchedCutClip.value.starts[matchedStartIdx]!

				const takeClip: AlternateTakeClip = {
					base: upd.base,
					pcm: upd.pcm,
					pieces: upd.pieces,
					times: upd.times,
				}
				const takeKey = `asr-${upd.turnId}`
				const takeBasis = computeClipBasis({ base: upd.base, turnId: upd.turnId })
				upsertLane.run(
					meetingId,
					upd.track,
					'take.asr',
					takeKey,
					takeBasis,
					JSON.stringify(takeClip),
				)
				trackClips.push({
					track: upd.track,
					kind: 'take.asr',
					key: takeKey,
					basis: takeBasis,
					value: takeClip,
				})

				let nextSpeaker = String(currentTurnRow.speaker)
				if (upd.refinedVoice !== undefined || upd.refinedSpeakerOverride !== undefined) {
					const nextVoice = upd.refinedVoice !== undefined ? upd.refinedVoice : curStart.voice
					const voiceChanged = nextVoice !== curStart.voice
					const rawOverride =
						upd.refinedSpeakerOverride !== undefined
							? upd.refinedSpeakerOverride
							: voiceChanged
								? undefined
								: curStart.speakerOverride
					const resolved = input.resolveSpeaker
						? input.resolveSpeaker({
								track: upd.track,
								voice: nextVoice,
								speakerOverride: rawOverride,
							})
						: rawOverride?.trim() || nextVoice?.trim() || (upd.track === 'mic' ? '我' : '远端')
					const defaultRendered = nextVoice?.trim() || (upd.track === 'mic' ? '我' : '远端')
					if (resolved !== nextSpeaker || voiceChanged) {
						nextSpeaker = resolved
						const nextStarts = matchedCutClip.value.starts.map((st, idx) => {
							if (idx !== matchedStartIdx) return st
							const { speakerOverride: _oldOv, ...rest } = st
							return {
								...rest,
								voice: nextVoice,
								...(resolved !== defaultRendered ? { speakerOverride: resolved } : {}),
							}
						})
						const nextAiPlan: CutPlan = {
							base: matchedCutClip.value.base,
							starts: nextStarts,
						}
						const aiKey = `b-${upd.blockSeq}`
						const aiBasis = computeClipBasis({ seq: upd.blockSeq, base: nextAiPlan.base })
						upsertLane.run(
							meetingId,
							upd.track,
							'cut.ai',
							aiKey,
							aiBasis,
							JSON.stringify(nextAiPlan),
						)
						const existingAiIdx = trackClips.findIndex(
							(c) => c.kind === 'cut.ai' && c.key === aiKey,
						)
						const aiClip: TimelineClip = {
							track: upd.track,
							kind: 'cut.ai',
							key: aiKey,
							basis: aiBasis,
							value: nextAiPlan,
						}
						if (existingAiIdx >= 0) {
							trackClips[existingAiIdx] = aiClip
						} else {
							trackClips.push(aiClip)
						}
					}
				}

				const loSample = upd.times[0]?.[0] ?? upd.pcm[0]
				const hiSample = upd.times[upd.times.length - 1]?.[1] ?? upd.pcm[1]
				const startMs = samplesToStartMs(loSample)
				const endMs = Math.max(startMs, samplesToEndMs(hiSample))
				const atClock = formatTurnClock(startMs)

				const textChanged = cleanText !== String(currentTurnRow.text)
				const timingChanged =
					startMs !== Number(currentTurnRow.start_ms) || endMs !== Number(currentTurnRow.end_ms)
				const nextTranslation =
					!textChanged &&
					typeof currentTurnRow.translation === 'string' &&
					currentTurnRow.translation
						? currentTurnRow.translation
						: null
				const nextParaJson =
					!timingChanged &&
					typeof currentTurnRow.paralinguistics_json === 'string' &&
					currentTurnRow.paralinguistics_json
						? currentTurnRow.paralinguistics_json
						: null

				updateTurnRow.run(
					nextSpeaker,
					atClock,
					startMs,
					endMs,
					cleanText,
					nextTranslation,
					nextParaJson,
					meetingId,
					upd.turnId,
				)

				const updatedTurn: TranscriptTurn = {
					id: upd.turnId,
					at: atClock,
					track: upd.track,
					speaker: nextSpeaker,
					text: cleanText,
					startMs,
					endMs,
					final: true,
					refined: true,
					...(nextTranslation ? { translation: nextTranslation } : {}),
					...(Number(currentTurnRow.overlap) !== 0 ? { overlap: true } : {}),
					...(nextParaJson
						? (() => {
								try {
									return {
										paralinguistics: JSON.parse(nextParaJson) as TurnParalinguistics,
									}
								} catch {
									return {}
								}
							})()
						: {}),
				}
				updatedTurns.push(updatedTurn)
			}

			if (input.journalUpdates && input.journalUpdates.length > 0) {
				const jStmt = this.stmt(
					`UPDATE meeting_capture_journal
					 SET calibration_status = ?, retry_count = retry_count + ?, updated_at = ?
					 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
				)
				for (const ju of input.journalUpdates) {
					jStmt.run(
						ju.status,
						ju.incrementRetry ? 1 : 0,
						nowIso,
						meetingId,
						ju.track,
						ju.region,
						ju.loSample,
						ju.hiSample,
					)
				}
			} else if (input.journalWindows && input.journalWindows.length > 0) {
				const jStatus =
					updatedTurns.length > 0 ? 'done' : skippedTurnIds.length > 0 ? 'skipped_fenced' : 'done'
				const jStmt = this.stmt(
					`UPDATE meeting_capture_journal
					 SET calibration_status = ?, updated_at = ?
					 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
				)
				for (const w of input.journalWindows) {
					jStmt.run(jStatus, nowIso, meetingId, w.track, w.region, w.loSample, w.hiSample)
				}
			}

			if (updatedTurns.length > 0) {
				this.stmt(
					`UPDATE meetings
					 SET transcript_revision = transcript_revision + 1, updated_at = ?
					 WHERE id = ?`,
				).run(nowIso, meetingId)
				if (deferDerived) {
					this.ftsDirtyMeetings.add(meetingId)
					this.transcriptMdDirtyMeetings.add(meetingId)
				} else {
					this.ftsDirtyMeetings.delete(meetingId)
					this.refreshFtsForMeeting(meetingId)
				}
				this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
			}

			const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
				meetingId,
			) as { transcript_revision: number } | undefined
			nextRevision = Number(revRow?.transcript_revision ?? 0)
		})

		if (updatedTurns.length > 0) {
			const updatedById = new Map(updatedTurns.map((t) => [t.id, t]))
			ctx.recentTurns = ctx.recentTurns.map((t) => updatedById.get(t.id) ?? t)
			for (const tr of ['mic', 'remote'] as const) {
				ctx.recentFinalByTrack[tr] = ctx.recentFinalByTrack[tr].map((e) => {
					const u = updatedById.get(e.turn.id)
					return u ? { ...e, turn: u } : e
				})
			}
			const latestUpdated = updatedTurns[updatedTurns.length - 1]
			if (latestUpdated?.text) {
				ctx.snippet = latestUpdated.text.slice(0, 90)
			}
		}

		return { revision: nextRevision, updatedTurns, skippedTurnIds }
	}

	hasInterleavedOtherTrackTurn(
		meetingId: string,
		track: AudioTrack,
		afterTurnId: string,
		beforeTurnId?: string,
	): boolean {
		const afterRow = this.stmt(
			'SELECT seq FROM transcript_turns WHERE meeting_id = ? AND id = ?',
		).get(meetingId, afterTurnId) as { seq: number } | undefined
		if (!afterRow) return true
		const afterSeq = Number(afterRow.seq)
		if (beforeTurnId) {
			const beforeRow = this.stmt(
				'SELECT seq FROM transcript_turns WHERE meeting_id = ? AND id = ?',
			).get(meetingId, beforeTurnId) as { seq: number } | undefined
			if (beforeRow) {
				const found = this.stmt(
					`SELECT 1 AS ok FROM transcript_turns
					 WHERE meeting_id = ? AND track != ? AND seq > ? AND seq < ? LIMIT 1`,
				).get(meetingId, track, afterSeq, Number(beforeRow.seq))
				return Boolean(found)
			}
		}
		const found = this.stmt(
			`SELECT 1 AS ok FROM transcript_turns
			 WHERE meeting_id = ? AND track != ? AND seq > ? LIMIT 1`,
		).get(meetingId, track, afterSeq)
		return Boolean(found)
	}

	/**
	 * Authoritative window-level M-to-N Workflow-B1 commit:
	 * Replaces a contiguous unfenced span of Take 0 draft rows `[baseLo, baseHi)` with M authoritative
	 * MAI-2.5 + Decision 2 turns inside a single non-destructive `take.asr` clip (or `deleted: true`
	 * when noise-only / fully merged into the previous authoritative turn), optionally stitching an
	 * open mid-sentence tail onto the preceding unfenced `take.asr` clip with optimistic text locking.
	 */
	applyAuthoritativeBatchWindow(
		meetingId: string,
		input: {
			track: AudioTrack
			draftRows: ReadonlyArray<{
				turnId: string
				blockSeq: number
				base: SampleSpan
			}>
			windowPcm: SampleSpan
			appendToPrev?: {
				turnId: string
				clipKey: string
				expectedText: string
				pieces: readonly string[]
				times: readonly SampleSpan[]
				cleanedText?: string
				hiSample: number
				endMs: number
				voice?: string | null
				speakerOverride?: string
			} | null
			newSegments: ReadonlyArray<{
				pieces: readonly string[]
				times: readonly SampleSpan[]
				cleanedText?: string
				loSample: number
				hiSample: number
				voice: string | null
				speakerOverride?: string
				overlap?: boolean
			}>
			journalUpdates?: ReadonlyArray<{
				track: AudioTrack
				region: number
				loSample: number
				hiSample: number
				status: 'pending' | 'retrying' | 'done' | 'skipped_fenced' | 'failed'
				incrementRetry?: boolean
			}>
			resolveSpeaker?: (info: {
				track: AudioTrack
				voice: string | null
				speakerOverride?: string
			}) => string
			deferDerived?: boolean
		},
	): {
		revision: number
		updatedTurns: TranscriptTurn[]
		removedTurnIds: string[]
		skippedTurnIds: string[]
		allTurns: TranscriptTurn[]
		lastTurnInfo: {
			turnId: string
			clipKey: string
			text: string
			speaker: string
			voice: string | null
			startMs: number
			endMs: number
		} | null
	} {
		const ctx = this.getLiveTurnContext(meetingId)
		if (!ctx || input.draftRows.length === 0) {
			return {
				revision: 0,
				updatedTurns: [],
				removedTurnIds: [],
				skippedTurnIds: [],
				allTurns: [],
				lastTurnInfo: null,
			}
		}

		const deferDerived = input.deferDerived !== false
		const sortedDrafts = [...input.draftRows].sort((a, b) => a.base[0] - b.base[0])
		const baseLo = sortedDrafts[0]!.base[0]
		const baseHi = sortedDrafts[sortedDrafts.length - 1]!.base[1]
		const draftIds = sortedDrafts.map((d) => d.turnId)

		const updatedTurns: TranscriptTurn[] = []
		const removedTurnIds: string[] = []
		const skippedTurnIds: string[] = []
		let allTurns: TranscriptTurn[] = []
		let nextRevision = 0
		let lastTurnInfo: {
			turnId: string
			clipKey: string
			text: string
			speaker: string
			voice: string | null
			startMs: number
			endMs: number
		} | null = null

		this.transaction(() => {
			const nowIso = new Date().toISOString()
			const checkIds = [...draftIds]
			if (input.appendToPrev?.turnId) checkIds.push(input.appendToPrev.turnId)
			const citedTurns = new Set<string>()
			if (checkIds.length > 0) {
				const ph = checkIds.map(() => '?').join(', ')
				const annRows = this.db
					.prepare(
						`SELECT target_id FROM annotations
						 WHERE meeting_id = ? AND scope = 'transcript' AND target_id IN (${ph})`,
					)
					.all(meetingId, ...checkIds) as Array<{ target_id: string }>
				for (const r of annRows) citedTurns.add(String(r.target_id))

				const wsRow = this.stmt(
					'SELECT workspace_json FROM meeting_documents WHERE meeting_id = ?',
				).get(meetingId) as { workspace_json?: string | null } | undefined
				if (wsRow?.workspace_json) {
					try {
						const ws = JSON.parse(wsRow.workspace_json) as WorkspaceDocument
						const checkSet = new Set(checkIds)
						for (const node of ws.timelineNodes ?? []) {
							for (const blk of node.blocks ?? []) {
								for (const anchor of blk.anchors ?? []) {
									if (checkSet.has(anchor)) citedTurns.add(anchor)
								}
							}
						}
					} catch {
						// ignore malformed workspace JSON
					}
				}
			}

			// Verify none of the target draft rows are fenced by user/external/take overrides or citations
			const overrideRows = this.stmt(
				`SELECT lane, clip_key, payload_json
				 FROM meeting_timeline_lanes
				 WHERE meeting_id = ? AND track = ?
				   AND lane IN ('cut.user', 'text.user', 'take.asr', 'take.external')`,
			).all(meetingId, input.track) as Array<{
				lane: TimelineLaneKind
				clip_key: string
				payload_json: string
			}>

			let draftSpanFenced = draftIds.some((id) => citedTurns.has(id))
			if (!draftSpanFenced) {
				for (const row of overrideRows) {
					try {
						const parsed = JSON.parse(row.payload_json) as { base?: unknown }
						if (!Array.isArray(parsed.base) || parsed.base.length !== 2) continue
						const cb0 = Number(parsed.base[0])
						const cb1 = Number(parsed.base[1])
						if (cb0 < baseHi && baseLo < cb1) {
							draftSpanFenced = true
							break
						}
					} catch {
						// ignore corrupt clip JSON
					}
				}
			}

			if (draftSpanFenced) {
				for (const id of draftIds) skippedTurnIds.push(id)
				if (input.journalUpdates && input.journalUpdates.length > 0) {
					const jStmt = this.stmt(
						`UPDATE meeting_capture_journal
						 SET calibration_status = 'skipped_fenced', updated_at = ?
						 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
					)
					for (const ju of input.journalUpdates) {
						jStmt.run(nowIso, meetingId, ju.track, ju.region, ju.loSample, ju.hiSample)
					}
				}
				return
			}

			const upsertLane = this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			)

			// Verify existing draft rows in transcript_turns and capture their sequence anchor
			const phDrafts = draftIds.map(() => '?').join(', ')
			const existingDraftRows = this.db
				.prepare(
					`SELECT id, seq, speaker FROM transcript_turns
					 WHERE meeting_id = ? AND id IN (${phDrafts})
					 ORDER BY seq ASC`,
				)
				.all(meetingId, ...draftIds) as Array<{ id: string; seq: number; speaker: string }>

			if (existingDraftRows.length !== draftIds.length) {
				for (const id of draftIds) skippedTurnIds.push(id)
				if (input.journalUpdates && input.journalUpdates.length > 0) {
					const jStmt = this.stmt(
						`UPDATE meeting_capture_journal
						 SET calibration_status = 'skipped_fenced', updated_at = ?
						 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
					)
					for (const ju of input.journalUpdates) {
						jStmt.run(nowIso, meetingId, ju.track, ju.region, ju.loSample, ju.hiSample)
					}
				}
				return
			}
			const spanBlockRows = this.stmt(
				`SELECT first_piece, json_array_length(pieces_json) AS piece_len
				 FROM meeting_media_blocks
				 WHERE meeting_id = ? AND track = ?
				   AND first_piece < ? AND first_piece + json_array_length(pieces_json) > ?
				 ORDER BY first_piece ASC`,
			).all(meetingId, input.track, baseHi, baseLo) as Array<{
				first_piece: number
				piece_len: number
			}>
			const minSpanPiece = spanBlockRows[0]?.first_piece ?? -1
			const lastSpanBlock = spanBlockRows[spanBlockRows.length - 1]
			const maxSpanPiece = lastSpanBlock ? lastSpanBlock.first_piece + lastSpanBlock.piece_len : -1
			if (minSpanPiece !== baseLo || maxSpanPiece !== baseHi) {
				for (const id of draftIds) skippedTurnIds.push(id)
				if (input.journalUpdates && input.journalUpdates.length > 0) {
					const jStmt = this.stmt(
						`UPDATE meeting_capture_journal
						 SET calibration_status = 'skipped_fenced', updated_at = ?
						 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
					)
					for (const ju of input.journalUpdates) {
						jStmt.run(nowIso, meetingId, ju.track, ju.region, ju.loSample, ju.hiSample)
					}
				}
				return
			}

			const minDraftSeq = existingDraftRows[0]!.seq
			const maxDraftSeq = existingDraftRows[existingDraftRows.length - 1]!.seq

			// Phase 1: Optional stitch into preceding unfenced authoritative `take.asr` turn
			const effectiveNewSegments = [...input.newSegments]
			if (input.appendToPrev) {
				const prev = input.appendToPrev
				const prevFenced = citedTurns.has(prev.turnId)
				const prevRow = !prevFenced
					? (this.stmt(
							`SELECT id, seq, speaker, at_clock, start_ms, end_ms, text, overlap, paralinguistics_json
							 FROM transcript_turns
							 WHERE meeting_id = ? AND id = ?`,
						).get(meetingId, prev.turnId) as
							| {
									id: string
									seq: number
									speaker: string
									at_clock: string
									start_ms: number
									end_ms: number
									text: string
									overlap: number
									paralinguistics_json: string | null
							  }
							| undefined)
					: undefined
				const prevClipRow = !prevFenced
					? overrideRows.find((r) => r.lane === 'take.asr' && r.clip_key === prev.clipKey)
					: undefined

				// Never stitch upward across an interleaved opposite-track turn or a long silence gap
				const hasInterleavedOther = prevRow
					? Boolean(
							this.stmt(
								`SELECT 1 AS ok FROM transcript_turns
								 WHERE meeting_id = ? AND track != ? AND seq > ? AND seq < ? LIMIT 1`,
							).get(meetingId, input.track, Number(prevRow.seq), minDraftSeq),
						)
					: true
				const appendFirstStartMs =
					prev.times[0]?.[0] !== undefined
						? samplesToStartMs(prev.times[0]![0])
						: samplesToStartMs(input.windowPcm[0])
				const appendGapTooWide = prevRow
					? appendFirstStartMs - prevRow.end_ms > AUTH_PREV_STITCH_MAX_GAP_MS ||
						prev.endMs - prevRow.start_ms > AUTH_DEFAULT_MAX_SEGMENT_MS
					: true

				let stitchedPrev = false
				if (
					prevRow &&
					prevClipRow &&
					!hasInterleavedOther &&
					!appendGapTooWide &&
					prevRow.text.trim() === prev.expectedText.trim()
				) {
					try {
						const prevClip = JSON.parse(prevClipRow.payload_json) as AlternateTakeClip
						const prevTurns = prevClip.turns ?? []
						const lastIdx = prevTurns.length - 1
						const lastTt = lastIdx >= 0 ? prevTurns[lastIdx] : undefined
						if (lastTt && lastTt.id === prev.turnId) {
							const prefixPieces = prevClip.pieces.slice(0, lastTt.first)
							const prefixTimes = prevClip.times.slice(0, lastTt.first)
							const oldLastPieces = prevClip.pieces.slice(lastTt.first, lastTt.after)
							const oldLastTimes = prevClip.times.slice(lastTt.first, lastTt.after)
							const prevLoSample = oldLastTimes[0]?.[0] ?? msToSamples(prevRow.start_ms)

							let mergedPieces: string[]
							let mergedTimes: SampleSpan[]
							if (prev.cleanedText?.trim()) {
								mergedPieces = tokenizeLosslessPieces(prev.cleanedText.trim())
								mergedTimes = estimatePieceSpans(
									mergedPieces,
									[],
									[prevLoSample, Math.max(prevLoSample + 1, prev.hiSample)],
								)
							} else {
								mergedPieces = [...oldLastPieces]
								if (mergedPieces.length > 0 && prev.pieces.length > 0) {
									const lastP = mergedPieces[mergedPieces.length - 1]!
									const firstN = prev.pieces[0]!
									// Repair spurious window-edge period when stitching lowercase continuation
									let adjustedLast = lastP
									if (/^[a-z]/.test(firstN.trim()) && /(?<!\.\.)\.\s*$/.test(adjustedLast)) {
										adjustedLast = adjustedLast.replace(
											/(?<!\.\.)\.\s*$/,
											/^(?:and|but|so|or|because|which|while|though|although)\b/i.test(
												firstN.trim(),
											)
												? ','
												: '',
										)
									}
									const pc = adjustedLast[adjustedLast.length - 1] ?? ''
									const nc = firstN[0] ?? ''
									if (
										!/\s$/.test(adjustedLast) &&
										!/^\s/.test(firstN) &&
										((/[A-Za-z0-9.,!?;:%)\]"']/.test(pc) && /[A-Za-z0-9($["']/.test(nc)) ||
											(/[A-Za-z0-9]/.test(pc) && /[\u3400-\u9fff]/.test(nc)) ||
											(/[\u3400-\u9fff]/.test(pc) && /[A-Za-z0-9]/.test(nc)))
									) {
										adjustedLast = `${adjustedLast} `
									}
									mergedPieces[mergedPieces.length - 1] = adjustedLast
								}
								for (const p of prev.pieces) mergedPieces.push(p)
								mergedTimes = [...oldLastTimes, ...prev.times]
							}

							const mergedText = mergedPieces.join('').trim()
							if (mergedText) {
								const nextEndMs = Math.max(prevRow.end_ms, prev.endMs)
								const nextTurns = prevTurns.map((tt, idx) =>
									idx === lastIdx
										? {
												...tt,
												first: prefixPieces.length,
												after: prefixPieces.length + mergedPieces.length,
												endMs: nextEndMs,
												refined: true,
											}
										: tt,
								)
								const nextClip: AlternateTakeClip = {
									...prevClip,
									pcm: [prevClip.pcm[0], Math.max(prevClip.pcm[1], prev.hiSample)],
									pieces: [...prefixPieces, ...mergedPieces],
									times: [...prefixTimes, ...mergedTimes],
									turns: nextTurns,
								}
								upsertLane.run(
									meetingId,
									input.track,
									'take.asr',
									prev.clipKey,
									computeClipBasis(nextClip),
									JSON.stringify(nextClip),
								)
								this.stmt(
									`UPDATE transcript_turns
									 SET text = ?, end_ms = ?, translation = NULL, refined = 1
									 WHERE meeting_id = ? AND id = ?`,
								).run(mergedText, nextEndMs, meetingId, prev.turnId)

								let existingParalinguistics: TurnParalinguistics | undefined
								if (prevRow.paralinguistics_json) {
									try {
										existingParalinguistics = JSON.parse(
											prevRow.paralinguistics_json,
										) as TurnParalinguistics
									} catch {
										existingParalinguistics = undefined
									}
								}
								const stitchedTurn: TranscriptTurn = {
									id: prev.turnId,
									at: prevRow.at_clock,
									track: input.track,
									speaker: prevRow.speaker,
									text: mergedText,
									startMs: prevRow.start_ms,
									endMs: nextEndMs,
									final: true,
									refined: true,
									...(prevRow.overlap !== 0 ? { overlap: true } : {}),
									...(existingParalinguistics ? { paralinguistics: existingParalinguistics } : {}),
								}
								updatedTurns.push(stitchedTurn)
								lastTurnInfo = {
									turnId: prev.turnId,
									clipKey: prev.clipKey,
									text: mergedText,
									speaker: prevRow.speaker,
									voice: lastTt.voice ?? null,
									startMs: prevRow.start_ms,
									endMs: nextEndMs,
								}
								stitchedPrev = true
							}
						}
					} catch {
						stitchedPrev = false
					}
				}

				if (!stitchedPrev && prev.pieces.length > 0) {
					// Previous turn was fenced or edited mid-flight: preserve words as leading segment in new clip!
					const loS = prev.times[0]?.[0] ?? input.windowPcm[0]
					effectiveNewSegments.unshift({
						pieces: prev.pieces,
						times: prev.times,
						loSample: loS,
						hiSample: prev.hiSample,
						voice: prev.voice ?? null,
						...(prev.speakerOverride ? { speakerOverride: prev.speakerOverride } : {}),
					})
				}
			}

			// Phase 2: Write ONE disjoint `take.asr` clip covering [baseLo, baseHi)
			const clipKey = `asr-win-${baseLo}-${baseHi}`
			const flatPieces: string[] = []
			const flatTimes: SampleSpan[] = []
			const takeTurns: AlternateTakeTurn[] = []
			const materializedTurns: Array<{
				turn: TranscriptTurn
				voice: string | null
			}> = []

			for (let sIdx = 0; sIdx < effectiveNewSegments.length; sIdx++) {
				const seg = effectiveNewSegments[sIdx]!
				let segPieces: readonly string[]
				let segTimes: readonly SampleSpan[]
				if (seg.cleanedText?.trim()) {
					segPieces = tokenizeLosslessPieces(seg.cleanedText.trim())
					segTimes = estimatePieceSpans(
						segPieces,
						[],
						[seg.loSample, Math.max(seg.loSample + 1, seg.hiSample)],
					)
				} else {
					segPieces = seg.pieces
					segTimes = seg.times
				}
				const cleanText = segPieces.join('').trim()
				if (!cleanText || segPieces.length === 0) continue

				const firstIdx = flatPieces.length
				for (let i = 0; i < segPieces.length; i++) {
					flatPieces.push(segPieces[i]!)
					flatTimes.push(segTimes[i] ?? [seg.loSample, seg.hiSample])
				}
				const afterIdx = flatPieces.length
				const loS = segTimes[0]?.[0] ?? seg.loSample
				const hiS = segTimes[segTimes.length - 1]?.[1] ?? seg.hiSample
				const startMs = samplesToStartMs(loS)
				const endMs = Math.max(startMs, samplesToEndMs(hiS))
				const atClock = formatTurnClock(startMs)
				const speaker = input.resolveSpeaker
					? input.resolveSpeaker({
							track: input.track,
							voice: seg.voice,
							speakerOverride: seg.speakerOverride,
						})
					: seg.speakerOverride?.trim() ||
						seg.voice?.trim() ||
						(input.track === 'mic' ? '我' : '远端')

				// Reuse replaced draft turn IDs when available so single-turn replacements keep stable DOM keys
				const turnId =
					sIdx < existingDraftRows.length ? existingDraftRows[sIdx]!.id : `t-auth-${baseLo}-${sIdx}`

				takeTurns.push({
					id: turnId,
					first: firstIdx,
					after: afterIdx,
					speaker,
					voice: seg.voice,
					refined: true,
					startMs,
					endMs,
					...(seg.overlap ? { overlap: true } : {}),
				})
				materializedTurns.push({
					voice: seg.voice,
					turn: {
						id: turnId,
						at: atClock,
						track: input.track,
						speaker,
						text: cleanText,
						startMs,
						endMs,
						final: true,
						refined: true,
						...(seg.overlap ? { overlap: true } : {}),
					},
				})
			}

			const draftIdSet = new Set(draftIds)
			const interleavedOtherRows = this.stmt(
				`SELECT id, seq, start_ms
				 FROM transcript_turns
				 WHERE meeting_id = ? AND seq >= ? AND seq <= ?
				 ORDER BY seq ASC`,
			)
				.all(meetingId, minDraftSeq, maxDraftSeq)
				.filter((r) => !draftIdSet.has(String((r as { id: string }).id))) as Array<{
				id: string
				seq: number
				start_ms: number
			}>
			const hasCrossTrackTimeOverlap =
				materializedTurns.length > 0 &&
				Boolean(
					this.stmt(
						`SELECT 1 AS ok FROM transcript_turns
						 WHERE meeting_id = ? AND track != ? AND start_ms <= ? AND end_ms >= ?
						 LIMIT 1`,
					).get(
						meetingId,
						input.track,
						materializedTurns[materializedTurns.length - 1]!.turn.endMs,
						materializedTurns[0]!.turn.startMs,
					),
				)
			const hasOppositeTake = Boolean(
				this.stmt(
					`SELECT 1 AS ok FROM meeting_timeline_lanes
					 WHERE meeting_id = ? AND track != ? AND lane IN ('take.asr', 'take.external')
					 LIMIT 1`,
				).get(meetingId, input.track),
			)
			const needsGlobalReproject =
				interleavedOtherRows.length > 0 || hasCrossTrackTimeOverlap || hasOppositeTake

			const takeClip: AlternateTakeClip =
				takeTurns.length === 0
					? {
							base: [baseLo, baseHi],
							pcm: input.windowPcm,
							pieces: [],
							times: [],
							deleted: true,
						}
					: {
							base: [baseLo, baseHi],
							pcm: input.windowPcm,
							pieces: flatPieces,
							times: flatTimes,
							turns: takeTurns,
						}

			upsertLane.run(
				meetingId,
				input.track,
				'take.asr',
				clipKey,
				computeClipBasis(takeClip),
				JSON.stringify(takeClip),
			)

			// Phase 3: Atomically replace draft rows in transcript_turns with strictly ordered seq values
			const reusedIds = new Set(materializedTurns.map((m) => m.turn.id))
			for (const dr of existingDraftRows) {
				if (!reusedIds.has(dr.id)) removedTurnIds.push(dr.id)
			}

			if (needsGlobalReproject) {
				this.reconcileGlobalTakePubSeqsInTx(meetingId)
				const existingAll = this.loadAllTurns(meetingId).filter((t) => !draftIdSet.has(t.id))
				const projected = this.composeProjectedTurnsInTx(meetingId, existingAll)
				this.stmt('DELETE FROM transcript_turns WHERE meeting_id = ?').run(meetingId)
				const insertFullTurn = this.stmt(
					`INSERT INTO transcript_turns (
						meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
						text, translation, is_final, refined, overlap, paralinguistics_json
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				for (let idx = 0; idx < projected.length; idx++) {
					const pt = projected[idx]!
					insertFullTurn.run(
						meetingId,
						pt.id,
						idx + 1,
						pt.track,
						pt.speaker,
						pt.at,
						pt.startMs,
						pt.endMs,
						pt.text,
						pt.translation ?? null,
						pt.final ? 1 : 0,
						pt.refined ? 1 : 0,
						pt.overlap ? 1 : 0,
						pt.paralinguistics ? JSON.stringify(pt.paralinguistics) : null,
					)
				}
				const projectedById = new Map(projected.map((p) => [p.id, p]))
				for (let i = 0; i < materializedTurns.length; i++) {
					const { turn, voice } = materializedTurns[i]!
					const finalTurn = projectedById.get(turn.id) ?? turn
					updatedTurns.push(finalTurn)
					lastTurnInfo = {
						turnId: finalTurn.id,
						clipKey,
						text: finalTurn.text,
						speaker: finalTurn.speaker,
						voice,
						startMs: finalTurn.startMs,
						endMs: finalTurn.endMs,
					}
				}
			} else {
				this.db
					.prepare(`DELETE FROM transcript_turns WHERE meeting_id = ? AND id IN (${phDrafts})`)
					.run(meetingId, ...draftIds)

				const delta = materializedTurns.length - existingDraftRows.length
				if (delta !== 0) {
					this.stmt(
						`UPDATE transcript_turns SET seq = -(seq + ?) WHERE meeting_id = ? AND seq > ?`,
					).run(delta, meetingId, maxDraftSeq)
					this.stmt(`UPDATE transcript_turns SET seq = -seq WHERE meeting_id = ? AND seq < 0`).run(
						meetingId,
					)
				}

				const insertTurn = this.stmt(
					`INSERT INTO transcript_turns (
						meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
						text, translation, is_final, refined, overlap, paralinguistics_json
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 1, ?, NULL)`,
				)

				for (let i = 0; i < materializedTurns.length; i++) {
					const { turn, voice } = materializedTurns[i]!
					const seq = minDraftSeq + i
					insertTurn.run(
						meetingId,
						turn.id,
						seq,
						turn.track,
						turn.speaker,
						turn.at,
						turn.startMs,
						turn.endMs,
						turn.text,
						turn.overlap ? 1 : 0,
					)
					updatedTurns.push(turn)
					lastTurnInfo = {
						turnId: turn.id,
						clipKey,
						text: turn.text,
						speaker: turn.speaker,
						voice,
						startMs: turn.startMs,
						endMs: turn.endMs,
					}
				}
			}

			if (input.journalUpdates && input.journalUpdates.length > 0) {
				const jStmt = this.stmt(
					`UPDATE meeting_capture_journal
					 SET calibration_status = ?, retry_count = retry_count + ?, updated_at = ?
					 WHERE meeting_id = ? AND track = ? AND region = ? AND lo_sample = ? AND hi_sample = ?`,
				)
				for (const ju of input.journalUpdates) {
					jStmt.run(
						ju.status,
						ju.incrementRetry ? 1 : 0,
						nowIso,
						meetingId,
						ju.track,
						ju.region,
						ju.loSample,
						ju.hiSample,
					)
				}
			}

			const countRow = this.stmt(
				'SELECT COUNT(*) AS cnt FROM transcript_turns WHERE meeting_id = ?',
			).get(meetingId) as { cnt: number } | undefined
			const totalTurnCount = Number(countRow?.cnt ?? 0)
			const lastTurnRow = this.stmt(
				'SELECT text FROM transcript_turns WHERE meeting_id = ? ORDER BY seq DESC LIMIT 1',
			).get(meetingId) as { text: string } | undefined
			const nextSnippet = lastTurnRow?.text ? lastTurnRow.text.slice(0, 90) : ctx.snippet

			this.stmt(
				`UPDATE meetings
				 SET snippet = ?, turn_count = ?, transcript_revision = transcript_revision + 1, updated_at = ?
				 WHERE id = ?`,
			).run(nextSnippet, totalTurnCount, nowIso, meetingId)

			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)

			const revRow = this.stmt('SELECT transcript_revision FROM meetings WHERE id = ?').get(
				meetingId,
			) as { transcript_revision: number } | undefined
			nextRevision = Number(revRow?.transcript_revision ?? 0)

			if (removedTurnIds.length > 0 || materializedTurns.length !== existingDraftRows.length) {
				const turnRows = this.stmt(
					`SELECT id, track, speaker, at_clock, start_ms, end_ms, text, translation,
					        is_final, refined, overlap, paralinguistics_json
					 FROM transcript_turns
					 WHERE meeting_id = ?
					 ORDER BY seq ASC`,
				).all(meetingId) as Record<string, unknown>[]
				allTurns = turnRows.map(mapTurnRow)
			}
		})

		if (updatedTurns.length > 0 || removedTurnIds.length > 0) {
			const removedSet = new Set(removedTurnIds)
			const updatedById = new Map(updatedTurns.map((t) => [t.id, t]))
			if (allTurns.length > 0) {
				ctx.recentTurns = allTurns.slice(-8)
				ctx.turnCount = allTurns.length
				ctx.recentFinalByTrack.mic = allTurns
					.filter((t) => t.track === 'mic')
					.slice(-8)
					.map((turn, idx) => ({ seq: idx + 1, turn }))
				ctx.recentFinalByTrack.remote = allTurns
					.filter((t) => t.track === 'remote')
					.slice(-8)
					.map((turn, idx) => ({ seq: idx + 1, turn }))
			} else {
				ctx.recentTurns = ctx.recentTurns
					.filter((t) => !removedSet.has(t.id))
					.map((t) => updatedById.get(t.id) ?? t)
				for (const tr of ['mic', 'remote'] as const) {
					ctx.recentFinalByTrack[tr] = ctx.recentFinalByTrack[tr]
						.filter((e) => !removedSet.has(e.turn.id))
						.map((e) => {
							const u = updatedById.get(e.turn.id)
							return u ? { ...e, turn: u } : e
						})
				}
			}
			const latestUpdated = updatedTurns[updatedTurns.length - 1]
			if (latestUpdated?.text) {
				ctx.snippet = latestUpdated.text.slice(0, 90)
			}
		}

		return {
			revision: nextRevision,
			updatedTurns,
			removedTurnIds,
			skippedTurnIds,
			allTurns,
			lastTurnInfo,
		}
	}

	/**
	 * Atomically upsert/delete NLE lane clips and re-project transcript_turns via composeTimeline.
	 */
	applyTimelineClipEdits(
		meetingId: string,
		input: {
			upserts?: readonly TimelineClip[]
			deletes?: ReadonlyArray<{ track: AudioTrack; kind: TimelineLaneKind; key: string }>
			resolveSpeaker?: ComposeTimelineOptions['resolveSpeaker']
			source?: 'user' | 'ai'
			enforceFences?: boolean
			expectedRevision?: number
			rewindProgress?: boolean
			deferDerived?: boolean
		},
	): {
		revision: number
		turnCount: number
		turns: TranscriptTurn[]
		progressRewound: boolean
	} | null {
		let meta:
			{ title: string; dir_name: string; snippet: string; transcript_revision: number } | undefined
		let result:
			| { revision: number; turnCount: number; turns: TranscriptTurn[]; progressRewound: boolean }
			| undefined
		this.transaction(() => {
			meta = this.db
				.prepare('SELECT title, dir_name, snippet, transcript_revision FROM meetings WHERE id = ?')
				.get(meetingId) as
				| { title: string; dir_name: string; snippet: string; transcript_revision: number }
				| undefined
			if (!meta) return
			if (
				input.expectedRevision !== undefined &&
				Number(meta.transcript_revision) !== input.expectedRevision
			) {
				throw new OpenPlatformConflictError(
					'STALE_REVISION',
					`Transcript revision mismatch: expected ${input.expectedRevision}, actual ${Number(meta.transcript_revision)}`,
				)
			}
			const existingTurns = this.loadAllTurns(meetingId)
			const prevById = new Map(existingTurns.map((t) => [t.id, t]))
			const checkFences = input.source === 'ai' || Boolean(input.enforceFences)
			const fencedIds = checkFences ? this.getFencedTurnIds(meetingId) : null
			const beforeTimeline = this.loadMeetingTimeline(meetingId)
			const beforeFencedDiags =
				fencedIds && fencedIds.size > 0
					? new Map(
							composeTimelineWithDiagnostics(beforeTimeline.blocks, beforeTimeline.clips)
								.filter((d) => fencedIds.has(d.turn.id))
								.map((d) => [d.turn.id, d]),
						)
					: null
			const overlapsFencedRange = (track: AudioTrack, base: SampleSpan): boolean => {
				if (!beforeFencedDiags || beforeFencedDiags.size === 0) return false
				for (const d of beforeFencedDiags.values()) {
					if (d.track === track && base[0] < d.afterPiece && d.firstPiece < base[1]) {
						return true
					}
				}
				return false
			}

			// Track active clips across deletes + upserts to reject same-track and protected-lane overlaps atomically
			const clipMap = new Map<string, TimelineClip>()
			for (const c of beforeTimeline.clips) {
				clipMap.set(`${c.track}:${c.kind}:${c.key}`, c)
			}
			const protectedKinds = new Set<TimelineLaneKind>([
				'cut.user',
				'text.user',
				'take.asr',
				'take.external',
			])
			const extractBase = (c: TimelineClip): SampleSpan | null =>
				'base' in c.value && Array.isArray(c.value.base) ? c.value.base : null
			const findOverlappingProtected = (
				track: AudioTrack,
				base: SampleSpan,
				ignoreId?: string,
			): TimelineClip | null => {
				for (const [otherId, other] of clipMap) {
					if (otherId === ignoreId || other.track !== track || !protectedKinds.has(other.kind)) {
						continue
					}
					const otherBase = extractBase(other)
					if (otherBase && otherBase[0] < base[1] && base[0] < otherBase[1]) {
						return other
					}
				}
				return null
			}

			if (input.deletes && input.deletes.length > 0) {
				const delStmt = this.db.prepare(
					'DELETE FROM meeting_timeline_lanes WHERE meeting_id = ? AND track = ? AND lane = ? AND clip_key = ?',
				)
				for (const d of input.deletes) {
					if (d.kind === 'cut.auto' || d.kind === 'asset') {
						throw new OpenPlatformValidationError(
							'PROTECTED_TIMELINE_LANE',
							`Cannot delete immutable timeline lane '${d.kind}'`,
						)
					}
					if (input.source === 'ai' && protectedKinds.has(d.kind)) {
						throw new OpenPlatformConflictError(
							'PROTECTED_ROW_OVERLAP',
							`Automated AI timeline edit cannot delete protected '${d.kind}' clip (${d.track}:${d.key})`,
						)
					}
					const targetId = `${d.track}:${d.kind}:${d.key}`
					const existingClip = clipMap.get(targetId)
					const existingBase = existingClip ? extractBase(existingClip) : null
					if (existingBase && beforeFencedDiags && beforeFencedDiags.size > 0) {
						if (overlapsFencedRange(d.track, existingBase)) {
							throw new OpenPlatformConflictError(
								'FENCED_TURN_PROTECTED',
								`Protected timeline edit cannot delete clip intersecting cited turns (${d.track}:${d.kind}:${d.key})`,
							)
						}
					}
					if (
						existingBase &&
						(d.kind === 'cut.ai' || d.kind === 'timing.align' || input.source === 'ai')
					) {
						const hit = findOverlappingProtected(d.track, existingBase, targetId)
						if (hit) {
							throw new OpenPlatformConflictError(
								'PROTECTED_ROW_OVERLAP',
								`Cannot delete ${d.kind} clip supporting protected ${hit.kind} clip on track '${d.track}'`,
							)
						}
					}
					clipMap.delete(targetId)
					delStmt.run(meetingId, d.track, d.kind, d.key)
				}
			}
			if (input.upserts && input.upserts.length > 0) {
				const upsertStmt = this.db.prepare(
					`INSERT OR REPLACE INTO meeting_timeline_lanes (
						meeting_id, track, lane, clip_key, basis, payload_json
					) VALUES (?, ?, ?, ?, ?, ?)`,
				)
				const batchUpsertIds = new Set<string>()
				for (const clip of input.upserts) {
					if (!ALLOWED_TIMELINE_LANES.has(clip.kind)) {
						throw new OpenPlatformValidationError(
							'INVALID_TIMELINE_LANE',
							`Unsupported timeline lane: ${clip.kind}`,
						)
					}
					if (clip.kind === 'cut.auto' || clip.kind === 'asset') {
						throw new OpenPlatformValidationError(
							'PROTECTED_TIMELINE_LANE',
							`Cannot modify immutable timeline lane '${clip.kind}'`,
						)
					}
					if (input.source === 'ai' && protectedKinds.has(clip.kind)) {
						throw new OpenPlatformConflictError(
							'PROTECTED_ROW_OVERLAP',
							`Automated AI timeline edit cannot write protected '${clip.kind}' clip (${clip.track}:${clip.key})`,
						)
					}
					const selfId = `${clip.track}:${clip.kind}:${clip.key}`
					const prevSameKey = clipMap.get(selfId)
					const prevBase = prevSameKey ? extractBase(prevSameKey) : null
					if (prevBase && beforeFencedDiags && beforeFencedDiags.size > 0) {
						if (overlapsFencedRange(clip.track, prevBase)) {
							throw new OpenPlatformConflictError(
								'FENCED_TURN_PROTECTED',
								`Protected timeline edit cannot replace clip intersecting cited turns (${clip.track}:${clip.kind}:${clip.key})`,
							)
						}
					}
					if (
						prevBase &&
						(clip.kind === 'cut.ai' || clip.kind === 'timing.align' || input.source === 'ai')
					) {
						const hit = findOverlappingProtected(clip.track, prevBase, selfId)
						if (hit) {
							throw new OpenPlatformConflictError(
								'PROTECTED_ROW_OVERLAP',
								`Cannot replace ${clip.kind} clip supporting protected ${hit.kind} clip on track '${clip.track}'`,
							)
						}
					}
					const clipBase = extractBase(clip)
					if (clipBase && beforeFencedDiags && beforeFencedDiags.size > 0) {
						if (overlapsFencedRange(clip.track, clipBase)) {
							throw new OpenPlatformConflictError(
								'FENCED_TURN_PROTECTED',
								`Protected timeline edit cannot touch clip intersecting cited turns (${clip.track}:${clip.kind}:${clip.key})`,
							)
						}
					}
					if (clipBase) {
						for (const [otherId, other] of clipMap) {
							if (otherId === selfId || other.track !== clip.track) continue
							const otherBase = extractBase(other)
							if (!otherBase) continue
							const overlaps = otherBase[0] < clipBase[1] && clipBase[0] < otherBase[1]
							if (!overlaps) continue
							if (other.kind === clip.kind) {
								throw new OpenPlatformConflictError(
									'OVERLAPPING_TIMELINE_CLIP',
									`Overlapping ${clip.kind} clip on track '${clip.track}' (${clip.key} vs ${other.key})`,
								)
							}
							if (
								(clip.kind === 'take.asr' ||
									clip.kind === 'cut.ai' ||
									clip.kind === 'timing.align' ||
									input.source === 'ai') &&
								protectedKinds.has(other.kind)
							) {
								throw new OpenPlatformConflictError(
									'PROTECTED_ROW_OVERLAP',
									`Timeline ${clip.kind} clip cannot overlap protected ${other.kind} clip on track '${clip.track}'`,
								)
							}
							if (
								protectedKinds.has(clip.kind) &&
								clip.kind !== 'take.asr' &&
								other.kind === 'take.asr'
							) {
								throw new OpenPlatformConflictError(
									'PROTECTED_ROW_OVERLAP',
									`Protected ${clip.kind} clip cannot overlap active take.asr on track '${clip.track}'`,
								)
							}
							if (
								protectedKinds.has(clip.kind) &&
								batchUpsertIds.has(otherId) &&
								(other.kind === 'cut.ai' || other.kind === 'timing.align')
							) {
								throw new OpenPlatformConflictError(
									'PROTECTED_ROW_OVERLAP',
									`Batch cannot combine protected ${clip.kind} with overlapping ${other.kind} on track '${clip.track}'`,
								)
							}
						}
						clipMap.set(selfId, clip)
						batchUpsertIds.add(selfId)
					}
					let persistedClip: TimelineClip = clip
					if (input.resolveSpeaker && (clip.kind === 'cut.ai' || clip.kind === 'cut.user')) {
						const materializedStarts = clip.value.starts.map((st) => {
							const resolved = input.resolveSpeaker?.({
								track: clip.track,
								voice: st.voice,
								personId: st.personId,
								speakerOverride: st.speakerOverride,
							})
							const defaultRendered = st.voice?.trim() || (clip.track === 'mic' ? '我' : '远端')
							if (resolved && resolved !== defaultRendered && resolved !== st.speakerOverride) {
								return { ...st, speakerOverride: resolved }
							}
							return st
						})
						persistedClip = {
							...clip,
							value: { ...clip.value, starts: materializedStarts },
						}
					}
					upsertStmt.run(
						meetingId,
						persistedClip.track,
						persistedClip.kind,
						persistedClip.key,
						persistedClip.basis,
						JSON.stringify(persistedClip.value),
					)
				}
			}

			const { blocks, clips } = this.loadMeetingTimeline(meetingId)

			const rawDiags = composeTimelineWithDiagnostics(blocks, clips)
			const rawProjected = rawDiags.map((d) => d.turn)
			// Enforce post-transaction citation fence for automated AI edits (covers display, take, lexical bounds & exact samples)
			if (beforeFencedDiags && beforeFencedDiags.size > 0) {
				const afterById = new Map(rawDiags.map((d) => [d.turn.id, d]))
				for (const [fid, before] of beforeFencedDiags) {
					const after = afterById.get(fid)
					if (
						!after ||
						after.track !== before.track ||
						after.sourceLane !== before.sourceLane ||
						after.firstPiece !== before.firstPiece ||
						after.afterPiece !== before.afterPiece ||
						after.samples[0] !== before.samples[0] ||
						after.samples[1] !== before.samples[1] ||
						after.turn.speaker !== before.turn.speaker ||
						after.turn.text !== before.turn.text ||
						after.turn.startMs !== before.turn.startMs ||
						after.turn.endMs !== before.turn.endMs
					) {
						throw new OpenPlatformConflictError(
							'FENCED_TURN_PROTECTED',
							`Automated AI timeline edit cannot alter cited turn '${fid}'`,
						)
					}
				}
			}
			// Carry forward translation/paralinguistics ONLY when the underlying text/audio window is unchanged
			const enrichments = new Map<string, TurnEnrichment>()
			for (const nextTurn of rawProjected) {
				const prev = prevById.get(nextTurn.id)
				if (!prev) continue
				const enr: TurnEnrichment = {}
				if (prev.translation && prev.text === nextTurn.text) {
					enr.translation = prev.translation
				}
				if (
					prev.paralinguistics &&
					prev.track === nextTurn.track &&
					prev.startMs === nextTurn.startMs &&
					prev.endMs === nextTurn.endMs
				) {
					enr.paralinguistics = prev.paralinguistics
				}
				if (enr.translation || enr.paralinguistics) {
					enrichments.set(nextTurn.id, enr)
				}
			}
			const projected = composeTimeline(blocks, clips, {
				enrichments,
			})

			result = this.commitTranscriptReplacement(meetingId, meta, existingTurns, projected, {
				rewindProgress: input.rewindProgress,
			})
		})

		if (!result || !meta) return null
		if (!input.deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			atomicWriteFileSync(
				join(this.meetingDir(meta.dir_name), 'transcript.md'),
				serializeTranscriptToMarkdown(meta.title, result.turns),
			)
		}
		return result
	}

	/**
	 * Safely attach asynchronous Translation or Audio-Jev enrichment to a projected row
	 * ONLY if its underlying text / audio bounds still match (never mutates NLE lanes).
	 */
	updateTurnEnrichment(
		meetingId: string,
		turnId: string,
		patch: { translation?: string | null; paralinguistics?: TurnParalinguistics | null },
		guard?: {
			expectedTrack?: AudioTrack
			expectedText?: string
			expectedStartMs?: number
			expectedEndMs?: number
			deferDerived?: boolean
		},
	): TranscriptTurn | null {
		let updated: TranscriptTurn | null = null
		const deferDerived = Boolean(guard?.deferDerived)

		this.transaction(() => {
			const current = this.getTurnById(meetingId, turnId)
			if (!current) return
			if (guard?.expectedTrack !== undefined && current.track !== guard.expectedTrack) return
			if (guard?.expectedText !== undefined && current.text !== guard.expectedText) return
			if (guard?.expectedStartMs !== undefined && current.startMs !== guard.expectedStartMs) return
			if (guard?.expectedEndMs !== undefined && current.endMs !== guard.expectedEndMs) return

			const nextTranslation =
				patch.translation === undefined
					? (current.translation ?? null)
					: patch.translation === null
						? null
						: patch.translation
			const nextPara =
				patch.paralinguistics === undefined
					? (current.paralinguistics ?? null)
					: patch.paralinguistics

			this.stmt(
				`UPDATE transcript_turns
				 SET translation = ?, paralinguistics_json = ?
				 WHERE meeting_id = ? AND id = ?`,
			).run(nextTranslation, nextPara ? JSON.stringify(nextPara) : null, meetingId, turnId)

			const nextTurn: TranscriptTurn = {
				...current,
				...(nextTranslation ? { translation: nextTranslation } : {}),
				...(nextPara ? { paralinguistics: nextPara } : {}),
			}
			if (!nextTranslation) delete nextTurn.translation
			if (!nextPara) delete nextTurn.paralinguistics
			updated = nextTurn

			const ctx = this.liveContexts.get(meetingId)
			if (ctx) {
				const idx = ctx.recentTurns.findIndex((t) => t.id === turnId)
				if (idx >= 0) ctx.recentTurns[idx] = nextTurn
				const tl = ctx.recentFinalByTrack[nextTurn.track]
				const tidx = tl.findIndex((item) => item.turn.id === turnId)
				if (tidx >= 0) tl[tidx] = { ...tl[tidx]!, turn: nextTurn }
			}

			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
		})

		return updated
	}

	upsertLiveTurn(
		meetingId: string,
		turn: TranscriptTurn,
		options?: { deferDerived?: boolean },
	): boolean {
		const ctx = this.getLiveTurnContext(meetingId)
		if (!ctx) return false
		const deferDerived = Boolean(options?.deferDerived)

		this.transaction(() => {
			const existing = this.stmt(
				'SELECT seq, text FROM transcript_turns WHERE meeting_id = ? AND id = ?',
			).get(meetingId, turn.id) as { seq: number; text: string } | undefined

			let rowSeq: number
			if (existing) {
				rowSeq = Number(existing.seq)
				this.stmt(
					`UPDATE transcript_turns
					 SET track = ?, speaker = ?, at_clock = ?, start_ms = ?, end_ms = ?,
						 text = ?, translation = ?, is_final = ?, refined = ?, overlap = ?, paralinguistics_json = ?
					 WHERE meeting_id = ? AND id = ?`,
				).run(
					turn.track,
					turn.speaker,
					turn.at,
					turn.startMs,
					turn.endMs,
					turn.text,
					turn.translation ?? null,
					turn.final ? 1 : 0,
					turn.refined ? 1 : 0,
					turn.overlap ? 1 : 0,
					turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
					meetingId,
					turn.id,
				)
			} else {
				const maxRow = this.stmt(
					'SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_turns WHERE meeting_id = ?',
				).get(meetingId) as { m: number }
				rowSeq = Number(maxRow.m) + 1
				this.stmt(
					`INSERT INTO transcript_turns (
						meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
						text, translation, is_final, refined, overlap, paralinguistics_json
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					meetingId,
					turn.id,
					rowSeq,
					turn.track,
					turn.speaker,
					turn.at,
					turn.startMs,
					turn.endMs,
					turn.text,
					turn.translation ?? null,
					turn.final ? 1 : 0,
					turn.refined ? 1 : 0,
					turn.overlap ? 1 : 0,
					turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
				)
				ctx.turnCount += 1
			}

			const existingIdx = ctx.recentTurns.findIndex((t) => t.id === turn.id)
			if (existingIdx >= 0) {
				ctx.recentTurns[existingIdx] = turn
			} else if (!existing) {
				ctx.recentTurns.push(turn)
				if (ctx.recentTurns.length > 24) {
					ctx.recentTurns.shift()
				}
			}

			if (turn.final) {
				const trackList = ctx.recentFinalByTrack[turn.track]
				const trackIdx = trackList.findIndex((item) => item.turn.id === turn.id)
				if (trackIdx >= 0) {
					trackList[trackIdx] = { seq: rowSeq, turn }
				} else if (!existing) {
					trackList.push({ seq: rowSeq, turn })
					if (trackList.length > 8) {
						trackList.shift()
					}
				}
			}

			const turnHasEn = /[a-zA-Z]{4,}/.test(turn.text)
			const turnHasZh = /[\u4e00-\u9fff]/.test(turn.text)
			if (turnHasEn) ctx.hasEn = true
			if (turnHasZh) ctx.hasZh = true
			if (existing && existing.text !== turn.text && (!turnHasEn || !turnHasZh)) {
				if (!turnHasEn && ctx.hasEn && /[a-zA-Z]{4,}/.test(existing.text)) {
					ctx.hasEn =
						ctx.recentTurns.some((t) => /[a-zA-Z]{4,}/.test(t.text)) ||
						(ctx.turnCount > ctx.recentTurns.length &&
							this.loadAllTurns(meetingId).some((t) => /[a-zA-Z]{4,}/.test(t.text)))
				}
				if (!turnHasZh && ctx.hasZh && /[\u4e00-\u9fff]/.test(existing.text)) {
					ctx.hasZh =
						ctx.recentTurns.some((t) => /[\u4e00-\u9fff]/.test(t.text)) ||
						(ctx.turnCount > ctx.recentTurns.length &&
							this.loadAllTurns(meetingId).some((t) => /[\u4e00-\u9fff]/.test(t.text)))
				}
			}

			const snippet = turn.text.slice(0, 90) || ctx.snippet
			ctx.snippet = snippet
			const languages = ctx.hasEn && ctx.hasZh ? '中英' : ctx.hasEn ? 'English' : '中文'

			this.stmt(
				'UPDATE meetings SET snippet = ?, languages = ?, turn_count = ?, transcript_revision = transcript_revision + 1, updated_at = ? WHERE id = ?',
			).run(snippet, languages, ctx.turnCount, new Date().toISOString(), meetingId)

			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert', false, true)
		})

		if (!deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			writeFileSync(
				join(this.meetingDir(ctx.dirName), 'transcript.md'),
				serializeTranscriptToMarkdown(ctx.title, this.loadAllTurns(meetingId)),
				'utf8',
			)
		}
		return true
	}

	updateTurnSpeakersBatch(
		meetingId: string,
		updates: ReadonlyArray<{ id: string; speaker: string }>,
		options?: { deferDerived?: boolean; source?: 'user' | 'ai' },
	): TranscriptTurn[] {
		const meta = this.stmt('SELECT title, dir_name FROM meetings WHERE id = ?').get(meetingId) as
			{ title: string; dir_name: string } | undefined
		if (!meta) return []
		if (updates.length === 0) return this.loadAllTurns(meetingId)
		const deferDerived = Boolean(options?.deferDerived)
		const source = options?.source ?? 'user'

		this.transaction(() => {
			const updateStmt = this.stmt(
				'UPDATE transcript_turns SET speaker = ? WHERE meeting_id = ? AND id = ?',
			)
			const byId = new Map<string, string>()
			for (const item of updates) {
				byId.set(item.id, item.speaker)
			}

			// Compile speaker updates into scoped cut.user / cut.ai clips — NEVER mutating frozen cut.auto evidence!
			const { blocks, clips } = this.loadMeetingTimeline(meetingId)
			const diags = blocks.length > 0 ? composeTimelineWithDiagnostics(blocks, clips) : []
			const diagById = new Map(diags.map((d) => [d.turn.id, d]))
			const upsertLane = this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			)

			const fencedIds = source === 'ai' ? this.getFencedTurnIds(meetingId) : null
			const multiTakeUpdatedIds = new Set<string>()
			for (const clip of clips) {
				if ((clip.kind === 'take.external' || clip.kind === 'take.asr') && clip.value.turns) {
					if (source === 'ai' && clip.kind === 'take.external') continue // AI never overwrites external takes
					let touched = false
					const nextTakeTurns = clip.value.turns.map((tt) => {
						const nextSpeaker = byId.get(tt.id)
						if (!nextSpeaker || tt.speaker === nextSpeaker) return tt
						if (source === 'ai' && fencedIds?.has(tt.id)) return tt
						touched = true
						multiTakeUpdatedIds.add(tt.id)
						return { ...tt, speaker: nextSpeaker }
					})
					if (touched) {
						const nextTake: AlternateTakeClip = { ...clip.value, turns: nextTakeTurns }
						upsertLane.run(
							meetingId,
							clip.track,
							clip.kind,
							clip.key,
							computeClipBasis(nextTake),
							JSON.stringify(nextTake),
						)
					}
				}
			}

			let appliedCount = 0
			for (const item of updates) {
				const diag = diagById.get(item.id)
				// Automatic AI speaker merges NEVER override explicit user/external takes or cited/annotated rows
				if (
					source === 'ai' &&
					(fencedIds?.has(item.id) ||
						diag?.sourceLane === 'cut.user' ||
						diag?.sourceLane === 'take.external')
				) {
					continue
				}
				updateStmt.run(item.speaker, meetingId, item.id)
				appliedCount += 1

				if (diag && !multiTakeUpdatedIds.has(item.id) && diag.afterPiece > diag.firstPiece) {
					const targetLane: TimelineLaneKind = source === 'ai' ? 'cut.ai' : 'cut.user'
					const keyPrefix = source === 'ai' ? 'ai-spk-' : 'u-spk-'
					const plan: CutPlan = {
						base: [diag.firstPiece, diag.afterPiece],
						starts: [
							{
								id: diag.turn.id,
								at: diag.firstPiece,
								voice: source === 'ai' ? item.speaker : diag.voice,
								...(diag.personId ? { personId: diag.personId } : {}),
								speakerOverride: item.speaker,
								confidence: source === 'user' ? 1 : diag.confidence,
								flags: source === 'user' ? (diag.turn.overlap ? ['overlap'] : []) : diag.flags,
								...(diag.turn.overlap ? { overlap: true } : {}),
								...(diag.turn.refined ? { refined: true } : {}),
							},
						],
					}
					upsertLane.run(
						meetingId,
						diag.track,
						targetLane,
						`${keyPrefix}${diag.turn.id}`,
						computeClipBasis(plan),
						JSON.stringify(plan),
					)
				}
			}

			if (appliedCount === 0) return

			this.stmt(
				'UPDATE meetings SET transcript_revision = transcript_revision + 1, updated_at = ? WHERE id = ?',
			).run(new Date().toISOString(), meetingId)
			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		const nextTurns = this.loadAllTurns(meetingId)
		if (!deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			atomicWriteFileSync(
				join(this.meetingDir(meta.dir_name), 'transcript.md'),
				serializeTranscriptToMarkdown(meta.title, nextTurns),
			)
		}
		return nextTurns
	}

	/**
	 * Compile scoped turn text edits (refinement / term replacement / entity propagation)
	 * into non-destructive text.user clips while keeping Take 0 RAW and unrelated lanes intact.
	 */
	updateTurnsTextBatch(
		meetingId: string,
		updates: ReadonlyArray<{
			id: string
			text: string
			translation?: string | null
			refined?: boolean
		}>,
		options?: { deferDerived?: boolean; source?: 'user' | 'ai' },
	): TranscriptTurn[] {
		const meta = this.stmt('SELECT title, dir_name FROM meetings WHERE id = ?').get(meetingId) as
			{ title: string; dir_name: string } | undefined
		if (!meta) return []
		if (updates.length === 0) return this.loadAllTurns(meetingId)
		const deferDerived = Boolean(options?.deferDerived)
		const source = options?.source ?? 'user'

		this.transaction(() => {
			const fencedIds = source === 'ai' ? this.getFencedTurnIds(meetingId) : null
			const filteredUpdates =
				source === 'ai' && fencedIds && fencedIds.size > 0
					? updates.filter((u) => !fencedIds.has(u.id))
					: updates
			if (filteredUpdates.length === 0) return

			const { blocks, clips } = this.loadMeetingTimeline(meetingId)
			const diags = blocks.length > 0 ? composeTimelineWithDiagnostics(blocks, clips) : []
			const diagById = new Map(diags.map((d) => [d.turn.id, d]))
			const byId = new Map(filteredUpdates.map((u) => [u.id, u]))
			const upsertLane = this.stmt(
				`INSERT OR REPLACE INTO meeting_timeline_lanes (
					meeting_id, track, lane, clip_key, basis, payload_json
				) VALUES (?, ?, ?, ?, ?, ?)`,
			)

			// Update multi-turn takes in place if the edited turn originated from take.external or take.asr
			const multiTakeUpdatedIds = new Set<string>()
			for (const clip of clips) {
				if ((clip.kind === 'take.external' || clip.kind === 'take.asr') && clip.value.turns) {
					if (source === 'ai' && clip.kind === 'take.external') continue
					let touched = false
					const nextPieces: string[] = []
					const nextTimes: SampleSpan[] = []
					const nextTurns: AlternateTakeTurn[] = []
					for (const tt of clip.value.turns) {
						const edit = byId.get(tt.id)
						const oldSlice = clip.value.pieces.slice(tt.first, tt.after)
						const oldLo = clip.value.times[tt.first]?.[0] ?? clip.value.pcm[0]
						const oldHi = clip.value.times[tt.after - 1]?.[1] ?? clip.value.pcm[1]
						const firstIdx = nextPieces.length
						if (edit) {
							touched = true
							multiTakeUpdatedIds.add(tt.id)
							const tok = tokenizeLosslessPieces(edit.text)
							for (const p of tok) {
								nextPieces.push(p)
								nextTimes.push([oldLo, oldHi])
							}
							nextTurns.push({
								...tt,
								first: firstIdx,
								after: nextPieces.length,
								...(edit.refined !== undefined ? { refined: edit.refined } : {}),
							})
						} else {
							for (let i = 0; i < oldSlice.length; i++) {
								nextPieces.push(oldSlice[i]!)
								nextTimes.push(clip.value.times[tt.first + i] ?? [oldLo, oldHi])
							}
							nextTurns.push({ ...tt, first: firstIdx, after: nextPieces.length })
						}
					}
					if (touched) {
						const nextTake: AlternateTakeClip = {
							...clip.value,
							pieces: nextPieces,
							times: nextTimes,
							turns: nextTurns,
						}
						upsertLane.run(
							meetingId,
							clip.track,
							clip.kind,
							clip.key,
							computeClipBasis(nextTake),
							JSON.stringify(nextTake),
						)
					}
				}
			}

			const updateTurnStmt = this.stmt(
				`UPDATE transcript_turns
				 SET text = ?, translation = CASE WHEN ? = 1 THEN ? ELSE translation END, refined = COALESCE(?, refined)
				 WHERE meeting_id = ? AND id = ?`,
			)
			let appliedCount = 0
			for (const item of filteredUpdates) {
				const diag = diagById.get(item.id)
				if (source === 'ai' && diag?.sourceLane === 'take.external') continue
				const writesTextUser =
					Boolean(diag) &&
					!multiTakeUpdatedIds.has(item.id) &&
					(diag?.afterPiece ?? 0) > (diag?.firstPiece ?? 0)
				// Match composeTimeline projection strictly: any text.user clip composes refined = true
				const effectiveRefined = writesTextUser
					? 1
					: item.refined !== undefined
						? item.refined
							? 1
							: 0
						: null
				const textChanged = diag ? diag.turn.text !== item.text.trim() : true
				const shouldUpdateTranslation =
					item.translation !== undefined || (source === 'user' && textChanged)
				updateTurnStmt.run(
					item.text,
					shouldUpdateTranslation ? 1 : 0,
					item.translation !== undefined ? item.translation : null,
					effectiveRefined,
					meetingId,
					item.id,
				)
				appliedCount += 1
				if (writesTextUser && diag) {
					const fix: TextFixClip = {
						base: [diag.firstPiece, diag.afterPiece],
						display: item.text,
					}
					upsertLane.run(
						meetingId,
						diag.track,
						'text.user',
						`u-txt-${diag.turn.id}`,
						computeClipBasis(fix),
						JSON.stringify(fix),
					)
				}
			}

			if (appliedCount === 0) return

			this.stmt(
				'UPDATE meetings SET transcript_revision = transcript_revision + 1, updated_at = ? WHERE id = ?',
			).run(new Date().toISOString(), meetingId)
			if (deferDerived) {
				this.ftsDirtyMeetings.add(meetingId)
				this.transcriptMdDirtyMeetings.add(meetingId)
			} else {
				this.ftsDirtyMeetings.delete(meetingId)
				this.refreshFtsForMeeting(meetingId)
			}
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		const nextTurns = this.loadAllTurns(meetingId)
		const ctx = this.liveContexts.get(meetingId)
		if (ctx) {
			const byIdNext = new Map(nextTurns.map((t) => [t.id, t]))
			ctx.recentTurns = ctx.recentTurns.map((t) => byIdNext.get(t.id) ?? t)
			for (const tr of ['mic', 'remote'] as const) {
				ctx.recentFinalByTrack[tr] = ctx.recentFinalByTrack[tr].map((entry) => ({
					...entry,
					turn: byIdNext.get(entry.turn.id) ?? entry.turn,
				}))
			}
		}
		if (!deferDerived) {
			this.transcriptMdDirtyMeetings.delete(meetingId)
			atomicWriteFileSync(
				join(this.meetingDir(meta.dir_name), 'transcript.md'),
				serializeTranscriptToMarkdown(meta.title, nextTurns),
			)
		}
		return nextTurns
	}

	appendOrUpdateTurn(meetingId: string, turn: TranscriptTurn): TranscriptTurn[] {
		if (!this.upsertLiveTurn(meetingId, turn, { deferDerived: false })) {
			return []
		}
		return this.loadAllTurns(meetingId)
	}

	replaceAllTurns(
		meetingId: string,
		turns: readonly TranscriptTurn[],
		options?: { rewindProgress?: boolean },
	): void {
		const meta = this.db
			.prepare('SELECT title, dir_name, snippet, transcript_revision FROM meetings WHERE id = ?')
			.get(meetingId) as
			{ title: string; dir_name: string; snippet: string; transcript_revision: number } | undefined
		if (!meta) return

		this.transaction(() => {
			const existingTurns = options?.rewindProgress ? this.loadAllTurns(meetingId) : []
			this.syncExternalTurnsToNleLanes(meetingId, turns)
			this.commitTranscriptReplacement(meetingId, meta, existingTurns, turns, {
				rewindProgress: options?.rewindProgress,
			})
		})

		atomicWriteFileSync(
			join(this.meetingDir(meta.dir_name), 'transcript.md'),
			serializeTranscriptToMarkdown(meta.title, turns),
		)
	}

	saveWorkspace(meetingId: string, workspace: WorkspaceDocument): void {
		const row = this.db
			.prepare(
				`SELECT m.title, m.dir_name, m.description, m.agenda, m.snippet,
					d.notes_json, d.notes_revision, d.workspace_revision
				 FROM meetings m
				 JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.id = ?`,
			)
			.get(meetingId) as
			| {
					title: string
					dir_name: string
					description: string
					agenda: string
					snippet: string
					notes_json: string
					notes_revision: number
					workspace_revision: number
			  }
			| undefined
		if (!row) return

		const normalizedSummary = normalizeAndValidateNotes({
			overview: workspace.executiveSummary.overview,
			decisions: workspace.executiveSummary.decisions,
			actions: workspace.executiveSummary.actions.filter(
				(a) => typeof a?.text === 'string' && a.text.trim().length > 0,
			),
		})
		const nextWsRev = Math.max(Number(row.workspace_revision ?? 1) + 1, workspace.revision)
		const nextWorkspace: WorkspaceDocument = {
			...workspace,
			revision: nextWsRev,
			executiveSummary: {
				overview: normalizedSummary.overview,
				decisions: normalizedSummary.decisions,
				actions: normalizedSummary.actions,
			},
		}
		const overview = normalizedSummary.overview
		const decisions = normalizedSummary.decisions
		const snippet =
			row.description || overview.slice(0, 90) || row.agenda.split('\n')[0]?.slice(0, 90) || ''
		const updatedAt = new Date().toISOString()

		let syncedNotes: PostMeetingNotes | null = null
		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE meetings
					 SET overview = ?, decisions_json = ?, snippet = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(overview, JSON.stringify(decisions), snippet, updatedAt, meetingId)

			const notesPopulatedBefore = Number(row.notes_revision ?? 0) > 0
			if (notesPopulatedBefore) {
				const existingNotes = parseJson<PostMeetingNotes>(row.notes_json, {
					overview: '',
					decisions: [],
					actions: [],
					risks: [],
					chapters: [],
				})
				if (JSON.stringify(existingNotes.actions) !== JSON.stringify(normalizedSummary.actions)) {
					syncedNotes = {
						...existingNotes,
						actions: normalizedSummary.actions,
					}
					this.db
						.prepare(
							`UPDATE meeting_documents
							 SET workspace_json = ?, notes_json = ?, workspace_revision = ?,
							     notes_revision = notes_revision + 1, updated_at = ?
							 WHERE meeting_id = ?`,
						)
						.run(
							JSON.stringify(nextWorkspace),
							JSON.stringify(syncedNotes),
							nextWsRev,
							updatedAt,
							meetingId,
						)
				} else {
					this.db
						.prepare(
							`UPDATE meeting_documents
							 SET workspace_json = ?, workspace_revision = ?, updated_at = ?
							 WHERE meeting_id = ?`,
						)
						.run(JSON.stringify(nextWorkspace), nextWsRev, updatedAt, meetingId)
				}
			} else {
				this.db
					.prepare(
						`UPDATE meeting_documents
						 SET workspace_json = ?, workspace_revision = ?, updated_at = ?
						 WHERE meeting_id = ?`,
					)
					.run(JSON.stringify(nextWorkspace), nextWsRev, updatedAt, meetingId)
			}

			this.refreshFtsForMeeting(meetingId)
			this.markSyncDirty('meeting', meetingId, 'upsert')
		})

		atomicWriteFileSync(
			join(this.meetingDir(row.dir_name), 'workspace.md'),
			serializeWorkspaceToMarkdown(nextWorkspace),
		)
		if (syncedNotes) {
			atomicWriteFileSync(
				join(this.meetingDir(row.dir_name), 'notes.md'),
				serializeNotesToMarkdown(row.title, syncedNotes),
			)
		}
	}

	saveNotes(
		meetingId: string,
		notes: PostMeetingNotes,
		options?: { clearNotesStale?: boolean; setNotesStale?: boolean },
	): void {
		const exists = this.db.prepare('SELECT 1 FROM meetings WHERE id = ?').get(meetingId)
		if (!exists) return
		this.putMeetingNotes(meetingId, notes, {
			clearNotesStale: options?.clearNotesStale ?? false,
			setNotesStale: options?.setNotesStale,
		})
	}

	upsertAnnotation(annotation: UserAnnotation): UserAnnotation {
		const summary = this.getMeetingSummary(annotation.meetingId)
		if (!summary) return annotation

		this.transaction(() => {
			const exists = this.db
				.prepare('SELECT id FROM annotations WHERE id = ?')
				.get(annotation.id) as { id: string } | undefined

			if (exists) {
				this.db
					.prepare(
						`UPDATE annotations
						 SET scope = ?, target_id = ?, quote = ?, note = ?, status = ?, result = ?
						 WHERE id = ?`,
					)
					.run(
						annotation.scope,
						annotation.targetId,
						annotation.quote,
						annotation.note,
						annotation.status,
						annotation.result ?? null,
						annotation.id,
					)
			} else {
				const maxRow = this.db
					.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM annotations WHERE meeting_id = ?')
					.get(annotation.meetingId) as { m: number }
				this.db
					.prepare(
						`INSERT INTO annotations (
							id, meeting_id, seq, scope, target_id, quote, note, status, result, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						annotation.id,
						annotation.meetingId,
						Number(maxRow.m) + 1,
						annotation.scope,
						annotation.targetId,
						annotation.quote,
						annotation.note,
						annotation.status,
						annotation.result ?? null,
						annotation.createdAt,
					)
			}
			this.refreshFtsForMeeting(annotation.meetingId)
			this.markSyncDirty('meeting', annotation.meetingId, 'upsert')
		})

		const annRows = this.db
			.prepare(
				`SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
				 FROM annotations WHERE meeting_id = ? ORDER BY seq DESC`,
			)
			.all(annotation.meetingId) as Array<Record<string, unknown>>
		this.writeMeetingMetaAndContext(summary, annRows.map(mapAnnotationRow))
		return annotation
	}

	savePluginRun(run: PluginRunRecord): void {
		const fileCount = countPluginRunDeliverables(run)
		const localOnly = isLocalOnlyPluginRun(run)
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO plugin_runs (
						run_id, plugin_id, command_id, scope, status, file_count, run_json, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(run_id) DO UPDATE SET
						status = excluded.status,
						file_count = excluded.file_count,
						run_json = excluded.run_json`,
				)
				.run(
					run.runId,
					run.pluginId,
					run.commandId,
					run.scope,
					run.status,
					fileCount,
					JSON.stringify(run),
					run.createdAt,
				)

			this.db.prepare('DELETE FROM plugin_run_meetings WHERE run_id = ?').run(run.runId)
			const insertLink = this.db.prepare(
				'INSERT OR IGNORE INTO plugin_run_meetings (run_id, meeting_id) VALUES (?, ?)',
			)
			const existsStmt = this.db.prepare('SELECT id FROM meetings WHERE id = ?')
			const linkedIds: string[] = []
			for (const meetingId of run.meetingIds) {
				if (existsStmt.get(meetingId)) {
					insertLink.run(run.runId, meetingId)
					linkedIds.push(meetingId)
				}
			}

			if (run.scope === 'meeting') {
				const recalcStmt = this.db.prepare(`
					UPDATE meetings
					SET artifact_count = COALESCE((
						SELECT SUM(pr.file_count)
						FROM plugin_run_meetings prm
						JOIN plugin_runs pr ON pr.run_id = prm.run_id
						WHERE prm.meeting_id = ?
						  AND pr.status = 'succeeded'
						  AND pr.scope = 'meeting'
					), 0)
					WHERE id = ?
				`)
				for (const meetingId of linkedIds) {
					recalcStmt.run(meetingId, meetingId)
					if (!localOnly) {
						this.markSyncDirty('meeting', meetingId, 'upsert')
					}
				}
			}
		})
	}

	getPluginRun(runId: string): PluginRunRecord | null {
		const row = this.db.prepare('SELECT run_json FROM plugin_runs WHERE run_id = ?').get(runId) as
			{ run_json: string } | undefined
		if (!row) return null
		try {
			return JSON.parse(row.run_json) as PluginRunRecord
		} catch {
			return null
		}
	}

	listAnnotationsByStatus(
		statuses: ReadonlyArray<UserAnnotation['status']>,
		meetingId?: string,
	): UserAnnotation[] {
		if (statuses.length === 0) return []
		const placeholders = statuses.map(() => '?').join(', ')
		const sql = meetingId
			? `SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
			   FROM annotations
			   WHERE meeting_id = ? AND status IN (${placeholders})
			   ORDER BY seq ASC`
			: `SELECT id, meeting_id, scope, target_id, quote, note, status, result, created_at
			   FROM annotations
			   WHERE status IN (${placeholders})
			   ORDER BY meeting_id ASC, seq ASC`
		const rows = (
			meetingId
				? this.db.prepare(sql).all(meetingId, ...statuses)
				: this.db.prepare(sql).all(...statuses)
		) as Array<Record<string, unknown>>
		return rows.map(mapAnnotationRow)
	}

	listMeetingIdsNeedingBootRehydration(): string[] {
		const rows = this.db
			.prepare(
				`SELECT DISTINCT m.id AS id
				 FROM meetings m
				 LEFT JOIN meeting_documents d ON d.meeting_id = m.id
				 WHERE m.status IN ('live', 'paused')
				 OR EXISTS (
				   SELECT 1 FROM annotations a
				   WHERE a.meeting_id = m.id AND a.status IN ('revising', 'pending')
				 )
				 OR EXISTS (
				   SELECT 1 FROM meeting_capture_journal j
				   WHERE j.meeting_id = m.id
				     AND (
				       j.outcome = 'unresolved'
				       OR (j.outcome = 'committed' AND j.calibration_status IN ('pending', 'retrying'))
				     )
				 )
				 OR (
				   m.translation_json LIKE '%"enabled":true%'
				   AND EXISTS (
				     SELECT 1 FROM transcript_turns t
				     WHERE t.meeting_id = m.id
				       AND TRIM(t.text) <> ''
				       AND (t.translation IS NULL OR TRIM(t.translation) = '')
				   )
				 )
				 OR (
				   m.status = 'completed'
				   AND d.roso_progress_json LIKE '%"notesStale":true%'
				 )`,
			)
			.all() as Array<{ id: string }>
		return rows.map((r) => r.id)
	}

	failStaleRunningPluginRuns(): number {
		const rows = this.db
			.prepare("SELECT run_id, run_json FROM plugin_runs WHERE status IN ('running', 'queued')")
			.all() as Array<{ run_id: string; run_json: string }>
		if (rows.length === 0) return 0
		let updated = 0
		this.transaction(() => {
			for (const row of rows) {
				try {
					const parsed = JSON.parse(row.run_json) as PluginRunRecord
					const failed: PluginRunRecord = {
						...parsed,
						status: 'failed',
						cancelled: true,
						results: [],
						error: parsed.error || 'Interrupted by daemon restart',
					}
					this.db
						.prepare(
							`UPDATE plugin_runs
							 SET status = 'failed', file_count = 0, run_json = ?
							 WHERE run_id = ?`,
						)
						.run(JSON.stringify(failed), row.run_id)
					updated += 1
				} catch {
					// Skip unparseable rows
				}
			}
		})
		return updated
	}

	listPluginRuns(limit = 200): PluginRunRecord[] {
		const rows = this.db
			.prepare('SELECT run_json FROM plugin_runs ORDER BY created_at DESC LIMIT ?')
			.all(Math.max(1, limit)) as Array<{ run_json: string }>
		return rows.map((r) => JSON.parse(r.run_json) as PluginRunRecord)
	}

	rebuildIndexFromFiles(): { rebuiltMeetings: number } {
		const meetingsRoot = join(this.rootDir, 'meetings')
		if (!existsSync(meetingsRoot)) return { rebuiltMeetings: 0 }
		let count = 0

		this.transaction(() => {
			for (const entry of readdirSync(meetingsRoot, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue
				const dir = join(meetingsRoot, entry.name)
				const metaPath = join(dir, 'meta.json')
				if (!existsSync(metaPath)) continue
				try {
					const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as MeetingSummary
					const exists = this.db.prepare('SELECT 1 FROM meetings WHERE id = ?').get(meta.id)
					if (exists) {
						this.refreshFtsForMeeting(meta.id)
					} else {
						const transcriptText = existsSync(join(dir, 'transcript.md'))
							? readFileSync(join(dir, 'transcript.md'), 'utf8')
							: ''
						const notesText = existsSync(join(dir, 'notes.md'))
							? readFileSync(join(dir, 'notes.md'), 'utf8')
							: ''
						this.db.prepare('DELETE FROM meetings_fts WHERE meeting_id = ?').run(meta.id)
						this.db
							.prepare('INSERT INTO meetings_fts (meeting_id, title, body_text) VALUES (?, ?, ?)')
							.run(
								meta.id,
								meta.title,
								`${meta.description ?? ''}\n${meta.agenda}\n${transcriptText}\n${notesText}`,
							)
					}
					count++
				} catch {
					// Skip malformed directories
				}
			}

			const threadRows = this.db.prepare('SELECT id FROM vault_ai_threads').all() as Array<{
				id: string
			}>
			for (const row of threadRows) {
				this.refreshVaultAiFts(row.id)
			}
		})
		return { rebuiltMeetings: count }
	}

	getSyncMeta(key: string): string | null {
		const row = this.db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key) as
			{ value: string } | undefined
		return row ? String(row.value) : null
	}

	setSyncMeta(key: string, value: string): void {
		this.db
			.prepare(
				`INSERT INTO sync_meta (key, value) VALUES (?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			)
			.run(key, value)
	}

	getSyncEntity(entityType: SyncEntityType, entityId: string): SyncEntityRow | null {
		const row = this.db
			.prepare(
				`SELECT entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, base_hashes_json, updated_at
				 FROM sync_entities WHERE entity_type = ? AND entity_id = ?`,
			)
			.get(entityType, entityId) as Record<string, unknown> | undefined
		if (!row) return null
		const baseHashes = parseJson<MeetingResourceHashes | undefined>(row.base_hashes_json, undefined)
		return {
			entityType: String(row.entity_type) as SyncEntityType,
			entityId: String(row.entity_id),
			cloudVersion: Number(row.cloud_version),
			dirty: Number(row.dirty) !== 0,
			deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
			contentSha256: String(row.content_sha256 ?? ''),
			...(baseHashes ? { baseHashes } : {}),
			updatedAt: String(row.updated_at),
		}
	}

	listDirtySyncEntities(): SyncEntityRow[] {
		const rows = this.db
			.prepare(
				`SELECT entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, base_hashes_json, updated_at
				 FROM sync_entities
				 WHERE dirty = 1
				 ORDER BY
					CASE entity_type
						WHEN 'tag' THEN 1
						WHEN 'series' THEN 2
						WHEN 'glossary' THEN 3
						WHEN 'meeting' THEN 4
						ELSE 5
					END ASC,
					updated_at ASC`,
			)
			.all() as Array<Record<string, unknown>>
		return rows.map((row) => {
			const baseHashes = parseJson<MeetingResourceHashes | undefined>(
				row.base_hashes_json,
				undefined,
			)
			return {
				entityType: String(row.entity_type) as SyncEntityType,
				entityId: String(row.entity_id),
				cloudVersion: Number(row.cloud_version),
				dirty: true,
				deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
				contentSha256: String(row.content_sha256 ?? ''),
				...(baseHashes ? { baseHashes } : {}),
				updatedAt: String(row.updated_at),
			}
		})
	}

	countDirtySyncEntities(): number {
		const row = this.db
			.prepare('SELECT COUNT(*) AS c FROM sync_entities WHERE dirty = 1')
			.get() as { c: number }
		return Number(row.c ?? 0)
	}

	markSyncEntitySynced(
		entityType: SyncEntityType,
		entityId: string,
		cloudVersion: number,
		contentSha256 = '',
		deletedAt: string | null = null,
		expectedMutationGen?: number,
		baseHashes?: MeetingResourceHashes,
	): void {
		if (entityType === 'meeting') {
			this.liveContexts.delete(entityId)
		}
		const mutatedSinceRead =
			expectedMutationGen !== undefined &&
			this.getSyncMutationGen(entityType, entityId) !== expectedMutationGen
				? 1
				: 0
		const nowIso = new Date().toISOString()
		const baseHashesJson = baseHashes ? JSON.stringify(baseHashes) : ''
		this.db
			.prepare(
				`INSERT INTO sync_entities (
					entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, base_hashes_json, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(entity_type, entity_id) DO UPDATE SET
					cloud_version = excluded.cloud_version,
					dirty = excluded.dirty,
					deleted_at = CASE WHEN excluded.dirty = 1 THEN sync_entities.deleted_at ELSE excluded.deleted_at END,
					content_sha256 = CASE WHEN excluded.content_sha256 != '' THEN excluded.content_sha256 ELSE sync_entities.content_sha256 END,
					base_hashes_json = CASE WHEN excluded.base_hashes_json != '' THEN excluded.base_hashes_json ELSE sync_entities.base_hashes_json END,
					updated_at = CASE WHEN excluded.dirty = 1 THEN sync_entities.updated_at ELSE excluded.updated_at END`,
			)
			.run(
				entityType,
				entityId,
				cloudVersion,
				mutatedSinceRead,
				deletedAt,
				contentSha256,
				baseHashesJson,
				nowIso,
			)
	}

	preserveActiveRecordingOnRemoteDelete(meetingId: string, cloudVersion: number): void {
		const nowIso = new Date().toISOString()
		this.db
			.prepare(
				`INSERT INTO sync_entities (
					entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, base_hashes_json, updated_at
				) VALUES ('meeting', ?, ?, 1, NULL, '', '', ?)
				 ON CONFLICT(entity_type, entity_id) DO UPDATE SET
					cloud_version = MAX(sync_entities.cloud_version, excluded.cloud_version),
					dirty = 1,
					deleted_at = NULL,
					updated_at = excluded.updated_at`,
			)
			.run(meetingId, cloudVersion, nowIso)
	}

	seedUntrackedEntitiesForSync(): number {
		const nowIso = new Date().toISOString()
		let seeded = 0
		this.transaction(() => {
			const insert = this.db.prepare(
				`INSERT OR IGNORE INTO sync_entities
				 (entity_type, entity_id, cloud_version, dirty, deleted_at, content_sha256, updated_at)
				 VALUES (?, ?, 0, 1, NULL, '', ?)`,
			)
			for (const tag of this.listTags()) {
				const r = insert.run('tag', tag.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
			for (const ser of this.listSeries()) {
				const r = insert.run('series', ser.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
			if (this.getGlossary().length > 0) {
				const r = insert.run('glossary', 'default', nowIso)
				seeded += Number(r.changes ?? 0)
			}
			const mtgRows = this.db.prepare('SELECT id FROM meetings').all() as Array<{ id: string }>
			for (const m of mtgRows) {
				const r = insert.run('meeting', m.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
			const threadRows = this.db.prepare('SELECT id FROM vault_ai_threads').all() as Array<{
				id: string
			}>
			for (const th of threadRows) {
				const r = insert.run('vault_ai_thread', th.id, nowIso)
				seeded += Number(r.changes ?? 0)
			}
		})
		return seeded
	}

	upsertSyncBlob(blob: Omit<SyncBlobRow, 'updatedAt'>): void {
		const nowIso = new Date().toISOString()
		this.db
			.prepare(
				`INSERT INTO sync_blobs (
					meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(meeting_id, kind, slot) DO UPDATE SET
					sha256 = excluded.sha256,
					mime_type = excluded.mime_type,
					size_bytes = excluded.size_bytes,
					codec = excluded.codec,
					uploaded = excluded.uploaded,
					local_rel_path = CASE WHEN excluded.local_rel_path != '' THEN excluded.local_rel_path ELSE sync_blobs.local_rel_path END,
					updated_at = excluded.updated_at`,
			)
			.run(
				blob.meetingId,
				blob.kind,
				blob.slot,
				blob.sha256,
				blob.mimeType,
				blob.sizeBytes,
				blob.codec,
				blob.uploaded ? 1 : 0,
				blob.localRelPath,
				nowIso,
			)
	}

	getSyncBlob(meetingId: string, kind: 'audio' | 'artifact', slot: string): SyncBlobRow | null {
		const row = this.db
			.prepare(
				`SELECT meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				 FROM sync_blobs WHERE meeting_id = ? AND kind = ? AND slot = ?`,
			)
			.get(meetingId, kind, slot) as Record<string, unknown> | undefined
		if (!row) return null
		return {
			meetingId: String(row.meeting_id),
			kind: String(row.kind) as 'audio' | 'artifact',
			slot: String(row.slot),
			sha256: String(row.sha256),
			mimeType: String(row.mime_type),
			sizeBytes: Number(row.size_bytes),
			codec: String(row.codec ?? ''),
			uploaded: Number(row.uploaded) !== 0,
			localRelPath: String(row.local_rel_path ?? ''),
			updatedAt: String(row.updated_at),
		}
	}

	listMeetingSyncBlobs(meetingId: string): SyncBlobRow[] {
		const rows = this.db
			.prepare(
				`SELECT meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				 FROM sync_blobs WHERE meeting_id = ? ORDER BY kind ASC, slot ASC`,
			)
			.all(meetingId) as Array<Record<string, unknown>>
		return rows.map((row) => ({
			meetingId: String(row.meeting_id),
			kind: String(row.kind) as 'audio' | 'artifact',
			slot: String(row.slot),
			sha256: String(row.sha256),
			mimeType: String(row.mime_type),
			sizeBytes: Number(row.size_bytes),
			codec: String(row.codec ?? ''),
			uploaded: Number(row.uploaded) !== 0,
			localRelPath: String(row.local_rel_path ?? ''),
			updatedAt: String(row.updated_at),
		}))
	}

	remapTagId(
		oldId: string,
		canonicalId: string,
		canonicalRecord: { name: string; color: TagColor; sortOrder: number; createdAt: string },
		cloudVersion: number,
	): void {
		if (oldId === canonicalId) {
			this.markSyncEntitySynced('tag', canonicalId, cloudVersion)
			return
		}
		this.transaction(() => {
			this.db
				.prepare('DELETE FROM tags WHERE id != ? AND name = ? COLLATE NOCASE')
				.run(canonicalId, canonicalRecord.name)
			const safeColor: TagColor = TAG_COLORS.includes(canonicalRecord.color)
				? canonicalRecord.color
				: 'blue'
			this.db
				.prepare(
					`INSERT INTO tags (id, name, color, sort_order, created_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						sort_order = excluded.sort_order`,
				)
				.run(
					canonicalId,
					canonicalRecord.name,
					safeColor,
					canonicalRecord.sortOrder,
					canonicalRecord.createdAt,
				)
			const linkedMeetings = this.db
				.prepare('SELECT meeting_id FROM meeting_tags WHERE tag_id = ?')
				.all(oldId) as Array<{ meeting_id: string }>
			const ins = this.db.prepare(
				'INSERT OR IGNORE INTO meeting_tags (meeting_id, tag_id) VALUES (?, ?)',
			)
			for (const row of linkedMeetings) {
				ins.run(row.meeting_id, canonicalId)
			}
			this.db.prepare('DELETE FROM tags WHERE id = ?').run(oldId)
			this.db
				.prepare("DELETE FROM sync_entities WHERE entity_type = 'tag' AND entity_id = ?")
				.run(oldId)
			this.markSyncEntitySynced('tag', canonicalId, cloudVersion)
		})
	}

	remapSeriesId(
		oldId: string,
		canonicalId: string,
		canonicalRecord: {
			name: string
			color?: TagColor
			description?: string
			createdAt: string
			updatedAt?: string
		},
		cloudVersion: number,
	): void {
		if (oldId === canonicalId) {
			this.markSyncEntitySynced('series', canonicalId, cloudVersion)
			return
		}
		this.transaction(() => {
			const existingLocal = this.getSeries(oldId) ?? this.getSeries(canonicalId)
			const safeColor: TagColor =
				canonicalRecord.color &&
				(SERIES_COLORS as readonly string[]).includes(canonicalRecord.color)
					? canonicalRecord.color
					: (existingLocal?.color ?? pickNextSeriesColor(this.listSeries().map((s) => s.color)))
			const safeDesc = canonicalRecord.description ?? existingLocal?.description ?? ''
			const safeUpdatedAt = canonicalRecord.updatedAt || canonicalRecord.createdAt
			this.db
				.prepare('DELETE FROM meeting_series WHERE id != ? AND name = ? COLLATE NOCASE')
				.run(canonicalId, canonicalRecord.name)
			this.db
				.prepare(
					`INSERT INTO meeting_series (id, name, color, description, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						description = excluded.description,
						updated_at = excluded.updated_at`,
				)
				.run(
					canonicalId,
					canonicalRecord.name,
					safeColor,
					safeDesc,
					canonicalRecord.createdAt,
					safeUpdatedAt,
				)
			this.db
				.prepare('UPDATE meetings SET series_id = ? WHERE series_id = ?')
				.run(canonicalId, oldId)
			this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(oldId)
			this.db
				.prepare("DELETE FROM sync_entities WHERE entity_type = 'series' AND entity_id = ?")
				.run(oldId)
			this.markSyncEntitySynced('series', canonicalId, cloudVersion)
		})
	}

	applyRemoteTag(tag: WorkspaceTag, cloudVersion: number): void {
		const safeColor: TagColor = TAG_COLORS.includes(tag.color) ? tag.color : 'blue'
		this.transaction(() => {
			const conflict = this.db
				.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE AND id != ?')
				.get(tag.name, tag.id) as { id: string } | undefined
			if (conflict) {
				this.remapTagId(
					conflict.id,
					tag.id,
					{ name: tag.name, color: safeColor, sortOrder: tag.sortOrder, createdAt: tag.createdAt },
					cloudVersion,
				)
				return
			}
			this.db
				.prepare(
					`INSERT INTO tags (id, name, color, sort_order, created_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						sort_order = excluded.sort_order`,
				)
				.run(tag.id, tag.name, safeColor, tag.sortOrder, tag.createdAt)
			this.markSyncEntitySynced('tag', tag.id, cloudVersion)
		})
	}

	applyRemoteDeleteTag(tagId: string, cloudVersion: number, deletedAt: string): void {
		this.transaction(() => {
			this.db.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
			this.markSyncEntitySynced('tag', tagId, cloudVersion, '', deletedAt)
		})
	}

	applyRemoteSeries(
		series: {
			id: string
			name: string
			color?: TagColor
			description?: string
			createdAt: string
			updatedAt?: string
		},
		cloudVersion: number,
	): void {
		this.transaction(() => {
			const conflict = this.db
				.prepare('SELECT id FROM meeting_series WHERE name = ? COLLATE NOCASE AND id != ?')
				.get(series.name, series.id) as { id: string } | undefined
			if (conflict) {
				this.remapSeriesId(
					conflict.id,
					series.id,
					{
						name: series.name,
						color: series.color,
						description: series.description,
						createdAt: series.createdAt,
						updatedAt: series.updatedAt,
					},
					cloudVersion,
				)
				return
			}
			const existing = this.getSeries(series.id)
			const safeColor: TagColor =
				series.color && (SERIES_COLORS as readonly string[]).includes(series.color)
					? series.color
					: (existing?.color ?? pickNextSeriesColor(this.listSeries().map((s) => s.color)))
			const safeDesc =
				series.description !== undefined ? series.description : (existing?.description ?? '')
			const safeUpdatedAt = series.updatedAt || series.createdAt
			this.db
				.prepare(
					`INSERT INTO meeting_series (id, name, color, description, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						name = excluded.name,
						color = excluded.color,
						description = excluded.description,
						updated_at = excluded.updated_at`,
				)
				.run(series.id, series.name, safeColor, safeDesc, series.createdAt, safeUpdatedAt)
			this.markSyncEntitySynced('series', series.id, cloudVersion)
		})
	}

	applyRemoteDeleteSeries(seriesId: string, cloudVersion: number, deletedAt: string): void {
		this.transaction(() => {
			this.db.prepare('DELETE FROM meeting_series WHERE id = ?').run(seriesId)
			this.markSyncEntitySynced('series', seriesId, cloudVersion, '', deletedAt)
		})
	}

	applyRemoteGlossary(terms: readonly string[], cloudVersion: number): string[] {
		const md = serializeGlossaryMarkdown(terms)
		writeFileSync(join(this.rootDir, 'glossary.md'), md, 'utf8')
		const normalized = parseGlossaryMarkdown(md)
		this.setSyncMeta('glossary_synced_terms_json', JSON.stringify(normalized))
		this.markSyncEntitySynced('glossary', 'default', cloudVersion)
		return normalized
	}

	private reconcileOrderOnlyTimelineDivergence(meetingId: string): boolean {
		const initialTimeline = this.loadMeetingTimeline(meetingId)
		if (initialTimeline.blocks.length === 0) return false
		const initialStored = this.loadAllTurns(meetingId)
		if (
			!hasOrderOnlyTimelineDivergence(
				composeTimeline(initialTimeline.blocks, initialTimeline.clips),
				initialStored,
			)
		) {
			return false
		}

		let healedTurns: TranscriptTurn[] | null = null
		let healedMeta: { title: string; dir_name: string } | undefined
		this.transaction(() => {
			const { blocks, clips } = this.loadMeetingTimeline(meetingId)
			if (blocks.length === 0) return
			const latestStored = this.loadAllTurns(meetingId)
			if (!hasOrderOnlyTimelineDivergence(composeTimeline(blocks, clips), latestStored)) {
				return
			}

			const storedFinalById = new Map(latestStored.map((t) => [t.id, Boolean(t.final)]))
			this.reconcileGlobalTakePubSeqsInTx(meetingId)
			const projected = this.composeProjectedTurnsInTx(meetingId, latestStored)
			this.stmt('DELETE FROM transcript_turns WHERE meeting_id = ?').run(meetingId)
			const insertFullTurn = this.stmt(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			for (let idx = 0; idx < projected.length; idx++) {
				const pt = projected[idx]!
				const isFinal = storedFinalById.get(pt.id) ?? Boolean(pt.final)
				insertFullTurn.run(
					meetingId,
					pt.id,
					idx + 1,
					pt.track,
					pt.speaker,
					pt.at,
					pt.startMs,
					pt.endMs,
					pt.text,
					pt.translation ?? null,
					isFinal ? 1 : 0,
					pt.refined ? 1 : 0,
					pt.overlap ? 1 : 0,
					pt.paralinguistics ? JSON.stringify(pt.paralinguistics) : null,
				)
			}
			const lastText = projected[projected.length - 1]?.text
			if (lastText) {
				this.stmt('UPDATE meetings SET snippet = ? WHERE id = ?').run(
					lastText.slice(0, 90),
					meetingId,
				)
			}
			this.ftsDirtyMeetings.delete(meetingId)
			this.refreshFtsForMeeting(meetingId)
			this.invalidateLiveContext(meetingId)
			healedTurns = projected
			healedMeta = this.stmt('SELECT title, dir_name FROM meetings WHERE id = ?').get(meetingId) as
				{ title: string; dir_name: string } | undefined
		})

		if (healedTurns && healedMeta) {
			const dir = this.meetingDir(healedMeta.dir_name)
			if (existsSync(dir)) {
				atomicWriteFileSync(
					join(dir, 'transcript.md'),
					serializeTranscriptToMarkdown(healedMeta.title, healedTurns),
				)
			}
			this.transcriptMdDirtyMeetings.delete(meetingId)
			return true
		}
		return false
	}

	exportMeetingBundle(meetingId: string): SyncedMeetingBundle | null {
		this.flushDerivedMeetingState(meetingId)
		this.reconcileOrderOnlyTimelineDivergence(meetingId)
		const detail = this.getMeeting(meetingId)
		if (!detail) return null
		const {
			turns,
			workspace,
			annotations,
			notes,
			docs = [],
			pluginRuns,
			hasAudio: _ha,
			rosoProgress,
			lifecycle: _lc,
			recordingActive: _ra,
			docSlugs: _ds,
			syncStatus: _ss,
			syncVersion: _sv,
			syncedAt: _sa,
			...summary
		} = detail
		const revisions = this.getMeetingRevisions(meetingId)
		const docTombstones = this.listMeetingDocTombstones(meetingId)
		const syncableRuns = pluginRuns.filter(
			(run) => run.scope === 'meeting' && run.status === 'succeeded' && !isLocalOnlyPluginRun(run),
		)
		const syncableArtifactCount = syncableRuns.reduce(
			(sum, run) => sum + countPluginRunDeliverables(run),
			0,
		)
		const blobs = this.listMeetingSyncBlobs(meetingId).map((b) => ({
			kind: b.kind,
			slot: b.slot,
			sha256: b.sha256,
			mimeType: b.mimeType,
			sizeBytes: b.sizeBytes,
			codec: b.codec,
			...(b.localRelPath ? { relPath: b.localRelPath } : {}),
		}))
		const timeline = this.loadMeetingTimeline(meetingId)
		const timelineData =
			timeline.blocks.length > 0 || turns.length === 0
				? timeline
				: synthesizeTimelineFromLegacyTurns(turns)
		return {
			schemaVersion: 3,
			meeting: {
				...summary,
				artifactCount: syncableArtifactCount,
			},
			turns,
			timelineBlocks: timelineData.blocks,
			timelineLanes: timelineData.clips,
			workspace,
			annotations,
			notes,
			pluginRuns: syncableRuns,
			...(rosoProgress ? { rosoProgress } : {}),
			revisions: {
				meta: revisions?.metaRevision ?? 1,
				transcript: revisions?.transcriptRevision ?? 0,
				notes: revisions?.notesRevision ?? 0,
			},
			docs,
			docTombstones,
			blobs,
		}
	}

	private normalizeIncomingBundleDocs(
		bundle: SyncedMeetingBundle,
		existingMeetingId: string,
	): {
		docs: MeetingDocRecord[]
		tombstones: MeetingDocTombstone[]
		docsAuthoritative: boolean
	} {
		const fallbackTs = bundle.meeting.updatedAt || new Date().toISOString()
		const seen = new Set<string>()
		let totalBytes = 0
		const docs: MeetingDocRecord[] = []
		for (let idx = 0; idx < (bundle.docs ?? []).length; idx++) {
			const raw = bundle.docs?.[idx]
			if (!raw || typeof raw !== 'object') {
				throw new OpenPlatformValidationError('INVALID_BUNDLE_DOC', `Invalid doc at index ${idx}`)
			}
			const slug = validateDocSlug(String(raw.slug ?? ''))
			if (seen.has(slug)) {
				throw new OpenPlatformValidationError(
					'DUPLICATE_DOC_SLUG',
					`Duplicate doc slug '${slug}' in synced bundle`,
				)
			}
			seen.add(slug)
			const kind = validateDocKind(String(raw.kind ?? ''))
			const content = typeof raw.content === 'string' ? raw.content.replace(/\r\n/g, '\n') : ''
			const byteLength = Buffer.byteLength(content, 'utf8')
			if (byteLength > MAX_MEETING_DOC_BYTES) {
				throw new OpenPlatformPayloadTooLargeError(
					'DOC_TOO_LARGE',
					`Synced doc '${slug}' exceeds ${MAX_MEETING_DOC_BYTES} bytes`,
				)
			}
			totalBytes += byteLength
			if (totalBytes > MAX_MEETING_DOCS_TOTAL_BYTES) {
				throw new OpenPlatformPayloadTooLargeError(
					'DOCS_QUOTA_EXCEEDED',
					`Synced docs for meeting '${existingMeetingId}' exceed ${MAX_MEETING_DOCS_TOTAL_BYTES} bytes`,
				)
			}
			docs.push({
				meetingId: existingMeetingId,
				slug,
				kind,
				title: (typeof raw.title === 'string' ? raw.title.trim() : '') || slug,
				content,
				source: typeof raw.source === 'string' ? raw.source.trim().slice(0, 120) : '',
				revision: Math.max(1, Number(raw.revision ?? 1) || 1),
				sortOrder: Number.isFinite(raw.sortOrder) ? Number(raw.sortOrder) : idx + 1,
				byteLength,
				...(typeof raw.sourceTranscriptRevision === 'number' &&
				Number.isInteger(raw.sourceTranscriptRevision) &&
				raw.sourceTranscriptRevision >= 0
					? { sourceTranscriptRevision: raw.sourceTranscriptRevision }
					: {}),
				createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : fallbackTs,
				updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : fallbackTs,
			})
		}

		const tombstones: MeetingDocTombstone[] = []
		for (const rawT of bundle.docTombstones ?? []) {
			if (!rawT || typeof rawT !== 'object') continue
			const slug = validateDocSlug(String(rawT.slug ?? ''))
			if (seen.has(slug)) continue
			tombstones.push({
				slug,
				lastRevision: Math.max(1, Number(rawT.lastRevision ?? 1) || 1),
				deletedAt:
					typeof rawT.deletedAt === 'string' && rawT.deletedAt ? rawT.deletedAt : fallbackTs,
			})
		}
		return { docs, tombstones, docsAuthoritative: true }
	}

	private tryAttachConflictKey(
		meta: Record<string, unknown>,
		conflictKey: string,
	): Record<string, unknown> {
		const candidate = { ...meta, conflictExternalKey: conflictKey }
		if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_METADATA_BYTES) {
			return candidate
		}
		console.warn(
			`Skipping conflictExternalKey metadata note for '${conflictKey}': exceeds ${MAX_METADATA_BYTES} bytes`,
		)
		return meta
	}

	applyRemoteMeetingBundle(
		rawBundle: SyncedMeetingBundle,
		cloudVersion: number,
		contentSha256: string,
		options?: { isConflictMerge?: boolean; baseHashes?: MeetingResourceHashes },
	): MeetingDetail {
		const bundle = normalizeIncomingBundleToV3(rawBundle)
		const m = bundle.meeting
		if (!m || typeof m.id !== 'string' || !m.id.trim()) {
			throw new OpenPlatformValidationError('INVALID_BUNDLE', 'Synced bundle missing meeting.id')
		}
		if (!isSafeRelativeDirName(m.dirName)) {
			throw new OpenPlatformValidationError(
				'INVALID_BUNDLE_DIRNAME',
				`Unsafe meeting dirName in synced bundle: '${String(m.dirName)}'`,
			)
		}
		const range = validateScheduledRange(m.scheduledStartAt, m.scheduledEndAt)
		let effectiveExternalKey =
			m.externalKey !== undefined ? normalizeExternalKey(m.externalKey) : undefined
		const normalizedAttendees =
			m.attendees !== undefined ? this.resolveAndSyncMeetingAttendees(m.attendees) : []
		const normalizedAttendance: MeetingAttendance =
			m.attendance !== undefined ? normalizeAttendance(m.attendance) : 'attending'
		let effectiveMetadata =
			m.metadata !== undefined
				? shallowMergeMetadata(undefined, m.metadata, MAX_METADATA_BYTES).merged
				: {}

		const existingRow = this.db
			.prepare(
				'SELECT dir_name, meta_revision, transcript_revision, doc_generation FROM meetings WHERE id = ?',
			)
			.get(m.id) as
			| {
					dir_name: string
					meta_revision: number
					transcript_revision: number
					doc_generation: number
			  }
			| undefined
		let dirName = existingRow?.dir_name || m.dirName
		const dirCollision = this.db
			.prepare('SELECT id FROM meetings WHERE dir_name = ? AND id != ?')
			.get(dirName, m.id) as { id: string } | undefined
		if (dirCollision) {
			dirName = `${dirName}_${m.id.slice(-4)}`
		}

		const { docs: normalizedDocs, tombstones: normalizedTombstones } =
			this.normalizeIncomingBundleDocs(bundle, m.id)

		const parentRow = m.parentMeetingId
			? (this.db.prepare('SELECT id, title FROM meetings WHERE id = ?').get(m.parentMeetingId) as
					{ id: string; title: string } | undefined)
			: undefined
		const seriesRow = m.seriesId
			? (this.db.prepare('SELECT id, name FROM meeting_series WHERE id = ?').get(m.seriesId) as
					{ id: string; name: string } | undefined)
			: undefined
		const parentExists = Boolean(parentRow)
		const seriesExists = Boolean(seriesRow)
		const validTagIds = this.normalizeTagIds(m.tagIds)
		const tagNameMapPre = new Map(this.listTags().map((t) => [t.id, t.name]))
		const contextDocsPreview = normalizedDocs.filter((d) => d.kind === 'context')
		const hasRawLegacy = contextDocsPreview.some((d) => d.source === 'legacy-context-corrupted')
		const previewSections: ExternalContextSection[] = hasRawLegacy
			? []
			: contextDocsPreview.map((d) => ({
					id: d.slug,
					title: d.title,
					updatedAt: d.updatedAt,
					content: d.content,
				}))
		const unsafeSection =
			hasRawLegacy ||
			previewSections.some(
				(s) =>
					hasUnclosedCodeFence(s.content) ||
					parseExternalContextSections(s.content).status !== 'empty',
			)
		const previewTail = hasRawLegacy
			? (contextDocsPreview.find((d) => d.source === 'legacy-context-corrupted')?.content ?? '')
			: unsafeSection
				? previewSections.map((s) => `## ${s.title ?? s.id}\n\n${s.content.trim()}`).join('\n\n')
				: previewSections.length > 0
					? serializeExternalContextTail(previewSections)
					: ''
		this.renderSafeContextMarkdown(
			{
				title: m.title,
				scene: m.scene,
				agenda: m.agenda,
				description: m.description,
				parentTitle: parentRow?.title,
				seriesName: seriesRow?.name,
				tagNames: validTagIds
					.map((tid) => tagNameMapPre.get(tid))
					.filter((v): v is string => Boolean(v)),
				annotations: bundle.annotations ?? [],
				...(previewTail
					? { externalTail: previewTail, ...(unsafeSection ? { externalTailVerbatim: true } : {}) }
					: {}),
			},
			unsafeSection ? undefined : previewSections,
			unsafeSection,
		)
		let demotedLocalMeetingId: string | null = null

		const existingDocRevs = this.db
			.prepare(
				'SELECT notes_revision, workspace_revision FROM meeting_documents WHERE meeting_id = ?',
			)
			.get(m.id) as { notes_revision: number; workspace_revision: number } | undefined
		const nextMetaRev =
			Math.max(Number(existingRow?.meta_revision ?? 0), bundle.revisions?.meta ?? 0) + 1
		const nextTranscriptRev =
			bundle.turns.length > 0 || Number(existingRow?.transcript_revision ?? 0) > 0
				? Math.max(
						Number(existingRow?.transcript_revision ?? 0),
						bundle.revisions?.transcript ?? 0,
					) + 1
				: 0
		const nextNotesRev =
			isNotesPopulated(bundle.notes) || Number(existingDocRevs?.notes_revision ?? 0) > 0
				? Math.max(Number(existingDocRevs?.notes_revision ?? 0), bundle.revisions?.notes ?? 0) + 1
				: 0
		const nextWsRev =
			Math.max(Number(existingDocRevs?.workspace_revision ?? 0), bundle.workspace.revision ?? 1) + 1
		const nextDocGen = Number(existingRow?.doc_generation ?? 0) + 1

		this.transaction(() => {
			if (effectiveExternalKey) {
				const keyCollision = this.db
					.prepare(
						`SELECT id, status, duration_sec, turn_count, created_at, metadata_json
						 FROM meetings WHERE external_key = ? AND id != ?`,
					)
					.get(effectiveExternalKey, m.id) as
					| {
							id: string
							status: string
							duration_sec: number
							turn_count: number
							created_at: string
							metadata_json: string
					  }
					| undefined
				if (keyCollision) {
					const localActive =
						keyCollision.status !== 'pre' ||
						Number(keyCollision.duration_sec) > 0 ||
						Number(keyCollision.turn_count) > 0
					const remoteActive = m.status !== 'pre' || m.durationSec > 0 || bundle.turns.length > 0
					const localWins =
						localActive !== remoteActive
							? localActive
							: keyCollision.created_at !== m.createdAt
								? keyCollision.created_at < m.createdAt
								: keyCollision.id < m.id
					if (localWins) {
						effectiveMetadata = this.tryAttachConflictKey(effectiveMetadata, effectiveExternalKey)
						effectiveExternalKey = undefined
					} else {
						let localMeta: Record<string, unknown> = {}
						try {
							const parsed = JSON.parse(keyCollision.metadata_json || '{}')
							if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
								localMeta = parsed as Record<string, unknown>
							}
						} catch {
							localMeta = {}
						}
						const nextLocalMeta = this.tryAttachConflictKey(localMeta, effectiveExternalKey)
						const demotedUpdatedAt = new Date().toISOString()
						this.db
							.prepare(
								'UPDATE meetings SET external_key = NULL, metadata_json = ?, meta_revision = meta_revision + 1, updated_at = ? WHERE id = ?',
							)
							.run(JSON.stringify(nextLocalMeta), demotedUpdatedAt, keyCollision.id)
						this.markSyncDirty('meeting', keyCollision.id, 'upsert')
						demotedLocalMeetingId = keyCollision.id
					}
				}
			}

			this.db
				.prepare(
					`INSERT INTO meetings (
						id, title, scene, status, mode, languages, dir_name, parent_meeting_id,
						series_id, agenda, description, duration_sec, turn_count, artifact_count,
						snippet, overview, decisions_json, translation_json, source_device_id, source_device_name,
						scheduled_start_at, scheduled_end_at, attendance, external_key, attendees_json, metadata_json,
						meta_revision, transcript_revision, doc_generation,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(id) DO UPDATE SET
						title = excluded.title,
						scene = excluded.scene,
						status = excluded.status,
						mode = excluded.mode,
						languages = excluded.languages,
						parent_meeting_id = excluded.parent_meeting_id,
						series_id = excluded.series_id,
						agenda = excluded.agenda,
						description = excluded.description,
						duration_sec = excluded.duration_sec,
						turn_count = excluded.turn_count,
						artifact_count = excluded.artifact_count,
						snippet = excluded.snippet,
						overview = excluded.overview,
						decisions_json = excluded.decisions_json,
						translation_json = excluded.translation_json,
						source_device_id = CASE WHEN excluded.source_device_id != '' THEN excluded.source_device_id ELSE meetings.source_device_id END,
						source_device_name = CASE WHEN excluded.source_device_name != '' THEN excluded.source_device_name ELSE meetings.source_device_name END,
						scheduled_start_at = excluded.scheduled_start_at,
						scheduled_end_at = excluded.scheduled_end_at,
						attendance = excluded.attendance,
						external_key = excluded.external_key,
						attendees_json = excluded.attendees_json,
						metadata_json = excluded.metadata_json,
						meta_revision = excluded.meta_revision,
						transcript_revision = excluded.transcript_revision,
						doc_generation = excluded.doc_generation,
						updated_at = excluded.updated_at`,
				)
				.run(
					m.id,
					m.title,
					m.scene,
					m.status,
					m.mode,
					m.languages,
					dirName,
					parentExists ? (m.parentMeetingId ?? null) : null,
					seriesExists ? (m.seriesId ?? null) : null,
					m.agenda,
					m.description,
					m.durationSec,
					bundle.turns.length,
					m.artifactCount,
					m.snippet,
					m.overview,
					JSON.stringify(m.decisions ?? []),
					JSON.stringify(m.translation),
					m.sourceDeviceId ?? '',
					m.sourceDeviceName ?? '',
					range.scheduledStartAt ?? null,
					range.scheduledEndAt ?? null,
					normalizedAttendance,
					effectiveExternalKey ?? null,
					JSON.stringify(normalizedAttendees),
					JSON.stringify(effectiveMetadata),
					nextMetaRev,
					nextTranscriptRev,
					nextDocGen,
					m.createdAt,
					m.updatedAt,
				)

			this.db
				.prepare(
					`INSERT INTO meeting_documents (
						meeting_id, workspace_json, notes_json, roso_progress_json,
						notes_revision, workspace_revision, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(meeting_id) DO UPDATE SET
						workspace_json = excluded.workspace_json,
						notes_json = excluded.notes_json,
						roso_progress_json = excluded.roso_progress_json,
						notes_revision = excluded.notes_revision,
						workspace_revision = excluded.workspace_revision,
						updated_at = excluded.updated_at`,
				)
				.run(
					m.id,
					JSON.stringify(bundle.workspace),
					JSON.stringify(bundle.notes),
					JSON.stringify(bundle.rosoProgress ?? {}),
					nextNotesRev,
					nextWsRev,
					m.updatedAt,
				)

			this.replaceMeetingTags(m.id, validTagIds)

			this.db.prepare('DELETE FROM meeting_docs WHERE meeting_id = ?').run(m.id)
			const insertDoc = this.db.prepare(
				`INSERT INTO meeting_docs (
					meeting_id, slug, kind, title, content, source, revision, sort_order,
					source_transcript_revision, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			for (const doc of normalizedDocs) {
				insertDoc.run(
					m.id,
					doc.slug,
					doc.kind,
					doc.title,
					doc.content,
					doc.source,
					doc.revision,
					doc.sortOrder,
					doc.sourceTranscriptRevision ?? null,
					doc.createdAt,
					doc.updatedAt,
				)
			}

			this.db.prepare('DELETE FROM meeting_doc_tombstones WHERE meeting_id = ?').run(m.id)
			const insertTomb = this.db.prepare(
				`INSERT INTO meeting_doc_tombstones (meeting_id, slug, last_revision, deleted_at)
				 VALUES (?, ?, ?, ?)`,
			)
			for (const tomb of normalizedTombstones) {
				insertTomb.run(m.id, tomb.slug, tomb.lastRevision, tomb.deletedAt)
			}

			this.writeMeetingTimelineInTx(m.id, bundle.timelineBlocks, bundle.timelineLanes)
			this.db.prepare('DELETE FROM transcript_turns WHERE meeting_id = ?').run(m.id)
			const insertTurn = this.db.prepare(
				`INSERT INTO transcript_turns (
					meeting_id, id, seq, track, speaker, at_clock, start_ms, end_ms,
					text, translation, is_final, refined, overlap, paralinguistics_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			bundle.turns.forEach((turn, idx) => {
				insertTurn.run(
					m.id,
					turn.id,
					idx + 1,
					turn.track,
					turn.speaker,
					turn.at,
					turn.startMs,
					turn.endMs,
					turn.text,
					turn.translation ?? null,
					turn.final ? 1 : 0,
					turn.refined ? 1 : 0,
					turn.overlap ? 1 : 0,
					turn.paralinguistics ? JSON.stringify(turn.paralinguistics) : null,
				)
			})

			this.db.prepare('DELETE FROM annotations WHERE meeting_id = ?').run(m.id)
			const insertAnn = this.db.prepare(
				`INSERT INTO annotations (
					id, meeting_id, seq, scope, target_id, quote, note, status, result, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			const chronologicalAnns = [...bundle.annotations].reverse()
			chronologicalAnns.forEach((ann, idx) => {
				insertAnn.run(
					ann.id,
					m.id,
					idx + 1,
					ann.scope,
					ann.targetId,
					ann.quote,
					ann.note,
					ann.status,
					ann.result ?? null,
					ann.createdAt,
				)
			})

			for (const run of bundle.pluginRuns ?? []) {
				if (isLocalOnlyPluginRun(run)) continue
				const fileCount = countPluginRunDeliverables(run)
				this.db
					.prepare(
						`INSERT INTO plugin_runs (
							run_id, plugin_id, command_id, scope, status, file_count, run_json, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT(run_id) DO UPDATE SET
							status = excluded.status,
							file_count = excluded.file_count,
							run_json = excluded.run_json`,
					)
					.run(
						run.runId,
						run.pluginId,
						run.commandId,
						run.scope,
						run.status,
						fileCount,
						JSON.stringify(run),
						run.createdAt,
					)
				this.db
					.prepare('INSERT OR IGNORE INTO plugin_run_meetings (run_id, meeting_id) VALUES (?, ?)')
					.run(run.runId, m.id)
			}

			// Recompute artifact_count from merged SQLite runs so local-only whiteboards remain preserved
			this.db
				.prepare(
					`UPDATE meetings
					 SET artifact_count = COALESCE((
						SELECT SUM(pr.file_count)
						FROM plugin_run_meetings prm
						JOIN plugin_runs pr ON pr.run_id = prm.run_id
						WHERE prm.meeting_id = ?
						  AND pr.status = 'succeeded'
						  AND pr.scope = 'meeting'
					 ), 0)
					 WHERE id = ?`,
				)
				.run(m.id, m.id)

			for (const b of bundle.blobs ?? []) {
				this.upsertSyncBlob({
					meetingId: m.id,
					kind: b.kind,
					slot: b.slot,
					sha256: b.sha256,
					mimeType: b.mimeType,
					sizeBytes: b.sizeBytes,
					codec: b.codec,
					uploaded: true,
					localRelPath: b.relPath ?? '',
				})
			}

			const baseHashes =
				options?.baseHashes ??
				computeBundleResourceHashes({
					...bundle,
					schemaVersion: 3,
					meeting: {
						...m,
						tagIds: validTagIds,
						externalKey: effectiveExternalKey,
						attendees: normalizedAttendees,
						attendance: normalizedAttendance,
						metadata: effectiveMetadata,
						scheduledStartAt: range.scheduledStartAt,
						scheduledEndAt: range.scheduledEndAt,
					},
					docs: normalizedDocs,
				})
			this.refreshFtsForMeeting(m.id)
			this.markSyncEntitySynced(
				'meeting',
				m.id,
				cloudVersion,
				contentSha256,
				null,
				undefined,
				baseHashes,
			)
		})

		// Materialize local readable directory + derived Markdown files
		if (demotedLocalMeetingId) {
			const demotedSummary = this.getMeetingSummary(demotedLocalMeetingId)
			if (demotedSummary) {
				atomicWriteFileSync(
					join(this.meetingDir(demotedSummary.dirName), 'meta.json'),
					`${JSON.stringify(demotedSummary, null, 2)}\n`,
				)
			}
		}
		const dir = this.meetingDir(dirName)
		mkdirSync(join(dir, 'audio'), { recursive: true })
		mkdirSync(join(dir, 'artifacts'), { recursive: true })
		const hydrated = this.getMeeting(m.id)
		if (!hydrated) {
			throw new Error(`Failed to hydrate synced meeting: ${m.id}`)
		}
		const {
			turns: _t,
			workspace: _w,
			annotations: _a,
			notes: _n,
			docs: hydratedDocs = [],
			pluginRuns: _p,
			hasAudio: _h,
			rosoProgress: _rp,
			lifecycle: _lc,
			...summary
		} = hydrated
		const docsDir = join(dir, 'docs')
		const activeDocFiles = new Set<string>()
		for (const doc of hydratedDocs) {
			this.writeMeetingDocFile(dirName, doc)
			activeDocFiles.add(`${doc.slug}.md`)
		}
		if (existsSync(docsDir)) {
			for (const file of readdirSync(docsDir)) {
				if (file.endsWith('.md') && !activeDocFiles.has(file)) {
					rmSync(join(docsDir, file), { force: true })
				}
			}
		}
		this.writeMeetingMetaAndContext(summary, hydrated.annotations)
		atomicWriteFileSync(
			join(dir, 'transcript.md'),
			serializeTranscriptToMarkdown(hydrated.title, hydrated.turns),
		)
		atomicWriteFileSync(join(dir, 'workspace.md'), serializeWorkspaceToMarkdown(hydrated.workspace))
		atomicWriteFileSync(
			join(dir, 'notes.md'),
			serializeNotesToMarkdown(hydrated.title, hydrated.notes),
		)
		return hydrated
	}

	applyRemoteDeleteMeeting(meetingId: string, cloudVersion: number, deletedAt: string): boolean {
		const row = this.db.prepare('SELECT dir_name FROM meetings WHERE id = ?').get(meetingId) as
			{ dir_name: string } | undefined
		this.transaction(() => {
			if (row) {
				this.db
					.prepare(
						`DELETE FROM plugin_runs
						 WHERE scope = 'meeting'
						   AND run_id IN (SELECT run_id FROM plugin_run_meetings WHERE meeting_id = ?)`,
					)
					.run(meetingId)
				this.deleteFtsForMeeting(meetingId)
				this.db.prepare('DELETE FROM sync_blobs WHERE meeting_id = ?').run(meetingId)
				this.db.prepare('DELETE FROM meetings WHERE id = ?').run(meetingId)
			}
			this.markSyncEntitySynced('meeting', meetingId, cloudVersion, '', deletedAt)
		})
		if (row) {
			rmSync(this.meetingDir(row.dir_name), { recursive: true, force: true })
			return true
		}
		return false
	}

	listLocalSyncInventory(): LocalSyncInventory {
		const meetingRows = this.db
			.prepare(
				`SELECT
					m.id, m.title, m.scene, m.status, m.duration_sec,
					m.source_device_id, m.source_device_name,
					m.created_at, m.updated_at,
					se.cloud_version AS sync_cloud_version,
					se.dirty AS sync_dirty,
					se.updated_at AS sync_updated_at
				 FROM meetings m
				 LEFT JOIN sync_entities se
				   ON se.entity_type = 'meeting' AND se.entity_id = m.id AND se.deleted_at IS NULL
				 ORDER BY m.created_at DESC`,
			)
			.all() as Array<Record<string, unknown>>

		const blobRows = this.db
			.prepare(
				`SELECT meeting_id, kind, slot, sha256, mime_type, size_bytes, codec, uploaded, local_rel_path, updated_at
				 FROM sync_blobs
				 ORDER BY kind ASC, slot ASC`,
			)
			.all() as Array<Record<string, unknown>>

		const blobsByMeeting = new Map<string, LocalSyncBlobItem[]>()
		let audioBlobs = 0
		let artifactBlobs = 0
		let totalBlobBytes = 0
		for (const row of blobRows) {
			const item: LocalSyncBlobItem = {
				kind: String(row.kind) as 'audio' | 'artifact',
				slot: String(row.slot),
				sha256: String(row.sha256),
				mimeType: String(row.mime_type),
				sizeBytes: Number(row.size_bytes),
				codec: String(row.codec ?? ''),
				uploaded: Number(row.uploaded) !== 0,
				localRelPath: String(row.local_rel_path ?? ''),
				updatedAt: String(row.updated_at),
			}
			const mid = String(row.meeting_id)
			const list = blobsByMeeting.get(mid)
			if (list) list.push(item)
			else blobsByMeeting.set(mid, [item])
			if (item.kind === 'audio') audioBlobs += 1
			else artifactBlobs += 1
			totalBlobBytes += item.sizeBytes
		}

		let syncedMeetings = 0
		let pendingMeetings = 0
		let localMeetings = 0
		let liveMeetings = 0

		const meetings: LocalSyncMeetingItem[] = meetingRows.map((row) => {
			const id = String(row.id)
			const status = String(row.status) as MeetingStatus
			const cloudVersion = Number(row.sync_cloud_version ?? 0)
			const dirty =
				row.sync_dirty === null || row.sync_dirty === undefined ? null : Number(row.sync_dirty)
			const syncStatus = computeMeetingSyncStatus(status, cloudVersion, dirty)
			if (syncStatus === 'synced') syncedMeetings += 1
			else if (syncStatus === 'pending') pendingMeetings += 1
			else if (syncStatus === 'live') liveMeetings += 1
			else localMeetings += 1

			const blobs = blobsByMeeting.get(id) ?? []
			let audioUploadedCount = 0
			let artifactUploadedCount = 0
			let blobBytes = 0
			for (const b of blobs) {
				blobBytes += b.sizeBytes
				if (b.uploaded) {
					if (b.kind === 'audio') audioUploadedCount += 1
					else artifactUploadedCount += 1
				}
			}

			return {
				id,
				title: String(row.title),
				scene: String(row.scene) as MeetingScene,
				status,
				durationSec: Number(row.duration_sec),
				createdAt: String(row.created_at),
				updatedAt: String(row.updated_at),
				sourceDeviceId: String(row.source_device_id ?? ''),
				sourceDeviceName: String(row.source_device_name ?? ''),
				syncStatus,
				cloudVersion,
				syncedAt:
					cloudVersion > 0 && typeof row.sync_updated_at === 'string' ? row.sync_updated_at : null,
				blobCount: blobs.length,
				audioUploadedCount,
				artifactUploadedCount,
				blobBytes,
				blobs,
			}
		})

		const tagCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS c FROM tags').get() as { c: number }).c ?? 0,
		)
		const seriesCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS c FROM meeting_series').get() as { c: number }).c ?? 0,
		)
		const vaultAiThreadCount = Number(
			(this.db.prepare('SELECT COUNT(*) AS c FROM vault_ai_threads').get() as { c: number }).c ?? 0,
		)

		return {
			counts: {
				totalMeetings: meetings.length,
				syncedMeetings,
				pendingMeetings,
				localMeetings,
				liveMeetings,
				tags: tagCount,
				series: seriesCount,
				glossaryTerms: this.getGlossary().length,
				vaultAiThreads: vaultAiThreadCount,
				audioBlobs,
				artifactBlobs,
				totalBlobBytes,
			},
			meetings,
		}
	}

	private normalizeVaultAiScope(input?: Partial<VaultAiScope> | null): VaultAiScope {
		const rawRange = input?.range
		const range: StatsRange =
			rawRange === '7d' || rawRange === '30d' || rawRange === '90d' || rawRange === 'all'
				? rawRange
				: 'all'
		const scene =
			typeof input?.scene === 'string' && input.scene.trim()
				? (input.scene.trim() as MeetingScene)
				: null
		const seriesId =
			typeof input?.seriesId === 'string' && input.seriesId.trim() ? input.seriesId.trim() : null
		const tagIds = Array.isArray(input?.tagIds)
			? [...new Set(input.tagIds.filter((x): x is string => typeof x === 'string' && x.length > 0))]
			: []
		const meetingIds = Array.isArray(input?.meetingIds)
			? [
					...new Set(
						input.meetingIds.filter((x): x is string => typeof x === 'string' && x.length > 0),
					),
				]
			: []
		return { range, scene, seriesId, tagIds, meetingIds }
	}

	private normalizeVaultAiMode(value: unknown): VaultAiMode {
		if (value === 'compare' || value === 'actions' || value === 'timeline') return value
		return 'qa'
	}

	private normalizeVaultAiEffort(value: unknown): ReasoningEffort {
		if (value === 'low' || value === 'high') return value
		return 'medium'
	}

	private computeVaultAiSyncStatus(
		cloudVersion: number,
		dirty: number | null,
	): VaultAiThreadSyncStatus {
		if (cloudVersion > 0 && dirty === 0) return 'synced'
		if (dirty === 1) return 'pending'
		return 'local'
	}

	private hydrateVaultAiThreadSummary(row: Record<string, unknown>): VaultAiThreadSummary {
		let parsedScope: Partial<VaultAiScope> | null
		try {
			parsedScope = JSON.parse(String(row.scope_json || '{}')) as Partial<VaultAiScope>
		} catch {
			parsedScope = null
		}
		const cloudVersion = Number(row.sync_cloud_version ?? 0)
		const dirty =
			row.sync_dirty === null || row.sync_dirty === undefined ? null : Number(row.sync_dirty)
		const rawRole = row.last_message_role
		const lastMessageRole = rawRole === 'user' || rawRole === 'assistant' ? rawRole : null
		return {
			id: String(row.id),
			title: String(row.title),
			pinned: Number(row.pinned ?? 0) !== 0,
			mode: this.normalizeVaultAiMode(row.mode),
			reasoningEffort: this.normalizeVaultAiEffort(row.reasoning_effort),
			scope: this.normalizeVaultAiScope(parsedScope),
			messageCount: Number(row.message_count ?? 0),
			lastMessagePreview: String(row.last_message_preview ?? ''),
			lastMessageRole,
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
			syncStatus: this.computeVaultAiSyncStatus(cloudVersion, dirty),
			syncVersion: cloudVersion,
			syncedAt:
				cloudVersion > 0 && typeof row.sync_updated_at === 'string' ? row.sync_updated_at : null,
		}
	}

	private hydrateVaultAiMessage(row: Record<string, unknown>): VaultAiMessage {
		let citations: VaultAiCitation[] = []
		let toolTrace: VaultAiToolTrace[] = []
		try {
			const parsed = JSON.parse(String(row.citations_json || '[]'))
			if (Array.isArray(parsed)) citations = parsed as VaultAiCitation[]
		} catch {
			citations = []
		}
		try {
			const parsed = JSON.parse(String(row.tool_trace_json || '[]'))
			if (Array.isArray(parsed)) toolTrace = parsed as VaultAiToolTrace[]
		} catch {
			toolTrace = []
		}
		const rawEffort = String(row.reasoning_effort ?? '')
		const reasoningEffort =
			rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' ? rawEffort : undefined
		return {
			id: String(row.id),
			threadId: String(row.thread_id),
			seq: Number(row.seq),
			role: String(row.role) === 'user' ? 'user' : 'assistant',
			content: String(row.content ?? ''),
			mode: this.normalizeVaultAiMode(row.mode),
			citations,
			toolTrace,
			scopeMeetingCount: Number(row.scope_meeting_count ?? 0),
			model: String(row.model ?? ''),
			...(reasoningEffort ? { reasoningEffort } : {}),
			latencyMs: Number(row.latency_ms ?? 0),
			inputTokens: Number(row.input_tokens ?? 0),
			outputTokens: Number(row.output_tokens ?? 0),
			createdAt: String(row.created_at),
		}
	}

	listVaultAiThreads(options?: { query?: string; limit?: number }): VaultAiThreadSummary[] {
		const limit = Math.max(1, Math.min(500, options?.limit ?? 200))
		const q = options?.query?.trim() ?? ''
		const baseSelect = `SELECT
				t.id, t.title, t.pinned, t.mode, t.reasoning_effort, t.scope_json,
				t.message_count, t.last_message_preview, t.last_message_role,
				t.created_at, t.updated_at,
				se.cloud_version AS sync_cloud_version,
				se.dirty AS sync_dirty,
				se.updated_at AS sync_updated_at
			 FROM vault_ai_threads t
			 LEFT JOIN sync_entities se
			   ON se.entity_type = 'vault_ai_thread' AND se.entity_id = t.id AND se.deleted_at IS NULL`

		let rows: Array<Record<string, unknown>>
		if (!q) {
			rows = this.db
				.prepare(`${baseSelect} ORDER BY t.pinned DESC, t.updated_at DESC LIMIT ?`)
				.all(limit) as Array<Record<string, unknown>>
		} else {
			const trigramQuery = buildTrigramQuery(q)
			if (trigramQuery !== null) {
				const ftsIds = this.queryVaultAiFtsIds(trigramQuery)
				if (ftsIds.length === 0) return []
				if (ftsIds.length <= 500) {
					const placeholders = ftsIds.map(() => '?').join(', ')
					rows = this.db
						.prepare(
							`${baseSelect}
							 WHERE t.id IN (${placeholders})
							 ORDER BY t.pinned DESC, t.updated_at DESC
							 LIMIT ?`,
						)
						.all(...ftsIds, limit) as Array<Record<string, unknown>>
				} else {
					rows = this.db
						.prepare(
							`${baseSelect}
							 WHERE t.id IN (SELECT thread_id FROM vault_ai_fts WHERE vault_ai_fts MATCH ?)
							 ORDER BY t.pinned DESC, t.updated_at DESC
							 LIMIT ?`,
						)
						.all(trigramQuery, limit) as Array<Record<string, unknown>>
				}
			} else {
				const like = escapeLike(q)
				rows = this.db
					.prepare(
						`${baseSelect}
						 WHERE LOWER(t.title) LIKE LOWER(?) ESCAPE '\\'
							OR LOWER(t.last_message_preview) LIKE LOWER(?) ESCAPE '\\'
							OR EXISTS (
								SELECT 1 FROM vault_ai_messages m
								WHERE m.thread_id = t.id AND LOWER(m.content) LIKE LOWER(?) ESCAPE '\\'
							)
						 ORDER BY t.pinned DESC, t.updated_at DESC
						 LIMIT ?`,
					)
					.all(like, like, like, limit) as Array<Record<string, unknown>>
			}
		}
		return rows.map((r) => this.hydrateVaultAiThreadSummary(r))
	}

	getVaultAiThread(threadId: string): VaultAiThreadDetail | null {
		const row = this.db
			.prepare(
				`SELECT
					t.id, t.title, t.pinned, t.mode, t.reasoning_effort, t.scope_json,
					t.message_count, t.last_message_preview, t.last_message_role,
					t.created_at, t.updated_at,
					se.cloud_version AS sync_cloud_version,
					se.dirty AS sync_dirty,
					se.updated_at AS sync_updated_at
				 FROM vault_ai_threads t
				 LEFT JOIN sync_entities se
				   ON se.entity_type = 'vault_ai_thread' AND se.entity_id = t.id AND se.deleted_at IS NULL
				 WHERE t.id = ?`,
			)
			.get(threadId) as Record<string, unknown> | undefined
		if (!row) return null
		const msgRows = this.db
			.prepare(
				`SELECT
					id, thread_id, seq, role, content, mode, citations_json, tool_trace_json,
					scope_meeting_count, model, reasoning_effort, latency_ms,
					input_tokens, output_tokens, created_at
				 FROM vault_ai_messages
				 WHERE thread_id = ?
				 ORDER BY seq ASC, created_at ASC`,
			)
			.all(threadId) as Array<Record<string, unknown>>
		return {
			...this.hydrateVaultAiThreadSummary(row),
			messages: msgRows.map((m) => this.hydrateVaultAiMessage(m)),
		}
	}

	createVaultAiThread(input?: {
		id?: string
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): VaultAiThreadDetail {
		const id = input?.id?.trim() || `vai-${randomUUID().slice(0, 12)}`
		const nowIso = new Date().toISOString()
		const title = (input?.title ?? '').trim().slice(0, 120) || '新知识库对话'
		const pinned = input?.pinned ? 1 : 0
		const mode = this.normalizeVaultAiMode(input?.mode)
		const reasoningEffort = this.normalizeVaultAiEffort(input?.reasoningEffort)
		const scope = this.normalizeVaultAiScope(input?.scope)
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO vault_ai_threads (
						id, title, pinned, mode, reasoning_effort, scope_json,
						message_count, last_message_preview, last_message_role,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, 0, '', NULL, ?, ?)`,
				)
				.run(id, title, pinned, mode, reasoningEffort, JSON.stringify(scope), nowIso, nowIso)
			this.refreshVaultAiFts(id)
			this.markSyncDirty('vault_ai_thread', id, 'upsert')
		})
		return this.getVaultAiThread(id) as VaultAiThreadDetail
	}

	updateVaultAiThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): VaultAiThreadDetail | null {
		const existing = this.getVaultAiThread(threadId)
		if (!existing) return null
		const nextTitle =
			patch.title !== undefined
				? patch.title.trim().slice(0, 120) || existing.title
				: existing.title
		const nextPinned = patch.pinned !== undefined ? patch.pinned : existing.pinned
		const nextMode =
			patch.mode !== undefined ? this.normalizeVaultAiMode(patch.mode) : existing.mode
		const nextEffort =
			patch.reasoningEffort !== undefined
				? this.normalizeVaultAiEffort(patch.reasoningEffort)
				: existing.reasoningEffort
		const nextScope =
			patch.scope !== undefined
				? this.normalizeVaultAiScope({ ...existing.scope, ...patch.scope })
				: existing.scope
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare(
					`UPDATE vault_ai_threads
					 SET title = ?, pinned = ?, mode = ?, reasoning_effort = ?, scope_json = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					nextTitle,
					nextPinned ? 1 : 0,
					nextMode,
					nextEffort,
					JSON.stringify(nextScope),
					nowIso,
					threadId,
				)
			this.refreshVaultAiFts(threadId)
			this.markSyncDirty('vault_ai_thread', threadId, 'upsert')
		})
		return this.getVaultAiThread(threadId)
	}

	appendVaultAiMessage(
		threadId: string,
		input: {
			id?: string
			role: 'user' | 'assistant'
			content: string
			mode?: VaultAiMode
			citations?: VaultAiCitation[]
			toolTrace?: VaultAiToolTrace[]
			scopeMeetingCount?: number
			model?: string
			reasoningEffort?: ReasoningEffort
			latencyMs?: number
			inputTokens?: number
			outputTokens?: number
			createdAt?: string
		},
	): VaultAiMessage {
		const existing = this.getVaultAiThread(threadId)
		if (!existing) {
			throw new Error(`VAULT_AI_THREAD_NOT_FOUND:${threadId}`)
		}
		const id = input.id?.trim() || `vmsg-${randomUUID().slice(0, 12)}`
		const createdAt = input.createdAt || new Date().toISOString()
		const seqRow = this.db
			.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM vault_ai_messages WHERE thread_id = ?')
			.get(threadId) as { max_seq: number }
		const seq = Number(seqRow.max_seq ?? 0) + 1
		const mode = this.normalizeVaultAiMode(input.mode ?? existing.mode)
		const citations = Array.isArray(input.citations) ? input.citations : []
		const toolTrace = Array.isArray(input.toolTrace) ? input.toolTrace : []
		const preview = input.content.replace(/\s+/g, ' ').trim().slice(0, 140)
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO vault_ai_messages (
						id, thread_id, seq, role, content, mode, citations_json, tool_trace_json,
						scope_meeting_count, model, reasoning_effort, latency_ms,
						input_tokens, output_tokens, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					threadId,
					seq,
					input.role,
					input.content,
					mode,
					JSON.stringify(citations),
					JSON.stringify(toolTrace),
					Math.max(0, Math.round(input.scopeMeetingCount ?? 0)),
					input.model ?? '',
					input.reasoningEffort ?? '',
					Math.max(0, Math.round(input.latencyMs ?? 0)),
					Math.max(0, Math.round(input.inputTokens ?? 0)),
					Math.max(0, Math.round(input.outputTokens ?? 0)),
					createdAt,
				)
			this.db
				.prepare(
					`UPDATE vault_ai_threads
					 SET message_count = (SELECT COUNT(*) FROM vault_ai_messages WHERE thread_id = ?),
						last_message_preview = ?,
						last_message_role = ?,
						updated_at = ?
					 WHERE id = ?`,
				)
				.run(threadId, preview, input.role, createdAt, threadId)
			this.refreshVaultAiFts(threadId)
		})
		this.markSyncDirty('vault_ai_thread', threadId, 'upsert')
		return {
			id,
			threadId,
			seq,
			role: input.role,
			content: input.content,
			mode,
			citations,
			toolTrace,
			scopeMeetingCount: Math.max(0, Math.round(input.scopeMeetingCount ?? 0)),
			model: input.model ?? '',
			...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
			latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
			inputTokens: Math.max(0, Math.round(input.inputTokens ?? 0)),
			outputTokens: Math.max(0, Math.round(input.outputTokens ?? 0)),
			createdAt,
		}
	}

	truncateVaultAiMessagesFrom(threadId: string, fromSeq: number): VaultAiThreadDetail | null {
		const existing = this.getVaultAiThread(threadId)
		if (!existing) return null
		const nowIso = new Date().toISOString()
		this.transaction(() => {
			this.db
				.prepare('DELETE FROM vault_ai_messages WHERE thread_id = ? AND seq >= ?')
				.run(threadId, fromSeq)
			const lastRow = this.db
				.prepare(
					`SELECT role, content FROM vault_ai_messages
					 WHERE thread_id = ? ORDER BY seq DESC LIMIT 1`,
				)
				.get(threadId) as { role?: string; content?: string } | undefined
			const preview = lastRow?.content
				? String(lastRow.content).replace(/\s+/g, ' ').trim().slice(0, 140)
				: ''
			const lastRole =
				lastRow?.role === 'user' || lastRow?.role === 'assistant' ? lastRow.role : null
			this.db
				.prepare(
					`UPDATE vault_ai_threads
					 SET message_count = (SELECT COUNT(*) FROM vault_ai_messages WHERE thread_id = ?),
						last_message_preview = ?,
						last_message_role = ?,
						updated_at = ?
					 WHERE id = ?`,
				)
				.run(threadId, preview, lastRole, nowIso, threadId)
			this.refreshVaultAiFts(threadId)
		})
		this.markSyncDirty('vault_ai_thread', threadId, 'upsert')
		return this.getVaultAiThread(threadId)
	}

	deleteVaultAiThread(threadId: string): boolean {
		const existing = this.db
			.prepare('SELECT id FROM vault_ai_threads WHERE id = ?')
			.get(threadId) as { id: string } | undefined
		if (!existing) return false
		this.transaction(() => {
			this.deleteVaultAiFts(threadId)
			this.db.prepare('DELETE FROM vault_ai_threads WHERE id = ?').run(threadId)
			this.markSyncDirty('vault_ai_thread', threadId, 'delete', true)
		})
		return true
	}

	exportVaultAiThreadBundle(threadId: string): SyncedVaultAiThreadBundle | null {
		const detail = this.getVaultAiThread(threadId)
		if (!detail) return null
		return {
			schemaVersion: 1,
			thread: {
				id: detail.id,
				title: detail.title,
				pinned: detail.pinned,
				mode: detail.mode,
				reasoningEffort: detail.reasoningEffort,
				scope: detail.scope,
				createdAt: detail.createdAt,
				updatedAt: detail.updatedAt,
			},
			messages: detail.messages,
		}
	}

	applyRemoteVaultAiThread(
		bundle: SyncedVaultAiThreadBundle,
		cloudVersion: number,
		contentSha256 = '',
	): VaultAiThreadDetail {
		const t = bundle.thread
		const scope = this.normalizeVaultAiScope(t.scope)
		const mode = this.normalizeVaultAiMode(t.mode)
		const effort = this.normalizeVaultAiEffort(t.reasoningEffort)
		const sortedMessages = [...(bundle.messages ?? [])].sort((a, b) =>
			a.seq !== b.seq ? a.seq - b.seq : a.createdAt.localeCompare(b.createdAt),
		)
		const lastMsg = sortedMessages[sortedMessages.length - 1]
		const preview = lastMsg ? lastMsg.content.replace(/\s+/g, ' ').trim().slice(0, 140) : ''
		const lastRole = lastMsg ? lastMsg.role : null
		this.transaction(() => {
			this.db
				.prepare(
					`INSERT INTO vault_ai_threads (
						id, title, pinned, mode, reasoning_effort, scope_json,
						message_count, last_message_preview, last_message_role,
						created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(id) DO UPDATE SET
						title = excluded.title,
						pinned = excluded.pinned,
						mode = excluded.mode,
						reasoning_effort = excluded.reasoning_effort,
						scope_json = excluded.scope_json,
						message_count = excluded.message_count,
						last_message_preview = excluded.last_message_preview,
						last_message_role = excluded.last_message_role,
						updated_at = excluded.updated_at`,
				)
				.run(
					t.id,
					t.title.trim().slice(0, 120) || '新知识库对话',
					t.pinned ? 1 : 0,
					mode,
					effort,
					JSON.stringify(scope),
					sortedMessages.length,
					preview,
					lastRole,
					t.createdAt,
					t.updatedAt,
				)
			this.db.prepare('DELETE FROM vault_ai_messages WHERE thread_id = ?').run(t.id)
			const insertMsg = this.db.prepare(
				`INSERT INTO vault_ai_messages (
					id, thread_id, seq, role, content, mode, citations_json, tool_trace_json,
					scope_meeting_count, model, reasoning_effort, latency_ms,
					input_tokens, output_tokens, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			for (let idx = 0; idx < sortedMessages.length; idx++) {
				const msg = sortedMessages[idx]
				if (!msg) continue
				insertMsg.run(
					msg.id,
					t.id,
					idx + 1,
					msg.role === 'user' ? 'user' : 'assistant',
					msg.content,
					this.normalizeVaultAiMode(msg.mode),
					JSON.stringify(Array.isArray(msg.citations) ? msg.citations : []),
					JSON.stringify(Array.isArray(msg.toolTrace) ? msg.toolTrace : []),
					Math.max(0, Math.round(msg.scopeMeetingCount ?? 0)),
					msg.model ?? '',
					msg.reasoningEffort ?? '',
					Math.max(0, Math.round(msg.latencyMs ?? 0)),
					Math.max(0, Math.round(msg.inputTokens ?? 0)),
					Math.max(0, Math.round(msg.outputTokens ?? 0)),
					msg.createdAt,
				)
			}
			this.refreshVaultAiFts(t.id)
		})
		this.markSyncEntitySynced('vault_ai_thread', t.id, cloudVersion, contentSha256)
		return this.getVaultAiThread(t.id) as VaultAiThreadDetail
	}

	applyRemoteDeleteVaultAiThread(
		threadId: string,
		cloudVersion: number,
		deletedAt: string,
	): boolean {
		const existing = this.db
			.prepare('SELECT id FROM vault_ai_threads WHERE id = ?')
			.get(threadId) as { id: string } | undefined
		this.transaction(() => {
			if (existing) {
				this.deleteVaultAiFts(threadId)
				this.db.prepare('DELETE FROM vault_ai_threads WHERE id = ?').run(threadId)
			}
			this.markSyncEntitySynced('vault_ai_thread', threadId, cloudVersion, '', deletedAt)
		})
		return Boolean(existing)
	}

	recordUsage(input: UsageEventInput): UsageEventRecord | null {
		return recordUsageEvent(this.db, input)
	}

	getMeetingUsage(meetingId: string): MeetingUsageSummary | null {
		return getMeetingUsageSummary(this.db, this.rootDir, meetingId)
	}

	getWorkspaceUsageStats(options?: {
		range?: StatsRange
		scene?: MeetingScene | null
	}): WorkspaceUsageStats {
		return getWorkspaceUsageStats(this.db, this.rootDir, options)
	}

	close(): void {
		this.flushDerivedMeetingState()
		this.stmtCache.clear()
		this.liveContexts.clear()
		this.db.close()
	}
}
