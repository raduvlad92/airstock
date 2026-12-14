import { AMAZON_ENDPOINTS, type AmazonRegion } from '@airstock/core';

// The Selling Partner API calls the sales channels overview needs (ADR 0039). Everything
// Amazon-specific stays behind these interfaces, so tests pass a fake. Since October 2023 a call
// needs only a Login with Amazon access token in x-amz-access-token: no AWS signature.

export class AmazonApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Throttling and server errors: worth trying again later. */
    readonly retryable: boolean,
    /** Amazon refused the account's access: the seller must connect again. */
    readonly accessDenied = false,
  ) {
    super(message);
    this.name = 'AmazonApiError';
  }
}

export interface TokenGrant {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
}

/** Login with Amazon: the token endpoint for one developer app. */
export interface LwaAuth {
  /** The website authorization code (valid five minutes) for a refresh token. */
  exchangeCode(code: string, redirectUri: string): Promise<TokenGrant>;
  /** A refresh token for an access token (valid one hour). */
  refresh(refreshToken: string): Promise<TokenGrant>;
}

const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';

export function httpLwaAuth(
  clientId: string,
  clientSecret: string,
  doFetch: typeof fetch = fetch,
): LwaAuth {
  async function token(form: Record<string, string>): Promise<TokenGrant> {
    const res = await doFetch(LWA_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({ ...form, client_id: clientId, client_secret: clientSecret }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !body.access_token) {
      const denied = body.error === 'invalid_grant' || body.error === 'invalid_client';
      throw new AmazonApiError(
        denied
          ? 'Amazon refused the access. Connect the account again.'
          : `Login with Amazon returned ${res.status}${body.error ? ` (${body.error})` : ''}.`,
        res.status,
        res.status === 429 || res.status >= 500,
        denied || res.status === 401,
      );
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? null,
      expiresIn: body.expires_in ?? 3600,
    };
  }
  return {
    exchangeCode: (code, redirectUri) =>
      token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
    refresh: (refreshToken) => token({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  };
}

export interface MarketplaceParticipation {
  id: string;
  name: string;
  countryCode: string;
  currency: string;
  participating: boolean;
}

export interface ListingItem {
  sku: string;
  asin: string | null;
  title: string | null;
  /** BUYABLE, DISCOVERABLE. */
  statuses: string[];
  price: string | null;
  currency: string | null;
  createdDate: string | null;
  productType?: string | null;
  condition?: string | null;
  /** DEFAULT: the seller ships it; AMAZON_EU, AMAZON_NA, ...: Amazon ships it (FBA). */
  fulfillmentChannels?: string[];
  /** Units the seller offers (DEFAULT channel). */
  quantity?: number | null;
  shippingTemplateId?: string | null;
  issues?: Array<{ severity: string; message: string }>;
  image?: string | null;
}

/** One JSON Patch of a listing (Listings Items API). */
export interface ListingPatch {
  op: 'add' | 'replace' | 'merge' | 'delete';
  path: string;
  value?: unknown;
}

export interface ListingSubmission {
  /** ACCEPTED: Amazon took it; INVALID: refused (see issues). */
  status: string;
  submissionId: string | null;
  issues: Array<{ code: string; severity: string; message: string }>;
}

/** One finance transaction (Finances API 2024-06-19). */
export interface FinanceTransaction {
  transactionId: string;
  transactionType: string;
  transactionStatus: string | null;
  description: string | null;
  postedDate: string;
  marketplaceId: string | null;
  relatedIdentifiers: Array<{ name: string; value: string }>;
  totalAmount: Money | null;
  items: Array<{
    description: string | null;
    sku: string | null;
    quantity: number | null;
    totalAmount: Money | null;
    breakdowns: Breakdown[];
  }>;
  breakdowns: Breakdown[];
}

export interface Money {
  currency: string;
  amount: string;
}

export interface Breakdown {
  type: string;
  amount: Money | null;
  breakdowns: Breakdown[];
}

export interface FeeEstimateRequest {
  marketplaceId: string;
  sku: string;
  price: string;
  currency: string;
  amazonFulfilled: boolean;
}

export interface FeeEstimateResult {
  marketplaceId: string;
  sku: string;
  ok: boolean;
  total: Money | null;
  fees: Array<{ type: string; amount: Money }>;
  error: string | null;
}

export interface ListingsPage {
  items: ListingItem[];
  nextToken: string | null;
  total: number;
}

export type ReportStatus = 'IN_QUEUE' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED' | 'FATAL';

/** The Selling Partner API for one seller account. */
export interface AmazonApi {
  marketplaceParticipations(): Promise<MarketplaceParticipation[]>;
  /** A page of the seller's listings in one marketplace, oldest first (at most 20). */
  searchListings(
    sellerId: string,
    marketplaceId: string,
    opts: { pageToken?: string | null; createdAfter?: string | null },
  ): Promise<ListingsPage>;
  createReport(input: {
    reportType: string;
    marketplaceIds: string[];
    dataStartTime?: string;
    dataEndTime?: string;
  }): Promise<string>;
  getReport(reportId: string): Promise<{ status: ReportStatus; documentId: string | null }>;
  /** Downloads a report document as text (unzipped). */
  getReportDocument(documentId: string): Promise<string>;
  /** Changes a listing in one marketplace (JSON Patch). */
  patchListing(
    sellerId: string,
    sku: string,
    marketplaceId: string,
    body: { productType: string; patches: ListingPatch[] },
  ): Promise<ListingSubmission>;
  /** Creates or replaces a listing in one marketplace (an offer on an existing ASIN here). */
  putListing(
    sellerId: string,
    sku: string,
    marketplaceId: string,
    body: { productType: string; requirements: 'LISTING_OFFER_ONLY'; attributes: unknown },
  ): Promise<ListingSubmission>;
  /** The seller's shipping templates in one marketplace, from the listing schema. */
  shippingTemplates(
    sellerId: string,
    marketplaceId: string,
  ): Promise<Array<{ id: string; name: string }>>;
  /** Amazon's fees for one unit at a price, at most 20 listings per call. */
  feeEstimates(requests: FeeEstimateRequest[]): Promise<FeeEstimateResult[]>;
  /** A page of finance transactions posted in a time range (at most 500). */
  listTransactions(input: {
    postedAfter: string;
    postedBefore: string;
    nextToken?: string | null;
  }): Promise<{ transactions: FinanceTransaction[]; nextToken: string | null }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const amzDate = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/** An attribute's value for one marketplace, as listings carry them: [{value, marketplace_id}]. */
export function attributeValue(
  attributes: Record<string, unknown> | undefined,
  name: string,
  marketplaceId: string,
): string | null {
  const entries = attributes?.[name];
  if (!Array.isArray(entries)) return null;
  const typed = entries as Array<{ value?: unknown; marketplace_id?: string }>;
  const entry =
    typed.find((e) => e.marketplace_id === marketplaceId) ?? typed.find((e) => !e.marketplace_id);
  return typeof entry?.value === 'string' && entry.value ? entry.value : null;
}

/**
 * The shipping templates in a listing schema (Product Type Definitions): the IDs and names of
 * merchant_shipping_group, which Amazon fills with the seller's own templates. Other schemas put
 * enums inside anyOf, so those are read too.
 */
export function shippingTemplatesOfSchema(schema: unknown): Array<{ id: string; name: string }> {
  const property = (schema as { properties?: Record<string, unknown> })?.properties
    ?.merchant_shipping_group as { items?: { properties?: { value?: unknown } } } | undefined;
  const value = property?.items?.properties?.value as
    | {
        enum?: unknown[];
        enumNames?: unknown[];
        anyOf?: Array<{ enum?: unknown[]; enumNames?: unknown[] }>;
      }
    | undefined;
  const out = new Map<string, string>();
  for (const source of [value, ...(value?.anyOf ?? [])]) {
    const ids = source?.enum ?? [];
    ids.forEach((id, i) => {
      if (typeof id !== 'string' || !id) return;
      const name = source?.enumNames?.[i];
      out.set(id, typeof name === 'string' && name ? name : id);
    });
  }
  return [...out].map(([id, name]) => ({ id, name }));
}

function money(
  value: { currencyCode?: string; currencyAmount?: number | string } | undefined,
): Money | null {
  if (!value?.currencyCode || value.currencyAmount === undefined || value.currencyAmount === null) {
    return null;
  }
  const n = Number(value.currencyAmount);
  return Number.isFinite(n)
    ? { currency: value.currencyCode, amount: String(value.currencyAmount) }
    : null;
}

interface RawBreakdown {
  breakdownType?: string;
  breakdownAmount?: { currencyCode?: string; currencyAmount?: number | string };
  breakdowns?: RawBreakdown[];
}

function breakdownsOf(raw: RawBreakdown[] | undefined): Breakdown[] {
  return (raw ?? []).map((b) => ({
    type: b.breakdownType ?? 'Unknown',
    amount: money(b.breakdownAmount),
    breakdowns: breakdownsOf(b.breakdowns),
  }));
}

export function httpAmazonApi(input: {
  region: AmazonRegion;
  auth: LwaAuth;
  refreshToken: string;
  doFetch?: typeof fetch;
}): AmazonApi {
  const doFetch = input.doFetch ?? fetch;
  const endpoint = AMAZON_ENDPOINTS[input.region];
  let token: { value: string; expires: number } | null = null;

  async function accessToken(): Promise<string> {
    if (token && token.expires - Date.now() > 60_000) return token.value;
    const grant = await input.auth.refresh(input.refreshToken);
    token = { value: grant.accessToken, expires: Date.now() + grant.expiresIn * 1000 };
    return token.value;
  }

  async function call<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<T> {
    // Throttled calls wait (Retry-After, else a growing pause) up to five times, then fail as
    // retryable so the job tries later.
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${endpoint}${path}`, {
        method,
        headers: {
          'x-amz-access-token': await accessToken(),
          'x-amz-date': amzDate(new Date()),
          'user-agent': 'Airstock/1.0 (Language=TypeScript; Platform=Cloudflare Workers)',
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (res.status === 429 && attempt < 5) {
        const wait = Number(res.headers.get('retry-after'));
        await sleep(
          Number.isFinite(wait) && wait > 0 ? Math.min(wait, 10) * 1000 : 500 * 2 ** attempt,
        );
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        let message = `Amazon returned ${res.status}.`;
        try {
          const parsed = JSON.parse(text) as {
            errors?: Array<{ code?: string; message?: string }>;
          };
          const first = parsed.errors?.[0];
          if (first?.message) message = `Amazon: ${first.message}`;
        } catch {
          // Not JSON: keep the status.
        }
        throw new AmazonApiError(
          res.status === 403
            ? 'Amazon refused access to this account. Connect it again, and approve every permission Airstock asks for.'
            : message,
          res.status,
          res.status === 429 || res.status >= 500,
          res.status === 401 || res.status === 403,
        );
      }
      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  return {
    async marketplaceParticipations() {
      const data = await call<{
        payload?: Array<{
          marketplace: {
            id: string;
            name: string;
            countryCode: string;
            defaultCurrencyCode: string;
          };
          participation: { isParticipating: boolean };
        }>;
      }>('GET', '/sellers/v1/marketplaceParticipations');
      return (data.payload ?? []).map((p) => ({
        id: p.marketplace.id,
        name: p.marketplace.name,
        countryCode: p.marketplace.countryCode,
        currency: p.marketplace.defaultCurrencyCode,
        participating: p.participation.isParticipating,
      }));
    },

    async searchListings(sellerId, marketplaceId, opts) {
      const params = new URLSearchParams({
        marketplaceIds: marketplaceId,
        includedData: 'summaries,attributes,offers,fulfillmentAvailability,issues',
        pageSize: '20',
        sortBy: 'createdDate',
        sortOrder: 'ASC',
      });
      if (opts.pageToken) params.set('pageToken', opts.pageToken);
      if (opts.createdAfter) params.set('createdAfter', opts.createdAfter);
      const data = await call<{
        numberOfResults?: number;
        pagination?: { nextToken?: string };
        items?: Array<{
          sku: string;
          summaries?: Array<{
            marketplaceId: string;
            asin?: string;
            productType?: string;
            conditionType?: string;
            itemName?: string;
            status?: string[];
            createdDate?: string;
            mainImage?: { link?: string };
          }>;
          attributes?: Record<string, unknown>;
          offers?: Array<{
            marketplaceId: string;
            offerType?: string;
            price?: { currencyCode?: string; amount?: string | number };
          }>;
          fulfillmentAvailability?: Array<{ fulfillmentChannelCode?: string; quantity?: number }>;
          issues?: Array<{ severity?: string; message?: string; marketplaceIds?: string[] }>;
        }>;
      }>('GET', `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}?${params}`);
      return {
        total: data.numberOfResults ?? 0,
        nextToken: data.pagination?.nextToken ?? null,
        items: (data.items ?? []).map((item) => {
          const summary =
            item.summaries?.find((s) => s.marketplaceId === marketplaceId) ?? item.summaries?.[0];
          const offer =
            item.offers?.find((o) => o.marketplaceId === marketplaceId && o.offerType !== 'B2B') ??
            item.offers?.find((o) => o.marketplaceId === marketplaceId);
          const amount = offer?.price?.amount;
          const channels = (item.fulfillmentAvailability ?? [])
            .map((f) => f.fulfillmentChannelCode)
            .filter((c): c is string => Boolean(c));
          const merchant = item.fulfillmentAvailability?.find(
            (f) => f.fulfillmentChannelCode === 'DEFAULT',
          );
          return {
            sku: item.sku,
            asin: summary?.asin ?? null,
            title: summary?.itemName ?? null,
            statuses: summary?.status ?? [],
            price: amount === undefined || amount === null ? null : String(amount),
            currency: offer?.price?.currencyCode ?? null,
            createdDate: summary?.createdDate ?? null,
            productType: summary?.productType ?? null,
            condition: summary?.conditionType ?? null,
            fulfillmentChannels: channels,
            quantity: typeof merchant?.quantity === 'number' ? merchant.quantity : null,
            shippingTemplateId: attributeValue(
              item.attributes,
              'merchant_shipping_group',
              marketplaceId,
            ),
            issues: (item.issues ?? [])
              .filter(
                (i) =>
                  i.message &&
                  (!i.marketplaceIds?.length || i.marketplaceIds.includes(marketplaceId)),
              )
              .map((i) => ({ severity: i.severity ?? 'INFO', message: i.message! })),
            image: summary?.mainImage?.link ?? null,
          };
        }),
      };
    },

    async createReport(report) {
      const data = await call<{ reportId: string }>('POST', '/reports/2021-06-30/reports', report);
      return data.reportId;
    },

    async getReport(reportId) {
      const data = await call<{ processingStatus: ReportStatus; reportDocumentId?: string }>(
        'GET',
        `/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`,
      );
      return { status: data.processingStatus, documentId: data.reportDocumentId ?? null };
    },

    async getReportDocument(documentId) {
      const doc = await call<{ url: string; compressionAlgorithm?: string }>(
        'GET',
        `/reports/2021-06-30/documents/${encodeURIComponent(documentId)}`,
      );
      const res = await doFetch(doc.url);
      if (!res.ok || !res.body) {
        throw new AmazonApiError(`The report download returned ${res.status}.`, res.status, true);
      }
      const stream =
        doc.compressionAlgorithm === 'GZIP'
          ? res.body.pipeThrough(new DecompressionStream('gzip'))
          : res.body;
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      const charset = /charset=([^;]+)/i.exec(res.headers.get('content-type') ?? '')?.[1]?.trim();
      try {
        return new TextDecoder(charset || 'utf-8').decode(bytes);
      } catch {
        return new TextDecoder('utf-8').decode(bytes);
      }
    },

    async patchListing(sellerId, sku, marketplaceId, body) {
      const params = new URLSearchParams({ marketplaceIds: marketplaceId, includedData: 'issues' });
      return submission(
        await call<RawSubmission>(
          'PATCH',
          `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}?${params}`,
          body,
        ),
      );
    },

    async putListing(sellerId, sku, marketplaceId, body) {
      const params = new URLSearchParams({ marketplaceIds: marketplaceId, includedData: 'issues' });
      return submission(
        await call<RawSubmission>(
          'PUT',
          `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}?${params}`,
          body,
        ),
      );
    },

    async shippingTemplates(sellerId, marketplaceId) {
      // The offer-only schema is the smallest that carries merchant_shipping_group; the full
      // listing schema is the fallback.
      for (const requirements of ['LISTING_OFFER_ONLY', 'LISTING']) {
        const params = new URLSearchParams({
          marketplaceIds: marketplaceId,
          sellerId,
          requirements,
          productTypeVersion: 'LATEST',
        });
        const definition = await call<{ schema?: { link?: { resource?: string } } }>(
          'GET',
          `/definitions/2020-09-01/productTypes/PRODUCT?${params}`,
        );
        const link = definition.schema?.link?.resource;
        if (!link) continue;
        // A pre-signed link: no Selling Partner API headers.
        const res = await doFetch(link);
        if (!res.ok) {
          throw new AmazonApiError(
            `The listing schema download returned ${res.status}.`,
            res.status,
            true,
          );
        }
        const templates = shippingTemplatesOfSchema(await res.json());
        if (templates.length > 0) return templates;
      }
      return [];
    },

    async feeEstimates(requests) {
      if (requests.length === 0) return [];
      const data = await call<
        Array<{
          Status?: string;
          FeesEstimateIdentifier?: { MarketplaceId?: string; IdValue?: string };
          FeesEstimate?: {
            TotalFeesEstimate?: { CurrencyCode?: string; Amount?: number | string };
            FeeDetailList?: Array<{
              FeeType?: string;
              FeeAmount?: { CurrencyCode?: string; Amount?: number | string };
              FinalFee?: { CurrencyCode?: string; Amount?: number | string };
            }>;
          };
          Error?: { Code?: string; Message?: string };
        }>
      >(
        'POST',
        '/products/fees/v0/feesEstimate',
        requests.slice(0, 20).map((r, i) => ({
          IdType: 'SellerSKU',
          IdValue: r.sku,
          FeesEstimateRequest: {
            MarketplaceId: r.marketplaceId,
            IsAmazonFulfilled: r.amazonFulfilled,
            Identifier: `airstock-${i}`,
            PriceToEstimateFees: {
              ListingPrice: { CurrencyCode: r.currency, Amount: Number(r.price) },
              Shipping: { CurrencyCode: r.currency, Amount: 0 },
            },
          },
        })),
      );
      const asMoney = (m?: { CurrencyCode?: string; Amount?: number | string }) =>
        m?.CurrencyCode && m.Amount !== undefined && Number.isFinite(Number(m.Amount))
          ? { currency: m.CurrencyCode, amount: String(m.Amount) }
          : null;
      return (Array.isArray(data) ? data : []).map((r) => ({
        marketplaceId: r.FeesEstimateIdentifier?.MarketplaceId ?? '',
        sku: r.FeesEstimateIdentifier?.IdValue ?? '',
        ok: r.Status === 'Success',
        total: asMoney(r.FeesEstimate?.TotalFeesEstimate),
        fees: (r.FeesEstimate?.FeeDetailList ?? [])
          .map((f) => ({ type: f.FeeType ?? 'Fee', amount: asMoney(f.FinalFee ?? f.FeeAmount) }))
          .filter((f): f is { type: string; amount: Money } => f.amount !== null),
        error: r.Status === 'Success' ? null : (r.Error?.Message ?? r.Status ?? 'No estimate'),
      }));
    },

    async listTransactions({ postedAfter, postedBefore, nextToken }) {
      const params = new URLSearchParams(nextToken ? { nextToken } : { postedAfter, postedBefore });
      const data = await call<{
        payload?: {
          nextToken?: string;
          transactions?: Array<{
            transactionId?: string;
            transactionType?: string;
            transactionStatus?: string;
            description?: string;
            postedDate?: string;
            marketplaceDetails?: { marketplaceId?: string };
            sellingPartnerMetadata?: { marketplaceId?: string };
            relatedIdentifiers?: Array<{
              relatedIdentifierName?: string;
              relatedIdentifierValue?: string;
            }>;
            totalAmount?: { currencyCode?: string; currencyAmount?: number | string };
            items?: Array<{
              description?: string;
              totalAmount?: { currencyCode?: string; currencyAmount?: number | string };
              contexts?: Array<{ contextType?: string; sku?: string; quantityShipped?: number }>;
              breakdowns?: RawBreakdown[];
            }>;
            breakdowns?: RawBreakdown[];
          }>;
        };
      }>('GET', `/finances/2024-06-19/transactions?${params}`);
      return {
        nextToken: data.payload?.nextToken || null,
        transactions: (data.payload?.transactions ?? [])
          .filter((t) => t.transactionId && t.postedDate)
          .map((t) => ({
            transactionId: t.transactionId!,
            transactionType: t.transactionType ?? 'Unknown',
            transactionStatus: t.transactionStatus ?? null,
            description: t.description ?? null,
            postedDate: t.postedDate!,
            marketplaceId:
              t.marketplaceDetails?.marketplaceId ??
              t.sellingPartnerMetadata?.marketplaceId ??
              null,
            relatedIdentifiers: (t.relatedIdentifiers ?? [])
              .filter((r) => r.relatedIdentifierName && r.relatedIdentifierValue)
              .map((r) => ({ name: r.relatedIdentifierName!, value: r.relatedIdentifierValue! })),
            totalAmount: money(t.totalAmount),
            items: (t.items ?? []).map((item) => {
              const product = item.contexts?.find(
                (c) => c.contextType === 'ProductContext' || c.sku,
              );
              return {
                description: item.description ?? null,
                sku: product?.sku ?? null,
                quantity:
                  typeof product?.quantityShipped === 'number' ? product.quantityShipped : null,
                totalAmount: money(item.totalAmount),
                breakdowns: breakdownsOf(item.breakdowns),
              };
            }),
            breakdowns: breakdownsOf(t.breakdowns),
          })),
      };
    },
  };
}

interface RawSubmission {
  status?: string;
  submissionId?: string;
  issues?: Array<{ code?: string; severity?: string; message?: string }>;
}

function submission(raw: RawSubmission): ListingSubmission {
  return {
    status: raw.status ?? 'INVALID',
    submissionId: raw.submissionId ?? null,
    issues: (raw.issues ?? []).map((i) => ({
      code: i.code ?? '',
      severity: i.severity ?? 'ERROR',
      message: i.message ?? 'Amazon did not accept this change.',
    })),
  };
}
