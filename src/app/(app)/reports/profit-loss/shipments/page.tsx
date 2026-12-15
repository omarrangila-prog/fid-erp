import type { Metadata } from 'next';
import { getReportUsdRate, reportUsd, sharedRateNote } from '@/lib/services/management-fx';
import Link from 'next/link';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getShipmentProfitList } from '@/lib/services/pnl-by-shipment';
import { getOrderSalesProgress } from '@/lib/services/profitability';
import { SalesProgressBar } from '@/components/shared/sales-progress';
import { prisma } from '@/lib/db';
import { formatMoney, formatDate, formatQuantityKg, dayParam, companyToday } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { DateRangePicker } from '@/components/shared/date-range';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';
import { ExportLinks } from '@/components/shared/export-links';
import { exportHref } from '@/components/shared/excel-link';
import { PrintHeader } from '@/components/shared/print-header';
import { cn } from '@/lib/utils';
import type { Decimal } from '@/lib/money';

export const metadata: Metadata = { title: 'Profit by Shipment' };
export const dynamic = 'force-dynamic';

/**
 * What the Profit and Loss's Net Profit opens: one row per shipment — its
 * sales, Cost of Goods Sold (purchase cost + shipment fees on the coffee
 * sold, client 9 Dec) and gross profit — and below, the
 * company's general expenses, which belong to no shipment, taking the
 * shipments' total to the statement's Net Profit.
 */
