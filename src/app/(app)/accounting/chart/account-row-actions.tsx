'use client';

import { BookOpen, Pencil, Scale, Undo2 } from 'lucide-react';

import * as React from 'react';
import { toast } from 'sonner';
import { useRouter } from 'next/navigation';
import { MasterFormSheet, type FieldSpec } from '@/components/shared/master-form';
import {
  deactivateLedgerAccountAction,
  postLedgerOpeningAction,
  reactivateLedgerAccountAction,
  saveLedgerAccountAction,
} from '@/server/actions/master-actions';
import { STATEMENT_GROUP_OPTIONS } from '@/app/(app)/accounting/chart/add-account-button';
import { todayInputValue } from '@/lib/format';
import { ledgerHref } from '@/lib/ledger-currency';
import { RowActions } from '@/components/shared/row-actions';
import { currencyOptions } from '@/lib/company-currencies';
import { safely } from '@/lib/safely';

export type ChartRowAccount = {
  id: string;
  code: string;
  name: string;
  type: string;
  reportGroup: string | null;
  isSystem: boolean;
  status: string;
  subledgerType: string;
  cashBank: { id: string; currency?: string } | null;
  currency?: string | null;
  parentId?: string | null;
  /** Anything posted to it: then its type is fixed. */
  hasPostings?: boolean;
};

const TYPE_OPTIONS = [
  { value: 'ASSET', label: 'Asset' },
  { value: 'LIABILITY', label: 'Liability' },
  { value: 'EQUITY', label: 'Equity' },
  { value: 'INCOME', label: 'Revenue' },
  { value: 'EXPENSE', label: 'Expense' },
];
const TYPE_WORD: Record<string, string> = Object.fromEntries(TYPE_OPTIONS.map((o) => [o.value, o.label]));

/**
 * The heading (parent) field, and the type — which is offered only while
 * nothing is posted to the account. Changing the type of an account with
 * history would move posted figures between the balance sheet and the profit
 * and loss, so it is said so instead.
 */
function structureFields(account: ChartRowAccount, headings: Array<{ value: string; label: string; type: string }>): FieldSpec[] {
  const fields: FieldSpec[] = [
    {
      kind: 'select',
      name: 'parentId',
      label: 'Sits under (heading)',
      hint: `Only a ${TYPE_WORD[account.type]?.toLowerCase() ?? ''} account can be the heading. Moving it changes no figure.`,
      options: [
        { value: 'NONE', label: '— Top level, no heading —' },
        ...headings.filter((h) => h.type === account.type).map((h) => ({ value: h.value, label: h.label })),
      ],
    },
  ];
  if (!account.isSystem && !account.hasPostings) {
    fields.push({
      kind: 'select',
      name: 'type',
      label: 'Account type',
      required: true,
      hint: 'Nothing is posted to this account yet, so its type can still be changed.',
      options: TYPE_OPTIONS,
    });
  } else {
    fields.push({
      kind: 'section',
      title: `Account type: ${TYPE_WORD[account.type] ?? account.type} — fixed`,
      description: account.isSystem
        ? 'A system account keeps its type: posting depends on it.'
        : 'Entries are already posted to this account, so its type cannot change — that would move posted amounts between the balance sheet and the profit and loss. To reclassify, open a new account of the right type and move the balance with a journal voucher.',
    });
  }
  return fields;
}

const EDIT_FIELDS: FieldSpec[] = [
  { kind: 'text', name: 'name', label: 'Account name', required: true },
  {
    kind: 'select',
    name: 'reportGroup',
    label: 'Statement group',
    required: true,
    options: STATEMENT_GROUP_OPTIONS,
  },
];

const SYSTEM_EDIT_FIELDS: FieldSpec[] = [
  { kind: 'text', name: 'name', label: 'Account name', required: true },
  {
    kind: 'select',
    name: 'reportGroup',
    label: 'Statement group',
    required: true,
    options: STATEMENT_GROUP_OPTIONS,
  },
];

