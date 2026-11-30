import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getConsolidatedPoRate } from '@/lib/services/management-fx';
import { getCompanyProfitSummary } from '@/lib/services/profitability';
import { formatMoney, formatDate } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';
import { Callout } from '@/components/ui/feedback';

export const metadata: Metadata = { title: 'Average PO Exchange Rate' };
export const dynamic = 'force-dynamic';

/**
 * The rate behind every "≈ USD" on the dashboard, and the orders it comes
 * from — so the owner can check the conversion himself.
 */
export default async function PoExchangeRatePage() {
  const user = await requirePageAccess(PERMISSIONS.REPORTS_VIEW);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const [fx, profit] = await Promise.all([getConsolidatedPoRate(companyId), getCompanyProfitSummary({ companyId })]);
  const rate = (r: { toFixed: (n: number) => string }) => r.toFixed(4);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Average PO Exchange Rate"
        description={`The one ${local}/USD rate the dashboard converts at, and the purchase orders it comes from.`}
        breadcrumbs={[{ label: 'Dashboard', href: '/dashboard' }, { label: 'Average PO Exchange Rate' }]}
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="p-4" data-testid="po-fx-rate">
          <p className="text-xs font-medium text-ink-muted">Average PO exchange rate</p>
          <p className="tnum mt-1.5 text-2xl font-semibold text-ink">{fx.rate ? `${rate(fx.rate)} ${local}/USD` : '—'}</p>
          <p className="text-[11px] text-ink-subtle">Weighted by each order&rsquo;s dollar value</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-ink-muted">Net profit</p>
          <p className="tnum mt-1.5 text-2xl font-semibold text-ink">{formatMoney(profit.netProfitLocal, local)}</p>
          {fx.rate ? (
            <p className="tnum text-sm text-ink-muted" data-testid="po-fx-net-usd">
              ≈ {formatMoney(profit.netProfitLocal.dividedBy(fx.rate), 'USD')}
            </p>
          ) : null}
          <p className="text-[11px] text-ink-subtle">
            {fx.rate ? `${formatMoney(profit.netProfitLocal, local)} ÷ ${rate(fx.rate)}` : 'No rate to convert at'}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-ink-muted">For comparison: simple average of the rates</p>
          <p className="tnum mt-1.5 text-2xl font-semibold text-ink-muted">{fx.simpleAverage ? rate(fx.simpleAverage) : '—'}</p>
          <p className="text-[11px] text-ink-subtle">Not used — a small order would count as much as a large one</p>
        </Card>
      </div>

      {fx.excluded.length ? (
        <Callout tone="warning" title="Orders left out of the average">
          {fx.excluded.map((e) => `${e.reference}: ${e.reason}`).join(' · ')}. Correct the order and the rate updates.
        </Callout>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>The purchase orders</CardTitle>
          <CardDescription>
            Every approved order, once, at the rate saved on it now. Edit an order&rsquo;s rate and this average — and every
            dashboard dollar figure — follows. Average = total {local} ÷ total USD.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <TableWrap className="rounded-none border-0 border-t">
            <Table data-testid="po-fx-orders">
              <THead>
                <TR className="hover:bg-transparent">
                  <TH>Purchase order</TH>
                  <TH>Date</TH>
                  <TH>Shipments</TH>
                  <TH numeric>USD purchase value</TH>
                  <TH numeric>PO rate</TH>
                  <TH numeric>{local} equivalent</TH>
                </TR>
              </THead>
              <TBody>
                {fx.orders.map((o) => (
                  <TR key={o.contractId}>
                    <TD className="font-medium">
                      <Link href={`/purchases/${o.contractId}`} className="text-forest-800 hover:text-gold-700">
                        {o.reference}
                      </Link>
                      <span className="block text-[11px] text-ink-subtle">{o.contractNumber}</span>
                    </TD>
                    <TD>{formatDate(o.contractDate)}</TD>
                    <TD className="text-xs">{o.shipments.join(', ') || '—'}</TD>
                    <TD numeric>{formatMoney(o.usdValue, 'USD')}</TD>
                    <TD numeric>{rate(o.rate)}</TD>
                    <TD numeric>{formatMoney(o.localValue, local)}</TD>
                  </TR>
                ))}
              </TBody>
              <TFoot>
                <tr>
                  <TD>Total — {fx.orders.length} order{fx.orders.length === 1 ? '' : 's'}</TD>
                  <TD />
                  <TD />
                  <TD numeric>{formatMoney(fx.totalUsd, 'USD')}</TD>
                  <TD numeric>{fx.rate ? rate(fx.rate) : '—'}</TD>
                  <TD numeric>{formatMoney(fx.totalLocal, local)}</TD>
                </tr>
              </TFoot>
            </Table>
          </TableWrap>
        </CardContent>
      </Card>
      <p className="text-xs text-ink-subtle">
        Each shipment&rsquo;s own costing uses its own order&rsquo;s rate; this average is only for stating company totals in
        dollars. Bank balances in dollars and what suppliers are owed in dollars are real dollar amounts and are not converted.
      </p>
    </div>
  );
}
