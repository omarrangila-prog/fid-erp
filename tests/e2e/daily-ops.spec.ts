import { test, expect, type Locator, type Page } from '@playwright/test';
import { chooseCompany } from './settle';

/**
 * The journeys that have been failing in production most days: Save on a
 * master, Add Customer from an invoice, Delete on the sales list, Record
 * Payment, a journal in USD or MAD, an unpaid expense, a new expense category.
 *
 * Runs against the fixture trade in TEST_DATABASE_URL, never the live books.
 */

const ADMIN_PIN = process.env.ADMIN_PIN;

test.skip(!ADMIN_PIN, 'Set ADMIN_PIN to run the daily operations suite.');
test.describe.configure({ mode: 'serial' });

async function signInToMorocco(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  for (const digit of (ADMIN_PIN ?? '').split('')) {
    await page.getByRole('button', { name: digit, exact: true }).click();
  }
  await page.waitForURL(/\/(dashboard|select-company)/, { waitUntil: 'domcontentloaded' });

  if (page.url().includes('select-company')) {
    await chooseCompany(page, /FID Trading International SARL/);
    await page.waitForURL(/\/dashboard/, { waitUntil: 'domcontentloaded' });
    return;
  }

  const switcher = page.getByRole('button', { name: /FID Trading/ }).first();
  if (await switcher.count()) {
    const label = (await switcher.textContent()) ?? '';
    if (!/International SARL/.test(label)) {
      await switcher.click();
      await page.getByRole('menuitem', { name: /FID Trading International SARL/ }).click();
      await expect(page.getByRole('button', { name: /International SARL/ })).toBeVisible({ timeout: 30_000 });
    }
  }
}

function unique(prefix: string) {
  return `${prefix} ${Date.now().toString(36).toUpperCase()}`;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInToMorocco(page);
});


/**
 * Open a picker and choose its first entry. A picker opened while the one
 * before it is still settling can close again under the click — focus
 * returns to the field just chosen — so it is reopened rather than waited on.
 */
async function chooseFirst(page: Page, combobox: Locator, text?: string) {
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

test('Customer Save adds the name to the list', async ({ page }) => {
  const name = unique('Daily Roasters');
  await page.goto('/customers?new=1', { waitUntil: 'domcontentloaded' });
  await page.getByLabel(/customer name/i).fill(name);
  await page.getByRole('button', { name: /^create customer$/i }).click();
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 20_000 });
});

test('Supplier Save adds the name to the list', async ({ page }) => {
  const name = unique('Daily Fazenda');
  await page.goto('/vendors?new=1', { waitUntil: 'domcontentloaded' });
  await page.getByLabel(/supplier name/i).fill(name);
  await page.getByRole('button', { name: /^save|^create/i }).first().click();
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 20_000 });
});

test('Add Customer from the invoice is selected immediately', async ({ page }) => {
  const name = unique('Invoice Walk-in');
  await page.goto('/sales/new', { waitUntil: 'domcontentloaded' });

  await page.getByRole('button', { name: /^Add Customer$/ }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading', { name: /^Add Customer$/ })).toBeVisible();
  await sheet.getByLabel(/customer name/i).fill(name);
  await sheet.getByRole('button', { name: /^Save$/ }).click();

  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByRole('main')).toContainText(name);
});

test('the sales list keeps Cancel / Delete on an Actions menu', async ({ page }) => {
  await page.goto('/sales', { waitUntil: 'domcontentloaded' });
  // The list prints the number the way people say it — "INV 1" — not the
  // system's own FID-MA-SI-000001.
  const row = page.getByRole('row').filter({ hasText: /INV\s*\d+/ }).first();

  // View and Edit are on the row itself; anything destructive is one deliberate
  // click further in, behind the shared row-actions menu.
  await expect(row.getByRole('link', { name: /^View$/ })).toBeVisible();

  const actions = row.getByRole('button', { name: /more actions/i });
  await expect(actions).toBeVisible();
  await actions.click();
  await expect(page.getByRole('menuitem', { name: /cancel|delete/i }).first()).toBeVisible();
});

