import type { Database, Tx } from '@airstock/db';
import { normalizeSku } from '../schemas.ts';

// Sales channels overview (ADR 0039): what each connected channel lists and sells, stored by the
// refresh jobs in packages/shopify and packages/amazon. Writes here are the channel's own data,
// read from it, never commands on stock or the catalog, so they run outside the pipeline.

export type Channel = 'shopify' | 'amazon';
export const CHANNELS: readonly Channel[] = ['shopify', 'amazon'];

/** Outbox topic that runs one step of a connection's refresh: { channel, connectionId }. */
export const CHANNEL_REFRESH_TOPIC = 'channels.refresh.run';

/** Numbers older than this are read again by the schedule. */
export const CHANNEL_STALE_AFTER = '3 hours';
/** The dashboard asks for a refresh when it shows numbers older than this. */
export const CHANNEL_REFRESH_ON_VIEW_MS = 15 * 60 * 1000;
/** Shopify orders read on the first refresh (the default read_orders scope covers 60 days). */
export const SHOPIFY_ORDER_DAYS = 60;
/** Amazon orders read on every refresh: the order report's window. */
export const AMAZON_ORDER_DAYS = 30;

export interface ChannelListing {
  externalId: string;
  marketplaceId?: string | null;
  externalProductId?: string | null;
  sku?: string | null;
  title?: string | null;
  status: 'active' | 'inactive' | 'draft' | 'archived';
  price?: string | null;
  compareAtPrice?: string | null;
  currency?: string | null;
  url?: string | null;
  /** Amazon: product type, condition, fulfillment, quantity, shipping template, issues. */
  details?: ListingDetails | null;
}

export interface ListingDetails {
  productType?: string | null;
  condition?: string | null;
  /** channel: the channel ships it (Amazon FBA); merchant: the seller does. */
  fulfillment?: 'channel' | 'merchant' | null;
  /** Amazon's fulfillment channel code: DEFAULT (the seller), AMAZON_EU, AMAZON_NA, ... */
  fulfillmentCode?: string | null;
  /** Units the seller offers (merchant-fulfilled), as the channel last said. */
  quantity?: number | null;
  shippingTemplateId?: string | null;
  issues?: Array<{ severity: string; message: string }>;
  image?: string | null;
}

export interface ChannelSale {
  externalLineId: string;
  externalOrderId: string;
  listingExternalId?: string | null;
  marketplaceId?: string | null;
  sku?: string | null;
  orderedAt: string;
  quantity: number;
  amount?: string | null;
  currency?: string | null;
  cancelled: boolean;
  /** The part of amount that is tax, when the channel says; 0 when prices exclude tax. */
  tax?: string | null;
  /** Shipping buyers paid for the line, tax included like amount. */
  shipping?: string | null;
  orderStatus?: string | null;
  fulfillment?: 'channel' | 'merchant' | null;
}

/** Money the channel booked besides the sale (ADR 0040): fees, refunds, reimbursements, ads. */
export interface ChannelFinanceLine {
  externalId: string;
  postedAt: string;
  externalOrderId?: string | null;
  marketplaceId?: string | null;
  sku?: string | null;
  kind: 'fee' | 'refund' | 'reimbursement' | 'ads' | 'charge' | 'other';
  type: string;
  /** Signed as the channel books it: negative is money the seller pays or gives back. */
  amount: string;
  currency: string;
  quantity?: number | null;
}

export interface FeeEstimate {
  price: string;
  currency: string;
  total: string;
  fees: Array<{ type: string; amount: string }>;
  estimatedAt: string;
}

const clip = (value: string | null | undefined, max: number) =>
  value ? value.slice(0, max) : null;
const money = (value: string | null | undefined) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n.toFixed(4) : null;
};
const currency = (value: string | null | undefined) =>
  value && /^[A-Z]{3}$/.test(value) ? value : null;
const marketplace = (value: string | null | undefined) =>
  value && /^[A-Z0-9]{6,20}$/.test(value) ? value : null;
const sku = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 255) : null;
};

