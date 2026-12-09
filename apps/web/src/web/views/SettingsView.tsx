import {
	Badge,
	Button,
	Field,
	Input,
	LayerCard,
	SegmentControl,
	Separator,
	Switch,
	Text,
} from '@nocoo/basalt'
import { InputGroup } from '@nocoo/basalt/components/input-group'
import { PageHeader } from '@nocoo/basalt/components/page-header'
import { Radio, RadioGroup } from '@nocoo/basalt/components/radio'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { SensitiveInput } from '@nocoo/basalt/components/sensitive-input'
import { TableOfContents, TableOfContentsItem } from '@nocoo/basalt/components/table-of-contents'
import { Check, FolderOpen, KeyRound, Plus, ShieldCheck } from '@nocoo/basalt/icons'
import { useEffect, useState } from 'react'
import type {
	AppSettings,
	AudioIntelHealth,
	AudioIntelProfile,
	PluginManifest,
	PublicAppSettings,
	ReasoningEffort,
	SttProviderType,
	TranslationSettings,
} from '../../shared/types.ts'

const SECTIONS = [
	{ id: 'workspace', label: '工作区' },
	{ id: 'llm', label: '语言模型' },
	{ id: 'stt', label: '语音转录' },
	{ id: 'audio-intel', label: '本地音频智能' },
	{ id: 'translation', label: '翻译' },
	{ id: 'glossary', label: '热词表' },
	{ id: 'plugins', label: '插件' },
	{ id: 'appearance', label: '外观' },
]

type ConnectionTestTarget = 'llm' | 'translationLlm' | 'stt' | 'audioIntel'

