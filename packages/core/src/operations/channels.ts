import { z } from 'zod';
import { amazonMarketplace } from '../channels/marketplaces.ts';
import { CHANNEL_REFRESH_TOPIC, type Channel, queueRefresh } from '../channels/store.ts';
import { AppError, errors } from '../errors.ts';
import { primaryPictures } from '../media/library.ts';
import { defineOperation } from '../registry.ts';
import { DecimalString, Id, iso, normalizeSku } from '../schemas.ts';

// Sales channels overview (ADR 0039): every product with, per connected storefront (a Shopify
// store, or one Amazon marketplace), whether it is listed and buyable, at which price, and what
// it sold in a period. Channel data comes from the refresh jobs (packages/shopify, packages/amazon);
// it is matched to the catalog here, by the Shopify variant map first and then by SKU, so a map
// or SKU changed later shows without reading the channel again.

const ChannelEnum = z.enum(['shopify', 'amazon']);
const ListingStatus = z.enum(['active', 'inactive', 'draft', 'archived']);
const Money = z.object({ currency: z.string(), amount: DecimalString });

const Refresh = z.object({
  status: z.enum(['queued', 'running', 'waiting', 'done', 'failed']),
  requestedAt: z.string(),
  finishedAt: z.string().nullable().describe('When the numbers were last read from the channel.'),
  lastError: z.string().nullable(),
  warning: z
    .string()
    .nullable()
    .describe('Parts the last read skipped, such as fees when the app lacks the finance role.'),
});

const Storefront = z.object({
  key: z.string().describe('connectionId:marketplaceId (empty marketplace for Shopify).'),
  channel: ChannelEnum,
  connectionId: Id,
  marketplaceId: z.string().nullable(),
  name: z.string().describe('Shopify: the store address. Amazon: the marketplace, as Amazon.de.'),
  refresh: Refresh.nullable(),
  totals: z.object({
    productsListed: z.number().int().describe('Active Airstock products with any listing here.'),
    productsActive: z.number().int().describe('Active Airstock products buyers can order here.'),
    listings: z.number().int(),
    activeListings: z.number().int(),
    unmatchedListings: z
      .number()
      .int()
      .describe('Listings whose SKU (or Shopify variant map) matches no Airstock variant.'),
    units: z.number().int().describe('Units sold in the period (all listings, matched or not).'),
    sales: z
      .array(Money)
      .describe('What buyers paid in the period, after discounts, with shipping left out.'),
  }),
});

const ProductStorefront = z.object({
  key: z.string(),
  status: z.enum(['active', 'inactive', 'draft', 'archived']),
  listings: z.number().int(),
  activeListings: z.number().int(),
  priceMin: DecimalString.nullable(),
  priceMax: DecimalString.nullable(),
  compareAtPrice: DecimalString.nullable(),
  currency: z.string().nullable(),
  url: z.string().nullable(),
  units: z.number().int(),
  sales: z.array(Money),
});

const ProductRow = z.object({
  productId: Id,
  name: z.string(),
  sku: z.string().nullable(),
  variants: z.number().int(),
  thumbnail: z.string().nullable(),
  units: z.number().int().describe('Units sold in the period on every storefront.'),
  storefronts: z
    .array(ProductStorefront)
    .describe('Storefronts where the product is listed or sold; absent means not listed there.'),
});

const Unmatched = z.object({
  key: z.string(),
  externalId: z.string(),
  sku: z.string().nullable(),
  title: z.string().nullable(),
  status: ListingStatus,
  price: DecimalString.nullable(),
  currency: z.string().nullable(),
  units: z.number().int(),
});

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Active connections of every channel. */
const CONNECTIONS_CTE = `conn as (
  select 'shopify'::text as channel, s.id as connection_id from shopify_connections s
  where s.status = 'active'
  union all
  select 'amazon', a.id from amazon_connections a where a.status = 'active')`;

