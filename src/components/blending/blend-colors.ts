/**
 * One colour per coffee, by its place in the blend, on every screen that draws
 * one. The order is checked for colour-blind readers on both the white and the
 * dark green surface; names and percentages always stand beside the colour.
 */
export const BLEND_COLORS = ['#ce8d29', '#14875f', '#c04e2b', '#2b72c4', '#dc77a2', '#4f8a10'] as const;
/** The blending expense: not a coffee, so never a coffee's colour. */
export const BLEND_EXPENSE_COLOR = '#a0988a';

export const blendColor = (position: number) => BLEND_COLORS[position % BLEND_COLORS.length];

/** "Ethiopian Lekempti G5 — Roasted" → "Ethiopian Lekempti G5": everything in a blend is roasted. */
export const beanName = (itemName: string) => itemName.replace(/\s*—\s*Roasted$/i, '');
