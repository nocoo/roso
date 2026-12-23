export const TRANSLATION_LANGUAGES = {
	zh: { label: '简体中文', promptName: 'Simplified Chinese (简体中文)' },
	en: { label: 'English', promptName: 'natural, idiomatic English' },
	ja: { label: '日本語', promptName: 'natural Japanese (日本語)' },
	ko: { label: '한국어', promptName: 'natural Korean (한국어)' },
	fr: { label: 'Français', promptName: 'natural French' },
	de: { label: 'Deutsch', promptName: 'natural German' },
	es: { label: 'Español', promptName: 'natural Spanish' },
}

// Mirrors Rosō's exact speaker palette: --roso-tone-me (Rosō primary violet 252 78% 64%) + --roso-candy-1..12
const ME_SPEAKER_COLOR = {
	css: 'hsl(252 72% 56%)',
	hex: '#6548e5',
	rgb: '0.40 0.28 0.90',
}

const REMOTE_CANDY_PALETTE = [
	{ css: 'oklch(0.58 0.21 16)', hex: '#d63649', rgb: '0.84 0.21 0.29' },
	{ css: 'oklch(0.55 0.17 242)', hex: '#1d74d8', rgb: '0.11 0.45 0.85' },
	{ css: 'oklch(0.54 0.16 158)', hex: '#128558', rgb: '0.07 0.52 0.35' },
	{ css: 'oklch(0.61 0.19 52)', hex: '#c86b15', rgb: '0.78 0.42 0.08' },
	{ css: 'oklch(0.54 0.19 294)', hex: '#7c4dff', rgb: '0.49 0.30 1.00' },
	{ css: 'oklch(0.56 0.22 342)', hex: '#cf2c82', rgb: '0.81 0.17 0.51' },
	{ css: 'oklch(0.54 0.15 198)', hex: '#0c8194', rgb: '0.05 0.51 0.58' },
	{ css: 'oklch(0.59 0.17 86)', hex: '#9a7c0c', rgb: '0.60 0.49 0.05' },
	{ css: 'oklch(0.52 0.19 268)', hex: '#4f46e5', rgb: '0.31 0.27 0.90' },
	{ css: 'oklch(0.60 0.18 32)', hex: '#d45526', rgb: '0.83 0.33 0.15' },
	{ css: 'oklch(0.54 0.17 132)', hex: '#3d8420', rgb: '0.24 0.52 0.13' },
	{ css: 'oklch(0.54 0.20 318)', hex: '#a834b8', rgb: '0.66 0.20 0.72' },
]

const SCENE_LABELS = {
	general: '常规会议',
	standup: '站会同步',
	review: '方案评审',
	interview: '面试交流',
	lecture: '讲座',
	brainstorm: '头脑风暴',
	技术评审: '技术评审',
	'1v1': '1v1',
	周会: '周会',
	客户交流: '客户交流',
	医疗问诊: '医疗问诊',
	家庭讨论: '家庭讨论',
	讲座: '讲座',
	学习课程: '学习课程',
}

const SCENE_SECTION_TITLES = {
	学习课程: {
		overview: '课程摘要',
		entities: '关键概念与人物',
		decisions: '核心知识点',
		actions: '课后练习',
		risks: '易错点与待查',
	},
	讲座: {
		overview: '讲座摘要',
		entities: '嘉宾与核心概念',
		decisions: '核心观点',
		actions: '延伸阅读',
		risks: '争议与待核实',
	},
	医疗问诊: {
		overview: '问诊摘要',
		entities: '症状、药物与医生',
		decisions: '诊断与医嘱要点',
		actions: '用药与复查事项',
		risks: '注意事项与风险',
	},
	家庭讨论: {
		overview: '讨论摘要',
		entities: '成员与事项',
		decisions: '达成的共识',
		actions: '分工与待办',
		risks: '待确认事项',
	},
	'1v1': {
		overview: '沟通摘要',
		entities: '涉及人员与项目',
		decisions: '共识与反馈',
		actions: '跟进事项',
		risks: '待跟进风险',
	},
	客户交流: {
		overview: '交流摘要',
		entities: '客户方与产品',
		decisions: '客户诉求与结论',
		actions: '跟进与交付项',
		risks: '异议与风险',
	},
}

const DEFAULT_SECTION_TITLES = {
	overview: '会议总览',
	entities: '人物与名称',
	decisions: '关键决策',
	actions: '行动项',
	risks: '风险与待确认',
}

const ENTITY_KIND_LABELS = {
	person: '人物',
	project: '项目',
	org: '组织',
	term: '术语',
}

function collapseBlankLines(text) {
	return String(text ?? '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.join(' ')
		.replace(
			/(?<=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]) (?=[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff])/g,
			'',
		)
		.trim()
}

export function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

export function formatDurationLabel(durationSec) {
	const total = Math.max(0, Math.round(Number(durationSec) || 0))
	if (total <= 0) return '—'
	const h = Math.floor(total / 3600)
	const m = Math.floor((total % 3600) / 60)
	const s = total % 60
	if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`
	if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`
	return `${s}s`
}

export function getSpeakerColor(speakerName, track, remoteIndexMap) {
	const key = String(speakerName ?? '').trim() || '未知发言人'
	if (track === 'mic' || key === '我') {
		return ME_SPEAKER_COLOR
	}
	if (!remoteIndexMap.has(key)) {
		remoteIndexMap.set(key, remoteIndexMap.size)
	}
	const idx = remoteIndexMap.get(key)
	return REMOTE_CANDY_PALETTE[idx % REMOTE_CANDY_PALETTE.length]
}