function cleanDetails(d: ListingDetails): ListingDetails {
  const text = (v: string | null | undefined, max: number) => (v ? String(v).slice(0, max) : null);
  return {
    productType: text(d.productType, 100),
    condition: text(d.condition, 50),
    fulfillment: d.fulfillment === 'channel' || d.fulfillment === 'merchant' ? d.fulfillment : null,
    fulfillmentCode: text(d.fulfillmentCode, 50),
    quantity:
      typeof d.quantity === 'number' && Number.isFinite(d.quantity)
        ? Math.max(0, Math.trunc(d.quantity))
        : null,
    shippingTemplateId: text(d.shippingTemplateId, 200),
    issues: (d.issues ?? []).slice(0, 10).map((i) => ({
      severity: String(i.severity).slice(0, 20),
      message: String(i.message).slice(0, 500),
    })),
    image: d.image && /^https:\/\//.test(d.image) ? d.image.slice(0, 1000) : null,
  };
}

/** Writes listings as read now; rows of this connection not in `rows` are left as they are. */
export async function saveListings(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  rows: ChannelListing[],
  refreshedAt: Date,
): Promise<void> {
  if (rows.length === 0) return;
  const records = rows.map((r) => {
    const s = sku(r.sku);
    return {
      external_id: r.externalId.slice(0, 300),
      marketplace_id: marketplace(r.marketplaceId),
      external_product_id: clip(r.externalProductId, 100),
      sku: s,
      sku_normalized: s ? normalizeSku(s).slice(0, 255) : null,
      title: clip(r.title, 1000),
      status: r.status,
      price: money(r.price),
      compare_at_price: money(r.compareAtPrice),
      currency: currency(r.currency),
      url: r.url && /^https:\/\//.test(r.url) ? r.url.slice(0, 2000) : null,
      details: r.details ? cleanDetails(r.details) : null,
    };
  });
  await tx.query(
    `insert into channel_listings (shop_id, channel, connection_id, external_id, marketplace_id,
       external_product_id, sku, sku_normalized, title, status, price, compare_at_price, currency,
       url, details, refreshed_at)
     select app_shop_id(), $1, $2, r.external_id, r.marketplace_id, r.external_product_id, r.sku,
       r.sku_normalized, r.title, r.status, r.price, r.compare_at_price, r.currency, r.url,
       r.details, $4
     from jsonb_to_recordset($3::jsonb) as r(external_id text, marketplace_id text,
       external_product_id text, sku text, sku_normalized text, title text, status text,
       price numeric, compare_at_price numeric, currency text, url text, details jsonb)
     on conflict (shop_id, channel, connection_id, external_id) do update set
       marketplace_id = excluded.marketplace_id, external_product_id = excluded.external_product_id,
       sku = excluded.sku, sku_normalized = excluded.sku_normalized, title = excluded.title,
       status = excluded.status, price = excluded.price,
       compare_at_price = excluded.compare_at_price, currency = excluded.currency,
       url = excluded.url, details = excluded.details, refreshed_at = excluded.refreshed_at`,
    [channel, connectionId, JSON.stringify(records), refreshedAt],
  );
}

/**
 * Removes listings a complete read no longer found (deleted in the channel), optionally only in
 * some marketplaces.
 */
export async function dropListingsNotSeenSince(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  since: Date,
  marketplaceIds?: string[],
): Promise<number> {
  const rows = await tx.query<{ n: number }>(
    `with gone as (
       delete from channel_listings
       where channel = $1 and connection_id = $2 and refreshed_at < $3
         and ($4::text[] is null or marketplace_id = any($4))
       returning 1)
     select count(*)::int as n from gone`,
    [channel, connectionId, since, marketplaceIds ?? null],
  );
  return rows[0]?.n ?? 0;
}

