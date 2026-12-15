const SPEAKER_PALETTE = [
	{ hex: '#be123c', rgb: '0.75 0.07 0.24' },
	{ hex: '#4338ca', rgb: '0.26 0.22 0.79' },
	{ hex: '#047857', rgb: '0.02 0.47 0.34' },
	{ hex: '#b45309', rgb: '0.71 0.33 0.04' },
	{ hex: '#0369a1', rgb: '0.01 0.41 0.63' },
	{ hex: '#6d28d9', rgb: '0.43 0.16 0.85' },
	{ hex: '#0f766e', rgb: '0.06 0.46 0.43' },
	{ hex: '#475569', rgb: '0.28 0.33 0.41' },
]

const SCENE_LABELS = {
	general: '常规会议',
	standup: '站会同步',
	review: '方案评审',
	interview: '面试交流',
	lecture: '讲座 / 课程',
	brainstorm: '头脑风暴',
}

const POLISH_MODE_LABELS = {
	clean: '顺句去口癖',
	structured: '分节精编',
	verbatim: '原貌整理',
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

export function getSpeakerColor(speakerName, speakerIndexMap) {
	const key = String(speakerName ?? '').trim() || '未知发言人'
	if (!speakerIndexMap.has(key)) {
		speakerIndexMap.set(key, speakerIndexMap.size)
	}
	const idx = speakerIndexMap.get(key)
	return SPEAKER_PALETTE[idx % SPEAKER_PALETTE.length]
}

export function normalizeMeetingMeta(snapshot, entries, polishMode = 'clean') {
	const rawMeta = snapshot?.meta ?? {}
	const speakerCounts = new Map()
	const speakerColors = new Map()
	let charCount = 0

	for (const entry of entries) {
		const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
		getSpeakerColor(speaker, speakerColors)
		speakerCounts.set(speaker, (speakerCounts.get(speaker) ?? 0) + 1)
		charCount += String(entry.text ?? '').trim().length
	}

	const speakers = [...speakerCounts.entries()].map(([name, count]) => {
		const color = getSpeakerColor(name, speakerColors)
		return {
			name,
			count,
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
	const modeKey = polishMode in POLISH_MODE_LABELS ? polishMode : 'clean'

	return {
		title: String(rawMeta.title ?? '').trim() || '未命名会议',
		dateTime,
		durationLabel: formatDurationLabel(rawMeta.durationSec),
		sceneLabel,
		seriesName: String(rawMeta.seriesName ?? '').trim(),
		polishMode: modeKey,
		polishModeLabel: POLISH_MODE_LABELS[modeKey],
		speakers,
		tags,
		turnCount: entries.length,
		charCount,
		generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
	}
}

function escapeMdTableCell(value) {
	return String(value ?? '')
		.replace(/\|/g, '\\|')
		.replace(/\r?\n/g, ' ')
}

export function formatTranscriptMarkdown({ meta, entries, includeTimestamps = true }) {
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

	lines.push('', '---', '', '## 会议逐字稿', '')

	if (entries.length === 0) {
		lines.push('> 暂无可导出的已完成发言逐字稿。', '')
		return lines.join('\n')
	}

	let currentSection = ''
	for (const entry of entries) {
		const section = String(entry.section ?? '').trim()
		if (section && section !== currentSection) {
			currentSection = section
			lines.push(`### ${currentSection}`, '')
		}
		const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
		const at = String(entry.at ?? '').trim()
		const header = includeTimestamps && at ? `**${speaker}** · \`${at}\`` : `**${speaker}**`
		lines.push(header, '', String(entry.text ?? '').trim())
		if (entry.translation && String(entry.translation).trim()) {
			lines.push('', `> 译：${String(entry.translation).trim()}`)
		}
		lines.push('')
	}

	return lines.join('\n')
}

export function formatTranscriptHtml({ meta, entries, includeTimestamps = true }) {
	const speakerColorMap = new Map(meta.speakers.map((s) => [s.name, s.colorHex]))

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

	const speakerMetaChips =
		meta.speakers.length > 0
			? meta.speakers
					.map(
						(s) =>
							`<span class="speaker-chip"><span class="dot" style="background:${s.colorHex}"></span>${escapeHtml(s.name)}<span class="chip-count">${s.count}</span></span>`,
					)
					.join('')
			: '<span class="muted">—</span>'

	const tagsRow =
		meta.tags.length > 0
			? `<div class="meta-item meta-full"><span class="meta-label">标签</span><div class="meta-chips">${meta.tags
					.map((tag) => `<span class="tag-chip">${escapeHtml(tag)}</span>`)
					.join('')}</div></div>`
			: ''

	let currentSection = ''
	const rowsHtml =
		entries.length === 0
			? '<div class="empty-state">暂无可导出的已完成发言逐字稿。</div>'
			: entries
					.map((entry) => {
						const speaker = String(entry.speaker ?? '').trim() || '未知发言人'
						const colorHex = speakerColorMap.get(speaker) ?? '#475569'
						const at = String(entry.at ?? '').trim()
						const section = String(entry.section ?? '').trim()
						let sectionHtml = ''
						if (section && section !== currentSection) {
							currentSection = section
							sectionHtml = `<h3 class="section-heading">${escapeHtml(currentSection)}</h3>`
						}
						const translationHtml =
							entry.translation && String(entry.translation).trim()
								? `<blockquote class="turn-translation">${escapeHtml(String(entry.translation).trim())}</blockquote>`
								: ''
						const timeHtml =
							includeTimestamps && at ? `<time class="turn-time">${escapeHtml(at)}</time>` : ''

						return `${sectionHtml}<article class="turn-row" data-speaker="${escapeHtml(speaker)}">
  <div class="turn-speaker">
    <div class="speaker-name-line"><span class="dot" style="background:${colorHex}"></span><span class="speaker-name">${escapeHtml(speaker)}</span></div>
    ${timeHtml}
  </div>
  <div class="turn-content">
    <p class="turn-text">${escapeHtml(String(entry.text ?? '').trim())}</p>
    ${translationHtml}
  </div>
</article>`
					})
					.join('\n')

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(meta.title)} · 会议逐字稿</title>
<style>
  :root {
    --bg-outer: #f6f5f1;
    --bg-paper: #ffffff;
    --bg-meta: #faf9f6;
    --ink: #18181b;
    --muted: #52525b;
    --subtle: #71717a;
    --border: #e6e3dc;
    --divider: #efede8;
    --accent: #be123c;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg-outer);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", "Inter", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
    line-height: 1.65;
  }
  .page-wrap {
    padding: 32px 18px 56px;
  }
  .paper {
    max-width: 860px;
    margin: 0 auto;
    background: var(--bg-paper);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 10px 30px rgba(24, 24, 27, 0.05);
    overflow: hidden;
  }
  .brand-stripe {
    height: 4px;
    background: linear-gradient(90deg, #be123c 0%, #e11d48 55%, #f43f5e 100%);
  }
  .paper-inner {
    padding: 36px 46px 44px;
  }
  .masthead-kicker {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
  }
  .kicker-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent);
  }
  .doc-date {
    font-size: 11.5px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    color: var(--subtle);
  }
  h1.doc-title {
    margin: 0 0 22px;
    font-size: 26px;
    font-weight: 700;
    line-height: 1.3;
    letter-spacing: -0.015em;
    color: var(--ink);
  }
  .meta-card {
    background: var(--bg-meta);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px 20px;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px 24px;
  }
  .meta-item {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .meta-full {
    grid-column: 1 / -1;
    padding-top: 8px;
    border-top: 1px dashed var(--border);
  }
  .meta-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--subtle);
    letter-spacing: 0.04em;
  }
  .meta-value {
    font-size: 13.5px;
    font-weight: 500;
    color: var(--ink);
  }
  .meta-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 10px;
    margin-top: 2px;
  }
  .speaker-chip, .tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 500;
    padding: 2px 9px;
    border-radius: 999px;
    background: #ffffff;
    border: 1px solid var(--border);
    color: var(--ink);
  }
  .chip-count {
    font-size: 11px;
    color: var(--subtle);
    font-variant-numeric: tabular-nums;
  }
  .dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 18px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--border);
  }
  .filter-group {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .filter-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: #ffffff;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  .filter-pill:hover { border-color: #a1a1aa; color: var(--ink); }
  .filter-pill.is-active {
    background: var(--ink);
    color: #ffffff;
    border-color: var(--ink);
  }
  .print-btn {
    padding: 5px 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: #ffffff;
    color: var(--ink);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .print-btn:hover { background: #f4f4f5; }
  .transcript-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin: 26px 0 8px;
  }
  .transcript-header h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--muted);
  }
  .section-heading {
    margin: 26px 0 8px;
    padding-left: 10px;
    border-left: 3px solid var(--accent);
    font-size: 15px;
    font-weight: 700;
    color: var(--ink);
    break-after: avoid;
  }
  .turn-row {
    display: grid;
    grid-template-columns: 148px minmax(0, 1fr);
    gap: 10px 22px;
    padding: 15px 0;
    border-bottom: 1px solid var(--divider);
    break-inside: avoid;
  }
  .turn-row.is-hidden { display: none; }
  .turn-speaker {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 2px;
  }
  .speaker-name-line {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .speaker-name {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink);
    word-break: break-word;
  }
  .turn-time {
    padding-left: 14px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    color: var(--subtle);
  }
  .turn-text {
    margin: 0;
    font-size: 15px;
    line-height: 1.8;
    color: #27272a;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .turn-translation {
    margin: 8px 0 0;
    padding: 6px 12px;
    border-left: 2px solid #cbd5e1;
    background: #f8fafc;
    color: var(--muted);
    font-size: 13.5px;
    line-height: 1.65;
  }
  .empty-state {
    padding: 28px 0;
    color: var(--subtle);
    font-size: 14px;
  }
  .doc-footer {
    margin-top: 28px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    font-size: 11.5px;
    color: var(--subtle);
  }
  .muted { color: var(--subtle); }
  @media (max-width: 640px) {
    .paper-inner { padding: 24px 20px 32px; }
    .meta-card { grid-template-columns: 1fr; }
    .turn-row { grid-template-columns: 1fr; gap: 6px; }
    .turn-speaker { flex-direction: row; align-items: baseline; justify-content: space-between; }
    .turn-time { padding-left: 0; }
  }
  @page {
    size: A4;
    margin: 15mm 14mm 17mm 14mm;
    @bottom-left {
      content: "Rosō · 会议逐字稿";
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", sans-serif;
      font-size: 8.5pt;
      color: #71717a;
    }
    @bottom-right {
      content: "第 " counter(page) " / " counter(pages) " 页";
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", sans-serif;
      font-size: 8.5pt;
      color: #71717a;
    }
  }
  @page :first {
    margin-top: 11mm;
  }
  @media print {
    html, body { background: #ffffff; }
    .page-wrap { padding: 0; }
    .paper { border: none; border-radius: 0; box-shadow: none; max-width: none; }
    .paper-inner { padding: 14px 0 0; }
    h1.doc-title { font-size: 21px; margin-bottom: 16px; }
    .meta-card { padding: 12px 16px; gap: 10px 20px; }
    .turn-row { grid-template-columns: 128px minmax(0, 1fr); gap: 8px 16px; padding: 11px 0; break-inside: avoid; }
    .turn-text { font-size: 13px; line-height: 1.72; }
    .turn-translation { font-size: 12px; line-height: 1.6; }
    .doc-footer { display: none; }
    .no-print { display: none !important; }
  }
</style>
</head>
<body>
<div class="page-wrap">
  <main class="paper">
    <div class="brand-stripe"></div>
    <div class="paper-inner">
      <div class="masthead-kicker">
        <span class="kicker-label">ROSŌ · MEETING TRANSCRIPT</span>
        <span class="doc-date">${escapeHtml(meta.dateTime.slice(0, 10))}</span>
      </div>
      <h1 class="doc-title">${escapeHtml(meta.title)}</h1>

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

      <div class="toolbar no-print">
        <div class="filter-group">${speakerFilterPills}</div>
        <button type="button" class="print-btn" id="roso-print-btn">打印 / 另存 PDF</button>
      </div>

      <div class="transcript-header">
        <h2>会议逐字稿</h2>
      </div>
      <section aria-label="会议逐字稿正文">
        ${rowsHtml}
      </section>

      <footer class="doc-footer">
        <span>Rosō · 会议逐字稿</span>
        <span>${escapeHtml(meta.dateTime.slice(0, 10))}</span>
      </footer>
    </div>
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