function TestButton({
	target,
	onTest,
	notify,
}: {
	target: ConnectionTestTarget
	onTest: (
		target: ConnectionTestTarget,
	) => Promise<{ ok: boolean; latencyMs: number; message: string }>
	notify: (text: string) => void
}) {
	const [status, setStatus] = useState<'idle' | 'testing' | 'ok' | 'err'>('idle')
	return (
		<Button
			variant="outline"
			loading={status === 'testing'}
			icon={status === 'ok' ? <Check /> : undefined}
			className="shrink-0 whitespace-nowrap"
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
	audioIntelHealth = null,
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
	audioIntelHealth?: AudioIntelHealth | null
	glossary: string[]
	plugins: Array<PluginManifest & { enabled: boolean }>
	theme: 'light' | 'dark'
	onThemeChange: (theme: 'light' | 'dark') => void
	onSaveSettings: (patch: {
		workspaceRootDir?: string
		theme?: 'light' | 'dark'
		llm?: Partial<AppSettings['llm']>
		translationLlm?: Partial<AppSettings['translationLlm']>
		stt?: Partial<AppSettings['stt']>
		audioIntel?: Partial<AppSettings['audioIntel']>
		translation?: Partial<AppSettings['translation']>
		enabledPlugins?: string[]
	}) => Promise<PublicAppSettings>
	onTestConnection: (
		target: ConnectionTestTarget,
	) => Promise<{ ok: boolean; latencyMs: number; message: string }>
	onSaveGlossary: (terms: string[]) => Promise<string[]>
	onRebuildIndex: () => Promise<{ rebuiltMeetings: number }>
	notify: (text: string) => void
}) {
	const [workspaceRootDir, setWorkspaceRootDir] = useState(settings?.workspaceRootDir ?? '')
	const [baseUrl, setBaseUrl] = useState(settings?.llm.baseUrl ?? 'http://127.0.0.1:3425/v1')
	const [model, setModel] = useState(settings?.llm.model ?? 'group/workflow')
	const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
		settings?.llm.reasoningEffort ?? 'medium',
	)
	const [editingKey, setEditingKey] = useState(false)
	const [apiKeyDraft, setApiKeyDraft] = useState('')

	const [sttProvider, setSttProvider] = useState<SttProviderType>(
		settings?.stt.provider ?? 'gemini',
	)
	const [sttBaseUrl, setSttBaseUrl] = useState(
		settings?.stt.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta',
	)
	const [editingSttKey, setEditingSttKey] = useState(false)
	const [sttApiKeyDraft, setSttApiKeyDraft] = useState('')
	const [streamingModel, setStreamingModel] = useState(
		settings?.stt.streamingModel ?? 'gemini-3.5-transcribe-live',
	)
	const [batchModel, setBatchModel] = useState(settings?.stt.batchModel ?? 'gemini-3.5-transcribe')
	const [maiHost, setMaiHost] = useState(settings?.stt.maiHost ?? '')
	const [azureTenantId, setAzureTenantId] = useState(settings?.stt.azureTenantId ?? '')
	const [maiStreamingDeployment, setMaiStreamingDeployment] = useState(
		settings?.stt.maiStreamingDeployment ?? 'mai-transcribe-2-streaming',
	)
	const [maiFastModel, setMaiFastModel] = useState(
		settings?.stt.maiFastModel ?? 'MAI-Transcribe-2.5',
	)

	const [audioIntelEnabled, setAudioIntelEnabled] = useState(settings?.audioIntel.enabled ?? false)
	const [audioIntelProfile, setAudioIntelProfile] = useState<AudioIntelProfile>(
		settings?.audioIntel.profile && settings.audioIntel.profile !== 'off'
			? settings.audioIntel.profile
			: 'full',
	)
	const [audioIntelSidecarUrl, setAudioIntelSidecarUrl] = useState(
		settings?.audioIntel.sidecarUrl ?? 'http://127.0.0.1:57068',
	)
	const [audioIntelDiarModel, setAudioIntelDiarModel] = useState(
		settings?.audioIntel.diarizationModel ?? 'mlx-community/Nemotron-3-Diarization-8bit',
	)
	const [audioIntelIdleMin, setAudioIntelIdleMin] = useState(
		String(Math.round((settings?.audioIntel.idleUnloadSec ?? 600) / 60)),
	)

	const [transEnabled, setTransEnabled] = useState(settings?.translation.enabled ?? false)
	const [transLang, setTransLang] = useState<TranslationSettings['targetLang']>(
		settings?.translation.targetLang ?? 'zh',
	)
	const [transScope, setTransScope] = useState<TranslationSettings['scope']>(
		settings?.translation.scope ?? 'auto',
	)
	const [transBaseUrl, setTransBaseUrl] = useState(
		settings?.translationLlm.baseUrl ?? 'http://127.0.0.1:3425/v1',
	)
	const [transModel, setTransModel] = useState(settings?.translationLlm.model ?? 'group/coding')
	const [transReasoningEffort, setTransReasoningEffort] = useState<ReasoningEffort>(
		settings?.translationLlm.reasoningEffort ?? 'low',
	)
	const [editingTransKey, setEditingTransKey] = useState(false)
	const [transApiKeyDraft, setTransApiKeyDraft] = useState('')
	const [termDraft, setTermDraft] = useState('')
	const [saving, setSaving] = useState(false)

	useEffect(() => {
		if (!settings) return
		setWorkspaceRootDir(settings.workspaceRootDir)
		setBaseUrl(settings.llm.baseUrl)
		setModel(settings.llm.model)
		setReasoningEffort(settings.llm.reasoningEffort)
		setTransBaseUrl(settings.translationLlm.baseUrl)
		setTransModel(settings.translationLlm.model)
		setTransReasoningEffort(settings.translationLlm.reasoningEffort)
		setSttProvider(settings.stt.provider)
		setSttBaseUrl(settings.stt.baseUrl)
		setStreamingModel(settings.stt.streamingModel)
		setBatchModel(settings.stt.batchModel)
		setMaiHost(settings.stt.maiHost)
		setAzureTenantId(settings.stt.azureTenantId)
		setMaiStreamingDeployment(settings.stt.maiStreamingDeployment)
		setMaiFastModel(settings.stt.maiFastModel)
		setAudioIntelEnabled(settings.audioIntel.enabled)
		setAudioIntelProfile(
			settings.audioIntel.profile && settings.audioIntel.profile !== 'off'
				? settings.audioIntel.profile
				: 'full',
		)
		setAudioIntelSidecarUrl(settings.audioIntel.sidecarUrl)
		setAudioIntelDiarModel(settings.audioIntel.diarizationModel)
		setAudioIntelIdleMin(String(Math.round(settings.audioIntel.idleUnloadSec / 60)))
		setTransEnabled(settings.translation.enabled)
		setTransLang(settings.translation.targetLang)
		setTransScope(settings.translation.scope)
	}, [settings])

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
				translationLlm: {
					baseUrl: transBaseUrl,
					model: transModel,
					reasoningEffort: transReasoningEffort,
					...(editingTransKey ? { apiKey: transApiKeyDraft } : {}),
				},
				stt: {
					provider: sttProvider,
					baseUrl: sttBaseUrl,
					...(editingSttKey ? { apiKey: sttApiKeyDraft } : {}),
					streamingModel,
					batchModel,
					maiHost,
					azureTenantId,
					maiStreamingDeployment,
					maiFastModel,
				},
				audioIntel: {
					enabled: audioIntelEnabled,
					profile: audioIntelProfile,
					sidecarUrl: audioIntelSidecarUrl,
					diarizationModel: audioIntelDiarModel,
					idleUnloadSec: Math.max(0, (Number.parseInt(audioIntelIdleMin, 10) || 0) * 60),
				},
				translation: {
					enabled: transEnabled,
					targetLang: transLang,
					scope: transScope,
				},
			})
			setEditingKey(false)
			setApiKeyDraft('')
			setEditingSttKey(false)
			setSttApiKeyDraft('')
			setEditingTransKey(false)
			setTransApiKeyDraft('')
			notify('设置已写入 app.sqlite')
		} finally {
			setSaving(false)
		}
	}

	const hasChanges = Boolean(
		settings &&
			(workspaceRootDir !== settings.workspaceRootDir ||
				baseUrl !== settings.llm.baseUrl ||
				model !== settings.llm.model ||
				reasoningEffort !== settings.llm.reasoningEffort ||
				(editingKey && apiKeyDraft.trim().length > 0) ||
				sttProvider !== settings.stt.provider ||
				sttBaseUrl !== settings.stt.baseUrl ||
				(editingSttKey && sttApiKeyDraft.trim().length > 0) ||
				streamingModel !== settings.stt.streamingModel ||
				batchModel !== settings.stt.batchModel ||
				maiHost !== settings.stt.maiHost ||
				azureTenantId !== settings.stt.azureTenantId ||
				maiStreamingDeployment !== settings.stt.maiStreamingDeployment ||
				maiFastModel !== settings.stt.maiFastModel ||
				audioIntelEnabled !== settings.audioIntel.enabled ||
				audioIntelProfile !==
					(settings.audioIntel.profile && settings.audioIntel.profile !== 'off'
						? settings.audioIntel.profile
						: 'full') ||
				audioIntelSidecarUrl !== settings.audioIntel.sidecarUrl ||
				audioIntelDiarModel !== settings.audioIntel.diarizationModel ||
				Math.max(0, (Number.parseInt(audioIntelIdleMin, 10) || 0) * 60) !==
					settings.audioIntel.idleUnloadSec ||
				transEnabled !== settings.translation.enabled ||
				transLang !== settings.translation.targetLang ||
				transScope !== settings.translation.scope ||
				transBaseUrl !== settings.translationLlm.baseUrl ||
				transModel !== settings.translationLlm.model ||
				transReasoningEffort !== settings.translationLlm.reasoningEffort ||
				(editingTransKey && transApiKeyDraft.trim().length > 0)),
	)

	return (
		<div className="flex w-full flex-col gap-basalt-layout md:min-h-0 md:flex-1">
			<div className="sticky top-0 z-20 -mx-basalt-layout border-b border-basalt-border/60 bg-basalt-card/90 px-basalt-layout py-basalt-space-md backdrop-blur-md md:static md:mx-0 md:shrink-0 md:bg-transparent md:px-0 md:pt-0 md:pb-basalt-layout md:backdrop-blur-none">
				<div className="w-full max-w-5xl">
					<PageHeader
						title="设置"
						description="保存到 ~/.roso/app.sqlite · .env 仅作首次默认值"
						actions={
							<div className="flex items-center gap-basalt-space-sm">
								{hasChanges ? (
									<Badge tone="warning" variant="soft">
										未保存
									</Badge>
								) : null}
								<Button
									loading={saving}
									className="shrink-0 whitespace-nowrap"
									onClick={() => void handleSave()}
								>
									保存
								</Button>
							</div>
						}
					/>
				</div>
			</div>

			<div className="md:-mx-2 md:min-h-0 md:flex-1 md:overflow-y-auto md:px-2 md:pt-1">
				<div className="grid w-full max-w-5xl items-start gap-basalt-layout-lg pb-basalt-layout-lg xl:grid-cols-[minmax(0,1fr)_200px]">
					<div className="min-w-0 space-y-basalt-layout-lg">
						<section id="set-workspace">
							<SectionRule title="工作区" hint="本地音频、Markdown 与 SQLite 索引位置">
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<Field label="工作区目录" hint="会议音频、Markdown 与插件产物落盘位置">
											<InputGroup>
												<InputGroup.Addon>
													<FolderOpen />
												</InputGroup.Addon>
												<InputGroup.Input
													aria-label="工作区目录"
													value={workspaceRootDir}
													onChange={(e) => setWorkspaceRootDir(e.target.value)}
													className="font-basalt-mono"
												/>
											</InputGroup>
										</Field>

										<Separator />

										<div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
											<div className="space-y-basalt-space-xs">
												<Text size="md" bold>
													索引
												</Text>
												<Text size="sm" tone="muted" className="tabular-nums">
													roso.sqlite · FTS5 · {settings?.stats.meetingCount ?? 0} 场会议 ·{' '}
													{settings?.stats.turnCount ?? 0} 条转录
												</Text>
											</div>
											<Button
												variant="outline"
												className="shrink-0 whitespace-nowrap"
												onClick={() =>
													void onRebuildIndex().then((r) =>
														notify(`已从 Markdown 重建 ${r.rebuiltMeetings} 场会议索引`),
													)
												}
											>
												从文件重建
											</Button>
										</div>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-llm">
							<SectionRule title="语言模型" hint="Magpie / OpenAI 兼容网关">
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<Field label="Base URL" hint="Magpie / OpenAI 兼容网关">
											<Input
												aria-label="Base URL"
												value={baseUrl}
												onChange={(e) => setBaseUrl(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field label="模型" hint="周期整理、批注修订、Copilot 共享前缀缓存">
											<Input
												aria-label="模型"
												value={model}
												onChange={(e) => setModel(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field label="推理强度">
											<SegmentControl
												aria-label="推理强度"
												value={reasoningEffort}
												onValueChange={(v) => setReasoningEffort(v as ReasoningEffort)}
												options={[
													{ value: 'low', label: '低' },
													{ value: 'medium', label: '中' },
													{ value: 'high', label: '高' },
												]}
											/>
										</Field>

										<Separator />

										<Field label="网关凭证" hint="仅返回 hasApiKey，不向前端回传明文">
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												{editingKey ? (
													<SensitiveInput
														aria-label="网关凭证"
														placeholder="输入新的 Bearer Token"
														revealLabel="显示凭证"
														hideLabel="隐藏凭证"
														value={apiKeyDraft}
														onChange={(e) => setApiKeyDraft(e.target.value)}
														className="min-w-52 flex-1 font-basalt-mono"
													/>
												) : (
													<Badge tone={settings?.llm.hasApiKey ? 'success' : 'neutral'}>
														<KeyRound className="size-basalt-icon-sm" />
														{settings?.llm.hasApiKey ? '已保存 · ••••••••' : '未配置'}
													</Badge>
												)}
												<Button
													variant="outline"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setEditingKey(!editingKey)}
												>
													{editingKey ? '取消' : '替换'}
												</Button>
												<TestButton target="llm" onTest={onTestConnection} notify={notify} />
											</div>
										</Field>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-stt">
							<SectionRule
								title="语音转录"
								hint={
									sttProvider === 'mai'
										? 'Azure AI Foundry MAI-Transcribe-2 / 2.5（本机 az login / Managed Identity 无密钥）'
										: sttProvider === 'mock'
											? '本地模拟引擎（离线测试与自检）'
											: 'Gemini 3.5 Transcribe 双擎（自动复用本机 Magpie Google Key）'
								}
							>
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<Field label="Provider" hint="实时流式转写 + 会后说话人分离校准">
											<Select
												value={sttProvider}
												onValueChange={(v) => setSttProvider(v as SttProviderType)}
											>
												<SelectTrigger aria-label="STT Provider">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="gemini">
														Gemini · 3.5-Transcribe-Live + 3.5-Transcribe
													</SelectItem>
													<SelectItem value="mai">
														Azure AI Foundry · MAI-Transcribe-2-Streaming + MAI-Transcribe-2.5
													</SelectItem>
													<SelectItem value="mock">本地模拟引擎 (Mock / 离线自测)</SelectItem>
												</SelectContent>
											</Select>
										</Field>

										{sttProvider === 'mai' ? (
											<>
												<Field
													label="Resource Host"
													hint="仅允许 *.services.ai.azure.com / *.openai.azure.com / *.cognitiveservices.azure.com"
												>
													<Input
														aria-label="Resource Host"
														placeholder="example.services.ai.azure.com"
														value={maiHost}
														onChange={(e) => setMaiHost(e.target.value)}
														className="font-basalt-mono"
													/>
												</Field>

												<Field
													label="Entra Tenant ID"
													hint="可选 · 透传给 az account get-access-token；留空使用当前 az login / Managed Identity 默认租户"
												>
													<Input
														aria-label="Entra Tenant ID"
														placeholder="可选租户 GUID"
														value={azureTenantId}
														onChange={(e) => setAzureTenantId(e.target.value)}
														className="font-basalt-mono"
													/>
												</Field>

												<Field
													label="身份认证"
													hint="通过本机 az CLI 获取 https://ai.azure.com/.default 访问令牌，无需配置 API Key"
												>
													<div className="flex flex-wrap items-center gap-basalt-space-sm">
														<Badge tone="info">
															<ShieldCheck className="size-basalt-icon-sm" />
															本机 az login / Managed Identity · 无密钥
														</Badge>
														<TestButton target="stt" onTest={onTestConnection} notify={notify} />
													</div>
												</Field>

												<Field
													label="流式与校准模型"
													hint="会中 MAI-Transcribe-2 Realtime WS + 会后 MAI-Transcribe-2.5 说话人分离"
												>
													<div className="flex flex-wrap items-center gap-basalt-space-sm">
														<Input
															aria-label="MAI Streaming Deployment"
															placeholder="mai-transcribe-2-streaming"
															value={maiStreamingDeployment}
															onChange={(e) => setMaiStreamingDeployment(e.target.value)}
															className="min-w-44 flex-1 font-basalt-mono"
														/>
														<Input
															aria-label="MAI Fast Model"
															placeholder="MAI-Transcribe-2.5"
															value={maiFastModel}
															onChange={(e) => setMaiFastModel(e.target.value)}
															className="min-w-40 flex-1 font-basalt-mono"
														/>
													</div>
												</Field>
											</>
										) : sttProvider === 'gemini' ? (
											<>
												<Field
													label="Gemini API Base URL"
													hint="默认直连官方端点，自动派生 Live WebSocket 地址"
												>
													<Input
														aria-label="Gemini API Base URL"
														placeholder="https://generativelanguage.googleapis.com/v1beta"
														value={sttBaseUrl}
														onChange={(e) => setSttBaseUrl(e.target.value)}
														className="font-basalt-mono"
													/>
												</Field>

												<Field
													label="Gemini API Key"
													hint="留空时自动读取本机 Magpie 的 Google Key，不向前端回传明文"
												>
													<div className="flex flex-wrap items-center gap-basalt-space-sm">
														{editingSttKey ? (
															<SensitiveInput
																aria-label="Gemini API Key"
																placeholder="留空以复用 Magpie Key，或输入自定义 Key"
																revealLabel="显示凭证"
																hideLabel="隐藏凭证"
																value={sttApiKeyDraft}
																onChange={(e) => setSttApiKeyDraft(e.target.value)}
																className="min-w-52 flex-1 font-basalt-mono"
															/>
														) : (
															<Badge tone={settings?.stt.hasApiKey ? 'success' : 'neutral'}>
																<KeyRound className="size-basalt-icon-sm" />
																{settings?.stt.apiKeySource === 'magpie'
																	? '已从 Magpie 自动读取 · ••••••••'
																	: settings?.stt.apiKeySource === 'env'
																		? '环境变量 · ••••••••'
																		: settings?.stt.hasApiKey
																			? '已保存 · ••••••••'
																			: '未配置'}
															</Badge>
														)}
														<Button
															variant="outline"
															className="shrink-0 whitespace-nowrap"
															onClick={() => setEditingSttKey(!editingSttKey)}
														>
															{editingSttKey ? '取消' : '替换'}
														</Button>
														<TestButton target="stt" onTest={onTestConnection} notify={notify} />
													</div>
												</Field>

												<Field
													label="流式与校准模型"
													hint="会中 Live WS 转写 + 会后 Diarization 说话人分离"
												>
													<div className="flex flex-wrap items-center gap-basalt-space-sm">
														<Input
															aria-label="Streaming Model"
															value={streamingModel}
															onChange={(e) => setStreamingModel(e.target.value)}
															className="min-w-40 flex-1 font-basalt-mono"
														/>
														<Input
															aria-label="Batch Model"
															value={batchModel}
															onChange={(e) => setBatchModel(e.target.value)}
															className="min-w-40 flex-1 font-basalt-mono"
														/>
													</div>
												</Field>
											</>
										) : (
											<Field
												label="连接检查"
												hint="使用内置本地模拟引擎，不发起任何外部语音转录请求"
											>
												<div className="flex flex-wrap items-center gap-basalt-space-sm">
													<Badge tone="neutral">Mock · 本地离线模拟</Badge>
													<TestButton target="stt" onTest={onTestConnection} notify={notify} />
												</div>
											</Field>
										)}
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-audio-intel">
							<SectionRule
								title="本地音频智能"
								hint="Apple Silicon MLX Sidecar · Nemotron 实时说话人分离与 Audio-Jev 声学理解"
							>
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<div className="flex items-center justify-between gap-basalt-space-lg">
											<div className="space-y-basalt-space-xs">
												<Text size="md" bold>
													启用本地音频智能
												</Text>
												<Text size="sm" tone="muted">
													开启后 Daemon 自动托管本机 MLX 进程，实时分离说话人并跳过云端批量校准
												</Text>
											</div>
											<Switch
												aria-label="启用本地音频智能"
												checked={audioIntelEnabled}
												onCheckedChange={setAudioIntelEnabled}
											/>
										</div>

										<Separator />

										<Field
											label="音频智能档位"
											hint="分离模型常驻约 130 MB；Audio-Jev 按需加载，空闲后自动卸载释放内存"
										>
											<Select
												value={audioIntelProfile}
												onValueChange={(v) => setAudioIntelProfile(v as AudioIntelProfile)}
											>
												<SelectTrigger aria-label="音频智能档位">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="diarization">
														仅说话人分离 · Nemotron-3 8-bit (~130 MB)
													</SelectItem>
													<SelectItem value="lite">
														轻量声学理解 · Nemotron + Audio-Jev Tiny (~2.2 GB)
													</SelectItem>
													<SelectItem value="full">
														完整声学理解 · Nemotron + Audio-Jev 4-bit (~20.5 GB，推荐 M5 Max)
													</SelectItem>
												</SelectContent>
											</Select>
										</Field>

										<Field
											label="说话人分离模型"
											hint="使用 Nemotron-3-Diarization-8bit 内置 512 维声纹锚点实现跨段全局对齐"
										>
											<Input
												aria-label="说话人分离模型"
												value={audioIntelDiarModel}
												onChange={(e) => setAudioIntelDiarModel(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field
											label="Sidecar 地址与空闲卸载"
											hint="默认由 Daemon 自动拉起 127.0.0.1:57068；填 0 表示常驻不自动卸载"
										>
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												<Input
													aria-label="Audio-Intel Sidecar 地址"
													value={audioIntelSidecarUrl}
													onChange={(e) => setAudioIntelSidecarUrl(e.target.value)}
													className="min-w-48 flex-1 font-basalt-mono"
												/>
												<Input
													aria-label="空闲卸载分钟数"
													type="number"
													min={0}
													max={180}
													value={audioIntelIdleMin}
													onChange={(e) => setAudioIntelIdleMin(e.target.value)}
													className="w-28 font-basalt-mono tabular-nums"
												/>
												<Text size="sm" tone="muted" className="shrink-0">
													分钟后卸载
												</Text>
											</div>
										</Field>

										<Separator />

										<Field
											label="Sidecar 状态"
											hint="保存设置后会立即按开关拉起或停止本地 MLX 进程"
										>
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												<Badge
													tone={
														audioIntelHealth?.reachable
															? 'success'
															: audioIntelEnabled
																? 'warning'
																: 'neutral'
													}
													dot
												>
													{audioIntelHealth?.reachable
														? `运行中 · ${Math.round(audioIntelHealth.diarization.vramMb + audioIntelHealth.audioJev.vramMb)} MB VRAM`
														: audioIntelEnabled
															? '未连接（保存后自动拉起）'
															: '已关闭'}
												</Badge>
												<TestButton target="audioIntel" onTest={onTestConnection} notify={notify} />
											</div>
										</Field>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-translation">
							<SectionRule title="翻译" hint="独立翻译模型与主模型并行运行，支持会中随时切换">
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<div className="flex items-center justify-between gap-basalt-space-lg">
											<div className="space-y-basalt-space-xs">
												<Text size="md" bold>
													新会议默认开启
												</Text>
												<Text size="sm" tone="muted">
													默认关闭，会中可在顶部栏随时切换
												</Text>
											</div>
											<Switch
												aria-label="默认开启翻译"
												checked={transEnabled}
												onCheckedChange={setTransEnabled}
											/>
										</div>

										<Separator />

										<Field label="目标语言">
											<Select
												value={transLang}
												onValueChange={(v) => setTransLang(v as TranslationSettings['targetLang'])}
											>
												<SelectTrigger aria-label="目标语言" className="max-w-xs">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="zh">简体中文</SelectItem>
													<SelectItem value="en">English</SelectItem>
													<SelectItem value="ja">日本語</SelectItem>
												</SelectContent>
											</Select>
										</Field>

										<Field label="翻译范围">
											<RadioGroup
												aria-label="翻译范围"
												value={transScope}
												onValueChange={(v) => setTransScope(v as TranslationSettings['scope'])}
												className="flex flex-wrap items-center gap-basalt-space-lg"
											>
												<Radio.Item value="remote">仅远端</Radio.Item>
												<Radio.Item value="all">全部</Radio.Item>
												<Radio.Item value="auto">跳过同语种</Radio.Item>
											</RadioGroup>
										</Field>

										<Separator />

										<Field
											label="翻译模型 Base URL"
											hint="默认复用本机 Magpie，与主语言模型独立并行"
										>
											<Input
												aria-label="翻译模型 Base URL"
												value={transBaseUrl}
												onChange={(e) => setTransBaseUrl(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field label="翻译模型" hint="实时译文专用通道，不阻塞纪要整理与批注修订">
											<Input
												aria-label="翻译模型"
												value={transModel}
												onChange={(e) => setTransModel(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field label="翻译推理强度">
											<SegmentControl
												aria-label="翻译推理强度"
												value={transReasoningEffort}
												onValueChange={(v) => setTransReasoningEffort(v as ReasoningEffort)}
												options={[
													{ value: 'low', label: '低' },
													{ value: 'medium', label: '中' },
													{ value: 'high', label: '高' },
												]}
											/>
										</Field>

										<Field label="翻译网关凭证" hint="仅返回 hasApiKey，不向前端回传明文">
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												{editingTransKey ? (
													<SensitiveInput
														aria-label="翻译网关凭证"
														placeholder="输入新的 Bearer Token"
														revealLabel="显示凭证"
														hideLabel="隐藏凭证"
														value={transApiKeyDraft}
														onChange={(e) => setTransApiKeyDraft(e.target.value)}
														className="min-w-52 flex-1 font-basalt-mono"
													/>
												) : (
													<Badge tone={settings?.translationLlm.hasApiKey ? 'success' : 'neutral'}>
														<KeyRound className="size-basalt-icon-sm" />
														{settings?.translationLlm.hasApiKey ? '已保存 · ••••••••' : '未配置'}
													</Badge>
												)}
												<Button
													variant="outline"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setEditingTransKey(!editingTransKey)}
												>
													{editingTransKey ? '取消' : '替换'}
												</Button>
												<TestButton
													target="translationLlm"
													onTest={onTestConnection}
													notify={notify}
												/>
											</div>
										</Field>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-glossary">
							<SectionRule title="热词表" hint="点击关闭图标可移除 · 转录热词与术语高亮共用">
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<div className="space-y-basalt-space-sm">
											<Text size="md" bold>
												glossary.md
											</Text>
											<div className="flex flex-wrap gap-basalt-space-xs">
												{glossary.length === 0 ? (
													<Text size="sm" tone="muted">
														暂无热词
													</Text>
												) : (
													glossary.map((item) => (
														<Badge
															key={item}
															tone="info"
															dismissLabel={`移除热词 ${item}`}
															onDismiss={() =>
																void onSaveGlossary(
																	glossary.filter((entry) => entry !== item),
																).then(() => notify(`已移除热词「${item}」`))
															}
														>
															{item}
														</Badge>
													))
												)}
											</div>
										</div>

										<Separator />

										<form
											className="flex items-center gap-basalt-space-sm"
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
												placeholder="人名或专有名词"
												value={termDraft}
												onChange={(e) => setTermDraft(e.target.value)}
												className="max-w-sm min-w-44 flex-1"
											/>
											<Button type="submit" size="icon" icon={<Plus />} aria-label="添加热词" />
										</form>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-plugins">
							<SectionRule title="插件" hint="沙盒插件清单与最小权限声明">
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-space-md">
										{plugins.map((plugin) => (
											<LayerCard key={plugin.id} padding="sm">
												<div className="flex items-start justify-between gap-basalt-space-lg">
													<div className="min-w-0 flex-1 space-y-basalt-space-sm">
														<div className="flex flex-wrap items-center gap-basalt-space-xs">
															<Text bold>{plugin.name}</Text>
															<Badge tone="neutral">
																{plugin.runtime.kind === 'stdio'
																	? `stdio · ${plugin.runtime.command}`
																	: 'node · ESM'}
															</Badge>
															{plugin.scopes.map((scope) => (
																<Badge key={scope} tone="info">
																	{scope === 'meeting' ? '单场' : '跨会议'}
																</Badge>
															))}
														</div>
														<Text size="sm" tone="muted">
															{plugin.description}
														</Text>
														<div className="flex flex-wrap gap-basalt-space-xs">
															{plugin.permissions.map((permission) => (
																<Badge
																	key={permission}
																	tone={
																		permission === 'network:external' || permission === 'audio:read'
																			? 'danger'
																			: 'neutral'
																	}
																>
																	{permission}
																</Badge>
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
											</LayerCard>
										))}
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>

						<section id="set-appearance">
							<SectionRule title="外观" hint="明暗主题与默认界面模式">
								<LayerCard>
									<LayerCard.Body>
										<Field label="主题">
											<SegmentControl
												aria-label="主题"
												value={theme}
												onValueChange={(value) => {
													const next = value as 'light' | 'dark'
													onThemeChange(next)
													void onSaveSettings({ theme: next })
												}}
												options={[
													{ value: 'light', label: '浅色' },
													{ value: 'dark', label: '深色' },
												]}
											/>
										</Field>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>
					</div>

					<aside className="sticky top-0 hidden xl:block">
						<TableOfContents title="设置分区">
							{SECTIONS.map((section) => (
								<TableOfContentsItem key={section.id} href={`#set-${section.id}`}>
									{section.label}
								</TableOfContentsItem>
							))}
						</TableOfContents>
					</aside>
				</div>
			</div>
		</div>
	)
}
