import { test, expect, type Page } from '@playwright/test';

/**
 * A shipment entered with more coffee than was loaded (client, 21 Dec): the
 * quantity of a container already received is corrected on the order's edit
 * page, and put back, so the fixture ends as it began.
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

async function correctTo(page: Page, orderUrl: string, delta: number) {
  await page.goto(`${orderUrl}/edit`, { waitUntil: 'domcontentloaded' });
  const item = page.getByTestId('po-item').first();
  await expect(item).toContainText('Received', { timeout: 60_000 });
  const quantity = item.getByLabel(/^Quantity/);
  await expect(quantity).toBeEnabled();
  const was = Number((await quantity.inputValue()).replace(/,/g, ''));
  await quantity.fill(String(was + delta));
  await page.locator('#correctionReason').fill('Browser test: weight entered wrongly');
  await page.getByRole('button', { name: /^Save correction$/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Save correction$/ }).click();
  await page.waitForURL(/\/purchases\/(?!new)[^/]+$/, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.goto(`${orderUrl}/edit`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('po-item').first().getByLabel(/^Quantity/)).toHaveValue(new RegExp(`^${String(was + delta).replace('.', '\\.')}`), { timeout: 60_000 });
}

test('the quantity of a received container is corrected, down and back up', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto('/purchases', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /E2E-PO-MA-1/ }).first().click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/[^/]+$/, { timeout: 60_000 });
  const orderUrl = page.url();
  await correctTo(page, orderUrl, -100);
  await correctTo(page, orderUrl, 100);
});
