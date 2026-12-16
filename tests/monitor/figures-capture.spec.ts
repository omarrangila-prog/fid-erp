import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/*
 * READ-ONLY. Opens the screens that state sales and cost of goods sold and
 * saves what each one shows (text + full-page screenshot), so the figures can
 * be compared screen against screen. Clicks nothing that writes.
 *
 *   MONITOR_BASE_URL=… MONITOR_COMPANY='FID Trading International SARL' FIGURES_OUT=/dir \
 *     npx playwright test -c playwright.monitor.config.ts tests/monitor/figures-capture.spec.ts
 */
const ADMIN_PIN = process.env.ADMIN_PIN;
const COMPANY = process.env.MONITOR_COMPANY ?? 'FID Trading International SARL';
const OUT = process.env.FIGURES_OUT ?? 'test-results/figures';
const ALL = 'from=2020-01-01&to=2026-12-31';

test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run the monitor.');

const SCREENS = [
  ['dashboard', '/dashboard'],
  ['sales-list', '/sales'],
  ['receivables', '/finance/receivables'],
  ['customer-ledger', '/ledgers/customers'],
  ['profit-loss', `/reports/profit-loss?${ALL}`],
  ['cogs', `/reports/cogs?${ALL}`],
  ['sales-register', `/reports/sales?${ALL}`],
  ['sales-by', `/reports/sales-by?${ALL}`],
  ['profitability', '/profitability'],
  ['business-overview', '/reports/business-overview'],
  ['analytics', '/reports/analytics'],
  ['shipments', '/shipments'],
] as const;

async function signIn(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  const keypad = page.getByRole('button', { name: '1', exact: true });
  await expect(keypad).toBeVisible({ timeout: 60_000 });
  for (const digit of (ADMIN_PIN ?? '').split('')) await page.getByRole('button', { name: digit, exact: true }).first().click();
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  if (page.url().includes('select-company')) {
    await page.getByRole('button', { name: new RegExp(COMPANY, 'i') }).first().click();
    await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    return;
  }
  const switcher = page.getByRole('button', { name: /FID / }).first();
  const label = (await switcher.textContent()) ?? '';
  if (!new RegExp(COMPANY, 'i').test(label)) {
    await switcher.click();
    await page.getByRole('menuitem', { name: new RegExp(COMPANY, 'i') }).click();
    await page.waitForLoadState('networkidle');
  }
}

test('capture the sales and COGS figures each screen shows', async ({ page }) => {
  test.setTimeout(15 * 60_000);
  fs.mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page);
  for (const [name, url] of SCREENS) {
    await page.waitForTimeout(1500);
    await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 });
    await page.waitForTimeout(800);
    fs.writeFileSync(path.join(OUT, `${name}.txt`), await page.locator('main').first().innerText().catch(() => page.locator('body').innerText()));
    await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
    console.log('captured', name);
  }
});
