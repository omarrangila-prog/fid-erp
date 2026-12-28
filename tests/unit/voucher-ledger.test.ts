import { describe, expect, it } from 'vitest';
import { ledgerForCategories } from '@/lib/ledger-sections';

const ledgers = [
  { value: 'ips', label: 'IPSEN Warehouse' },
  { value: 'oth', label: 'Other Payables' },
];

describe('the ledger an expense voucher starts on', () => {
  it('is IPSEN as soon as one line is paid for Ipsen', () => {
    expect(ledgerForCategories(['ipsen rent & loading etc', ''], ledgers)).toBe('ips');
    expect(ledgerForCategories(['TIPS', 'ipsen rent & loading etc'], ledgers)).toBe('ips');
  });
  it('is none for anything else, or where the company has no such ledger', () => {
    expect(ledgerForCategories(['TIPS', 'Other Direct Shipment Cost', ''], ledgers)).toBe('');
    expect(ledgerForCategories(['ipsen rent & loading etc'], [ledgers[1]])).toBe('');
  });
});
