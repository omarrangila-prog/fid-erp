import type { Metadata } from 'next';
import { PoRateBox } from '@/components/shared/po-rate-box';
import { getReportUsdRate, reportUsd, sharedRateNote } from '@/lib/services/management-fx';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getProfitAndLossByColumns, type PnlLine, type ProfitAndLoss } from '@/lib/services/reports';
import { formatMoney, formatDate, formatPercent, formatQuantityKg, companyToday, dayParam } from '@/lib/format';
import { Decimal, dec } from '@/lib/money';
import { PageHeader } from '@/components/shared/page-header';
import { FilterApply, FilterBar, FilterCell, FilterSelect } from '@/components/shared/filter-bar';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
import { listKgLosses, shipmentLossTotals } from '@/lib/services/kg-loss';
import { getGreenRoastedGrossProfit } from '@/lib/services/roasting';
import { GreenRoastedCards } from '@/components/shared/green-roasted-cards';
import { DateRangePicker } from '@/components/shared/date-range';
import { Card, CardContent } from '@/components/ui/card';
import { ReportShareButton } from '@/components/share/report-share-button';
import { exportHref } from '@/components/shared/excel-link';
import { ExportLinks } from '@/components/shared/export-links';
import { PrintHeader } from '@/components/shared/print-header';
import {
  Statement,
  StatementControls,
  StatementHeader,
  FavouriteStar,
  type StatementCell,
  type StatementLine,
  type StatementSectionData,
} from '@/components/reports/report-statement';
import { CustomizePanel } from '@/components/reports/customize-panel';
import { prisma } from '@/lib/db';
import { getOrderSalesProgress } from '@/lib/services/profitability';
import { getShipmentPnl, getCustomerPnl, type ScopedPnl, type ScopedPair } from '@/lib/services/scoped-pnl';

export const metadata: Metadata = { title: 'Profit & Loss' };
export const dynamic = 'force-dynamic';

function startOfYear() {
  return new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
}

/**
 * The profit and loss statement, read the way an accountant reads one.
 *
 * Income, cost of sales, gross profit, expenses, net profit — in that order,
 * as an indented statement rather than a row of cards. Columns are the
 * period, or its months, quarters or years, and optionally the period before
 * with the change and its percentage. Every account line opens the
 * transactions that make it up. Sections collapse and stay collapsed.
 */
