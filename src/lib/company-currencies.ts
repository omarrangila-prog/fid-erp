/**
 * The currencies a company actually transacts in — what its money forms offer.
 *
 * FID Trading International SARL (Morocco) pays and receives only in dirhams
 * and dollars; offering the UAE dirham there invited a Moroccan payment to be
 * booked in the wrong currency. The company's own currency comes first, then
 * the dollar. The Dubai company keeps the full list it has always had.
 *
 * `keep` is the currency a record being edited already has: an old record in
 * a currency no longer offered still shows, and saves, as it was.
 */
export function transactionCurrencies(localCurrency: string, keep?: string | null): string[] {
  const local = localCurrency.toUpperCase();
  // Morocco and Pakistan each trade in their own currency and the dollar only.
  const list = local === 'MAD' ? ['MAD', 'USD'] : local === 'PKR' ? ['PKR', 'USD'] : ['USD', 'AED', 'MAD'];
  return keep && !list.includes(keep) ? [...list, keep] : list;
}

/**
 * Morocco sells in dirhams and Pakistan in rupees: their customers are
 * invoiced and pay in the company's own currency only, and the invoice and
 * the receipt show no exchange rate and no dollars (client's instruction,
 * 30 Nov). Every other screen and report keeps its USD figures. Dubai sells
 * in dollars and keeps every currency it had.
 */
export function sellsInLocalCurrencyOnly(localCurrency: string): boolean {
  return ['MAD', 'PKR'].includes(localCurrency.toUpperCase());
}

/** The currencies a customer document may be in; `keep` as on transactionCurrencies. */
export function customerCurrencies(localCurrency: string, keep?: string | null): string[] {
  const local = localCurrency.toUpperCase();
  if (!sellsInLocalCurrencyOnly(local)) return transactionCurrencies(local, keep);
  return keep && keep.toUpperCase() !== local ? [local, keep.toUpperCase()] : [local];
}

/**
 * Why a customer document cannot be in this currency, or null when it can.
 * `existing` is the currency the record already has: an old record keeps it.
 */
export function customerCurrencyProblem(localCurrency: string, currency: string, existing?: string | null): string | null {
  const local = localCurrency.toUpperCase();
  const code = currency.toUpperCase();
  if (!sellsInLocalCurrencyOnly(local) || code === local || code === existing?.toUpperCase()) return null;
  return `This company invoices its customers and receives from them in ${local} only — not ${code}.`;
}

export const CURRENCY_NAMES: Record<string, string> = {
  USD: 'US Dollar',
  AED: 'UAE Dirham',
  MAD: 'Moroccan Dirham',
  PKR: 'Pakistani Rupee',
  EUR: 'Euro',
};

/** The same list as select options, "MAD — Moroccan Dirham" or just "MAD". */
export function currencyOptions(
  localCurrency: string,
  { keep, short = false, customer = false }: { keep?: string | null; short?: boolean; customer?: boolean } = {},
): Array<{ value: string; label: string }> {
  return (customer ? customerCurrencies(localCurrency, keep) : transactionCurrencies(localCurrency, keep)).map((code) => ({
    value: code,
    label: short ? code : `${code} — ${CURRENCY_NAMES[code] ?? code}`,
  }));
}