export function normalizeDocumentMeta(snapshot, entries = [], options = {}) {
	const rawMeta = snapshot?.meta ?? {}
	const speakerCounts = new Map()
	const speakerTracks = new Map()
	const remoteIndexMap = new Map()
	let charCount = 0

	for (const entry of entries) {
		const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
		const track = entry.track === 'mic' || speaker === '我' ? 'mic' : 'remote'
		if (!speakerTracks.has(speaker)) speakerTracks.set(speaker, track)
		getSpeakerColor(speaker, track, remoteIndexMap)
		speakerCounts.set(speaker, (speakerCounts.get(speaker) ?? 0) + 1)
		charCount += String(entry.text ?? '').trim().length
	}

	const speakers = [...speakerCounts.entries()].map(([name, count]) => {
		const track = speakerTracks.get(name) ?? 'remote'
		const color = getSpeakerColor(name, track, remoteIndexMap)
		return {
			name,
			track,
			count,
			colorCss: color.css,
			colorHex: color.hex,
			colorRgb: color.rgb,
		}
	})

	const rawTags = Array.isArray(rawMeta.tags) ? rawMeta.tags : []
	const tags = rawTags
		.map((item) => (typeof item === 'string' ? item : String(item?.name ?? '').trim()))
		.filter(Boolean)

	const createdAtRaw = String(rawMeta.createdAt ?? '').trim()
	const dateTime = createdAtRaw
		? createdAtRaw.slice(0, 16).replace('T', ' ')
		: new Date().toISOString().slice(0, 16).replace('T', ' ')
	const sceneKey = String(rawMeta.scene ?? 'general').trim() || 'general'
	const sceneLabel = SCENE_LABELS[sceneKey] ?? sceneKey
	const sectionTitles = SCENE_SECTION_TITLES[sceneKey] ?? DEFAULT_SECTION_TITLES
	const brand = options.brand ?? { name: 'Rosō', version: '0.5.0', logoDataUri: '' }
	const translationLang = options.translationLang ?? 'none'
	const translationLabel =
		translationLang !== 'none' ? (TRANSLATION_LANGUAGES[translationLang]?.label ?? '') : ''

	return {
		title: String(rawMeta.title ?? '').trim() || '未命名会议',
		dateTime,
		durationLabel: formatDurationLabel(rawMeta.durationSec),
		sceneKey,
		sceneLabel,
		sectionTitles,
		seriesName: String(rawMeta.seriesName ?? '').trim(),
		speakers,
		tags,
		turnCount: entries.length,
		charCount,
		generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
		brand,
		translationLang,
		translationLabel,
	}
}

function escapeMdTableCell(value) {
	return String(value ?? '')
		.replace(/\|/g, '\\|')
		.replace(/\r?\n/g, ' ')
}

export function formatDocumentMarkdown({
	meta,
	aiSummary = null,
	reviewData = {},
	entries = [],
	sections = {},
	includeTimestamps = true,
	translationLang = 'none',
}) {
	const titles = meta.sectionTitles ?? DEFAULT_SECTION_TITLES
	const speakerText =
		meta.speakers.length > 0 ? meta.speakers.map((s) => `${s.name} (${s.count})`).join('、') : '—'

	const lines = [
		`# ${meta.title}`,
		'',
		'| 项目 | 信息 |',
		'| --- | --- |',
		`| 日期时间 | ${escapeMdTableCell(meta.dateTime)} |`,
		`| 会议时长 | ${escapeMdTableCell(meta.durationLabel)} |`,
		`| 会议场景 | ${escapeMdTableCell(meta.sceneLabel)} |`,
		...(meta.seriesName ? [`| 所属系列 | ${escapeMdTableCell(meta.seriesName)} |`] : []),
		`| 参会发言人 | ${escapeMdTableCell(speakerText)} |`,
		`| 发言统计 | ${meta.turnCount} 段 · ${meta.charCount} 字 |`,
	]

	if (meta.tags.length > 0) {
		lines.push(`| 标签 | ${escapeMdTableCell(meta.tags.join(' / '))} |`)
	}
	if (meta.translationLabel) {
		lines.push(`| 导出翻译 | ${escapeMdTableCell(meta.translationLabel)} |`)
	}

	const transPrefix =
		translationLang !== 'none' && meta.translationLabel ? `${meta.translationLabel}：` : '译：'

	if (aiSummary && (aiSummary.summary || (aiSummary.highlights?.length ?? 0) > 0)) {
		lines.push('', '---', '', '## AI 摘要', '')
		if (aiSummary.headline) {
			lines.push(`**${aiSummary.headline}**`, '')
			if (aiSummary.headlineTranslation) {
				lines.push(`> ${transPrefix}${aiSummary.headlineTranslation}`, '')
			}
		}
		if (aiSummary.summary) {
			lines.push(aiSummary.summary, '')
			if (aiSummary.summaryTranslation) {
				lines.push(`> ${transPrefix}${aiSummary.summaryTranslation}`, '')
			}
		}
		if (aiSummary.highlights?.length > 0) {
			aiSummary.highlights.forEach((item, idx) => {
				lines.push(`- ${item}`)
				const tr = aiSummary.highlightsTranslation?.[idx]
				if (tr) lines.push(`  > ${transPrefix}${tr}`)
			})
			lines.push('')
		}
	}

	const analytics = reviewData.analytics
	if (
		sections.analytics &&
		analytics &&
		(analytics.speakers?.length > 0 ||
			analytics.actionStats?.total > 0 ||
			analytics.decisionCount > 0 ||
			analytics.riskCount > 0)
	) {
		lines.push('', '## 发言统计与洞察', '')
		const statsBits = []
		if (analytics.speakers?.length > 0) {
			statsBits.push(`${analytics.speakers.length} 位说话人`)
		}
		if (analytics.turnCount > 0) statsBits.push(`${analytics.turnCount} 段发言`)
		if (analytics.decisionCount > 0) statsBits.push(`${analytics.decisionCount} 项决策`)
		if (analytics.riskCount > 0) statsBits.push(`${analytics.riskCount} 项风险`)
		if (analytics.overlapCount > 0) statsBits.push(`${analytics.overlapCount} 次插话`)
		if (analytics.actionStats?.total > 0) {
			statsBits.push(
				`待办完成率 ${analytics.actionStats.done}/${analytics.actionStats.total} (${analytics.actionStats.pct}%)`,
			)
		}
		if (statsBits.length > 0) lines.push(statsBits.join(' · '), '')
		if (analytics.speakers?.length > 0) {
			lines.push('| 发言人 | 发言占比 | 发言段数 |', '| --- | ---: | ---: |')
			for (const s of analytics.speakers) {
				lines.push(`| ${escapeMdTableCell(s.speaker)} | ${s.sharePct}% | ${s.turnCount} |`)
			}
			lines.push('')
		}
	}

	if (sections.overview && reviewData.overview) {
		lines.push('', `## ${titles.overview}`, '', reviewData.overview, '')
		if (reviewData.overviewTranslation) {
			lines.push(`> ${transPrefix}${reviewData.overviewTranslation}`, '')
		}
	}

	if (sections.entities && reviewData.entities?.length > 0) {
		lines.push('', `## ${titles.entities}`, '')
		for (const entity of reviewData.entities) {
			const kindLabel = ENTITY_KIND_LABELS[entity.kind] ?? entity.kind
			const extra = [
				entity.speakerLabel ? `对应 ${entity.speakerLabel}` : '',
				entity.relation,
				entity.aliases?.length > 0 ? `别名：${entity.aliases.join('、')}` : '',
			]
				.filter(Boolean)
				.join(' · ')
			lines.push(`- **${entity.name}**（${kindLabel}）${extra ? ` — ${extra}` : ''}`)
		}
		lines.push('')
	}

	if (sections.decisions && reviewData.decisions?.length > 0) {
		lines.push('', `## ${titles.decisions}`, '')
		reviewData.decisions.forEach((item, idx) => {
			lines.push(`${idx + 1}. ${item.text}`)
			if (item.translation) lines.push(`   > ${transPrefix}${item.translation}`)
		})
		lines.push('')
	}

	if (sections.actions && reviewData.actions?.length > 0) {
		lines.push('', `## ${titles.actions}`, '')
		for (const item of reviewData.actions) {
			const ownerSuffix = item.owner ? ` (@${item.owner})` : ''
			lines.push(`- [${item.done ? 'x' : ' '}] ${item.text}${ownerSuffix}`)
			if (item.translation) lines.push(`  > ${transPrefix}${item.translation}`)
		}
		lines.push('')
	}

	if (sections.risks && reviewData.risks?.length > 0) {
		lines.push('', `## ${titles.risks}`, '')
		for (const item of reviewData.risks) {
			lines.push(`- ${item.text}`)
			if (item.translation) lines.push(`  > ${transPrefix}${item.translation}`)
		}
		lines.push('')
	}

	if (sections.chapters && reviewData.chapters?.length > 0) {
		lines.push('', '## 议程与章节', '')
		for (const ch of reviewData.chapters) {
			const sumSuffix = ch.summary ? ` — ${ch.summary}` : ''
			const timePrefix = includeTimestamps && ch.time ? `\`${ch.time}\` ` : ''
			lines.push(`- ${timePrefix}**${ch.label}**${sumSuffix}`)
			if (ch.translation) lines.push(`  > ${transPrefix}${ch.translation}`)
		}
		lines.push('')
	}

	if (sections.emotionHighlights && reviewData.emotionHighlights?.length > 0) {
		lines.push('', '## 语气与情绪高光', '')
		for (const h of reviewData.emotionHighlights) {
			const excerpt = h.excerpt ? `：${h.excerpt}` : ''
			const timePrefix = includeTimestamps && h.at ? `\`${h.at}\` ` : ''
			lines.push(`- ${timePrefix}**${h.speaker}** [${h.label}]${excerpt}`)
		}
		lines.push('')
	}

	if (sections.transcript) {
		lines.push('', '---', '', '## 会议逐字稿', '')
		if (entries.length === 0) {
			lines.push('> 暂无可导出的已完成发言逐字稿。', '')
		} else {
			let currentSection = ''
			for (const entry of entries) {
				const section = String(entry.section ?? '').trim()
				if (section && section !== currentSection) {
					currentSection = section
					lines.push(`### ${currentSection}`)
					if (entry.sectionTranslation) {
						lines.push('', `> ${transPrefix}${entry.sectionTranslation}`)
					}
					lines.push('')
				}
				const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
				const at = String(entry.at ?? '').trim()
				const header = includeTimestamps && at ? `\`${at}\` **${speaker}**` : `**${speaker}**`
				lines.push(header, collapseBlankLines(entry.text))
				if (entry.translation && String(entry.translation).trim()) {
					lines.push(`> ${transPrefix}${collapseBlankLines(entry.translation)}`)
				}
				lines.push('')
			}
		}
	}

	lines.push(
		'---',
		'',
		`_${meta.brand.name} v${meta.brand.version} · ${meta.dateTime.slice(0, 10)}_`,
		'',
	)
	return lines.join('\n')
}

