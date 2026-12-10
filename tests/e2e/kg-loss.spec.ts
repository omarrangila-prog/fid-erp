import { test, expect, type Page } from '@playwright/test';

/**
 * KG loss on a shipment, in the browser (client, 10 Dec): record it from the
 * shipment page, see it in KG Loss Records and on the Profit and Loss as
 * "Total KG Loss Expense" with its breakdown, correct it, delete it.
 */
const ADMIN_PIN = process.env.ADMIN_PIN;
const MOROCCO = /FID Trading International SARL/i;
test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run these tests.');

async function signIn(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  for (const digit of ADMIN_PIN!.split('')) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('select-company')) {
    await page.getByRole('button', { name: MOROCCO }).or(page.getByRole('link', { name: MOROCCO })).first().click();
    await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded' });
  }
  const switcher = page.getByRole('button', { name: /FID / }).first();
  if ((await switcher.count()) && !MOROCCO.test((await switcher.textContent()) ?? '')) {
    await switcher.click();
    await page.getByRole('menuitem', { name: MOROCCO }).click();
    await page.waitForLoadState('domcontentloaded');
  }
}

test('record, see, correct and delete a KG loss', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto('/purchases', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /E2E-PO-MA-1/ }).first().click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/[^/]+$/, { timeout: 60_000 });
  await page.locator('a[href^="/shipments/"]').first().click({ timeout: 60_000 });
  await page.waitForURL(/\/shipments\/[^/]+/, { timeout: 60_000 });
  const shipmentUrl = page.url().split('#')[0];

  await expect(page.getByTestId('overview-lost-kg')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-records')).toContainText(/No KG loss recorded/);

  await page.getByTestId('record-kg-loss').click();
  const lines = page.getByTestId('kg-loss-lines');
  await expect(lines).toBeVisible({ timeout: 30_000 });
  const qty = lines.locator('input[data-testid^="kg-loss-qty-"]').first();
  await qty.fill('1.5');
  await expect(page.getByTestId('kg-loss-total-kg')).toContainText('1.50 KG');
  await expect(page.getByTestId('kg-loss-total-amount')).toContainText(/MAD [\d,]+\.\d\d/);
  // More than is there is refused before it is sent.
  await qty.fill('99999999');
  await expect(page.getByTestId('kg-loss-save')).toBeDisabled();
  await qty.fill('1.5');
  await page.getByTestId('kg-loss-reason').selectOption('DRYING');
  await page.getByTestId('kg-loss-save').click();
  await expect(page.getByText(/KG loss recorded: 1\.50 KG/)).toBeVisible({ timeout: 60_000 });

  const records = page.getByTestId('kg-loss-records');
  await expect(records).toContainText('Drying', { timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-records-total-kg')).toContainText(/1\.50? KG/);
  await expect(page.getByTestId('overview-lost-kg')).toContainText(/1\.50? KG/);
  await expect(page.getByTestId('overview-kg-loss-expense')).toContainText(/MAD/);
  await page.screenshot({ path: 'test-results/evidence/kg-loss-shipment.png', fullPage: true });

  await page.goto('/reports/kg-loss?from=2000-01-01', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('kg-loss-report-total-kg')).toContainText(/1\.50? KG/, { timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-report-check')).toContainText(/The same as the Profit and Loss/);

  await page.goto('/reports/profit-loss?from=2000-01-01', { waitUntil: 'domcontentloaded' });
  const row = page.getByRole('link', { name: 'Total KG Loss Expense' }).first();
  await expect(row).toBeAttached({ timeout: 60_000 });
  await expect(row).toHaveAttribute('href', /\/reports\/kg-loss\?from=/);

  await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid^="kg-loss-edit-"]').first().click({ timeout: 60_000 });
  await page.getByTestId('kg-loss-edit-qty').fill('0.75');
  await page.getByTestId('kg-loss-edit-save').click();
  await expect(page.getByText(/corrected to 0\.75 KG/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-records-total-kg')).toContainText(/0\.75 KG/, { timeout: 60_000 });

  await page.locator('[data-testid^="kg-loss-delete-"]').first().click();
  await page.getByTestId('kg-loss-delete-reason').fill('Browser test');
  await page.getByTestId('kg-loss-delete-confirm').click();
  await expect(page.getByText(/back in stock and the entry reversed/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('overview-lost-kg')).toContainText(/Lost\s*0(\.0+)? KG/, { timeout: 60_000 });
  await expect(records).toContainText(/Deleted — Browser test/);
});
