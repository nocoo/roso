import { memo, useEffect, useRef, useState } from 'react'
import type { TurnCalibrationStatus } from '../../shared/types.ts'
import { useI18n } from '../i18n.tsx'

export interface TurnCalibrationIndicatorProps {
	status: TurnCalibrationStatus | null
}

/**
 * Icon-only live pipeline state-machine indicator placed before a turn's timestamp:
 * - `draft`: quiet neutral dashed ring with a slow breathing core (waiting for batch pass)
 * - `calibrating`: active link-accent spinning arc (Batch STT + Decision 2 refining)
 * - `translating`: translation-accent rotating dual-arc orbit (waiting for translation)
 * - `calibrated`: crisp success-green checkmark (plays a one-shot settle burst when completing live)
 */
export const TurnCalibrationIndicator = memo(function TurnCalibrationIndicator({
	status,
}: TurnCalibrationIndicatorProps) {
	const { t } = useI18n()
	const prevStatusRef = useRef<TurnCalibrationStatus | null>(status)
	const [justCalibrated, setJustCalibrated] = useState(false)

	useEffect(() => {
		const prev = prevStatusRef.current
		prevStatusRef.current = status
		if (
			status === 'calibrated' &&
			(prev === 'draft' || prev === 'calibrating' || prev === 'translating')
		) {
			setJustCalibrated(true)
			const timer = setTimeout(() => setJustCalibrated(false), 480)
			return () => clearTimeout(timer)
		}
		if (status !== 'calibrated') {
			setJustCalibrated(false)
		}
		return undefined
	}, [status])

	if (!status) return null

	const label =
		status === 'calibrating'
			? t('正在精校…', 'Refining…')
			: status === 'translating'
				? t('正在翻译…', 'Translating…')
				: status === 'draft'
					? t('实时识别 · 等待精校', 'Live · awaiting calibration')
					: t('已完成', 'Done')

	return (
		<span
			data-testid="turn-calibration-status"
			data-calibration-status={status}
			role="img"
			aria-label={label}
			title={label}
			className={`roso-cal-indicator is-${status}${justCalibrated ? ' is-just-calibrated' : ''}`}
		>
			{status === 'draft' ? (
				<svg
					width="14"
					height="14"
					viewBox="0 0 14 14"
					fill="none"
					aria-hidden="true"
					className="roso-cal-svg"
				>
					<circle
						cx="7"
						cy="7"
						r="4.75"
						stroke="currentColor"
						strokeWidth="1.25"
						strokeDasharray="2.1 2.25"
						strokeLinecap="round"
						className="roso-cal-draft-ring"
					/>
					<circle cx="7" cy="7" r="1.75" fill="currentColor" className="roso-cal-draft-dot" />
				</svg>
			) : status === 'calibrating' ? (
				<span className="roso-cal-spinner" aria-hidden="true">
					<svg
						width="14"
						height="14"
						viewBox="0 0 14 14"
						fill="none"
						className="roso-cal-svg roso-cal-spin-layer"
					>
						<circle
							cx="7"
							cy="7"
							r="4.75"
							stroke="currentColor"
							strokeWidth="1.45"
							className="roso-cal-track"
						/>
						<circle
							cx="7"
							cy="7"
							r="4.75"
							stroke="currentColor"
							strokeWidth="1.65"
							strokeLinecap="round"
							strokeDasharray="18.5 13"
						/>
					</svg>
					<span className="roso-cal-spin-core" />
				</span>
			) : status === 'translating' ? (
				<span className="roso-cal-spinner" aria-hidden="true">
					<svg
						width="14"
						height="14"
						viewBox="0 0 14 14"
						fill="none"
						className="roso-cal-svg roso-cal-translate-orbit"
					>
						<path
							d="M3.1 5.6A4.55 4.55 0 0 1 10.6 3.9"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
						/>
						<path
							d="M9.3 2.75L11.05 3.95L9.45 5.1"
							stroke="currentColor"
							strokeWidth="1.35"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
						<path
							d="M10.9 8.4A4.55 4.55 0 0 1 3.4 10.1"
							stroke="currentColor"
							strokeWidth="1.5"
							strokeLinecap="round"
						/>
						<path
							d="M4.7 11.25L2.95 10.05L4.55 8.9"
							stroke="currentColor"
							strokeWidth="1.35"
							strokeLinecap="round"
							strokeLinejoin="round"
						/>
					</svg>
				</span>
			) : (
				<svg
					width="14"
					height="14"
					viewBox="0 0 14 14"
					fill="none"
					aria-hidden="true"
					className="roso-cal-svg"
				>
					{justCalibrated ? (
						<circle
							cx="7"
							cy="7"
							r="5.1"
							stroke="currentColor"
							strokeWidth="1.2"
							className="roso-cal-burst"
						/>
					) : null}
					<path
						d="M3.15 7.35L5.75 10.05L11.05 4.25"
						stroke="currentColor"
						strokeWidth="1.85"
						strokeLinecap="round"
						strokeLinejoin="round"
						pathLength={1}
						className="roso-cal-check"
					/>
				</svg>
			)}
		</span>
	)
})
