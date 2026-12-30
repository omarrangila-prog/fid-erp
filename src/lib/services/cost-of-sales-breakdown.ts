import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { dec, toMoney, toQuantity, type Decimal } from '@/lib/money';
import { getCogsReport } from '@/lib/services/profitability';
import { getBatchCostingIndex } from '@/lib/services/landed-cost';
import { getReportUsdRate } from '@/lib/services/management-fx';

/**
 * What the cost of goods sold is made of.
 *
 * The profit and loss carries one "Cost of Goods Sold" figure, and the client
 * asked where the shipment expenses went: freight, clearing, port, the lab.
 * They are in that figure — each container's landed cost is its coffee plus
 * its share of the shipment's charges, and the sold KG take both with them.
 *
 * So each sold line is split the way its batch was costed: the coffee at the
 * order's rate, and the charges in the proportions each expense was shared to
 * that batch. The parts add up to the costing's cost of sales exactly; any
 * difference from the ledger's figure for the period (a correction dated on
 * another day) is shown as its own line, so the statement still adds up to
 * the ledger and nothing is hidden.
 */
export type CostOfSalesPart = { key: string; label: string; local: Decimal; usd: Decimal };

/** One purchase order's coffee sold in the period: what it sold for and what it cost. */
export type CostOfSalesByOrder = {
  contractId: string | null;
  reference: string;
  /** Roasted coffee (roasting.ts): the order its green coffee came from. A row of its own, apart from the order's green sales. */
  roastedFrom: string | null;
  soldKg: Decimal;
  revenue: { local: Decimal; usd: Decimal };
  /** The coffee itself: the Profit and Loss's Cost of Goods Sold. */
  coffee: { local: Decimal; usd: Decimal };
  /** The order's shipment expenses on the coffee sold. */
  expenses: { local: Decimal; usd: Decimal };
};

export type CostOfSalesBreakdown = {
  purchase: CostOfSalesPart;
  /** The same, order by order — for the expenses by shipment and the profit by shipment. */
  byOrder: CostOfSalesByOrder[];
  /** One per expense category, largest first. */
  expenses: CostOfSalesPart[];
  expensesTotal: { local: Decimal; usd: Decimal };
  /** The costing's cost of sales: purchase + expenses. */
  totalLocal: Decimal;
  totalUsd: Decimal;
};

