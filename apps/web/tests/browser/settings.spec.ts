import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Settings persistence, dedicated translation LLM, connection tests, glossary, and plugins', () => {
	test('verifies defaults, persists main & translation LLM settings, probes all connections, and handles API key masking', async ({
		page,
	}) => {
		await waitForBoot(page)
		await page.getByRole('button', { name: '设置' }).click()

		// Verify TOC renders all sections and bottom-left monitor dock displays Kiwy status
		await expect(page.getByRole('link', { name: '云端同步' })).toBeVisible()
		await expect(page.getByRole('link', { name: '语言模型' })).toBeVisible()
		await expect(page.getByRole('link', { name: '本地音频智能' })).toBeVisible()
		await expect(page.getByRole('link', { name: '翻译' })).toBeVisible()
		await expect(page.getByRole('link', { name: '语音同传' })).toBeVisible()
		await expect(page.getByRole('link', { name: '开放平台 · MCP' })).toBeVisible()
		await expect(page.locator('#set-open-platform')).toContainText('10 个工具')
		await expect(page.getByLabel('Daemon 本地端点')).toHaveValue('http://127.0.0.1:37068')
		await expect(page.getByLabel('CLI 启动命令')).toHaveValue('pnpm run roso -- mcp serve')
		await expect(page.getByTestId('cloud-sync-login-btn')).toBeVisible()
		await expect(page.getByLabel('同步服务端点')).toHaveValue('https://roso-sync.worker.hexly.ai')
		await expect(
			page.getByRole('button', { name: '系统与 AI 监控面板' }).getByText('Kiwy'),
		).toBeVisible()

		// ContentIsland must NOT develop a phantom outer scrollbar from escaped sr-only/absolute elements
		const islandOverflow = await page.locator('[data-basalt-island]').evaluate((el) => ({
			clientH: el.clientHeight,
			scrollH: el.scrollHeight,
			scrollTop: el.scrollTop,
		}))
		expect(islandOverflow.scrollH - islandOverflow.clientH).toBeLessThanOrEqual(1)

		// Clicking TOC anchor scrolls only the inner settings body while keeping PageHeader & Save pinned
		await page.getByRole('link', { name: '外观与语言' }).click()
		await expect(page.locator('#set-appearance')).toBeInViewport()
		await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeInViewport()
		await expect(page.getByRole('button', { name: '保存' })).toBeInViewport()
		const islandScrollTopAfterToc = await page
			.locator('[data-basalt-island]')
			.evaluate((el) => el.scrollTop)
		expect(islandScrollTopAfterToc).toBe(0)
		await page.locator('#set-workspace').scrollIntoViewIfNeeded()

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

		// Probe connections for Main LLM, STT, and dedicated Translation LLM
		await page.locator('#set-llm').getByRole('button', { name: '测试连接' }).click()
		await expect(page.locator('#set-llm').getByRole('button', { name: '连接正常' })).toBeVisible()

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

		await transSection.getByRole('button', { name: '测试连接' }).click()
		await expect(transSection.getByRole('button', { name: '连接正常' })).toBeVisible()

		const ltSection = page.locator('#set-live-translate')
		await ltSection.getByRole('button', { name: '测试连接' }).click()
		await expect(ltSection.getByRole('button', { name: '连接正常' })).toBeVisible()
		await ltSection.getByRole('radio', { name: 'Live Translate · 标准音' }).click()
		await expect(ltSection.getByRole('combobox', { name: '预置播报音色' })).toBeVisible()

		// Modify translation model, reasoning effort, default translation switch, audio-intel toggle, and save
		await page.getByLabel('翻译模型', { exact: true }).fill('group/coding-fast')
		await page
			.getByRole('radiogroup', { name: '翻译推理强度' })
			.getByRole('radio', { name: '中' })
			.click()
		await page.getByRole('switch', { name: '默认开启翻译' }).click()
		await expect(page.getByRole('switch', { name: '启用本地音频智能' })).not.toBeChecked()
		await page.getByRole('switch', { name: '启用本地音频智能' }).click()

		await page.getByRole('button', { name: '保存' }).click()
		await expect(page.getByText('设置已写入 app.sqlite')).toBeVisible()

		// Reload page and confirm persistence
		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await page.getByRole('button', { name: '设置' }).click()
		await expect(page.getByLabel('翻译模型', { exact: true })).toHaveValue('group/coding-fast')
		await expect(
			page.getByRole('radiogroup', { name: '翻译推理强度' }).getByRole('radio', { name: '中' }),
		).toBeChecked()
		await expect(page.getByRole('switch', { name: '默认开启翻译' })).toBeChecked()
		await expect(page.getByRole('switch', { name: '启用本地音频智能' })).toBeChecked()
		await expect(
			page.locator('#set-live-translate').getByRole('radio', { name: 'Live Translate · 标准音' }),
		).toBeChecked()
	})

	test('manages glossary hotwords, toggles plugins, rebuilds FTS5 index, and persists appearance theme', async ({
		page,
		isolatedServer,
	}) => {
		await seedCompletedMeeting(isolatedServer.origin, { finalTitle: '索引重建验证会议' })

		await waitForBoot(page)
		await page.getByRole('button', { name: '设置' }).click()

		// Rebuild FTS5 index from Markdown
		await page.getByRole('button', { name: '从文件重建' }).click()
		await expect(page.getByText('已从 Markdown 重建 1 场会议索引')).toBeVisible()

		// Add & dismiss glossary term
		await page.getByLabel('新热词').fill('ScreenCaptureKit2')
		await page.getByRole('button', { name: '添加热词' }).click()
		await expect(page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' })).toBeVisible()

		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await page.getByRole('button', { name: '设置' }).click()
		await page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' }).click()
		await expect(page.getByText('已移除热词「ScreenCaptureKit2」')).toBeVisible()
		await expect(page.getByRole('button', { name: '移除热词 ScreenCaptureKit2' })).toBeHidden()

		// Toggle plugin switch off and back on
		const pluginSwitch = page.locator('#set-plugins [role="switch"]').first()
		await expect(pluginSwitch).toBeChecked()
		await pluginSwitch.click()
		await expect(pluginSwitch).not.toBeChecked()
		await pluginSwitch.click()
		await expect(pluginSwitch).toBeChecked()

		// Toggle Appearance theme in Settings and verify lifted dark-mode accent contrast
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
	})
})
