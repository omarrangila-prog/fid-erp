import type { Metadata } from 'next';
import Link from 'next/link';
import { CheckCircle2, AlertTriangle } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getFigureCheck } from '@/lib/services/figure-check';
import { formatMoney, formatDateTime } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { PrintHeader } from '@/components/shared/print-header';
import { PoRateBox } from '@/components/shared/po-rate-box';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ExcelLink } from '@/components/shared/excel-link';
import { Callout } from '@/components/ui/feedback';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Check the Numbers' };
export const dynamic = 'force-dynamic';

/**
 * Each headline figure as every screen shows it, side by side, and the sum
 * behind it written out for a calculator (client, 16 Dec). Read-only.
 */
export default async function CheckNumbersPage() {
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_VIEW);
  const companyId = user.activeCompany.id;
  const result = await getFigureCheck(companyId);
  const local = result.localCurrency;
  const failing = result.figures.filter((f) => !f.agrees);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Check the Numbers"
        description="Every main figure as each screen shows it, side by side, with the sum behind it written out so you can add it up on a calculator."
        breadcrumbs={[{ label: 'Reports', href: '/reports' }, { label: 'Check the Numbers' }]}
        meta={
          <Badge tone={result.allAgree ? 'success' : 'danger'} data-testid="check-numbers-status">
            {result.allAgree ? 'Every screen agrees' : `${failing.length} figure${failing.length === 1 ? '' : 's'} differ between screens`}
          </Badge>
        }
        actions={
          can(user, PERMISSIONS.REPORTS_EXPORT) ? <ExcelLink href="/api/export/audit-workbook" label="Audit Excel (with formulas)" /> : null
        }
      />
      <PrintHeader title="Check the Numbers" companyName={user.activeCompany.name} currency={local} country={user.activeCompany.country} />

      {result.allAgree ? (
        <Callout tone="info" title="Every screen shows the same figures">
          Checked {formatDateTime(result.checkedAt)}, since the books started. Each value below is read from the very calculation that screen uses — nothing is
          copied — so if two screens ever disagreed, it would show here in red.
        </Callout>
      ) : (
        <Callout tone="danger" title="Some screens disagree">
          {failing.map((f) => f.label).join(', ')}: the screens in red show a different figure. Open them below to see which and by how much.
        </Callout>
      )}

      <PoRateBox companyId={companyId} />

      <nav className="flex flex-wrap gap-2 text-xs print:hidden">
        {result.figures.map((f) => (
          <a key={f.key} href={`#${f.key}`} className={cn('rounded-full border px-3 py-1 font-medium', f.agrees ? 'border-line text-forest-800 hover:bg-forest-50' : 'border-red-300 bg-red-50 text-red-700')}>
            {f.agrees ? '✓' : '✗'} {f.label}
          </a>
        ))}
      </nav>

      {result.figures.map((f) => (
        <Card key={f.key} id={f.key} className="scroll-mt-20" data-testid={`check-${f.key}`}>
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="flex items-center gap-2">
                  {f.agrees ? <CheckCircle2 className="size-5 text-emerald-600" /> : <AlertTriangle className="size-5 text-red-600" />}
                  {f.label}
                </CardTitle>
                <CardDescription>{f.meaning}</CardDescription>
              </div>
              <div className="text-right">
                <p className="tnum text-xl font-semibold text-ink" data-testid={`check-${f.key}-local`}>{formatMoney(f.local, local)}</p>
                {f.usd ? <p className="tnum text-xs text-ink-subtle">≈ {formatMoney(f.usd, 'USD')}</p> : null}
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="rounded-md border border-gold-300 bg-gold-50/50 px-3 py-2">
              <p className="text-xs font-semibold text-ink">How it is worked out</p>
              <ol className="tnum mt-1 space-y-0.5 text-sm text-ink">
                {f.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </div>

            <div>
              <p className="mb-1 text-xs font-semibold text-ink">The same figure on each screen</p>
              <table className="tnum w-full text-sm">
                <tbody>
                  {f.screens.map((s) => {
                    const gap = s.local.minus(f.local);
                    const same = gap.abs().lessThan('0.01');
                    return (
                      <tr key={s.screen} className={cn('border-b border-line/60', same ? '' : 'bg-red-50 text-red-700')}>
                        <td className="py-1.5 pr-3">
                          <Link href={s.href} className="hover:text-gold-700 hover:underline">
                            {s.screen}
                          </Link>
                        </td>
                        <td className="py-1.5 text-right">{formatMoney(s.local, local)}</td>
                        <td className="w-40 py-1.5 pl-3 text-right text-xs">{same ? <span className="text-emerald-700">✓ same</span> : `differs by ${formatMoney(gap, local)}`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <details className="rounded-md border border-line">
              <summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-ink">{f.breakdown.title} — add these up</summary>
              <table className="tnum w-full text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-ink-subtle">
                    {f.breakdown.columns.map((c, i) => (
                      <th key={c} className={cn('px-3 py-1.5 font-medium', i === 0 ? 'text-left' : 'text-right')}>
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {f.breakdown.rows.map((r) => (
                    <tr key={r.label} className="border-b border-line/60">
                      <td className="px-3 py-1.5">
                        {r.href ? (
                          <Link href={r.href} className="hover:text-gold-700 hover:underline">
                            {r.label}
                          </Link>
                        ) : (
                          r.label
                        )}
                        {r.sublabel ? <span className="block text-[11px] text-ink-subtle">{r.sublabel}</span> : null}
                      </td>
                      <td className="px-3 py-1.5 text-right">{formatMoney(r.local, local)}</td>
                      {f.breakdown.columns.length === 3 ? <td className="px-3 py-1.5 text-right">{formatMoney(r.extra ?? 0, local)}</td> : null}
                    </tr>
                  ))}
                  <tr className="font-semibold">
                    <td className="px-3 py-1.5">Total</td>
                    <td className="px-3 py-1.5 text-right">{formatMoney(f.breakdown.total, local)}</td>
                    {f.breakdown.columns.length === 3 ? <td className="px-3 py-1.5 text-right">{formatMoney(f.breakdown.extraTotal ?? 0, local)}</td> : null}
                  </tr>
                </tbody>
              </table>
            </details>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
