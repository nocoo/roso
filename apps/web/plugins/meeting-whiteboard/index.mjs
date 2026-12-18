import { createHash } from 'node:crypto'
import { generateMeetingWhiteboardArtifact } from '../../src/server/whiteboard/extract.ts'
import {
	WHITEBOARD_SCHEMA_VERSION,
	WHITEBOARD_VIEWER_ID,
} from '../../src/shared/whiteboard/types.ts'

export async function execute(ctx) {
	await ctx.reportProgress(0, '校验会议快照与发言人身份')
	const snapshots = await ctx.getMeetingSnapshots(ctx.meetingIds)
	const snap = snapshots[0]
	if (!snap?.meta) {
		throw new Error('Missing scoped meeting metadata for whiteboard generation')
	}

	const result = await generateMeetingWhiteboardArtifact({
		snapshot: {
			meetingId: snap.meta.id,
			title: snap.meta.title,
			scene: snap.meta.scene,
			createdAt: snap.meta.createdAt,
			attendees: snap.meta.attendees,
			turns: snap.transcript?.turns ?? [],
			notes: snap.notes?.structured ?? {
				overview: snap.meta.overview ?? '',
				decisions: snap.meta.decisions ?? [],
				actions: [],
				risks: [],
				chapters: [],
			},
			workspace: snap.workspace?.document ?? {
				meetingId: snap.meta.id,
				revision: 1,
				executiveSummary: { overview: '', decisions: [], actions: [] },
				entities: [],
				timelineNodes: [],
			},
			annotations: snap.annotations ?? [],
			notesStale: snap.meta.rosoProgress?.notesStale,
		},
		runId: String(ctx.runId),
		signal: ctx.signal,
		invokeLlm: (req) =>
			ctx.invokeLlm({
				systemPrompt: req.systemPrompt,
				userPrompt: req.userPrompt,
				reasoningEffort: req.reasoningEffort,
				fast: req.fast,
				signal: req.signal,
			}),
		reportProgress: (step, msg) => ctx.reportProgress(step, msg),
	})

	await ctx.reportProgress(3, '整包发布白板产物')
	const jsonStr = `${JSON.stringify(result.artifact, null, 2)}\n`
	const sha256 = createHash('sha256').update(jsonStr, 'utf8').digest('hex')
	const dataWritten = await ctx.writeArtifact('whiteboard.json', jsonStr)
	const previewWritten = await ctx.writeArtifact('preview.svg', result.previewSvg)

	const activeSpeakers = result.artifact.semanticGraph.participants.filter(
		(p) => p.identityKind !== 'mentioned_only',
	)
	const viewpointCount = result.artifact.semanticGraph.topics.reduce(
		(acc, t) => acc + t.viewpoints.length,
		0,
	)

	return {
		results: [
			{
				kind: 'viewer',
				viewerId: WHITEBOARD_VIEWER_ID,
				schemaVersion: WHITEBOARD_SCHEMA_VERSION,
				title: `${snap.meta.title} · 逻辑白板`,
				dataArtifactRelPath: dataWritten.artifactRelPath,
				previewSvgRelPath: previewWritten.artifactRelPath,
				sha256,
				sizeBytes: dataWritten.sizeBytes,
				localOnly: true,
				stats: {
					topics: result.artifact.semanticGraph.topics.length,
					speakers: activeSpeakers.length,
					viewpoints: viewpointCount,
					nodes: result.artifact.board.shapes.length,
					truncated: result.artifact.coverage.mode === 'truncated',
				},
			},
		],
	}
}