/** Listings with the Airstock variant they sell: the Shopify variant map, else the SKU. */
const LISTINGS_CTE = `lm as (
  select l.channel, l.connection_id, coalesce(l.marketplace_id, '') as marketplace_id,
    l.external_id, l.sku, l.title, l.status, l.price, l.compare_at_price, l.currency, l.url,
    coalesce(m.variant_id, v.id) as variant_id
  from channel_listings l
  join conn c on c.channel = l.channel and c.connection_id = l.connection_id
  left join shopify_variant_maps m on l.channel = 'shopify'
    and m.connection_id = l.connection_id and m.shopify_variant_id = l.external_id
  left join variants v on v.sku_normalized = l.sku_normalized)`;

/** Order lines of the period ($1) with the variant they sold, matched as listings are. */
const SALES_CTE = `sm as (
  select s.channel, s.connection_id, coalesce(s.marketplace_id, '') as marketplace_id,
    s.listing_external_id, s.quantity, s.amount, s.currency,
    coalesce(m.variant_id, v.id) as variant_id
  from channel_sales_lines s
  join conn c on c.channel = s.channel and c.connection_id = s.connection_id
  left join shopify_variant_maps m on s.channel = 'shopify'
    and m.connection_id = s.connection_id and m.shopify_variant_id = s.listing_external_id
  left join variants v on v.sku_normalized = s.sku_normalized
  where s.ordered_at >= $1 and not s.cancelled)`;

const statusRank = `case when bool_or(lm.status = 'active') then 'active'
  when bool_or(lm.status = 'inactive') then 'inactive'
  when bool_or(lm.status = 'draft') then 'draft' else 'archived' end`;

const fixed = (value: string | number | null) => (value === null ? null : Number(value).toFixed(2));