export async function getCostOfSalesBreakdown(params: {
  companyId: string;
  from?: Date;
  to?: Date;
  /** Only what one purchase order's coffee, or one customer's purchases, carried. */
  contractId?: string;
  customerId?: string;
}): Promise<CostOfSalesBreakdown> {
  const lines = (await getCogsReport({ companyId: params.companyId, from: params.from, to: params.to })).filter(
    (l) => (!params.contractId || l.contractId === params.contractId) && (!params.customerId || l.customerId === params.customerId),
  );
  // Where reports state dollars at the shared PO rate, the lines already are; their charges follow.
  const usdRate = await getReportUsdRate(params.companyId);
  const batchIds = [...new Set(lines.map((l) => l.batchId).filter((id): id is string => Boolean(id)))];
  const costing = batchIds.length ? await getBatchCostingIndex({ companyId: params.companyId, batchIds }) : new Map();

  // How each batch's charges divide by category, as the expenses were shared to it.
  const shares = batchIds.length
    ? await prisma.$queryRaw<Array<{ batchId: string; categoryId: string; category: string; usd: string }>>`
        SELECT s."batchId", ec."id" AS "categoryId", ec."name" AS category, SUM(s."amountUsd")::text AS usd
          FROM expense_batch_shares s
          JOIN expenses e ON e."id" = s."expenseId"
          JOIN expense_categories ec ON ec."id" = e."expenseCategoryId"
         WHERE e."companyId" = ${params.companyId} AND e."status" = 'POSTED' AND e."capitaliseToLandedCost" = true
           AND s."batchId" IN (${Prisma.join(batchIds)})
         GROUP BY 1, 2, 3`
    : [];
  const byBatch = new Map<string, Array<{ key: string; label: string; usd: Decimal }>>();
  for (const s of shares) {
    const list = byBatch.get(s.batchId) ?? [];
    list.push({ key: s.categoryId, label: s.category, usd: dec(s.usd) });
    byBatch.set(s.batchId, list);
  }

  const parts = new Map<string, CostOfSalesPart>();
  const add = (key: string, label: string, local: Decimal, usd: Decimal) => {
    const part = parts.get(key) ?? { key, label, local: dec(0), usd: dec(0) };
    part.local = part.local.plus(local);
    part.usd = part.usd.plus(usd);
    parts.set(key, part);
  };

  // Which order each roasted batch's green coffee came from.
  const roastedIds = [...new Set(lines.filter((l) => l.itemForm === 'ROASTED' && !l.contractId && l.batchId).map((l) => l.batchId!))];
  const roastedSource = new Map(
    (roastedIds.length
      ? await prisma.roastingBatch.findMany({
          where: { companyId: params.companyId, roastedBatchId: { in: roastedIds } },
          select: { roastedBatchId: true, purchaseContractId: true, greenBatch: { select: { purchaseContract: { select: { contractReference: true } } } } },
        })
      : []
    ).map((r) => [r.roastedBatchId!, { contractId: r.purchaseContractId, reference: r.greenBatch.purchaseContract?.contractReference ?? null }]),
  );

  const orders = new Map<string, { contractId: string | null; roastedFrom: string | null; reference: string; soldKg: Decimal; revenueLocal: Decimal; revenueUsd: Decimal; cogsLocal: Decimal; cogsUsd: Decimal; expenseLocal: Decimal; expenseUsd: Decimal }>();
  const orderOf = (line: (typeof lines)[number]) => {
    // Roasted coffee has no purchase order of its own (roasting.ts): it is a line under the order its green coffee came from.
    const roasted = line.itemForm === 'ROASTED' && !line.contractId;
    const source = roasted && line.batchId ? roastedSource.get(line.batchId) : undefined;
    // A blend mixes coffees of several orders, so it is a line of its own (blending.ts).
    const blended = line.itemForm === 'BLEND';
    const key = blended ? 'blended' : roasted ? `roasted:${source?.contractId ?? ''}` : (line.contractId ?? 'none');
    const o = orders.get(key) ?? { contractId: line.contractId, roastedFrom: source?.contractId ?? null, reference: blended ? 'Blended coffee' : roasted ? (source?.reference ? `${source.reference} — Roasted coffee` : 'Roasted coffee') : line.contractReference || 'No purchase order', soldKg: dec(0), revenueLocal: dec(0), revenueUsd: dec(0), cogsLocal: dec(0), cogsUsd: dec(0), expenseLocal: dec(0), expenseUsd: dec(0) };
    orders.set(key, o);
    return o;
  };

  for (const line of lines) {
    const c = line.batchId ? costing.get(line.batchId) : undefined;
    const kg = toQuantity(line.quantityKg);
    const order = orderOf(line);
    order.soldKg = order.soldKg.plus(kg);
    order.revenueLocal = order.revenueLocal.plus(line.revenueLocal);
    order.revenueUsd = order.revenueUsd.plus(line.revenueUsd);
    order.cogsLocal = order.cogsLocal.plus(line.cogsLocal);
    order.cogsUsd = order.cogsUsd.plus(line.cogsUsd);
    // No costing to split by: the whole line is the coffee.
    if (!c || c.orderedKg.isZero()) continue;
    // The charges' share of this line, per KG as the costing prices it; the
    // coffee is the rest, so the two always make the line's cost exactly.
    const expenseLocal = kg.times(c.allocatedExpenseLocal).dividedBy(c.orderedKg);
    const expenseUsd = usdRate ? expenseLocal.dividedBy(usdRate) : kg.times(c.allocatedExpenseUsd).dividedBy(c.orderedKg);
    order.expenseLocal = order.expenseLocal.plus(expenseLocal);
    order.expenseUsd = order.expenseUsd.plus(expenseUsd);

    const cats = byBatch.get(c.batchId) ?? [];
    const whole = cats.reduce((t, x) => t.plus(x.usd), dec(0));
    if (whole.isZero()) {
      add('other', 'Other shipment costs', expenseLocal, expenseUsd);
      continue;
    }
    for (const cat of cats) {
      const share = cat.usd.dividedBy(whole);
      add(cat.key, cat.label, expenseLocal.times(share), expenseUsd.times(share));
    }
  }

  const expenses = [...parts.values()]
    .map((p) => ({ ...p, local: toMoney(p.local), usd: toMoney(p.usd) }))
    .filter((p) => !p.local.isZero() || !p.usd.isZero())
    .sort((a, b) => b.local.comparedTo(a.local));
  const totalLocal = toMoney(lines.reduce((t, l) => t.plus(l.cogsLocal), dec(0)));
  const totalUsd = toMoney(lines.reduce((t, l) => t.plus(l.cogsUsd), dec(0)));
  const expensesLocal = expenses.reduce((t, p) => t.plus(p.local), dec(0));
  const expensesUsd = expenses.reduce((t, p) => t.plus(p.usd), dec(0));
  const byOrder: CostOfSalesByOrder[] = [...orders.values()]
    .map((o) => {
      const expenses = { local: toMoney(o.expenseLocal), usd: toMoney(o.expenseUsd) };
      return {
        contractId: o.contractId,
        roastedFrom: o.roastedFrom,
        reference: o.reference,
        soldKg: toQuantity(o.soldKg),
        revenue: { local: toMoney(o.revenueLocal), usd: toMoney(o.revenueUsd) },
        coffee: { local: toMoney(toMoney(o.cogsLocal).minus(expenses.local)), usd: toMoney(toMoney(o.cogsUsd).minus(expenses.usd)) },
        expenses,
      };
    })
    .sort((a, b) => a.reference.localeCompare(b.reference));
  return {
    byOrder,
    // The coffee takes the rounding, so the parts sum to the total to the cent.
    purchase: { key: 'purchase', label: 'Coffee purchase cost', local: toMoney(totalLocal.minus(expensesLocal)), usd: toMoney(totalUsd.minus(expensesUsd)) },
    expenses,
    expensesTotal: { local: toMoney(expensesLocal), usd: toMoney(expensesUsd) },
    totalLocal,
    totalUsd,
  };
}
