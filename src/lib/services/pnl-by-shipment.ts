import { prisma } from '@/lib/db';
import { dec, toMoney, type Decimal } from '@/lib/money';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';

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
  /** The shipment's profit: its gross profit (nothing else is deducted per shipment). */
  profit: Pair;
};

export type ShipmentProfitList = {
  rows: ShipmentProfitRow[];
  totals: { soldKg: Decimal; sales: Pair; purchaseCost: Pair; shipmentExpenses: Pair; cogs: Pair; grossProfit: Pair; profit: Pair };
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
  const contractIds = breakdown.byOrder.map((o) => o.contractId).filter((id): id is string => Boolean(id));
  const shipments = contractIds.length
    ? await prisma.shipment.findMany({
        where: { companyId: params.companyId, purchaseContractId: { in: contractIds } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, purchaseContractId: true },
      })
    : [];
  const firstShipment = new Map(shipments.map((s) => [s.purchaseContractId, s.id]));

  const rows: ShipmentProfitRow[] = breakdown.byOrder.map((o) => {
    const sales = p(o.revenue.local, o.revenue.usd);
    const purchaseCost = p(o.coffee.local, o.coffee.usd);
    const shipmentExpenses = p(o.expenses.local, o.expenses.usd);
    const cogs = add(purchaseCost, shipmentExpenses);
    const grossProfit = p(sales.local.minus(cogs.local), sales.usd.minus(cogs.usd));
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
      profit: grossProfit,
    };
  });
  const sum = (pick: (r: ShipmentProfitRow) => Pair) => rows.reduce((t, r) => add(t, pick(r)), zero());
  const totals = {
    sales: sum((r) => r.sales),
    purchaseCost: sum((r) => r.purchaseCost),
    cogs: sum((r) => r.cogs),
    grossProfit: sum((r) => r.grossProfit),
    shipmentExpenses: sum((r) => r.shipmentExpenses),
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
  const generalExpenses: Pair = { local: pnl.totals.operatingExpensesLocal, usd: pnl.totals.operatingExpensesUsd };
  const otherIncome: Pair = { local: pnl.totals.otherLocal, usd: pnl.totals.otherUsd };
  const netProfit = sub(sub(add(add(totals.profit, otherSales), otherIncome), booksDifference), generalExpenses);

  return {
    rows,
    totals: { soldKg: rows.reduce((t, r) => t.plus(r.soldKg), dec(0)), sales: p(totals.sales.local, totals.sales.usd), purchaseCost: p(totals.purchaseCost.local, totals.purchaseCost.usd), cogs: p(totals.cogs.local, totals.cogs.usd), grossProfit: p(totals.grossProfit.local, totals.grossProfit.usd), shipmentExpenses: p(totals.shipmentExpenses.local, totals.shipmentExpenses.usd), profit: p(totals.profit.local, totals.profit.usd) },
    otherSales: p(otherSales.local, otherSales.usd),
    booksDifference: p(booksDifference.local, booksDifference.usd),
    generalExpenses: p(generalExpenses.local, generalExpenses.usd),
    otherIncome: p(otherIncome.local, otherIncome.usd),
    netProfit: p(netProfit.local, netProfit.usd),
    statementNetProfit: p(pnl.totals.netProfitLocal, pnl.totals.netProfitUsd),
  };
}