export default async function ShipmentProfitPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const query = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_VIEW);
  const local = user.activeCompany.localCurrency;
  // Morocco and Pakistan: dollars at the shared PO rate.
  const usdRate = await getReportUsdRate(user.activeCompany.id);
  const fromDate = dayParam(query.from) ?? new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
  const toDate = dayParam(query.to) ?? companyToday(user.activeCompany.timezone);
  const from = fromDate.toISOString().slice(0, 10);
  const to = toDate.toISOString().slice(0, 10);
  const [list, progressByOrder, orders] = await Promise.all([
    getShipmentProfitList({ companyId: user.activeCompany.id, from: fromDate, to: toDate }),
    getOrderSalesProgress(user.activeCompany.id),
    prisma.purchaseContract.findMany({
      where: { companyId: user.activeCompany.id, status: 'POSTED' },
      orderBy: { contractDate: 'asc' },
      select: { id: true, contractReference: true, shipments: { select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 } },
    }),
  ]);
  // Orders with nothing sold yet: listed, with no profit — their cost is all still in stock.
  const listed = new Set(list.rows.map((r) => r.contractId));
  const unsold = orders.filter((o) => !listed.has(o.id) && progressByOrder.get(o.id)?.state === 'none');

  const money = (v: { local: Decimal; usd: Decimal }, strong = false) => (
    <>
      <span className={cn('block', strong && 'font-semibold', v.local.isNegative() && 'text-red-600')}>{formatMoney(v.local, local)}</span>
      <span className="block text-[11px] text-ink-subtle">≈ {formatMoney(reportUsd(v.local, v.usd, usdRate), 'USD')}</span>
    </>
  );
  /** Every fee the shipment has used up: on the KG sold and on the KG lost. */
  const allFees = (r: Pick<(typeof list)['totals'], 'shipmentExpenses' | 'lostFees'>) => ({ local: r.shipmentExpenses.local.plus(r.lostFees.local), usd: r.shipmentExpenses.usd.plus(r.lostFees.usd) });
  const hasLoss = !list.totals.kgLoss.local.isZero();
  const hasOther = !list.totals.otherCosts.local.isZero();
  const hasExpenses = hasLoss || hasOther;
  const recon: Array<[string, { local: Decimal; usd: Decimal }, string?]> = [
    ['Gross profit of the shipments', list.totals.grossProfit],
    ...(hasLoss ? [[`Less: Shipment Loss — ${formatQuantityKg(list.totals.lostKg)}`, list.totals.kgLoss, `/reports/kg-loss?from=${from}&to=${to}`] as [string, { local: Decimal; usd: Decimal }, string]] : []),
    ...(hasOther ? [['Less: other expenses booked to the shipments', list.totals.otherCosts] as [string, { local: Decimal; usd: Decimal }]] : []),
    ...(list.otherSales.local.isZero() ? [] : [['Add: sales not tied to a shipment', list.otherSales] as [string, { local: Decimal; usd: Decimal }]]),
    ...(list.booksDifference.local.abs().lessThan('0.01') ? [] : [['Less: difference between the books and the shipment costing', list.booksDifference] as [string, { local: Decimal; usd: Decimal }]]),
    ['Less: General Expenses (no shipment)', list.generalExpenses, `/reports/profit-loss?from=${from}&to=${to}`],
    ...(list.otherIncome.local.isZero() ? [] : [['Add: Other income / expenses (exchange differences)', list.otherIncome] as [string, { local: Decimal; usd: Decimal }]]),
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Profit by Shipment"
        description={`Net Profit, shipment by shipment · ${formatDate(fromDate)} to ${formatDate(toDate)}`}
        breadcrumbs={[{ label: 'Reports', href: '/reports' }, { label: 'Profit & Loss', href: `/reports/profit-loss?from=${from}&to=${to}` }, { label: 'Profit by Shipment' }]}
        actions={<ExportLinks href={exportHref('profit-by-shipment', { from, to })} />}
      />
      <PrintHeader title="Profit by Shipment" companyName={user.activeCompany.name} currency={local} country={user.activeCompany.country} />
      <div className="print:hidden">
        <DateRangePicker defaultFrom={from} defaultTo={to} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Each shipment</CardTitle>
          <CardDescription>
            Sales of the shipment&rsquo;s coffee in the period, and its Cost of Goods Sold: the purchase cost of the KG sold plus the shipment
            fees on them (each fee deducted once). Gross profit is sales less that;
            net profit is after its total expenses, where the shipment loss is counted once. Click a shipment to open it.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <TableWrap className="rounded-none border-0 border-t" data-wide-sheet>
            <Table data-testid="shipment-profit-list">
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>Shipment</TH>
                  <TH>Sold</TH>
                  <TH numeric>KG sold</TH>
                  <TH numeric>Sales</TH>
                  <TH numeric>Purchase cost</TH>
                  <TH numeric>{hasLoss ? 'Shipment fees (sold + lost KG)' : 'Shipment fees'}</TH>
                  {hasLoss ? <TH numeric>Less: fees in Shipment Loss</TH> : null}
                  <TH numeric>COGS</TH>
                  <TH numeric>Gross profit</TH>
                  {hasLoss ? <TH numeric>Lost KG</TH> : null}
                  {hasLoss ? <TH numeric>Shipment Loss</TH> : null}
                  {hasOther ? <TH numeric>Other expenses</TH> : null}
                  {hasExpenses ? <TH numeric>Total expenses</TH> : null}
                  {hasExpenses ? <TH numeric>Net profit</TH> : null}
                </TR>
              </THead>
              <TBody>
                {list.rows.map((r) => (
                  <TR key={r.contractId ?? r.reference}>
                    <TD className="font-medium">
                      {r.shipmentId ? (
                        <Link href={`/shipments/${r.shipmentId}`} className="text-forest-800 hover:text-gold-700">
                          {r.reference}
                        </Link>
                      ) : (
                        r.reference
                      )}
                    </TD>
                    <TD>{r.contractId && progressByOrder.get(r.contractId) ? <SalesProgressBar progress={progressByOrder.get(r.contractId)!} size="sm" className="w-40" /> : '—'}</TD>
                    <TD numeric>{formatQuantityKg(r.soldKg)}</TD>
                    <TD numeric>{money(r.sales)}</TD>
                    <TD numeric>{money(r.purchaseCost)}</TD>
                    <TD numeric>{money(allFees(r))}</TD>
                    {hasLoss ? <TD numeric>{r.lostFees.local.isZero() ? '—' : money(r.lostFees)}</TD> : null}
                    <TD numeric>{money(r.cogs)}</TD>
                    <TD numeric>{money(r.grossProfit, true)}</TD>
                    {hasLoss ? <TD numeric>{r.lostKg.isZero() ? '—' : formatQuantityKg(r.lostKg)}</TD> : null}
                    {hasLoss ? <TD numeric>{r.kgLoss.local.isZero() ? '—' : money(r.kgLoss)}</TD> : null}
                    {hasOther ? <TD numeric>{r.otherCosts.local.isZero() ? '—' : money(r.otherCosts)}</TD> : null}
                    {hasExpenses ? <TD numeric>{money(r.totalExpenses)}</TD> : null}
                    {hasExpenses ? <TD numeric>{money(r.profit, true)}</TD> : null}
                  </TR>
                ))}
                {unsold.map((o) => (
                  <TR key={o.id} data-testid="shipment-no-sales">
                    <TD className="font-medium">
                      {o.shipments[0] ? (
                        <Link href={`/shipments/${o.shipments[0].id}`} className="text-forest-800 hover:text-gold-700">
                          {o.contractReference}
                        </Link>
                      ) : (
                        o.contractReference
                      )}
                    </TD>
                    <TD>{progressByOrder.get(o.id) ? <SalesProgressBar progress={progressByOrder.get(o.id)!} size="sm" className="w-40" /> : null}</TD>
                    <TD colSpan={6 + (hasLoss ? 3 : 0) + (hasOther ? 1 : 0) + (hasExpenses ? 2 : 0)} className="text-xs text-ink-subtle">No Sales Yet — its costs stay in stock</TD>
                  </TR>
                ))}
              </TBody>
              <TFoot>
                <tr>
                  <TD>All shipments</TD>
                  <TD />
                  <TD numeric>{formatQuantityKg(list.totals.soldKg)}</TD>
                  <TD numeric>{money(list.totals.sales)}</TD>
                  <TD numeric>{money(list.totals.purchaseCost)}</TD>
                  <TD numeric>{money(allFees(list.totals))}</TD>
                  {hasLoss ? <TD numeric>{money(list.totals.lostFees)}</TD> : null}
                  <TD numeric>{money(list.totals.cogs)}</TD>
                  <TD numeric>{money(list.totals.grossProfit, true)}</TD>
                  {hasLoss ? <TD numeric>{formatQuantityKg(list.totals.lostKg)}</TD> : null}
                  {hasLoss ? <TD numeric>{money(list.totals.kgLoss)}</TD> : null}
                  {hasOther ? <TD numeric>{money(list.totals.otherCosts)}</TD> : null}
                  {hasExpenses ? <TD numeric>{money(list.totals.totalExpenses)}</TD> : null}
                  {hasExpenses ? <TD numeric>{money(list.totals.profit, true)}</TD> : null}
                </tr>
              </TFoot>
            </Table>
          </TableWrap>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>From the shipments to Net Profit</CardTitle>
          <CardDescription>What belongs to no shipment, taking the shipments&rsquo; profit to the Profit and Loss&rsquo;s Net Profit.</CardDescription>
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <TableWrap className="rounded-none border-0 border-t">
            <Table data-testid="shipment-profit-bridge">
              <TBody>
                {recon.map(([label, v, href]) => (
                  <TR key={label}>
                    <TD>{href ? <Link href={href} className="hover:text-gold-700 hover:underline">{label}</Link> : label}</TD>
                    <TD numeric>{money(v)}</TD>
                  </TR>
                ))}
              </TBody>
              <TFoot>
                <tr data-testid="shipment-profit-net">
                  <TD>Net Profit</TD>
                  <TD numeric>{money(list.netProfit, true)}</TD>
                </tr>
              </TFoot>
            </Table>
          </TableWrap>
          <p className="px-4 py-3 text-xs text-ink-subtle">
            {list.netProfit.local.minus(list.statementNetProfit.local).abs().lessThan('0.01')
              ? `The same as the Profit and Loss for these dates: ${formatMoney(list.statementNetProfit.local, local)}.`
              : `Differs from the Profit and Loss (${formatMoney(list.statementNetProfit.local, local)}) — report this.`}{' '}
            {sharedRateNote(usdRate, local) ?? '≈ USD: the dollar books, each transaction at its own day’s rate.'}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
