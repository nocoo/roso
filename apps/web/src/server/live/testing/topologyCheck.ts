import {
	type AnyLiveEventType,
	EVENT_DICTIONARY,
	type LiveModuleId,
	MODULE_TOPOLOGY_MANIFEST,
	type PipelineEventType,
	type RealtimeEventType,
	TopologyViolationError,
} from '../bus/events.ts'
import type { PipelineBus } from '../bus/pipelineBus.ts'
import type { RealtimeBus } from '../bus/realtimeBus.ts'

export interface StaticTopologyValidationResult {
	readonly valid: boolean
	readonly violations: string[]
}

const WHITELISTED_STORE_TO_RT_EVENTS = new Set<AnyLiveEventType>([
	'watermark.advanced',
	'hotwords.updated',
])

export function validateStaticTopologyManifest(): StaticTopologyValidationResult {
	const violations: string[] = []
	const declaredPublishersByEvent = new Map<AnyLiveEventType, LiveModuleId[]>()

	for (const [rawModuleId, spec] of Object.entries(MODULE_TOPOLOGY_MANIFEST)) {
		const moduleId = rawModuleId as LiveModuleId

		for (const pubType of spec.publishes) {
			const list = declaredPublishersByEvent.get(pubType) ?? []
			list.push(moduleId)
			declaredPublishersByEvent.set(pubType, list)

			const dictSpec = EVENT_DICTIONARY[pubType]
			if (!dictSpec) {
				violations.push(`Module '${moduleId}' publishes unknown event '${pubType}'`)
				continue
			}
			if (dictSpec.owner !== moduleId) {
				violations.push(
					`Module '${moduleId}' declares publish '${pubType}', but EVENT_DICTIONARY owner is '${dictSpec.owner}'`,
				)
			}

			// Enforce strict zero reverse data backpressure from Pipeline -> RealtimeBus
			if (spec.plane === 'pipeline' && (dictSpec.bus === 'realtime' || dictSpec.bus === 'both')) {
				violations.push(
					`Pipeline module '${moduleId}' illegally publishes '${pubType}' onto RealtimeBus`,
				)
			}
			if (spec.plane === 'store' && (dictSpec.bus === 'realtime' || dictSpec.bus === 'both')) {
				if (!WHITELISTED_STORE_TO_RT_EVENTS.has(pubType) || !dictSpec.crossBusWhitelist) {
					violations.push(
						`TimelineStore event '${pubType}' crosses into RealtimeBus without whitelist authorization`,
					)
				}
			}
		}

		if (spec.plane === 'pipeline' && spec.consumesRealtime.length > 0) {
			violations.push(
				`Pipeline module '${moduleId}' must not subscribe directly to RealtimeBus (${spec.consumesRealtime.join(', ')})`,
			)
		}
		if (spec.plane === 'realtime' && spec.consumesPipeline.length > 0) {
			violations.push(
				`Realtime module '${moduleId}' must not subscribe to PipelineBus (${spec.consumesPipeline.join(', ')})`,
			)
		}

		for (const rtEv of spec.consumesRealtime) {
			const dictSpec = EVENT_DICTIONARY[rtEv]
			if (!dictSpec || (dictSpec.bus !== 'realtime' && dictSpec.bus !== 'both')) {
				violations.push(
					`Module '${moduleId}' subscribes to non-realtime event '${rtEv}' on RealtimeBus`,
				)
			}
		}
		for (const pEv of spec.consumesPipeline) {
			const dictSpec = EVENT_DICTIONARY[pEv]
			if (!dictSpec || (dictSpec.bus !== 'pipeline' && dictSpec.bus !== 'both')) {
				violations.push(
					`Module '${moduleId}' subscribes to non-pipeline event '${pEv}' on PipelineBus`,
				)
			}
		}
	}

	for (const [rawEventType, dictSpec] of Object.entries(EVENT_DICTIONARY)) {
		const eventType = rawEventType as AnyLiveEventType
		if (dictSpec.persistenceOutcome && dictSpec.owner !== 'TimelineStore') {
			violations.push(
				`Persistence outcome event '${eventType}' must belong exclusively to 'TimelineStore', got '${dictSpec.owner}'`,
			)
		}
		if (dictSpec.owner === 'shared_infra') continue
		const publishers = declaredPublishersByEvent.get(eventType) ?? []
		if (publishers.length !== 1 || publishers[0] !== dictSpec.owner) {
			violations.push(
				`Domain event '${eventType}' must have exact single manifest publisher '${dictSpec.owner}', found [${publishers.join(', ')}]`,
			)
		}
	}

	return {
		valid: violations.length === 0,
		violations,
	}
}

export function assertRuntimeTopologyMatchesManifest(options: {
	realtimeBus: RealtimeBus
	pipelineBus: PipelineBus
	activeModules?: readonly LiveModuleId[]
}): void {
	const staticResult = validateStaticTopologyManifest()
	if (!staticResult.valid) {
		throw new TopologyViolationError(
			`Static topology manifest violations:\n${staticResult.violations.join('\n')}`,
		)
	}

	const rtSubs = options.realtimeBus.getRuntimeSubscriptions()
	const pipeSubs = options.pipelineBus.getRuntimeSubscriptions()
	const modulesToCheck =
		options.activeModules ?? (Object.keys(MODULE_TOPOLOGY_MANIFEST) as LiveModuleId[])
	const activeSet = new Set<LiveModuleId>(modulesToCheck)

	const violations: string[] = []

	for (const moduleId of rtSubs.keys()) {
		if (!activeSet.has(moduleId)) {
			violations.push(
				`Unexpected active RealtimeBus subscriber '${moduleId}' outside activeModules`,
			)
		}
	}
	for (const moduleId of pipeSubs.keys()) {
		if (!activeSet.has(moduleId)) {
			violations.push(
				`Unexpected active PipelineBus subscriber '${moduleId}' outside activeModules`,
			)
		}
	}

	for (const moduleId of modulesToCheck) {
		const manifest = MODULE_TOPOLOGY_MANIFEST[moduleId]
		const expectedRt = new Set<RealtimeEventType>(manifest.consumesRealtime)
		const actualRt = rtSubs.get(moduleId) ?? new Set<RealtimeEventType>()

		for (const ev of expectedRt) {
			if (!actualRt.has(ev)) {
				violations.push(`Module '${moduleId}' missing RealtimeBus subscription '${ev}'`)
			}
		}
		for (const ev of actualRt) {
			if (!expectedRt.has(ev)) {
				violations.push(
					`Module '${moduleId}' registered undeclared RealtimeBus subscription '${ev}'`,
				)
			}
		}

		const expectedPipe = new Set<PipelineEventType>(manifest.consumesPipeline)
		const actualPipe = pipeSubs.get(moduleId) ?? new Set<PipelineEventType>()

		for (const ev of expectedPipe) {
			if (!actualPipe.has(ev)) {
				violations.push(`Module '${moduleId}' missing PipelineBus subscription '${ev}'`)
			}
		}
		for (const ev of actualPipe) {
			if (!expectedPipe.has(ev)) {
				violations.push(
					`Module '${moduleId}' registered undeclared PipelineBus subscription '${ev}'`,
				)
			}
		}
	}

	if (violations.length > 0) {
		throw new TopologyViolationError(
			`Runtime subscription mismatch against MODULE_TOPOLOGY_MANIFEST:\n${violations.join('\n')}`,
		)
	}
}
