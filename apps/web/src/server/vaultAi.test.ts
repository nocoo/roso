import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { VaultAiCitation, VaultAiToolTrace } from '../shared/types.ts'
import type { LlmProvider } from './providers.ts'
import { WorkspaceVault } from './vault.ts'
import {
	buildVaultAiSystemPrompt,
	buildVaultAiUserPrompt,
	DEFAULT_VAULT_AI_SCOPE,
	deriveVaultAiThreadTitle,
	executeVaultAiTool,
	filterMeetingsByVaultAiScope,
	parseScheduleBound,
	runVaultAiTurn,
} from './vaultAi.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

function seedVaultFixtures(vault: WorkspaceVault) {
	const tagArch = vault.createTag({ name: 'Architecture', color: 'blue' })
	const tagRelease = vault.createTag({ name: 'Release', color: 'teal' })
	const serCore = vault.createSeries('Core Sync')

	const m1 = vault.createMeeting({
		title: 'Edge Gateway Design',
		scene: '技术评审',
		seriesId: serCore.id,
		tagIds: [tagArch.id],
	})
	vault.saveNotes(m1.id, {
		overview: 'Decided to move gateway routing to Cloudflare Workers.',
		decisions: ['Adopt Workers edge proxy for zero cold-start'],
		actions: [
			{ id: 'a1', text: 'Benchmark D1 read latency', owner: 'Alice', done: false },
			{ id: 'a2', text: 'Draft migration doc', owner: 'Bob', done: true },
		],
		risks: ['Legacy TLS clients may fail handshake'],
		chapters: [],
	})
	vault.appendOrUpdateTurn(m1.id, {
		id: 't1',
		track: 'remote',
		speaker: 'Alice',
		at: '01:15',
		startMs: 75_000,
		endMs: 82_000,
		text: 'We measured 18ms p95 latency on Cloudflare Workers edge nodes.',
		final: true,
	})
	vault.upsertAnnotation({
		id: 'ann-1',
		meetingId: m1.id,
		scope: 'workspace',
		targetId: 'summary',
		quote: 'edge proxy',
		note: 'Confirm fallback region',
		status: 'applied',
		createdAt: new Date().toISOString(),
	})

	const m2 = vault.createMeeting({
		title: 'Q4 Launch Readiness',
		scene: '周会',
		tagIds: [tagRelease.id],
	})
	vault.saveNotes(m2.id, {
		overview: 'Reviewed beta launch checklist and customer sign-off.',
		decisions: ['Ship v1.4 on Friday morning'],
		actions: [{ id: 'a3', text: 'Verify status page monitor', owner: 'Carol', done: false }],
		risks: ['Rollback window needs testing'],
		chapters: [],
	})
	vault.appendOrUpdateTurn(m2.id, {
		id: 't2',
		track: 'mic',
		speaker: '我',
		at: '03:40',
		startMs: 220_000,
		endMs: 226_000,
		text: 'Let us verify status page alerts before Friday release.',
		final: true,
	})

	return { tagArch, tagRelease, serCore, m1, m2 }
}

