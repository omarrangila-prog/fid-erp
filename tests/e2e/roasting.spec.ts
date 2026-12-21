import { test, expect, type Locator, type Page } from '@playwright/test';

/**
 * Coffee roasting in the browser (client PDF, 13 Dec): send green coffee to
 * the roaster, complete it with the weight loss and the roasting bill, see the
 * roasted cost per KG, the separate roasted stock and the batch history; then
 * undo the completion, cancel and delete it, so the fixture's stock is as it was.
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

test('send to the roaster, complete with the bill, undo and cancel', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);

  await page.goto('/roasting', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('roasting-new').click({ timeout: 60_000 });
  await page.waitForURL(/\/roasting\/new/, { timeout: 60_000 });

  await choose(page, page.locator('#roast-batch'));
  const kg = page.getByTestId('roast-kg');
  // More than the batch holds is refused before it is sent.
  await kg.fill('99999999');
  await expect(page.getByTestId('roast-send')).toBeDisabled();
  await kg.fill('200');
  await expect(page.getByTestId('roast-preview')).toContainText(/MAD/);
  // The roaster is a company of its own, added from the picker.
  await page.locator('#roast-vendor').click();
  await page.getByText('+ Add New Roaster').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Roaster name/).fill(`E2E Roasters ${Date.now()}`);
  await dialog.getByRole('button', { name: /^Save$/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('#roast-vendor')).toContainText('E2E Roasters');
  const dispatched = await page.locator('#roast-date').inputValue();
  await page.getByTestId('roast-send').click();
  await page.waitForURL(/\/roasting\/(?!new)[^/]+$/, { timeout: 60_000 });
  const roastingUrl = page.url();
  await expect(page.getByTestId('roasting-status')).toContainText('At the roaster', { timeout: 60_000 });
  await expect(page.getByTestId('roasting-figures')).toContainText(/200(\.0+)? KG/);

  // Corrected while at the roaster (client, 21 Dec): 180 KG went, then put back to 200.
  for (const corrected of ['180', '200']) {
    await page.getByTestId('roasting-edit').click({ timeout: 60_000 });
    await page.waitForURL(/\/roasting\/[^/]+\/edit$/, { timeout: 60_000 });
    await page.getByTestId('roast-kg').fill(corrected);
    await page.getByTestId('roast-send').click();
    await page.waitForURL(/\/roasting\/(?!new)[^/]+$/, { timeout: 60_000 });
    await expect(page.getByTestId('roasting-figures')).toContainText(new RegExp(`${corrected}(\\.0+)? KG`), { timeout: 60_000 });
  }
  expect(page.url()).toBe(roastingUrl);

  // A loss of the whole batch is refused.
  const loss = page.getByTestId('rc-loss');
  await page.locator('#rc-date').fill(dispatched);
  await loss.fill('200');
  await expect(page.getByTestId('rc-submit')).toBeDisabled();
  // The PDF's case: 36 KG lost (18%), 164 KG out, a USD 100 roasting bill unpaid.
  await loss.fill('36');
  await page.getByTestId('rc-amount').first().fill('100');
  await expect(page.getByTestId('rc-preview')).toContainText(/164(\.0+)? KG/);
  await expect(page.getByTestId('rc-preview')).toContainText(/18(\.0+)?%/);
  await page.getByTestId('rc-submit').click();
  await expect(page.getByTestId('roasting-status')).toContainText('Completed', { timeout: 60_000 });
  const figures = page.getByTestId('roasting-figures');
  await expect(figures).toContainText(/164(\.0+)? KG/);
  await expect(figures).toContainText(/36(\.0+)? KG/);
  await expect(page.getByTestId('roasting-charges')).toContainText(/USD 100\.00|100\.00/);
  await expect(page.getByTestId('roasting-history')).toBeVisible();
  await page.screenshot({ path: 'test-results/evidence/roasting-completed.png', fullPage: true });

  // The completion corrected (client, 21 Dec): 30 KG lost, not 36.
  await page.getByTestId('roasting-edit').click({ timeout: 60_000 });
  await page.waitForURL(/\/roasting\/[^/]+\/edit$/, { timeout: 60_000 });
  await page.getByTestId('rc-loss').fill('30');
  await expect(page.getByTestId('rc-preview')).toContainText(/170(\.0+)? KG/);
  await page.getByTestId('rc-submit').click();
  await page.waitForURL(/\/roasting\/(?!new)[^/]+$/, { timeout: 60_000 });
  await expect(page.getByTestId('roasting-figures')).toContainText(/170(\.0+)? KG/, { timeout: 60_000 });
  await expect(page.getByTestId('roasting-status')).toContainText('Completed');

  // Green and roasted stock apart on the valuation.
  await page.goto('/reports/inventory-valuation', { waitUntil: 'domcontentloaded' });
  const split = page.getByTestId('valuation-green-roasted');
  await expect(split).toContainText('Roasted coffee', { timeout: 60_000 });
  await expect(split).toContainText(/170(\.0+)? KG/);

  await page.goto('/roasting', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('roasting-table')).toContainText('Completed', { timeout: 60_000 });

  // Undo the completion, then cancel: the green coffee is back in stock.
  await page.goto(roastingUrl, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('roasting-undo').click({ timeout: 60_000 });
  await confirmWithReason(page, 'Undo completion');
  await expect(page.getByTestId('roasting-status')).toContainText('At the roaster', { timeout: 60_000 });
  await page.getByTestId('roasting-cancel').click({ timeout: 60_000 });
  await confirmWithReason(page, 'Cancel roasting');
  await expect(page.getByTestId('roasting-status')).toContainText('Cancelled', { timeout: 60_000 });

  // The cancelled entry can be deleted from the list itself, and is gone.
  const number = (await page.getByRole('heading', { level: 1 }).textContent())?.split(' — ')[0].trim() ?? '';
  await page.goto('/roasting', { waitUntil: 'domcontentloaded' });
  const row = page.getByTestId('roasting-table').getByRole('row').filter({ hasText: number });
  await row.getByTestId('roasting-delete').click({ timeout: 60_000 });
  await confirmWithReason(page, 'Delete');
  await expect(page.getByText(/deleted/).first()).toBeVisible({ timeout: 60_000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('main')).not.toContainText(number, { timeout: 60_000 });
});
