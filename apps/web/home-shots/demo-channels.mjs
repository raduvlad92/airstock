// Fake sales channels for the home page's demo shop, Linden & Oak: a Shopify store and an Amazon
// seller account on Amazon.de, .fr, .it and .pl, with a month of orders and Amazon's fees. The e2e
// server uses it in place of its test data when E2E_DEMO_CHANNELS names this file (see seed.mjs).
// Every number comes from a seeded random generator, so the screenshots repeat.

const DE = 'A1PA6795UKMFR9';
const FR = 'A13V1IB3VIYZZH';
const IT = 'APJ6JRA9NG5V4';
const PL = 'A1C3SOZRARQ6R3';
const NAMES = { [DE]: 'Amazon.de', [FR]: 'Amazon.fr', [IT]: 'Amazon.it', [PL]: 'Amazon.pl' };
const TEMPLATES = {
  [DE]: 'legacy-template-id',
  [FR]: 'fr-standard',
  [IT]: 'it-standard',
  [PL]: 'pl-standard',
};

function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
const money = (n) => n.toFixed(2);

// The Shopify store ---------------------------------------------------------------------------

const SHOP = [
  // sku, title, price, compare-at price, status, weekly demand
  ['MUG-STN-SAG', 'Stoneware mug, Sage', 18, null, 'active', 9],
  ['MUG-STN-SAND', 'Stoneware mug, Sand', 18, null, 'active', 6],
  ['MUG-STN-CHARCOAL', 'Stoneware mug, Charcoal', 18, null, 'active', 4],
  ['BWL-HT', 'Hand-thrown bowl', 32, null, 'active', 2],
  ['TWL-LIN-RUS', 'Linen tea towel, Rust', 14, 18, 'active', 7],
  ['TWL-LIN-NATURAL', 'Linen tea towel, Natural', 14, 18, 'active', 4],
  ['BRD-OAK-L', 'Oak serving board', 46, null, 'active', 3],
  ['CND-FIG', 'Fig & cedar candle', 24, null, 'active', 5],
  ['OIL-EV-500', 'Cold-pressed olive oil 500 ml', 16.5, null, 'active', 4],
  ['COF-ETH-1K', 'Single-origin coffee 1 kg', 29, null, 'active', 3],
  ['HNY-WF-250', 'Wildflower honey 250 g', 11, null, 'active', 3],
  ['PLT-CER-M', 'Ceramic planter', 38, null, 'active', 1],
  ['THR-MER', 'Merino wool throw', 89, 109, 'active', 2],
  ['CRF-GL-1L', 'Glass carafe 1 l', 27, null, 'draft', 0],
  ['GFT-BRK', 'Breakfast gift box', 54, null, 'active', 2],
  ['GIFT-CARD', 'Gift card', 50, null, 'active', 1],
];

const handle = (title) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

const shopifyListings = SHOP.map(([sku, title, price, compareAt, status], i) => ({
  externalId: String(8100 + i),
  sku,
  title,
  status: status === 'active' ? 'active' : 'inactive',
  price: money(price),
  ...(compareAt ? { compareAtPrice: money(compareAt) } : {}),
  currency: 'EUR',
  ...(status === 'active' ? { url: `https://lindenandoak.example/products/${handle(title)}` } : {}),
}));

function shopifySales() {
  const r = random(7);
  const sales = [];
  let order = 4100;
  for (let day = 29; day >= 0; day--) {
    for (const [i, [sku, , price, , status, weekly]] of SHOP.entries()) {
      if (status !== 'active' || !weekly) continue;
      if (r() > weekly / 7) continue;
      const quantity = r() < 0.2 ? 2 : 1;
      order++;
      sales.push({
        externalLineId: `${order}1`,
        externalOrderId: String(order),
        listingExternalId: String(8100 + i),
        sku,
        orderedAt: daysAgo(day + r() * 0.9),
        quantity,
        amount: money(price * quantity),
        currency: 'EUR',
        cancelled: false,
        // German VAT inside the price, and 4.90 shipping on orders under 40 euros.
        tax: money((price * quantity * 19) / 119),
        ...(price * quantity < 40 ? { shipping: '4.90' } : {}),
      });
    }
  }
  return sales;
}

const SALES = shopifySales();

