import type { Metadata } from 'next';
import { getReportUsdRate, reportUsd } from '@/lib/services/management-fx';
import { can, requirePageAccessAll } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { formatDate, formatMoney, formatPercent, formatQuantityKg, dayParam, companyToday } from '@/lib/format';
import { Decimal } from '@/lib/money';
import { getSalesBy, type SalesDimension } from '@/lib/services/reports';
import { PageHeader } from '@/components/shared/page-header';
import { ExportLinks } from '@/components/shared/export-links';
import { exportHref } from '@/components/shared/excel-link';
import { CustomizePanel } from '@/components/reports/customize-panel';
import { FilterChips } from '@/components/shared/filter-bar';
import { DateRangePicker } from '@/components/shared/date-range';
import { ReportShareButton } from '@/components/share/report-share-button';
import { PrintHeader } from '@/components/shared/print-header';
import { SharedRateNote } from '@/components/shared/shared-rate-note';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/feedback';
import { StatementHeader, FavouriteStar } from '@/components/reports/report-statement';
import { SalesByRows } from '@/app/(app)/reports/sales-by/rows';

export const metadata: Metadata = { title: 'Sales by' };
export const dynamic = 'force-dynamic';

const DIMENSIONS: Array<{ key: SalesDimension; label: string }> = [
  { key: 'customer', label: 'Customer' },
  { key: 'item', label: 'Item' },
  { key: 'shipment', label: 'Shipment' },
  { key: 'warehouse', label: 'Warehouse' },
  { key: 'batch', label: 'Batch' },
];

/**
 * Sales by customer, by item, by shipment, by warehouse or by batch —
 * summary and detail in one report. Every row is the sum of posted invoice
 * lines and opens into them, so the summary is checkable line by line and
 * the totals agree with the profit and loss.
 */
export default async function SalesByPage({
  searchParams,
}: {
  searchParams: Promise<{ by?: string; from?: string; to?: string }>;
}) {
  const query = await searchParams;
  const user = await requirePageAccessAll([PERMISSIONS.REPORTS_VIEW, PERMISSIONS.SALES_VIEW]);
  const showCost = can(user, PERMISSIONS.PROFITS_VIEW);
  const by = (DIMENSIONS.some((d) => d.key === query.by) ? query.by : 'customer') as SalesDimension;
  // Today on the company's own clock, not the server's.
  const today = companyToday(user.activeCompany.timezone);
  const from = dayParam(query.from) ?? new Date(Date.UTC(today.getUTCFullYear(), 0, 1));
  const to = dayParam(query.to) ?? today;

  const rows = await getSalesBy({ companyId: user.activeCompany.id, from, to, by });
  const sum = (pick: (r: (typeof rows)[number]) => Decimal) => rows.reduce((a, r) => a.plus(pick(r)), new Decimal(0));
  // The company's currency first — Morocco invoices in dirhams — with the
  // USD equivalent under each figure.
  const local = user.activeCompany.localCurrency;
  // Morocco and Pakistan: dollars at the shared PO rate.
  const usdRate = await getReportUsdRate(user.activeCompany.id);
  const revenue = sum((r) => r.revenueLocal);
  const cost = sum((r) => r.costLocal);
  const gross = revenue.minus(cost);
  const revenueUsd = sum((r) => r.revenueUsd);
  const costUsd = sum((r) => r.costUsd);
  const pair = (amount: Decimal, usd: Decimal) => (
    <>
      {formatMoney(amount, local)}
      {local !== 'USD' ? <span className="block text-[11px] font-normal text-ink-subtle">≈ {formatMoney(reportUsd(amount, usd, usdRate), 'USD')}</span> : null}
    </>
  );
  const label = DIMENSIONS.find((d) => d.key === by)!.label;
  const title = `Sales by ${label}`;
  const fromStr = from.toISOString().slice(0, 10);
  const toStr = to.toISOString().slice(0, 10);

  return (
    <div className="space-y-4">
      <PageHeader
        title={title}
        description="What sold, to whom, from where, and what it cost — summary rows that open into the invoice lines behind them."
        breadcrumbs={[{ label: 'Reports', href: '/reports' }, { label: title }]}
        actions={
          <>
            <FavouriteStar href={`/reports/sales-by?by=${by}`} label={title} />
            <ExportLinks href={exportHref('sales-by', { by, from: fromStr, to: toStr })} />
            <CustomizePanel report={title} fields={['period']} />
            <ReportShareButton report="sales-by" />
          </>
        }
      />
      <PrintHeader title={title} companyName={user.activeCompany.name} currency={user.activeCompany.localCurrency} country={user.activeCompany.country} />

      <div className="flex flex-wrap items-start gap-x-3 gap-y-2 print:hidden">
        <DateRangePicker defaultFrom={fromStr} defaultTo={toStr} />
        <FilterChips
          label="Group by"
          options={DIMENSIONS.map((d) => ({ value: d.key, label: d.label, href: `/reports/sales-by?by=${d.key}&from=${fromStr}&to=${toStr}` }))}
          value={by}
        />
      </div>

      {rows.length === 0 ? (
        <EmptyState title="No sales in this period" description="Nothing was invoiced between these dates." />
      ) : (
        <Card>
          <CardContent className="px-2 pb-4 pt-2 sm:px-4">
            <StatementHeader company={user.activeCompany.name} title={title} period={`${formatDate(from)} – ${formatDate(to)}`} />
            <SalesByRows
              showCost={showCost}
              totals={{
                quantity: formatQuantityKg(sum((r) => r.quantityKg)),
                revenue: pair(revenue, revenueUsd),
                cost: pair(cost, costUsd),
                gross: pair(gross, revenueUsd.minus(costUsd)),
                margin: revenue.isZero() ? '—' : formatPercent(gross.dividedBy(revenue).times(100)),
              }}
              rows={rows.map((r) => ({
                key: r.key,
                label: r.label,
                href: r.href,
                invoices: r.invoices,
                quantity: formatQuantityKg(r.quantityKg),
                revenue: pair(r.revenueLocal, r.revenueUsd),
                cost: pair(r.costLocal, r.costUsd),
                gross: pair(r.grossProfitLocal, r.grossProfitUsd),
                margin: r.revenueLocal.isZero() ? '—' : formatPercent(r.marginPct),
                negative: r.grossProfitLocal.isNegative(),
                detail: r.detail.map((d, i) => ({
                  key: `${d.invoiceId}-${i}`,
                  invoice: d.invoiceLabel,
                  href: `/sales/${d.invoiceId}`,
                  date: formatDate(d.invoiceDate),
                  customer: d.customerName,
                  item: d.itemName,
                  warehouse: d.warehouseName ?? '—',
                  batch: d.batchNumber ?? '—',
                  shipment: d.shipmentReference ?? '—',
                  quantity: formatQuantityKg(d.quantityKg),
                  price: d.quantityKg.greaterThan(0) ? formatMoney(d.revenueLocal.dividedBy(d.quantityKg), local) : '—',
                  revenue: pair(d.revenueLocal, d.revenueUsd),
                  cost: pair(d.costLocal, d.costUsd),
                })),
              }))}
            />
          </CardContent>
        </Card>
      )}
      <SharedRateNote rate={usdRate} currency={local} />
    </div>
  );
}
