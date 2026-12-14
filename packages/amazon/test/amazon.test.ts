import { AMAZON_MARKETPLACES, amazonMarketplace } from '@airstock/core';
import { describe, expect, it } from 'vitest';
import {
  AmazonApiError,
  consentUrl,
  httpAmazonApi,
  httpLwaAuth,
  listingOfItem,
  marketplacesFor,
  parseTsv,
  ReportFormatError,
  salesFromOrdersReport,
} from '../src/index.ts';

// The Amazon pieces that need no database (ADR 0039): the order report parser, the consent URL,
// the marketplace list, listing mapping, and the HTTP client against a fake fetch.

const DE = amazonMarketplace('A1PA6795UKMFR9')!;
const FR = amazonMarketplace('A13V1IB3VIYZZH')!;
const US = amazonMarketplace('ATVPDKIKX0DER')!;

const HEADER = [
  'amazon-order-id',
  'merchant-order-id',
  'purchase-date',
  'last-updated-date',
  'order-status',
  'fulfillment-channel',
  'sales-channel',
  'order-item-id',
  'sku',
  'asin',
  'item-status',
  'quantity',
  'currency',
  'item-price',
  'item-tax',
  'item-promotion-discount',
  'ship-city',
].join('\t');

const row = (cells: Record<string, string>) =>
  HEADER.split('\t')
    .map((h) => cells[h] ?? '')
    .join('\t');

describe('order report', () => {
  it('reads one line per order item, takes promotions off, and keeps no ship-to data', () => {
    const text = [
      HEADER,
      row({
        'amazon-order-id': '302-1',
        'purchase-date': '2026-12-01T10:00:00+00:00',
        'order-status': 'Shipped',
        'sales-channel': 'Amazon.de',
        'order-item-id': '111',
        sku: 'SHIRT-1',
        quantity: '2',
        currency: 'EUR',
        'item-price': '78.00',
        'item-promotion-discount': '-8.00',
        'ship-city': 'Berlin',
      }),
      row({
        'amazon-order-id': '302-2',
        'purchase-date': '2026-12-02T10:00:00+00:00',
        'order-status': 'Cancelled',
        'sales-channel': 'Amazon.fr',
        'order-item-id': '222',
        sku: 'SHIRT-1',
        quantity: '1',
        currency: 'EUR',
        'item-price': '',
      }),
      row({
        'amazon-order-id': '302-3',
        'purchase-date': '2026-12-03T10:00:00+00:00',
        'order-status': 'Shipped',
        'sales-channel': 'Non-Amazon',
        'order-item-id': '333',
        sku: 'SHIRT-1',
        quantity: '5',
        currency: 'EUR',
        'item-price': '100',
      }),
      '',
    ].join('\r\n');
    const sales = salesFromOrdersReport(text);
    expect(sales).toEqual([
      {
        externalLineId: '302-1/111',
        externalOrderId: '302-1',
        listingExternalId: 'A1PA6795UKMFR9/SHIRT-1',
        marketplaceId: 'A1PA6795UKMFR9',
        sku: 'SHIRT-1',
        orderedAt: '2026-12-01T10:00:00.000Z',
        quantity: 2,
        amount: '70.0000',
        currency: 'EUR',
        cancelled: false,
      },
      {
        externalLineId: '302-2/222',
        externalOrderId: '302-2',
        listingExternalId: 'A13V1IB3VIYZZH/SHIRT-1',
        marketplaceId: 'A13V1IB3VIYZZH',
        sku: 'SHIRT-1',
        orderedAt: '2026-12-02T10:00:00.000Z',
        quantity: 0,
        amount: '0.0000',
        currency: 'EUR',
        cancelled: true,
      },
    ]);
    expect(JSON.stringify(sales)).not.toContain('Berlin');
  });

  it('joins the same SKU twice in an order when the report has no item IDs', () => {
    const text = [
      HEADER,
      row({
        'amazon-order-id': '9',
        'purchase-date': '2026-12-01T10:00:00Z',
        'sales-channel': 'Amazon.de',
        sku: 'MUG',
        quantity: '1',
        currency: 'EUR',
        'item-price': '12.50',
      }),
      row({
        'amazon-order-id': '9',
        'purchase-date': '2026-12-01T10:00:00Z',
        'sales-channel': 'Amazon.de',
        sku: 'MUG',
        quantity: '2',
        currency: 'EUR',
        'item-price': '25.00',
      }),
    ].join('\n');
    const [line, ...rest] = salesFromOrdersReport(text);
    expect(rest).toEqual([]);
    expect(line).toMatchObject({ externalLineId: '9/MUG', quantity: 3, amount: '37.5000' });
  });

  it('refuses a report without the expected columns, and reads an empty one as no sales', () => {
    expect(() => salesFromOrdersReport('order\tthing\n1\t2')).toThrow(ReportFormatError);
    expect(salesFromOrdersReport(`${HEADER}\n`)).toEqual([]);
    expect(salesFromOrdersReport('')).toEqual([]);
  });

  it('parses tab-separated text with a byte order mark and lower-case headers', () => {
    expect(parseTsv('﻿SKU\tQuantity\nA\t1\n\nB\t2')).toEqual([
      { sku: 'A', quantity: '1' },
      { sku: 'B', quantity: '2' },
    ]);
  });
});

