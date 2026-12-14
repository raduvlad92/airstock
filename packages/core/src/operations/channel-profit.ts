import { z } from 'zod';
import { amazonMarketplace } from '../channels/marketplaces.ts';
import {
  DEFAULT_VAT_RATES,
  PROFIT_CTES,
  PROFIT_SUMS,
  type ProfitSumsRow,
  profitNumbers,
} from '../channels/profit.ts';
import type { Channel } from '../channels/store.ts';
import { errors } from '../errors.ts';
import { primaryPictures } from '../media/library.ts';
import { effectivePermissions } from '../permissions.ts';
import { defineOperation, type HandlerContext } from '../registry.ts';
import { DecimalString, Id, iso, normalizeSku } from '../schemas.ts';

// Channel profit, orders, and one product across channels (ADR 0040): what each product earned
// on each storefront (a Shopify store, an Amazon marketplace) after the channel's fees, refunds,
// VAT, and the cost of the units, in the shop's currency. The numbers come from the channel
// data the refresh jobs store (packages/shopify, packages/amazon); see channels/profit.ts.

const ChannelEnum = z.enum(['shopify', 'amazon']);

const Numbers = z.object({
  units: z.number().int(),
  revenue: DecimalString.describe('What buyers paid for items and shipping, tax included.'),
  refunds: DecimalString.describe('Given back to buyers (negative).'),
  vat: DecimalString.describe('VAT in what buyers paid, less the VAT of refunds.'),
  fees: DecimalString.describe('Fees the channel charged, as posted (negative).'),
  feesEstimated: DecimalString.describe(
    'Fees of orders the channel has not posted yet, from its estimate (negative).',
  ),
  reimbursements: DecimalString.describe('Paid back by the channel for lost or damaged stock.'),
  otherCosts: DecimalString.describe('Advertising and other channel costs (negative).'),
  cost: DecimalString.describe('Cost of the units sold, at their moving average cost.'),
  profit: DecimalString,
  margin: z.number().nullable().describe('Profit as a share of revenue after VAT and refunds.'),
  unitsWithoutCost: z
    .number()
    .int()
    .describe('Units sold whose variant has no cost; profit leaves their cost out.'),
  unconverted: z
    .number()
    .int()
    .describe('Amounts left out because no exchange rate was known for their currency.'),
});

const StorefrontProfit = Numbers.extend({
  key: z.string().describe('connectionId:marketplaceId (empty marketplace for Shopify).'),
  channel: ChannelEnum,
  connectionId: Id,
  marketplaceId: z.string().nullable(),
  name: z.string(),
  vatRate: z.number().describe('The VAT rate taken out where the channel does not say the tax.'),
  vatRateIsDefault: z.boolean().describe('The marketplace country’s standard rate (not set).'),
});

const ProductProfit = Numbers.extend({
  productId: Id,
  name: z.string(),
  sku: z.string().nullable(),
  thumbnail: z.string().nullable(),
});

/** Costs and profit need costs.read and access to the whole shop. */
const canSeeCosts = (ctx: Pick<HandlerContext, 'membership' | 'locationScope'>) =>
  ctx.locationScope === null &&
  Boolean(ctx.membership && effectivePermissions(ctx.membership).has('costs.read'));

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

interface FrontRow extends ProfitSumsRow {
  channel: Channel;
  connection_id: string;
  marketplace_id: string;
}

/** Storefront names and VAT rates: Shopify stores by address, Amazon by marketplace. */
async function storefrontInfo(tx: {
  query: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
}): Promise<{
  shopify: Map<string, string>;
  amazonHome: Array<{ connectionId: string; marketplaceId: string }>;
  rates: Map<string, number>;
}> {
  const shops = await tx.query<{ id: string; shop_domain: string }>(
    `select id, shop_domain from shopify_connections where status = 'active'`,
  );
  const amazon = await tx.query<{ id: string; home_marketplace_id: string }>(
    `select id, home_marketplace_id from amazon_connections where status = 'active'`,
  );
  const settings = await tx.query<{
    connection_id: string;
    marketplace_id: string;
    vat_rate: string;
  }>(
    `select connection_id, marketplace_id, vat_rate from channel_storefront_settings
     where vat_rate is not null`,
  );
  return {
    shopify: new Map(shops.map((s) => [s.id, s.shop_domain])),
    amazonHome: amazon.map((a) => ({ connectionId: a.id, marketplaceId: a.home_marketplace_id })),
    rates: new Map(
      settings.map((s) => [`${s.connection_id}:${s.marketplace_id}`, Number(s.vat_rate)]),
    ),
  };
}