function saleRecords(rows: ChannelSale[]) {
  return rows.map((r) => {
    const s = sku(r.sku);
    return {
      external_line_id: r.externalLineId.slice(0, 400),
      external_order_id: r.externalOrderId.slice(0, 100),
      listing_external_id: clip(r.listingExternalId, 300),
      marketplace_id: marketplace(r.marketplaceId),
      sku: s,
      sku_normalized: s ? normalizeSku(s).slice(0, 255) : null,
      ordered_at: r.orderedAt,
      quantity: Math.max(0, Math.trunc(r.quantity)),
      amount: money(r.amount),
      currency: currency(r.currency),
      cancelled: r.cancelled,
      tax: money(r.tax),
      shipping: money(r.shipping),
      order_status: clip(r.orderStatus, 50),
      fulfillment:
        r.fulfillment === 'channel' || r.fulfillment === 'merchant' ? r.fulfillment : null,
    };
  });
}

const INSERT_SALES = `insert into channel_sales_lines (shop_id, channel, connection_id,
       external_line_id, external_order_id, listing_external_id, marketplace_id, sku,
       sku_normalized, ordered_at, quantity, amount, currency, cancelled, tax, shipping,
       order_status, fulfillment, refreshed_at)
     select app_shop_id(), $1, $2, r.external_line_id, r.external_order_id, r.listing_external_id,
       r.marketplace_id, r.sku, r.sku_normalized, r.ordered_at, r.quantity, r.amount, r.currency,
       r.cancelled, r.tax, r.shipping, r.order_status, r.fulfillment, $4
     from jsonb_to_recordset($3::jsonb) as r(external_line_id text, external_order_id text,
       listing_external_id text, marketplace_id text, sku text, sku_normalized text,
       ordered_at timestamptz, quantity integer, amount numeric, currency text, cancelled boolean,
       tax numeric, shipping numeric, order_status text, fulfillment text)`;

/** Writes order lines as read now (an order read again replaces its lines' numbers). */
export async function saveSales(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  rows: ChannelSale[],
  refreshedAt: Date,
): Promise<void> {
  if (rows.length === 0) return;
  await tx.query(
    `${INSERT_SALES}
     on conflict (shop_id, channel, connection_id, external_line_id) do update set
       external_order_id = excluded.external_order_id,
       listing_external_id = excluded.listing_external_id,
       marketplace_id = excluded.marketplace_id, sku = excluded.sku,
       sku_normalized = excluded.sku_normalized, ordered_at = excluded.ordered_at,
       quantity = excluded.quantity, amount = excluded.amount, currency = excluded.currency,
       cancelled = excluded.cancelled, tax = excluded.tax, shipping = excluded.shipping,
       order_status = excluded.order_status, fulfillment = excluded.fulfillment,
       refreshed_at = excluded.refreshed_at`,
    [channel, connectionId, JSON.stringify(saleRecords(rows)), refreshedAt],
  );
}

/**
 * Replaces every order line ordered at or after `from` in these marketplaces with `rows`: a
 * report that covers the whole window (Amazon's) is the truth for it.
 */
export async function replaceSalesSince(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  from: Date,
  marketplaceIds: string[],
  rows: ChannelSale[],
  refreshedAt: Date,
): Promise<void> {
  await tx.query(
    `delete from channel_sales_lines
     where channel = $1 and connection_id = $2 and ordered_at >= $3
       and (marketplace_id = any($4::text[]) or marketplace_id is null)`,
    [channel, connectionId, from, marketplaceIds],
  );
  const records = saleRecords(rows);
  for (let i = 0; i < records.length; i += 1000) {
    await tx.query(`${INSERT_SALES} on conflict do nothing`, [
      channel,
      connectionId,
      JSON.stringify(records.slice(i, i + 1000)),
      refreshedAt,
    ]);
  }
}

// Finance lines, fee estimates, shipping templates (ADR 0040) ---------------------------------------

function financeRecords(rows: ChannelFinanceLine[]) {
  return rows
    .filter((r) => currency(r.currency) && Number.isFinite(Number(r.amount)))
    .map((r) => {
      const s = sku(r.sku);
      return {
        external_id: r.externalId.slice(0, 500),
        posted_at: r.postedAt,
        external_order_id: clip(r.externalOrderId, 100),
        marketplace_id: marketplace(r.marketplaceId),
        sku: s,
        sku_normalized: s ? normalizeSku(s).slice(0, 255) : null,
        kind: r.kind,
        type: (r.type || 'Unknown').slice(0, 100),
        amount: Number(r.amount).toFixed(4),
        currency: r.currency,
        quantity:
          typeof r.quantity === 'number' && Number.isFinite(r.quantity)
            ? Math.trunc(r.quantity)
            : null,
      };
    });
}