describe('connecting', () => {
  const app = {
    appId: 'amzn1.sp.solution.test',
    clientId: 'client',
    clientSecret: 'secret',
    redirectUri: 'https://airstock.test/amazon/oauth/callback',
    beta: true,
  };

  it('sends the seller to their region’s Seller Central with the state', () => {
    const url = new URL(consentUrl({ marketplace: DE, app, state: 'st-1' }));
    expect(url.origin).toBe('https://sellercentral-europe.amazon.com');
    expect(url.pathname).toBe('/apps/authorize/consent');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      application_id: 'amzn1.sp.solution.test',
      state: 'st-1',
      redirect_uri: 'https://airstock.test/amazon/oauth/callback',
      version: 'beta',
    });
    const us = new URL(consentUrl({ marketplace: US, app: { ...app, beta: false }, state: 's' }));
    expect(us.origin).toBe('https://sellercentral.amazon.com');
    expect(us.searchParams.has('version')).toBe(false);
  });

  it('keeps the marketplaces the seller sells in, in the chosen one’s region', () => {
    const list = marketplacesFor(DE, [
      { id: FR.id, name: 'Amazon.fr', countryCode: 'FR', currency: 'EUR', participating: true },
      { id: US.id, name: 'Amazon.com', countryCode: 'US', currency: 'USD', participating: true },
      {
        id: 'A1RKKUPIHCS9HS',
        name: 'Amazon.es',
        countryCode: 'ES',
        currency: 'EUR',
        participating: false,
      },
      {
        id: 'A2NODRKZP88ZB9',
        name: 'Non-Amazon SE',
        countryCode: 'SE',
        currency: 'SEK',
        participating: true,
      },
    ]);
    // Amazon.de was chosen, so it is there even though the account did not list it.
    expect(list.map((m) => m.id)).toEqual([DE.id, FR.id, 'A2NODRKZP88ZB9']);
    expect(list[2]).toMatchObject({ name: 'Amazon.se', currency: 'SEK' });
  });

  it('every marketplace has a region, a Seller Central, and a storefront', () => {
    for (const m of AMAZON_MARKETPLACES) {
      expect(m.sellerCentral, m.id).toMatch(/^https:\/\/sellercentral/);
      expect(m.storefront, m.id).toMatch(/^https:\/\/www\.amazon\./);
      expect(['na', 'eu', 'fe'], m.id).toContain(m.region);
    }
  });
});

describe('listings', () => {
  it('a buyable listing is on sale, with a product page link; a discoverable one is not', () => {
    expect(
      listingOfItem(DE.id, {
        sku: 'SHIRT-1',
        asin: 'B0TEST1234',
        title: 'Linen shirt',
        statuses: ['BUYABLE', 'DISCOVERABLE'],
        price: '39.9',
        currency: 'EUR',
        createdDate: null,
      }),
    ).toEqual({
      externalId: `${DE.id}/SHIRT-1`,
      marketplaceId: DE.id,
      externalProductId: 'B0TEST1234',
      sku: 'SHIRT-1',
      title: 'Linen shirt',
      status: 'active',
      price: '39.9',
      currency: 'EUR',
      url: 'https://www.amazon.de/dp/B0TEST1234',
    });
    expect(
      listingOfItem(FR.id, {
        sku: 'X',
        asin: null,
        title: null,
        statuses: ['DISCOVERABLE'],
        price: null,
        currency: null,
        createdDate: null,
      }),
    ).toMatchObject({ status: 'inactive', currency: 'EUR', url: null });
  });
});

