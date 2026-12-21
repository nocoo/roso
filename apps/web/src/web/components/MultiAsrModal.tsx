import {
	Badge,
	Button,
	Checkbox,
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	LayerCard,
	SegmentControl,
	Spinner,
	Text,
	toast,
} from '@nocoo/basalt'
import { Banner } from '@nocoo/basalt/components/banner'
import { Empty } from '@nocoo/basalt/components/empty'
import { SectionRule } from '@nocoo/basalt/components/section-rule'
import {
	AudioLines,
	Check,
	Cloud,
	Cpu,
	FileText,
	RefreshCw,
	Sparkles,
	X,
} from '@nocoo/basalt/icons'
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { SubstrateHttpError } from '../../shared/substrateContract.ts'
import type {
	AudioTrack,
	ComputeTranscribeEngine,
	ComputeTranscribePhrase,
	ComputeTranscribeResult,
	MeetingAudioInfo,
	MeetingDetail,
	TranscriptTurn,
} from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'
import {
	buildAsrDiffMarkdown,
	createInitialMultiAsrState,
	getEngineResidencyBadge,
	mergeTrackTurnsIntoFullSnapshot,
	phrasesToTrackTurns,
	reduceMultiAsrState,
	validateFusedTrackTurns,
} from '../viewmodels/multiAsrState.ts'
import { formatDurationClock } from '../viewmodels/sessionState.ts'

export interface MultiAsrModalProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	meeting: MeetingDetail
	onInspectAudio: (meetingId: string) => Promise<MeetingAudioInfo>
	onComputeTranscribe: (
		meetingId: string,
		input: { track: AudioTrack; engine: ComputeTranscribeEngine },
		signal?: AbortSignal,
	) => Promise<ComputeTranscribeResult>
	onComputeFuse: (
		meetingId: string,
		input: {
			track: AudioTrack
			candidates: Array<{ engine: ComputeTranscribeEngine; phrases: ComputeTranscribePhrase[] }>
			baseTurns: TranscriptTurn[]
			locale: 'zh' | 'en'
		},
		signal?: AbortSignal,
	) => Promise<{ turns: TranscriptTurn[]; fallbackUsed: boolean }>
	onGetTranscriptRevision: (
		meetingId: string,
	) => Promise<{ revision: number; turns: TranscriptTurn[] }>
	onPutTranscript: (
		meetingId: string,
		payload: {
			ifMatchRevision: number
			completeSnapshot: true
			turns: TranscriptTurn[]
		},
	) => Promise<{ revision: number; turns: TranscriptTurn[] }>
	onPutDocument: (
		meetingId: string,
		slug: string,
		payload: {
			kind: 'asr-diff'
			title: string
			content: string
			source: string
			sourceTranscriptRevision?: number
		},
	) => Promise<unknown>
	notify: (text: string) => void
}

const ALL_ENGINES: readonly ComputeTranscribeEngine[] = ['kiwy', 'mai', 'gemini']

