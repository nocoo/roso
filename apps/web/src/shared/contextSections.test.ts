import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	applyExternalContextUpdate,
	canonicalJsonEqual,
	extractExternalSectionsPlainText,
	isSafeAvatarUrl,
	MAX_ATTENDEES,
	MAX_CONTEXT_TOTAL_BYTES,
	MAX_CONTEXT_WRITE_BYTES,
	MAX_METADATA_BYTES,
	mergeExternalContextSections,
	normalizeAttendance,
	normalizeAttendees,
	normalizeAvatarField,
	normalizeCandyTone,
	normalizeExternalKey,
	normalizePersonAliases,
	normalizeSeriesColor,
	normalizeUtcIso,
	OpenPlatformConflictError,
	OpenPlatformPayloadTooLargeError,
	OpenPlatformValidationError,
	parseAvatarImagePayload,
	parseExternalContextSections,
	pickNextSeriesColor,
	serializeExternalContextTail,
	shallowMergeMetadata,
	truncateUtf8WithNotice,
	validateExternalContextSections,
	validateScheduledRange,
} from './contextSections.ts'
import { isPostMeetingNotesPopulated, serializeContextToMarkdown } from './workspaceMarkdown.ts'

describe('contextSections & open-platform pure validators', () => {
	it('normalizes UTC timestamps and validates scheduled ranges', () => {
		assert.equal(normalizeUtcIso('2026-12-18T10:00:00+08:00'), '2026-12-18T02:00:00.000Z')
		assert.throws(() => normalizeUtcIso('   '), OpenPlatformValidationError)
		assert.throws(() => normalizeUtcIso('not-a-date'), OpenPlatformValidationError)

		const range = validateScheduledRange('2026-12-18T09:00:00Z', '2026-12-18T10:00:00Z')
		assert.equal(range.scheduledStartAt, '2026-12-18T09:00:00.000Z')
		assert.equal(range.scheduledEndAt, '2026-12-18T10:00:00.000Z')
		assert.throws(
			() => validateScheduledRange('2026-12-18T10:00:00Z', '2026-12-18T09:00:00Z'),
			OpenPlatformValidationError,
		)
	})

	it('normalizes externalKey and attendees with strict bounds', () => {
		assert.equal(normalizeExternalKey('  cal:Event-1  '), 'cal:Event-1')
		assert.throws(() => normalizeExternalKey('   '), OpenPlatformValidationError)
		assert.throws(() => normalizeExternalKey('cal:line1\nline2'), OpenPlatformValidationError)

		const list = normalizeAttendees([
			{
				name: ' Alice ',
				avatar: ' https://example.com/alice.png ',
				title: ' Principal PM ',
				background: ' Leads platform team ',
				email: ' alice@example.com ',
			},
			{ name: 'Bob', avatar: 'data:image/png;base64,iVBORw0KGgo=' },
		])
		assert.deepEqual(list, [
			{
				name: 'Alice',
				avatar: 'https://example.com/alice.png',
				title: 'Principal PM',
				background: 'Leads platform team',
				email: 'alice@example.com',
			},
			{ name: 'Bob', avatar: 'data:image/png;base64,iVBORw0KGgo=' },
		])

		assert.throws(() => normalizeAttendees('bad'), OpenPlatformValidationError)
		assert.throws(() => normalizeAttendees([null]), OpenPlatformValidationError)
		assert.throws(() => normalizeAttendees([{ name: '' }]), OpenPlatformValidationError)
		assert.throws(
			() => normalizeAttendees([{ name: 'Ok', title: 123 }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => normalizeAttendees([{ name: 'Ok', avatar: 'javascript:alert(1)' }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => normalizeAttendees([{ name: 'Ok', avatar: 123 }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => normalizeAttendees([{ name: 'Ok', background: 'x'.repeat(1005) }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => normalizeAttendees([{ name: 'Ok', email: 'x'.repeat(300) }]),
			OpenPlatformValidationError,
		)
		const tooMany = Array.from({ length: MAX_ATTENDEES + 1 }, (_, i) => ({ name: `User ${i}` }))
		assert.throws(() => normalizeAttendees(tooMany), OpenPlatformPayloadTooLargeError)

		assert.equal(normalizeAttendance('attending'), 'attending')
		assert.equal(normalizeAttendance(' tentative '), 'tentative')
		assert.equal(normalizeAttendance('declined'), 'declined')
		assert.throws(() => normalizeAttendance('maybe'), OpenPlatformValidationError)
		assert.throws(() => normalizeAttendance(123), OpenPlatformValidationError)

		assert.equal(normalizeSeriesColor('teal'), 'teal')
		assert.throws(() => normalizeSeriesColor('neon'), OpenPlatformValidationError)
		assert.throws(() => normalizeSeriesColor(42), OpenPlatformValidationError)

		assert.equal(pickNextSeriesColor([]), 'violet')
		assert.equal(pickNextSeriesColor(['violet']), 'blue')
		assert.equal(pickNextSeriesColor(['violet', 'blue', 'invalid']), 'teal')
	})

	it('performs top-level shallow merge on metadata and guards UTF-8 size', () => {
		assert.equal(
			canonicalJsonEqual({ b: 2, a: [1, { y: 1, x: 2 }] }, { a: [1, { x: 2, y: 1 }], b: 2 }),
			true,
		)

		const noop = shallowMergeMetadata({ a: 1 }, undefined)
		assert.equal(noop.changed, false)
		assert.deepEqual(noop.merged, { a: 1 })

		assert.throws(
			() => shallowMergeMetadata({ a: 'x'.repeat(MAX_METADATA_BYTES + 10) }, undefined),
			OpenPlatformPayloadTooLargeError,
		)
		assert.throws(
			() => shallowMergeMetadata({}, [] as unknown as Record<string, unknown>),
			OpenPlatformValidationError,
		)

		const m1 = shallowMergeMetadata({ a: 1, b: 2 }, { b: null, c: 'ok', skip: undefined })
		assert.equal(m1.changed, true)
		assert.deepEqual(m1.merged, { a: 1, c: 'ok' })

		const m2 = shallowMergeMetadata(m1.merged, { c: 'ok' })
		assert.equal(m2.changed, false)

		assert.throws(
			() => shallowMergeMetadata(m1.merged, { big: '汉'.repeat(MAX_METADATA_BYTES) }),
			OpenPlatformPayloadTooLargeError,
		)
	})

	it('parses managed sections, ignores fenced code blocks, and flags corrupted markers including duplicates', () => {
		assert.equal(parseExternalContextSections('').status, 'empty')

		const withFence = [
			'# 会前上下文',
			'',
			'```markdown',
			'<!-- roso:external-sections -->',
			'<!-- roso:section id="fake" -->',
			'```',
			'',
			'~~~md',
			'<!-- /roso:section -->',
			'~~~',
		].join('\n')
		assert.equal(parseExternalContextSections(withFence).status, 'empty')

		const valid = serializeContextToMarkdown({
			title: 'Weekly Sync',
			scene: '周会',
			agenda: '- Topic 1',
			annotations: [],
			externalTail: serializeExternalContextTail([
				{
					id: 'prep-brief',
					title: '会前背景',
					content: '上一期未完成：迁移 schema',
					updatedAt: '2026-12-18T00:00:00.000Z',
				},
				{
					id: 'notes-2',
					content: 'Plain section content',
					updatedAt: '2026-12-18T01:00:00.000Z',
				},
			]),
		})
		const parsed = parseExternalContextSections(valid)
		assert.equal(parsed.status, 'ok')
		assert.equal(parsed.sections.length, 2)
		assert.equal(parsed.sections[0]?.title, '会前背景')
		assert.equal(parsed.sections[0]?.content, '上一期未完成：迁移 schema')
		assert.deepEqual(extractExternalSectionsPlainText(parsed.sections), [
			'会前背景',
			'上一期未完成：迁移 schema',
			'Plain section content',
		])

		const corruptedCases = [
			'<!-- roso:external-sections -->\n<!-- roso:section id="a" -->\nx',
			'<!-- /roso:external-sections -->\n',
			'<!-- roso:external-sections -->\n<!-- roso:external-sections -->\n<!-- /roso:external-sections -->',
			'<!-- roso:section id="a" -->\n<!-- /roso:section -->',
			'<!-- roso:external-sections -->\n<!-- roso:section id="a" -->\n<!-- roso:section id="b" -->\n<!-- /roso:section -->\n<!-- /roso:external-sections -->',
			'<!-- roso:external-sections -->\n<!-- /roso:section -->\n<!-- /roso:external-sections -->',
			'<!-- roso:external-sections -->\n<!-- roso:section id="Bad_ID" -->\nhi\n<!-- /roso:section -->\n<!-- /roso:external-sections -->',
			'<!-- roso:external-sections -->\n<!-- roso:section id="dup" -->\n1\n<!-- /roso:section -->\n<!-- roso:section id="dup" -->\n2\n<!-- /roso:section -->\n<!-- /roso:external-sections -->',
			'<!-- roso:external-sections -->\n<!-- roso:unknown -->\n<!-- /roso:external-sections -->',
			'<!-- roso:external-sections -->\nstray text\n<!-- /roso:external-sections -->',
			'<!-- roso:external-sections -->\n<!-- /roso:external-sections -->\nextra trailing text',
			'<!-- roso:external-sections -->\n<!-- roso:section id="open" -->\n<!-- /roso:external-sections -->',
		]
		for (const bad of corruptedCases) {
			const res = parseExternalContextSections(bad)
			assert.equal(res.status, 'corrupted', `Expected corrupted for:\n${bad}`)
		}
	})

	it('updates context sections idempotently and enforces size, syntax, and corruption guards', () => {
		const r1 = applyExternalContextUpdate(
			'# 会前上下文\n',
			{ mode: 'upsert_section', sectionId: 'prep-brief', title: '背景', content: '详情 A' },
			'2026-12-18T00:00:00.000Z',
		)
		assert.equal(r1.changed, true)
		assert.equal(r1.sections.length, 1)

		// Repeating exact same upsert_section returns changed = false
		const rNoop = applyExternalContextUpdate(
			r1.rawTail,
			{ mode: 'upsert_section', sectionId: 'prep-brief', title: '背景', content: '详情 A' },
			'2026-12-18T01:00:00.000Z',
		)
		assert.equal(rNoop.changed, false)

		// Updating existing sectionId replaces cleanly
		const rUpd = applyExternalContextUpdate(
			r1.rawTail,
			{ mode: 'upsert_section', sectionId: 'prep-brief', title: '背景', content: '详情 B' },
			'2026-12-18T02:00:00.000Z',
		)
		assert.equal(rUpd.changed, true)
		assert.equal(rUpd.sections[0]?.content, '详情 B')

		// Append mode generates unique IDs on collision
		const rApp = applyExternalContextUpdate(
			rUpd.rawTail,
			{ mode: 'append', sectionId: 'prep-brief', content: '追加内容' },
			'2026-12-18T03:00:00.000Z',
		)
		assert.equal(rApp.sections.length, 2)
		assert.equal(rApp.sections[1]?.id, 'prep-brief-2')

		// Replace mode replaces only external tail
		const rRep = applyExternalContextUpdate(
			rApp.rawTail,
			{ mode: 'replace', content: '整段替换' },
			'2026-12-18T04:00:00.000Z',
		)
		assert.equal(rRep.sections.length, 1)
		assert.equal(rRep.sections[0]?.id, 'external')
		const rRepNoop = applyExternalContextUpdate(
			rRep.rawTail,
			{ mode: 'replace', content: '整段替换' },
			'2026-12-18T05:00:00.000Z',
		)
		assert.equal(rRepNoop.changed, false)

		// Validation & safety guards
		assert.throws(
			() => applyExternalContextUpdate('', { content: '   ' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() =>
				applyExternalContextUpdate('', { content: '<!-- roso:section id="x" -->', sectionId: 'a' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => applyExternalContextUpdate('', { content: 'ok', title: 'bad\nline', sectionId: 'a' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => applyExternalContextUpdate('', { content: 'ok', sectionId: 'INVALID' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => applyExternalContextUpdate('', { mode: 'append', content: 'ok', sectionId: 'BAD' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => applyExternalContextUpdate('', { mode: 'replace', content: 'ok', sectionId: 'BAD' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() =>
				applyExternalContextUpdate('', {
					content: 'x'.repeat(MAX_CONTEXT_WRITE_BYTES + 1),
					sectionId: 'a',
				}),
			OpenPlatformPayloadTooLargeError,
		)
		assert.throws(
			() =>
				applyExternalContextUpdate('<!-- roso:external-sections -->\nbroken', {
					content: 'ok',
					sectionId: 'a',
				}),
			OpenPlatformConflictError,
		)

		// Total capacity across sections > 128 KiB rejected
		let accumulated = ''
		for (let i = 0; i < 4; i += 1) {
			accumulated = applyExternalContextUpdate(accumulated, {
				mode: 'upsert_section',
				sectionId: `chunk-${i}`,
				content: 'y'.repeat(30_000),
			}).rawTail
		}
		assert.throws(
			() =>
				applyExternalContextUpdate(accumulated, {
					mode: 'upsert_section',
					sectionId: 'chunk-overflow',
					content: 'y'.repeat(20_000),
				}),
			OpenPlatformPayloadTooLargeError,
		)
	})

	it('merges external sections by updatedAt, rejects invalid/corrupted inputs, and checks populated notes', () => {
		const merged = mergeExternalContextSections(
			[{ id: 'a', content: 'newer', updatedAt: '2026-12-18T02:00:00Z' }],
			[
				{ id: 'a', content: 'older', updatedAt: '2026-12-18T01:00:00Z' },
				{ id: 'b', content: 'only-local', updatedAt: '2026-12-18T01:00:00Z' },
			],
		)
		assert.equal(merged.length, 2)
		assert.equal(merged.find((s) => s.id === 'a')?.content, 'newer')

		assert.throws(
			() =>
				mergeExternalContextSections(
					[],
					[{ id: 'BAD!', content: 'skip', updatedAt: '2026-12-18T01:00:00Z' }],
				),
			OpenPlatformValidationError,
		)
		assert.throws(
			() =>
				validateExternalContextSections([
					{ id: 'dup', content: 'one', updatedAt: '2026-12-18T01:00:00Z' },
					{ id: 'dup', content: 'two', updatedAt: '2026-12-18T02:00:00Z' },
				]),
			OpenPlatformConflictError,
		)
		// Non-string/null/object field coercion rejected strictly (#10)
		assert.throws(() => validateExternalContextSections(null), OpenPlatformValidationError)
		assert.throws(
			() => validateExternalContextSections([{ id: 123, content: 'ok' }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => validateExternalContextSections([{ id: 's1', content: { bad: true } }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => validateExternalContextSections([{ id: 's1', content: 'ok', title: {} }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => validateExternalContextSections([{ id: 's1', content: 'ok', updatedAt: 12345 }]),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => validateExternalContextSections([{ id: 's1', content: 'ok', updatedAt: '   ' }]),
			OpenPlatformValidationError,
		)

		// Unclosed fences are rejected while matching/nested fences pass
		assert.throws(
			() =>
				applyExternalContextUpdate('', {
					sectionId: 'fence-bad',
					content: '```ts\nconst x = 1',
				}),
			OpenPlatformValidationError,
		)
		const nestedFence = applyExternalContextUpdate('', {
			sectionId: 'fence-nested',
			content: '````md\n```ts\nconst x = 1\n```\n````',
		})
		assert.equal(nestedFence.sections.length, 1)

		// Corrupted tail preserves CRLF and leading/trailing whitespace verbatim
		const rawCorruptedDoc =
			'# Title\r\n\r\n<!-- roso:external-sections -->\r\n  unparsed CRLF tail  \r\n'
		const parsedCorrupted = parseExternalContextSections(rawCorruptedDoc)
		assert.equal(parsedCorrupted.status, 'corrupted')
		const preserved = serializeContextToMarkdown({
			title: 'Title',
			scene: '技术评审',
			agenda: '',
			annotations: [],
			externalTail: parsedCorrupted.rawTail,
			externalTailVerbatim: true,
		})
		assert.ok(preserved.endsWith(parsedCorrupted.rawTail))
		assert.ok(preserved.includes('  unparsed CRLF tail  \r\n'))

		// Multi-byte UTF-8 truncation respects exact byte limit without broken codepoints
		const cjkRaw = '会议纪要：🚀测试文本\n'.repeat(20)
		const notice = '\n> [cut]'
		const cutResult = truncateUtf8WithNotice(cjkRaw, 45, notice)
		assert.equal(cutResult.truncated, true)
		assert.ok(Buffer.byteLength(cutResult.content, 'utf8') <= 45)
		assert.equal(cutResult.content.includes('\ufffd'), false)

		assert.throws(
			() =>
				mergeExternalContextSections(
					Array.from({ length: 5 }, (_, i) => ({
						id: `s-${i}`,
						content: 'z'.repeat(Math.ceil(MAX_CONTEXT_TOTAL_BYTES / 4)),
						updatedAt: '2026-12-18T01:00:00Z',
					})),
					[],
				),
			OpenPlatformPayloadTooLargeError,
		)

		assert.equal(isPostMeetingNotesPopulated(undefined), false)
		assert.equal(
			isPostMeetingNotesPopulated({
				overview: '  ',
				decisions: [],
				actions: [],
				risks: [],
				chapters: [],
			}),
			false,
		)
		assert.equal(isPostMeetingNotesPopulated({ overview: 'Summary' }), true)
		assert.equal(
			isPostMeetingNotesPopulated({
				overview: '',
				decisions: ['Go with v8'],
				actions: [],
				risks: [],
				chapters: [],
			}),
			true,
		)
	})

	it('validates avatar URLs, base64 payloads, candy tones, and person aliases', () => {
		const tinyPngB64 =
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII='
		const parsedFromB64 = parseAvatarImagePayload({
			base64: tinyPngB64,
			mimeType: 'image/png',
		})
		assert.equal(parsedFromB64.ext, 'png')
		assert.equal(parsedFromB64.mimeType, 'image/png')
		assert.ok(parsedFromB64.buffer.byteLength > 10)

		const dataUrl = `data:image/png;base64,${tinyPngB64}`
		assert.equal(isSafeAvatarUrl(dataUrl), true)
		assert.equal(isSafeAvatarUrl('/api/people/per-123/avatar?v=abc123'), true)
		assert.equal(isSafeAvatarUrl('javascript:alert(1)'), false)
		assert.equal(normalizeAvatarField(dataUrl), dataUrl)
		assert.equal(normalizeAvatarField('  '), undefined)
		assert.throws(
			() => parseAvatarImagePayload({ base64: tinyPngB64, mimeType: 'image/svg+xml' }),
			OpenPlatformValidationError,
		)
		assert.throws(
			() => parseAvatarImagePayload({ dataUrl: 'data:text/plain;base64,abc' }),
			OpenPlatformValidationError,
		)

		assert.equal(normalizeCandyTone('mint'), 'mint')
		assert.throws(() => normalizeCandyTone('neon-pink'), OpenPlatformValidationError)

		assert.deepEqual(normalizePersonAliases(['Pag', 'pag', 'Alice', '  '], 'Alice'), ['Pag'])
		assert.throws(() => normalizePersonAliases('bad'), OpenPlatformValidationError)
	})
})
