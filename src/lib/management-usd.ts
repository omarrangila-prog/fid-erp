import { dec, type Decimal, type DecimalInput } from '@/lib/money';
import { sellsInLocalCurrencyOnly } from '@/lib/company-currencies';

/**
 * The dollars shown beside a shipment's local figure.
 *
 * Morocco and Pakistan enter the dollar rate once, on the purchase order
 * (client, 1 Dec): a shipment's costs, sales and stock are stated in dollars
 * at its own order's rate, so correcting that rate moves every dollar figure
 * of the shipment with it. The local figure is the transactions' own and
 * never moves. Elsewhere (Dubai) the dollars are the transactions' own.
 */
export function orderUsd(params: {
  localCurrency: string;
  /** The purchase order's rate, local per USD. */
  rateLocalPerUsd: DecimalInput;
  local: DecimalInput;
  /** The dollars the transactions themselves carry. */
  stored: DecimalInput;
}): Decimal {
  const rate = dec(params.rateLocalPerUsd);
  return sellsInLocalCurrencyOnly(params.localCurrency) && rate.greaterThan(0) ? dec(params.local).dividedBy(rate) : dec(params.stored);
}
