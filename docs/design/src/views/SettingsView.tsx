import {
	Button,
	Input,
	RadioGroup,
	SegmentedControl,
	Select,
	Switch,
	Toolbar,
	ToolbarTitle,
} from 'glisse'
import { Check, FolderOpen, KeyRound, Plus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import type { Theme } from '../App.tsx'
import { glossary as seedGlossary, plugins as seedPlugins } from '../data.ts'
import { Chip, Panel } from '../ui.tsx'

const sections = [
	{ id: 'workspace', label: '工作区' },
	{ id: 'llm', label: '语言模型' },
	{ id: 'stt', label: '语音转录' },
	{ id: 'translation', label: '翻译' },
	{ id: 'glossary', label: '热词表' },
	{ id: 'plugins', label: '插件' },
	{ id: 'appearance', label: '外观' },
]

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
	return (
		<div className="set-row">
			<div className="set-label">
				<span>{label}</span>
				{hint ? <small>{hint}</small> : null}
			</div>
			<div className="set-control">{children}</div>
		</div>
	)
}

function TestButton({ notify, label }: { notify: (text: string) => void; label: string }) {
	const [state, setState] = useState<'idle' | 'testing' | 'ok'>('idle')
	return (
		<Button
			size="sm"
			loading={state === 'testing'}
			icon={state === 'ok' ? <Check /> : undefined}
			onClick={() => {
				setState('testing')
				window.setTimeout(() => {
					setState('ok')
					notify(`${label} 连接正常`)
				}, 1200)
			}}
		>
			{state === 'ok' ? '连接正常' : '测试连接'}
		</Button>
	)
}

