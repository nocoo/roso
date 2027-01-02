import {
	Badge,
	Button,
	Field,
	Popover,
	PopoverContent,
	PopoverTrigger,
	SegmentControl,
	Separator,
	Spinner,
	Switch,
	Text,
	toast,
} from '@nocoo/basalt'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@nocoo/basalt/components/select'
import { Slider } from '@nocoo/basalt/components/slider'
import {
	AlertTriangle,
	Headphones,
	RefreshCw,
	ShieldCheck,
	Volume2,
	VolumeX,
} from '@nocoo/basalt/icons'
import { useEffect, useState, useSyncExternalStore } from 'react'
import {
	getLiveTranslateLanguage,
	LIVE_TRANSLATE_LANGUAGES,
	LIVE_TRANSLATE_VOICES,
} from '../../shared/liveTranslate.ts'
import type {
	LiveTranslateLanguageCode,
	LiveTranslateOutputRoute,
	LiveTranslateProfile,
	LiveTranslateSourceTrack,
	LiveTranslateVoiceName,
	MeetingLiveTranslateState,
	PublicAppSettings,
	RecordingMode,
	UpdateMeetingLiveTranslateInput,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import type {
	BrowserAudioOutputDevice,
	LiveTranslateAudioMetrics,
} from '../viewmodels/useLiveTranslateAudio.ts'

export interface LiveInterpretAudioHandle {
	audioSuspended: boolean
	supportsSinkId: boolean
	outputDevices: BrowserAudioOutputDevice[]
	selectedDeviceId: string
	readonly metrics: LiveTranslateAudioMetrics
	getMetrics: () => LiveTranslateAudioMetrics
	subscribeMetrics: (listener: () => void) => () => void
	unlockAudio: () => Promise<void>
	flush: () => void
	refreshOutputDevices: () => Promise<void>
	setOutputDevice: (deviceId: string) => Promise<void>
}

const IDLE_AUDIO_METRICS: LiveTranslateAudioMetrics = {
	bufferedMs: 0,
	targetMs: 480,
	playing: false,
	rmsDb: -90,
	underruns: 0,
}

const NOOP_SUBSCRIBE = () => () => {}
const GET_IDLE_METRICS = () => IDLE_AUDIO_METRICS

function useScopedAudioMetrics(
	audio: LiveInterpretAudioHandle,
	active: boolean,
): LiveTranslateAudioMetrics {
	return useSyncExternalStore(
		active ? audio.subscribeMetrics : NOOP_SUBSCRIBE,
		active ? audio.getMetrics : GET_IDLE_METRICS,
		GET_IDLE_METRICS,
	)
}

export function buildFallbackLiveTranslateState(
	meetingId: string,
	mode: RecordingMode,
	settings: PublicAppSettings | null,
	helperPlaybackSupported: boolean,
): MeetingLiveTranslateState {
	const cfg = settings?.liveTranslate
	const sourceTrack = cfg?.sourceTrack ?? 'remote'
	const effectiveSourceTrack: LiveTranslateSourceTrack =
		mode === 'mic' ? 'mic' : mode === 'remote' ? 'remote' : sourceTrack
	const outputRoute = cfg?.outputRoute ?? 'auto'
	const activeOutputRoute: 'helper' | 'browser' =
		outputRoute === 'browser'
			? 'browser'
			: outputRoute === 'helper'
				? helperPlaybackSupported
					? 'helper'
					: 'browser'
				: helperPlaybackSupported && mode !== 'mic'
					? 'helper'
					: 'browser'
	return {
		meetingId,
		enabled: false,
		phase: 'off',
		profile: cfg?.profile ?? 'gemini-4-live-translate',
		voiceName: cfg?.voiceName ?? 'Charon',
		targetLanguage: cfg?.targetLanguage ?? 'zh-CN',
		sourceTrack,
		effectiveSourceTrack,
		outputRoute,
		activeOutputRoute,
		volume: cfg?.volume ?? 1,
		muted: false,
		latencyMs: null,
		speaking: false,
		level: 0,
		sourceText: '',
		translatedText: '',
		translatedAudioSec: 0,
	}
}

export function LiveInterpretControls({
	meetingId,
	mode,
	paused,
	state,
	settings,
	helperPlaybackSupported,
	audio,
	onUpdate,
	onFlush,
	onOpenSettings,
}: {
	meetingId: string
	mode: RecordingMode
	paused: boolean
	state: MeetingLiveTranslateState
	settings: PublicAppSettings | null
	helperPlaybackSupported: boolean
	audio: LiveInterpretAudioHandle
	onUpdate: (meetingId: string, patch: UpdateMeetingLiveTranslateInput) => Promise<unknown>
	onFlush: (meetingId: string) => Promise<unknown>
	onOpenSettings: () => void
}) {
	const { isEn, t } = useI18n()
	const [open, setOpen] = useState(false)
	const [busy, setBusy] = useState(false)
	const [volumeDraft, setVolumeDraft] = useState<number>(Math.round(state.volume * 100))

	useEffect(() => {
		setVolumeDraft(Math.round(state.volume * 100))
	}, [state.volume])

	const liveMetrics = useScopedAudioMetrics(
		audio,
		state.enabled && state.activeOutputRoute === 'browser',
	)
	const lang = getLiveTranslateLanguage(state.targetLanguage)
	const isMockStt = settings?.stt.provider === 'mock'
	const hasGeminiKey = Boolean(isMockStt || settings?.liveTranslate.hasApiKey)
	const isConnecting = state.enabled && state.phase === 'connecting'
	const isError = state.phase === 'error'
	const isSpeaking =
		state.enabled &&
		!paused &&
		!state.muted &&
		(state.speaking || (state.activeOutputRoute === 'browser' && liveMetrics.playing))

	const applyPatch = async (patch: UpdateMeetingLiveTranslateInput) => {
		setBusy(true)
		try {
			if (patch.enabled === true || patch.muted === false) {
				await audio.unlockAudio()
			}
			await onUpdate(meetingId, patch)
		} catch (err) {
			toast.danger(
				err instanceof Error
					? err.message
					: t('更新语音同传设置失败', 'Failed to update live interpret'),
			)
		} finally {
			setBusy(false)
		}
	}

	const phaseBadge = (() => {
		if (!state.enabled) return { tone: 'neutral' as const, label: t('已关闭', 'Off') }
		if (paused || state.phase === 'paused') {
			return { tone: 'warning' as const, label: t('已暂停', 'Paused') }
		}
		if (isError) return { tone: 'danger' as const, label: t('连接异常', 'Error') }
		if (isConnecting) return { tone: 'info' as const, label: t('连接中…', 'Connecting…') }
		if (state.muted) return { tone: 'warning' as const, label: t('已静音', 'Muted') }
		if (isSpeaking) return { tone: 'success' as const, label: t('播报中', 'Speaking') }
		return { tone: 'success' as const, label: t('同传监听中', 'Listening') }
	})()

	const triggerTitle = !state.enabled
		? t(
				'Gemini 4 实时语音同传已关闭 · 点击开启',
				'Gemini 4 Live Interpret off · Click to configure',
			)
		: state.muted
			? t(`实时语音同传已静音 (${lang.label}) · 点击设置`, `Live Interpret muted (${lang.labelEn})`)
			: t(
					`Gemini 4 实时语音同传 → ${lang.label} (${state.activeOutputRoute === 'helper' ? 'macOS 零回声' : 'Web Audio'})`,
					`Gemini 4 Live Interpret → ${lang.labelEn} (${state.activeOutputRoute === 'helper' ? 'macOS echo-free' : 'Web Audio'})`,
				)

	return (
		<div className="inline-flex shrink-0 items-center gap-1">
			{state.enabled ? (
				<Button
					size="icon-sm"
					variant={state.muted ? 'secondary' : 'ghost'}
					icon={state.muted ? <VolumeX /> : <Volume2 />}
					data-testid="live-translate-mute"
					aria-label={
						state.muted
							? t('取消同传静音', 'Unmute interpreter')
							: t('静音同传音频', 'Mute interpreter')
					}
					aria-pressed={state.muted}
					title={
						state.muted
							? t('取消静音', 'Unmute voice output')
							: t('一键静音同传输出', 'Mute voice output')
					}
					className={`roso-interpret-mute ${state.muted ? 'is-muted' : ''}`}
					disabled={busy}
					onClick={() => void applyPatch({ muted: !state.muted })}
				/>
			) : null}

			<Popover
				open={open}
				onOpenChange={(next) => {
					setOpen(next)
					if (next) void audio.refreshOutputDevices()
				}}
			>
				<PopoverTrigger asChild>
					<button
						type="button"
						data-testid="live-translate-trigger"
						aria-label={t('实时语音同传设置', 'Live voice interpretation')}
						aria-pressed={state.enabled}
						title={triggerTitle}
						className={`roso-interpret-trigger whitespace-nowrap ${state.enabled ? 'is-on' : ''} ${isSpeaking ? 'is-speaking' : ''} ${state.muted ? 'is-muted' : ''} ${isError ? 'is-error' : ''}`}
					>
						{isConnecting ? (
							<Spinner size="sm" />
						) : (
							<Headphones className="size-basalt-icon shrink-0" />
						)}
						<span className="font-basalt-mono text-basalt-xs font-semibold">
							{state.enabled ? lang.short : t('同传', 'Live')}
						</span>
						{isSpeaking ? (
							<span className="roso-interpret-eq" aria-hidden="true">
								<i />
								<i />
								<i />
							</span>
						) : null}
					</button>
				</PopoverTrigger>

				<PopoverContent side="bottom" align="end" sideOffset={8} className="w-88 p-0">
					<div className="space-y-basalt-space-lg p-basalt-space-lg">
						<div className="flex items-start justify-between gap-basalt-space-sm">
							<div className="min-w-0 space-y-1">
								<div className="flex items-center gap-basalt-space-lg">
									<Headphones className="size-basalt-icon-lg shrink-0 text-basalt-link" />
									<Text size="sm" className="font-semibold">
										{t('实时语音同传', 'Live Voice Interpret')}
									</Text>
									<Badge tone={phaseBadge.tone} dot>
										{phaseBadge.label}
									</Badge>
								</div>
								<Text size="xs" tone="muted" variant="mono" className="truncate">
									Gemini 4 Live · {state.profile}
								</Text>
							</div>
							<Switch
								data-testid="live-translate-switch"
								aria-label={t('开启实时语音同传', 'Enable live voice interpretation')}
								checked={state.enabled}
								disabled={busy}
								onCheckedChange={(checked) => void applyPatch({ enabled: checked })}
							/>
						</div>

						{!hasGeminiKey ? (
							<div className="flex items-center justify-between gap-2 rounded-basalt-md border border-basalt-warning/40 bg-basalt-warning-tint px-3 py-2 text-basalt-xs">
								<span className="min-w-0 text-basalt-foreground">
									{t('未检测到 Gemini API Key', 'Gemini API Key not configured')}
								</span>
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										setOpen(false)
										onOpenSettings()
									}}
								>
									{t('去设置', 'Settings')}
								</Button>
							</div>
						) : null}

						{isError && state.error ? (
							<div className="flex items-center justify-between gap-2 rounded-basalt-md border border-basalt-danger/40 bg-basalt-danger-tint px-3 py-2 text-basalt-xs">
								<span className="min-w-0 truncate text-basalt-danger" title={state.error}>
									{state.error}
								</span>
								<Button
									size="sm"
									variant="outline"
									onClick={() => void applyPatch({ enabled: true })}
								>
									{t('重连', 'Retry')}
								</Button>
							</div>
						) : null}

						{state.enabled && state.activeOutputRoute === 'browser' && audio.audioSuspended ? (
							<div className="flex items-center justify-between gap-2 rounded-basalt-md border border-basalt-info/40 bg-basalt-info-tint px-3 py-2 text-basalt-xs">
								<span className="min-w-0 text-basalt-foreground">
									{t('浏览器拦截了自动播放', 'Browser suspended audio output')}
								</span>
								<Button size="sm" variant="secondary" onClick={() => void audio.unlockAudio()}>
									{t('恢复声音', 'Unlock Audio')}
								</Button>
							</div>
						) : null}

						<Separator />

						<Field label={t('目标语言（即时热切换）', 'Target Language (Hot-Swap)')}>
							<fieldset
								className="roso-interpret-lang-grid m-0 border-0 p-0"
								aria-label={t('同传目标语言', 'Interpret target language')}
							>
								{LIVE_TRANSLATE_LANGUAGES.map((item) => {
									const active = state.targetLanguage === item.code
									return (
										<Button
											key={item.code}
											size="sm"
											variant={active ? 'secondary' : 'outline'}
											aria-pressed={active}
											disabled={busy}
											data-testid={`live-translate-lang-${item.code}`}
											className={`roso-interpret-lang-btn ${active ? 'is-active' : ''}`}
											onClick={() =>
												void applyPatch({
													targetLanguage: item.code as LiveTranslateLanguageCode,
												})
											}
										>
											<span className="font-basalt-mono text-basalt-xs font-semibold">
												{item.short}
											</span>
											<span className="truncate text-basalt-xs">
												{isEn ? item.labelEn.split(' ')[0] : item.label.split(' ')[0]}
											</span>
										</Button>
									)
								})}
							</fieldset>
						</Field>

						<Field label={t('声线与引擎', 'Voice & Engine')}>
							<div className="space-y-basalt-space-sm">
								<SegmentControl
									aria-label={t('声线与引擎', 'Voice & Engine')}
									appearance="surface"
									fullWidth
									value={state.profile}
									onValueChange={(v) => void applyPatch({ profile: v as LiveTranslateProfile })}
									options={[
										{ value: 'gemini-4-live-translate', label: t('保音色', 'Preserve') },
										{ value: 'gemini-4-live-translate-native', label: t('标准音', 'Native') },
										{ value: 'gemini-4-live', label: t('Live 通用', 'Live 4') },
									]}
								/>
								{state.profile === 'gemini-4-live-translate-native' ? (
									<Select
										value={state.voiceName}
										onValueChange={(v) =>
											void applyPatch({ voiceName: v as LiveTranslateVoiceName })
										}
									>
										<SelectTrigger aria-label={t('标准播报音色', 'Prebuilt voice')}>
											<SelectValue />
										</SelectTrigger>
										<SelectContent className="flex max-h-[min(20rem,calc(var(--radix-select-content-available-height,70dvh)-0.5rem))] flex-col [&_[data-radix-select-viewport]]:min-h-0 [&_[data-radix-select-viewport]]:flex-1 [&_[data-radix-select-viewport]]:overflow-y-auto">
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

						<div className="grid grid-cols-1 gap-basalt-space-sm">
							<Field
								label={
									mode === 'mic' && state.sourceTrack !== 'mic'
										? t(
												'监听音轨 · 当前仅麦模式已自动跟随我方',
												'Source Track · Following Mic-only mode',
											)
										: t('监听音轨', 'Source Track')
								}
							>
								<SegmentControl
									aria-label={t('监听音轨', 'Source Track')}
									appearance="surface"
									fullWidth
									value={state.sourceTrack}
									onValueChange={(v) =>
										void applyPatch({ sourceTrack: v as LiveTranslateSourceTrack })
									}
									options={[
										{ value: 'remote', label: t('仅对方', 'Remote') },
										{ value: 'mic', label: t('仅我方', 'Mic') },
										{ value: 'both', label: t('双轨', 'Both') },
									]}
								/>
							</Field>

							<Field label={t('音频输出路由', 'Audio Output Route')}>
								<div className="space-y-basalt-space-sm">
									<SegmentControl
										aria-label={t('音频输出路由', 'Audio Output Route')}
										appearance="surface"
										fullWidth
										value={state.outputRoute}
										onValueChange={(v) =>
											void applyPatch({ outputRoute: v as LiveTranslateOutputRoute })
										}
										options={[
											{ value: 'auto', label: t('智能防回声', 'Auto') },
											{ value: 'helper', label: t('macOS 原生', 'Helper') },
											{ value: 'browser', label: t('浏览器', 'Browser') },
										]}
									/>

									<div className="flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
										{state.activeOutputRoute === 'helper' ? (
											<span className="inline-flex items-center gap-basalt-space-lg text-basalt-success">
												<ShieldCheck className="size-basalt-icon shrink-0" />
												{t(
													'macOS Helper 零回声直出（自动排除录制）',
													'macOS Helper echo-free output (excluded from capture)',
												)}
											</span>
										) : (
											<span className="inline-flex items-center gap-basalt-space-lg">
												{mode !== 'mic' ? (
													<AlertTriangle className="size-basalt-icon shrink-0 text-basalt-warning" />
												) : (
													<Volume2 className="size-basalt-icon shrink-0 text-basalt-link" />
												)}
												{mode !== 'mic'
													? helperPlaybackSupported
														? t(
																'浏览器输出 · 建议佩戴耳机或切回智能防回声',
																'Browser output · Use headphones or Auto echo-free',
															)
														: t(
																'Web Audio 输出 · 建议佩戴耳机避免回声',
																'Web Audio output · Headphones recommended',
															)
													: t('Web Audio 自适应缓冲输出', 'Web Audio adaptive jitter-buffer')}
											</span>
										)}
									</div>

									{state.activeOutputRoute === 'browser' &&
									audio.supportsSinkId &&
									audio.outputDevices.length > 0 ? (
										<Select
											value={audio.selectedDeviceId || 'default'}
											onValueChange={(v) => void audio.setOutputDevice(v)}
										>
											<SelectTrigger aria-label={t('浏览器输出设备', 'Browser output device')}>
												<SelectValue />
											</SelectTrigger>
											<SelectContent className="flex max-h-[min(20rem,calc(var(--radix-select-content-available-height,70dvh)-0.5rem))] flex-col [&_[data-radix-select-viewport]]:min-h-0 [&_[data-radix-select-viewport]]:flex-1 [&_[data-radix-select-viewport]]:overflow-y-auto">
												{audio.outputDevices.map((dev) => (
													<SelectItem key={dev.deviceId} value={dev.deviceId}>
														{dev.label}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									) : null}
								</div>
							</Field>
						</div>

						<Field label={t('同传输出音量', 'Output Volume')}>
							<div className="flex items-center gap-basalt-space-sm">
								<Button
									size="icon-sm"
									variant={state.muted ? 'secondary' : 'ghost'}
									icon={state.muted ? <VolumeX /> : <Volume2 />}
									aria-label={state.muted ? t('取消静音', 'Unmute') : t('静音', 'Mute')}
									onClick={() => void applyPatch({ muted: !state.muted })}
								/>
								<Slider
									min={0}
									max={150}
									step={5}
									value={[state.muted ? 0 : volumeDraft]}
									labels={[t('同传音量', 'Interpreter volume')]}
									className="flex-1"
									onValueChange={([val]) => {
										if (typeof val === 'number') setVolumeDraft(val)
									}}
									onValueCommit={([val]) => {
										if (typeof val === 'number') {
											void applyPatch({
												volume: val / 100,
												...(val > 0 && state.muted ? { muted: false } : {}),
											})
										}
									}}
								/>
								<span className="w-10 shrink-0 text-right font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
									{state.muted ? '0%' : `${volumeDraft}%`}
								</span>
								{state.enabled ? (
									<Button
										size="sm"
										variant="outline"
										icon={<RefreshCw />}
										aria-label={t('清空音频缓冲', 'Flush audio buffer')}
										title={t('清空当前缓冲以追齐最新发言', 'Flush buffered audio to catch up')}
										onClick={() => {
											audio.flush()
											void onFlush(meetingId).catch(() => {})
										}}
									/>
								) : null}
							</div>
						</Field>

						{state.enabled ? (
							<>
								<Separator />
								<div className="flex flex-wrap items-center justify-between gap-2 font-basalt-mono text-basalt-xs text-basalt-muted-foreground tabular-nums">
									<span>
										{state.latencyMs !== null
											? t(`首音 ${state.latencyMs}ms`, `TTFA ${state.latencyMs}ms`)
											: t('等待首句语音', 'Waiting for speech')}
									</span>
									{state.activeOutputRoute === 'browser' ? (
										<span>
											{t(
												`缓冲 ${liveMetrics.bufferedMs}/${liveMetrics.targetMs}ms`,
												`Buf ${liveMetrics.bufferedMs}/${liveMetrics.targetMs}ms`,
											)}
										</span>
									) : (
										<span>{t('零回声通道', 'Echo-free')}</span>
									)}
									<span>{state.translatedAudioSec.toFixed(1)}s</span>
								</div>
							</>
						) : null}
					</div>
				</PopoverContent>
			</Popover>
		</div>
	)
}

const RIBBON_HOLD_MS = 4200

export function LiveInterpretRibbon({
	state,
	paused,
	audio,
	onToggleMute,
}: {
	state: MeetingLiveTranslateState
	paused: boolean
	audio: LiveInterpretAudioHandle
	onToggleMute: () => void
}) {
	const { isEn, t } = useI18n()
	const [heldText, setHeldText] = useState('')

	useEffect(() => {
		if (!state.enabled || paused) {
			setHeldText('')
			return
		}
		if (state.translatedText.trim()) {
			setHeldText(state.translatedText.trim())
			return
		}
		if (!heldText) return
		const timer = window.setTimeout(() => setHeldText(''), RIBBON_HOLD_MS)
		return () => window.clearTimeout(timer)
	}, [state.enabled, paused, state.translatedText, heldText])

	const liveMetrics = useScopedAudioMetrics(
		audio,
		state.enabled && !paused && state.activeOutputRoute === 'browser',
	)
	if (!state.enabled) return null

	const lang = getLiveTranslateLanguage(state.targetLanguage)
	const liveText = state.translatedText.trim()
	const displayText = liveText || heldText
	const lingering = !liveText && Boolean(heldText)
	const isSpeaking =
		!paused &&
		!state.muted &&
		(state.speaking || (state.activeOutputRoute === 'browser' && liveMetrics.playing))

	return (
		<div
			data-testid="live-translate-ribbon"
			className={`roso-interpret-ribbon ${isSpeaking ? 'is-speaking' : ''} ${state.muted ? 'is-muted' : ''}`}
		>
			<div className="flex shrink-0 items-center gap-2">
				<span className="roso-interpret-ribbon-badge font-basalt-mono">
					<Headphones className="size-basalt-icon-sm shrink-0" />
					<span>{lang.short}</span>
					{isSpeaking ? (
						<span className="roso-interpret-eq" aria-hidden="true">
							<i />
							<i />
							<i />
						</span>
					) : null}
				</span>
			</div>

			<div className="min-w-0 flex-1 truncate text-basalt-xs">
				{displayText ? (
					<span
						className={`text-basalt-foreground ${lingering ? 'opacity-70' : 'font-medium'}`}
						title={displayText}
					>
						{displayText}
					</span>
				) : paused ? (
					<span className="text-basalt-muted-foreground">
						{t('实时语音同传已暂停，继续录制后自动恢复', 'Live voice interpret paused')}
					</span>
				) : state.phase === 'connecting' ? (
					<span className="text-basalt-muted-foreground">
						{t('正在连接 Gemini 4 Live Translate…', 'Connecting to Gemini 4 Live Translate…')}
					</span>
				) : state.phase === 'error' ? (
					<span className="text-basalt-danger">
						{state.error || t('语音同传连接异常', 'Live voice interpret error')}
					</span>
				) : (
					<span className="text-basalt-muted-foreground">
						{isEn
							? `Simultaneous audio ready → ${lang.labelEn} (${state.effectiveSourceTrack})`
							: `同传就绪 · 正在监听${state.effectiveSourceTrack === 'mic' ? '我方' : state.effectiveSourceTrack === 'both' ? '双轨' : '对方'}发言 → ${lang.label}`}
					</span>
				)}
			</div>

			<div className="flex shrink-0 items-center gap-2">
				{state.activeOutputRoute === 'browser' && audio.audioSuspended ? (
					<Button size="sm" variant="secondary" onClick={() => void audio.unlockAudio()}>
						{t('恢复声音', 'Unlock Audio')}
					</Button>
				) : (
					<span className="hidden font-basalt-mono text-basalt-xs text-basalt-muted-foreground sm:inline">
						{state.activeOutputRoute === 'helper' ? t('零回声', 'Echo-free') : 'Web Audio'}
						{state.latencyMs !== null ? ` · ${state.latencyMs}ms` : ''}
					</span>
				)}
				<Button
					size="icon-sm"
					variant={state.muted ? 'secondary' : 'ghost'}
					icon={state.muted ? <VolumeX /> : <Volume2 />}
					aria-label={
						state.muted
							? t('取消同传静音', 'Unmute interpreter')
							: t('静音同传音频', 'Mute interpreter')
					}
					className={`roso-interpret-mute ${state.muted ? 'is-muted' : ''}`}
					onClick={onToggleMute}
				/>
			</div>
		</div>
	)
}
