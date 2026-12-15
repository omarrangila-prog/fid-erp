import { test, expect, type Page } from '@playwright/test';

/**
 * The client's Pakistan example through the screens (14 Dec): 12.35 KG of
 * green coffee dispatched on 25 November, 11.00 KG back on 30 November, at
 * PKR 930 per green KG; the bill under the roaster's name; the roasted batch
 * in stock, sold on an ordinary invoice, and its profit under the shipment
 * the green coffee came from.
 */
const ADMIN_PIN = process.env.ADMIN_PIN;
const PAKISTAN = /FID Pakistan/i;
test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run these tests.');

async function signIn(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  for (const digit of ADMIN_PIN!.split('')) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('select-company')) {
    await page.getByRole('button', { name: PAKISTAN }).or(page.getByRole('link', { name: PAKISTAN })).first().click();
    await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded' });
  }
  const switcher = page.getByRole('button', { name: /FID / }).first();
  if ((await switcher.count()) && !PAKISTAN.test((await switcher.textContent()) ?? '')) {
    await switcher.click();
    await page.getByRole('menuitem', { name: PAKISTAN }).click();
    await page.waitForLoadState('domcontentloaded');
  }
}
const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/evidence/${name}.png`, fullPage: true });

test('dispatch, receipt, bill, stock and sale of a roasted batch', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);

  // Dispatch, on the actual date, with a roaster added on the spot.
  await page.goto('/roasting/new', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#roast-batch')).toContainText('E2E-B-PK-1', { timeout: 60_000 });
  await page.getByTestId('roast-kg').fill('12.35');
  await page.locator('#roast-date').fill('2026-11-25');
  await expect(page.getByTestId('roast-send')).toBeDisabled();
  await page.locator('#roast-vendor').click();
  await page.getByText('+ Add New Roaster').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Roaster name/).fill('E2E Karachi Roasters');
  await dialog.getByRole('button', { name: /^Save$/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('#roast-vendor')).toContainText('E2E Karachi Roasters');
  await shot(page, 'pk-roasting-dispatch');
  await page.getByTestId('roast-send').dblclick();
  await page.waitForURL(/\/roasting\/(?!new)[^/]+$/, { timeout: 60_000 });
  const roastingUrl = page.url();

  // Receipt: the rate per KG works the bill out on the green KG, in rupees.
  await page.getByTestId('rc-loss').fill('1.35');
  await page.getByTestId('rc-per-kg').fill('930');
  await expect(page.locator('#rc-cur-0')).toHaveValue('PKR');
  await expect(page.getByTestId('rc-amount').first()).toHaveValue('11485.50');
  await page.locator('#rc-date').fill('2026-11-24');
  await expect(page.getByTestId('roasting-complete')).toContainText(/cannot be before the dispatch date/);
  await expect(page.getByTestId('rc-submit')).toBeDisabled();
  await page.locator('#rc-date').fill('2026-11-30');
  await expect(page.getByTestId('rc-preview')).toContainText('10.93%');
  await expect(page.getByTestId('rc-preview')).toContainText(/11(\.00)? KG/);
  await shot(page, 'pk-roasting-receipt');
  await page.getByTestId('rc-submit').click();
  await expect(page.getByTestId('roasting-status')).toContainText('Completed', { timeout: 60_000 });
  const figures = page.getByTestId('roasting-figures');
  for (const text of [/25 Nov 2026/, /30 Nov 2026/, /12\.35 KG/, /1\.35 KG/, /10\.93?%|10\.9%/, /Roasted KG received11(\.00)? KG/, /PKR 930\.00 per KG/, /PKR 11,485\.50/]) await expect(figures).toContainText(text);
  await expect(page.getByTestId('roasting-charges')).toContainText('Owed to E2E Karachi Roasters');
  await expect(page.getByTestId('roasting-charges').locator('tbody tr')).toHaveCount(1);
  await shot(page, 'pk-roasting-completed');
  // Reopened, there is nothing left to complete.
  await page.reload();
  await expect(page.getByTestId('roasting-status')).toContainText('Completed', { timeout: 60_000 });
  await expect(page.getByTestId('rc-submit')).toHaveCount(0);

  // Once in the list, whatever the double click did.
  await page.goto('/roasting', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('roasting-table').locator('tbody tr')).toHaveCount(1, { timeout: 60_000 });
  await shot(page, 'pk-roasting-list');

  // The bill is on the roaster's account.
  await page.goto('/finance/payables', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('main')).toContainText('E2E Karachi Roasters', { timeout: 60_000 });

  // The roasted batch is in stock, and sells on a normal invoice.
  await page.goto('/inventory/batches', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('main')).toContainText(/Roasted/, { timeout: 60_000 });
  await shot(page, 'pk-stock');
  await page.goto('/sales/new', { waitUntil: 'domcontentloaded' });
  await page.locator('#customerId').click({ timeout: 60_000 });
  await page.getByRole('option', { name: /E2E Cafe Karachi/ }).click();
  const form = page.getByRole('main');
  const warehouse = form.getByLabel('Warehouse on item 1', { exact: true });
  if (!(await warehouse.inputValue())) await warehouse.selectOption({ index: 1 });
  await form.getByRole('combobox', { name: /Coffee on item 1/ }).click();
  await page.getByRole('option', { name: /Roasted/ }).click();
  await form.getByLabel(/Batch on item 1/).selectOption({ index: 1 });
  await expect(page.getByTestId('source-of-item-1')).toContainText(/11(\.00)? KG/);
  await form.getByRole('textbox', { name: /^Quantity/ }).first().fill('5');
  await form.getByRole('textbox', { name: /Price/ }).first().fill('3000');
  await form.getByRole('button', { name: /^Save invoice$/ }).click();
  await page.waitForURL(/\/sales\/(?!new)[\w-]+$/, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  await page.goto(roastingUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('roasting-figures')).toContainText(/Roasted sold5(\.00)? KG/, { timeout: 60_000 });
  await expect(page.getByTestId('roasting-figures')).toContainText(/Roasted in stock6(\.00)? KG/);

  // Green and roasted profit, apart, under the one shipment.
  await page.locator('a[href^="/shipments/"]').first().click();
  await page.waitForURL(/\/shipments\/[^/]+/, { timeout: 60_000 });
  const section = page.getByTestId('shipment-roasted');
  await expect(section.getByTestId('roasted-batch-row')).toContainText('PKR 15,000.00', { timeout: 60_000 });
  await expect(section.getByTestId('roasted-batch-row')).toContainText('PKR 3,492.05');
  await expect(section.getByTestId('roasted-shipment-total')).toContainText('PKR 3,492.05');
  await expect(page.getByTestId('kg-reconciliation-equation')).toContainText(/Roaster 12\.35 KG/);
  await expect(page.getByTestId('roasted-card')).toContainText('PKR 3,492.05');
  await expect(page.getByTestId('green-card')).toContainText(/In stock987\.65 KG/);
  await shot(page, 'pk-shipment');
  await page.goto('/reports/shipment-cost', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('shipment-overview')).toContainText('Roasted coffee profit', { timeout: 60_000 });
  await shot(page, 'pk-shipment-report');

  // Green coffee beans and roasted coffee beans, a card each, on every screen that carries both.
  const orderUrl = async () => {
    await page.goto('/reports/profit-loss', { waitUntil: 'domcontentloaded' });
    return `/reports/profit-loss?shipment=${await page.locator('select[name="shipment"] option', { hasText: 'E2E-PO-PK-1' }).first().getAttribute('value', { timeout: 60_000 })}`;
  };
  for (const [name, path] of [['dashboard', '/dashboard'], ['stock-on-hand', '/inventory'], ['pnl', '/reports/profit-loss?from=2026-01-01'], ['shipment-report', '/reports/shipment-cost'], ['pnl-shipment', await orderUrl()]] as const) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('green-card').first(), name).toContainText('Green coffee beans', { timeout: 60_000 });
    const card = page.getByTestId('roasted-card').first();
    await expect(card, name).toContainText(/Sold5(\.00)? KG/);
    await expect(card, name).toContainText('PKR 15,000.00');
    await expect(card, name).toContainText('PKR 3,492.05');
    if (['dashboard', 'stock-on-hand', 'shipment-report'].includes(name)) await expect(card, name).toContainText(/In stock6(\.00)? KG/);
    if (name === 'stock-on-hand') await expect(page.getByTestId('green-card')).toContainText(/In stock987\.65 KG/);
    await shot(page, `cards-${name}`);
  }
});