function storefrontName(
  channel: Channel,
  connectionId: string,
  marketplaceId: string,
  shopify: Map<string, string>,
): string {
  if (channel === 'shopify') return shopify.get(connectionId) ?? 'Shopify';
  return amazonMarketplace(marketplaceId)?.name ?? `Amazon ${marketplaceId}`;
}

async function shopCurrency(tx: {
  query: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
}): Promise<string> {
  const [shop] = await tx.query<{ currency: string }>(
    'select currency from shops where id = app_shop_id()',
  );
  return shop?.currency ?? 'EUR';
}

const profitExpr = `coalesce(revenue, 0) + coalesce(refunds, 0) - coalesce(vat, 0)
  + coalesce(fees, 0) + coalesce(fees_estimated, 0) + coalesce(reimbursements, 0)
  + coalesce(ads, 0) + coalesce(other, 0) - coalesce(cogs, 0)`;

export const getChannelProfit = defineOperation({
  id: 'channels.profit',
  summary: 'Revenue, channel fees, VAT, cost, and profit per product and sales channel',
  description:
    'Use this when someone asks what a product or a sales channel earned: revenue, Amazon or Shopify fees, refunds, VAT, the cost of the units, and the profit and margin, in the shop’s currency, for a period. Returns totals, one entry per storefront (a Shopify store, an Amazon marketplace), and a page of the products that sold. Fees an Amazon order has not posted yet come from Amazon’s fee estimate (feesEstimated). Amounts in other currencies are converted at the European Central Bank rate of their day. Needs costs.read.',
  kind: 'read',
  scope: 'shop',
  input: z.object({
    days: z.coerce.number().int().min(1).max(365).default(30),
    storefront: z.string().max(100).optional().describe('A storefront key: only its numbers.'),
    search: z.string().trim().max(200).optional().describe('Product name or SKU contains.'),
    sort: z.enum(['profit', 'revenue', 'units', 'margin', 'name']).default('profit'),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  }),
  output: z.object({
    days: z.number().int(),
    from: z.string(),
    currency: z.string().describe('The shop’s currency: every amount is in it.'),
    totals: Numbers,
    storefronts: z.array(StorefrontProfit),
    total: z.number().int().describe('Products that sold in the period (matching the search).'),
    products: z.array(ProductProfit),
    unmatched: Numbers.describe('Sales and fees of listings that match no Airstock product.'),
  }),
  permission: 'costs.read',
  connectionScope: 'catalog:read',
  audit: { action: 'channels.profit.read' },
  idempotency: 'none',
  http: { method: 'GET', path: '/shops/{shopId}/channels/profit' },
  mcp: {
    exception:
      'Shown on the dashboard Channels page and the API. The MCP tool list is over its budget (Phase 2 D16), so an AI tool waits for a merge with an existing one.',
  },
  async handler(ctx, input) {
    if (ctx.locationScope !== null) {
      throw errors.forbidden('Profit covers the whole shop; your access is limited to locations.');
    }
    const from = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);
    const currency = await shopCurrency(ctx.tx);
    const base = [from, currency, JSON.stringify(DEFAULT_VAT_RATES)];
    const front = input.storefront ?? null;

    const fronts = await ctx.tx.query<FrontRow>(
      `with ${PROFIT_CTES}
       select channel, connection_id, marketplace_id, ${PROFIT_SUMS} from facts group by 1, 2, 3`,
      base,
    );
    const info = await storefrontInfo(ctx.tx);
    const keyed = new Map(fronts.map((f) => [`${f.connection_id}:${f.marketplace_id}`, f]));
    for (const [id] of info.shopify) {
      if (!keyed.has(`${id}:`)) {
        keyed.set(`${id}:`, {
          channel: 'shopify',
          connection_id: id,
          marketplace_id: '',
        } as FrontRow);
      }
    }
    for (const a of info.amazonHome) {
      const k = `${a.connectionId}:${a.marketplaceId}`;
      if (!keyed.has(k)) {
        keyed.set(k, {
          channel: 'amazon',
          connection_id: a.connectionId,
          marketplace_id: a.marketplaceId,
        } as FrontRow);
      }
    }
    const storefronts = [...keyed.entries()]
      .map(([key, f]) => {
        const set = info.rates.get(key);
        const fallback = f.channel === 'amazon' ? (DEFAULT_VAT_RATES[f.marketplace_id] ?? 0) : 0;
        return {
          key,
          channel: f.channel,
          connectionId: f.connection_id,
          marketplaceId: f.marketplace_id || null,
          name: storefrontName(f.channel, f.connection_id, f.marketplace_id, info.shopify),
          vatRate: set ?? fallback,
          vatRateIsDefault: set === undefined,
          ...profitNumbers(f),
        };
      })
      .sort(
        (a, b) =>
          (a.channel === b.channel ? 0 : a.channel === 'shopify' ? -1 : 1) ||
          Number(b.revenue) - Number(a.revenue) ||
          a.name.localeCompare(b.name),
      );

    const [totals] = await ctx.tx.query<ProfitSumsRow>(
      `with ${PROFIT_CTES}
       select ${PROFIT_SUMS} from facts
       where ($4::text is null or connection_id::text || ':' || marketplace_id = $4)`,
      [...base, front],
    );
    const [unmatched] = await ctx.tx.query<ProfitSumsRow>(
      `with ${PROFIT_CTES}
       select ${PROFIT_SUMS} from facts
       where variant_id is null and external_order_id is not null
         and ($4::text is null or connection_id::text || ':' || marketplace_id = $4)`,
      [...base, front],
    );

    const search = input.search || null;
    const page = await ctx.tx.query<
      ProfitSumsRow & { id: string; name: string; sku: string | null; total: number }
    >(
      `with ${PROFIT_CTES},
       pf as (
         select v.product_id, ${PROFIT_SUMS}
         from facts f join variants v on v.id = f.variant_id
         where ($4::text is null or f.connection_id::text || ':' || f.marketplace_id = $4)
         group by 1),
       ranked as (
         select p.id, p.name,
           (select v.sku from variants v where v.product_id = p.id
             order by v.is_default desc, v.status = 'active' desc, v.created_at limit 1) as sku,
           pf.*, ${profitExpr} as profit_value,
           case when coalesce(pf.revenue, 0) + coalesce(pf.refunds, 0) - coalesce(pf.vat, 0) > 0
             then (${profitExpr}) / (coalesce(pf.revenue, 0) + coalesce(pf.refunds, 0)
               - coalesce(pf.vat, 0)) end as margin_value
         from pf join products p on p.id = pf.product_id
         where ($5::text is null or p.name ilike $5 or exists (
           select 1 from variants v where v.product_id = p.id and v.sku_normalized like $6)))
       select ranked.*, count(*) over ()::int as total from ranked
       order by
         case when $7 = 'profit' then profit_value end desc nulls last,
         case when $7 = 'revenue' then revenue end desc nulls last,
         case when $7 = 'units' then units end desc nulls last,
         case when $7 = 'margin' then margin_value end desc nulls last,
         name, id
       limit $8 offset $9`,
      [
        ...base,
        front,
        search ? `%${likeEscape(search)}%` : null,
        search ? `%${likeEscape(normalizeSku(search))}%` : null,
        input.sort,
        input.limit,
        input.offset,
      ],
    );
    const ids = page.map((p) => p.id);
    const { pictures } = ids.length
      ? await primaryPictures(ctx, { productIds: ids })
      : { pictures: [] };
    const thumbnails = new Map(pictures.map((p) => [p.recordId, p.thumbnail?.url ?? null]));

    return {
      result: {
        days: input.days,
        from: from.toISOString(),
        currency,
        totals: profitNumbers(totals),
        storefronts,
        total: page[0]?.total ?? 0,
        products: page.map((p) => ({
          productId: p.id,
          name: p.name,
          sku: p.sku,
          thumbnail: thumbnails.get(p.id) ?? null,
          ...profitNumbers(p),
        })),
        unmatched: profitNumbers(unmatched),
      },
      audit: { targetType: 'shop', targetId: ctx.shopId },
    };
  },
});