export function SettingsView({
	theme,
	onTheme,
	notify,
}: {
	theme: Theme
	onTheme: (theme: Theme) => void
	notify: (text: string) => void
}) {
	const [active, setActive] = useState('workspace')
	const [translation, setTranslation] = useState(false)
	const [authMode, setAuthMode] = useState('api-key')
	const [pluginState, setPluginState] = useState(seedPlugins)
	const [terms, setTerms] = useState(seedGlossary)
	const [term, setTerm] = useState('')

	const jump = (id: string) => {
		setActive(id)
		document.getElementById(`set-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
	}

	return (
		<div className="settings">
			<Toolbar
				aria-label="设置"
				className="page-bar"
				items={[
					<ToolbarTitle
						key="t"
						title="设置"
						subtitle="保存到 ~/.roso/app.sqlite · .env 仅作首次默认值"
					/>,
					'spacer',
					<Button key="s" variant="filled" onClick={() => notify('设置已保存 · PUT /api/settings')}>
						保存
					</Button>,
				]}
			/>
			<Panel className="settings-panel">
				<div className="settings-body">
					<nav className="settings-nav" aria-label="设置分区">
						{sections.map((section) => (
							<button
								key={section.id}
								type="button"
								className={active === section.id ? 'active' : ''}
								onClick={() => jump(section.id)}
							>
								{section.label}
							</button>
						))}
					</nav>
					<div
						className="scroll settings-scroll"
						onScroll={(event) => {
							const top = event.currentTarget.getBoundingClientRect().top
							const current = sections.findLast((section) => {
								const element = document.getElementById(`set-${section.id}`)
								return element ? element.getBoundingClientRect().top - top < 80 : false
							})
							if (current) setActive(current.id)
						}}
					>
						<section id="set-workspace" className="set-group">
							<h3>工作区</h3>
							<Row label="工作区目录" hint="会议音频、Markdown 与插件产物落盘位置">
								<Input
									aria-label="工作区目录"
									defaultValue="~/Documents/Roso"
									className="mono-input"
									trailing={<FolderOpen strokeWidth={1.75} />}
								/>
							</Row>
							<Row label="索引" hint="roso.sqlite · FTS5">
								<span className="dim">7 场会议 · 1,284 条转录 · 12.4 MB</span>
								<Button size="sm" onClick={() => notify('索引已从 Markdown 重建')}>
									从文件重建
								</Button>
							</Row>
						</section>

						<section id="set-llm" className="set-group">
							<h3>语言模型</h3>
							<Row label="Base URL" hint="OpenAI 兼容网关">
								<Input
									aria-label="Base URL"
									defaultValue="http://127.0.0.1:3425/v1"
									className="mono-input"
								/>
							</Row>
							<Row label="模型" hint="周期整理、批注修订、Copilot 共享前缀">
								<Input aria-label="模型" defaultValue="group/workflow" className="mono-input" />
							</Row>
							<Row label="推理强度">
								<SegmentedControl
									aria-label="推理强度"
									size="sm"
									defaultValue="medium"
									items={[
										{ value: 'low', label: '低' },
										{ value: 'medium', label: '中' },
										{ value: 'high', label: '高' },
									]}
								/>
							</Row>
							<Row label="API Key" hint="仅返回 hasApiKey，不回传明文">
								<span className="secret">
									<KeyRound strokeWidth={1.75} />
									已保存 · ••••••••
								</span>
								<Button size="sm">替换</Button>
								<TestButton notify={notify} label="Magpie" />
							</Row>
						</section>

						<section id="set-stt" className="set-group">
							<h3>语音转录</h3>
							<Row label="Provider">
								<Select
									aria-label="STT Provider"
									size="sm"
									items={[
										{ value: 'mai', label: 'Azure AI Foundry · MAI-Transcribe-2.5' },
										{ value: 'local', label: '本地离线模型（规划中）', disabled: true },
									]}
								/>
							</Row>
							<Row label="Resource Host" hint="仅允许 *.services.ai.azure.com 等域名">
								<Input
									aria-label="Resource Host"
									defaultValue="roso-ai.services.ai.azure.com"
									className="mono-input"
								/>
							</Row>
							<Row label="Deployment">
								<Input
									aria-label="Deployment"
									defaultValue="mai-transcribe-2.5"
									className="mono-input"
								/>
							</Row>
							<Row label="认证方式">
								<SegmentedControl
									aria-label="认证方式"
									size="sm"
									value={authMode}
									onValueChange={setAuthMode}
									items={[
										{ value: 'api-key', label: 'API Key' },
										{ value: 'managed-identity', label: '托管身份' },
									]}
								/>
								<TestButton notify={notify} label="MAI" />
							</Row>
						</section>

						<section id="set-translation" className="set-group">
							<h3>翻译</h3>
							<Row label="新会议默认开启" hint="默认关闭，会中可在顶部栏随时切换">
								<Switch
									aria-label="默认开启翻译"
									checked={translation}
									onCheckedChange={setTranslation}
								/>
							</Row>
							<Row label="目标语言">
								<Select
									aria-label="目标语言"
									size="sm"
									items={[
										{ value: 'zh', label: '简体中文' },
										{ value: 'en', label: 'English' },
										{ value: 'ja', label: '日本語' },
									]}
								/>
							</Row>
							<Row label="翻译范围">
								<RadioGroup
									aria-label="翻译范围"
									orientation="horizontal"
									defaultValue="auto"
									items={[
										{ value: 'remote', label: '仅远端' },
										{ value: 'all', label: '全部' },
										{ value: 'auto', label: '跳过同语种' },
									]}
								/>
							</Row>
						</section>

						<section id="set-glossary" className="set-group">
							<h3>热词表</h3>
							<Row label="glossary.md" hint="转录热词与翻译术语共用">
								<div className="terms">
									{terms.map((item) => (
										<button
											key={item}
											type="button"
											className="term-chip"
											title="移除"
											onClick={() => setTerms(terms.filter((entry) => entry !== item))}
										>
											{item}
										</button>
									))}
								</div>
							</Row>
							<Row label="添加">
								<form
									className="inline"
									onSubmit={(event) => {
										event.preventDefault()
										if (term.trim() && !terms.includes(term.trim()))
											setTerms([...terms, term.trim()])
										setTerm('')
									}}
								>
									<Input
										aria-label="新热词"
										size="sm"
										placeholder="人名或专有名词"
										value={term}
										onValueChange={setTerm}
									/>
									<Button size="sm" type="submit" icon={<Plus />} aria-label="添加热词" />
								</form>
							</Row>
						</section>

						<section id="set-plugins" className="set-group">
							<h3>插件</h3>
							{pluginState.map((plugin) => (
								<div key={plugin.id} className="plugin-row">
									<div className="plugin-info">
										<div className="plugin-name">
											<b>{plugin.name}</b>
											<Chip tone="mute">
												{plugin.runtime === 'stdio' ? `stdio · ${plugin.command}` : 'node · ESM'}
											</Chip>
											{plugin.scopes.map((scope) => (
												<Chip key={scope}>{scope === 'meeting' ? '单场' : '跨会议'}</Chip>
											))}
										</div>
										<p>{plugin.description}</p>
										<div className="perms">
											{plugin.permissions.map((permission) => (
												<code
													key={permission}
													className={
														permission === 'network:external' || permission === 'audio:read'
															? 'risky'
															: ''
													}
												>
													{permission}
												</code>
											))}
										</div>
									</div>
									<Switch
										aria-label={`启用 ${plugin.name}`}
										checked={plugin.enabled}
										onCheckedChange={(enabled) =>
											setPluginState((list) =>
												list.map((item) => (item.id === plugin.id ? { ...item, enabled } : item)),
											)
										}
									/>
								</div>
							))}
						</section>

						<section id="set-appearance" className="set-group">
							<h3>外观</h3>
							<Row label="主题">
								<SegmentedControl
									aria-label="主题"
									size="sm"
									value={theme}
									onValueChange={(value) => onTheme(value as Theme)}
									items={[
										{ value: 'light', label: '浅色' },
										{ value: 'dark', label: '深色' },
									]}
								/>
							</Row>
						</section>
					</div>
				</div>
			</Panel>
		</div>
	)
}
