import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
	ComputeTranscribeResult,
	MeetingAudioInfo,
	TranscriptTurn,
} from '../../shared/types.ts'
import {
	buildAsrDiffMarkdown,
	createInitialMultiAsrState,
	getEngineResidencyBadge,
	MAX_ASR_DIFF_DOC_BYTES,
	mergeTrackTurnsIntoFullSnapshot,
	phrasesToTrackTurns,
	reduceMultiAsrState,
	validateFusedTrackTurns,
} from './multiAsrState.ts'

describe('multiAsrState pure ViewModel', () => {
	const audioInfo: MeetingAudioInfo = {
		meetingId: 'mtg-1',
		recordingActive: false,
		configuredEngines: ['kiwy', 'mai'],
		tracks: [
			{
				track: 'mic',
				available: true,
				storage: 'local_wav',
				codec: 'pcm_s16le',
				sampleRate: 16000,
				channels: 1,
				durationMs: 12000,
				dataBytes: 384000,
				audioEtag: 'etag-mic',
				transcribable: true,
			},
			{
				track: 'remote',
				available: true,
				storage: 'local_wav',
				codec: 'pcm_s16le',
				sampleRate: 16000,
				channels: 1,
				durationMs: 12000,
				dataBytes: 384000,
				audioEtag: 'etag-remote',
				transcribable: true,
			},
		],
	}

	const sampleResult: ComputeTranscribeResult = {
		meetingId: 'mtg-1',
		track: 'remote',
		engine: 'kiwy',
		audioEtag: 'etag-remote',
		fromMs: 0,
		toMs: 12000,
		durationMs: 12000,
		chunkCount: 1,
		phrases: [
			{
				speaker: 1,
				locale: 'en-US',
				startMs: 100,
				endMs: 1100,
				durationMs: 1000,
				text: 'Kiwy clean remote phrase',
				timed: true,
			},
		],
	}

	it('initializes track/etag/revision and transitions across all reducer actions', () => {
		let state = createInitialMultiAsrState('mtg-1', audioInfo, 3)
		assert.equal(state.track, 'remote')
		assert.equal(state.audioEtag, 'etag-remote')
		assert.equal(state.pinnedTranscriptRevision, 3)
		assert.deepEqual(state.selectedEngines, ['kiwy', 'mai'])

		// Fallback initialization when audioInfo is null or only mic is transcribable
		assert.equal(createInitialMultiAsrState('mtg-1', null, 0).track, 'remote')
		const micOnly: MeetingAudioInfo = {
			...audioInfo,
			tracks: [
				audioInfo.tracks[0]!,
				{ ...audioInfo.tracks[1]!, transcribable: false, available: false, storage: 'missing' },
			],
		}
		assert.equal(createInitialMultiAsrState('mtg-1', micOnly, 1).track, 'mic')
		const noneTranscribable: MeetingAudioInfo = {
			...audioInfo,
			tracks: audioInfo.tracks.map((t) => ({ ...t, transcribable: false })),
		}
		assert.equal(createInitialMultiAsrState('mtg-1', noneTranscribable, 1).track, 'remote')

		// Toggle engine off and back on
		state = reduceMultiAsrState(state, { type: 'toggle_engine', engine: 'mai' })
		assert.deepEqual(state.selectedEngines, ['kiwy'])
		state = reduceMultiAsrState(state, { type: 'toggle_engine', engine: 'mai' })
		assert.deepEqual(state.selectedEngines, ['kiwy', 'mai'])

		// Start run, complete kiwy, error mai, abort gemini
		state = reduceMultiAsrState(state, { type: 'start_run', engines: ['kiwy', 'mai', 'gemini'] })
		assert.equal(state.runs.kiwy?.status, 'running')
		state = reduceMultiAsrState(state, {
			type: 'engine_done',
			engine: 'kiwy',
			result: sampleResult,
			elapsedMs: 420,
		})
		assert.equal(state.runs.kiwy?.status, 'done')
		state = reduceMultiAsrState(state, {
			type: 'engine_error',
			engine: 'mai',
			error: '503 gateway',
			elapsedMs: 210,
		})
		assert.equal(state.runs.mai?.status, 'error')
		state = reduceMultiAsrState(state, {
			type: 'engine_aborted',
			engine: 'gemini',
			elapsedMs: 50,
		})
		assert.equal(state.runs.gemini?.status, 'aborted')

		// Fusion flow + stale revision conflict + refresh
		state = reduceMultiAsrState(state, { type: 'fusion_start' })
		assert.equal(state.fusionStatus, 'running')
		state = reduceMultiAsrState(state, { type: 'fusion_error', error: 'timeout' })
		assert.equal(state.fusionStatus, 'error')
		const fused: TranscriptTurn[] = [
			{
				id: 'f1',
				at: '00:00',
				track: 'remote',
				speaker: 'Alice',
				text: 'Fused',
				startMs: 100,
				endMs: 1100,
				final: true,
			},
		]
		state = reduceMultiAsrState(state, { type: 'fusion_done', turns: fused, fallbackUsed: false })
		assert.equal(state.fusionStatus, 'done')
		assert.equal(state.fusedTurns?.length, 1)

		state = reduceMultiAsrState(state, { type: 'set_applying', applying: true })
		assert.equal(state.applying, true)
		state = reduceMultiAsrState(state, { type: 'set_stale_conflict', currentRevision: 5 })
		assert.equal(state.applying, false)
		assert.equal(state.staleConflictRevision, 5)
		state = reduceMultiAsrState(state, { type: 'refresh_pinned_revision', revision: 5 })
		assert.equal(state.pinnedTranscriptRevision, 5)
		assert.equal(state.staleConflictRevision, null)

		// Switching track resets runs & pins mic audioEtag; selecting same track is no-op
		assert.equal(reduceMultiAsrState(state, { type: 'select_track', track: 'remote' }), state)
		const switched = reduceMultiAsrState(state, { type: 'select_track', track: 'mic' })
		assert.equal(switched.track, 'mic')
		assert.equal(switched.audioEtag, 'etag-mic')
		assert.deepEqual(switched.runs, {})
	})

	it('converts phrases to speaker-matched turns, merges tracks without dropping other track, validates, and caps diff markdown', () => {
		const existing: TranscriptTurn[] = [
			{
				id: 'mic-1',
				at: '00:00',
				track: 'mic',
				speaker: '我',
				text: 'My question',
				startMs: 0,
				endMs: 500,
				final: true,
			},
			{
				id: 'rem-1',
				at: '00:00',
				track: 'remote',
				speaker: 'Alice',
				text: 'Garbled remote',
				startMs: 100,
				endMs: 1200,
				final: true,
			},
		]

		const converted = phrasesToTrackTurns('remote', 'kiwy', sampleResult.phrases, existing)
		assert.equal(converted.length, 1)
		assert.equal(converted[0]?.speaker, 'Alice')
		assert.equal(converted[0]?.text, 'Kiwy clean remote phrase')

		const merged = mergeTrackTurnsIntoFullSnapshot(existing, 'remote', converted)
		assert.equal(merged.length, 2)
		assert.equal(merged[0]?.track, 'mic')
		assert.equal(merged[1]?.track, 'remote')

		assert.equal(validateFusedTrackTurns([]).valid, false)
		assert.equal(validateFusedTrackTurns([{ ...existing[0]!, text: '  ' }]).valid, false)
		assert.equal(validateFusedTrackTurns([{ ...existing[0]!, startMs: -1 }]).valid, false)
		assert.equal(
			validateFusedTrackTurns([{ ...existing[0]!, startMs: 500, endMs: 100 }]).valid,
			false,
		)
		assert.equal(validateFusedTrackTurns(converted).valid, true)

		assert.equal(getEngineResidencyBadge('kiwy').isLocal, true)
		assert.equal(getEngineResidencyBadge('mai').isLocal, false)
		assert.equal(getEngineResidencyBadge('gemini').isLocal, false)

		const smallDiff = buildAsrDiffMarkdown({
			meetingTitle: 'Sync',
			track: 'remote',
			audioEtag: 'etag-remote',
			baseTurns: existing,
			results: [sampleResult],
		})
		assert.match(smallDiff, /Kiwy clean remote phrase/)
		assert.match(smallDiff, /Garbled remote/)

		// Oversized diff strictly truncates within MAX_ASR_DIFF_DOC_BYTES
		const hugeResult: ComputeTranscribeResult = {
			...sampleResult,
			phrases: Array.from({ length: 1500 }, (_, i) => ({
				speaker: 1,
				locale: 'zh-CN',
				startMs: i * 1000,
				endMs: i * 1000 + 800,
				durationMs: 800,
				text: `这是一段很长的多模型对比逐字稿内容_${i}_${'测试文本'.repeat(20)}`,
				timed: true,
			})),
		}
		const cappedDiff = buildAsrDiffMarkdown({
			meetingTitle: 'Huge Sync',
			track: 'remote',
			audioEtag: null,
			baseTurns: [],
			results: [hugeResult],
		})
		assert.ok(new TextEncoder().encode(cappedDiff).byteLength <= MAX_ASR_DIFF_DOC_BYTES)
		assert.match(cappedDiff, /Truncated/)
	})
})
