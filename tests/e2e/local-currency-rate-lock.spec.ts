import { test, expect, type Page } from '@playwright/test';

/**
 * The client's final currency correction, in the browser:
 *  - Morocco invoices and receives in MAD only: no currency to choose, no
 *    exchange rate on the invoice or the receipt, no rate column on receipts;
 *  - a purchase order part paid shows the paid part locked and the unpaid
 *    part's rate, which is the one the edit form corrects;
 *  - Dubai keeps its currencies and rates.
 * Screenshots are kept as evidence.
 */
const ADMIN_PIN = process.env.ADMIN_PIN;
const MOROCCO = /FID Trading International SARL/i;
const DUBAI = /FID Trading L\.L\.C\./i;
test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run these tests.');

async function signInTo(page: Page, company: RegExp) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  for (const digit of ADMIN_PIN!.split('')) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('select-company')) {
    await page.getByRole('button', { name: company }).or(page.getByRole('link', { name: company })).first().click();
    await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded' });
  }
  const switcher = page.getByRole('button', { name: /FID / }).first();
  if (await switcher.count()) {
    if (!company.test((await switcher.textContent()) ?? '')) {
      await switcher.click();
      await page.getByRole('menuitem', { name: company }).click();
      await page.waitForLoadState('domcontentloaded');
    }
  }
}

test('Morocco: a new invoice and a new receipt are in MAD, with no exchange rate', async ({ page }) => {
  test.setTimeout(180_000);
  await signInTo(page, MOROCCO);

  await page.goto('/sales/new', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('invoice-currency')).toContainText('MAD', { timeout: 60_000 });
  await expect(page.locator('#rateToUsd, #rateLocalPerUsd')).toHaveCount(0);
  await expect(page.locator('select#currency')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/evidence/morocco-invoice-mad-only.png', fullPage: false });

  await page.goto('/finance/receipts/new', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('receipt-currency')).toContainText('MAD', { timeout: 60_000 });
  await expect(page.getByText(/per 1 USD/)).toHaveCount(0);
  await expect(page.getByText(/I agreed a rate/)).toHaveCount(0);
  await page.screenshot({ path: 'test-results/evidence/morocco-receipt-mad-only.png', fullPage: false });

  await page.goto('/finance/receipts', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('columnheader', { name: /^Amount/ }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('columnheader', { name: /^Rate$/ })).toHaveCount(0);
});

test('Morocco: a part-paid order shows the paid part locked and corrects only the unpaid part', async ({ page }) => {
  test.setTimeout(180_000);
  await signInTo(page, MOROCCO);
  await page.goto('/purchases', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /E2E-PO-MA-1/ }).first().click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/[^/]+$/, { timeout: 60_000 });
  const lock = page.getByTestId('po-rate-lock');
  await expect(lock).toContainText(/paid, locked at/, { timeout: 60_000 });
  await expect(lock).toContainText(/unpaid at/);
  await page.screenshot({ path: 'test-results/evidence/po-rate-lock.png', fullPage: true });

  await page.goto(`${page.url()}/edit`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(/Rate for the unpaid part/).first()).toBeAttached({ timeout: 60_000 });
  await expect(page.getByTestId('po-local-rate')).toBeEnabled();
});

test('Dubai still chooses the invoice currency', async ({ page }) => {
  test.setTimeout(180_000);
  await signInTo(page, DUBAI);
  await page.goto('/sales/new', { waitUntil: 'domcontentloaded' });
  const currency = page.locator('select#currency');
  await expect(currency).toBeVisible({ timeout: 60_000 });
  await expect(currency.locator('option[value="USD"]')).toHaveCount(1);
  await expect(page.getByTestId('invoice-currency')).toHaveCount(0);
});

test('Morocco: an expense and a payment ask for no dollar rate — it comes from the purchase order', async ({ page }) => {
  test.setTimeout(180_000);
  await signInTo(page, MOROCCO);
  await page.goto('/finance/expenses/new', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('expense-auto-rate')).toContainText(/MAD per USD/, { timeout: 60_000 });
  await expect(page.getByText(/^Rate \(MAD per 1 USD\)/)).toHaveCount(0);
  await page.screenshot({ path: 'test-results/evidence/morocco-expense-no-rate.png', fullPage: false });

  await page.goto('/finance/payments/new', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('payment-auto-rate')).toContainText(/MAD per USD/, { timeout: 60_000 });
  await expect(page.getByText(/^Rate \(MAD per 1 USD\)/)).toHaveCount(0);
});

test('Dubai still enters the rate on its own expenses', async ({ page }) => {
  test.setTimeout(180_000);
  await signInTo(page, DUBAI);
  await page.goto('/finance/expenses/new', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText(/Rate \(AED per 1 USD\)/).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('expense-auto-rate')).toHaveCount(0);
});

test('every shipment shows how much of it is sold', async ({ page }) => {
  test.setTimeout(180_000);
  await signInTo(page, MOROCCO);
  await page.goto('/purchases', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /E2E-PO-MA-1/ }).first().click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/[^/]+$/, { timeout: 60_000 });
  const shipmentLink = page.locator('a[href^="/shipments/"]').first();
  await shipmentLink.click({ timeout: 60_000 });
  await page.waitForURL(/\/shipments\/[^/]+/, { timeout: 60_000 });
  const bar = page.getByTestId('shipment-sold-bar');
  await expect(bar).toContainText(/\d+\.\d\d% Sold|No Sales Yet|Sold Out/, { timeout: 60_000 });
  await expect(bar.getByRole('progressbar')).toBeVisible();
  // The purchase order's dollar rate, shown on the shipment too (client, 8 Dec).
  await expect(page.getByTestId('shipment-po-rate')).toContainText(/^1 USD = [\d.,]+ MAD$/);
  // Stock and cost, at a glance: what is left, and the expense on what sold vs. what stays with the stock.
  await expect(page.getByTestId('overview-stock')).toContainText(/Remaining/);
  await expect(page.getByTestId('overview-costs')).toContainText(/Expense on sold stock/);
  await expect(page.getByTestId('overview-costs')).toContainText(/Expense still with stock/);
  await page.screenshot({ path: 'test-results/evidence/shipment-overview.png', fullPage: false });

  // The same bar on the shipment list, beside the reference.
  await page.goto('/shipments', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('sales-progress').first()).toBeVisible({ timeout: 60_000 });
  await page.screenshot({ path: 'test-results/evidence/shipment-list-progress.png', fullPage: false });

  // And on Profit by Shipment, with the unsold ones as No Sales Yet.
  await page.goto('/reports/profit-loss/shipments?from=2020-01-01', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('shipment-profit-list')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('shipment-profit-list').getByTestId('sales-progress').first()).toBeVisible();
});