export const getChannelsOverview = defineOperation({
  id: 'channels.overview',
  summary: 'Products on each sales channel: listed or not, price, and sales',
  description:
    'Use this when someone asks which products are on Shopify or Amazon, how many are published, at which price, or what sold there. Returns one entry per connected storefront (a Shopify store, or an Amazon marketplace) with how many active products are listed and buyable there and the units and sales of the period, then a page of products with, per storefront, the listing status (active = buyers can order it), price range, and units and sales. A storefront missing from a product means it is not listed there. Numbers are as last read from the channel (refresh.finishedAt).',
  kind: 'read',
  scope: 'shop',
  input: z.object({
    days: z.coerce.number().int().min(1).max(365).default(30).describe('The sales period.'),
    search: z.string().trim().max(200).optional().describe('Product name or SKU contains.'),
    notListedOn: z
      .string()
      .max(100)
      .optional()
      .describe('A storefront key: only products buyers cannot order there.'),
    sort: z.enum(['name', 'units']).default('units'),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  }),
  output: z.object({
    days: z.number().int(),
    from: z.string(),
    catalogProducts: z.number().int().describe('Active products in the catalog.'),
    storefronts: z.array(Storefront),
    total: z.number().int().describe('Products matching the search and filter.'),
    products: z.array(ProductRow),
    unmatched: z
      .array(Unmatched)
      .describe('Listings that match no Airstock variant, most sold first (at most 100).'),
  }),
  permission: 'catalog.read',
  connectionScope: 'catalog:read',
  audit: { action: 'channels.overview.read' },
  idempotency: 'none',
  http: { method: 'GET', path: '/shops/{shopId}/channels' },
  mcp: {
    exception:
      'Shown on the dashboard Channels page and the API. The MCP tool list is over its budget (Phase 2 D16), so an AI tool waits for a merge with an existing one.',
  },
  async handler(ctx, input) {
    const from = new Date(Date.now() - input.days * 24 * 60 * 60 * 1000);
    const search = input.search ? input.search : null;
    const namePattern = search ? `%${likeEscape(search)}%` : null;
    const skuPattern = search ? `%${likeEscape(normalizeSku(search))}%` : null;

    // Storefronts: each active connection (Amazon: per marketplace with listings or sales, and
    // the marketplace it was connected from), with its totals.
    const fronts = await ctx.tx.query<{
      channel: Channel;
      connection_id: string;
      marketplace_id: string;
      name: string;
      refresh_status: z.infer<typeof Refresh>['status'] | null;
      requested_at: Date | null;
      finished_at: Date | null;
      last_error: string | null;
      warning: string | null;
      listings: number;
      active_listings: number;
      unmatched: number;
      products_listed: number;
      products_active: number;
      units: number;
      sales: Array<{ currency: string; amount: string }>;
    }>(
      `with ${CONNECTIONS_CTE}, ${LISTINGS_CTE}, ${SALES_CTE},
       keys as (
         select 'shopify'::text as channel, s.id as connection_id, '' as marketplace_id,
           s.shop_domain as name
         from shopify_connections s where s.status = 'active'
         union
         select 'amazon', a.id, a.home_marketplace_id, a.home_marketplace_id
         from amazon_connections a where a.status = 'active'
         union
         select lm.channel, lm.connection_id, lm.marketplace_id, lm.marketplace_id
         from lm where lm.channel = 'amazon'
         union
         select sm.channel, sm.connection_id, sm.marketplace_id, sm.marketplace_id
         from sm where sm.channel = 'amazon'),
       lt as (
         select lm.connection_id, lm.marketplace_id, count(*)::int as listings,
           count(*) filter (where lm.status = 'active')::int as active_listings,
           count(*) filter (where lm.variant_id is null)::int as unmatched,
           count(distinct v.product_id) filter (where p.status = 'active')::int as products_listed,
           count(distinct v.product_id)
             filter (where p.status = 'active' and lm.status = 'active')::int as products_active
         from lm
         left join variants v on v.id = lm.variant_id
         left join products p on p.id = v.product_id
         group by 1, 2),
       st as (
         select sm.connection_id, sm.marketplace_id, sum(sm.quantity)::int as units,
           json_agg(json_build_object('currency', sm.currency, 'amount', sm.amount)) as sales
         from (select connection_id, marketplace_id, currency, sum(quantity) as quantity,
                 sum(amount) as amount
               from sm where currency is not null group by 1, 2, 3) sm
         group by 1, 2),
       su as (
         select connection_id, marketplace_id, sum(quantity)::int as units from sm group by 1, 2)
       select k.channel, k.connection_id, k.marketplace_id, k.name,
         r.status as refresh_status, r.requested_at, r.finished_at, r.last_error, r.warning,
         coalesce(lt.listings, 0) as listings, coalesce(lt.active_listings, 0) as active_listings,
         coalesce(lt.unmatched, 0) as unmatched,
         coalesce(lt.products_listed, 0) as products_listed,
         coalesce(lt.products_active, 0) as products_active,
         coalesce(su.units, 0) as units, coalesce(st.sales, '[]'::json) as sales
       from keys k
       left join amazon_connections a on k.channel = 'amazon' and a.id = k.connection_id
       left join channel_refreshes r on r.channel = k.channel and r.connection_id = k.connection_id
       left join lt on lt.connection_id = k.connection_id and lt.marketplace_id = k.marketplace_id
       left join st on st.connection_id = k.connection_id and st.marketplace_id = k.marketplace_id
       left join su on su.connection_id = k.connection_id and su.marketplace_id = k.marketplace_id
       order by k.channel desc, k.connection_id, a.home_marketplace_id = k.marketplace_id desc,
         k.name`,
      [from],
    );

    const [counts] = await ctx.tx.query<{ n: number }>(
      `select count(*)::int as n from products where status = 'active'`,
    );

    // A page of products, best sellers first by default.
    const page = await ctx.tx.query<{
      id: string;
      name: string;
      sku: string | null;
      variant_count: number;
      units: number;
      total: number;
    }>(
      `with ${CONNECTIONS_CTE}, ${LISTINGS_CTE}, ${SALES_CTE},
       sold as (
         select v.product_id, sum(sm.quantity)::int as units
         from sm join variants v on v.id = sm.variant_id group by 1),
       prod as (
         select p.id, p.name,
           (select count(*) from variants v where v.product_id = p.id and v.status = 'active')::int
             as variant_count,
           (select v.sku from variants v where v.product_id = p.id
             order by v.is_default desc, v.status = 'active' desc, v.created_at limit 1) as sku,
           coalesce(s.units, 0) as units
         from products p
         left join sold s on s.product_id = p.id
         where p.status = 'active'
           and ($2::text is null or p.name ilike $2 or exists (
             select 1 from variants v where v.product_id = p.id and v.sku_normalized like $3))
           and ($4::text is null or not exists (
             select 1 from lm join variants v on v.id = lm.variant_id
             where v.product_id = p.id and lm.status = 'active'
               and lm.connection_id::text || ':' || lm.marketplace_id = $4)))
       select prod.*, count(*) over ()::int as total from prod
       order by case when $5 = 'units' then prod.units end desc nulls last, prod.name, prod.id
       limit $6 offset $7`,
      [
        from,
        namePattern,
        skuPattern,
        input.notListedOn ?? null,
        input.sort,
        input.limit,
        input.offset,
      ],
    );
    const ids = page.map((p) => p.id);

    const listed = ids.length
      ? await ctx.tx.query<{
          product_id: string;
          connection_id: string;
          marketplace_id: string;
          status: 'active' | 'inactive' | 'draft' | 'archived';
          listings: number;
          active_listings: number;
          price_min: string | null;
          price_max: string | null;
          compare_at: string | null;
          currency: string | null;
          url: string | null;
        }>(
          `with ${CONNECTIONS_CTE}, ${LISTINGS_CTE}
           select v.product_id, lm.connection_id, lm.marketplace_id, ${statusRank} as status,
             count(*)::int as listings,
             count(*) filter (where lm.status = 'active')::int as active_listings,
             coalesce(min(lm.price) filter (where lm.status = 'active'), min(lm.price)) as price_min,
             coalesce(max(lm.price) filter (where lm.status = 'active'), max(lm.price)) as price_max,
             max(lm.compare_at_price) filter (where lm.status = 'active') as compare_at,
             min(lm.currency) as currency,
             coalesce(min(lm.url) filter (where lm.status = 'active'), min(lm.url)) as url
           from lm join variants v on v.id = lm.variant_id
           where v.product_id = any($1::uuid[])
           group by 1, 2, 3`,
          [ids],
        )
      : [];
    const sold = ids.length
      ? await ctx.tx.query<{
          product_id: string;
          connection_id: string;
          marketplace_id: string;
          currency: string | null;
          units: number;
          amount: string | null;
        }>(
          `with ${CONNECTIONS_CTE}, ${SALES_CTE}
           select v.product_id, sm.connection_id, sm.marketplace_id, sm.currency,
             sum(sm.quantity)::int as units, sum(sm.amount) as amount
           from sm join variants v on v.id = sm.variant_id
           where v.product_id = any($2::uuid[])
           group by 1, 2, 3, 4`,
          [from, ids],
        )
      : [];

    const unmatched = await ctx.tx.query<{
      connection_id: string;
      marketplace_id: string;
      external_id: string;
      sku: string | null;
      title: string | null;
      status: 'active' | 'inactive' | 'draft' | 'archived';
      price: string | null;
      currency: string | null;
      units: number;
    }>(
      `with ${CONNECTIONS_CTE}, ${LISTINGS_CTE}, ${SALES_CTE},
       units as (
         select connection_id, listing_external_id, sum(quantity)::int as units
         from sm group by 1, 2)
       select lm.connection_id, lm.marketplace_id, lm.external_id, lm.sku, lm.title, lm.status,
         lm.price, lm.currency, coalesce(u.units, 0) as units
       from lm
       left join units u on u.connection_id = lm.connection_id
         and u.listing_external_id = lm.external_id
       where lm.variant_id is null
       order by coalesce(u.units, 0) desc, lm.status = 'active' desc, lm.sku nulls last
       limit 100`,
      [from],
    );

    const { pictures } = ids.length
      ? await primaryPictures(ctx, { productIds: ids })
      : { pictures: [] };
    const thumbnails = new Map(pictures.map((p) => [p.recordId, p.thumbnail?.url ?? null]));
    const key = (connectionId: string, marketplaceId: string) => `${connectionId}:${marketplaceId}`;

    // Grouped by connection as the query returns them (Shopify first); within an Amazon account
    // the marketplace it was connected from comes first, then the others by name.
    const firstRow = new Map<string, number>();
    fronts.forEach((f, i) => {
      if (!firstRow.has(f.connection_id)) firstRow.set(f.connection_id, i);
    });
    const displayName = (f: (typeof fronts)[number]) =>
      f.channel === 'amazon'
        ? (amazonMarketplace(f.marketplace_id)?.name ?? f.marketplace_id)
        : f.name;
    const storefronts = fronts
      .map((f, i) => ({
        f,
        rank: [
          firstRow.get(f.connection_id)!,
          i === firstRow.get(f.connection_id) ? 0 : 1,
        ] as const,
      }))
      .sort(
        (a, b) =>
          a.rank[0] - b.rank[0] ||
          a.rank[1] - b.rank[1] ||
          displayName(a.f).localeCompare(displayName(b.f)),
      )
      .map(({ f }) => {
        const market = f.channel === 'amazon' ? amazonMarketplace(f.marketplace_id) : null;
        return {
          key: key(f.connection_id, f.marketplace_id),
          channel: f.channel,
          connectionId: f.connection_id,
          marketplaceId: f.marketplace_id || null,
          name: f.channel === 'amazon' ? (market?.name ?? `Amazon ${f.marketplace_id}`) : f.name,
          refresh: f.refresh_status
            ? {
                status: f.refresh_status,
                requestedAt: iso(f.requested_at) as string,
                finishedAt: iso(f.finished_at),
                lastError: f.last_error,
                warning: f.warning,
              }
            : null,
          totals: {
            productsListed: f.products_listed,
            productsActive: f.products_active,
            listings: f.listings,
            activeListings: f.active_listings,
            unmatchedListings: f.unmatched,
            units: f.units,
            sales: f.sales
              .filter((s) => s.currency && s.amount !== null)
              .map((s) => ({ currency: s.currency, amount: fixed(s.amount) as string })),
          },
        };
      });

    const products = page.map((p) => {
      const byKey = new Map<string, z.infer<typeof ProductStorefront>>();
      const entry = (k: string) => {
        let e = byKey.get(k);
        if (!e) {
          e = {
            key: k,
            status: 'archived',
            listings: 0,
            activeListings: 0,
            priceMin: null,
            priceMax: null,
            compareAtPrice: null,
            currency: null,
            url: null,
            units: 0,
            sales: [],
          };
          byKey.set(k, e);
        }
        return e;
      };
      for (const l of listed) {
        if (l.product_id !== p.id) continue;
        const e = entry(key(l.connection_id, l.marketplace_id));
        e.status = l.status;
        e.listings = l.listings;
        e.activeListings = l.active_listings;
        e.priceMin = fixed(l.price_min);
        e.priceMax = fixed(l.price_max);
        e.compareAtPrice = fixed(l.compare_at);
        e.currency = l.currency;
        e.url = l.url;
      }
      for (const s of sold) {
        if (s.product_id !== p.id) continue;
        const e = entry(key(s.connection_id, s.marketplace_id));
        e.units += s.units;
        if (s.currency && s.amount !== null) {
          e.sales.push({ currency: s.currency, amount: fixed(s.amount) as string });
        }
      }
      return {
        productId: p.id,
        name: p.name,
        sku: p.sku,
        variants: p.variant_count,
        thumbnail: thumbnails.get(p.id) ?? null,
        units: p.units,
        storefronts: [...byKey.values()],
      };
    });

    return {
      result: {
        days: input.days,
        from: from.toISOString(),
        catalogProducts: counts?.n ?? 0,
        storefronts,
        total: page[0]?.total ?? 0,
        products,
        unmatched: unmatched.map((u) => ({
          key: key(u.connection_id, u.marketplace_id),
          externalId: u.external_id,
          sku: u.sku,
          title: u.title,
          status: u.status,
          price: fixed(u.price),
          currency: u.currency,
          units: u.units,
        })),
      },
      audit: { targetType: 'shop', targetId: ctx.shopId },
    };
  },
});

