import type { Metadata } from 'next';
import Link from 'next/link';
import { Building2, Plus } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { dec } from '@/lib/money';
import { getRentLedger, monthLabel } from '@/lib/services/rent-bills';
import { EXPENSE_PAYMENT_LABEL } from '@/lib/services/expense-settlement';
import { formatDate, formatMoney } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Metric, MetricGrid } from '@/components/shared/stat-card';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/feedback';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { MatchPaymentButton, SupplierPicker } from '@/app/(app)/purchases/rent/rent-client';

export const metadata: Metadata = { title: 'Supplier Rent' };
export const dynamic = 'force-dynamic';

const STATUS_TONE = { PAID: 'success', PARTIAL: 'progress', UNPAID: 'warning' } as const;

/**
 * A supplier's monthly rent in one place: every bill, what paid it, and what
 * is still owed. Below it, the rent booked on shipments before monthly bills
 * existed and the bank payments not yet matched to a bill — shown for the
 * operator to reconcile, never changed from here.
 */
export default async function SupplierRentPage({ searchParams }: { searchParams: Promise<{ vendor?: string }> }) {
  const user = await requirePageAccess(PERMISSIONS.EXPENSES_VIEW);
  const { vendor } = await searchParams;
  const ledger = await getRentLedger(user.activeCompany.id, vendor || null);
  const cur = ledger.localCurrency;
  const money = (v: Parameters<typeof formatMoney>[0]) => formatMoney(v, cur);
  const canEnter = can(user, PERMISSIONS.EXPENSES_POST);
  const canPay = can(user, PERMISSIONS.PAYMENTS_POST);
  const vendorName = ledger.vendors.find((v) => v.id === ledger.vendorId)?.name;
  const taxDiffers = !ledger.totals.expense.equals(ledger.totals.billed);
  const open = ledger.vouchers.filter((v) => v.availableLocal.greaterThan('0.005'));
  const voucherChoices = open.map((v) => ({
    id: v.id,
    label: `${v.entryNumber} · ${formatDate(v.entryDate)} · ${v.description} · ${money(v.availableLocal)} left`,
    available: v.availableLocal.toFixed(2),
  }));
  const shipmentTotal = ledger.shipmentRent.reduce((t, e) => t.plus(e.amountLocal), dec(0));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Supplier Rent"
        description="Monthly rent bills from a supplier: charged to Rent Expense in the month they are for, owed on the supplier's account until paid."
        breadcrumbs={[{ label: 'Purchases', href: '/purchases' }, { label: 'Supplier Rent' }]}
        actions={
          canEnter ? (
            <Button asChild>
              <Link href={`/purchases/rent/new${ledger.vendorId ? `?vendor=${ledger.vendorId}` : ''}`} data-testid="rent-new">
                <Plus />
                New Rent Bill
              </Link>
            </Button>
          ) : null
        }
      />

      <div className="flex items-center gap-3">
        <SupplierPicker vendors={ledger.vendors} value={ledger.vendorId ?? ''} />
        {ledger.vendorId ? (
          <Link href={`/ledgers/vendors/${ledger.vendorId}`} className="text-sm font-medium text-forest-800 hover:underline">
            Full supplier ledger
          </Link>
        ) : null}
      </div>

      <MetricGrid>
        <Metric label="Total billed" value={<span data-testid="rent-total-billed">{money(ledger.totals.billed)}</span>} hint={taxDiffers ? 'Invoice totals, tax included' : undefined} />
        <Metric label="Total paid" value={<span data-testid="rent-total-paid">{money(ledger.totals.paid)}</span>} />
        <Metric label="Balance payable" tone={ledger.totals.outstanding.greaterThan(0) ? 'negative' : 'default'} value={<span data-testid="rent-balance">{money(ledger.totals.outstanding)}</span>} hint="Owed on the supplier's account" />
        {taxDiffers ? (
          <Metric label="Rent expense in P&L" value={<span data-testid="rent-expense">{money(ledger.totals.expense)}</span>} hint="Before recoverable tax, which is claimed back, not a cost" />
        ) : null}
      </MetricGrid>

      {ledger.rows.length === 0 ? (
        <EmptyState icon={Building2} title={vendorName ? `No rent bills from ${vendorName} yet` : 'No rent bills yet'} description="Enter each month's bill with “New Rent Bill”." />
      ) : (
        <Card>
          <CardContent className="p-0">
            <TableWrap>
              <Table data-testid="rent-table">
                <THead>
                  <TR>
                    <TH>Bill date</TH>
                    <TH>Rent month</TH>
                    {ledger.vendorId ? null : <TH>Supplier</TH>}
                    <TH>Reference</TH>
                    <TH numeric>Billed</TH>
                    <TH numeric>Paid</TH>
                    <TH numeric>Outstanding</TH>
                    <TH>Status</TH>
                    <TH>Paid by</TH>
                    <TH numeric>Running balance</TH>
                    <TH className="text-right">Actions</TH>
                  </TR>
                </THead>
                <TBody>
                  {ledger.rows.map((r) => (
                    <TR key={r.expenseId} data-testid="rent-row">
                      <TD>{formatDate(r.billDate)}</TD>
                      <TD className="font-medium">{monthLabel(r.rentMonth)}</TD>
                      {ledger.vendorId ? null : <TD>{r.vendorName}</TD>}
                      <TD>
                        <Link href={`/finance/expenses/${r.expenseId}`} className="text-forest-800 hover:underline">
                          {r.reference ?? 'Open bill'}
                        </Link>
                      </TD>
                      <TD numeric>
                        {money(r.billed)}
                        {!r.expense.equals(r.billed) ? <span className="block text-[11px] text-ink-subtle">Rent expense {money(r.expense)}</span> : null}
                      </TD>
                      <TD numeric>{money(r.paid)}</TD>
                      <TD numeric>{money(r.outstanding)}</TD>
                      <TD>
                        <Badge tone={STATUS_TONE[r.status]}>{EXPENSE_PAYMENT_LABEL[r.status]}</Badge>
                      </TD>
                      <TD className="text-xs">
                        {r.payments.length === 0 ? (
                          <span className="text-ink-subtle">—</span>
                        ) : (
                          r.payments.map((p) => (
                            <Link key={p.id} href={`/finance/payments/${p.id}`} className="block text-forest-800 hover:underline">
                              {formatDate(p.date)} · {money(p.amount)} · {p.how}
                            </Link>
                          ))
                        )}
                      </TD>
                      <TD numeric className="font-medium">{money(r.running)}</TD>
                      <TD className="text-right">
                        {canPay && r.status !== 'PAID' ? (
                          <span className="inline-flex gap-2">
                            <MatchPaymentButton
                              expenseId={r.expenseId}
                              billLabel={`${r.vendorName} · rent for ${monthLabel(r.rentMonth)}`}
                              outstanding={r.outstanding.toFixed(2)}
                              currency={cur}
                              vouchers={voucherChoices}
                            />
                            <Button size="sm" asChild>
                              <Link href={`/finance/unpaid-expenses?settle=${r.expenseId}`} data-testid="rent-pay">
                                Pay
                              </Link>
                            </Button>
                          </span>
                        ) : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>To reconcile: rent booked on shipments</CardTitle>
          <CardDescription>
            Rent entered as a shipment cost before monthly bills. Each one sits in that shipment&apos;s landed cost and, while unpaid, in Accrued Expenses. Where a monthly bill covers the same rent,
            the shipment entry counts it twice: open it and use Delete (it is reversed, not erased) once the bill is entered. An entry paid in cash when it was booked carries a real payment —
            correct it rather than delete it. Nothing here changes on its own.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {ledger.shipmentRent.length === 0 ? (
            <p className="px-6 pb-6 text-sm text-ink-muted">No rent is booked on a shipment.</p>
          ) : (
            <TableWrap className="rounded-none border-0 border-t">
              <Table data-testid="rent-shipment-table">
                <THead>
                  <TR>
                    <TH>Date</TH>
                    <TH>Shipment</TH>
                    <TH>Description</TH>
                    <TH numeric>Amount</TH>
                    <TH>Paid</TH>
                    <TH>Check</TH>
                  </TR>
                </THead>
                <TBody>
                  {ledger.shipmentRent.map((e) => (
                    <TR key={e.expenseId}>
                      <TD>{formatDate(e.date)}</TD>
                      <TD>{e.shipment ?? '—'}</TD>
                      <TD>
                        <Link href={`/finance/expenses/${e.expenseId}`} className="text-forest-800 hover:underline">
                          {e.description}
                        </Link>
                      </TD>
                      <TD numeric>{money(e.amountLocal)}</TD>
                      <TD className="text-xs">{e.paidAtBooking ? `Paid from ${e.paidAtBooking}` : 'Booked unpaid'}</TD>
                      <TD>
                        {e.sameMonthBill ? (
                          <Badge tone="danger">Possible duplicate of the {monthLabel(e.month)} bill</Badge>
                        ) : (
                          <Badge tone="neutral">No {monthLabel(e.month)} bill yet</Badge>
                        )}
                      </TD>
                    </TR>
                  ))}
                  <TR>
                    <TD colSpan={3} className="font-medium">
                      Total still booked on shipments
                    </TD>
                    <TD numeric className="font-medium">{money(shipmentTotal)}</TD>
                    <TD colSpan={2} />
                  </TR>
                </TBody>
              </Table>
            </TableWrap>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Bank payments made by journal voucher</CardTitle>
          <CardDescription>
            Money paid out of cash or bank against Accrued Expenses by a journal voucher. Use Match Payment on a bill to say which bill it paid — the bank is not touched again.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {ledger.vouchers.length === 0 ? (
            <p className="px-6 pb-6 text-sm text-ink-muted">No such payments.</p>
          ) : (
            <TableWrap className="rounded-none border-0 border-t">
              <Table data-testid="rent-voucher-table">
                <THead>
                  <TR>
                    <TH>Date</TH>
                    <TH>Voucher</TH>
                    <TH>Description</TH>
                    <TH>Paid from</TH>
                    <TH numeric>Paid</TH>
                    <TH numeric>Matched to bills</TH>
                    <TH numeric>Not yet matched</TH>
                  </TR>
                </THead>
                <TBody>
                  {ledger.vouchers.map((v) => (
                    <TR key={v.id}>
                      <TD>{formatDate(v.entryDate)}</TD>
                      <TD>
                        <Link href={`/accounting/journal/${v.id}`} className="text-forest-800 hover:underline">
                          {v.entryNumber}
                        </Link>
                      </TD>
                      <TD>{v.description}</TD>
                      <TD className="text-xs">{v.paidFrom}</TD>
                      <TD numeric>{money(v.paidLocal)}</TD>
                      <TD numeric>{money(v.matchedLocal)}</TD>
                      <TD numeric>{money(v.availableLocal)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