export default async function ProfitLossPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; columns?: string; compare?: string; zero?: string; shipment?: string; customer?: string }>;
}) {
  const query = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_VIEW);
  const local = user.activeCompany.localCurrency;
  // Morocco and Pakistan: every dollar at the shared PO rate, as on every report.
  const usdRate = await getReportUsdRate(user.activeCompany.id);

  const fromDate = dayParam(query.from) ?? startOfYear();
  const toDate = dayParam(query.to) ?? companyToday(user.activeCompany.timezone);
  const columnsBy = (['month', 'quarter', 'year'].includes(query.columns ?? '') ? query.columns : 'total') as 'total' | 'month' | 'quarter' | 'year';
  const compare = (['previous', 'year'].includes(query.compare ?? '') ? query.compare : 'none') as 'none' | 'previous' | 'year';
  const showZero = query.zero === '1';

  /*
   * §6.8–6.9: the same statement for one shipment or one customer. The
   * scope is read on the server and every query is this company's alone.
   */
  const companyId = user.activeCompany.id;
  const [shipmentOptions, customerOptions] = await Promise.all([
    prisma.purchaseContract.findMany({ where: { companyId, status: 'POSTED' }, orderBy: { contractDate: 'desc' }, select: { id: true, contractReference: true } }),
    prisma.customer.findMany({ where: { companyId }, orderBy: { customerName: 'asc' }, select: { id: true, customerName: true } }),
  ]);
  const scoped: ScopedPnl | null = query.shipment
    ? await getShipmentPnl({ companyId, contractId: query.shipment, from: fromDate, to: toDate })
    : query.customer
      ? await getCustomerPnl({ companyId, customerId: query.customer, from: fromDate, to: toDate })
      : null;

  const report = await getProfitAndLossByColumns({ companyId: user.activeCompany.id, from: fromDate, to: toDate, columnsBy, compare });
  // What the cost of goods sold is made of: the coffee, and each kind of
  // shipment expense on the coffee sold. Shown on the single-column statement.
  // `compare` is 'none' when off — a string, so it is compared, not tested for truth.
  const single = columnsBy === 'total' && compare === 'none';
  const [breakdown, cogsAccount, soldToDate, recorded, kgLossAccount, losses] = await Promise.all([
    single ? getCostOfSalesBreakdown({ companyId, from: fromDate, to: toDate }) : Promise.resolve(null),
    prisma.account.findFirst({ where: { companyId, systemKey: 'COST_OF_GOODS_SOLD' }, select: { id: true } }),
    // Every shipment expense recorded to the end date, and how much of it has
    // gone out with coffee sold: the rest is still in stock (or in transit).
    single ? getCostOfSalesBreakdown({ companyId, to: toDate }) : Promise.resolve(null),
    single
      ? prisma.expense.aggregate({
          where: { companyId, status: 'POSTED', kind: 'SHIPMENT', capitaliseToLandedCost: true, expenseDate: { lte: toDate } },
          _sum: { amountLocal: true },
        })
      : Promise.resolve(null),
    prisma.account.findFirst({ where: { companyId, systemKey: 'KG_LOSS_EXPENSE' }, select: { id: true } }),
    // The shipments' own losses, the one calculation their pages show (kg-loss.ts).
    single ? listKgLosses({ companyId, from: fromDate, to: toDate }) : Promise.resolve([]),
  ]);
  const lostToDate = single ? await listKgLosses({ companyId, to: toDate }) : [];
  // Green coffee and roasted coffee apart (roasting.ts), where the company roasts.
  const productSplit = single && (await prisma.roastingBatch.count({ where: { companyId, status: { in: ['IN_ROASTING', 'COMPLETED'] } } })) > 0 ? await getGreenRoastedGrossProfit({ companyId, from: fromDate, to: toDate }) : null;
  const pnlSide = (t: NonNullable<typeof productSplit>['green']) => ({ soldKg: t.kg, revenueLocal: t.revenueLocal, cogsLocal: t.cogsLocal, profitLocal: t.grossProfitLocal });
  const shipmentExpensesRecorded = recorded && soldToDate
    ? { recorded: dec(recorded._sum.amountLocal ?? 0), inStock: dec(recorded._sum.amountLocal ?? 0).minus(soldToDate.expensesTotal.local).minus(lostToDate.reduce((t, l) => t.plus(l.feesLocal), dec(0))) }
    : null;
  const { total, before, previous } = report;
  const from = fromDate.toISOString().slice(0, 10);
  const to = toDate.toISOString().slice(0, 10);

  // --- Columns across the top ---------------------------------------------
  const periodColumns = columnsBy === 'total' ? [] : report.columns.map((c) => c.label);
  const columns = [
    ...periodColumns,
    columnsBy === 'total' ? 'Total' : 'Total',
    ...(before ? [compare === 'year' ? 'Previous year' : 'Previous period', 'Change', '% change'] : []),
  ];

  // The company's own currency first — the ledgers' figures — and the USD equivalent under it: the
  // same figure ÷ the shared PO rate on every line, sales included (client, 15 Dec), so the USD
  // statement adds up as the local one does. Dubai: the books' own dollars.
  type Pair = { local: Decimal; usd: Decimal };
  const money = (value: Pair, muted = false): StatementCell => ({
    value: formatMoney(value.local, local),
    secondary: `≈ ${formatMoney(reportUsd(value.local, value.usd, usdRate), 'USD')}`,
    muted,
  });
  const changeCells = (now: Pair, then: Pair): StatementCell[] => {
    const delta = now.local.minus(then.local);
    const pct = then.local.isZero() ? null : delta.dividedBy(then.local.abs()).times(100);
    return [
      money(then, true),
      { value: formatMoney(delta, local), tone: delta.isNegative() ? 'negative' : delta.isZero() ? undefined : 'positive' },
      { value: pct === null ? (delta.isZero() ? '—' : 'new') : `${pct.greaterThanOrEqualTo(0) ? '+' : ''}${pct.toFixed(1)}%`, muted: true },
    ];
  };

  /** One statement section from the matching group on each column's statement. */
  const section = (key: string, title: string, pick: (p: ProfitAndLoss) => PnlLine[], totalOf: (p: ProfitAndLoss) => Pair, totalLabel: string): StatementSectionData => {
    // Union of accounts across every column, in the order the total statement lists them.
    const ordered = new Map<string, PnlLine>();
    for (const line of pick(total)) ordered.set(line.accountId, line);
    for (const col of report.byColumn) for (const line of pick(col)) if (!ordered.has(line.accountId)) ordered.set(line.accountId, line);
    if (before) for (const line of pick(before)) if (!ordered.has(line.accountId)) ordered.set(line.accountId, line);

    const amountIn = (p: ProfitAndLoss | null, accountId: string): Pair => {
      const line = p ? pick(p).find((l) => l.accountId === accountId) : undefined;
      return { local: dec(line?.amountLocal ?? 0), usd: dec(line?.amountUsd ?? 0) };
    };
    // Zero in the books' currency is nothing to show, whatever crumb of USD equivalent is left.
    const isZero = (v: Pair) => v.local.isZero();

    const lines: StatementLine[] = [...ordered.values()]
      .filter((line) => showZero || !isZero(amountIn(total, line.accountId)) || (before ? !isZero(amountIn(before, line.accountId)) : false))
      .map((line) => ({
        key: line.accountId,
        label: line.name,
        href: `/reports/general-ledger?account=${line.accountId}&from=${from}&to=${to}`,
        cells: [
          ...report.byColumn.map((col) => money(amountIn(col, line.accountId))),
          money(amountIn(total, line.accountId)),
          ...(before ? changeCells(amountIn(total, line.accountId), amountIn(before, line.accountId)) : []),
        ],
      }));

    return {
      key,
      title,
      // The requirements' statement: one line per heading. Each opens to show what it is made of.
      defaultOpen: false,
      lines,
      total: {
        label: totalLabel,
        cells: [
          ...report.byColumn.map((col) => money(totalOf(col))),
          money(totalOf(total)),
          ...(before ? changeCells(totalOf(total), totalOf(before)) : []),
        ],
      },
    };
  };

  /*
   * The client's P&L (correction of 9 Dec): Sales, Cost of Goods Sold, Gross
   * Profit, Expenses and Net Profit. Cost of Goods Sold is the landed cost of
   * the coffee sold — its purchase cost and the shipment fees on it, shipment
   * by shipment — exactly as the books hold it, so Gross Profit is the
   * ledger's. Expenses are the company's general expenses. Each shipment fee
   * is deducted once, in COGS; the fees on coffee not sold yet stay in stock.
   */
  const zeroPair: Pair = { local: dec(0), usd: dec(0) };
  const plusPair = (x: Pair, y: Pair): Pair => ({ local: x.local.plus(y.local), usd: x.usd.plus(y.usd) });
  const minusPair = (x: Pair, y: Pair): Pair => ({ local: x.local.minus(y.local), usd: x.usd.minus(y.usd) });

  const pdfView = Boolean(breakdown && cogsAccount);
  const lostFees: Pair = losses.reduce((t, l) => plusPair(t, { local: l.feesLocal, usd: reportUsd(l.feesLocal, l.feesUsd, usdRate) }), zeroPair);

  const salesSection = section('income', 'Sales', (p) => p.revenue, (p) => ({ local: p.totals.revenueLocal, usd: p.totals.revenueUsd }), 'Total Sales');
  // Sales opens the sales list — never an invoice.
  salesSection.lines = salesSection.lines.map((l) => ({ ...l, href: `/reports/sales?from=${from}&to=${to}` }));
  const cogsSection = section('cogs', 'Cost of Goods Sold (COGS)', (p) => p.costOfSales, (p) => ({ local: p.totals.costOfSalesLocal, usd: p.totals.costOfSalesUsd }), 'Total Cost of Goods Sold');
  const generalSection = section('general', 'General Expenses', (p) => p.operatingExpenses, (p) => ({ local: p.totals.operatingExpensesLocal, usd: p.totals.operatingExpensesUsd }), 'Total General Expenses');
  /*
   * Shipment Loss: its own line, with the KG, and part of the Expenses total —
   * so it reduces net profit once. The KG and the value are the shipments' own
   * (kg-loss.ts). Where the ledger's line for the dates differs (the value not
   * yet restated), the rest of it is cost of the coffee sold, as the next
   * posting will book it: it goes to COGS (client, 15 Dec), never to a line
   * here, and net profit is the ledger's either way. It opens every loss.
   */
  let lossGap: Pair = zeroPair;
  const lossHref = `/reports/kg-loss?from=${from}&to=${to}`;
  const lostKg = losses.reduce((t, l) => t.plus(l.quantityKg), dec(0));
  const lossValue: Pair = { local: losses.reduce((t, l) => t.plus(l.amountLocal), dec(0)), usd: losses.reduce((t, l) => t.plus(l.amountUsd), dec(0)) };
  // Open, so the client sees what was lost without a click.
  generalSection.defaultOpen = !lostKg.isZero();
  generalSection.lines = generalSection.lines.flatMap((l): StatementLine[] => {
    if (l.key !== kgLossAccount?.id) return [l];
    if (!single) return [{ ...l, label: 'Shipment Loss', href: lossHref }];
    const ledgerLine = total.operatingExpenses.find((x) => x.accountId === kgLossAccount.id);
    const gap: Pair = { local: dec(ledgerLine?.amountLocal ?? 0).minus(lossValue.local), usd: dec(ledgerLine?.amountUsd ?? 0).minus(lossValue.usd) };
    lossGap = gap;
    return [{ ...l, label: `Shipment Loss — ${formatQuantityKg(lostKg)}`, href: lossHref, cells: [money(lossValue)] }];
  });

  let shipmentExpenses: Pair = zeroPair;
  let shipmentSection: StatementSectionData | null = null;
  if (pdfView && breakdown && cogsAccount) {
    // Every fee a shipment has used up, on the KG sold and on the KG lost: its
    // whole fees once it is cleared (client, 15 Dec). The share on the lost KG
    // is counted in Shipment Loss, so it comes off again in the cost above.
    const lossOf = shipmentLossTotals(losses);
    const withLoss = breakdown.byOrder.map((o) => {
      const lost = o.contractId ? lossOf.get(o.contractId) : undefined;
      return lost ? { ...o, expenses: plusPair(o.expenses, { local: lost.feesLocal, usd: reportUsd(lost.feesLocal, lost.feesUsd, usdRate) }) } : o;
    });
    const lossOnly = [...lossOf.values()]
      .filter((l) => !breakdown.byOrder.some((o) => o.contractId === l.contractId))
      .map((l) => ({ contractId: l.contractId, reference: l.reference, expenses: { local: l.feesLocal, usd: reportUsd(l.feesLocal, l.feesUsd, usdRate) } }));
    const orders = [...withLoss, ...lossOnly].filter((o) => !o.expenses.local.isZero() || !o.expenses.usd.isZero());
    const hasLostFees = !lostFees.local.isZero();
    const progressByOrder = await getOrderSalesProgress(companyId);
    shipmentExpenses = orders.reduce((t, o) => plusPair(t, o.expenses), zeroPair);
    const firstShipment = new Map(
      (
        await prisma.shipment.findMany({
          where: { companyId, purchaseContractId: { in: orders.map((o) => o.contractId).filter((id): id is string => Boolean(id)) } },
          orderBy: { createdAt: 'asc' },
          select: { id: true, purchaseContractId: true },
        })
      )
        .reverse()
        .map((x) => [x.purchaseContractId, x.id]),
    );
    // The shipment fees on the coffee sold, one line per shipment: the second
    // half of Cost of Goods Sold. Gross Profit follows it.
    shipmentSection = {
      key: 'cogs',
      title: hasLostFees ? 'Shipment fees — coffee sold and lost' : 'Shipment fees on the coffee sold',
      nested: true,
      defaultOpen: false,
      lines: orders.map((o) => ({
        key: `ship-${o.contractId ?? 'none'}`,
        label: o.reference,
        progress: o.contractId ? progressByOrder.get(o.contractId) : undefined,
        href: o.contractId && firstShipment.get(o.contractId) ? `/shipments/${firstShipment.get(o.contractId)}#expenses` : undefined,
        cells: [money(o.expenses)],
      })),
      total: { label: hasLostFees ? 'Total shipment fees — coffee sold and lost' : 'Total shipment fees on the coffee sold', cells: [money(shipmentExpenses)] },
    };

    // The first half: the coffee's purchase cost of the KG sold. A difference
    // between the ledger and the costing (a correction dated in another
    // period, or a restatement not yet posted) is its own line, never folded in.
    const ledgerLine = total.costOfSales.find((l) => l.accountId === cogsAccount.id);
    const ledger: Pair = plusPair({ local: dec(ledgerLine?.amountLocal ?? 0), usd: dec(ledgerLine?.amountUsd ?? 0) }, lossGap);
    const costing: Pair = { local: breakdown.totalLocal, usd: breakdown.totalUsd };
    const timing = minusPair(ledger, costing);
    const coffee = plusPair(minusPair(costing, shipmentExpenses), lostFees);
    const parts: StatementLine[] = [
      { key: 'cos-coffee', label: 'Purchase cost of the coffee sold', href: `/reports/cogs?from=${from}&to=${to}`, cells: [money(coffee)] },
      ...(hasLostFees
        ? [{ key: 'cos-lost-fees', label: `Less: shipment fees on the ${formatQuantityKg(lostKg)} lost — counted in Shipment Loss below`, href: lossHref, cells: [money(minusPair(zeroPair, lostFees))] }]
        : []),
      ...(timing.local.abs().greaterThanOrEqualTo('0.01')
        ? [{ key: 'cos-timing', label: 'Difference between the books and the shipment costing', href: `/reports/general-ledger?account=${cogsAccount.id}&from=${from}&to=${to}`, cells: [money(timing)] }]
        : []),
    ];
    const at = cogsSection.lines.findIndex((l) => l.key === cogsAccount.id);
    if (at >= 0) cogsSection.lines.splice(at, 1, ...parts);
    const cogsTotal = plusPair({ local: total.totals.costOfSalesLocal, usd: total.totals.costOfSalesUsd }, lossGap);
    cogsSection.key = 'cogs-purchase';
    cogsSection.title = 'Purchase cost of the coffee sold';
    cogsSection.nested = true;
    cogsSection.groupHeader = { label: 'Cost of Goods Sold (COGS)', cells: [money(cogsTotal)], testId: 'pnl-cogs-total' };
    cogsSection.total = { label: hasLostFees ? 'Total purchase cost, less the fees in Shipment Loss' : 'Total purchase cost of the coffee sold', cells: [money(minusPair(cogsTotal, shipmentExpenses))] };
  }
  const generalTotal = minusPair({ local: total.totals.operatingExpensesLocal, usd: total.totals.operatingExpensesUsd }, lossGap);
  if (pdfView) {
    generalSection.groupHeader = { label: lostKg.isZero() ? 'Expenses' : 'Total Expenses (shipment loss included)', cells: [money(generalTotal)], testId: 'pnl-expenses-total' };
    generalSection.nested = true;
  } else {
    generalSection.title = 'Expenses';
  }

  const otherShown = [total, before, ...report.byColumn].some((p) => p?.otherItems.some((l) => showZero || !dec(l.amountLocal).isZero()));
  const sections: StatementSectionData[] = [
    salesSection,
    cogsSection,
    ...(shipmentSection ? [shipmentSection] : []),
    generalSection,
    ...(otherShown
      ? [section('other', 'Other Income / Expenses (exchange differences)', (p) => p.otherItems, (p) => ({ local: p.totals.otherLocal, usd: p.totals.otherUsd }), 'Total Other Income / Expenses')]
      : []),
  ];

  const grand = (label: string, of: (p: ProfitAndLoss) => Pair, after: string, emphasis: 'strong' | 'final', extra: { href?: string; hint?: string; testId?: string } = {}) => ({
    after,
    label,
    emphasis,
    ...extra,
    cells: [
      ...report.byColumn.map((col) => money(of(col))),
      money(of(total)),
      ...(before ? changeCells(of(total), of(before)) : []),
    ],
  });
  // Sales less the landed cost of the coffee sold: the ledger's own figure.
  // (Less, on the one-column statement, what the Shipment Loss line left to COGS above.)
  const grossOf = (p: ProfitAndLoss): Pair => minusPair({ local: p.totals.grossProfitLocal, usd: p.totals.grossProfitUsd }, lossGap);
  const grossTotal = grossOf(total);
  const periodLabel = `${formatDate(fromDate)} – ${formatDate(toDate)}`;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Profit & Loss"
        description="Income, cost of sales, expenses and what is left — for any period, any way you want the columns."
        breadcrumbs={[{ label: 'Reports', href: '/reports' }, { label: 'Profit & Loss' }]}
        actions={
          <>
            <FavouriteStar href="/reports/profit-loss" label="Profit & Loss" />
            <CustomizePanel report="Profit & Loss" fields={['period', 'columns', 'compare', 'zero']} />
            <ExportLinks href={exportHref('profit-loss', { from, to })} />
            <ReportShareButton report="profit-loss" />
          </>
        }
      />
      <PrintHeader title="Profit and Loss" companyName={user.activeCompany.name} currency={user.activeCompany.localCurrency} country={user.activeCompany.country} />
      <PoRateBox companyId={user.activeCompany.id} />

      <div className="flex flex-wrap items-start gap-3 print:hidden">
        <DateRangePicker defaultFrom={from} defaultTo={to} />
        {scoped ? null : <StatementControls columnsBy={columnsBy} compare={compare} showZero={showZero} />}
      </div>

      <form method="get" className="space-y-1.5 print:hidden" data-testid="pnl-scope">
        <input type="hidden" name="from" value={from} />
        <input type="hidden" name="to" value={to} />
        <FilterBar className="md:inline-flex">
          <FilterCell label="Shipment" className="md:w-64">
            <FilterSelect name="shipment" defaultValue={query.shipment ?? ''}>
              <option value="">Whole company</option>
              {shipmentOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.contractReference}
                </option>
              ))}
            </FilterSelect>
          </FilterCell>
          <FilterCell label="or Customer" className="md:w-64">
            <FilterSelect name="customer" defaultValue={query.customer ?? ''}>
              <option value="">Whole company</option>
              {customerOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.customerName}
                </option>
              ))}
            </FilterSelect>
          </FilterCell>
          <FilterApply type="submit" dirty>
            Show
          </FilterApply>
        </FilterBar>
        {scoped ? (
          <a href={`/reports/profit-loss?from=${from}&to=${to}`} className="inline-block px-1 text-xs font-medium text-forest-800 hover:text-gold-700">
            ← Back to the whole company
          </a>
        ) : null}
      </form>

      {scoped ? <ScopedStatement p={scoped} usdRate={usdRate} local={local} company={user.activeCompany.name} period={`${formatDate(fromDate)} – ${formatDate(toDate)}`} /> : null}
      {query.shipment || query.customer ? (scoped ? null : <p className="text-sm text-ink-subtle">Nothing to show for that selection.</p>) : (
      <>

      <Card>
        <CardContent className="px-2 pb-4 pt-2 sm:px-4">
          <StatementHeader
            company={user.activeCompany.name}
            title="Profit and Loss"
            period={periodLabel}
            meta={
              previous ? (
                <p className="text-xs text-ink-subtle">
                  Compared with {formatDate(previous.from)} – {formatDate(previous.to)}
                </p>
              ) : null
            }
          />
          <Statement
            report="profit-loss-pdf"
            columns={columns}
            sections={sections}
            grandTotals={[
              grand('Gross Profit', grossOf, 'cogs', 'strong', { hint: 'Sales less Cost of Goods Sold (purchase cost + shipment fees of the coffee sold)', testId: 'pnl-gross' }),
              grand('Net Profit / Loss', (p) => ({ local: p.totals.netProfitLocal, usd: p.totals.netProfitUsd }), sections[sections.length - 1].key, 'final', {
                href: pdfView ? `/reports/profit-loss/shipments?from=${from}&to=${to}` : undefined,
                hint: pdfView ? 'Gross Profit less Expenses — click for the profit of each shipment' : undefined,
                testId: 'pnl-net',
              }),
            ]}
          />
          <p className="mt-3 px-3 text-xs text-ink-subtle">
            Gross margin {formatPercent(total.totals.revenueLocal.isZero() ? dec(0) : grossTotal.local.dividedBy(total.totals.revenueLocal).times(100))} · net margin{' '}
            {formatPercent(total.totals.revenueLocal.isZero() ? dec(0) : total.totals.netProfitLocal.dividedBy(total.totals.revenueLocal).times(100))}, both in {local}. Figures in {local}, the currency the books
            are kept in.{' '}
            {usdRate
              ? sharedRateNote(usdRate, local)
              : 'The ≈ USD under each is the company’s dollar books, every transaction at its own rate.'}{' '}
            Every figure comes from posted journal lines.
          </p>
          {pdfView && breakdown ? (
            <div className="mx-3 mt-3 rounded-md border border-line bg-surface-sunken/40 px-3 py-2 text-xs text-ink-muted" data-testid="pnl-shipment-expenses" data-callout>
              <p className="font-semibold text-ink">The same figures on Stock on Hand and Shipment Costing</p>
              <p className="mt-1">
                Cost of Goods Sold {formatMoney(breakdown.totalLocal, local)} = purchase cost of the coffee sold{' '}
                {formatMoney(breakdown.totalLocal.minus(shipmentExpenses.local), local)} + shipment fees on it {formatMoney(shipmentExpenses.local, local)}:
                the landed cost of the coffee sold. Each shipment fee is deducted once, in Cost of Goods Sold, never again under Expenses.
                {shipmentExpensesRecorded
                  ? ` Of the ${formatMoney(shipmentExpensesRecorded.recorded, local)} of shipment expenses recorded to ${formatDate(toDate)}, ${formatMoney(shipmentExpensesRecorded.inStock, local)} is on coffee not sold yet and stays in stock until it is.`
                  : ''}
              </p>
            </div>
          ) : null}
        </CardContent>
      </Card>
      {productSplit ? (
        <GreenRoastedCards
          green={pnlSide(productSplit.green)}
          roasted={pnlSide(productSplit.roasted)}
          blended={productSplit.blended.kg.isZero() && productSplit.blended.revenueLocal.isZero() ? undefined : pnlSide(productSplit.blended)}
          local={local}
          usdRate={usdRate}
          note="Each sale at its own batch's cost: a roasted batch's cost already holds the green coffee, the normal weight loss and the roasting bill, so none is expensed again. Together they are the Sales and Cost of Goods Sold above."
        />
      ) : null}
      </>
      )}
    </div>
  );
}

