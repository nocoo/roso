import { expect, seedCompletedMeeting, test, waitForBoot } from './support.ts'

test.describe('Tags management and cross-view tag filtering', () => {
	test('creates, edits, reorders, persists, and deletes shared workspace tags', async ({
		page,
	}) => {
		await waitForBoot(page)
		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page.getByRole('heading', { name: '新建标签' })).toBeVisible()

		// Create first tag
		await page.getByLabel('新标签名称').fill('架构评审')
		await page
			.getByRole('radiogroup', { name: '选择标签颜色' })
			.getByRole('radio', { name: '晴空蓝' })
			.click()
		await page.getByRole('button', { name: '添加标签' }).click()
		await expect(page.getByText('已创建标签「架构评审」')).toBeVisible()

		// Create second tag
		await page.getByLabel('新标签名称').fill('客户访谈')
		await page
			.getByRole('radiogroup', { name: '选择标签颜色' })
			.getByRole('radio', { name: '柠檬黄' })
			.click()
		await page.getByRole('button', { name: '添加标签' }).click()
		await expect(page.getByText('已创建标签「客户访谈」')).toBeVisible()

		// Inline edit second tag name & color
		await page.getByRole('button', { name: '编辑标签 客户访谈' }).click()
		await page.getByLabel('编辑标签名称').fill('深度访谈')
		await page
			.getByRole('radiogroup', { name: '编辑标签颜色' })
			.getByRole('radio', { name: '青瓷绿' })
			.click()
		await page.getByRole('button', { name: '保存标签修改' }).click()
		await expect(page.getByText('已更新标签「深度访谈」')).toBeVisible()

		// Move second tag up to position 0
		await page.getByRole('button', { name: '上移 深度访谈' }).click()
		await expect(page.getByRole('button', { name: '上移 深度访谈' })).toBeDisabled()

		// Reload and confirm order + edited name persisted in roso.sqlite
		await page.reload()
		await expect(page.getByText('Daemon 运行中')).toBeVisible()
		await page.getByRole('button', { name: '标签与系列' }).click()
		const listItems = page.locator('ul.divide-y > li')
		await expect(listItems.nth(0)).toContainText('深度访谈')
		await expect(listItems.nth(1)).toContainText('架构评审')

		// Delete a tag
		await page.getByRole('button', { name: '删除标签 架构评审' }).click()
		await expect(page.getByText('已删除标签「架构评审」')).toBeVisible()
		await expect(page.locator('ul.divide-y > li')).toHaveCount(1)

		// Create, edit color/name, and delete a meeting series in the unified Tags & Series view
		await page.getByLabel('新会议系列名称').fill('双周技术评审')
		await page.getByLabel('新会议系列说明').fill('架构与关键决策双周会')
		await page
			.getByRole('radiogroup', { name: '新会议系列配色' })
			.getByRole('radio', { name: '青瓷绿' })
			.click()
		await page.getByRole('button', { name: '新建系列' }).click()
		await expect(page.getByText('已创建系列「双周技术评审」')).toBeVisible()
		await expect(page.getByTestId('series-list-item')).toHaveCount(1)

		await page.getByRole('button', { name: '编辑系列 双周技术评审' }).click()
		await page.getByLabel('编辑系列名称').fill('架构双周评审')
		await page
			.getByRole('radiogroup', { name: '编辑系列配色' })
			.getByRole('radio', { name: '草莓粉' })
			.click()
		await page.getByRole('button', { name: '保存' }).click()
		await expect(page.getByText('已更新系列「架构双周评审」')).toBeVisible()

		await page.getByRole('button', { name: '删除系列 架构双周评审' }).click()
		await expect(page.getByText('已删除系列「架构双周评审」')).toBeVisible()
		await expect(page.getByTestId('series-list-item')).toHaveCount(0)
	})

	test('filters Meetings library when clicking tag usage count in Tags view', async ({
		page,
		isolatedServer,
	}) => {
		const tagRes = await fetch(`${isolatedServer.origin}/api/tags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '研发周会', color: 'violet' }),
		})
		const { tag } = (await tagRes.json()) as { tag: { id: string } }

		await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '前端周会同步',
			tagIds: [tag.id],
		})
		const untagged = await seedCompletedMeeting(isolatedServer.origin, {
			finalTitle: '未打标讨论会',
		})
		// Explicitly clear any AI auto-applied tag on the second meeting so count is strictly 1
		await fetch(`${isolatedServer.origin}/api/meetings/${untagged.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ tagIds: [] }),
		})

		await waitForBoot(page)
		await page.getByRole('button', { name: '标签与系列' }).click()
		await expect(page.getByRole('button', { name: '1 场会议' })).toBeVisible()

		// Jump straight to Meetings library filtered by that tag
		await page.getByRole('button', { name: '1 场会议' }).click()
		await expect(page.getByText('前端周会同步').first()).toBeVisible()
		await expect(page.getByText('未打标讨论会')).toBeHidden()

		// Toggle back to All
		await page.locator('.tag-filter-bar').getByRole('button', { name: '全部' }).click()
		await expect(page.getByText('未打标讨论会').first()).toBeVisible()
	})
})
