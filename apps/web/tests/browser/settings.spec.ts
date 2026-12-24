import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Split Settings pages: General, Models & Translation, Speech & Audio, and AI Integrations', () => {
	test('persists LLM, translation, STT, Kiwy, and Live Translate across split settings pages with zero phantom scroll', async ({
		page,
	}) => {
		await waitForBoot(page)

		// 1. Models & Translation (/settings/models)
		await page.getByRole('button', { name: '模型与翻译' }).click()
		await expect(page).toHaveURL(/\/settings\/models$/)
		await expect(page.getByTestId('settings-page-models')).toBeVisible()
		await expect(
			page.getByRole('button', { name: '系统与 AI 监控面板' }).getByText('Kiwy'),
		).toBeVisible()

		// Verify ContentIsland has zero phantom outer scrollbar and LayerCard left shadow is never clipped
		const modelsLayout = await page.evaluate(() => {
			const island = document.querySelector('[data-basalt-island]')
			const root = document.querySelector('[data-testid="settings-page-models"]')
			const scroller = document.querySelector('[data-testid="settings-scroll-body"]')
			const card = scroller?.querySelector('[data-basalt-surface]')
			if (!island || !root || !scroller || !card) return null
			const scrollerRect = scroller.getBoundingClientRect()
			const cardRect = card.getBoundingClientRect()
			return {
				islandOverflowY: island.scrollHeight - island.clientHeight,
				islandOverflowX: island.scrollWidth - island.clientWidth,
				rootOverflowX: getComputedStyle(root).overflowX,
				leftShadowGutter: cardRect.left - scrollerRect.left,
			}
		})
		expect(modelsLayout).not.toBeNull()
		expect(modelsLayout?.islandOverflowY).toBeLessThanOrEqual(1)
		expect(modelsLayout?.islandOverflowX).toBeLessThanOrEqual(1)
		expect(modelsLayout?.rootOverflowX).toBe('visible')
		expect(modelsLayout?.leftShadowGutter).toBeGreaterThanOrEqual(10)

		// Verify main LLM defaults & dedicated translation LLM defaults (Magpie group/coding low)
		await expect(page.getByLabel('Base URL', { exact: true })).toHaveValue(
			'http://127.0.0.1:3425/v1',
		)
		await expect(page.getByLabel('模型', { exact: true })).toHaveValue('group/workflow')
		await expect(page.getByLabel('翻译模型 Base URL', { exact: true })).toHaveValue(
			'http://127.0.0.1:3425/v1',
		)
		await expect(page.getByLabel('翻译模型', { exact: true })).toHaveValue('group/coding')
		await expect(
			page.getByRole('radiogroup', { name: '翻译推理强度' }).getByRole('radio', { name: '低' }),
		).toBeChecked()

		// Test API key replace & cancel toggle on translation LLM without exposing plaintext
		const transSection = page.locator('#set-translation')
		await transSection.getByRole('button', { name: '替换' }).click()
		await expect(transSection.getByLabel('翻译网关凭证')).toBeVisible()
		await transSection.getByRole('button', { name: '取消' }).click()
		await expect(transSection.getByText('已保存 · ••••••••')).toBeVisible()

		// Probe connections for Main LLM and dedicated Translation LLM
		await page.locator('#set-llm').getByRole('button', { name: '测试连接' }).click()
		await expect(page.locator('#set-llm').getByRole('button', { name: '连接正常' })).toBeVisible()

		await transSection.getByRole('button', { name: '测试连接' }).click()
		await expect(transSection.getByRole('button', { name: '连接正常' })).toBeVisible()

		// Modify translation model, reasoning effort, and default translation switch
		await page.getByLabel('翻译模型', { exact: true }).fill('group/coding-fast')
		await page
			.getByRole('radiogroup', { name: '翻译推理强度' })
			.getByRole('radio', { name: '中' })
			.click()
		await page.getByRole('switch', { name: '默认开启翻译' }).click()

		// 2. Switch to Speech & Audio (/settings/audio) — unsaved changes carry over cleanly
		await page.getByRole('button', { name: '语音与音频' }).click()
		await expect(page).toHaveURL(/\/settings\/audio$/)
		await expect(page.getByTestId('settings-page-audio')).toBeVisible()
		await expect(page.getByText('未保存')).toBeVisible()

		const audioLayout = await page.evaluate(() => {
			const island = document.querySelector('[data-basalt-island]')
			const root = document.querySelector('[data-testid="settings-page-audio"]')
			const scroller = document.querySelector('[data-testid="settings-scroll-body"]')
			const card = scroller?.querySelector('[data-basalt-surface]')
			if (!island || !root || !scroller || !card) return null
			return {
				islandOverflowY: island.scrollHeight - island.clientHeight,
				islandOverflowX: island.scrollWidth - island.clientWidth,
				rootOverflowX: getComputedStyle(root).overflowX,
				leftShadowGutter: card.getBoundingClientRect().left - scroller.getBoundingClientRect().left,
			}
		})
		expect(audioLayout).not.toBeNull()
		expect(audioLayout?.islandOverflowY).toBeLessThanOrEqual(1)
		expect(audioLayout?.islandOverflowX).toBeLessThanOrEqual(1)
		expect(audioLayout?.rootOverflowX).toBe('visible')
		expect(audioLayout?.leftShadowGutter).toBeGreaterThanOrEqual(10)

		await page.locator('#set-stt').getByRole('button', { name: '测试连接' }).click()
		await expect(page.locator('#set-stt').getByRole('button', { name: '连接正常' })).toBeVisible()

		// Switching STT provider to Larky MAI exposes Gateway Base URL + SensitiveInput API Key + MAI-2 / 2.5 controls
		await page.getByRole('combobox', { name: 'STT Provider' }).click()
		await page
			.getByRole('option', {
				name: 'Larky Gateway · MAI-Transcribe-2-Streaming + MAI-Transcribe-2.5',
			})
			.click()
		const sttSection = page.locator('#set-stt')
		await expect(sttSection.getByLabel('Larky Gateway Base URL')).toBeVisible()
		await expect(sttSection.getByText('未配置')).toBeVisible()
		await sttSection.getByRole('button', { name: '替换' }).click()
		await expect(sttSection.getByLabel('Larky API Key')).toBeVisible()
		await sttSection.getByRole('button', { name: '取消' }).click()
		await expect(sttSection.getByLabel('MAI Streaming Deployment')).toHaveValue('')
		await expect(sttSection.getByLabel('MAI Fast Model')).toHaveValue('')
		// Switch back to Mock for E2E isolation before saving
		await page.getByRole('combobox', { name: 'STT Provider' }).click()
		await page.getByRole('option', { name: '本地模拟引擎 (Mock / 离线自测)' }).click()

		const ltSection = page.locator('#set-live-translate')
		await ltSection.getByRole('button', { name: '测试连接' }).click()
		await expect(ltSection.getByRole('button', { name: '连接正常' })).toBeVisible()
		await ltSection.getByRole('radio', { name: 'Live Translate · 标准音' }).click()
		await expect(ltSection.getByRole('combobox', { name: '预置播报音色' })).toBeVisible()

		await expect(page.getByRole('switch', { name: '启用 Decision 2 语调分析' })).toBeChecked()
		await expect(page.getByRole('switch', { name: '启用本地音频智能' })).not.toBeChecked()
		await page.getByRole('switch', { name: '启用本地音频智能' }).click()

		await page.getByRole('button', { name: '保存' }).click()
		await expect(page.getByText('设置已写入 app.sqlite')).toBeVisible()

		// Reload page on /settings/audio and confirm persistence across both pages
		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await expect(page).toHaveURL(/\/settings\/audio$/)
		await expect(page.getByRole('switch', { name: '启用本地音频智能' })).toBeChecked()
		await expect(
			page.locator('#set-live-translate').getByRole('radio', { name: 'Live Translate · 标准音' }),
		).toBeChecked()

		await page.getByRole('button', { name: '模型与翻译' }).click()
		await expect(page.getByLabel('翻译模型', { exact: true })).toHaveValue('group/coding-fast')
		await expect(
			page.getByRole('radiogroup', { name: '翻译推理强度' }).getByRole('radio', { name: '中' }),
		).toBeChecked()
		await expect(page.getByRole('switch', { name: '默认开启翻译' })).toBeChecked()
	})

	test('manages workspace rebuild, glossary, appearance, cloud sync shortcut, MCP config, and plugins', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '索引重建验证会议' })

		await waitForBoot(page)

		// 1. General Settings (/settings/general)
		await page.getByRole('button', { name: '通用设置' }).click()
		await expect(page).toHaveURL(/\/settings\/general$/)
		await expect(page.getByTestId('settings-page-general')).toBeVisible()

		// Rebuild FTS5 index from Markdown
		await page.getByRole('button', { name: '从文件重建' }).click()
		await expect(page.getByText('已从 Markdown 重建 1 场会议索引')).toBeVisible()

		// Add & dismiss glossary term
		await page.getByLabel('新热词').fill('ScreenCaptureKit2')
		await page.getByRole('button', { name: '添加热词' }).click()
		await expect(page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' })).toBeVisible()

		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await expect(page).toHaveURL(/\/settings\/general$/)
		await page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' }).click()
		await expect(page.getByText('已移除热词「ScreenCaptureKit2」')).toBeVisible()
		await expect(page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' })).toBeHidden()

		// Toggle Appearance theme in General Settings and verify lifted dark-mode accent contrast
		const appearance = page.locator('#set-appearance')
		await appearance.getByRole('radio', { name: '深色' }).click()
		await expect(page.locator('html')).toHaveClass(/dark/)
		const darkLinkLightness = await page.evaluate(() => {
			const raw = getComputedStyle(document.documentElement)
				.getPropertyValue('--basalt-link')
				.trim()
			const parts = raw.split(/\s+/)
			return Number.parseFloat((parts[2] ?? '0').replace('%', ''))
		})
		expect(darkLinkLightness).toBeGreaterThanOrEqual(75)
		await appearance.getByRole('radio', { name: '浅色' }).click()
		await expect(page.locator('html')).not.toHaveClass(/dark/)

		// Cloud Sync shortcut card navigates cleanly to dedicated /sync page
		await page.getByRole('button', { name: '管理云端同步' }).click()
		await expect(page).toHaveURL(/\/sync$/)
		await expect(page.getByTestId('cloud-sync-view')).toBeVisible()

		// 2. AI Integrations (/settings/integrations): MCP config + sandboxed plugins + zero phantom scroll
		await page.getByRole('button', { name: 'AI 接入' }).click()
		await expect(page).toHaveURL(/\/settings\/integrations$/)
		await expect(page.getByTestId('settings-page-integrations')).toBeVisible()

		const integrationsLayout = await page.evaluate(() => {
			const island = document.querySelector('[data-basalt-island]')
			const root = document.querySelector('[data-testid="settings-page-integrations"]')
			const scroller = document.querySelector('[data-testid="settings-scroll-body"]')
			const card = scroller?.querySelector('[data-basalt-surface]')
			if (!island || !root || !scroller || !card) return null
			return {
				islandOverflowY: island.scrollHeight - island.clientHeight,
				islandOverflowX: island.scrollWidth - island.clientWidth,
				rootOverflowX: getComputedStyle(root).overflowX,
				leftShadowGutter: card.getBoundingClientRect().left - scroller.getBoundingClientRect().left,
			}
		})
		expect(integrationsLayout).not.toBeNull()
		expect(integrationsLayout?.islandOverflowY).toBeLessThanOrEqual(1)
		expect(integrationsLayout?.islandOverflowX).toBeLessThanOrEqual(1)
		expect(integrationsLayout?.rootOverflowX).toBe('visible')
		expect(integrationsLayout?.leftShadowGutter).toBeGreaterThanOrEqual(10)

		await expect(page.locator('#set-open-platform')).toContainText('随 Daemon 自动启停')
		await expect(page.locator('#set-open-platform')).toContainText('19 个工具')
		await expect(page.locator('#set-open-platform')).toContainText('6 个只读资源')
		await expect(page.getByLabel('MCP 端点 (Streamable HTTP)')).toHaveValue(
			'http://127.0.0.1:37068/mcp',
		)
		await expect(page.locator('#set-open-platform')).toContainText('"type": "http"')

		// Verify meeting-whiteboard is disabled by default, then toggle a default-enabled built-in switch
		const whiteboardSwitch = page
			.locator('#set-plugins')
			.getByRole('switch', { name: /AI 逻辑白板|Meeting Logic Whiteboard/ })
		await expect(whiteboardSwitch).toBeVisible()
		await expect(whiteboardSwitch).not.toBeChecked()

		const pluginSwitch = page
			.locator('#set-plugins')
			.getByRole('switch', { name: /演示文稿|PPTX|Slide Deck/ })
		await expect(pluginSwitch).toBeChecked()
		await pluginSwitch.click()
		await expect(pluginSwitch).not.toBeChecked()
		await pluginSwitch.click()
		await expect(pluginSwitch).toBeChecked()
	})
})
