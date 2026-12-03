import * as React from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { getAgentPositions } from '@/lib/services/agent-ledger';
import { getAgentStatement, AGENT_EVENT_FILTERS, isAgentEventFilter } from '@/lib/services/agent-statement';
import { shortDocumentNumber } from '@/lib/short-number';
import { equivalentText } from '@/lib/dual-currency';
import { LedgerReport, type LedgerReportRow } from '@/components/ledger/ledger-report';
import { getLedgerPrefs } from '@/lib/services/ledger-prefs';
import { dec, toMoney, type Decimal } from '@/lib/money';
import type { LedgerColumnKey } from '@/lib/ledger-columns';
import { windowLedger } from '@/lib/ledger-window';

const AGENT_LEDGER_COLUMNS: LedgerColumnKey[] = ['reference', 'jv', 'type', 'shipment', 'invoice', 'party', 'status', 'createdBy'];
import Link from 'next/link';
import { getFormRateDefaults } from '@/lib/services/exchange-rate';
import { formatMoney } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { PrintButton } from '@/components/shared/print-button';
import { PrintHeader } from '@/components/shared/print-header';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Callout } from '@/components/ui/feedback';
import { AgentSettlementActions } from '@/app/(app)/agents/[id]/settlement-actions';
import { AgentOffsetAction } from '@/app/(app)/agents/[id]/offset-action';
import { JournalSourceActions } from '@/components/shared/journal-source-actions';
import { assertAgentVisible } from '@/lib/auth/scope';

export const metadata: Metadata = { title: 'Agent Ledger' };
export const dynamic = 'force-dynamic';

/**
 * One agent's ledger, in the company's own currency.
 *
 * Everything the agent does with the company's money in one statement —
 * collections, cheques, settlements, commission, loans both ways and
 * journals — with each balance still shown separately above it, because the
 * accounts behind them are different: money the agent holds is an asset,
 * commission and a loan from them are liabilities.
 */
