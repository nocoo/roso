export async function execute(ctx) {
	await ctx.reportProgress(1, '读取授权范围内的会议快照')
	const snapshots = await ctx.getMeetingSnapshots(ctx.meetingIds)

	const isWorkspace = ctx.scope === 'workspace'
	const title = String(
		ctx.inputs.reportTitle ||
			(snapshots[0]?.meta?.title ? `${snapshots[0].meta.title} · 跟进纪要` : '会议跟进汇总'),
	)

	await ctx.reportProgress(2, '调用基座 group/workflow 提炼关键决策与待办')
	const sections = snapshots.map((s) => {
		const decisions = s.workspace?.document?.executiveSummary?.decisions ?? s.meta.decisions ?? []
		const actions = s.workspace?.document?.executiveSummary?.actions ?? []
		return [
			`### ${s.meta.title} (${s.meta.scene})`,
			s.workspace?.document?.executiveSummary?.overview || s.meta.overview || '',
			decisions.length ? `**决策**：\n${decisions.map((d) => `- ${d}`).join('\n')}` : '',
			actions.length
				? `**待办**：\n${actions.map((a) => `- [${a.done ? 'x' : ' '}] ${a.text}${a.owner ? ` (@${a.owner})` : ''}`).join('\n')}`
				: '',
		]
			.filter(Boolean)
			.join('\n\n')
	})

	let synthesized = ''
	try {
		synthesized = await ctx.invokeLlm({
			systemPrompt:
				'请基于提供的会议快照生成结构清晰的中文 Markdown 跟进文档（包含背景结论、关键决策、明确责任人的行动项）。',
			userPrompt: `标题：${title}\n风格：${ctx.inputs.tone ?? '简洁行动导向'}\n\n${sections.join('\n\n---\n\n')}`,
		})
	} catch {
		synthesized = `# ${title}\n\n${sections.join('\n\n---\n\n')}`
	}

	const mdContent = synthesized.trim() ? synthesized : `# ${title}\n\n${sections.join('\n\n')}`
	const fileName = isWorkspace ? 'weekly-digest.md' : 'follow-up-email.md'

	await ctx.reportProgress(3, `写入产物 ${fileName}`)
	const written = await ctx.writeArtifact(fileName, mdContent)

	return {
		results: [
			{ kind: 'markdown', title, content: mdContent },
			{
				kind: 'file',
				title: fileName,
				fileName,
				mimeType: 'text/markdown; charset=utf-8',
				sizeBytes: written.sizeBytes,
				artifactRelPath: written.artifactRelPath,
			},
		],
	}
}