export function formatDocumentHtml({
	meta,
	aiSummary = null,
	reviewData = {},
	entries = [],
	sections = {},
	includeTimestamps = true,
	translationLang = 'none',
}) {
	const titles = meta.sectionTitles ?? DEFAULT_SECTION_TITLES
	const speakerColorMap = new Map(meta.speakers.map((s) => [s.name, s.colorHex]))
	const remoteFallbackMap = new Map()
	const resolveColorHex = (speaker, track) =>
		speakerColorMap.get(speaker) ?? getSpeakerColor(speaker, track, remoteFallbackMap).hex

	const transTag = translationLang !== 'none' && meta.translationLabel ? meta.translationLabel : ''

	const brandLogoHtml = meta.brand?.logoDataUri
		? `<img class="brand-logo" src="${meta.brand.logoDataUri}" alt="" width="16" height="16" />`
		: ''
	const footerLogoHtml = meta.brand?.logoDataUri
		? `<img class="footer-logo" src="${meta.brand.logoDataUri}" alt="" width="13" height="13" />`
		: ''
	const brandText = `${meta.brand?.name || 'Rosō'} v${meta.brand?.version || '0.5.0'}`

	const speakerMetaChips =
		meta.speakers.length > 0
			? meta.speakers
					.map(
						(s) =>
							`<span class="speaker-pill" style="--sp-color:${s.colorHex}"><span class="dot"></span><span class="sp-label">${escapeHtml(s.name)}</span><span class="sp-count">${s.count}</span></span>`,
					)
					.join('')
			: '<span class="muted">—</span>'

	const tagsRow =
		meta.tags.length > 0
			? `<div class="meta-item meta-full"><span class="meta-label">标签</span><div class="meta-chips">${meta.tags
					.map((tag) => `<span class="tag-pill">${escapeHtml(tag)}</span>`)
					.join('')}</div></div>`
			: ''

	const aiSummaryHtml =
		aiSummary && (aiSummary.summary || (aiSummary.highlights?.length ?? 0) > 0)
			? `<section class="doc-card summary-card" aria-label="AI 摘要">
  <div class="section-head">
    <div class="section-title-group">
      <span class="pill-badge pill-info">AI 摘要</span>
      ${aiSummary.headline ? `<h2 class="summary-headline">${escapeHtml(aiSummary.headline)}</h2>` : ''}
    </div>
  </div>
  ${aiSummary.headlineTranslation ? `<p class="translated-line summary-headline-tr">${escapeHtml(aiSummary.headlineTranslation)}</p>` : ''}
  ${aiSummary.summary ? `<p class="prose-text">${escapeHtml(aiSummary.summary)}</p>` : ''}
  ${aiSummary.summaryTranslation ? `<p class="translated-block">${transTag ? `<span class="tr-lang">${escapeHtml(transTag)}</span>` : ''}${escapeHtml(aiSummary.summaryTranslation)}</p>` : ''}
  ${
		aiSummary.highlights?.length > 0
			? `<ul class="highlight-list">${aiSummary.highlights
					.map((item, idx) => {
						const tr = aiSummary.highlightsTranslation?.[idx]
						return `<li><span>${escapeHtml(item)}</span>${tr ? `<div class="translated-sub">${escapeHtml(tr)}</div>` : ''}</li>`
					})
					.join('')}</ul>`
			: ''
	}
</section>`
			: ''

	const analytics = reviewData.analytics
	const analyticsHtml =
		sections.analytics &&
		analytics &&
		(analytics.speakers?.length > 0 ||
			analytics.actionStats?.total > 0 ||
			analytics.decisionCount > 0 ||
			analytics.riskCount > 0)
			? (() => {
					const statPills = [
						analytics.speakers?.length > 0
							? `<span class="pill-badge pill-neutral">${analytics.speakers.length} 位说话人 · ${analytics.turnCount} 段发言</span>`
							: '',
						analytics.decisionCount > 0
							? `<span class="pill-badge pill-info">${analytics.decisionCount} 项决策</span>`
							: '',
						analytics.riskCount > 0
							? `<span class="pill-badge pill-warning">${analytics.riskCount} 项风险</span>`
							: '',
						analytics.overlapCount > 0
							? `<span class="pill-badge pill-neutral">${analytics.overlapCount} 次插话</span>`
							: '',
					]
						.filter(Boolean)
						.join('')

					const barSegments = (analytics.speakers ?? [])
						.map((s) => {
							const hex = resolveColorHex(s.speaker, s.track)
							return `<span class="speaker-bar-seg" style="flex-grow:${Math.max(1, s.sharePct)};background:${hex}" title="${escapeHtml(s.speaker)} · ${s.sharePct}%"></span>`
						})
						.join('')

					const shareChips = (analytics.speakers ?? [])
						.map((s) => {
							const hex = resolveColorHex(s.speaker, s.track)
							return `<span class="speaker-pill" style="--sp-color:${hex}"><span class="dot"></span><span class="sp-label">${escapeHtml(s.speaker)}</span><span class="sp-count">${s.sharePct}% · ${s.turnCount} 段</span></span>`
						})
						.join('')

					const actionMeter =
						analytics.actionStats?.total > 0
							? `<div class="meter-box">
  <div class="meter-head">
    <span>待办完成率</span>
    <span class="mono">${analytics.actionStats.done}/${analytics.actionStats.total} (${analytics.actionStats.pct}%)</span>
  </div>
  <div class="meter-track"><div class="meter-fill ${analytics.actionStats.pct === 100 ? 'is-done' : ''}" style="width:${analytics.actionStats.pct}%"></div></div>
</div>`
							: ''

					return `<section class="doc-card" aria-label="发言统计与洞察">
  <div class="section-head"><h2>发言统计与洞察</h2><div class="pill-row">${statPills}</div></div>
  ${barSegments ? `<div class="speaker-bar">${barSegments}</div>` : ''}
  ${shareChips ? `<div class="meta-chips">${shareChips}</div>` : ''}
  ${actionMeter}
</section>`
				})()
			: ''

	const overviewHtml =
		sections.overview && reviewData.overview
			? `<section class="doc-card" aria-label="${escapeHtml(titles.overview)}">
  <div class="section-head"><h2>${escapeHtml(titles.overview)}</h2></div>
  <p class="prose-text">${escapeHtml(reviewData.overview)}</p>
  ${reviewData.overviewTranslation ? `<p class="translated-block">${transTag ? `<span class="tr-lang">${escapeHtml(transTag)}</span>` : ''}${escapeHtml(reviewData.overviewTranslation)}</p>` : ''}
</section>`
			: ''

	const entitiesHtml =
		sections.entities && reviewData.entities?.length > 0
			? `<section class="doc-card" aria-label="${escapeHtml(titles.entities)}">
  <div class="section-head"><h2>${escapeHtml(titles.entities)}</h2><span class="pill-badge pill-neutral">${reviewData.entities.length}</span></div>
  <div class="entity-grid">
    ${reviewData.entities
			.map((entity) => {
				const kindLabel = ENTITY_KIND_LABELS[entity.kind] ?? entity.kind
				const secondary = [
					entity.relation,
					entity.aliases?.length > 0 ? `≈ ${entity.aliases.join('、')}` : '',
				]
					.filter(Boolean)
					.join(' · ')
				return `<div class="entity-item">
      <div class="entity-head">
        <span class="entity-name">${escapeHtml(entity.name)}</span>
        <span class="pill-badge pill-neutral">${escapeHtml(kindLabel)}</span>
        ${entity.speakerLabel ? `<span class="pill-badge pill-info">${escapeHtml(entity.speakerLabel)}</span>` : ''}
      </div>
      ${secondary ? `<div class="entity-sub">${escapeHtml(secondary)}</div>` : ''}
    </div>`
			})
			.join('\n')}
  </div>
</section>`
			: ''

	const decisionsHtml =
		sections.decisions && reviewData.decisions?.length > 0
			? `<section class="doc-card" aria-label="${escapeHtml(titles.decisions)}">
  <div class="section-head"><h2>${escapeHtml(titles.decisions)}</h2><span class="pill-badge pill-info">${reviewData.decisions.length}</span></div>
  <ol class="decision-list">
    ${reviewData.decisions
			.map(
				(item, idx) =>
					`<li><span class="decision-num">${String(idx + 1).padStart(2, '0')}</span><div class="decision-body"><div>${escapeHtml(item.text)}</div>${item.translation ? `<div class="translated-sub">${escapeHtml(item.translation)}</div>` : ''}</div></li>`,
			)
			.join('\n')}
  </ol>
</section>`
			: ''

	const actionsHtml =
		sections.actions && reviewData.actions?.length > 0
			? `<section class="doc-card" aria-label="${escapeHtml(titles.actions)}">
  <div class="section-head"><h2>${escapeHtml(titles.actions)}</h2><span class="pill-badge pill-neutral">${reviewData.actions.length}</span></div>
  <ul class="action-list">
    ${reviewData.actions
			.map(
				(item) => `<li class="action-row ${item.done ? 'is-done' : ''}">
      <span class="action-box ${item.done ? 'is-done' : ''}" aria-hidden="true">${item.done ? '✓' : ''}</span>
      <div class="action-body">
        <div class="action-text">${escapeHtml(item.text)}</div>
        ${item.translation ? `<div class="translated-sub">${escapeHtml(item.translation)}</div>` : ''}
      </div>
      ${item.owner ? `<span class="action-owner">@${escapeHtml(item.owner)}</span>` : ''}
    </li>`,
			)
			.join('\n')}
  </ul>
</section>`
			: ''

	const risksHtml =
		sections.risks && reviewData.risks?.length > 0
			? `<section class="doc-card" aria-label="${escapeHtml(titles.risks)}">
  <div class="section-head"><h2>${escapeHtml(titles.risks)}</h2><span class="pill-badge pill-warning">${reviewData.risks.length}</span></div>
  <ul class="risk-list">
    ${reviewData.risks
			.map(
				(item) =>
					`<li><div>${escapeHtml(item.text)}</div>${item.translation ? `<div class="translated-sub">${escapeHtml(item.translation)}</div>` : ''}</li>`,
			)
			.join('\n')}
  </ul>
</section>`
			: ''

	const chaptersHtml =
		sections.chapters && reviewData.chapters?.length > 0
			? `<section class="doc-card" aria-label="议程与章节">
  <div class="section-head"><h2>议程与章节</h2><span class="pill-badge pill-neutral">${reviewData.chapters.length}</span></div>
  <ol class="timeline-list">
    ${reviewData.chapters
			.map(
				(ch) => `<li class="timeline-node">
      <div class="timeline-head">
        ${includeTimestamps && ch.time ? `<span class="timeline-time">${escapeHtml(ch.time)}</span>` : ''}
        <span class="timeline-label">${escapeHtml(ch.label)}</span>
      </div>
      ${ch.translation ? `<div class="translated-sub">${escapeHtml(ch.translation)}</div>` : ''}
      ${ch.summary ? `<div class="timeline-summary">${escapeHtml(ch.summary)}</div>` : ''}
    </li>`,
			)
			.join('\n')}
  </ol>
</section>`
			: ''

	const emotionsHtml =
		sections.emotionHighlights && reviewData.emotionHighlights?.length > 0
			? `<section class="doc-card" aria-label="语气与情绪高光">
  <div class="section-head"><h2>语气与情绪高光</h2><span class="pill-badge pill-neutral">${reviewData.emotionHighlights.length}</span></div>
  <ul class="emotion-list">
    ${reviewData.emotionHighlights
			.map((h) => {
				const hex = resolveColorHex(h.speaker, h.track)
				const toneClass =
					h.emotion === 'angry'
						? 'pill-danger'
						: h.emotion === 'happy'
							? 'pill-success'
							: 'pill-warning'
				return `<li class="emotion-row">
      <div class="emotion-meta">
        ${includeTimestamps && h.at ? `<span class="mono muted">${escapeHtml(h.at)}</span>` : ''}
        <span class="speaker-pill" style="--sp-color:${hex}"><span class="dot"></span><span class="sp-label">${escapeHtml(h.speaker)}</span></span>
        <span class="pill-badge ${toneClass}">${escapeHtml(h.label)}</span>
      </div>
      ${h.excerpt ? `<p class="emotion-excerpt">${escapeHtml(h.excerpt)}</p>` : ''}
    </li>`
			})
			.join('\n')}
  </ul>
</section>`
			: ''

	const transcriptHtml = sections.transcript
		? (() => {
				const speakerFilterPills =
					meta.speakers.length > 1
						? [
								`<button type="button" class="filter-pill is-active" data-filter-speaker="__all__">全部 (${meta.turnCount})</button>`,
								...meta.speakers.map(
									(s) =>
										`<button type="button" class="filter-pill" data-filter-speaker="${escapeHtml(s.name)}"><span class="dot" style="background:${s.colorHex}"></span>${escapeHtml(s.name)} (${s.count})</button>`,
								),
							].join('')
						: ''

				let currentSection = ''
				const rowsHtml =
					entries.length === 0
						? '<div class="empty-state">暂无可导出的已完成发言逐字稿。</div>'
						: entries
								.map((entry) => {
									const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
									const colorHex = resolveColorHex(speaker, entry.track)
									const at = String(entry.at ?? '').trim()
									const section = String(entry.section ?? '').trim()
									let sectionHtml = ''
									if (section && section !== currentSection) {
										currentSection = section
										sectionHtml = `<div class="section-heading"><h3>${escapeHtml(currentSection)}</h3>${entry.sectionTranslation ? `<div class="section-heading-tr">${escapeHtml(entry.sectionTranslation)}</div>` : ''}</div>`
									}
									const cleanText = collapseBlankLines(entry.text)
									const cleanTrans = collapseBlankLines(entry.translation)
									const translationHtml = cleanTrans
										? `<blockquote class="turn-translation">${transTag ? `<span class="tr-lang">${escapeHtml(transTag)}</span>` : ''}${escapeHtml(cleanTrans)}</blockquote>`
										: ''
									const timeHtml =
										includeTimestamps && at
											? `<time class="turn-time">${escapeHtml(at)}</time>`
											: ''

									return `${sectionHtml}<article class="turn-row" data-speaker="${escapeHtml(speaker)}">
  <header class="turn-head">
    ${timeHtml}
    <span class="speaker-pill" style="--sp-color:${colorHex}"><span class="dot"></span><span class="sp-label">${escapeHtml(speaker)}</span></span>
  </header>
  <p class="turn-text">${escapeHtml(cleanText)}</p>
  ${translationHtml}
</article>`
								})
								.join('\n')

				return `<section class="doc-card transcript-card" aria-label="会议逐字稿">
  <div class="section-head">
    <h2>会议逐字稿</h2>
    <span class="pill-badge pill-neutral">${entries.length} 段</span>
  </div>
  ${
		speakerFilterPills
			? `<div class="toolbar no-print"><div class="filter-group">${speakerFilterPills}</div><button type="button" class="print-btn" id="roso-print-btn">打印 / 另存 PDF</button></div>`
			: '<div class="toolbar toolbar-end no-print"><button type="button" class="print-btn" id="roso-print-btn">打印 / 另存 PDF</button></div>'
	}
  <div class="transcript-body">${rowsHtml}</div>
</section>`
			})()
		: ''

	const bodyModules = [
		aiSummaryHtml,
		analyticsHtml,
		overviewHtml,
		entitiesHtml,
		decisionsHtml,
		actionsHtml,
		risksHtml,
		chaptersHtml,
		emotionsHtml,
		transcriptHtml,
	]
		.filter(Boolean)
		.join('\n')

	const showStandalonePrintBtn = !sections.transcript
		? '<div class="toolbar toolbar-end no-print"><button type="button" class="print-btn" id="roso-print-btn">打印 / 另存 PDF</button></div>'
		: ''

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(meta.title)} · ${escapeHtml(meta.brand.name)}</title>
<style>
  :root {
    --roso-canvas: oklch(0.975 0.012 290);
    --roso-blob-1: oklch(0.88 0.09 296 / 0.55);
    --roso-blob-2: oklch(0.9 0.08 200 / 0.48);
    --roso-blob-3: oklch(0.91 0.08 20 / 0.42);
    --roso-blob-4: oklch(0.93 0.09 105 / 0.35);
    --roso-glass: oklch(1 0 0 / 0.84);
    --roso-glass-edge: oklch(1 0 0 / 0.92);
    --roso-glass-shadow: oklch(0.45 0.13 285 / 0.14);
    --roso-paper: #ffffff;
    --roso-well: oklch(0.55 0.08 285 / 0.045);
    --ink: hsl(0 0% 10%);
    --muted: hsl(0 0% 40%);
    --subtle: hsl(0 0% 48%);
    --border: hsl(0 0% 89%);
    --divider: oklch(0.45 0.08 285 / 0.09);
    --primary: hsl(252 78% 64%);
    --primary-ink: hsl(252 66% 48%);
    --primary-tint: hsl(252 78% 64% / 0.10);
    --primary-border: hsl(252 78% 64% / 0.28);
    --info: hsl(252 66% 48%);
    --info-tint: hsl(252 78% 64% / 0.10);
    --success: hsl(150 64% 27%);
    --success-tint: hsl(145 60% 94%);
    --warning: hsl(28 72% 36%);
    --warning-tint: hsl(40 86% 94%);
    --danger: hsl(0 70% 40%);
    --danger-tint: hsl(0 78% 96%);
    --radius-island: 18px;
    --radius-card: 12px;
    --radius-md: 8px;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--roso-canvas);
    color: var(--ink);
    font-family: "Inter", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
    line-height: 1.65;
  }
  body::before {
    content: "";
    position: fixed;
    inset: -10vmax;
    z-index: 0;
    pointer-events: none;
    background:
      radial-gradient(31vmax 31vmax at 12% 8%, var(--roso-blob-1), transparent),
      radial-gradient(28vmax 28vmax at 92% 14%, var(--roso-blob-2), transparent),
      radial-gradient(31vmax 31vmax at 46% 104%, var(--roso-blob-3), transparent),
      radial-gradient(26vmax 26vmax at 88% 96%, var(--roso-blob-4), transparent);
  }
  .page-wrap {
    position: relative;
    z-index: 1;
    padding: 28px 18px 48px;
  }
  .island {
    max-width: 880px;
    margin: 0 auto;
    background: var(--roso-glass);
    border: 1px solid var(--border);
    border-radius: var(--radius-island);
    box-shadow:
      inset 0 0 0 1px var(--roso-glass-edge),
      0 24px 48px -28px var(--roso-glass-shadow),
      0 3px 10px -4px var(--roso-glass-shadow);
    padding: 28px 34px 32px;
  }
  .doc-brand-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
    color: var(--subtle);
  }
  .brand-mark {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    opacity: 0.78;
  }
  .brand-logo {
    width: 16px;
    height: 16px;
    border-radius: 4px;
    display: block;
    object-fit: cover;
  }
  .brand-name {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: var(--muted);
  }
  .brand-version {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 10px;
    color: var(--subtle);
    font-variant-numeric: tabular-nums;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--roso-well);
    border: 1px solid var(--divider);
    line-height: 1.45;
  }
  .doc-date {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: var(--subtle);
    font-variant-numeric: tabular-nums;
  }
  .doc-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 10px 12px;
    margin-bottom: 18px;
  }
  h1.doc-title {
    margin: 0;
    font-size: 24px;
    font-weight: 700;
    line-height: 1.3;
    letter-spacing: -0.015em;
    color: var(--ink);
  }
  .doc-stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .doc-card {
    background: var(--roso-paper);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 16px 20px;
  }
  .meta-card {
    background: var(--roso-well);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 15px 18px;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 11px 22px;
  }
  .meta-item {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .meta-full {
    grid-column: 1 / -1;
    padding-top: 9px;
    border-top: 1px solid var(--divider);
  }
  .meta-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--subtle);
    letter-spacing: 0.02em;
  }
  .meta-value {
    font-size: 13px;
    font-weight: 500;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .meta-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 8px;
    margin-top: 2px;
  }
  .speaker-pill {
    --sp-color: var(--primary);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 9px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--sp-color) 11%, #ffffff);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--sp-color) 28%, transparent);
    color: var(--sp-color);
    font-size: 12px;
    font-weight: 600;
    line-height: 1.35;
    max-width: 100%;
  }
  .speaker-pill .dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: currentColor;
    flex-shrink: 0;
  }
  .sp-label {
    overflow-wrap: anywhere;
  }
  .sp-count {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 10.5px;
    font-weight: 500;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .tag-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    background: var(--roso-paper);
    border: 1px solid var(--border);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 500;
  }
  .pill-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pill-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.4;
    white-space: nowrap;
  }
  .pill-neutral { background: var(--roso-well); color: var(--muted); border: 1px solid var(--divider); }
  .pill-info { background: var(--info-tint); color: var(--info); }
  .pill-success { background: var(--success-tint); color: var(--success); }
  .pill-warning { background: var(--warning-tint); color: var(--warning); }
  .pill-danger { background: var(--danger-tint); color: var(--danger); }
  .section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    margin-bottom: 11px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--divider);
    break-after: avoid;
  }
  .section-head h2 {
    margin: 0;
    font-size: 13.5px;
    font-weight: 700;
    color: var(--ink);
    letter-spacing: 0.01em;
  }
  .section-title-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .summary-card {
    border-left: 3px solid var(--primary);
    background: linear-gradient(180deg, hsl(252 78% 64% / 0.045) 0%, #ffffff 48%);
  }
  .summary-headline {
    margin: 0;
    font-size: 14.5px;
    font-weight: 700;
    color: var(--ink);
  }
  .summary-headline-tr {
    margin: -4px 0 8px;
  }
  .prose-text {
    margin: 0;
    font-size: 14px;
    line-height: 1.75;
    color: var(--ink);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .highlight-list {
    margin: 10px 0 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 13.5px;
    line-height: 1.65;
  }
  .translated-block {
    margin: 9px 0 0;
    padding: 7px 12px;
    border-left: 2px solid var(--primary-border);
    border-radius: 0 var(--radius-md) var(--radius-md) 0;
    background: var(--roso-well);
    color: var(--muted);
    font-size: 13px;
    line-height: 1.65;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .translated-line, .translated-sub {
    margin-top: 3px;
    font-size: 12.5px;
    line-height: 1.55;
    color: var(--muted);
  }
  .tr-lang {
    display: inline-block;
    margin-right: 7px;
    font-size: 10.5px;
    font-weight: 600;
    color: var(--primary-ink);
    letter-spacing: 0.02em;
  }
  .speaker-bar {
    display: flex;
    height: 8px;
    border-radius: 999px;
    overflow: hidden;
    gap: 2px;
    margin-bottom: 10px;
    background: var(--roso-well);
  }
  .speaker-bar-seg {
    min-width: 4px;
    border-radius: 999px;
  }
  .meter-box {
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid var(--divider);
  }
  .meter-head {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: var(--muted);
    margin-bottom: 5px;
  }
  .meter-track {
    height: 6px;
    border-radius: 999px;
    background: var(--roso-well);
    overflow: hidden;
  }
  .meter-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--primary);
  }
  .meter-fill.is-done {
    background: var(--success);
  }
  .entity-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 9px;
  }
  .entity-item {
    padding: 9px 12px;
    border-radius: var(--radius-md);
    border: 1px solid var(--divider);
    background: var(--roso-well);
    break-inside: avoid;
  }
  .entity-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .entity-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
  }
  .entity-sub {
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted);
    line-height: 1.5;
  }
  .decision-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .decision-list li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    font-size: 13.5px;
    line-height: 1.6;
    break-inside: avoid;
  }
  .decision-num {
    flex: none;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--primary-ink);
    padding-top: 2px;
    font-variant-numeric: tabular-nums;
  }
  .decision-body { flex: 1; min-width: 0; }
  .action-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .action-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    font-size: 13.5px;
    line-height: 1.6;
    break-inside: avoid;
  }
  .action-row.is-done .action-text {
    color: var(--muted);
    text-decoration: line-through;
  }
  .action-box {
    flex: none;
    width: 16px;
    height: 16px;
    margin-top: 3px;
    border-radius: 4px;
    border: 1.5px solid var(--border);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10.5px;
    font-weight: 700;
    color: #ffffff;
    background: #ffffff;
  }
  .action-box.is-done {
    background: var(--success);
    border-color: var(--success);
  }
  .action-body { flex: 1; min-width: 0; }
  .action-owner {
    flex: none;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    color: var(--muted);
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--roso-well);
    white-space: nowrap;
  }
  .risk-list {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    font-size: 13.5px;
    line-height: 1.6;
  }
  .risk-list li::marker { color: var(--warning); }
  .timeline-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .timeline-node {
    position: relative;
    padding-left: 18px;
    break-inside: avoid;
  }
  .timeline-node::before {
    content: "";
    position: absolute;
    left: 2px;
    top: 7px;
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--primary);
    box-shadow: 0 0 0 3px var(--primary-tint);
  }
  .timeline-node:not(:last-child)::after {
    content: "";
    position: absolute;
    left: 5px;
    top: 17px;
    bottom: -12px;
    width: 1px;
    background: var(--border);
  }
  .timeline-head {
    display: flex;
    align-items: baseline;
    gap: 9px;
  }
  .timeline-time {
    flex: none;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    color: var(--subtle);
    font-variant-numeric: tabular-nums;
  }
  .timeline-label {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .timeline-summary {
    margin-top: 2px;
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.55;
  }
  .emotion-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .emotion-row {
    padding: 9px 12px;
    border-radius: var(--radius-md);
    background: var(--roso-well);
    border: 1px solid var(--divider);
    break-inside: avoid;
  }
  .emotion-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
  }
  .emotion-excerpt {
    margin: 5px 0 0;
    font-size: 13px;
    color: var(--muted);
    line-height: 1.55;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--divider);
  }
  .toolbar-end { justify-content: flex-end; }
  .filter-group {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .filter-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--roso-paper);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.14s ease;
  }
  .filter-pill:hover { border-color: var(--primary); color: var(--ink); }
  .filter-pill.is-active {
    background: var(--primary);
    color: #ffffff;
    border-color: var(--primary);
  }
  .dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .print-btn {
    padding: 4px 11px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    background: var(--roso-paper);
    color: var(--ink);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .print-btn:hover { background: var(--roso-well); }
  .section-heading {
    margin: 14px 0 4px;
    padding-left: 9px;
    border-left: 3px solid var(--primary);
    break-inside: avoid;
    break-after: avoid;
  }
  .section-heading h3 {
    margin: 0;
    font-size: 13.5px;
    font-weight: 700;
    color: var(--ink);
  }
  .section-heading-tr {
    margin-top: 1px;
    font-size: 11.5px;
    color: var(--muted);
  }
  .turn-row {
    display: block;
    padding: 8px 0;
    border-bottom: 1px solid var(--divider);
    break-inside: avoid;
  }
  .turn-row:last-child { border-bottom: none; padding-bottom: 0; }
  .turn-row.is-hidden { display: none; }
  .turn-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px;
    margin: 0 0 3px;
  }
  .turn-head .speaker-pill {
    padding: 1px 8px;
    font-size: 11.5px;
    line-height: 1.3;
  }
  .turn-time {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--subtle);
    line-height: 1.3;
  }
  .turn-text {
    margin: 0;
    width: 100%;
    font-size: 13.8px;
    line-height: 1.62;
    color: var(--ink);
    word-break: break-word;
  }
  .turn-translation {
    margin: 4px 0 0;
    padding: 4px 10px;
    border-left: 2px solid var(--primary-border);
    border-radius: 0 6px 6px 0;
    background: var(--roso-well);
    color: var(--muted);
    font-size: 12.5px;
    line-height: 1.54;
  }
  .empty-state {
    padding: 20px 0;
    color: var(--subtle);
    font-size: 13.5px;
  }
  .doc-footer {
    margin-top: 22px;
    padding-top: 12px;
    border-top: 1px solid var(--divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--subtle);
  }
  .footer-brand {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    opacity: 0.72;
  }
  .footer-logo {
    width: 13px;
    height: 13px;
    border-radius: 3px;
    display: block;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums;
  }
  .muted { color: var(--subtle); }
  @media (max-width: 640px) {
    .island { padding: 20px 16px 24px; }
    .meta-card, .entity-grid { grid-template-columns: 1fr; }
  }
  @page {
    size: A4;
    margin: 11mm 11mm 13mm 11mm;
    @bottom-left {
      content: "${escapeHtml(brandText)}";
      font-family: "Inter", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", -apple-system, sans-serif;
      font-size: 8pt;
      color: #737378;
    }
    @bottom-right {
      content: "第 " counter(page) " / " counter(pages) " 页";
      font-family: "Inter", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", -apple-system, sans-serif;
      font-size: 8pt;
      color: #737378;
    }
  }
  @page :first {
    margin-top: 9mm;
  }
  @media print {
    html, body { background: #ffffff; }
    body::before { display: none; }
    .page-wrap { padding: 0; }
    .island {
      border: none;
      border-radius: 0;
      box-shadow: none;
      background: #ffffff;
      max-width: none;
      padding: 2px 0 0;
    }
    .doc-brand-bar { margin-bottom: 8px; }
    .doc-title-row { margin-bottom: 12px; }
    h1.doc-title { font-size: 19px; }
    .doc-stack { gap: 8px; }
    .doc-card { padding: 10px 13px; border-radius: 9px; }
    .doc-card:not(.transcript-card), .meta-card { break-inside: avoid; }
    .meta-card { padding: 10px 13px; gap: 6px 16px; border-radius: 9px; }
    .section-head { margin-bottom: 7px; padding-bottom: 5px; }
    .prose-text { font-size: 12.2px; line-height: 1.56; }
    .highlight-list { margin-top: 6px; gap: 4px; font-size: 12px; line-height: 1.5; }
    .decision-list, .action-list, .risk-list, .timeline-list, .emotion-list { gap: 5px; font-size: 12px; line-height: 1.5; }
    .entity-grid { gap: 6px; }
    .entity-item { padding: 6px 9px; }
    .section-heading { margin: 9px 0 3px; }
    .section-heading h3 { font-size: 12.5px; }
    .turn-row { padding: 5.5px 0; break-inside: avoid; }
    .turn-head { gap: 6px; margin-bottom: 2px; }
    .turn-head .speaker-pill { padding: 0.5px 7px; font-size: 10.5px; }
    .turn-time { font-size: 10px; }
    .turn-text { font-size: 12px; line-height: 1.54; }
    .turn-translation { margin: 3px 0 0; padding: 3.5px 9px; font-size: 11px; line-height: 1.48; }
    .doc-footer { display: none; }
    .no-print { display: none !important; }
  }
</style>
</head>
<body>
<div class="page-wrap">
  <main class="island">
    <header class="doc-brand-bar">
      <div class="brand-mark">
        ${brandLogoHtml}
        <span class="brand-name">${escapeHtml(meta.brand.name)}</span>
        <span class="brand-version">v${escapeHtml(meta.brand.version)}</span>
      </div>
      <span class="doc-date">${escapeHtml(meta.dateTime.slice(0, 10))}</span>
    </header>

    <div class="doc-title-row">
      <h1 class="doc-title">${escapeHtml(meta.title)}</h1>
      ${meta.translationLabel ? `<span class="pill-badge pill-info">含 ${escapeHtml(meta.translationLabel)} 翻译</span>` : ''}
    </div>

    <div class="doc-stack">
      <section class="meta-card" aria-label="会议元数据">
        <div class="meta-item">
          <span class="meta-label">日期时间</span>
          <span class="meta-value">${escapeHtml(meta.dateTime)}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">会议时长</span>
          <span class="meta-value">${escapeHtml(meta.durationLabel)}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">会议场景</span>
          <span class="meta-value">${escapeHtml(meta.sceneLabel)}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">发言统计</span>
          <span class="meta-value">${meta.turnCount} 段 · ${meta.charCount} 字</span>
        </div>
        ${meta.seriesName ? `<div class="meta-item"><span class="meta-label">所属系列</span><span class="meta-value">${escapeHtml(meta.seriesName)}</span></div>` : ''}
        <div class="meta-item meta-full">
          <span class="meta-label">参会发言人</span>
          <div class="meta-chips">${speakerMetaChips}</div>
        </div>
        ${tagsRow}
      </section>

      ${showStandalonePrintBtn}
      ${bodyModules}
    </div>

    <footer class="doc-footer">
      <span class="footer-brand">${footerLogoHtml}<span>${escapeHtml(brandText)}</span></span>
      <span class="mono">${escapeHtml(meta.dateTime.slice(0, 10))}</span>
    </footer>
  </main>
</div>
<script>
  (() => {
    const printBtn = document.getElementById('roso-print-btn');
    if (printBtn) {
      printBtn.addEventListener('click', () => window.print());
    }
    const pills = Array.from(document.querySelectorAll('[data-filter-speaker]'));
    const rows = Array.from(document.querySelectorAll('.turn-row'));
    for (const pill of pills) {
      pill.addEventListener('click', () => {
        const target = pill.getAttribute('data-filter-speaker') || '__all__';
        for (const p of pills) p.classList.toggle('is-active', p === pill);
        for (const row of rows) {
          const sp = row.getAttribute('data-speaker') || '';
          row.classList.toggle('is-hidden', target !== '__all__' && sp !== target);
        }
      });
    }
  })();
</script>
</body>
</html>
`
}
