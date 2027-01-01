import { expect, test } from '@playwright/test';

test('the page loads and shows the server status through the /api proxy', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'StansWorld' })).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/^Server online · protocol v\d+$/);
});
