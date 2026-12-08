import type { AudioTrack } from '../shared/types.ts'

export interface SttCapabilities {
	supportsStreaming: boolean
	supportsDiarization: boolean
	supportsHotwords: boolean
	supportedLanguages: string[]
}

export interface SttTranscriptEvent {
	type: 'interim' | 'final' | 'error'
	track: AudioTrack
	speakerLabel: string
	text: string
	startMs: number
	endMs: number
	message?: string
}

export interface SttStreamSession {
	pushPcm(track: AudioTrack, pcm16: Int16Array, timestampMs: number): void
	close(): Promise<void>
}

export interface SttProvider {
	readonly id: string
	readonly capabilities: SttCapabilities
	createStreamSession(options: {
		language?: string
		hotwords?: string[]
		onEvent: (event: SttTranscriptEvent) => void
	}): Promise<SttStreamSession>
}

export interface LlmTextRequest {
	systemPrompt: string
	userPrompt: string
	modelProfile: 'translator' | 'workspaceOrganizer' | 'copilot' | 'summarizer'
}

export interface LlmProvider {
	readonly id: string
	generateText(request: LlmTextRequest): Promise<string>
}

export class MockSttProvider implements SttProvider {
	readonly id = 'mock-stt'
	readonly capabilities: SttCapabilities = {
		supportsStreaming: true,
		supportsDiarization: true,
		supportsHotwords: true,
		supportedLanguages: ['zh-CN', 'en'],
	}

	async createStreamSession(options: {
		onEvent: (event: SttTranscriptEvent) => void
	}): Promise<SttStreamSession> {
		return {
			pushPcm(track, _pcm16, timestampMs) {
				options.onEvent({
					type: 'final',
					track,
					speakerLabel: track === 'mic' ? 'Me' : 'Remote-1',
					text: `[mock-${track}] sample utterance`,
					startMs: timestampMs,
					endMs: timestampMs + 500,
				})
			},
			async close() {},
		}
	}
}

export class MockLlmProvider implements LlmProvider {
	readonly id = 'mock-llm'

	async generateText(request: LlmTextRequest): Promise<string> {
		return `[mock:${request.modelProfile}] ${request.userPrompt.slice(0, 60)}`
	}
}