// Orders ------------------------------------------------------------------------------------------

const OrderLine = z.object({
  sku: z.string().nullable(),
  productId: Id.nullable(),
  productName: z.string().nullable(),
  quantity: z.number().int(),
  amount: DecimalString.nullable().describe(
    'What buyers paid for the line, in the order currency.',
  ),
});

const OrderOut = z.object({
  key: z.string().describe('The storefront key.'),
  channel: ChannelEnum,
  storefront: z.string(),
  orderId: z.string(),
  orderedAt: z.string(),
  status: z.string().nullable(),
  fulfillment: z.enum(['channel', 'merchant']).nullable(),
  url: z.string().nullable().describe('The order in Seller Central or the Shopify admin.'),
  orderCurrency: z.string().nullable(),
  paid: DecimalString.nullable().describe('What buyers paid, in the order currency.'),
  lines: z.array(OrderLine),
  numbers: Numbers.nullable().describe('In the shop’s currency; null without costs.read.'),
});

export const listChannelOrders = defineOperation({
  id: 'channels.orders',
  summary: 'Recent orders from the sales channels, with fees and profit',
  description:
    'Use this when someone asks for recent Amazon or Shopify orders: date, storefront, status, fulfillment (Amazon FBA or the seller), items, what the buyer paid, and, with costs.read, the fees, VAT, cost, and profit of each order in the shop’s currency. Newest first. Cancelled orders are left out.',
  kind: 'read',
  scope: 'shop',
  input: z.object({
    days: z.coerce.number().int().min(1).max(365).default(30),
    storefront: z.string().max(100).optional(),
    productId: Id.optional().describe('Only orders with this product.'),
    search: z.string().trim().max(200).optional().describe('Order number or SKU contains.'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  }),
  output: z.object({
    currency: z.string(),
    total: z.number().int(),
    orders: z.array(OrderOut),
  }),
  permission: 'catalog.read',
  connectionScope: 'catalog:read',
  audit: { action: 'channels.orders.read' },
  idempotency: 'none',
  http: { method: 'GET', path: '/shops/{shopId}/channels/orders' },
  mcp: {
    exception:
      'Shown on the dashboard Channels page and the API. The MCP tool list is over its budget (Phase 2 D16).',
  },
  async handler(ctx, input) {
    const from = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);
    const currency = await shopCurrency(ctx.tx);
    const costs = canSeeCosts(ctx);
    const base = [from, currency, JSON.stringify(DEFAULT_VAT_RATES)];
    const search = input.search || null;
    const page = await ctx.tx.query<{
      channel: Channel;
      connection_id: string;
      marketplace_id: string;
      external_order_id: string;
      ordered_at: Date;
      status: string | null;
      fulfillment: 'channel' | 'merchant' | null;
      currency: string | null;
      paid: string | null;
      priced: boolean;
      total: number;
    }>(
      `with ${PROFIT_CTES},
       orders as (
         select sm.channel, sm.connection_id, sm.marketplace_id, sm.external_order_id,
           min(sm.ordered_at) as ordered_at, max(sm.order_status) as status,
           max(sm.fulfillment) as fulfillment, min(sm.currency) as currency,
           sum(sm.gross) as paid,
           bool_and(sm.gross > 0) as priced
         from sm
         where ($4::text is null or sm.connection_id::text || ':' || sm.marketplace_id = $4)
         group by 1, 2, 3, 4
         having ($5::uuid is null or bool_or(exists (
             select 1 from variants v where v.id = sm.variant_id and v.product_id = $5)))
           and ($6::text is null or sm.external_order_id ilike $6
             or bool_or(sm.sku_normalized like $7)))
       select orders.*, count(*) over ()::int as total from orders
       order by ordered_at desc, external_order_id
       limit $8 offset $9`,
      [
        ...base,
        input.storefront ?? null,
        input.productId ?? null,
        search ? `%${likeEscape(search)}%` : null,
        search ? `%${likeEscape(normalizeSku(search))}%` : null,
        input.limit,
        input.offset,
      ],
    );
    const orderIds = page.map((o) => o.external_order_id);
    const lines = orderIds.length
      ? await ctx.tx.query<{
          connection_id: string;
          external_order_id: string;
          sku: string | null;
          product_id: string | null;
          product_name: string | null;
          quantity: number;
          amount: string | null;
        }>(
          `with ${PROFIT_CTES}
           select sm.connection_id, sm.external_order_id, sm.sku, p.id as product_id,
             p.name as product_name, sm.quantity, sm.gross as amount
           from sm
           left join variants v on v.id = sm.variant_id
           left join products p on p.id = v.product_id
           where sm.external_order_id = any($4::text[])
           order by sm.external_line_id`,
          [...base, orderIds],
        )
      : [];
    const numbers =
      costs && orderIds.length
        ? await ctx.tx.query<ProfitSumsRow & { connection_id: string; external_order_id: string }>(
            `with ${PROFIT_CTES}
             select connection_id, external_order_id, ${PROFIT_SUMS} from facts
             where external_order_id = any($4::text[])
             group by 1, 2`,
            [...base, orderIds],
          )
        : [];
    const info = await storefrontInfo(ctx.tx);
    const byOrder = new Map(numbers.map((r) => [`${r.connection_id}/${r.external_order_id}`, r]));
    return {
      result: {
        currency,
        total: page[0]?.total ?? 0,
        orders: page.map((o) => {
          const market = o.channel === 'amazon' ? amazonMarketplace(o.marketplace_id) : null;
          const domain = info.shopify.get(o.connection_id);
          const url =
            o.channel === 'amazon'
              ? market
                ? `${market.sellerCentral}/orders-v3/order/${encodeURIComponent(o.external_order_id)}`
                : null
              : domain
                ? `https://admin.shopify.com/store/${domain.replace(/\.myshopify\.com$/, '')}/orders/${o.external_order_id}`
                : null;
          return {
            key: `${o.connection_id}:${o.marketplace_id}`,
            channel: o.channel,
            storefront: storefrontName(o.channel, o.connection_id, o.marketplace_id, info.shopify),
            orderId: o.external_order_id,
            orderedAt: iso(o.ordered_at) as string,
            status: o.status,
            fulfillment: o.fulfillment,
            url,
            orderCurrency: o.currency,
            paid: o.priced && o.paid !== null ? Number(o.paid).toFixed(2) : null,
            lines: lines
              .filter(
                (l) =>
                  l.connection_id === o.connection_id &&
                  l.external_order_id === o.external_order_id,
              )
              .map((l) => ({
                sku: l.sku,
                productId: l.product_id,
                productName: l.product_name,
                quantity: l.quantity,
                amount: Number(l.amount) > 0 ? Number(l.amount).toFixed(2) : null,
              })),
            numbers: costs
              ? profitNumbers(byOrder.get(`${o.connection_id}/${o.external_order_id}`))
              : null,
          };
        }),
      },
      audit: { targetType: 'shop', targetId: ctx.shopId },
    };
  },
});

