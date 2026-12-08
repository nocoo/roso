import { Button, Input, RadioGroup, SegmentedControl, Switch, Toolbar, ToolbarTitle } from 'glisse'
import { Check, FolderOpen, KeyRound, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import type {
	AppSettings,
	PluginManifest,
	PublicAppSettings,
	ReasoningEffort,
	TranslationSettings,
} from '../../shared/types.ts'
import { Chip, FieldSelect, Panel } from '../components/ui.tsx'

const SECTIONS = [
	{ id: 'workspace', label: '工作区' },
	{ id: 'llm', label: '语言模型' },
	{ id: 'stt', label: '语音转录' },
	{ id: 'translation', label: '翻译' },
	{ id: 'glossary', label: '热词表' },
	{ id: 'plugins', label: '插件' },
	{ id: 'appearance', label: '外观' },
]

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
	return (
		<div className="set-row">
			<div className="set-label">
				<span>{label}</span>
				{hint ? <small>{hint}</small> : null}
			</div>
			<div className="set-control">{children}</div>
		</div>
	)
}

function TestButton({
	target,
	onTest,
	notify,
}: {
	target: 'llm' | 'stt'
	onTest: (target: 'llm' | 'stt') => Promise<{ ok: boolean; latencyMs: number; message: string }>
	notify: (text: string) => void
}) {
	const [status, setStatus] = useState<'idle' | 'testing' | 'ok' | 'err'>('idle')
	return (
		<Button
			size="md"
			loading={status === 'testing'}
			icon={status === 'ok' ? <Check /> : undefined}
			onClick={() => {
				setStatus('testing')
				void onTest(target).then((res) => {
					setStatus(res.ok ? 'ok' : 'err')
					notify(`${res.message} (${res.latencyMs} ms)`)
				})
			}}
		>
			{status === 'ok' ? '连接正常' : status === 'err' ? '重试连接' : '测试连接'}
		</Button>
	)
}