describe('vaultAi domain helpers & agentic runner', () => {
	it('filters meetings by scope dimensions and derives clean thread titles', () => {
		const dir = makeTempDir('roso-vai-scope-')
		const vault = new WorkspaceVault(dir)
		const { tagArch, serCore, m1, m2 } = seedVaultFixtures(vault)
		const all = vault.listMeetings({ limit: 50 })

		assert.equal(filterMeetingsByVaultAiScope(all, DEFAULT_VAULT_AI_SCOPE).length, 2)
		assert.deepEqual(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, meetingIds: [m1.id] }).map(
				(m) => m.id,
			),
			[m1.id],
		)
		assert.deepEqual(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, scene: '周会' }).map(
				(m) => m.id,
			),
			[m2.id],
		)
		assert.deepEqual(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, seriesId: serCore.id }).map(
				(m) => m.id,
			),
			[m1.id],
		)
		assert.deepEqual(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, tagIds: [tagArch.id] }).map(
				(m) => m.id,
			),
			[m1.id],
		)

		// Future reference clock filters out older meetings for 7d/30d/90d ranges
		const farFuture = Date.now() + 120 * 24 * 60 * 60 * 1000
		assert.equal(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, range: '7d' }, farFuture)
				.length,
			0,
		)
		assert.equal(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, range: '30d' }, farFuture)
				.length,
			0,
		)
		assert.equal(
			filterMeetingsByVaultAiScope(all, { ...DEFAULT_VAULT_AI_SCOPE, range: '90d' }, farFuture)
				.length,
			0,
		)

		assert.equal(deriveVaultAiThreadTitle('  **Hello** #world  ', 'en'), 'Hello world')
		assert.equal(deriveVaultAiThreadTitle('   ', 'zh'), '新知识库对话')
		assert.equal(deriveVaultAiThreadTitle('   ', 'en'), 'New Vault AI Chat')
		assert.ok(deriveVaultAiThreadTitle('a'.repeat(60), 'en').endsWith('…'))

		for (const mode of ['qa', 'compare', 'actions', 'timeline'] as const) {
			const zhPrompt = buildVaultAiSystemPrompt(mode, 'zh', ['Rosō', 'Magpie'])
			const enPrompt = buildVaultAiSystemPrompt(mode, 'en', ['Rosō'])
			assert.ok(zhPrompt.includes('VAULT_AI_AGENT'))
			assert.ok(zhPrompt.includes('Magpie'))
			assert.ok(enPrompt.includes('You are Rosō Vault AI'))
		}
		vault.close()
	})

	it('executes all 5 Vault AI tools strictly within scoped meetings and populates citations', () => {
		const dir = makeTempDir('roso-vai-tools-')
		const vault = new WorkspaceVault(dir)
		const { m1, m2 } = seedVaultFixtures(vault)
		const all = vault.listMeetings({ limit: 50 })
		const scopedOnlyM1 = all.filter((m) => m.id === m1.id)
		const citations = new Map<string, VaultAiCitation>()
		const trace: VaultAiToolTrace[] = []

		// 1. search_meetings respects scope
		const searchRes = executeVaultAiTool({
			vault,
			scopedMeetings: scopedOnlyM1,
			call: { id: 'c1', name: 'search_meetings', arguments: { query: 'Cloudflare', limit: 5 } },
			citations,
			toolTrace: trace,
			locale: 'en',
		}) as { hits: Array<{ meetingId: string }> }
		assert.equal(searchRes.hits.length, 1)
		assert.equal(searchRes.hits[0]?.meetingId, m1.id)

		// Empty query returns empty
		const emptySearch = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: { id: 'c1b', name: 'search_meetings', arguments: { query: '   ' } },
			citations,
			toolTrace: trace,
			locale: 'zh',
		}) as { hits: unknown[] }
		assert.equal(emptySearch.hits.length, 0)

		// 2. read_meeting_detail rejects out-of-scope meeting
		const blocked = executeVaultAiTool({
			vault,
			scopedMeetings: scopedOnlyM1,
			call: { id: 'c2', name: 'read_meeting_detail', arguments: { meetingId: m2.id } },
			citations,
			toolTrace: trace,
			locale: 'zh',
		}) as { error: string }
		assert.equal(blocked.error, 'MEETING_NOT_IN_SCOPE')

		// read_meeting_detail with turnKeyword returns matching turn and upgrades citation with turnAt
		const detailRes = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'c3',
				name: 'read_meeting_detail',
				arguments: { meetingId: m1.id, turnKeyword: '18ms' },
			},
			citations,
			toolTrace: trace,
			locale: 'zh',
		}) as { turns: Array<{ at: string; startSec: number }> }
		assert.equal(detailRes.turns.length, 1)
		assert.equal(detailRes.turns[0]?.at, '01:15')
		assert.equal(citations.get(m1.id)?.turnAt, '01:15')
		assert.equal(citations.get(m1.id)?.turnStartSec, 75)

		// 3. list_action_items filters by status & owner
		const openActions = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'c4',
				name: 'list_action_items',
				arguments: { status: 'open', owner: 'Alice' },
			},
			citations,
			toolTrace: trace,
			locale: 'zh',
		}) as { total: number; items: Array<{ owner: string }> }
		assert.equal(openActions.total, 1)
		assert.equal(openActions.items[0]?.owner, 'Alice')

		const doneActions = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: { id: 'c4b', name: 'list_action_items', arguments: { status: 'done' } },
			citations,
			toolTrace: trace,
			locale: 'en',
		}) as { total: number }
		assert.equal(doneActions.total, 1)

		// 4. list_decisions_and_risks with keyword
		const drRes = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'c5',
				name: 'list_decisions_and_risks',
				arguments: { keyword: 'Friday' },
			},
			citations,
			toolTrace: trace,
			locale: 'zh',
		}) as { entries: Array<{ meetingId: string }> }
		assert.equal(drRes.entries.length, 1)
		assert.equal(drRes.entries[0]?.meetingId, m2.id)

		// 5. search_transcript_quotes
		const quoteRes = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'c6',
				name: 'search_transcript_quotes',
				arguments: { query: 'status page', meetingId: m2.id },
			},
			citations,
			toolTrace: trace,
			locale: 'en',
		}) as { quotes: Array<{ at: string; startSec: number }> }
		assert.equal(quoteRes.quotes.length, 1)
		assert.equal(quoteRes.quotes[0]?.at, '03:40')
		assert.equal(citations.get(m2.id)?.turnStartSec, 220)

		// Unknown tool returns structured error
		const unknownRes = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: { id: 'c7', name: 'nonexistent_tool', arguments: {} },
			citations,
			toolTrace: trace,
			locale: 'en',
		}) as { error: string }
		assert.match(unknownRes.error, /UNKNOWN_TOOL/)

		assert.ok(trace.length >= 5)
		vault.close()
	})

	it('handles empty scope, tool-calling turn, and generateText fallback gracefully', async () => {
		const dir = makeTempDir('roso-vai-run-')
		const vault = new WorkspaceVault(dir)
		const { m1 } = seedVaultFixtures(vault)
		const all = vault.listMeetings({ limit: 50 })

		const throwingToolsLlm: LlmProvider = {
			id: 'custom-llm',
			modelName: 'custom-model',
			async generateText({ onUsage }) {
				onUsage?.({
					inputTokens: 120,
					outputTokens: 45,
					cachedTokens: 0,
					estimated: false,
					httpRequests: 1,
				})
				return 'Fallback summary citing Edge Gateway Design.'
			},
			async generateWithTools() {
				throw new Error('TOOLS_NOT_SUPPORTED')
			},
		}

		// Empty scope skips LLM completely
		const emptyRes = await runVaultAiTurn({
			vault,
			llm: throwingToolsLlm,
			scopedMeetings: [],
			mode: 'qa',
			reasoningEffort: 'low',
			scope: DEFAULT_VAULT_AI_SCOPE,
			history: [],
			question: 'Anything?',
			locale: 'en',
			glossary: [],
		})
		assert.equal(emptyRes.scopeMeetingCount, 0)
		assert.equal(emptyRes.citations.length, 0)
		assert.match(emptyRes.answer, /No meetings match/)

		// Fallback to generateText when generateWithTools throws
		const fallbackRes = await runVaultAiTurn({
			vault,
			llm: throwingToolsLlm,
			scopedMeetings: all,
			mode: 'qa',
			reasoningEffort: 'medium',
			scope: DEFAULT_VAULT_AI_SCOPE,
			history: [
				{
					id: 'prev-1',
					threadId: 'th-1',
					seq: 1,
					role: 'user',
					content: 'Prior question',
					mode: 'qa',
					citations: [],
					toolTrace: [],
					scopeMeetingCount: 2,
					model: '',
					latencyMs: 0,
					inputTokens: 0,
					outputTokens: 0,
					createdAt: new Date().toISOString(),
				},
			],
			question: 'What did we decide about edge routing?',
			locale: 'en',
			glossary: ['Cloudflare'],
		})
		assert.equal(fallbackRes.answer, 'Fallback summary citing Edge Gateway Design.')
		assert.equal(fallbackRes.citations.length, 1)
		assert.equal(fallbackRes.citations[0]?.meetingId, m1.id)
		assert.equal(fallbackRes.usage.inputTokens, 120)
		assert.equal(fallbackRes.usage.outputTokens, 45)

		// read_meeting_detail & digest expose pre-meeting attendees, agenda, and cleaned context.md
		vault.upsertPerson({
			name: 'Qihong Wang',
			aliases: ['Qihong'],
			title: 'Principal EM',
		})
		const mPre = vault.createMeeting({
			title: 'Pre-Brief Vault AI Test',
			agenda: 'Finalize Silvermoon rollout',
			attendees: [{ name: 'Qihong Wang' }],
		})
		vault.updateMeetingOpenMeta(mPre.id, {
			context: {
				mode: 'upsert_section',
				sectionId: 'brief',
				title: '背景资料',
				content: '核心代号：Silvermoon 与 SOX。',
			},
		})
		const scopedWithPre = vault.listMeetings()
		const detailRes = executeVaultAiTool({
			vault,
			scopedMeetings: scopedWithPre,
			call: {
				id: 'tc-pre-detail',
				name: 'read_meeting_detail',
				arguments: { meetingId: mPre.id },
			},
			locale: 'zh',
			citations: new Map(),
			toolTrace: [],
		}) as Record<string, unknown>
		assert.equal(detailRes.agenda, 'Finalize Silvermoon rollout')
		assert.match(String(detailRes.attendees), /Qihong Wang \[aka: Qihong\]/)
		assert.match(String(detailRes.preMeetingContext), /Silvermoon/)
		const digestPrompt = buildVaultAiUserPrompt({
			vault,
			scopedMeetings: scopedWithPre,
			tagNameById: new Map(),
			mode: 'qa',
			scope: DEFAULT_VAULT_AI_SCOPE,
			history: [],
			question: 'Who attended Pre-Brief Vault AI Test?',
		})
		assert.match(digestPrompt, /参会人: Qihong Wang/)
		vault.close()
	})

	it('queries calendar schedules by date window, status, attendance, directory attendee aliases, series, and injects CURRENT_TIME', () => {
		const dir = makeTempDir('roso-vault-ai-sched-')
		const vault = new WorkspaceVault(dir)

		assert.equal(parseScheduleBound('', 'from'), null)
		assert.equal(parseScheduleBound('not-a-date', 'to'), null)
		const dayStart = parseScheduleBound('2026-12-18', 'from')
		const dayEnd = parseScheduleBound('2026-12-18', 'to')
		assert.ok(dayStart !== null && dayEnd !== null && dayEnd > dayStart)

		vault.upsertPerson({
			name: 'Qihong Wang',
			aliases: ['Qihong', '王启鸿'],
			title: 'Principal EM',
			email: 'qihong@example.com',
		})
		const seriesSox = vault.createSeries('SOX Weekly')
		const seriesOneOnOne = vault.createSeries('1:1')

		const todayMorning = vault.createMeeting({
			title: 'SOX + OPG Weekly Sync',
			scene: '周会',
			seriesId: seriesSox.id,
			agenda: 'Review Silvermoon rollout',
			scheduledStartAt: new Date(2026, 11, 18, 10, 0, 0).toISOString(),
			scheduledEndAt: new Date(2026, 11, 18, 10, 30, 0).toISOString(),
			attendance: 'attending',
			attendees: [{ name: 'Qihong Wang' }, { name: 'Ramesh R' }],
		})
		const todayDeclined = vault.createMeeting({
			title: 'Optional Town Hall',
			scene: '客户交流',
			scheduledStartAt: new Date(2026, 11, 18, 15, 0, 0).toISOString(),
			scheduledEndAt: new Date(2026, 11, 18, 16, 0, 0).toISOString(),
			attendance: 'declined',
		})
		const nextWeekOneOnOne = vault.createMeeting({
			title: 'Qihong 1:1 Catch-up',
			scene: '1v1',
			seriesId: seriesOneOnOne.id,
			scheduledStartAt: new Date(2026, 11, 22, 14, 0, 0).toISOString(),
			scheduledEndAt: new Date(2026, 11, 22, 14, 30, 0).toISOString(),
			attendance: 'tentative',
		})
		const pastCompleted = vault.createMeeting({
			title: 'Past Architecture Sync',
			scene: '技术评审',
			seriesId: seriesSox.id,
			scheduledStartAt: new Date(2026, 11, 10, 11, 0, 0).toISOString(),
			scheduledEndAt: new Date(2026, 11, 10, 12, 0, 0).toISOString(),
		})
		vault.updateMeetingStatus(pastCompleted.id, { status: 'completed', durationSec: 3600 })
		vault.saveWorkspace(pastCompleted.id, {
			meetingId: pastCompleted.id,
			revision: 1,
			executiveSummary: { overview: 'Completed review', decisions: [], actions: [] },
			entities: [{ id: 'e-qh', name: 'Qihong', kind: 'person', aliases: [], relation: 'Reviewer' }],
			timelineNodes: [],
		})
		vault.saveNotes(pastCompleted.id, {
			overview: 'Completed review',
			decisions: ['Use SQLite'],
			actions: [{ id: 'a1', text: 'Ship patch', owner: 'Ramesh R', done: false }],
			risks: [],
			chapters: [],
		})

		const all = vault.listMeetings()
		const nowMs = new Date(2026, 11, 18, 9, 30, 0).getTime()

		// 7d scope keeps future scheduled meetings using effective scheduledStartAt and excludes Dec 10 (>7d ago)
		const scoped7d = filterMeetingsByVaultAiScope(
			all,
			{ ...DEFAULT_VAULT_AI_SCOPE, range: '7d' },
			nowMs,
		)
		assert.ok(scoped7d.some((m) => m.id === todayMorning.id))
		assert.ok(scoped7d.some((m) => m.id === nextWeekOneOnOne.id))
		assert.ok(!scoped7d.some((m) => m.id === pastCompleted.id))

		// 1. Date window query: today only (2026-12-18) + ascending order
		const citations = new Map<string, VaultAiCitation>()
		const trace: VaultAiToolTrace[] = []
		const todayRes = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'tc-sched-1',
				name: 'query_schedule',
				arguments: { from: '2026-12-18', to: '2026-12-18', status: 'pre' },
			},
			locale: 'zh',
			citations,
			toolTrace: trace,
		}) as {
			total: number
			meetings: Array<{ meetingId: string; localWindow?: string; attendance: string }>
		}
		assert.equal(todayRes.total, 2)
		assert.deepEqual(
			todayRes.meetings.map((m) => m.meetingId),
			[todayMorning.id, todayDeclined.id],
		)
		assert.match(todayRes.meetings[0]?.localWindow ?? '', /^2026-12-18 10:00-10:30$/)
		assert.equal(todayRes.meetings[1]?.attendance, 'declined')
		assert.match(trace[0]?.summary ?? '', /查询日程.*命中 2 场会议/)

		// 2. Attendee alias query ("王启鸿" -> Qihong Wang) finds attendee match + title match + past entity match
		const byAlias = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'tc-sched-2',
				name: 'query_schedule',
				arguments: { attendee: '王启鸿', order: 'asc' },
			},
			locale: 'en',
			citations: new Map(),
			toolTrace: trace,
		}) as { total: number; meetings: Array<{ meetingId: string }> }
		assert.deepEqual(
			byAlias.meetings.map((m) => m.meetingId),
			[pastCompleted.id, todayMorning.id, nextWeekOneOnOne.id],
		)

		// 3. Attendance + series + scene filter
		const attendingSox = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'tc-sched-3',
				name: 'query_schedule',
				arguments: { attendance: 'attending', series: 'SOX', scene: '周会', status: 'pre' },
			},
			locale: 'en',
			citations: new Map(),
			toolTrace: [],
		}) as { total: number; meetings: Array<{ meetingId: string }> }
		assert.deepEqual(
			attendingSox.meetings.map((m) => m.meetingId),
			[todayMorning.id],
		)

		// 4. Owner fallback in attendee filter finds pastCompleted via action owner "Ramesh"
		const byOwner = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'tc-sched-4',
				name: 'query_schedule',
				arguments: { attendee: 'Ramesh', status: 'completed' },
			},
			locale: 'zh',
			citations: new Map(),
			toolTrace: [],
		}) as { total: number; meetings: Array<{ meetingId: string }> }
		assert.deepEqual(
			byOwner.meetings.map((m) => m.meetingId),
			[pastCompleted.id],
		)

		// 5. buildVaultAiUserPrompt includes CURRENT_TIME, upcoming count, local time windows, and status
		const prompt = buildVaultAiUserPrompt({
			vault,
			scopedMeetings: all,
			tagNameById: new Map(),
			mode: 'qa',
			scope: DEFAULT_VAULT_AI_SCOPE,
			history: [],
			question: 'What is on my schedule today?',
			nowMs,
		})
		assert.match(prompt, /CURRENT_TIME: 2026-12-18 09:30 \(Fri, UTC/)
		assert.match(prompt, /upcoming_pre=3/)
		assert.match(prompt, /10:00-10:30 \| status:pre/)
		assert.match(prompt, /status:pre\(declined\)/)
		assert.match(buildVaultAiSystemPrompt('qa', 'zh', []), /query_schedule/)
		assert.match(buildVaultAiSystemPrompt('qa', 'en', []), /query_schedule/)

		// 6. read_meeting_detail includes schedule status, attendance, and localWindow
		const detail = executeVaultAiTool({
			vault,
			scopedMeetings: all,
			call: {
				id: 'tc-sched-detail',
				name: 'read_meeting_detail',
				arguments: { meetingId: todayMorning.id },
			},
			locale: 'zh',
			citations: new Map(),
			toolTrace: [],
		}) as Record<string, unknown>
		assert.equal(detail.status, 'pre')
		assert.equal(detail.attendance, 'attending')
		assert.equal(detail.localWindow, '2026-12-18 10:00-10:30')

		vault.close()
	})
})