export const refreshChannels = defineOperation({
  id: 'channels.refresh',
  summary: 'Read listings, prices, and orders from the connected sales channels again',
  description:
    'Queues a new read of every connected Shopify store and Amazon account (or one connection): listings with their status and price, and recent orders. The overview shows the new numbers when the read finishes, usually within a minute; an Amazon order report can take a few minutes.',
  kind: 'command',
  scope: 'shop',
  input: z.object({ connectionId: Id.optional() }),
  output: z.object({
    queued: z.array(z.object({ channel: ChannelEnum, connectionId: Id })),
  }),
  permission: 'catalog.read',
  connectionScope: 'catalog:read',
  audit: { action: 'channels.refresh.requested' },
  idempotency: 'required',
  http: { method: 'POST', path: '/shops/{shopId}/channels/refresh' },
  mcp: {
    exception:
      'The dashboard asks for a refresh when it shows the overview; the schedule reads every few hours.',
  },
  async handler(ctx, input) {
    const rows = await ctx.tx.query<{ channel: Channel; connection_id: string }>(
      `select 'shopify'::text as channel, id as connection_id from shopify_connections
       where status = 'active' and ($1::uuid is null or id = $1)
       union all
       select 'amazon', id from amazon_connections
       where status = 'active' and ($1::uuid is null or id = $1)`,
      [input.connectionId ?? null],
    );
    if (input.connectionId && rows.length === 0) throw errors.notFound('Connection');
    const queued: Array<{ channel: Channel; connectionId: string }> = [];
    for (const r of rows) {
      if (await queueRefresh(ctx.tx, r.channel, r.connection_id)) {
        queued.push({ channel: r.channel, connectionId: r.connection_id });
      }
    }
    return {
      result: { queued },
      audit: {
        targetType: 'shop',
        targetId: ctx.shopId,
        changes: { queued: queued.length },
        ...(queued.length === 0 ? { outcome: 'no_change' as const } : {}),
      },
      outbox: queued.map((q) => ({ topic: CHANNEL_REFRESH_TOPIC, payload: q })),
    };
  },
});

