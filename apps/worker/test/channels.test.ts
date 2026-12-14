import {
  type AmazonApi,
  AmazonApiError,
  type AmazonConfig,
  type AmazonDeps,
  applyListingChanges,
  type FeeEstimateRequest,
  type FinanceTransaction,
  type ListingItem,
  type ListingPatch,
  type ListingSubmission,
  type LwaAuth,
  type MarketplaceParticipation,
  type ReportStatus,
} from '@airstock/amazon';
import { type Channel, queueDueRefreshes, uuidv7 } from '@airstock/core';
import { TokenCipher } from '@airstock/shopify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerQuery } from '../../../test/helpers.ts';
import { runChannelRefresh } from '../src/channels.ts';
import { cookieHeader, cookiesFrom, json, PUBLIC_URL } from './setup.ts';
import { type Merchant, type ShopifyHarness, shopifyHarness } from './shopify-harness.ts';

// Sales channels (ADR 0039, ADR 0040): per connected storefront (a Shopify store, an Amazon
// marketplace) which products are listed and buyable, at which price, and what they sold; the
// profit after fees, refunds, VAT, and cost; and Amazon listing changes in every marketplace.
// Shopify is the fake store of the connector tests; Amazon is a fake Selling Partner API.

const DE = 'A1PA6795UKMFR9';
const FR = 'A13V1IB3VIYZZH';
const PL = 'A1C3SOZRARQ6R3';
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

/** One seller account as the Selling Partner API shows it. */
class FakeSeller implements AmazonApi {
  participations: MarketplaceParticipation[] = [
    { id: DE, name: 'Amazon.de', countryCode: 'DE', currency: 'EUR', participating: true },
    { id: FR, name: 'Amazon.fr', countryCode: 'FR', currency: 'EUR', participating: true },
  ];
  readonly listings = new Map<string, ListingItem[]>();
  /** What getReport answers, in turn; DONE once they run out. */
  reportStatuses: ReportStatus[] = ['IN_PROGRESS'];
  report = '';
  pageSize = 1;
  readonly reports: Array<{ reportType: string; marketplaceIds: string[] }> = [];
  readonly calls: string[] = [];

  async marketplaceParticipations() {
    this.calls.push('participations');
    return this.participations;
  }
  async searchListings(
    _seller: string,
    marketplaceId: string,
    opts: { pageToken?: string | null },
  ) {
    this.calls.push(`listings:${marketplaceId}:${opts.pageToken ?? ''}`);
    const all = this.listings.get(marketplaceId) ?? [];
    const start = Number(opts.pageToken ?? 0);
    const end = Math.min(all.length, start + this.pageSize);
    return {
      items: all.slice(start, end),
      nextToken: end < all.length ? String(end) : null,
      total: all.length,
    };
  }
  async createReport(input: { reportType: string; marketplaceIds: string[] }) {
    this.refuse('report');
    this.reports.push(input);
    return `report-${this.reports.length}`;
  }
  async getReport() {
    const status = this.reportStatuses.shift() ?? 'DONE';
    return { status, documentId: status === 'DONE' ? 'doc-1' : null };
  }
  async getReportDocument() {
    return this.report;
  }
  /** Shipping templates by marketplace. */
  readonly templates = new Map<string, Array<{ id: string; name: string }>>();
  /** Finance transactions Amazon lists, and the page size it uses. */
  transactions: FinanceTransaction[] = [];
  /** Total fees Amazon estimates per unit, by marketplace/SKU. */
  readonly feeTotals = new Map<string, string>();
  readonly patches: Array<{
    sku: string;
    marketplaceId: string;
    productType: string;
    patches: ListingPatch[];
  }> = [];
  readonly puts: Array<{
    sku: string;
    marketplaceId: string;
    productType: string;
    attributes: unknown;
  }> = [];
  /** What Amazon answers to the next submissions, in turn; ACCEPTED once they run out. */
  submissions: Array<ListingSubmission | Error> = [];
  /** Parts Amazon refuses (403), as a missing role would. */
  refused = new Set<'templates' | 'finances' | 'estimates' | 'report'>();
  readonly estimateRequests: FeeEstimateRequest[][] = [];

  private refuse(part: 'templates' | 'finances' | 'estimates' | 'report') {
    if (this.refused.has(part)) {
      throw new AmazonApiError('Amazon refused access to this account.', 403, false, true);
    }
  }
  private submit(): ListingSubmission {
    const next = this.submissions.shift();
    if (next instanceof Error) throw next;
    return (
      next ?? {
        status: 'ACCEPTED',
        submissionId: `sub-${this.patches.length + this.puts.length}`,
        issues: [],
      }
    );
  }
  async patchListing(
    _seller: string,
    sku: string,
    marketplaceId: string,
    body: { productType: string; patches: ListingPatch[] },
  ) {
    this.calls.push(`patch:${marketplaceId}:${sku}`);
    const result = this.submit();
    this.patches.push({ sku, marketplaceId, ...body });
    return result;
  }
  async putListing(
    _seller: string,
    sku: string,
    marketplaceId: string,
    body: { productType: string; requirements: 'LISTING_OFFER_ONLY'; attributes: unknown },
  ) {
    this.calls.push(`put:${marketplaceId}:${sku}`);
    const result = this.submit();
    this.puts.push({
      sku,
      marketplaceId,
      productType: body.productType,
      attributes: body.attributes,
    });
    return result;
  }
  async shippingTemplates(_seller: string, marketplaceId: string) {
    this.refuse('templates');
    this.calls.push(`templates:${marketplaceId}`);
    return this.templates.get(marketplaceId) ?? [];
  }
  async feeEstimates(requests: FeeEstimateRequest[]) {
    this.refuse('estimates');
    this.estimateRequests.push(requests);
    return requests.map((r) => {
      const total = this.feeTotals.get(`${r.marketplaceId}/${r.sku}`);
      return {
        marketplaceId: r.marketplaceId,
        sku: r.sku,
        ok: total !== undefined,
        total: total ? { currency: r.currency, amount: total } : null,
        fees: total
          ? [{ type: 'ReferralFee', amount: { currency: r.currency, amount: total } }]
          : [],
        error: total ? null : 'The item is not found.',
      };
    });
  }
  async listTransactions(input: {
    postedAfter: string;
    postedBefore: string;
    nextToken?: string | null;
  }) {
    this.refuse('finances');
    this.calls.push(`transactions:${input.nextToken ?? ''}`);
    const inRange = this.transactions.filter(
      (t) => t.postedDate >= input.postedAfter && t.postedDate < input.postedBefore,
    );
    const start = Number(input.nextToken ?? 0);
    const end = Math.min(inRange.length, start + 2);
    return {
      transactions: inRange.slice(start, end),
      nextToken: end < inRange.length ? String(end) : null,
    };
  }
}

