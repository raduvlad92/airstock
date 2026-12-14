import { amazonMarketplace, saveListings } from '@airstock/core';
import { type AmazonDeps, AmazonNotConnectedError, connectedAccount } from './connect.ts';
import { AmazonApiError, type ListingPatch, type ListingSubmission } from './spapi.ts';

// Sends listing changes asked for in Airstock (amazon.listings.update, ADR 0040) to Amazon's
// Listings Items API, one marketplace per call, and records what Amazon said. Price and quantity
// are merged into the listing's offer, so a sale price, business prices, and handling times set
// in Seller Central stay as they are. Accepted changes are copied into Airstock's listing at once;
// the next refresh reads Amazon's own values back.

interface ChangeRow {
  id: string;
  sku: string;
  marketplace_id: string;
  kind: 'update' | 'offer';
  changes: {
    price?: string;
    currency?: string;
    quantity?: number;
    shippingTemplateId?: string;
    title?: string;
    language?: string;
    asin?: string;
    productType?: string;
    condition?: string;
    fulfillment?: 'channel' | 'merchant';
    fulfillmentCode?: string | null;
  };
  attempts: number;
  product_type: string | null;
}

/** Tries a change this many times when Amazon cannot be reached, then marks it failed. */
const MAX_ATTEMPTS = 5;
/** The Listings Items API allows five calls a second per seller. */
const PAUSE_MS = 250;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const offerValue = (marketplaceId: string, currency: string, price: string) => ({
  marketplace_id: marketplaceId,
  currency,
  audience: 'ALL',
  our_price: [{ schedule: [{ value_with_tax: Number(price) }] }],
});

/** The JSON Patch of an update in one marketplace. */
export function patchesOf(marketplaceId: string, c: ChangeRow['changes']): ListingPatch[] {
  const patches: ListingPatch[] = [];
  if (c.price !== undefined && c.currency) {
    patches.push({
      op: 'merge',
      path: '/attributes/purchasable_offer',
      value: [offerValue(marketplaceId, c.currency, c.price)],
    });
  }
  if (c.quantity !== undefined) {
    patches.push({
      op: 'merge',
      path: '/attributes/fulfillment_availability',
      value: [{ fulfillment_channel_code: 'DEFAULT', quantity: c.quantity }],
    });
  }
  if (c.shippingTemplateId !== undefined) {
    patches.push({
      op: 'replace',
      path: '/attributes/merchant_shipping_group',
      value: [{ value: c.shippingTemplateId, marketplace_id: marketplaceId }],
    });
  }
  if (c.title !== undefined) {
    patches.push({
      op: 'replace',
      path: '/attributes/item_name',
      value: [
        {
          value: c.title,
          language_tag: c.language ?? amazonMarketplace(marketplaceId)?.language ?? 'en_GB',
          marketplace_id: marketplaceId,
        },
      ],
    });
  }
  return patches;
}

/** The attributes of an offer on an existing ASIN in one marketplace (LISTING_OFFER_ONLY). */
export function offerAttributesOf(
  marketplaceId: string,
  c: ChangeRow['changes'],
): Record<string, unknown> {
  const market = amazonMarketplace(marketplaceId);
  const fbaCode =
    c.fulfillmentCode && c.fulfillmentCode !== 'DEFAULT'
      ? c.fulfillmentCode
      : market?.region === 'na'
        ? 'AMAZON_NA'
        : market?.region === 'fe'
          ? `AMAZON_${market.country}`
          : 'AMAZON_EU';
  return {
    condition_type: [{ value: c.condition ?? 'new_new', marketplace_id: marketplaceId }],
    merchant_suggested_asin: [{ value: c.asin, marketplace_id: marketplaceId }],
    purchasable_offer: [
      offerValue(marketplaceId, c.currency ?? market?.currency ?? 'EUR', c.price ?? '0'),
    ],
    fulfillment_availability:
      c.fulfillment === 'channel'
        ? [{ fulfillment_channel_code: fbaCode }]
        : [{ fulfillment_channel_code: 'DEFAULT', quantity: c.quantity ?? 0 }],
    ...(c.shippingTemplateId
      ? {
          merchant_shipping_group: [{ value: c.shippingTemplateId, marketplace_id: marketplaceId }],
        }
      : {}),
  };
}

/**
 * Sends the queued changes among `changeIds`. Returns the delay before trying again when
 * Amazon could not be reached for some, or null when every change is settled.
 */