export const shopify = {
  domain: 'lindenandoak.myshopify.com',
  listings: shopifyListings,
  sales: SALES,
  // Shopify Payments: 1.9% plus 0.25 per order, as Shopify reports it with the order.
  fees: SALES.map((s) => ({
    externalId: `${s.externalOrderId}/fee/1/${s.externalLineId}`,
    postedAt: s.orderedAt,
    externalOrderId: s.externalOrderId,
    sku: s.sku,
    kind: 'fee',
    type: 'PAYMENT_FEE',
    amount: money(-((Number(s.amount) + Number(s.shipping ?? 0)) * 0.019 + 0.25)),
    currency: 'EUR',
  })),
};

// The Amazon account --------------------------------------------------------------------------

const AMAZON = {
  // sku, asin, title, buyable, price, fulfilment (DEFAULT = the seller, AMAZON_EU = Amazon), weekly
  [DE]: [
    [
      'MUG-STN-SAG',
      'B0LOMUGSAG',
      'Linden & Oak Steingut-Becher, Salbei',
      true,
      21.9,
      'AMAZON_EU',
      8,
    ],
    [
      'MUG-STN-SAND',
      'B0LOMUGSND',
      'Linden & Oak Steingut-Becher, Sand',
      true,
      21.9,
      'AMAZON_EU',
      5,
    ],
    ['BRD-OAK-L', 'B0LOBRDOAK', 'Linden & Oak Servierbrett aus Eiche', true, 52, 'DEFAULT', 3],
    [
      'TWL-LIN-RUS',
      'B0LOTWLRUS',
      'Linden & Oak Geschirrtuch aus Leinen, Rost',
      true,
      16.9,
      'DEFAULT',
      4,
    ],
    ['CND-FIG', 'B0LOCNDFIG', 'Linden & Oak Duftkerze Feige & Zeder', true, 27.5, 'DEFAULT', 3],
    ['COF-ETH-1K', 'B0LOCOFETH', 'Kaffeebohnen Äthiopien 1 kg', true, 32.9, 'DEFAULT', 2],
    [
      'OIL-EV-500',
      'B0KGOILEV5',
      'Kalamata Grove Olivenöl nativ extra 500 ml',
      true,
      18.9,
      'DEFAULT',
      3,
    ],
    ['HNY-WF-250', 'B0KGHNYWF2', 'Kalamata Grove Wildblumenhonig 250 g', false, 12.9, 'DEFAULT', 0],
    ['THR-MER', 'B0LOTHRMER', 'Linden & Oak Merino-Wolldecke', true, 99, 'AMAZON_EU', 2],
  ],
  [FR]: [
    ['MUG-STN-SAG', 'B0LOMUGSAG', 'Linden & Oak Mug en grès, sauge', true, 22.9, 'AMAZON_EU', 4],
    ['BRD-OAK-L', 'B0LOBRDOAK', 'Linden & Oak Planche de service en chêne', true, 54, 'DEFAULT', 1],
    ['THR-MER', 'B0LOTHRMER', 'Linden & Oak Plaid en laine mérinos', true, 99, 'AMAZON_EU', 1],
  ],
  [IT]: [
    ['MUG-STN-SAG', 'B0LOMUGSAG', 'Linden & Oak Tazza in gres, salvia', true, 22.5, 'AMAZON_EU', 3],
    [
      'OIL-EV-500',
      'B0KGOILEV5',
      'Kalamata Grove Olio extravergine 500 ml',
      true,
      17.9,
      'DEFAULT',
      2,
    ],
  ],
  [PL]: [],
};

const ISSUES = {
  'HNY-WF-250': [{ severity: 'ERROR', message: 'The main image is missing a white background.' }],
};

function amazonOrders() {
  const r = random(11);
  const lines = [];
  let order = 0;
  for (let day = 29; day >= 0; day--) {
    for (const [marketplaceId, rows] of Object.entries(AMAZON)) {
      for (const [sku, , , buyable, price, channel, weekly] of rows) {
        if (!buyable || !weekly || r() > weekly / 7) continue;
        order++;
        const quantity = r() < 0.15 ? 2 : 1;
        lines.push({
          orderId: `306-${String(4417000 + order * 37).padStart(7, '0')}-${String(1000000 + order * 7919).slice(-7)}`,
          orderedAt: daysAgo(day + r() * 0.9),
          day,
          marketplaceId,
          fulfilledBy: channel === 'AMAZON_EU' ? 'Amazon' : 'Merchant',
          itemId: String(50000 + order),
          sku,
          quantity,
          total: price * quantity,
          shipping: channel === 'DEFAULT' ? 4.9 : 0,
        });
      }
    }
  }
  return lines;
}

