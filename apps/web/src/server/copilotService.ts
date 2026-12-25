import { buildSpeakerDisplayForPerson, matchPersonInDirectory } from '../shared/peopleMatch.ts'
import type {
	AiTelemetryEntry,
	AudioTrack,
	LiveWsEvent,
	ReasoningEffort,
	TranscriptTurn,
	UiLocale,
	UsageEventInput,
} from '../shared/types.ts'
import { extractAiHotwordsFromMetadata, mergeMeetingHotwords } from '../shared/meetingBrief.ts'
import type { FormattedPreMeetingBrief } from '../shared/meetingBrief.ts'
import { normalizeMeetingDescription } from '../shared/workspaceMarkdown.ts'
import type { TimelineStore } from './live/pipeline/timelineStore.ts'
import type { LlmProvider } from './providers.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'
import { executeTaxonomyTool, type TaxonomyChangeSignal } from './vaultAi.ts'
import {
	applyPostMeetingNotesToolCall,
	applyWorkspaceToolCall,
	buildWorkspaceOutline,
	COPILOT_TOOLS,
	type CopilotHistoryMessage,
	compactTurnsForPrompt,
	dedupeActionIds,
	parseClockToMs,
	propagateEntityInNotes,
	propagateEntityInWorkspace,
	replaceTermsInText,
	resolveTargetSpeakerDisplay,
	formatSpeakerWithEntities,
} from './workspaceTools.ts'

export interface CopilotServiceContext {
	readonly vault: WorkspaceVault
	readonly timelineStore: TimelineStore
	readonly getLlm: () => LlmProvider
	readonly getEffort: () => ReasoningEffort
	readonly getLocale: () => UiLocale
	readonly isDiscarded: (meetingId: string) => boolean
	readonly isRecordingActive: (meetingId: string) => boolean
	readonly getPreMeetingBrief: (
		detail: {
			id: string
			title: string
			agenda: string
			description?: string
			attendees?: import('../shared/types.ts').MeetingAttendee[]
		},
		maxContextChars?: number,
	) => FormattedPreMeetingBrief
	readonly getLastRawSpeaker: (meetingId: string, track: AudioTrack) => string | undefined
	readonly applySessionSpeakerOverride: (
		meetingId: string,
		track: AudioTrack,
		rawKey: string,
		display: string,
	) => void
	readonly runWithWriteLock: <T>(meetingId: string, fn: () => Promise<T> | T) => Promise<T>
	readonly emitWs: (event: LiveWsEvent) => void
	readonly emitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly recordUsage: (input: UsageEventInput) => void
	readonly emitTaxonomyChanges: (signal: TaxonomyChangeSignal) => void
}

