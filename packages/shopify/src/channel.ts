import {
  type ChannelFinanceLine,
  type ChannelListing,
  type ChannelSale,
  dropListingsNotSeenSince,
  finishRefresh,
  type RefreshState,
  replaceOrderFinanceLines,
  SHOPIFY_ORDER_DAYS,
  saveListings,
  saveRefreshStep,
  saveSales,
} from '@airstock/core';
import type { ChannelOrder, ChannelVariant } from './admin.ts';
import { connectedStore, type SyncDeps } from './sync.ts';

// Sales channels overview (ADR 0039): one connected store's listings (variant, product status,
// price) and orders (lines with what buyers paid), read in pages. A run stops when its time
// budget is spent and continues with the next message from where it stopped.

export type ChannelStep = { status: 'done' } | { status: 'again'; delaySeconds: number };

interface Step {
  phase?: 'listings' | 'orders';
  /** When the run started: listings not seen since are gone from the store. */
  runStartedAt?: string;
  cursor?: string | null;
  /** Orders changed at or after this time are read in this run. */
  ordersSince?: string;
  /** When the orders phase started: the next run reads changes from here. */
  ordersStartedAt?: string;
  currency?: string | null;
}

/** Re-reads changes this long before the last run, in case Shopify's search index trailed. */
const ORDER_OVERLAP_MS = 10 * 60 * 1000;

export function listingStatus(v: ChannelVariant): ChannelListing['status'] {
  switch (v.productStatus) {
    case 'ACTIVE':
    case 'UNLISTED':
      return v.onlineStoreUrl ? 'active' : 'inactive';
    case 'DRAFT':
      return 'draft';
    case 'ARCHIVED':
      return 'archived';
    default:
      return 'inactive';
  }
}

export function listingOf(v: ChannelVariant, currency: string | null): ChannelListing {
  return {
    externalId: v.variantId,
    externalProductId: v.productId,
    sku: v.sku,
    title: v.title,
    status: listingStatus(v),
    price: v.price,
    compareAtPrice:
      v.compareAtPrice && v.price && Number(v.compareAtPrice) > Number(v.price)
        ? v.compareAtPrice
        : null,
    currency,
    url: v.onlineStoreUrl,
  };
}

export function salesOf(order: ChannelOrder): ChannelSale[] {
  return order.lines.map((l) => {
    const quantity = order.cancelledAt ? 0 : Math.max(0, l.currentQuantity);
    const unit = l.unitPrice === null ? null : Number(l.unitPrice);
    // Tax is on the original quantity; the part of what buyers still pay. With prices that
    // exclude tax, none of the amount is tax.
    const lineTax = l.tax === null || l.tax === undefined ? null : Number(l.tax);
    const tax = !order.taxesIncluded
      ? 0
      : lineTax === null || !Number.isFinite(lineTax) || l.quantity <= 0
        ? null
        : (lineTax * quantity) / l.quantity;
    return {
      externalLineId: l.lineId,
      externalOrderId: order.orderId,
      listingExternalId: l.variantId,
      sku: l.sku,
      orderedAt: order.createdAt,
      quantity,
      amount: unit === null || !Number.isFinite(unit) ? null : (unit * quantity).toFixed(4),
      currency: l.currency,
      cancelled: Boolean(order.cancelledAt),
      tax: tax === null ? null : tax.toFixed(4),
      orderStatus: order.cancelledAt ? 'CANCELLED' : (order.fulfillmentStatus ?? null),
      fulfillment: 'merchant',
    };
  });
}

/**
 * Shopify Payments fees of an order (ADR 0040), split over its lines by what buyers paid for
 * each, so a product carries its share. An order with nothing paid keeps them on the order.
 */
