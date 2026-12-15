import type { Decimal } from '@/lib/money';
import { sharedRateNote } from '@/lib/services/management-fx';

/** The shared PO rate a report's dollars are stated at, named on the report itself. Nothing where there is none (Dubai). */
export function SharedRateNote({ rate, currency }: { rate: Decimal | null; currency: string }) {
  const text = sharedRateNote(rate, currency);
  return text ? (
    <p className="text-xs text-ink-subtle" data-testid="shared-rate-note">
      {text}
    </p>
  ) : null;
}