export function MultiAsrModal({
	open,
	onOpenChange,
	meeting,
	onInspectAudio,
	onComputeTranscribe,
	onComputeFuse,
	onGetTranscriptRevision,
	onPutTranscript,
	onPutDocument,
	notify,
}: MultiAsrModalProps) {
	const { locale, t } = useI18n()
	const [loadingAudio, setLoadingAudio] = useState(false)
	const [loadError, setLoadError] = useState<string | null>(null)
	const [savingDiff, setSavingDiff] = useState(false)
	const [initializedFor, setInitializedFor] = useState<string | null>(null)
	const [pendingApplyTurns, setPendingApplyTurns] = useState<TranscriptTurn[] | null>(null)
	const [loadedInit, setLoadedInit] = useState<ReturnType<
		typeof createInitialMultiAsrState
	> | null>(null)
	const abortRef = useRef<AbortController | null>(null)

	// Re-inspect audio & pin current transcript revision whenever modal opens
	useEffect(() => {
		if (!open) {
			abortRef.current?.abort()
			abortRef.current = null
			setInitializedFor(null)
			setPendingApplyTurns(null)
			return
		}
		let cancelled = false
		setLoadingAudio(true)
		setLoadError(null)
		void Promise.all([onInspectAudio(meeting.id), onGetTranscriptRevision(meeting.id)])
			.then(([audioInfo, txMeta]) => {
				if (cancelled) return
				// Reset reducer cleanly via refresh & initial state helper
				const initial = createInitialMultiAsrState(meeting.id, audioInfo, txMeta.revision)
				// Sync initial track + engines via reducer state replacement hack avoided by key remount
				setLoadedInit(initial)
				setInitializedFor(meeting.id)
			})
			.catch((err) => {
				if (cancelled) return
				setLoadError(
					err instanceof Error
						? err.message
						: t('检查会议音频状态失败', 'Failed to inspect meeting audio'),
				)
			})
			.finally(() => {
				if (!cancelled) setLoadingAudio(false)
			})
		return () => {
			cancelled = true
		}
	}, [open, meeting.id, onInspectAudio, onGetTranscriptRevision, t])

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				data-testid="multi-asr-dialog"
				className="flex max-h-[85vh] max-w-3xl flex-col overflow-hidden p-0"
			>
				<DialogHeader className="shrink-0 border-b border-basalt-border/75 px-basalt-card py-basalt-space-md">
					<DialogTitle className="flex items-center gap-basalt-space-sm">
						<AudioLines className="size-basalt-icon shrink-0 text-basalt-accent" />
						{t('多模型二次转录与融合', 'Multi-Model Secondary ASR & Fusion')}
					</DialogTitle>
					<DialogDescription>
						{t(
							'无状态纯计算对比多个转录引擎结果，绝不自动覆盖原稿；核对或 AI 融合后再安全写回。',
							'Run stateless secondary ASR engines side-by-side without mutating your transcript until you review or fuse and apply.',
						)}
					</DialogDescription>
				</DialogHeader>

				{loadingAudio ? (
					<div className="flex flex-1 items-center justify-center gap-basalt-space-sm py-12 text-basalt-sm text-basalt-muted-foreground">
						<Spinner />
						{t(
							'正在检查本地音轨与可用引擎…',
							'Inspecting local audio tracks and configured engines…',
						)}
					</div>
				) : loadError ? (
					<div className="p-basalt-card">
						<Banner
							tone="danger"
							size="sm"
							title={t('无法读取音轨信息', 'Unable to inspect audio')}
							description={loadError}
						/>
					</div>
				) : loadedInit && initializedFor === meeting.id ? (
					<MultiAsrModalBody
						key={`${meeting.id}-${loadedInit.pinnedTranscriptRevision}`}
						initialState={loadedInit}
						meeting={meeting}
						locale={locale}
						abortRef={abortRef}
						savingDiff={savingDiff}
						setSavingDiff={setSavingDiff}
						pendingApplyTurns={pendingApplyTurns}
						setPendingApplyTurns={setPendingApplyTurns}
						onComputeTranscribe={onComputeTranscribe}
						onComputeFuse={onComputeFuse}
						onGetTranscriptRevision={onGetTranscriptRevision}
						onPutTranscript={onPutTranscript}
						onPutDocument={onPutDocument}
						onClose={() => onOpenChange(false)}
						notify={notify}
					/>
				) : (
					<div className="p-basalt-card">
						<Empty
							size="sm"
							icon={<AudioLines />}
							title={t('暂无可用音轨', 'No audio info available')}
						/>
					</div>
				)}
			</DialogContent>
		</Dialog>
	)
}

