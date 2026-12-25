import type {
	AiTelemetryEntry,
	LiveWsEvent,
	ReasoningEffort,
	UiLocale,
	UsageEventInput,
	VaultAiMessage,
	VaultAiMode,
	VaultAiScope,
	VaultAiThreadDetail,
	VaultAiThreadSummary,
} from '../shared/types.ts'
import type { LlmProvider } from './providers.ts'
import type { WorkspaceVault } from './vault.ts'
import {
	deriveVaultAiThreadTitle,
	filterMeetingsByVaultAiScope,
	runVaultAiTurn,
	type TaxonomyChangeSignal,
} from './vaultAi.ts'

export interface VaultAiServiceContext {
	readonly vault: WorkspaceVault
	readonly getLlm: () => LlmProvider
	readonly getLocale: () => UiLocale
	readonly emitWs: (event: LiveWsEvent) => void
	readonly emitTelemetry: (entry: Omit<AiTelemetryEntry, 'id' | 'at'> & { id?: string }) => string
	readonly recordUsage: (input: UsageEventInput) => void
	readonly emitTaxonomyChanges: (signal: TaxonomyChangeSignal) => void
}

export class VaultAiService {
	private readonly ctx: VaultAiServiceContext

	constructor(ctx: VaultAiServiceContext) {
		this.ctx = ctx
	}

	listThreads(query?: string): VaultAiThreadSummary[] {
		return this.ctx.vault.listVaultAiThreads({ query })
	}

	getThread(threadId: string): VaultAiThreadDetail | null {
		return this.ctx.vault.getVaultAiThread(threadId)
	}

