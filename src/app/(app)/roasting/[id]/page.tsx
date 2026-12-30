import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { getCurrentUser } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { dec } from '@/lib/money';
import { getRoasting, roastingBillAmount } from '@/lib/services/roasting';
import { getBlendedKgByBatch } from '@/lib/services/blending';
import { companyToday, formatDate, formatDateTime, formatMoney, formatPercent, formatQuantityKg, formatRate, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Metric, MetricGrid, DetailRow } from '@/components/shared/stat-card';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Callout } from '@/components/ui/feedback';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { AttachmentPanel } from '@/components/attachments/attachment-panel';
import { loadAttachments } from '@/components/attachments/load';
import { ROASTING_STATUS } from '@/app/(app)/roasting/status';
import { CompleteRoastingForm, RoastingActions } from '@/app/(app)/roasting/[id]/roasting-forms';

export const dynamic = 'force-dynamic';

const HISTORY_LABELS: Record<string, string> = {
  ROASTING_SENT: 'Sent to the roaster',
  ROASTING_COMPLETED: 'Completed — roasted coffee received',
  ROASTING_COMPLETION_UNDONE: 'Completion undone',
  ROASTING_CANCELLED: 'Cancelled',
};

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  // Only this company's record, and only for someone signed in.
  const viewer = await getCurrentUser();
  const row = viewer ? await prisma.roastingBatch.findFirst({ where: { id, companyId: viewer.activeCompany.id }, select: { roastingNumber: true } }) : null;
  return { title: row?.roastingNumber ?? 'Roasting' };
}

