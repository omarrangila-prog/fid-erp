import { test, expect, type Page } from '@playwright/test';
import { chooseCompany } from './settle';

/**
 * Warehouse rent as the client lives it (30 Dec): the bill comes, nothing is
 * paid, and the balance sheet owes the warehouse by name; the money leaves
 * later and only what is owed falls. Money sent before its bill says so and
 * leads to the bill.
 */

const ADMIN_PIN = process.env.ADMIN_PIN;
const RUN = Date.now().toString(36).slice(-5);
const LEDGER = `AA IPSEN ${RUN}`;

test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run this suite.');
test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);

async function signIn(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  for (const digit of (ADMIN_PIN ?? '').split('')) {
    await page.getByRole('button', { name: digit, exact: true }).first().click();
  }
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded' });
  if (!page.url().includes('select-company')) await page.goto('/select-company', { waitUntil: 'domcontentloaded' });
  await chooseCompany(page, /FID Trading International SARL/);
  await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded' });
}

async function choose(page: Page, field: string, text: string) {
  await page.locator(field).click();
  await page.keyboard.type(text, { delay: 20 });
  await page.getByRole('listbox').getByRole('option').filter({ hasText: text }).first().click();
}

/** Opens an account from the picker of the journal entry form. */
async function addAccount(page: Page, field: string, name: string, kind: string) {
  await page.locator(field).click();
  // The picker still holds the last search.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(name, { delay: 20 });
  await page.getByRole('button', { name: /\+ Add Account/ }).click();
  const dialog = page.getByRole('dialog').filter({ hasNot: page.getByPlaceholder('Search…') });
  await dialog.locator('#newAccountKind').selectOption(kind);
  await dialog.getByRole('button', { name: /^Save$/ }).click();
  await expect(dialog).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator(field)).toContainText(name);
}

async function openJournal(page: Page, query = '') {
  await page.goto(`/accounting/journal/new${query}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('simple-entry')).toBeVisible({ timeout: 45_000 });
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
});

test('a journal bill to pay later is owed to the warehouse without being told to whom', async ({ page }) => {
  await openJournal(page);
  await page.getByLabel('Transaction type').selectOption({ label: 'Money paid' });
  await addAccount(page, '#ge-debit', LEDGER, 'OTHER_LIABILITY');
  await addAccount(page, '#ge-debit', `${LEDGER} Rent`, 'EXPENSE');
  // The rent itself was picked as if it were being paid: not paid yet makes it a bill.
  await page.getByTestId('ge-billed-on').getByRole('button', { name: 'Not paid yet' }).click();
  await expect(page.getByLabel('Transaction type')).toHaveValue('BILL');
  await expect(page.locator('#ge-credit')).toContainText('IPSEN');

  await openJournal(page);
  await page.getByLabel('Transaction type').selectOption({ label: 'Bill to pay later' });
  await choose(page, '#ge-debit', `${LEDGER} Rent`);
  await expect(page.locator('#ge-credit')).toContainText('IPSEN');
});

test('a month billed and not paid is owed on the balance sheet, and paying it later clears it', async ({ page }) => {
  await page.goto('/purchases/rent/new', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.getByTestId('rent-vendor').selectOption({ label: LEDGER });
  await page.getByTestId('rent-month').fill('2026-11');
  await page.getByTestId('rent-bill-date').fill('2026-11-30');
  await page.getByTestId('rent-amount').fill('100000');
  await page.getByTestId('rent-save').click();
  await page.waitForURL(/\/purchases\/rent\?ledger=/, { timeout: 60_000 });
  await expect(page.getByTestId('rent-balance')).toContainText('MAD 100,000.00');
  await expect(page.getByTestId('rent-row')).toContainText(/November 2026[\s\S]*Unpaid/);
  const rent = page.url();

  await page.goto('/reports/balance-sheet', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('main')).toContainText(new RegExp(`${LEDGER}[\\s\\S]*MAD 100,000\\.00`), { timeout: 45_000 });

  await page.goto(rent, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('rent-pay-ledger').click();
  await page.waitForURL(/\/accounting\/journal\/new\?pay=/);
  await expect(page.locator('#ge-debit')).toContainText(LEDGER, { timeout: 45_000 });
  await expect(page.locator('#ge-amount')).toHaveValue(/100,?000(\.00)?/);
  await choose(page, '#ge-credit', 'Cash');
  await expect(page.getByTestId('ge-owed')).toContainText('MAD 100,000.00');
  await page.getByTestId('post-entry').click();
  await page.waitForURL(/\/purchases\/rent\?ledger=/, { timeout: 60_000 });
  await expect(page.getByTestId('rent-balance')).toContainText('MAD 0.00', { timeout: 45_000 });
  await expect(page.getByTestId('rent-row')).toContainText('Paid');
});

test('money sent before its bill says so, and the bill settles it', async ({ page }) => {
  await openJournal(page);
  await page.getByLabel('Transaction type').selectOption({ label: 'Money paid' });
  await choose(page, '#ge-debit', LEDGER);
  await choose(page, '#ge-credit', 'Cash');
  await page.locator('#ge-amount').fill('300');
  await expect(page.getByTestId('ge-owed')).toContainText('Nothing is owed');
  await page.locator('#ge-memo').fill(`Rent sent early ${RUN}`);
  await page.getByTestId('post-entry').click();
  await page.waitForURL(/\/purchases\/rent\?ledger=/, { timeout: 60_000 });
  const ahead = page.getByTestId('rent-ahead');
  await expect(ahead).toContainText('MAD 300.00', { timeout: 45_000 });
  await ahead.getByRole('link', { name: 'Enter the bill' }).click();
  await page.waitForURL(/\/purchases\/rent\/new/);
  await expect(page.getByTestId('rent-amount')).toHaveValue('300.00', { timeout: 45_000 });
  await page.getByTestId('rent-month').fill('2026-10');
  await page.getByTestId('rent-save').click();
  await page.waitForURL(/\/purchases\/rent\?ledger=/, { timeout: 60_000 });
  await expect(page.getByTestId('rent-ahead')).toHaveCount(0);
  await expect(page.getByTestId('rent-balance')).toContainText('MAD 0.00', { timeout: 45_000 });
});

test('an unpaid expense for the warehouse is owed to its ledger by itself', async ({ page }) => {
  const open = async () => {
    await page.goto('/finance/expenses/new', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.locator('label').filter({ hasText: /running the business/i }).click();
  };
  await open();
  await page.getByRole('button', { name: 'Add New Category' }).click();
  await page.locator('#newCategoryName').fill(`${LEDGER} Loading`);
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#newCategoryName')).toHaveCount(0, { timeout: 20_000 });

  await open();
  await choose(page, '#expenseCategory', `${LEDGER} Loading`);
  await expect(page.locator('#expensePayee')).toContainText('IPSEN');
});

test('on a narrow phone the company button leaves the FID badge whole', async ({ page }) => {
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    const badge = (await page.locator('header').getByText('FID', { exact: true }).boundingBox())!;
    const company = (await page.locator('header').getByRole('button', { name: /FID Trading/ }).boundingBox())!;
    expect(company.x, `${width}px`).toBeGreaterThanOrEqual(badge.x + badge.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});