	createThread(input?: {
		title?: string
		pinned?: boolean
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): VaultAiThreadDetail {
		const locale = this.ctx.getLocale()
		const defaultTitle = locale === 'en' ? 'New Vault AI Chat' : '新知识库对话'
		const thread = this.ctx.vault.createVaultAiThread({
			...input,
			title: input?.title?.trim() || defaultTitle,
		})
		this.ctx.emitWs({ type: 'vault_ai_thread_updated', thread })
		this.ctx.emitWs({
			type: 'vault_ai_threads_updated',
			threads: this.ctx.vault.listVaultAiThreads(),
		})
		return thread
	}

	updateThread(
		threadId: string,
		patch: {
			title?: string
			pinned?: boolean
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): VaultAiThreadDetail | null {
		const updated = this.ctx.vault.updateVaultAiThread(threadId, patch)
		if (!updated) return null
		this.ctx.emitWs({ type: 'vault_ai_thread_updated', thread: updated })
		this.ctx.emitWs({
			type: 'vault_ai_threads_updated',
			threads: this.ctx.vault.listVaultAiThreads(),
		})
		return updated
	}

	deleteThread(threadId: string): boolean {
		const ok = this.ctx.vault.deleteVaultAiThread(threadId)
		if (!ok) return false
		this.ctx.emitWs({ type: 'vault_ai_thread_deleted', threadId })
		this.ctx.emitWs({
			type: 'vault_ai_threads_updated',
			threads: this.ctx.vault.listVaultAiThreads(),
		})
		return true
	}

	async sendMessage(input: {
		threadId?: string
		question: string
		mode?: VaultAiMode
		reasoningEffort?: ReasoningEffort
		scope?: Partial<VaultAiScope>
	}): Promise<{
		thread: VaultAiThreadDetail
		userMessage: VaultAiMessage
		assistantMessage: VaultAiMessage
	}> {
		const clean = input.question.trim()
		if (!clean) throw new Error('Question is required')
		const locale = this.ctx.getLocale()

		let thread: VaultAiThreadDetail | null = input.threadId
			? this.ctx.vault.getVaultAiThread(input.threadId)
			: null
		const isFirstMessage = !thread || thread.messages.length === 0
		if (!thread) {
			thread = this.ctx.vault.createVaultAiThread({
				title: deriveVaultAiThreadTitle(clean, locale),
				mode: input.mode ?? 'qa',
				reasoningEffort: input.reasoningEffort ?? 'medium',
				scope: input.scope,
			})
		} else {
			const shouldAutoTitle =
				isFirstMessage && (thread.title === '新知识库对话' || thread.title === 'New Vault AI Chat')
			const patched = this.ctx.vault.updateVaultAiThread(thread.id, {
				...(shouldAutoTitle ? { title: deriveVaultAiThreadTitle(clean, locale) } : {}),
				...(input.mode !== undefined ? { mode: input.mode } : {}),
				...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
				...(input.scope !== undefined ? { scope: input.scope } : {}),
			})
			if (patched) thread = patched
		}

		const priorHistory = thread.messages
		const activeMode = thread.mode
		const activeEffort = thread.reasoningEffort
		const activeScope = thread.scope
		const allMeetings = this.ctx.vault.listMeetings({ limit: 1000 })
		const scopedMeetings = filterMeetingsByVaultAiScope(allMeetings, activeScope)

		const userMessage = this.ctx.vault.appendVaultAiMessage(thread.id, {
			role: 'user',
			content: clean,
			mode: activeMode,
			scopeMeetingCount: scopedMeetings.length,
			reasoningEffort: activeEffort,
		})
		const afterUser = this.ctx.vault.getVaultAiThread(thread.id)
		if (afterUser) {
			this.ctx.emitWs({ type: 'vault_ai_thread_updated', thread: afterUser })
			this.ctx.emitWs({
				type: 'vault_ai_threads_updated',
				threads: this.ctx.vault.listVaultAiThreads(),
			})
		}

		const assistantMessage = await this.executeReply({
			threadId: thread.id,
			question: clean,
			priorHistory,
			scopedMeetings,
			mode: activeMode,
			reasoningEffort: activeEffort,
			scope: activeScope,
		})

		const finalThread = this.ctx.vault.getVaultAiThread(thread.id) as VaultAiThreadDetail
		this.ctx.emitWs({ type: 'vault_ai_thread_updated', thread: finalThread })
		this.ctx.emitWs({
			type: 'vault_ai_threads_updated',
			threads: this.ctx.vault.listVaultAiThreads(),
		})
		return { thread: finalThread, userMessage, assistantMessage }
	}

	async regenerateMessage(
		threadId: string,
		options?: {
			messageId?: string
			mode?: VaultAiMode
			reasoningEffort?: ReasoningEffort
			scope?: Partial<VaultAiScope>
		},
	): Promise<{ thread: VaultAiThreadDetail; assistantMessage: VaultAiMessage }> {
		let thread = this.ctx.vault.getVaultAiThread(threadId)
		if (!thread) throw new Error(`Vault AI thread not found: ${threadId}`)

		if (
			options?.mode !== undefined ||
			options?.reasoningEffort !== undefined ||
			options?.scope !== undefined
		) {
			const patched = this.ctx.vault.updateVaultAiThread(threadId, {
				...(options.mode !== undefined ? { mode: options.mode } : {}),
				...(options.reasoningEffort !== undefined
					? { reasoningEffort: options.reasoningEffort }
					: {}),
				...(options.scope !== undefined ? { scope: options.scope } : {}),
			})
			if (patched) thread = patched
		}

		let targetIdx = -1
		if (options?.messageId) {
			targetIdx = thread.messages.findIndex((m) => m.id === options.messageId)
		} else {
			for (let i = thread.messages.length - 1; i >= 0; i--) {
				if (thread.messages[i]?.role === 'assistant') {
					targetIdx = i
					break
				}
			}
		}

		let userMsg: VaultAiMessage | undefined
		let truncateFromSeq: number | null = null
		if (targetIdx >= 0) {
			const target = thread.messages[targetIdx]
			if (target?.role === 'assistant') {
				truncateFromSeq = target.seq
				for (let i = targetIdx - 1; i >= 0; i--) {
					if (thread.messages[i]?.role === 'user') {
						userMsg = thread.messages[i]
						break
					}
				}
			} else if (target?.role === 'user') {
				userMsg = target
				const nextMsg = thread.messages[targetIdx + 1]
				if (nextMsg) truncateFromSeq = nextMsg.seq
			}
		} else {
			for (let i = thread.messages.length - 1; i >= 0; i--) {
				if (thread.messages[i]?.role === 'user') {
					userMsg = thread.messages[i]
					break
				}
			}
		}

		if (!userMsg) {
			throw new Error('NO_USER_MESSAGE_TO_REGENERATE')
		}

		if (truncateFromSeq !== null) {
			const truncated = this.ctx.vault.truncateVaultAiMessagesFrom(threadId, truncateFromSeq)
			if (truncated) thread = truncated
		}

		const priorHistory = thread.messages.filter((m) => m.seq < userMsg.seq)
		const allMeetings = this.ctx.vault.listMeetings({ limit: 1000 })
		const scopedMeetings = filterMeetingsByVaultAiScope(allMeetings, thread.scope)

		const assistantMessage = await this.executeReply({
			threadId: thread.id,
			question: userMsg.content,
			priorHistory,
			scopedMeetings,
			mode: thread.mode,
			reasoningEffort: thread.reasoningEffort,
			scope: thread.scope,
		})

		const finalThread = this.ctx.vault.getVaultAiThread(thread.id) as VaultAiThreadDetail
		this.ctx.emitWs({ type: 'vault_ai_thread_updated', thread: finalThread })
		this.ctx.emitWs({
			type: 'vault_ai_threads_updated',
			threads: this.ctx.vault.listVaultAiThreads(),
		})
		return { thread: finalThread, assistantMessage }
	}

	private async executeReply(options: {
		threadId: string
		question: string
		priorHistory: readonly VaultAiMessage[]
		scopedMeetings: ReturnType<WorkspaceVault['listMeetings']>
		mode: VaultAiMode
		reasoningEffort: ReasoningEffort
		scope: VaultAiScope
	}): Promise<VaultAiMessage> {
		const telemetryId = this.ctx.emitTelemetry({
			kind: 'copilot',
			status: 'running',
			label: '知识库 AI 深度检索中…',
			detail: `${options.scopedMeetings.length} 场会议`,
		})
		const t0 = performance.now()
		const locale = this.ctx.getLocale()
		const llm = this.ctx.getLlm()
		const glossary = this.ctx.vault.getGlossary()
		const scopedMeetingId =
			options.scope.meetingIds.length === 1 ? (options.scope.meetingIds[0] ?? null) : null
		try {
			const result = await runVaultAiTurn({
				vault: this.ctx.vault,
				llm,
				scopedMeetings: options.scopedMeetings,
				mode: options.mode,
				reasoningEffort: options.reasoningEffort,
				scope: options.scope,
				history: options.priorHistory,
				question: options.question,
				locale,
				glossary,
				onTaxonomyChanged: (sig) => this.ctx.emitTaxonomyChanges(sig),
			})
			this.ctx.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'ok',
				label: '知识库 AI 已回复',
				detail:
					result.toolTrace.length > 0
						? `${result.toolTrace.length} 步检索 · ${result.citations.length} 场引用`
						: `${result.citations.length} 场引用`,
				model: result.model,
				latencyMs: result.latencyMs,
			})
			this.ctx.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_copilot',
				operation: 'vault_ai_chat',
				provider: llm.id,
				model: result.model,
				status: 'ok',
				requestCount: Math.max(1, result.usage.httpRequests),
				toolCalls: result.toolCallCount,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
				cachedTokens: result.usage.cachedTokens,
				tokenEstimated: result.usage.estimated,
				inputChars: options.question.length,
				outputChars: result.answer.length,
				latencyMs: result.latencyMs,
			})
			return this.ctx.vault.appendVaultAiMessage(options.threadId, {
				role: 'assistant',
				content: result.answer,
				mode: options.mode,
				citations: result.citations,
				toolTrace: result.toolTrace,
				scopeMeetingCount: result.scopeMeetingCount,
				model: result.model,
				reasoningEffort: options.reasoningEffort,
				latencyMs: result.latencyMs,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
			})
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			this.ctx.emitTelemetry({
				id: telemetryId,
				kind: 'copilot',
				status: 'error',
				label: '知识库 AI 失败',
				detail: err instanceof Error ? err.message : undefined,
				latencyMs,
			})
			this.ctx.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_copilot',
				operation: 'vault_ai_chat',
				provider: llm.id,
				model: llm.modelName ?? llm.id,
				status: 'error',
				requestCount: 1,
				inputChars: options.question.length,
				latencyMs,
			})
			throw err
		}
	}
}
