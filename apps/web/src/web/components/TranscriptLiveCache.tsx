import { memo, useEffect, useRef, useSyncExternalStore } from 'react'
import type {
	MeetingAttendee,
	MeetingDetail,
	PersonProfile,
	RecordingMode,
	TranscriptTurn,
	WorkspaceEntity,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	type LiveStageInput,
	type LiveStageRow,
	LiveStageStore,
} from '../mvvm/liveStageViewModel.ts'
import type { LiveStageModelsSummary } from '../viewmodels/sessionState.ts'
import { PersonAvatar } from './PersonAvatar.tsx'

const EMPTY_STAGE_MODELS: LiveStageModelsSummary = {
	stt: {
		key: 'stt',
		telemetryKind: 'stt',
		label: 'STT',
		title: 'STT',
		model: '',
		state: 'idle',
		statusText: '',
	},
	batch: {
		key: 'batch',
		telemetryKind: 'batch',
		label: 'Batch',
		title: 'Batch',
		model: '',
		state: 'idle',
		statusText: '',
	},
	workspace: {
		key: 'workspace',
		telemetryKind: 'workspace',
		label: 'Sync',
		title: 'Sync',
		model: '',
		state: 'idle',
		statusText: '',
	},
	translation: {
		key: 'translation',
		telemetryKind: 'translation',
		label: 'Trans',
		title: 'Trans',
		model: '',
		state: 'idle',
		statusText: '',
	},
}

const EMPTY_TELEMETRY: readonly [] = []

function renderCacheUtterance(row: LiveStageRow) {
	if (!row.freshTail && !row.hypothesisTail) {
		return <span className="roso-stream-stable">{row.stablePrefix || row.turn.text}</span>
	}
	return (
		<>
			{row.stablePrefix ? <span className="roso-stream-stable">{row.stablePrefix}</span> : null}
			{row.freshTail ? (
				<span key={row.refineSeq} className="roso-stream-refined">
					{row.freshTail}
				</span>
			) : null}
			{row.hypothesisTail ? (
				<span className="roso-stream-hypothesis">{row.hypothesisTail}</span>
			) : null}
		</>
	)
}

/**
 * Dashed live streaming cache anchored at the bottom of the live transcript list.
 * Mirrors the top LiveCaptionStage stream so the reader's gaze stays at the bottom edge.
 */
export const TranscriptLiveCache = memo(function TranscriptLiveCache({
	meetingId,
	meetingStatus,
	interimTurns,
	turns,
	entities,
	attendees,
	people,
	speakerOrderMap,
	mode,
	paused,
}: {
	meetingId: string
	meetingStatus: MeetingDetail['status']
	interimTurns: readonly TranscriptTurn[]
	turns: readonly TranscriptTurn[]
	entities: readonly WorkspaceEntity[]
	attendees: readonly MeetingAttendee[]
	people: readonly PersonProfile[]
	speakerOrderMap: ReadonlyMap<string, number>
	mode: RecordingMode
	paused: boolean
}) {
	const { t } = useI18n()
	const input: LiveStageInput = {
		meetingId,
		meetingStatus,
		paused,
		interimTurns,
		latestCommittedTurn: null,
		turns,
		entities,
		attendees,
		people,
		speakerOrderMap,
		stageModels: EMPTY_STAGE_MODELS,
		telemetry: EMPTY_TELEMETRY,
	}

	const storeRef = useRef<LiveStageStore | null>(null)
	if (storeRef.current === null) {
		storeRef.current = new LiveStageStore(input, { holdMs: 0 })
	}
	const store = storeRef.current

	useEffect(() => {
		store.update(input)
	})
	useEffect(() => {
		return () => store.dispose()
	}, [store])

	const rows = useSyncExternalStore(store.subscribe, () => store.getSnapshot().rows)
	const streaming = useSyncExternalStore(store.subscribe, () => store.getSnapshot().streaming)

	const standbyText = paused
		? t('已暂停 · 实时缓冲已挂起', 'Paused · live cache suspended')
		: mode === 'remote'
			? t(
					'等待扬声器语音，实时字幕将在此同步缓冲…',
					'Listening to system audio · live buffer ready…',
				)
			: mode === 'mic'
				? t(
						'等待麦克风语音，实时字幕将在此同步缓冲…',
						'Listening to microphone · live buffer ready…',
					)
				: t(
						'等待语音输入，实时字幕将在此同步缓冲…',
						'Listening · live speech buffers here before commit…',
					)

	return (
		<section
			aria-label={t('实时字幕缓冲区', 'Live transcript cache')}
			data-testid="transcript-live-cache"
			data-streaming={streaming ? 'true' : 'false'}
			className={`roso-transcript-cache ${streaming ? 'is-streaming' : ''} ${paused ? 'is-paused' : ''}`}
		>
			<div className="roso-transcript-cache-head">
				<span
					aria-hidden="true"
					className={`roso-monitor-dot ${paused ? 'idle' : streaming ? 'busy' : 'ok'}`}
				/>
				<span className="roso-transcript-cache-label font-basalt-mono">
					{t('实时缓冲', 'LIVE CACHE')}
				</span>
				<span className="roso-transcript-cache-hint">
					{paused
						? t('已挂起', 'Paused')
						: streaming
							? t('流式接收中 · 待定稿入列', 'Streaming · pending commit')
							: t('同步顶部识别', 'Synced with stage')}
				</span>
			</div>

			{rows.length === 0 ? (
				<p className="roso-transcript-cache-idle">{standbyText}</p>
			) : (
				<div className="roso-transcript-cache-rows">
					{rows.map((row) => {
						const person = row.speakerDisplay.person
						return (
							<div key={row.key} className="roso-transcript-cache-row">
								<span
									className={`roso-speaker roso-transcript-cache-speaker ${row.tone} ${
										person ? 'roso-speaker-with-avatar' : ''
									}`}
									title={row.speakerDisplay.displayName}
								>
									{person ? (
										<PersonAvatar
											name={person.name}
											avatar={person.avatar}
											personId={person.personId}
											email={person.email}
											color={person.color}
											size="xs"
										/>
									) : null}
									<span className="roso-speaker-name">{row.speakerDisplay.displayName}</span>
								</span>
								<p className="roso-transcript-cache-text">
									{renderCacheUtterance(row)}
									{row.showCaret ? <span className="roso-caret" aria-hidden="true" /> : null}
								</p>
							</div>
						)
					})}
				</div>
			)}
		</section>
	)
})
