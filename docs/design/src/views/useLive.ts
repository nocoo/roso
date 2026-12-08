import { useEffect, useState } from 'react'
import {
	type Block,
	type Summary,
	scriptedPatches,
	seedNodes,
	seedSummary,
	seedTurns,
	streamingTurns,
	type TimelineNode,
	type Turn,
} from '../data.ts'

export type RecordState = 'live' | 'paused'
export type NoteStatus = 'pending' | 'revising' | 'applied'

export interface Annotation {
	id: string
	scope: 'transcript' | 'workspace'
	targetId: string
	quote: string
	note: string
	status: NoteStatus
	result?: string
	createdAt: string
}

interface Sim {
	turns: Turn[]
	interim: { turn: Turn; shown: number } | null
	streamIndex: number
	gap: number
	nodes: TimelineNode[]
	summary: Summary
	annotations: Annotation[]
	glossaryAdds: string[]
	patchIndex: number
	focus: string | null
}

const TICK_SECONDS = 14

const initial: Sim = {
	turns: seedTurns,
	interim: null,
	streamIndex: 0,
	gap: 10,
	nodes: seedNodes,
	summary: seedSummary,
	annotations: [],
	glossaryAdds: [],
	patchIndex: 0,
	focus: null,
}

function stamp(seconds: number) {
	const h = Math.floor(seconds / 3600)
	const m = Math.floor((seconds % 3600) / 60)
	const s = seconds % 60
	return [h, m, s].map((part) => String(part).padStart(2, '0')).join(':')
}

function streamStep(sim: Sim): Sim {
	if (sim.interim) {
		const shown = sim.interim.shown + 2
		if (shown >= sim.interim.turn.text.length) {
			return { ...sim, interim: null, turns: [...sim.turns, sim.interim.turn] }
		}
		return { ...sim, interim: { ...sim.interim, shown } }
	}
	if (sim.streamIndex >= streamingTurns.length) return sim
	if (sim.gap < 16) return { ...sim, gap: sim.gap + 1 }
	return {
		...sim,
		gap: 0,
		streamIndex: sim.streamIndex + 1,
		interim: { turn: streamingTurns[sim.streamIndex], shown: 0 },
	}
}

function patchStep(sim: Sim): Sim {
	const patch = scriptedPatches[sim.patchIndex]
	if (!patch) return sim
	const result = patch.apply(sim.nodes, sim.summary)
	return {
		...sim,
		nodes: result.nodes,
		summary: result.summary,
		focus: result.focus,
		patchIndex: sim.patchIndex + 1,
	}
}

function reviseBlock(block: Block, note: string): Block {
	const revision = block.revision + 1
	if (block.type === 'list') return { ...block, revision, items: [...block.items, { text: note }] }
	if (block.type === 'markdown') return { ...block, revision, content: `${block.content} ${note}` }
	return { ...block, revision }
}

function diagramFor(note: string, block: Block): Block {
	const steps =
		block.type === 'list'
			? block.items.slice(0, 4).map((item) => item.text.split(/[，,：:；]/)[0].slice(0, 16))
			: []
	return {
		id: `${block.id}-flow`,
		type: 'diagram',
		revision: 1,
		caption: note.length > 20 ? `${note.slice(0, 20)}…` : note,
		steps:
			steps.length > 1 ? steps : ['Web 设置页', 'PUT /api/settings', 'app.sqlite', 'Daemon 读取'],
	}
}

function noteStep(sim: Sim, id: string): Sim {
	const note = sim.annotations.find((item) => item.id === id)
	if (!note) return sim
	let { turns, nodes, summary, glossaryAdds } = sim
	let result = 'resolve_annotation · 已记入 context.md'
	let focus: string | null = note.targetId

	if (note.scope === 'transcript') {
		const match = note.note.match(/是\s*([\w\-/.]+)\s*不是\s*([\w\-/.]+)/i)
		if (match) {
			const [, right, wrong] = match
			turns = turns.map((turn) =>
				turn.text.includes(wrong) ? { ...turn, text: turn.text.replaceAll(wrong, right) } : turn,
			)
			glossaryAdds = glossaryAdds.includes(right) ? glossaryAdds : [...glossaryAdds, right]
			result = `correct_transcript_term · ${wrong} → ${right} · 已加入 glossary.md`
		}
	} else if (note.targetId === 'summary') {
		summary = { ...summary, decisions: [...summary.decisions, note.note] }
		result = 'update_executive_summary · 新增关键决策'
	} else {
		const wantsDiagram = /图|流程|时序/.test(note.note)
		nodes = nodes.map((node) => {
			if (node.id === note.targetId) {
				result = `add_block · ${node.id} · markdown`
				const block: Block = {
					id: `${node.id}-n${node.blocks.length}`,
					type: 'markdown',
					revision: 1,
					content: note.note,
				}
				focus = block.id
				return { ...node, blocks: [...node.blocks, block] }
			}
			const index = node.blocks.findIndex((block) => block.id === note.targetId)
			if (index < 0) return node
			const blocks = [...node.blocks]
			const target = blocks[index]
			if (wantsDiagram) {
				const diagram = diagramFor(note.note, target)
				blocks.splice(index + 1, 0, diagram)
				result = `add_block · ${node.id} · diagram`
				focus = diagram.id
			} else {
				blocks[index] = reviseBlock(target, note.note)
				result = `update_block · ${target.id} · rev ${target.revision} → ${target.revision + 1}`
			}
			return { ...node, blocks }
		})
	}

	return {
		...sim,
		turns,
		nodes,
		summary,
		glossaryAdds,
		focus,
		annotations: sim.annotations.map((item) =>
			item.id === id ? { ...item, status: 'applied', result } : item,
		),
	}
}