test('a posted credit invoice can be deleted from the invoice page, and leaves every list', async ({ page }) => {
  test.setTimeout(180_000);
  const name = unique('Delete-me Roasters');

  await page.goto('/sales/new', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^Add Customer$/ }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel(/customer name/i).fill(name);
  await sheet.getByRole('button', { name: /^Save$/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });

  const form = page.getByRole('main');
  const warehouse = form.getByLabel('Warehouse on item 1', { exact: true });
  const options = await warehouse.locator('option').count();
  if (options <= 1) {
    test.skip(true, 'No warehouse holds sellable stock in this company.');
    return;
  }
  await warehouse.selectOption({ index: 1 });

  await chooseFirst(page, form.getByRole('combobox', { name: /Coffee on item 1/ }));
  await form.getByLabel(/Batch on item 1/).selectOption({ index: 1 });

  const quantity = form.getByRole('textbox', { name: /^Quantity/ }).first();
  const price = form.getByRole('textbox', { name: /Price/ }).first();
  await quantity.fill('60');
  await price.fill('6.00');
  await expect(quantity).toHaveValue('60');
  await expect(price).toHaveValue('6.00');

  await form.getByRole('button', { name: /^Save invoice$/ }).click();
  await page.waitForURL(/\/sales\/(?!new)[\w-]+$/, { waitUntil: 'domcontentloaded', timeout: 40_000 });
  await expect(page.getByRole('heading', { name: /this page could|something went wrong/i })).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText(/does not balance|does not match/i);

  const invoiceUrl = page.url();
  const invoiceNumber = (await page.getByRole('heading', { name: /INV\s*\d+/ }).first().textContent()) ?? '';
  await page.getByRole('button', { name: /^Delete invoice$/ }).click();
  const confirm = page.getByRole('dialog');
  await confirm.getByLabel(/why is this invoice being deleted/i).fill('Entered in error during daily test');
  await confirm.getByRole('button', { name: /^Delete invoice$/ }).click();
  await page.waitForURL(/\/sales\/?$/, { waitUntil: 'domcontentloaded', timeout: 40_000 });
  await expect(page.getByRole('heading', { name: /Sales/i }).first()).toBeVisible();

  // Gone from the list, and the word "reversed" appears nowhere.
  const list = page.getByRole('main');
  await expect(list.getByRole('table').or(list.getByText(/no invoices/i)).first()).toBeVisible({ timeout: 30_000 });
  if (invoiceNumber) await expect(list).not.toContainText(invoiceNumber);
  await expect(list).not.toContainText(/reversed/i);

  // Opened by its old link it still resolves, and says deleted — never reversed.
  await page.goto(invoiceUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: /this page could|something went wrong|not found/i })).toHaveCount(0);
  await expect(page.getByRole('main')).toContainText(/deleted/i);
  await expect(page.getByRole('main')).not.toContainText(/reversed/i);
});

test('Record Payment opens from an outstanding invoice', async ({ page }) => {
  await page.goto('/finance/receivables', { waitUntil: 'domcontentloaded' });
  const invoiceLink = page.getByRole('main').getByRole('link', { name: /INV|FID-/ }).first();
  if ((await invoiceLink.count()) === 0) {
    test.skip(true, 'Nothing is outstanding in this company.');
    return;
  }
  await invoiceLink.click();
  await page.waitForURL(/\/sales\/[\w-]+$/, { waitUntil: 'domcontentloaded' });
  // The invoice's own button, not the menu item of the same name.
  await page.getByRole('main').getByRole('link', { name: /Receive Payment/i }).first().click();
  await page.waitForURL(/\/finance\/receipts\/new/, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('main').getByLabel(/amount/i).first()).toBeEditable();
  await expect(page.getByRole('heading', { name: /this page could|something went wrong/i })).toHaveCount(0);
});

