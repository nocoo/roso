import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MeetingDetail, PersonProfile, TranscriptTurn } from '../../shared/types.ts'
import {
	buildMeetingPulseModel,
	computeSubwayCapsules,
	filterPulseRows,
	MAX_PULSE_LANES,
	OTHER_LANE_ID,
	parseClockTextToMs,
} from './meetingPulseViewModel.ts'

function makeTurn(overrides: Partial<TranscriptTurn> & { id: string }): TranscriptTurn {
	return {
		at: '00:00',
		track: 'remote',
		speaker: '远端-1 (Qiongfang Zhang)',
		text: '我们今天讨论自动化流程的推进方式。',
		startMs: 0,
		endMs: 10_000,
		final: true,
		...overrides,
	}
}

function makeMeeting(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
	return {
		id: 'mtg-pulse-1',
		title: 'Cowork 自动化与共享 skill',
		scene: '技术评审',
		status: 'completed',
		mode: 'remote',
		languages: 'zh-CN,en-US',
		dirName: '2026-12-23_1400_test',
		agenda: '',
		description: '探讨用 Cowork 和 skill 自动化日常工作',
		tagIds: [],
		durationSec: 1800,
		turnCount: 0,
		artifactCount: 0,
		snippet: '',
		overview: '',
		decisions: [],
		translation: { enabled: false, targetLang: 'zh', scope: 'remote' },
		createdAt: '2026-12-23T06:00:00.000Z',
		updatedAt: '2026-12-23T06:30:00.000Z',
		turns: [],
		workspace: {
			meetingId: 'mtg-pulse-1',
			revision: 1,
			entities: [],
			executiveSummary: {
				overview: '',
				decisions: [],
				actions: [],
			},
			timelineNodes: [],
		},
		notes: {
			overview: '',
			decisions: [],
			actions: [],
			risks: [],
			chapters: [],
		},
		annotations: [],
		pluginRuns: [],
		hasAudio: { mic: false, remote: true },
		...overrides,
	}
}

