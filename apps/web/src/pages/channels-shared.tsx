import { useEffect, useState } from 'react';

// Helpers shared by the Sales channels page (channels.tsx) and its profit, orders, and product
// views (channel-profit.tsx).

export const RUNNING = new Set(['queued', 'running', 'waiting']);

export function money(amount: string | number | null | undefined, currency: string | null): string {
  if (amount === null || amount === undefined) return '—';
  const value = Number(amount);
  if (!currency) return value.toFixed(2);
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`;
  }
}

export function priceRange(cell: {
  priceMin: string | null;
  priceMax: string | null;
  currency: string | null;
}): string {
  if (cell.priceMin === null) return '—';
  if (cell.priceMax === null || cell.priceMin === cell.priceMax) {
    return money(cell.priceMin, cell.currency);
  }
  return `${money(cell.priceMin, cell.currency)}–${money(cell.priceMax, cell.currency)}`;
}

export function salesText(sales: Array<{ currency: string; amount: string }>): string {
  return sales.map((s) => money(s.amount, s.currency)).join(' + ');
}

export function ago(value: string | null): string {
  if (!value) return 'never';
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

/** A decimal string from the API as a number (missing is 0). */
export function num(value: string | null | undefined): number {
  return value ? Number(value) : 0;
}

export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

export function useDebounced(value: string, ms = 250): string {
  const [debounced, setDebounced] = useState(value.trim());
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value.trim()), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

export type ListingStatus = 'active' | 'inactive' | 'draft' | 'archived';

export const STATUS: Record<ListingStatus, { label: string; tone: string; hint: string }> = {
  active: { label: 'On sale', tone: 'ok', hint: 'Buyers can order it.' },
  inactive: {
    label: 'Not buyable',
    tone: 'warn',
    hint: 'Listed, but buyers cannot order it (Shopify: not on the online store; Amazon: inactive).',
  },
  draft: { label: 'Draft', tone: 'muted', hint: 'A draft in Shopify.' },
  archived: { label: 'Archived', tone: 'muted', hint: 'Archived in Shopify.' },
};

export function ChannelMark({ channel }: { channel: 'shopify' | 'amazon' }) {
  return (
    <span className={`channel-mark ${channel}`} aria-hidden="true">
      {channel === 'shopify' ? 'S' : 'a'}
    </span>
  );
}

/** A storefront to filter by: a Shopify store or an Amazon marketplace. */
export interface StorefrontOption {
  key: string;
  channel: 'shopify' | 'amazon';
  label: string;
}

export function StorefrontSelect({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (key: string) => void;
  options: StorefrontOption[];
}) {
  return (
    <select aria-label="Storefront" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">All storefronts</option>
      {options.map((s) => (
        <option key={s.key} value={s.key}>
          {s.label}
        </option>
      ))}
    </select>
  );
}