export default async function AgentLedgerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; from?: string; to?: string }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const filter = isAgentEventFilter(query.tab) ? query.tab : 'ALL';
  const user = await requirePageAccess(PERMISSIONS.AGENTS_VIEW);
  assertAgentVisible(user, id);
  const companyId = user.activeCompany.id;

  const agent = await prisma.agent.findFirst({
    where: { id, companyId },
    select: { id: true, agentCode: true, agentName: true, contactPerson: true, phone: true, commissionPct: true },
  });
  if (!agent) notFound();

  const [positions, statement, accounts, rates, asCustomer] = await Promise.all([
    getAgentPositions(companyId, id),
    getAgentStatement({ companyId, agentId: id }),
    prisma.cashBankAccount.findMany({
      where: { companyId, status: 'ACTIVE' },
      orderBy: [{ accountType: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, code: true, currency: true },
    }),
    getFormRateDefaults(companyId),
    // The same man's customer record, where he also buys for himself.
    prisma.customer.findFirst({
      where: { companyId, agentId: id },
      select: { id: true, customerName: true },
    }),
  ]);

  const position = positions[0];
  const ledger = statement;
  const firstName = agent.agentName.split(/\s+/)[0] ?? agent.agentName;
  const localCode = user.activeCompany.localCurrency;
  const sum = (values: Decimal[]) => values.reduce((t, v) => t.plus(v), dec(0));
  // One line per business event, in the shared ledger layout: Debit and Credit
  // are the lines on his own balances, in the company's currency, and the
  // Balance runs over all of them — Dr when he owes FID, Cr when FID owes him.
  const canDeleteEntries = can(user, PERMISSIONS.ACCOUNTING_POST);
  const rows: LedgerReportRow[] = statement.events.map((e) => ({
    key: e.journalEntryId,
    date: e.date.toISOString().slice(0, 10),
    reference: e.documentNumber ?? e.journalNumber,
    referenceHref: e.sourceHref,
    jv: e.journalNumber,
    type: e.typeLabel,
    memo: e.memo ?? e.typeLabel,
    memoNote: e.memo ? e.typeLabel : null,
    shipment: e.shipment ? { label: e.shipment.reference, href: `/shipments/${e.shipment.id}` } : null,
    invoices: e.documents.map((d) => ({ label: shortDocumentNumber(d.number), href: `/sales/${d.id}` })),
    party: e.customerName,
    status: e.status || null,
    createdBy: e.createdBy,
    tags: e.filters,
    debit: (e.columns?.debitLocal ?? toMoney(sum(e.lines.map((l) => l.debitLocal)))).toString(),
    credit: (e.columns?.creditLocal ?? toMoney(sum(e.lines.map((l) => l.creditLocal)))).toString(),
    balance: e.runningNetLocal.toString(),
    // View, edit at the source, and delete — the same as on every other ledger.
    actions: (
      <JournalSourceActions
        sourceType={e.sourceType}
        sourceId={e.sourceId}
        entryNumber={e.journalNumber}
        journalEntryId={e.journalEntryId}
        canDelete={canDeleteEntries}
        isReversal={e.sourceType === 'REVERSAL'}
      />
    ),
    // The amount as it was entered, with the dollar figure only as an equivalent.
    facts: [
      { label: 'Amount', value: formatMoney(e.amount, e.currency) },
      ...(() => {
        const eq = equivalentText({
          amount: e.amount,
          currency: e.currency,
          localCurrency: localCode,
          amountLocal: e.currency === localCode ? null : e.amountLocal,
          rateLocalPerUsd:
            e.lines[0]?.debitLocal.plus(e.lines[0].creditLocal).isZero() || e.lines[0]?.usd.isZero()
              ? null
              : e.lines[0].debitLocal.plus(e.lines[0].creditLocal).dividedBy(e.lines[0].usd),
        });
        return eq ? [{ label: 'Equivalent', value: eq.text }] : [];
      })(),
    ],
    details: (
      <div className="space-y-2">
        <table className="ledger-grid w-full text-xs">
          <thead>
            <tr>
              <th>Account</th>
              <th>Which balance</th>
              <th className="text-right">Debit</th>
              <th className="text-right">Credit</th>
              <th className="text-right">Debit {localCode}</th>
              <th className="text-right">Credit {localCode}</th>
              <th className="text-right">FX</th>
            </tr>
          </thead>
          <tbody>
            {e.lines.map((l, i) => (
              <tr key={i}>
                <td>{l.accountName}</td>
                <td>{l.accountKind}</td>
                <td className="tnum text-right">{l.debit.greaterThan(0) ? formatMoney(l.debit, l.currency) : '—'}</td>
                <td className="tnum text-right">{l.credit.greaterThan(0) ? formatMoney(l.credit, l.currency) : '—'}</td>
                <td className="tnum text-right">{l.debitLocal.greaterThan(0) ? formatMoney(l.debitLocal, localCode) : '—'}</td>
                <td className="tnum text-right">{l.creditLocal.greaterThan(0) ? formatMoney(l.creditLocal, localCode) : '—'}</td>
                <td className="tnum text-right">
                  {l.currency !== localCode && l.debit.plus(l.credit).greaterThan(0)
                    ? l.debitLocal.plus(l.creditLocal).dividedBy(l.debit.plus(l.credit)).toFixed(4)
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-ink-subtle">
          Only the lines on {firstName}&rsquo;s own balances are shown; the other side of the entry (cash, bank, stock, costs) is
          on the journal{e.sourceHref ? (
            <>
              {' '}·{' '}
              <Link href={e.sourceHref} className="text-forest-800 hover:text-gold-700">
                Open {e.documentNumber ?? e.journalNumber}
              </Link>
            </>
          ) : null}
          .
        </p>
      </div>
    ),
  }));
  const ledgerPrefs = await getLedgerPrefs(user.id, 'agent', AGENT_LEDGER_COLUMNS);
  // The dates asked for, and only the latest entries of them, travel to the browser.
  const sent = windowLedger(rows, '0', { from: query.from, to: query.to });
  const local = user.activeCompany.localCurrency;
  const canSettle = can(user, PERMISSIONS.RECEIPTS_POST);

  return (
    <div className="space-y-6">
      <PageHeader
        title={agent.agentName}
        description={
          [agent.contactPerson, agent.phone].filter(Boolean).join(' · ') || undefined
        }
        meta={
          asCustomer ? (
            <Link
              href={`/customers/${asCustomer.id}`}
              className="text-xs font-medium text-forest-800 hover:text-gold-700"
              data-testid="agent-as-customer"
            >
              Also a customer — the coffee he buys for himself is on this page too
            </Link>
          ) : undefined
        }
        breadcrumbs={[{ label: 'Contacts' }, { label: 'Agents', href: '/agents' }, { label: agent.agentName }]}
        actions={
          <>
            {canSettle ? (
              <AgentSettlementActions
                agentId={agent.id}
                agentName={agent.agentName}
                accounts={accounts}
                localCurrency={local}
                defaultLocalRate={rates.local}
                holdingUsd={position?.holdingUsd.toString() ?? '0'}
                holdingLocal={ledger.summary.holdingLocal.toString()}
                commissionPayableUsd={position?.commissionPayableUsd.toString() ?? '0'}
                commissionLocal={ledger.summary.commissionLocal.toString()}
              />
            ) : null}
            {can(user, PERMISSIONS.ACCOUNTING_POST) ? (
              <AgentOffsetAction
                agentId={agent.id}
                agentName={agent.agentName}
                localCurrency={local}
                holdingLocal={ledger.summary.holdingLocal.toString()}
                loanFromAgentLocal={ledger.summary.loanFromAgentLocal.toString()}
              />
            ) : null}
            {can(user, PERMISSIONS.ACCOUNTING_POST) ? (
              <Button asChild variant="outline" size="sm">
                <Link href={`/finance/loans/new?agent=${agent.id}`}>Loan with this agent</Link>
              </Button>
            ) : null}
            <PrintButton />
          </>
        }
      />
      <PrintHeader
        title={`Agent ledger — ${agent.agentName}`}
        companyName={user.activeCompany.name} currency={user.activeCompany.localCurrency}
        country={user.activeCompany.country}
      />

      {/* Everything with him in one table, each line under his name, every
          figure opening the entries behind it. Each balance stays in its own
          account; nothing here sets one against another. */}
      <Card data-testid="agent-summary">
        <CardHeader>
          <CardTitle>{agent.agentName} — total</CardTitle>
          <CardDescription>Everything FID has with {agent.agentName}, as one total.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="tnum text-2xl font-semibold text-ink" data-testid="agent-summary-net">
            {formatMoney(ledger.relationship.netLocal.abs(), local)}
            <span className="ml-2 text-sm font-medium text-ink-muted">
              {ledger.relationship.netLocal.isZero()
                ? 'nothing outstanding'
                : ledger.relationship.netLocal.isPositive()
                  ? `${agent.agentName} owes FID`
                  : `FID owes ${agent.agentName}`}
            </span>
          </p>
          <details className="text-sm">
            <summary className="cursor-pointer text-xs font-medium text-forest-800 hover:text-gold-700">
              Show what makes this total
            </summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full border-collapse [&_td]:border [&_td]:border-line [&_td]:px-3 [&_td]:py-2 [&_th]:border [&_th]:border-line [&_th]:px-3 [&_th]:py-2">
                <thead className="bg-paper text-xs text-ink-muted">
                  <tr>
                    <th className="text-left font-medium">Balance</th>
                    <th className="text-right font-medium">{agent.agentName} owes FID</th>
                    <th className="text-right font-medium">FID owes {agent.agentName}</th>
                  </tr>
                </thead>
                <tbody>
                  {SUMMARY_ORDER.map((key) => ({ key, part: ledger.relationship.parts.find((p) => p.key === key) }))
                    .filter(({ part }) => part && part.direction !== 'NIL')
                    .map(({ key, part }) => (
                      <tr key={key}>
                        <td>
                          <Link href={`/agents/${agent.id}?tab=${PART_TAB[key]}`} className="text-forest-800 hover:text-gold-700 hover:underline">
                            {SUMMARY_LABEL[key](agent.agentName)}
                          </Link>
                        </td>
                        <td className="tnum text-right">{part!.balanceLocal.isPositive() ? formatMoney(part!.balanceLocal, local) : '—'}</td>
                        <td className="tnum text-right">{part!.balanceLocal.isNegative() ? formatMoney(part!.balanceLocal.abs(), local) : '—'}</td>
                      </tr>
                    ))}
                </tbody>
                <tfoot className="font-semibold">
                  <tr>
                    <td>Total</td>
                    <td className="tnum text-right">{formatMoney(ledger.relationship.owesFidLocal, local)}</td>
                    <td className="tnum text-right">{formatMoney(ledger.relationship.fidOwesLocal, local)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </details>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-3" data-print-drop data-testid="agent-position">
        {ledger.relationship.owesFidLocal.isZero() ? null : (
        <Card>
          <CardHeader>
            <CardTitle>Receivable from {firstName}</CardTitle>
            <CardDescription>Customer collections he holds, loans to him and his own purchases.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <p className="tnum text-2xl font-semibold text-ink" data-testid="agent-owes-fid">
              {formatMoney(ledger.relationship.owesFidLocal, local)}
            </p>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs">
              {ledger.relationship.parts.filter((p) => p.direction === 'OWES_FID').length === 0 ? (
                <dt className="col-span-2 text-ink-subtle">Nothing</dt>
              ) : (
                ledger.relationship.parts
                  .filter((p) => p.direction === 'OWES_FID')
                  .map((p) => (
                    <React.Fragment key={p.key}>
                      <dt className="text-ink-muted">
                        <Link href={`/agents/${agent.id}?tab=${PART_TAB[p.key]}`} className="hover:text-gold-700 hover:underline">
                          {partLabel(p)}
                        </Link>
                      </dt>
                      <dd className="tnum text-right">{formatMoney(p.balanceLocal, local)} Dr</dd>
                    </React.Fragment>
                  ))
              )}
            </dl>
          </CardContent>
        </Card>
        )}
        {ledger.relationship.fidOwesLocal.isZero() ? null : (
        <Card>
          <CardHeader>
            <CardTitle>Payable to {firstName}</CardTitle>
            <CardDescription>Commission due, loans from him and money he advanced.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <p className="tnum text-2xl font-semibold text-ink" data-testid="agent-fid-owes">
              {formatMoney(ledger.relationship.fidOwesLocal, local)}
            </p>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs">
              {ledger.relationship.parts
                .filter((p) => p.direction === 'FID_OWES')
                .map((p) => (
                  <React.Fragment key={p.key}>
                    <dt className="text-ink-muted">
                      <Link href={`/agents/${agent.id}?tab=${PART_TAB[p.key]}`} className="hover:text-gold-700 hover:underline">
                        {partLabel(p)}
                      </Link>
                    </dt>
                    <dd className="tnum text-right">{formatMoney(p.balanceLocal.abs(), local)} Cr</dd>
                  </React.Fragment>
                ))}
              {ledger.summary.unpaidExpensesLocal.greaterThan(0) ? (
                <>
                  <dt className="text-ink-muted">of which unpaid expenses</dt>
                  <dd className="tnum text-right">{formatMoney(ledger.summary.unpaidExpensesLocal, local)}</dd>
                </>
              ) : null}
              {ledger.relationship.parts.filter((p) => p.direction === 'FID_OWES').length === 0 ? (
                <dt className="col-span-2 text-ink-subtle">Nothing</dt>
              ) : null}
            </dl>
          </CardContent>
        </Card>
        )}
        <Card>
          <CardHeader>
            <CardTitle>Net position — as on the ledger below</CardTitle>
            <CardDescription>The two sides together: the ledger&rsquo;s closing balance. A view only; nothing is set off by it.</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="tnum text-2xl font-semibold text-ink" data-testid="agent-net-balance">
              {formatMoney(ledger.relationship.netLocal.abs(), local)}
              {ledger.relationship.netLocal.isZero() ? '' : ledger.relationship.netLocal.isPositive() ? ' Dr' : ' Cr'}
            </p>
            <p className="text-xs text-ink-muted">
              {ledger.summary.netLocal.isZero()
                ? 'Nothing outstanding either way'
                : ledger.summary.netLocal.isPositive()
                  ? `Net receivable from ${firstName}`
                  : `Net payable to ${firstName}`}
            </p>
          </CardContent>
        </Card>
      </div>

      <Callout
        tone={ledger.summary.netLocal.isZero() ? 'info' : ledger.summary.netLocal.isPositive() ? 'warning' : 'info'}
        title={
          ledger.summary.netLocal.isZero()
            ? 'Nothing outstanding either way'
            : ledger.summary.netLocal.isPositive()
              ? `Receivable from ${agent.agentName}: ${formatMoney(ledger.summary.netLocal, local)}`
              : `Payable to ${agent.agentName}: ${formatMoney(ledger.summary.netLocal.abs(), local)}`
        }
      >
        Kept in {local}, the currency the agent is paid and owed in. Equivalent{' '}
        {formatMoney(ledger.summary.netUsd.abs(), 'USD')} at the rate of each day. The balances above stay in their own
        accounts on the balance sheet — this is one view of all of them, and nothing is set against anything else until
        someone asks for it.
      </Callout>

      <Card>
        <CardHeader>
          <CardTitle>{agent.agentName} — agent ledger</CardTitle>
          <CardDescription>
            Every business event with {firstName}, oldest first — collections, commission, loans, settlements, set-offs,
            shipment costs and journals — one line each, from the entries tagged to him. Debit and Credit are the lines on
            his balances; the Balance runs over all of them — Dr is receivable from him, Cr is payable to him.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div data-testid="agent-ledger">
            <LedgerReport
              report="agent"
              title="Agent ledger"
              subject={agent.agentName}
              currency={localCode}
              balanceSide="debit"
              opening={sent.opening}
              rows={sent.rows}
              window={sent.window}
              available={AGENT_LEDGER_COLUMNS}
              initialPrefs={ledgerPrefs}
              companyName={user.activeCompany.name}
              quickFilters={Object.entries(AGENT_EVENT_FILTERS).map(([key, label]) => ({ key, label }))}
              initialQuickFilter={filter}
              emptyText="A collection, a commission, a settlement or a loan with this agent will appear here."
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/** Each balance opens the ledger below at the entries that made it. */
const PART_TAB: Record<string, string> = {
  holding: 'COLLECTIONS',
  loanTo: 'LOANS',
  loanFrom: 'LOANS',
  commission: 'COMMISSION',
  trade: 'ALL',
  other: 'JOURNALS',
};

/**
 * The balance's name, said the way it actually falls. A "loan from" account
 * in debit is not money he lent: more was paid out of it than he lent. A
 * collections account in credit is not money he holds: he has handed over or
 * paid out more than he collected. The accounts are not touched; only the
 * words follow the side the balance is on.
 */
function partLabel(p: { key: string; account: string; direction: string }): string {
  if (p.key === 'loanFrom' && p.direction === 'OWES_FID') return 'Loan account — more paid out than he lent';
  if (p.key === 'loanTo' && p.direction === 'FID_OWES') return 'Loan account — he repaid more than he borrowed';
  if (p.key === 'holding' && p.direction === 'FID_OWES') return 'Customer collections — he paid or handed over more than he collected';
  if (p.key === 'commission' && p.direction === 'OWES_FID') return 'Commission — paid more than was due';
  return p.account;
}

/** The summary's lines, in the order the owner reads them. */
const SUMMARY_ORDER = ['holding', 'loanTo', 'loanFrom', 'commission', 'trade', 'other'] as const;

const SUMMARY_LABEL: Record<(typeof SUMMARY_ORDER)[number], (name: string) => string> = {
  holding: (n) => `Customer money collected by ${n}`,
  loanTo: (n) => `Loans given to ${n}`,
  loanFrom: (n) => `Loan account — ${n}`,
  commission: (n) => `Commission due to ${n}`,
  trade: (n) => `Coffee ${n} bought for himself`,
  other: (n) => `Other entries with ${n}`,
};
