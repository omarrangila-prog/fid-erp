'use client';

import * as React from 'react';
import { Pencil, Plus, Scale } from 'lucide-react';
import { DataTable, type DataColumn } from '@/components/ui/data-table';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { MasterFormSheet, STATUS_OPTIONS, type FieldSpec } from '@/components/shared/master-form';
import { currencyOptions } from '@/lib/company-currencies';
import { saveVendorAction, toggleMasterStatusAction, type MasterFormState } from '@/server/actions/master-actions';
import { BookOpen, FileText, HandCoins } from 'lucide-react';
import { RowActions, viewAction } from '@/components/shared/row-actions';
import { PartyOpeningSheet } from '@/components/shared/party-opening';

export type VendorRow = {
  id: string;
  vendorCode: string;
  vendorName: string;
  country: string | null;
  contactPerson: string | null;
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  address: string | null;
  bankDetails: string | null;
  notes: string | null;
  isRoaster: boolean;
  primaryCurrency: string;
  outstandingUsd: number;
  outstandingLabel: string;
  contractCount: number;
  purchasedLabel: string;
  purchasedSort: number;
  paidLabel: string;
  lastTradedLabel: string;
  lastTradedSort: number;
  status: string;
};

const FIELDS = (localCurrency: string, keep?: string): FieldSpec[] => [
  { kind: 'section', title: 'Identity' },
  { kind: 'text', name: 'vendorName', label: 'Supplier name', required: true, placeholder: 'Fazenda Santa Clara Exportadora' },
  { kind: 'text', name: 'country', label: 'Origin country', placeholder: 'Brazil' },
  {
    kind: 'select',
    name: 'primaryCurrency',
    label: 'Ledger currency',
    required: true,
    options: currencyOptions(localCurrency, { keep }),
    hint: 'Overseas coffee suppliers are normally carried in USD for both companies.',
  },

  { kind: 'checkbox', name: 'isRoaster', label: 'Roaster', hint: 'A roasting company: offered when green coffee is sent for roasting.', full: true },

  { kind: 'section', title: 'Contact' },
  { kind: 'text', name: 'contactPerson', label: 'Contact person' },
  { kind: 'tel', name: 'phone', label: 'Phone' },
  { kind: 'tel', name: 'whatsapp', label: 'WhatsApp' },
  { kind: 'email', name: 'email', label: 'Email' },
  { kind: 'textarea', name: 'address', label: 'Address', full: true },

  { kind: 'section', title: 'Settlement' },
  { kind: 'select', name: 'status', label: 'Status', options: STATUS_OPTIONS },
  {
    kind: 'textarea',
    name: 'bankDetails',
    label: 'Bank details',
    full: true,
    hint: 'Beneficiary, IBAN/account, SWIFT and correspondent bank.',
  },
  { kind: 'textarea', name: 'notes', label: 'Notes', full: true },
];

