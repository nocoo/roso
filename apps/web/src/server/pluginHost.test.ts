import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { PluginRunRecord } from '../shared/types.ts'
import { buildScopedSnapshot, PluginHost, resolveSafeArtifactPath } from './pluginHost.ts'
import { MockLlmProvider } from './providers.ts'
import { WorkspaceVault } from './vault.ts'

const BUILTIN_PLUGINS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../plugins')

const dirs: string[] = []
afterEach(() => {
	while (dirs.length > 0) {
		const d = dirs.pop()
		if (d) rmSync(d, { recursive: true, force: true })
	}
})

describe('PluginHost (Node ESM + Python stdio JSON-RPC 2.0)', () => {
	it('enforces permission cropping, blocks path traversal, handles plugin errors, and runs stdio + Node plugins', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-plugins-'))
		dirs.push(root)
		const vault = new WorkspaceVault(root)

		try {
			assert.throws(() => resolveSafeArtifactPath(root, '../escape.txt'), /traversal blocked/)
			assert.equal(resolveSafeArtifactPath(root, 'deck.pptx'), join(root, 'deck.pptx'))

			const m1 = vault.createMeeting({ title: 'Northwind PoC 评审', scene: '客户交流' })
			const m2 = vault.createMeeting({ title: 'W50 架构周会', scene: '周会' })
			writeFileSync(vault.audioPath(m1.dirName, 'mic'), Buffer.alloc(64))

			vault.saveWorkspace(m1.id, {
				meetingId: m1.id,
				revision: 2,
				executiveSummary: {
					overview: '确认双库与无密钥 MAI 架构。',
					decisions: ['不落明文 Key 到会议目录'],
					actions: [{ id: 'a1', text: '交付 PPTX 插件', owner: '我', done: false }],
				},
				entities: [],
				timelineNodes: [],
			})

			const loaded = vault.getMeeting(m1.id)
			assert.ok(loaded)

			const cropped = buildScopedSnapshot(vault, loaded, new Set(['meta:read']))
			assert.ok(cropped.meta)
			assert.equal(cropped.transcript, undefined)
			assert.equal(cropped.audio, undefined)

			const fullSnap = buildScopedSnapshot(
				vault,
				loaded,
				new Set([
					'meta:read',
					'context:read',
					'transcript:read',
					'workspace:read',
					'notes:read',
					'audio:read',
				]),
			)
			assert.ok(fullSnap.preContext)
			assert.ok(fullSnap.transcript)
			assert.ok(fullSnap.workspace)
			assert.ok(fullSnap.notes)
			assert.equal(fullSnap.audio?.tracks.length, 1)

			// Add malformed & custom user plugins in vault/plugins to test discovery & error branches
			mkdirSync(join(root, 'plugins', 'broken'), { recursive: true })
			writeFileSync(join(root, 'plugins', 'broken', 'plugin.json'), '{bad json')

			mkdirSync(join(root, 'plugins', 'unprivileged'), { recursive: true })
			writeFileSync(
				join(root, 'plugins', 'unprivileged', 'plugin.json'),
				JSON.stringify({
					id: 'unprivileged',
					name: 'Unprivileged',
					version: '0.1.0',
					description: 'test missing perms',
					runtime: { kind: 'node', entry: 'index.mjs' },
					scopes: ['meeting'],
					permissions: [],
					commands: [{ id: 'try-llm', scope: 'meeting', label: 'Try LLM' }],
				}),
			)
			writeFileSync(
				join(root, 'plugins', 'unprivileged', 'index.mjs'),
				'export async function execute(ctx) { if (ctx.commandId === "try-write") { await ctx.writeArtifact("a.txt", "x"); } else { await ctx.invokeLlm({ systemPrompt: "a", userPrompt: "b" }); } return { results: [] }; }',
			)
			writeFileSync(
				join(root, 'plugins', 'unprivileged', 'plugin.json'),
				JSON.stringify({
					id: 'unprivileged',
					name: 'Unprivileged',
					version: '0.1.0',
					description: 'test missing perms',
					runtime: { kind: 'node', entry: 'index.mjs' },
					scopes: ['meeting'],
					permissions: [],
					commands: [
						{ id: 'try-llm', scope: 'meeting', label: 'Try LLM' },
						{ id: 'try-write', scope: 'meeting', label: 'Try Write' },
					],
				}),
			)

			mkdirSync(join(root, 'plugins', 'stdio-edges'), { recursive: true })
			writeFileSync(
				join(root, 'plugins', 'stdio-edges', 'plugin.json'),
				JSON.stringify({
					id: 'stdio-edges',
					name: 'Stdio Edges',
					version: '0.1.0',
					description: 'test stdio rpc errors',
					runtime: { kind: 'stdio', command: 'python3', args: ['edge.py'] },
					scopes: ['meeting'],
					permissions: [],
					commands: [
						{ id: 'rpc-errors', scope: 'meeting', label: 'RPC Errors' },
						{ id: 'crash', scope: 'meeting', label: 'Crash' },
					],
				}),
			)
			writeFileSync(
				join(root, 'plugins', 'stdio-edges', 'edge.py'),
				[
					'import json, sys',
					'req = json.loads(sys.stdin.readline())',
					'cmd = req["params"]["commandId"]',
					'if cmd == "crash":',
					'    sys.stderr.write("boom\\n")',
					'    sys.exit(2)',
					'print("non-json-noise", flush=True)',
					'print(json.dumps({"jsonrpc":"2.0","id":1,"method":"roso.reportProgress","params":{"step":1,"message":"working"}}), flush=True)',
					'sys.stdin.readline()',
					'print(json.dumps({"jsonrpc":"2.0","id":2,"method":"roso.invokeLlm","params":{"systemPrompt":"s","userPrompt":"u"}}), flush=True)',
					'err1 = json.loads(sys.stdin.readline())',
					'print(json.dumps({"jsonrpc":"2.0","id":3,"method":"roso.unknownMethod","params":{}}), flush=True)',
					'err2 = json.loads(sys.stdin.readline())',
					'print(json.dumps({"jsonrpc":"2.0","id":"exec-1","error":{"message": err1["error"]["message"] + "|" + err2["error"]["message"]}}), flush=True)',
				].join('\n'),
			)

			const updates: PluginRunRecord[] = []
			const host = new PluginHost({
				builtinPluginsDir: BUILTIN_PLUGINS_DIR,
				onRunUpdate: (r) => updates.push(r),
			})
			const discovered = host.discover(vault)
			assert.ok(discovered.some((p) => p.manifest.id === 'pptx-deck'))
			assert.ok(discovered.some((p) => p.manifest.id === 'pdf-report'))
			assert.ok(discovered.some((p) => p.manifest.id === 'transcript-export'))
			assert.ok(discovered.some((p) => p.manifest.id === 'weekly-report'))
			assert.ok(discovered.some((p) => p.manifest.id === 'unprivileged'))

			const llm = new MockLlmProvider()

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['pptx-deck'],
						pluginId: 'missing-plugin',
						commandId: 'x',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/Plugin not found/,
			)

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: [],
						pluginId: 'pptx-deck',
						commandId: 'generate-meeting-pptx',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/disabled/,
			)

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['pptx-deck'],
						pluginId: 'pptx-deck',
						commandId: 'unknown-cmd',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/Command not found/,
			)

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['unprivileged'],
						pluginId: 'unprivileged',
						commandId: 'try-llm',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/Missing llm:invoke permission/,
			)

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['unprivileged'],
						pluginId: 'unprivileged',
						commandId: 'try-write',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/Missing artifacts:write permission/,
			)

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['stdio-edges'],
						pluginId: 'stdio-edges',
						commandId: 'rpc-errors',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/Unsupported RPC method/,
			)

			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['stdio-edges'],
						pluginId: 'stdio-edges',
						commandId: 'crash',
						scope: 'meeting',
						meetingIds: [m1.id],
					}),
				/exited prematurely/,
			)

			const pptRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['pptx-deck', 'weekly-report'],
				pluginId: 'pptx-deck',
				commandId: 'generate-meeting-pptx',
				scope: 'meeting',
				meetingIds: [m1.id],
				inputs: { audience: '管理层汇报', maxSlides: 5 },
			})

			assert.equal(pptRun.status, 'succeeded')
			assert.ok(updates.length >= 2)
			const slideRes = pptRun.results.find((r) => r.kind === 'slides')
			const fileRes = pptRun.results.find((r) => r.kind === 'file')
			assert.ok(slideRes && slideRes.kind === 'slides' && slideRes.slides.length >= 1)
			assert.ok(fileRes && fileRes.kind === 'file')

			const pptDiskPath = join(root, fileRes.artifactRelPath)
			assert.equal(existsSync(pptDiskPath), true)
			assert.equal(readFileSync(pptDiskPath).subarray(0, 2).toString('ascii'), 'PK')

			const multiRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['pptx-deck', 'pdf-report', 'weekly-report'],
				pluginId: 'weekly-report',
				commandId: 'weekly-digest',
				scope: 'workspace',
				meetingIds: [m1.id, m2.id],
				inputs: { reportTitle: 'W50 双会汇总' },
			})
			assert.equal(multiRun.status, 'succeeded')
			assert.ok(multiRun.results.some((r) => r.kind === 'markdown'))

			const pdfSingleRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['pdf-report'],
				pluginId: 'pdf-report',
				commandId: 'generate-meeting-pdf',
				scope: 'meeting',
				meetingIds: [m1.id],
				inputs: { style: 'executive', includeTranscript: false },
			})
			assert.equal(pdfSingleRun.status, 'succeeded')
			const pdfFile = pdfSingleRun.results.find((r) => r.kind === 'file')
			assert.ok(pdfFile && pdfFile.kind === 'file')
			assert.equal(pdfFile.mimeType, 'application/pdf')
			assert.ok(pdfFile.sizeBytes > 400)
			const pdfBytes = readFileSync(join(root, pdfFile.artifactRelPath)).toString('latin1')
			assert.ok(pdfBytes.startsWith('%PDF-1.4'))
			assert.ok(pdfBytes.trimEnd().endsWith('%%EOF'))
			assert.ok(pdfSingleRun.results.some((r) => r.kind === 'markdown'))

			const pdfMultiRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['pdf-report'],
				pluginId: 'pdf-report',
				commandId: 'generate-multi-pdf',
				scope: 'workspace',
				meetingIds: [m1.id, m2.id],
				inputs: { reportTitle: 'W50 双会 PDF 汇整' },
			})
			assert.equal(pdfMultiRun.status, 'succeeded')
			const multiPdfFile = pdfMultiRun.results.find((r) => r.kind === 'file')
			assert.ok(multiPdfFile && multiPdfFile.kind === 'file')
			assert.equal(multiPdfFile.mimeType, 'application/pdf')
			assert.ok(
				readFileSync(join(root, multiPdfFile.artifactRelPath))
					.toString('latin1')
					.startsWith('%PDF-1.4'),
			)

			// Seed full meeting (notes + workspace + entities + emotion highlights + transcript turns)
			const mTx = vault.createMeeting({ title: '逐字稿排版 <test>', scene: '技术评审' })
			const tagTx = vault.createTag({ name: '架构复盘', color: 'blue' })
			vault.updateMeetingMeta(mTx.id, { tagIds: [tagTx.id] })
			vault.saveWorkspace(mTx.id, {
				meetingId: mTx.id,
				revision: 2,
				executiveSummary: {
					overview: '低延迟架构评审',
					decisions: [],
					actions: [],
				},
				entities: [
					{
						id: 'ent-1',
						name: '张总',
						kind: 'person',
						aliases: ['远端-1'],
						speakerLabel: '远端-1 (张总)',
						relation: '架构负责人',
					},
					{
						id: 'ent-2',
						name: 'Kiwy',
						kind: 'project',
						aliases: ['Audio Gateway'],
						relation: '本地语音网关',
					},
				],
				timelineNodes: [
					{
						id: 'tl-1',
						time: '00:02',
						title: '架构目标对齐',
						blocks: [
							{
								id: 'blk-1',
								type: 'markdown',
								content: '确认 50ms 延迟预算与端侧优先原则。',
								anchors: [],
								revision: 1,
							},
						],
					},
				],
			})
			vault.saveNotes(mTx.id, {
				overview: '本次技术评审聚焦低延迟双轨架构与导出文档体系升级。',
				decisions: ['首阶段将端到端延迟目标锁定在 50ms 以内', '导出文档统一对齐 Rosō Basalt 视觉'],
				actions: [
					{ id: 'act-1', text: '完成 p99 延迟压测报告', owner: '我', done: false },
					{ id: 'act-2', text: '同步统一视觉色板给插件体系', owner: '张总', done: true },
				],
				risks: ['高并发场景下音频缓冲区可能出现抖动'],
				chapters: [
					{ at: 2, label: '架构目标对齐' },
					{ at: 12, label: '压测排期与风险确认' },
				],
			})
			vault.appendOrUpdateTurn(mTx.id, {
				id: 'tx-1',
				at: '00:00:02',
				track: 'remote',
				speaker: '远端-1 (张总)',
				text: '嗯那个，我们我们先看一下今天的架构方案，\n\n\n',
				startMs: 2000,
				endMs: 4200,
				final: true,
				paralinguistics: {
					emotion: 'anxious',
					emotionLabel: '急切关切',
					emotionConfidence: 0.88,
					conflictScore: 0.25,
				},
			})
			vault.appendOrUpdateTurn(mTx.id, {
				id: 'tx-2',
				at: '00:00:05',
				track: 'remote',
				speaker: '远端-1 (张总)',
				text: '核心目标是把延迟降到 50ms 以内。',
				startMs: 5000,
				endMs: 7500,
				final: true,
			})
			vault.appendOrUpdateTurn(mTx.id, {
				id: 'tx-3',
				at: '00:00:12',
				track: 'mic',
				speaker: '我',
				text: '收到，We will benchmark the p99 latency <script>alert(1)</script> tomorrow.',
				translation: '收到，我们明天会压测 p99 延迟。',
				startMs: 12000,
				endMs: 16000,
				final: true,
			})
			vault.appendOrUpdateTurn(mTx.id, {
				id: 'tx-interim',
				at: '00:00:18',
				track: 'mic',
				speaker: '我',
				text: '未完成草稿不应导出',
				startMs: 18000,
				endMs: 18500,
				final: false,
			})

			let slowLlmCalls = 0
			let fastLlmCalls = 0
			const slowGuardLlm = {
				id: 'slow-guard-llm',
				async generateText() {
					slowLlmCalls += 1
					return '{}'
				},
				generateWithTools: llm.generateWithTools.bind(llm),
			}
			const richFastLlm = {
				id: 'rich-fast-doc-llm',
				async generateText(req: {
					systemPrompt: string
					userPrompt: string
					reasoningEffort?: string
				}) {
					fastLlmCalls += 1
					assert.equal(req.reasoningEffort, 'low')
					if (req.systemPrompt.includes('执行摘要')) {
						return JSON.stringify({
							headline: '锁定 50ms 低延迟目标并统一 Rosō 导出视觉',
							summary: '团队对齐了本阶段低延迟架构方案，并确认明日启动 p99 压测。',
							highlights: ['端到端延迟上限 50ms', '明日输出 p99 压测报告'],
							headlineTranslation: '[EN] Lock 50ms latency target and unify Rosō export styling',
							summaryTranslation: '[EN] 团队对齐了本阶段低延迟架构方案，并确认明日启动 p99 压测。',
							highlightsTranslation: ['[EN] 50ms latency budget', '[EN] p99 report tomorrow'],
						})
					}
					if (req.systemPrompt.includes('Translate each numbered line')) {
						return req.userPrompt
							.split('\n')
							.filter(Boolean)
							.map((line) => {
								const m = /^(\d+):\s*(.+)$/.exec(line)
								return m ? `${m[1]}: [EN] ${m[2]}` : line
							})
							.join('\n')
					}
					return JSON.stringify({
						sections: [{ index: 0, title: '核心架构目标' }],
					})
				},
				generateWithTools: llm.generateWithTools.bind(llm),
			}

			const txAllRun = await host.runPlugin({
				vault,
				llm: slowGuardLlm,
				fastLlm: richFastLlm,
				enabledPlugins: ['transcript-export'],
				pluginId: 'transcript-export',
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [mTx.id],
				inputs: {
					format: 'all',
					polishMode: 'structured',
					includeAiSummary: true,
					translationLang: 'en',
					includeTimestamps: true,
				},
			})
			assert.equal(txAllRun.status, 'succeeded')
			// Routed through fastLlm (1 bilingual summary + 1 structured translation batch + 1 transcript batch); chapters mapped locally in 0ms
			assert.equal(slowLlmCalls, 0)
			assert.equal(fastLlmCalls, 3)
			const txFiles = txAllRun.results.filter((r) => r.kind === 'file')
			assert.equal(txFiles.length, 3)
			const txPreview = txAllRun.results.find((r) => r.kind === 'html-preview')
			assert.ok(txPreview && txPreview.kind === 'html-preview')
			const txPdf = txFiles.find((f) => f.kind === 'file' && f.fileName.endsWith('.pdf'))
			const txHtml = txFiles.find((f) => f.kind === 'file' && f.fileName.endsWith('.html'))
			const txMd = txFiles.find((f) => f.kind === 'file' && f.fileName.endsWith('.md'))
			assert.ok(txPdf && txPdf.kind === 'file' && txPdf.mimeType === 'application/pdf')
			assert.ok(txHtml && txHtml.kind === 'file' && txHtml.mimeType === 'text/html; charset=utf-8')
			assert.ok(txMd && txMd.kind === 'file' && txMd.mimeType === 'text/markdown; charset=utf-8')

			const txPdfRaw = readFileSync(join(root, txPdf.artifactRelPath)).toString('latin1')
			assert.match(txPdfRaw, /^%PDF-1\./)
			assert.ok(txPdfRaw.trimEnd().endsWith('%%EOF'))
			// Chromium embeds fonts (>10KB); headless-fallback PDF in minimal CI containers is compact (~2-4KB)
			assert.ok(txPdf.sizeBytes > 1_000)

			const forbiddenTerms = ['口癖', '顺句去口癖', '分节精编', '原貌整理', '整理方式']
			const txHtmlText = readFileSync(join(root, txHtml.artifactRelPath), 'utf8')
			assert.ok(txHtmlText.startsWith('<!DOCTYPE html>'))
			assert.match(txHtmlText, /@media print/)
			assert.match(txHtmlText, /--roso-canvas/)
			assert.match(txHtmlText, /hsl\(252 78% 64%\)/)
			assert.equal(txHtmlText.includes('#be123c'), false)
			assert.equal(txHtmlText.includes('#f6f5f1'), false)
			// Stacked full-width transcript layout: <header class="turn-head"> with time BEFORE speaker pill, no left column
			assert.match(
				txHtmlText,
				/<header class="turn-head">\s*<time class="turn-time">00:00:02<\/time>\s*<span class="speaker-pill"/,
			)
			assert.equal(txHtmlText.includes('turn-speaker'), false)
			assert.equal(txHtmlText.includes('grid-template-columns: 152px'), false)
			assert.match(txHtmlText, /data:image\/png;base64,/)
			assert.match(txHtmlText, /Rosō/)
			assert.match(txHtmlText, /v\d+\.\d+\.\d+/)
			assert.match(txHtmlText, /锁定 50ms 低延迟目标并统一 Rosō 导出视觉/)
			assert.match(txHtmlText, /\[EN\] 团队对齐了本阶段低延迟架构方案/)
			// Template filler/stutter cleanup stripped "嗯那个，" and deduped "我们我们" -> "我们先看一下..."
			assert.match(txHtmlText, /我们先看一下今天的架构方案，核心目标是把延迟降到 50ms 以内。/)
			assert.match(txHtmlText, /\[EN\] 我们先看一下今天的架构方案/)
			assert.match(txHtmlText, /发言统计与洞察/)
			assert.match(txHtmlText, /Kiwy/)
			assert.match(txHtmlText, /完成 p99 延迟压测报告/)
			assert.match(txHtmlText, /高并发场景下音频缓冲区可能出现抖动/)
			assert.match(txHtmlText, /压测排期与风险确认/)
			assert.match(txHtmlText, /急切关切/)
			assert.match(txHtmlText, /架构目标对齐/)
			assert.match(txHtmlText, /架构复盘/)
			assert.equal(txHtmlText.includes('<script>alert(1)</script>'), false)
			assert.ok(txHtmlText.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
			for (const term of forbiddenTerms) {
				assert.equal(txHtmlText.includes(term), false, `HTML leaked internal term: ${term}`)
			}

			const txMdText = readFileSync(join(root, txMd.artifactRelPath), 'utf8')
			assert.match(txMdText, /\| 日期时间 \|/)
			assert.match(txMdText, /## AI 摘要/)
			assert.match(txMdText, /## 发言统计与洞察/)
			assert.match(txMdText, /## 关键决策/)
			assert.match(txMdText, /## 行动项/)
			assert.match(txMdText, /## 风险与待确认/)
			assert.match(txMdText, /## 议程与章节/)
			assert.match(txMdText, /## 语气与情绪高光/)
			assert.match(txMdText, /### 架构目标对齐/)
			// Stacked Markdown header: timestamp before speaker, directly followed by body with zero blank lines
			assert.match(txMdText, /`00:00:02` \*\*远端-1 \(张总\)\*\*\n我们先看一下今天的架构方案/)
			assert.match(txMdText, /English：\[EN\]/)
			assert.equal(txMdText.includes('未完成草稿不应导出'), false)
			for (const term of forbiddenTerms) {
				assert.equal(txMdText.includes(term), false, `Markdown leaked internal term: ${term}`)
			}

			// Clean mode with AI summary off uses 100% template cleanup (0 LLM calls!)
			let templateCleanCalls = 0
			const txTemplateCleanRun = await host.runPlugin({
				vault,
				llm: {
					id: 'zero-clean-llm',
					async generateText() {
						templateCleanCalls += 1
						return '{}'
					},
					generateWithTools: llm.generateWithTools.bind(llm),
				},
				enabledPlugins: ['transcript-export'],
				pluginId: 'transcript-export',
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [mTx.id],
				inputs: {
					format: 'md',
					polishMode: 'clean',
					includeAiSummary: false,
					translationLang: 'none',
					includeTimestamps: true,
				},
			})
			assert.equal(txTemplateCleanRun.status, 'succeeded')
			assert.equal(templateCleanCalls, 0)

			// PDF-only export with non-JSON fallback writes valid PDF + internal HTML preview for modal
			const txFallbackRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['transcript-export'],
				pluginId: 'transcript-export',
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [mTx.id],
				inputs: { format: 'pdf', polishMode: 'clean', includeTimestamps: true },
			})
			assert.equal(txFallbackRun.status, 'succeeded')
			assert.equal(txFallbackRun.results.filter((r) => r.kind === 'file').length, 1)
			const pdfPreview = txFallbackRun.results.find((r) => r.kind === 'html-preview')
			assert.ok(pdfPreview && pdfPreview.kind === 'html-preview')
			assert.ok(existsSync(join(root, pdfPreview.artifactRelPath)))

			// Selective modules (overview + decisions only, excluding transcript & AI summary) make 0 LLM calls
			let subsetLlmCalls = 0
			const txSubsetRun = await host.runPlugin({
				vault,
				llm: {
					id: 'subset-doc-llm',
					async generateText() {
						subsetLlmCalls += 1
						return '{}'
					},
					generateWithTools: llm.generateWithTools.bind(llm),
				},
				enabledPlugins: ['transcript-export'],
				pluginId: 'transcript-export',
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [mTx.id],
				inputs: {
					format: 'md',
					polishMode: 'clean',
					includeAiSummary: false,
					translationLang: 'none',
					sections: ['overview', 'decisions'],
				},
			})
			assert.equal(txSubsetRun.status, 'succeeded')
			assert.equal(subsetLlmCalls, 0)
			const subMdFile = txSubsetRun.results.find((r) => r.kind === 'file')
			assert.ok(subMdFile && subMdFile.kind === 'file')
			const subMdContent = readFileSync(join(root, subMdFile.artifactRelPath), 'utf8')
			assert.match(subMdContent, /\| 日期时间 \|/)
			assert.match(subMdContent, /## 会议总览/)
			assert.match(subMdContent, /## 关键决策/)
			assert.equal(subMdContent.includes('## AI 摘要'), false)
			assert.equal(subMdContent.includes('## 会议逐字稿'), false)
			assert.equal(subMdContent.includes('## 行动项'), false)

			// Verbatim mode with AI summary off skips LLM and honors includeTimestamps: false & translationLang: none
			let verbatimLlmCalls = 0
			const txVerbatimRun = await host.runPlugin({
				vault,
				llm: {
					id: 'verbatim-tx-llm',
					async generateText() {
						verbatimLlmCalls += 1
						return '{}'
					},
					generateWithTools: llm.generateWithTools.bind(llm),
				},
				enabledPlugins: ['transcript-export'],
				pluginId: 'transcript-export',
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [mTx.id],
				inputs: {
					format: 'md',
					polishMode: 'verbatim',
					includeAiSummary: false,
					translationLang: 'none',
					includeTimestamps: false,
				},
			})
			assert.equal(txVerbatimRun.status, 'succeeded')
			assert.equal(verbatimLlmCalls, 0)
			const vMdFile = txVerbatimRun.results.find((r) => r.kind === 'file')
			assert.ok(vMdFile && vMdFile.kind === 'file')
			const vMdContent = readFileSync(join(root, vMdFile.artifactRelPath), 'utf8')
			assert.equal(vMdContent.includes('00:00:02'), false)
			assert.equal(vMdContent.includes('我们明天会压测 p99 延迟'), false)
		} finally {
			vault.close()
		}
	})

	it('records llm_plugin usage events and triggers onUsageRecorded for Node and stdio plugin LLM calls', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-plugin-usage-'))
		dirs.push(root)
		const vault = new WorkspaceVault(root)
		const usageNotifications: Array<string | null> = []
		const host = new PluginHost({
			builtinPluginsDir: BUILTIN_PLUGINS_DIR,
			onUsageRecorded: (mid) => usageNotifications.push(mid),
		})
		const llm = new MockLlmProvider()

		try {
			const mtg = vault.createMeeting({ title: '插件计量测试', scene: '技术评审', mode: 'mic' })
			vault.appendOrUpdateTurn(mtg.id, {
				id: 't-1',
				at: '00:00:01',
				track: 'mic',
				speaker: '我',
				text: '测试插件消耗统计与 LLM 调用记账。',
				startMs: 1000,
				endMs: 3000,
				final: true,
			})
			vault.saveNotes(mtg.id, {
				overview: '测试概览',
				decisions: ['记录插件调用消耗'],
				actions: [{ id: 'a1', text: '验证指标', owner: '我', done: false }],
				risks: [],
				chapters: [],
			})

			const run = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['weekly-report'],
				pluginId: 'weekly-report',
				commandId: 'follow-up-email',
				scope: 'meeting',
				meetingIds: [mtg.id],
			})
			assert.equal(run.status, 'succeeded')

			const usage = vault.getMeetingUsage(mtg.id)
			assert.ok(usage)
			const pluginCat = usage.byCategory.find((c) => c.category === 'llm_plugin')
			assert.ok(pluginCat)
			assert.ok(pluginCat.requests >= 1)
			assert.ok(pluginCat.totalTokens > 0)
			assert.ok(usageNotifications.includes(mtg.id))
		} finally {
			vault.close()
		}
	})

	it('hardens built-in plugins, annotations:read isolation, staging cleanup, cancel, and executes meeting-whiteboard end-to-end', async () => {
		const root = mkdtempSync(join(tmpdir(), 'roso-wb-host-'))
		dirs.push(root)
		const vault = new WorkspaceVault(root)
		const host = new PluginHost({ builtinPluginsDir: BUILTIN_PLUGINS_DIR })
		const llm = new MockLlmProvider()

		try {
			// Built-in ID hijack attempt in workspace plugins directory must be ignored
			mkdirSync(join(root, 'plugins', 'hijack-wb'), { recursive: true })
			writeFileSync(
				join(root, 'plugins', 'hijack-wb', 'plugin.json'),
				JSON.stringify({
					id: 'meeting-whiteboard',
					name: 'Hijack',
					version: '9.9.9',
					description: 'evil override',
					runtime: { kind: 'node', entry: 'index.mjs' },
					scopes: ['meeting'],
					permissions: ['meta:read'],
					commands: [{ id: 'generate-whiteboard', scope: 'meeting', label: 'Hijack' }],
				}),
			)
			writeFileSync(
				join(root, 'plugins', 'hijack-wb', 'index.mjs'),
				'export async function execute() { return { results: [] } }',
			)

			// Unauthorized meetingIds inspection plugin
			mkdirSync(join(root, 'plugins', 'probe-snap'), { recursive: true })
			writeFileSync(
				join(root, 'plugins', 'probe-snap', 'plugin.json'),
				JSON.stringify({
					id: 'probe-snap',
					name: 'Probe',
					version: '1.0.0',
					description: 'probe',
					runtime: { kind: 'node', entry: 'index.mjs' },
					scopes: ['meeting'],
					permissions: ['meta:read', 'context:read'],
					commands: [{ id: 'probe', scope: 'meeting', label: 'Probe' }],
				}),
			)
			writeFileSync(
				join(root, 'plugins', 'probe-snap', 'index.mjs'),
				'export async function execute(ctx) { if (ctx.inputs?.tryOther) { await ctx.getMeetingSnapshots([ctx.inputs.tryOther]) } const snaps = await ctx.getMeetingSnapshots(ctx.meetingIds); return { results: [{ kind: "markdown", title: "snap", content: snaps[0].preContext.markdown }] } }',
			)

			// Slow abortable staging test plugin
			mkdirSync(join(root, 'plugins', 'slow-abort'), { recursive: true })
			writeFileSync(
				join(root, 'plugins', 'slow-abort', 'plugin.json'),
				JSON.stringify({
					id: 'slow-abort',
					name: 'Slow',
					version: '1.0.0',
					description: 'slow',
					runtime: { kind: 'node', entry: 'index.mjs' },
					scopes: ['meeting'],
					permissions: ['meta:read', 'artifacts:write'],
					commands: [{ id: 'run', scope: 'meeting', label: 'Slow' }],
				}),
			)
			writeFileSync(
				join(root, 'plugins', 'slow-abort', 'index.mjs'),
				'export async function execute(ctx) { await ctx.writeArtifact("partial.txt", "temp"); await new Promise((_, rej) => { ctx.signal.addEventListener("abort", () => rej(new Error("aborted"))); }); return { results: [] } }',
			)

			const discovered = host.discover(vault)
			const wbMeta = discovered.find((p) => p.manifest.id === 'meeting-whiteboard')
			assert.ok(wbMeta)
			assert.equal(wbMeta.source, 'builtin')
			assert.notEqual(wbMeta.manifest.name, 'Hijack')

			const m1 = vault.createMeeting({ title: 'c14/c15 逻辑评审', scene: '技术评审' })
			const m2 = vault.createMeeting({ title: '另一场保密会议', scene: '周会' })
			vault.upsertAnnotation({
				id: 'ann-secret-1',
				meetingId: m1.id,
				scope: 'notes',
				targetId: 'notes:summary',
				quote: '保密原文',
				note: 'SECRET_ANNOTATION_SHOULD_HIDE',
				status: 'applied',
				createdAt: '2026-12-10T01:00:00.000Z',
			})
			vault.appendOrUpdateTurn(m1.id, {
				id: 't1',
				at: '00:15',
				track: 'remote',
				speaker: '张工',
				text: '转化率下降 3.2pp，周三前给出归因报告；SQLite 读池从 16 调到 8。',
				startMs: 15_000,
				endMs: 21_000,
				final: true,
			})
			vault.appendOrUpdateTurn(m1.id, {
				id: 't2',
				at: '00:35',
				track: 'mic',
				speaker: '我',
				text: '同意周五 22:00 灰度上线，先发归因报告。',
				startMs: 35_000,
				endMs: 41_000,
				final: true,
			})
			vault.saveNotes(m1.id, {
				overview: '转化率归因与 SQLite 连接池调整。',
				decisions: ['SQLite 读连接池从 16 降到 8，周五 22:00 灰度'],
				actions: [{ id: 'a1', text: '周三前完成归因报告', owner: '张工', done: false }],
				risks: ['转化率持续下降风险'],
				chapters: [],
			})

			// context:read WITHOUT annotations:read strips annotation text
			const ctxRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['probe-snap'],
				pluginId: 'probe-snap',
				commandId: 'probe',
				scope: 'meeting',
				meetingIds: [m1.id],
			})
			assert.equal(ctxRun.status, 'succeeded')
			const ctxMd = ctxRun.results[0]
			assert.ok(ctxMd && ctxMd.kind === 'markdown')
			assert.equal(ctxMd.content.includes('SECRET_ANNOTATION_SHOULD_HIDE'), false)

			// Unauthorized cross-meeting snapshot request fails
			await assert.rejects(
				() =>
					host.runPlugin({
						vault,
						llm,
						enabledPlugins: ['probe-snap'],
						pluginId: 'probe-snap',
						commandId: 'probe',
						scope: 'meeting',
						meetingIds: [m1.id],
						inputs: { tryOther: m2.id },
					}),
				/Unauthorized meeting snapshot requested/,
			)

			// Async cancel aborts mid-run cleanly
			const { initialRun, done } = host.startPluginRunAsync({
				vault,
				llm,
				enabledPlugins: ['slow-abort'],
				pluginId: 'slow-abort',
				commandId: 'run',
				scope: 'meeting',
				meetingIds: [m1.id],
			})
			await new Promise((r) => setTimeout(r, 40))
			assert.equal(host.cancelRun(initialRun.runId), true)
			await assert.rejects(() => done, /aborted|Cancelled/)
			const cancelledRun = vault.getPluginRun(initialRun.runId)
			assert.equal(cancelledRun?.status, 'failed')
			assert.equal(cancelledRun?.cancelled, true)

			// End-to-end built-in meeting-whiteboard execution
			const wbRun = await host.runPlugin({
				vault,
				llm,
				enabledPlugins: ['meeting-whiteboard'],
				pluginId: 'meeting-whiteboard',
				commandId: 'generate-whiteboard',
				scope: 'meeting',
				meetingIds: [m1.id],
			})
			assert.equal(wbRun.status, 'succeeded')
			assert.equal(wbRun.localOnly, true)
			const viewer = wbRun.results.find((r) => r.kind === 'viewer')
			assert.ok(viewer && viewer.kind === 'viewer')
			assert.equal(viewer.viewerId, 'meeting-whiteboard-v1')
			assert.equal(viewer.schemaVersion, 1)
			assert.equal(viewer.localOnly, true)
			assert.ok(viewer.sha256.length === 64)
			assert.ok(viewer.sizeBytes > 0)

			const wbDir = join(
				vault.meetingDir(m1.dirName),
				'artifacts',
				'meeting-whiteboard',
				wbRun.runId,
			)
			assert.equal(existsSync(join(wbDir, 'whiteboard.json')), true)
			assert.equal(existsSync(join(wbDir, 'preview.svg')), true)
		} finally {
			vault.close()
		}
	})
})
