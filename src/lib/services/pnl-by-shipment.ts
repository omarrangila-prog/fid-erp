import { prisma } from '@/lib/db';
import { dec, toMoney, type Decimal } from '@/lib/money';
import { getReportUsdRate, reportUsd } from '@/lib/services/management-fx';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
import { getRoastedBatchResults } from '@/lib/services/roasting';
import { listKgLosses, shipmentLossTotals } from '@/lib/services/kg-loss';
import { ACCOUNT_KEYS } from '@/lib/constants';

/**
 * Net Profit, shipment by shipment — what the P&L's Net Profit opens.
 *
 * Each shipment: its sales in the period, its Cost of Goods Sold — the landed
 * cost of the coffee sold: purchase cost plus the shipment fees on it
 * (client, 9 Dec) — and its gross profit. Below the
 * rows, the company's general expenses and other income, which belong to no
 * shipment, take the shipments' total to the statement's Net Profit — to the
 * cent, with every reconciling line shown rather than spread over shipments.
 */
type Pair = { local: Decimal; usd: Decimal };

export type ShipmentProfitRow = {
  contractId: string | null;
  reference: string;
  /** Roasted coffee: the order its green coffee came from. Its own row beside that order's green sales. */
  roastedFrom: string | null;
  /** The first shipment of the order, for the link. */
  shipmentId: string | null;
  soldKg: Decimal;
  sales: Pair;
  /** The coffee's purchase cost of the KG sold. */
  purchaseCost: Pair;
  /** The shipment fees on the KG sold — part of COGS, deducted once. */
  shipmentExpenses: Pair;
  /** The fees on the KG lost, which are inside `kgLoss`; with `shipmentExpenses`, every fee used up. */
  lostFees: Pair;
  /** Landed cost of the coffee sold: purchase cost + shipment fees. */
  cogs: Pair;
  grossProfit: Pair;
  /** KG lost in the period, and what they are worth: the shipment page's own figures (kg-loss.ts). */
  lostKg: Decimal;
  kgLoss: Pair;
  /** Costs booked to the shipment in the period and not added to its coffee. */
  otherCosts: Pair;
  /** otherCosts + kgLoss: the loss is inside, once. */
  totalExpenses: Pair;
  /** The shipment's net profit: gross profit less its total expenses. */
  profit: Pair;
};

export type ShipmentProfitList = {
  rows: ShipmentProfitRow[];
  totals: { soldKg: Decimal; sales: Pair; purchaseCost: Pair; shipmentExpenses: Pair; lostFees: Pair; cogs: Pair; grossProfit: Pair; lostKg: Decimal; kgLoss: Pair; otherCosts: Pair; totalExpenses: Pair; profit: Pair };
  /** Sales on the statement that no shipment's coffee carries (other income accounts). */
  otherSales: Pair;
  /** The ledger's cost of sales and shipment loss less the costing's: a correction not yet restated, shown as it is. */
  booksDifference: Pair;
  generalExpenses: Pair;
  otherIncome: Pair;
  netProfit: Pair;
  /** The statement's own Net Profit, for the check. */
  statementNetProfit: Pair;
};

const p = (local: Decimal, usd: Decimal): Pair => ({ local: toMoney(local), usd: toMoney(usd) });
const add = (a: Pair, b: Pair): Pair => ({ local: a.local.plus(b.local), usd: a.usd.plus(b.usd) });
const sub = (a: Pair, b: Pair): Pair => ({ local: a.local.minus(b.local), usd: a.usd.minus(b.usd) });
const zero = (): Pair => ({ local: dec(0), usd: dec(0) });

