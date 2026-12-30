import { test, expect, type Locator, type Page } from '@playwright/test';

/**
 * Blend Calculation in the browser (client, 30 Dec): two roasted batches mixed
 * 70/30 with a blending expense per KG, the cost of one KG seen as it is
 * typed and the same figure on the saved blend; corrected, listed apart in
 * stock, and deleted, so the fixture is left as it was.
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

async function choose(page: Page, combobox: Locator, nth = 0) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await combobox.click();
    const option = page.getByRole('listbox').getByRole('option').nth(nth);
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

/** 100 KG of green coffee roasted, 20 KG lost. Returns the roasting's page. */
async function roast(page: Page, roaster: string, first: boolean) {
  await page.goto('/roasting/new', { waitUntil: 'domcontentloaded' });
  await choose(page, page.locator('#roast-batch'));
  await page.getByTestId('roast-kg').fill('100');
  await page.locator('#roast-vendor').click();
  if (first) {
    await page.getByText('+ Add New Roaster').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(/Roaster name/).fill(roaster);
    await dialog.getByRole('button', { name: /^Save$/ }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 30_000 });
  } else {
    await page.getByRole('listbox').getByRole('option').filter({ hasText: roaster }).click();
  }
  const day = await page.locator('#roast-date').inputValue();
  await page.getByTestId('roast-send').click();
  await page.waitForURL(/\/roasting\/(?!new)[^/]+$/, { timeout: 60_000 });
  await page.locator('#rc-date').fill(day);
  await page.getByTestId('rc-loss').fill('20');
  await page.getByTestId('rc-amount').first().fill('50');
  await page.getByTestId('rc-submit').click();
  await expect(page.getByTestId('roasting-status')).toContainText('Completed', { timeout: 60_000 });
  return page.url();
}

const amountIn = async (l: Locator) => Number(((await l.textContent()) ?? '').replace(/[^\d.]/g, ''));

test('blend two roasted coffees, correct it, see it apart in stock, delete it', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  const roaster = `E2E Blend Roasters ${Date.now()}`;
  const roasts = [await roast(page, roaster, true), await roast(page, roaster, false)];

  await page.goto('/blending', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('blend-new').first().click({ timeout: 60_000 });
  await page.waitForURL(/\/blending\/new/, { timeout: 60_000 });
  const name = `E2E House Blend ${Date.now()}`;
  await page.getByTestId('blend-name').fill(name);
  await page.getByTestId('blend-kg').fill('5');
  if (!(await page.getByTestId('blend-warehouse').inputValue())) await page.getByTestId('blend-warehouse').selectOption({ index: 1 });
  const coffees = page.getByTestId('blend-coffee');
  await choose(page, coffees.nth(0).getByRole('combobox'));
  await choose(page, coffees.nth(1).getByRole('combobox'));

  // One share sets the other; the two always make 100%.
  await page.getByTestId('blend-share').nth(0).fill('80');
  await expect(page.getByTestId('blend-share').nth(1)).toHaveValue('20');
  await page.getByTestId('blend-share').nth(0).fill('70');
  await expect(page.getByTestId('blend-total-share')).toHaveText('100%');
  const plain = await amountIn(page.getByTestId('blend-cost-per-kg'));
  expect(plain).toBeGreaterThan(0);
  await page.getByTestId('blend-expense').first().fill('10');
  const typed = page.getByTestId('blend-cost-per-kg');
  await expect.poll(() => amountIn(typed)).toBeCloseTo(plain + 10, 1);
  const shown = await amountIn(typed);
  await page.screenshot({ path: 'test-results/evidence/blend-studio.png', fullPage: true });

  // More than there is in stock is refused before anything is saved.
  await page.getByTestId('blend-kg').fill('500');
  await page.getByTestId('blend-save').click();
  await expect(page.getByTestId('blend-errors')).toContainText('in stock');
  await page.getByTestId('blend-kg').fill('5');
  await page.getByTestId('blend-save').click();
  await page.waitForURL(/\/blending\/(?!new)[^/]+$/, { timeout: 60_000 });
  const blendUrl = page.url();
  await expect(page.getByTestId('blend-hero')).toContainText('70%', { timeout: 60_000 });
  // The saved cost is the one the form showed.
  expect(await amountIn(page.getByTestId('blend-cost-per-kg'))).toBeCloseTo(shown, 2);
  await expect(page.getByTestId('blend-stock')).toContainText(/5(\.0+)? KG/);
  await page.screenshot({ path: 'test-results/evidence/blend-detail.png', fullPage: true });

  // Offered on an invoice as its own coffee.
  await page.goto('/reports/inventory-valuation', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('valuation-green-roasted')).toContainText('Blended coffee', { timeout: 60_000 });
  await page.goto('/inventory', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('blended-card')).toContainText(/5(\.0+)? KG/, { timeout: 60_000 });

  // Corrected: 60/40.
  await page.goto(blendUrl, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('blend-edit').click({ timeout: 60_000 });
  await page.waitForURL(/\/edit$/, { timeout: 60_000 });
  await expect(page.getByTestId('blend-name')).toHaveValue(name);
  await page.getByTestId('blend-share').nth(0).fill('60');
  await page.getByTestId('blend-save').click();
  await page.waitForURL(blendUrl, { timeout: 60_000 });
  await expect(page.getByTestId('blend-hero')).toContainText('60%', { timeout: 60_000 });

  await page.goto('/blending', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('blend-cards')).toContainText(name, { timeout: 60_000 });
  await expect(page.getByTestId('blend-table')).toContainText(name);
  await page.screenshot({ path: 'test-results/evidence/blend-list.png', fullPage: true });

  await page.goto(blendUrl, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('blend-delete').click({ timeout: 60_000 });
  await confirmWithReason(page, 'Delete');
  await page.waitForURL(/\/blending$/, { timeout: 60_000 });
  await expect(page.locator('main')).not.toContainText(name, { timeout: 60_000 });

  // The roasts can be undone again: the blend left nothing behind.
  for (const url of roasts) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('roasting-undo').click({ timeout: 60_000 });
    await confirmWithReason(page, 'Undo completion');
    await expect(page.getByTestId('roasting-status')).toContainText('At the roaster', { timeout: 60_000 });
    await page.getByTestId('roasting-delete').click({ timeout: 60_000 });
    await confirmWithReason(page, 'Delete');
    await page.waitForURL(/\/roasting$/, { timeout: 60_000 });
  }
});
