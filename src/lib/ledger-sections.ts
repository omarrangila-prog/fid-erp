/**
 * The headings the General Ledgers list is read under.
 *
 * A trader opening that page wants to know how much cash there is, what the
 * stock is worth, what is owed to Dubai and where he stands with the man who
 * collects for him. Those are four different questions, and a flat list of
 * ledger accounts answers none of them — which is what the client was
 * looking at. Every entry belongs under one of these.
 *
 * They live here rather than beside the query that fills them because the
 * list itself runs in the browser, and importing the service there drags the
 * database driver into the bundle with it.
 */
export const LEDGER_SECTIONS = {
  CASH_BANK: 'Cash & bank',
  INVENTORY: 'Inventory',
  RELATED_PARTY: 'Related parties & loans',
  COUNTERPARTY: 'Agents & counterparties',
  CONTROL: 'Control accounts',
  OTHER: 'Other ledgers',
} as const;

export type LedgerSection = keyof typeof LEDGER_SECTIONS;

/** The order a trader reads them in: money first, then what is owed. */
export const SECTION_ORDER: LedgerSection[] = [
  'CASH_BANK',
  'INVENTORY',
  'RELATED_PARTY',
  'COUNTERPARTY',
  'OTHER',
  'CONTROL',
];

const LOAN_NAME = /loan|financ|borrow|lend/i;

export const isLoanAccount = (account: { name: string; systemKey: string | null }): boolean =>
  LOAN_NAME.test(account.name) || (account.systemKey ?? '').includes('LOAN');

/** A loan, the other company, or a person's current account: money lent and owed back, not a bill. */
export const isRelatedPartyAccount = (account: { name: string; systemKey: string | null }): boolean =>
  isLoanAccount(account) || account.name.toUpperCase().includes('F I D') || /current account/i.test(account.name);

/**
 * A liability kept in the name of whoever bills FID (client, 28 Dec — the
 * warehouse IPSEN is a ledger, not a supplier). A cost booked to one is owed
 * there until the ledger is paid. A cost put on a loan or the other company's
 * account is different: they paid it, and FID owes them the money back.
 */
export const isBillLedger = (account: { type: string; name: string; systemKey: string | null; agentId: string | null }): boolean =>
  account.type === 'LIABILITY' && !account.systemKey && !account.agentId && !isRelatedPartyAccount(account) && !/related part/i.test(account.name);

/**
 * The ledger an expense voucher starts on, from what its lines are paid for
 * (client, 28 Dec): "ipsen rent & loading etc" is billed by IPSEN, so its
 * ledger is chosen without being asked for. Empty when no line is Ipsen's.
 */
export function ledgerForCategories(categories: string[], ledgers: Array<{ value: string; label: string }>): string {
  if (!categories.some((name) => /ipsen/i.test(name))) return '';
  return ledgers.find((l) => /ipsen/i.test(l.label))?.value ?? '';
}
