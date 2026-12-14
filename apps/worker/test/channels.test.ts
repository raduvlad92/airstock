import {
  type AmazonApi,
  AmazonApiError,
  type AmazonConfig,
  type AmazonDeps,
  type ListingItem,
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

// Sales channels overview (ADR 0039): per connected storefront (a Shopify store, an Amazon
// marketplace) which products are listed and buyable, at which price, and what they sold.
// Shopify is the fake store of the connector tests; Amazon is a fake Selling Partner API.

const DE = 'A1PA6795UKMFR9';
const FR = 'A13V1IB3VIYZZH';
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