export function VendorsClient({
  rows,
  canCreate,
  openCreate = false,
  canEdit,
  canPostOpening,
  localCurrency,
  defaultLocalRate,
}: {
  rows: VendorRow[];
  canCreate: boolean;
  openCreate?: boolean;
  canEdit: boolean;
  canPostOpening: boolean;
  localCurrency: string;
  defaultLocalRate: string;
}) {
  const [editing, setEditing] = React.useState<VendorRow | null>(null);
  const [opening, setOpening] = React.useState<VendorRow | null>(null);
  const [creating, setCreating] = React.useState(openCreate && canCreate);

  const columns: DataColumn<VendorRow>[] = [
    {
      id: 'name',
      header: 'Supplier',
      mobile: 'title',
      sortValue: (r) => r.vendorName,
      cell: (r) => (
        <span>
          <span className="block font-medium">{r.vendorName}</span>
          {r.isRoaster ? <Badge tone="info">Roaster</Badge> : null}
        </span>
      ),
    },
    { id: 'country', header: 'Origin', mobile: 'meta', sortValue: (r) => r.country ?? '', cell: (r) => r.country ?? '—' },
    {
      id: 'contact',
      header: 'Contact',
      hideable: true,
      cell: (r) => (
        <span className="text-xs">
          {r.contactPerson ? <span className="block text-ink">{r.contactPerson}</span> : null}
          {r.phone ? <span className="block text-ink-subtle">{r.phone}</span> : null}
          {!r.contactPerson && !r.phone ? '—' : null}
        </span>
      ),
    },
    {
      id: 'currency',
      header: 'Currency',
      mobile: 'meta',
      sortValue: (r) => r.primaryCurrency,
      cell: (r) => <Badge tone="neutral">{r.primaryCurrency}</Badge>,
    },
    {
      id: 'contracts',
      header: 'Contracts',
      numeric: true,
      hideable: true,
      sortValue: (r) => r.contractCount,
      cell: (r) => r.contractCount,
    },
    {
      id: 'purchased',
      header: 'Total purchased',
      numeric: true,
      mobile: 'meta',
      sortValue: (r) => r.purchasedSort,
      exportValue: (r) => r.purchasedLabel,
      cell: (r) => r.purchasedLabel,
    },
    {
      id: 'paid',
      header: 'Paid',
      numeric: true,
      hideable: true,
      exportValue: (r) => r.paidLabel,
      cell: (r) => r.paidLabel,
    },
    {
      id: 'outstanding',
      header: 'We owe',
      numeric: true,
      mobile: 'meta',
      sortValue: (r) => r.outstandingUsd,
      cell: (r) => (
        <span className={r.outstandingUsd > 0 ? 'font-medium text-ink' : 'text-ink-subtle'}>{r.outstandingLabel}</span>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      mobile: 'badge',
      sortValue: (r) => r.status,
      cell: (r) => (
        <Badge tone={r.status === 'ACTIVE' ? 'success' : 'neutral'}>
          {r.status === 'ACTIVE' ? 'Active' : 'Inactive'}
        </Badge>
      ),
    },
    {
      id: 'lastTraded',
      header: 'Last purchase',
      hideable: true,
      sortValue: (r) => r.lastTradedSort,
      exportValue: (r) => r.lastTradedLabel,
      cell: (r) => <span className="whitespace-nowrap">{r.lastTradedLabel}</span>,
    },
    {
      id: 'actions',
      header: 'Actions',
      mobile: 'action',
      pin: 'right',
      printHidden: true,
      cell: (r: VendorRow) => (
        <RowActions
          actions={[
            viewAction(`/vendors/${r.id}`),
            { label: 'Edit', icon: Pencil, show: canEdit, onSelect: () => setEditing(r) },
            { label: 'Ledger', href: `/ledgers/vendors?vendor=${r.id}`, icon: BookOpen },
            {
              label: 'Opening balance',
              icon: Scale,
              show: canPostOpening,
              onSelect: () => setOpening(r),
            },
            { label: 'New contract', href: `/purchases/new?vendor=${r.id}`, icon: FileText },
            { label: 'Pay Supplier', href: `/finance/payments/new?vendor=${r.id}`, icon: HandCoins },
          ]}
          destructive={{
            status: r.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
            noun: 'supplier',
            show: canEdit,
            cancelLabel: r.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate',
            description:
              r.status === 'ACTIVE'
                ? 'The supplier stops appearing on new contracts and payments. Their history, ledger and open balances are untouched, and they can be reactivated at any time.'
                : 'The supplier becomes selectable again on new documents.',
            run: async (reason) => {
              void reason;
              const result = await toggleMasterStatusAction(
                'vendor',
                r.id,
                r.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE',
              );
              return { ok: result.ok, error: result.ok ? undefined : result.error };
            },
          }}
        />
      ),
    } satisfies DataColumn<VendorRow>,
  ];

  return (
    <>
      <DataTable
        share={{ report: 'suppliers', title: 'Suppliers' }}
      prefsKey="vendors"
        data={rows}
          filters={[
            { id: 'status', label: 'Status', value: (r) => r.status },
            { id: 'role', label: 'Role', value: (r) => (r.isRoaster ? 'Roaster' : 'Supplier') },
            { id: 'currency', label: 'Currency', value: (r) => r.primaryCurrency },
            { id: 'country', label: 'Country', value: (r) => r.country },
          ]}
        columns={columns}
        getRowId={(r) => r.id}
        rowHref={(r) => `/vendors/${r.id}`}
        searchValue={(r) => `${r.vendorName} ${r.vendorCode} ${r.country ?? ''} ${r.contactPerson ?? ''}`}
        searchPlaceholder="Search suppliers…"
        emptyTitle="No suppliers yet"
        emptyDescription="Add the exporters and cooperatives you buy green coffee from."
        emptyAction={canCreate ? <Button onClick={() => setCreating(true)}><Plus />Add supplier</Button> : undefined}
        toolbar={
          canCreate ? (
            <Button onClick={() => setCreating(true)}>
              <Plus />
              <span className="hidden sm:inline">New supplier</span>
              <span className="sm:hidden">New</span>
            </Button>
          ) : undefined
        }
      />

      {canCreate ? (
        <MasterFormSheet
          open={creating}
          onOpenChange={setCreating}
          title="New supplier"
          description="Suppliers are referenced by every purchase contract and payment."
          fields={FIELDS(localCurrency)}
          defaults={{ primaryCurrency: 'USD', status: 'ACTIVE' }}
          action={saveVendorAction.bind(null, null) as (p: MasterFormState, f: FormData) => Promise<MasterFormState>}
          submitLabel="Create supplier"
        />
      ) : null}

      {editing ? (
        <MasterFormSheet
          open
          onOpenChange={(open) => !open && setEditing(null)}
          title={`Edit ${editing.vendorName}`}
          fields={FIELDS(localCurrency, editing.primaryCurrency)}
          defaults={{ ...editing }}
          action={
            saveVendorAction.bind(null, editing.id) as (p: MasterFormState, f: FormData) => Promise<MasterFormState>
          }
        />
      ) : null}

      {opening ? (
        <PartyOpeningSheet
          party="VENDOR"
          id={opening.id}
          name={opening.vendorName}
          currency={opening.primaryCurrency}
          localCurrency={localCurrency}
          defaultLocalRate={defaultLocalRate}
          open
          onOpenChange={(next) => !next && setOpening(null)}
        />
      ) : null}
    </>
  );
}