export default async function RoastingDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_VIEW);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const canAdjust = can(user, PERMISSIONS.INVENTORY_ADJUST);
  const r = await getRoasting(companyId, id);
  if (!r) notFound();

  const [vendors, cashAccounts, attachments] = await Promise.all([
    prisma.vendor.findMany({ where: { companyId, status: 'ACTIVE', OR: [{ isRoaster: true }, ...(r.vendorId ? [{ id: r.vendorId }] : [])] }, orderBy: { vendorName: 'asc' }, select: { id: true, vendorName: true, vendorCode: true } }),
    prisma.cashBankAccount.findMany({ where: { companyId, status: 'ACTIVE' }, orderBy: [{ accountType: 'asc' }, { name: 'asc' }], select: { id: true, name: true, currency: true } }),
    can(user, PERMISSIONS.ATTACHMENTS_VIEW) ? loadAttachments(companyId, 'RoastingBatch', id) : Promise.resolve([]),
  ]);
  // The green order's own dollar rate, recorded on the batch when it left stock: the rate a bill in the other currency is entered at by default.
  const orderRate = r.greenCostUsd.greaterThan(0) ? r.greenCostLocal.dividedBy(r.greenCostUsd) : dec(1);
  const blendedKg = (r.roastedBatchId ? (await getBlendedKgByBatch(companyId, [r.roastedBatchId])).get(r.roastedBatchId) : null) ?? dec(0);
  const status = ROASTING_STATUS[r.status];
  const bill = r.roastRatePerKg ? roastingBillAmount(r.roastRatePerKg, r.inputKg) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title={`${r.roastingNumber} — ${r.greenItemName}`}
        description={`Dispatched ${formatDate(r.sentDate)}${r.completedDate ? ` · received ${formatDate(r.completedDate)}` : ''} · ${r.vendorName ?? 'roaster not chosen'} · ${r.orderReference}`}
        breadcrumbs={[{ label: 'Inventory', href: '/inventory' }, { label: 'Coffee Roasting', href: '/roasting' }, { label: r.roastingNumber }]}
        meta={
          <>
            <Badge tone={status.tone} data-testid="roasting-status">{status.label}</Badge>
            {r.roastedBatchId ? (
              <Link href={`/inventory/batches/${r.roastedBatchId}`}>
                <Badge tone="info">Roasted batch {r.roastedBatchNumber}</Badge>
              </Link>
            ) : null}
          </>
        }
        actions={canAdjust ? <RoastingActions id={r.id} status={r.status} roastingNumber={r.roastingNumber} /> : null}
      />

      {r.status === 'CANCELLED' ? (
        <Callout tone="warning" title="Cancelled">
          {r.cancelReason ?? 'Cancelled'} — the {formatQuantityKg(r.inputKg)} of green coffee went back to stock and the entry was reversed.
        </Callout>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Batch costing</CardTitle>
          <CardDescription>
            Roasted KG = batch quantity − weight loss. Roasted cost = batch quantity × green landed cost per KG + roasting bill + other direct charges; per KG, over the roasted KG.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <MetricGrid data-testid="roasting-figures">
            <Metric label="Dispatched to the roaster" value={formatDate(r.sentDate)} hint={r.vendorName ?? undefined} />
            <Metric label="Received back" value={r.completedDate ? formatDate(r.completedDate) : 'At the roaster'} />
            <Metric label="Green coffee sent" value={formatQuantityKg(r.inputKg)} />
            <Metric label="Roast loss" value={r.lossKg ? formatQuantityKg(r.lossKg) : '—'} hint={r.lossPct ? `${formatPercent(r.lossPct)} loss` : undefined} />
            {r.abnormalLossKg.greaterThan(0) ? <Metric label="Abnormal loss (expensed)" value={formatQuantityKg(r.abnormalLossKg)} tone="negative" /> : null}
            <Metric label="Roasted KG received" value={r.outputKg ? formatQuantityKg(r.outputKg) : 'At the roaster'} />
            {bill && r.roastRateCurrency ? (
              <>
                <Metric label="Roasting rate" value={`${formatMoney(r.roastRatePerKg!, r.roastRateCurrency)} per KG`} hint="On the green KG sent" />
                <Metric label="Roasting bill" value={formatMoney(bill, r.roastRateCurrency)} hint={`${formatQuantityKg(r.inputKg)} × ${formatMoney(r.roastRatePerKg!, r.roastRateCurrency)}`} />
              </>
            ) : null}
            {showCost ? (
              <>
                <Metric label="Green landed cost / KG" value={formatMoney(r.greenCostPerKgLocal, local)} hint={local !== 'USD' ? `USD ${r.greenCostPerKgUsd.toFixed(4)}` : undefined} />
                <Metric label="Green coffee cost" value={formatMoney(r.greenCostLocal, local)} hint={local !== 'USD' ? formatMoney(r.greenCostUsd, 'USD') : undefined} />
                <Metric label="Roasting bill and charges" value={r.status === 'COMPLETED' ? formatMoney(r.chargesLocal, local) : '—'} hint={r.status === 'COMPLETED' && local !== 'USD' ? formatMoney(r.chargesUsd, 'USD') : undefined} />
                {r.abnormalLossLocal.greaterThan(0) ? <Metric label="Abnormal loss expense" value={formatMoney(r.abnormalLossLocal, local)} tone="negative" /> : null}
                <Metric label="Total roasted cost" value={r.roastedCostLocal ? formatMoney(r.roastedCostLocal, local) : '—'} hint={r.roastedCostUsd && local !== 'USD' ? formatMoney(r.roastedCostUsd, 'USD') : undefined} />
                <Metric
                  label="Roasted cost / KG"
                  value={r.roastedCostPerKgLocal ? formatMoney(r.roastedCostPerKgLocal, local) : '—'}
                  hint={r.roastedCostPerKgUsd ? `USD ${r.roastedCostPerKgUsd.toFixed(2)} (exact ${r.roastedCostPerKgUsd.toFixed(4)})` : undefined}
                />
              </>
            ) : null}
            {r.status === 'COMPLETED' ? (
              <>
                <Metric label="Roasted sold" value={formatQuantityKg(r.roastedSoldKg)} />
                {blendedKg.greaterThan(0) ? <Metric label="Used in blends" value={formatQuantityKg(blendedKg)} /> : null}
                <Metric label="Roasted in stock" value={formatQuantityKg(r.roastedOnHandKg)} />
              </>
            ) : null}
          </MetricGrid>
        </CardContent>
      </Card>

      {r.status === 'IN_ROASTING' && canAdjust ? (
        <CompleteRoastingForm
          id={r.id}
          inputKg={r.inputKg.toString()}
          greenCostLocal={showCost ? r.greenCostLocal.toString() : null}
          greenCostPerKgLocal={showCost ? r.greenCostPerKgLocal.toString() : null}
          canCreateRoaster={can(user, PERMISSIONS.VENDORS_CREATE)}
          today={toDateInputValue(companyToday(user.activeCompany.timezone))}
          sentDate={toDateInputValue(r.sentDate)}
          localCurrency={local}
          orderRate={orderRate.toDecimalPlaces(6).toString()}
          vendors={vendors.map((v) => ({ value: v.id, label: v.vendorName, hint: v.vendorCode }))}
          defaultVendorId={r.vendorId}
          cashAccounts={cashAccounts.map((a) => ({ value: a.id, label: a.name, hint: a.currency, currency: a.currency }))}
        />
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Origin and link</CardTitle>
          </CardHeader>
          <CardContent>
            <dl>
              <DetailRow label="Green batch">
                <Link href={`/inventory/batches/${r.greenBatchId}`} className="text-gold-700 hover:underline">
                  {r.greenBatchNumber}
                </Link>{' '}
                · {r.greenItemName} · Lot {r.greenLotNumber}
              </DetailRow>
              <DetailRow label="Source shipment">
                {r.shipmentId ? (
                  <Link href={`/shipments/${r.shipmentId}`} className="text-gold-700 hover:underline">
                    {r.orderReference}
                  </Link>
                ) : (
                  r.orderReference
                )}
              </DetailRow>
              <DetailRow label="Purchase order">
                {r.purchaseContractId ? (
                  <Link href={`/purchases/${r.purchaseContractId}`} className="text-gold-700 hover:underline">
                    {r.orderReference}
                  </Link>
                ) : (
                  r.orderReference
                )}
              </DetailRow>
              <DetailRow label="Warehouse">{r.warehouseName}</DetailRow>
              <DetailRow label="Roaster">{r.vendorName ?? '—'}</DetailRow>
              <DetailRow label="Dispatch date">{formatDate(r.sentDate)}</DetailRow>
              <DetailRow label="Receipt date">{r.completedDate ? formatDate(r.completedDate) : '—'}</DetailRow>
              <DetailRow label="Roasted item">{r.roastedItemName ?? '—'}</DetailRow>
              <DetailRow label="Roasted batch">
                {r.roastedBatchId ? (
                  <Link href={`/inventory/batches/${r.roastedBatchId}`} className="text-gold-700 hover:underline">
                    {r.roastedBatchNumber}
                  </Link>
                ) : (
                  '—'
                )}
              </DetailRow>
              <DetailRow label="Entered by">
                {r.createdBy} · {formatDateTime(r.createdAt)}
              </DetailRow>
              {r.notes ? <DetailRow label="Notes">{r.notes}</DetailRow> : null}
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Roasting bill and charges</CardTitle>
            <CardDescription>Each is an expense into Roasting Work in Progress: paid from cash or bank, or owed to the roaster as a payable.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {r.charges.length === 0 ? (
              <p className="px-6 pb-6 text-sm text-ink-muted">Entered when the roasting is completed.</p>
            ) : (
              <TableWrap>
                <Table data-testid="roasting-charges">
                  <THead>
                    <TR>
                      <TH>What</TH>
                      <TH className="text-right">Amount</TH>
                      <TH>Paid / owed</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {r.charges.map((c) => (
                      <TR key={c.id}>
                        <TD className="whitespace-normal">
                          {c.description}
                          <Link href={`/finance/expenses/${c.id}`} className="block text-xs text-gold-700 hover:underline">
                            {formatDate(c.expenseDate)}
                          </Link>
                          {c.reference ? <span className="block text-xs text-ink-subtle">Ref. {c.reference}</span> : null}
                        </TD>
                        <TD className="text-right tnum">
                          {formatMoney(c.amount, c.currency)}
                          {c.currency !== local ? <span className="block text-xs text-ink-subtle">{formatMoney(c.amountLocal, local)} at {formatRate(dec(c.amountLocal).dividedBy(dec(c.amount)))}</span> : null}
                        </TD>
                        <TD className="whitespace-normal">
                          <span className="mb-1 block">{c.cashBankAccount ? `Paid — ${c.cashBankAccount.name}` : c.vendor ? `Owed to ${c.vendor.vendorName}` : 'Accrued (unpaid)'}</span>
                          <Badge tone={c.status === 'POSTED' ? 'success' : 'neutral'}>{c.status === 'POSTED' ? 'Posted' : c.status === 'REVERSED' ? 'Reversed' : c.status}</Badge>
                        </TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </TableWrap>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Journal entries</CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <TableWrap>
              <Table>
                <TBody>
                  {r.journal.map((j) => (
                    <TR key={j.id}>
                      <TD>
                        <Link href={`/reports/journal?q=${encodeURIComponent(j.entryNumber)}`} className="text-gold-700 hover:underline">
                          {j.entryNumber}
                        </Link>
                      </TD>
                      <TD>{formatDate(j.entryDate)}</TD>
                      <TD>
                        {j.isReversal ? <Badge tone="warning">Reversal</Badge> : null} {j.description}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
        <AttachmentPanel entityType="RoastingBatch" entityId={r.id} attachments={attachments} canManage={can(user, PERMISSIONS.ATTACHMENTS_MANAGE)} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Batch history</CardTitle>
          <CardDescription>When each step was entered. The dispatch and receipt dates are above.</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="space-y-1 text-sm" data-testid="roasting-history">
            {r.history.map((h) => (
              <li key={h.id}>
                <span className="font-medium">{HISTORY_LABELS[h.action] ?? h.action}</span> · {h.user?.name ?? 'the system'} · {formatDateTime(h.createdAt)}
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>
    </div>
  );
}
