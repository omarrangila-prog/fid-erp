import type { Decimal } from '@/lib/money';
import { dec } from '@/lib/money';
import { formatMoney, formatPercent, formatQuantityKg } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { SalesProgress } from '@/lib/shipment-progress';
import type { ShipmentExpenseSplit } from '@/lib/services/profitability';
import { SalesProgressBar } from '@/components/shared/sales-progress';
import { DualAmount } from '@/components/shared/dual-amount';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';

export type OverviewFinance = {
  local: string;
  rateLocalPerUsd: Decimal;
  purchaseLocal: Decimal;
  expensesLocal: Decimal;
  soldExpenseLocal: Decimal;
  /** The shipment expenses carried by KG written off as lost (inside KG Loss Expense, not counted again). */
  lostExpenseLocal: Decimal;
  remainingExpenseLocal: Decimal;
  revenueLocal: Decimal;
  soldPurchaseLocal: Decimal;
  /** Landed cost of the coffee sold = soldPurchase + soldExpense. */
  cogsLocal: Decimal;
  /** Costs booked to the shipment but not added to the coffee — deducted in full. */
  periodCostsLocal: Decimal;
  /** Landed cost of the KG written off as lost — deducted once, never in cost of sales. */
  kgLossLocal: Decimal;
  profitLocal: Decimal;
  marginPct: Decimal | null;
  split: ShipmentExpenseSplit[];
  /** The share on green KG sent to the roaster: it went on into the roasted coffee's cost (roasting.ts). */
  roastedExpenseLocal?: Decimal;
};

