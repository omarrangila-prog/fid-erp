import { Decimal, sum, toMoney, toQuantity, toUnitCost } from '@/lib/money';

/**
 * The arithmetic of a blend (client, 30 Dec), used by the form's live preview
 * and by the server alike, so the two never disagree:
 *
 *   KG of each coffee  = blend KG × its share
 *   coffee cost        = Σ KG × that coffee's ROASTED cost per KG
 *   blend cost         = coffee cost + blending expense
 *   blend cost / KG    = blend cost ÷ KG that came out
 */
export const MAX_BLEND_COFFEES = 6;

/** Each coffee's KG, to the gram. The last takes what is left, so they always add up to the blend. */
export function blendKg(totalKg: Decimal, sharesPct: Decimal[]): Decimal[] {
  let left = toQuantity(totalKg);
  return sharesPct.map((pct, i) => {
    const kg = i === sharesPct.length - 1 ? left : toQuantity(totalKg.times(pct).dividedBy(100));
    left = toQuantity(left.minus(kg));
    return kg;
  });
}

/** The blending expense of a rate per KG, on every KG blended. */
export const blendExpenseAmount = (ratePerKg: Decimal, totalKg: Decimal) => toMoney(totalKg.times(ratePerKg));

export function blendCost(params: { coffees: Array<{ quantityKg: Decimal; perKg: Decimal }>; charges: Decimal; outputKg: Decimal }) {
  const coffeeCosts = params.coffees.map((c) => toMoney(c.quantityKg.times(c.perKg)));
  const coffeeCost = toMoney(sum(coffeeCosts));
  const total = toMoney(coffeeCost.plus(params.charges));
  const per = (v: Decimal) => (params.outputKg.greaterThan(0) ? toUnitCost(v.dividedBy(params.outputKg)) : new Decimal(0));
  return { coffeeCosts, coffeeCost, total, perKg: per(total), coffeePerKg: per(coffeeCost), chargesPerKg: per(params.charges) };
}