const INSERT_FINANCE = `insert into channel_finance_lines (shop_id, channel, connection_id, external_id,
       posted_at, external_order_id, marketplace_id, sku, sku_normalized, kind, type, amount,
       currency, quantity, refreshed_at)
     select app_shop_id(), $1, $2, r.external_id, r.posted_at, r.external_order_id,
       r.marketplace_id, r.sku, r.sku_normalized, r.kind, r.type, r.amount, r.currency,
       r.quantity, $4
     from jsonb_to_recordset($3::jsonb) as r(external_id text, posted_at timestamptz,
       external_order_id text, marketplace_id text, sku text, sku_normalized text, kind text,
       type text, amount numeric, currency text, quantity integer)
     on conflict (shop_id, channel, connection_id, external_id) do update set
       posted_at = excluded.posted_at, external_order_id = excluded.external_order_id,
       marketplace_id = excluded.marketplace_id, sku = excluded.sku,
       sku_normalized = excluded.sku_normalized, kind = excluded.kind, type = excluded.type,
       amount = excluded.amount, currency = excluded.currency, quantity = excluded.quantity,
       refreshed_at = excluded.refreshed_at`;

/** Writes finance lines as read now (the same record read again replaces its numbers). */
export async function saveFinanceLines(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  rows: ChannelFinanceLine[],
  refreshedAt: Date,
): Promise<void> {
  const records = financeRecords(rows);
  for (let i = 0; i < records.length; i += 1000) {
    await tx.query(INSERT_FINANCE, [
      channel,
      connectionId,
      JSON.stringify(records.slice(i, i + 1000)),
      refreshedAt,
    ]);
  }
}

/**
 * Replaces the finance lines of these orders with `rows`: a channel that reports an order's fees
 * with the order (Shopify) gives all of them each time the order is read.
 */
export async function replaceOrderFinanceLines(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  orderIds: string[],
  rows: ChannelFinanceLine[],
  refreshedAt: Date,
): Promise<void> {
  if (orderIds.length > 0) {
    await tx.query(
      `delete from channel_finance_lines
       where channel = $1 and connection_id = $2 and external_order_id = any($3::text[])`,
      [channel, connectionId, orderIds],
    );
  }
  await saveFinanceLines(tx, channel, connectionId, rows, refreshedAt);
}

/**
 * Replaces the finance lines of these channel records (external IDs start with the record ID and
 * a slash) with `rows`: a record read again may have changed (Amazon's deferred transactions).
 */
export async function replaceRecordFinanceLines(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  recordIds: string[],
  rows: ChannelFinanceLine[],
  refreshedAt: Date,
): Promise<void> {
  if (recordIds.length > 0) {
    await tx.query(
      `delete from channel_finance_lines
       where channel = $1 and connection_id = $2 and split_part(external_id, '/', 1) = any($3::text[])`,
      [channel, connectionId, recordIds],
    );
  }
  await saveFinanceLines(tx, channel, connectionId, rows, refreshedAt);
}

/** Stores fee estimates on listings (by external ID); other listing fields are left alone. */
export async function saveFeeEstimates(
  tx: Tx,
  channel: Channel,
  connectionId: string,
  rows: Array<{ externalId: string; estimate: FeeEstimate | null }>,
): Promise<void> {
  if (rows.length === 0) return;
  await tx.query(
    `update channel_listings l set fee_estimate = r.estimate
     from jsonb_to_recordset($3::jsonb) as r(external_id text, estimate jsonb)
     where l.channel = $1 and l.connection_id = $2 and l.external_id = r.external_id`,
    [
      channel,
      connectionId,
      JSON.stringify(rows.map((r) => ({ external_id: r.externalId, estimate: r.estimate }))),
    ],
  );
}

