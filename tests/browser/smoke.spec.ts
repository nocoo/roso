import { expect, test } from '@playwright/test'

test('boots workspace shell, creates a meeting, and toggles translation', async ({ page }) => {
	await page.goto('/')
	await expect(page.getByRole('heading', { name: 'Rosō Personal Meeting Workspace' })).toBeVisible()

	await page.getByLabel('Meeting title').fill('E2E Architecture Sync')
	await page.getByRole('button', { name: 'Start Meeting' }).click()

	await expect(page.getByRole('heading', { name: 'E2E Architecture Sync' })).toBeVisible()
	await expect(page.getByRole('heading', { name: 'Live Timeline Workspace' })).toBeVisible()

	const translationBtn = page.getByRole('button', { name: /Translation:/ })
	await expect(translationBtn).toHaveText('Translation: Off')
	await translationBtn.click()
	await expect(translationBtn).toHaveText('Translation: On')
})
