import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getChartOfAccounts, ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';
import { transaction } from '@/lib/db';
import { ledgerHref, resolveLedgerViewCurrency } from '@/lib/ledger-currency';
import { getFormRateDefaults } from '@/lib/services/exchange-rate';
import { formatMoney } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Callout } from '@/components/ui/feedback';
import { AddLedgerAccountButton } from '@/app/(app)/accounting/chart/add-account-button';
import { AccountRowActions } from '@/app/(app)/accounting/chart/account-row-actions';
import { PrintButton } from '@/components/shared/print-button';
import { ReportShareButton } from '@/components/share/report-share-button';
import { PrintHeader } from '@/components/shared/print-header';

export const metadata: Metadata = { title: 'Chart of Accounts' };
export const dynamic = 'force-dynamic';

function typeLabel(type: string) {
  return type.replaceAll('_', ' ').toLowerCase();
}

function cashBankLabel(accountType: string) {
  if (accountType === 'CASH') return 'Cash in Hand';
  if (accountType === 'PETTY_CASH') return 'Petty cash';
  return 'Bank';
}

export default async function ChartOfAccountsPage() {
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_VIEW);
  const canPost = can(user, PERMISSIONS.ACCOUNTING_POST);
  /*
   * Bring in any standard head this company predates — prepayments, fixed
   * assets, share capital. It adds what is missing by code and touches
   * nothing that exists, including heads an administrator has deactivated,
   * so a company provisioned last year has the same chart as one opened
   * today without anybody running a script.
   */
  await transaction((tx) => ensureChartOfAccounts(tx, user.activeCompany.id));
  const [{ sections, localCurrency }, rates] = await Promise.all([
    getChartOfAccounts(user.activeCompany.id, user.activeCompany.localCurrency),
    getFormRateDefaults(user.activeCompany.id),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Chart of Accounts"
        description="Every ledger head this company posts to — cash, banks, receivables, payables, inventory, sales, cost of sales and expenses."
        breadcrumbs={[{ label: 'Accounting' }, { label: 'Chart of Accounts' }]}
        actions={
          <>
            <PrintButton />
            <ReportShareButton report="chart-of-accounts" />
            {canPost ? <AddLedgerAccountButton /> : null}
          </>
        }
      />
      <PrintHeader
        title="Chart of Accounts"
        companyName={user.activeCompany.name} currency={user.activeCompany.localCurrency}
        country={user.activeCompany.country}
      />

      <Callout tone="info" title="Posting is automatic for ordinary trade">
        A sales invoice writes receivable, sales, inventory and cost of goods sold. A customer receipt writes cash or
        bank and the customer ledger. Use a journal voucher only for adjustments, transfers and accountant entries.
        Cash and bank accounts are opened under{' '}
        <Link href="/finance/cash-bank" className="font-medium text-forest-800 hover:underline">
          Cash &amp; Bank
        </Link>
        . Customer, supplier and agent openings belong on those ledgers, not on the control account.
      </Callout>

      {sections.map((section) => (
        <Card key={section.key}>
          <CardHeader>
            <CardTitle>{section.title}</CardTitle>
            <CardDescription>{section.hint}</CardDescription>
          </CardHeader>
          <CardContent className="px-0 pb-0">
            <TableWrap className="rounded-none border-0 border-t">
              <Table>
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH>Account</TH>
                    <TH>Type</TH>
                    <TH>Currency</TH>
                    <TH>Status</TH>
                    <TH numeric>Debit</TH>
                    <TH numeric>Credit</TH>
                    <TH numeric>Balance</TH>
                    <TH className="text-right print:hidden">Actions</TH>
                  </TR>
                </THead>
                <TBody>
                  {section.accounts.map((account) => (
                    <TR key={account.id} className={account.status === 'INACTIVE' ? 'opacity-60' : undefined}>
                      <TD>
                        <Link
                          href={ledgerHref(
                            account.id,
                            resolveLedgerViewCurrency({
                              accountCurrency: account.currency,
                              cashBankCurrency: account.cashBank?.currency,
                              companyCurrency: localCurrency,
                            }),
                          )}
                          className="font-medium text-forest-800 hover:text-gold-700"
                        >
                          {account.name}
                        </Link>
                        <span className="mt-0.5 flex flex-wrap gap-1">
                          {account.cashBank ? (
                            <Badge tone="info">
                              {cashBankLabel(account.cashBank.accountType)} · {account.cashBank.currency}
                            </Badge>
                          ) : null}
                          {account.systemKey ? <Badge tone="neutral">System</Badge> : null}
                          {account.parentName ? <Badge tone="neutral">Under {account.parentName}</Badge> : null}
                          {account.status === 'INACTIVE' ? <Badge tone="neutral">Inactive</Badge> : null}
                        </span>
                      </TD>
                      <TD className="text-xs capitalize text-ink-muted">{typeLabel(account.type)}</TD>
                      <TD className="text-xs">
                        {account.currency ?? account.cashBank?.currency ?? (
                          <span className="text-ink-subtle" title="Carries several currencies">
                            any
                          </span>
                        )}
                      </TD>
                      <TD>
                        <Badge tone={account.status === 'INACTIVE' ? 'neutral' : 'success'}>
                          {account.status === 'INACTIVE' ? 'Inactive' : 'Active'}
                        </Badge>
                      </TD>
                      <TD numeric className="text-ink-muted">
                        {account.debitLocal.greaterThan(0) ? formatMoney(account.debitLocal, localCurrency) : '—'}
                      </TD>
                      <TD numeric className="text-ink-muted">
                        {account.creditLocal.greaterThan(0) ? formatMoney(account.creditLocal, localCurrency) : '—'}
                      </TD>
                      <TD numeric>
                        {/* The books' own currency first; the USD equivalent under it, each line at its own rate. */}
                        <span className="tnum block">{formatMoney(account.balanceLocal, localCurrency)}</span>
                        {localCurrency === 'USD' ? null : (
                          <span className="tnum block text-[11px] text-ink-subtle" title="USD equivalent: each transaction at its own rate">
                            ≈ {formatMoney(account.balanceUsd, 'USD')}
                          </span>
                        )}
                      </TD>
                      <TD className="text-right print:hidden">
                        {canPost ? (
                          <AccountRowActions
                            account={{
                              id: account.id,
                              code: account.code,
                              name: account.name,
                              type: account.type,
                              reportGroup: account.reportGroup,
                              isSystem: account.isSystem,
                              status: account.status,
                              subledgerType: account.subledgerType,
                              currency: account.currency,
                              cashBank: account.cashBank
                                ? { id: account.cashBank.id, currency: account.cashBank.currency }
                                : null,
                              parentId: account.parentId,
                              hasPostings: !account.debitUsd.isZero() || !account.creditUsd.isZero() || !account.debitLocal.isZero() || !account.creditLocal.isZero(),
                            }}
                            headings={sections
                              .flatMap((s) => s.accounts)
                              .filter((a) => a.id !== account.id && a.status === 'ACTIVE')
                              .map((a) => ({ value: a.id, label: a.name, type: a.type }))}
                            localCurrency={localCurrency}
                            defaultLocalRate={rates.local}
                          />
                        ) : (
                          // Read-only users still get the one action that
                          // matters from a chart: opening the ledger.
                          <Link
                            href={ledgerHref(
                              account.id,
                              resolveLedgerViewCurrency({
                                accountCurrency: account.currency,
                                cashBankCurrency: account.cashBank?.currency,
                                companyCurrency: localCurrency,
                              }),
                            )}
                            className="text-xs font-medium text-forest-800 hover:text-gold-700"
                          >
                            Ledger
                          </Link>
                        )}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