/** Replaces a marketplace's shipping templates with those just read. */
export async function saveShippingTemplates(
  tx: Tx,
  connectionId: string,
  marketplaceId: string,
  templates: Array<{ id: string; name: string }>,
  refreshedAt: Date,
): Promise<void> {
  await tx.query(
    `delete from amazon_shipping_templates where connection_id = $1 and marketplace_id = $2`,
    [connectionId, marketplaceId],
  );
  const rows = templates
    .filter((t) => t.id && t.name)
    .slice(0, 200)
    .map((t) => ({ template_id: t.id.slice(0, 200), name: t.name.slice(0, 300) }));
  if (rows.length === 0) return;
  await tx.query(
    `insert into amazon_shipping_templates (shop_id, connection_id, marketplace_id, template_id,
       name, refreshed_at)
     select app_shop_id(), $1, $2, r.template_id, r.name, $4
     from jsonb_to_recordset($3::jsonb) as r(template_id text, name text)
     on conflict do nothing`,
    [connectionId, marketplaceId, JSON.stringify(rows), refreshedAt],
  );
}

/** Notes a part of a refresh that could not be read while the rest was (null clears it). */
export async function setRefreshWarning(
  db: Database,
  shopId: string,
  channel: Channel,
  connectionId: string,
  warning: string | null,
): Promise<void> {
  await db.transaction({ shopId, userId: null }, (tx) =>
    tx.query(
      `update channel_refreshes set warning = $3 where channel = $1 and connection_id = $2`,
      [channel, connectionId, warning ? warning.slice(0, 1000) : null],
    ),
  );
}

// Refresh state ----------------------------------------------------------------------------------

export interface RefreshState {
  status: 'queued' | 'running' | 'waiting' | 'done' | 'failed';
  step: Record<string, unknown>;
  startedAt: Date | null;
  finishedAt: Date | null;
  ordersReadUntil: Date | null;
  /** Amazon: financial events posted up to this time are read. */
  financesReadUntil: Date | null;
  attempts: number;
}

/**
 * Takes a queued refresh, or one whose run stopped (a lost message, a crash). Null when there is
 * nothing to run: it is done, failed, or another run is at it right now.
 */
export async function claimRefresh(
  db: Database,
  shopId: string,
  channel: Channel,
  connectionId: string,
): Promise<RefreshState | null> {
  const [row] = await db.transaction({ shopId, userId: null }, (tx) =>
    tx.query<{
      status: RefreshState['status'];
      step: Record<string, unknown>;
      started_at: Date | null;
      finished_at: Date | null;
      orders_read_until: Date | null;
      finances_read_until: Date | null;
      attempts: number;
    }>(
      `update channel_refreshes set status = 'running', attempts = attempts + 1,
         started_at = case when status = 'queued' then now() else started_at end,
         step = case when status = 'queued' then '{}'::jsonb else step end,
         updated_at = now()
       where channel = $1 and connection_id = $2
         and (status in ('queued', 'waiting')
           or (status = 'running' and updated_at <= now() - interval '2 minutes'))
       returning status, step, started_at, finished_at, orders_read_until, finances_read_until,
         attempts`,
      [channel, connectionId],
    ),
  );
  if (!row) return null;
  return {
    status: row.status,
    step: row.step,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ordersReadUntil: row.orders_read_until,
    financesReadUntil: row.finances_read_until,
    attempts: row.attempts,
  };
}

/** Saves where a run stopped (status waiting); the next message continues from here. */
export async function saveRefreshStep(
  db: Database,
  shopId: string,
  channel: Channel,
  connectionId: string,
  step: Record<string, unknown>,
  /** A step that failed for a passing reason keeps its attempt count; progress resets it. */
  { failed = false }: { failed?: boolean } = {},
): Promise<void> {
  await db.transaction({ shopId, userId: null }, (tx) =>
    tx.query(
      `update channel_refreshes set status = 'waiting', step = $3::jsonb, updated_at = now(),
         attempts = case when $4 then attempts else 0 end
       where channel = $1 and connection_id = $2`,
      [channel, connectionId, JSON.stringify(step), failed],
    ),
  );
}

