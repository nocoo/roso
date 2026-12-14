import { buildMeetingPdf } from './pdfBuilder.mjs'

function buildFallbackMarkdown(snapshots, title, style) {
	const sections = []
	for (const s of snapshots) {
		const meta = s.meta ?? {}
		const ws = s.workspace?.document ?? {}
		const notes = s.notes?.structured ?? {}
		const exec = ws.executiveSummary ?? {}
		const overview = notes.overview || exec.overview || meta.overview || '已完成会议内容归档。'
		const decisions = notes.decisions?.length
			? notes.decisions
			: (exec.decisions ?? meta.decisions ?? [])
		const actions = notes.actions?.length ? notes.actions : (exec.actions ?? [])
		const risks = notes.risks ?? []

		const parts = [`## ${meta.title || '会议纪要'}`]
		if (meta.scene || meta.createdAt) {
			parts.push(
				`> 场景：${meta.scene ?? '常规会议'} · 时间：${String(meta.createdAt ?? '')
					.slice(0, 16)
					.replace('T', ' ')}`,
			)
		}
		parts.push(`### 核心总览\n\n${overview}`)
		if (decisions.length > 0) {
			parts.push(`### 关键决策\n\n${decisions.map((d) => `- ${d}`).join('\n')}`)
		}
		if (actions.length > 0) {
			parts.push(
				`### 行动项\n\n${actions
					.map((a) => `- [${a.done ? 'x' : ' '}] ${a.text}${a.owner ? ` (@${a.owner})` : ''}`)
					.join('\n')}`,
			)
		}
		if (style !== '高管一页纸' && risks.length > 0) {
			parts.push(`### 风险与待确认\n\n${risks.map((r) => `- ${r}`).join('\n')}`)
		}
		if (style === '完整复盘' && Array.isArray(ws.timelineNodes) && ws.timelineNodes.length > 0) {
			const timelineLines = ws.timelineNodes
				.slice(0, 8)
				.map((node) => `- **${node.time || ''} ${node.title || ''}**`.trim())
			parts.push(`### 议程时间线\n\n${timelineLines.join('\n')}`)
		}
		sections.push(parts.join('\n\n'))
	}

	if (sections.length === 0) {
		return `# ${title}\n\n暂无结构化会议内容。`
	}
	return `# ${title}\n\n${sections.join('\n\n---\n\n')}`
}

export async function execute(ctx) {
	await ctx.reportProgress(1, '读取授权范围内的会议快照')
	const snapshots = await ctx.getMeetingSnapshots(ctx.meetingIds)

	const style = String(ctx.inputs?.style || '标准纪要')
	const isWorkspace = ctx.scope === 'workspace'
	const title = String(
		ctx.inputs?.reportTitle ||
			(snapshots[0]?.meta?.title
				? isWorkspace
					? `${snapshots[0].meta.title} 等 ${snapshots.length} 场会议汇总`
					: `${snapshots[0].meta.title} · 会议报告`
				: '会议 PDF 报告'),
	)

	await ctx.reportProgress(2, '调用 Roso 提炼结构化报告')
	const digestInputs = snapshots.map((s) => {
		const meta = s.meta ?? {}
		const notesMd = s.notes?.markdown ?? ''
		const wsMd = s.workspace?.markdown ?? ''
		return `## ${meta.title || ''}\n${wsMd.slice(0, 2600)}\n${notesMd.slice(0, 1800)}`
	})

	let mdContent = ''
	try {
		const synthesized = await ctx.invokeLlm({
			systemPrompt:
				'请基于会议快照整理一份结构清晰、可打印为正式 PDF 的 Markdown 会议报告（使用二级标题 ##、项目符号列表与任务复选框 - [ ] / - [x]，避免过多装饰性表情）。',
			userPrompt: `报告标题：${title}\n版式风格：${style}\n\n${digestInputs.join('\n\n---\n\n')}`,
		})
		if (String(synthesized ?? '').trim()) {
			mdContent = String(synthesized).trim()
		}
	} catch {
		mdContent = ''
	}

	if (!mdContent) {
		mdContent = buildFallbackMarkdown(snapshots, title, style)
	}

	await ctx.reportProgress(3, '排版并生成 A4 PDF 文档')
	const firstMeta = snapshots[0]?.meta ?? {}
	const subtitle = [
		style,
		firstMeta.scene ? `场景: ${firstMeta.scene}` : '',
		firstMeta.createdAt
			? String(firstMeta.createdAt).slice(0, 10)
			: new Date().toISOString().slice(0, 10),
		`${snapshots.length} 场会议`,
	]
		.filter(Boolean)
		.join(' · ')

	const pdfBytes = buildMeetingPdf({ title, subtitle, markdown: mdContent })
	const slug =
		title
			.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 32) || 'meeting-report'
	const fileName = `${slug}.pdf`

	await ctx.reportProgress(4, '写入产物与预览摘要')
	const written = await ctx.writeArtifact(fileName, pdfBytes)

	return {
		results: [
			{
				kind: 'file',
				title: fileName,
				fileName,
				mimeType: 'application/pdf',
				sizeBytes: written.sizeBytes,
				artifactRelPath: written.artifactRelPath,
			},
			{
				kind: 'markdown',
				title: `${title} · 报告预览`,
				content: mdContent,
			},
		],
	}
}