describe('HTTP client', () => {
  type Call = { url: string; init?: RequestInit };
  function fakeFetch(responses: Array<() => Response | Promise<Response>>) {
    const calls: Call[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected call ${url}`);
      return next();
    }) as unknown as typeof globalThis.fetch;
    return { fetch, calls };
  }
  const ok =
    (body: unknown, headers: Record<string, string> = {}) =>
    () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json', ...headers },
      });

  it('trades the refresh token once, sends it as x-amz-access-token, and pages listings', async () => {
    let refreshed = 0;
    const auth = {
      exchangeCode: async () => ({ accessToken: 'a', refreshToken: 'r', expiresIn: 3600 }),
      refresh: async () => {
        refreshed++;
        return { accessToken: 'Atza|token', refreshToken: null, expiresIn: 3600 };
      },
    };
    const { fetch, calls } = fakeFetch([
      ok({
        payload: [
          {
            marketplace: {
              id: DE.id,
              name: 'Amazon.de',
              countryCode: 'DE',
              defaultCurrencyCode: 'EUR',
            },
            participation: { isParticipating: true },
          },
        ],
      }),
      ok({
        numberOfResults: 2,
        pagination: { nextToken: 'next-1' },
        items: [
          {
            sku: 'SHIRT-1',
            summaries: [
              { marketplaceId: DE.id, asin: 'B01', itemName: 'Shirt', status: ['BUYABLE'] },
            ],
            offers: [
              {
                marketplaceId: DE.id,
                offerType: 'B2B',
                price: { currencyCode: 'EUR', amount: '30.00' },
              },
              {
                marketplaceId: DE.id,
                offerType: 'B2C',
                price: { currencyCode: 'EUR', amount: '39.90' },
              },
            ],
          },
        ],
      }),
    ]);
    const api = httpAmazonApi({ region: 'eu', auth, refreshToken: 'Atzr|x', doFetch: fetch });
    expect(await api.marketplaceParticipations()).toEqual([
      { id: DE.id, name: 'Amazon.de', countryCode: 'DE', currency: 'EUR', participating: true },
    ]);
    const page = await api.searchListings('A2SELLER', DE.id, { pageToken: 'p0' });
    expect(page).toEqual({
      total: 2,
      nextToken: 'next-1',
      items: [
        {
          sku: 'SHIRT-1',
          asin: 'B01',
          title: 'Shirt',
          statuses: ['BUYABLE'],
          price: '39.90',
          currency: 'EUR',
          createdDate: null,
        },
      ],
    });
    expect(refreshed).toBe(1);
    expect(calls[0]!.url).toBe(
      'https://sellingpartnerapi-eu.amazon.com/sellers/v1/marketplaceParticipations',
    );
    const headers = calls[0]!.init!.headers as Record<string, string>;
    expect(headers['x-amz-access-token']).toBe('Atza|token');
    expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
    const listUrl = new URL(calls[1]!.url);
    expect(listUrl.pathname).toBe('/listings/2021-08-01/items/A2SELLER');
    expect(listUrl.searchParams.get('marketplaceIds')).toBe(DE.id);
    expect(listUrl.searchParams.get('includedData')).toBe('summaries,offers');
    expect(listUrl.searchParams.get('pageToken')).toBe('p0');
  });

  it('waits out throttling, and reads a gzipped report document', async () => {
    const tsv = `${HEADER}\n`;
    const gz = new Response(new Blob([tsv]).stream().pipeThrough(new CompressionStream('gzip')));
    const zipped = new Uint8Array(await gz.arrayBuffer());
    const { fetch, calls } = fakeFetch([
      () => new Response('{}', { status: 429, headers: { 'retry-after': '0.01' } }),
      ok({ reportId: 'rep-1' }),
      ok({ processingStatus: 'DONE', reportDocumentId: 'doc-1' }),
      ok({ url: 'https://files.example/doc-1', compressionAlgorithm: 'GZIP' }),
      () => new Response(zipped, { headers: { 'content-type': 'text/plain; charset=UTF-8' } }),
    ]);
    const api = httpAmazonApi({
      region: 'na',
      auth: {
        exchangeCode: async () => ({ accessToken: 'a', refreshToken: null, expiresIn: 3600 }),
        refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresIn: 3600 }),
      },
      refreshToken: 'r',
      doFetch: fetch,
    });
    expect(
      await api.createReport({ reportType: 'X', marketplaceIds: [US.id], dataStartTime: 'now' }),
    ).toBe('rep-1');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({
      reportType: 'X',
      marketplaceIds: [US.id],
      dataStartTime: 'now',
    });
    expect(await api.getReport('rep-1')).toEqual({ status: 'DONE', documentId: 'doc-1' });
    expect(await api.getReportDocument('doc-1')).toBe(tsv);
  });

  it('a refused account must connect again; a server error is worth retrying', async () => {
    const auth = {
      exchangeCode: async () => ({ accessToken: 'a', refreshToken: null, expiresIn: 3600 }),
      refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresIn: 3600 }),
    };
    const { fetch } = fakeFetch([
      () =>
        new Response(
          JSON.stringify({ errors: [{ code: 'Unauthorized', message: 'Access denied' }] }),
          {
            status: 403,
          },
        ),
      () =>
        new Response(JSON.stringify({ errors: [{ code: 'InternalFailure', message: 'Oops' }] }), {
          status: 503,
        }),
    ]);
    const api = httpAmazonApi({ region: 'eu', auth, refreshToken: 'r', doFetch: fetch });
    const denied = await api.marketplaceParticipations().catch((e) => e);
    expect(denied).toBeInstanceOf(AmazonApiError);
    expect(denied).toMatchObject({ status: 403, retryable: false, accessDenied: true });
    const down = await api.marketplaceParticipations().catch((e) => e);
    expect(down).toMatchObject({ status: 503, retryable: true, accessDenied: false });
    expect(down.message).toBe('Amazon: Oops');
  });

  it('Login with Amazon: a refused refresh token means connecting again', async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'bad' }), {
          status: 400,
        }),
    ]);
    const lwa = httpLwaAuth('client-id', 'client-secret', fetch);
    const error = await lwa.refresh('Atzr|old').catch((e) => e);
    expect(error).toMatchObject({ accessDenied: true, retryable: false });
    const form = new URLSearchParams(String(calls[0]!.init!.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'Atzr|old',
      client_id: 'client-id',
      client_secret: 'client-secret',
    });
    expect(calls[0]!.url).toBe('https://api.amazon.com/auth/o2/token');
  });
});
