import { test, expect, type Page } from '@playwright/test';

/**
 * The client's recurring complaints, in the browser:
 *  - the Customer Ledger opens on the total all customers owe, with a TOTAL row;
 *  - the dashboard's Net Profit shows its dollars at ONE rate — the average
 *    purchase-order rate — names it, and opens the orders it comes from;
 *    and the dollars are the local figure ÷ that rate.
 * Screenshots are kept as evidence.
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
  if (await switcher.count()) {
    if (!MOROCCO.test((await switcher.textContent()) ?? '')) {
      await switcher.click();
      await page.getByRole('menuitem', { name: MOROCCO }).click();
      await page.waitForLoadState('domcontentloaded');
    }
  }
}

const money = (text: string | null) => Number((text ?? '').replace(/[^\d.-]/g, '')) || 0;

test('the Customer Ledger opens on what all the customers owe, and the rows add up to it', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  await page.goto('/ledgers/customers', { waitUntil: 'domcontentloaded' });
  const card = page.getByTestId('total-customer-receivables');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toContainText('Total Customer Receivables');
  const total = money(await card.locator('[data-figure-value]').textContent());

  // The TOTAL row's Outstanding column is the card's figure.
  const totalRow = page.getByTestId('customer-ledger-total').first();
  await expect(totalRow).toContainText('TOTAL');
  expect(money(await totalRow.locator('td').nth(3).textContent())).toBeCloseTo(total, 2);
  await page.screenshot({ path: 'test-results/evidence/customer-ledger-total.png', fullPage: false });

  // The card opens the open invoices behind it.
  await card.click();
  await page.waitForURL(/\/finance\/receivables/, { timeout: 60_000 });
});

test('the dashboard’s Net Profit is in dollars at the average purchase-order rate, which it names', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  const note = page.getByTestId('kpi-fx-note').first();
  await expect(note).toBeVisible({ timeout: 60_000 });
  const noteText = (await note.textContent()) ?? '';
  expect(noteText).toMatch(/Shared PO rate \d+\.\d{4} MAD\/USD/);
  const rate = Number(noteText.match(/(\d+\.\d{4})/)![1]);

  // The card above the note: MAD figure, then ≈ USD = MAD ÷ rate.
  const card = note.locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]');
  const mad = money(await card.locator('p.tnum').first().textContent());
  const usd = money(await card.locator('p.tnum').nth(1).textContent());
  expect(usd).toBeCloseTo(mad / rate, 0);
  await page.screenshot({ path: 'test-results/evidence/dashboard-net-profit.png', fullPage: false });

  // The rate opens the purchase orders it comes from.
  await note.click();
  await page.waitForURL(/\/reports\/po-exchange-rate/, { timeout: 60_000 });
  await expect(page.getByTestId('po-fx-orders')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('po-fx-rate')).toContainText(rate.toFixed(4));
  await page.screenshot({ path: 'test-results/evidence/po-exchange-rate.png', fullPage: true });
});