// Amazon seller accounts -----------------------------------------------------------------------

const MarketplaceOut = z.object({
  id: z.string(),
  name: z.string(),
  countryCode: z.string(),
  currency: z.string(),
});

const AmazonConnectionOut = z.object({
  connectionId: Id,
  sellingPartnerId: z.string(),
  region: z.enum(['na', 'eu', 'fe']),
  homeMarketplaceId: z.string(),
  marketplaces: z.array(MarketplaceOut),
  status: z.enum(['active', 'disconnected']),
  ownApp: z.boolean().describe('Connected with the seller’s own developer app.'),
  createdAt: z.string(),
  disconnectedAt: z.string().nullable(),
});

interface AmazonRow {
  id: string;
  selling_partner_id: string;
  region: 'na' | 'eu' | 'fe';
  home_marketplace_id: string;
  marketplaces: Array<z.infer<typeof MarketplaceOut>>;
  status: 'active' | 'disconnected';
  client_id: string | null;
  created_at: Date;
  disconnected_at: Date | null;
}

const amazonOut = (r: AmazonRow) => ({
  connectionId: r.id,
  sellingPartnerId: r.selling_partner_id,
  region: r.region,
  homeMarketplaceId: r.home_marketplace_id,
  marketplaces: r.marketplaces,
  status: r.status,
  ownApp: r.client_id !== null,
  createdAt: iso(r.created_at) as string,
  disconnectedAt: iso(r.disconnected_at),
});

