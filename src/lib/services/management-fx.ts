import { prisma } from '@/lib/db';
import { Decimal, dec, toMoney } from '@/lib/money';
import { effectiveLocalRate } from '@/lib/purchase-fx';

/**
 * The one USD rate the dashboard states its figures in.
 *
 * The client's rule: the dashboard works its figures out in the company's
 * own currency first — sales as invoiced, the cost of the coffee, the
 * expenses — and only then shows a dollar equivalent, at one rate taken from
 * the purchase orders, which it names. Not each transaction at its own day's
 * rate (the dollar books, which answer a different question), not a market
 * rate, not a default.
 *
 * The rate is the purchase orders' current rates weighted by their dollar
 * value: Σ(USD value × rate) ÷ Σ USD value, every approved order of the
 * company counted once however many containers it has. A USD 1,000 order
 * does not move it as much as a USD 500,000 one. The simple average of the
 * rates is shown beside it for comparison; it is never used.
 */
export type PoRateOrder = {
  contractId: string;
  reference: string;
  contractNumber: string;
  contractDate: Date;
  shipments: string[];
  usdValue: Decimal;
  rate: Decimal;
  localValue: Decimal;
};

export type ConsolidatedPoRate = {
  localCurrency: string;
  /** Local currency per USD, or null when no approved order carries one. */
  rate: Decimal | null;
  method: 'USD purchase-value weighted average of the approved purchase orders';
  orders: PoRateOrder[];
  totalUsd: Decimal;
  totalLocal: Decimal;
  /** The plain average of the rates, for comparison only. */
  simpleAverage: Decimal | null;
  /** Approved orders left out, and why — never silently. */
  excluded: Array<{ reference: string; reason: string }>;
};

export async function getConsolidatedPoRate(companyId: string): Promise<ConsolidatedPoRate> {
  const [company, contracts] = await Promise.all([
    prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } }),
    prisma.purchaseContract.findMany({
      where: { companyId, status: 'POSTED' },
      orderBy: { contractDate: 'asc' },
      select: {
        id: true,
        contractNumber: true,
        contractReference: true,
        contractDate: true,
        totalValueUsd: true,
        rateLocalPerUsd: true,
        actualRateLocalPerUsd: true,
        shipments: { select: { shipmentNumber: true }, orderBy: { createdAt: 'asc' } },
      },
    }),
  ]);

  const orders: PoRateOrder[] = [];
  const excluded: ConsolidatedPoRate['excluded'] = [];
  for (const c of contracts) {
    const rate = effectiveLocalRate(c);
    const usd = dec(c.totalValueUsd);
    if (!rate.greaterThan(0)) {
      excluded.push({ reference: c.contractReference, reason: 'No exchange rate on the order' });
      continue;
    }
    if (!usd.greaterThan(0)) {
      excluded.push({ reference: c.contractReference, reason: 'No purchase value on the order' });
      continue;
    }
    orders.push({
      contractId: c.id,
      reference: c.contractReference,
      contractNumber: c.contractNumber,
      contractDate: c.contractDate,
      shipments: c.shipments.map((s) => s.shipmentNumber),
      usdValue: toMoney(usd),
      rate,
      localValue: toMoney(usd.times(rate)),
    });
  }
  const totalUsd = orders.reduce((t, o) => t.plus(o.usdValue), new Decimal(0));
  const totalLocal = orders.reduce((t, o) => t.plus(usd(o)), new Decimal(0));
  return {
    localCurrency: company.localCurrency,
    rate: totalUsd.greaterThan(0) ? totalLocal.dividedBy(totalUsd).toDecimalPlaces(4) : null,
    method: 'USD purchase-value weighted average of the approved purchase orders',
    orders,
    totalUsd: toMoney(totalUsd),
    totalLocal: toMoney(totalLocal),
    simpleAverage: orders.length ? orders.reduce((t, o) => t.plus(o.rate), new Decimal(0)).dividedBy(orders.length).toDecimalPlaces(4) : null,
    excluded,
  };
}

/** Unrounded: the weighted sum uses each order's exact dollars × rate. */
function usd(o: PoRateOrder): Decimal {
  return o.usdValue.times(o.rate);
}

/** A company-currency figure in USD at the consolidated rate; null when there is no rate. */
export function atPoRate(local: Decimal, fx: Pick<ConsolidatedPoRate, 'rate'>): Decimal | null {
  return fx.rate && fx.rate.greaterThan(0) ? toMoney(local.dividedBy(fx.rate)) : null;
}

/**
 * The rate company-wide reports state their dollars at, or null to keep each
 * transaction's own dollars. Morocco and Pakistan (client, 2 Dec): every
 * company total in USD is its local figure ÷ the purchase orders' weighted
 * average rate, the same rule as the dashboard. Dubai: null.
 */
export async function getReportUsdRate(companyId: string): Promise<Decimal | null> {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } });
  if (!['MAD', 'PKR'].includes(company.localCurrency.toUpperCase())) return null;
  const fx = await getConsolidatedPoRate(companyId);
  return fx.rate && fx.rate.greaterThan(0) ? fx.rate : null;
}

/** A company figure's dollars: local ÷ the report rate when there is one, else its own dollars. */
export function reportUsd(local: Decimal, ownUsd: Decimal, rate: Decimal | null): Decimal {
  return rate ? toMoney(local.dividedBy(rate)) : ownUsd;
}