test('a posted receipt is corrected under its own number, not deleted and retyped', async ({ page }) => {
  await page.goto('/finance/receipts', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => undefined);

  // A receipt whose cheque has already been banked keeps its cheque fields;
  // this walks the ordinary case, where the money went straight to an account.
  const posted = page
    .locator('main table tbody tr')
    .filter({ hasText: /Posted/i })
    .filter({ hasNotText: /Cheque/i })
    .first();
  if ((await posted.count()) === 0) {
    test.skip(true, 'No posted receipt in this company.');
    return;
  }
  await posted.getByRole('link', { name: /view|open/i }).first().click().catch(async () => {
    await posted.click();
  });
  await page.waitForURL(/\/finance\/receipts\/[\w-]+$/, { waitUntil: 'domcontentloaded' });
  const receiptUrl = page.url();

  // Edit is offered on a posted receipt, and says what saving will do.
  await page.getByRole('link', { name: /^Edit$/ }).first().click();
  await page.waitForURL(/\/edit$/, { waitUntil: 'domcontentloaded' });
  const main = page.getByRole('main');
  await expect(main).toContainText(/takes the old posting back out of the books/i, { timeout: 20_000 });

  // The voucher opens with its own figures in it, not an empty form.
  const amount = main.getByLabel(/amount received/i).first();
  await expect(amount).toBeVisible({ timeout: 20_000 });
  const before = await amount.inputValue();
  expect(Number(before.replace(/,/g, ''))).toBeGreaterThan(0);

  // One press corrects it: there is no "save as a draft" for something posted.
  await expect(page.getByRole('button', { name: /Save the correction/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Save draft/i })).toHaveCount(0);

  await page.getByRole('button', { name: /Save the correction/i }).click();
  await page.waitForURL(/\/finance\/receipts\/[\w-]+$/, { timeout: 60_000 });
  expect(page.url()).toBe(receiptUrl);

  /*
   * Same receipt, same page, still posted — and the journal underneath lists
   * the one entry that stands now, and says an earlier version was taken back.
   */
  const after = page.getByRole('main');
  await expect(after).toContainText(/Posted/i, { timeout: 20_000 });
  await expect(page.getByTestId('hidden-corrections')).toContainText(/posted and taken back/i);
  const entries = (await after.innerText()).match(/Receipt PAY \d+/g) ?? [];
  expect(entries.length, 'the entry that stands').toBe(1);
  console.log('  receipt: corrected in place, still posted, the journal lists the entry that stands');
});

test('the invoice standing cards filter the list to the invoices behind them', async ({ page }) => {
  await page.goto('/sales', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => undefined);

  const standing = page.getByTestId('invoice-standing');
  await expect(standing).toBeVisible({ timeout: 30_000 });

  // Two cards, each a figure and how many invoices are behind it: Unpaid
  // (part-paid included) and Paid. There is no Partially Paid card.
  const summary = (await standing.innerText()).replace(/\s+/g, ' ');
  expect(summary).toMatch(/Paid/);
  expect(summary).toMatch(/Unpaid/);
  expect(summary).not.toMatch(/Partially Paid/);
  expect(summary).toMatch(/USD [\d,]+\.\d{2}/);
  console.log(`  standing: ${summary.slice(0, 140)}`);
  // Total sold = Paid (every payment received, part payments included) + Unpaid (client, 9 Dec).
  const usdOf = async (id: string) => Number(((await page.getByTestId(id).innerText()).match(/USD ([\d,]+\.\d{2})/) ?? ['', '0'])[1].replace(/,/g, ''));
  const [totalUsd, paidUsd, unpaidUsd] = [await usdOf('invoice-standing-total'), await usdOf('invoice-standing-paid'), await usdOf('invoice-standing-unpaid')];
  expect(Math.abs(totalUsd - paidUsd - unpaidUsd)).toBeLessThan(0.02);
  // Morocco: the cards lead with dirhams, the dollars under them (client, 9 Dec); they add up too.
  const madOf = async (id: string) => Number(((await page.getByTestId(id).innerText()).match(/MAD ([\d,]+\.\d{2})/) ?? ['', 'NaN'])[1].replace(/,/g, ''));
  const [totalMad, paidMad, unpaidMad] = [await madOf('invoice-standing-total'), await madOf('invoice-standing-paid'), await madOf('invoice-standing-unpaid')];
  expect(Math.abs(totalMad - paidMad - unpaidMad)).toBeLessThan(0.05);

  const rowsBefore = await page.locator('main table tbody tr').count();

  // Clicking one shows only those invoices, and says so.
  const unpaid = page.getByTestId('invoice-standing-unpaid');
  const unpaidCount = Number(((await unpaid.innerText()).match(/(\d+) invoices?/) ?? ['', '0'])[1]);
  await unpaid.click();
  await expect(page.getByTestId('invoice-standing-active')).toBeVisible({ timeout: 15_000 });

  await expect(page.getByTestId('invoice-standing-active')).toContainText(/partially paid included/);
  if (unpaidCount > 0) {
    const shown = page.locator('main table tbody tr');
    await expect(shown).toHaveCount(unpaidCount, { timeout: 15_000 });
    // And every one of them still owes money: nothing received, or part of it.
    for (const row of await shown.allInnerTexts()) expect(row).toMatch(/Unpaid|Partially Paid/);
    console.log(`  unpaid card: ${unpaidCount} invoices, unpaid and partly paid, and the list shows exactly those`);
  }

  // Clicking it again puts every invoice back.
  await unpaid.click();
  await expect(page.getByTestId('invoice-standing-active')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('main table tbody tr')).toHaveCount(rowsBefore, { timeout: 15_000 });

  // Payment status is All, Unpaid or Paid — nothing else — and is the same
  // choice as the cards.
  const select = page.getByTestId('payment-status-filter');
  await expect(select.locator('option')).toHaveText(['All', 'Unpaid', 'Paid']);
  await select.selectOption('paid');
  await expect(page.getByTestId('invoice-standing-paid')).toHaveAttribute('aria-pressed', 'true');
  for (const row of await page.locator('main table tbody tr').allInnerTexts()) {
    if (/no invoices|nothing/i.test(row)) continue;
    expect(row).not.toMatch(/Unpaid|Partially Paid/);
  }
  await select.selectOption('');
  await expect(page.getByTestId('invoice-standing-active')).toHaveCount(0, { timeout: 15_000 });

  // An older part-paid link opens Unpaid: there is no part-paid list of its own.
  await page.goto('/sales?standing=PARTIAL', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('invoice-standing-active')).toContainText(/are unpaid/i, { timeout: 30_000 });
  await expect(page.getByTestId('payment-status-filter')).toHaveValue('unpaid');
});