export async function finishRefresh(
  db: Database,
  shopId: string,
  channel: Channel,
  connectionId: string,
  ordersReadUntil?: Date | null,
  {
    financesReadUntil = null,
    warning,
  }: { financesReadUntil?: Date | null; warning?: string | null } = {},
): Promise<void> {
  await db.transaction({ shopId, userId: null }, (tx) =>
    tx.query(
      `update channel_refreshes set status = 'done', step = '{}'::jsonb, finished_at = now(),
         last_error = null, attempts = 0, updated_at = now(),
         orders_read_until = coalesce($3, orders_read_until),
         finances_read_until = coalesce($4, finances_read_until),
         warning = case when $6 then $5 else warning end
       where channel = $1 and connection_id = $2`,
      [
        channel,
        connectionId,
        ordersReadUntil ?? null,
        financesReadUntil,
        warning ? warning.slice(0, 1000) : null,
        warning !== undefined,
      ],
    ),
  );
}

/** Ends a run with an error the person can read; the schedule tries again later. */
export async function failRefresh(
  db: Database,
  shopId: string,
  channel: Channel,
  connectionId: string,
  message: string,
): Promise<void> {
  await db.transaction({ shopId, userId: null }, (tx) =>
    tx.query(
      `update channel_refreshes set status = 'failed', step = '{}'::jsonb, attempts = 0,
         last_error = $3, updated_at = now()
       where channel = $1 and connection_id = $2`,
      [channel, connectionId, message.slice(0, 1000)],
    ),
  );
}

/** Puts a connection's refresh in the queue (unless one is already queued or running). */
export async function queueRefresh(
  tx: Tx,
  channel: Channel,
  connectionId: string,
): Promise<boolean> {
  const rows = await tx.query<{ queued: boolean }>(
    `insert into channel_refreshes (shop_id, channel, connection_id, status, requested_at)
     values (app_shop_id(), $1, $2, 'queued', now())
     on conflict (shop_id, channel, connection_id) do update set
       status = 'queued', requested_at = now(), updated_at = now(), last_error = null
     where channel_refreshes.status in ('done', 'failed')
       or channel_refreshes.updated_at <= now() - interval '5 minutes'
     returning true as queued`,
    [channel, connectionId],
  );
  return rows.length > 0;
}

/**
 * Refreshes due across shops: stopped runs, and connections whose numbers are older than
 * CHANNEL_STALE_AFTER. Each is queued in its own shop; the caller sends one message per row.
 */
export async function queueDueRefreshes(
  db: Database,
  limit = 50,
): Promise<Array<{ shopId: string; channel: Channel; connectionId: string }>> {
  const due = await db.transaction({ shopId: null, userId: null, readOnly: true }, (tx) =>
    tx.query<{ shop_id: string; channel: Channel; connection_id: string }>(
      'select shop_id, channel, connection_id from channel_refreshes_due($1::interval, $2)',
      [CHANNEL_STALE_AFTER, limit],
    ),
  );
  const out: Array<{ shopId: string; channel: Channel; connectionId: string }> = [];
  for (const r of due) {
    await db.transaction({ shopId: r.shop_id, userId: null }, async (tx) => {
      // A stopped run keeps its step and continues; a finished one starts again.
      await tx.query(
        `insert into channel_refreshes (shop_id, channel, connection_id, status, requested_at)
         values (app_shop_id(), $1, $2, 'queued', now())
         on conflict (shop_id, channel, connection_id) do update set
           status = case when channel_refreshes.status in ('done', 'failed') then 'queued'
                         else channel_refreshes.status end,
           requested_at = case when channel_refreshes.status in ('done', 'failed') then now()
                               else channel_refreshes.requested_at end,
           updated_at = case when channel_refreshes.status in ('done', 'failed') then now()
                             else channel_refreshes.updated_at end`,
        [r.channel, r.connection_id],
      );
    });
    out.push({ shopId: r.shop_id, channel: r.channel, connectionId: r.connection_id });
  }
  return out;
}
