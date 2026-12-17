import { dec, type DecimalInput } from '@/lib/money';

/**
 * How much of a shipment is sold: the one calculation every screen's progress
 * bar reads (client, 3 Dec).
 *
 * Sold KG is the net quantity taken out of stock by posted sales — a
 * cancelled invoice or a return puts it back (inventory_transactions SALE
 * rows, cached on batches.soldQuantityKg). It never comes from what has been
 * paid: an unpaid invoice is still coffee sold.
 *
 * A shipment fully received is measured against what was received. One still
 * partly at sea is measured against the whole order, with the share of what
 * has landed shown beside it, so it can never read "sold out" while coffee is
 * still to come.
 */
export type SalesProgressState = 'none' | 'partial' | 'nearly' | 'soldOut';

export type SalesProgress = {
  soldKg: number;
  /** The quantity the percentage is of: received once it has all landed, the order until then. */
  totalKg: number;
  remainingKg: number;
  /** Sold ÷ total × 100, unrounded. */
  pct: number;
  /** For display: two decimals (64.49%), never 100.00 until nothing is left, never 0.00 once something sold. */
  pctLabel: string;
  /** Some coffee still to arrive. */
  partlyReceived: boolean;
  /** Sold ÷ received × 100, when part is still to arrive. */
  pctOfReceived: number | null;
  state: SalesProgressState;
  /** KG written off as lost (moisture, drying, handling…): out of stock, never sold. */
  lostKg: number;
  /** Green KG sent to the roaster (roasting.ts): out of this order's stock into roasted coffee, never a sale of it. */
  roastedKg: number;
  /** KG given to customers as samples (samples.ts): out of stock, never sold. */
  sampledKg: number;
  /** (Sold + Lost + Roasted) ÷ total × 100 — how much of the shipment is gone, sold or lost. */
  clearancePct: number;
  clearanceLabel: string;
  /** Nothing left on hand once sales and recorded KG losses are counted. */
  cleared: boolean;
};

export function salesProgress(params: {
  orderedKg: DecimalInput;
  receivedKg: DecimalInput;
  soldKg: DecimalInput;
  lostKg?: DecimalInput;
  roastedKg?: DecimalInput;
  sampledKg?: DecimalInput;
}): SalesProgress {
  const ordered = dec(params.orderedKg);
  const received = dec(params.receivedKg);
  const sold = dec(params.soldKg).greaterThan(0) ? dec(params.soldKg) : dec(0);
  const lost = params.lostKg !== undefined && dec(params.lostKg).greaterThan(0) ? dec(params.lostKg) : dec(0);
  const roasted = params.roastedKg !== undefined && dec(params.roastedKg).greaterThan(0) ? dec(params.roastedKg) : dec(0);
  const sampled = params.sampledKg !== undefined && dec(params.sampledKg).greaterThan(0) ? dec(params.sampledKg) : dec(0);
  // Roasted green coffee and samples left the order's stock as lost KG does: cleared, never sold.
  const gone = lost.plus(roasted).plus(sampled);
  const partlyReceived = received.lessThan(ordered);
  const total = partlyReceived ? ordered : received;
  // Remaining = Received − Sold − Lost. A loss clears stock but is never a sale.
  const left = total.minus(sold).minus(gone);
  const remaining = left.greaterThan(0) ? left : dec(0);
  const pct = total.greaterThan(0) ? Math.min(100, Number(sold.dividedBy(total).times(100))) : 0;
  const clearancePct = total.greaterThan(0) ? Math.min(100, Number(sold.plus(gone).dividedBy(total).times(100))) : 0;
  const cleared = sold.plus(gone).greaterThan(0) && !partlyReceived && remaining.lessThan('0.005');
  // With a loss recorded, the sales share stays the true one (99.80%), never 100.
  const soldOut = sold.greaterThan(0) && !partlyReceived && remaining.lessThan('0.5') && gone.isZero();
  // Cleared by sales and recorded KG loss: the shipment is complete (client, 11 Dec), though the sales share stays the true one.
  const state: SalesProgressState = sold.isZero() ? 'none' : soldOut || cleared ? 'soldOut' : pct >= 90 ? 'nearly' : 'partial';
  // Two decimals, as sold (client, 5 Dec): 64.49%, never rounded to 64% or up to 100%.
  const shown = soldOut ? '100.00' : sold.isZero() ? '0.00' : Math.min(99.99, Math.max(0.01, Math.round(pct * 100) / 100)).toFixed(2);
  return {
    soldKg: Number(sold),
    totalKg: Number(total),
    remainingKg: Number(remaining),
    pct,
    pctLabel: `${shown}%`,
    partlyReceived,
    pctOfReceived: partlyReceived && received.greaterThan(0) ? Math.min(100, Number(sold.dividedBy(received).times(100))) : null,
    state,
    lostKg: Number(lost),
    roastedKg: Number(roasted),
    sampledKg: Number(sampled),
    clearancePct,
    clearanceLabel: `${cleared ? '100.00' : sold.plus(gone).isZero() ? '0.00' : Math.min(99.99, Math.max(0.01, Math.round(clearancePct * 100) / 100)).toFixed(2)}%`,
    cleared,
  };
}
