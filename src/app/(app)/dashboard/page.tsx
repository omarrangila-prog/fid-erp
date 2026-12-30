import { formatBags } from '@/lib/bags';
import type { Metadata } from 'next';
import Link from 'next/link';
import {
  Boxes, CircleDollarSign, HandCoins, TrendingUp, Wallet,
  Package, Container as ContainerIcon, Coins, Plus, ArrowRight, CalendarDays,
} from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS, SHIPMENT_STATUS_META, TRANSACTION_STATUS_META } from '@/lib/constants';
import { WorkQueue } from '@/app/(app)/dashboard/work-queue';
import { getMyRecentEntries, getDashboard, getRecentActivity, getLowStock } from '@/lib/services/dashboard';
import { getOutstandingSummary } from '@/lib/services/outstanding';
import { isInvoiceOutstanding } from '@/lib/invoice-payment';
import { DualAmount } from '@/components/shared/dual-amount';
import { getSetupStatus, toChecklistStep } from '@/lib/services/setup';
import { getMonthlyPurchases } from '@/lib/services/profitability';
import { dec } from '@/lib/money';
import { formatDrCr, formatMoney, formatMoneyCompact, formatQuantityKg, formatDate, daysUntil, companyToday, formatDateTime } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { StatCard } from '@/components/shared/stat-card';
import { KpiCard } from '@/components/dashboard/kpi-card';
import { SetupChecklist } from '@/components/shared/setup-checklist';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/feedback';
import {
  ProfitTrendChart, AgeingChart, StockByItemChart, ShipmentStatusChart, PurchaseVsSalesChart,
} from '@/components/dashboard/charts';
import type { SessionUser } from '@/lib/auth/session';
import { agentScope, customerScopeWhere } from '@/lib/auth/scope';
import { getAgentSummaries, agentRelationship } from '@/lib/services/agent-account';
import { getReceivables } from '@/lib/services/receivables';
import { prisma } from '@/lib/db';
import { GreenRoastedCards } from '@/components/shared/green-roasted-cards';
import { getGreenRoastedSplit } from '@/lib/services/roasting';
import { getOrderSalesProgress, getShipmentProfitability } from '@/lib/services/profitability';
import { SalesProgressBar } from '@/components/shared/sales-progress';

export const metadata: Metadata = { title: 'Dashboard' };
export const dynamic = 'force-dynamic';

/** The three things people come to this screen to start. */
function DashboardActions({
  canBuy,
  canSell,
  canReceipt,
}: {
  canBuy: boolean;
  canSell: boolean;
  canReceipt: boolean;
}) {
  if (!canBuy && !canSell && !canReceipt) return null;
  return (
    <>
      {canBuy ? (
        <Button asChild variant="outline" size="sm">
          <Link href="/purchases/new">
            <Plus />
            Purchase
          </Link>
        </Button>
      ) : null}
      {canSell ? (
        <Button asChild variant="outline" size="sm">
          <Link href="/sales/new">
            <Plus />
            Sale
          </Link>
        </Button>
      ) : null}
      {canReceipt ? (
        <Button asChild size="sm">
          <Link href="/finance/receipts/new">
            <Plus />
            Receipt
          </Link>
        </Button>
      ) : null}
    </>
  );
}

