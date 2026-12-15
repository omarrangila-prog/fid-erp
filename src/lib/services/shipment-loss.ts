import { prisma } from '@/lib/db';
import { Decimal, dec, toUnitCost } from '@/lib/money';
import { effectiveLocalRate } from '@/lib/purchase-fx';
import { sellsInLocalCurrencyOnly } from '@/lib/company-currencies';
import { batchLandedLocal, getCapitalisedRates } from '@/lib/services/shipment-fx';

/**
 * What a kilo lost from a shipment is worth — the one valuation the shipment,
 * the P&L, the reports, the exports and the books all read (client, 15 Dec).
 *
 * Morocco and Pakistan: the shipment's average landed cost per KG, to the
 * cent, as the shipment's own "Cost / KG" shows it: 83.08 KG × 52.31 =
 * 4,345.91. It was each container's own cost before (51.78 and 52.86), so the
 * shipment said 4,343.63 where its cost per KG × the KG lost said 4,345.91.
 *
 * The coffee's total cost does not change with it. Whatever the average puts
 * on the lost KG above or below what their containers carried is taken off the
 * order's other KG (`spreadPerKgLocal`, a few hundred-thousandths of a dirham),
 * so sold + lost + in stock is still exactly the landed cost, each dirham once.
 *
 * Dubai keeps each container's own cost: its books are in dollars.
 */
export type OrderLossCost = {
  /** Average landed cost per KG of the order, two decimals; null to value at each batch's own cost. */
  averagePerKgLocal: Decimal | null;
  /** Taken off the landed cost per KG of the KG not lost. */
  spreadPerKgLocal: Decimal;
};

export async function getOrderLossCosts(companyId: string, contractIds: string[]): Promise<Map<string, OrderLossCost>> {
  const out = new Map<string, OrderLossCost>();
  if (contractIds.length === 0) return out;
  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } });
  if (!sellsInLocalCurrencyOnly(company.localCurrency)) return out;
  const [batches, losses, rates] = await Promise.all([
    prisma.batch.findMany({
      where: { companyId, purchaseContractId: { in: contractIds } },
      select: {
        id: true,
        purchaseContractId: true,
        orderedQuantityKg: true,
        purchaseCostUsd: true,
        capitalisedCostUsd: true,
        purchaseContract: { select: { rateLocalPerUsd: true, actualRateLocalPerUsd: true } },
      },
    }),
    prisma.kgLoss.groupBy({ by: ['batchId'], where: { companyId, status: 'POSTED', purchaseContractId: { in: contractIds } }, _sum: { quantityKg: true } }),
    getCapitalisedRates(companyId, contractIds),
  ]);
  const lostOf = new Map(losses.map((l) => [l.batchId, dec(l._sum.quantityKg ?? 0)]));
  const orders = new Map<string, { kg: Decimal; landed: Decimal; lostKg: Decimal; lostAtOwnCost: Decimal }>();
  for (const b of batches) {
    const kg = dec(b.orderedQuantityKg);
    if (!b.purchaseContract || !b.purchaseContractId || !kg.greaterThan(0)) continue;
    const { landedLocal } = batchLandedLocal({
      purchaseUsd: dec(b.purchaseCostUsd),
      capitalisedUsd: dec(b.capitalisedCostUsd),
      purchaseRate: effectiveLocalRate(b.purchaseContract),
      capitalisedRate: rates.get(b.purchaseContractId),
    });
    const o = orders.get(b.purchaseContractId) ?? { kg: dec(0), landed: dec(0), lostKg: dec(0), lostAtOwnCost: dec(0) };
    const lost = lostOf.get(b.id) ?? dec(0);
    o.kg = o.kg.plus(kg);
    o.landed = o.landed.plus(landedLocal);
    o.lostKg = o.lostKg.plus(lost);
    o.lostAtOwnCost = o.lostAtOwnCost.plus(lost.times(landedLocal).dividedBy(kg));
    orders.set(b.purchaseContractId, o);
  }
  for (const [contractId, o] of orders) {
    const kept = o.kg.minus(o.lostKg);
    // Everything lost: no other KG to carry the rounding, so each batch keeps its own cost.
    if (!kept.greaterThan(0)) continue;
    const averagePerKgLocal = o.landed.dividedBy(o.kg).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    out.set(contractId, { averagePerKgLocal, spreadPerKgLocal: o.lostKg.times(averagePerKgLocal).minus(o.lostAtOwnCost).dividedBy(kept) });
  }
  return out;
}

/** The landed cost per KG of coffee not lost: the batch's own, less its share of the averaging. */
export function keptPerKgLocal(landedLocal: Decimal, orderedKg: Decimal, loss: OrderLossCost | undefined): Decimal {
  return toUnitCost(landedLocal.dividedBy(orderedKg).minus(loss?.spreadPerKgLocal ?? 0));
}