function MultiAsrModalBody({
	initialState,
	meeting,
	locale,
	abortRef,
	savingDiff,
	setSavingDiff,
	pendingApplyTurns,
	setPendingApplyTurns,
	onComputeTranscribe,
	onComputeFuse,
	onGetTranscriptRevision,
	onPutTranscript,
	onPutDocument,
	onClose,
	notify,
}: {
	initialState: ReturnType<typeof createInitialMultiAsrState>
	meeting: MeetingDetail
	locale: 'zh' | 'en'
	abortRef: React.MutableRefObject<AbortController | null>
	savingDiff: boolean
	setSavingDiff: (v: boolean) => void
	pendingApplyTurns: TranscriptTurn[] | null
	setPendingApplyTurns: (turns: TranscriptTurn[] | null) => void
	onComputeTranscribe: MultiAsrModalProps['onComputeTranscribe']
	onComputeFuse: MultiAsrModalProps['onComputeFuse']
	onGetTranscriptRevision: MultiAsrModalProps['onGetTranscriptRevision']
	onPutTranscript: MultiAsrModalProps['onPutTranscript']
	onPutDocument: MultiAsrModalProps['onPutDocument']
	onClose: () => void
	notify: (text: string) => void
}) {
	const { t } = useI18n()
	const [state, dispatch] = useReducer(reduceMultiAsrState, initialState)

	const audioInfo = state.audioInfo
	const activeTrackDesc = useMemo(
		() => audioInfo?.tracks.find((tr) => tr.track === state.track) ?? null,
		[audioInfo, state.track],
	)
	const configuredSet = useMemo(
		() => new Set(audioInfo?.configuredEngines ?? []),
		[audioInfo?.configuredEngines],
	)

	const runningAny = Object.values(state.runs).some((r) => r?.status === 'running')
	const completedRuns = useMemo(
		() =>
			ALL_ENGINES.map((eng) => state.runs[eng]).filter(
				(r): r is NonNullable<typeof r> & { result: ComputeTranscribeResult } =>
					r?.status === 'done' && Boolean(r.result),
			),
		[state.runs],
	)
	const hasCloudSelected = state.selectedEngines.some((e) => !getEngineResidencyBadge(e).isLocal)

	const handleRunEngines = async () => {
		if (!activeTrackDesc?.transcribable || state.selectedEngines.length === 0 || runningAny) return
		const engines = [...state.selectedEngines]
		abortRef.current?.abort()
		const ac = new AbortController()
		abortRef.current = ac
		dispatch({ type: 'start_run', engines })

		await Promise.all(
			engines.map(async (engine) => {
				const startedAt = Date.now()
				try {
					const result = await onComputeTranscribe(
						meeting.id,
						{ track: state.track, engine },
						ac.signal,
					)
					dispatch({
						type: 'engine_done',
						engine,
						result,
						elapsedMs: Math.max(0, Date.now() - startedAt),
					})
				} catch (err) {
					const elapsedMs = Math.max(0, Date.now() - startedAt)
					if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
						dispatch({ type: 'engine_aborted', engine, elapsedMs })
						return
					}
					dispatch({
						type: 'engine_error',
						engine,
						error: err instanceof Error ? err.message : String(err),
						elapsedMs,
					})
				}
			}),
		)
		if (abortRef.current === ac) abortRef.current = null
	}

	const handleCancelRun = () => {
		abortRef.current?.abort()
		abortRef.current = null
	}

	const handleFuse = async () => {
		if (completedRuns.length === 0 || state.fusionStatus === 'running') return
		dispatch({ type: 'fusion_start' })
		const ac = new AbortController()
		abortRef.current = ac
		try {
			const res = await onComputeFuse(
				meeting.id,
				{
					track: state.track,
					candidates: completedRuns.map((r) => ({
						engine: r.engine,
						phrases: r.result.phrases,
					})),
					baseTurns: meeting.turns,
					locale,
				},
				ac.signal,
			)
			const validation = validateFusedTrackTurns(res.turns)
			if (!validation.valid) {
				dispatch({
					type: 'fusion_error',
					error: validation.reason ?? t('融合结果校验未通过', 'Fused transcript validation failed'),
				})
				return
			}
			dispatch({ type: 'fusion_done', turns: res.turns, fallbackUsed: res.fallbackUsed })
		} catch (err) {
			dispatch({
				type: 'fusion_error',
				error: err instanceof Error ? err.message : t('多引擎融合失败', 'Transcript fusion failed'),
			})
		} finally {
			if (abortRef.current === ac) abortRef.current = null
		}
	}

	const handleSaveDiffDoc = async () => {
		if (completedRuns.length === 0 || savingDiff) return
		setSavingDiff(true)
		try {
			const markdown = buildAsrDiffMarkdown({
				meetingTitle: meeting.title,
				track: state.track,
				audioEtag: state.audioEtag,
				baseTurns: meeting.turns,
				results: completedRuns.map((r) => r.result),
			})
			await onPutDocument(meeting.id, 'asr-diff-latest', {
				kind: 'asr-diff',
				title: t(
					`多模型转录对比 (${completedRuns.map((r) => r.engine).join(' / ')})`,
					`Multi-ASR Diff (${completedRuns.map((r) => r.engine).join(' / ')})`,
				),
				content: markdown,
				source: 'ui-multi-asr',
				sourceTranscriptRevision: state.pinnedTranscriptRevision,
			})
			notify(t('已保存对比文档 asr-diff-latest', 'Saved comparison doc asr-diff-latest'))
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('保存对比文档失败', 'Failed to save diff doc'),
			)
		} finally {
			setSavingDiff(false)
		}
	}

	const applyTrackTurns = async (
		replacementTrackTurns: TranscriptTurn[],
		overrideRevision?: number,
		baseAllTurns?: TranscriptTurn[],
	) => {
		const validation = validateFusedTrackTurns(replacementTrackTurns)
		if (!validation.valid) {
			toast.danger(validation.reason ?? t('无效的转录结果', 'Invalid transcript turns'))
			return
		}
		const targetRev = overrideRevision ?? state.pinnedTranscriptRevision
		const fullSnapshot = mergeTrackTurnsIntoFullSnapshot(
			baseAllTurns ?? meeting.turns,
			state.track,
			replacementTrackTurns,
		)
		setPendingApplyTurns(replacementTrackTurns)
		dispatch({ type: 'set_applying', applying: true })
		try {
			await onPutTranscript(meeting.id, {
				ifMatchRevision: targetRev,
				completeSnapshot: true,
				turns: fullSnapshot,
			})
			setPendingApplyTurns(null)
			notify(t('已更新本场逐字稿（CAS 版本校验通过）', 'Transcript updated cleanly'))
			onClose()
		} catch (err) {
			if (err instanceof SubstrateHttpError && err.status === 409) {
				if (err.currentRevision !== undefined) {
					dispatch({ type: 'set_stale_conflict', currentRevision: err.currentRevision })
					return
				}
			}
			dispatch({ type: 'set_applying', applying: false })
			toast.danger(
				err instanceof Error ? err.message : t('写回逐字稿失败', 'Failed to apply transcript'),
			)
		}
	}

	const handleRefreshAndRetry = async () => {
		if (!pendingApplyTurns) return
		try {
			const latest = await onGetTranscriptRevision(meeting.id)
			dispatch({ type: 'refresh_pinned_revision', revision: latest.revision })
			await applyTrackTurns(pendingApplyTurns, latest.revision, latest.turns)
		} catch (err) {
			toast.danger(
				err instanceof Error ? err.message : t('刷新最新版本失败', 'Failed to refresh revision'),
			)
		}
	}

	return (
		<>
			<div className="min-h-0 flex-1 space-y-basalt-layout overflow-y-auto px-basalt-card py-basalt-space-md">
				{audioInfo?.recordingActive ? (
					<Banner
						tone="warning"
						size="sm"
						title={t('录制进行中，暂不可运行二次转录', 'Recording is active')}
						description={t(
							'请先结束录制后再对本地 WAV 音轨发起多模型二次识别。',
							'Finish recording before running secondary ASR compute.',
						)}
					/>
				) : null}

				{state.staleConflictRevision !== null ? (
					<Banner
						tone="warning"
						size="sm"
						data-testid="multi-asr-stale-banner"
						title={t(
							`逐字稿版本已变更（当前 rev ${state.staleConflictRevision}，锁定 rev ${state.pinnedTranscriptRevision}）`,
							`Transcript changed remotely (current rev ${state.staleConflictRevision}, pinned rev ${state.pinnedTranscriptRevision})`,
						)}
						description={t(
							'其他操作或外部 Agent 已更新过本场逐字稿。点击下方按钮将基于最新版本重新合并当前轨道并写回。',
							'Another edit or external agent updated the transcript. Refresh to re-merge this track against the latest revision.',
						)}
						action={
							<Button
								size="sm"
								variant="outline"
								data-testid="multi-asr-refresh-retry-btn"
								onClick={() => void handleRefreshAndRetry()}
							>
								{t('刷新版本并重试', 'Refresh & Retry')}
							</Button>
						}
					/>
				) : null}

				<SectionRule title={t('1. 选择音轨与转录引擎', '1. Select Audio Track & Engines')}>
					<div className="space-y-basalt-space-md">
						<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
							<SegmentControl
								aria-label={t('选择二次转录音轨', 'Select audio track for secondary ASR')}
								value={state.track}
								onValueChange={(v) => dispatch({ type: 'select_track', track: v as AudioTrack })}
								options={[
									{ value: 'remote', label: t('远端 (remote.wav)', 'Remote (remote.wav)') },
									{ value: 'mic', label: t('麦克风 (mic.wav)', 'Mic (mic.wav)') },
								]}
							/>
							<div className="flex flex-wrap items-center gap-basalt-space-xs">
								<Badge tone="neutral" className="font-basalt-mono tabular-nums">
									{t(
										`锁定版本 rev ${state.pinnedTranscriptRevision}`,
										`Pinned rev ${state.pinnedTranscriptRevision}`,
									)}
								</Badge>
								{activeTrackDesc?.transcribable ? (
									<Badge tone="success" className="font-basalt-mono tabular-nums">
										{formatDurationClock(Math.round(activeTrackDesc.durationMs / 1000))} · 16kHz WAV
									</Badge>
								) : (
									<Badge tone="warning">
										{activeTrackDesc?.storage === 'local_m4a'
											? t('仅 M4A 压缩音轨（不可切片）', 'Compressed M4A only')
											: activeTrackDesc?.storage === 'remote_blob'
												? t('音频仅在云端', 'Remote blob only')
												: t('无本地 WAV 音轨', 'No local WAV')}
									</Badge>
								)}
							</div>
						</div>

						{!activeTrackDesc?.transcribable ? (
							<Banner
								tone="warning"
								size="sm"
								title={t('该音轨暂不支持二次识别', 'Track not available for secondary ASR')}
								description={
									activeTrackDesc?.unavailableReason ||
									t(
										'二次识别需要本机未压缩的 16kHz PCM16 WAV 音轨；请切换到另一音轨。',
										'Secondary ASR requires a local uncompressed 16kHz PCM16 WAV track.',
									)
								}
							/>
						) : null}

						<div className="grid grid-cols-1 gap-basalt-space-sm sm:grid-cols-3">
							{ALL_ENGINES.map((engine) => {
								const configured = configuredSet.has(engine)
								const selected = state.selectedEngines.includes(engine)
								const meta = getEngineResidencyBadge(engine)
								return (
									<LayerCard
										key={engine}
										padding="sm"
										outlined
										className={!configured ? 'opacity-55' : undefined}
									>
										<label className="flex cursor-pointer items-start gap-basalt-space-sm">
											<Checkbox
												data-testid={`multi-asr-engine-${engine}`}
												checked={selected}
												disabled={!configured || runningAny}
												onCheckedChange={() => dispatch({ type: 'toggle_engine', engine })}
											/>
											<span className="min-w-0 flex-1 space-y-1">
												<span className="flex items-center justify-between gap-1">
													<Text size="sm" bold className="truncate">
														{meta.displayName}
													</Text>
													<Badge tone={meta.isLocal ? 'success' : 'info'}>
														{meta.isLocal ? (
															<Cpu className="size-3 shrink-0" />
														) : (
															<Cloud className="size-3 shrink-0" />
														)}
														{t(meta.labelZh, meta.labelEn)}
													</Badge>
												</span>
												<Text size="xs" tone="muted">
													{configured
														? meta.isLocal
															? t('仅本机 Loopback，音频不出机', 'Local loopback only')
															: t('发送切片至已配置云端网关', 'Sends WAV slices to cloud gateway')
														: t('未配置此引擎凭据', 'Not configured in Settings')}
												</Text>
											</span>
										</label>
									</LayerCard>
								)
							})}
						</div>

						{hasCloudSelected ? (
							<Text size="xs" tone="muted">
								{t(
									'提示：MAI / Gemini 会将所选轨道的 <=10 MiB WAV 切片发送至你在设置中配置的网关；Kiwy 仅在本机运行。',
									'Note: MAI / Gemini send <=10 MiB WAV slices to your configured gateways; Kiwy runs strictly locally.',
								)}
							</Text>
						) : null}

						<div className="flex flex-wrap items-center gap-basalt-space-sm">
							<Button
								data-testid="multi-asr-run-btn"
								icon={<AudioLines />}
								loading={runningAny}
								disabled={
									!activeTrackDesc?.transcribable ||
									audioInfo?.recordingActive ||
									state.selectedEngines.length === 0 ||
									runningAny
								}
								onClick={() => void handleRunEngines()}
							>
								{t('运行二次转录', 'Run Secondary ASR')}
							</Button>
							{runningAny ? (
								<Button
									size="sm"
									variant="outline"
									icon={<X />}
									data-testid="multi-asr-cancel-btn"
									onClick={handleCancelRun}
								>
									{t('取消运行', 'Cancel')}
								</Button>
							) : null}
							{completedRuns.length > 0 ? (
								<>
									<Button
										size="sm"
										variant="outline"
										icon={<Sparkles />}
										loading={state.fusionStatus === 'running'}
										data-testid="multi-asr-fuse-btn"
										onClick={() => void handleFuse()}
									>
										{t('AI 融合多引擎结果', 'AI Fuse Results')}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										icon={<FileText />}
										loading={savingDiff}
										data-testid="multi-asr-save-diff-btn"
										onClick={() => void handleSaveDiffDoc()}
									>
										{t('保存对比文档', 'Save Diff Doc')}
									</Button>
								</>
							) : null}
						</div>
					</div>
				</SectionRule>

				{Object.keys(state.runs).length > 0 ? (
					<SectionRule title={t('2. 引擎输出对比', '2. Engine Outputs')}>
						<div className="space-y-basalt-space-sm">
							{ALL_ENGINES.map((engine) => {
								const run = state.runs[engine]
								if (!run) return null
								const meta = getEngineResidencyBadge(engine)
								return (
									<LayerCard
										key={engine}
										padding="sm"
										outlined
										data-testid={`multi-asr-result-${engine}`}
									>
										<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
											<div className="flex items-center gap-basalt-space-sm">
												<Text size="sm" bold>
													{meta.displayName}
												</Text>
												{run.status === 'running' ? (
													<Badge tone="info">
														<Spinner />
														{t('识别中…', 'Running…')}
													</Badge>
												) : run.status === 'done' && run.result ? (
													<Badge tone="success" className="font-basalt-mono tabular-nums">
														{t(
															`${run.result.phrases.length} 段 · ${((run.elapsedMs ?? 0) / 1000).toFixed(1)}s`,
															`${run.result.phrases.length} phrases · ${((run.elapsedMs ?? 0) / 1000).toFixed(1)}s`,
														)}
													</Badge>
												) : run.status === 'aborted' ? (
													<Badge tone="neutral">{t('已取消', 'Cancelled')}</Badge>
												) : (
													<Badge tone="danger">{t('失败', 'Failed')}</Badge>
												)}
											</div>
											{run.status === 'done' && run.result && run.result.phrases.length > 0 ? (
												<Button
													size="sm"
													variant="outline"
													icon={<Check />}
													loading={state.applying}
													data-testid={`multi-asr-apply-${engine}`}
													onClick={() =>
														void applyTrackTurns(
															phrasesToTrackTurns(
																state.track,
																engine,
																run.result?.phrases ?? [],
																meeting.turns,
															),
														)
													}
												>
													{t(`采用 ${engine} 结果`, `Apply ${engine}`)}
												</Button>
											) : null}
										</div>
										{run.error ? (
											<Text size="xs" className="mt-1.5 text-basalt-danger">
												{run.error}
											</Text>
										) : null}
										{run.result && run.result.phrases.length > 0 ? (
											<div className="mt-2 max-h-36 space-y-1 overflow-y-auto rounded-basalt-md bg-basalt-muted/25 p-basalt-space-sm text-basalt-xs leading-relaxed">
												{run.result.phrases.slice(0, 12).map((p, idx) => (
													<div key={`${engine}-${idx}`} className="flex gap-2">
														<span className="shrink-0 font-basalt-mono text-basalt-muted-foreground tabular-nums">
															{formatDurationClock(Math.floor(p.startMs / 1000))}
														</span>
														<span className="min-w-0 flex-1 text-basalt-foreground">{p.text}</span>
													</div>
												))}
												{run.result.phrases.length > 12 ? (
													<Text size="xs" tone="muted">
														{t(
															`…共 ${run.result.phrases.length} 段（可保存对比文档查看全文）`,
															`…${run.result.phrases.length} phrases total (save diff doc for full text)`,
														)}
													</Text>
												) : null}
											</div>
										) : null}
									</LayerCard>
								)
							})}
						</div>
					</SectionRule>
				) : null}

				{state.fusionError ? (
					<Banner
						tone="danger"
						size="sm"
						title={t('AI 融合未完成', 'AI Fusion failed')}
						description={state.fusionError}
					/>
				) : null}

				{state.fusionStatus === 'done' && state.fusedTurns ? (
					<SectionRule
						title={t('3. AI 融合预览（尚未写回）', '3. AI Fused Preview (Not Applied Yet)')}
					>
						<LayerCard padding="sm" outlined data-testid="multi-asr-fused-preview">
							<div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
								<div className="flex items-center gap-basalt-space-sm">
									<Badge tone="success" className="font-basalt-mono tabular-nums">
										{t(
											`${state.fusedTurns.length} 段融合结果`,
											`${state.fusedTurns.length} fused turns`,
										)}
									</Badge>
									{state.fusionFallbackUsed ? (
										<Badge tone="neutral">{t('确定性高覆盖回退', 'Deterministic fallback')}</Badge>
									) : null}
								</div>
								<Button
									size="sm"
									icon={<RefreshCw />}
									loading={state.applying}
									data-testid="multi-asr-apply-fused-btn"
									onClick={() => void applyTrackTurns(state.fusedTurns ?? [])}
								>
									{t('应用融合结果到逐字稿', 'Apply Fused to Transcript')}
								</Button>
							</div>
							<div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto rounded-basalt-md bg-basalt-muted/25 p-basalt-space-sm text-basalt-xs leading-relaxed">
								{state.fusedTurns.slice(0, 15).map((turn) => (
									<div key={turn.id} className="flex gap-2">
										<span className="shrink-0 font-basalt-mono text-basalt-muted-foreground tabular-nums">
											{turn.at}
										</span>
										<span className="shrink-0 font-medium text-basalt-accent">{turn.speaker}:</span>
										<span className="min-w-0 flex-1 text-basalt-foreground">{turn.text}</span>
									</div>
								))}
							</div>
						</LayerCard>
					</SectionRule>
				) : null}
			</div>

			<DialogFooter className="shrink-0 border-t border-basalt-border/75 px-basalt-card py-basalt-space-sm">
				<DialogClose asChild>
					<Button variant="outline">{t('关闭', 'Close')}</Button>
				</DialogClose>
			</DialogFooter>
		</>
	)
}