const listing = (sku: string, price: string, buyable = true): ListingItem => ({
  sku,
  asin: `B0${sku.replace(/\W/g, '').slice(-8)}`,
  title: sku,
  statuses: buyable ? ['BUYABLE', 'DISCOVERABLE'] : ['DISCOVERABLE'],
  price,
  currency: 'EUR',
  createdDate: daysAgo(100),
});

const REPORT_HEADER =
  'amazon-order-id\tpurchase-date\torder-status\tsales-channel\torder-item-id\tsku\tquantity\tcurrency\titem-price\titem-promotion-discount';
const reportRow = (cells: string[]) => cells.join('\t');

let h: ShopifyHarness;
/** Seller accounts by refresh token; credentials Amazon accepts, by client ID. */
const sellers = new Map<string, FakeSeller>();
const clients = new Map<string, string>([['airstock-app', 'airstock-secret']]);
/** Website authorization codes and the refresh token each becomes. */
const codes = new Map<string, string>();
const lwaClients: string[] = [];
let amazon: AmazonConfig;

function fakeLwa(clientId: string, clientSecret: string): LwaAuth {
  lwaClients.push(clientId);
  const check = () => {
    if (clients.get(clientId) !== clientSecret) {
      throw new AmazonApiError(
        'Amazon refused the access. Connect the account again.',
        401,
        false,
        true,
      );
    }
  };
  return {
    async exchangeCode(code) {
      check();
      const refreshToken = codes.get(code);
      if (!refreshToken) throw new AmazonApiError('Bad code', 400, false, true);
      codes.delete(code);
      return { accessToken: 'Atza|a', refreshToken, expiresIn: 3600 };
    },
    async refresh(refreshToken) {
      check();
      if (!sellers.has(refreshToken)) {
        throw new AmazonApiError(
          'Amazon refused the access. Connect the account again.',
          400,
          false,
          true,
        );
      }
      return { accessToken: 'Atza|a', refreshToken: null, expiresIn: 3600 };
    },
  };
}

beforeAll(async () => {
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  amazon = {
    cipher: await TokenCipher.fromBase64('a1', key),
    app: {
      appId: 'amzn1.sp.solution.test',
      clientId: 'airstock-app',
      clientSecret: 'airstock-secret',
      redirectUri: `${PUBLIC_URL}/amazon/oauth/callback`,
      beta: false,
    },
    lwa: fakeLwa,
    // Every call first trades the refresh token, as the real client does.
    api: ({ auth, refreshToken }) => {
      const seller = () => sellers.get(refreshToken)!;
      const authed =
        <A extends unknown[], R>(fn: (s: FakeSeller, ...args: A) => Promise<R>) =>
        async (...args: A) => {
          await auth.refresh(refreshToken);
          return fn(seller(), ...args);
        };
      return {
        marketplaceParticipations: authed((s) => s.marketplaceParticipations()),
        searchListings: authed((s, id: string, mp: string, o: { pageToken?: string | null }) =>
          s.searchListings(id, mp, o),
        ),
        createReport: authed((s, input: { reportType: string; marketplaceIds: string[] }) =>
          s.createReport(input),
        ),
        getReport: authed((s) => s.getReport()),
        getReportDocument: authed((s) => s.getReportDocument()),
        patchListing: authed(
          (
            s,
            a: string,
            b: string,
            c: string,
            d: { productType: string; patches: ListingPatch[] },
          ) => s.patchListing(a, b, c, d),
        ),
        putListing: authed(
          (
            s,
            a: string,
            b: string,
            c: string,
            d: { productType: string; requirements: 'LISTING_OFFER_ONLY'; attributes: unknown },
          ) => s.putListing(a, b, c, d),
        ),
        shippingTemplates: authed((s, a: string, b: string) => s.shippingTemplates(a, b)),
        feeEstimates: authed((s, r: FeeEstimateRequest[]) => s.feeEstimates(r)),
        listTransactions: authed(
          (s, i: { postedAfter: string; postedBefore: string; nextToken?: string | null }) =>
            s.listTransactions(i),
        ),
      };
    },
  };
  h = await shopifyHarness({ amazon });
});
afterAll(() => h.t.close());

const logger = { error: () => {} };
const amazonDeps = (): AmazonDeps => ({ db: h.t.db, audit: h.t.sink, logger, amazon });

/** Runs a connection's refresh the way the jobs queue does, step after step. */
async function refresh(shopId: string, channel: Channel, connectionId: string) {
  const delays: number[] = [];
  for (let i = 0; i < 20; i++) {
    const delay = await runChannelRefresh(
      { db: h.t.db, logger, shopify: h.deps(), amazon: amazonDeps() },
      shopId,
      channel,
      connectionId,
    );
    if (delay === null) return delays;
    delays.push(delay);
  }
  throw new Error('The refresh did not finish.');
}

