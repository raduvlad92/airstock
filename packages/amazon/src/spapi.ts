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
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const amzDate = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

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

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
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
        includedData: 'summaries,offers',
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
            itemName?: string;
            status?: string[];
            createdDate?: string;
          }>;
          offers?: Array<{
            marketplaceId: string;
            offerType?: string;
            price?: { currencyCode?: string; amount?: string | number };
          }>;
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
          return {
            sku: item.sku,
            asin: summary?.asin ?? null,
            title: summary?.itemName ?? null,
            statuses: summary?.status ?? [],
            price: amount === undefined || amount === null ? null : String(amount),
            currency: offer?.price?.currencyCode ?? null,
            createdDate: summary?.createdDate ?? null,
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
  };
}
