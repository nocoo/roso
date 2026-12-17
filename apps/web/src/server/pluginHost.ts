import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, normalize, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import type {
	MeetingDetail,
	PluginManifest,
	PluginResult,
	PluginRunRecord,
	PluginScope,
	ReasoningEffort,
} from '../shared/types.ts'
import type { LlmProvider } from './providers.ts'
import type { LlmTokenUsage } from './usageStats.ts'
import type { WorkspaceVault } from './vault.ts'

export interface ScopedMeetingSnapshot {
	meta?: Omit<
		MeetingDetail,
		'turns' | 'workspace' | 'annotations' | 'notes' | 'pluginRuns' | 'hasAudio'
	> & { tags?: string[] }
	preContext?: { agenda: string; markdown: string }
	transcript?: { turns: MeetingDetail['turns']; markdown: string }
	workspace?: { document: MeetingDetail['workspace']; markdown: string }
	notes?: { structured: MeetingDetail['notes']; markdown: string }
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
		const {
			turns: _t,
			workspace: _w,
			annotations: _a,
			notes: _n,
			pluginRuns: _p,
			hasAudio: _h,
			...meta
		} = detail
		const tagNames = new Map(vault.listTags().map((tag) => [tag.id, tag.name]))
		snap.meta = {
			...meta,
			tags: detail.tagIds
				.map((id) => tagNames.get(id))
				.filter((name): name is string => Boolean(name)),
		}
	}
	if (permissions.has('context:read')) {
		const p = join(dir, 'context.md')
		snap.preContext = {
			agenda: detail.agenda,
			markdown: existsSync(p) ? readFileSync(p, 'utf8') : '',
		}
	}
	if (permissions.has('transcript:read')) {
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

export function resolveSafeArtifactPath(artifactDir: string, relName: string): string {
	const root = resolve(artifactDir)
	const candidate = resolve(root, normalize(relName))
	if (!candidate.startsWith(`${root}/`) && candidate !== root) {
		throw new Error(`Artifact path traversal blocked: ${relName}`)
	}
	return candidate
}

export interface DiscoveredPlugin {
	manifest: PluginManifest
	dirPath: string
}

export class PluginHost {
	private readonly builtinPluginsDir: string
	private readonly onRunUpdate?: (run: PluginRunRecord) => void
	private readonly onUsageRecorded?: (meetingId: string | null) => void

	constructor(options: {
		builtinPluginsDir: string
		onRunUpdate?: (run: PluginRunRecord) => void
		onUsageRecorded?: (meetingId: string | null) => void
	}) {
		this.builtinPluginsDir = options.builtinPluginsDir
		this.onRunUpdate = options.onRunUpdate
		this.onUsageRecorded = options.onUsageRecorded
	}

	discover(vault: WorkspaceVault): DiscoveredPlugin[] {
		const roots = [this.builtinPluginsDir, join(vault.rootDir, 'plugins')]
		const seen = new Map<string, DiscoveredPlugin>()

		for (const root of roots) {
			if (!existsSync(root)) continue
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue
				const dirPath = join(root, entry.name)
				const manifestPath = join(dirPath, 'plugin.json')
				if (!existsSync(manifestPath)) continue
				try {
					const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PluginManifest
					seen.set(manifest.id, { manifest, dirPath })
				} catch {
					// Skip invalid manifest
				}
			}
		}
		return [...seen.values()]
	}

	async runPlugin(options: {
		vault: WorkspaceVault
		llm: LlmProvider
		fastLlm?: LlmProvider
		enabledPlugins: readonly string[]
		pluginId: string
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs?: Record<string, unknown>
	}): Promise<PluginRunRecord> {
		const found = this.discover(options.vault).find((p) => p.manifest.id === options.pluginId)
		if (!found) throw new Error(`Plugin not found: ${options.pluginId}`)
		if (!options.enabledPlugins.includes(options.pluginId)) {
			throw new Error(`Plugin is disabled: ${options.pluginId}`)
		}
		const cmd = found.manifest.commands.find((c) => c.id === options.commandId)
		if (!cmd) throw new Error(`Command not found: ${options.commandId}`)

		const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
		const perms = new Set(found.manifest.permissions)

		let artifactDir: string
		let artifactRelPrefix: string
		if (options.scope === 'meeting' && options.meetingIds[0]) {
			const detail = options.vault.getMeeting(options.meetingIds[0])
			if (!detail) throw new Error(`Meeting not found: ${options.meetingIds[0]}`)
			artifactDir = join(options.vault.meetingDir(detail.dirName), 'artifacts', found.manifest.id)
			artifactRelPrefix = `meetings/${detail.dirName}/artifacts/${found.manifest.id}`
		} else {
			artifactDir = join(options.vault.rootDir, 'artifacts', found.manifest.id, runId)
			artifactRelPrefix = `artifacts/${found.manifest.id}/${runId}`
		}
		mkdirSync(artifactDir, { recursive: true })

		const steps =
			found.manifest.runtime.kind === 'stdio'
				? [
						`拉起子进程 ${found.manifest.runtime.command} ${found.manifest.runtime.args.join(' ')}`,
						'roso.getMeetingSnapshots · 按权限裁剪快照',
						'调用 Roso 生成大纲',
						'生成产物文件',
						'写入 artifactDir 与 result.json',
					]
				: [
						`加载 Node ESM 插件 ${found.manifest.id}`,
						'读取授权范围内的会议快照',
						'调用 Roso 提炼内容',
						'写入 artifactDir 与 result.json',
					]

		let record: PluginRunRecord = {
			runId,
			pluginId: found.manifest.id,
			commandId: cmd.id,
			scope: options.scope,
			meetingIds: options.meetingIds,
			status: 'running',
			steps,
			currentStep: 0,
			results: [],
			createdAt: new Date().toISOString(),
		}
		options.vault.savePluginRun(record)
		this.onRunUpdate?.(record)

		const updateStep = (step: number, msg?: string) => {
			const nextSteps = [...record.steps]
			if (msg && step >= 0 && step < nextSteps.length) {
				nextSteps[step] = msg
			}
			record = { ...record, currentStep: step, steps: nextSteps }
			this.onRunUpdate?.(record)
		}

		const getSnapshots = (ids: string[]) =>
			ids
				.map((id) => options.vault.getMeeting(id))
				.filter((m): m is MeetingDetail => m !== null)
				.map((m) => buildScopedSnapshot(options.vault, m, perms))

		try {
			let results: PluginResult[]
			if (found.manifest.runtime.kind === 'stdio') {
				results = await this.executeStdioPlugin({
					vault: options.vault,
					plugin: found,
					runId,
					commandId: cmd.id,
					scope: options.scope,
					meetingIds: options.meetingIds,
					inputs: options.inputs ?? {},
					artifactDir,
					artifactRelPrefix,
					perms,
					llm: options.llm,
					getSnapshots,
					updateStep,
				})
			} else {
				results = await this.executeNodePlugin({
					vault: options.vault,
					plugin: found,
					commandId: cmd.id,
					scope: options.scope,
					meetingIds: options.meetingIds,
					inputs: options.inputs ?? {},
					artifactDir,
					artifactRelPrefix,
					perms,
					llm: options.llm,
					fastLlm: options.fastLlm,
					getSnapshots,
					updateStep,
				})
			}

			record = {
				...record,
				status: 'succeeded',
				currentStep: record.steps.length,
				results,
			}
			writeFileSync(
				join(artifactDir, 'result.json'),
				`${JSON.stringify(record, null, 2)}\n`,
				'utf8',
			)
			options.vault.savePluginRun(record)
			this.onRunUpdate?.(record)
			return record
		} catch (err) {
			record = {
				...record,
				status: 'failed',
				error: err instanceof Error ? err.message : 'Plugin execution failed',
			}
			options.vault.savePluginRun(record)
			this.onRunUpdate?.(record)
			throw err
		}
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
	}): Promise<string> {
		const scopedMeetingId = args.meetingIds.length === 1 ? (args.meetingIds[0] ?? null) : null
		const t0 = performance.now()
		let llmUsage: LlmTokenUsage | undefined
		try {
			const result = await args.provider.generateText({
				systemPrompt: args.systemPrompt,
				userPrompt: args.userPrompt,
				reasoningEffort: args.reasoningEffort,
				onUsage: (u) => {
					llmUsage = u
				},
			})
			const latencyMs = Math.round(performance.now() - t0)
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
			return result
		} catch (err) {
			const latencyMs = Math.round(performance.now() - t0)
			const saved = args.vault.recordUsage({
				meetingId: scopedMeetingId,
				category: 'llm_plugin',
				operation: `${args.pluginId}:${args.commandId}`,
				provider: args.provider.id,
				model: args.provider.modelName ?? args.provider.id,
				status: 'error',
				requestCount: llmUsage?.httpRequests ?? 1,
				inputChars: args.systemPrompt.length + args.userPrompt.length,
				latencyMs,
			})
			if (saved) this.onUsageRecorded?.(saved.meetingId)
			throw err
		}
	}

	private async executeNodePlugin(args: {
		vault: WorkspaceVault
		plugin: DiscoveredPlugin
		commandId: string
		scope: PluginScope
		meetingIds: string[]
		inputs: Record<string, unknown>
		artifactDir: string
		artifactRelPrefix: string
		perms: ReadonlySet<string>
		llm: LlmProvider
		fastLlm?: LlmProvider
		getSnapshots: (ids: string[]) => ScopedMeetingSnapshot[]
		updateStep: (step: number, msg?: string) => void
	}): Promise<PluginResult[]> {
		if (args.plugin.manifest.runtime.kind !== 'node') return []
		const entryPath = resolve(args.plugin.dirPath, args.plugin.manifest.runtime.entry)
		const mod = (await import(pathToFileURL(entryPath).href)) as {
			execute: (ctx: Record<string, unknown>) => Promise<{ results: PluginResult[] }>
		}

		const out = await mod.execute({
			commandId: args.commandId,
			scope: args.scope,
			meetingIds: args.meetingIds,
			inputs: args.inputs,
			reportProgress: async (step: number, message: string) => args.updateStep(step, message),
			getMeetingSnapshots: async (ids: string[]) => args.getSnapshots(ids),
			invokeLlm: async (req: {
				systemPrompt: string
				userPrompt: string
				reasoningEffort?: ReasoningEffort
				fast?: boolean
			}) => {
				if (!args.perms.has('llm:invoke')) throw new Error('Missing llm:invoke permission')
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
				})
			},
			writeArtifact: async (relName: string, content: string | Uint8Array) => {
				if (!args.perms.has('artifacts:write')) {
					throw new Error('Missing artifacts:write permission')
				}
				const fullPath = resolveSafeArtifactPath(args.artifactDir, relName)
				writeFileSync(fullPath, content)
				const sizeBytes = statSync(fullPath).size
				return {
					sizeBytes,
					artifactRelPath: `${args.artifactRelPrefix}/${relName}`,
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

			const timeout = setTimeout(() => {
				child.kill('SIGKILL')
				rejectRun(new Error(`Stdio plugin ${args.plugin.manifest.id} timed out`))
			}, 90_000)

			let stderrText = ''
			child.stderr.on('data', (chunk) => {
				stderrText += chunk.toString()
			})

			child.on('error', (err) => {
				clearTimeout(timeout)
				rejectRun(err)
			})

			const rl = createInterface({ input: child.stdout })
			let settled = false

			rl.on('line', (line) => {
				if (!line.trim()) return
				let msg: Record<string, unknown>
				try {
					msg = JSON.parse(line) as Record<string, unknown>
				} catch {
					return
				}

				if (msg.id === 'exec-1') {
					settled = true
					clearTimeout(timeout)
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
							child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
						} catch (err) {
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
					})()
				}
			})

			child.on('close', (code) => {
				if (!settled) {
					clearTimeout(timeout)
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
