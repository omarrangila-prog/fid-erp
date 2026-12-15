import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS, KG_LOSS_REASON_LABELS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { dec } from '@/lib/money';
import { listKgLosses } from '@/lib/services/kg-loss';
import { getReportUsdRate, reportUsd, sharedRateNote } from '@/lib/services/management-fx';
import { formatMoney, formatDate, formatQuantityKg, dayParam, companyToday } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { DateRangePicker } from '@/components/shared/date-range';
import { Metric, MetricGrid } from '@/components/shared/stat-card';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';
import { EmptyState } from '@/components/ui/feedback';
import { exportHref } from '@/components/shared/excel-link';
import { ExportLinks } from '@/components/shared/export-links';
import { PrintHeader } from '@/components/shared/print-header';

export const metadata: Metadata = { title: 'Shipment Loss' };
export const dynamic = 'force-dynamic';

function startOfYear() {
  return new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
}

/**
 * Shipment Loss, opened from the Profit and Loss: every KG loss in the
 * period, batch by batch, at its shipment's average landed cost — the active
 * company's only.
 */
export default async function KgLossReportPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const { from, to } = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_VIEW);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const fromDate = dayParam(from) ?? startOfYear();
  const toDate = dayParam(to) ?? companyToday(user.activeCompany.timezone);
  const fromInput = fromDate.toISOString().slice(0, 10);
  const toInput = toDate.toISOString().slice(0, 10);

  const [usdRate, rows, ledger] = await Promise.all([
    getReportUsdRate(companyId),
    listKgLosses({ companyId, from: fromDate, to: toDate }),
    // The Profit and Loss line itself, for the check below.
    prisma.$queryRaw<Array<{ local: string | null }>>`
      SELECT SUM(jl."debitLocal" - jl."creditLocal")::text AS local
        FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
       WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = 'KG_LOSS_EXPENSE'
         AND je."entryDate" BETWEEN ${fromDate}::date AND ${toDate}::date`,
  ]);
  const totalKg = rows.reduce((t, r) => t.plus(r.quantityKg), dec(0));
  const totalLocal = rows.reduce((t, r) => t.plus(r.amountLocal), dec(0));
  const totalUsd = reportUsd(totalLocal, rows.reduce((t, r) => t.plus(r.amountUsd), dec(0)), usdRate);
  const ledgerLocal = dec(ledger[0]?.local ?? 0);
  const showUsd = local !== 'USD';

  return (
    <div className="print-landscape space-y-6">
      <PageHeader
        title="Shipment Loss"
        description={`${user.activeCompany.name} · ${formatDate(fromDate)} to ${formatDate(toDate)}`}
        breadcrumbs={[
          { label: 'Reports', href: '/reports' },
          { label: 'Profit & Loss', href: `/reports/profit-loss?from=${fromInput}&to=${toInput}` },
          { label: 'Shipment Loss' },
        ]}
        actions={<ExportLinks href={exportHref('kg-loss', { from: fromInput, to: toInput })} />}
      />
      <PrintHeader title="Shipment Loss" companyName={user.activeCompany.name} currency={local} country={user.activeCompany.country} />
      <div className="print:hidden">
        <DateRangePicker defaultFrom={fromInput} defaultTo={toInput} />
      </div>

      <MetricGrid>
        <Metric label="KG lost" value={formatQuantityKg(totalKg)} />
        <Metric label="Shipment Loss" value={formatMoney(totalLocal, local)} hint={showUsd ? `≈ ${formatMoney(totalUsd, 'USD')}` : undefined} tone="negative" />
        <Metric label="Records" value={String(rows.length)} />
      </MetricGrid>

      {rows.length === 0 ? (
        <EmptyState title="No KG loss in this period" description="KG losses are recorded on the shipment page, with “Record KG Loss”." />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Each KG loss</CardTitle>
            <CardDescription>
              Weight lost from stock, valued at the shipment&rsquo;s average landed cost per KG — purchase plus the shipment costs added to the
              coffee. Part of total expenses, deducted once: never a sale, never in cost of goods sold.
            </CardDescription>
          </CardHeader>
          <CardContent className="px-0 pb-0">
            <TableWrap className="rounded-none border-0 border-t" data-wide-sheet>
              <Table data-testid="kg-loss-report">
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH>Date</TH>
                    <TH>No.</TH>
                    <TH>Shipment / contract</TH>
                    <TH>Item</TH>
                    <TH>Container</TH>
                    <TH>Batch</TH>
                    <TH>Warehouse</TH>
                    <TH numeric>KG</TH>
                    <TH numeric>Cost / KG ({local})</TH>
                    <TH numeric>Total ({local})</TH>
                    <TH>Reason</TH>
                  </TR>
                </THead>
                <TBody>
                  {rows.map((r) => (
                    <TR key={r.id}>
                      <TD className="whitespace-nowrap">{formatDate(r.lossDate)}</TD>
                      <TD className="whitespace-nowrap text-xs">{r.lossNumber}</TD>
                      <TD className="font-medium">
                        <Link href={`/shipments/${r.shipmentId}#kg-loss`} className="text-forest-800 hover:text-gold-700">
                          {r.reference}
                        </Link>
                      </TD>
                      <TD>{r.itemName}</TD>
                      <TD>{r.containerNumber ?? '—'}</TD>
                      <TD className="font-mono text-xs">{r.batchNumber}</TD>
                      <TD className="text-ink-muted">{r.warehouseName}</TD>
                      <TD numeric>{formatQuantityKg(r.quantityKg)}</TD>
                      <TD numeric>{formatMoney(r.costPerKgLocal, local)}</TD>
                      <TD numeric>
                        <span className="block">{formatMoney(r.amountLocal, local)}</span>
                        {showUsd ? <span className="block text-[11px] text-ink-subtle">≈ {formatMoney(reportUsd(r.amountLocal, r.amountUsd, usdRate), 'USD')}</span> : null}
                      </TD>
                      <TD>
                        {KG_LOSS_REASON_LABELS[r.reason]}
                        {r.remarks ? <span className="block text-xs text-ink-muted">{r.remarks}</span> : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
                <TFoot>
                  <tr>
                    <TD colSpan={7}>Total</TD>
                    <TD numeric data-testid="kg-loss-report-total-kg">{formatQuantityKg(totalKg)}</TD>
                    <TD />
                    <TD numeric data-testid="kg-loss-report-total">
                      <span className="block">{formatMoney(totalLocal, local)}</span>
                      {showUsd ? <span className="block text-[11px] text-ink-subtle">≈ {formatMoney(totalUsd, 'USD')}</span> : null}
                    </TD>
                    <TD />
                  </tr>
                </TFoot>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
      )}
      {usdRate ? <p className="text-xs text-ink-subtle">{sharedRateNote(usdRate, local)}</p> : null}
      <p className="text-xs text-ink-subtle" data-testid="kg-loss-report-check">
        {ledgerLocal.minus(totalLocal).abs().lessThan('0.01')
          ? `The same as the Profit and Loss line for these dates: ${formatMoney(ledgerLocal, local)}.`
          : `The Profit and Loss line for these dates is ${formatMoney(ledgerLocal, local)}: a shipment cost added after a loss reaches the lost KG on the day it is posted, which can fall in another period. The P&L shows the difference on its own line.`}
      </p>
    </div>
  );
}