export function SettingsView({
	settings,
	glossary,
	plugins,
	theme,
	onThemeChange,
	onSaveSettings,
	onTestConnection,
	onSaveGlossary,
	onRebuildIndex,
	notify,
}: {
	settings: PublicAppSettings | null
	glossary: string[]
	plugins: Array<PluginManifest & { enabled: boolean }>
	theme: 'light' | 'dark'
	onThemeChange: (theme: 'light' | 'dark') => void
	onSaveSettings: (patch: {
		workspaceRootDir?: string
		theme?: 'light' | 'dark'
		llm?: Partial<AppSettings['llm']>
		stt?: Partial<AppSettings['stt']>
		translation?: Partial<AppSettings['translation']>
		enabledPlugins?: string[]
	}) => Promise<PublicAppSettings>
	onTestConnection: (
		target: 'llm' | 'stt',
	) => Promise<{ ok: boolean; latencyMs: number; message: string }>
	onSaveGlossary: (terms: string[]) => Promise<string[]>
	onRebuildIndex: () => Promise<{ rebuiltMeetings: number }>
	notify: (text: string) => void
}) {
	const [active, setActive] = useState('workspace')
	const [workspaceRootDir, setWorkspaceRootDir] = useState(settings?.workspaceRootDir ?? '')
	const [baseUrl, setBaseUrl] = useState(settings?.llm.baseUrl ?? 'http://127.0.0.1:3425/v1')
	const [model, setModel] = useState(settings?.llm.model ?? 'group/workflow')
	const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
		settings?.llm.reasoningEffort ?? 'medium',
	)
	const [editingKey, setEditingKey] = useState(false)
	const [apiKeyDraft, setApiKeyDraft] = useState('')

	const [sttProvider, setSttProvider] = useState<'mai' | 'mock'>(settings?.stt.provider ?? 'mai')
	const [maiHost, setMaiHost] = useState(settings?.stt.maiHost ?? '')
	const [azureTenantId, setAzureTenantId] = useState(settings?.stt.azureTenantId ?? '')
	const [streamingDeployment, setStreamingDeployment] = useState(
		settings?.stt.streamingDeployment ?? 'mai-transcribe-2-streaming',
	)
	const [fastModel, setFastModel] = useState(settings?.stt.fastModel ?? 'MAI-Transcribe-2.5')

	const [transEnabled, setTransEnabled] = useState(settings?.translation.enabled ?? false)
	const [transLang, setTransLang] = useState<TranslationSettings['targetLang']>(
		settings?.translation.targetLang ?? 'zh',
	)
	const [transScope, setTransScope] = useState<TranslationSettings['scope']>(
		settings?.translation.scope ?? 'auto',
	)
	const [termDraft, setTermDraft] = useState('')
	const [saving, setSaving] = useState(false)

	useEffect(() => {
		if (!settings) return
		setWorkspaceRootDir(settings.workspaceRootDir)
		setBaseUrl(settings.llm.baseUrl)
		setModel(settings.llm.model)
		setReasoningEffort(settings.llm.reasoningEffort)
		setSttProvider(settings.stt.provider)
		setMaiHost(settings.stt.maiHost)
		setAzureTenantId(settings.stt.azureTenantId)
		setStreamingDeployment(settings.stt.streamingDeployment)
		setFastModel(settings.stt.fastModel)
		setTransEnabled(settings.translation.enabled)
		setTransLang(settings.translation.targetLang)
		setTransScope(settings.translation.scope)
	}, [settings])

	const jump = (id: string) => {
		setActive(id)
		document.getElementById(`set-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
	}

	const handleSave = async () => {
		setSaving(true)
		try {
			await onSaveSettings({
				workspaceRootDir,
				theme,
				llm: {
					baseUrl,
					model,
					reasoningEffort,
					...(editingKey ? { apiKey: apiKeyDraft } : {}),
				},
				stt: {
					provider: sttProvider,
					maiHost,
					azureTenantId,
					streamingDeployment,
					fastModel,
				},
				translation: {
					enabled: transEnabled,
					targetLang: transLang,
					scope: transScope,
				},
			})
			setEditingKey(false)
			setApiKeyDraft('')
			notify('设置已写入 app.sqlite')
		} finally {
			setSaving(false)
		}
	}

	return (
		<div className="settings">
			<Toolbar
				aria-label="设置"
				className="page-bar"
				items={[
					<ToolbarTitle
						key="t"
						title="设置"
						subtitle="保存到 ~/.roso/app.sqlite · .env 仅作首次默认值"
					/>,
					'spacer',
					<Button key="s" variant="filled" loading={saving} onClick={() => void handleSave()}>
						保存
					</Button>,
				]}
			/>
			<Panel className="settings-panel">
				<div className="settings-body">
					<nav className="settings-nav" aria-label="设置分区">
						{SECTIONS.map((section) => (
							<button
								key={section.id}
								type="button"
								className={active === section.id ? 'active' : ''}
								onClick={() => jump(section.id)}
							>
								{section.label}
							</button>
						))}
					</nav>
					<div
						className="scroll settings-scroll"
						onScroll={(event) => {
							const top = event.currentTarget.getBoundingClientRect().top
							const current = SECTIONS.findLast((section) => {
								const element = document.getElementById(`set-${section.id}`)
								return element ? element.getBoundingClientRect().top - top < 80 : false
							})
							if (current) setActive(current.id)
						}}
					>
						<section id="set-workspace" className="set-group">
							<h3>工作区</h3>
							<Row label="工作区目录" hint="会议音频、Markdown 与插件产物落盘位置">
								<Input
									size="md"
									aria-label="工作区目录"
									value={workspaceRootDir}
									onValueChange={setWorkspaceRootDir}
									className="mono-input"
									trailing={<FolderOpen strokeWidth={1.75} />}
								/>
							</Row>
							<Row label="索引" hint="roso.sqlite · FTS5">
								<span className="dim">
									{settings?.stats.meetingCount ?? 0} 场会议 · {settings?.stats.turnCount ?? 0}{' '}
									条转录
								</span>
								<Button
									size="md"
									onClick={() =>
										void onRebuildIndex().then((r) =>
											notify(`已从 Markdown 重建 ${r.rebuiltMeetings} 场会议索引`),
										)
									}
								>
									从文件重建
								</Button>
							</Row>
						</section>

						<section id="set-llm" className="set-group">
							<h3>语言模型</h3>
							<Row label="Base URL" hint="Magpie / OpenAI 兼容网关">
								<Input
									size="md"
									aria-label="Base URL"
									value={baseUrl}
									onValueChange={setBaseUrl}
									className="mono-input"
								/>
							</Row>
							<Row label="模型" hint="周期整理、批注修订、Copilot 共享前缀缓存">
								<Input
									size="md"
									aria-label="模型"
									value={model}
									onValueChange={setModel}
									className="mono-input"
								/>
							</Row>
							<Row label="推理强度">
								<SegmentedControl
									aria-label="推理强度"
									size="md"
									value={reasoningEffort}
									onValueChange={(v) => setReasoningEffort(v as ReasoningEffort)}
									items={[
										{ value: 'low', label: '低' },
										{ value: 'medium', label: '中' },
										{ value: 'high', label: '高' },
									]}
								/>
							</Row>
							<Row label="网关凭证" hint="仅返回 hasApiKey，不向前端回传明文">
								{editingKey ? (
									<Input
										size="md"
										aria-label="网关凭证"
										placeholder="输入新的 Bearer Token"
										value={apiKeyDraft}
										onValueChange={setApiKeyDraft}
										className="mono-input"
									/>
								) : (
									<span className="secret">
										<KeyRound strokeWidth={1.75} />
										{settings?.llm.hasApiKey ? '已保存 · ••••••••' : '未配置'}
									</span>
								)}
								<Button size="md" onClick={() => setEditingKey(!editingKey)}>
									{editingKey ? '取消' : '替换'}
								</Button>
								<TestButton target="llm" onTest={onTestConnection} notify={notify} />
							</Row>
						</section>

						<section id="set-stt" className="set-group">
							<h3>语音转录</h3>
							<Row label="Provider" hint="无密钥 Entra ID (az login) 双擎架构">
								<FieldSelect
									aria-label="STT Provider"
									size="md"
									value={sttProvider}
									onValueChange={(v) => setSttProvider(v as 'mai' | 'mock')}
									items={[
										{
											value: 'mai',
											label: 'Azure AI Foundry · MAI-2-Streaming + MAI-2.5',
										},
										{ value: 'mock', label: '本地模拟引擎 (Mock / 离线自测)' },
									]}
								/>
							</Row>
							<Row label="Resource Host" hint="仅允许 *.services.ai.azure.com 等合法域名">
								<Input
									size="md"
									aria-label="Resource Host"
									placeholder="example.services.ai.azure.com"
									value={maiHost}
									onValueChange={setMaiHost}
									className="mono-input"
								/>
							</Row>
							<Row label="Entra Tenant ID" hint="可选 · 透传给 az account get-access-token">
								<Input
									size="md"
									aria-label="Entra Tenant ID"
									placeholder="可选租户 GUID"
									value={azureTenantId}
									onValueChange={setAzureTenantId}
									className="mono-input"
								/>
							</Row>
							<Row label="流式与校准模型" hint="会中 Realtime WS + 会后 2.5 说话人分离">
								<Input
									size="md"
									aria-label="Streaming Deployment"
									value={streamingDeployment}
									onValueChange={setStreamingDeployment}
									className="mono-input"
								/>
								<Input
									size="md"
									aria-label="Fast Model"
									value={fastModel}
									onValueChange={setFastModel}
									className="mono-input"
								/>
								<TestButton target="stt" onTest={onTestConnection} notify={notify} />
							</Row>
						</section>

						<section id="set-translation" className="set-group">
							<h3>翻译</h3>
							<Row label="新会议默认开启" hint="默认关闭，会中可在顶部栏随时切换">
								<Switch
									aria-label="默认开启翻译"
									checked={transEnabled}
									onCheckedChange={setTransEnabled}
								/>
							</Row>
							<Row label="目标语言">
								<FieldSelect
									aria-label="目标语言"
									size="md"
									value={transLang}
									onValueChange={(v) => setTransLang(v as TranslationSettings['targetLang'])}
									items={[
										{ value: 'zh', label: '简体中文' },
										{ value: 'en', label: 'English' },
										{ value: 'ja', label: '日本語' },
									]}
								/>
							</Row>
							<Row label="翻译范围">
								<RadioGroup
									aria-label="翻译范围"
									orientation="horizontal"
									value={transScope}
									onValueChange={(v) => setTransScope(v as TranslationSettings['scope'])}
									items={[
										{ value: 'remote', label: '仅远端' },
										{ value: 'all', label: '全部' },
										{ value: 'auto', label: '跳过同语种' },
									]}
								/>
							</Row>
						</section>

						<section id="set-glossary" className="set-group">
							<h3>热词表</h3>
							<Row label="glossary.md" hint="点击词条可移除 · 转录热词与术语高亮共用">
								<div className="terms">
									{glossary.map((item) => (
										<button
											key={item}
											type="button"
											className="term-chip"
											title="移除"
											onClick={() =>
												void onSaveGlossary(glossary.filter((entry) => entry !== item)).then(() =>
													notify(`已移除热词「${item}」`),
												)
											}
										>
											{item}
										</button>
									))}
								</div>
							</Row>
							<Row label="添加">
								<form
									className="inline"
									onSubmit={(event) => {
										event.preventDefault()
										const clean = termDraft.trim()
										if (clean && !glossary.includes(clean)) {
											void onSaveGlossary([...glossary, clean]).then(() =>
												notify(`已添加热词「${clean}」`),
											)
										}
										setTermDraft('')
									}}
								>
									<Input
										aria-label="新热词"
										size="md"
										placeholder="人名或专有名词"
										value={termDraft}
										onValueChange={setTermDraft}
									/>
									<Button size="md" type="submit" icon={<Plus />} aria-label="添加热词" />
								</form>
							</Row>
						</section>

						<section id="set-plugins" className="set-group">
							<h3>插件</h3>
							{plugins.map((plugin) => (
								<div key={plugin.id} className="plugin-row">
									<div className="plugin-info">
										<div className="plugin-name">
											<b>{plugin.name}</b>
											<Chip tone="mute">
												{plugin.runtime.kind === 'stdio'
													? `stdio · ${plugin.runtime.command}`
													: 'node · ESM'}
											</Chip>
											{plugin.scopes.map((scope) => (
												<Chip key={scope}>{scope === 'meeting' ? '单场' : '跨会议'}</Chip>
											))}
										</div>
										<p>{plugin.description}</p>
										<div className="perms">
											{plugin.permissions.map((permission) => (
												<code
													key={permission}
													className={
														permission === 'network:external' || permission === 'audio:read'
															? 'risky'
															: ''
													}
												>
													{permission}
												</code>
											))}
										</div>
									</div>
									<Switch
										aria-label={`启用 ${plugin.name}`}
										checked={plugin.enabled}
										onCheckedChange={(enabled) => {
											const currentIds = plugins.filter((p) => p.enabled).map((p) => p.id)
											const nextIds = enabled
												? [...new Set([...currentIds, plugin.id])]
												: currentIds.filter((id) => id !== plugin.id)
											void onSaveSettings({ enabledPlugins: nextIds }).then(() =>
												notify(`${plugin.name} 已${enabled ? '启用' : '停用'}`),
											)
										}}
									/>
								</div>
							))}
						</section>

						<section id="set-appearance" className="set-group">
							<h3>外观</h3>
							<Row label="主题">
								<SegmentedControl
									aria-label="主题"
									size="md"
									value={theme}
									onValueChange={(value) => {
										const next = value as 'light' | 'dark'
										onThemeChange(next)
										void onSaveSettings({ theme: next })
									}}
									items={[
										{ value: 'light', label: '浅色' },
										{ value: 'dark', label: '深色' },
									]}
								/>
							</Row>
						</section>
					</div>
				</div>
			</Panel>
		</div>
	)
}