export async function runAskCopilot(
	ctx: CopilotServiceContext,
	meetingId: string,
	question: string,
	history?: readonly CopilotHistoryMessage[],
): Promise<string> {
	const detail = ctx.vault.getMeeting(meetingId)
	if (!detail) throw new Error(`Meeting not found: ${meetingId}`)

	const telemetryId = ctx.emitTelemetry({
		kind: 'copilot',
		status: 'running',
		label: 'Rosō AI 思考中…',
		meetingId,
	})
	const t0 = performance.now()
	const locale = ctx.getLocale()
	const llm = ctx.getLlm()
	const systemPrompt =
		locale === 'en'
			? [
					'You are Rosō meeting copilot and review editor.',
					'Answer concisely in English grounded ONLY in the provided pre-meeting materials, meeting workspace, post-meeting notes, attached docs, and transcript.',
					'CRITICAL ASSET-SYNC RULE: Whenever the user points out ANY error (ASR/spelling mistake, wrong term/name, wrong transcript wording, wrong speaker attribution, inaccurate summary/decision/action/risk in notes, wrong workspace node/entity, wrong meeting title/description/tags/series, or an error in an attached doc) or asks you to revise/correct anything, you MUST immediately call the provided mutation tools to synchronize ALL affected assets—NEVER just acknowledge the error in text without updating the stored assets:',
					'- For spelling/term/name mistakes (e.g. "Exa should be Aether", "Lyft -> LIFT"): call replace_term_globally(wrong, right) (which propagates across transcript, workspace, post-meeting notes, attached docs, title/description, glossary & hotwords) and upsert_entity(propagate=true) if needed.',
					'- For a specific transcript turn error: call update_transcript_turn(turnId, ...) AND update affected notes/workspace blocks.',
					'- For wrong speaker attribution: call reassign_turn_speakers(...) AND fix affected owners/mentions in notes/workspace.',
					'- For post-meeting notes errors (overview, decisions, actions, risks): call update_post_meeting_notes(...) (which keeps notes.md and workspace executiveSummary in sync) AND fix any corresponding workspace timeline block.',
					'- For attached meeting doc errors: inspect via read_meeting_doc(slug) and patch via update_meeting_doc(slug, ...).',
					'- For tags/series changes: call the taxonomy tools.',
					'After executing mutation tools, clearly report in your reply which assets were synchronized.',
				].join('\n')
			: [
					'You are Rosō meeting copilot and review editor.',
					'Answer concisely in Chinese (keeping English technical terms/proper nouns verbatim) grounded ONLY in the provided pre-meeting materials, meeting workspace, post-meeting notes, attached docs, and transcript.',
					'CRITICAL ASSET-SYNC RULE: 只要用户指出任何错误（ASR 拼写错误、专有名词/人名错误、某条逐字稿识别有误、说话人归属错误、终版纪要摘要/结论/待办/风险错误、工作区节点/实体错误、会议标题/简介/标签/系列错误，或会议文档资产错误）或要求修订，你必须立即调用工具把修正同步写入所有受影响的会议资产——绝不能只在聊天里口头致歉或口头更正而不落盘：',
					'- 专有名词/拼写错误（如 “Exa 错了，应该是 Aether”、“Lyft -> LIFT”）：调用 replace_term_globally(wrong, right)（自动同步修改逐字稿、终版纪要 notes.md、工作区、实体别名、会议文档、标题/简介、术语表与热词），必要时再配合 upsert_entity(propagate=true)。',
					'- 单条逐字稿措辞/译文错误：调用 update_transcript_turn(turnId, ...)，并同步修正引用了该句的终版纪要或工作区块。',
					'- 说话人归属错误：调用 reassign_turn_speakers(...)，并同步修正纪要/待办中对应的责任人。',
					'- 终版纪要（概述、结论、待办、风险）错误：调用 update_post_meeting_notes(...)（自动同步 notes.md 与工作区执行摘要），并按需同步修改对应的工作区节点块。',
					'- 会议扩展文档（docs）错误：先 read_meeting_doc(slug) 核对，再 update_meeting_doc(slug, ...) 落盘。',
					'- 标签/系列调整：调用分类管理工具。',
					'若用户只是纯问答，则直接回答，不要做无关修改。完成修改后，在回复中简明列出已同步更新的资产（如逐字稿、终版纪要、工作区、文档、实体、术语表等）。',
				].join('\n')

	const brief = ctx.getPreMeetingBrief(detail, 3200)
	const allTags = ctx.vault.listTags()
	const allSeries = ctx.vault.listSeries()
	const peopleDirectory = ctx.vault.listPeople()
	const meetingDocs = ctx.vault.listMeetingDocs(meetingId)
	const startWorkspaceRev = detail.workspace.revision
	const startNotesRev = detail.notesRevision ?? 0
	const startTitle = detail.title
	const startDescription = detail.description ?? ''
	const startSeriesId = detail.seriesId ?? null
	const startTagIdsKey = [...detail.tagIds].sort().join(',')

	const tagNameById = new Map(allTags.map((t) => [t.id, t.name]))
	const currentTagNames = detail.tagIds
		.map((id) => tagNameById.get(id))
		.filter((v): v is string => Boolean(v))

	const cleanHistory = (history ?? [])
		.filter(
			(m): m is CopilotHistoryMessage =>
				(m.role === 'user' || m.role === 'ai') &&
				typeof m.text === 'string' &&
				m.text.trim().length > 0,
		)
		.slice(-10)

	const outline = buildWorkspaceOutline(detail.workspace)
	const userPrompt = [
		`Meeting: ${detail.title} (${detail.scene}) [id=${detail.id}] [status=${detail.status}]`,
		`Current Series: ${detail.seriesName || '(none)'}`,
		`Current Tags: ${currentTagNames.length > 0 ? currentTagNames.join(', ') : '(none)'}`,
		`Available Tags: ${JSON.stringify(allTags.map((t) => ({ id: t.id, name: t.name })))}`,
		`Available Series: ${JSON.stringify(allSeries.map((s) => ({ id: s.id, name: s.name })))}`,
		...(detail.description ? [`Description: ${detail.description}`] : []),
		...(detail.agenda ? [`Agenda: ${detail.agenda}`] : []),
		...(brief.attendeesBlock ? [`Pre-Meeting Attendees:\n${brief.attendeesBlock}`] : []),
		...(brief.contextBlock ? [`Pre-Meeting Context:\n${brief.contextBlock}`] : []),
		...(meetingDocs.length > 0
			? [
					`Meeting Docs: ${JSON.stringify(meetingDocs.map((d) => ({ slug: d.slug, kind: d.kind, title: d.title })))}`,
				]
			: []),
		`Workspace Outline: ${JSON.stringify(outline)}`,
		`Entities: ${JSON.stringify(detail.workspace.entities)}`,
		`Executive Summary: ${JSON.stringify(detail.workspace.executiveSummary)}`,
		`Post-Meeting Notes: ${JSON.stringify(detail.notes)}`,
		`Transcript:\n${compactTurnsForPrompt(detail.turns)}`,
		...(cleanHistory.length > 0
			? [
					`Recent Conversation:\n${cleanHistory
						.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.slice(0, 1200)}`)
						.join('\n')}`,
				]
			: []),
		`Question: ${question.trim()}`,
	].join('\n\n')

	const workspace = structuredClone(detail.workspace)
	const notes = structuredClone(detail.notes)
	const stagedTurns = structuredClone(detail.turns)
	const snapshotTurnsById = new Map(detail.turns.map((t) => [t.id, t] as const))
	const stagedDocsBySlug = new Map(meetingDocs.map((d) => [d.slug, structuredClone(d)] as const))
	const dirtyDocSlugs = new Set<string>()
	const stagedTextUpdates = new Map<
		string,
		{ id: string; text: string; translation?: string | null; refined?: boolean }
	>()
	const stagedSpeakerUpdates = new Map<string, { id: string; speaker: string }>()
	const stagedGlossaryAdds = new Set<string>()
	const stagedPersonLinks = new Set<string>()
	const stagedSpeakerOverrides: Array<{ track: AudioTrack; rawKey: string; display: string }> = []
	const stagedHotwords: string[] = []
	let stagedMetaPatch: {
		title?: string
		description?: string
		seriesId?: string | null
		tagIds?: string[]
	} | null = null
	let workspaceTouched = false
	let notesTouched = false
	let lastWorkspaceFocusId: string | undefined
	let lastWorkspaceToolLabel: string | undefined
	let taxonomyTouched = false

	const propagateTermAcrossDocsAndMeta = (oldNames: readonly string[], right: string) => {
		let docsUpdated = 0
		for (const [slug, doc] of stagedDocsBySlug) {
			const nextTitle = replaceTermsInText(doc.title, oldNames, right)
			const nextContent = replaceTermsInText(doc.content, oldNames, right)
			if (nextTitle !== doc.title || nextContent !== doc.content) {
				doc.title = nextTitle
				doc.content = nextContent
				dirtyDocSlugs.add(slug)
				docsUpdated += 1
			}
		}
		const curTitle = stagedMetaPatch?.title ?? detail.title
		const nextTitle = replaceTermsInText(curTitle, oldNames, right)
		const curDesc = stagedMetaPatch?.description ?? detail.description
		const nextDesc = replaceTermsInText(curDesc, oldNames, right)
		let metaUpdated = false
		if (nextTitle !== curTitle || nextDesc !== curDesc) {
			stagedMetaPatch = {
				...(stagedMetaPatch ?? {}),
				...(nextTitle !== curTitle ? { title: nextTitle } : {}),
				...(nextDesc !== curDesc ? { description: nextDesc } : {}),
			}
			metaUpdated = true
		}
		return { docsUpdated, metaUpdated }
	}

	let llmUsage: LlmTokenUsage | undefined
	let toolCallsCount = 0
	try {
		let reply = ''
		let toolsFailed = false
		try {
			const toolRes = await llm.generateWithTools({
				systemPrompt,
				userPrompt,
				tools: COPILOT_TOOLS,
				reasoningEffort: ctx.getEffort(),
				maxSteps: 10,
				executeTool: async (call) => {
					toolCallsCount += 1
					if (ctx.isDiscarded(meetingId)) return { ok: false, discarded: true }
					const args = call.arguments

					const taxHandled = executeTaxonomyTool({
						vault: ctx.vault,
						call,
						locale,
						defaultMeetingId: meetingId,
						onTaxonomyChanged: (sig) => {
							taxonomyTouched = true
							ctx.emitTaxonomyChanges(sig)
						},
					})
					if (taxHandled.handled) return taxHandled.result

					if (call.name === 'read_workspace_node') {
						const nodeId = typeof args.nodeId === 'string' ? args.nodeId.trim() : ''
						const node = workspace.timelineNodes.find((n) => n.id === nodeId)
						return node ? { ok: true, node } : { ok: false, error: 'node_not_found' }
					}

					if (call.name === 'read_meeting_doc') {
						const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
						const doc = stagedDocsBySlug.get(slug)
						return doc
							? {
									ok: true,
									slug: doc.slug,
									kind: doc.kind,
									title: doc.title,
									content: doc.content,
								}
							: { ok: false, error: 'doc_not_found' }
					}

					if (call.name === 'update_meeting_doc') {
						const slug = typeof args.slug === 'string' ? args.slug.trim() : ''
						const doc = stagedDocsBySlug.get(slug)
						if (!doc) return { ok: false, error: 'doc_not_found' }
						let changed = false
						if (
							typeof args.title === 'string' &&
							args.title.trim() &&
							args.title.trim() !== doc.title
						) {
							doc.title = args.title.trim()
							changed = true
						}
						if (typeof args.content === 'string' && args.content !== doc.content) {
							doc.content = args.content
							changed = true
						}
						if (changed) dirtyDocSlugs.add(slug)
						return { ok: true, slug, changed }
					}

					if (call.name === 'read_transcript') {
						const fromId = typeof args.fromId === 'string' ? args.fromId.trim() : ''
						const toId = typeof args.toId === 'string' ? args.toId.trim() : ''
						const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
						const limit = Math.min(
							30,
							Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 15),
						)
						let startIdx = 0
						if (fromId) {
							const idx = stagedTurns.findIndex((t) => t.id === fromId)
							if (idx >= 0) startIdx = idx
						}
						let endIdx = stagedTurns.length - 1
						if (toId) {
							const idx = stagedTurns.findIndex((t) => t.id === toId)
							if (idx >= startIdx) endIdx = idx
						}
						let sliced = stagedTurns.slice(startIdx, endIdx + 1)
						if (query) {
							sliced = sliced.filter(
								(t) =>
									t.text.toLowerCase().includes(query) ||
									t.speaker.toLowerCase().includes(query) ||
									(t.translation?.toLowerCase().includes(query) ?? false),
							)
						}
						sliced = sliced.slice(0, limit)
						return {
							totalTurns: stagedTurns.length,
							returned: sliced.length,
							turns: sliced.map((t) => ({
								id: t.id,
								at: t.at,
								speaker: t.speaker,
								text: t.text,
								...(t.translation ? { translation: t.translation } : {}),
							})),
						}
					}

					if (call.name === 'update_transcript_turn') {
						const turnId = typeof args.turnId === 'string' ? args.turnId.trim() : ''
						const turn = stagedTurns.find((t) => t.id === turnId)
						if (!turn) return { ok: false, error: 'turn_not_found' }
						let textChanged = false
						let speakerChanged = false
						if (
							typeof args.text === 'string' &&
							args.text.trim() &&
							args.text.trim() !== turn.text
						) {
							turn.text = args.text.trim()
							textChanged = true
						}
						let explicitTranslationPatch: string | null | undefined
						if (args.translation === null) {
							if (turn.translation !== undefined) {
								turn.translation = undefined
								explicitTranslationPatch = null
								textChanged = true
							}
						} else if (typeof args.translation === 'string') {
							const trimmedTr = args.translation.trim()
							if (trimmedTr !== (turn.translation ?? '')) {
								turn.translation = trimmedTr || undefined
								explicitTranslationPatch = trimmedTr || null
								textChanged = true
							}
						}
						if (textChanged) {
							const prev = stagedTextUpdates.get(turn.id)
							const effectiveTranslation =
								explicitTranslationPatch !== undefined
									? explicitTranslationPatch
									: prev?.translation !== undefined
										? prev.translation
										: turn.translation
							stagedTextUpdates.set(turn.id, {
								id: turn.id,
								text: turn.text,
								...(effectiveTranslation !== undefined
									? { translation: effectiveTranslation }
									: {}),
								...(prev?.refined ? { refined: true } : {}),
							})
						}
						if (typeof args.speaker === 'string' && args.speaker.trim()) {
							const rawSpk = args.speaker.trim()
							const dirMatched = matchPersonInDirectory(rawSpk, peopleDirectory, detail.attendees)
							const resolvedRaw =
								dirMatched && !/^(?:我|Me)$/i.test(rawSpk)
									? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawSpk)
										? buildSpeakerDisplayForPerson(rawSpk, dirMatched.name)
										: dirMatched.name
									: rawSpk
							const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
							if (dirMatched) stagedPersonLinks.add(dirMatched.id)
							if (targetDisplay && targetDisplay !== turn.speaker) {
								turn.speaker = targetDisplay
								stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
								speakerChanged = true
							}
						}
						return { ok: true, turnId, textChanged, speakerChanged }
					}

					if (call.name === 'update_post_meeting_notes') {
						const resNotes = applyPostMeetingNotesToolCall(notes, workspace, args)
						if (resNotes.changed) notesTouched = true
						if (resNotes.workspaceChanged) {
							workspaceTouched = true
							lastWorkspaceFocusId = 'summary'
							lastWorkspaceToolLabel = 'update_post_meeting_notes'
						}
						return {
							ok: true,
							changed: resNotes.changed,
							workspaceSynced: resNotes.workspaceChanged,
						}
					}

					if (call.name === 'update_meeting_meta') {
						const nextTitle =
							typeof args.title === 'string' && args.title.trim()
								? args.title.trim().slice(0, 120)
								: undefined
						const nextDescription =
							typeof args.description === 'string'
								? normalizeMeetingDescription(args.description)
								: undefined
						let nextTagIds: string[] | undefined
						if (Array.isArray(args.tagIds)) {
							const resolvedIds: string[] = []
							for (const raw of args.tagIds) {
								const clean = String(raw ?? '')
									.trim()
									.toLowerCase()
								if (!clean) continue
								const match = allTags.find(
									(t) => t.id.toLowerCase() === clean || t.name.toLowerCase() === clean,
								)
								if (match && !resolvedIds.includes(match.id)) resolvedIds.push(match.id)
							}
							nextTagIds = resolvedIds
						}
						let nextSeriesId: string | null | undefined
						if (args.seriesId === null || args.seriesId === '') {
							nextSeriesId = null
						} else if (typeof args.seriesId === 'string' && args.seriesId.trim()) {
							const cleanSeries = args.seriesId.trim().toLowerCase()
							const matchedSeries = allSeries.find(
								(s) => s.id.toLowerCase() === cleanSeries || s.name.toLowerCase() === cleanSeries,
							)
							if (matchedSeries) nextSeriesId = matchedSeries.id
						}
						stagedMetaPatch = {
							...(stagedMetaPatch ?? {}),
							...(nextTitle ? { title: nextTitle } : {}),
							...(nextDescription !== undefined ? { description: nextDescription } : {}),
							...(nextSeriesId !== undefined ? { seriesId: nextSeriesId } : {}),
							...(nextTagIds !== undefined ? { tagIds: nextTagIds } : {}),
						}
						return {
							ok: true,
							title: stagedMetaPatch.title ?? detail.title,
							description: stagedMetaPatch.description ?? detail.description,
						}
					}

					if (call.name === 'reassign_turn_speakers') {
						const rawToSpeaker = typeof args.toSpeaker === 'string' ? args.toSpeaker.trim() : ''
						if (!rawToSpeaker) return { ok: false, error: 'missing_target_speaker' }
						const dirMatched = matchPersonInDirectory(
							rawToSpeaker,
							peopleDirectory,
							detail.attendees,
						)
						const resolvedRaw =
							dirMatched && !/^(?:我|Me)$/i.test(rawToSpeaker)
								? /^(?:远端(?:-\d+)?|Remote(?:-\d+)?|我|Me)(?:\s|\()/i.test(rawToSpeaker)
									? buildSpeakerDisplayForPerson(rawToSpeaker, dirMatched.name)
									: dirMatched.name
								: rawToSpeaker
						const targetDisplay = resolveTargetSpeakerDisplay(resolvedRaw, workspace.entities)
						const idSet = Array.isArray(args.turnIds)
							? new Set(
									args.turnIds
										.filter((v): v is string => typeof v === 'string')
										.map((v) => v.trim())
										.filter(Boolean),
								)
							: null
						const fromTurnId = typeof args.fromTurnId === 'string' ? args.fromTurnId.trim() : ''
						const toTurnId = typeof args.toTurnId === 'string' ? args.toTurnId.trim() : ''
						const fromIdx = fromTurnId ? stagedTurns.findIndex((t) => t.id === fromTurnId) : -1
						const toIdx = toTurnId ? stagedTurns.findIndex((t) => t.id === toTurnId) : -1
						const fromMs =
							typeof args.fromClock === 'string' ? parseClockToMs(args.fromClock) : null
						const toMs = typeof args.toClock === 'string' ? parseClockToMs(args.toClock) : null
						const fromSpeakerFilter =
							typeof args.fromSpeaker === 'string' ? args.fromSpeaker.trim().toLowerCase() : ''

						if (!(
							(idSet && idSet.size > 0) ||
							fromIdx >= 0 ||
							toIdx >= 0 ||
							fromMs !== null ||
							toMs !== null ||
							fromSpeakerFilter
						)) {
							return { ok: false, error: 'missing_turn_selector' }
						}

						let updatedCount = 0
						let touchedTail = false
						let lastMatchedTurn: TranscriptTurn | null = null
						stagedTurns.forEach((turn, idx) => {
							if (idSet && idSet.size > 0 && !idSet.has(turn.id)) return
							if (fromIdx >= 0 && idx < fromIdx) return
							if (toIdx >= 0 && idx > toIdx) return
							if (fromMs !== null && turn.endMs < fromMs) return
							if (toMs !== null && turn.startMs > toMs) return
							if (fromSpeakerFilter) {
								const fullLower = turn.speaker.toLowerCase()
								const baseLower = turn.speaker
									.replace(/\s*\([^)]*\)\s*$/, '')
									.trim()
									.toLowerCase()
								if (
									fullLower !== fromSpeakerFilter &&
									baseLower !== fromSpeakerFilter &&
									!fullLower.includes(`(${fromSpeakerFilter})`)
								) {
									return
								}
							}
							lastMatchedTurn = turn
							if (idx === stagedTurns.length - 1) touchedTail = true
							if (turn.speaker === targetDisplay) return
							turn.speaker = targetDisplay
							stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: targetDisplay })
							updatedCount += 1
						})
						if (dirMatched) stagedPersonLinks.add(dirMatched.id)
						if (touchedTail && lastMatchedTurn) {
							const matchedTrack = (lastMatchedTurn as TranscriptTurn).track
							const rawKey =
								ctx.getLastRawSpeaker(meetingId, matchedTrack) ||
								(lastMatchedTurn as TranscriptTurn).speaker.replace(/\s*\([^)]*\)\s*$/, '').trim()
							if (rawKey) {
								stagedSpeakerOverrides.push({
									track: matchedTrack,
									rawKey,
									display: targetDisplay,
								})
							}
						}
						return { ok: true, updatedCount, targetSpeaker: targetDisplay }
					}

					if (call.name === 'replace_term_globally') {
						const wrong = typeof args.wrong === 'string' ? args.wrong.trim() : ''
						const right = typeof args.right === 'string' ? args.right.trim() : ''
						if (!wrong || !right || wrong === right) {
							return { ok: false, error: 'invalid_term_replacement' }
						}

						let turnsUpdated = 0
						for (const t of stagedTurns) {
							const nextText = replaceTermsInText(t.text, [wrong], right)
							const nextTranslation = t.translation
								? replaceTermsInText(t.translation, [wrong], right)
								: undefined
							if (nextText !== t.text || nextTranslation !== t.translation) {
								t.text = nextText
								if (nextTranslation !== undefined) t.translation = nextTranslation
								const prev = stagedTextUpdates.get(t.id)
								stagedTextUpdates.set(t.id, {
									id: t.id,
									text: nextText,
									...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
									...(prev?.refined ? { refined: true } : {}),
								})
								turnsUpdated += 1
							}
						}
						if (args.addToGlossary !== false) {
							stagedGlossaryAdds.add(right)
						}

						const wsChangedByProp = propagateEntityInWorkspace(workspace, {
							canonicalName: right,
							oldNames: [wrong],
						})
						let entChanged = false
						for (const ent of workspace.entities) {
							const nextEntName = replaceTermsInText(ent.name, [wrong], right)
							const nextAliases = ent.aliases.map((a) =>
								a.trim().toLowerCase() === wrong.toLowerCase()
									? a
									: replaceTermsInText(a, [wrong], right),
							)
							if (nextEntName !== ent.name) {
								if (!nextAliases.some((a) => a.trim().toLowerCase() === wrong.toLowerCase())) {
									nextAliases.push(wrong)
								}
							}
							if (
								nextEntName !== ent.name ||
								nextAliases.length !== ent.aliases.length ||
								nextAliases.some((a, idx) => a !== ent.aliases[idx])
							) {
								ent.name = nextEntName
								ent.aliases = [...new Set(nextAliases)]
								entChanged = true
							}
						}
						const workspaceUpdated = wsChangedByProp || entChanged
						if (workspaceUpdated) {
							if (entChanged && !wsChangedByProp) workspace.revision += 1
							workspaceTouched = true
							lastWorkspaceToolLabel = `replace_term_globally(${wrong} -> ${right})`
						}

						let notesUpdated = false
						if (
							Boolean(notes.overview) ||
							notes.decisions.length > 0 ||
							notes.actions.length > 0 ||
							notes.risks.length > 0
						) {
							notesUpdated = propagateEntityInNotes(notes, {
								canonicalName: right,
								oldNames: [wrong],
							})
							if (notesUpdated) notesTouched = true
						}

						const { docsUpdated, metaUpdated } = propagateTermAcrossDocsAndMeta([wrong], right)
						stagedHotwords.push(right)
						return {
							ok: true,
							wrong,
							right,
							turnsUpdated,
							workspaceUpdated,
							notesUpdated,
							docsUpdated,
							metaUpdated,
						}
					}

					if (call.name === 'update_meeting_hotwords') {
						const rawTerms = Array.isArray(args.hotwords)
							? args.hotwords.filter((item): item is string => typeof item === 'string')
							: []
						stagedHotwords.push(...rawTerms)
						return { ok: true, count: rawTerms.length }
					}

					if (call.name === 'upsert_entity') {
						const applied = applyWorkspaceToolCall(workspace, call)
						const entity = applied.entity
						const replacedNames = applied.replacedNames ?? []
						const shouldPropagate =
							Boolean(entity) &&
							args.propagate !== false &&
							(replacedNames.length > 0 ||
								Boolean(entity?.speakerLabel && entity.kind === 'person') ||
								args.propagate === true)

						let turnsUpdated = 0
						let workspaceUpdated = false
						let notesUpdated = false
						let docsUpdated = 0
						if (entity && shouldPropagate) {
							workspaceUpdated = propagateEntityInWorkspace(workspace, {
								canonicalName: entity.name,
								oldNames: replacedNames,
								speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
							})
							const changedIds = new Set<string>()
							for (const turn of stagedTurns) {
								const nextText = replaceTermsInText(turn.text, replacedNames, entity.name)
								const nextTranslation = turn.translation
									? replaceTermsInText(turn.translation, replacedNames, entity.name)
									: undefined
								const nextSpeaker =
									entity.kind === 'person' && entity.speakerLabel
										? formatSpeakerWithEntities(turn.speaker, workspace.entities)
										: turn.speaker
								if (nextText !== turn.text || nextTranslation !== turn.translation) {
									turn.text = nextText
									if (nextTranslation !== undefined) turn.translation = nextTranslation
									const prev = stagedTextUpdates.get(turn.id)
									stagedTextUpdates.set(turn.id, {
										id: turn.id,
										text: nextText,
										...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
										...(prev?.refined ? { refined: true } : {}),
									})
									changedIds.add(turn.id)
								}
								if (nextSpeaker !== turn.speaker) {
									turn.speaker = nextSpeaker
									stagedSpeakerUpdates.set(turn.id, { id: turn.id, speaker: nextSpeaker })
									changedIds.add(turn.id)
								}
							}
							turnsUpdated = changedIds.size
							if (args.addToGlossary !== false) stagedGlossaryAdds.add(entity.name)
							if (entity.kind === 'person' && entity.speakerLabel) {
								const dirMatched = matchPersonInDirectory(
									entity.name,
									peopleDirectory,
									detail.attendees,
								)
								if (dirMatched) stagedPersonLinks.add(dirMatched.id)
							}
							if (
								Boolean(notes.overview) ||
								notes.decisions.length > 0 ||
								notes.actions.length > 0 ||
								notes.risks.length > 0
							) {
								notesUpdated = propagateEntityInNotes(notes, {
									canonicalName: entity.name,
									oldNames: replacedNames,
									speakerLabel: entity.kind === 'person' ? entity.speakerLabel : undefined,
								})
								if (notesUpdated) notesTouched = true
							}
							if (replacedNames.length > 0) {
								docsUpdated = propagateTermAcrossDocsAndMeta(replacedNames, entity.name).docsUpdated
							}
						}
						workspaceTouched = true
						lastWorkspaceFocusId = applied.focusId
						lastWorkspaceToolLabel = `upsert_entity(${entity?.name ?? applied.focusId ?? ''})`
						return {
							ok: true,
							revision: workspace.revision,
							entity,
							propagated: { turnsUpdated, workspaceUpdated, notesUpdated, docsUpdated },
						}
					}

					if (
						call.name === 'append_timeline_node' ||
						call.name === 'add_block' ||
						call.name === 'update_block' ||
						call.name === 'remove_block' ||
						call.name === 'remove_entity' ||
						call.name === 'update_executive_summary'
					) {
						const applied = applyWorkspaceToolCall(workspace, call)
						workspaceTouched = true
						lastWorkspaceFocusId = applied.focusId
						lastWorkspaceToolLabel = `${call.name}(${applied.focusId ?? ''})`
						if (call.name === 'update_executive_summary') {
							notes.overview = workspace.executiveSummary.overview || notes.overview
							if (workspace.executiveSummary.decisions.length > 0) {
								notes.decisions = [...workspace.executiveSummary.decisions]
							}
							if (workspace.executiveSummary.actions.length > 0) {
								notes.actions = dedupeActionIds(workspace.executiveSummary.actions)
							}
							notesTouched = true
						}
						return { ok: true, revision: workspace.revision, focusId: applied.focusId }
					}

					return { ok: false, error: `UNKNOWN_TOOL:${call.name}` }
				},
				onUsage: (u) => {
					llmUsage = u
				},
			})
			reply = toolRes.text.trim()
		} catch {
			toolsFailed = true
			reply = ''
		}

		const hasStagedMutations =
			!toolsFailed &&
			(stagedSpeakerUpdates.size > 0 ||
				stagedTextUpdates.size > 0 ||
				stagedGlossaryAdds.size > 0 ||
				stagedPersonLinks.size > 0 ||
				stagedSpeakerOverrides.length > 0 ||
				stagedHotwords.length > 0 ||
				stagedMetaPatch !== null ||
				dirtyDocSlugs.size > 0 ||
				workspaceTouched ||
				notesTouched)

		const syncedSummaryParts: string[] = []
		if (hasStagedMutations && !ctx.isDiscarded(meetingId)) {
			await ctx.runWithWriteLock(meetingId, () => {
				if (ctx.isDiscarded(meetingId)) return
				const pendingEmits: LiveWsEvent[] = []
				let committedTx = false

				ctx.vault.runInTransaction(() => {
					const latest = ctx.vault.getMeeting(meetingId)
					if (!latest) return

					const currentTurnsById = new Map(latest.turns.map((t) => [t.id, t] as const))
					const currentDocsBySlug = new Map(
						ctx.vault.listMeetingDocs(meetingId).map((d) => [d.slug, d] as const),
					)

					const workspaceCasOk =
						!workspaceTouched || latest.workspace.revision === startWorkspaceRev
					const notesCasOk = !notesTouched || (latest.notesRevision ?? 0) === startNotesRev
					const docsCasOk = [...dirtyDocSlugs].every((slug) => {
						const stagedDoc = stagedDocsBySlug.get(slug)
						const curDoc = currentDocsBySlug.get(slug)
						return Boolean(stagedDoc && curDoc && curDoc.revision === stagedDoc.revision)
					})
					const metaCasOk =
						!stagedMetaPatch ||
						((stagedMetaPatch.title === undefined || latest.title === startTitle) &&
							(stagedMetaPatch.description === undefined ||
								(latest.description ?? '') === startDescription) &&
							(stagedMetaPatch.seriesId === undefined ||
								(latest.seriesId ?? null) === startSeriesId) &&
							(stagedMetaPatch.tagIds === undefined ||
								[...latest.tagIds].sort().join(',') === startTagIdsKey))
					const speakersCasOk = [...stagedSpeakerUpdates.values()].every((upd) => {
						const cur = currentTurnsById.get(upd.id)
						const orig = snapshotTurnsById.get(upd.id)
						return Boolean(cur && orig && cur.speaker === orig.speaker)
					})
					const textsCasOk = [...stagedTextUpdates.values()].every((upd) => {
						const cur = currentTurnsById.get(upd.id)
						const orig = snapshotTurnsById.get(upd.id)
						return Boolean(
							cur &&
							orig &&
							cur.text === orig.text &&
							(cur.translation ?? null) === (orig.translation ?? null),
						)
					})
					if (
						!workspaceCasOk ||
						!notesCasOk ||
						!docsCasOk ||
						!metaCasOk ||
						!speakersCasOk ||
						!textsCasOk
					) {
						return
					}

					const validSpeakerUpdates = [...stagedSpeakerUpdates.values()].filter((upd) => {
						const cur = currentTurnsById.get(upd.id)
						return Boolean(cur && cur.speaker !== upd.speaker)
					})
					const validTextUpdates = [...stagedTextUpdates.values()]

					const glossaryAdds: string[] = []
					for (const term of stagedGlossaryAdds) {
						ctx.vault.addGlossaryTerm(term)
						glossaryAdds.push(term)
					}

					let persistedTurns = latest.turns
					const transcriptChanged = validSpeakerUpdates.length > 0 || validTextUpdates.length > 0
					if (validSpeakerUpdates.length > 0) {
						persistedTurns = ctx.vault.updateTurnSpeakersBatch(meetingId, validSpeakerUpdates, {
							deferDerived: ctx.isRecordingActive(meetingId),
							source: 'user',
						})
					}
					if (validTextUpdates.length > 0) {
						persistedTurns = ctx.vault.updateTurnsTextBatch(meetingId, validTextUpdates, {
							deferDerived: ctx.isRecordingActive(meetingId),
							source: 'user',
						})
					}
					if (transcriptChanged || glossaryAdds.length > 0) {
						pendingEmits.push({
							type: 'transcript_updated',
							meetingId,
							turns: persistedTurns,
							...(glossaryAdds.length > 0 ? { glossaryAdds } : {}),
						})
					}
					if (transcriptChanged) {
						const affectedTurnIds = new Set([
							...validSpeakerUpdates.map((u) => u.id),
							...validTextUpdates.map((u) => u.id),
						])
						syncedSummaryParts.push(
							locale === 'en'
								? `transcript (${affectedTurnIds.size} turns)`
								: `逐字稿（${affectedTurnIds.size} 处）`,
						)
					}
					if (glossaryAdds.length > 0) {
						syncedSummaryParts.push(locale === 'en' ? 'glossary' : '术语表')
					}

					if (stagedPersonLinks.size > 0) {
						for (const personId of stagedPersonLinks) {
							ctx.vault.linkPersonToMeeting(meetingId, personId)
						}
						pendingEmits.push({ type: 'people_updated', people: ctx.vault.listPeople() })
					}

					if (stagedMetaPatch) {
						const updatedSummary = ctx.vault.updateMeetingMeta(meetingId, stagedMetaPatch)
						if (updatedSummary) {
							pendingEmits.push({ type: 'meeting_status', meeting: updatedSummary })
							syncedSummaryParts.push(locale === 'en' ? 'meeting metadata' : '会议信息')
						}
					}

					if (stagedHotwords.length > 0) {
						const currentSummary = ctx.vault.getMeetingSummary(meetingId)
						const prevHotwords = extractAiHotwordsFromMetadata(currentSummary?.metadata)
						const nextHotwords = mergeMeetingHotwords([stagedHotwords, prevHotwords], 60)
						const updatedSummary = ctx.vault.updateMeetingAiHotwords(meetingId, nextHotwords)
						if (updatedSummary)
							pendingEmits.push({ type: 'meeting_status', meeting: updatedSummary })
					}

					let committedDocs = 0
					for (const slug of dirtyDocSlugs) {
						const stagedDoc = stagedDocsBySlug.get(slug)
						if (!stagedDoc) continue
						ctx.vault.putMeetingDoc(meetingId, {
							slug: stagedDoc.slug,
							kind: stagedDoc.kind,
							title: stagedDoc.title,
							content: stagedDoc.content,
							source: stagedDoc.source,
							ifMatchRevision: stagedDoc.revision,
						})
						committedDocs += 1
					}
					if (committedDocs > 0) {
						pendingEmits.push({
							type: 'documents_updated',
							meetingId,
							docs: ctx.vault.listMeetingDocSummaries(meetingId),
						})
						syncedSummaryParts.push(
							locale === 'en' ? `${committedDocs} doc(s)` : `会议文档（${committedDocs} 篇）`,
						)
					}

					if (workspaceTouched) {
						ctx.vault.saveWorkspace(meetingId, workspace)
						pendingEmits.push({
							type: 'workspace_updated',
							meetingId,
							workspace: structuredClone(workspace),
							...(lastWorkspaceFocusId ? { focusId: lastWorkspaceFocusId } : {}),
							...(lastWorkspaceToolLabel ? { toolLabel: lastWorkspaceToolLabel } : {}),
						})
						syncedSummaryParts.push(locale === 'en' ? 'workspace & entities' : '工作区与实体')
					}

					if (notesTouched) {
						ctx.vault.saveNotes(meetingId, notes)
						pendingEmits.push({ type: 'notes_updated', meetingId, notes })
						syncedSummaryParts.push(locale === 'en' ? 'post-meeting notes' : '终版纪要')
					}

					committedTx = true
				})

				if (committedTx) {
					const fencedFromCopilot = [
						...new Set([...stagedSpeakerUpdates.keys(), ...stagedTextUpdates.keys()]),
					]
					if (fencedFromCopilot.length > 0) {
						ctx.timelineStore.publishTurnFenced({
							meetingId,
							turnIds: fencedFromCopilot,
							reason: 'copilot',
						})
					}
					for (const ov of stagedSpeakerOverrides) {
						ctx.applySessionSpeakerOverride(meetingId, ov.track, ov.rawKey, ov.display)
					}
					for (const ev of pendingEmits) {
						ctx.emitWs(ev)
					}
				}
			})
		}

		if (!reply) {
			if (syncedSummaryParts.length > 0 || taxonomyTouched) {
				const items =
					syncedSummaryParts.length > 0
						? syncedSummaryParts.join(locale === 'en' ? ', ' : '、')
						: locale === 'en'
							? 'tags/series'
							: '标签与系列'
				reply =
					locale === 'en'
						? `Synchronized corrections across: ${items}.`
						: `已同步修正以下资产：${items}。`
			} else {
				reply = await llm.generateText({
					systemPrompt,
					userPrompt,
					reasoningEffort: ctx.getEffort(),
					onUsage: (u) => {
						llmUsage = u
					},
				})
			}
		}
		const latencyMs = Math.round(performance.now() - t0)
		ctx.emitTelemetry({
			id: telemetryId,
			kind: 'copilot',
			status: 'ok',
			label: syncedSummaryParts.length > 0 ? 'Rosō AI 已同步修正资产' : 'Rosō AI 已回复',
			...(syncedSummaryParts.length > 0 ? { detail: syncedSummaryParts.join(' · ') } : {}),
			latencyMs,
			meetingId,
		})
		ctx.recordUsage({
			meetingId,
			category: 'llm_copilot',
			operation: 'meeting_copilot',
			provider: llm.id,
			model: llm.modelName ?? llm.id,
			status: 'ok',
			requestCount: llmUsage?.httpRequests ?? 1,
			...(toolCallsCount > 0 ? { toolCalls: toolCallsCount } : {}),
			inputTokens: llmUsage?.inputTokens ?? 0,
			outputTokens: llmUsage?.outputTokens ?? 0,
			cachedTokens: llmUsage?.cachedTokens ?? 0,
			tokenEstimated: llmUsage?.estimated ?? false,
			inputChars: systemPrompt.length + userPrompt.length,
			outputChars: reply.length,
			latencyMs,
		})
		return reply
	} catch (err) {
		const latencyMs = Math.round(performance.now() - t0)
		ctx.emitTelemetry({
			id: telemetryId,
			kind: 'copilot',
			status: 'error',
			label: 'Rosō AI 请求失败',
			detail: err instanceof Error ? err.message : undefined,
			latencyMs,
			meetingId,
		})
		ctx.recordUsage({
			meetingId,
			category: 'llm_copilot',
			operation: 'meeting_copilot',
			provider: llm.id,
			model: llm.modelName ?? llm.id,
			status: 'error',
			requestCount: llmUsage?.httpRequests ?? 1,
			inputChars: systemPrompt.length + userPrompt.length,
			latencyMs,
		})
		throw err
	}
}
