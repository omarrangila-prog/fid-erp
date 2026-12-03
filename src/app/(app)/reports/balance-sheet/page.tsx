import type { Metadata } from 'next';
import { getReportUsdRate, reportUsd } from '@/lib/services/management-fx';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getBalanceSheet, type BalanceSheetLine } from '@/lib/services/reports';
import { BALANCE_SHEET_GROUPS } from '@/lib/balance-sheet-groups';
import { AGENT_ROW_PREFIX, agentNettedBalanceSheet, getAgentNetting } from '@/lib/services/agent-position';
import { formatMoney, formatDate, companyToday, dayParam } from '@/lib/format';
import { Decimal, dec } from '@/lib/money';
import { PageHeader } from '@/components/shared/page-header';
import { AsOfPicker } from '@/components/shared/date-range';
import { Card, CardContent } from '@/components/ui/card';
import { ReportShareButton } from '@/components/share/report-share-button';
import { exportHref } from '@/components/shared/excel-link';
import { ExportLinks } from '@/components/shared/export-links';
import { PrintHeader } from '@/components/shared/print-header';
import { Badge } from '@/components/ui/badge';
import {
  Statement,
  StatementControls,
  StatementHeader,
  FavouriteStar,
  type StatementCell,
  type StatementSectionData,
} from '@/components/reports/report-statement';
import { CustomizePanel } from '@/components/reports/customize-panel';

export const metadata: Metadata = { title: 'Balance Sheet' };
export const dynamic = 'force-dynamic';

type Sheet = Awaited<ReturnType<typeof getBalanceSheet>>;

/**
 * The balance sheet as an accountant lays it out: assets split into current
 * and fixed with a subtotal for each, then liabilities, then equity, and the
 * equation checked at the bottom. Optionally the same statement as at the
 * previous period's end or a year earlier, with the change beside each line.
 */
