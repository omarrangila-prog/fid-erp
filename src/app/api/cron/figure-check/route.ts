import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getFigureCheck } from '@/lib/services/figure-check';
import { formatMoney } from '@/lib/format';

/**
 * The daily mismatch alert (client, 16 Dec). Vercel's cron calls this once a
 * day with the CRON_SECRET; for each company it runs the same check as the
 * "Check the Numbers" page and, if any screen states a headline figure
 * differently, leaves a notification (once per figure per day). Read-only
 * apart from that notification.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  }

  const day = new Date().toISOString().slice(0, 10);
  const companies = await prisma.company.findMany({ where: { status: 'ACTIVE' }, select: { id: true, code: true } });
  const report: Array<{ company: string; differing: string[] }> = [];
  for (const company of companies) {
    const result = await getFigureCheck(company.id);
    const differing = result.figures.filter((f) => !f.agrees);
    report.push({ company: company.code, differing: differing.map((f) => f.key) });
    if (!differing.length) continue;
    await prisma.notification.createMany({
      data: differing.map((f) => {
        const off = f.screens.filter((s) => s.local.minus(f.local).abs().greaterThanOrEqualTo('0.01'));
        return {
          companyId: company.id,
          type: 'FIGURE_MISMATCH',
          severity: 'CRITICAL' as const,
          relatedEntityType: 'FigureCheck',
          relatedEntityId: f.key,
          title: `${f.label}: the screens do not agree`,
          message: `${f.screens[0].screen} shows ${formatMoney(f.local, result.localCurrency)}; ${off
            .map((s) => `${s.screen} shows ${formatMoney(s.local, result.localCurrency)}`)
            .join('; ')}. Open Check the Numbers to see where.`,
          dedupeKey: `${company.id}:FIGURE_MISMATCH:${f.key}:${day}`,
        };
      }),
      skipDuplicates: true,
    });
  }
  return NextResponse.json({ checked: day, companies: report });
}
