import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { getCustomerReceivablesSummary } from '@/lib/services/receivables';
import { getConsolidatedPoRate, atPoRate } from '@/lib/services/management-fx';
import { formatMoney } from '@/lib/format';
import { dec } from '@/lib/money';
import { PageHeader } from '@/components/shared/page-header';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';
import { RowActions } from '@/components/shared/row-actions';
import { EmptyState } from '@/components/ui/feedback';
import { Card } from '@/components/ui/card';

export const metadata: Metadata = { title: 'Customer Ledgers' };
export const dynamic = 'force-dynamic';

/**
 * Every customer and what they owe, with the company's total on top.
 *
 * The client asked for this many times: open the Customer Ledger and see at
 * once what all the customers owe together, then who owes it. One source —
 * the open invoices, each less what was received and credited against it —
 * for the cards, the rows and the total row, so they cannot disagree; the
 * dashboard's Customer Receivables reads the same figure.
 */
export default async function CustomerLedgersPage() {
  const user = await requirePageAccess(PERMISSIONS.LEDGERS_VIEW);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;

  const [customers, summary, fx] = await Promise.all([
    prisma.customer.findMany({
      where: { companyId },
      orderBy: { customerName: 'asc' },
      select: { id: true, customerName: true, primaryCurrency: true, country: true },
    }),
    getCustomerReceivablesSummary(companyId),
    getConsolidatedPoRate(companyId),
  ]);

  const rowsByCustomer = new Map<string, typeof summary.rows>();
  for (const r of summary.rows) rowsByCustomer.set(r.customerId, [...(rowsByCustomer.get(r.customerId) ?? []), r]);
  // Customers with something to show first, largest balance first; the rest after, by name.
  const ordered = [...customers].sort((a, b) => {
    const owe = (id: string) => (rowsByCustomer.get(id) ?? []).reduce((t, r) => t.plus(r.outstandingLocal), dec(0));
    const diff = owe(b.id).comparedTo(owe(a.id));
    return diff !== 0 ? diff : a.customerName.localeCompare(b.customerName);
  });
  const usd = atPoRate(summary.totalOutstandingLocal, fx);
  const oneCurrency = summary.byCurrency.length <= 1;
  const total = (pick: (r: (typeof summary.rows)[number]) => ReturnType<typeof dec>, currency: string) =>
    summary.rows.filter((r) => r.currency === currency).reduce((t, r) => t.plus(pick(r)), dec(0));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Customer Ledgers"
        description="What every customer owes, and the company's total. Open a customer for their own ledger."
        breadcrumbs={[{ label: 'Finance' }, { label: 'Customer Ledgers' }]}
      />

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Customer receivables">
        <Link href="/finance/receivables" className="block" data-testid="total-customer-receivables">
          <Card className="h-full border-forest-300 p-4 transition-colors hover:border-forest-500">
            <p className="text-xs font-medium text-ink-muted">Total Customer Receivables</p>
            <p className="tnum mt-1.5 text-xl font-semibold text-ink" data-figure-value>
              {formatMoney(summary.totalOutstandingLocal, local)}
            </p>
            {usd ? (
              <p className="tnum text-[11px] text-ink-subtle" title={`At the average purchase-order rate, ${fx.rate?.toFixed(4)} ${local}/USD`}>
                ≈ {formatMoney(usd, 'USD')} at {fx.rate?.toFixed(4)} {local}/USD (average PO rate)
              </p>
            ) : null}
            {!oneCurrency ? (
              <p className="tnum mt-1 text-[11px] text-ink-muted">
                {summary.byCurrency.map((c) => formatMoney(c.outstanding, c.currency)).join(' · ')}
              </p>
            ) : null}
            <p className="mt-1.5 text-[11px] font-medium text-forest-700">See every open invoice →</p>
          </Card>
        </Link>
        <Link href="/finance/receivables" className="block" data-testid="total-overdue-receivables">
          <Card className="h-full p-4 transition-colors hover:border-forest-300">
            <p className="text-xs font-medium text-ink-muted">Overdue</p>
            <p className={`tnum mt-1.5 text-xl font-semibold ${summary.totalOverdueLocal.greaterThan(0) ? 'text-red-600' : 'text-ink'}`}>
              {formatMoney(summary.totalOverdueLocal, local)}
            </p>
            <p className="text-[11px] text-ink-subtle">Past the due date and still owed</p>
          </Card>
        </Link>
        <Card className="h-full p-4" data-testid="customers-with-balance">
          <p className="text-xs font-medium text-ink-muted">Customers who owe money</p>
          <p className="tnum mt-1.5 text-xl font-semibold text-ink">
            {summary.customersWithBalance} <span className="text-sm font-normal text-ink-muted">of {customers.length}</span>
          </p>
        </Card>
        {summary.advancesLocal.greaterThan(0) ? (
          <Card className="h-full p-4" data-testid="customer-advances">
            <p className="text-xs font-medium text-ink-muted">Customer advances</p>
            <p className="tnum mt-1.5 text-xl font-semibold text-ink">{formatMoney(summary.advancesLocal, local)}</p>
            <p className="text-[11px] text-ink-subtle">Paid ahead, held for each customer — not set against anyone&rsquo;s invoices</p>
          </Card>
        ) : null}
      </section>

      {customers.length === 0 ? (
        <EmptyState title="No customers yet" description="Add a customer to open a ledger." />
      ) : (
        <TableWrap>
          <Table data-testid="customer-ledger-list">
            <THead>
              <TR className="hover:bg-transparent">
                <TH>Customer</TH>
                <TH numeric>Total invoiced</TH>
                <TH numeric>Amount received</TH>
                <TH numeric>Outstanding</TH>
                <TH numeric>Overdue</TH>
                {summary.advancesLocal.greaterThan(0) ? <TH numeric>Advance held</TH> : null}
                <TH className="text-right">Actions</TH>
              </TR>
            </THead>
            <TBody>
              {ordered.flatMap((customer) => {
                const lines = rowsByCustomer.get(customer.id) ?? [];
                const advance = summary.advancesByCustomer.get(customer.id);
                const cells = lines.length
                  ? lines
                  : [{ currency: customer.primaryCurrency, invoiced: dec(0), received: dec(0), outstanding: dec(0), overdue: dec(0), credited: dec(0) }];
                return cells.map((r, i) => (
                  <TR key={`${customer.id}-${r.currency}`} data-testid="customer-ledger-row">
                    <TD>
                      {i === 0 ? (
                        <Link href={`/ledgers/customers/${customer.id}`} className="font-medium text-forest-800 hover:text-gold-700">
                          {customer.customerName}
                        </Link>
                      ) : null}
                      {customer.country && i === 0 ? <span className="block text-[11px] text-ink-subtle">{customer.country}</span> : null}
                    </TD>
                    <TD numeric>{formatMoney(r.invoiced, r.currency)}</TD>
                    <TD numeric>
                      {formatMoney(r.received, r.currency)}
                      {r.credited.greaterThan(0) ? <span className="block text-[11px] text-ink-subtle">+ credited {formatMoney(r.credited, r.currency)}</span> : null}
                    </TD>
                    <TD numeric className="font-semibold">{formatMoney(r.outstanding, r.currency)}</TD>
                    <TD numeric className={r.overdue.greaterThan(0) ? 'font-medium text-red-600' : 'text-ink-subtle'}>
                      {r.overdue.greaterThan(0) ? formatMoney(r.overdue, r.currency) : '—'}
                    </TD>
                    {summary.advancesLocal.greaterThan(0) ? (
                      <TD numeric className="text-ink-muted">{i === 0 && advance ? formatMoney(advance, local) : '—'}</TD>
                    ) : null}
                    <TD className="text-right">
                      {i === 0 ? (
                        <RowActions
                          actions={[
                            { label: 'Open ledger', href: `/ledgers/customers/${customer.id}`, icon: 'ledger' },
                            { label: 'New invoice', href: `/sales/new?customer=${customer.id}`, icon: 'document' },
                            { label: 'Receive Payment', href: `/finance/receipts/new?customer=${customer.id}`, icon: 'moneyIn' },
                          ]}
                        />
                      ) : null}
                    </TD>
                  </TR>
                ));
              })}
            </TBody>
            <TFoot>
              {(summary.byCurrency.length ? summary.byCurrency : [{ currency: local }]).map((c) => (
                <tr key={c.currency} data-testid="customer-ledger-total">
                  <TD>TOTAL{oneCurrency ? '' : ` (${c.currency})`}</TD>
                  <TD numeric>{formatMoney(total((r) => r.invoiced, c.currency), c.currency)}</TD>
                  <TD numeric>{formatMoney(total((r) => r.received, c.currency), c.currency)}</TD>
                  <TD numeric>{formatMoney(total((r) => r.outstanding, c.currency), c.currency)}</TD>
                  <TD numeric>{formatMoney(total((r) => r.overdue, c.currency), c.currency)}</TD>
                  {summary.advancesLocal.greaterThan(0) ? <TD numeric>{c.currency === local ? formatMoney(summary.advancesLocal, local) : '—'}</TD> : null}
                  <TD />
                </tr>
              ))}
            </TFoot>
          </Table>
        </TableWrap>
      )}
    </div>
  );
}