export async function applyListingChanges(
  deps: AmazonDeps,
  shopId: string,
  connectionId: string,
  changeIds: string[],
): Promise<number | null> {
  const rows = await deps.db.transaction({ shopId, userId: null, readOnly: true }, (tx) =>
    tx.query<ChangeRow>(
      `select c.id, c.sku, c.marketplace_id, c.kind, c.changes, c.attempts,
         (select l.details ->> 'productType' from channel_listings l
          where l.channel = 'amazon' and l.connection_id = c.connection_id and l.sku = c.sku
            and l.details ->> 'productType' is not null
          order by l.marketplace_id = c.marketplace_id desc limit 1) as product_type
       from amazon_listing_changes c
       where c.connection_id = $1 and c.id = any($2::uuid[]) and c.status = 'queued'
       order by c.created_at, c.id`,
      [connectionId, changeIds],
    ),
  );
  if (rows.length === 0) return null;

  const settle = (
    id: string,
    status: 'accepted' | 'invalid' | 'failed' | 'queued',
    fields: { submission?: ListingSubmission; error?: string | null },
  ) =>
    deps.db.transaction({ shopId, userId: null }, (tx) =>
      tx.query(
        `update amazon_listing_changes set status = $2, submission_id = coalesce($3, submission_id),
           issues = $4::jsonb, error = $5, attempts = attempts + 1, updated_at = now()
         where id = $1`,
        [
          id,
          status,
          fields.submission?.submissionId ?? null,
          JSON.stringify(
            (fields.submission?.issues ?? []).map((i) => ({
              severity: i.severity,
              message: i.message.slice(0, 500),
            })),
          ),
          fields.error ? fields.error.slice(0, 1000) : null,
        ],
      ),
    );

  let account: Awaited<ReturnType<typeof connectedAccount>>;
  try {
    account = await connectedAccount(deps, shopId, connectionId);
  } catch (error) {
    if (!(error instanceof AmazonNotConnectedError)) throw error;
    for (const row of rows) {
      await settle(row.id, 'failed', { error: 'The Amazon account is no longer connected.' });
    }
    return null;
  }

  let again: number | null = null;
  for (const [i, row] of rows.entries()) {
    if (i > 0) await sleep(PAUSE_MS);
    const c = row.changes;
    try {
      const productType = c.productType ?? row.product_type ?? 'PRODUCT';
      const result =
        row.kind === 'update'
          ? await account.api.patchListing(account.sellingPartnerId, row.sku, row.marketplace_id, {
              productType,
              patches: patchesOf(row.marketplace_id, c),
            })
          : await account.api.putListing(account.sellingPartnerId, row.sku, row.marketplace_id, {
              productType,
              requirements: 'LISTING_OFFER_ONLY',
              attributes: offerAttributesOf(row.marketplace_id, c),
            });
      if (result.status !== 'ACCEPTED' && result.status !== 'VALID') {
        await settle(row.id, 'invalid', { submission: result });
        continue;
      }
      await settle(row.id, 'accepted', { submission: result });
      await deps.db.transaction({ shopId, userId: null }, async (tx) => {
        if (row.kind === 'update') {
          await tx.query(
            `update channel_listings set
               price = coalesce($3::numeric, price),
               title = coalesce($4, title),
               details = coalesce(details, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
                 'quantity', $5::int, 'shippingTemplateId', $6::text))
             where channel = 'amazon' and connection_id = $1 and external_id = $2`,
            [
              connectionId,
              `${row.marketplace_id}/${row.sku}`,
              c.price ?? null,
              c.title ?? null,
              c.quantity ?? null,
              c.shippingTemplateId ?? null,
            ],
          );
          return;
        }
        // A new offer: shown as not on sale yet until Amazon lists it and a refresh reads it.
        const market = amazonMarketplace(row.marketplace_id);
        await saveListings(
          tx,
          'amazon',
          connectionId,
          [
            {
              externalId: `${row.marketplace_id}/${row.sku}`,
              marketplaceId: row.marketplace_id,
              externalProductId: c.asin ?? null,
              sku: row.sku,
              title: null,
              status: 'inactive',
              price: c.price ?? null,
              currency: c.currency ?? market?.currency ?? null,
              url: c.asin && market ? `${market.storefront}/dp/${c.asin}` : null,
              details: {
                productType,
                condition: c.condition ?? null,
                fulfillment: c.fulfillment ?? null,
                fulfillmentCode: c.fulfillmentCode ?? null,
                quantity: c.quantity ?? null,
                shippingTemplateId: c.shippingTemplateId ?? null,
                issues: [],
              },
            },
          ],
          new Date(),
        );
      });
    } catch (error) {
      const retry =
        error instanceof AmazonApiError ? error.retryable : !(error instanceof TypeError);
      if (retry && row.attempts + 1 < MAX_ATTEMPTS) {
        await settle(row.id, 'queued', { error: String((error as Error).message ?? error) });
        again = Math.max(again ?? 0, 30 * 2 ** row.attempts);
        continue;
      }
      await settle(row.id, 'failed', {
        error:
          error instanceof AmazonApiError
            ? error.message
            : 'Amazon could not be reached. Try the change again.',
      });
    }
  }
  return again;
}
