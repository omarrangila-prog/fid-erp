import type { Decimal } from '@/lib/money';
import { dec, sum } from '@/lib/money';
import { formatMoney, formatPercent, formatQuantityKg } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { SalesProgress } from '@/lib/shipment-progress';
import Link from 'next/link';
import type { RoastedBatchResult } from '@/lib/services/roasting';
import type { ShipmentExpenseSplit } from '@/lib/services/profitability';
import { SalesProgressBar } from '@/components/shared/sales-progress';
import { GreenRoastedCards } from '@/components/shared/green-roasted-cards';
import { DualAmount } from '@/components/shared/dual-amount';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';

export type OverviewFinance = {
  local: string;
  /** The order's own rate: what was paid the supplier, in dollars, is at it. */
  rateLocalPerUsd: Decimal;
  /** The rate profit, expenses and loss are stated at in dollars: the shared PO rate of every report. */
  reportRate: Decimal;
  reportRateNote: string | null;
  purchaseLocal: Decimal;
  expensesLocal: Decimal;
  soldExpenseLocal: Decimal;
  /** The shipment expenses carried by KG written off as lost (inside the shipment loss, not counted again). */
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
  /** periodCosts + kgLoss: the loss is inside, once. */
  totalExpensesLocal: Decimal;
  grossProfitLocal: Decimal;
  /** The unit cost the lost KG are valued at: the shipment's average landed cost. */
  lossPerKgLocal: Decimal | null;
  profitLocal: Decimal;
  marginPct: Decimal | null;
  split: ShipmentExpenseSplit[];
  /** The share on green KG sent to the roaster: it went on into the roasted coffee's cost (roasting.ts). */
  roastedExpenseLocal?: Decimal;
  /** The share on KG given to customers as samples (samples.ts): gone with them into Sampling Expense. */
  sampledExpenseLocal?: Decimal;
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
 * Where every KG received went, and what each carried, so the client can audit
 * it: Received = Sold + Confirmed loss + Remaining, the shipment expenses
 * split the same way (100% of them across sales and loss once nothing is
 * left), the loss at its unit cost, and the stock left by warehouse.
 */
function Reconciliation({
  stock,
  warehouses,
  finance: f,
}: {
  stock: { orderedKg: Decimal; receivedKg: Decimal; soldKg: Decimal; onHandKg: Decimal; lostKg: Decimal; roastedKg?: Decimal; sampledKg?: Decimal };
  warehouses: Array<{ name: string; kg: Decimal }>;
  finance: OverviewFinance | null;
}) {
  const roasted = stock.roastedKg ?? dec(0);
  const sampled = stock.sampledKg ?? dec(0);
  // Stock counts other than a recorded loss: named when there are any, so the sum always holds.
  const adjusted = stock.receivedKg.minus(stock.soldKg).minus(stock.lostKg).minus(roasted).minus(sampled).minus(stock.onHandKg);
  const arriving = stock.orderedKg.minus(stock.receivedKg);
  const share = (part: Decimal, whole: Decimal) => (whole.greaterThan(0) ? formatPercent(part.dividedBy(whole).times(100)) : '—');
  const rows: Array<{ key: string; label: string; kg: Decimal; expense: Decimal | null }> = [
    { key: 'sold', label: 'Sold', kg: stock.soldKg, expense: f?.soldExpenseLocal ?? null },
    { key: 'lost', label: 'Confirmed loss', kg: stock.lostKg, expense: f?.lostExpenseLocal ?? null },
    ...(roasted.isZero() ? [] : [{ key: 'roasted', label: 'Sent to the roaster', kg: roasted, expense: f?.roastedExpenseLocal ?? null }]),
    ...(sampled.isZero() ? [] : [{ key: 'sampled', label: 'Given as samples', kg: sampled, expense: f?.sampledExpenseLocal ?? null }]),
    ...(adjusted.isZero() ? [] : [{ key: 'adjusted', label: 'Stock count adjustments', kg: adjusted, expense: null }]),
    { key: 'remaining', label: arriving.greaterThan(0) ? `Remaining (and ${formatQuantityKg(arriving)} still to arrive)` : 'Remaining', kg: stock.onHandKg, expense: f?.remainingExpenseLocal ?? null },
  ];
  return (
    <section id="reconciliation" className="scroll-mt-24 space-y-3 rounded-xl border border-line bg-surface p-4" data-testid="kg-reconciliation">
      <div>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">KG reconciliation and expense allocation</h3>
        <p className="tnum mt-1 text-sm" data-testid="kg-reconciliation-equation">
          Received {formatQuantityKg(stock.receivedKg)} = Sold {formatQuantityKg(stock.soldKg)} + Confirmed loss {formatQuantityKg(stock.lostKg)}
          {roasted.isZero() ? '' : ` + Roaster ${formatQuantityKg(roasted)}`}
          {sampled.isZero() ? '' : ` + Samples ${formatQuantityKg(sampled)}`}
          {adjusted.isZero() ? '' : ` + Adjusted ${formatQuantityKg(adjusted)}`} + Remaining {formatQuantityKg(stock.onHandKg)}
        </p>
      </div>
      <TableWrap>
        <Table>
          <THead>
            <TR className="hover:bg-transparent">
              <TH />
              <TH numeric>KG</TH>
              <TH numeric>% of received</TH>
              {f ? <TH numeric>Shipment expenses</TH> : null}
              {f ? <TH numeric>% of expenses</TH> : null}
            </TR>
          </THead>
          <TBody>
            {rows.map((r) => (
              <TR key={r.key} data-testid={`reconciliation-${r.key}`}>
                <TD>{r.label}</TD>
                <TD numeric>{formatQuantityKg(r.kg)}</TD>
                <TD numeric>{share(r.kg, stock.receivedKg)}</TD>
                {f ? <TD numeric>{r.expense ? formatMoney(r.expense, f.local) : '—'}</TD> : null}
                {f ? <TD numeric>{r.expense ? share(r.expense, f.expensesLocal) : '—'}</TD> : null}
              </TR>
            ))}
          </TBody>
          <TFoot>
            <tr data-testid="reconciliation-total">
              <TD>Received</TD>
              <TD numeric>{formatQuantityKg(stock.receivedKg)}</TD>
              <TD numeric>{share(stock.receivedKg, stock.receivedKg)}</TD>
              {f ? <TD numeric>{formatMoney(f.expensesLocal, f.local)}</TD> : null}
              {f ? <TD numeric>{share(f.expensesLocal, f.expensesLocal)}</TD> : null}
            </tr>
          </TFoot>
        </Table>
      </TableWrap>
      {f && f.lossPerKgLocal && !stock.lostKg.isZero() ? (
        <p className="tnum text-sm" data-testid="reconciliation-loss-value">
          <span className="font-semibold">Shipment Loss</span> {formatQuantityKg(stock.lostKg)} × {formatMoney(f.lossPerKgLocal, f.local)} average landed cost per KG ={' '}
          <span className="font-semibold">{formatMoney(f.kgLossLocal, f.local)}</span>
          <span className="block text-xs text-ink-subtle">
            The average already holds the purchase cost and the shipment expenses on those KG ({formatMoney(f.lostExpenseLocal, f.local)} of them), so no other line deducts them again.
          </span>
        </p>
      ) : null}
      <div>
        <p className="text-[11px] text-ink-muted">Remaining stock by warehouse</p>
        {warehouses.length ? (
          <ul className="mt-1 grid gap-1 text-sm sm:grid-cols-2 lg:grid-cols-3" data-testid="reconciliation-warehouses">
            {warehouses.map((w) => (
              <li key={w.name} className="flex justify-between gap-3 rounded-md bg-surface-sunken px-3 py-1.5">
                <span className="truncate">{w.name}</span>
                <span className="tnum font-medium">{formatQuantityKg(w.kg)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-ink-subtle">Nothing left in any warehouse.</p>
        )}
      </div>
      {f?.reportRateNote ? <p className="text-xs text-ink-subtle" data-testid="shared-rate-note">{f.reportRateNote} This order&rsquo;s own rate is {f.rateLocalPerUsd.toString()}.</p> : null}
    </section>
  );
}

/**
 * Green and roasted coffee of one shipment, apart (client, 14 Dec): the green
 * figures are the ones above; each roasted batch sells at its own cost — the
 * green coffee that went into it and its roasting bill. Their sum is the
 * shipment's whole profit.
 */
function RoastedCoffee({ finance: f, greenSoldKg, roasted }: { finance: OverviewFinance; greenSoldKg: Decimal; roasted: RoastedBatchResult[] }) {
  const total = (pick: (r: RoastedBatchResult) => Decimal) => roasted.reduce((t, r) => t.plus(pick(r)), dec(0));
  const money = (v: Decimal) => (
    <>
      <span className={cn('block', v.isNegative() && 'text-red-600')}>{formatMoney(v, f.local)}</span>
      {f.local !== 'USD' && f.reportRate.greaterThan(0) ? <span className="block text-[11px] font-normal text-ink-subtle">≈ {formatMoney(v.dividedBy(f.reportRate), 'USD')}</span> : null}
    </>
  );
  const margin = (profit: Decimal, revenue: Decimal) =>
    revenue.greaterThan(0) ? <span className="block text-[11px] font-normal text-ink-subtle">{formatPercent(profit.dividedBy(revenue).times(100))} margin</span> : null;
  const revenue = total((r) => r.revenueLocal);
  const cogs = total((r) => r.cogsLocal);
  const abnormal = total((r) => r.abnormalLossLocal);
  const profit = total((r) => r.profitLocal);
  const whole = f.profitLocal.plus(profit);
  return (
    <section className="space-y-3 rounded-xl border border-line bg-surface p-4" data-testid="shipment-roasted">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Green coffee and roasted coffee</h3>
      <TableWrap>
        <Table>
          <THead>
            <TR className="hover:bg-transparent">
              <TH />
              <TH numeric>KG sold</TH>
              <TH numeric>Sales</TH>
              <TH numeric>Cost of sales</TH>
              <TH numeric>Expenses</TH>
              <TH numeric>Net profit</TH>
            </TR>
          </THead>
          <TBody>
            <TR data-testid="roasted-green-row">
              <TD className="font-medium">Green coffee</TD>
              <TD numeric>{formatQuantityKg(greenSoldKg)}</TD>
              <TD numeric>{money(f.revenueLocal)}</TD>
              <TD numeric>{money(f.cogsLocal)}</TD>
              <TD numeric>{money(f.totalExpensesLocal)}</TD>
              <TD numeric className="font-semibold">{money(f.profitLocal)}{margin(f.profitLocal, f.revenueLocal)}</TD>
            </TR>
            {roasted.map((r) => (
              <TR key={r.roastingId} data-testid="roasted-batch-row">
                <TD>
                  <Link href={`/roasting/${r.roastingId}`} className="font-medium text-forest-800 hover:text-gold-700">
                    Roasted batch {r.batchNumber}
                  </Link>
                  <span className="block text-[11px] text-ink-subtle">
                    {formatQuantityKg(r.outputKg)} from {formatQuantityKg(r.inputKg)} green · {formatMoney(r.costPerKgLocal, f.local)} per KG
                  </span>
                </TD>
                <TD numeric>
                  {formatQuantityKg(r.soldKg)}
                  <span className="block text-[11px] text-ink-subtle">{formatQuantityKg(r.onHandKg)} in stock{r.blendedKg.isZero() ? '' : ` · ${formatQuantityKg(r.blendedKg)} in blends`}</span>
                </TD>
                <TD numeric>{money(r.revenueLocal)}</TD>
                <TD numeric>{money(r.cogsLocal)}</TD>
                <TD numeric>{money(r.abnormalLossLocal)}</TD>
                <TD numeric className="font-semibold">{money(r.profitLocal)}{margin(r.profitLocal, r.revenueLocal)}</TD>
              </TR>
            ))}
          </TBody>
          <TFoot>
            <tr data-testid="roasted-shipment-total">
              <TD>Whole shipment</TD>
              <TD />
              <TD numeric>{money(f.revenueLocal.plus(revenue))}</TD>
              <TD numeric>{money(f.cogsLocal.plus(cogs))}</TD>
              <TD numeric>{money(f.totalExpensesLocal.plus(abnormal))}</TD>
              <TD numeric>{money(whole)}{margin(whole, f.revenueLocal.plus(revenue))}</TD>
            </tr>
          </TFoot>
        </Table>
      </TableWrap>
      <p className="text-xs text-ink-subtle">
        The green coffee sent to the roaster left this shipment&rsquo;s stock at its landed cost and is inside the roasted batch&rsquo;s cost, with the roasting bill. It is in neither the green cost above nor deducted twice, and the normal roasting loss is inside that cost too.
        {roasted.some((r) => !r.blendedKg.isZero()) ? ' Roasted coffee used in a blend left at its cost, and is sold and shown as the blend (Inventory → Blend Calculation).' : ''}
      </p>
    </section>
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
  warehouses,
  roasted = [],
}: {
  progress: SalesProgress;
  /** This shipment's coffee sold roasted, batch by batch. */
  roasted?: RoastedBatchResult[];
  stock: { orderedKg: Decimal; receivedKg: Decimal; soldKg: Decimal; onHandKg: Decimal; lostKg: Decimal; roastedKg?: Decimal; sampledKg?: Decimal };
  finance: OverviewFinance | null;
  /** What is left, warehouse by warehouse. */
  warehouses: Array<{ name: string; kg: Decimal }>;
}) {
  const f = finance;
  const money = (v: Decimal) =>
    f ? <DualAmount amount={v} currency={f.local} localCurrency={f.local} rateLocalPerUsd={f.reportRate} rateSource={f.reportRateNote ?? "Management equivalent at this order's own rate"} /> : null;
  /** What the supplier was paid: at the order's own rate. */
  const paid = (v: Decimal) =>
    f ? <DualAmount amount={v} currency={f.local} localCurrency={f.local} rateLocalPerUsd={f.rateLocalPerUsd} rateSource="This order's own rate" /> : null;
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
              <Figure label="Shipment Loss" tone={f.kgLossLocal.isZero() ? 'muted' : 'negative'} testId="overview-kg-loss-expense">
                {formatMoney(f.kgLossLocal, f.local)}
              </Figure>
            ) : null}
          </dl>
        </Card>
        {f ? (
          <Card title="Profit" testId="overview-profit">
            {noSales ? (
              <p className="text-sm font-semibold text-ink-subtle" data-testid="overview-no-sales">{hasRoasted ? 'No green coffee sold yet' : 'No Sales Yet'}</p>
            ) : (
              <dl className="grid grid-cols-2 gap-3">
                <Figure label="Gross profit" testId="overview-gross">{money(f.grossProfitLocal)}</Figure>
                <Figure label={f.kgLossLocal.isZero() ? 'Total expenses' : 'Total expenses (shipment loss included)'} testId="overview-total-expenses">
                  {money(f.totalExpensesLocal)}
                </Figure>
                <Figure label={loss ? 'Net loss' : 'Net profit'} tone={loss ? 'negative' : 'positive'} testId="overview-profit-value">{money(f.profitLocal)}</Figure>
                <Figure label="Margin" tone={loss ? 'negative' : undefined}>{f.marginPct ? formatPercent(f.marginPct) : '—'}</Figure>
              </dl>
            )}
          </Card>
        ) : null}
      </div>

      <Reconciliation stock={stock} warehouses={warehouses} finance={f} />
      {f && stock.roastedKg && !stock.roastedKg.isZero() ? (
        <GreenRoastedCards
          green={{ stockKg: stock.onHandKg, soldKg: stock.soldKg, revenueLocal: f.revenueLocal, cogsLocal: f.cogsLocal, expensesLocal: f.totalExpensesLocal, profitLocal: f.profitLocal }}
          roasted={{
            stockKg: sum(roasted.map((r) => r.onHandKg)),
            soldKg: sum(roasted.map((r) => r.soldKg)),
            revenueLocal: sum(roasted.map((r) => r.revenueLocal)),
            cogsLocal: sum(roasted.map((r) => r.cogsLocal)),
            expensesLocal: sum(roasted.map((r) => r.abnormalLossLocal)),
            profitLocal: sum(roasted.map((r) => r.profitLocal)),
          }}
          atRoasterKg={stock.roastedKg.minus(sum(roasted.map((r) => r.inputKg)))}
          local={f.local}
          usdRate={f.reportRate.greaterThan(0) ? f.reportRate : null}
          profitLabel="Net profit"
        />
      ) : null}
      {f && roasted.length ? <RoastedCoffee finance={f} greenSoldKg={stock.soldKg} roasted={roasted} /> : null}

      {f ? (
        <div className="grid gap-3 lg:grid-cols-2">
          <Card title="Costs" testId="overview-costs">
            <dl className="grid grid-cols-2 gap-3">
              <Figure label="Purchase cost">{paid(f.purchaseLocal)}</Figure>
              <Figure label="Shipment expenses">{money(f.expensesLocal)}</Figure>
              <Figure label="Expense on sold stock" testId="overview-sold-expense">{money(f.soldExpenseLocal)}</Figure>
              {hasLoss ? (
                <Figure label="Expense on lost KG (in Shipment Loss)" testId="overview-lost-expense">{money(f.lostExpenseLocal)}</Figure>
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
                  The share on the KG lost, {formatMoney(f.lostExpenseLocal, f.local)}, is used up with them: it is inside the Shipment Loss
                  {f.kgLossLocal.isZero() ? '' : ` (${formatMoney(f.kgLossLocal, f.local)} with their purchase cost)`}, deducted once from the profit.
                </li>
              ) : null}
              <li>
                Cost of sold stock {formatMoney(f.soldPurchaseLocal, f.local)} + {formatMoney(f.soldExpenseLocal, f.local)} = {formatMoney(f.cogsLocal, f.local)} landed
                cost · Sales {formatMoney(f.revenueLocal, f.local)} − {formatMoney(f.cogsLocal, f.local)}
                {f.periodCostsLocal.isZero() ? '' : ` − ${formatMoney(f.periodCostsLocal, f.local)} not added to the coffee`}
                {f.kgLossLocal.isZero() ? '' : ` − ${formatMoney(f.kgLossLocal, f.local)} shipment loss`} = {formatMoney(f.profitLocal, f.local)}.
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