export function useLive(active: boolean) {
	const [record, setRecord] = useState<RecordState>('live')
	const [seconds, setSeconds] = useState(3 * 60 + 20)
	const [sim, setSim] = useState<Sim>(initial)
	const [countdown, setCountdown] = useState(6)
	const [aiBusy, setAiBusy] = useState(false)
	const [aiLabel, setAiLabel] = useState('mark_turns_processed')
	const running = active && record === 'live'
	const revising = sim.annotations.find((item) => item.status === 'revising')
	const revisingId = revising?.id
	const nextPendingId = sim.annotations.filter((item) => item.status === 'pending').at(-1)?.id

	useEffect(() => {
		if (!running) return
		const timer = window.setInterval(() => setSeconds((value) => value + 1), 1000)
		return () => window.clearInterval(timer)
	}, [running])

	useEffect(() => {
		if (!running) return
		const timer = window.setInterval(() => setSim(streamStep), 90)
		return () => window.clearInterval(timer)
	}, [running])

	useEffect(() => {
		if (!running || aiBusy || revisingId) return
		const timer = window.setInterval(() => setCountdown((value) => Math.max(0, value - 1)), 1000)
		return () => window.clearInterval(timer)
	}, [running, aiBusy, revisingId])

	useEffect(() => {
		if (countdown > 0 || aiBusy) return
		const patch = scriptedPatches[sim.patchIndex]
		setAiBusy(true)
		setAiLabel(patch ? `${patch.tool} · ${patch.label}` : 'mark_turns_processed · 推进转录游标')
	}, [countdown, aiBusy, sim.patchIndex])

	useEffect(() => {
		if (!aiBusy) return
		const timer = window.setTimeout(() => {
			setSim(patchStep)
			setAiBusy(false)
			setCountdown(TICK_SECONDS)
		}, 1800)
		return () => window.clearTimeout(timer)
	}, [aiBusy])

	useEffect(() => {
		if (aiBusy || revisingId || !nextPendingId) return
		const timer = window.setTimeout(() => {
			setSim((current) => ({
				...current,
				annotations: current.annotations.map((item) =>
					item.id === nextPendingId ? { ...item, status: 'revising' } : item,
				),
			}))
		}, 500)
		return () => window.clearTimeout(timer)
	}, [aiBusy, revisingId, nextPendingId])

	useEffect(() => {
		if (!revisingId) return
		const timer = window.setTimeout(() => setSim((current) => noteStep(current, revisingId)), 2400)
		return () => window.clearTimeout(timer)
	}, [revisingId])

	useEffect(() => {
		if (!sim.focus) return
		const timer = window.setTimeout(() => setSim((current) => ({ ...current, focus: null })), 2600)
		return () => window.clearTimeout(timer)
	}, [sim.focus])

	const addAnnotation = (input: Omit<Annotation, 'id' | 'status' | 'createdAt'>) => {
		const id = `note-${Date.now()}`
		setSim((current) => ({
			...current,
			annotations: [
				{ ...input, id, status: 'pending', createdAt: stamp(seconds) },
				...current.annotations,
			],
		}))
	}

	const toggleAction = (id: string) =>
		setSim((current) => ({
			...current,
			summary: {
				...current.summary,
				actions: current.summary.actions.map((item) =>
					item.id === id ? { ...item, done: !item.done } : item,
				),
			},
		}))

	const reset = () => {
		setSim(initial)
		setSeconds(0)
		setRecord('live')
		setCountdown(6)
	}

	return {
		reset,
		record,
		setRecord,
		elapsed: stamp(seconds),
		...sim,
		addAnnotation,
		toggleAction,
		ai: {
			busy: aiBusy || Boolean(revising),
			label: revising ? `修订批注 · ${revising.note}` : aiLabel,
			countdown,
		},
	}
}

export type LiveSession = ReturnType<typeof useLive>
