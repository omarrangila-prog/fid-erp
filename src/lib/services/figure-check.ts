import { prisma } from '@/lib/db';
import { Decimal, dec, toMoney } from '@/lib/money';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { getConsolidatedPoRate, getReportUsdRate } from '@/lib/services/management-fx';
import { getCompanyProfitSummary, getCogsReport, getShipmentProfitability } from '@/lib/services/profitability';
import { getProfitAndLoss, getSalesRegister, getSalesBy } from '@/lib/services/reports';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
import { getReceivables, getCustomerReceivablesSummary } from '@/lib/services/receivables';
import { getInventoryValuation } from '@/lib/services/stock';

/**
 * "Check the numbers" (client, 16 Dec): each headline figure as every screen
 * that shows it states it, side by side, with the arithmetic behind it laid
 * out so the owner can add it up on a calculator. Every value comes from the
 * very service the screen itself calls — never a second formula — so a
 * difference here is a difference on screen. Read-only.
 *
 * Period: since the books started, as the dashboard shows it.
 */

export type FigureKey = 'sales' | 'cogs' | 'gross' | 'net' | 'receivables' | 'stock';

export type ScreenFigure = { screen: string; href: string; local: Decimal };

export type BreakdownRow = { label: string; sublabel?: string; href?: string; local: Decimal; extra?: Decimal };

export type FigureCheck = {
  key: FigureKey;
  label: string;
  /** What the figure is, in a sentence. */
  meaning: string;
  local: Decimal;
  usd: Decimal | null;
  screens: ScreenFigure[];
  /** Every screen within a cent of the first. */
  agrees: boolean;
  /** The arithmetic, with the real numbers, one step per line. */
  steps: string[];
  breakdown: { title: string; columns: [string, string] | [string, string, string]; rows: BreakdownRow[]; total: Decimal; extraTotal?: Decimal };
};

export type FigureCheckResult = {
  localCurrency: string;
  rate: Decimal | null;
  rateOrders: number;
  figures: FigureCheck[];
  allAgree: boolean;
  checkedAt: Date;
};

const FROM = new Date(Date.UTC(1970, 0, 1));
const TO = new Date(Date.UTC(9999, 11, 31));
const ALL = 'from=2020-01-01&to=2099-12-31';

