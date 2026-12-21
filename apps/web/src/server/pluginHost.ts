import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { serializeExternalContextTail } from '../shared/contextSections.ts'
import type {
	MeetingDetail,
	PluginManifest,
	PluginResult,
	PluginRunRecord,
	PluginScope,
	ReasoningEffort,
	UserAnnotation,
} from '../shared/types.ts'
import { serializeContextToMarkdown } from '../shared/workspaceMarkdown.ts'
import type { LlmProvider } from './providers.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'

export const BUILTIN_PLUGIN_IDS: ReadonlySet<string> = new Set([
	'pptx-deck',
	'pdf-report',
	'transcript-export',
	'weekly-report',
	'meeting-whiteboard',
])

const PluginInputFieldSchema = z.object({
	type: z.enum(['text', 'select', 'number', 'boolean', 'multiselect']),
	label: z.string().min(1).max(120),
	options: z.array(z.string()).optional(),
	default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
	min: z.number().optional(),
	max: z.number().optional(),
})

const PluginManifestSchema = z.object({
	id: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-z0-9][a-z0-9_-]*$/),
	name: z.string().min(1).max(120),
	version: z.string().min(1).max(32),
	description: z.string().max(400),
	runtime: z.union([
		z.object({ kind: z.literal('node'), entry: z.string().min(1) }),
		z.object({
			kind: z.literal('stdio'),
			command: z.string().min(1),
			args: z.array(z.string()),
		}),
	]),
	scopes: z.array(z.enum(['meeting', 'workspace'])).min(1),
	stages: z.array(z.enum(['pre', 'live', 'post'])).optional(),
	permissions: z.array(z.string().min(1)),
	commands: z
		.array(
			z.object({
				id: z.string().min(1).max(80),
				scope: z.enum(['meeting', 'workspace']),
				stage: z.enum(['pre', 'live', 'post']).optional(),
				label: z.string().min(1).max(120),
				inputSchema: z.record(z.string(), PluginInputFieldSchema).optional(),
			}),
		)
		.min(1),
})

export interface ScopedMeetingSnapshot {
	meta?: {
		id: string
		title: string
		scene: MeetingDetail['scene']
		status: MeetingDetail['status']
		mode: MeetingDetail['mode']
		languages: string
		dirName: string
		parentMeetingId?: string
		parentTitle?: string
		seriesId?: string
		seriesName?: string
		tagIds: string[]
		tags?: string[]
		agenda: string
		description: string
		durationSec: number
		artifactCount: number
		overview: string
		decisions: string[]
		attendees?: Array<{ name: string; title?: string }>
		translation?: MeetingDetail['translation']
		rosoProgress?: MeetingDetail['rosoProgress']
		createdAt: string
		updatedAt: string
	}
	preContext?: { agenda: string; markdown: string }
	transcript?: { turns: MeetingDetail['turns']; markdown: string }
	workspace?: { document: MeetingDetail['workspace']; markdown: string }
	notes?: { structured: MeetingDetail['notes']; markdown: string }
	annotations?: UserAnnotation[]
	audio?: { tracks: Array<{ track: 'mic' | 'remote'; filePath: string }> }
}

