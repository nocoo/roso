import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
	ActionItem,
	PostMeetingNotes,
	RosoProgressState,
	TranscriptTurn,
} from '../../shared/types.ts'
import {
	computeMeetingResourceHashes,
	formatTurnClock,
	MAX_MEETING_DOC_BYTES,
	MAX_MEETING_DOCS_TOTAL_BYTES,
	normalizeAndValidateNotes,
	reconcileHistoricalActions,
	rewindProgressForTranscriptEdit,
	serializeMeetingDocToMarkdown,
	SubstrateValidationError,
	stableStringify,
	validateDocKind,
	validateDocSlug,
	validateDocWriteInput,
	validateTranscriptTurns,
} from './validators.ts'

describe('substrate validators', () => {
	it('validates doc slugs, kinds, quotas, and serializes markdown frontmatter', () => {
		assert.equal(validateDocSlug('prep-brief_1'), 'prep-brief_1')
		assert.throws(() => validateDocSlug('../escape'), SubstrateValidationError)
		assert.throws(() => validateDocSlug('UPPER'), SubstrateValidationError)

		assert.equal(validateDocKind('report'), 'report')
		assert.throws(() => validateDocKind('invalid-kind'), SubstrateValidationError)

		const valid = validateDocWriteInput({
			slug: 'deep-report',
			kind: 'report',
			title: '  Deep Verified Report  ',
			content: 'Line 1\r\nLine 2',
			source: 'workiq-agent',
			sourceTranscriptRevision: 4,
			existingOtherBytes: 100,
		})
		assert.equal(valid.slug, 'deep-report')
		assert.equal(valid.title, 'Deep Verified Report')
		assert.equal(valid.content, 'Line 1\nLine 2')
		assert.equal(valid.sourceTranscriptRevision, 4)

		assert.throws(
			() =>
				validateDocWriteInput({
					slug: 'too-big',
					kind: 'report',
					content: 'a'.repeat(MAX_MEETING_DOC_BYTES + 1),
				}),
			(err: unknown) => err instanceof SubstrateValidationError && err.status === 413,
		)
		assert.throws(
			() =>
				validateDocWriteInput({
					slug: 'quota-hit',
					kind: 'report',
					content: 'a'.repeat(1000),
					existingOtherBytes: MAX_MEETING_DOCS_TOTAL_BYTES - 500,
				}),
			(err: unknown) =>
				err instanceof SubstrateValidationError && err.code === 'DOCS_QUOTA_EXCEEDED',
		)

		const md = serializeMeetingDocToMarkdown({
			meetingId: 'mtg-1',
			slug: 'deep-report',
			kind: 'report',
			title: 'Deep Report',
			content: '# Heading\nBody',
			source: 'workiq-agent',
			revision: 2,
			sortOrder: 1,
			byteLength: 14,
			sourceTranscriptRevision: 4,
			createdAt: '2026-12-20T00:00:00.000Z',
			updatedAt: '2026-12-20T01:00:00.000Z',
		})
		assert.match(md, /^---\n/)
		assert.match(md, /slug: "deep-report"/)
		assert.match(md, /sourceTranscriptRevision: 4/)
		assert.match(md, /# Heading\nBody\n$/)
	})

	it('formats turn clocks, validates turns, blocks accidental track drops, and rewinds progress', () => {
		assert.equal(formatTurnClock(65_000), '01:05')
		assert.equal(formatTurnClock(3_665_000), '01:01:05')

		const existing: TranscriptTurn[] = [
			{
				id: 't-1',
				at: '00:00',
				track: 'mic',
				speaker: '我',
				text: 'Hello',
				startMs: 0,
				endMs: 1000,
				final: true,
			},
			{
				id: 't-2',
				at: '00:02',
				track: 'remote',
				speaker: '远端-1',
				text: 'World',
				startMs: 2000,
				endMs: 3500,
				final: true,
			},
		]

		// Omitting remote track without allowTrackDrop fails with TRACK_OMITTED
		assert.throws(
			() =>
				validateTranscriptTurns([existing[0] as TranscriptTurn], {
					existingTurns: existing,
				}),
			(err: unknown) => err instanceof SubstrateValidationError && err.code === 'TRACK_OMITTED',
		)

		// allowTrackDrop permits explicit single-track snapshot
		const allowed = validateTranscriptTurns([existing[0] as TranscriptTurn], {
			existingTurns: existing,
			allowTrackDrop: true,
		})
		assert.equal(allowed.length, 1)

		// Validation errors: duplicate ID, bad timing, empty text, invalid track
		assert.throws(
			() =>
				validateTranscriptTurns([
					existing[0] as TranscriptTurn,
					{ ...(existing[0] as TranscriptTurn) },
				]),
			(err: unknown) => err instanceof SubstrateValidationError && err.code === 'DUPLICATE_TURN_ID',
		)
		assert.throws(
			() =>
				validateTranscriptTurns([
					{ ...(existing[0] as TranscriptTurn), startMs: 5000, endMs: 1000 },
				]),
			(err: unknown) =>
				err instanceof SubstrateValidationError && err.code === 'INVALID_TURN_TIMING',
		)
		assert.throws(
			() => validateTranscriptTurns([{ ...(existing[0] as TranscriptTurn), text: '   ' }]),
			(err: unknown) => err instanceof SubstrateValidationError && err.code === 'INVALID_TURN_TEXT',
		)
		assert.throws(
			() =>
				validateTranscriptTurns([
					{ ...(existing[0] as TranscriptTurn), track: 'bad' as unknown as 'mic' },
				]),
			(err: unknown) =>
				err instanceof SubstrateValidationError && err.code === 'INVALID_TURN_TRACK',
		)

		// Progress rewind strictly before earliest edited/deleted turn
		const progress: RosoProgressState = {
			lastProcessedTurnId: 't-2',
			lastProcessedTurnSeq: 2,
			incrementalRunsSinceConsolidation: 1,
			turnsSinceConsolidation: 2,
			charsSinceConsolidation: 100,
			annotationsSinceConsolidation: 0,
		}
		const editedSecond = [
			existing[0] as TranscriptTurn,
			{ ...(existing[1] as TranscriptTurn), text: 'World edited' },
		]
		const rewoundToFirst = rewindProgressForTranscriptEdit(existing, editedSecond, progress)
		assert.equal(rewoundToFirst?.lastProcessedTurnSeq, 1)
		assert.equal(rewoundToFirst?.lastProcessedTurnId, 't-1')

		const editedFirst = [
			{ ...(existing[0] as TranscriptTurn), text: 'Hello edited' },
			existing[1] as TranscriptTurn,
		]
		const rewoundToZero = rewindProgressForTranscriptEdit(existing, editedFirst, progress)
		assert.equal(rewoundToZero?.lastProcessedTurnSeq, 0)
		assert.equal(rewoundToZero?.lastProcessedTurnId, undefined)

		const unchanged = rewindProgressForTranscriptEdit(existing, existing, progress)
		assert.deepEqual(unchanged, progress)
		assert.equal(rewindProgressForTranscriptEdit(existing, editedFirst, undefined), undefined)

		// Cosmetic entity display-name formatting on same base voice must NOT rewind cursor
		const longTurns: TranscriptTurn[] = Array.from({ length: 40 }, (_, i) => ({
			id: `t-${i + 1}`,
			at: `00:${String(i).padStart(2, '0')}`,
			track: 'remote',
			speaker: '远端-1',
			text: `Turn ${i + 1} content.`,
			startMs: i * 1000,
			endMs: (i + 1) * 1000,
			final: true,
		}))
		const longProgress: RosoProgressState = {
			lastProcessedTurnId: 't-40',
			lastProcessedTurnSeq: 40,
			incrementalRunsSinceConsolidation: 1,
			turnsSinceConsolidation: 5,
			charsSinceConsolidation: 500,
			annotationsSinceConsolidation: 0,
		}
		const cosmeticRenamed = longTurns.map((t, idx) =>
			idx < 5 ? { ...t, speaker: '远端-1 (Ramesh R)' } : t,
		)
		const afterCosmetic = rewindProgressForTranscriptEdit(longTurns, cosmeticRenamed, longProgress)
		assert.equal(afterCosmetic?.lastProcessedTurnSeq, 40)
		assert.equal(afterCosmetic?.lastProcessedTurnId, 't-40')

		// Localized historical edit (turn 5 of 40) records dirtyTurnIds instead of rewinding cursor back to 4
		const localEdited = longTurns.map((t, idx) =>
			idx === 4 ? { ...t, text: 'Turn 5 refined text.' } : t,
		)
		const afterLocalEdit = rewindProgressForTranscriptEdit(longTurns, localEdited, longProgress)
		assert.equal(afterLocalEdit?.lastProcessedTurnSeq, 40)
		assert.deepEqual(afterLocalEdit?.dirtyTurnIds, ['t-5'])

		// Reproduces P1 #2 overflow: when dirtyTurnIds exceeds queue cap (>24), rewind cursor instead of silently dropping edits
		const preFilledDirty = Array.from({ length: 24 }, (_, idx) => `t-${idx + 2}`)
		const overflowProgress: RosoProgressState = {
			...longProgress,
			dirtyTurnIds: preFilledDirty,
		}
		const edited25th = longTurns.map((t, idx) =>
			idx === 28 ? { ...t, text: 'Turn 29 also edited.' } : t,
		)
		const afterOverflow = rewindProgressForTranscriptEdit(longTurns, edited25th, overflowProgress)
		assert.equal(afterOverflow?.lastProcessedTurnSeq, 1)
		assert.equal(afterOverflow?.lastProcessedTurnId, 't-1')
		assert.equal(afterOverflow?.dirtyTurnIds, undefined)

		// Reproduces Round 2 P1 #2: later rewind near tail MUST preserve earlier pending dirtyTurnIds in unchanged prefix
		const editedTail = localEdited.map((t, idx) =>
			idx === 38 ? { ...t, text: 'Turn 39 tail edited.' } : t,
		)
		const afterTailRewind = rewindProgressForTranscriptEdit(localEdited, editedTail, afterLocalEdit)
		assert.equal(afterTailRewind?.lastProcessedTurnSeq, 38)
		assert.equal(afterTailRewind?.lastProcessedTurnId, 't-38')
		assert.deepEqual(afterTailRewind?.dirtyTurnIds, ['t-5'])
	})

	it('normalizes notes, reconciles historical actions, and computes deterministic resource hashes', () => {
		const notes = normalizeAndValidateNotes({
			overview: '  Overview  ',
			decisions: [' D1 ', ''],
			actions: [{ text: 'Follow up', owner: 'Alice', done: false }],
			risks: [' R1 '],
			chapters: [{ at: 120.4, label: ' Intro ' }],
		})
		assert.equal(notes.overview, 'Overview')
		assert.deepEqual(notes.decisions, ['D1'])
		assert.equal(notes.actions.length, 1)
		assert.ok(notes.actions[0]?.id.startsWith('act-'))
		assert.deepEqual(notes.chapters, [{ at: 120, label: 'Intro' }])

		assert.throws(
			() =>
				normalizeAndValidateNotes({
					overview: '',
					decisions: [],
					actions: [
						{ id: 'dup', text: 'A', done: false },
						{ id: 'dup', text: 'B', done: false },
					],
				}),
			(err: unknown) =>
				err instanceof SubstrateValidationError && err.code === 'DUPLICATE_ACTION_ID',
		)
		assert.throws(
			() =>
				normalizeAndValidateNotes({
					overview: '',
					decisions: [],
					actions: [{ id: 'a1', text: '  ', done: false }],
				}),
			(err: unknown) =>
				err instanceof SubstrateValidationError && err.code === 'INVALID_ACTION_TEXT',
		)

		const notesActs: ActionItem[] = [{ id: 'a1', text: 'Ship v1', owner: 'Me', done: true }]
		const wsActs: ActionItem[] = [
			{ id: 'a1', text: 'Ship v1 rough', owner: 'Me', done: false },
			{ id: 'a2', text: 'Write docs', done: false },
		]
		const reconciled = reconcileHistoricalActions(notesActs, wsActs, true)
		assert.equal(reconciled.length, 2)
		assert.equal(reconciled[0]?.text, 'Ship v1')
		assert.equal(reconciled[0]?.done, true)
		assert.equal(reconciled[1]?.id, 'a2')

		assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }))
		const emptyNotes: PostMeetingNotes = {
			overview: '',
			decisions: [],
			actions: [],
			risks: [],
			chapters: [],
		}
		const h1 = computeMeetingResourceHashes({
			metaScalars: { title: 'T', scene: '技术评审' },
			metadata: { b: 2, a: 1 },
			turns: [],
			notes: emptyNotes,
			docs: [],
		})
		const h2 = computeMeetingResourceHashes({
			metaScalars: { scene: '技术评审', title: 'T' },
			metadata: { a: 1, b: 2 },
			turns: [],
			notes: emptyNotes,
			docs: [],
		})
		assert.deepEqual(h1, h2)
		assert.ok(h1.metaKeyHashes.a)
		assert.ok(h1.metaKeyHashes.b)
	})
})
