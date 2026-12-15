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

			// Seed transcript turns (consecutive same-speaker turns + second speaker + translation + XSS test)
			const mTx = vault.createMeeting({ title: '逐字稿排版 <test>', scene: '技术评审' })
			const tagTx = vault.createTag({ name: '架构复盘', color: 'blue' })
			vault.updateMeetingMeta(mTx.id, { tagIds: [tagTx.id] })
			vault.appendOrUpdateTurn(mTx.id, {
				id: 'tx-1',
				at: '00:00:02',
				track: 'remote',
				speaker: '远端-1 (张总)',
				text: '嗯那个我们先看一下今天的架构方案，',
				startMs: 2000,
				endMs: 4200,
				final: true,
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

			let structuredCalls = 0
			const structuredLlm = {
				id: 'structured-tx-llm',
				async generateText() {
					structuredCalls += 1
					return JSON.stringify({
						entries: [
							{
								section: '核心架构目标',
								speaker: '远端-1 (张总)',
								at: '00:00:02',
								text: '我们先看一下今天的架构方案，核心目标是把延迟降到 50ms 以内。',
							},
							{
								section: '',
								speaker: '我',
								at: '00:00:12',
								text: '收到，We will benchmark the p99 latency <script>alert(1)</script> tomorrow.',
							},
						],
					})
				},
				generateWithTools: llm.generateWithTools.bind(llm),
			}

			const txAllRun = await host.runPlugin({
				vault,
				llm: structuredLlm,
				enabledPlugins: ['transcript-export'],
				pluginId: 'transcript-export',
				commandId: 'export-transcript',
				scope: 'meeting',
				meetingIds: [mTx.id],
				inputs: { format: 'all', polishMode: 'structured', includeTimestamps: true },
			})
			assert.equal(txAllRun.status, 'succeeded')
			assert.equal(structuredCalls, 1)
			const txFiles = txAllRun.results.filter((r) => r.kind === 'file')
			assert.equal(txFiles.length, 3)
			const txPdf = txFiles.find((f) => f.kind === 'file' && f.fileName.endsWith('.pdf'))
			const txHtml = txFiles.find((f) => f.kind === 'file' && f.fileName.endsWith('.html'))
			const txMd = txFiles.find((f) => f.kind === 'file' && f.fileName.endsWith('.md'))
			assert.ok(txPdf && txPdf.kind === 'file' && txPdf.mimeType === 'application/pdf')
			assert.ok(txHtml && txHtml.kind === 'file' && txHtml.mimeType === 'text/html; charset=utf-8')
			assert.ok(txMd && txMd.kind === 'file' && txMd.mimeType === 'text/markdown; charset=utf-8')

			const txPdfRaw = readFileSync(join(root, txPdf.artifactRelPath)).toString('latin1')
			assert.match(txPdfRaw, /^%PDF-1\./)
			assert.ok(txPdfRaw.trimEnd().endsWith('%%EOF'))
			assert.ok(txPdf.sizeBytes > 10_000)

			const forbiddenTerms = ['口癖', '顺句去口癖', '分节精编', '原貌整理', '整理方式']
			const txHtmlText = readFileSync(join(root, txHtml.artifactRelPath), 'utf8')
			assert.ok(txHtmlText.startsWith('<!DOCTYPE html>'))
			assert.match(txHtmlText, /@media print/)
			assert.match(txHtmlText, /核心架构目标/)
			assert.match(txHtmlText, /架构复盘/)
			assert.equal(txHtmlText.includes('<script>alert(1)</script>'), false)
			assert.ok(txHtmlText.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
			for (const term of forbiddenTerms) {
				assert.equal(txHtmlText.includes(term), false, `HTML leaked internal term: ${term}`)
			}

			const txMdText = readFileSync(join(root, txMd.artifactRelPath), 'utf8')
			assert.match(txMdText, /\| 日期时间 \|/)
			assert.match(txMdText, /### 核心架构目标/)
			assert.match(txMdText, /\*\*远端-1 \(张总\)\*\* · `00:00:02`/)
			assert.equal(txMdText.includes('未完成草稿不应导出'), false)
			for (const term of forbiddenTerms) {
				assert.equal(txMdText.includes(term), false, `Markdown leaked internal term: ${term}`)
			}

			// Non-JSON LLM response falls back gracefully to merged verbatim turns and writes valid PDF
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
			assert.ok(txFallbackRun.results.some((r) => r.kind === 'file'))

			// Verbatim mode skips LLM and honors includeTimestamps: false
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
				inputs: { format: 'md', polishMode: 'verbatim', includeTimestamps: false },
			})
			assert.equal(txVerbatimRun.status, 'succeeded')
			assert.equal(verbatimLlmCalls, 0)
			const vMdFile = txVerbatimRun.results.find((r) => r.kind === 'file')
			assert.ok(vMdFile && vMdFile.kind === 'file')
			const vMdContent = readFileSync(join(root, vMdFile.artifactRelPath), 'utf8')
			assert.equal(vMdContent.includes('00:00:02'), false)
		} finally {
			vault.close()
		}
	})
})