export function buildScopedSnapshot(
	vault: WorkspaceVault,
	detail: MeetingDetail,
	permissions: ReadonlySet<string>,
): ScopedMeetingSnapshot {
	const dir = vault.meetingDir(detail.dirName)
	const snap: ScopedMeetingSnapshot = {}

	if (permissions.has('meta:read')) {
		const tagNames = new Map(vault.listTags().map((tag) => [tag.id, tag.name]))
		snap.meta = {
			id: detail.id,
			title: detail.title,
			scene: detail.scene,
			status: detail.status,
			mode: detail.mode,
			languages: detail.languages,
			dirName: detail.dirName,
			...(detail.parentMeetingId ? { parentMeetingId: detail.parentMeetingId } : {}),
			...(detail.parentTitle ? { parentTitle: detail.parentTitle } : {}),
			...(detail.seriesId ? { seriesId: detail.seriesId } : {}),
			...(detail.seriesName ? { seriesName: detail.seriesName } : {}),
			tagIds: [...detail.tagIds],
			tags: detail.tagIds
				.map((id) => tagNames.get(id))
				.filter((name): name is string => Boolean(name)),
			agenda: detail.agenda,
			description: detail.description,
			durationSec: detail.durationSec,
			artifactCount: detail.artifactCount,
			overview: detail.overview,
			decisions: [...detail.decisions],
			...(detail.attendees
				? {
						attendees: detail.attendees.map((a) => ({
							name: a.name,
							...(a.title ? { title: a.title } : {}),
						})),
					}
				: {}),
			translation: detail.translation,
			...(detail.rosoProgress ? { rosoProgress: detail.rosoProgress } : {}),
			createdAt: detail.createdAt,
			updatedAt: detail.updatedAt,
		}
	}
	if (permissions.has('context:read')) {
		const tagNames = new Map(vault.listTags().map((tag) => [tag.id, tag.name]))
		const contextDocs = vault.listMeetingDocs(detail.id, { kind: 'context' })
		const baseMarkdown = serializeContextToMarkdown({
			title: detail.title,
			scene: detail.scene,
			agenda: detail.agenda,
			description: detail.description,
			parentTitle: detail.parentTitle,
			seriesName: detail.seriesName,
			tagNames: detail.tagIds
				.map((id) => tagNames.get(id))
				.filter((name): name is string => Boolean(name)),
			annotations: permissions.has('annotations:read') ? detail.annotations : [],
		})
		const tail =
			contextDocs.length > 0
				? serializeExternalContextTail(
						contextDocs.map((doc) => ({
							id: doc.slug,
							title: doc.title,
							updatedAt: doc.updatedAt,
							content: doc.content,
						})),
					)
				: ''
		snap.preContext = {
			agenda: detail.agenda,
			markdown: tail ? `${baseMarkdown.trimEnd()}\n\n${tail}\n` : baseMarkdown,
		}
	}
	if (permissions.has('transcript:read')) {
		vault.flushDerivedMeetingState(detail.id)
		const p = join(dir, 'transcript.md')
		snap.transcript = {
			turns: detail.turns,
			markdown: existsSync(p) ? readFileSync(p, 'utf8') : '',
		}
	}
	if (permissions.has('workspace:read')) {
		const p = join(dir, 'workspace.md')
		snap.workspace = {
			document: detail.workspace,
			markdown: existsSync(p) ? readFileSync(p, 'utf8') : '',
		}
	}
	if (permissions.has('notes:read')) {
		const p = join(dir, 'notes.md')
		snap.notes = {
			structured: detail.notes,
			markdown: existsSync(p) ? readFileSync(p, 'utf8') : '',
		}
	}
	if (permissions.has('annotations:read')) {
		const allowedAnnotations = detail.annotations.filter((ann) => {
			if (ann.scope === 'transcript') return permissions.has('transcript:read')
			if (ann.scope === 'workspace') return permissions.has('workspace:read')
			if (ann.scope === 'notes') return permissions.has('notes:read')
			return false
		})
		snap.annotations = allowedAnnotations
	}
	if (permissions.has('audio:read')) {
		const tracks: Array<{ track: 'mic' | 'remote'; filePath: string }> = []
		for (const tr of ['mic', 'remote'] as const) {
			const ap = vault.audioPath(detail.dirName, tr)
			if (existsSync(ap)) tracks.push({ track: tr, filePath: ap })
		}
		snap.audio = { tracks }
	}
	return snap
}

function assertNoSymlinkChain(rootReal: string, targetPath: string): void {
	const rel = targetPath.slice(rootReal.length).replace(/^\/+/, '')
	if (!rel) return
	const segments = rel.split('/').filter(Boolean)
	let cur = rootReal
	for (const seg of segments) {
		cur = join(cur, seg)
		if (!existsSync(cur)) break
		const lst = lstatSync(cur)
		if (lst.isSymbolicLink()) {
			throw new Error(`Artifact symlink blocked: ${rel}`)
		}
	}
}

export function resolveSafeArtifactPath(artifactDir: string, relName: string): string {
	const cleaned = relName.trim()
	if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('\0')) {
		throw new Error(`Artifact path traversal blocked: ${relName}`)
	}
	const root = resolve(artifactDir)
	const candidate = resolve(root, normalize(cleaned))
	if (!candidate.startsWith(`${root}/`)) {
		throw new Error(`Artifact path traversal blocked: ${relName}`)
	}
	if (existsSync(root)) {
		const rootReal = realpathSync(root)
		assertNoSymlinkChain(rootReal, candidate)
		if (existsSync(candidate)) {
			const candReal = realpathSync(candidate)
			if (!candReal.startsWith(`${rootReal}/`)) {
				throw new Error(`Artifact path traversal blocked: ${relName}`)
			}
		}
	}
	return candidate
}

