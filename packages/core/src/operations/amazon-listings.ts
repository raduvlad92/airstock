import { z } from 'zod';
import { amazonMarketplace } from '../channels/marketplaces.ts';
import { errors } from '../errors.ts';
import { defineOperation } from '../registry.ts';
import { Id } from '../schemas.ts';

// Amazon listings changed from Airstock (ADR 0040): for one seller SKU, in any marketplace of
// the connected seller account (Amazon.de, .fr, .it, .es, .nl, .pl, .se, ...), its price, the
// quantity it offers when the seller ships it, its shipping template, and its title; or the
// product listed in a marketplace where the seller does not sell it yet (an offer on the same
// ASIN). The command records one change per marketplace; a job sends each to Amazon's Listings
// Items API and records what Amazon said.

/** Outbox topic of the job that sends listing changes to Amazon: { changeIds }. */
export const AMAZON_LISTING_TOPIC = 'amazon.listings.apply';

const Price = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,2})?$/, 'A price such as 24.90.')
  .refine((v) => Number(v) > 0, 'The price must be above zero.');

const MarketplaceChange = z.object({
  marketplaceId: z.string().regex(/^[A-Z0-9]{6,20}$/),
  price: Price.optional().describe('In the marketplace’s currency, VAT included as Amazon shows.'),
  quantity: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional()
    .describe('Units offered, for listings the seller ships (not Amazon FBA).'),
  shippingTemplateId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('One of the marketplace’s shipping templates (channels.product lists them).'),
  title: z.string().trim().min(1).max(200).optional(),
});

