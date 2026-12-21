import { test, expect, type Locator, type Page } from '@playwright/test';

/**
 * Sampling Expense in the browser (client request, 17 Dec): Sales → Sampling
 * Expense → New, pick a customer, warehouse, green coffee and batch, give
 * 3 KG with part paid; the cost is worked out, the sample posts with its
 * journal, and deleting it puts the KG back.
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

async function confirmWithReason(page: Page, button: string) {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('Browser test');
  await dialog.getByRole('button', { name: button }).click();
}

test('record a sample with part paid, see it in the list, delete it', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);

  await page.goto('/sales/samples', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('link', { name: 'Sampling Expense' }).first()).toBeVisible();
  await page.getByTestId('samples-new').click({ timeout: 60_000 });
  await page.waitForURL(/\/sales\/samples\/new/, { timeout: 60_000 });

  await choose(page, page.locator('#sample-customer'));
  await page.locator('#sample-warehouse').selectOption({ index: 1 });
  await choose(page, page.locator('#sample-batch'));
  const kg = page.getByTestId('sample-kg');
  await kg.fill('99999999');
  await expect(page.getByTestId('sample-post')).toBeDisabled();
  await kg.fill('3');
  await expect(page.getByTestId('sample-cost')).toContainText(/MAD/);
  await page.getByTestId('sample-received').fill('20');
  await expect(page.getByTestId('sample-post')).toBeDisabled();
  await page.locator('#sample-account').selectOption({ index: 1 });
  await page.getByTestId('sample-post').click();
  await page.waitForURL(/\/sales\/samples\/(?!new)[^/]+$/, { timeout: 60_000 });
  await expect(page.getByText('Sampling Expense').first()).toBeVisible();
  await expect(page.getByText(/3(\.0+)? KG/).first()).toBeVisible();
  await expect(page.getByText('Received from Customers for Samples').first()).toBeVisible({ timeout: 60_000 });

  // Corrected (client, 21 Dec): 2 KG, same number.
  const sampleUrl = page.url();
  await page.getByTestId('sample-edit').click({ timeout: 60_000 });
  await page.waitForURL(/\/edit$/, { timeout: 60_000 });
  await page.getByTestId('sample-kg').fill('2');
  await page.getByTestId('sample-post').click();
  await page.waitForURL(sampleUrl, { timeout: 60_000 });
  await expect(page.getByText(/2(\.0+)? KG/).first()).toBeVisible({ timeout: 60_000 });

  await page.getByTestId('sample-delete').click();
  await confirmWithReason(page, 'Delete sample');
  await expect(page.getByText(/Deleted/).first()).toBeVisible({ timeout: 60_000 });
});
