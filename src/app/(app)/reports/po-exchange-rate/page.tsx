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

export const metadata: Metadata = { title: 'Shared PO Exchange Rate' };
export const dynamic = 'force-dynamic';

/**
 * The rate behind every "≈ USD" on every report, and the orders it comes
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
        title="Shared PO Exchange Rate"
        description={`The one ${local}/USD rate every report converts at, and the purchase orders it comes from.`}
        breadcrumbs={[{ label: 'Dashboard', href: '/dashboard' }, { label: 'Shared PO Exchange Rate' }]}
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="p-4" data-testid="po-fx-rate">
          <p className="text-xs font-medium text-ink-muted">Shared PO exchange rate</p>
          <p className="tnum mt-1.5 text-2xl font-semibold text-ink">{fx.rate ? `${rate(fx.rate)} ${local}/USD` : '—'}</p>
          <p className="text-[11px] text-ink-subtle">The average of the {fx.orders.length} orders&rsquo; rates, each order once</p>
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
          <p className="text-xs font-medium text-ink-muted">How it is worked out</p>
          <p className="tnum mt-1.5 text-sm text-ink" data-testid="po-fx-working">
            {fx.orders.length ? `(${fx.orders.map((o) => rate(o.rate)).join(' + ')}) ÷ ${fx.orders.length}` : '—'}
          </p>
          <p className="text-[11px] text-ink-subtle">Kept unrounded in every calculation; shown to four decimals</p>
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
            Every approved order, once, at the rate saved on it now. Approve a new order, or edit an unlocked order&rsquo;s rate,
            and this average — and every report&rsquo;s dollar figures — follows. Average = the rates added up ÷ the number of orders.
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
        Each order keeps its own rate, locked or not: it costs that order&rsquo;s coffee, and an invoice is stated at the KG-weighted
        rate of the orders it sells from. This average only states reports in dollars. Bank balances in dollars and what suppliers are owed in dollars are real dollar amounts and are not converted.
      </p>
    </div>
  );
}
