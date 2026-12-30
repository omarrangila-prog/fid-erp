import Link from 'next/link';
import { AlertTriangle, Building2, Plus } from 'lucide-react';
import type { BillLedgerRent } from '@/lib/services/rent-bills';
import { monthLabel } from '@/lib/services/rent-bills';
import { EXPENSE_PAYMENT_LABEL } from '@/lib/services/expense-settlement';
import { formatDate, formatMoney } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Metric, MetricGrid } from '@/components/shared/stat-card';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/feedback';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';

const STATUS_TONE = { PAID: 'success', PARTIAL: 'progress', UNPAID: 'warning' } as const;

/**
 * The rent of whoever bills it on a ledger (the warehouse IPSEN): what they
 * billed, what was paid, and what is owed — the figure the balance sheet
 * carries in their name. Money paid with no bill entered says so and leads to
 * the bill, because until then the cost is missing from the profit and loss.
 */
export function LedgerRent({
  accountId,
  rent,
  currency,
  canEnter,
  canPay,
  description,
  picker,
  shipmentRent,
}: {
  accountId: string;
  rent: BillLedgerRent;
  currency: string;
  canEnter: boolean;
  canPay: boolean;
  description: string;
  picker: React.ReactNode;
  shipmentRent: React.ReactNode;
}) {
  const money = (v: Parameters<typeof formatMoney>[0]) => formatMoney(v, currency);
  const { billed, paid, outstanding, ahead } = rent.totals;
  const isAhead = ahead.greaterThan(0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Warehouse Rent"
        description={description}
        breadcrumbs={[{ label: 'Purchases', href: '/purchases' }, { label: 'Warehouse Rent' }]}
        actions={
          <>
            {canPay && outstanding.greaterThan(0) ? (
              <Button variant="outline" asChild>
                <Link href={`/accounting/journal/new?pay=${accountId}&amount=${outstanding.toFixed(2)}`} data-testid="rent-pay-ledger">
                  Pay {rent.name}
                </Link>
              </Button>
            ) : null}
            {canEnter ? (
              <Button asChild>
                <Link href={`/purchases/rent/new?ledger=${accountId}`} data-testid="rent-new">
                  <Plus />
                  New Rent Bill
                </Link>
              </Button>
            ) : null}
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        {picker}
        <Link href={`/reports/general-ledger?account=${accountId}`} className="text-sm font-medium text-forest-800 hover:underline">
          Full ledger
        </Link>
      </div>

      {isAhead ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" data-testid="rent-ahead">
          <p className="flex min-w-0 flex-1 basis-72 gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>
              <strong>{money(ahead)}</strong> was paid to {rent.name}, but the bill for it is not entered. Until it is, this rent is missing from the profit and loss, and the balance sheet
              shows {rent.name} below zero.
            </span>
          </p>
          {canEnter ? (
            <Button size="sm" asChild>
              <Link href={`/purchases/rent/new?ledger=${accountId}&amount=${ahead.toFixed(2)}`}>Enter the bill</Link>
            </Button>
          ) : null}
        </div>
      ) : null}

      <MetricGrid>
        <Metric label="Total billed" value={<span data-testid="rent-total-billed">{money(billed)}</span>} hint="The expense, in the month of each bill" />
        <Metric label="Total paid" value={<span data-testid="rent-total-paid">{money(paid)}</span>} />
        <Metric
          label={isAhead ? 'Paid ahead' : 'Still owed'}
          tone={outstanding.greaterThan(0) ? 'negative' : 'default'}
          value={<span data-testid="rent-balance">{money(isAhead ? ahead : outstanding)}</span>}
          hint={isAhead ? 'Paid with no bill entered' : `The liability to ${rent.name} on the balance sheet`}
        />
      </MetricGrid>

      {rent.bills.length === 0 ? (
        <EmptyState icon={Building2} title={`No bills from ${rent.name} yet`} description="Enter each month's bill with “New Rent Bill”, even when it will be paid later." />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Bills</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <TableWrap className="rounded-none border-0 border-t">
              <Table data-testid="rent-table">
                <THead>
                  <TR>
                    <TH>Month</TH>
                    <TH numeric>Billed</TH>
                    <TH numeric>Paid</TH>
                    <TH numeric>Still owed</TH>
                    <TH>Status</TH>
                    <TH>For</TH>
                  </TR>
                </THead>
                <TBody>
                  {rent.bills.map((b) => (
                    <TR key={b.key} data-testid="rent-row">
                      <TD className="font-medium">{monthLabel(b.date)}</TD>
                      <TD numeric>{money(b.billed)}</TD>
                      <TD numeric>{money(b.paid)}</TD>
                      <TD numeric>{money(b.outstanding)}</TD>
                      <TD>
                        <Badge tone={STATUS_TONE[b.status]}>{EXPENSE_PAYMENT_LABEL[b.status]}</Badge>
                      </TD>
                      <TD className="min-w-48 whitespace-normal">
                        <Link href={b.href} className="text-forest-800 hover:underline">
                          {b.what}
                        </Link>
                        {b.reference ? <span className="block text-[11px] text-ink-subtle">{b.reference}</span> : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
      )}

      {rent.payments.length ? (
        <Card>
          <CardHeader>
            <CardTitle>Payments</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <TableWrap className="rounded-none border-0 border-t">
              <Table data-testid="rent-payments">
                <THead>
                  <TR>
                    <TH>Date</TH>
                    <TH>Details</TH>
                    <TH>Paid from</TH>
                    <TH numeric>Amount</TH>
                  </TR>
                </THead>
                <TBody>
                  {rent.payments.map((p) => (
                    <TR key={p.key}>
                      <TD>{formatDate(p.date)}</TD>
                      <TD>
                        <Link href={p.href} className="text-forest-800 hover:underline">
                          {p.what}
                        </Link>
                        {p.reference ? <span className="block text-[11px] text-ink-subtle">{p.reference}</span> : null}
                      </TD>
                      <TD>{p.from || '—'}</TD>
                      <TD numeric>{money(p.amount)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
      ) : null}

      {shipmentRent}
    </div>
  );
}