export default async function BalanceSheetPage({
  searchParams,
}: {
  searchParams: Promise<{ asOf?: string; compare?: string; zero?: string }>;
}) {
  const query = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_VIEW);
  const local = user.activeCompany.localCurrency;
  // Morocco and Pakistan: dollars at the purchase orders' average rate, as on the dashboard.
  const usdRate = await getReportUsdRate(user.activeCompany.id);

  const asOfDate = dayParam(query.asOf) ?? companyToday(user.activeCompany.timezone);
  const compare = (['previous', 'year'].includes(query.compare ?? '') ? query.compare : 'none') as 'none' | 'previous' | 'year';
  const showZero = query.zero === '1';

  // "Previous period" on a point-in-time statement is the end of the month
  // before; "previous year" is the same date a year back.
  const compareDate =
    compare === 'year'
      ? new Date(Date.UTC(asOfDate.getUTCFullYear() - 1, asOfDate.getUTCMonth(), asOfDate.getUTCDate()))
      : compare === 'previous'
        ? new Date(Date.UTC(asOfDate.getUTCFullYear(), asOfDate.getUTCMonth(), 0))
        : null;

  // Each agent's accounts on one line: what is owed between him and the company.
  const netted = async (asOf: Date) =>
    agentNettedBalanceSheet(await getBalanceSheet({ companyId: user.activeCompany.id, asOf }), await getAgentNetting(user.activeCompany.id, asOf), {
      owedToUs: BALANCE_SHEET_GROUPS.ASSET[1],
      weOwe: BALANCE_SHEET_GROUPS.LIABILITY[3],
    });
  const [sheet, before] = await Promise.all([
    netted(asOfDate),
    compareDate ? netted(compareDate) : Promise.resolve(null as Sheet | null),
  ]);
  const asOf = asOfDate.toISOString().slice(0, 10);

  // The company's own currency first — the ledgers' figures — and the USD equivalent under it, each
  // transaction at its own rate: never the other way round.
  type Pair = { local: Decimal; usd: Decimal };
  const zero: Pair = { local: new Decimal(0), usd: new Decimal(0) };
  const plus = (a: Pair, b: Pair): Pair => ({ local: a.local.plus(b.local), usd: a.usd.plus(b.usd) });
  const money = (value: Pair, muted = false): StatementCell => ({
    value: formatMoney(value.local, local),
    secondary: `≈ ${formatMoney(reportUsd(value.local, value.usd, usdRate), 'USD')}`,
    muted,
  });
  const changeCells = (now: Pair, then: Pair): StatementCell[] => {
    const delta = now.local.minus(then.local);
    const pct = then.local.isZero() ? null : delta.dividedBy(then.local.abs()).times(100);
    return [
      money(then, true),
      { value: formatMoney(delta, local), tone: delta.isNegative() ? 'negative' : delta.isZero() ? undefined : 'positive' },
      { value: pct === null ? (delta.isZero() ? '—' : 'new') : `${pct.greaterThanOrEqualTo(0) ? '+' : ''}${pct.toFixed(1)}%`, muted: true },
    ];
  };
  const columns = ['Total', ...(before ? [compare === 'year' ? 'Previous year' : 'Previous period', 'Change', '% change'] : [])];

  /** One section per sub-heading — Current assets, Fixed assets — from both dates. */
  const sectionsFor = (
    now: BalanceSheetLine[],
    then: BalanceSheetLine[] | undefined,
    groups: string[],
    keyPrefix: string,
  ): StatementSectionData[] =>
    groups
      .map((group) => {
        const ordered = new Map<string, BalanceSheetLine>();
        for (const line of now.filter((l) => l.group === group)) ordered.set(line.accountId || line.name, line);
        for (const line of then?.filter((l) => l.group === group) ?? []) if (!ordered.has(line.accountId || line.name)) ordered.set(line.accountId || line.name, line);
        const amount = (list: BalanceSheetLine[] | undefined, key: string): Pair => {
          const line = list?.find((l) => (l.accountId || l.name) === key);
          return { local: dec(line?.amountLocal ?? 0), usd: dec(line?.amountUsd ?? 0) };
        };
        // Zero in the books' currency is nothing to show, whatever crumb of USD equivalent is left.
        const isZero = (p: Pair) => p.local.isZero();
        const lines = [...ordered.entries()]
          .filter(([key]) => showZero || !isZero(amount(now, key)) || (then ? !isZero(amount(then, key)) : false))
          .map(([key, line]) => ({
            key: `${keyPrefix}-${key}`,
            label: line.displayName,
            // An agent's line is made of several accounts: it opens his page.
            href: line.accountId?.startsWith(AGENT_ROW_PREFIX)
              ? `/agents/${line.accountId.slice(AGENT_ROW_PREFIX.length)}`
              : line.accountId
                ? `/reports/general-ledger?account=${line.accountId}&to=${asOf}`
                : undefined,
            cells: [money(amount(now, key)), ...(then ? changeCells(amount(now, key), amount(then, key)) : [])],
          }));
        const totalNow = lines.reduce((a, l) => plus(a, amount(now, l.key.slice(keyPrefix.length + 1))), zero);
        const totalThen = then ? lines.reduce((a, l) => plus(a, amount(then, l.key.slice(keyPrefix.length + 1))), zero) : null;
        return {
          key: `${keyPrefix}-${group}`,
          title: group,
          lines,
          total: {
            label: `Total ${group}`,
            cells: [money(totalNow), ...(totalThen !== null ? changeCells(totalNow, totalThen) : [])],
          },
        };
      }); // a heading with nothing under it is not shown (see the statement)

  // The headings of the client's requirements document (section 4), in its order.
  const assetSections = sectionsFor(sheet.assets.lines, before?.assets.lines, [...BALANCE_SHEET_GROUPS.ASSET], 'asset');
  const liabilitySections = sectionsFor(sheet.liabilities.lines, before?.liabilities.lines, [...BALANCE_SHEET_GROUPS.LIABILITY], 'liability');
  const equitySections = sectionsFor(sheet.equity.lines, before?.equity.lines, [...BALANCE_SHEET_GROUPS.EQUITY], 'equity');
  const sections = [...assetSections, ...liabilitySections, ...equitySections];

  const totalRow = (label: string, now: Pair, then: Pair | undefined, after: string, emphasis: 'strong' | 'final') => ({
    after,
    label,
    emphasis,
    cells: [money(now), ...(then !== undefined ? changeCells(now, then) : [])],
  });
  const lastAsset = assetSections.at(-1)?.key ?? '';
  const lastLiability = liabilitySections.at(-1)?.key ?? '';
  const lastEquity = equitySections.at(-1)?.key ?? '';
  const pair = (s: { totalLocal: Decimal; totalUsd: Decimal }): Pair => ({ local: s.totalLocal, usd: s.totalUsd });
  const liabilitiesAndEquity = plus(pair(sheet.liabilities), pair(sheet.equity));

  return (
    <div className="space-y-4">
      <PageHeader
        title="Balance Sheet"
        description="What the company owns, owes and is worth, as at any date."
        breadcrumbs={[{ label: 'Reports', href: '/reports' }, { label: 'Balance Sheet' }]}
        meta={
          <Badge tone={sheet.balancesLocal && sheet.balancesUsd ? 'success' : 'danger'}>
            {sheet.balancesLocal && sheet.balancesUsd ? 'Balance check: Total Assets = Total Liabilities + Total Equity' : 'Balance check failed'}
          </Badge>
        }
        actions={
          <>
            <FavouriteStar href="/reports/balance-sheet" label="Balance Sheet" />
            <CustomizePanel report="Balance Sheet" fields={['asOf', 'compare', 'zero']} />
            <ExportLinks href={exportHref('balance-sheet', { asOf })} />
            <ReportShareButton report="balance-sheet" />
          </>
        }
      />
      <PrintHeader title="Balance Sheet" companyName={user.activeCompany.name} currency={user.activeCompany.localCurrency} country={user.activeCompany.country} />

      <div className="flex flex-wrap items-start gap-3 print:hidden">
        <AsOfPicker defaultDate={asOf} />
        <StatementControls compare={compare} showColumnsBy={false} showZero={showZero} />
      </div>

      <Card>
        <CardContent className="px-2 pb-4 pt-2 sm:px-4">
          <StatementHeader
            company={user.activeCompany.name}
            title="Balance Sheet"
            period={`As at ${formatDate(asOfDate)}`}
            meta={compareDate ? <p className="text-xs text-ink-subtle">Compared with {formatDate(compareDate)}</p> : null}
          />
          <Statement
            report="balance-sheet"
            columns={columns}
            sections={sections}
            grandTotals={[
              totalRow('Total Assets', pair(sheet.assets), before ? pair(before.assets) : undefined, lastAsset, 'strong'),
              totalRow('Total Liabilities', pair(sheet.liabilities), before ? pair(before.liabilities) : undefined, lastLiability, 'strong'),
              totalRow('Total Equity', pair(sheet.equity), before ? pair(before.equity) : undefined, lastEquity, 'strong'),
              totalRow(
                'Total Liabilities plus Total Equity',
                liabilitiesAndEquity,
                before ? plus(pair(before.liabilities), pair(before.equity)) : undefined,
                lastEquity,
                'final',
              ),
            ]}
          />
          <p className={`mt-3 px-3 text-xs ${sheet.balancesLocal ? 'text-ink-subtle' : 'font-medium text-red-700'}`} data-testid="balance-sheet-equation">
            {sheet.balancesLocal
              ? `Balance check: Total Assets ${formatMoney(sheet.assets.totalLocal, local)} = Total Liabilities ${formatMoney(sheet.liabilities.totalLocal, local)} + Total Equity ${formatMoney(sheet.equity.totalLocal, local)}. Figures in ${local}, the currency the books are kept in; ${usdRate ? `≈ USD under each is the figure ÷ the purchase orders' average rate, ${usdRate.toFixed(4)} ${local}/USD.` : '≈ USD under each is the equivalent at every transaction\'s own rate.'}`
              : `Balance check failed: Total Assets and Total Liabilities plus Total Equity differ by ${formatMoney(sheet.differenceLocal, local)}. The posting engine refuses unbalanced entries, so this points at data written outside the application.`}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
