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
		} finally {
			vault.close()
		}
	})
})
