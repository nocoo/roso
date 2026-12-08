import type { WorkspaceBlock, WorkspaceDocument } from './types.ts'

function serializeBlock(block: WorkspaceBlock): string {
	const anchors = block.anchors.length > 0 ? block.anchors.join(',') : 'none'
	const header = `<!-- roso:block id=${block.blockId} type=${block.type} authored=${block.authoredBy} locked=${block.lockedByUser} rev=${block.revision} anchors=${anchors} -->`

	if (block.type === 'markdown') {
		return `${header}\n${block.content.trim()}`
	}

	if (block.type === 'list') {
		const lines = block.items.map((item, idx) => {
			if (block.style === 'checklist') {
				return `- [${item.checked ? 'x' : ' '}] ${item.text}`
			}
			if (block.style === 'ordered') {
				return `${idx + 1}. ${item.text}`
			}
			return `- ${item.text}`
		})
		return `${header}\n${lines.join('\n')}`
	}

	if (block.type === 'diagram') {
		const caption = block.caption ? `\n_${block.caption}_` : ''
		return `${header}\n\`\`\`${block.syntax}\n${block.code.trim()}\n\`\`\`${caption}`
	}

	const payload = JSON.stringify(block.layout, null, 2)
	return `${header}\n**${block.title}**\n\n\`\`\`wireframe\n${payload}\n\`\`\``
}

export function serializeWorkspaceToMarkdown(doc: WorkspaceDocument): string {
	const lines: string[] = []
	lines.push('# 全局总览')
	lines.push(doc.executiveSummary.overview.trim() || '_暂无总览_')
	lines.push('')

	if (doc.executiveSummary.decisions.length > 0) {
		lines.push('## 关键决策')
		for (const decision of doc.executiveSummary.decisions) {
			lines.push(`- ${decision}`)
		}
		lines.push('')
	}

	lines.push('## 实时待办')
	if (doc.executiveSummary.actionItems.length === 0) {
		lines.push('- _暂无待办_')
	} else {
		for (const item of doc.executiveSummary.actionItems) {
			const owner = item.owner ? ` (@${item.owner})` : ''
			lines.push(`- [${item.done ? 'x' : ' '}] ${item.text}${owner}`)
		}
	}

	lines.push('')
	lines.push('---')
	lines.push('')
	lines.push('## 时间线')

	if (doc.timelineNodes.length === 0) {
		lines.push('')
		lines.push('_等待 AI 周期性梳理结构..._')
	}

	for (const node of doc.timelineNodes) {
		lines.push('')
		lines.push(`### ${node.timeLabel} · ${node.title} {#${node.nodeId}}`)
		lines.push(`<!-- roso:node id=${node.nodeId} locked=${node.lockedByUser} -->`)
		for (const block of node.blocks) {
			lines.push('')
			lines.push(serializeBlock(block))
		}
	}

	return `${lines.join('\n').trimEnd()}\n`
}