export const listAmazonConnections = defineOperation({
  id: 'amazon.connections.list',
  summary: 'List connected Amazon seller accounts',
  kind: 'read',
  scope: 'shop',
  input: z.object({}),
  output: z.object({ connections: z.array(AmazonConnectionOut) }),
  permission: 'shop.read',
  connectionScope: 'shop:read',
  audit: { action: 'amazon.connections.listed' },
  idempotency: 'none',
  http: { method: 'GET', path: '/shops/{shopId}/amazon/connections' },
  mcp: { exception: 'Dashboard setup: the Channels page lists the connected Amazon accounts.' },
  async handler(ctx) {
    const rows = await ctx.tx.query<AmazonRow>(
      `select id, selling_partner_id, region, home_marketplace_id, marketplaces, status,
         client_id, created_at, disconnected_at
       from amazon_connections
       order by status = 'active' desc, created_at desc limit 20`,
    );
    return {
      result: { connections: rows.map(amazonOut) },
      audit: { targetType: 'shop', targetId: ctx.shopId },
    };
  },
});

export const connectAmazonAccount = defineOperation({
  id: 'amazon.connections.connect',
  summary: 'Connect an Amazon seller account after the seller approved access',
  kind: 'command',
  scope: 'shop',
  input: z.object({
    sellingPartnerId: z.string().regex(/^[A-Z0-9]{6,40}$/),
    region: z.enum(['na', 'eu', 'fe']),
    homeMarketplaceId: z.string().regex(/^[A-Z0-9]{6,20}$/),
    marketplaces: z.array(MarketplaceOut).max(30),
    tokenKeyId: z.string().min(1).max(50),
    refreshTokenCiphertext: z.string().min(1).max(8000),
    clientId: z.string().min(1).max(200).nullable(),
    clientSecretCiphertext: z.string().min(1).max(4000).nullable(),
  }),
  output: z.object({ connectionId: Id, reconnected: z.boolean() }),
  permission: 'connections.manage',
  connectionScope: 'session',
  audit: { action: 'amazon.connection.connected' },
  idempotency: 'none',
  http: { method: 'POST', path: '/shops/{shopId}/amazon/connections' },
  mcp: { exception: 'Integration callback: runs only from the Amazon connect flow.' },
  async handler(ctx, input) {
    if (!ctx.membership) throw errors.forbidden('A shop membership is required.');
    if (!amazonMarketplace(input.homeMarketplaceId)) {
      throw errors.validation([{ path: 'homeMarketplaceId', message: 'Unknown marketplace.' }]);
    }
    const [existing] = await ctx.tx.query<{ id: string }>(
      `select id from amazon_connections
       where selling_partner_id = $1 and region = $2 and status = 'active' for update`,
      [input.sellingPartnerId, input.region],
    );
    const connectionId = existing?.id ?? ctx.newId();
    await ctx.tx.query(
      `insert into amazon_connections (shop_id, id, selling_partner_id, region,
         home_marketplace_id, marketplaces, token_key_id, refresh_token_ciphertext, client_id,
         client_secret_ciphertext, connected_by_membership_id)
       values (app_shop_id(), $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
       on conflict (shop_id, id) do update set
         home_marketplace_id = excluded.home_marketplace_id,
         marketplaces = excluded.marketplaces, token_key_id = excluded.token_key_id,
         refresh_token_ciphertext = excluded.refresh_token_ciphertext,
         client_id = excluded.client_id,
         client_secret_ciphertext = excluded.client_secret_ciphertext,
         updated_at = now(), version = amazon_connections.version + 1`,
      [
        connectionId,
        input.sellingPartnerId,
        input.region,
        input.homeMarketplaceId,
        JSON.stringify(input.marketplaces),
        input.tokenKeyId,
        input.refreshTokenCiphertext,
        input.clientId,
        input.clientSecretCiphertext,
        ctx.membership.id,
      ],
    );
    await queueRefresh(ctx.tx, 'amazon', connectionId);
    return {
      result: { connectionId, reconnected: Boolean(existing) },
      audit: {
        targetType: 'amazon_connection',
        targetId: connectionId,
        changes: {
          sellingPartnerId: input.sellingPartnerId,
          region: input.region,
          marketplaces: input.marketplaces.map((m) => m.id),
          ownApp: input.clientId !== null,
        },
      },
      outbox: [{ topic: CHANNEL_REFRESH_TOPIC, payload: { channel: 'amazon', connectionId } }],
    };
  },
});