export function AccountRowActions({
  account,
  localCurrency,
  defaultLocalRate,
  headings = [],
}: {
  account: ChartRowAccount;
  headings?: Array<{ value: string; label: string; type: string }>;
  localCurrency: string;
  defaultLocalRate: string;
}) {
  const router = useRouter();
  const [editOpen, setEditOpen] = React.useState(false);
  const [openingOpen, setOpeningOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const openingFields: FieldSpec[] = [
    { kind: 'money', name: 'amount', label: 'Opening amount', required: true, currency: localCurrency },
    { kind: 'date', name: 'asOf', label: 'As of', required: true },
    {
      kind: 'select',
      name: 'currency',
      label: 'Currency',
      required: true,
      options: currencyOptions(localCurrency, {
        keep: account.cashBank?.currency ?? account.currency,
        short: true,
      }),
    },
    { kind: 'text', name: 'rateToUsd', label: 'Rate to USD', required: true, hint: 'Units of this currency per 1 USD.' },
    { kind: 'text', name: 'rateLocalPerUsd', label: `Rate to ${localCurrency}`, required: true },
  ];

  /*
   * The confirmation is the shared dialog now, not window.confirm: a browser
   * prompt cannot say what deactivating actually does, and it looked like a
   * different application every time it appeared.
   */
  async function deactivate(): Promise<{ ok: boolean; error?: string }> {
    if (account.isSystem) return { ok: false, error: 'A system account cannot be deactivated.' };
    setBusy(true);
    const result = await safely(deactivateLedgerAccountAction(account.id));
    setBusy(false);
    if (!result?.ok) {
      return { ok: false, error: result && 'error' in result ? result.error : 'Could not deactivate this account.' };
    }
    router.refresh();
    return { ok: true };
  }

  async function reactivate() {
    setBusy(true);
    const result = await safely(reactivateLedgerAccountAction(account.id));
    setBusy(false);
    if (!result?.ok) {
      toast.error(result && 'error' in result ? result.error : 'Could not reactivate this account.');
      return;
    }
    toast.success(result.message);
    router.refresh();
  }

  const canOpen =
    account.status === 'ACTIVE' &&
    account.subledgerType !== 'CUSTOMER' &&
    account.subledgerType !== 'VENDOR' &&
    account.subledgerType !== 'AGENT';

  return (
    <div data-print="hide">
      <RowActions
        actions={[
          { label: 'Ledger', href: ledgerHref(account.id, account.cashBank?.currency ?? account.currency), icon: BookOpen },
          { label: 'Edit', icon: Pencil, onSelect: () => setEditOpen(true) },
          { label: 'Opening balance', icon: Scale, show: canOpen, onSelect: () => setOpeningOpen(true) },
          {
            label: 'Reactivate',
            icon: Undo2,
            show: account.status === 'INACTIVE',
            disabled: busy,
            onSelect: reactivate,
          },
        ]}
        destructive={
          account.status === 'INACTIVE' || account.isSystem || account.cashBank
            ? undefined
            : {
                // Not a financial document: no reversal, and the journals
                // that already name it keep naming it.
                status: 'ACTIVE',
                noun: 'account',
                cancelLabel: 'Deactivate',
                description:
                  'The account stops appearing when a journal is coded. Every entry already posted to it keeps it, and its balance stays on the statements. It can be reactivated at any time.',
                run: async () => deactivate(),
              }
        }
      />

      <MasterFormSheet
        open={editOpen}
        onOpenChange={setEditOpen}
        title={account.isSystem ? 'Rename account' : 'Edit account'}
        description={
          account.isSystem
            ? 'A built-in account can be renamed, put under a heading and moved on the statements.'
            : 'Rename it, put it under a heading, or move it on the statements.'
        }
        fields={[...(account.isSystem ? SYSTEM_EDIT_FIELDS : EDIT_FIELDS), ...structureFields(account, headings)]}
        defaults={{
          code: account.code,
          name: account.name,
          reportGroup: account.reportGroup ?? STATEMENT_GROUP_OPTIONS[0].value,
          parentId: account.parentId ?? 'NONE',
          type: account.type,
        }}
        action={saveLedgerAccountAction.bind(null, account.id)}
        submitLabel="Save"
      />

      <MasterFormSheet
        open={openingOpen}
        onOpenChange={setOpeningOpen}
        title={`Opening balance — ${account.name}`}
        description={
          account.cashBank
            ? 'This updates the cash or bank opening. It is not a journal.'
            : 'Posted against Opening Balance Equity so the trial balance still balances. Posting again replaces an opening already posted.'
        }
        fields={openingFields}
        defaults={{
          asOf: todayInputValue(),
          currency: localCurrency,
          rateToUsd: localCurrency === 'USD' ? '1' : defaultLocalRate,
          rateLocalPerUsd: defaultLocalRate,
        }}
        action={postLedgerOpeningAction.bind(null, account.id)}
        submitLabel="Post opening"
      />
    </div>
  );
}
