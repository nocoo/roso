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
import { CodeBlock } from '@nocoo/basalt/components/code'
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
import { Slider } from '@nocoo/basalt/components/slider'
import {
	ArrowRight,
	Check,
	Cloud,
	FolderOpen,
	KeyRound,
	Plug,
	Plus,
	Terminal,
} from '@nocoo/basalt/icons'
import { useEffect, useRef, useState } from 'react'
import { LIVE_TRANSLATE_LANGUAGES, LIVE_TRANSLATE_VOICES } from '../../shared/liveTranslate.ts'
import type {
	AppSettings,
	AudioIntelHealth,
	AudioIntelProfile,
	BatchSttProviderType,
	CloudSyncStatus,
	LiveTranslateLanguageCode,
	LiveTranslateOutputRoute,
	LiveTranslateProfile,
	LiveTranslateSourceTrack,
	LiveTranslateVoiceName,
	ParalinguisticProvider,
	PluginManifest,
	PublicAppSettings,
	ReasoningEffort,
	SttProviderType,
	TranslationSettings,
	UiLocale,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import type { SettingsTab } from '../viewmodels/sessionState.ts'

const MCP_ENDPOINT_URL = 'http://127.0.0.1:37068/mcp'

const MCP_SNIPPET_JSON = JSON.stringify(
	{
		mcpServers: {
			roso: {
				type: 'http',
				url: MCP_ENDPOINT_URL,
			},
		},
	},
	null,
	2,
)

type ConnectionTestTarget =
	'llm' | 'translationLlm' | 'stt' | 'kiwy' | 'audioIntel' | 'liveTranslate' | 'cloudSync'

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
	const { t } = useI18n()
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
			{status === 'ok'
				? t('连接正常', 'Connected')
				: status === 'err'
					? t('重试连接', 'Retry')
					: t('测试连接', 'Test Connection')}
		</Button>
	)
}