export default async function DashboardPage() {
  const user = await requirePageAccess(PERMISSIONS.DASHBOARD_VIEW);
  const companyDay = companyToday(user.activeCompany.timezone);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;

  const hourNow = new Date().getHours();
  const timeOfDay = hourNow < 12 ? 'Good morning' : hourNow < 18 ? 'Good afternoon' : 'Good evening';
  const forename = user.name.split(/\s+/)[0];

  /**
   * Somebody who cannot see profit has no use for a management dashboard, and
   * eleven figures they are not allowed to act on only bury the one thing they
   * came here to do. They get a work queue instead.
   *
   * The test is what they may see, not what they are called: give a data-entry
   * operator reporting rights tomorrow and they get the full dashboard without
   * anyone editing this.
   */
  // An agent signing in for himself always gets his own view: never the
  // company's figures, whatever else he has been ticked for.
  const ownAgent = agentScope(user);
  if (ownAgent || (!can(user, PERMISSIONS.PROFITS_VIEW) && !can(user, PERMISSIONS.ACCOUNTING_VIEW))) {
    const recent = await getMyRecentEntries(companyId, user.id);
    return (
      <WorkQueue
        firstName={forename}
        greeting={timeOfDay}
        companyName={user.activeCompany.name}
        permissions={new Set(user.permissions)}
        recent={recent.map((entry) => ({
          id: entry.id,
          href: entry.href,
          reference: entry.reference,
          description: entry.description,
          when: formatDateTime(entry.at),
          status: entry.status,
        }))}
      >
        {ownAgent ? <AgentOwnPanel user={user} agentId={ownAgent} /> : null}
      </WorkQueue>
    );
  }

  const [data, purchases, setup, activity, lowStock] = await Promise.all([
    getDashboard({ companyId }),
    getMonthlyPurchases({ companyId, months: 12 }),
    getSetupStatus(companyId),
    getRecentActivity(companyId),
    getLowStock(companyId),
  ]);

  // Only steps this user could actually carry out are worth showing them.
  const setupSteps = setup.steps
    .filter((step) => can(user, step.permission))
    .map(toChecklistStep);
  const setupCompleted = setupSteps.filter((step) => step.done).length;

  const showProfit = can(user, PERMISSIONS.PROFITS_VIEW);
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const canBuy = can(user, PERMISSIONS.PURCHASES_CREATE);
  const canSell = can(user, PERMISSIONS.SALES_CREATE);
  const canReceipt = can(user, PERMISSIONS.RECEIPTS_CREATE);

  // Greeting by the company's own clock, not the server's.
  const now = new Date();
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: 'numeric',
      hour12: false,
      timeZone: user.activeCompany.timezone,
    }).format(now),
  );
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const firstName = user.name.split(/\s+/)[0];
  const today = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: user.activeCompany.timezone,
  }).format(now);

  // Month-on-month movement, taken from the same series the chart draws.
  const trend = (series: Array<{ value: number }>) => {
    if (series.length < 2) return null;
    const previous = series[series.length - 2].value;
    const latest = series[series.length - 1].value;
    if (previous === 0) return latest === 0 ? 0 : null;
    return ((latest - previous) / Math.abs(previous)) * 100;
  };
  const salesDeltaPct = trend(data.monthly.map((m) => ({ value: Number(m.revenueUsd) })));
  const profitDeltaPct = trend(data.monthly.map((m) => ({ value: Number(m.netProfitUsd) })));

  // The local-currency cash position; every currency is listed in its own panel.
  // A currency with nothing in cash or bank is not shown.
  const cashTotals = data.position.currencyTotals.filter((c) => !dec(c.cash).isZero() || !dec(c.bank).isZero());
  const localTotals = data.position.currencyTotals.find((c) => c.currency === local);
  const localCash = dec(localTotals?.cash ?? 0).plus(localTotals?.bank ?? 0);
  // Its dollars: each movement at its own rate, from the accounts themselves.
  const localCashUsd = data.position.accounts
    .filter((a) => a.currency === local)
    .reduce((t, a) => t.plus(a.balanceUsd), dec(0));
  /** "≈ USD …" under a headline figure — a sum of documents, each at its own rate. */
  const eq = (usd: ReturnType<typeof dec>, source: string) => ({
    text: `≈ ${formatMoneyCompact(usd, 'USD')}`,
    title: source,
  });
  /*
   * The client's rule for the dashboard: the figure in the company's own
   * currency first, then its dollars at ONE rate — the shared PO rate every
   * report uses, the average of the purchase orders' rates — and the rate
   * named under the card, opening the orders it came from.
   */
  const fxRate = data.fx.rate;
  const fxText = fxRate ? `Shared PO rate ${fxRate.toFixed(4)} ${local}/USD` : `No purchase-order rate yet — USD not shown`;
  const fxNote = { text: fxText, href: '/reports/po-exchange-rate' };
  // Morocco and Pakistan: net profit in local money ÷ the shared PO rate, per KG sold.
  const profitPerKgUsd =
    fxRate && dec(data.profit.soldKg).greaterThan(0)
      ? dec(data.profit.netProfitLocal).dividedBy(fxRate).dividedBy(dec(data.profit.soldKg))
      : dec(data.profit.profitPerKgUsd);
  const atPo = (amountLocal: ReturnType<typeof dec>, compact = true) =>
    fxRate
      ? {
          text: `≈ ${(compact ? formatMoneyCompact : formatMoney)(amountLocal.dividedBy(fxRate), 'USD')}`,
          title: `${formatMoney(amountLocal, local)} ÷ ${fxRate.toFixed(4)} (shared PO rate)`,
        }
      : null;

  // Nothing has been traded yet. Charts of nothing help no one, so the screen
  // becomes a set of next steps instead.
  if (setup.isNewCompany) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={`Welcome to ${user.activeCompany.name}`}
          description="Your books are open and empty. Work down this list and the dashboard fills itself in."
          meta={
            <>
              <Badge tone="neutral">Local currency {local}</Badge>
              <Badge tone="info">Group currency USD</Badge>
            </>
          }
          actions={<DashboardActions canBuy={canBuy} canSell={canSell} canReceipt={canReceipt} />}
        />

        {setupSteps.length > 0 ? (
          <SetupChecklist steps={setupSteps} completed={setupCompleted} total={setupSteps.length} />
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>What appears here once you start</CardTitle>
            <CardDescription>
              Nothing on this dashboard is typed in by hand — every figure is read back out of the transactions you
              post.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {[
                { label: 'Cash and bank', body: `Balances per account, ${local} and USD kept apart.` },
                { label: 'Stock on hand', body: 'Kilograms and bags, per warehouse and per batch.' },
                { label: 'Who owes what', body: 'Customer ageing, supplier payables, overdue alerts.' },
                { label: 'Profit', body: 'Gross and net margin, and profit per kilogram sold.' },
              ].map((preview) => (
                <div key={preview.label} className="rounded-lg border border-dashed border-line-strong p-4">
                  <dt className="text-sm font-semibold text-ink">{preview.label}</dt>
                  <dd className="mt-1 text-xs leading-relaxed text-ink-muted">{preview.body}</dd>
                </div>
              ))}
            </dl>
            <Link
              href="/getting-started"
              className="mt-4 inline-flex min-h-8 items-center gap-1.5 text-sm font-medium text-gold-700 hover:underline"
            >
              Read how the pieces fit together
              <ArrowRight className="size-4" />
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }


  const monthly = data.monthly.map((m) => ({
    month: m.month.slice(2),
    revenue: Number(m.revenueUsd),
    grossProfit: Number(m.grossProfitUsd),
    netProfit: Number(m.netProfitUsd),
  }));

  const purchaseVsSales = data.monthly.map((m, i) => ({
    month: m.month.slice(2),
    purchases: Number(purchases[i]?.valueUsd ?? 0),
    sales: Number(m.revenueUsd),
  }));

  const receivableAgeing = data.receivables.ageing.map((a) => ({ label: a.label, amount: Number(a.amountUsd) }));
  const payableAgeing = data.payables.ageing.map((a) => ({ label: a.label, amount: Number(a.amountUsd) }));
  const stockByItem = data.itemStock.map((i) => ({ label: i.itemName, kg: Number(i.availableKg) }));
  // Containers at each stage: they add up to the Containers figure.
  const shipmentStatus = Object.entries(data.shipments.containersByStatus).map(([status, containers]) => ({
    label: SHIPMENT_STATUS_META[status]?.label ?? status,
    value: containers,
  }));

  /*
   * Each shipment's sales progress and its profit so far — the same
   * calculation the shipment page, the shipment list and Profit by Shipment
   * read (client, 3 Dec). Sold-out orders drop off once nothing is left.
   */
  const [progressByOrder, profitRows, orderRows] = await Promise.all([
    getOrderSalesProgress(companyId),
    showProfit ? getShipmentProfitability({ companyId }) : Promise.resolve([]),
    prisma.purchaseContract.findMany({
      where: { companyId, status: 'POSTED' },
      orderBy: { contractDate: 'desc' },
      select: { id: true, contractReference: true, shipments: { select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 } },
    }),
  ]);
  // Green and roasted coffee apart, where the company roasts.
  const coffeeSplit = await getGreenRoastedSplit(companyId);
  const coffeeSide = (s: NonNullable<typeof coffeeSplit>['green']) => ({
    stockKg: s.stockKg,
    soldKg: s.soldKg,
    ...(showCost ? { stockValueLocal: s.stockValueLocal } : {}),
    ...(showProfit ? { revenueLocal: s.revenueLocal, cogsLocal: s.cogsLocal, profitLocal: s.profitLocal } : {}),
  });
  const salesBoard = orderRows
    .map((o) => {
      const rows = profitRows.filter((r) => r.contractId === o.id);
      return {
        id: o.id,
        reference: o.contractReference,
        href: o.shipments[0] ? `/shipments/${o.shipments[0].id}` : null,
        progress: progressByOrder.get(o.id),
        profitLocal: rows.reduce((t, r) => t.plus(r.netProfitLocal), dec(0)),
      };
    })
    .filter((o) => o.progress && o.progress.state !== 'soldOut')
    .slice(0, 8);

  return (
    <div className="space-y-6">
      {/* --- Greeting ------------------------------------------------------ */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            {greeting}, {firstName}
          </h1>
          <p className="mt-0.5 text-sm text-ink-muted">
            Here&rsquo;s what&rsquo;s happening at {user.activeCompany.name} today.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs font-medium text-ink-muted">
            <CalendarDays className="size-4 text-ink-subtle" />
            {today}
          </span>
          <DashboardActions canBuy={canBuy} canSell={canSell} canReceipt={canReceipt} />
        </div>
      </header>

      {/* --- The six figures ------------------------------------------------ */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        {showProfit ? (
          <KpiCard
            label="Sales"
            howHref="/reports/check-numbers#sales"
            currency={local}
            value={formatMoneyCompact(data.profit.revenueLocal, local).replace(new RegExp(`^${local}\\s*`), '')}
            equivalent={atPo(data.profit.revenueLocal)}
            icon={TrendingUp}
            tone="sales"
            deltaPct={salesDeltaPct}
            deltaLabel="vs last month"
            note={`${formatMoneyCompact(data.sales.todayLocal, local)} today · cash ${formatMoneyCompact(data.sales.cashLocal, local)} / credit ${formatMoneyCompact(data.sales.creditLocal, local)} this month`}
            href="/sales"
            linkLabel="View sales"
          />
        ) : null}

        <KpiCard
          label="Customer Receivables"
          howHref="/reports/check-numbers#receivables"
          currency={local}
          value={formatMoneyCompact(data.customerReceivables.totalLocal, local).replace(new RegExp(`^${local}\\s*`), '')}
          equivalent={atPo(data.customerReceivables.totalLocal)}
          icon={CircleDollarSign}
          tone="receivable"
          note={
            data.receivables.overdueCount > 0
              ? `${data.receivables.overdueCount} overdue`
              : 'Nothing overdue'
          }
          noteTone={data.receivables.overdueCount > 0 ? 'danger' : 'muted'}
          href="/ledgers/customers"
        />

        <KpiCard
          label="Supplier Payables"
          currency={local}
          value={formatMoneyCompact(data.position.payableLocal, local).replace(new RegExp(`^${local}\\s*`), '')}
          equivalent={eq(data.position.payableUsd, 'What the suppliers are owed in dollars — the orders are in USD')}
          icon={HandCoins}
          tone="payable"
          note={`${data.payables.count} open contract${data.payables.count === 1 ? '' : 's'}`}
          href="/finance/payables"
        />

        {/*
          Only when there is something to say. A company that does not collect
          through agents should not carry two permanently empty tiles, and a
          company that does needs to see this every morning.
        */}
        {!data.agents.holdingLocal.isZero() ? (
          <KpiCard
            label="Agent Collections"
            currency={local}
            value={formatMoneyCompact(data.agents.holdingLocal, local).replace(new RegExp(`^${local}\\s*`), '')}
            equivalent={atPo(data.agents.holdingLocal)}
            icon={HandCoins}
            tone="receivable"
            note={
              data.agents.positions.length === 1
                ? `Collected by ${data.agents.positions[0].agentName}`
                : `Collected by ${data.agents.positions.length} agents`
            }
            href="/ledgers/agents"
          />
        ) : null}

        {!data.agents.commissionPayableLocal.isZero() ? (
          <KpiCard
            label="Commission Due"
            currency={local}
            value={formatMoneyCompact(data.agents.commissionPayableLocal, local).replace(
              new RegExp(`^${local}\\s*`),
              '',
            )}
            equivalent={atPo(data.agents.commissionPayableLocal)}
            icon={HandCoins}
            tone="payable"
            note="Charged to the shipments · not yet paid"
            href="/finance/agent-commission"
          />
        ) : null}

        <KpiCard
          label="Inventory Value"
          howHref="/reports/check-numbers#stock"
          currency={showCost ? local : undefined}
          value={
            showCost
              ? formatMoneyCompact(data.inventoryValueLocal, local).replace(new RegExp(`^${local}\\s*`), '')
              : formatQuantityKg(data.position.availableKg)
          }
          equivalent={showCost ? atPo(data.inventoryValueLocal) : null}
          icon={Boxes}
          tone="inventory"
          note={`${formatQuantityKg(data.position.availableKg)} on hand`}
          href="/inventory"
          linkLabel="View stock"
        />

        <KpiCard
          label="Cash & Bank"
          currency={local}
          value={formatMoneyCompact(localCash, local).replace(new RegExp(`^${local}\\s*`), '')}
          equivalent={eq(localCashUsd, 'Each movement at its own rate')}
          icon={Wallet}
          tone="cash"
          note={`${cashTotals.length} currenc${cashTotals.length === 1 ? 'y' : 'ies'}`}
          href="/finance/cash-bank"
          linkLabel="View accounts"
        />

        {showProfit ? (
          <KpiCard
            label="Net Profit"
            howHref="/reports/check-numbers#net"
            currency={local}
            value={formatMoney(data.profit.netProfitLocal, local).replace(new RegExp(`^${local}\\s*`), '')}
            equivalent={atPo(data.profit.netProfitLocal, false)}
            fxNote={fxNote}
            icon={Coins}
            tone="profit"
            deltaPct={profitDeltaPct}
            deltaLabel={`${data.profit.netMarginLocalPct.toString()}% margin`}
            href="/reports/profit-loss"
          />
        ) : null}
      </section>

      {coffeeSplit ? (
        <GreenRoastedCards
          green={coffeeSide(coffeeSplit.green)}
          roasted={coffeeSide(coffeeSplit.roasted)}
          blended={coffeeSplit.blended && coffeeSide(coffeeSplit.blended)}
          atRoasterKg={coffeeSplit.atRoasterKg}
          local={local}
          usdRate={fxRate}
          note={`To date. Roasted coffee costs the green coffee in it plus the roasting bill.${coffeeSplit.blended ? ' A blend costs the roasted coffees in it plus the blending expense.' : ''}`}
        />
      ) : null}

      {/* --- Cash, by currency. Never one merged number. -------------------- */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Cash and bank</CardTitle>
            <CardDescription>
              Each currency stands on its own — adding {local} to USD would produce a number that means nothing.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 sm:grid-cols-2">
              {cashTotals.length === 0 ? (
                <p className="py-4 text-xs text-ink-subtle">No cash or bank movement yet.</p>
              ) : (
                cashTotals.map((totals) => (
                  <Link
                    key={totals.currency}
                    href="/finance/cash-bank"
                    className="rounded-lg border border-line bg-paper p-4 transition-colors hover:border-forest-300"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-ink-subtle">
                        {totals.currency}
                      </span>
                      <Coins className="size-4 text-forest-300" />
                    </div>
                    <dl className="mt-3 grid grid-cols-2 gap-3">
                      {dec(totals.cash).isZero() ? null : (
                        <div>
                          <dt className="text-[11px] text-ink-muted">Cash</dt>
                          <dd className="tnum text-sm font-semibold text-ink">
                            {formatMoney(totals.cash, totals.currency)}
                          </dd>
                        </div>
                      )}
                      {dec(totals.bank).isZero() ? null : (
                        <div>
                          <dt className="text-[11px] text-ink-muted">Bank</dt>
                          <dd className="tnum text-sm font-semibold text-ink">
                            {formatMoney(totals.bank, totals.currency)}
                          </dd>
                        </div>
                      )}
                    </dl>
                  </Link>
                ))
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Needs attention</CardTitle>
            <CardDescription>What would go wrong if nobody looked today.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.receivables.topOverdue.length > 0 ? (
            <Link
              href="/finance/receivables"
              className="flex items-center justify-between gap-3 rounded-lg border border-line p-3 transition-colors hover:border-forest-300"
            >
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink">Overdue customers</span>
                <span className="block text-xs text-ink-subtle">
                  {formatMoney(data.receivables.overdueUsd, 'USD')} outstanding
                </span>
              </span>
              <span
                className={`tnum shrink-0 text-lg font-semibold ${
                  data.receivables.topOverdue.length > 0 ? 'text-red-600' : 'text-ink-subtle'
                }`}
              >
                {data.receivables.overdueCustomerCount}
              </span>
            </Link>
            ) : null}

            {data.shipments.activeCount > 0 ? (
            <Link
              href="/shipments"
              className="flex items-center justify-between gap-3 rounded-lg border border-line p-3 transition-colors hover:border-forest-300"
            >
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink">Active shipments</span>
                <span className="block text-xs text-ink-subtle">
                  {data.shipments.activeContainers} container{data.shipments.activeContainers === 1 ? '' : 's'} · not sold out yet ·{' '}
                  {data.shipments.shipmentCount} in all
                </span>
              </span>
              <span className="tnum shrink-0 text-lg font-semibold text-ink">{data.shipments.activeCount}</span>
            </Link>
            ) : null}

            {data.unreadAlerts > 0 ? (
            <Link
              href="/notifications"
              className="flex items-center justify-between gap-3 rounded-lg border border-line p-3 transition-colors hover:border-forest-300"
            >
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink">Unread alerts</span>
                <span className="block text-xs text-ink-subtle">ETA and overdue warnings</span>
              </span>
              <span
                className={`tnum shrink-0 text-lg font-semibold ${
                  data.unreadAlerts > 0 ? 'text-amber-700' : 'text-ink-subtle'
                }`}
              >
                {data.unreadAlerts}
              </span>
            </Link>
            ) : null}
            {data.receivables.topOverdue.length === 0 && data.shipments.activeCount === 0 && data.unreadAlerts === 0 ? (
              <p className="py-2 text-xs text-ink-subtle">Nothing needs attention today.</p>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {can(user, PERMISSIONS.LEDGERS_VIEW) ? <OutstandingSection companyId={companyId} /> : null}

      {showProfit ? (
        <section className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-subtle">Margin</h2>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              label="Gross Profit"
              value={formatMoney(data.profit.statementGrossProfitLocal, local)}
              sublabel={`${data.profit.statementGrossMarginLocalPct.toString()}% margin · sales less cost of goods sold, as on the P&L`}
              tone={data.profit.statementGrossProfitLocal.greaterThanOrEqualTo(0) ? 'positive' : 'negative'}
            />
            <StatCard
              label="Profit per KG"
              value={formatMoney(profitPerKgUsd, 'USD')}
              sublabel={`on ${formatQuantityKg(data.profit.soldKg)} sold`}
              tone={profitPerKgUsd.greaterThanOrEqualTo(0) ? 'positive' : 'negative'}
            />
            <StatCard
              label="Warehouses"
              value={String(data.warehouseStock.length)}
              sublabel={data.warehouseStock.map((w) => w.code).join(' · ') || 'None set up'}
              icon={Package}
              href="/inventory"
            />
            <StatCard
              label="Containers"
              value={String(data.shipments.totalContainers)}
              icon={ContainerIcon}
              href="/shipments"
            />
          </div>
        </section>
      ) : null}

      {/* --- Where is my stock? --------------------------------------------- */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardHeader>
            <CardTitle>Stock by warehouse</CardTitle>
            <CardDescription>On-hand coffee at each location.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.warehouseStock.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-subtle">No warehouse stock yet.</p>
            ) : (
              data.warehouseStock.map((w) => (
                <div key={w.warehouseId} className="-mx-2 flex items-center justify-between gap-3 rounded-lg border-b border-line px-2 py-2.5 transition-colors last:border-0 hover:bg-forest-50/60">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">{w.name}</p>
                    <p className="text-xs text-ink-subtle">
                      {w.code} · {formatBags(w.bags)} bags
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="tnum text-sm font-semibold text-ink">{formatQuantityKg(w.onHandKg)}</p>
                    {showCost ? (
                      <p className="tnum text-xs text-ink-subtle">{formatMoneyCompact(w.valueUsd, 'USD')}</p>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Available stock by coffee</CardTitle>
            <CardDescription>Kilograms free to sell, across every warehouse.</CardDescription>
          </CardHeader>
          <CardContent>
            {stockByItem.length === 0 ? (
              <EmptyState title="No stock on hand" description="Receive a purchase order to bring coffee into a warehouse." />
            ) : (
              <StockByItemChart data={stockByItem} />
            )}
          </CardContent>
        </Card>
      </div>

      {/* --- Trends --------------------------------------------------------- */}
      {showProfit ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Revenue and profit</CardTitle>
              <CardDescription>Last 12 months, in USD.</CardDescription>
            </CardHeader>
            <CardContent>
              <ProfitTrendChart data={monthly} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Purchases against sales</CardTitle>
              <CardDescription>Contracted purchases versus invoiced sales.</CardDescription>
            </CardHeader>
            <CardContent>
              <PurchaseVsSalesChart data={purchaseVsSales} />
            </CardContent>
          </Card>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Receivable ageing</CardTitle>
            <CardDescription>Outstanding customer balances by age in days, in USD.</CardDescription>
          </CardHeader>
          <CardContent>
            <AgeingChart data={receivableAgeing} tone="receivable" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Payable ageing</CardTitle>
            <CardDescription>What we owe suppliers by age in days, in USD.</CardDescription>
          </CardHeader>
          <CardContent>
            <AgeingChart data={payableAgeing} tone="payable" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Shipment status</CardTitle>
            <CardDescription>
              Where the {data.shipments.totalContainers} container{data.shipments.totalContainers === 1 ? '' : 's'} on {data.shipments.shipmentCount} shipment
              {data.shipments.shipmentCount === 1 ? '' : 's'} stand.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {shipmentStatus.length === 0 ? (
              <p className="py-12 text-center text-xs text-ink-subtle">No shipments yet.</p>
            ) : (
              <ShipmentStatusChart data={shipmentStatus} />
            )}
          </CardContent>
        </Card>
      </div>

      {/* --- How much of each shipment is sold ----------------------------- */}
      {salesBoard.length ? (
        <Card data-testid="dashboard-sales-progress">
          <CardHeader className="flex-row items-center justify-between gap-3">
            <div>
              <CardTitle>Shipments — sold and remaining</CardTitle>
              <CardDescription>Shipments still selling. Profit is on the coffee sold so far.</CardDescription>
            </div>
            <Link href="/shipments" className="text-xs font-medium text-forest-800 hover:underline">
              All shipments
            </Link>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-x-8 gap-y-3 md:grid-cols-2">
              {salesBoard.map((o) => (
                <li key={o.id} className="min-w-0">
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    {o.href ? (
                      <Link href={o.href} className="relative truncate font-medium text-ink hover:text-gold-700 [@media(pointer:coarse)]:-my-3 [@media(pointer:coarse)]:py-3">
                        {o.reference}
                      </Link>
                    ) : (
                      <span className="truncate font-medium">{o.reference}</span>
                    )}
                    {showProfit && o.progress!.state !== 'none' ? (
                      <span className={`tnum shrink-0 text-xs font-semibold ${o.profitLocal.isNegative() ? 'text-red-600' : 'text-emerald-700'}`}>
                        {o.profitLocal.isNegative() ? 'Loss ' : 'Profit '}
                        {formatMoney(o.profitLocal.abs(), local)}
                      </span>
                    ) : null}
                  </div>
                  <SalesProgressBar progress={o.progress!} size="sm" className="mt-1" />
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {/* --- What happened, and what is running out ------------------------- */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex-row items-center justify-between gap-3">
            <div>
              <CardTitle>Recent transactions</CardTitle>
              <CardDescription>Everything posted lately, across every module.</CardDescription>
            </div>
            <Link href="/reports" className="inline-flex min-h-8 shrink-0 items-center text-xs font-medium text-forest-700 hover:underline">
              View all →
            </Link>
          </CardHeader>
          <CardContent>
            {activity.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-subtle">Nothing posted yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="data-grid grid-framed w-full min-w-[34rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-line text-[11px] uppercase tracking-wide text-ink-subtle">
                      <th className="pb-2 pr-3 font-semibold">Date</th>
                      <th className="pb-2 px-3 font-semibold">Type</th>
                      <th className="pb-2 px-3 font-semibold">Reference</th>
                      <th className="pb-2 px-3 font-semibold">Party</th>
                      <th className="pb-2 px-3 text-right font-semibold">Amount</th>
                      <th className="pb-2 pl-3 font-semibold">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activity.map((row, index) => (
                      <tr key={`${row.reference}-${index}`} className="transition-colors hover:bg-forest-50/50">
                        <td className="py-2.5 pr-3 whitespace-nowrap text-ink-muted">{formatDate(row.date)}</td>
                        <td className="px-3 py-2.5 whitespace-nowrap text-ink">{row.kind}</td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <Link
                            href={row.href}
                            className="inline-flex min-h-8 items-center font-medium text-forest-700 hover:underline"
                          >
                            {row.reference}
                          </Link>
                        </td>
                        <td className="max-w-40 truncate px-3 py-2.5 text-ink-muted">{row.party}</td>
                        <td className="tnum px-3 py-2.5 text-right whitespace-nowrap font-medium text-ink">
                          {row.currency === 'KG'
                            ? formatQuantityKg(row.amount)
                            : formatMoney(row.amount, row.currency)}
                        </td>
                        <td className="pl-3 py-2.5">
                          <StatusBadge status={row.status} meta={TRANSACTION_STATUS_META} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3">
            <div>
              <CardTitle>Low stock</CardTitle>
              <CardDescription>Batches close to running out.</CardDescription>
            </div>
            <Link href="/inventory" className="inline-flex min-h-8 shrink-0 items-center text-xs font-medium text-forest-700 hover:underline">
              View all →
            </Link>
          </CardHeader>
          <CardContent className="space-y-2">
            {lowStock.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-subtle">
                Nothing is running low. Batches under 5,000 KG appear here.
              </p>
            ) : (
              lowStock.map((row) => (
                <Link
                  key={`${row.batchNumber}-${row.warehouseCode}`}
                  href="/inventory"
                  className="flex items-center justify-between gap-3 rounded-lg border border-line p-3 transition-colors hover:border-amber-300 hover:bg-amber-50/40"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-ink">{row.itemName}</span>
                    <span className="block truncate text-[11px] text-ink-subtle">
                      {row.warehouseCode} · {row.batchNumber}
                    </span>
                  </span>
                  <span className="tnum shrink-0 text-sm font-semibold text-amber-700">
                    {formatQuantityKg(row.availableKg)}
                  </span>
                </Link>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {/* --- What needs attention? ------------------------------------------ */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Arriving soon</CardTitle>
            <CardDescription>Jobs with an ETA in the near future.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.shipments.upcoming.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-subtle">Nothing on the water.</p>
            ) : (
              data.shipments.upcoming.map((s) => {
                const days = daysUntil(s.etaDate, companyDay);
                return (
                  <Link
                    key={s.id}
                    href={`/shipments/${s.id}`}
                    className="-mx-2 flex items-center justify-between gap-3 rounded-lg border-b border-line px-2 py-2.5 transition-colors last:border-0 hover:bg-forest-50/60"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-forest-800">{s.reference}</p>
                      <p className="truncate text-xs text-ink-subtle">
                        {s.containers} container{s.containers === 1 ? '' : 's'} · {s.itemName} · {s.vendorName}
                      </p>
                    </div>
                    <div className="shrink-0 space-y-1 text-right">
                      <StatusBadge status={s.status} meta={SHIPMENT_STATUS_META} />
                      <p className="text-xs text-ink-muted">
                        {formatDate(s.etaDate)}
                        {days !== null ? (
                          <span className={days <= 3 ? ' font-semibold text-amber-700' : ''}>
                            {' '}· {days < 0 ? `${Math.abs(days)}d late` : days === 0 ? 'today' : `in ${days}d`}
                          </span>
                        ) : null}
                      </p>
                    </div>
                  </Link>
                );
              })
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Customers to chase</CardTitle>
            <CardDescription>Largest overdue balances.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.receivables.topOverdue.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-subtle">Nothing is overdue. </p>
            ) : (
              data.receivables.topOverdue.map((c) => (
                <Link
                  key={c.customerId}
                  href={`/ledgers/customers/${c.customerId}`}
                  className="-mx-2 flex items-center justify-between gap-3 rounded-lg border-b border-line px-2 py-2.5 transition-colors last:border-0 hover:bg-forest-50/60"
                >
                  <p className="min-w-0 truncate text-sm font-medium text-forest-800">{c.customerName}</p>
                  <p className="tnum shrink-0 text-sm font-semibold text-red-600">
                    {formatMoney(c.amountUsd, 'USD')}
                  </p>
                </Link>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

/**
 * Still to be paid or collected — each figure opens the list behind it.
 *
 * Unpaid and partly paid invoices, what suppliers are owed, shipment and
 * general costs still to pay (kept apart), what agents hold and are owed, and
 * loans both ways. One figure per question, from the calculation its own
 * screen uses, so nothing here is added up twice.
 */
async function OutstandingSection({ companyId }: { companyId: string }) {
  const o = await getOutstandingSummary(companyId);
  const local = o.localCurrency;
  const soleAgent = o.agents.length === 1 ? o.agents[0].agentId : null;
  const cards: Array<{
    key: string;
    label: string;
    figure: { count: number; local: ReturnType<typeof dec>; usd: ReturnType<typeof dec> | null };
    unit: string;
    href: string;
    tone: 'owed' | 'due';
    /** Loans: each party on its own line, never netted against another. */
    parties?: Array<{ name: string; amountLocal: ReturnType<typeof dec> }>;
  }> = [
    { key: 'payables', label: 'Supplier payables', figure: o.supplierPayables, unit: 'order', href: '/finance/payables', tone: 'owed' },
    // One card for every cost still to pay; the ledger it opens splits them by shipment, party and age.
    { key: 'unpaid-expenses', label: 'Unpaid expenses', figure: o.unpaidExpenses, unit: 'cost', href: '/finance/unpaid-expenses', tone: 'owed' },
    // With one agent, each alert opens his ledger on the matching filter.
    { key: 'agent-collections', label: 'Agent collections outstanding', figure: o.agentCollections, unit: 'agent', href: soleAgent ? `/agents/${soleAgent}?tab=COLLECTIONS` : '/ledgers/agents', tone: 'due' },
    { key: 'agent-commission', label: 'Commission due', figure: o.agentCommission, unit: 'agent', href: soleAgent ? `/agents/${soleAgent}?tab=COMMISSION` : '/finance/agent-commission', tone: 'owed' },
    { key: 'loans-payable', label: 'Loans payable', figure: o.loansPayable, unit: 'lender', href: '/ledgers', tone: 'owed', parties: o.loanParties.filter((p) => p.side === 'payable') },
    { key: 'loans-receivable', label: 'Loans receivable', figure: o.loansReceivable, unit: 'borrower', href: '/ledgers', tone: 'due', parties: o.loanParties.filter((p) => p.side === 'receivable') },
  ];
  return (
    <section className="space-y-3" data-testid="dashboard-outstanding">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-subtle">Still to be paid or collected</h2>
      {/*
        Each agent's whole relationship, first: the client works with these
        people every day. One ledger per agent, opened from here.
      */}
      {o.agents.map((agent) => {
        const first = agent.agentName.split(/\s+/)[0];
        const net = agent.netLocal;
        return (
          <div key={agent.agentId} className="rounded-xl border-2 border-forest-200 bg-forest-50/40 p-4" data-testid="outstanding-agent">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-base font-semibold text-ink">{agent.agentName}</span>
              <Button asChild size="sm">
                <Link href={`/agents/${agent.agentId}`}>Open agent ledger</Link>
              </Button>
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
              <div>
                <dt className="text-ink-muted">Net agent position</dt>
                <dd className="tnum text-sm font-semibold" data-testid="outstanding-agent-balance">
                  {net.abs().lessThan('0.005')
                    ? 'Nothing either way'
                    : `${formatMoney(net.abs(), local)} ${net.isPositive() ? 'Dr' : 'Cr'}`}
                </dd>
                <dd className="text-[11px] text-ink-subtle">
                  {net.abs().lessThan('0.005') ? '' : net.isPositive() ? `Receivable from ${first}` : `Payable to ${first}`}
                </dd>
              </div>
              <div>
                <dt className="text-ink-muted">Receivable from {first}</dt>
                <dd className="tnum text-sm font-semibold" data-testid="outstanding-agent-owes">{formatMoney(agent.owesFidLocal, local)}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Payable to {first}</dt>
                <dd className="tnum text-sm font-semibold" data-testid="outstanding-agent-owed">{formatMoney(agent.fidOwesLocal, local)}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Commission due</dt>
                <dd className="tnum text-sm font-semibold">{formatMoney(agent.commissionLocal, local)}</dd>
              </div>
            </dl>
            <p className="mt-2 text-[11px] text-ink-subtle">
              {agent.parts
                .filter((p) => p.direction !== 'NIL')
                .map((p) => `${p.account} ${formatMoney(p.balanceLocal.abs(), local)} ${p.direction === 'OWES_FID' ? 'Dr' : 'Cr'}`)
                .join(' · ')}
            </p>
          </div>
        );
      })}
      {/*
        Customer invoices still owed: the unpaid and the partly paid together,
        at what is left on each. It opens the invoice list on Unpaid, which is
        the same set. The split beneath is information, not a second filter:
        a part-paid invoice is an unpaid one.
      */}
      <div className="rounded-xl border border-line bg-surface p-4" data-testid="outstanding-invoices">
        <Link href="/sales?paymentStatus=unpaid" className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-ink">Outstanding invoices</span>
            <span className="block text-xs text-ink-subtle">
              {o.invoicesOutstanding.count === 0
                ? 'Nothing outstanding'
                : `${o.invoicesOutstanding.count} invoice${o.invoicesOutstanding.count === 1 ? '' : 's'} · unpaid and partially paid`}
            </span>
          </span>
          <span data-testid="outstanding-invoices-total" className="shrink-0">
          <DualAmount
            className={`text-right text-lg ${o.invoicesOutstanding.count === 0 ? 'text-ink-subtle' : 'text-amber-700'}`}
            amount={o.invoicesOutstanding.local}
            currency={local}
            localCurrency={local}
            amountUsd={o.invoicesOutstanding.usd}
            rateSource="Each invoice at its own rate"
            hideMissing
          />
          </span>
        </Link>
        <div className="mt-3 grid gap-2 border-t border-line pt-3 text-xs sm:grid-cols-3">
          {(
            [
              ['Nothing received yet', o.invoicesUnpaid, 'unpaid'],
              ['Part paid — still owed', o.invoicesPartial, 'partial'],
            ] as const
          ).map(([label, figure, key]) => (
            <div key={key} data-testid={`outstanding-invoices-${key}`} className="flex items-center justify-between gap-2 px-2 py-1.5">
              <span className="text-ink-muted">
                {label} · {figure.count}
              </span>
              <span className="tnum font-medium text-ink">{formatMoney(figure.local, local)}</span>
            </div>
          ))}
          <Link
            href="/finance/receivables"
            data-testid="outstanding-invoices-overdue"
            // 44px on a touch screen, so a finger lands on the right row.
            className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-forest-50/60 [@media(pointer:coarse)]:min-h-11"
          >
            <span className="text-ink-muted">Overdue · {o.invoicesOverdue.count}</span>
            <span className="tnum font-medium text-ink">{formatMoney(o.invoicesOverdue.local, local)}</span>
          </Link>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((card) => {
          const nothing = card.figure.count === 0;
          return (
            <Link
              key={card.key}
              href={card.href}
              data-testid={`outstanding-${card.key}`}
              className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface p-4 transition-colors hover:border-forest-300"
            >
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink">{card.label}</span>
                <span className="block text-xs text-ink-subtle">
                  {nothing ? 'Nothing outstanding' : `${card.figure.count} ${card.unit}${card.figure.count === 1 ? '' : 's'}`}
                </span>
                {card.parties?.length ? (
                  <span className="mt-1 block space-y-0.5 text-[11px] text-ink-muted" data-testid={`outstanding-${card.key}-parties`}>
                    {card.parties.map((party) => (
                      <span key={party.name} className="block truncate">
                        {party.name} · {formatMoney(party.amountLocal, local)}
                      </span>
                    ))}
                  </span>
                ) : null}
              </span>
              <DualAmount
                className={`shrink-0 text-right text-base ${
                  nothing ? 'text-ink-subtle' : card.tone === 'owed' ? 'text-red-700' : 'text-amber-700'
                }`}
                amount={card.figure.local}
                currency={local}
                localCurrency={local}
                amountUsd={card.figure.usd}
                rateSource="Each document at its own rate"
                hideMissing
              />
            </Link>
          );
        })}
      </div>
    </section>
  );
}

/**
 * An agent's own position, for his own dashboard: the balance his ledger
 * shows, from the same calculation as the owner's card, and what his
 * customers still owe on their invoices.
 */
async function AgentOwnPanel({ user, agentId }: { user: SessionUser; agentId: string }) {
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const [summaries, receivables, customers] = await Promise.all([
    getAgentSummaries(companyId),
    getReceivables({ companyId, onlyOutstanding: true }),
    prisma.customer.findMany({ where: { companyId, ...customerScopeWhere(user) }, select: { id: true } }),
  ]);
  const own = summaries.find((s) => s.agentId === agentId);
  const relationship = own ? agentRelationship(own.summary) : null;
  const mine = new Set(customers.map((c) => c.id));
  const owed = receivables.filter((r) => mine.has(r.customerId) && isInvoiceOutstanding(r.outstandingAmount));
  const owedLocal = owed.reduce(
    (t, r) => t.plus(r.currency === local ? dec(r.outstandingAmount) : dec(r.outstandingAmountUsd).times(dec(r.rateLocalPerUsd))),
    dec(0),
  );
  const net = relationship?.netLocal ?? dec(0);

  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid="agent-own-panel">
      <Link href={`/agents/${agentId}`} className="rounded-xl border-2 border-forest-200 bg-forest-50/40 p-4 hover:border-forest-400">
        <span className="block text-xs text-ink-muted">My net position with FID</span>
        <span className="tnum mt-1 block text-lg font-semibold text-ink" data-testid="agent-own-balance">
          {net.abs().lessThan('0.005') ? 'Nothing either way' : formatDrCr(net, local)}
        </span>
        <span className="block text-xs text-ink-subtle">
          {net.abs().lessThan('0.005') ? '' : net.isPositive() ? 'Payable to FID' : 'Receivable from FID'} · Open my ledger
        </span>
      </Link>
      <Link href="/sales?paymentStatus=unpaid" className="rounded-xl border border-line bg-surface p-4 hover:border-forest-300">
        <span className="block text-xs text-ink-muted">My customers still owe</span>
        <span className="tnum mt-1 block text-lg font-semibold text-ink">{formatMoney(owedLocal, local)}</span>
        <span className="block text-xs text-ink-subtle">
          {owed.length} invoice{owed.length === 1 ? '' : 's'} unpaid or part paid
        </span>
      </Link>
    </div>
  );
}