const ORDERS = amazonOrders();

export const amazon = {
  searchListings: async (_seller, marketplaceId) => {
    const rows = AMAZON[marketplaceId] ?? [];
    return {
      total: rows.length,
      nextToken: null,
      items: rows.map(([sku, asin, title, buyable, price, channel]) => ({
        sku,
        asin,
        title,
        statuses: buyable ? ['BUYABLE', 'DISCOVERABLE'] : ['DISCOVERABLE'],
        price: money(price),
        currency: marketplaceId === PL ? 'PLN' : 'EUR',
        createdDate: null,
        productType: 'HOME',
        condition: 'new_new',
        fulfillmentChannels: [channel],
        quantity: channel === 'DEFAULT' ? 12 : null,
        shippingTemplateId: channel === 'DEFAULT' ? TEMPLATES[marketplaceId] : null,
        issues: ISSUES[sku] ?? [],
        image: null,
      })),
    };
  },
  getReportDocument: async () =>
    [
      'amazon-order-id\tpurchase-date\torder-status\tfulfillment-channel\tsales-channel\torder-item-id\tsku\tquantity\tcurrency\titem-price\titem-tax\tshipping-price',
      ...ORDERS.map((o) =>
        [
          o.orderId,
          o.orderedAt,
          o.day < 1 ? 'Unshipped' : 'Shipped',
          o.fulfilledBy,
          NAMES[o.marketplaceId],
          o.itemId,
          o.sku,
          o.quantity,
          'EUR',
          money(o.total),
          '',
          money(o.shipping),
        ].join('\t'),
      ),
    ].join('\n'),
  listTransactions: async () => ({
    nextToken: null,
    // Amazon posts a shipment's money a day or so after it ships; a few buyers sent theirs back.
    transactions: [...shipments(), ...refunds()],
  }),
};

function shipments() {
  return ORDERS.filter((o) => o.day >= 2).map((o, i) => ({
    transactionId: `demo-tx-${i}`,
    transactionType: 'Shipment',
    transactionStatus: 'RELEASED',
    description: null,
    postedDate: daysAgo(o.day - 1),
    marketplaceId: o.marketplaceId,
    relatedIdentifiers: [{ name: 'ORDER_ID', value: o.orderId }],
    totalAmount: null,
    items: [
      {
        description: null,
        sku: o.sku,
        quantity: o.quantity,
        totalAmount: null,
        breakdowns: [
          {
            type: 'Sales',
            amount: null,
            breakdowns: [
              {
                type: 'Principal',
                amount: { currency: 'EUR', amount: money(o.total) },
                breakdowns: [],
              },
            ],
          },
          {
            type: 'Expenses',
            amount: null,
            breakdowns: [
              {
                type: 'Commission',
                amount: { currency: 'EUR', amount: money(-o.total * 0.15) },
                breakdowns: [],
              },
              {
                type: 'FBAPerUnitFulfillmentFee',
                amount: {
                  currency: 'EUR',
                  amount: money(o.fulfilledBy === 'Amazon' ? -3.35 * o.quantity : 0),
                },
                breakdowns: [],
              },
            ],
          },
        ],
      },
    ],
    breakdowns: [],
  }));
}

function refunds() {
  return ORDERS.filter((o) => o.day >= 6)
    .filter((_, i) => i % 23 === 5)
    .map((o, i) => ({
      transactionId: `demo-refund-${i}`,
      transactionType: 'Refund',
      transactionStatus: 'RELEASED',
      description: null,
      postedDate: daysAgo(o.day - 4),
      marketplaceId: o.marketplaceId,
      relatedIdentifiers: [{ name: 'ORDER_ID', value: o.orderId }],
      totalAmount: null,
      items: [
        {
          description: null,
          sku: o.sku,
          quantity: o.quantity,
          totalAmount: null,
          breakdowns: [
            {
              type: 'Sales',
              amount: null,
              breakdowns: [
                {
                  type: 'Principal',
                  amount: { currency: 'EUR', amount: money(-o.total) },
                  breakdowns: [],
                },
              ],
            },
            {
              type: 'Expenses',
              amount: null,
              breakdowns: [
                {
                  type: 'Commission',
                  amount: { currency: 'EUR', amount: money(o.total * 0.12) },
                  breakdowns: [],
                },
              ],
            },
          ],
        },
      ],
      breakdowns: [],
    }));
}