export interface DiscoveredPlugin {
	manifest: PluginManifest
	dirPath: string
	source: 'builtin' | 'workspace'
}

interface ActiveRunHandle {
	runId: string
	pluginId: string
	meetingIds: readonly string[]
	vaultGen: number
	controller: AbortController
	done: Promise<PluginRunRecord | undefined>
}

export interface RunPluginOptions {
	vault: WorkspaceVault
	llm: LlmProvider
	fastLlm?: LlmProvider
	enabledPlugins: readonly string[]
	pluginId: string
	commandId: string
	scope: PluginScope
	meetingIds: string[]
	inputs?: Record<string, unknown>
	timeoutMs?: number
}

export class PluginHost {
	private readonly builtinPluginsDir: string
	private readonly onRunUpdate?: (run: PluginRunRecord) => void
	private readonly onUsageRecorded?: (meetingId: string | null) => void
	private readonly activeRuns = new Map<string, ActiveRunHandle>()
	private vaultGeneration = 1

	constructor(options: {
		builtinPluginsDir: string
		onRunUpdate?: (run: PluginRunRecord) => void
		onUsageRecorded?: (meetingId: string | null) => void
	}) {
		this.builtinPluginsDir = options.builtinPluginsDir
		this.onRunUpdate = options.onRunUpdate
		this.onUsageRecorded = options.onUsageRecorded
	}

	bumpVaultGeneration(): number {
		this.vaultGeneration += 1
		return this.vaultGeneration
	}

	getVaultGeneration(): number {
		return this.vaultGeneration
	}

	discover(vault: WorkspaceVault): DiscoveredPlugin[] {
		const seen = new Map<string, DiscoveredPlugin>()

		const scanDir = (root: string, source: 'builtin' | 'workspace') => {
			if (!existsSync(root)) return
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue
				const dirPath = join(root, entry.name)
				const manifestPath = join(dirPath, 'plugin.json')
				if (!existsSync(manifestPath)) continue
				try {
					const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
					const parsed = PluginManifestSchema.safeParse(raw)
					if (!parsed.success) continue
					if (source === 'workspace' && BUILTIN_PLUGIN_IDS.has(parsed.data.id)) {
						// Built-in IDs cannot be hijacked by workspace plugins
						continue
					}
					const manifest: PluginManifest = {
						...parsed.data,
						source,
					}
					seen.set(manifest.id, { manifest, dirPath, source })
				} catch {
					// Skip invalid manifest
				}
			}
		}

