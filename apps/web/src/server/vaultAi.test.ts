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
})