export function SettingsView({
	activeTab,
	settings,
	audioIntelHealth = null,
	cloudSyncStatus = null,
	glossary,
	plugins,
	theme,
	onThemeChange,
	onSaveSettings,
	onTestConnection,
	onSaveGlossary,
	onRebuildIndex,
	onOpenCloudSyncView,
	initialSectionId = null,
	onConsumeSection,
	notify,
}: {
	activeTab: SettingsTab
	settings: PublicAppSettings | null
	audioIntelHealth?: AudioIntelHealth | null
	cloudSyncStatus?: CloudSyncStatus | null
	glossary: string[]
	plugins: Array<PluginManifest & { enabled: boolean }>
	theme: 'light' | 'dark'
	onThemeChange: (theme: 'light' | 'dark') => void
	onSaveSettings: (patch: {
		workspaceRootDir?: string
		theme?: 'light' | 'dark'
		locale?: UiLocale
		llm?: Partial<AppSettings['llm']>
		translationLlm?: Partial<AppSettings['translationLlm']>
		stt?: Partial<AppSettings['stt']>
		audioIntel?: Partial<AppSettings['audioIntel']>
		translation?: Partial<AppSettings['translation']>
		liveTranslate?: Partial<AppSettings['liveTranslate']>
		enabledPlugins?: string[]
	}) => Promise<PublicAppSettings>
	onTestConnection: (
		target: ConnectionTestTarget,
	) => Promise<{ ok: boolean; latencyMs: number; message: string }>
	onSaveGlossary: (terms: string[]) => Promise<string[]>
	onRebuildIndex: () => Promise<{ rebuiltMeetings: number }>
	onOpenCloudSyncView?: () => void
	initialSectionId?: string | null
	onConsumeSection?: () => void
	notify: (text: string) => void
}) {
	const { locale, setLocale, t } = useI18n()
	const scrollContainerRef = useRef<HTMLDivElement>(null)

	useEffect(() => {
		const scroller = scrollContainerRef.current
		if (initialSectionId) {
			const el = document.getElementById(`set-${initialSectionId}`)
			if (el && scroller) {
				const top =
					el.getBoundingClientRect().top -
					scroller.getBoundingClientRect().top +
					scroller.scrollTop -
					8
				scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
			} else if (el) {
				el.scrollIntoView({ behavior: 'smooth', block: 'start' })
			}
			onConsumeSection?.()
			return
		}
		if (scroller) {
			scroller.scrollTop = 0
		}
	}, [activeTab, initialSectionId, onConsumeSection])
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
		settings?.stt.streamingModel ?? 'gemini-transcribe-live-1',
	)
	const [batchModel, setBatchModel] = useState(settings?.stt.batchModel ?? 'gemini-transcribe-1')
	const [maiBaseUrl, setMaiBaseUrl] = useState(settings?.stt.maiBaseUrl ?? '')
	const [editingMaiKey, setEditingMaiKey] = useState(false)
	const [maiApiKeyDraft, setMaiApiKeyDraft] = useState('')
	const [maiStreamingDeployment, setMaiStreamingDeployment] = useState(
		settings?.stt.maiStreamingDeployment ?? '',
	)
	const [maiFastModel, setMaiFastModel] = useState(settings?.stt.maiFastModel ?? '')
	const [batchProvider, setBatchProvider] = useState<BatchSttProviderType>(
		settings?.stt.batchProvider ?? 'auto',
	)
	const [kiwyBaseUrl, setKiwyBaseUrl] = useState(
		settings?.stt.kiwyBaseUrl ?? 'http://127.0.0.1:37070/v1',
	)
	const [kiwyModel, setKiwyModel] = useState(settings?.stt.kiwyModel ?? 'stt/default')

	const [audioIntelEnabled, setAudioIntelEnabled] = useState(settings?.audioIntel.enabled ?? false)
	const [audioIntelProfile, setAudioIntelProfile] = useState<AudioIntelProfile>(
		settings?.audioIntel.profile && settings.audioIntel.profile !== 'off'
			? settings.audioIntel.profile
			: 'full',
	)
	const [audioIntelDiarModel, setAudioIntelDiarModel] = useState(
		settings?.audioIntel.diarizationModel ?? 'diarization/default',
	)
	const [audioIntelJevModel, setAudioIntelJevModel] = useState(
		settings?.audioIntel.audioJevModel ?? 'audio-decision/default',
	)
	const [paralinguisticProvider, setParalinguisticProvider] = useState<ParalinguisticProvider>(
		settings?.audioIntel.paralinguisticProvider ?? 'decision2',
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
	const [ltEnabledByDefault, setLtEnabledByDefault] = useState(
		settings?.liveTranslate.enabledByDefault ?? false,
	)
	const [ltBaseUrl, setLtBaseUrl] = useState(
		settings?.liveTranslate.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta',
	)
	const [editingLtKey, setEditingLtKey] = useState(false)
	const [ltApiKeyDraft, setLtApiKeyDraft] = useState('')
	const [ltProfile, setLtProfile] = useState<LiveTranslateProfile>(
		settings?.liveTranslate.profile ?? 'gemini-4-live-translate',
	)
	const [ltVoiceName, setLtVoiceName] = useState<LiveTranslateVoiceName>(
		settings?.liveTranslate.voiceName ?? 'Charon',
	)
	const [ltTargetLanguage, setLtTargetLanguage] = useState<LiveTranslateLanguageCode>(
		settings?.liveTranslate.targetLanguage ?? 'zh-CN',
	)
	const [ltSourceTrack, setLtSourceTrack] = useState<LiveTranslateSourceTrack>(
		settings?.liveTranslate.sourceTrack ?? 'remote',
	)
	const [ltOutputRoute, setLtOutputRoute] = useState<LiveTranslateOutputRoute>(
		settings?.liveTranslate.outputRoute ?? 'auto',
	)
	const [ltVolumePct, setLtVolumePct] = useState(
		Math.round((settings?.liveTranslate.volume ?? 1) * 100),
	)
	const [ltUseGlossary, setLtUseGlossary] = useState(settings?.liveTranslate.useGlossary ?? true)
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
		setMaiBaseUrl(settings.stt.maiBaseUrl)
		setMaiStreamingDeployment(settings.stt.maiStreamingDeployment)
		setMaiFastModel(settings.stt.maiFastModel)
		setBatchProvider(settings.stt.batchProvider)
		setKiwyBaseUrl(settings.stt.kiwyBaseUrl)
		setKiwyModel(settings.stt.kiwyModel)
		setAudioIntelEnabled(settings.audioIntel.enabled)
		setAudioIntelProfile(
			settings.audioIntel.profile && settings.audioIntel.profile !== 'off'
				? settings.audioIntel.profile
				: 'full',
		)
		setAudioIntelDiarModel(settings.audioIntel.diarizationModel)
		setAudioIntelJevModel(settings.audioIntel.audioJevModel)
		setParalinguisticProvider(settings.audioIntel.paralinguisticProvider ?? 'decision2')
		setTransEnabled(settings.translation.enabled)
		setTransLang(settings.translation.targetLang)
		setTransScope(settings.translation.scope)
		setLtEnabledByDefault(settings.liveTranslate.enabledByDefault)
		setLtBaseUrl(settings.liveTranslate.baseUrl)
		setLtProfile(settings.liveTranslate.profile)
		setLtVoiceName(settings.liveTranslate.voiceName)
		setLtTargetLanguage(settings.liveTranslate.targetLanguage)
		setLtSourceTrack(settings.liveTranslate.sourceTrack)
		setLtOutputRoute(settings.liveTranslate.outputRoute)
		setLtVolumePct(Math.round(settings.liveTranslate.volume * 100))
		setLtUseGlossary(settings.liveTranslate.useGlossary)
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
					...(maiBaseUrl !== settings?.stt.maiBaseUrl ? { maiBaseUrl } : {}),
					...(editingMaiKey ? { maiApiKey: maiApiKeyDraft } : {}),
					maiStreamingDeployment,
					maiFastModel,
					batchProvider,
					kiwyBaseUrl,
					kiwyModel,
				},
				audioIntel: {
					enabled: audioIntelEnabled,
					profile: audioIntelProfile,
					diarizationModel: audioIntelDiarModel,
					audioJevModel: audioIntelJevModel,
					paralinguisticProvider,
				},
				translation: {
					enabled: transEnabled,
					targetLang: transLang,
					scope: transScope,
				},
				liveTranslate: {
					enabledByDefault: ltEnabledByDefault,
					baseUrl: ltBaseUrl,
					...(editingLtKey ? { apiKey: ltApiKeyDraft } : {}),
					profile: ltProfile,
					voiceName: ltVoiceName,
					targetLanguage: ltTargetLanguage,
					sourceTrack: ltSourceTrack,
					outputRoute: ltOutputRoute,
					volume: ltVolumePct / 100,
					useGlossary: ltUseGlossary,
				},
			})
			setEditingKey(false)
			setApiKeyDraft('')
			setEditingSttKey(false)
			setSttApiKeyDraft('')
			setEditingMaiKey(false)
			setMaiApiKeyDraft('')
			setEditingTransKey(false)
			setTransApiKeyDraft('')
			setEditingLtKey(false)
			setLtApiKeyDraft('')
			notify(t('设置已写入 app.sqlite', 'Settings saved to app.sqlite'))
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
			maiBaseUrl !== settings.stt.maiBaseUrl ||
			(editingMaiKey && maiApiKeyDraft.trim().length > 0) ||
			maiStreamingDeployment !== settings.stt.maiStreamingDeployment ||
			maiFastModel !== settings.stt.maiFastModel ||
			batchProvider !== settings.stt.batchProvider ||
			kiwyBaseUrl !== settings.stt.kiwyBaseUrl ||
			kiwyModel !== settings.stt.kiwyModel ||
			audioIntelEnabled !== settings.audioIntel.enabled ||
			audioIntelProfile !==
				(settings.audioIntel.profile && settings.audioIntel.profile !== 'off'
					? settings.audioIntel.profile
					: 'full') ||
			audioIntelDiarModel !== settings.audioIntel.diarizationModel ||
			audioIntelJevModel !== settings.audioIntel.audioJevModel ||
			paralinguisticProvider !== (settings.audioIntel.paralinguisticProvider ?? 'decision2') ||
			transEnabled !== settings.translation.enabled ||
			transLang !== settings.translation.targetLang ||
			transScope !== settings.translation.scope ||
			transBaseUrl !== settings.translationLlm.baseUrl ||
			transModel !== settings.translationLlm.model ||
			transReasoningEffort !== settings.translationLlm.reasoningEffort ||
			(editingTransKey && transApiKeyDraft.trim().length > 0) ||
			ltEnabledByDefault !== settings.liveTranslate.enabledByDefault ||
			ltBaseUrl !== settings.liveTranslate.baseUrl ||
			(editingLtKey && ltApiKeyDraft.trim().length > 0) ||
			ltProfile !== settings.liveTranslate.profile ||
			ltVoiceName !== settings.liveTranslate.voiceName ||
			ltTargetLanguage !== settings.liveTranslate.targetLanguage ||
			ltSourceTrack !== settings.liveTranslate.sourceTrack ||
			ltOutputRoute !== settings.liveTranslate.outputRoute ||
			ltVolumePct !== Math.round(settings.liveTranslate.volume * 100) ||
			ltUseGlossary !== settings.liveTranslate.useGlossary),
	)

	const pageMeta =
		activeTab === 'models'
			? {
					title: t('模型与翻译', 'Models & Translation'),
					description: t(
						'主语言模型与并行文本翻译模型 · 保存到 ~/.roso/app.sqlite',
						'Primary LLM and parallel text translation · Saved to ~/.roso/app.sqlite',
					),
				}
			: activeTab === 'audio'
				? {
						title: t('语音与音频', 'Speech & Audio'),
						description: t(
							'实时流式转录、Batch 精校上屏、本地 Kiwy 声纹分离与 Gemini 4 语音同传',
							'Streaming STT, Batch timeline calibration, local Kiwy diarization, and Gemini 4 Live Interpret',
						),
					}
				: activeTab === 'integrations'
					? {
							title: t('AI 接入', 'AI Integrations'),
							description: t(
								'随 Daemon 自动启停的本地 MCP 开放平台与沙盒交付插件',
								'Daemon-hosted loopback MCP open platform and sandboxed deliverable plugins',
							),
						}
					: {
							title: t('通用设置', 'General'),
							description: t(
								'本地工作区、外观语言、术语热词表 · 保存到 ~/.roso/app.sqlite',
								'Workspace, appearance, language, and glossary · Saved to ~/.roso/app.sqlite',
							),
						}

	const showSaveAction = activeTab !== 'integrations' || hasChanges

	return (
		<div
			data-testid={`settings-page-${activeTab}`}
			className="flex w-full flex-col gap-basalt-layout md:min-h-0 md:flex-1"
		>
			<div className="sticky top-0 z-20 -mx-basalt-layout border-b border-basalt-border/60 bg-basalt-card/90 px-basalt-layout py-basalt-space-md backdrop-blur-md md:static md:mx-0 md:shrink-0 md:bg-transparent md:px-0 md:pt-0 md:pb-basalt-layout md:backdrop-blur-none">
				<div className="w-full max-w-4xl">
					<PageHeader
						title={pageMeta.title}
						description={pageMeta.description}
						actions={
							showSaveAction ? (
								<div className="flex items-center gap-basalt-space-sm">
									{hasChanges ? (
										<Badge tone="warning" variant="soft">
											{t('未保存', 'Unsaved')}
										</Badge>
									) : null}
									<Button
										loading={saving}
										className="shrink-0 whitespace-nowrap"
										onClick={() => void handleSave()}
									>
										{t('保存', 'Save')}
									</Button>
								</div>
							) : undefined
						}
					/>
				</div>
			</div>

			<div
				ref={scrollContainerRef}
				data-testid="settings-scroll-body"
				className="relative -mx-3 px-3 pt-1 pb-2 md:min-h-0 md:flex-1 md:overflow-y-auto md:overscroll-contain"
			>
				<div className="w-full max-w-4xl space-y-basalt-layout-lg pb-basalt-layout-lg">
					{activeTab === 'general' ? (
						<>
							<section id="set-workspace">
								<SectionRule
									title={t('工作区', 'Workspace')}
									hint={t(
										'本地音频、Markdown 与 SQLite 索引位置',
										'Local audio, Markdown, and SQLite index directory',
									)}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-layout">
											<Field
												label={t('工作区目录', 'Workspace Directory')}
												hint={t(
													'会议音频、Markdown 与插件产物落盘位置',
													'Where recordings, notes, and plugin artifacts are stored',
												)}
											>
												<InputGroup>
													<InputGroup.Addon>
														<FolderOpen />
													</InputGroup.Addon>
													<InputGroup.Input
														aria-label={t('工作区目录', 'Workspace Directory')}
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
														{t('索引', 'Index')}
													</Text>
													<Text size="sm" tone="muted" className="tabular-nums">
														{t(
															`roso.sqlite · FTS5 · ${settings?.stats.meetingCount ?? 0} 场会议 · ${settings?.stats.turnCount ?? 0} 条转录`,
															`roso.sqlite · FTS5 · ${settings?.stats.meetingCount ?? 0} meetings · ${settings?.stats.turnCount ?? 0} turns`,
														)}
													</Text>
												</div>
												<Button
													variant="outline"
													className="shrink-0 whitespace-nowrap"
													onClick={() =>
														void onRebuildIndex().then((r) =>
															notify(
																t(
																	`已从 Markdown 重建 ${r.rebuiltMeetings} 场会议索引`,
																	`Rebuilt index for ${r.rebuiltMeetings} meetings from Markdown`,
																),
															),
														)
													}
												>
													{t('从文件重建', 'Rebuild Index')}
												</Button>
											</div>
										</LayerCard.Body>
									</LayerCard>
								</SectionRule>
							</section>

							<section id="set-appearance">
								<SectionRule
									title={t('外观与语言', 'Appearance & Language')}
									hint={t('明暗主题与界面 / AI 输出语言', 'Theme and UI / AI output language')}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-layout">
											<Field label={t('主题', 'Theme')}>
												<SegmentControl
													aria-label={t('主题', 'Theme')}
													value={theme}
													onValueChange={(value) => {
														const next = value as 'light' | 'dark'
														onThemeChange(next)
														void onSaveSettings({ theme: next })
													}}
													options={[
														{ value: 'light', label: t('浅色', 'Light') },
														{ value: 'dark', label: t('深色', 'Dark') },
													]}
												/>
											</Field>

											<Separator />

											<Field
												label={t('界面与 AI 语言', 'UI & AI Language')}
												hint={t(
													'切换为 English 后，Live Workspace、会议纪要与 Rosō AI 将自动输出英文',
													'When set to English, Live Workspace, meeting notes, and Rosō AI output English',
												)}
											>
												<SegmentControl
													aria-label={t('界面与 AI 语言', 'UI & AI Language')}
													value={locale}
													onValueChange={(value) => {
														const next = value as UiLocale
														setLocale(next)
														void onSaveSettings({ locale: next })
													}}
													options={[
														{ value: 'zh', label: '中文' },
														{ value: 'en', label: 'English' },
													]}
												/>
											</Field>
										</LayerCard.Body>
									</LayerCard>
								</SectionRule>
							</section>

							<section id="set-glossary">
								<SectionRule
									title={t('热词表', 'Glossary')}
									hint={t(
										'点击关闭图标可移除 · 转录热词与术语高亮共用',
										'Click dismiss to remove · shared by STT boosting and transcript highlights',
									)}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-layout">
											<div className="space-y-basalt-space-sm">
												<Text size="md" bold>
													glossary.md
												</Text>
												<div className="flex flex-wrap gap-basalt-space-md">
													{glossary.length === 0 ? (
														<Text size="sm" tone="muted">
															{t('暂无热词', 'No glossary terms yet')}
														</Text>
													) : (
														glossary.map((item) => (
															<Badge
																key={item}
																tone="info"
																dismissLabel={t(`移除热词 ${item}`, `Remove ${item}`)}
																onDismiss={() =>
																	void onSaveGlossary(
																		glossary.filter((entry) => entry !== item),
																	).then(() =>
																		notify(t(`已移除热词「${item}」`, `Removed "${item}"`)),
																	)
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
															notify(t(`已添加热词「${clean}」`, `Added "${clean}"`)),
														)
													}
													setTermDraft('')
												}}
											>
												<Input
													aria-label={t('新热词', 'New term')}
													placeholder={t('人名或专有名词', 'Name or domain term')}
													value={termDraft}
													onChange={(e) => setTermDraft(e.target.value)}
													className="max-w-sm min-w-44 flex-1"
												/>
												<Button
													type="submit"
													size="icon"
													icon={<Plus />}
													aria-label={t('添加热词', 'Add term')}
												/>
											</form>
										</LayerCard.Body>
									</LayerCard>
								</SectionRule>
							</section>

							{onOpenCloudSyncView ? (
								<section id="set-cloud-sync">
									<SectionRule
										title={t('云端同步', 'Cloud Sync')}
										hint={t(
											'已独立为专属页面管理登录、设备列表与同步策略',
											'Managed in the dedicated Cloud Sync page for sign-in, devices, and sync policy',
										)}
									>
										<LayerCard>
											<LayerCard.Body className="flex flex-wrap items-center justify-between gap-basalt-space-md">
												<div className="flex min-w-0 items-center gap-basalt-space-md">
													<Cloud
														className={`size-basalt-icon-lg shrink-0 ${settings?.cloudSync.connected ? 'text-basalt-success' : 'text-basalt-muted-foreground'}`}
													/>
													<div className="min-w-0 space-y-0.5">
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															<Text size="sm" bold className="truncate">
																{settings?.cloudSync.connected
																	? settings.cloudSync.userEmail
																	: t('未登录 · 纯本地模式', 'Signed out · Local-only mode')}
															</Text>
															{settings?.cloudSync.connected ? (
																<Badge
																	tone={cloudSyncStatus?.phase === 'error' ? 'danger' : 'success'}
																	dot
																>
																	{cloudSyncStatus?.phase === 'error'
																		? t('异常', 'Error')
																		: t('已连接', 'Connected')}
																</Badge>
															) : null}
														</div>
														<Text size="xs" tone="muted" className="truncate font-basalt-mono">
															{settings?.cloudSync.endpoint ?? 'https://roso-sync.worker.hexly.ai'}
														</Text>
													</div>
												</div>
												<Button
													variant="outline"
													icon={<ArrowRight />}
													className="shrink-0 whitespace-nowrap"
													onClick={onOpenCloudSyncView}
												>
													{t('管理云端同步', 'Manage Cloud Sync')}
												</Button>
											</LayerCard.Body>
										</LayerCard>
									</SectionRule>
								</section>
							) : null}
						</>
					) : null}

					{activeTab === 'models' ? (
						<section id="set-llm">
							<SectionRule
								title={t('语言模型', 'Language Model')}
								hint={t('Magpie / OpenAI 兼容网关', 'Magpie / OpenAI-compatible gateway')}
							>
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<Field
											label="Base URL"
											hint={t('Magpie / OpenAI 兼容网关', 'Magpie / OpenAI-compatible endpoint')}
										>
											<Input
												aria-label="Base URL"
												value={baseUrl}
												onChange={(e) => setBaseUrl(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field
											label={t('模型', 'Model')}
											hint={t(
												'周期整理、批注修订、Rosō AI 共享前缀缓存',
												'Shared across workspace sync, annotations, and Rosō AI',
											)}
										>
											<Input
												aria-label={t('模型', 'Model')}
												value={model}
												onChange={(e) => setModel(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field label={t('推理强度', 'Reasoning Effort')}>
											<SegmentControl
												aria-label={t('推理强度', 'Reasoning Effort')}
												value={reasoningEffort}
												onValueChange={(v) => setReasoningEffort(v as ReasoningEffort)}
												options={[
													{ value: 'low', label: t('低', 'Low') },
													{ value: 'medium', label: t('中', 'Medium') },
													{ value: 'high', label: t('高', 'High') },
												]}
											/>
										</Field>

										<Separator />

										<Field
											label={t('网关凭证', 'Gateway Token')}
											hint={t(
												'仅返回 hasApiKey，不向前端回传明文',
												'Write-only; plaintext keys are never sent back',
											)}
										>
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												{editingKey ? (
													<SensitiveInput
														aria-label={t('网关凭证', 'Gateway Token')}
														placeholder={t('输入新的 Bearer Token', 'Enter new Bearer token')}
														revealLabel={t('显示凭证', 'Show token')}
														hideLabel={t('隐藏凭证', 'Hide token')}
														value={apiKeyDraft}
														onChange={(e) => setApiKeyDraft(e.target.value)}
														className="min-w-52 flex-1 font-basalt-mono"
													/>
												) : (
													<Badge tone={settings?.llm.hasApiKey ? 'success' : 'neutral'}>
														<KeyRound className="size-basalt-icon-sm shrink-0" />
														{settings?.llm.hasApiKey
															? t('已保存 · ••••••••', 'Saved · ••••••••')
															: t('未配置', 'Not set')}
													</Badge>
												)}
												<Button
													variant="outline"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setEditingKey(!editingKey)}
												>
													{editingKey ? t('取消', 'Cancel') : t('替换', 'Replace')}
												</Button>
												<TestButton target="llm" onTest={onTestConnection} notify={notify} />
											</div>
										</Field>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>
					) : null}

					{activeTab === 'audio' ? (
						<>
							<section id="set-stt">
								<SectionRule
									title={t('语音转录', 'Transcription')}
									hint={
										sttProvider === 'mai'
											? t(
													'Azure MAI-Transcribe-2 / 2.5（经 Larky Gateway 鉴权转发，自动读取 ~/.config/larky/keys/roso.env）',
													'Azure MAI-Transcribe-2 / 2.5 via Larky Gateway (auto-loads ~/.config/larky/keys/roso.env)',
												)
											: sttProvider === 'mock'
												? t(
														'本地模拟引擎（离线测试与自检）',
														'Local mock engine for offline testing',
													)
												: t(
														'Gemini Transcribe 1 双擎（Live 1 实时流式 + Transcribe 1 批量校准，自动复用 Magpie Google Key）',
														'Gemini Transcribe 1 dual-engine (Live 1 streaming + Transcribe 1 batch, reuses Magpie Google Key)',
													)
									}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-layout">
											<Field
												label={t('服务商', 'Provider')}
												hint={t(
													'实时流式转写 + 结束后的说话人分离校准',
													'Real-time streaming + offline diarization alignment',
												)}
											>
												<Select
													value={sttProvider}
													onValueChange={(v) => setSttProvider(v as SttProviderType)}
												>
													<SelectTrigger aria-label="STT Provider">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="gemini">
															Gemini · Transcribe-Live-1 + Transcribe-1
														</SelectItem>
														<SelectItem value="mai">
															Larky Gateway · MAI-Transcribe-2-Streaming + MAI-Transcribe-2.5
														</SelectItem>
														<SelectItem value="mock">
															{t('本地模拟引擎 (Mock / 离线自测)', 'Local Mock Engine (Offline)')}
														</SelectItem>
													</SelectContent>
												</Select>
											</Field>

											{sttProvider === 'mai' ? (
												<>
													<Field
														label="Larky Gateway Base URL"
														hint={t(
															'需以 https://（或本机 http://127.0.0.1）开头；留空自动读取 ~/.config/larky/keys/roso.env',
															'Must use https:// (or local http://127.0.0.1); leave blank to auto-load ~/.config/larky/keys/roso.env',
														)}
													>
														<Input
															aria-label="Larky Gateway Base URL"
															placeholder="https://larky.example.com/mai"
															value={maiBaseUrl}
															onChange={(e) => setMaiBaseUrl(e.target.value)}
															className="font-basalt-mono"
														/>
													</Field>

													<Field
														label="Larky API Key"
														hint={t(
															'留空自动读取 ~/.config/larky/keys/roso.env，不向前端回传明文',
															'Leave blank to auto-load ~/.config/larky/keys/roso.env; plaintext keys are never sent back',
														)}
													>
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															{editingMaiKey ? (
																<SensitiveInput
																	aria-label="Larky API Key"
																	placeholder={t(
																		'留空以复用 Larky 配置文件，或输入 lky_...',
																		'Leave blank to reuse Larky config file, or enter lky_...',
																	)}
																	revealLabel={t('显示凭证', 'Show key')}
																	hideLabel={t('隐藏凭证', 'Hide key')}
																	value={maiApiKeyDraft}
																	onChange={(e) => setMaiApiKeyDraft(e.target.value)}
																	className="min-w-52 flex-1 font-basalt-mono"
																/>
															) : (
																<Badge tone={settings?.stt.hasMaiApiKey ? 'success' : 'neutral'}>
																	<KeyRound className="size-basalt-icon-sm shrink-0" />
																	{settings?.stt.maiApiKeySource === 'larky'
																		? t(
																				'已从 Larky 自动读取 · ••••••••',
																				'Auto-loaded from Larky · ••••••••',
																			)
																		: settings?.stt.maiApiKeySource === 'env'
																			? t('环境变量 · ••••••••', 'Env variable · ••••••••')
																			: settings?.stt.hasMaiApiKey
																				? t('已保存 · ••••••••', 'Saved · ••••••••')
																				: t('未配置', 'Not set')}
																</Badge>
															)}
															<Button
																variant="outline"
																className="shrink-0 whitespace-nowrap"
																onClick={() => setEditingMaiKey(!editingMaiKey)}
															>
																{editingMaiKey ? t('取消', 'Cancel') : t('替换', 'Replace')}
															</Button>
															<TestButton target="stt" onTest={onTestConnection} notify={notify} />
														</div>
													</Field>

													<Field
														label={t('流式与校准模型', 'Streaming & Batch Models')}
														hint={t(
															'留空默认由 Larky Admin 协议映射自动注入；如需覆写可填写模型名',
															'Leave blank to use Larky Admin protocol mapping; enter a model name to override',
														)}
													>
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															<Input
																aria-label="MAI Streaming Deployment"
																placeholder={t(
																	'留空使用 Larky Admin 实时流映射',
																	'Blank = Larky Admin Realtime mapping',
																)}
																value={maiStreamingDeployment}
																onChange={(e) => setMaiStreamingDeployment(e.target.value)}
																className="min-w-44 flex-1 font-basalt-mono"
															/>
															<Input
																aria-label="MAI Fast Model"
																placeholder={t(
																	'留空使用 Larky Admin 快转映射',
																	'Blank = Larky Admin Batch mapping',
																)}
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
														hint={t(
															'默认直连官方端点，自动派生 Live WebSocket 地址',
															'Connects to official endpoint by default; Live WebSocket URL is derived automatically',
														)}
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
														hint={t(
															'留空时自动读取本机 Magpie 的 Google Key，不向前端回传明文',
															'Leave blank to reuse local Magpie Google Key; plaintext keys are never sent back',
														)}
													>
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															{editingSttKey ? (
																<SensitiveInput
																	aria-label="Gemini API Key"
																	placeholder={t(
																		'留空以复用 Magpie Key，或输入自定义 Key',
																		'Leave blank to reuse Magpie Key, or enter custom key',
																	)}
																	revealLabel={t('显示凭证', 'Show key')}
																	hideLabel={t('隐藏凭证', 'Hide key')}
																	value={sttApiKeyDraft}
																	onChange={(e) => setSttApiKeyDraft(e.target.value)}
																	className="min-w-52 flex-1 font-basalt-mono"
																/>
															) : (
																<Badge tone={settings?.stt.hasApiKey ? 'success' : 'neutral'}>
																	<KeyRound className="size-basalt-icon-sm shrink-0" />
																	{settings?.stt.apiKeySource === 'magpie'
																		? t(
																				'已从 Magpie 自动读取 · ••••••••',
																				'Auto-loaded from Magpie · ••••••••',
																			)
																		: settings?.stt.apiKeySource === 'env'
																			? t('环境变量 · ••••••••', 'Env variable · ••••••••')
																			: settings?.stt.hasApiKey
																				? t('已保存 · ••••••••', 'Saved · ••••••••')
																				: t('未配置', 'Not set')}
																</Badge>
															)}
															<Button
																variant="outline"
																className="shrink-0 whitespace-nowrap"
																onClick={() => setEditingSttKey(!editingSttKey)}
															>
																{editingSttKey ? t('取消', 'Cancel') : t('替换', 'Replace')}
															</Button>
															<TestButton target="stt" onTest={onTestConnection} notify={notify} />
														</div>
													</Field>

													<Field
														label={t('流式与校准模型', 'Streaming & Batch Models')}
														hint={t(
															'Live 1 低延迟流式（抗噪/字母数字增强）+ Transcribe 1 批量（8h 词级时间戳，15 分钟内支持 8 说话人分离）',
															'Live 1 streaming (noisy/alphanumeric enhanced) + Transcribe 1 batch (up to 8h word timestamps, 8-speaker diarization under 15 min)',
														)}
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
													label={t('连接检查', 'Connection Check')}
													hint={t(
														'使用内置本地模拟引擎，不发起任何外部语音转录请求',
														'Uses built-in mock engine without making external transcription requests',
													)}
												>
													<div className="flex flex-wrap items-center gap-basalt-space-sm">
														<Badge tone="neutral">
															{t('Mock · 本地离线模拟', 'Mock · Local Offline')}
														</Badge>
														<TestButton target="stt" onTest={onTestConnection} notify={notify} />
													</div>
												</Field>
											)}

											<Separator />

											<Field
												label={t('离线批量转录', 'Offline Batch STT')}
												hint={t(
													'仅用于录制结束后的离线批量精转（实时流式仍由上方服务商负责）',
													'Offline batch transcription after recording ends (streaming stays on the provider above)',
												)}
											>
												<Select
													value={batchProvider}
													onValueChange={(v) => setBatchProvider(v as BatchSttProviderType)}
												>
													<SelectTrigger aria-label="Offline Batch Engine">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="auto">
															{t('跟随实时服务商默认设置', 'Follow Streaming Provider Default')}
														</SelectItem>
														<SelectItem value="kiwy">
															{t(
																'Kiwy 本地回环网关 (离线零云端成本)',
																'Kiwy Local Loopback Gateway (Offline)',
															)}
														</SelectItem>
													</SelectContent>
												</Select>
											</Field>

											{batchProvider === 'kiwy' ? (
												<>
													<Field
														label="Kiwy Gateway Base URL"
														hint={t(
															'本机回环地址，无需 API Key，不暴露宿主机模型路径',
															'Local loopback endpoint; no API key required and no host model paths exposed',
														)}
													>
														<div className="flex flex-wrap items-center gap-basalt-space-sm">
															<Input
																aria-label="Kiwy Gateway Base URL"
																placeholder="http://127.0.0.1:37070/v1"
																value={kiwyBaseUrl}
																onChange={(e) => setKiwyBaseUrl(e.target.value)}
																className="min-w-52 flex-1 font-basalt-mono"
															/>
															<TestButton target="kiwy" onTest={onTestConnection} notify={notify} />
														</div>
													</Field>

													<Field
														label={t('Kiwy 批量模型', 'Kiwy Batch Model')}
														hint={t(
															'填写 Kiwy 逻辑模型 ID 或别名（如 stt/default、cohere-transcribe-2.0）',
															'Logical model ID or alias managed by Kiwy (e.g. stt/default, cohere-transcribe-2.0)',
														)}
													>
														<Input
															aria-label="Kiwy Batch Model"
															placeholder="stt/default"
															value={kiwyModel}
															onChange={(e) => setKiwyModel(e.target.value)}
															className="font-basalt-mono"
														/>
													</Field>
												</>
											) : null}
										</LayerCard.Body>
									</LayerCard>
								</SectionRule>
							</section>

							<section id="set-audio-intel">
								<SectionRule
									title={t('音频智能与语调分析', 'Audio Intel & Tone Analysis')}
									hint={t(
										'云端 Decision 2 准实时语调分析（默认）与本机 Kiwy 网关声纹分离 / Audio-Jev 兜底',
										'Cloud Decision 2 live paralinguistics (default) & local Kiwy diarization / Audio-Jev fallback',
									)}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-layout">
											<Field
												label={t('语调与情绪引擎', 'Paralinguistics Engine')}
												hint={t(
													'Decision 2 基于音频 + 精校文本输出情绪/冲突/犹豫/紧迫 4 维度，零本地显存且会中实时生效；仅本地隐私模式下自动回退本地 Audio-Jev',
													'Decision 2 scores emotion, conflict, hesitation & urgency live from audio + transcript with 0 local VRAM; falls back to local Audio-Jev under local-only privacy',
												)}
											>
												<Select
													value={paralinguisticProvider}
													onValueChange={(v) =>
														setParalinguisticProvider(v as ParalinguisticProvider)
													}
												>
													<SelectTrigger aria-label={t('语调与情绪引擎', 'Paralinguistics Engine')}>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="decision2">
															{t(
																'Gemini Decision 2 · 云端音频+文本准实时（默认推荐，0 VRAM）',
																'Gemini Decision 2 · Cloud Audio+Text Live (Default, 0 VRAM)',
															)}
														</SelectItem>
														<SelectItem value="audio_jev">
															{t(
																'本地 Kiwy Audio-Jev · 会后闲置分析（需开启完整档位，~20 GB VRAM）',
																'Local Kiwy Audio-Jev · Post-Meeting Idle (Requires Full profile, ~20 GB VRAM)',
															)}
														</SelectItem>
														<SelectItem value="off">{t('关闭语调与情绪标注', 'Off')}</SelectItem>
													</SelectContent>
												</Select>
											</Field>

											<Separator />

											<div className="flex items-center justify-between gap-basalt-space-lg">
												<div className="space-y-basalt-space-xs">
													<Text size="md" bold>
														{t('启用本地音频智能', 'Enable Local Audio Intel')}
													</Text>
													<Text size="sm" tone="muted">
														{t(
															'开启后通过本机 Kiwy 网关执行实时说话人分离与副语言分析，权重与显存由 Kiwy 统一托管',
															'Runs real-time diarization and paralinguistics via local Kiwy gateway with unified weight & VRAM lifecycle',
														)}
													</Text>
												</div>
												<Switch
													aria-label={t('启用本地音频智能', 'Enable Local Audio Intel')}
													checked={audioIntelEnabled}
													onCheckedChange={setAudioIntelEnabled}
												/>
											</div>

											<Separator />

											<Field
												label={t('音频智能档位', 'Audio Intel Profile')}
												hint={t(
													'Nemotron 声纹分离仅占 ~142 MB 可全程常驻；Audio-Jev 仅对实质语句按需分析并由 Kiwy 空闲回收显存',
													'Nemotron diarization takes ~142 MB for live streaming; Audio-Jev runs on demand for substantive turns and is idle-reaped by Kiwy',
												)}
											>
												<Select
													value={audioIntelProfile}
													onValueChange={(v) => setAudioIntelProfile(v as AudioIntelProfile)}
												>
													<SelectTrigger aria-label={t('音频智能档位', 'Audio Intel Profile')}>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="diarization">
															{t(
																'仅说话人分离 · Nemotron-3 8-bit (~142 MB，日常推荐)',
																'Diarization Only · Nemotron-3 8-bit (~142 MB, recommended)',
															)}
														</SelectItem>
														<SelectItem value="full">
															{t(
																'完整声学理解 · Nemotron + Audio-Jev 情绪/冲突/犹豫/紧迫 (按需加载)',
																'Full Audio Intel · Nemotron + Audio-Jev 4-bit (on-demand)',
															)}
														</SelectItem>
													</SelectContent>
												</Select>
											</Field>

											<Field
												label={t('Kiwy 模型别名', 'Kiwy Model Aliases')}
												hint={t(
													'复用上方「语音转录」中的 Kiwy Base URL（默认 http://127.0.0.1:37070/v1），使用逻辑别名解耦权重路径',
													'Reuses Kiwy Base URL from Speech-to-Text (default http://127.0.0.1:37070/v1) with logical aliases',
												)}
											>
												<div className="flex flex-wrap items-center gap-basalt-space-sm">
													<Input
														aria-label={t('说话人分离模型', 'Diarization Model')}
														value={audioIntelDiarModel}
														onChange={(e) => setAudioIntelDiarModel(e.target.value)}
														className="min-w-40 flex-1 font-basalt-mono"
													/>
													<Input
														aria-label={t('声学决策模型', 'Audio-Jev Model')}
														value={audioIntelJevModel}
														onChange={(e) => setAudioIntelJevModel(e.target.value)}
														className="min-w-40 flex-1 font-basalt-mono"
													/>
												</div>
											</Field>

											<Separator />

											<Field
												label={t('Kiwy 音频智能状态', 'Kiwy Audio-Intel Status')}
												hint={t(
													'由本机 Kiwy 网关按需拉起 worker 并在空闲时自动卸载释放显存',
													'Kiwy spawns isolated MLX workers on demand and unloads them when idle',
												)}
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
															? t(
																	`Kiwy 就绪 · ${Math.round(audioIntelHealth.diarization.vramMb + audioIntelHealth.audioJev.vramMb)} MB VRAM`,
																	`Kiwy Ready · ${Math.round(audioIntelHealth.diarization.vramMb + audioIntelHealth.audioJev.vramMb)} MB VRAM`,
																)
															: audioIntelEnabled
																? t('Kiwy 未连接', 'Kiwy Offline')
																: t('已关闭', 'Disabled')}
													</Badge>
													<TestButton
														target="audioIntel"
														onTest={onTestConnection}
														notify={notify}
													/>
												</div>
											</Field>
										</LayerCard.Body>
									</LayerCard>
								</SectionRule>
							</section>
						</>
					) : null}

					{activeTab === 'models' ? (
						<section id="set-translation">
							<SectionRule
								title={t('翻译', 'Translation')}
								hint={t(
									'独立翻译模型与主模型并行运行，支持录制中随时切换',
									'Runs in parallel with the main LLM; toggleable during live sessions',
								)}
							>
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<div className="flex items-center justify-between gap-basalt-space-lg">
											<div className="space-y-basalt-space-xs">
												<Text size="md" bold>
													{t('新会议默认开启', 'Enable by Default')}
												</Text>
												<Text size="sm" tone="muted">
													{t(
														'默认关闭，录制时可在顶部栏随时切换',
														'Off by default; toggle anytime from the live banner',
													)}
												</Text>
											</div>
											<Switch
												aria-label={t('默认开启翻译', 'Enable translation by default')}
												checked={transEnabled}
												onCheckedChange={setTransEnabled}
											/>
										</div>

										<Separator />

										<Field label={t('目标语言', 'Target Language')}>
											<Select
												value={transLang}
												onValueChange={(v) => setTransLang(v as TranslationSettings['targetLang'])}
											>
												<SelectTrigger
													aria-label={t('目标语言', 'Target Language')}
													className="max-w-xs"
												>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="zh">简体中文</SelectItem>
													<SelectItem value="en">English</SelectItem>
													<SelectItem value="ja">日本語</SelectItem>
												</SelectContent>
											</Select>
										</Field>

										<Field label={t('翻译范围', 'Scope')}>
											<RadioGroup
												aria-label={t('翻译范围', 'Scope')}
												value={transScope}
												onValueChange={(v) => setTransScope(v as TranslationSettings['scope'])}
												className="flex flex-wrap items-center gap-basalt-space-lg"
											>
												<Radio.Item value="remote">{t('仅远端', 'Remote Only')}</Radio.Item>
												<Radio.Item value="all">{t('全部', 'All')}</Radio.Item>
												<Radio.Item value="auto">{t('跳过同语种', 'Smart Skip')}</Radio.Item>
											</RadioGroup>
										</Field>

										<Separator />

										<Field
											label={t('翻译模型 Base URL', 'Translation Base URL')}
											hint={t(
												'默认复用本机 Magpie，与主语言模型独立并行',
												'Defaults to local Magpie, running independently from main LLM',
											)}
										>
											<Input
												aria-label={t('翻译模型 Base URL', 'Translation Base URL')}
												value={transBaseUrl}
												onChange={(e) => setTransBaseUrl(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field
											label={t('翻译模型', 'Translation Model')}
											hint={t(
												'实时译文专用通道，不阻塞纪要整理与批注修订',
												'Dedicated channel so translation never blocks note revisions',
											)}
										>
											<Input
												aria-label={t('翻译模型', 'Translation Model')}
												value={transModel}
												onChange={(e) => setTransModel(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field label={t('翻译推理强度', 'Translation Reasoning Effort')}>
											<SegmentControl
												aria-label={t('翻译推理强度', 'Translation Reasoning Effort')}
												value={transReasoningEffort}
												onValueChange={(v) => setTransReasoningEffort(v as ReasoningEffort)}
												options={[
													{ value: 'low', label: t('低', 'Low') },
													{ value: 'medium', label: t('中', 'Medium') },
													{ value: 'high', label: t('高', 'High') },
												]}
											/>
										</Field>

										<Field
											label={t('翻译网关凭证', 'Translation Token')}
											hint={t(
												'仅返回 hasApiKey，不向前端回传明文',
												'Write-only; plaintext keys are never sent back',
											)}
										>
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												{editingTransKey ? (
													<SensitiveInput
														aria-label={t('翻译网关凭证', 'Translation Token')}
														placeholder={t('输入新的 Bearer Token', 'Enter new Bearer token')}
														revealLabel={t('显示凭证', 'Show token')}
														hideLabel={t('隐藏凭证', 'Hide token')}
														value={transApiKeyDraft}
														onChange={(e) => setTransApiKeyDraft(e.target.value)}
														className="min-w-52 flex-1 font-basalt-mono"
													/>
												) : (
													<Badge tone={settings?.translationLlm.hasApiKey ? 'success' : 'neutral'}>
														<KeyRound className="size-basalt-icon-sm shrink-0" />
														{settings?.translationLlm.hasApiKey
															? t('已保存 · ••••••••', 'Saved · ••••••••')
															: t('未配置', 'Not set')}
													</Badge>
												)}
												<Button
													variant="outline"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setEditingTransKey(!editingTransKey)}
												>
													{editingTransKey ? t('取消', 'Cancel') : t('替换', 'Replace')}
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
					) : null}

					{activeTab === 'audio' ? (
						<section id="set-live-translate">
							<SectionRule
								title={t('实时语音同传', 'Live Voice Interpretation')}
								hint={t(
									'Gemini 4 Live Translate · 低延迟同声传译音频输出，支持保音色与防回声直出',
									'Gemini 4 Live Translate · Low-latency simultaneous speech audio output with echo-free routing',
								)}
							>
								<LayerCard>
									<LayerCard.Body className="space-y-basalt-layout">
										<div className="flex items-center justify-between gap-basalt-space-lg">
											<div className="space-y-basalt-space-xs">
												<Text size="md" bold>
													{t('新会议默认开启语音同传', 'Enable Voice Interpret by Default')}
												</Text>
												<Text size="sm" tone="muted">
													{t(
														'默认关闭；录制时可随时在顶部广播栏一键开启并热切换语种',
														'Off by default; toggle and hot-swap languages anytime in the live stage bar',
													)}
												</Text>
											</div>
											<Switch
												aria-label={t(
													'新会议默认开启语音同传',
													'Enable live voice interpret by default',
												)}
												checked={ltEnabledByDefault}
												onCheckedChange={setLtEnabledByDefault}
											/>
										</div>

										<Separator />

										<Field
											label={t('声线与引擎模式', 'Voice & Engine Profile')}
											hint={t(
												'保音色克隆原说话人音色；标准音使用预置母语主播音色播报',
												'Preserve keeps speaker timbre; Native uses a crisp prebuilt voice with native accent',
											)}
										>
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												<SegmentControl
													aria-label={t('声线与引擎模式', 'Voice & Engine Profile')}
													value={ltProfile}
													onValueChange={(v) => setLtProfile(v as LiveTranslateProfile)}
													options={[
														{
															value: 'gemini-4-live-translate',
															label: t('Live Translate · 保音色', 'Live Translate · Preserve'),
														},
														{
															value: 'gemini-4-live-translate-native',
															label: t('Live Translate · 标准音', 'Live Translate · Native'),
														},
														{ value: 'gemini-4-live', label: 'Gemini 4 Live' },
													]}
												/>
												{ltProfile === 'gemini-4-live-translate-native' ? (
													<Select
														value={ltVoiceName}
														onValueChange={(v) => setLtVoiceName(v as LiveTranslateVoiceName)}
													>
														<SelectTrigger
															aria-label={t('预置播报音色', 'Prebuilt Voice')}
															className="w-36"
														>
															<SelectValue />
														</SelectTrigger>
														<SelectContent>
															{LIVE_TRANSLATE_VOICES.map((voice) => (
																<SelectItem key={voice} value={voice}>
																	{voice}
																</SelectItem>
															))}
														</SelectContent>
													</Select>
												) : null}
											</div>
										</Field>

										<div className="grid gap-basalt-layout sm:grid-cols-2">
											<Field label={t('默认目标语言', 'Default Target Language')}>
												<Select
													value={ltTargetLanguage}
													onValueChange={(v) => setLtTargetLanguage(v as LiveTranslateLanguageCode)}
												>
													<SelectTrigger
														aria-label={t('同传默认目标语言', 'Live Interpret Target Language')}
													>
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{LIVE_TRANSLATE_LANGUAGES.map((lang) => (
															<SelectItem key={lang.code} value={lang.code}>
																{locale === 'en' ? lang.labelEn : lang.label}
															</SelectItem>
														))}
													</SelectContent>
												</Select>
											</Field>

											<Field
												label={t('默认监听音轨', 'Default Source Track')}
												hint={t(
													'纯麦会议会自动回落到我方麦克风',
													'Mic-only meetings automatically follow microphone input',
												)}
											>
												<SegmentControl
													aria-label={t('默认监听音轨', 'Default Source Track')}
													value={ltSourceTrack}
													onValueChange={(v) => setLtSourceTrack(v as LiveTranslateSourceTrack)}
													options={[
														{ value: 'remote', label: t('仅对方', 'Remote') },
														{ value: 'mic', label: t('仅我方', 'Mic') },
														{ value: 'both', label: t('双轨', 'Both') },
													]}
												/>
											</Field>
										</div>

										<Field
											label={t('音频输出路由', 'Audio Output Route')}
											hint={t(
												'智能防回声在连接 macOS Helper 时由原生进程直出，ScreenCaptureKit 自动排除同传声音，零回声污染',
												'Auto routes through macOS Helper when connected so ScreenCaptureKit excludes translated audio with zero loopback',
											)}
										>
											<SegmentControl
												aria-label={t('音频输出路由', 'Audio Output Route')}
												value={ltOutputRoute}
												onValueChange={(v) => setLtOutputRoute(v as LiveTranslateOutputRoute)}
												options={[
													{ value: 'auto', label: t('智能防回声', 'Auto Echo-Free') },
													{ value: 'helper', label: t('macOS 原生直出', 'macOS Helper') },
													{ value: 'browser', label: t('浏览器 Web Audio', 'Browser Web Audio') },
												]}
											/>
										</Field>

										<div className="grid gap-basalt-layout sm:grid-cols-2">
											<Field label={t('默认输出音量', 'Default Output Volume')}>
												<div className="flex items-center gap-basalt-space-sm pt-1">
													<Slider
														min={0}
														max={150}
														step={5}
														value={[ltVolumePct]}
														labels={[t('默认输出音量', 'Default output volume')]}
														className="flex-1"
														onValueChange={([v]) => {
															if (typeof v === 'number') setLtVolumePct(v)
														}}
													/>
													<span className="w-11 text-right font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
														{ltVolumePct}%
													</span>
												</div>
											</Field>

											<div className="flex items-center justify-between gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 bg-basalt-muted/25 px-3 py-2">
												<div className="space-y-0.5">
													<Text size="sm" bold>
														{t('注入热词表', 'Inject Glossary')}
													</Text>
													<Text size="xs" tone="muted">
														{t(
															'提示 Gemini 保留 glossary.md 专有名词',
															'Preserve glossary.md terms in speech',
														)}
													</Text>
												</div>
												<Switch
													aria-label={t('同传注入热词表', 'Inject glossary into live interpret')}
													checked={ltUseGlossary}
													onCheckedChange={setLtUseGlossary}
												/>
											</div>
										</div>

										<Separator />

										<Field
											label={t('Live Translate API Base URL', 'Live Translate API Base URL')}
											hint={t(
												'自动派生 v1beta BidiGenerateContent WebSocket 地址',
												'Automatically derives v1beta BidiGenerateContent WebSocket URL',
											)}
										>
											<Input
												aria-label="Live Translate API Base URL"
												value={ltBaseUrl}
												onChange={(e) => setLtBaseUrl(e.target.value)}
												className="font-basalt-mono"
											/>
										</Field>

										<Field
											label={t('同传专用 Gemini API Key', 'Live Translate Gemini API Key')}
											hint={t(
												'留空时自动依次复用 语音转录 Key → 环境变量 → 本机 Magpie Google Key',
												'Leave blank to reuse STT Gemini Key → Env → local Magpie Google Key automatically',
											)}
										>
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												{editingLtKey ? (
													<SensitiveInput
														aria-label={t(
															'同传专用 Gemini API Key',
															'Live Translate Gemini API Key',
														)}
														placeholder={t(
															'留空以自动复用，或输入专用 Key',
															'Leave blank to auto-reuse, or enter dedicated key',
														)}
														revealLabel={t('显示凭证', 'Show key')}
														hideLabel={t('隐藏凭证', 'Hide key')}
														value={ltApiKeyDraft}
														onChange={(e) => setLtApiKeyDraft(e.target.value)}
														className="min-w-52 flex-1 font-basalt-mono"
													/>
												) : (
													<Badge tone={settings?.liveTranslate.hasApiKey ? 'success' : 'neutral'}>
														<KeyRound className="size-basalt-icon-sm shrink-0" />
														{settings?.liveTranslate.apiKeySource === 'magpie'
															? t(
																	'已从 Magpie 自动读取 · ••••••••',
																	'Auto-loaded from Magpie · ••••••••',
																)
															: settings?.liveTranslate.apiKeySource === 'stt'
																? t(
																		'复用语音转录 Key · ••••••••',
																		'Reusing STT Gemini Key · ••••••••',
																	)
																: settings?.liveTranslate.apiKeySource === 'env'
																	? t('环境变量 · ••••••••', 'Env variable · ••••••••')
																	: settings?.liveTranslate.hasApiKey
																		? t('已保存 · ••••••••', 'Saved · ••••••••')
																		: t('未配置', 'Not set')}
													</Badge>
												)}
												<Button
													variant="outline"
													className="shrink-0 whitespace-nowrap"
													onClick={() => setEditingLtKey(!editingLtKey)}
												>
													{editingLtKey ? t('取消', 'Cancel') : t('替换', 'Replace')}
												</Button>
												<TestButton
													target="liveTranslate"
													onTest={onTestConnection}
													notify={notify}
												/>
											</div>
										</Field>
									</LayerCard.Body>
								</LayerCard>
							</SectionRule>
						</section>
					) : null}

					{activeTab === 'integrations' ? (
						<>
							<section id="set-open-platform">
								<SectionRule
									title={t('开放平台 · MCP', 'Open Platform · MCP')}
									hint={t(
										'随 Daemon 自动启停的本地 Streamable HTTP MCP 端点，无需单独启动命令，供外部 AI Agent 读写日程、检索纪要与回写待办',
										'Daemon-embedded Streamable HTTP MCP endpoint that starts and stops automatically with the daemon for external AI agents',
									)}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-layout">
											<div className="flex flex-wrap items-center gap-basalt-space-sm">
												<Badge tone="success" dot>
													{t('随 Daemon 自动启停', 'Auto-managed by Daemon')}
												</Badge>
												<Badge tone="info">
													<Plug className="size-basalt-icon-sm shrink-0" />
													{t('19 个工具', '19 Tools')}
												</Badge>
												<Badge tone="neutral">{t('6 个只读资源', '6 Read-Only Resources')}</Badge>
												<Badge tone="neutral">Streamable HTTP</Badge>
												<Badge tone="neutral">{t('仅限本机回环', 'Loopback Only')}</Badge>
												<Badge tone="neutral">{t('零密钥暴露', 'Zero Secrets')}</Badge>
											</div>

											<Field
												label={t('MCP 端点 (Streamable HTTP)', 'MCP Endpoint (Streamable HTTP)')}
												hint={t(
													'Daemon 启动时自动挂载于本机回环端口，握手自带使用说明（roso://guide.md），无需单独运行 CLI',
													'Automatically mounted on loopback when the daemon runs with built-in protocol instructions (roso://guide.md)',
												)}
											>
												<Input
													readOnly
													aria-label={t(
														'MCP 端点 (Streamable HTTP)',
														'MCP endpoint (Streamable HTTP)',
													)}
													value={MCP_ENDPOINT_URL}
													className="font-basalt-mono"
												/>
											</Field>

											<CodeBlock
												title={t(
													'宿主客户端配置 (mcpServers.json)',
													'Host Client Config (mcpServers.json)',
												)}
												icon={<Terminal />}
												copyable
											>
												{MCP_SNIPPET_JSON}
											</CodeBlock>
										</LayerCard.Body>
									</LayerCard>
								</SectionRule>
							</section>

							<section id="set-plugins">
								<SectionRule
									title={t('插件管理', 'Plugins')}
									hint={t(
										'内置插件与本地工作区插件清单及最小权限声明',
										'Built-in and local workspace plugin manifests with least-privilege permissions',
									)}
								>
									<LayerCard>
										<LayerCard.Body className="space-y-basalt-space-md">
											{plugins.map((plugin) => (
												<LayerCard key={plugin.id} padding="sm">
													<div className="flex items-start justify-between gap-basalt-space-lg">
														<div className="min-w-0 flex-1 space-y-basalt-space-sm">
															<div className="flex flex-wrap items-center gap-basalt-space-md">
																<Text bold>{plugin.name}</Text>
																<Badge tone={plugin.source === 'workspace' ? 'warning' : 'neutral'}>
																	{plugin.source === 'workspace'
																		? t('工作区本地', 'Workspace Local')
																		: t('内置受信任', 'Built-in')}
																</Badge>
																<Badge tone="neutral">
																	{plugin.runtime.kind === 'stdio'
																		? `stdio · ${plugin.runtime.command}`
																		: 'node · ESM'}
																</Badge>
																{plugin.scopes.map((scope) => (
																	<Badge key={scope} tone="info">
																		{scope === 'meeting'
																			? t('单场', 'Single Meeting')
																			: t('跨会议', 'Cross-Meeting')}
																	</Badge>
																))}
															</div>
															<Text size="sm" tone="muted">
																{plugin.description}
															</Text>
															<div className="flex flex-wrap gap-basalt-space-md">
																{plugin.permissions.map((permission) => (
																	<Badge
																		key={permission}
																		tone={
																			permission === 'network:external' ||
																			permission === 'audio:read'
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
															aria-label={t(`启用 ${plugin.name}`, `Enable ${plugin.name}`)}
															checked={plugin.enabled}
															onCheckedChange={(enabled) => {
																const currentIds = plugins.filter((p) => p.enabled).map((p) => p.id)
																const nextIds = enabled
																	? [...new Set([...currentIds, plugin.id])]
																	: currentIds.filter((id) => id !== plugin.id)
																void onSaveSettings({ enabledPlugins: nextIds }).then(() =>
																	notify(
																		t(
																			`${plugin.name} 已${enabled ? '启用' : '停用'}`,
																			`${plugin.name} ${enabled ? 'enabled' : 'disabled'}`,
																		),
																	),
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
						</>
					) : null}
				</div>
			</div>
		</div>
	)
}
