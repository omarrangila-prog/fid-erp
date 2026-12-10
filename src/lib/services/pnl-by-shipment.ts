import { prisma } from '@/lib/db';
import { dec, toMoney, type Decimal } from '@/lib/money';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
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
  /** The first shipment of the order, for the link. */
  shipmentId: string | null;
  soldKg: Decimal;
  sales: Pair;
  /** The coffee's purchase cost of the KG sold. */
  purchaseCost: Pair;
  /** The shipment fees on the KG sold — part of COGS, deducted once. */
  shipmentExpenses: Pair;
  /** Landed cost of the coffee sold: purchase cost + shipment fees. */
  cogs: Pair;
  grossProfit: Pair;
  /** KG Loss Expense booked to the shipment in the period: weight lost, at its landed cost. */
  kgLoss: Pair;
  /** The shipment's profit: gross profit less its KG loss. */
  profit: Pair;
};

export type ShipmentProfitList = {
  rows: ShipmentProfitRow[];
  totals: { soldKg: Decimal; sales: Pair; purchaseCost: Pair; shipmentExpenses: Pair; cogs: Pair; grossProfit: Pair; kgLoss: Pair; profit: Pair };
  /** Sales on the statement that no shipment's coffee carries (other income accounts). */
  otherSales: Pair;
  /** The ledger's cost of sales less the costing's: a correction not yet restated, shown as it is. */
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
  // KG Loss Expense in the period, by the order its lines are tagged to. A
  // shipment's loss is deducted on its own row — and so taken out of the
  // general expenses below, so it is counted once.
  const lossRows = await prisma.$queryRaw<Array<{ contractId: string | null; local: string; usd: string }>>`
    SELECT COALESCE(jl."purchaseContractId", s."purchaseContractId", b."purchaseContractId") AS "contractId",
           SUM(jl."debitLocal" - jl."creditLocal")::text AS local,
           SUM(jl."debitUsd" - jl."creditUsd")::text AS usd
      FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
      LEFT JOIN shipments s ON s."id" = jl."shipmentId"
      LEFT JOIN batches b ON b."id" = jl."batchId"
     WHERE je."companyId" = ${params.companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${ACCOUNT_KEYS.KG_LOSS_EXPENSE}
       AND je."entryDate" BETWEEN ${params.from}::date AND ${params.to}::date
     GROUP BY 1`;
  const lossByOrder = new Map<string, Pair>();
  for (const r of lossRows) {
    if (r.contractId && !(dec(r.local).isZero() && dec(r.usd).isZero())) lossByOrder.set(r.contractId, { local: dec(r.local), usd: dec(r.usd) });
  }
  // An order with a loss but no sale in the period still gets its row.
  const lossOnly = [...lossByOrder.keys()].filter((id) => !breakdown.byOrder.some((o) => o.contractId === id));
  const lossOnlyRefs = lossOnly.length
    ? await prisma.purchaseContract.findMany({ where: { companyId: params.companyId, id: { in: lossOnly } }, select: { id: true, contractReference: true } })
    : [];
  const orders = [
    ...breakdown.byOrder,
    ...lossOnlyRefs.map((c) => ({ contractId: c.id, reference: c.contractReference, soldKg: dec(0), revenue: zero(), coffee: zero(), expenses: zero() })),
  ];
  const contractIds = orders.map((o) => o.contractId).filter((id): id is string => Boolean(id));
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
    const kgLoss = (o.contractId ? lossByOrder.get(o.contractId) : undefined) ?? zero();
    return {
      contractId: o.contractId,
      reference: o.reference,
      shipmentId: o.contractId ? (firstShipment.get(o.contractId) ?? null) : null,
      soldKg: o.soldKg,
      sales,
      purchaseCost,
      shipmentExpenses,
      cogs,
      grossProfit,
      kgLoss: p(kgLoss.local, kgLoss.usd),
      profit: p(grossProfit.local.minus(kgLoss.local), grossProfit.usd.minus(kgLoss.usd)),
    };
  });
  const sum = (pick: (r: ShipmentProfitRow) => Pair) => rows.reduce((t, r) => add(t, pick(r)), zero());
  const totals = {
    sales: sum((r) => r.sales),
    purchaseCost: sum((r) => r.purchaseCost),
    cogs: sum((r) => r.cogs),
    grossProfit: sum((r) => r.grossProfit),
    shipmentExpenses: sum((r) => r.shipmentExpenses),
    kgLoss: sum((r) => r.kgLoss),
    profit: sum((r) => r.profit),
  };

  const statementSales: Pair = { local: pnl.totals.revenueLocal, usd: pnl.totals.revenueUsd };
  const ledgerCogs = pnl.costOfSales.find((l) => l.accountId === cogsAccount?.id);
  const otherCostOfSales = pnl.costOfSales.filter((l) => l.accountId !== cogsAccount?.id).reduce((t, l) => add(t, { local: l.amountLocal, usd: l.amountUsd }), zero());
  const booksDifference = add(
    sub({ local: dec(ledgerCogs?.amountLocal ?? 0), usd: dec(ledgerCogs?.amountUsd ?? 0) }, { local: breakdown.totalLocal, usd: breakdown.totalUsd }),
    otherCostOfSales,
  );
  const otherSales = sub(statementSales, totals.sales);
  const generalExpenses: Pair = sub({ local: pnl.totals.operatingExpensesLocal, usd: pnl.totals.operatingExpensesUsd }, totals.kgLoss);
  const otherIncome: Pair = { local: pnl.totals.otherLocal, usd: pnl.totals.otherUsd };
  const netProfit = sub(sub(add(add(totals.profit, otherSales), otherIncome), booksDifference), generalExpenses);

  return {
    rows,
    totals: { soldKg: rows.reduce((t, r) => t.plus(r.soldKg), dec(0)), sales: p(totals.sales.local, totals.sales.usd), purchaseCost: p(totals.purchaseCost.local, totals.purchaseCost.usd), cogs: p(totals.cogs.local, totals.cogs.usd), grossProfit: p(totals.grossProfit.local, totals.grossProfit.usd), shipmentExpenses: p(totals.shipmentExpenses.local, totals.shipmentExpenses.usd), kgLoss: p(totals.kgLoss.local, totals.kgLoss.usd), profit: p(totals.profit.local, totals.profit.usd) },
    otherSales: p(otherSales.local, otherSales.usd),
    booksDifference: p(booksDifference.local, booksDifference.usd),
    generalExpenses: p(generalExpenses.local, generalExpenses.usd),
    otherIncome: p(otherIncome.local, otherIncome.usd),
    netProfit: p(netProfit.local, netProfit.usd),
    statementNetProfit: p(pnl.totals.netProfitLocal, pnl.totals.netProfitUsd),
  };
}