export async function getShipmentProfitList(params: { companyId: string; from: Date; to: Date }): Promise<ShipmentProfitList> {
  const [breakdown, pnl, cogsAccount] = await Promise.all([
    getCostOfSalesBreakdown({ companyId: params.companyId, from: params.from, to: params.to }),
    getProfitAndLoss({ companyId: params.companyId, from: params.from, to: params.to }),
    prisma.account.findFirst({ where: { companyId: params.companyId, systemKey: 'COST_OF_GOODS_SOLD' }, select: { id: true } }),
  ]);
  // The losses dated in the period, from the one list the shipment page reads,
  // at the same value. The ledger's line can differ from it for a period (a
  // later shipment cost reaches the lost KG the day it is posted): that
  // difference is shown with the books' other differences below, never hidden
  // in a shipment.
  const [losses, roastedResults, otherRows, [ledgerLoss]] = await Promise.all([
    listKgLosses(params),
    getRoastedBatchResults(params),
    prisma.$queryRaw<Array<{ contractId: string; local: string; usd: string }>>`
      SELECT s."purchaseContractId" AS "contractId", SUM(e."amountLocal")::text AS local, SUM(e."amountUsd")::text AS usd
        FROM expenses e JOIN shipments s ON s."id" = e."shipmentId"
       WHERE e."companyId" = ${params.companyId} AND e."status" = 'POSTED' AND e."capitaliseToLandedCost" = false
         AND e."expenseDate" BETWEEN ${params.from}::date AND ${params.to}::date
       GROUP BY 1`,
    prisma.$queryRaw<Array<{ local: string | null; usd: string | null }>>`
      SELECT SUM(jl."debitLocal" - jl."creditLocal")::text AS local, SUM(jl."debitUsd" - jl."creditUsd")::text AS usd
        FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
       WHERE je."companyId" = ${params.companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${ACCOUNT_KEYS.KG_LOSS_EXPENSE}
         AND je."entryDate" BETWEEN ${params.from}::date AND ${params.to}::date`,
  ]);
  // Dollars at the shared PO rate where there is one, as the sales and costs above already are.
  const usdRate = await getReportUsdRate(params.companyId);
  const lossByOrder = shipmentLossTotals(losses);
  const otherByOrder = new Map(otherRows.map((r) => [r.contractId, { local: dec(r.local), usd: dec(r.usd) }]));
  // A roasting loss beyond normal, expensed on its own: on its order's roasted row.
  const abnormalByOrder = new Map<string, Pair>();
  for (const r of roastedResults) {
    if (r.abnormalLossLocal.isZero() || !r.contractId) continue;
    abnormalByOrder.set(r.contractId, add(abnormalByOrder.get(r.contractId) ?? zero(), { local: r.abnormalLossLocal, usd: r.abnormalLossUsd }));
  }
  const roastedOnly = [...abnormalByOrder.keys()].filter((id) => !breakdown.byOrder.some((o) => o.roastedFrom === id));
  // An order with a loss or a cost but no sale in the period still gets its row.
  const lossOnly = [...new Set([...lossByOrder.keys(), ...otherByOrder.keys()])].filter((id) => !breakdown.byOrder.some((o) => o.contractId === id));
  const lossOnlyRefs = lossOnly.length
    ? await prisma.purchaseContract.findMany({ where: { companyId: params.companyId, id: { in: lossOnly } }, select: { id: true, contractReference: true } })
    : [];
  const orders = [
    ...breakdown.byOrder,
    ...lossOnlyRefs.map((c) => ({ contractId: c.id, reference: c.contractReference, roastedFrom: null, soldKg: dec(0), revenue: zero(), coffee: zero(), expenses: zero() })),
    ...roastedOnly.map((id) => ({
      contractId: null,
      reference: `${roastedResults.find((r) => r.contractId === id)!.reference} — Roasted coffee`,
      roastedFrom: id,
      soldKg: dec(0),
      revenue: zero(),
      coffee: zero(),
      expenses: zero(),
    })),
  ];
  const contractIds = orders.map((o) => o.contractId ?? o.roastedFrom).filter((id): id is string => Boolean(id));
  const shipments = contractIds.length
    ? await prisma.shipment.findMany({
        where: { companyId: params.companyId, purchaseContractId: { in: contractIds } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, purchaseContractId: true },
      })
    : [];
  const firstShipment = new Map(shipments.map((s) => [s.purchaseContractId, s.id]));

  const rows: ShipmentProfitRow[] = orders.map((o) => {
    const sales = p(o.revenue.local, o.revenue.usd);
    const purchaseCost = p(o.coffee.local, o.coffee.usd);
    const shipmentExpenses = p(o.expenses.local, o.expenses.usd);
    const cogs = add(purchaseCost, shipmentExpenses);
    const grossProfit = p(sales.local.minus(cogs.local), sales.usd.minus(cogs.usd));
    const loss = o.contractId ? lossByOrder.get(o.contractId) : undefined;
    const kgLoss = p(loss?.amountLocal ?? dec(0), reportUsd(dec(loss?.amountLocal ?? 0), loss?.amountUsd ?? dec(0), usdRate));
    const booked = (o.contractId ? otherByOrder.get(o.contractId) : o.roastedFrom ? abnormalByOrder.get(o.roastedFrom) : undefined) ?? zero();
    const other: Pair = { local: booked.local, usd: reportUsd(booked.local, booked.usd, usdRate) };
    const totalExpenses = add(p(other.local, other.usd), kgLoss);
    return {
      contractId: o.contractId,
      reference: o.reference,
      roastedFrom: o.roastedFrom,
      shipmentId: firstShipment.get((o.contractId ?? o.roastedFrom)!) ?? null,
      soldKg: o.soldKg,
      sales,
      purchaseCost,
      shipmentExpenses,
      lostFees: p(loss?.feesLocal ?? dec(0), reportUsd(dec(loss?.feesLocal ?? 0), loss?.feesUsd ?? dec(0), usdRate)),
      cogs,
      grossProfit,
      lostKg: loss?.quantityKg ?? dec(0),
      kgLoss,
      otherCosts: p(other.local, other.usd),
      totalExpenses,
      profit: sub(grossProfit, totalExpenses),
    };
  });
  const sum = (pick: (r: ShipmentProfitRow) => Pair) => rows.reduce((t, r) => add(t, pick(r)), zero());
  const totals = {
    sales: sum((r) => r.sales),
    purchaseCost: sum((r) => r.purchaseCost),
    cogs: sum((r) => r.cogs),
    grossProfit: sum((r) => r.grossProfit),
    shipmentExpenses: sum((r) => r.shipmentExpenses),
    lostFees: sum((r) => r.lostFees),
    kgLoss: sum((r) => r.kgLoss),
    otherCosts: sum((r) => r.otherCosts),
    totalExpenses: sum((r) => r.totalExpenses),
    profit: sum((r) => r.profit),
  };

  const statementSales: Pair = { local: pnl.totals.revenueLocal, usd: pnl.totals.revenueUsd };
  const ledgerCogs = pnl.costOfSales.find((l) => l.accountId === cogsAccount?.id);
  const otherCostOfSales = pnl.costOfSales.filter((l) => l.accountId !== cogsAccount?.id).reduce((t, l) => add(t, { local: l.amountLocal, usd: l.amountUsd }), zero());
  const ledgerLossPair: Pair = { local: dec(ledgerLoss?.local ?? 0), usd: dec(ledgerLoss?.usd ?? 0) };
  const booksDifference = add(
    add(
      sub({ local: dec(ledgerCogs?.amountLocal ?? 0), usd: dec(ledgerCogs?.amountUsd ?? 0) }, { local: breakdown.totalLocal, usd: breakdown.totalUsd }),
      otherCostOfSales,
    ),
    sub(ledgerLossPair, totals.kgLoss),
  );
  const otherSales = sub(statementSales, totals.sales);
  const generalExpenses: Pair = sub({ local: pnl.totals.operatingExpensesLocal, usd: pnl.totals.operatingExpensesUsd }, add(ledgerLossPair, totals.otherCosts));
  const otherIncome: Pair = { local: pnl.totals.otherLocal, usd: pnl.totals.otherUsd };
  const netProfit = sub(sub(add(add(totals.profit, otherSales), otherIncome), booksDifference), generalExpenses);

  return {
    rows,
    totals: { soldKg: rows.reduce((t, r) => t.plus(r.soldKg), dec(0)), sales: p(totals.sales.local, totals.sales.usd), purchaseCost: p(totals.purchaseCost.local, totals.purchaseCost.usd), cogs: p(totals.cogs.local, totals.cogs.usd), grossProfit: p(totals.grossProfit.local, totals.grossProfit.usd), shipmentExpenses: p(totals.shipmentExpenses.local, totals.shipmentExpenses.usd), lostFees: p(totals.lostFees.local, totals.lostFees.usd), lostKg: rows.reduce((t, r) => t.plus(r.lostKg), dec(0)), kgLoss: p(totals.kgLoss.local, totals.kgLoss.usd), otherCosts: p(totals.otherCosts.local, totals.otherCosts.usd), totalExpenses: p(totals.totalExpenses.local, totals.totalExpenses.usd), profit: p(totals.profit.local, totals.profit.usd) },
    otherSales: p(otherSales.local, otherSales.usd),
    booksDifference: p(booksDifference.local, booksDifference.usd),
    generalExpenses: p(generalExpenses.local, generalExpenses.usd),
    otherIncome: p(otherIncome.local, otherIncome.usd),
    netProfit: p(netProfit.local, netProfit.usd),
    statementNetProfit: p(pnl.totals.netProfitLocal, pnl.totals.netProfitUsd),
  };
}
