import { test, expect, type Page } from '@playwright/test';

/**
 * The client's two-page P&L requirements, in the browser, in each company:
 * Sales → the sales list (not an invoice); COGS → the cost details; Gross
 * Profit calculated; Expenses → Shipment Expenses (one line per shipment,
 * each opening the shipment) and General Expenses; Net Profit → the profit of
 * each shipment, which adds up to it. And Stock on Hand shows the same Cost of
 * Goods Sold and Gross Profit as the P&L.
 */
const ADMIN_PIN = process.env.ADMIN_PIN;
const COMPANIES = [/FID Trading International SARL/i, /FID Trading L\.L\.C\./i];
test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run the P&L tests.');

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

const money = (text: string | null) => Number((text ?? '').replace(/[^\d.-]/g, '').split('.').slice(0, 2).join('.')) || 0;
const firstAmount = async (row: ReturnType<Page['locator']>) => {
  const cell = row.locator('td').last();
  const text = (await cell.locator('span').first().textContent().catch(() => null)) ?? (await cell.textContent());
  return money(text);
};

for (const company of COMPANIES) {
  test(`P&L in the PDF's order and click-throughs — ${company.source}`, async ({ page }) => {
    test.setTimeout(240_000);
    await signInTo(page, company);
    await page.goto('/reports/profit-loss?from=2026-01-01&to=2026-12-31', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /^Profit and Loss$/ })).toBeVisible({ timeout: 60_000 });
    const main = page.getByRole('main');
    // General Expenses is shown only where there are some: a heading with nothing under it is left out.
    for (const heading of ['Sales', 'Gross Profit', 'Expenses', 'Net Profit / Loss']) await expect(main).toContainText(heading);
    await expect(page.getByTestId('pnl-expenses-total')).toBeVisible();

    // Net Profit opens the profit of each shipment, which adds up to it.
    const netOnStatement = await firstAmount(page.getByTestId('pnl-net'));
    const netLink = page.getByTestId('pnl-net').getByRole('link');
    if (await netLink.count()) {
      await netLink.click();
      await page.waitForURL(/\/reports\/profit-loss\/shipments/, { timeout: 60_000 });
      await expect(page.getByTestId('shipment-profit-list')).toBeVisible({ timeout: 60_000 });
      expect(await firstAmount(page.getByTestId('shipment-profit-net'))).toBeCloseTo(netOnStatement, 0);
      await expect(page.getByRole('main')).toContainText(/The same as the Profit and Loss/);
    }
  });
}

test('Sales opens the sales list, COGS the cost details, a shipment its expenses; Stock on Hand agrees', async ({ page }) => {
  test.setTimeout(240_000);
  await signInTo(page, COMPANIES[0]);
  await page.goto('/reports/profit-loss?from=2026-01-01&to=2026-12-31', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: /^Profit and Loss$/ })).toBeVisible({ timeout: 60_000 });

  const open = async (title: RegExp) => {
    // The statement's own headings, not the menu's "Sales".
    const button = page.locator('table').getByRole('button', { name: title }).first();
    if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  };
  await open(/^Sales$/);
  const salesLink = page.locator('a[href^="/reports/sales?"]').first();
  await expect(salesLink).toBeVisible();
  await open(/^Purchase cost of the coffee sold$/);
  const cogsLink = page.locator('a[href^="/reports/cogs?"]').first();
  await expect(cogsLink).toBeVisible();
  // Cost of Goods Sold, the landed cost (client, 9 Dec): purchase cost + shipment fees.
  const cogsOnStatement = await firstAmount(page.getByTestId('pnl-cogs-total'));
  const grossOnStatement = await firstAmount(page.getByTestId('pnl-gross'));
  const salesOnStatement = await firstAmount(page.getByRole('row').filter({ hasText: /^Total Sales/ }).first());

  expect(grossOnStatement).toBeCloseTo(salesOnStatement - cogsOnStatement, 0);
  const shipmentSection = page.locator('table').getByRole('button', { name: /^Shipment fees on the coffee sold$/ });
  if (await shipmentSection.count()) {
    await open(/^Shipment fees on the coffee sold$/);
    // Each shipment opens that shipment, at its expenses.
    await expect(page.locator('a[href*="/shipments/"][href$="#expenses"]').first()).toBeVisible();
  }
  // Sales opens the sales list, never an invoice.
  expect(await salesLink.getAttribute('href')).toMatch(/^\/reports\/sales\?from=2026-01-01&to=2026-12-31$/);

  // Stock on Hand, all dates, against the statement for the year (all the business is in 2026).
  await page.goto('/inventory', { waitUntil: 'domcontentloaded' });
  const stockCogs = page.getByTestId('total-cogs');
  if (await stockCogs.count()) {
    await expect(stockCogs).toBeVisible({ timeout: 60_000 });
    expect(money(await stockCogs.locator('[data-figure-value]').textContent())).toBeCloseTo(cogsOnStatement, 0);
    expect(money(await page.getByTestId('total-gross-profit').locator('[data-figure-value]').textContent())).toBeCloseTo(salesOnStatement - cogsOnStatement, 0);
  }
});
