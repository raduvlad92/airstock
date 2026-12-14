import { AMAZON_MARKETPLACES, amazonMarketplace } from '@airstock/core';
import { describe, expect, it } from 'vitest';
import {
  AmazonApiError,
  type Breakdown,
  consentUrl,
  type FinanceTransaction,
  financeLinesOf,
  httpAmazonApi,
  httpLwaAuth,
  listingOfItem,
  marketplacesFor,
  offerAttributesOf,
  parseTsv,
  patchesOf,
  ReportFormatError,
  salesFromOrdersReport,
  shippingTemplatesOfSchema,
} from '../src/index.ts';

// The Amazon pieces that need no database (ADR 0039, ADR 0040): the order report parser, the
// consent URL, the marketplace list, listing mapping, finance lines, listing patches, and the
// HTTP client against a fake fetch.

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
        tax: null,
        shipping: '0.0000',
        orderStatus: 'Shipped',
        fulfillment: null,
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
        tax: '0.0000',
        shipping: '0.0000',
        orderStatus: 'Cancelled',
        fulfillment: null,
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
      details: {
        productType: null,
        condition: null,
        fulfillment: null,
        fulfillmentCode: null,
        quantity: null,
        shippingTemplateId: null,
        issues: [],
        image: null,
      },
    });
    expect(
      listingOfItem(DE.id, {
        sku: 'GIFT',
        asin: 'B0GIFT',
        title: 'Gift box',
        statuses: ['BUYABLE'],
        price: '59.00',
        currency: 'EUR',
        createdDate: null,
        productType: 'HOME',
        condition: 'new_new',
        fulfillmentChannels: ['AMAZON_EU'],
        quantity: null,
        shippingTemplateId: null,
        issues: [{ severity: 'WARNING', message: 'Add a bullet point.' }],
        image: null,
      }).details,
    ).toMatchObject({
      productType: 'HOME',
      fulfillment: 'channel',
      fulfillmentCode: 'AMAZON_EU',
      issues: [{ severity: 'WARNING', message: 'Add a bullet point.' }],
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
              {
                marketplaceId: DE.id,
                asin: 'B01',
                itemName: 'Shirt',
                status: ['BUYABLE'],
                productType: 'SHIRT',
                conditionType: 'new_new',
              },
            ],
            attributes: {
              merchant_shipping_group: [{ value: 'tpl-de', marketplace_id: DE.id }],
            },
            fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 7 }],
            issues: [
              { severity: 'ERROR', message: 'Image missing.', marketplaceIds: [DE.id] },
              { severity: 'ERROR', message: 'Only in France.', marketplaceIds: [FR.id] },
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
          productType: 'SHIRT',
          condition: 'new_new',
          fulfillmentChannels: ['DEFAULT'],
          quantity: 7,
          shippingTemplateId: 'tpl-de',
          issues: [{ severity: 'ERROR', message: 'Image missing.' }],
          image: null,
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
    expect(listUrl.searchParams.get('includedData')).toBe(
      'summaries,attributes,offers,fulfillmentAvailability,issues',
    );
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

  const quietAuth = {
    exchangeCode: async () => ({ accessToken: 'a', refreshToken: null, expiresIn: 3600 }),
    refresh: async () => ({ accessToken: 'a', refreshToken: null, expiresIn: 3600 }),
  };

  it('patches a listing in one marketplace and reads what Amazon said', async () => {
    const { fetch, calls } = fakeFetch([
      ok({ sku: 'SHIRT 1', status: 'ACCEPTED', submissionId: 'sub-1', issues: [] }),
      ok({
        sku: 'SHIRT 1',
        status: 'INVALID',
        submissionId: 'sub-2',
        issues: [{ code: '90220', severity: 'ERROR', message: 'Price too high.' }],
      }),
    ]);
    const api = httpAmazonApi({ region: 'eu', auth: quietAuth, refreshToken: 'r', doFetch: fetch });
    const patches = patchesOf(FR.id, { price: '44.00', currency: 'EUR' });
    expect(
      await api.patchListing('A2SELLER', 'SHIRT 1', FR.id, { productType: 'SHIRT', patches }),
    ).toEqual({ status: 'ACCEPTED', submissionId: 'sub-1', issues: [] });
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.init!.method).toBe('PATCH');
    expect(url.pathname).toBe('/listings/2021-08-01/items/A2SELLER/SHIRT%201');
    expect(url.searchParams.get('marketplaceIds')).toBe(FR.id);
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ productType: 'SHIRT', patches });
    expect(
      await api.putListing('A2SELLER', 'SHIRT 1', FR.id, {
        productType: 'SHIRT',
        requirements: 'LISTING_OFFER_ONLY',
        attributes: {},
      }),
    ).toEqual({
      status: 'INVALID',
      submissionId: 'sub-2',
      issues: [{ code: '90220', severity: 'ERROR', message: 'Price too high.' }],
    });
    expect(calls[1]!.init!.method).toBe('PUT');
  });

  it('reads shipping templates from the listing schema, fetched without Amazon headers', async () => {
    const { fetch, calls } = fakeFetch([
      ok({ schema: { link: { resource: 'https://schemas.example/product.json' } } }),
      ok({
        properties: {
          merchant_shipping_group: {
            items: {
              properties: {
                value: {
                  enum: ['legacy-template-id', 'tpl-2'],
                  enumNames: ['Standard', 'Express'],
                },
              },
            },
          },
        },
      }),
    ]);
    const api = httpAmazonApi({ region: 'eu', auth: quietAuth, refreshToken: 'r', doFetch: fetch });
    expect(await api.shippingTemplates('A2SELLER', DE.id)).toEqual([
      { id: 'legacy-template-id', name: 'Standard' },
      { id: 'tpl-2', name: 'Express' },
    ]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/definitions/2020-09-01/productTypes/PRODUCT');
    expect(url.searchParams.get('sellerId')).toBe('A2SELLER');
    expect(url.searchParams.get('requirements')).toBe('LISTING_OFFER_ONLY');
    expect(calls[1]!.url).toBe('https://schemas.example/product.json');
    expect(calls[1]!.init).toBeUndefined();
  });

  it('estimates fees for up to 20 listings in one call', async () => {
    const { fetch, calls } = fakeFetch([
      ok([
        {
          Status: 'Success',
          FeesEstimateIdentifier: { MarketplaceId: DE.id, IdValue: 'SHIRT-1' },
          FeesEstimate: {
            TotalFeesEstimate: { CurrencyCode: 'EUR', Amount: 9.5 },
            FeeDetailList: [
              { FeeType: 'ReferralFee', FinalFee: { CurrencyCode: 'EUR', Amount: 6.3 } },
              { FeeType: 'FBAFees', FinalFee: { CurrencyCode: 'EUR', Amount: 3.2 } },
            ],
          },
        },
        {
          Status: 'ClientError',
          FeesEstimateIdentifier: { MarketplaceId: FR.id, IdValue: 'MUG' },
          Error: { Code: 'InvalidParameterValue', Message: 'Unknown SKU.' },
        },
      ]),
    ]);
    const api = httpAmazonApi({ region: 'eu', auth: quietAuth, refreshToken: 'r', doFetch: fetch });
    const results = await api.feeEstimates([
      {
        marketplaceId: DE.id,
        sku: 'SHIRT-1',
        price: '42.00',
        currency: 'EUR',
        amazonFulfilled: true,
      },
      { marketplaceId: FR.id, sku: 'MUG', price: '12.00', currency: 'EUR', amazonFulfilled: false },
    ]);
    expect(results[0]).toMatchObject({
      marketplaceId: DE.id,
      sku: 'SHIRT-1',
      ok: true,
      total: { currency: 'EUR', amount: '9.5' },
      fees: [
        { type: 'ReferralFee', amount: { currency: 'EUR', amount: '6.3' } },
        { type: 'FBAFees', amount: { currency: 'EUR', amount: '3.2' } },
      ],
    });
    expect(results[1]).toMatchObject({ ok: false, total: null, error: 'Unknown SKU.' });
    const body = JSON.parse(String(calls[0]!.init!.body)) as Array<Record<string, unknown>>;
    expect(new URL(calls[0]!.url).pathname).toBe('/products/fees/v0/feesEstimate');
    expect(body[0]).toMatchObject({
      IdType: 'SellerSKU',
      IdValue: 'SHIRT-1',
      FeesEstimateRequest: {
        MarketplaceId: DE.id,
        IsAmazonFulfilled: true,
        PriceToEstimateFees: { ListingPrice: { CurrencyCode: 'EUR', Amount: 42 } },
      },
    });
  });

  it('lists finance transactions (Finances API 2024-06-19)', async () => {
    const { fetch, calls } = fakeFetch([
      ok({
        payload: {
          nextToken: 'tok-2',
          transactions: [
            {
              transactionId: 'T1',
              transactionType: 'Shipment',
              transactionStatus: 'RELEASED',
              postedDate: '2026-12-01T10:00:00Z',
              marketplaceDetails: { marketplaceId: DE.id },
              relatedIdentifiers: [
                { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '302-1' },
              ],
              totalAmount: { currencyCode: 'EUR', currencyAmount: 59.9 },
              items: [
                {
                  contexts: [{ contextType: 'ProductContext', sku: 'SHIRT-1', quantityShipped: 2 }],
                  breakdowns: [
                    {
                      breakdownType: 'Expenses',
                      breakdownAmount: { currencyCode: 'EUR', currencyAmount: -18.1 },
                      breakdowns: [
                        {
                          breakdownType: 'Commission',
                          breakdownAmount: { currencyCode: 'EUR', currencyAmount: -11.7 },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    ]);
    const api = httpAmazonApi({ region: 'eu', auth: quietAuth, refreshToken: 'r', doFetch: fetch });
    const page = await api.listTransactions({
      postedAfter: '2026-11-01T00:00:00Z',
      postedBefore: '2026-12-14T00:00:00Z',
      nextToken: null,
    });
    expect(page.nextToken).toBe('tok-2');
    expect(page.transactions[0]).toMatchObject({
      transactionId: 'T1',
      transactionType: 'Shipment',
      marketplaceId: DE.id,
      relatedIdentifiers: [{ name: 'ORDER_ID', value: '302-1' }],
      totalAmount: { currency: 'EUR', amount: '59.9' },
      items: [
        {
          sku: 'SHIRT-1',
          quantity: 2,
          breakdowns: [
            {
              type: 'Expenses',
              amount: { currency: 'EUR', amount: '-18.1' },
              breakdowns: [
                {
                  type: 'Commission',
                  amount: { currency: 'EUR', amount: '-11.7' },
                  breakdowns: [],
                },
              ],
            },
          ],
        },
      ],
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/finances/2024-06-19/transactions');
    expect(url.searchParams.get('postedAfter')).toBe('2026-11-01T00:00:00Z');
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

describe('finance lines', () => {
  const b = (type: string, amount?: string, breakdowns: Breakdown[] = []): Breakdown => ({
    type,
    amount: amount === undefined ? null : { currency: 'EUR', amount },
    breakdowns,
  });
  const tx = (over: Partial<FinanceTransaction>): FinanceTransaction => ({
    transactionId: 'T1',
    transactionType: 'Shipment',
    transactionStatus: 'RELEASED',
    description: null,
    postedDate: '2026-12-01T10:00:00Z',
    marketplaceId: DE.id,
    relatedIdentifiers: [{ name: 'ORDER_ID', value: '302-1' }],
    totalAmount: null,
    items: [],
    breakdowns: [],
    ...over,
  });
  const item = (sku: string, breakdowns: Breakdown[]) => ({
    description: null,
    sku,
    quantity: 2,
    totalAmount: null,
    breakdowns,
  });
  const brief = (t: FinanceTransaction) =>
    financeLinesOf(t).map((l) => [l.externalId, l.kind, l.type, l.amount, l.sku]);

  it('splits an order payment into what the buyer paid and Amazon’s fees, per SKU', () => {
    const t = tx({
      items: [
        item('SHIRT-1', [
          b('Sales', undefined, [
            b('Product Charges', undefined, [b('Principal', '78.00'), b('Tax', '12.45')]),
          ]),
          b('Expenses', undefined, [
            b('Amazon Fees', undefined, [
              b('Commission', '-11.70'),
              b('FBAPerUnitFulfillmentFee', '-6.40'),
              b('DigitalServicesFee', '0'),
            ]),
          ]),
        ]),
      ],
    });
    expect(brief(t)).toEqual([
      ['T1/0/0', 'charge', 'Principal', '78.0000', 'SHIRT-1'],
      ['T1/0/1', 'charge', 'Tax', '12.4500', 'SHIRT-1'],
      ['T1/0/2', 'fee', 'Commission', '-11.7000', 'SHIRT-1'],
      ['T1/0/3', 'fee', 'FBAPerUnitFulfillmentFee', '-6.4000', 'SHIRT-1'],
    ]);
    expect(financeLinesOf(t)[0]).toMatchObject({
      externalOrderId: '302-1',
      marketplaceId: DE.id,
      currency: 'EUR',
      quantity: 2,
      postedAt: '2026-12-01T10:00:00Z',
    });
  });

  it('a refund gives the buyer money back; Amazon returns part of its commission', () => {
    const t = tx({
      transactionId: 'R1',
      transactionType: 'Refund',
      items: [
        item('SHIRT-1', [
          b('Sales', undefined, [b('Principal', '-39.00')]),
          b('Expenses', undefined, [b('Commission', '4.68'), b('RefundCommission', '-0.94')]),
        ]),
      ],
    });
    expect(brief(t)).toEqual([
      ['R1/0/0', 'refund', 'Principal', '-39.0000', 'SHIRT-1'],
      ['R1/0/1', 'fee', 'Commission', '4.6800', 'SHIRT-1'],
      ['R1/0/2', 'fee', 'RefundCommission', '-0.9400', 'SHIRT-1'],
    ]);
  });

  it('keeps account fees, ads, and reimbursements; skips transfers and deferred releases', () => {
    expect(
      brief(
        tx({
          transactionId: 'S1',
          transactionType: 'ServiceFee',
          relatedIdentifiers: [],
          breakdowns: [b('Expenses', undefined, [b('Subscription', '-39.00')])],
        }),
      ),
    ).toEqual([['S1/t/0', 'fee', 'Subscription', '-39.0000', null]]);
    expect(
      brief(
        tx({
          transactionId: 'A1',
          transactionType: 'ProductAdsPayment',
          relatedIdentifiers: [],
          totalAmount: { currency: 'EUR', amount: '-25.00' },
        }),
      ),
    ).toEqual([['A1/t', 'ads', 'ProductAdsPayment', '-25.0000', null]]);
    expect(
      brief(
        tx({
          transactionId: 'J1',
          transactionType: 'Adjustment',
          items: [
            {
              description: 'Lost in warehouse',
              sku: 'MUG',
              quantity: 1,
              totalAmount: { currency: 'EUR', amount: '12.00' },
              breakdowns: [],
            },
          ],
        }),
      ),
    ).toEqual([['J1/0', 'reimbursement', 'Lost in warehouse', '12.0000', 'MUG']]);
    expect(financeLinesOf(tx({ transactionType: 'Transfer' }))).toEqual([]);
    expect(
      financeLinesOf(
        tx({
          relatedIdentifiers: [{ name: 'DEFERRED_TRANSACTION_ID', value: 'T0' }],
          items: [item('SHIRT-1', [b('Sales', undefined, [b('Principal', '78.00')])])],
        }),
      ),
    ).toEqual([]);
  });
});

describe('listing changes', () => {
  it('merges price and quantity into the offer and replaces the template and title', () => {
    expect(
      patchesOf(DE.id, {
        price: '44.90',
        currency: 'EUR',
        quantity: 3,
        shippingTemplateId: 'tpl-2',
        title: 'Leinenhemd',
        language: 'de_DE',
      }),
    ).toEqual([
      {
        op: 'merge',
        path: '/attributes/purchasable_offer',
        value: [
          {
            marketplace_id: DE.id,
            currency: 'EUR',
            audience: 'ALL',
            our_price: [{ schedule: [{ value_with_tax: 44.9 }] }],
          },
        ],
      },
      {
        op: 'merge',
        path: '/attributes/fulfillment_availability',
        value: [{ fulfillment_channel_code: 'DEFAULT', quantity: 3 }],
      },
      {
        op: 'replace',
        path: '/attributes/merchant_shipping_group',
        value: [{ value: 'tpl-2', marketplace_id: DE.id }],
      },
      {
        op: 'replace',
        path: '/attributes/item_name',
        value: [{ value: 'Leinenhemd', language_tag: 'de_DE', marketplace_id: DE.id }],
      },
    ]);
    expect(patchesOf(FR.id, { title: 'Chemise' })[0]!.value).toEqual([
      { value: 'Chemise', language_tag: 'fr_FR', marketplace_id: FR.id },
    ]);
  });

  it('an offer in another marketplace reuses the ASIN; FBA keeps Amazon’s channel', () => {
    const PL = amazonMarketplace('A1C3SOZRARQ6R3')!;
    expect(
      offerAttributesOf(PL.id, {
        asin: 'B0SHIRT',
        productType: 'SHIRT',
        condition: 'new_new',
        fulfillment: 'merchant',
        fulfillmentCode: 'DEFAULT',
        price: '189.00',
        currency: 'PLN',
        quantity: 4,
        shippingTemplateId: 'pl-standard',
      }),
    ).toEqual({
      condition_type: [{ value: 'new_new', marketplace_id: PL.id }],
      merchant_suggested_asin: [{ value: 'B0SHIRT', marketplace_id: PL.id }],
      purchasable_offer: [
        {
          marketplace_id: PL.id,
          currency: 'PLN',
          audience: 'ALL',
          our_price: [{ schedule: [{ value_with_tax: 189 }] }],
        },
      ],
      fulfillment_availability: [{ fulfillment_channel_code: 'DEFAULT', quantity: 4 }],
      merchant_shipping_group: [{ value: 'pl-standard', marketplace_id: PL.id }],
    });
    expect(
      offerAttributesOf(FR.id, {
        asin: 'B0SHIRT',
        fulfillment: 'channel',
        fulfillmentCode: 'AMAZON_EU',
        price: '44.00',
        currency: 'EUR',
      }).fulfillment_availability,
    ).toEqual([{ fulfillment_channel_code: 'AMAZON_EU' }]);
  });

  it('reads shipping template names from enum or anyOf schemas', () => {
    expect(
      shippingTemplatesOfSchema({
        properties: {
          merchant_shipping_group: {
            items: {
              properties: {
                value: {
                  anyOf: [{ type: 'string' }, { enum: ['a', 'b'], enumNames: ['Standard', ''] }],
                },
              },
            },
          },
        },
      }),
    ).toEqual([
      { id: 'a', name: 'Standard' },
      { id: 'b', name: 'b' },
    ]);
    expect(shippingTemplatesOfSchema({})).toEqual([]);
  });
});