test('the journal can add an account without leaving the voucher', async ({ page }) => {
  await page.goto('/accounting/journal/new', { waitUntil: 'domcontentloaded' });
  // The journal opens on the guided list now; the ledger form is behind it.
  await page.getByRole('button', { name: /advanced journal entry/i }).click();
  // "+ Add New Account" is the first row of the account list, which is the one
  // way in now that the duplicate button beside each line is gone.
  await page.getByRole('combobox', { name: /line 1 account/i }).click();
  await page
    .getByRole('dialog')
    .filter({ has: page.getByPlaceholder('Search…') })
    .getByRole('button', { name: /Add New Account/i })
    .click();
  const dialog = page.getByRole('dialog').filter({ hasNot: page.getByPlaceholder('Search…') });
  await expect(dialog.getByRole('heading', { name: /Add New Account/i })).toBeVisible();
  await expect(dialog.getByLabel(/account name/i)).toBeEditable();
  await dialog.getByLabel(/account name/i).fill(`Daily Ahmed ${Date.now().toString(36)}`);
  await expect(dialog.getByLabel(/account type/i)).toHaveValue('PERSONAL');
  await dialog.getByRole('button', { name: /^Save$/ }).click();
  await expect(dialog).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByRole('main')).toContainText(/Ahmed/i);
});

test('the journal offers USD and MAD and posts a balanced USD voucher', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/accounting/journal/new', { waitUntil: 'domcontentloaded' });
  // The journal opens on the guided list now; the ledger form is behind it.
  await page.getByRole('button', { name: /advanced journal entry/i }).click();

  const currency = page.getByLabel(/^Currency/);
  await expect(currency.locator('option[value="USD"]')).toHaveCount(1);
  await expect(currency.locator('option[value="MAD"]')).toHaveCount(1);
  await currency.selectOption('USD');

  await page.locator('#jv-description').fill('Daily ops USD opening');
  await page.locator('#jv-reference').fill('BANK ADVICE 4471');

  // Named accounts, not "whatever is first in the list": the first entries are
  // cash and bank drawers, and a drawer holds one currency only — a USD amount
  // cannot be recorded through the MAD till, so the form will not offer it.
  await page.getByRole('combobox', { name: /line 1 account/i }).click();
  await page.getByRole('listbox').getByRole('option', { name: /Freight and Logistics/i }).first().click();
  await page.getByLabel(/line 1 amount/i).fill('25');
  await page.getByRole('combobox', { name: /line 2 account/i }).click();
  await page.getByRole('listbox').getByRole('option', { name: /Ocean Freight/i }).first().click();
  await page.getByLabel(/line 2 amount/i).fill('25');
  await expect(page.getByText(/^balanced$/i)).toBeVisible();

  await page.getByRole('button', { name: /post entry/i }).click();
  await page.waitForURL(/\/reports\/journal/, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await expect(page.getByRole('main')).toContainText(/Daily ops USD opening/);
  // The client's own reference is kept and shown beside the memo.
  const row = page.getByRole('row').filter({ hasText: 'Daily ops USD opening' }).first();
  await expect(row).toContainText('BANK ADVICE 4471');
});

