import { prisma } from '@/lib/db';
import type { Tx } from '@/lib/db';
import { type Decimal, dec } from '@/lib/money';
import { weightedPoRate } from '@/lib/calc/invoice-rate';
import { effectiveLocalRate } from '@/lib/purchase-fx';

type OrderRate = { rateLocalPerUsd: Decimal; actualRateLocalPerUsd: Decimal | null };

/** The rate a blend was bought at: its coffees' orders, weighted by the KG of each. Nil when one has no rate. */
export function blendPoRate(components: Array<{ quantityKg: Decimal; batch: { roastingOutput: { greenBatch: { purchaseContract: OrderRate | null } } | null } }>): Decimal {
  let kg = dec(0);
  let weighted = dec(0);
  for (const c of components) {
    const order = c.batch.roastingOutput?.greenBatch.purchaseContract;
    if (!order) return dec(0);
    kg = kg.plus(c.quantityKg);
    weighted = weighted.plus(dec(c.quantityKg).times(effectiveLocalRate(order)));
  }
  return kg.isZero() ? dec(0) : weighted.dividedBy(kg);
}

/**
 * Locked on the invoice when it is saved, so a later change to an order's rate
 * does not move an invoice already raised. The order's rate is the bank's
 * actual rate when one is recorded, else the agreed rate — the rate the
 * coffee's cost is stated at. The formula is in `weightedPoRate`. Null when
 * an order has no rate.
 */
export async function poRateForLines(
  db: Tx,
  companyId: string,
  lines: Array<{ batchId: string; quantityKg: Decimal }>,
): Promise<Decimal | null> {
  const batches = await db.batch.findMany({
    where: { companyId, id: { in: [...new Set(lines.map((l) => l.batchId))] } },
    select: {
      id: true,
      purchaseContract: { select: { rateLocalPerUsd: true, actualRateLocalPerUsd: true } },
      // Roasted coffee has no order of its own: it was bought under its green batch's.
      roastingOutput: { select: { greenBatch: { select: { purchaseContract: { select: { rateLocalPerUsd: true, actualRateLocalPerUsd: true } } } } } },
      // A blend under the orders of the coffees in it, weighted by the KG of each.
      blendOutput: {
        select: {
          components: {
            select: { quantityKg: true, batch: { select: { roastingOutput: { select: { greenBatch: { select: { purchaseContract: { select: { rateLocalPerUsd: true, actualRateLocalPerUsd: true } } } } } } } } },
          },
        },
      },
    },
  });
  const rateOf = new Map(
    batches.map((b) => {
      const order = b.purchaseContract ?? b.roastingOutput?.greenBatch.purchaseContract;
      if (!order && b.blendOutput) return [b.id, blendPoRate(b.blendOutput.components)];
      return [b.id, order ? effectiveLocalRate(order) : dec(0)];
    }),
  );
  return weightedPoRate(lines.map((l) => ({ quantityKg: dec(l.quantityKg), poRate: rateOf.get(l.batchId) ?? dec(0) })));
}

/**
 * The locked rate of each invoice in the company's own money, for the lists
 * that state those invoices in dollars. An invoice in a foreign currency keeps
 * its own rate and is not listed.
 */
export async function getInvoicePoRates(params: { companyId: string; invoiceIds?: string[] }): Promise<Map<string, Decimal>> {
  const ids = params.invoiceIds ?? null;
  if (ids && ids.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ invoiceId: string; rate: string }>>`
    SELECT si."id" AS "invoiceId", si."rateLocalPerUsd"::text AS rate
      FROM sales_invoices si
      JOIN companies co ON co."id" = si."companyId"
     WHERE si."companyId" = ${params.companyId}
       AND si."currency" = co."localCurrency"
       AND (${ids}::text[] IS NULL OR si."id" = ANY(${ids}::text[]))`;
  const rates = new Map<string, Decimal>();
  for (const row of rows) {
    const rate = dec(row.rate);
    if (rate.greaterThan(0)) rates.set(row.invoiceId, rate);
  }
  return rates;
}