function fmt(v: Decimal, currency: string) {
  return `${currency} ${toMoney(v).toNumber().toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function accountBalanceLocal(companyId: string, systemKey: string, side: 'debit' | 'credit') {
  const [row] = await prisma.$queryRaw<Array<{ v: string | null }>>`
    SELECT SUM(jl."debitLocal" - jl."creditLocal")::text AS v
      FROM journal_lines jl
      JOIN journal_entries je ON je."id" = jl."journalEntryId"
      JOIN accounts a ON a."id" = jl."accountId"
     WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}`;
  const debit = toMoney(row?.v ?? 0);
  return side === 'debit' ? debit : debit.negated();
}

export async function getFigureCheck(companyId: string): Promise<FigureCheckResult> {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } });
  const local = company.localCurrency;
  const [fx, usdRate, summary, pnl, register, byCustomer, cogsLines, breakdown, shipments, receivables, ledger, valuation, invoiceCount] =
    await Promise.all([
      getConsolidatedPoRate(companyId),
      getReportUsdRate(companyId),
      getCompanyProfitSummary({ companyId }),
      getProfitAndLoss({ companyId, from: FROM, to: TO }),
      getSalesRegister({ companyId }),
      getSalesBy({ companyId, from: FROM, to: TO, by: 'customer' }),
      getCogsReport({ companyId }),
      getCostOfSalesBreakdown({ companyId }),
      getShipmentProfitability({ companyId }),
      getReceivables({ companyId, onlyOutstanding: true }),
      getCustomerReceivablesSummary(companyId),
      getInventoryValuation(companyId),
      prisma.salesInvoice.count({ where: { companyId, status: 'POSTED' } }),
    ]);
  const [arBooks, stockBooks, credits] = await Promise.all([
    accountBalanceLocal(companyId, ACCOUNT_KEYS.ACCOUNTS_RECEIVABLE, 'debit'),
    accountBalanceLocal(companyId, ACCOUNT_KEYS.INVENTORY, 'debit'),
    // Customer credit notes, before VAT, in the company's money: the lists of invoices leave them out.
    prisma.$queryRaw<Array<{ v: string | null }>>`
      SELECT SUM(CASE WHEN cn."currency" = co."localCurrency" THEN cn."subtotalAmount" ELSE cn."subtotalAmountUsd" * cn."rateLocalPerUsd" END)::text AS v
        FROM credit_notes cn JOIN companies co ON co."id" = cn."companyId"
       WHERE cn."companyId" = ${companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'`,
  ]);
  const creditNotesLocal = toMoney(credits[0]?.v ?? 0);

  const add = <T>(rows: T[], pick: (r: T) => Decimal | string | number) => toMoney(rows.reduce((t, r) => t.plus(dec(pick(r))), new Decimal(0)));
  const usd = (v: Decimal) => (usdRate ? toMoney(v.dividedBy(usdRate)) : null);
  const rateText = usdRate ? usdRate.toFixed(8) : null;
  const inUsd = (v: Decimal) => (rateText ? `${fmt(v, local)} ÷ ${rateText} = ${fmt(usd(v)!, 'USD')}` : null);
  const salesInvoicesLocal = add(register, (r) => r.subtotal);
  const vat = add(register, (r) => r.taxAmount);
  const cogsReport = add(cogsLines, (l) => l.cogsLocal);
  const invoiceCost = add(
    cogsLines.filter((l) => l.source === 'INVOICE'),
    (l) => l.cogsLocal,
  );
  const creditCost = toMoney(cogsReport.minus(invoiceCost));
  const ordersWithSales = breakdown.byOrder.filter((o) => !o.revenue.local.isZero() || !o.coffee.local.isZero());

  const figures: FigureCheck[] = [];
  const figure = (f: Omit<FigureCheck, 'agrees' | 'usd' | 'local'>) => {
    const first = f.screens[0].local;
    figures.push({ ...f, local: first, usd: usd(first), agrees: f.screens.every((s) => s.local.minus(first).abs().lessThan('0.01')) });
  };

  // --- Sales -----------------------------------------------------------
  const salesListLocal = add(
    receivables.length ? await getReceivables({ companyId }) : [],
    (r) => (r.invoiceId.startsWith('opening') ? 0 : r.currency === local ? r.originalAmount.minus(r.creditedAmount) : r.originalAmountUsd.times(r.rateLocalPerUsd)),
  ).minus(vat);
  figure({
    key: 'sales',
    label: 'Sales',
    meaning: `Every posted sales invoice, before VAT, less customer credit notes.`,
    screens: [
      { screen: 'Profit & Loss — Total Sales', href: `/reports/profit-loss?${ALL}`, local: toMoney(pnl.totals.revenueLocal) },
      { screen: 'Dashboard — Sales', href: '/dashboard', local: summary.revenueLocal },
      { screen: 'Sales list — Total sold (before VAT)', href: '/sales', local: toMoney(salesListLocal) },
      { screen: 'Sales Report — Revenue, less credit notes', href: `/reports/sales?${ALL}`, local: toMoney(salesInvoicesLocal.minus(creditNotesLocal)) },
      { screen: 'Cost of Goods Sold report — Revenue', href: `/reports/cogs?${ALL}`, local: add(cogsLines, (l) => l.revenueLocal) },
      { screen: 'Sales by Customer — total, less credit notes', href: `/reports/sales-by?${ALL}`, local: toMoney(add(byCustomer, (r) => r.revenueLocal).minus(creditNotesLocal)) },
      { screen: 'Business Overview / Profitability — Sales revenue', href: '/reports/business-overview', local: summary.revenueLocal },
    ],
    steps: [
      `${invoiceCount} posted invoices, before VAT = ${fmt(salesInvoicesLocal, local)}`,
      ...(vat.isZero() ? [] : [`(VAT on them, not sales: ${fmt(vat, local)})`]),
      ...(creditNotesLocal.isZero() ? [] : [`Less customer credit notes: ${fmt(creditNotesLocal, local)}`]),
      `= ${fmt(toMoney(salesInvoicesLocal.minus(creditNotesLocal)), local)}`,
      ...(inUsd(toMoney(pnl.totals.revenueLocal)) ? [`In dollars: ${inUsd(toMoney(pnl.totals.revenueLocal))}`] : []),
    ],
    breakdown: {
      title: 'Sales by shipment (purchase order)',
      columns: ['Shipment', 'Sales'],
      rows: ordersWithSales.map((o) => ({ label: o.reference, sublabel: `${o.soldKg.toString()} KG sold`, local: o.revenue.local })),
      total: add(ordersWithSales, (o) => o.revenue.local),
    },
  });

  // --- Cost of goods sold ------------------------------------------------
  const coffee = add(ordersWithSales, (o) => o.coffee.local);
  const fees = add(ordersWithSales, (o) => o.expenses.local);
  figure({
    key: 'cogs',
    label: 'Cost of Goods Sold',
    meaning: 'What the coffee sold cost: each KG at its batch’s landed cost — the purchase price at its own order’s rate, plus its share of that shipment’s fees.',
    screens: [
      { screen: 'Profit & Loss — Cost of Goods Sold', href: `/reports/profit-loss?${ALL}`, local: toMoney(pnl.totals.costOfSalesLocal) },
      { screen: 'Cost of Goods Sold report', href: `/reports/cogs?${ALL}`, local: cogsReport },
      { screen: 'Sales Report — Cost of goods', href: `/reports/sales?${ALL}`, local: add(register, (r) => r.costOfGoodsLocal).minus(creditCost.negated()) },
      { screen: 'Sales by Customer — COGS', href: `/reports/sales-by?${ALL}`, local: add(byCustomer, (r) => r.costLocal).minus(creditCost.negated()) },
      { screen: 'Invoice pages — "Rate and profit", all invoices added', href: '/sales', local: toMoney(invoiceCost.plus(creditCost)) },
      { screen: 'Dashboard / Profitability — Sales less Gross profit', href: '/profitability', local: toMoney(summary.revenueLocal.minus(summary.statementGrossProfitLocal)) },
    ],
    steps: [
      `Purchase cost of the coffee sold = ${fmt(coffee, local)}`,
      `+ Shipment fees on the coffee sold = ${fmt(fees, local)}`,
      `= ${fmt(toMoney(coffee.plus(fees)), local)}`,
      ...(creditCost.isZero() ? [] : [`Less coffee returned on credit notes: ${fmt(creditCost.negated(), local)}`]),
      ...(inUsd(cogsReport) ? [`In dollars: ${inUsd(cogsReport)}`] : []),
    ],
    breakdown: {
      title: 'Cost of goods sold by shipment: purchase cost + shipment fees',
      columns: ['Shipment', 'Purchase cost', 'Shipment fees'],
      rows: ordersWithSales.map((o) => ({ label: o.reference, local: o.coffee.local, extra: o.expenses.local })),
      total: coffee,
      extraTotal: fees,
    },
  });

  // --- Gross profit ------------------------------------------------------
  const grossPnl = toMoney(pnl.totals.grossProfitLocal);
  figure({
    key: 'gross',
    label: 'Gross Profit',
    meaning: 'Sales less Cost of Goods Sold.',
    screens: [
      { screen: 'Profit & Loss — Gross Profit', href: `/reports/profit-loss?${ALL}`, local: grossPnl },
      { screen: 'Dashboard / Profitability — Gross profit', href: '/profitability', local: summary.statementGrossProfitLocal },
      { screen: 'Cost of Goods Sold report — Realised gross profit', href: `/reports/cogs?${ALL}`, local: add(cogsLines, (l) => l.grossProfitLocal) },
      { screen: 'Sales by Customer — Gross profit', href: `/reports/sales-by?${ALL}`, local: add(byCustomer, (r) => r.grossProfitLocal).plus(creditCost.negated()) },
    ],
    steps: [
      `Sales ${fmt(toMoney(pnl.totals.revenueLocal), local)}`,
      `− Cost of Goods Sold ${fmt(toMoney(pnl.totals.costOfSalesLocal), local)}`,
      `= ${fmt(grossPnl, local)}`,
      ...(inUsd(grossPnl) ? [`In dollars: ${inUsd(grossPnl)}`] : []),
    ],
    breakdown: {
      title: 'Gross profit by shipment',
      columns: ['Shipment', 'Gross profit'],
      rows: ordersWithSales.map((o) => ({ label: o.reference, local: toMoney(o.revenue.local.minus(o.coffee.local).minus(o.expenses.local)) })),
      total: add(ordersWithSales, (o) => o.revenue.local.minus(o.coffee.local).minus(o.expenses.local)),
    },
  });

  // --- Net profit --------------------------------------------------------
  const netPnl = toMoney(pnl.totals.netProfitLocal);
  figure({
    key: 'net',
    label: 'Net Profit',
    meaning: 'Gross profit less every expense (shipment loss included), plus or minus exchange differences.',
    screens: [
      { screen: 'Profit & Loss — Net Profit', href: `/reports/profit-loss?${ALL}`, local: netPnl },
      { screen: 'Dashboard — Net Profit', href: '/dashboard', local: summary.netProfitLocal },
      { screen: 'Business Overview / Profitability — Net profit', href: '/reports/business-overview', local: summary.netProfitLocal },
    ],
    steps: [
      `Gross Profit ${fmt(grossPnl, local)}`,
      `− Expenses ${fmt(toMoney(pnl.totals.operatingExpensesLocal), local)}`,
      `${toMoney(pnl.totals.otherLocal).isNegative() ? '−' : '+'} Other income / exchange differences ${fmt(toMoney(pnl.totals.otherLocal).abs(), local)}`,
      `= ${fmt(netPnl, local)}`,
      ...(inUsd(netPnl) ? [`In dollars: ${inUsd(netPnl)}`] : []),
    ],
    breakdown: {
      title: 'Expenses on the Profit & Loss',
      columns: ['Expense', 'Amount'],
      rows: pnl.operatingExpenses.map((l) => ({ label: l.name, local: toMoney(l.amountLocal) })),
      total: toMoney(pnl.totals.operatingExpensesLocal),
    },
  });

  // --- What customers owe -------------------------------------------------
  const owedRows = receivables;
  const owedLocal = add(owedRows, (r) => (r.currency === local ? r.outstandingAmount : r.outstandingAmountUsd.times(r.rateLocalPerUsd)));
  const byCust = new Map<string, { name: string; local: Decimal; n: number }>();
  for (const r of owedRows) {
    const c = byCust.get(r.customerId) ?? { name: r.customerName, local: new Decimal(0), n: 0 };
    c.local = c.local.plus(r.currency === local ? r.outstandingAmount : r.outstandingAmountUsd.times(r.rateLocalPerUsd));
    c.n += 1;
    byCust.set(r.customerId, c);
  }
  figure({
    key: 'receivables',
    label: 'Still owed by customers',
    meaning: 'Invoices less the money received, discounts written off and credit notes against them.',
    screens: [
      { screen: 'Customer Ledger — total', href: '/ledgers/customers', local: ledger.totalOutstandingLocal },
      { screen: 'Dashboard — Customer Receivables', href: '/dashboard', local: ledger.totalOutstandingLocal },
      { screen: 'Sales list — Unpaid', href: '/sales', local: owedLocal },
      { screen: 'Receivables — total', href: '/finance/receivables', local: owedLocal },
      { screen: 'Sales Report — Still owed', href: `/reports/sales?${ALL}`, local: add(register, (r) => r.outstanding) },
      { screen: 'The books — Accounts Receivable account', href: '/reports/trial-balance', local: arBooks },
    ],
    steps: [
      `${owedRows.length} open invoices still owed = ${fmt(owedLocal, local)}`,
      ...(inUsd(owedLocal) ? [`In dollars: ${inUsd(owedLocal)}`] : []),
    ],
    breakdown: {
      title: 'By customer',
      columns: ['Customer', 'Still owed'],
      rows: [...byCust.entries()].sort((a, b) => b[1].local.comparedTo(a[1].local)).map(([id, c]) => ({ label: c.name, sublabel: `${c.n} invoice${c.n === 1 ? '' : 's'}`, href: `/ledgers/customers/${id}`, local: toMoney(c.local) })),
      total: toMoney(owedLocal),
    },
  });

  // --- Stock value ----------------------------------------------------------
  const stockLocal = add(valuation, (l) => l.valueLocal);
  const byOrderStock = new Map<string, Decimal>();
  for (const s of shipments) byOrderStock.set(s.contractReference, (byOrderStock.get(s.contractReference) ?? new Decimal(0)).plus(s.closingStockValueLocal));
  // Roasted coffee has no purchase order of its own (roasting.ts): its own line.
  const roastedStock = add(valuation.filter((l) => l.itemForm === 'ROASTED'), (l) => l.valueLocal);
  if (!roastedStock.isZero()) byOrderStock.set('Roasted coffee', roastedStock);
  // Blends (blending.ts) the same.
  const blendStock = add(valuation.filter((l) => l.itemForm === 'BLEND'), (l) => l.valueLocal);
  if (!blendStock.isZero()) byOrderStock.set('Blended coffee', blendStock);
  figure({
    key: 'stock',
    label: 'Coffee in stock, at cost',
    meaning: 'KG on hand at each batch’s landed cost. Not profit: it becomes cost of goods sold when it is sold.',
    screens: [
      { screen: 'Stock on Hand — Stock value', href: '/inventory', local: stockLocal },
      { screen: 'Dashboard — Inventory Value', href: '/dashboard', local: stockLocal },
      { screen: `Profitability — Remaining inventory, all shipments (+ roasted${blendStock.isZero() ? '' : ' and blended'} coffee)`, href: '/profitability', local: add(shipments, (s) => s.closingStockValueLocal).plus(roastedStock).plus(blendStock) },
      { screen: 'The books — Inventory account', href: '/reports/trial-balance', local: stockBooks },
    ],
    steps: [
      `${add(valuation, (l) => l.onHandKg).toString()} KG on hand, each batch at its own landed cost = ${fmt(stockLocal, local)}`,
      ...(inUsd(stockLocal) ? [`In dollars: ${inUsd(stockLocal)}`] : []),
    ],
    breakdown: {
      title: 'By shipment',
      columns: ['Shipment', 'Stock value'],
      rows: [...byOrderStock.entries()].filter(([, v]) => !v.isZero()).map(([ref, v]) => ({ label: ref, local: toMoney(v) })),
      total: add([...byOrderStock.values()], (v) => v),
    },
  });

  return {
    localCurrency: local,
    rate: usdRate,
    rateOrders: fx.orders.length,
    figures,
    allAgree: figures.every((f) => f.agrees),
    checkedAt: new Date(),
  };
}
