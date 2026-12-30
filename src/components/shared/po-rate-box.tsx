import Link from 'next/link';
import { getConsolidatedPoRate } from '@/lib/services/management-fx';

/**
 * The dollar rate a report's USD figures use, worked out where the reader can
 * check it on a calculator: each approved purchase order's rate, their sum,
 * ÷ the number of orders (client, 16 Dec). Morocco and Pakistan only; Dubai
 * keeps each transaction's own dollars and shows nothing here.
 */
export async function PoRateBox({ companyId }: { companyId: string }) {
  const fx = await getConsolidatedPoRate(companyId);
  if (!['MAD', 'PKR'].includes(fx.localCurrency.toUpperCase()) || !fx.rate) return null;
  const local = fx.localCurrency;
  const sum = fx.orders.reduce((t, o) => t.plus(o.rate), fx.rate.minus(fx.rate));
  return (
    <details className="rounded-lg border border-gold-300 bg-gold-50/60 px-4 py-3 text-sm" data-testid="po-rate-box" open>
      <summary className="cursor-pointer font-semibold text-ink">
        Dollar rate used for every USD figure on this report: 1 USD = {fx.rate.toFixed(4)} {local}
      </summary>
      <p className="mt-2 text-xs text-ink-muted">
        The average of the {fx.orders.length} approved purchase orders&rsquo; rates, each order once. Every ≈ USD below is the {local} figure ÷{' '}
        {fx.rate.toFixed(8)}.
      </p>
      <table className="data-grid grid-framed tnum mt-2 w-full max-w-md text-xs">
        <tbody>
          {fx.orders.map((o) => (
            <tr key={o.contractId}>
              <td className="px-2 py-1 font-mono">{o.reference}</td>
              <td className="px-2 py-1 text-right">{o.rate.toString()}</td>
            </tr>
          ))}
          <tr className="font-semibold">
            <td className="px-2 py-1">Sum of {fx.orders.length} rates</td>
            <td className="px-2 py-1 text-right">{sum.toString()}</td>
          </tr>
          <tr className="font-semibold">
            <td className="px-2 py-1">÷ {fx.orders.length} = rate used</td>
            <td className="px-2 py-1 text-right">{fx.rate.toFixed(8)}</td>
          </tr>
        </tbody>
      </table>
      {fx.excluded.length ? (
        <p className="mt-2 text-xs text-ink-subtle">Left out: {fx.excluded.map((e) => `${e.reference} (${e.reason})`).join('; ')}.</p>
      ) : null}
      <Link href="/reports/po-exchange-rate" className="mt-2 inline-block text-xs font-medium text-forest-800 hover:text-gold-700">
        Open the orders behind the rate →
      </Link>
      <Link href="/reports/check-numbers" className="mt-2 ml-4 inline-block text-xs font-medium text-forest-800 hover:text-gold-700" data-testid="how-worked-out">
        How is every figure worked out? Check the numbers →
      </Link>
    </details>
  );
}