function Card({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) {
  return (
    <section className="min-w-0 rounded-xl border border-line bg-surface p-4" data-testid={testId}>
      <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-ink-muted">{title}</h3>
      {children}
    </section>
  );
}

function Figure({ label, children, tone, testId }: { label: string; children: React.ReactNode; tone?: 'positive' | 'negative' | 'muted'; testId?: string }) {
  return (
    <div className="min-w-0" data-testid={testId}>
      <dt className="text-[11px] text-ink-muted">{label}</dt>
      <dd className={cn('tnum text-sm font-semibold', tone === 'positive' && 'text-emerald-700', tone === 'negative' && 'text-red-600', tone === 'muted' && 'text-ink-muted')}>
        {children}
      </dd>
    </div>
  );
}

/**
 * The top of every shipment (client, 3 Dec): how much is sold, how much is
 * left, what of the cost belongs to the coffee sold and what stays with the
 * stock, and the profit actually made — in cards, with the working behind a
 * small "How it is worked out".
 */
export function ShipmentOverview({
  progress,
  stock,
  finance,
}: {
  progress: SalesProgress;
  stock: { orderedKg: Decimal; receivedKg: Decimal; soldKg: Decimal; onHandKg: Decimal; lostKg: Decimal; roastedKg?: Decimal };
  finance: OverviewFinance | null;
}) {
  const f = finance;
  const money = (v: Decimal) =>
    f ? <DualAmount amount={v} currency={f.local} localCurrency={f.local} rateLocalPerUsd={f.rateLocalPerUsd} rateSource="Management equivalent at this order's USD rate" /> : null;
  const noSales = progress.state === 'none';
  const loss = f ? f.profitLocal.isNegative() : false;
  const splitTotal = f
    ? f.split.reduce(
        (t, s) => ({ total: t.total.plus(s.totalLocal), sold: t.sold.plus(s.soldLocal), lost: t.lost.plus(s.lostLocal), roasted: t.roasted.plus(s.roastedLocal), rem: t.rem.plus(s.remainingLocal) }),
        { total: dec(0), sold: dec(0), lost: dec(0), roasted: dec(0), rem: dec(0) },
      )
    : null;
  const hasLoss = Boolean(f && !f.lostExpenseLocal.isZero());
  const hasRoasted = Boolean(f?.roastedExpenseLocal && !f.roastedExpenseLocal.isZero());
  // Sold + lost: the share of the shipment's expenses used up — 100% once nothing is left.
  const usedPct = f && f.expensesLocal.greaterThan(0) ? f.soldExpenseLocal.plus(f.lostExpenseLocal).dividedBy(f.expensesLocal).times(100) : null;
  const rateMix = f && splitTotal ? splitTotal.sold.minus(f.soldExpenseLocal) : dec(0);

  return (
    <div className="space-y-3" data-testid="shipment-overview">
      <div className="grid gap-3 lg:grid-cols-3">
        <Card title="Sales progress" testId="shipment-sold-bar">
          <SalesProgressBar progress={progress} />
        </Card>
        <Card title="Stock" testId="overview-stock">
          <dl className="grid grid-cols-3 gap-3">
            <Figure label={stock.receivedKg.lessThan(stock.orderedKg) ? `Received (of ${formatQuantityKg(stock.orderedKg)})` : 'Received'}>{formatQuantityKg(stock.receivedKg)}</Figure>
            <Figure label="Sold">{formatQuantityKg(stock.soldKg)}</Figure>
            <Figure label="Lost" tone={stock.lostKg.isZero() ? 'muted' : undefined} testId="overview-lost-kg">{formatQuantityKg(stock.lostKg)}</Figure>
            {stock.roastedKg && !stock.roastedKg.isZero() ? (
              <Figure label="Sent to roaster" testId="overview-roasted-kg">{formatQuantityKg(stock.roastedKg)}</Figure>
            ) : null}
            <Figure label="Remaining" testId="overview-remaining-kg">{formatQuantityKg(stock.onHandKg)}</Figure>
            {/* Cleared by sales and KG loss: complete, 100% (client, 11 Dec); the true sales share stays beside it. */}
            <Figure label={progress.cleared && (progress.lostKg > 0 || progress.roastedKg > 0) ? 'Sales' : 'Actual sales'} tone={progress.cleared ? 'positive' : undefined} testId="overview-sales-pct">
              {progress.cleared && (progress.lostKg > 0 || progress.roastedKg > 0) ? (
                <>
                  100%
                  <span className="block text-[11px] font-normal text-ink-muted">{progress.pctLabel} sold{progress.lostKg > 0 ? ' + KG loss' : ''}{progress.roastedKg > 0 ? ' + roasted' : ''}</span>
                </>
              ) : (
                progress.pctLabel
              )}
            </Figure>
            <Figure label="Clearance" tone={progress.cleared ? 'positive' : undefined} testId="overview-clearance">
              {progress.cleared ? '100% Cleared' : progress.clearanceLabel}
            </Figure>
            {f ? (
              <Figure label="Total KG Loss Expense" tone={f.kgLossLocal.isZero() ? 'muted' : 'negative'} testId="overview-kg-loss-expense">
                {formatMoney(f.kgLossLocal, f.local)}
              </Figure>
            ) : null}
          </dl>
        </Card>
        {f ? (
          <Card title="Profit" testId="overview-profit">
            {noSales ? (
              <p className="text-sm font-semibold text-ink-subtle" data-testid="overview-no-sales">No Sales Yet</p>
            ) : (
              <dl className="grid grid-cols-2 gap-3">
                <Figure label={loss ? 'Loss' : 'Profit'} tone={loss ? 'negative' : 'positive'} testId="overview-profit-value">{money(f.profitLocal)}</Figure>
                <Figure label="Margin" tone={loss ? 'negative' : undefined}>{f.marginPct ? formatPercent(f.marginPct) : '—'}</Figure>
              </dl>
            )}
          </Card>
        ) : null}
      </div>

      {f ? (
        <div className="grid gap-3 lg:grid-cols-2">
          <Card title="Costs" testId="overview-costs">
            <dl className="grid grid-cols-2 gap-3">
              <Figure label="Purchase cost">{money(f.purchaseLocal)}</Figure>
              <Figure label="Shipment expenses">{money(f.expensesLocal)}</Figure>
              <Figure label="Expense on sold stock" testId="overview-sold-expense">{money(f.soldExpenseLocal)}</Figure>
              {hasLoss ? (
                <Figure label="Expense on lost KG (in KG Loss Expense)" testId="overview-lost-expense">{money(f.lostExpenseLocal)}</Figure>
              ) : null}
              {hasLoss ? (
                <Figure label={`Expense used — sold + lost${usedPct ? ` (${formatPercent(usedPct.greaterThan('99.995') ? dec(100) : usedPct)})` : ''}`} testId="overview-used-expense">
                  {money(f.soldExpenseLocal.plus(f.lostExpenseLocal))}
                </Figure>
              ) : null}
              {hasRoasted && f.roastedExpenseLocal ? (
                <Figure label="Expense on roasted KG (in roasted coffee cost)" testId="overview-roasted-expense">{money(f.roastedExpenseLocal)}</Figure>
              ) : null}
              <Figure label="Expense still with stock" tone="muted" testId="overview-remaining-expense">{money(f.remainingExpenseLocal)}</Figure>
            </dl>
          </Card>
          <Card title="Sold stock" testId="overview-sold">
            <dl className="grid grid-cols-2 gap-3">
              <Figure label="Sales revenue">{money(f.revenueLocal)}</Figure>
              <Figure label="Purchase cost of sold stock">{money(f.soldPurchaseLocal)}</Figure>
              <Figure label="Gross profit before expenses">{money(f.revenueLocal.minus(f.soldPurchaseLocal))}</Figure>
              <Figure label="Expense on sold stock">{money(f.soldExpenseLocal)}</Figure>
            </dl>
          </Card>
        </div>
      ) : null}

      {f ? (
        <details className="rounded-xl border border-line bg-surface" data-testid="overview-expense-split">
          <summary className="cursor-pointer px-4 py-2.5 text-sm font-medium text-ink">Shipment expenses: sold stock vs remaining stock · How it is worked out</summary>
          <div className="space-y-2 pb-3">
            <TableWrap className="rounded-none border-0 border-t">
              <Table>
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH>Category</TH>
                    <TH numeric>Total expense</TH>
                    <TH numeric>On sold stock</TH>
                    {hasLoss ? <TH numeric>On lost KG</TH> : null}
                    {hasRoasted ? <TH numeric>On roasted KG</TH> : null}
                    <TH numeric>Still with stock</TH>
                  </TR>
                </THead>
                <TBody>
                  {f.split.map((s) => (
                    <TR key={s.category}>
                      <TD>{s.category}</TD>
                      <TD numeric>{formatMoney(s.totalLocal, f.local)}</TD>
                      <TD numeric>{formatMoney(s.soldLocal, f.local)}</TD>
                      {hasLoss ? <TD numeric>{formatMoney(s.lostLocal, f.local)}</TD> : null}
                      {hasRoasted ? <TD numeric>{formatMoney(s.roastedLocal, f.local)}</TD> : null}
                      <TD numeric className="text-ink-muted">{formatMoney(s.remainingLocal, f.local)}</TD>
                    </TR>
                  ))}
                </TBody>
                {splitTotal ? (
                  <TFoot>
                    <tr>
                      <TD>Total</TD>
                      <TD numeric>{formatMoney(splitTotal.total, f.local)}</TD>
                      <TD numeric>{formatMoney(splitTotal.sold, f.local)}</TD>
                      {hasLoss ? <TD numeric>{formatMoney(splitTotal.lost, f.local)}</TD> : null}
                      {hasRoasted ? <TD numeric>{formatMoney(splitTotal.roasted, f.local)}</TD> : null}
                      <TD numeric>{formatMoney(splitTotal.rem, f.local)}</TD>
                    </tr>
                  </TFoot>
                ) : null}
              </Table>
            </TableWrap>
            <ul className="space-y-0.5 px-4 text-xs text-ink-subtle" data-testid="overview-working">
              <li>Each container carries its own share of the expenses; the share on the KG sold goes to the sold stock, the rest stays with the stock.</li>
              {hasLoss ? (
                <li>
                  The share on the KG lost, {formatMoney(f.lostExpenseLocal, f.local)}, is used up with them: it is inside the KG Loss Expense
                  {f.kgLossLocal.isZero() ? '' : ` (${formatMoney(f.kgLossLocal, f.local)} with their purchase cost)`}, deducted once from the profit.
                </li>
              ) : null}
              <li>
                Cost of sold stock {formatMoney(f.soldPurchaseLocal, f.local)} + {formatMoney(f.soldExpenseLocal, f.local)} = {formatMoney(f.cogsLocal, f.local)} landed
                cost · Sales {formatMoney(f.revenueLocal, f.local)} − {formatMoney(f.cogsLocal, f.local)}
                {f.periodCostsLocal.isZero() ? '' : ` − ${formatMoney(f.periodCostsLocal, f.local)} not added to the coffee`}
                {f.kgLossLocal.isZero() ? '' : ` − ${formatMoney(f.kgLossLocal, f.local)} KG loss`} = {formatMoney(f.profitLocal, f.local)}.
              </li>
              {rateMix.abs().greaterThanOrEqualTo('0.05') ? (
                <li>The categories are at each expense&rsquo;s own rate; the costing uses the order&rsquo;s blended rate — {formatMoney(rateMix, f.local)} apart.</li>
              ) : null}
            </ul>
          </div>
        </details>
      ) : null}
    </div>
  );
}
