import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
	cleanHotwordCandidate,
	extractAiHotwordsFromMetadata,
	extractDeterministicHotwordsFromBrief,
	formatPreMeetingBriefForAi,
	mergeMeetingHotwords,
	parseExtractedHotwordsJson,
	stripContextAnnotationsAndMarkers,
} from './meetingBrief.ts'

describe('meetingBrief shared helpers', () => {
	it('cleans hotword candidates and respects allowStopwords toggle', () => {
		assert.equal(cleanHotwordCandidate('  "SOX",  '), 'SOX')
		assert.equal(cleanHotwordCandidate('devil\u2019s duck.'), "devil's duck")
		assert.equal(cleanHotwordCandidate('12345'), '')
		assert.equal(cleanHotwordCandidate('X'), '')
		assert.equal(cleanHotwordCandidate('https://example.com/foo'), '')
		assert.equal(cleanHotwordCandidate('我'), '')
		assert.equal(cleanHotwordCandidate('Me'), '')
		assert.equal(cleanHotwordCandidate('A'.repeat(65)), '')
		assert.equal(cleanHotwordCandidate('AI'), '')
		assert.equal(cleanHotwordCandidate('AI', { allowStopwords: true }), 'AI')
		assert.equal(cleanHotwordCandidate('Me', { allowStopwords: true }), '')
	})

	it('extracts deduplicated aiHotwords from meeting metadata', () => {
		assert.deepEqual(extractAiHotwordsFromMetadata(undefined), [])
		assert.deepEqual(extractAiHotwordsFromMetadata({ aiHotwords: 'not-array' }), [])
		assert.deepEqual(
			extractAiHotwordsFromMetadata({
				aiHotwords: ['SOX', 123, 'sox', 'Silvermoon', '我', 'OPG'],
			}),
			['SOX', 'Silvermoon', 'OPG'],
		)
	})

	it('strips annotations, internal roso HTML markers, and markdown URLs from context.md', () => {
		assert.equal(stripContextAnnotationsAndMarkers('   '), '')
		const raw = [
			'# SOX Weekly',
			'',
			'## 用户划选批注记录',
			'- note 1',
			'- note 2',
			'',
			'<!-- roso:external-sections -->',
			'<!-- roso:section id="brief" title="会前背景" -->',
			'### 会前背景',
			'详见 [设计文档](https://outlook.example.com/very-long-link) 与 `Silvermoon`。',
			'<!-- /roso:section -->',
		].join('\n')
		const cleaned = stripContextAnnotationsAndMarkers(raw)
		assert.doesNotMatch(cleaned, /用户划选批注记录/)
		assert.doesNotMatch(cleaned, /note 1/)
		assert.doesNotMatch(cleaned, /<!--/)
		assert.doesNotMatch(cleaned, /outlook\.example\.com/)
		assert.match(cleaned, /详见 设计文档 与 `Silvermoon`。/)
	})

	it('formats pre-meeting brief with directory-enriched attendees, truncation, and stable fingerprint', () => {
		const brief = formatPreMeetingBriefForAi({
			title: 'SOX + OPG Weekly',
			agenda: 'Review Silvermoon & SFI milestones',
			description: 'Weekly sync',
			attendees: [
				{ personId: 'per-1', name: 'Qihong Wang' },
				{ name: 'Ramesh R', title: 'VP', background: 'Org leader' },
				{ name: '   ' },
			],
			people: [
				{
					id: 'per-1',
					name: 'Qihong Wang',
					aliases: ['Qihong', 'Qihong Wang', '我', 'Me'],
					title: 'Principal EM',
					background: 'Owns SOX platform',
					color: 'sky',
					createdAt: '2026-12-01T00:00:00Z',
					updatedAt: '2026-12-01T00:00:00Z',
				},
			],
			contextMarkdown: `<!-- roso:section id="s1" -->\n### 术语\nSOX、OPG、Silvermoon\n${'细节内容。'.repeat(80)}`,
			maxContextChars: 80,
		})
		assert.equal(brief.hasMaterials, true)
		assert.match(
			brief.attendeesBlock,
			/Qihong Wang \[aka: Qihong\] \(Principal EM\) — Owns SOX platform/,
		)
		assert.match(brief.attendeesBlock, /Ramesh R \(VP\) — Org leader/)
		assert.ok(brief.contextBlock.endsWith('…'))
		assert.equal(brief.fingerprint.length, 8)

		const emptyBrief = formatPreMeetingBriefForAi({
			title: 'Empty Meeting',
			contextMarkdown: '# Empty Meeting\n- 日期：2026-12-18',
		})
		assert.equal(emptyBrief.hasMaterials, false)
	})

	it('extracts deterministic hotwords from attendees, directory aliases, entities, terms section, acronyms, and hyphenated identifiers', () => {
		const res = extractDeterministicHotwordsFromBrief({
			title: 'SOX + OPG Weekly',
			agenda: 'Discuss MAI-Transcribe-2 and SFI rollout',
			attendees: [{ personId: 'per-1', name: 'Frank Zhang (EM)' }, { name: 'Qiongfang Zhang' }],
			people: [
				{
					id: 'per-1',
					name: 'Frank Zhang',
					aliases: ['Frank', '我'],
					color: 'mint',
					createdAt: '2026-12-01T00:00:00Z',
					updatedAt: '2026-12-01T00:00:00Z',
				},
			],
			entities: [
				{ id: 'e1', name: '远端-1', kind: 'person', aliases: ['Remote-1'], relation: '' },
				{ id: 'e2', name: 'Canvas', kind: 'project', aliases: ['Loop Canvas', 'Me'], relation: '' },
			],
			contextMarkdown: [
				'### 背景',
				'通讯组：OPG China Eng / SOX-Core',
				'#### 术语',
				'- devil’s duck、EPG、Silvermoon',
				'#### 其他',
				'无关段落提及 Kusto 与 vLLM-mlx。',
			].join('\n'),
		})

		assert.ok(res.attendeeTerms.includes('Frank Zhang (EM)'))
		assert.ok(res.attendeeTerms.includes('Frank Zhang'))
		assert.ok(res.attendeeTerms.includes('Frank'))
		assert.ok(res.attendeeTerms.includes('Qiongfang Zhang'))
		assert.ok(!res.attendeeTerms.includes('我'))

		assert.deepEqual(res.entityTerms, ['Canvas', 'Loop Canvas'])

		assert.ok(res.briefTerms.includes('OPG China Eng'))
		assert.ok(res.briefTerms.includes('SOX-Core'))
		assert.ok(res.briefTerms.includes("devil's duck"))
		assert.ok(res.briefTerms.includes('EPG'))
		assert.ok(res.briefTerms.includes('Silvermoon'))
		assert.ok(res.briefTerms.includes('SOX'))
		assert.ok(res.briefTerms.includes('MAI-Transcribe-2'))
		assert.ok(res.briefTerms.includes('vLLM-mlx'))
	})

	it('merges hotword groups with priority order, case-insensitive deduplication, and limit', () => {
		const merged = mergeMeetingHotwords(
			[['Silvermoon', 'SOX'], ['sox', 'Alice Chen', 'Bob'], ['AI']],
			4,
			{ allowStopwords: true },
		)
		assert.deepEqual(merged, ['Silvermoon', 'SOX', 'Alice Chen', 'Bob'])
		const withStopwords = mergeMeetingHotwords([['Silvermoon'], ['AI']], 10, {
			allowStopwords: true,
		})
		assert.deepEqual(withStopwords, ['Silvermoon', 'AI'])
	})

	it('parses extracted hotwords JSON across raw, fenced, array, and non-hotword shapes', () => {
		assert.deepEqual(parseExtractedHotwordsJson(''), [])
		assert.deepEqual(parseExtractedHotwordsJson('{"hotwords":["SOX","Silvermoon","sox"]}'), [
			'SOX',
			'Silvermoon',
		])
		assert.deepEqual(parseExtractedHotwordsJson('```json\n{"terms":["OPG","EPG"]}\n```'), [
			'OPG',
			'EPG',
		])
		assert.deepEqual(parseExtractedHotwordsJson('Here you go: ["Kusto", "Recap"]'), [
			'Kusto',
			'Recap',
		])
		assert.deepEqual(parseExtractedHotwordsJson('Prefix {"hotwords":["Canvas"]} suffix'), [
			'Canvas',
		])
		// Unrelated JSON object (e.g. post-meeting notes mock) must safely return []
		assert.deepEqual(parseExtractedHotwordsJson('{"overview":"done","decisions":[]}'), [])
		assert.deepEqual(parseExtractedHotwordsJson('not valid json at all'), [])
	})
})
