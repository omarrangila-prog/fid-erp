'use client';

import { DualText } from '@/components/shared/dual-text';
import * as React from 'react';
import { DataTable, type DataColumn } from '@/components/ui/data-table';
import { VoucherRowActions } from '@/components/shared/voucher-actions';
import { StatusBadge, Badge } from '@/components/ui/badge';
import type { BadgeTone } from '@/lib/constants';

export type VoucherRow = {
  id: string;
  number: string;
  date: string;
  dateSort: number;
  party: string;
  account: string;
  method: string;
  currency: string;
  amount: string;
  amountSort: number;
  amountUsd: string;
  /** "≈ USD …" or "≈ MAD …" at the voucher's own rate, worked out by the page. */
  amountEquivalent?: { text: string; title: string } | null;
  rate: string;
  reference: string | null;
  allocationCount: number;
  status: string;
  warehouseNames: string;
};

/** Shared list for receipts and payments, which differ only in wording. */
export function VoucherTable({
  rows,
  basePath,
  partyLabel,
  statusMeta,
  emptyTitle,
  emptyDescription,
  emptyAction,
  kind,
  canPost = false,
  canDelete = false,
  hideRate = false,
}: {
  rows: VoucherRow[];
  basePath: string;
  partyLabel: string;
  statusMeta: Record<string, { label: string; tone: BadgeTone }>;
  emptyTitle: string;
  emptyDescription: string;
  emptyAction?: React.ReactNode;
  /** Which voucher this is, for the row actions. */
  kind?: 'receipt' | 'payment';
  canPost?: boolean;
  canDelete?: boolean;
  /** No rate column: vouchers in the company's own money only (Morocco and Pakistan receipts). */
  hideRate?: boolean;
}) {
  const columns: DataColumn<VoucherRow>[] = [
    {
      id: 'number',
      header: 'Number',
      mobile: 'title',
      sortValue: (r) => r.number,
      cell: (r) => <span className="font-medium">{r.number}</span>,
    },
    { id: 'date', header: 'Date', mobile: 'meta', sortValue: (r) => r.dateSort, cell: (r) => r.date },
    { id: 'party', header: partyLabel, mobile: 'meta', sortValue: (r) => r.party, cell: (r) => r.party },
    {
      id: 'warehouse',
      header: 'Warehouse',
      mobile: 'meta',
      sortValue: (r) => r.warehouseNames,
      cell: (r) => r.warehouseNames || '—',
    },
    {
      id: 'amount',
      header: 'Amount',
      numeric: true,
      mobile: 'meta',
      sortValue: (r) => r.amountSort,
      cell: (r) => (
        <span>
          <DualText primary={r.amount} equivalent={r.amountEquivalent ?? null} />
        </span>
      ),
    },
    ...(hideRate ? [] : [{ id: 'rate', header: 'Rate', numeric: true, hideable: true, cell: (r: VoucherRow) => r.rate } satisfies DataColumn<VoucherRow>]),
    {
      id: 'method',
      header: 'Method',
      hideable: true,
      sortValue: (r) => r.method,
      cell: (r) => <Badge tone="neutral">{r.method}</Badge>,
    },
    { id: 'account', header: 'Account', hideable: true, cell: (r) => r.account },
    { id: 'reference', header: 'Reference', hideable: true, defaultHidden: true, cell: (r) => r.reference ?? '—' },
    {
      id: 'applied',
      header: 'Applied to',
      numeric: true,
      hideable: true,
      cell: (r) => (r.allocationCount > 0 ? `${r.allocationCount} doc` : 'On account'),
    },
    {
      id: 'status',
      header: 'Status',
      mobile: 'badge',
      sortValue: (r) => r.status,
      cell: (r) => <StatusBadge status={r.status} meta={statusMeta} />,
    },
    ...(kind
      ? [
          {
            id: 'actions',
            header: 'Actions',
            mobile: 'action' as const,
            pin: 'right' as const,
            printHidden: true,
            cell: (r: VoucherRow) => (
              <VoucherRowActions kind={kind} id={r.id} status={r.status} canPost={canPost} canDelete={canDelete} />
            ),
          } satisfies DataColumn<VoucherRow>,
        ]
      : []),
  ];

  return (
    <DataTable
      share={kind === 'receipt' ? { report: 'receipts', title: 'Payments Received' } : kind === 'payment' ? { report: 'payments', title: 'Payments Made' } : undefined}
      data={rows}
      columns={columns}
      getRowId={(r) => r.id}
      rowHref={(r) => `${basePath}/${r.id}`}
      searchValue={(r) => `${r.number} ${r.party} ${r.reference ?? ''} ${r.account} ${r.warehouseNames}`}
      searchPlaceholder="Search number, party or reference…"
      filters={[
        { id: 'status', label: 'Status', value: (r) => r.status },
        { id: 'party', label: partyLabel, value: (r) => r.party },
        { id: 'method', label: 'Method', value: (r) => r.method },
        { id: 'currency', label: 'Currency', value: (r) => r.currency },
      ]}
      emptyAction={emptyAction}
      emptyTitle={emptyTitle}
      emptyDescription={emptyDescription}
    />
  );
}
