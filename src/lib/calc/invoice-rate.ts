import { Decimal } from '@/lib/money';

/**
 * The USD rate of a sales invoice in the company's own money: the rates of the
 * purchase orders whose coffee it sells, weighted by the kilos sold from each.
 *
 *   rate = Σ (kg sold from an order × that order's rate) ÷ Σ kg sold
 *
 * 7,000 kg from an order at 10.30 and 3,000 kg from one at 10.00 is
 * (72,100 + 30,000) ÷ 10,000 = 10.21. Kept to 4 decimals. Null when a line
 * has no order rate.
 */
export const INVOICE_RATE_DECIMALS = 4;

export function weightedPoRate(lines: Array<{ quantityKg: Decimal; poRate: Decimal }>): Decimal | null {
  let kg = new Decimal(0);
  let weighted = new Decimal(0);
  for (const line of lines) {
    if (!line.poRate.greaterThan(0) || !line.quantityKg.greaterThan(0)) return null;
    kg = kg.plus(line.quantityKg);
    weighted = weighted.plus(line.quantityKg.times(line.poRate));
  }
  if (!kg.greaterThan(0)) return null;
  return weighted.dividedBy(kg).toDecimalPlaces(INVOICE_RATE_DECIMALS, Decimal.ROUND_HALF_UP);
}
