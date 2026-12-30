import { test, expect, type Locator, type Page } from '@playwright/test';

/**
 * A supplier's rent in the browser (client, 23 Dec), SAMPLE figures: Purchases →
 * Warehouse Rent → New Rent Bill twice for one supplier, no shipment; the
 * ledger shows both owed; Pay settles one from the bank through Unpaid
 * Expenses, and the balance payable falls by that bill only. Matching an
 * existing voucher payment is covered by tests/integration/rent-bills.test.ts.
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

async function choose(page: Page, combobox: Locator, text?: string) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await combobox.click();
    if (text) await page.keyboard.type(text, { delay: 20 });
    const options = page.getByRole('listbox').getByRole('option');
    const option = text ? options.filter({ hasText: text }).first() : options.first();
    const shown = await option.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false);
    if (shown && (await option.click({ timeout: 5_000 }).then(() => true).catch(() => false))) return;
    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(500);
  }
  throw new Error('the picker never stayed open long enough to choose');
}


const money = (text: string | null) => Number((text ?? '').replace(/[^0-9.-]/g, ''));

test('enter two monthly rent bills, see them owed, pay one', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  const tag = `SAMPLE-${Date.now()}`;

  await page.goto('/purchases/rent?vendor=all', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Warehouse Rent' })).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('rent-new').click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/rent\/new/, { timeout: 60_000 });
  // The first supplier: ledgers rent is billed on are listed before them.
  const vendorId = (await page.getByTestId('rent-vendor').locator('option:not([value=""]):not([value^="ledger:"])').first().getAttribute('value'))!;

  await page.goto(`/purchases/rent?vendor=${vendorId}`, { waitUntil: 'domcontentloaded' });
  const balanceBefore = money(await page.getByTestId('rent-balance').textContent({ timeout: 60_000 }).catch(() => '0'));

  for (const [month, amount] of [['2026-10', '1234.50'], ['2026-11', '1300.00']] as const) {
    await page.goto(`/purchases/rent/new?vendor=${vendorId}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('rent-vendor')).toHaveValue(vendorId, { timeout: 60_000 });
    // Filled before the form hydrates, a value is reset to its default: fill until it holds.
    const values: Array<[string, string]> = [['rent-month', month], ['rent-bill-date', `${month}-28`], ['rent-reference', `${tag}-${month}`], ['rent-amount', amount]];
    await expect(async () => {
      for (const [id, value] of values) await page.getByTestId(id).fill(value);
      await page.waitForTimeout(500);
      for (const [id, value] of values) await expect(page.getByTestId(id)).toHaveValue(value, { timeout: 1_000 });
    }).toPass({ timeout: 60_000 });
    await page.getByTestId('rent-save').click();
    await page.waitForURL(/\/purchases\/rent\?vendor=/, { timeout: 60_000 });
  }

  await expect(page.getByTestId('rent-table')).toContainText(`${tag}-2026-10`, { timeout: 60_000 });
  await expect(page.getByTestId('rent-table')).toContainText('November 2026');
  expect(money(await page.getByTestId('rent-balance').textContent())).toBeCloseTo(balanceBefore + 2534.5, 2);

  const october = page.getByTestId('rent-row').filter({ hasText: `${tag}-2026-10` });
  await expect(october).toContainText('Unpaid');
  await october.getByTestId('rent-pay').click();
  await page.waitForURL(/\/finance\/unpaid-expenses\?settle=/, { timeout: 60_000 });
  const dialog = page.getByTestId('settle-dialog');
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  await page.locator('#settleDate').fill('2026-12-05');
  await dialog.getByRole('radio', { name: 'Bank' }).check();
  await choose(page, page.locator('#settleAccount'));
  await page.getByTestId('post-settlement').click();
  await expect(page.getByTestId('settle-dialog')).toBeHidden({ timeout: 60_000 });

  await page.goto(`/purchases/rent?vendor=${vendorId}`, { waitUntil: 'domcontentloaded' });
  const paidRow = page.getByTestId('rent-row').filter({ hasText: `${tag}-2026-10` });
  await expect(paidRow).not.toContainText('Unpaid', { timeout: 60_000 });
  await expect(paidRow).toContainText('Paid');
  expect(money(await page.getByTestId('rent-balance').textContent())).toBeCloseTo(balanceBefore + 1300, 2);
  await expect(page.getByText('To reconcile: rent booked on shipments')).toBeVisible();
});