export function feesOf(order: ChannelOrder): ChannelFinanceLine[] {
  const fees = order.fees ?? [];
  if (fees.length === 0) return [];
  const lines = salesOf(order).filter((l) => Number(l.amount ?? 0) > 0);
  const total = lines.reduce((sum, l) => sum + Number(l.amount), 0);
  const out: ChannelFinanceLine[] = [];
  for (const fee of fees) {
    const amount = Number(fee.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;
    if (total <= 0) {
      out.push({
        externalId: `${order.orderId}/fee/${fee.id}`,
        postedAt: fee.createdAt,
        externalOrderId: order.orderId,
        kind: 'fee',
        type: fee.type || 'PAYMENT_FEE',
        amount: (-amount).toFixed(4),
        currency: fee.currency,
      });
      continue;
    }
    for (const l of lines) {
      out.push({
        externalId: `${order.orderId}/fee/${fee.id}/${l.externalLineId}`,
        postedAt: fee.createdAt,
        externalOrderId: order.orderId,
        sku: l.sku ?? null,
        kind: 'fee',
        type: fee.type || 'PAYMENT_FEE',
        amount: ((-amount * Number(l.amount)) / total).toFixed(4),
        currency: fee.currency,
      });
    }
  }
  return out;
}

/**
 * Runs one step of a Shopify connection's refresh: listings, then orders changed since the last
 * run (the first run reads SHOPIFY_ORDER_DAYS back). Returns `again` when the time budget ran
 * out; the caller sends the next message.
 */
export async function refreshShopifyChannel(
  deps: SyncDeps,
  shopId: string,
  connectionId: string,
  state: RefreshState,
  { budgetMs = 25_000, now = () => Date.now() } = {},
): Promise<ChannelStep> {
  const started = now();
  const step: Step = { ...(state.step as Step) };
  step.runStartedAt ??= new Date().toISOString();
  step.phase ??= 'listings';
  const store = await connectedStore(deps, shopId, connectionId);
  const pause = async (): Promise<ChannelStep> => {
    await saveRefreshStep(deps.db, shopId, 'shopify', connectionId, { ...step });
    return { status: 'again', delaySeconds: 1 };
  };

  if (step.phase === 'listings') {
    for (;;) {
      const page = await store.admin.channelVariants(step.cursor ?? null);
      step.currency = page.currency ?? step.currency ?? null;
      const refreshedAt = new Date();
      await deps.db.transaction({ shopId, userId: null }, (tx) =>
        saveListings(
          tx,
          'shopify',
          connectionId,
          page.variants.map((v) => listingOf(v, step.currency ?? null)),
          refreshedAt,
        ),
      );
      step.cursor = page.next;
      if (!page.next) break;
      if (now() - started >= budgetMs) return pause();
    }
    await deps.db.transaction({ shopId, userId: null }, (tx) =>
      dropListingsNotSeenSince(tx, 'shopify', connectionId, new Date(step.runStartedAt!)),
    );
    step.phase = 'orders';
    step.cursor = null;
  }

  if (!step.ordersSince) {
    const from = state.ordersReadUntil
      ? new Date(new Date(state.ordersReadUntil).getTime() - ORDER_OVERLAP_MS)
      : new Date(Date.now() - SHOPIFY_ORDER_DAYS * 24 * 60 * 60 * 1000);
    step.ordersSince = from.toISOString();
    step.ordersStartedAt = new Date().toISOString();
  }
  for (;;) {
    const page = await store.admin.channelOrders(step.ordersSince, step.cursor ?? null);
    const refreshedAt = new Date();
    await deps.db.transaction({ shopId, userId: null }, async (tx) => {
      await saveSales(tx, 'shopify', connectionId, page.orders.flatMap(salesOf), refreshedAt);
      await replaceOrderFinanceLines(
        tx,
        'shopify',
        connectionId,
        page.orders.map((o) => o.orderId),
        page.orders.flatMap(feesOf),
        refreshedAt,
      );
    });
    step.cursor = page.next;
    if (!page.next) break;
    if (now() - started >= budgetMs) return pause();
  }
  await finishRefresh(
    deps.db,
    shopId,
    'shopify',
    connectionId,
    new Date(step.ordersStartedAt ?? step.runStartedAt!),
  );
  return { status: 'done' };
}