export const disconnectAmazonAccount = defineOperation({
  id: 'amazon.connections.disconnect',
  summary: 'Disconnect an Amazon seller account',
  description:
    'Forgets the account’s access and stops reading it. Its listings and sales disappear from the overview. To also end the access on Amazon’s side, remove Airstock under Manage your apps in Seller Central.',
  kind: 'command',
  scope: 'shop',
  input: z.object({ connectionId: Id }),
  output: z.object({ connection: AmazonConnectionOut }),
  permission: 'connections.manage',
  connectionScope: 'session',
  audit: { action: 'amazon.connection.disconnected' },
  idempotency: 'required',
  http: { method: 'POST', path: '/shops/{shopId}/amazon/connections/{connectionId}/disconnect' },
  mcp: { exception: 'Dashboard setup: disconnecting a sales channel is a person’s decision.' },
  async handler(ctx, input) {
    const [row] = await ctx.tx.query<AmazonRow>(
      `update amazon_connections set status = 'disconnected', refresh_token_ciphertext = null,
         client_secret_ciphertext = null, disconnected_at = now(), updated_at = now(),
         version = version + 1
       where id = $1 and status = 'active'
       returning id, selling_partner_id, region, home_marketplace_id, marketplaces, status,
         client_id, created_at, disconnected_at`,
      [input.connectionId],
    );
    if (!row) {
      const [any] = await ctx.tx.query<{ id: string }>(
        'select id from amazon_connections where id = $1',
        [input.connectionId],
      );
      if (!any) throw errors.notFound('Amazon connection');
      throw new AppError(
        409,
        'amazon_not_connected',
        'This Amazon account is already disconnected.',
        'conflict',
      );
    }
    await ctx.tx.query(
      `delete from channel_listings where channel = 'amazon' and connection_id = $1`,
      [input.connectionId],
    );
    await ctx.tx.query(
      `delete from channel_sales_lines where channel = 'amazon' and connection_id = $1`,
      [input.connectionId],
    );
    await ctx.tx.query(
      `delete from channel_finance_lines where channel = 'amazon' and connection_id = $1`,
      [input.connectionId],
    );
    await ctx.tx.query('delete from amazon_shipping_templates where connection_id = $1', [
      input.connectionId,
    ]);
    await ctx.tx.query('delete from amazon_listing_changes where connection_id = $1', [
      input.connectionId,
    ]);
    return {
      result: { connection: amazonOut(row) },
      audit: { targetType: 'amazon_connection', targetId: row.id },
    };
  },
});

export const channelsOperations = [
  getChannelsOverview,
  refreshChannels,
  listAmazonConnections,
  disconnectAmazonAccount,
] as const;

/** The Amazon connect flow's callback: run through the pipeline, never routed (index.ts). */
export const amazonIntegrationCallbacks = [connectAmazonAccount] as const;
