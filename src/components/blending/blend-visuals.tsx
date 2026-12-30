'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

export type BlendPart = { key: string; label: string; value: number; color: string; detail?: string };

const JAR_TOP = 70;
const JAR_BOTTOM = 252;
const WAVE = 'M0 0 C 26 -7 50 -7 74 0 S 124 7 148 0';

/** The jar: each coffee a layer as deep as its share, poured in as the recipe changes. */
export function BlendJar({ parts, grind, className }: { parts: BlendPart[]; grind: 'POWDER' | 'BEANS'; className?: string }) {
  const id = React.useId().replace(/\W/g, '');
  const total = parts.reduce((t, p) => t + p.value, 0);
  const scale = (JAR_BOTTOM - JAR_TOP) / Math.max(100, total);
  // From the bottom up; the deepest is drawn last, over the ones above it.
  const tops = parts.map((_, i) => JAR_BOTTOM - parts.slice(0, i + 1).reduce((t, p) => t + p.value, 0) * scale);
  const layers = parts.map((p, i) => ({ ...p, y: tops[i] })).reverse();
  return (
    <svg viewBox="0 0 220 280" className={className} role="img" aria-label={parts.length ? parts.map((p) => `${p.label} ${p.value}%`).join(', ') : 'An empty jar'}>
      <defs>
        <clipPath id={`${id}-glass`}>
          <rect x="36" y="56" width="148" height="198" rx="24" />
        </clipPath>
        <linearGradient id={`${id}-shine`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="#fff" stopOpacity="0.34" />
          <stop offset="0.16" stopColor="#fff" stopOpacity="0.05" />
          <stop offset="0.72" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.28" />
        </linearGradient>
        <linearGradient id={`${id}-lid`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stopColor="#90601d" />
          <stop offset="0.3" stopColor="#f4dfa2" />
          <stop offset="0.55" stopColor="#d19a2b" />
          <stop offset="1" stopColor="#764d1e" />
        </linearGradient>
        {grind === 'POWDER' ? (
          <pattern id={`${id}-grain`} width="9" height="9" patternUnits="userSpaceOnUse">
            <circle cx="1.6" cy="2" r="0.7" fill="#fff" opacity="0.24" />
            <circle cx="6.1" cy="4.4" r="0.9" fill="#000" opacity="0.2" />
            <circle cx="3.2" cy="7.2" r="0.6" fill="#000" opacity="0.16" />
            <circle cx="7.8" cy="8" r="0.5" fill="#fff" opacity="0.18" />
          </pattern>
        ) : (
          <pattern id={`${id}-grain`} width="26" height="22" patternUnits="userSpaceOnUse">
            {[
              [7, 6, -28],
              [20, 15, 34],
              [6, 18, 12],
              [21, 4, 70],
            ].map(([x, y, r]) => (
              <g key={`${x}-${y}`} transform={`translate(${x} ${y}) rotate(${r})`}>
                <ellipse rx="5.6" ry="3.7" fill="#000" opacity="0.2" />
                <path d="M-4.6 0 C -1.5 -1.4 1.5 1.4 4.6 0" fill="none" stroke="#fff" strokeOpacity="0.34" strokeWidth="0.9" />
              </g>
            ))}
          </pattern>
        )}
      </defs>
      <rect x="36" y="56" width="148" height="198" rx="24" fill="#fff" fillOpacity="0.06" />
      <g clipPath={`url(#${id}-glass)`}>
        {layers.map((l) => (
          <g key={l.key} style={{ transform: `translate(36px, ${l.y}px)`, transition: 'transform 520ms cubic-bezier(0.22, 1, 0.36, 1)' }}>
            <title>{`${l.label} — ${l.value}%`}</title>
            <path d={`${WAVE} V 220 H 0 Z`} fill={l.color} />
            <path d={`${WAVE} V 220 H 0 Z`} fill={`url(#${id}-grain)`} />
            <path d={WAVE} fill="none" stroke="#0d1f1a" strokeWidth="2" />
          </g>
        ))}
        <rect x="36" y="56" width="148" height="198" fill={`url(#${id}-shine)`} />
      </g>
      <rect x="36" y="56" width="148" height="198" rx="24" fill="none" stroke="#fff" strokeOpacity="0.42" strokeWidth="1.5" />
      <path d="M52 78 V 214" stroke="#fff" strokeOpacity="0.4" strokeWidth="4" strokeLinecap="round" />
      <rect x="50" y="40" width="120" height="18" rx="5" fill="#fff" fillOpacity="0.14" stroke="#fff" strokeOpacity="0.34" />
      <rect x="44" y="16" width="132" height="28" rx="7" fill={`url(#${id}-lid)`} />
      <path d="M50 26 H 170 M50 34 H 170" stroke="#64411d" strokeOpacity="0.36" />
    </svg>
  );
}

/** Parts of a whole on one line, with a gap between them and each one's figure on hover or focus. */
export function BlendBar({ parts, label, dark = false, className }: { parts: BlendPart[]; label: string; dark?: boolean; className?: string }) {
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((t, p) => t + p.value, 0);
  if (total <= 0) return <div className={cn('h-3 rounded-full', dark ? 'bg-white/10' : 'bg-surface-sunken', className)} aria-hidden />;
  return (
    <div className={cn('flex h-3 w-full gap-[2px]', className)} role="group" aria-label={label}>
      {shown.map((p) => (
        <div
          key={p.key}
          role="img"
          tabIndex={0}
          aria-label={`${p.label}${p.detail ? `, ${p.detail}` : ''}`}
          className="group relative h-full min-w-[3px] outline-offset-4 transition-[flex-grow] duration-500 first:rounded-l-full last:rounded-r-full"
          style={{ flexGrow: p.value / total, flexBasis: 0, background: p.color }}
        >
          <span
            role="tooltip"
            className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 hidden w-max max-w-56 -translate-x-1/2 rounded-lg bg-ink px-2.5 py-1.5 text-xs font-medium text-white shadow-overlay group-hover:block group-focus:block"
          >
            {p.label}
            {p.detail ? <span className="tnum block font-normal text-white/75">{p.detail}</span> : null}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The colour, beside the name it stands for. */
export function BlendDot({ color, className }: { color: string; className?: string }) {
  return <span aria-hidden className={cn('inline-block size-2.5 shrink-0 rounded-full', className)} style={{ background: color }} />;
}