describe('meetingPulseViewModel (Crisp Pulse subway overview)', () => {
	it('parses MM:SS and HH:MM:SS timestamps cleanly', () => {
		assert.equal(parseClockTextToMs('00:00'), 0)
		assert.equal(parseClockTextToMs('04:39'), 279_000)
		assert.equal(parseClockTextToMs('01:04:39'), 3_879_000)
		assert.equal(parseClockTextToMs('bad'), null)
		assert.equal(parseClockTextToMs(''), null)
	})

	it('computes continuous subway capsules and bridges 1-row silence gaps without bridging 2-row gaps', () => {
		const activeMatrix = [
			new Set(['a', 'b']), // row 0: a start, b single
			new Set(['a']), // row 1: a middle, b none (gap row 1)
			new Set(['a']), // row 2: a middle, b none (gap row 2 -> breaks b!)
			new Set(['b']), // row 3: a bridge (active 2 & 4!), b start
			new Set(['a', 'b']), // row 4: a end, b end
		]
		const grid = computeSubwayCapsules(5, ['a', 'b'], activeMatrix)
		assert.deepEqual(
			grid.map((row) => row[0]),
			['start', 'middle', 'middle', 'bridge', 'end'],
		)
		assert.deepEqual(
			grid.map((row) => row[1]),
			['single', 'none', 'none', 'start', 'end'],
		)
	})

	it('derives multi-speaker lanes, per-speaker opinions, linked decisions/actions, and skips empty merged stub nodes', () => {
		const people: PersonProfile[] = [
			{
				id: 'per-1',
				name: 'Qiongfang Zhang',
				title: 'Partner EM',
				background: 'Teams',
				aliases: ['Qiongfang'],
				createdAt: '2026-12-01T00:00:00Z',
				updatedAt: '2026-12-01T00:00:00Z',
			},
			{
				id: 'per-2',
				name: 'Yiwen Wu',
				title: 'Senior EM',
				background: 'Agentic Loop',
				aliases: ['Yiwen'],
				createdAt: '2026-12-01T00:00:00Z',
				updatedAt: '2026-12-01T00:00:00Z',
			},
			{
				id: 'per-3',
				name: 'Reggie Qin',
				title: 'Principal Engineer',
				background: 'POS',
				aliases: ['Reggie'],
				createdAt: '2026-12-01T00:00:00Z',
				updatedAt: '2026-12-01T00:00:00Z',
			},
		]

		const turns: TranscriptTurn[] = [
			makeTurn({
				id: 't-1',
				at: '00:00',
				speaker: '远端-1 (Qiongfang Zhang)',
				text: '我们需要把自动化基建列为各团队第一优先级。',
				startMs: 0,
				endMs: 60_000,
			}),
			makeTurn({
				id: 't-2',
				at: '05:00',
				speaker: '远端-2 (Yiwen Wu)',
				text: '执行环节还有四类痛点，需要人工跟进 comment 和 CI。',
				startMs: 300_000,
				endMs: 360_000,
			}),
			makeTurn({
				id: 't-3',
				at: '06:00',
				speaker: '远端-3 (Reggie Qin)',
				text: '重复性报告如果长期不收敛会导致严重的信息过载，应该持续精简。',
				startMs: 360_000,
				endMs: 420_000,
			}),
			makeTurn({
				id: 't-4',
				at: '10:00',
				speaker: '远端-1 (Qiongfang Zhang)',
				text: '好，那我们明确要求每周报告精炼为 5 个重点结论。',
				startMs: 600_000,
				endMs: 640_000,
			}),
			makeTurn({
				id: 't-5',
				at: '10:50',
				speaker: '远端',
				text: '好的同意。',
				startMs: 650_000,
				endMs: 655_000,
			}),
		]

		const meeting = makeMeeting({
			turns,
			turnCount: turns.length,
			workspace: {
				meetingId: 'mtg-pulse-1',
				revision: 3,
				entities: [],
				executiveSummary: { overview: 'ok', decisions: [], actions: [] },
				timelineNodes: [
					{
						id: 'n-1',
						time: '00:00',
						title: '自动化基建列为第一优先级',
						blocks: [
							{
								id: 'b-1',
								type: 'markdown',
								content: 'Qiongfang Zhang 明确要求将自动化基建列为各团队第一优先级。',
								anchors: ['t-1'],
								revision: 1,
							},
						],
					},
					{
						id: 'n-stub',
						time: '02:00',
						title: '已并入 00:00 的空占位节点',
						blocks: [],
					},
					{
						id: 'n-2',
						time: '05:00',
						title: '执行痛点与报告精简',
						blocks: [
							{
								id: 'b-2',
								type: 'markdown',
								content:
									'Yiwen Wu 指出执行环节仍有四类痛点，需要反复人工跟进 comment。Reggie Qin 强调自动化报告长期运行容易信息过载，应持续精简。',
								anchors: ['t-2', 't-3'],
								revision: 1,
							},
						],
					},
					{
						id: 'n-3',
						time: '10:00',
						title: '每周报告收敛为 5 点结论',
						blocks: [
							{
								id: 'b-3',
								type: 'markdown',
								content: 'Qiongfang Zhang 建议将每周报告精炼为 5 个必须关注的重点结论。',
								anchors: ['t-4'],
								revision: 1,
							},
						],
					},
				],
			},
			notes: {
				overview: 'ok',
				decisions: ['明确将自动化基建列为各团队第一优先级'],
				actions: [
					{
						id: 'act-1',
						text: '将每周报告精炼为 5 个必须关注的重点结论',
						owner: 'Qiongfang Zhang',
						done: false,
					},
				],
				risks: [],
				chapters: [
					{ at: 0, label: '优先级对齐' },
					{ at: 300, label: '执行与报告痛点' },
				],
			},
		})

		const model = buildMeetingPulseModel(meeting, people)
		assert.equal(model.sourceKind, 'workspace')
		// Empty merged stub node skipped -> 3 real rows
		assert.equal(model.rows.length, 3)
		// Bare '远端' MUST be sorted last behind named speakers
		assert.equal(model.lanes[model.lanes.length - 1]!.displayName, '远端')
		assert.equal(model.lanes[0]!.person?.personId, 'per-1')

		// Row 1 (05:00) splits multi-speaker markdown into 2 distinct speaker opinion items!
		const row2 = model.rows[1]!
		assert.equal(row2.opinions.length, 2)
		assert.equal(row2.opinions[0]!.primarySpeakerName, 'Yiwen Wu')
		assert.ok(row2.opinions[0]!.summary.includes('执行环节'))
		assert.equal(row2.opinions[1]!.primarySpeakerName, 'Reggie Qin')
		assert.ok(row2.opinions[1]!.summary.includes('自动化报告'))

		// Qiongfang active in row 0 and row 2 -> row 1 is bridged continuously!
		const qCell0 = model.rows[0]!.cells[0]!
		const qCell1 = model.rows[1]!.cells[0]!
		const qCell2 = model.rows[2]!.cells[0]!
		assert.equal(qCell0.capsule, 'start')
		assert.equal(qCell1.capsule, 'bridge')
		assert.equal(qCell1.active, false)
		assert.equal(qCell2.capsule, 'end')

		// Decisions & actions matched to their discussion rows
		assert.equal(model.rows[0]!.linkedDecisions.length, 1)
		assert.equal(model.rows[2]!.linkedActions.length, 1)
		assert.equal(model.hasDecisionOrActionRows, true)

		// Filtering by focused lane + isolate + onlyKeyMoments + query
		const onlyKey = filterPulseRows(model.rows, { onlyKeyMoments: true })
		assert.deepEqual(
			onlyKey.map((r) => r.id),
			['n-1', 'n-3'],
		)
		const yiwenOnly = filterPulseRows(model.rows, {
			focusedLaneId: 'person:per-2',
			isolateFocused: true,
		})
		assert.deepEqual(
			yiwenOnly.map((r) => r.id),
			['n-2'],
		)
		const searched = filterPulseRows(model.rows, { query: '信息过载' })
		assert.deepEqual(
			searched.map((r) => r.id),
			['n-2'],
		)
	})

	it('caps lanes at MAX_PULSE_LANES with overflow Other rail and falls back to chapters or turns when timelineNodes is empty', () => {
		const turns: TranscriptTurn[] = Array.from({ length: 12 }, (_, i) =>
			makeTurn({
				id: `t-${i + 1}`,
				at: `0${Math.floor(i / 2)}:${String((i % 2) * 30).padStart(2, '0')}`,
				speaker: `远端-${i + 1} (Speaker ${i + 1})`,
				text: `Speaker ${i + 1} raises an important technical opinion about latency and architecture.`,
				startMs: i * 45_000,
				endMs: i * 45_000 + 30_000,
			}),
		)

		// Fallback to chapters
		const chapterMtg = makeMeeting({
			turns,
			notes: {
				overview: '',
				decisions: [],
				actions: [],
				risks: [],
				chapters: [
					{ at: 0, label: '开场背景' },
					{ at: 240, label: '架构讨论' },
				],
			},
		})
		const chModel = buildMeetingPulseModel(chapterMtg, [], undefined, 'zh')
		assert.equal(chModel.sourceKind, 'chapters')
		assert.equal(chModel.lanes.length, MAX_PULSE_LANES)
		assert.equal(chModel.lanes[MAX_PULSE_LANES - 1]!.id, OTHER_LANE_ID)
		assert.equal(chModel.lanes[MAX_PULSE_LANES - 1]!.isOther, true)
		assert.equal(chModel.rows.length, 2)
		assert.ok(chModel.rows[0]!.opinions.length >= 3)
		assert.equal(chModel.rows[0]!.inlineOpinions.length, 3)
		assert.ok(chModel.rows[0]!.overflowCount > 0)

		// Fallback to deterministic turn buckets when chapters also empty
		const turnsOnlyMtg = makeMeeting({ turns })
		const tModel = buildMeetingPulseModel(turnsOnlyMtg)
		assert.equal(tModel.sourceKind, 'turns')
		assert.ok(tModel.rows.length >= 2)

		// Empty meeting returns clean empty model
		const emptyModel = buildMeetingPulseModel(makeMeeting())
		assert.equal(emptyModel.sourceKind, 'empty')
		assert.equal(emptyModel.rows.length, 0)
	})
})