test('a posted voucher is corrected: the old entry leaves the books, the new one stands', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/reports/journal', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => undefined);

  const row = page.getByRole('row').filter({ hasText: 'Daily ops USD opening' }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText('25.00');

  // Edit is offered on a hand-raised voucher, and opens it with its own lines.
  const edit = row.getByRole('link', { name: /^Edit$/ }).first();
  await expect(edit).toBeVisible({ timeout: 20_000 });
  await edit.click();
  await page.waitForURL(/\/accounting\/journal\/[\w-]+\/edit/, { timeout: 30_000 });

  const main = page.getByRole('main');
  await expect(main).toContainText(/takes the entry this replaces back out of the books/i, { timeout: 20_000 });
  await expect(page.locator('#jv-description')).toHaveValue('Daily ops USD opening');
  await expect(page.getByLabel(/line 1 amount/i)).toHaveValue(/25/);

  // Correct both sides and save.
  await page.locator('#jv-description').fill('Daily ops USD opening — corrected to 40');
  await page.getByLabel(/line 1 amount/i).fill('40');
  await page.getByLabel(/line 2 amount/i).fill('40');
  await expect(page.getByText(/^balanced$/i)).toBeVisible();
  await page.getByRole('button', { name: /post entry|save/i }).first().click();
  await page.waitForURL(/\/reports\/journal/, { timeout: 60_000 });

  // The corrected voucher stands.
  const corrected = page.getByRole('row').filter({ hasText: 'corrected to 40' }).first();
  await expect(corrected).toBeVisible({ timeout: 30_000 });
  await expect(corrected).toContainText('40.00');

  /*
   * And the voucher it replaced has left the books: the journal lists live
   * entries only, so the 25 is gone from it — as it is from every ledger and
   * total — while both it and its reversal stay readable on the entry itself.
   */
  await expect(page.getByRole('row').filter({ hasText: 'Daily ops USD opening' })).toHaveCount(1);
  const listed = (await page.getByRole('main').innerText()).replace(/\s+/g, ' ');
  expect(listed).toContain('corrected to 40');
  console.log('  voucher: corrected to 40, and the 25 no longer counts anywhere');
});

test('an unpaid expense does not ask Paid from, and a category can be added on the voucher', async ({ page }) => {
  await page.goto('/finance/expenses/new', { waitUntil: 'domcontentloaded' });
  const form = page.getByRole('main');

  await expect(form.getByText(/^Unpaid$/)).toBeVisible();

  await form.getByRole('button', { name: /Add New Category/i }).click();
  const dialog = page.getByRole('dialog');
  const category = unique('Daily fumigation');
  await dialog.getByLabel(/category name/i).fill(category);
  await dialog.getByRole('button', { name: /^Save$/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
  await expect(form).toContainText(category);
});

test('the customer ledger has separate USD and MAD tabs', async ({ page }) => {
  await page.goto('/ledgers/customers', { waitUntil: 'domcontentloaded' });
  const first = page.locator('main a[href^="/ledgers/customers/"]').first();
  await first.waitFor({ timeout: 20_000 }).catch(() => undefined);
  if ((await first.count()) === 0) {
    test.skip(true, 'No customers in this company.');
    return;
  }
  await first.click();
  await page.waitForURL(/\/ledgers\/customers\/[\w-]+/, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('link', { name: /^USD$/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /^MAD$/ })).toBeVisible();
  await expect(page.getByRole('main')).toContainText(/never mixed|never added together/i);
});

test('an item shows stock by warehouse', async ({ page }) => {
  await page.goto('/items', { waitUntil: 'domcontentloaded' });
  const item = page.locator('main a[href^="/items/"]:not([href$="/new"])').first();
  if ((await item.count()) === 0) {
    test.skip(true, 'No items in this company.');
    return;
  }
  await item.click();
  await page.waitForURL(/\/items\/[\w-]+/, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: /stock by warehouse/i })).toBeVisible();
});