export const updateAmazonListings = defineOperation({
  id: 'amazon.listings.update',
  summary: 'Change an Amazon listing in one or more marketplaces, or list it in a new one',
  description:
    'Changes one seller SKU in the marketplaces given: price, quantity (for listings the seller ships), shipping template, and title. For a marketplace where the SKU is not listed yet, it is listed there as an offer on the same Amazon product (ASIN), copied from a marketplace where it is listed: a price is needed, and a quantity when the seller ships it. Amazon applies accepted changes within about 15 minutes; channels.product shows each change’s status and Amazon’s reasons when it refuses one.',
  kind: 'command',
  scope: 'shop',
  input: z.object({
    connectionId: Id,
    sku: z.string().trim().min(1).max(255),
    marketplaces: z.array(MarketplaceChange).min(1).max(30),
  }),
  output: z.object({
    changes: z.array(
      z.object({
        changeId: Id,
        marketplaceId: z.string(),
        kind: z.enum(['update', 'offer']),
        status: z.literal('queued'),
      }),
    ),
  }),
  permission: 'catalog.write',
  connectionScope: 'catalog:write',
  audit: { action: 'amazon.listings.update_requested' },
  idempotency: 'required',
  http: { method: 'POST', path: '/shops/{shopId}/amazon/listings' },
  mcp: {
    exception:
      'Dashboard Channels page and the API. The MCP tool list is over its budget (Phase 2 D16).',
  },
  async handler(ctx, input) {
    const [account] = await ctx.tx.query<{
      id: string;
      marketplaces: Array<{ id: string; name: string; currency: string }>;
    }>(`select id, marketplaces from amazon_connections where id = $1 and status = 'active'`, [
      input.connectionId,
    ]);
    if (!account) throw errors.notFound('Amazon connection');
    const listings = await ctx.tx.query<{
      marketplace_id: string;
      external_product_id: string | null;
      currency: string | null;
      details: {
        productType?: string | null;
        condition?: string | null;
        fulfillment?: 'channel' | 'merchant' | null;
        fulfillmentCode?: string | null;
      } | null;
    }>(
      `select marketplace_id, external_product_id, currency, details from channel_listings
       where channel = 'amazon' and connection_id = $1 and sku = $2`,
      [input.connectionId, input.sku],
    );
    const templates = await ctx.tx.query<{ marketplace_id: string; template_id: string }>(
      `select marketplace_id, template_id from amazon_shipping_templates where connection_id = $1`,
      [input.connectionId],
    );
    const byMarket = new Map(listings.map((l) => [l.marketplace_id, l]));
    // The listing to copy an offer from: the one Amazon knows the product type of.
    const source =
      listings.find((l) => l.external_product_id && l.details?.productType) ??
      listings.find((l) => l.external_product_id);

    const issues: Array<{ path: string; message: string }> = [];
    const rows: Array<{
      marketplaceId: string;
      kind: 'update' | 'offer';
      changes: Record<string, unknown>;
    }> = [];
    const seen = new Set<string>();
    input.marketplaces.forEach((m, i) => {
      const at = (field: string) => `marketplaces.${i}.${field}`;
      const market = amazonMarketplace(m.marketplaceId);
      if (!market || !account.marketplaces.some((x) => x.id === m.marketplaceId)) {
        issues.push({
          path: at('marketplaceId'),
          message: 'This Amazon account does not sell in that marketplace.',
        });
        return;
      }
      if (seen.has(m.marketplaceId)) {
        issues.push({ path: at('marketplaceId'), message: 'This marketplace is listed twice.' });
        return;
      }
      seen.add(m.marketplaceId);
      const known = templates.filter((t) => t.marketplace_id === m.marketplaceId);
      if (
        m.shippingTemplateId &&
        known.length > 0 &&
        !known.some((t) => t.template_id === m.shippingTemplateId)
      ) {
        issues.push({
          path: at('shippingTemplateId'),
          message: `Not a shipping template of ${market.name}. Refresh the channel to read new templates.`,
        });
      }
      const listing = byMarket.get(m.marketplaceId);
      if (listing) {
        if (
          m.price === undefined &&
          m.quantity === undefined &&
          m.shippingTemplateId === undefined &&
          m.title === undefined
        ) {
          issues.push({ path: at('price'), message: 'Nothing to change.' });
          return;
        }
        if (m.quantity !== undefined && listing.details?.fulfillment === 'channel') {
          issues.push({
            path: at('quantity'),
            message:
              'Amazon ships this listing (FBA): its quantity is the stock in Amazon’s warehouses.',
          });
        }
        rows.push({
          marketplaceId: m.marketplaceId,
          kind: 'update',
          changes: {
            ...(m.price !== undefined ? { price: m.price, currency: market.currency } : {}),
            ...(m.quantity !== undefined ? { quantity: m.quantity } : {}),
            ...(m.shippingTemplateId !== undefined
              ? { shippingTemplateId: m.shippingTemplateId }
              : {}),
            ...(m.title !== undefined ? { title: m.title, language: market.language } : {}),
          },
        });
        return;
      }
      // Not listed here yet: an offer on the ASIN of a listing in another marketplace.
      if (!source?.external_product_id) {
        issues.push({
          path: at('marketplaceId'),
          message:
            'This SKU is not listed in any marketplace of the account yet, so Airstock has no Amazon product to offer. List it in Seller Central first.',
        });
        return;
      }
      if (m.price === undefined) {
        issues.push({ path: at('price'), message: `A price in ${market.currency} is needed.` });
        return;
      }
      const fulfillment = source.details?.fulfillment ?? 'merchant';
      if (fulfillment === 'merchant' && m.quantity === undefined) {
        issues.push({ path: at('quantity'), message: 'How many units you offer is needed.' });
        return;
      }
      rows.push({
        marketplaceId: m.marketplaceId,
        kind: 'offer',
        changes: {
          asin: source.external_product_id,
          productType: source.details?.productType ?? 'PRODUCT',
          condition: source.details?.condition ?? 'new_new',
          fulfillment,
          fulfillmentCode:
            source.details?.fulfillmentCode ?? (fulfillment === 'merchant' ? 'DEFAULT' : null),
          price: m.price,
          currency: market.currency,
          ...(fulfillment === 'merchant' ? { quantity: m.quantity } : {}),
          ...(m.shippingTemplateId !== undefined
            ? { shippingTemplateId: m.shippingTemplateId }
            : {}),
        },
      });
    });
    if (issues.length > 0) throw errors.validation(issues);

    const [open] = await ctx.tx.query<{ n: number }>(
      `select count(*)::int as n from amazon_listing_changes
       where connection_id = $1 and status = 'queued' and created_at > now() - interval '1 hour'`,
      [input.connectionId],
    );
    if ((open?.n ?? 0) + rows.length > 500) {
      throw errors.conflict(
        'amazon_changes_backlog',
        'Airstock is still sending 500 changes from this account to Amazon. Try again in a few minutes.',
      );
    }
    const changes = rows.map((r) => ({ ...r, changeId: ctx.newId() }));
    await ctx.tx.query(
      `insert into amazon_listing_changes (shop_id, id, connection_id, sku, marketplace_id, kind,
         changes, requested_by_membership_id)
       select app_shop_id(), r.id, $1, $2, r.marketplace_id, r.kind, r.changes, $4
       from jsonb_to_recordset($3::jsonb) as r(id uuid, marketplace_id text, kind text,
         changes jsonb)`,
      [
        input.connectionId,
        input.sku,
        JSON.stringify(
          changes.map((c) => ({
            id: c.changeId,
            marketplace_id: c.marketplaceId,
            kind: c.kind,
            changes: c.changes,
          })),
        ),
        ctx.membership?.id ?? null,
      ],
    );
    return {
      result: {
        changes: changes.map((c) => ({
          changeId: c.changeId,
          marketplaceId: c.marketplaceId,
          kind: c.kind,
          status: 'queued' as const,
        })),
      },
      audit: {
        targetType: 'amazon_connection',
        targetId: input.connectionId,
        changes: {
          sku: input.sku,
          marketplaces: changes.map((c) => ({
            marketplaceId: c.marketplaceId,
            kind: c.kind,
            ...c.changes,
          })),
        },
      },
      outbox: [
        {
          topic: AMAZON_LISTING_TOPIC,
          payload: { connectionId: input.connectionId, changeIds: changes.map((c) => c.changeId) },
        },
      ],
    };
  },
});

export const amazonListingsOperations = [updateAmazonListings] as const;
