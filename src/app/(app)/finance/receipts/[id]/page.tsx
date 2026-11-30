import type { Metadata } from 'next';
import { getCurrentUser } from '@/lib/auth/session';
import { DocumentJournal } from '@/components/shared/document-journal';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS, TRANSACTION_STATUS_META, PAYMENT_METHOD_LABELS, CHEQUE_STATUS_META } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { dec, sum } from '@/lib/money';
import { formatMoney, formatDate, formatDateTime, formatRate } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Metric, MetricGrid, DetailRow } from '@/components/shared/stat-card';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { StatusBadge, Badge } from '@/components/ui/badge';
import { Callout } from '@/components/ui/feedback';
import { VoucherActions } from '@/components/shared/voucher-actions';
import { getWarehouseLabels } from '@/lib/services/stock';
import { settledThrough } from '@/lib/ledger-target';
import { receiptScopeWhere } from '@/lib/auth/scope';
import { RecordHistory } from '@/components/shared/record-history';
import { sellsInLocalCurrencyOnly } from '@/lib/company-currencies';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  // Only this company's record, and only for someone signed in: the tab title must not
  // name a record from the other company, or show anything before the page's own check.
  const viewer = await getCurrentUser();
  const receipt = viewer
    ? await prisma.receipt.findFirst({ where: { id, companyId: viewer.activeCompany.id }, select: { receiptNumber: true } })
    : null;
  return { title: receipt?.receiptNumber ?? 'Receipt' };
}