test('a plain MAD 7,400 shipment expense does not become 8,880', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/finance/expenses/new', { waitUntil: 'domcontentloaded' });
  // Let the form hydrate before opening its pickers (an option list opened
  // mid-hydration is re-rendered under the click).
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const form = page.getByRole('main');

  await chooseFirst(page, form.getByRole('combobox', { name: /contract \/ shipment/i }), 'E2E-PO-MA-1');

  await chooseFirst(page, form.getByRole('combobox', { name: /^category/i }));

  await form.getByLabel(/expense date/i).fill('2026-07-28');
  await form.locator('label').filter({ hasText: /already paid from cash/i }).click();
  await form.getByLabel(/^Amount/).fill('7400');
  // The rate is not typed: it is the shipment's purchase-order rate, 9.85.
  await form.getByLabel(/^Memo/).fill('Transport 7400 integrity');

  const tax = form.locator('#expenseTax');
  if (await tax.count()) {
    await expect(tax).toHaveValue('');
  }

  await expect(form).toContainText(/USD 751\.27/);

  await form.getByRole('button', { name: /save and post/i }).click();
  await page.waitForURL(/\/finance\/expenses\/(?!new)[\w-]+/, { waitUntil: 'domcontentloaded', timeout: 40_000 });

  const expenseUrl = page.url();
  const main = page.getByRole('main');
  await expect(main).toContainText(/MAD 7,400/);
  await expect(main).toContainText(/USD 751\.27/);
  await expect(main).toContainText(/9\.85/);
  await expect(main).not.toContainText(/8,880/);
  await expect(main).not.toContainText(/Cash moved 20% more/);

  await page.goto('/shipments', { waitUntil: 'domcontentloaded' });
  // Costing is one of the actions the shared row pattern keeps in plain sight,
  // next to View, rather than hiding behind the overflow menu.
  await page.getByRole('row').filter({ hasText: 'E2E-PO-MA-1' }).getByRole('link', { name: /^Costing$/i }).first().click();
  const costing = page.locator('#costing');
  await expect(costing).toContainText(/7,400/);
  await expect(costing).not.toContainText(/8,880/);
  await expect(costing.getByRole('columnheader', { name: 'Category', exact: true })).toBeVisible();
  await expect(costing.getByRole('columnheader', { name: /FX Rate/i })).toBeVisible();
  await expect(costing.getByRole('columnheader', { name: /USD Equivalent/i })).toBeVisible();
  await expect(costing.getByTestId('shipment-expense-row').filter({ hasText: '7,400' })).toHaveCount(1);

  await page.goto('/finance/cash-bank', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Cash in Hand(?! \(USD\))/ }).first().click();
  await expect(page.getByRole('heading', { name: /Cash in Hand/ })).toBeVisible();
  const cashBook = page.getByRole('main');
  await expect(cashBook).toContainText(/7,400/);
  await expect(cashBook).not.toContainText(/8,880/);
  await expect(cashBook).toContainText(/MAD/);

  await page.getByRole('link', { name: /view general ledger/i }).click();
  await page.waitForURL(/\/reports\/general-ledger/, { waitUntil: 'domcontentloaded' });
  const ledger = page.getByRole('main');
  await expect(ledger).toContainText(/MAD lines only, in MAD/);
  await expect(ledger).not.toContainText(/USD lines only, in USD/);
  await expect(ledger).toContainText(/7,400/);
  await expect(ledger).not.toContainText(/8,880/);

  await page.goto('/accounting/chart', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Cash in Hand \(MAD\)/ }).first().click();
  await page.waitForURL(/\/reports\/general-ledger/, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('main')).toContainText(/MAD lines only, in MAD/);
  await expect(page.getByRole('main')).not.toContainText(/USD lines only, in USD/);
  await expect(page.getByRole('main')).toContainText(/7,400/);

  await page.goto('/finance/expenses/new', { waitUntil: 'domcontentloaded' });
  const next = page.getByRole('main');
  await chooseFirst(page, next.getByRole('combobox', { name: /contract \/ shipment/i }), 'E2E-PO-MA-1');
  await chooseFirst(page, next.getByRole('combobox', { name: /^category/i }));
  await next.getByLabel(/expense date/i).fill('2026-07-29');
  await next.locator('label').filter({ hasText: /already paid from cash/i }).click();
  await next.getByLabel(/^Amount/).fill('1000');
  await next.getByLabel(/^Memo/).fill('Second expense after 7400');
  await next.getByRole('button', { name: /save and post/i }).click();
  await page.waitForURL(/\/finance\/expenses\/(?!new)[\w-]+/, { waitUntil: 'domcontentloaded', timeout: 40_000 });
  await expect(page.getByRole('main')).toContainText(/MAD 1,000/);
  await expect(page.getByRole('main')).not.toContainText(/1,200/);

  await page.goto('/finance/cash-bank', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: /Cash in Hand(?! \(USD\))/ }).first().click();
  await expect(page.getByRole('main')).toContainText(/1,000/);
  await expect(page.getByRole('main')).not.toContainText(/1,200/);

  await page.goto(expenseUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('main')).toContainText(/MAD 7,400/);
});
