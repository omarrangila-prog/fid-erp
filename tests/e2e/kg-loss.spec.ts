import { test, expect, type Page } from '@playwright/test';

/**
 * KG loss on a shipment, in the browser (client, 10 Dec): record it from the
 * shipment page, see it in KG Loss Records and on the Profit and Loss as
 * "Shipment Loss" with its breakdown, correct it, delete it.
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

test('record, see, correct and delete a KG loss', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto('/purchases', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /E2E-PO-MA-1/ }).first().click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/[^/]+$/, { timeout: 60_000 });
  await page.locator('a[href^="/shipments/"]').first().click({ timeout: 60_000 });
  await page.waitForURL(/\/shipments\/[^/]+/, { timeout: 60_000 });
  const shipmentUrl = page.url().split('#')[0];

  await expect(page.getByTestId('overview-lost-kg')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-records')).toContainText(/No KG loss recorded/);

  await page.getByTestId('record-kg-loss').click();
  const lines = page.getByTestId('kg-loss-lines');
  await expect(lines).toBeVisible({ timeout: 30_000 });
  const qty = lines.locator('input[data-testid^="kg-loss-qty-"]').first();
  await qty.fill('1.5');
  await expect(page.getByTestId('kg-loss-total-kg')).toContainText('1.50 KG');
  await expect(page.getByTestId('kg-loss-total-amount')).toContainText(/MAD [\d,]+\.\d\d/);
  // More than is there is refused before it is sent.
  await qty.fill('99999999');
  await expect(page.getByTestId('kg-loss-save')).toBeDisabled();
  await qty.fill('1.5');
  await page.getByTestId('kg-loss-reason').selectOption('DRYING');
  await page.getByTestId('kg-loss-save').click();
  await expect(page.getByText(/KG loss recorded: 1\.50 KG/)).toBeVisible({ timeout: 60_000 });

  const records = page.getByTestId('kg-loss-records');
  await expect(records).toContainText('Drying', { timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-records-total-kg')).toContainText(/1\.50? KG/);
  await expect(page.getByTestId('overview-lost-kg')).toContainText(/1\.50? KG/);
  await expect(page.getByTestId('overview-kg-loss-expense')).toContainText(/MAD/);
  // Received = Sold + Confirmed loss + Remaining, and the loss at its unit cost.
  await expect(page.getByTestId('kg-reconciliation-equation')).toContainText(/Received .* = Sold .* \+ Confirmed loss 1\.50? KG \+ Remaining/);
  await expect(page.getByTestId('reconciliation-loss-value')).toContainText(/1\.50? KG × MAD/);
  await page.screenshot({ path: 'test-results/evidence/kg-loss-shipment.png', fullPage: true });

  await page.goto('/reports/kg-loss?from=2000-01-01', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('kg-loss-report-total-kg')).toContainText(/1\.50? KG/, { timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-report-check')).toContainText(/The same as the Profit and Loss/);

  await page.goto('/reports/profit-loss?from=2000-01-01', { waitUntil: 'domcontentloaded' });
  const row = page.getByRole('link', { name: /Shipment Loss — 1\.50? KG/ }).first();
  await expect(row).toBeAttached({ timeout: 60_000 });
  await expect(row).toHaveAttribute('href', /\/reports\/kg-loss\?from=/);

  await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid^="kg-loss-edit-"]').first().click({ timeout: 60_000 });
  await page.getByTestId('kg-loss-edit-qty').fill('0.75');
  await page.getByTestId('kg-loss-edit-save').click();
  await expect(page.getByText(/corrected to 0\.75 KG/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('kg-loss-records-total-kg')).toContainText(/0\.75 KG/, { timeout: 60_000 });

  await page.locator('[data-testid^="kg-loss-delete-"]').first().click();
  await page.getByTestId('kg-loss-delete-reason').fill('Browser test');
  await page.getByTestId('kg-loss-delete-confirm').click();
  await expect(page.getByText(/back in stock and the entry reversed/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('overview-lost-kg')).toContainText(/Lost\s*0(\.0+)? KG/, { timeout: 60_000 });
  await expect(records).toContainText(/Deleted — Browser test/);
});

test('a partly sold, then fully cleared shipment reads the same on its page, the Profit and Loss and the reports', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  await page.goto('/purchases', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /E2E-PO-MA-1/ }).first().click({ timeout: 60_000 });
  await page.waitForURL(/\/purchases\/[^/]+$/, { timeout: 60_000 });
  await page.locator('a[href^="/shipments/"]').first().click({ timeout: 60_000 });
  await page.waitForURL(/\/shipments\/[^/]+/, { timeout: 60_000 });
  const shipmentUrl = page.url().split('#')[0];
  // The report's own shipment filter.
  await page.goto('/reports/profit-loss', { waitUntil: 'domcontentloaded' });
  const orderId = await page.locator('select[name="shipment"] option', { hasText: 'E2E-PO-MA-1' }).first().getAttribute('value', { timeout: 60_000 });

  /** The MAD and the USD figure in a cell, e.g. ["MAD 4,345.91", "USD 417.57"]. */
  const amounts = async (id: string) => ((await page.getByTestId(id).textContent()) ?? '').match(/-?\(?(MAD|USD) -?[\d,]+\.\d\d\)?/g) ?? [];
  const recordLoss = async (kg: string) => {
    await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('record-kg-loss').click({ timeout: 60_000 });
    await page.getByTestId('kg-loss-lines').locator('input[data-testid^="kg-loss-qty-"]').first().fill(kg);
    await page.getByTestId('kg-loss-reason').selectOption('DRYING');
    await page.getByTestId('kg-loss-save').click();
    await expect(page.getByText(/KG loss recorded/)).toBeVisible({ timeout: 60_000 });
    await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('overview-profit-value')).toBeVisible({ timeout: 60_000 });
  };
  const remaining = async () => {
    const text = (await page.getByTestId('kg-reconciliation-equation').textContent()) ?? '';
    return Number(text.match(/Remaining ([\d,.]+) KG/)![1].replace(/,/g, ''));
  };
  /** The shipment page against the P&L for that shipment: loss, total expenses and net profit, MAD and USD. */
  const compare = async (shot: string) => {
    const lossKg = ((await page.getByTestId('overview-lost-kg').textContent()) ?? '').match(/[\d,.]+ KG/)![0];
    const loss = (await amounts('overview-kg-loss-expense'))[0]!;
    const expenses = await amounts('overview-total-expenses');
    const net = await amounts('overview-profit-value');
    expect(expenses).toHaveLength(2);
    expect(net).toHaveLength(2);
    await expect(page.getByTestId('reconciliation-loss-value')).toContainText(loss);
    const note = ((await page.getByTestId('shared-rate-note').first().textContent()) ?? '').match(/1 USD = [\d.]+ MAD/)![0];
    await page.screenshot({ path: `test-results/evidence/${shot}-shipment.png`, fullPage: true });

    await page.goto(`/reports/profit-loss?shipment=${orderId}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('scoped-kg-loss')).toContainText(lossKg, { timeout: 60_000 });
    expect((await amounts('scoped-kg-loss'))[0]).toBe(loss);
    expect(await amounts('scoped-total-expenses')).toEqual(expenses);
    expect(await amounts('scoped-net')).toEqual(net);
    await page.screenshot({ path: `test-results/evidence/${shot}-pnl.png`, fullPage: true });

    for (const path of ['/reports/shipment-cost', '/reports/profit-loss', '/reports/profit-loss/shipments', '/dashboard']) {
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('main')).toContainText(path === '/dashboard' ? `Shared PO rate ${note.match(/[\d.]+(?= MAD)/)![0]}` : note, { timeout: 60_000 });
      if (path === '/reports/shipment-cost') await expect(page.getByRole('main')).toContainText('E2E-PO-MA-1');
    }
    console.log(`${shot}: loss ${lossKg} ${loss} · total expenses ${expenses.join(' / ')} · net ${net.join(' / ')} · ${note}`);
  };

  await recordLoss('1.5');
  await compare('partly-sold');
  await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
  await recordLoss(String(await remaining()));
  expect(await remaining()).toBe(0);
  await expect(page.getByTestId('overview-clearance')).toContainText('100% Cleared');
  await expect(page.getByTestId('overview-remaining-kg')).toContainText(/Remaining\s*0(\.00)? KG/);
  await compare('cleared');

  // Cleared: the P&L shows the shipment's whole fees, sold + lost KG, and no "difference" line.
  await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
  const used = ((await page.getByTestId('overview-used-expense').textContent()) ?? '').match(/MAD [\d,]+\.\d\d/)![0];
  await page.goto('/reports/profit-loss?from=2000-01-01', { waitUntil: 'domcontentloaded' });
  const fees = page.getByRole('button', { name: /^Shipment fees — coffee sold and lost$/ });
  await fees.click({ timeout: 60_000 });
  await expect(page.locator('main table tr', { hasText: 'E2E-PO-MA-1' }).filter({ hasText: /MAD/ }).first()).toContainText(used);
  await expect(page.getByRole('main')).not.toContainText(/difference between the books/i);
  await page.screenshot({ path: 'test-results/evidence/cleared-company-pnl.png', fullPage: true });
  await page.goto('/reports/profit-loss/shipments?from=2000-01-01', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('main table tr', { hasText: 'E2E-PO-MA-1' }).filter({ hasText: /MAD/ }).first()).toContainText(used, { timeout: 60_000 });
  await expect(page.getByRole('main')).not.toContainText(/difference between the books/i);
  console.log(`cleared: fees on the P&L = ${used}, the shipment's whole fees`);

  // Put back as it was for the specs after this one.
  await page.goto(shipmentUrl, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 2; i++) {
    await page.locator('[data-testid^="kg-loss-delete-"]').first().click({ timeout: 60_000 });
    await page.getByTestId('kg-loss-delete-reason').fill('Browser test');
    await page.getByTestId('kg-loss-delete-confirm').click();
    await expect(page.getByTestId('kg-loss-delete-confirm')).toHaveCount(0, { timeout: 60_000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('overview-lost-kg')).toBeVisible({ timeout: 60_000 });
  }
  await expect(page.getByTestId('overview-lost-kg')).toContainText(/Lost\s*0(\.0+)? KG/);
});