/** The P&L of one shipment or one customer, in the statement's order. */
function ScopedStatement({ p, local, company, period, usdRate }: { p: ScopedPnl; local: string; company: string; period: string; usdRate: Decimal | null }) {
  const amount = (v: ScopedPair) => (
    <>
      <span className="block">{formatMoney(v.local, local)}</span>
      <span className="block text-[11px] font-normal text-ink-subtle">{v.usd || usdRate ? `≈ ${formatMoney(reportUsd(v.local, v.usd ?? v.local, usdRate), 'USD')}` : 'USD equivalent unavailable'}</span>
    </>
  );
  const row = (label: string, v: ScopedPair, opts: { strong?: boolean; final?: boolean; less?: boolean; part?: boolean; testId?: string } = {}) => (
    <tr className={opts.final ? 'grid-total grid-final' : opts.strong ? 'bg-surface-sunken/30 font-semibold' : opts.part ? 'text-ink-muted' : undefined} data-testid={opts.testId}>
      <td className={`px-3 py-1.5 text-left ${opts.part ? 'pl-8 text-xs' : ''}`}>{opts.less ? `Less: ${label}` : label}</td>
      <td className={`tnum px-3 py-1.5 text-right ${v.local.isNegative() && (opts.strong || opts.final) ? 'text-red-600' : ''}`}>{amount(v)}</td>
    </tr>
  );
  return (
    <Card>
      <CardContent className="px-2 pb-4 pt-2 sm:px-4">
        <StatementHeader company={company} title={`Profit and Loss — ${p.scope === 'shipment' ? 'Shipment' : 'Customer'}: ${p.label}`} period={p.scope === 'customer' ? period : 'Shipment to date'} />
        {p.roasted ? (
          <div className="mb-4">
            <GreenRoastedCards
              green={{ soldKg: p.soldKg, revenueLocal: p.revenue.local, cogsLocal: p.cogs.local, ...(p.totalExpenses ? { expensesLocal: p.totalExpenses.local } : {}), ...(p.netProfit ? { profitLocal: p.netProfit.local } : {}) }}
              roasted={{ soldKg: p.roasted.soldKg, revenueLocal: p.roasted.revenue.local, cogsLocal: p.roasted.cogs.local, profitLocal: p.roasted.profit.local }}
              local={local}
              usdRate={usdRate}
              profitLabel="Net profit"
            />
          </div>
        ) : null}
        <div className="overflow-x-auto" data-wide-sheet>
          <table className="data-grid grid-framed w-full min-w-[22rem] text-sm" data-testid="scoped-pnl">
            <tbody>
              {row(p.roasted ? 'Sales / Revenue — green coffee' : 'Sales / Revenue', p.revenue, { testId: 'scoped-revenue' })}
              {row('Cost of Goods Sold', p.cogs, { less: true, testId: 'scoped-cogs' })}
              {row('of which purchase cost of the coffee sold', { local: p.cogs.local.minus(p.shipmentExpenses.local), usd: p.cogs.usd && p.shipmentExpenses.usd ? p.cogs.usd.minus(p.shipmentExpenses.usd) : null }, { part: true })}
              {p.lostFees ? (
                <>
                  {row('of which shipment fees — sold and lost KG', { local: p.shipmentExpenses.local.plus(p.lostFees.local), usd: p.shipmentExpenses.usd && p.lostFees.usd ? p.shipmentExpenses.usd.plus(p.lostFees.usd) : null }, { part: true, testId: 'scoped-shipment-expenses' })}
                  {row('fees on the KG lost, counted in Shipment Loss below', p.lostFees, { part: true, less: true, testId: 'scoped-lost-fees' })}
                </>
              ) : (
                row('of which shipment fees on the coffee sold', p.shipmentExpenses, { part: true, testId: 'scoped-shipment-expenses' })
              )}
              {row('Gross Profit', p.grossProfit, { strong: true, testId: 'scoped-gross' })}
              <tr>
                <td className="px-3 py-1.5 text-left text-ink-muted">Gross margin</td>
                <td className="tnum px-3 py-1.5 text-right">{p.grossMarginPct ? formatPercent(p.grossMarginPct) : '—'}</td>
              </tr>
              {p.totalExpenses ? row('Total expenses', p.totalExpenses, { less: true, testId: 'scoped-total-expenses' }) : null}
              {p.totalExpenses && p.periodCosts ? row('of which other expenses booked to the shipment', p.periodCosts, { part: true }) : null}
              {p.kgLoss ? row(`of which Shipment Loss — ${formatQuantityKg(p.lostKg ?? dec(0))}`, p.kgLoss, { part: true, testId: 'scoped-kg-loss' }) : null}
              {p.netProfit ? row(p.roasted ? 'Net Profit / Loss — green coffee' : 'Net Profit / Loss', p.netProfit, { final: !p.roasted, strong: Boolean(p.roasted), testId: 'scoped-net' }) : null}
              {p.netProfit ? (
                <tr>
                  <td className="px-3 py-1.5 text-left text-ink-muted">Net margin</td>
                  <td className="tnum px-3 py-1.5 text-right">{p.netMarginPct ? formatPercent(p.netMarginPct) : '—'}</td>
                </tr>
              ) : null}
              {p.roasted ? (
                <>
                  {row(`Roasted coffee sales — ${formatQuantityKg(p.roasted.soldKg)}`, p.roasted.revenue, { testId: 'scoped-roasted-revenue' })}
                  {row('Cost of the roasted coffee sold (green coffee + roasting bill)', p.roasted.cogs, { less: true, testId: 'scoped-roasted-cogs' })}
                  {p.roasted.abnormalLoss ? row('Abnormal roasting loss', p.roasted.abnormalLoss, { less: true }) : null}
                  {row('Profit — roasted coffee', p.roasted.profit, { strong: true, testId: 'scoped-roasted-profit' })}
                  {row('Whole shipment — green + roasted', p.roasted.shipmentTotal, { final: true, testId: 'scoped-shipment-total' })}
                </>
              ) : null}
              {p.allocatedOverhead ? row('Allocated company overhead (management, not in the books)', p.allocatedOverhead, { less: true }) : null}
              {p.profitAfterOverhead ? row('Profit after allocated overhead', p.profitAfterOverhead, { strong: true }) : null}
              <tr>
                <td className="px-3 py-1.5 text-left text-ink-muted">Company operating expenses in the period — unallocated, not deducted above</td>
                <td className="tnum px-3 py-1.5 text-right text-ink-muted">{formatMoney(p.unallocatedCompanyExpensesLocal, local)}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="mt-3 px-3 text-xs text-ink-subtle">
          {p.periodNote} {p.netNote ?? ''} {p.usdBasis} {formatQuantityKg(p.soldKg)} sold{p.scope === 'shipment' ? ` from ${p.lines} container${p.lines === 1 ? '' : 's'}` : ` on ${p.lines} line${p.lines === 1 ? '' : 's'}`}. COGS is the landed cost of the KG sold — the
          coffee&rsquo;s purchase cost plus the shipment fees on it, each fee deducted once. The stock still in hand, and its share of the fees, stays an asset.
        </p>
      </CardContent>
    </Card>
  );
}