		scanDir(this.builtinPluginsDir, 'builtin')
		scanDir(join(vault.rootDir, 'plugins'), 'workspace')
		return [...seen.values()]
	}

	private prepareRun(options: RunPluginOptions): {
		found: DiscoveredPlugin
		cmd: PluginManifest['commands'][number]
		runId: string
		authorizedMeetingIds: string[]
		authorizedIdSet: ReadonlySet<string>
		perms: ReadonlySet<string>
		immutablePackage: boolean
		finalArtifactDir: string
		workingDir: string
		stagingDir: string | null
		artifactRelPrefix: string
		record: PluginRunRecord
	} {
		const found = this.discover(options.vault).find((p) => p.manifest.id === options.pluginId)
		if (!found) throw new Error(`Plugin not found: ${options.pluginId}`)
		if (!options.enabledPlugins.includes(options.pluginId)) {
			throw new Error(`Plugin is disabled: ${options.pluginId}`)
		}
		const cmd = found.manifest.commands.find((c) => c.id === options.commandId)
		if (!cmd) throw new Error(`Command not found: ${options.commandId}`)
		if (cmd.scope !== options.scope) {
			throw new Error(`Command ${cmd.id} requires scope '${cmd.scope}', got '${options.scope}'`)
		}
		const authorizedMeetingIds = [
			...new Set(options.meetingIds.map((id) => id.trim()).filter(Boolean)),
		]
		if (options.scope === 'meeting' && authorizedMeetingIds.length !== 1) {
			throw new Error(`Meeting-scoped plugin run requires exactly 1 meetingId`)
		}
		if (options.scope === 'workspace' && authorizedMeetingIds.length === 0) {
			throw new Error(`Workspace-scoped plugin run requires at least 1 meetingId`)
		}

		const immutablePackage =
			found.manifest.id === 'meeting-whiteboard' && found.source === 'builtin'
		const runId = immutablePackage
			? `wb-${randomUUID()}`
			: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
		const perms = new Set(found.manifest.permissions)

		let finalArtifactDir: string
		let artifactRelPrefix: string
		let stagingDir: string | null = null

		if (options.scope === 'meeting' && authorizedMeetingIds[0]) {
			const detail = options.vault.getMeeting(authorizedMeetingIds[0])
			if (!detail) throw new Error(`Meeting not found: ${authorizedMeetingIds[0]}`)
			const baseMeetingArtifacts = join(
				options.vault.meetingDir(detail.dirName),
				'artifacts',
				found.manifest.id,
			)
			if (immutablePackage) {
				finalArtifactDir = join(baseMeetingArtifacts, runId)
				artifactRelPrefix = `meetings/${detail.dirName}/artifacts/${found.manifest.id}/${runId}`
				stagingDir = join(baseMeetingArtifacts, `.staging-${runId}`)
				mkdirSync(stagingDir, { recursive: true })
			} else {
				finalArtifactDir = baseMeetingArtifacts
				artifactRelPrefix = `meetings/${detail.dirName}/artifacts/${found.manifest.id}`
				mkdirSync(finalArtifactDir, { recursive: true })
			}
		} else {
			finalArtifactDir = join(options.vault.rootDir, 'artifacts', found.manifest.id, runId)
			artifactRelPrefix = `artifacts/${found.manifest.id}/${runId}`
			mkdirSync(finalArtifactDir, { recursive: true })
		}

		const workingDir = stagingDir ?? finalArtifactDir
		const steps =
			found.manifest.runtime.kind === 'stdio'
				? [
						`拉起子进程 ${found.manifest.runtime.command} ${found.manifest.runtime.args.join(' ')}`,
						'roso.getMeetingSnapshots · 按权限裁剪快照',
						'调用 Roso 生成大纲',
						'生成产物文件',
						'写入 artifactDir 与 result.json',
					]
				: immutablePackage
					? [
							'校验会议快照与发言人身份',
							'提取议题、逻辑推演与人物立场',
							'核验原声证据并执行确定性排版',
							'整包发布白板产物',
						]
					: [
							`加载 Node ESM 插件 ${found.manifest.id}`,
							'读取授权范围内的会议快照',
							'调用 Roso 提炼内容',
							'写入 artifactDir 与 result.json',
						]

		const record: PluginRunRecord = {
			runId,
			pluginId: found.manifest.id,
			commandId: cmd.id,
			scope: options.scope,
			meetingIds: authorizedMeetingIds,
			status: 'running',
			steps,
			currentStep: 0,
			results: [],
			...(immutablePackage ? { localOnly: true } : {}),
			createdAt: new Date().toISOString(),
		}

		return {
			found,
			cmd,
			runId,
			authorizedMeetingIds,
			authorizedIdSet: new Set(authorizedMeetingIds),
			perms,
			immutablePackage,
			finalArtifactDir,
			workingDir,
			stagingDir,
			artifactRelPrefix,
			record,
		}
	}

	async runPlugin(options: RunPluginOptions): Promise<PluginRunRecord> {
		const prepared = this.prepareRun(options)
		return this.executePreparedRun(options, prepared)
	}

	startPluginRunAsync(options: RunPluginOptions): {
		initialRun: PluginRunRecord
		done: Promise<PluginRunRecord>
	} {
		const prepared = this.prepareRun(options)
		const done = this.executePreparedRun(options, prepared)
		return { initialRun: prepared.record, done }
	}

	cancelRun(runId: string): boolean {
		const handle = this.activeRuns.get(runId)
		if (!handle) return false
		handle.controller.abort(new Error('Cancelled by user'))
		return true
	}

	async abortMatching(filter: {
		pluginId?: string
		meetingId?: string
		vaultGen?: number
	}): Promise<void> {
		const matching: ActiveRunHandle[] = []
		for (const handle of this.activeRuns.values()) {
			if (filter.pluginId && handle.pluginId !== filter.pluginId) continue
			if (filter.meetingId && !handle.meetingIds.includes(filter.meetingId)) continue
			if (filter.vaultGen !== undefined && handle.vaultGen !== filter.vaultGen) continue
			handle.controller.abort(new Error('Run aborted due to workspace or lifecycle change'))
			matching.push(handle)
		}
		await Promise.allSettled(matching.map((m) => m.done))
	}

	async drainActiveRuns(): Promise<void> {
		const all = [...this.activeRuns.values()]
		for (const handle of all) {
			handle.controller.abort(new Error('Daemon shutting down'))
		}
		await Promise.allSettled(all.map((h) => h.done))
	}

	private async executePreparedRun(
		options: RunPluginOptions,
		prepared: ReturnType<PluginHost['prepareRun']>,
	): Promise<PluginRunRecord> {
		const runVaultGen = this.vaultGeneration
		const controller = new AbortController()
		const timeoutMs = options.timeoutMs ?? (prepared.immutablePackage ? 135_000 : undefined)
		const timeoutTimer =
			timeoutMs && timeoutMs > 0
				? setTimeout(() => {
						controller.abort(new Error(`Plugin ${prepared.found.manifest.id} timed out`))
					}, timeoutMs)
				: null

		let record = prepared.record
		const canMutateCurrentVault = () =>
			this.vaultGeneration === runVaultGen && !controller.signal.aborted

		const execPromise = (async (): Promise<PluginRunRecord> => {
			options.vault.savePluginRun(record)
			this.onRunUpdate?.(record)

			const updateStep = (step: number, msg?: string) => {
				if (controller.signal.aborted || this.vaultGeneration !== runVaultGen) return
				const nextSteps = [...record.steps]
				if (msg && step >= 0 && step < nextSteps.length) {
					nextSteps[step] = msg
				}
				record = { ...record, currentStep: step, steps: nextSteps }
				this.onRunUpdate?.(record)
			}

			const getSnapshots = (ids: string[]) => {
				for (const id of ids) {
					if (!prepared.authorizedIdSet.has(id)) {
						throw new Error(`Unauthorized meeting snapshot requested: ${id}`)
					}
				}
				return ids
					.map((id) => options.vault.getMeeting(id))
					.filter((m): m is MeetingDetail => m !== null)
					.map((m) => buildScopedSnapshot(options.vault, m, prepared.perms))
			}

			try {
				let results: PluginResult[]
				if (prepared.found.manifest.runtime.kind === 'stdio') {
					results = await this.executeStdioPlugin({
						vault: options.vault,
						plugin: prepared.found,
						runId: prepared.runId,
						commandId: prepared.cmd.id,
						scope: options.scope,
						meetingIds: prepared.authorizedMeetingIds,
						inputs: options.inputs ?? {},
						artifactDir: prepared.workingDir,
						artifactRelPrefix: prepared.artifactRelPrefix,
						perms: prepared.perms,
						llm: options.llm,
						signal: controller.signal,
						getSnapshots,
						updateStep,
					})
				} else {
					results = await this.executeNodePlugin({
						vault: options.vault,
						plugin: prepared.found,
						runId: prepared.runId,
						commandId: prepared.cmd.id,
						scope: options.scope,
						meetingIds: prepared.authorizedMeetingIds,
						inputs: options.inputs ?? {},
						artifactDir: prepared.workingDir,
						artifactRelPrefix: prepared.artifactRelPrefix,
						perms: prepared.perms,
						llm: options.llm,
						fastLlm: options.fastLlm,
						signal: controller.signal,
						canMutateVault: () => this.vaultGeneration === runVaultGen,
						getSnapshots,
						updateStep,
					})
				}

				if (controller.signal.aborted) {
					throw controller.signal.reason instanceof Error
						? controller.signal.reason
						: new Error('Plugin execution cancelled')
				}
				if (this.vaultGeneration !== runVaultGen) {
					throw new Error('Workspace changed during plugin run')
				}
				for (const mId of prepared.authorizedMeetingIds) {
					if (!options.vault.getMeetingSummary(mId)) {
						throw new Error(`Meeting deleted during plugin run: ${mId}`)
					}
				}

				record = {
					...record,
					status: 'succeeded',
					currentStep: record.steps.length,
					results,
				}

				const manifestTmpPath = join(prepared.workingDir, `.result-${prepared.runId}.tmp`)
				writeFileSync(manifestTmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
				renameSync(manifestTmpPath, join(prepared.workingDir, 'result.json'))

				if (prepared.stagingDir) {
					mkdirSync(dirname(prepared.finalArtifactDir), { recursive: true })
					renameSync(prepared.stagingDir, prepared.finalArtifactDir)
				}

				options.vault.savePluginRun(record)
				this.onRunUpdate?.(record)
				return record
			} catch (err) {
				if (prepared.stagingDir && existsSync(prepared.stagingDir)) {
					rmSync(prepared.stagingDir, { recursive: true, force: true })
				}
				const aborted = controller.signal.aborted
				record = {
					...record,
					status: 'failed',
					...(aborted ? { cancelled: true } : {}),
					results: [],
					error: err instanceof Error ? err.message : 'Plugin execution failed',
				}
				if (this.vaultGeneration === runVaultGen) {
					try {
						options.vault.savePluginRun(record)
					} catch {
						// Ignore DB write failure if vault closed/meeting deleted
					}
				}
				this.onRunUpdate?.(record)
				if (!canMutateCurrentVault() && aborted) {
					throw err
				}
				throw err
			} finally {
				if (timeoutTimer) clearTimeout(timeoutTimer)
				this.activeRuns.delete(prepared.runId)
			}
		})()

		this.activeRuns.set(prepared.runId, {
			runId: prepared.runId,
			pluginId: prepared.found.manifest.id,
			meetingIds: prepared.authorizedMeetingIds,
			vaultGen: runVaultGen,
			controller,
			done: execPromise.catch(() => undefined),
		})

		return execPromise
	}

	private async invokeTrackedPluginLlm(args: {
		vault: WorkspaceVault
		provider: LlmProvider
		pluginId: string
		commandId: string
		meetingIds: string[]
		systemPrompt: string
		userPrompt: string
		reasoningEffort?: ReasoningEffort
		signal?: AbortSignal
		canRecordUsage?: () => boolean
	}): Promise<string> {
		const scopedMeetingId = args.meetingIds.length === 1 ? (args.meetingIds[0] ?? null) : null
		const t0 = performance.now()
		let llmUsage: LlmTokenUsage | undefined
		try {
			const result = await args.provider.generateText({
				systemPrompt: args.systemPrompt,
				userPrompt: args.userPrompt,
				reasoningEffort: args.reasoningEffort,
				signal: args.signal,
				onUsage: (u) => {
					llmUsage = u
				},
			})
			const latencyMs = Math.round(performance.now() - t0)
			if (!args.canRecordUsage || args.canRecordUsage()) {
				const saved = args.vault.recordUsage({
					meetingId: scopedMeetingId,
					category: 'llm_plugin',
					operation: `${args.pluginId}:${args.commandId}`,
					provider: args.provider.id,
					model: args.provider.modelName ?? args.provider.id,
					status: 'ok',
					requestCount: llmUsage?.httpRequests ?? 1,
					inputTokens: llmUsage?.inputTokens ?? 0,
					outputTokens: llmUsage?.outputTokens ?? 0,
					cachedTokens: llmUsage?.cachedTokens ?? 0,
					tokenEstimated: llmUsage?.estimated ?? false,
					inputChars: args.systemPrompt.length + args.userPrompt.length,
					outputChars: result.length,
					latencyMs,
				})
				if (saved) this.onUsageRecorded?.(saved.meetingId)
			}
			return result
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			if (!args.canRecordUsage || args.canRecordUsage()) {
				try {
					const saved = args.vault.recordUsage({
						meetingId: scopedMeetingId,
						category: 'llm_plugin',
						operation: `${args.pluginId}:${args.commandId}`,
						provider: args.provider.id,
						model: args.provider.modelName ?? args.provider.id,
						status: 'error',
						requestCount: llmUsage?.httpRequests ?? 1,
						inputTokens: llmUsage?.inputTokens ?? 0,
						outputTokens: llmUsage?.outputTokens ?? 0,
						cachedTokens: llmUsage?.cachedTokens ?? 0,
						tokenEstimated: llmUsage?.estimated ?? false,
						inputChars: args.systemPrompt.length + args.userPrompt.length,
						latencyMs,
					})
					if (saved) this.onUsageRecorded?.(saved.meetingId)
				} catch {
					// Ignore if vault already closed
				}
			}
			throw err
		}
	}

	private async executeNodePlugin(args: {
		vault: WorkspaceVault
		plugin: DiscoveredPlugin
		runId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs: Record<string, unknown>
		artifactDir: string
		artifactRelPrefix: string
		perms: ReadonlySet<string>
		llm: LlmProvider
		fastLlm?: LlmProvider
		signal: AbortSignal
		canMutateVault: () => boolean
		getSnapshots: (ids: string[]) => ScopedMeetingSnapshot[]
		updateStep: (step: number, msg?: string) => void
	}): Promise<PluginResult[]> {
		if (args.plugin.manifest.runtime.kind !== 'node') return []
		const entryPath = resolve(args.plugin.dirPath, args.plugin.manifest.runtime.entry)
		const mod = (await import(pathToFileURL(entryPath).href)) as {
			execute: (ctx: Record<string, unknown>) => Promise<{ results: PluginResult[] }>
		}

		const out = await mod.execute({
			runId: args.runId,
			commandId: args.commandId,
			scope: args.scope,
			meetingIds: args.meetingIds,
			inputs: args.inputs,
			signal: args.signal,
			reportProgress: async (step: number, message: string) => args.updateStep(step, message),
			getMeetingSnapshots: async (ids: string[]) => args.getSnapshots(ids),
			invokeLlm: async (req: {
				systemPrompt: string
				userPrompt: string
				reasoningEffort?: ReasoningEffort
				fast?: boolean
				signal?: AbortSignal
			}) => {
				if (!args.perms.has('llm:invoke')) throw new Error('Missing llm:invoke permission')
				if (args.signal.aborted) throw new Error('Plugin execution cancelled')
				const provider = req.fast && args.fastLlm ? args.fastLlm : args.llm
				return this.invokeTrackedPluginLlm({
					vault: args.vault,
					provider,
					pluginId: args.plugin.manifest.id,
					commandId: args.commandId,
					meetingIds: args.meetingIds,
					systemPrompt: req.systemPrompt,
					userPrompt: req.userPrompt,
					reasoningEffort: req.reasoningEffort ?? (req.fast ? 'low' : undefined),
					signal: req.signal ?? args.signal,
					canRecordUsage: args.canMutateVault,
				})
			},
			writeArtifact: async (relName: string, content: string | Uint8Array) => {
				if (!args.perms.has('artifacts:write')) {
					throw new Error('Missing artifacts:write permission')
				}
				if (args.signal.aborted) {
					throw new Error('Plugin execution cancelled')
				}
				const cleaned = relName.trim()
				if (cleaned === 'result.json') {
					throw new Error('Cannot overwrite reserved host manifest result.json')
				}
				const fullPath = resolveSafeArtifactPath(args.artifactDir, cleaned)
				mkdirSync(dirname(fullPath), { recursive: true })
				const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}`
				writeFileSync(tmpPath, content)
				renameSync(tmpPath, fullPath)
				const sizeBytes = statSync(fullPath).size
				return {
					sizeBytes,
					artifactRelPath: `${args.artifactRelPrefix}/${cleaned}`,
				}
			},
		})
		return out.results ?? []
	}

	private async executeStdioPlugin(args: {
		vault: WorkspaceVault
		plugin: DiscoveredPlugin
		runId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs: Record<string, unknown>
		artifactDir: string
		artifactRelPrefix: string
		perms: ReadonlySet<string>
		llm: LlmProvider
		signal: AbortSignal
		getSnapshots: (ids: string[]) => ScopedMeetingSnapshot[]
		updateStep: (step: number, msg?: string) => void
	}): Promise<PluginResult[]> {
		if (args.plugin.manifest.runtime.kind !== 'stdio') return []
		const { command, args: cmdArgs } = args.plugin.manifest.runtime

		return new Promise<PluginResult[]>((resolveRun, rejectRun) => {
			const child = spawn(command, cmdArgs, {
				cwd: args.plugin.dirPath,
				stdio: ['pipe', 'pipe', 'pipe'],
				env: {
					PATH: process.env.PATH ?? '/usr/bin:/bin:/opt/homebrew/bin',
					LANG: 'en_US.UTF-8',
				},
			})

			const rl = createInterface({ input: child.stdout })
			let settled = false

			const cleanupChild = () => {
				clearTimeout(timeout)
				args.signal.removeEventListener('abort', onAbort)
				rl.close()
				if (!child.killed) {
					try {
						child.kill('SIGKILL')
					} catch {
						// Ignore
					}
				}
			}

			const onAbort = () => {
				if (settled) return
				settled = true
				cleanupChild()
				rejectRun(
					args.signal.reason instanceof Error
						? args.signal.reason
						: new Error('Stdio plugin aborted'),
				)
			}
			args.signal.addEventListener('abort', onAbort, { once: true })

			const timeout = setTimeout(() => {
				if (settled) return
				settled = true
				cleanupChild()
				rejectRun(new Error(`Stdio plugin ${args.plugin.manifest.id} timed out`))
			}, 90_000)

			let stderrText = ''
			child.stderr.on('data', (chunk) => {
				stderrText += chunk.toString()
			})

			child.on('error', (err) => {
				if (settled) return
				settled = true
				cleanupChild()
				rejectRun(err)
			})

			rl.on('line', (line) => {
				if (!line.trim() || settled) return
				let msg: Record<string, unknown>
				try {
					msg = JSON.parse(line) as Record<string, unknown>
				} catch {
					return
				}

				if (msg.id === 'exec-1') {
					settled = true
					clearTimeout(timeout)
					args.signal.removeEventListener('abort', onAbort)
					rl.close()
					if (msg.error) {
						const errObj = msg.error as { message?: string }
						rejectRun(new Error(errObj.message || 'Stdio plugin error'))
					} else {
						const resObj = (msg.result ?? {}) as { results?: PluginResult[] }
						resolveRun(resObj.results ?? [])
					}
					return
				}

				if (typeof msg.method === 'string' && msg.id !== undefined) {
					void (async () => {
						const params = (msg.params ?? {}) as Record<string, unknown>
						try {
							let result: unknown = null
							if (msg.method === 'roso.getMeetingSnapshots') {
								const ids = Array.isArray(params.meetingIds)
									? (params.meetingIds as string[])
									: args.meetingIds
								result = args.getSnapshots(ids)
							} else if (msg.method === 'roso.invokeLlm') {
								if (!args.perms.has('llm:invoke')) {
									throw new Error('Missing llm:invoke permission')
								}
								result = await this.invokeTrackedPluginLlm({
									vault: args.vault,
									provider: args.llm,
									pluginId: args.plugin.manifest.id,
									commandId: args.commandId,
									meetingIds: args.meetingIds,
									systemPrompt: String(params.systemPrompt ?? ''),
									userPrompt: String(params.userPrompt ?? ''),
									signal: args.signal,
								})
							} else if (msg.method === 'roso.reportProgress') {
								args.updateStep(
									Number(params.step ?? 1),
									typeof params.message === 'string' ? params.message : undefined,
								)
								result = { ok: true }
							} else {
								throw new Error(`Unsupported RPC method: ${msg.method}`)
							}
							if (!settled && !child.stdin.destroyed) {
								child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
							}
						} catch (err) {
							if (!settled && !child.stdin.destroyed) {
								child.stdin.write(
									`${JSON.stringify({
										jsonrpc: '2.0',
										id: msg.id,
										error: {
											code: -32000,
											message: err instanceof Error ? err.message : 'Host RPC error',
										},
									})}\n`,
								)
							}
						}
					})()
				}
			})

			child.on('close', (code) => {
				if (!settled) {
					settled = true
					clearTimeout(timeout)
					args.signal.removeEventListener('abort', onAbort)
					rejectRun(
						new Error(
							`Stdio plugin exited prematurely (code ${code}): ${stderrText.slice(0, 200)}`,
						),
					)
				}
			})

			child.stdin.write(
				`${JSON.stringify({
					jsonrpc: '2.0',
					id: 'exec-1',
					method: 'plugin.execute',
					params: {
						runId: args.runId,
						commandId: args.commandId,
						scope: args.scope,
						meetingIds: args.meetingIds,
						inputs: args.inputs,
						artifactDir: args.artifactDir,
						artifactRelPrefix: args.artifactRelPrefix,
					},
				})}\n`,
			)
		})
	}
}
