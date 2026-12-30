import type { Metadata } from 'next';
import { getReportUsdRate } from '@/lib/services/management-fx';
import Link from 'next/link';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getExpenseReport, getExpenseSplit, getJournalExpenseReport, mergeExpenseRows, type ExpenseGrouping } from '@/lib/services/reports';
import { dec, type Decimal } from '@/lib/money';
import { formatMoney, formatDate, dayParam, companyToday } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { DateRangePicker } from '@/components/shared/date-range';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';
import { ReportShareButton } from '@/components/share/report-share-button';
import { exportHref } from '@/components/shared/excel-link';
import { ExportLinks } from '@/components/shared/export-links';
import { PrintHeader } from '@/components/shared/print-header';
import { SharedRateNote } from '@/components/shared/shared-rate-note';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Expense Report' };
export const dynamic = 'force-dynamic';

const GROUPS = [
  { key: 'type', label: 'By type' },
  { key: 'category', label: 'By category' },
  { key: 'shipment', label: 'By job' },
  { key: 'payee', label: 'By payee' },
  { key: 'month', label: 'By month' },
] as const;

export default async function ExpenseReportPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; groupBy?: string }>;
}) {
  const { from, to, groupBy } = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.EXPENSES_VIEW);

  const fromDate = dayParam(from) ?? new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));
  // Today on the company's own clock, not the server's: Dubai is four hours ahead of UTC.
  const toDate = dayParam(to) ?? companyToday(user.activeCompany.timezone);
  const grouping = (GROUPS.find((g) => g.key === groupBy)?.key ?? 'type') as ExpenseGrouping;

  const [voucherRows, journalRows, split] = await Promise.all([
    getExpenseReport({ companyId: user.activeCompany.id, from: fromDate, to: toDate, groupBy: grouping }),
    getJournalExpenseReport({ companyId: user.activeCompany.id, from: fromDate, to: toDate, groupBy: grouping }),
    getExpenseSplit({ companyId: user.activeCompany.id, from: fromDate, to: toDate }),
  ]);
  // Every cost in one list: expense vouchers, and the costs entered as journal
  // entries, each counted once.
  const rows = mergeExpenseRows(voucherRows, journalRows);

  // In the company's own currency, as the bills were paid; USD underneath.
  const local = user.activeCompany.localCurrency;
  const total = rows.reduce((a, r) => a.plus(r.amountLocal), dec(0));
  // Morocco and Pakistan: dollars are the local figures ÷ the shared PO rate.
  const usdRate = await getReportUsdRate(user.activeCompany.id);
  const rowUsd = (r: (typeof rows)[number]) => (usdRate ? r.amountLocal.dividedBy(usdRate) : r.amountUsd);
  const totalUsd = rows.reduce((a, r) => a.plus(rowUsd(r)), dec(0));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Expense Report"
        description={`Posted costs · ${formatDate(fromDate)} to ${formatDate(toDate)}`}
        breadcrumbs={[{ label: 'Reports', href: '/reports' }, { label: 'Expenses' }]}
        actions={
          <>
            <ExportLinks href={exportHref('expenses', { from, to, groupBy: grouping })} />
            <ReportShareButton report="expense-report" />
          </>
        }
      />
      <PrintHeader
        title="Expense Report"
        companyName={user.activeCompany.name} currency={user.activeCompany.localCurrency}
        country={user.activeCompany.country}
      />

      <div className="flex flex-wrap items-end justify-between gap-3">
        <DateRangePicker defaultFrom={fromDate.toISOString().slice(0, 10)} defaultTo={toDate.toISOString().slice(0, 10)} />
        <div className="inline-flex rounded-lg border border-line-strong p-0.5">
          {GROUPS.map((group) => (
            <Link
              key={group.key}
              href={`/reports/expenses?from=${fromDate.toISOString().slice(0, 10)}&to=${toDate.toISOString().slice(0, 10)}&groupBy=${group.key}`}
              className={cn(
                'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                grouping === group.key ? 'bg-forest-800 text-white' : 'text-ink-muted hover:text-ink',
              )}
            >
              {group.label}
            </Link>
          ))}
        </div>
      </div>

      {/* A figure with nothing in it is not shown. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <SplitTile
          label="Into the cost of the coffee"
          amount={split.capitalisedLocal}
          value={formatMoney(split.capitalisedLocal, local)}
          usd={formatMoney(split.capitalisedUsd, 'USD')}
          note="Clearing, freight, duty and the rest. Reaches the profit and loss as cost of sales when the coffee is sold, not before."
        />
        <SplitTile
          label="Shipment costs charged to the period"
          amount={split.shipmentPeriodLocal}
          value={formatMoney(split.shipmentPeriodLocal, local)}
          usd={formatMoney(split.shipmentPeriodUsd, 'USD')}
          note="Booked to a job so it shows on that job's cost report, but not part of what the coffee cost."
        />
        <SplitTile
          label="General company expenses"
          amount={split.generalLocal}
          value={formatMoney(split.generalLocal, local)}
          usd={formatMoney(split.generalUsd, 'USD')}
          note="Meals, rent, utilities, travel. Nothing to do with any consignment."
        />
        {split.roastingLocal.isZero() ? null : (
          <SplitTile
            label="Roasting bills"
            amount={split.roastingLocal}
            value={formatMoney(split.roastingLocal, local)}
            usd={formatMoney(split.roastingUsd, 'USD')}
            note="What the roaster charged. Part of the roasted coffee's cost per KG, so it reaches the profit and loss as cost of sales when the roasted coffee is sold."
          />
        )}
        {split.blendingLocal.isZero() ? null : (
          <SplitTile
            label="Blending expenses"
            amount={split.blendingLocal}
            value={formatMoney(split.blendingLocal, local)}
            usd={formatMoney(split.blendingUsd, 'USD')}
            note="Entered in Blend Calculation. Part of the blend's cost per KG, so it reaches the profit and loss as cost of sales when the blend is sold."
          />
        )}
        <SplitTile
          label="Expenses entered as journal entries"
          amount={split.journalLocal}
          value={formatMoney(split.journalLocal, local)}
          usd={formatMoney(split.journalUsd, 'USD')}
          note="Fuel, bank charges, permits, gifts, commission — costs posted by a journal entry rather than an expense voucher."
        />
        <SplitTile
          label="All expenses"
          amount={split.totalSpendLocal}
          value={formatMoney(split.totalSpendLocal, local)}
          usd={formatMoney(split.totalSpendUsd, 'USD')}
          note={`Of which ${formatMoney(split.periodChargeLocal, local)} is this period's operating expenses on the Profit and Loss. The rest went into the cost of the coffee.`}
          strong
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Costs {GROUPS.find((g) => g.key === grouping)?.label.toLowerCase()}</CardTitle>
          <CardDescription>
            Every cost together — expense vouchers and costs entered as journal entries, each counted once. Shipment
            costs that went into the coffee and the period&rsquo;s operating expenses are separated in the figures above.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <TableWrap className="rounded-none border-0 border-t">
            <Table>
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>
                    {grouping === 'category'
                      ? 'Category'
                      : grouping === 'shipment'
                        ? 'Job'
                        : grouping === 'payee'
                          ? 'Payee'
                          : grouping === 'type'
                            ? 'Expense type'
                            : 'Month'}
                  </TH>
                  <TH numeric>Entries</TH>
                  <TH numeric>Amount {local}</TH>
                  <TH numeric>≈ USD</TH>
                  <TH numeric>Share</TH>
                </TR>
              </THead>
              <TBody>
                {rows.length === 0 ? (
                  <TR>
                    <TD colSpan={5} className="py-8 text-center text-xs text-ink-subtle">
                      No posted expenses in this period.
                    </TD>
                  </TR>
                ) : (
                  rows.map((row) => {
                    const share = total.greaterThan(0) ? row.amountLocal.dividedBy(total).times(100) : dec(0);
                    return (
                      <TR key={row.key}>
                        <TD className="font-medium">{row.label}</TD>
                        <TD numeric>{row.count}</TD>
                        <TD numeric className="font-semibold">{formatMoney(row.amountLocal, local)}</TD>
                        <TD numeric className="text-ink-muted">{formatMoney(rowUsd(row), 'USD')}</TD>
                        <TD numeric>
                          <span className="flex items-center justify-end gap-2">
                            <span className="h-1.5 w-16 overflow-hidden rounded-full bg-forest-100">
                              <span className="block h-full bg-forest-500" style={{ width: `${Number(share)}%` }} />
                            </span>
                            <span className="text-xs text-ink-muted">{share.toFixed(1)}%</span>
                          </span>
                        </TD>
                      </TR>
                    );
                  })
                )}
              </TBody>
              <TFoot>
                <tr>
                  <TD>Total</TD>
                  <TD numeric>{rows.reduce((a, r) => a + r.count, 0)}</TD>
                  <TD numeric>{formatMoney(total, local)}</TD>
                  <TD numeric>{formatMoney(totalUsd, 'USD')}</TD>
                  <TD />
                </tr>
              </TFoot>
            </Table>
          </TableWrap>
        </CardContent>
      </Card>
      <SharedRateNote rate={usdRate} currency={user.activeCompany.localCurrency} />
    </div>
  );
}

function SplitTile({
  label,
  value,
  usd,
  note,
  strong,
  amount,
}: {
  /** The figure itself: nothing in it, nothing shown. */
  amount: Decimal;
  label: string;
  value: string;
  usd?: string;
  note: string;
  strong?: boolean;
}) {
  if (amount.isZero()) return null;
  return (
    <div className={strong ? 'rounded-xl border border-forest-200 bg-forest-50/50 p-4' : 'rounded-xl border border-line bg-surface p-4'}>
      <p className="text-xs font-medium text-ink-muted">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-ink">{value}</p>
      {usd ? <p className="text-xs tabular-nums text-ink-subtle">≈ {usd}</p> : null}
      <p className="mt-1.5 text-[11px] leading-relaxed text-ink-subtle">{note}</p>
    </div>
  );
}
