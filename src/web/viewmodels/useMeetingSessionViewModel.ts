import { useCallback, useEffect, useState } from 'react'
import type { MeetingMetadata, MeetingScenario } from '../../shared/types.ts'
import { createInitialSessionState, type MeetingSessionState } from './sessionState.ts'

export function useMeetingSessionViewModel() {
	const [state, setState] = useState<MeetingSessionState>(createInitialSessionState)
	const [loading, setLoading] = useState(true)
	const [creating, setCreating] = useState(false)
	const [error, setError] = useState<string | null>(null)

	const refreshMeetings = useCallback(async () => {
		try {
			const res = await fetch('/api/meetings')
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const data = (await res.json()) as { meetings: MeetingMetadata[] }
			setState((prev) => ({
				...prev,
				meetings: data.meetings,
				activeMeetingId: prev.activeMeetingId ?? data.meetings[0]?.id ?? null,
			}))
			setError(null)
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Failed to load meetings')
		} finally {
			setLoading(false)
		}
	}, [])

	useEffect(() => {
		void refreshMeetings()
	}, [refreshMeetings])

	const createMeeting = useCallback(
		async (title: string, scenario: MeetingScenario = 'general') => {
			setCreating(true)
			try {
				const res = await fetch('/api/meetings', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ title, scenario }),
				})
				if (!res.ok) throw new Error(`HTTP ${res.status}`)
				const data = (await res.json()) as { meeting: MeetingMetadata }
				setState((prev) => ({
					...prev,
					meetings: [data.meeting, ...prev.meetings],
					activeMeetingId: data.meeting.id,
				}))
				setError(null)
			} catch (err) {
				setError(err instanceof Error ? err.message : 'Failed to create meeting')
			} finally {
				setCreating(false)
			}
		},
		[],
	)

	const selectMeeting = useCallback((meetingId: string) => {
		setState((prev) => ({ ...prev, activeMeetingId: meetingId }))
	}, [])

	const toggleTranslation = useCallback(() => {
		setState((prev) => ({
			...prev,
			translation: {
				...prev.translation,
				enabled: !prev.translation.enabled,
			},
		}))
	}, [])

	return {
		state,
		loading,
		creating,
		error,
		refreshMeetings,
		createMeeting,
		selectMeeting,
		toggleTranslation,
	}
}