async function overview(m: Merchant, query = '') {
  const res = await h.dashboard(m.cookie, `/shops/${m.shopId}/channels${query}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return json(res);
}

const DASHBOARD = {
  origin: PUBLIC_URL,
  'x-airstock-request': '1',
  'content-type': 'application/json',
};

async function connectOwnApp(m: Merchant, body: Record<string, unknown>) {
  return h.t.app.request('/amazon/connect/own-app', {
    method: 'POST',
    headers: { cookie: m.cookie, ...DASHBOARD },
    body: JSON.stringify({ shopId: m.shopId, ...body }),
  });
}

describe('sales channels overview', () => {
  let m: Merchant;
  let shopifyConnection: string;
  let amazonConnection: string;
  const tag = uuidv7().slice(-6).toUpperCase();
  const sku = { shirt: `SHIRT-${tag}`, scarf: `SCARF-${tag}`, mug: `MUG-${tag}` };
  let products: { shirt: string; scarf: string; mug: string };

  beforeAll(async () => {
    m = await h.merchant('Channels shop');
    products = {
      shirt: (await h.item(m, 'Linen shirt', sku.shirt)).productId,
      scarf: (await h.item(m, 'Wool scarf', sku.scarf)).productId,
      mug: (await h.item(m, 'Clay mug', sku.mug)).productId,
    };
  });

  it('Shopify: listed, buyable, price, and what sold, matched by SKU', async () => {
    const store = h.newStore('channels');
    const [shirt] = store.addProduct({
      title: 'Linen shirt',
      variants: [{ sku: sku.shirt.toLowerCase(), price: '39.00' }],
    });
    store.compareAt.set(shirt!.variantId, '49.00');
    store.addProduct({ title: 'Wool scarf', variants: [{ sku: sku.scarf, price: '25.00' }] });
    store.offlineProducts.add(store.products.find((p) => p.title === 'Wool scarf')!.productId);
    const [mystery] = store.addProduct({
      title: 'Mystery box',
      variants: [{ sku: `MYSTERY-${tag}`, price: '10.00' }],
    });
    store.addProduct({
      title: 'Old draft',
      status: 'DRAFT',
      variants: [{ sku: null, price: '5.00' }],
    });
    shopifyConnection = await h.install(m, store);

    const sold = store.placeOrder([
      { variant: shirt!, quantity: 2 },
      { variant: mystery!, quantity: 1 },
    ]);
    store.linePrices.set(sold.lines[0]!.lineId, '35.00');
    const cancelled = store.placeOrder([{ variant: shirt!, quantity: 1 }]);
    store.cancel(cancelled);

    const before = await overview(m);
    expect(before.storefronts).toHaveLength(1);
    expect(before.storefronts[0].refresh).toBeNull();

    const asked = await h.command(m.cookie, `/shops/${m.shopId}/channels/refresh`, {});
    expect(asked.status, await asked.clone().text()).toBeLessThan(300);
    expect((await json(asked)).queued).toEqual([
      { channel: 'shopify', connectionId: shopifyConnection },
    ]);
    store.channelPageSize = 2;
    expect(await refresh(m.shopId, 'shopify', shopifyConnection)).toEqual([]);

    const o = await overview(m);
    expect(o.catalogProducts).toBe(3);
    const [front] = o.storefronts;
    expect(front).toMatchObject({
      key: `${shopifyConnection}:`,
      channel: 'shopify',
      name: store.domain,
      refresh: { status: 'done', lastError: null },
      totals: {
        productsListed: 2,
        productsActive: 1,
        listings: 4,
        activeListings: 2,
        unmatchedListings: 2,
        units: 3,
        sales: [{ currency: 'EUR', amount: '80.00' }],
      },
    });
    expect(o.products.map((p: { name: string }) => p.name)).toEqual([
      'Linen shirt',
      'Clay mug',
      'Wool scarf',
    ]);
    const [shirtRow, mugRow, scarfRow] = o.products;
    expect(shirtRow).toMatchObject({ productId: products.shirt, sku: sku.shirt, units: 2 });
    expect(shirtRow.storefronts).toEqual([
      {
        key: front.key,
        status: 'active',
        listings: 1,
        activeListings: 1,
        priceMin: '39.00',
        priceMax: '39.00',
        compareAtPrice: '49.00',
        currency: 'EUR',
        url: expect.stringContaining('/products/'),
        units: 2,
        sales: [{ currency: 'EUR', amount: '70.00' }],
      },
    ]);
    expect(mugRow.storefronts).toEqual([]);
    expect(scarfRow.storefronts[0]).toMatchObject({
      status: 'inactive',
      priceMin: '25.00',
      url: null,
    });
    expect(o.unmatched).toEqual([
      expect.objectContaining({
        sku: `MYSTERY-${tag}`,
        status: 'active',
        price: '10.00',
        units: 1,
      }),
      expect.objectContaining({ sku: null, status: 'draft', units: 0 }),
    ]);

    // "Not on sale on Shopify": the mug (not listed) and the scarf (not on the online store).
    const notOn = await overview(m, `?notListedOn=${encodeURIComponent(front.key)}`);
    expect(notOn.products.map((p: { name: string }) => p.name).sort()).toEqual([
      'Clay mug',
      'Wool scarf',
    ]);
    expect((await overview(m, `?search=${sku.scarf.toLowerCase()}`)).total).toBe(1);

    // A listing gone from the store goes on the next read; the next read of orders starts where
    // this one did.
    store.products.splice(
      store.products.findIndex((p) => p.title === 'Old draft'),
      1,
    );
    store.channelCalls.length = 0;
    await h.command(m.cookie, `/shops/${m.shopId}/channels/refresh`, {});
    await refresh(m.shopId, 'shopify', shopifyConnection);
    expect((await overview(m)).storefronts[0].totals.listings).toBe(3);
    const ordersCall = store.channelCalls.find((c) => c.startsWith('orders:'))!;
    expect(new Date(ordersCall.split(':').slice(1, -1).join(':')).getTime()).toBeGreaterThan(
      Date.now() - 60 * 60 * 1000,
    );
  });

  it('Amazon with the seller’s own app: every marketplace of the account, with its numbers', async () => {
    const seller = new FakeSeller();
    seller.listings.set(DE, [
      listing(sku.shirt, '42.00'),
      listing(sku.mug, '12.00', false),
      listing(`AMZ-ONLY-${tag}`, '9.99'),
    ]);
    seller.listings.set(FR, [listing(sku.shirt, '44.00')]);
    seller.report = [
      REPORT_HEADER,
      reportRow([
        '301-1',
        daysAgo(2),
        'Shipped',
        'Amazon.de',
        '1',
        sku.shirt,
        '2',
        'EUR',
        '84.00',
        '-4.00',
      ]),
      reportRow([
        '301-2',
        daysAgo(3),
        'Shipped',
        'Amazon.fr',
        '2',
        sku.shirt,
        '1',
        'EUR',
        '44.00',
        '',
      ]),
      reportRow([
        '301-3',
        daysAgo(3),
        'Cancelled',
        'Amazon.de',
        '3',
        sku.shirt,
        '1',
        'EUR',
        '',
        '',
      ]),
      reportRow([
        '301-4',
        daysAgo(4),
        'Shipped',
        'Non-Amazon',
        '4',
        sku.shirt,
        '9',
        'EUR',
        '99',
        '',
      ]),
    ].join('\n');
    sellers.set(`Atzr|own-${tag}`, seller);
    clients.set(`own-client-${tag}`, 'own-secret');

    const wrong = await connectOwnApp(m, {
      marketplaceId: DE,
      sellerId: `A2OWN${tag}`,
      clientId: `own-client-${tag}`,
      clientSecret: 'not-the-secret',
      refreshToken: `Atzr|own-${tag}`,
    });
    expect(wrong.status).toBe(422);
    expect((await json(wrong)).code).toBe('amazon_connect_failed');
    const missing = await connectOwnApp(m, { marketplaceId: DE, sellerId: 'x' });
    expect(missing.status).toBe(400);

    const res = await connectOwnApp(m, {
      marketplaceId: DE,
      sellerId: `a2own${tag}`,
      clientId: `own-client-${tag}`,
      clientSecret: 'own-secret',
      refreshToken: `Atzr|own-${tag}`,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const connected = await json(res);
    expect(connected.marketplaces).toBe(2);
    amazonConnection = connected.connectionId;
    expect(lwaClients.at(-1)).toBe(`own-client-${tag}`);

    // Secrets are stored encrypted only.
    const [row] = await ownerQuery<Record<string, string | null>>(
      'select * from amazon_connections where id = $1',
      [amazonConnection],
    );
    expect(row!.selling_partner_id).toBe(`A2OWN${tag}`);
    expect(JSON.stringify(row)).not.toContain('Atzr|');
    expect(JSON.stringify(row)).not.toContain('own-secret');

    const accounts = await json(
      await h.dashboard(m.cookie, `/shops/${m.shopId}/amazon/connections`),
    );
    expect(accounts.connections).toEqual([
      expect.objectContaining({
        connectionId: amazonConnection,
        region: 'eu',
        homeMarketplaceId: DE,
        ownApp: true,
        status: 'active',
        marketplaces: [
          { id: DE, name: 'Amazon.de', countryCode: 'DE', currency: 'EUR' },
          { id: FR, name: 'Amazon.fr', countryCode: 'FR', currency: 'EUR' },
        ],
      }),
    ]);

    // Connecting queued the first read: the report is asked for first, then listings are read
    // while Amazon prepares it, and the run waits for it.
    const delays = await refresh(m.shopId, 'amazon', amazonConnection);
    expect(delays).toEqual([30]);
    expect(seller.reports).toEqual([
      expect.objectContaining({
        reportType: 'GET_FLAT_FILE_ALL_ORDERS_DATA_BY_ORDER_DATE_GENERAL',
        marketplaceIds: [DE, FR],
      }),
    ]);
    expect(seller.calls.filter((c) => c.startsWith(`listings:${DE}`))).toEqual([
      `listings:${DE}:`,
      `listings:${DE}:1`,
      `listings:${DE}:2`,
    ]);

    const o = await overview(m);
    expect(o.storefronts.map((s: { name: string }) => s.name)).toEqual([
      expect.stringContaining('.myshopify.com'),
      'Amazon.de',
      'Amazon.fr',
    ]);
    const de = o.storefronts[1];
    const fr = o.storefronts[2];
    expect(de).toMatchObject({
      key: `${amazonConnection}:${DE}`,
      channel: 'amazon',
      marketplaceId: DE,
      refresh: { status: 'done' },
      totals: {
        productsListed: 2,
        productsActive: 1,
        listings: 3,
        activeListings: 2,
        unmatchedListings: 1,
        units: 2,
        sales: [{ currency: 'EUR', amount: '80.00' }],
      },
    });
    expect(fr.totals).toMatchObject({
      productsActive: 1,
      units: 1,
      sales: [{ currency: 'EUR', amount: '44.00' }],
    });
    const shirt = o.products.find((p: { productId: string }) => p.productId === products.shirt);
    expect(shirt.units).toBe(5);
    expect(shirt.storefronts.find((s: { key: string }) => s.key === de.key)).toMatchObject({
      status: 'active',
      priceMin: '42.00',
      url: expect.stringMatching(/^https:\/\/www\.amazon\.de\/dp\/B0/),
      units: 2,
    });
    const mug = o.products.find((p: { productId: string }) => p.productId === products.mug);
    expect(mug.storefronts).toEqual([
      expect.objectContaining({ key: de.key, status: 'inactive', priceMin: '12.00', units: 0 }),
    ]);

    // A sold-out window is still fine: a cancelled report means no orders.
    seller.reportStatuses = ['CANCELLED'];
    seller.listings.set(DE, [listing(sku.shirt, '41.00')]);
    await h.command(m.cookie, `/shops/${m.shopId}/channels/refresh`, {
      connectionId: amazonConnection,
    });
    expect(await refresh(m.shopId, 'amazon', amazonConnection)).toEqual([]);
    const after = await overview(m);
    expect(after.storefronts[1].totals).toMatchObject({ listings: 1, units: 0, sales: [] });
  });

  it('a failed read keeps the last numbers and says why; a refused account is not retried', async () => {
    const seller = sellers.get(`Atzr|own-${tag}`)!;
    seller.reportStatuses = ['FATAL'];
    await h.command(m.cookie, `/shops/${m.shopId}/channels/refresh`, {
      connectionId: amazonConnection,
    });
    expect(await refresh(m.shopId, 'amazon', amazonConnection)).toEqual([]);
    const o = await overview(m);
    expect(o.storefronts[1].refresh).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('could not prepare the order report'),
    });
    expect(o.storefronts[1].totals.listings).toBe(1);

    clients.set(`own-client-${tag}`, 'rotated');
    await h.command(m.cookie, `/shops/${m.shopId}/channels/refresh`, {
      connectionId: amazonConnection,
    });
    expect(await refresh(m.shopId, 'amazon', amazonConnection)).toEqual([]);
    expect((await overview(m)).storefronts[1].refresh).toMatchObject({
      status: 'failed',
      lastError: 'Amazon refused the access. Connect the account again.',
    });
    clients.set(`own-client-${tag}`, 'own-secret');
  });

  it('the schedule reads connections again once their numbers are a few hours old', async () => {
    await ownerQuery(
      `update channel_refreshes set requested_at = now() - interval '4 hours',
         updated_at = now() - interval '4 hours'
       where shop_id = $1 and channel = 'shopify'`,
      [m.shopId],
    );
    // The sweep takes at most 100 connections at a time across shops (other test files have
    // their own), queuing each: sweep until this shop's store comes up.
    const swept: Array<{ shopId: string; channel: string; connectionId: string }> = [];
    for (let i = 0; i < 50; i++) {
      const due = await queueDueRefreshes(h.t.db, 100);
      swept.push(...due);
      if (due.length === 0 || due.some((d) => d.connectionId === shopifyConnection)) break;
    }
    expect(swept).toContainEqual({
      shopId: m.shopId,
      channel: 'shopify',
      connectionId: shopifyConnection,
    });
    expect(swept).not.toContainEqual(expect.objectContaining({ connectionId: amazonConnection }));
    expect(await refresh(m.shopId, 'shopify', shopifyConnection)).toEqual([]);
  });

  it('disconnecting Amazon removes its numbers; a second time says it is not connected', async () => {
    const path = `/shops/${m.shopId}/amazon/connections/${amazonConnection}/disconnect`;
    const res = await h.command(m.cookie, path, { connectionId: amazonConnection });
    expect(res.status, await res.clone().text()).toBe(200);
    const o = await overview(m);
    expect(o.storefronts.map((s: { channel: string }) => s.channel)).toEqual(['shopify']);
    const left = await ownerQuery(
      `select 1 from channel_listings where connection_id = $1
       union all select 1 from channel_sales_lines where connection_id = $1`,
      [amazonConnection],
    );
    expect(left).toEqual([]);
    const [row] = await ownerQuery<{ refresh_token_ciphertext: string | null; status: string }>(
      'select refresh_token_ciphertext, status from amazon_connections where id = $1',
      [amazonConnection],
    );
    expect(row).toEqual({ refresh_token_ciphertext: null, status: 'disconnected' });
    const again = await h.command(m.cookie, path, { connectionId: amazonConnection });
    expect(again.status).toBe(409);
  });
});

describe('connecting Amazon with Airstock’s app', () => {
  it('Seller Central approval comes back to the Channels page; a forged return does nothing', async () => {
    const m = await h.merchant('Amazon app shop');
    // Another shop's channels never show here.
    expect((await overview(m)).storefronts).toEqual([]);

    const start = await h.t.app.request(`/amazon/connect?shop_id=${m.shopId}&marketplace=${FR}`, {
      headers: { cookie: cookieHeader(m.cookies) },
    });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location')!);
    expect(`${consent.origin}${consent.pathname}`).toBe(
      'https://sellercentral-europe.amazon.com/apps/authorize/consent',
    );
    expect(consent.searchParams.get('application_id')).toBe('amzn1.sp.solution.test');
    const state = consent.searchParams.get('state')!;
    const flowCookies = cookiesFrom(start);

    const tag = uuidv7().slice(-6).toUpperCase();
    const seller = new FakeSeller();
    seller.participations = [
      { id: FR, name: 'Amazon.fr', countryCode: 'FR', currency: 'EUR', participating: true },
    ];
    sellers.set(`Atzr|app-${tag}`, seller);
    codes.set(`code-${tag}`, `Atzr|app-${tag}`);

    const forged = await h.t.app.request(
      `/amazon/oauth/callback?state=not-it&selling_partner_id=A3APP${tag}&spapi_oauth_code=code-${tag}`,
      { headers: { cookie: cookieHeader(m.cookies, flowCookies) } },
    );
    expect(forged.status).toBe(400);
    const noFlow = await h.t.app.request(
      `/amazon/oauth/callback?state=${state}&selling_partner_id=A3APP${tag}&spapi_oauth_code=code-${tag}`,
      { headers: { cookie: cookieHeader(m.cookies) } },
    );
    expect(noFlow.status).toBe(400);

    const back = await h.t.app.request(
      `/amazon/oauth/callback?state=${state}&selling_partner_id=A3APP${tag}&spapi_oauth_code=code-${tag}`,
      { headers: { cookie: cookieHeader(m.cookies, flowCookies) } },
    );
    expect(back.status, await back.clone().text()).toBe(303);
    expect(back.headers.get('location')).toBe(`/app/shops/${m.shopId}/channels?connected=amazon`);
    expect(lwaClients.at(-1)).toBe('airstock-app');

    const accounts = await json(
      await h.dashboard(m.cookie, `/shops/${m.shopId}/amazon/connections`),
    );
    expect(accounts.connections).toEqual([
      expect.objectContaining({
        sellingPartnerId: `A3APP${tag}`,
        homeMarketplaceId: FR,
        ownApp: false,
      }),
    ]);
    const o = await overview(m);
    expect(o.storefronts).toEqual([
      expect.objectContaining({
        name: 'Amazon.fr',
        refresh: expect.objectContaining({ status: 'queued' }),
      }),
    ]);

    // The same seller again (say, to approve new permissions) updates the one connection.
    const again = await h.t.app.request(`/amazon/connect?shop_id=${m.shopId}&marketplace=${FR}`, {
      headers: { cookie: cookieHeader(m.cookies) },
    });
    codes.set(`code2-${tag}`, `Atzr|app-${tag}`);
    const state2 = new URL(again.headers.get('location')!).searchParams.get('state')!;
    const back2 = await h.t.app.request(
      `/amazon/oauth/callback?state=${state2}&selling_partner_id=A3APP${tag}&spapi_oauth_code=code2-${tag}`,
      { headers: { cookie: cookieHeader(m.cookies, cookiesFrom(again)) } },
    );
    expect(back2.status).toBe(303);
    const list = await json(await h.dashboard(m.cookie, `/shops/${m.shopId}/amazon/connections`));
    expect(list.connections).toHaveLength(1);
  });

  it('only someone who may manage connections can start', async () => {
    const m = await h.merchant('Amazon start shop');
    const signedOut = await h.t.app.request(
      `/amazon/connect?shop_id=${m.shopId}&marketplace=${DE}`,
    );
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get('location')).toMatch(/^\/auth\/login\?return_to=/);
    const other = await h.merchant('Someone else');
    const refused = await h.t.app.request(`/amazon/connect?shop_id=${m.shopId}&marketplace=${DE}`, {
      headers: { cookie: cookieHeader(other.cookies) },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.headers.get('location')).toBeNull();
  });
});

describe('channel profit and Amazon listing changes', () => {
  let m: Merchant;
  let connectionId: string;
  let seller: FakeSeller;
  const tag = uuidv7().slice(-6).toUpperCase();
  const sku = { shirt: `PSHIRT-${tag}`, mug: `PMUG-${tag}` };
  let products: { shirt: string; mug: string };
  const HEADER = [
    'amazon-order-id',
    'purchase-date',
    'order-status',
    'fulfillment-channel',
    'sales-channel',
    'order-item-id',
    'sku',
    'quantity',
    'currency',
    'item-price',
    'item-tax',
    'shipping-price',
  ].join('\t');
  const breakdown = (
    type: string,
    amount?: string,
    children: FinanceTransaction['breakdowns'] = [],
  ) => ({
    type,
    amount: amount === undefined ? null : { currency: 'EUR', amount },
    breakdowns: children,
  });
  const transaction = (
    id: string,
    type: string,
    over: Partial<FinanceTransaction>,
  ): FinanceTransaction => ({
    transactionId: `${id}-${tag}`,
    transactionType: type,
    transactionStatus: 'RELEASED',
    description: null,
    postedDate: daysAgo(1),
    marketplaceId: DE,
    relatedIdentifiers: [],
    totalAmount: null,
    items: [],
    breakdowns: [],
    ...over,
  });
  const detailed = (sku: string, price: string, over: Partial<ListingItem>): ListingItem => ({
    ...listing(sku, price),
    productType: 'SHIRT',
    condition: 'new_new',
    fulfillmentChannels: ['DEFAULT'],
    quantity: 7,
    shippingTemplateId: null,
    issues: [],
    image: null,
    ...over,
  });
  const get = async (path: string) => {
    const res = await h.dashboard(m.cookie, `/shops/${m.shopId}${path}`);
    expect(res.status, await res.clone().text()).toBe(200);
    return json(res);
  };
  const ask = (marketplaces: object[], forSku = sku.shirt) =>
    h.command(m.cookie, `/shops/${m.shopId}/amazon/listings`, {
      connectionId,
      sku: forSku,
      marketplaces,
    });

  beforeAll(async () => {
    m = await h.merchant('Profit shop');
    const shirt = await h.item(m, 'Linen shirt', sku.shirt);
    const mug = await h.item(m, 'Clay mug', sku.mug);
    products = { shirt: shirt.productId, mug: mug.productId };
    // The shirt cost 20.00; the mug has no cost yet.
    await ownerQuery(
      `insert into variant_costs (shop_id, variant_id, default_cost) values ($1, $2, 20)
       on conflict (shop_id, variant_id) do update set default_cost = 20`,
      [m.shopId, shirt.variantId],
    );
    await ownerQuery(
      `insert into exchange_rates (currency, on_date, per_eur)
       values ('PLN', current_date - 40, 4.25)
       on conflict (currency, on_date) do update set per_eur = excluded.per_eur`,
    );

    seller = new FakeSeller();
    seller.pageSize = 20;
    seller.reportStatuses = [];
    seller.participations.push({
      id: PL,
      name: 'Amazon.pl',
      countryCode: 'PL',
      currency: 'PLN',
      participating: true,
    });
    seller.listings.set(DE, [
      detailed(sku.shirt, '59.50', { shippingTemplateId: 'de-std' }),
      detailed(sku.mug, '23.80', { fulfillmentChannels: ['AMAZON_EU'], quantity: null }),
    ]);
    seller.listings.set(FR, [detailed(sku.shirt, '44.00', { shippingTemplateId: 'fr-std' })]);
    seller.templates.set(DE, [
      { id: 'de-std', name: 'Standard' },
      { id: 'de-exp', name: 'Express' },
    ]);
    seller.templates.set(FR, [{ id: 'fr-std', name: 'Colissimo' }]);
    seller.templates.set(PL, [{ id: 'pl-std', name: 'InPost' }]);
    seller.feeTotals.set(`${DE}/${sku.mug}`, '5.20');
    seller.feeTotals.set(`${FR}/${sku.shirt}`, '6.60');
    seller.report = [
      HEADER,
      // Two shirts on Amazon.de; Amazon reports their VAT.
      [
        `401-1-${tag}`,
        daysAgo(2),
        'Shipped',
        'Merchant',
        'Amazon.de',
        '1',
        sku.shirt,
        '2',
        'EUR',
        '119.00',
        '19.00',
        '0',
      ],
      // A mug Amazon ships; no VAT in the report, so the German rate applies.
      [
        `401-2-${tag}`,
        daysAgo(3),
        'Shipped',
        'Amazon',
        'Amazon.de',
        '2',
        sku.mug,
        '1',
        'EUR',
        '23.80',
        '',
        '',
      ],
      [
        `401-3-${tag}`,
        daysAgo(3),
        'Shipped',
        'Merchant',
        'Amazon.fr',
        '3',
        sku.shirt,
        '1',
        'EUR',
        '44.00',
        '',
        '',
      ],
      // Złoty, converted at 4.25 a euro.
      [
        `401-4-${tag}`,
        daysAgo(4),
        'Shipped',
        'Merchant',
        'Amazon.pl',
        '4',
        sku.shirt,
        '1',
        'PLN',
        '212.50',
        '',
        '',
      ],
      [
        `401-5-${tag}`,
        daysAgo(4),
        'Cancelled',
        'Merchant',
        'Amazon.de',
        '5',
        sku.shirt,
        '1',
        'EUR',
        '',
        '',
        '',
      ],
    ]
      .map((r) => (Array.isArray(r) ? r.join('\t') : r))
      .join('\n');
    seller.transactions = [
      transaction('T1', 'Shipment', {
        relatedIdentifiers: [{ name: 'ORDER_ID', value: `401-1-${tag}` }],
        items: [
          {
            description: null,
            sku: sku.shirt,
            quantity: 2,
            totalAmount: null,
            breakdowns: [
              breakdown('Sales', undefined, [breakdown('Principal', '119.00')]),
              breakdown('Expenses', undefined, [breakdown('Commission', '-17.85')]),
            ],
          },
        ],
      }),
      transaction('T2', 'Refund', {
        relatedIdentifiers: [{ name: 'ORDER_ID', value: `401-1-${tag}` }],
        items: [
          {
            description: null,
            sku: sku.shirt,
            quantity: 1,
            totalAmount: null,
            breakdowns: [
              breakdown('Sales', undefined, [breakdown('Principal', '-59.50')]),
              breakdown('Expenses', undefined, [breakdown('Commission', '7.14')]),
            ],
          },
        ],
      }),
      transaction('T3', 'ServiceFee', {
        breakdowns: [breakdown('Expenses', undefined, [breakdown('Subscription', '-39.00')])],
      }),
      // The release of a deferred payment: the deferred one already counted.
      transaction('T4', 'Shipment', {
        relatedIdentifiers: [
          { name: 'ORDER_ID', value: `401-1-${tag}` },
          { name: 'DEFERRED_TRANSACTION_ID', value: `T1-${tag}` },
        ],
        totalAmount: { currency: 'EUR', amount: '101.15' },
      }),
    ];
    sellers.set(`Atzr|profit-${tag}`, seller);
    clients.set(`profit-client-${tag}`, 'profit-secret');
    const res = await connectOwnApp(m, {
      marketplaceId: DE,
      sellerId: `A2PROFIT${tag}`,
      clientId: `profit-client-${tag}`,
      clientSecret: 'profit-secret',
      refreshToken: `Atzr|profit-${tag}`,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    connectionId = (await json(res)).connectionId;
    await refresh(m.shopId, 'amazon', connectionId);
  });

  it('reads fees, refunds, templates, and Amazon’s fee estimates with the listings', async () => {
    expect(seller.calls.filter((c) => c.startsWith('transactions:'))).toEqual([
      'transactions:',
      'transactions:2',
    ]);
    expect(seller.calls.filter((c) => c.startsWith('templates:'))).toEqual([
      `templates:${DE}`,
      `templates:${FR}`,
      `templates:${PL}`,
    ]);
    // One estimate per active listing, at its price, FBA where Amazon ships it.
    expect(seller.estimateRequests.flat()).toEqual(
      expect.arrayContaining([
        {
          marketplaceId: DE,
          sku: sku.mug,
          price: '23.8000',
          currency: 'EUR',
          amazonFulfilled: true,
        },
        {
          marketplaceId: FR,
          sku: sku.shirt,
          price: '44.0000',
          currency: 'EUR',
          amazonFulfilled: false,
        },
      ]),
    );
    const lines = await ownerQuery<{ external_id: string; kind: string; amount: string }>(
      `select external_id, kind, amount::text from channel_finance_lines
       where connection_id = $1 order by external_id`,
      [connectionId],
    );
    expect(lines.map((l) => [l.external_id.replace(`-${tag}`, ''), l.kind, l.amount])).toEqual([
      ['T1/0/0', 'charge', '119.0000'],
      ['T1/0/1', 'fee', '-17.8500'],
      ['T2/0/0', 'refund', '-59.5000'],
      ['T2/0/1', 'fee', '7.1400'],
      ['T3/t/0', 'fee', '-39.0000'],
    ]);
    const o = await overview(m);
    expect(o.storefronts.map((f: { name: string }) => f.name)).toEqual([
      'Amazon.de',
      'Amazon.fr',
      'Amazon.pl',
    ]);
    expect(o.storefronts[0].refresh).toMatchObject({ status: 'done', warning: null });
  });

  it('profit per storefront and product: revenue, refunds, VAT, fees, estimates, cost', async () => {
    const p = await get('/channels/profit?days=30');
    expect(p.currency).toBe('EUR');
    const de = p.storefronts.find((f: { marketplaceId: string }) => f.marketplaceId === DE);
    expect(de).toMatchObject({
      key: `${connectionId}:${DE}`,
      name: 'Amazon.de',
      units: 3,
      revenue: '142.80',
      refunds: '-59.50',
      // 19.00 reported + 23.80 × 19/119 − 59.50 × 19/119
      vat: '13.30',
      fees: '-49.71',
      feesEstimated: '-5.20',
      cost: '40.00',
      profit: '-24.91',
      unitsWithoutCost: 1,
      vatRate: 0.19,
      vatRateIsDefault: true,
    });
    const pl = p.storefronts.find((f: { marketplaceId: string }) => f.marketplaceId === PL);
    expect(pl).toMatchObject({ revenue: '50.00', vat: '9.35', cost: '20.00', profit: '20.65' });
    const fr = p.storefronts.find((f: { marketplaceId: string }) => f.marketplaceId === FR);
    expect(fr).toMatchObject({ revenue: '44.00', vat: '7.33', feesEstimated: '-6.60' });
    expect(p.totals).toMatchObject({ units: 5, revenue: '236.80', unitsWithoutCost: 1 });

    const shirt = p.products.find((x: { productId: string }) => x.productId === products.shirt);
    // The subscription fee is the account's, not the shirt's.
    expect(shirt).toMatchObject({ units: 4, revenue: '213.00', fees: '-10.71', cost: '80.00' });
    expect(p.total).toBe(2);

    // A storefront's own VAT rate replaces the country's standard one.
    const set = await h.command(m.cookie, `/shops/${m.shopId}/channels/settings`, {
      storefront: `${connectionId}:${FR}`,
      vatRate: 0.055,
    });
    expect(set.status, await set.clone().text()).toBe(200);
    const after = await get('/channels/profit?days=30');
    expect(
      after.storefronts.find((f: { marketplaceId: string }) => f.marketplaceId === FR),
    ).toMatchObject({ vat: '2.29', vatRate: 0.055, vatRateIsDefault: false });
    await h.command(m.cookie, `/shops/${m.shopId}/channels/settings`, {
      storefront: `${connectionId}:${FR}`,
      vatRate: null,
    });
  });

  it('orders: newest first, with a Seller Central link and each order’s profit', async () => {
    const o = await get('/channels/orders?days=30');
    expect(o.orders.map((x: { orderId: string }) => x.orderId)).toEqual([
      `401-1-${tag}`,
      `401-2-${tag}`,
      `401-3-${tag}`,
      `401-4-${tag}`,
    ]);
    expect(o.orders[0]).toMatchObject({
      channel: 'amazon',
      storefront: 'Amazon.de',
      status: 'Shipped',
      fulfillment: 'merchant',
      url: `https://sellercentral-europe.amazon.com/orders-v3/order/401-1-${tag}`,
      paid: '119.00',
      lines: [expect.objectContaining({ sku: sku.shirt, productId: products.shirt, quantity: 2 })],
      // 119.00 − 59.50 refund − 9.50 VAT − 10.71 fees − 40.00 cost
      numbers: expect.objectContaining({ profit: '-0.71' }),
    });
    expect(o.orders[1]).toMatchObject({ fulfillment: 'channel' });
    const mugOnly = await get(`/channels/orders?days=30&productId=${products.mug}`);
    expect(mugOnly.orders.map((x: { orderId: string }) => x.orderId)).toEqual([`401-2-${tag}`]);
  });

  it('one product: per storefront numbers, fees by type, and its listings in every marketplace', async () => {
    const p = await get(`/channels/products/${products.shirt}?days=30`);
    const de = p.storefronts.find((f: { key: string }) => f.key === `${connectionId}:${DE}`);
    expect(de.feesByType).toEqual(
      expect.arrayContaining([
        { kind: 'fee', type: 'Commission', amount: '-10.71' },
        { kind: 'refund', type: 'Principal', amount: '-59.50' },
      ]),
    );
    const [account] = p.amazon;
    expect(account.marketplaces.map((x: { name: string }) => x.name)).toEqual([
      'Amazon.de',
      'Amazon.fr',
      'Amazon.pl',
    ]);
    const [deMarket, frMarket, plMarket] = account.marketplaces;
    expect(deMarket.shippingTemplates).toEqual([
      { id: 'de-exp', name: 'Express' },
      { id: 'de-std', name: 'Standard' },
    ]);
    expect(deMarket.listings).toEqual([
      expect.objectContaining({
        sku: sku.shirt,
        status: 'active',
        price: '59.50',
        fulfillment: 'merchant',
        quantity: 7,
        shippingTemplateId: 'de-std',
        shippingTemplateName: 'Standard',
      }),
    ]);
    expect(frMarket.listings[0].feeEstimate).toMatchObject({ total: '6.60', currency: 'EUR' });
    expect(plMarket.listings).toEqual([]);
  });

  it('changes price, quantity, template, and title, and lists the product on Amazon.pl', async () => {
    const res = await ask([
      { marketplaceId: DE, price: '62.90', quantity: 5, shippingTemplateId: 'de-exp' },
      { marketplaceId: FR, title: 'Chemise en lin' },
      { marketplaceId: PL, price: '249.00', quantity: 3, shippingTemplateId: 'pl-std' },
    ]);
    expect(res.status, await res.clone().text()).toBe(200);
    const { changes } = await json(res);
    expect(changes.map((c: { kind: string }) => c.kind)).toEqual(['update', 'update', 'offer']);
    const ids = changes.map((c: { changeId: string }) => c.changeId);

    expect(await applyListingChanges(amazonDeps(), m.shopId, connectionId, ids)).toBeNull();
    // One call per marketplace, in any order.
    const patchOf = (id: string) => seller.patches.find((x) => x.marketplaceId === id)!;
    expect(seller.patches).toHaveLength(2);
    expect(patchOf(DE).productType).toBe('SHIRT');
    expect(patchOf(FR).productType).toBe('SHIRT');
    expect(patchOf(DE).patches).toEqual([
      expect.objectContaining({
        op: 'merge',
        path: '/attributes/purchasable_offer',
        value: [expect.objectContaining({ marketplace_id: DE, currency: 'EUR' })],
      }),
      {
        op: 'merge',
        path: '/attributes/fulfillment_availability',
        value: [{ fulfillment_channel_code: 'DEFAULT', quantity: 5 }],
      },
      {
        op: 'replace',
        path: '/attributes/merchant_shipping_group',
        value: [{ value: 'de-exp', marketplace_id: DE }],
      },
    ]);
    expect(patchOf(FR).patches).toEqual([
      {
        op: 'replace',
        path: '/attributes/item_name',
        value: [{ value: 'Chemise en lin', language_tag: 'fr_FR', marketplace_id: FR }],
      },
    ]);
    expect(seller.puts).toEqual([
      expect.objectContaining({
        sku: sku.shirt,
        marketplaceId: PL,
        productType: 'SHIRT',
        attributes: expect.objectContaining({
          merchant_suggested_asin: [{ value: expect.stringMatching(/^B0/), marketplace_id: PL }],
          purchasable_offer: [expect.objectContaining({ currency: 'PLN' })],
          fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity: 3 }],
          merchant_shipping_group: [{ value: 'pl-std', marketplace_id: PL }],
        }),
      }),
    ]);

    // Accepted changes show at once; the offer shows as a listing Amazon still checks.
    const p = await get(`/channels/products/${products.shirt}?days=30`);
    expect(p.changes.map((c: { status: string }) => c.status)).toEqual([
      'accepted',
      'accepted',
      'accepted',
    ]);
    const [deMarket, frMarket, plMarket] = p.amazon[0].marketplaces;
    expect(deMarket.listings[0]).toMatchObject({
      price: '62.90',
      quantity: 5,
      shippingTemplateId: 'de-exp',
      shippingTemplateName: 'Express',
    });
    expect(frMarket.listings[0].title).toBe('Chemise en lin');
    expect(plMarket.listings[0]).toMatchObject({
      sku: sku.shirt,
      price: '249.00',
      currency: 'PLN',
    });
  });

  it('says what cannot be changed before asking Amazon', async () => {
    const res = await ask(
      [
        { marketplaceId: DE, quantity: 4 },
        { marketplaceId: FR, shippingTemplateId: 'not-a-template' },
        { marketplaceId: 'A1RKKUPIHCS9HS', price: '30.00' },
      ],
      sku.mug,
    );
    expect(res.status).toBe(400);
    const problem = await json(res);
    expect(problem.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'marketplaces.0.quantity',
          message: expect.stringContaining('FBA'),
        }),
        expect.objectContaining({ path: 'marketplaces.1.shippingTemplateId' }),
        expect.objectContaining({
          path: 'marketplaces.2.marketplaceId',
          message: 'This Amazon account does not sell in that marketplace.',
        }),
      ]),
    );
    const unknown = await ask([{ marketplaceId: FR, price: '10.00' }], `NOPE-${tag}`);
    expect(unknown.status).toBe(400);
    expect(JSON.stringify(await json(unknown))).toContain('List it in Seller Central first');
  });

  it('a refused change keeps the listing and shows Amazon’s reason; an outage is retried', async () => {
    seller.submissions = [
      {
        status: 'INVALID',
        submissionId: 'sub-bad',
        issues: [{ code: '90220', severity: 'ERROR', message: 'The price is too high.' }],
      },
    ];
    const refused = await json(await ask([{ marketplaceId: DE, price: '999.00' }]));
    const refusedId = refused.changes[0].changeId;
    expect(await applyListingChanges(amazonDeps(), m.shopId, connectionId, [refusedId])).toBeNull();

    seller.submissions = [new AmazonApiError('Amazon is down.', 503, true)];
    const later = await json(await ask([{ marketplaceId: DE, quantity: 9 }]));
    const laterId = later.changes[0].changeId;
    const delay = await applyListingChanges(amazonDeps(), m.shopId, connectionId, [laterId]);
    expect(delay).toBeGreaterThan(0);
    let p = await get(`/channels/products/${products.shirt}?days=30`);
    expect(p.changes.find((c: { changeId: string }) => c.changeId === refusedId)).toMatchObject({
      status: 'invalid',
      issues: [{ severity: 'ERROR', message: 'The price is too high.' }],
    });
    expect(p.changes.find((c: { changeId: string }) => c.changeId === laterId).status).toBe(
      'queued',
    );
    expect(p.amazon[0].marketplaces[0].listings[0].price).toBe('62.90');

    expect(await applyListingChanges(amazonDeps(), m.shopId, connectionId, [laterId])).toBeNull();
    p = await get(`/channels/products/${products.shirt}?days=30`);
    expect(p.amazon[0].marketplaces[0].listings[0].quantity).toBe(9);
  });

  it('a missing role skips its part and says which role to add', async () => {
    seller.refused.add('finances');
    seller.refused.add('templates');
    await h.command(m.cookie, `/shops/${m.shopId}/channels/refresh`, { connectionId });
    expect(await refresh(m.shopId, 'amazon', connectionId)).toEqual([]);
    const o = await overview(m);
    expect(o.storefronts[0].refresh).toMatchObject({
      status: 'done',
      warning: expect.stringContaining('Finance and Accounting'),
    });
    // What was read before stays.
    const p = await get('/channels/profit?days=30');
    expect(p.storefronts.find((f: { marketplaceId: string }) => f.marketplaceId === DE).fees).toBe(
      '-49.71',
    );
    seller.refused.clear();
  });
});
