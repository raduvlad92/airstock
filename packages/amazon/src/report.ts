import { AMAZON_MARKETPLACES, type ChannelSale } from '@airstock/core';

// Amazon's order report (GET_FLAT_FILE_ALL_ORDERS_DATA_BY_ORDER_DATE_GENERAL): one tab-separated
// row per order item, without buyer names. Only the columns the overview needs are read; the
// ship-to city and postal code are never kept.

export const ORDERS_REPORT = 'GET_FLAT_FILE_ALL_ORDERS_DATA_BY_ORDER_DATE_GENERAL';

/** Tab-separated text as records keyed by the lower-case header. */
export function parseTsv(text: string): Array<Record<string, string>> {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const header = (lines.shift() ?? '').split('\t').map((h) => h.trim().toLowerCase());
  const out: Array<Record<string, string>> = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = line.split('\t');
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      row[h] = (cells[i] ?? '').trim();
    });
    out.push(row);
  }
  return out;
}

const marketplaceByName = new Map(AMAZON_MARKETPLACES.map((m) => [m.name.toLowerCase(), m.id]));

const num = (value: string | undefined) => {
  if (!value) return null;
  const n = Number(value.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

export class ReportFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportFormatError';
  }
}

const marketplaceVat = new Map(AMAZON_MARKETPLACES.map((m) => [m.id, m.vatRate]));

const add = (a: string | null | undefined, b: number | null) =>
  a === null || a === undefined || b === null ? null : (Number(a) + b).toFixed(4);

/**
 * Order lines from the report: one per order item (or per order and SKU when the report has no
 * item ID), in the marketplace named by its sales channel. Orders sold elsewhere and fulfilled by
 * Amazon ("Non-Amazon") are left out. item-price is the line's total, as buyers see it: VAT
 * included where the marketplace's prices include it (Europe), with item-tax its VAT part when
 * Amazon reports it; promotions are taken off. Where prices exclude sales tax (the Americas),
 * none of the amount is tax.
 */
export function salesFromOrdersReport(text: string): ChannelSale[] {
  const rows = parseTsv(text);
  if (rows.length === 0) return [];
  if (!('amazon-order-id' in rows[0]!) || !('sku' in rows[0]!) || !('quantity' in rows[0]!)) {
    throw new ReportFormatError(
      'The Amazon order report did not have the expected columns (amazon-order-id, sku, quantity).',
    );
  }
  const byKey = new Map<string, ChannelSale>();
  for (const r of rows) {
    const orderId = r['amazon-order-id'];
    const sku = r.sku;
    if (!orderId || !sku) continue;
    const channel = (r['sales-channel'] ?? '').toLowerCase();
    const marketplaceId = marketplaceByName.get(channel) ?? null;
    if (!marketplaceId) continue;
    const orderedAt = new Date(r['purchase-date'] ?? '');
    if (Number.isNaN(orderedAt.getTime())) continue;
    const cancelled =
      (r['order-status'] ?? '').toLowerCase() === 'cancelled' ||
      (r['item-status'] ?? '').toLowerCase() === 'cancelled';
    const quantity = cancelled ? 0 : Math.max(0, Math.trunc(num(r.quantity) ?? 0));
    const price = num(r['item-price']);
    const discount = Math.abs(num(r['item-promotion-discount']) ?? 0);
    const amount = cancelled ? 0 : price === null ? null : Math.max(0, price - discount);
    const shippingPrice = num(r['shipping-price']);
    const shipDiscount = Math.abs(num(r['ship-promotion-discount']) ?? 0);
    const shipping =
      cancelled || shippingPrice === null ? 0 : Math.max(0, shippingPrice - shipDiscount);
    const vatIncluded = (marketplaceVat.get(marketplaceId) ?? 0) > 0;
    const itemTax = num(r['item-tax']);
    const shippingTax = num(r['shipping-tax']) ?? 0;
    const tax = cancelled
      ? 0
      : !vatIncluded
        ? 0
        : itemTax !== null && itemTax > 0 && amount !== null && itemTax < amount + shipping
          ? itemTax + Math.max(0, shippingTax)
          : null;
    const fulfillmentChannel = (r['fulfillment-channel'] ?? '').toLowerCase();
    const fulfillment =
      fulfillmentChannel === 'amazon'
        ? 'channel'
        : fulfillmentChannel === 'merchant'
          ? 'merchant'
          : null;
    const itemId = r['order-item-id'];
    const key = itemId ? `${orderId}/${itemId}` : `${orderId}/${sku}`;
    const existing = byKey.get(key);
    if (existing) {
      // The same SKU twice in an order without item IDs: one line.
      existing.quantity += quantity;
      existing.amount =
        existing.amount === null || existing.amount === undefined || amount === null
          ? null
          : (Number(existing.amount) + amount).toFixed(4);
      existing.shipping = add(existing.shipping, shipping);
      existing.tax = add(existing.tax, tax);
      existing.cancelled = existing.cancelled && cancelled;
      continue;
    }
    byKey.set(key, {
      externalLineId: key,
      externalOrderId: orderId,
      listingExternalId: `${marketplaceId}/${sku}`,
      marketplaceId,
      sku,
      orderedAt: orderedAt.toISOString(),
      quantity,
      amount: amount === null ? null : amount.toFixed(4),
      currency: r.currency && /^[A-Z]{3}$/.test(r.currency) ? r.currency : null,
      cancelled,
      tax: tax === null ? null : tax.toFixed(4),
      shipping: shipping.toFixed(4),
      orderStatus: r['order-status'] || null,
      fulfillment,
    });
  }
  return [...byKey.values()];
}