// One product on every channel -------------------------------------------------------------------

const ListingOut = z.object({
  sku: z.string(),
  asin: z.string().nullable(),
  title: z.string().nullable(),
  status: z.enum(['active', 'inactive', 'draft', 'archived']),
  price: DecimalString.nullable(),
  currency: z.string().nullable(),
  url: z.string().nullable(),
  productType: z.string().nullable(),
  condition: z.string().nullable(),
  fulfillment: z.enum(['channel', 'merchant']).nullable(),
  quantity: z.number().int().nullable(),
  shippingTemplateId: z.string().nullable(),
  shippingTemplateName: z.string().nullable(),
  issues: z.array(z.object({ severity: z.string(), message: z.string() })),
  feeEstimate: z
    .object({
      price: DecimalString,
      currency: z.string(),
      total: DecimalString,
      fees: z.array(z.object({ type: z.string(), amount: DecimalString })),
      estimatedAt: z.string(),
    })
    .nullable()
    .describe('Amazon’s fees for one unit at the listing price.'),
  refreshedAt: z.string(),
});

const ChangeOut = z.object({
  changeId: Id,
  connectionId: Id,
  marketplaceId: z.string(),
  sku: z.string(),
  kind: z.enum(['update', 'offer']),
  changes: z.record(z.string(), z.unknown()),
  status: z.enum(['queued', 'accepted', 'invalid', 'failed']),
  issues: z.array(z.object({ severity: z.string(), message: z.string() })),
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const getChannelProduct = defineOperation({
  id: 'channels.product',
  summary: 'One product on every sales channel: listings, fees, and profit per storefront',
  description:
    'Use this for one product across channels: per storefront, its revenue, fees by type, refunds, VAT, cost, and profit (with costs.read); and per Amazon marketplace of each connected seller account, its listings with price, quantity, shipping template, fulfillment, issues, and Amazon’s fee estimate, the shipping templates to choose from, and recent listing changes asked for in Airstock.',
  kind: 'read',
  scope: 'shop',
  input: z.object({
    productId: Id,
    days: z.coerce.number().int().min(1).max(365).default(30),
  }),
  output: z.object({
    product: z.object({
      productId: Id,
      name: z.string(),
      thumbnail: z.string().nullable(),
      variants: z.array(z.object({ variantId: Id, sku: z.string().nullable(), name: z.string() })),
    }),
    currency: z.string(),
    totals: Numbers.nullable().describe('Null without costs.read.'),
    storefronts: z.array(
      z.object({
        key: z.string(),
        channel: ChannelEnum,
        name: z.string(),
        numbers: Numbers.nullable(),
        feesByType: z.array(
          z.object({ kind: z.string(), type: z.string(), amount: DecimalString }),
        ),
      }),
    ),
    amazon: z.array(
      z.object({
        connectionId: Id,
        sellingPartnerId: z.string(),
        marketplaces: z.array(
          z.object({
            marketplaceId: z.string(),
            name: z.string(),
            currency: z.string(),
            listings: z.array(ListingOut),
            shippingTemplates: z.array(z.object({ id: z.string(), name: z.string() })),
          }),
        ),
      }),
    ),
    changes: z.array(ChangeOut),
  }),
  permission: 'catalog.read',
  connectionScope: 'catalog:read',
  audit: { action: 'channels.product.read' },
  idempotency: 'none',
  http: { method: 'GET', path: '/shops/{shopId}/channels/products/{productId}' },
  mcp: {
    exception:
      'Shown on the dashboard Channels page and the API. The MCP tool list is over its budget (Phase 2 D16).',
  },
  async handler(ctx, input) {
    const [product] = await ctx.tx.query<{ id: string; name: string }>(
      'select id, name from products where id = $1',
      [input.productId],
    );
    if (!product) throw errors.notFound('Product');
    const variants = await ctx.tx.query<{
      id: string;
      sku: string | null;
      sku_normalized: string | null;
      name: string | null;
    }>(
      `select id, sku, sku_normalized, coalesce(nullif(name, ''), sku, 'Variant') as name
       from variants where product_id = $1 and status <> 'archived'
       order by is_default desc, created_at`,
      [input.productId],
    );
    const variantIds = variants.map((v) => v.id);
    const from = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);
    const currency = await shopCurrency(ctx.tx);
    const costs = canSeeCosts(ctx);
    const base = [from, currency, JSON.stringify(DEFAULT_VAT_RATES)];
    const info = await storefrontInfo(ctx.tx);

    const fronts = costs
      ? await ctx.tx.query<FrontRow>(
          `with ${PROFIT_CTES}
           select channel, connection_id, marketplace_id, ${PROFIT_SUMS} from facts
           where variant_id = any($4::uuid[]) group by 1, 2, 3`,
          [...base, variantIds],
        )
      : [];
    const fees = costs
      ? await ctx.tx.query<{
          connection_id: string;
          marketplace_id: string;
          kind: string;
          type: string;
          amount: string | null;
        }>(
          `with ${PROFIT_CTES}
           select fl.connection_id, fl.marketplace_id, fl.kind, fl.type,
             sum(convert_currency(fl.amount, fl.currency, $2, fl.dated_at::date)) as amount
           from fl where fl.variant_id = any($4::uuid[])
           group by 1, 2, 3, 4
           union all
           select est.connection_id, est.marketplace_id, 'fee', 'Estimated (not posted yet)',
             sum(convert_currency(est.amount, est.currency, $2, est.ordered_at::date))
           from est where est.variant_id = any($4::uuid[])
           group by 1, 2
           order by 1, 2, 5`,
          [...base, variantIds],
        )
      : [];
    const [totals] = costs
      ? await ctx.tx.query<ProfitSumsRow>(
          `with ${PROFIT_CTES}
           select ${PROFIT_SUMS} from facts where variant_id = any($4::uuid[])`,
          [...base, variantIds],
        )
      : [];

    // Amazon listings of the product's SKUs, per connected account and marketplace.
    const skus = variants.map((v) => v.sku_normalized).filter((s): s is string => Boolean(s));
    const accounts = await ctx.tx.query<{
      id: string;
      selling_partner_id: string;
      home_marketplace_id: string;
      marketplaces: Array<{ id: string; name: string; currency: string }>;
    }>(
      `select id, selling_partner_id, home_marketplace_id, marketplaces from amazon_connections
       where status = 'active' order by created_at`,
    );
    const listings = accounts.length
      ? await ctx.tx.query<{
          connection_id: string;
          marketplace_id: string;
          sku: string;
          external_product_id: string | null;
          title: string | null;
          status: 'active' | 'inactive' | 'draft' | 'archived';
          price: string | null;
          currency: string | null;
          url: string | null;
          details: Record<string, unknown> | null;
          fee_estimate: Record<string, unknown> | null;
          refreshed_at: Date;
        }>(
          `select connection_id, marketplace_id, sku, external_product_id, title, status, price,
             currency, url, details, fee_estimate, refreshed_at
           from channel_listings
           where channel = 'amazon' and sku_normalized = any($1::text[])
           order by sku`,
          [skus],
        )
      : [];
    const templates = accounts.length
      ? await ctx.tx.query<{
          connection_id: string;
          marketplace_id: string;
          template_id: string;
          name: string;
        }>(
          `select connection_id, marketplace_id, template_id, name from amazon_shipping_templates
           order by name`,
        )
      : [];
    const changes = await ctx.tx.query<{
      id: string;
      connection_id: string;
      marketplace_id: string;
      sku: string;
      kind: 'update' | 'offer';
      changes: Record<string, unknown>;
      status: 'queued' | 'accepted' | 'invalid' | 'failed';
      issues: Array<{ severity: string; message: string }>;
      error: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `select c.id, c.connection_id, c.marketplace_id, c.sku, c.kind, c.changes, c.status,
         c.issues, c.error, c.created_at, c.updated_at
       from amazon_listing_changes c
       where upper(regexp_replace(trim(c.sku), '\\s+', ' ', 'g')) = any($1::text[])
         and c.created_at > now() - interval '30 days'
       order by c.created_at desc limit 30`,
      [skus],
    );
    const { pictures } = await primaryPictures(ctx, { productIds: [product.id] });
    const fixed = (v: string | null) => (v === null ? null : Number(v).toFixed(2));
    const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

    const keys = new Set<string>(fronts.map((f) => `${f.connection_id}:${f.marketplace_id}`));
    for (const f of fees) keys.add(`${f.connection_id}:${f.marketplace_id}`);
    const byKey = new Map(fronts.map((f) => [`${f.connection_id}:${f.marketplace_id}`, f]));

    return {
      result: {
        product: {
          productId: product.id,
          name: product.name,
          thumbnail: pictures[0]?.thumbnail?.url ?? null,
          variants: variants.map((v) => ({ variantId: v.id, sku: v.sku, name: v.name ?? '' })),
        },
        currency,
        totals: costs ? profitNumbers(totals) : null,
        storefronts: [...keys]
          .map((key) => {
            const [connectionId = '', marketplaceId = ''] = key.split(':');
            const f = byKey.get(key);
            const channel: Channel = info.shopify.has(connectionId) ? 'shopify' : 'amazon';
            return {
              key,
              channel,
              name: storefrontName(channel, connectionId, marketplaceId, info.shopify),
              numbers: costs ? profitNumbers(f) : null,
              feesByType: fees
                .filter(
                  (x) => `${x.connection_id}:${x.marketplace_id}` === key && x.amount !== null,
                )
                .map((x) => ({ kind: x.kind, type: x.type, amount: fixed(x.amount) as string })),
            };
          })
          .sort((a, b) =>
            a.channel === b.channel
              ? a.name.localeCompare(b.name)
              : a.channel === 'shopify'
                ? -1
                : 1,
          ),
        amazon: accounts.map((a) => {
          const markets = [...a.marketplaces].sort(
            (x, y) =>
              Number(y.id === a.home_marketplace_id) - Number(x.id === a.home_marketplace_id) ||
              x.name.localeCompare(y.name),
          );
          return {
            connectionId: a.id,
            sellingPartnerId: a.selling_partner_id,
            marketplaces: markets.map((m) => {
              const names = new Map(
                templates
                  .filter((t) => t.connection_id === a.id && t.marketplace_id === m.id)
                  .map((t) => [t.template_id, t.name]),
              );
              return {
                marketplaceId: m.id,
                name: amazonMarketplace(m.id)?.name ?? m.name,
                currency: m.currency,
                shippingTemplates: [...names].map(([id, name]) => ({ id, name })),
                listings: listings
                  .filter((l) => l.connection_id === a.id && l.marketplace_id === m.id)
                  .map((l) => {
                    const d = l.details ?? {};
                    const templateId = text(d.shippingTemplateId);
                    const fe = l.fee_estimate as {
                      price?: string;
                      currency?: string;
                      total?: string;
                      fees?: Array<{ type: string; amount: string }>;
                      estimatedAt?: string;
                    } | null;
                    return {
                      sku: l.sku,
                      asin: l.external_product_id,
                      title: l.title,
                      status: l.status,
                      price: fixed(l.price),
                      currency: l.currency,
                      url: l.url,
                      productType: text(d.productType),
                      condition: text(d.condition),
                      fulfillment:
                        d.fulfillment === 'channel' || d.fulfillment === 'merchant'
                          ? (d.fulfillment as 'channel' | 'merchant')
                          : null,
                      quantity: typeof d.quantity === 'number' ? d.quantity : null,
                      shippingTemplateId: templateId,
                      shippingTemplateName: templateId ? (names.get(templateId) ?? null) : null,
                      issues: Array.isArray(d.issues)
                        ? (d.issues as Array<{ severity: string; message: string }>)
                        : [],
                      feeEstimate:
                        fe?.total && fe.currency && fe.price
                          ? {
                              price: Number(fe.price).toFixed(2),
                              currency: fe.currency,
                              total: Number(fe.total).toFixed(2),
                              fees: (fe.fees ?? []).map((x) => ({
                                type: x.type,
                                amount: Number(x.amount).toFixed(2),
                              })),
                              estimatedAt: fe.estimatedAt ?? '',
                            }
                          : null,
                      refreshedAt: iso(l.refreshed_at) as string,
                    };
                  }),
              };
            }),
          };
        }),
        changes: changes.map((c) => ({
          changeId: c.id,
          connectionId: c.connection_id,
          marketplaceId: c.marketplace_id,
          sku: c.sku,
          kind: c.kind,
          changes: c.changes,
          status: c.status,
          issues: c.issues,
          error: c.error,
          createdAt: iso(c.created_at) as string,
          updatedAt: iso(c.updated_at) as string,
        })),
      },
      audit: { targetType: 'product', targetId: product.id },
    };
  },
});

// Storefront settings ---------------------------------------------------------------------------

export const updateStorefrontSettings = defineOperation({
  id: 'channels.settings.update',
  summary: 'Set the VAT rate profit takes out for one storefront',
  description:
    'Sets the VAT rate taken out of what buyers paid on one storefront where the channel does not report the tax (Amazon’s EU prices include VAT). null goes back to the marketplace country’s standard rate.',
  kind: 'command',
  scope: 'shop',
  input: z.object({
    storefront: z.string().max(100).describe('The storefront key, connectionId:marketplaceId.'),
    vatRate: z.number().min(0).max(0.5).nullable(),
  }),
  output: z.object({ storefront: z.string(), vatRate: z.number().nullable() }),
  permission: 'connections.manage',
  connectionScope: 'session',
  audit: { action: 'channels.settings.updated' },
  idempotency: 'required',
  http: { method: 'POST', path: '/shops/{shopId}/channels/settings' },
  mcp: { exception: 'Dashboard setup: a storefront’s VAT rate is set on the Channels page.' },
  async handler(ctx, input) {
    const [connectionId = '', marketplaceId = ''] = input.storefront.split(':');
    if (!/^[0-9a-f-]{36}$/.test(connectionId)) {
      throw errors.validation([{ path: 'storefront', message: 'Unknown storefront.' }]);
    }
    const [conn] = await ctx.tx.query<{ channel: Channel }>(
      `select 'shopify'::text as channel from shopify_connections where id = $1 and $2 = ''
       union all
       select 'amazon' from amazon_connections where id = $1 and $2 <> ''`,
      [connectionId, marketplaceId],
    );
    if (!conn) throw errors.notFound('Storefront');
    await ctx.tx.query(
      `insert into channel_storefront_settings (shop_id, channel, connection_id, marketplace_id,
         vat_rate)
       values (app_shop_id(), $1, $2, $3, $4)
       on conflict (shop_id, channel, connection_id, marketplace_id) do update set
         vat_rate = excluded.vat_rate, updated_at = now()`,
      [conn.channel, connectionId, marketplaceId, input.vatRate],
    );
    return {
      result: { storefront: input.storefront, vatRate: input.vatRate },
      audit: {
        targetType: 'shop',
        targetId: ctx.shopId,
        changes: { storefront: input.storefront, vatRate: input.vatRate },
      },
    };
  },
});

export const channelProfitOperations = [
  getChannelProfit,
  listChannelOrders,
  getChannelProduct,
  updateStorefrontSettings,
] as const;
