import type { RoastingRow } from '@/lib/services/roasting';

export const ROASTING_STATUS: Record<RoastingRow['status'], { label: string; tone: 'progress' | 'success' | 'neutral' }> = {
  IN_ROASTING: { label: 'At the roaster', tone: 'progress' },
  COMPLETED: { label: 'Completed', tone: 'success' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
};
