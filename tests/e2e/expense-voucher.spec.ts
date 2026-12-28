import { test, expect, type Locator, type Page } from '@playwright/test';

/**
 * Journal Entry (JV) → "Expense — one payment, several shipments" (client,
 * 24 Dec): one amount from the bank, a share on each of two shipments, one
 * payment posted for the total.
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



test('one bank payment spread over two shipments', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto('/accounting/journal/new', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Expense — one payment, several shipments' }).click({ timeout: 60_000 });
  const form = page.getByTestId('expense-voucher');
  await expect(form).toBeVisible();

  await choose(page, page.locator('#ev-account'), 'Bank');
  const lines = form.getByTestId('ev-line');
  await expect(lines).toHaveCount(2);
  for (const [i, amount] of [[0, '70'], [1, '30']] as const) {
    const line = lines.nth(i);
    await choose(page, line.locator('[id^="ev-ship-"]'));
    await line.getByTestId('ev-category').selectOption({ index: 1 });
    await line.getByTestId('ev-amount').fill(amount);
  }
  await page.getByTestId('ev-reference').fill(`EV-SAMPLE-${Date.now()}`);
  await expect(page.getByTestId('ev-total')).toContainText('100.00');
  await page.getByTestId('ev-save').click();
  await page.waitForURL(/\/finance\/payments\/[^/]+$/, { timeout: 90_000 });
  await expect(page.getByText('100.00').first()).toBeVisible({ timeout: 60_000 });
});

/** Client, 28 Dec: IPSEN is a ledger — its bill and what is paid on it both show there. */
test('a bill on a ledger, paid from the bank at once', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto('/accounting/journal/new', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Expense — one payment, several shipments' }).click({ timeout: 60_000 });
  const form = page.getByTestId('expense-voucher');
  await page.getByTestId('ev-ledger').selectOption({ label: 'Other Payables' });
  await choose(page, page.locator('#ev-account'), 'Bank');
  for (const [i, amount] of [[0, '41.25'], [1, '18.75']] as const) {
    const line = form.getByTestId('ev-line').nth(i);
    await choose(page, line.locator('[id^="ev-ship-"]'));
    await line.getByTestId('ev-category').selectOption({ index: 1 });
    await line.getByTestId('ev-amount').fill(amount);
  }
  const reference = `LEDGER-${Date.now()}`;
  await page.getByTestId('ev-reference').fill(reference);
  await page.getByTestId('ev-save').click();
  await page.waitForURL(/\/reports\/general-ledger\?account=/, { timeout: 90_000 });
  const rows = page.getByRole('row').filter({ hasText: reference });
  await expect(rows).toHaveCount(3, { timeout: 60_000 });
  for (const amount of ['41.25', '18.75', '60.00']) await expect(rows.filter({ hasText: amount })).not.toHaveCount(0);
});