export default async function ReceiptDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.RECEIPTS_VIEW);

  const receipt = await prisma.receipt.findFirst({
    where: { id, companyId: user.activeCompany.id, ...receiptScopeWhere(user) },
    include: {
      customer: true,
      agent: { select: { id: true, agentName: true } },
      cashBankAccount: true,
      ledgerAccount: { select: { name: true } },
      ledgerAgent: { select: { agentName: true } },
      createdBy: { select: { name: true } },
      cheque: { include: { statusHistory: { orderBy: { changedAt: 'desc' }, include: { changedBy: { select: { name: true } } } } } },
      allocations: {
        include: {
          salesInvoice: {
            select: {
              id: true,
              invoiceNumber: true,
              invoiceDate: true,
              currency: true,
              customer: { select: { customerName: true } },
            },
          },
        },
      },
    },
  });

  if (!receipt) notFound();

  const warehouses = await getWarehouseLabels(user.activeCompany.id);
  /*
   * Morocco and Pakistan receive in their own money against invoices in their
   * own money: the voucher reads in that currency only — no rate, no dollars.
   * Elsewhere (Dubai) it keeps its rate and USD figures, as it always has.
   */
  const local = user.activeCompany.localCurrency;
  const localOnly =
    sellsInLocalCurrencyOnly(local) &&
    receipt.currency === local &&
    receipt.allocations.every((a) => a.salesInvoice.currency === receipt.currency);
  const money = localOnly ? receipt.currency : 'USD';
  const applied = sum(receipt.allocations.map((a) => dec(localOnly ? a.amount : a.amountUsd)));
  const onAccount = dec(localOnly ? receipt.amount : receipt.amountUsd).minus(applied);

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Received from ${receipt.customer.customerName}`}
        description={[formatDate(receipt.receiptDate), receipt.reference].filter(Boolean).join(' · ')}
        breadcrumbs={[
          { label: 'Finance' },
          { label: 'Receipts', href: '/finance/receipts' },
          { label: receipt.customer.customerName },
        ]}
        meta={
          <>
            <StatusBadge status={receipt.status} meta={TRANSACTION_STATUS_META} />
            <Badge tone="neutral">{PAYMENT_METHOD_LABELS[receipt.paymentMethod]}</Badge>
            {receipt.cheque ? <StatusBadge status={receipt.cheque.status} meta={CHEQUE_STATUS_META} /> : null}
          </>
        }
        actions={
          <VoucherActions
            kind="receipt"
            id={receipt.id}
            status={receipt.status}
            canPost={can(user, PERMISSIONS.RECEIPTS_POST)}
            canDelete={can(user, PERMISSIONS.RECEIPTS_DELETE)}
          />
        }
      />
      <RecordHistory entityType="Receipt" entityId={receipt.id} />

      {receipt.status === 'REVERSED' ? (
        <Callout tone="danger" title="This receipt was deleted">
          {receipt.reversalReason} — deleted {formatDateTime(receipt.reversedAt)}. Any invoices it settled are
          outstanding again.
        </Callout>
      ) : null}

      {receipt.paymentMethod === 'CHEQUE' && receipt.cheque && receipt.cheque.status !== 'CLEARED' ? (
        <Callout tone="warning" title="This is a cheque, not cash yet">
          The value sits in <strong>Cheques on Hand</strong>. It reaches the bank only when the cheque is marked
          cleared on the{' '}
          <Link href={`/finance/cheques`} className="underline">
            cheque register
          </Link>
          .
        </Callout>
      ) : null}

      {receipt.paymentMethod === 'AGENT_COLLECTION' ? (
        <Callout tone="info" title="Collected by the agent — not yet in cash or bank">
          This reduced the customer&rsquo;s outstanding. FID cash and bank have not increased. The amount is
          receivable from{' '}
          {receipt.agent ? (
            <Link href={`/agents/${receipt.agent.id}`} className="underline">
              {receipt.agent.agentName}
            </Link>
          ) : (
            'the agent'
          )}{' '}
          until you record <strong>Received from agent</strong> on their ledger.
        </Callout>
      ) : null}

      <MetricGrid>
        <Metric label="Amount received" value={formatMoney(receipt.amount, receipt.currency)} />
        {localOnly ? null : (
          <>
            <Metric label="USD equivalent" value={formatMoney(receipt.amountUsd, 'USD')} />
            <Metric
              label={`In ${local}`}
              value={formatMoney(receipt.amountLocal, local)}
              tone="muted"
            />
            <Metric
              label="Rate used"
              value={receipt.currency === 'USD' ? '1.00000000' : formatRate(receipt.rateToUsd)}
              hint={`${receipt.currency} per 1 USD`}
            />
          </>
        )}
        <Metric label="Applied to invoices" value={formatMoney(applied, money)} />
        {/* A tip is not held for anybody: calling it "held on account" would
            claim the company owes money back that it does not. */}
        <Metric
          label={receipt.overpayment === 'TIP' ? 'Kept as a tip' : 'Held on account'}
          value={formatMoney(onAccount, money)}
          hint={receipt.overpayment === 'TIP' ? (receipt.tipReason ?? undefined) : undefined}
          tone={onAccount.greaterThan(0) ? 'muted' : 'default'}
        />
      </MetricGrid>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Applied to</CardTitle>
            <CardDescription>Which invoices this payment settled, and by how much.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {receipt.allocations.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-subtle">
                Held on account — not applied to any invoice.
              </p>
            ) : (
              receipt.allocations.map((allocation) => (
                <Link
                  key={allocation.id}
                  href={`/sales/${allocation.salesInvoice.id}`}
                  className="flex items-center justify-between gap-3 border-b border-line pb-3 last:border-0 last:pb-0"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-forest-800">
                      {allocation.salesInvoice.customer?.customerName ?? 'Invoice'}
                    </span>
                    <span className="block text-xs text-ink-subtle">
                      {formatDate(allocation.salesInvoice.invoiceDate)}
                      {warehouses.byInvoice.get(allocation.salesInvoice.id)
                        ? ` · ${warehouses.byInvoice.get(allocation.salesInvoice.id)}`
                        : ''}
                    </span>
                    {/* A difference not collected is money the company gave
                        up: it says so here, or the invoice looks settled for
                        no reason anybody can see. */}
                    {allocation.shortfall !== 'KEEP_OUTSTANDING' && dec(allocation.writeOffAmount).greaterThan('0.005') ? (
                      <span className="mt-0.5 block text-xs text-amber-800">
                        {allocation.shortfall === 'ROUND_OFF' ? 'Discount or tip' : 'Adjustment'}{' '}
                        {formatMoney(allocation.writeOffAmount, allocation.salesInvoice.currency)} not collected
                        {allocation.writeOffReason ? ` — ${allocation.writeOffReason}` : ''}
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="tnum block text-sm font-semibold">
                      {formatMoney(allocation.amount, allocation.salesInvoice.currency)}
                    </span>
                    {localOnly ? null : (
                      <span className="tnum block text-xs text-ink-subtle">
                        {formatMoney(allocation.amountUsd, 'USD')}
                      </span>
                    )}
                  </span>
                </Link>
              ))
            )}
          </CardContent>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Details</CardTitle>
            </CardHeader>
            <CardContent>
              <dl>
                <DetailRow label="Customer">
                  <Link href={`/ledgers/customers/${receipt.customerId}`} className="text-gold-700 hover:underline">
                    {receipt.customer.customerName}
                  </Link>
                </DetailRow>
                <DetailRow label="Date">{formatDate(receipt.receiptDate)}</DetailRow>
                <DetailRow label="Method">{PAYMENT_METHOD_LABELS[receipt.paymentMethod]}</DetailRow>
                {receipt.agent ? (
                  <DetailRow label="Agent">
                    <Link href={`/agents/${receipt.agent.id}`} className="text-gold-700 hover:underline">
                      {receipt.agent.agentName}
                    </Link>
                  </DetailRow>
                ) : null}
                <DetailRow label="Deposit to">
                  {receipt.paymentMethod === 'AGENT_COLLECTION'
                    ? 'Agent collections'
                    : settledThrough(receipt, 'Cheques on hand')}
                </DetailRow>
                <DetailRow label="Reference">{receipt.reference ?? '—'}</DetailRow>
                <DetailRow label="Warehouse">
                  {warehouses.byReceipt.get(receipt.id) || '—'}
                </DetailRow>
                {localOnly ? null : (
                  <DetailRow label={`Rate to ${local}`}>{formatRate(receipt.rateLocalPerUsd)}</DetailRow>
                )}
                <DetailRow label="Created by">
                  {receipt.createdBy.name}
                  <span className="block text-xs text-ink-subtle">{formatDateTime(receipt.createdAt)}</span>
                </DetailRow>
                {receipt.postedAt ? (
                  <DetailRow label="Posted">{formatDateTime(receipt.postedAt)}</DetailRow>
                ) : null}
              </dl>
              {receipt.description ? (
                <p className="mt-3 whitespace-pre-line border-t border-line pt-3 text-xs text-ink-muted">
                  {receipt.description}
                </p>
              ) : null}
            </CardContent>
          </Card>

          {receipt.cheque ? (
            <Card>
              <CardHeader>
                <CardTitle>Cheque</CardTitle>
              </CardHeader>
              <CardContent>
                <dl>
                  <DetailRow label="Number">{receipt.cheque.chequeNumber}</DetailRow>
                  <DetailRow label="Bank">{receipt.cheque.bankName}</DetailRow>
                  <DetailRow label="Cheque date">{formatDate(receipt.cheque.chequeDate)}</DetailRow>
                  <DetailRow label="Status">
                    <StatusBadge status={receipt.cheque.status} meta={CHEQUE_STATUS_META} />
                  </DetailRow>
                  <DetailRow label="Deposited">{formatDate(receipt.cheque.depositDate)}</DetailRow>
                  <DetailRow label="Cleared">{formatDate(receipt.cheque.clearingDate)}</DetailRow>
                  {receipt.cheque.bounceReason ? (
                    <DetailRow label="Bounce reason">{receipt.cheque.bounceReason}</DetailRow>
                  ) : null}
                </dl>
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>

      <DocumentJournal
        localCurrency={user.activeCompany.localCurrency}
        companyId={user.activeCompany.id}
        sourceType="RECEIPT"
        sourceId={receipt.id}
      />
    </div>
  );
}
