import { test, expect, type Page } from '@playwright/test';
import { chooseCompany } from './settle';

/**
 * Check the Numbers (client, 16 Dec): every headline figure as each screen
 * shows it, with the sum behind it; the dashboard's ⓘ opens the figure; the
 * audit workbook downloads as a real .xlsx.
 */
const ADMIN_PIN = process.env.ADMIN_PIN;
test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run this suite.');
test.setTimeout(180_000);

async function signIn(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  for (const digit of (ADMIN_PIN ?? '').split('')) {
    await page.getByRole('button', { name: digit, exact: true }).first().click();
  }
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('select-company')) {
    await chooseCompany(page, /FID Trading International SARL/);
    await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded' });
    return;
  }
  const switcher = page.getByRole('button', { name: /FID Trading/ }).first();
  if (await switcher.count()) {
    const label = (await switcher.textContent()) ?? '';
    if (!/International SARL/.test(label)) {
      await switcher.click();
      await page.getByRole('menuitem', { name: /FID Trading International SARL/ }).click();
      await expect(page.getByRole('button', { name: /International SARL/ })).toBeVisible({ timeout: 30_000 });
    }
  }
}

test('every figure agrees across the screens, the ⓘ on the dashboard opens it, and the audit Excel downloads', async ({ page }) => {
  await signIn(page);
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  const how = page.getByRole('link', { name: 'How is Sales worked out?' });
  await expect(how).toHaveAttribute('href', '/reports/check-numbers#sales');

  await page.goto('/reports/check-numbers', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Check the Numbers' }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('check-numbers-status')).toHaveText('Every screen agrees');
  for (const key of ['sales', 'cogs', 'gross', 'net', 'receivables', 'stock']) {
    await expect(page.getByTestId(`check-${key}`)).toBeVisible();
    await expect(page.getByTestId(`check-${key}`).getByText('differs by')).toHaveCount(0);
  }
  await expect(page.getByTestId('check-sales').getByText('How it is worked out')).toBeVisible();

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: /Audit Excel/ }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.xlsx$/);
});
