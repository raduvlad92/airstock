/**
 * The end-to-end test server (plan N0): the real Worker app on Node, against a fresh PostgreSQL
 * database, serving the built dashboard from apps/worker/public. Sign-in is the one stand-in: a
 * test-only route seals a session for a new user, because the real flow needs WorkOS.
 *
 * Audit events are ingested right away, as the queue consumer would, so a test can read them.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type AmazonApi,
  AmazonApiError,
  type AmazonConfig,
  applyListingChanges,
} from '@airstock/amazon';
import {
  AMAZON_LISTING_TOPIC,
  type AuditEvent,
  CHANNEL_REFRESH_TOPIC,
  type Channel,
  dispatchOutbox,
  ensureUser,
  execute,
  handleWebhookOutbox,
  ingestAuditEvents,
  ops,
  REPORT_EXPORT_TOPIC,
  reconcileShop,
  runExportJob,
  runImportJob,
  runReportExportJob,
  saveFinanceLines,
  saveListings,
  saveSales,
  sessionCaller,
  shopifyConnectorCaller,
  uuidv7,
  WebhookSecretCipher,
} from '@airstock/core';
import { PgDatabase, poolSource } from '@airstock/db';
import { migrate } from '@airstock/db/migrate';
import { TokenCipher } from '@airstock/shopify';
import pg from 'pg';
import { prepareAppRole } from '../../../test/cluster-roles.ts';
import { createApp } from '../../worker/src/app.ts';
import { runChannelRefresh } from '../../worker/src/channels.ts';
import { memoryMediaStore, nodeHasher } from '../../worker/src/media-memory.ts';
import {
  cookie,
  nowSeconds,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  seal,
} from '../../worker/src/session.ts';
import { type WorkosClient, WorkosError } from '../../worker/src/workos.ts';

export const PORT = Number(process.env.E2E_PORT ?? 4173);
const ORIGIN = `http://localhost:${PORT}`;
const PUBLIC_DIR = fileURLToPath(new URL('../../worker/public', import.meta.url));
const SESSION_SECRET = 'e2e-session-secret-0123456789abcdef';

const admin =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/postgres';
export const E2E_DB = e2eDatabaseName();
const ownerUrl = new URL(admin);
ownerUrl.pathname = `/${E2E_DB}`;
const appUrl = new URL(ownerUrl);
appUrl.username = 'airstock_app';
appUrl.password = 'airstock_app';

/** One database per checkout, so end-to-end runs in several worktrees do not collide. */
export function e2eDatabaseName(): string {
  return (
    process.env.E2E_DB_NAME ??
    `airstock_e2e_${createHash('sha256').update(process.cwd()).digest('hex').slice(0, 8)}`
  );
}

async function prepareDatabase() {
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  await client.query(`drop database if exists ${E2E_DB} with (force)`);
  await client.query(`create database ${E2E_DB}`);
  await client.end();
  await prepareAppRole(admin, ownerUrl.toString());
  await migrate(ownerUrl.toString());
}

const workos: WorkosClient = {
  authorizeUrl: () => `${ORIGIN}/auth/login`,
  authenticateWithCode: async () => {
    throw new WorkosError(400, 'not_in_e2e');
  },
  sendMagicCode: async () => {},
  authenticateWithMagicCode: async () => {
    throw new WorkosError(400, 'not_in_e2e');
  },
  authenticateWithEmailVerification: async () => {
    throw new WorkosError(400, 'not_in_e2e');
  },
  completeConnect: async () => {
    throw new WorkosError(400, 'not_in_e2e');
  },
};

await prepareDatabase();
const db = new PgDatabase(poolSource(appUrl.toString(), 20));
const audit = {
  async send(events: AuditEvent[]) {
    await ingestAuditEvents(db, events);
  },
};
// R2 and the jobs queue, in memory: imports and exports run right after the request commits.
const stored = new Map<string, string>();
const files = {
  put: async (key: string, body: string) => {
    stored.set(key, body);
  },
  list: async (prefix: string) => [...stored.keys()].filter((k) => k.startsWith(prefix)),
  get: async (key: string) => stored.get(key) ?? null,
  delete: async (key: string) => {
    stored.delete(key);
  },
};
const jobDeps = { db, audit, files: { get: files.get, put: files.put, delete: files.delete } };
// Webhooks: deliveries go to an in-memory endpoint that answers 200 (GET /__e2e/webhooks lists
// what it received), so a test can create a webhook and send a test without the internet.
const webhookCipher = await WebhookSecretCipher.fromBase64(
  'e2e',
  Buffer.alloc(32, 7).toString('base64'),
);
const webhookRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
const webhookDeps = {
  db,
  cipher: webhookCipher,
  fetch: async (url: string, init: RequestInit) => {
    webhookRequests.push({
      url,
      headers: init.headers as Record<string, string>,
      body: String(init.body),
    });
    return new Response('ok', { status: 200 });
  },
  schedule: async () => {},
};
// Amazon (ADR 0039, ADR 0040): one seller account, connected with its own app. Amazon accepts
// the client secret "e2e-secret" and the refresh token "Atzr|e2e"; the account sells on
// Amazon.de, .fr, .it, and .pl, with shipping templates per marketplace, fees, and a refund.
const AMAZON_DE = 'A1PA6795UKMFR9';
const AMAZON_FR = 'A13V1IB3VIYZZH';
const AMAZON_IT = 'APJ6JRA9NG5V4';
const AMAZON_PL = 'A1C3SOZRARQ6R3';
const amazonRefused = () =>
  new AmazonApiError('Amazon refused the access. Connect the account again.', 400, false, true);
const e2eListings: Record<string, Array<[string, string, string, boolean, string, string]>> = {
  [AMAZON_DE]: [
    ['E2E-SHIRT', 'B0E2ESHIRT', 'Linen shirt', true, '42.00', 'DEFAULT'],
    ['E2E-MUG', 'B0E2EMUG01', 'Clay mug', false, '12.00', 'DEFAULT'],
    ['AMZ-BUNDLE', 'B0E2EBUNDL', 'Gift bundle', true, '59.00', 'AMAZON_EU'],
  ],
  [AMAZON_FR]: [['E2E-SHIRT', 'B0E2ESHIRT', 'Chemise en lin', true, '44.00', 'DEFAULT']],
  [AMAZON_IT]: [],
  [AMAZON_PL]: [],
};
const e2eTemplates: Record<string, Array<{ id: string; name: string }>> = {
  [AMAZON_DE]: [
    { id: 'legacy-template-id', name: 'Standardvorlage Amazon' },
    { id: 'de-express', name: 'DHL Express' },
  ],
  [AMAZON_FR]: [{ id: 'fr-standard', name: 'Colissimo' }],
  [AMAZON_IT]: [{ id: 'it-standard', name: 'Poste Italiane' }],
  [AMAZON_PL]: [{ id: 'pl-standard', name: 'InPost' }],
};
const e2eAmazonState = {
  /** Offers listed from Airstock: marketplace/SKU → price. */
  offers: new Map<string, string>(),
  prices: new Map<string, string>(),
};
const daysAgoIso = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const e2eSeller: AmazonApi = {
  marketplaceParticipations: async () =>
    [
      [AMAZON_DE, 'Amazon.de', 'DE', 'EUR'],
      [AMAZON_FR, 'Amazon.fr', 'FR', 'EUR'],
      [AMAZON_IT, 'Amazon.it', 'IT', 'EUR'],
      [AMAZON_PL, 'Amazon.pl', 'PL', 'PLN'],
    ].map(([id, name, countryCode, currency]) => ({
      id: id!,
      name: name!,
      countryCode: countryCode!,
      currency: currency!,
      participating: true,
    })),
  searchListings: async (_seller, marketplaceId) => {
    const rows = [...(e2eListings[marketplaceId] ?? [])];
    for (const [key, price] of e2eAmazonState.offers) {
      const [mp, sku] = key.split('/');
      if (mp === marketplaceId && !rows.some((r) => r[0] === sku)) {
        rows.push([sku!, 'B0E2ESHIRT', 'Linen shirt', true, price, 'DEFAULT']);
      }
    }
    return {
      total: rows.length,
      nextToken: null,
      items: rows.map(([sku, asin, title, buyable, price, channel]) => ({
        sku,
        asin,
        title,
        statuses: buyable ? ['BUYABLE', 'DISCOVERABLE'] : ['DISCOVERABLE'],
        price: e2eAmazonState.prices.get(`${marketplaceId}/${sku}`) ?? price,
        currency: marketplaceId === AMAZON_PL ? 'PLN' : 'EUR',
        createdDate: null,
        productType: 'SHIRT',
        condition: 'new_new',
        fulfillmentChannels: [channel],
        quantity: channel === 'DEFAULT' ? 7 : null,
        shippingTemplateId:
          channel === 'DEFAULT' ? (e2eTemplates[marketplaceId]?.[0]?.id ?? null) : null,
        issues:
          sku === 'E2E-MUG'
            ? [{ severity: 'ERROR', message: 'The main image is missing a white background.' }]
            : [],
        image: null,
      })),
    };
  },
  createReport: async () => 'e2e-report',
  getReport: async () => ({ status: 'DONE', documentId: 'e2e-doc' }),
  getReportDocument: async () =>
    [
      'amazon-order-id\tpurchase-date\torder-status\tfulfillment-channel\tsales-channel\torder-item-id\tsku\tquantity\tcurrency\titem-price\titem-tax\tshipping-price',
      `302-1\t${daysAgoIso(1)}\tShipped\tMerchant\tAmazon.de\t1\tE2E-SHIRT\t3\tEUR\t126.00\t\t4.90`,
      `302-2\t${daysAgoIso(2)}\tShipped\tAmazon\tAmazon.de\t2\tAMZ-BUNDLE\t1\tEUR\t59.00\t\t0`,
      `302-3\t${daysAgoIso(3)}\tShipped\tMerchant\tAmazon.fr\t3\tE2E-SHIRT\t1\tEUR\t44.00\t\t0`,
    ].join('\n'),
  patchListing: async (_seller, sku, marketplaceId, body) => {
    const offer = body.patches.find((p) => p.path === '/attributes/purchasable_offer');
    const price = (
      offer?.value as Array<{ our_price: Array<{ schedule: Array<{ value_with_tax: number }> }> }>
    )?.[0]?.our_price[0]?.schedule[0]?.value_with_tax;
    if (price !== undefined && price > 1000) {
      return {
        status: 'INVALID',
        submissionId: 'e2e-invalid',
        issues: [
          {
            code: '90220',
            severity: 'ERROR',
            message: 'The price is outside the allowed range for this product.',
          },
        ],
      };
    }
    if (price !== undefined) e2eAmazonState.prices.set(`${marketplaceId}/${sku}`, price.toFixed(2));
    return { status: 'ACCEPTED', submissionId: `e2e-${Date.now()}`, issues: [] };
  },
  putListing: async (_seller, sku, marketplaceId, body) => {
    const attributes = body.attributes as {
      purchasable_offer: Array<{
        our_price: Array<{ schedule: Array<{ value_with_tax: number }> }>;
      }>;
    };
    const price = attributes.purchasable_offer[0]?.our_price[0]?.schedule[0]?.value_with_tax ?? 0;
    e2eAmazonState.offers.set(`${marketplaceId}/${sku}`, price.toFixed(2));
    return { status: 'ACCEPTED', submissionId: `e2e-${Date.now()}`, issues: [] };
  },
  shippingTemplates: async (_seller, marketplaceId) => e2eTemplates[marketplaceId] ?? [],
  feeEstimates: async (requests) =>
    requests.map((r) => ({
      marketplaceId: r.marketplaceId,
      sku: r.sku,
      ok: true,
      total: {
        currency: r.currency,
        amount: (Number(r.price) * 0.15 + (r.amazonFulfilled ? 3.2 : 0)).toFixed(2),
      },
      fees: [
        {
          type: 'ReferralFee',
          amount: { currency: r.currency, amount: (Number(r.price) * 0.15).toFixed(2) },
        },
      ],
      error: null,
    })),
  listTransactions: async () => ({
    nextToken: null,
    transactions: [
      ['302-1', 'E2E-SHIRT', 3, 'Shipment', '-18.90', '0', 1],
      ['302-2', 'AMZ-BUNDLE', 1, 'Shipment', '-8.85', '-3.20', 2],
      ['302-1', 'E2E-SHIRT', 1, 'Refund', '2.52', '0', 1],
    ].map(([orderId, sku, quantity, type, commission, fba, days], i) => ({
      transactionId: `e2e-tx-${i}`,
      transactionType: type as string,
      transactionStatus: 'RELEASED',
      description: null,
      postedDate: daysAgoIso((days as number) - 0.5),
      marketplaceId: AMAZON_DE,
      relatedIdentifiers: [{ name: 'ORDER_ID', value: orderId as string }],
      totalAmount: null,
      items: [
        {
          description: null,
          sku: sku as string,
          quantity: quantity as number,
          totalAmount: null,
          breakdowns: [
            {
              type: 'Sales',
              amount: null,
              breakdowns: [
                {
                  type: 'Principal',
                  amount: { currency: 'EUR', amount: type === 'Refund' ? '-42.00' : '126.00' },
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
                  amount: { currency: 'EUR', amount: commission as string },
                  breakdowns: [],
                },
                {
                  type: 'FBAPerUnitFulfillmentFee',
                  amount: { currency: 'EUR', amount: fba as string },
                  breakdowns: [],
                },
              ],
            },
          ],
        },
      ],
      breakdowns: [],
    })),
  }),
};
/**
 * Demo channel data for the home page's screenshots (apps/web/home-shots/demo-channels.mjs):
 * E2E_DEMO_CHANNELS names a module whose Shopify store and Amazon account replace the test data
 * above. The tests never set it.
 */
interface DemoChannels {
  shopify: {
    domain: string;
    listings: Parameters<typeof saveListings>[3];
    sales: Parameters<typeof saveSales>[3];
    fees: Parameters<typeof saveFinanceLines>[3];
  };
  amazon: Partial<AmazonApi>;
}
const demoChannels = process.env.E2E_DEMO_CHANNELS
  ? ((await import(pathToFileURL(resolve(process.env.E2E_DEMO_CHANNELS)).href)) as DemoChannels)
  : null;
if (demoChannels) Object.assign(e2eSeller, demoChannels.amazon);

const amazon: AmazonConfig = {
  cipher: await TokenCipher.fromBase64('a1', Buffer.alloc(32, 9).toString('base64')),
  app: null,
  lwa: (_clientId, clientSecret) => ({
    exchangeCode: async () => {
      throw amazonRefused();
    },
    refresh: async (refreshToken) => {
      if (clientSecret !== 'e2e-secret' || refreshToken !== 'Atzr|e2e') throw amazonRefused();
      return { accessToken: 'Atza|e2e', refreshToken: null, expiresIn: 3600 };
    },
  }),
  api: ({ auth, refreshToken }) => {
    const authed =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        await auth.refresh(refreshToken);
        return fn(...args);
      };
    return {
      marketplaceParticipations: authed(e2eSeller.marketplaceParticipations),
      searchListings: authed(e2eSeller.searchListings),
      createReport: authed(e2eSeller.createReport),
      getReport: authed(e2eSeller.getReport),
      getReportDocument: authed(e2eSeller.getReportDocument),
      patchListing: authed(e2eSeller.patchListing),
      putListing: authed(e2eSeller.putListing),
      shippingTemplates: authed(e2eSeller.shippingTemplates),
      feeEstimates: authed(e2eSeller.feeEstimates),
      listTransactions: authed(e2eSeller.listTransactions),
    };
  },
};
const logger = {
  error: (message: string, data?: object) => console.error(message, data),
  info: () => {},
};

const app = createApp({
  database: () => ({ transaction: (ctx, fn) => db.transaction(ctx, fn), close: async () => {} }),
  audit,
  files,
  dispatch: (handle) =>
    dispatchOutbox(handle, async (messages) => {
      for (const m of messages) {
        const payload = m.payload as { importId?: string; exportId?: string };
        if (m.topic === 'catalog.import.run' && payload.importId) {
          while ((await runImportJob(jobDeps, m.shopId, payload.importId)) === 'more') {}
        }
        if (m.topic === 'catalog.export.run' && payload.exportId)
          await runExportJob(jobDeps, m.shopId, payload.exportId);
        if (m.topic === REPORT_EXPORT_TOPIC && payload.exportId)
          await runReportExportJob(jobDeps, m.shopId, payload.exportId);
        // Amazon reads run to the end at once (there is no Shopify store to read here).
        const refresh = m.payload as { channel?: Channel; connectionId?: string };
        if (m.topic === CHANNEL_REFRESH_TOPIC && refresh.channel === 'amazon') {
          const deps = { db, logger, shopify: null, amazon: { db, audit, logger, amazon } };
          for (let i = 0; i < 10; i++) {
            const delay = await runChannelRefresh(deps, m.shopId, 'amazon', refresh.connectionId!);
            if (delay === null) break;
          }
        }
        if (m.topic === AMAZON_LISTING_TOPIC) {
          const p = m.payload as { connectionId: string; changeIds: string[] };
          const deps = { db, audit, logger, amazon };
          for (let i = 0; i < 5; i++) {
            if ((await applyListingChanges(deps, m.shopId, p.connectionId, p.changeIds)) === null)
              break;
          }
        }
        await handleWebhookOutbox(webhookDeps, m);
      }
    }),
  webhookSecrets: webhookCipher,
  // Purchase order PDFs read the label fonts, as the Worker does through its ASSETS binding.
  fonts: async (file) => new Uint8Array(await readFile(join(PUBLIC_DIR, 'assets', 'fonts', file))),
  mcp: null,
  web: {
    publicUrl: ORIGIN,
    sessionSecret: SESSION_SECRET,
    workos,
    authkitOrigin: ORIGIN,
    grantClaim: 'urn:airstock:grant',
  },
  // R2 and DigestStream exist only in Workers; uploads go to memory here (ADR 0015).
  media: {
    store: memoryMediaStore(),
    hasher: nodeHasher,
    signingKey: 'e2e-media-signing-key-0123456789',
    publicUrl: ORIGIN,
  },
  amazon,
  logger,
});

async function stockDrift(shopId: string): Promise<void> {
  const owner = new pg.Client({ connectionString: ownerUrl.toString() });
  await owner.connect();
  try {
    const { rows } = await owner.query<{ user_id: string; location_id: string }>(
      `select m.user_id, (select l.id from locations l where l.shop_id = m.shop_id
         and l.kind = 'storage' order by l.created_at limit 1) as location_id
       from memberships m where m.shop_id = $1 and m.role = 'owner' limit 1`,
      [shopId],
    );
    const caller = sessionCaller(rows[0]!.user_id);
    const run = (op: Parameters<typeof execute>[1], input: unknown) =>
      execute({ db, audit }, op, { caller, shopId, input, idempotencyKey: uuidv7() });
    const created = await run(ops.createItem, { name: 'Drifted lamp', sku: 'DRIFT-1' });
    const { variantId } = created.result as { variantId: string };
    await run(ops.receiveStock, { variantId, locationId: rows[0]!.location_id, quantity: '10' });
    await owner.query(
      'update inventory_positions set on_hand = on_hand + 3 where shop_id = $1 and variant_id = $2',
      [shopId, variantId],
    );
  } finally {
    await owner.end();
  }
}

/**
 * An order no stock covers (D6): only a connector records a shortage, as the Shopify order sync
 * does, so this reserves through the Shopify connector's caller with `allowShortage`.
 */
async function shortageOrder(url: URL): Promise<unknown> {
  const shopId = url.searchParams.get('shopId') ?? '';
  const owner = new pg.Client({ connectionString: ownerUrl.toString() });
  await owner.connect();
  try {
    const { rows } = await owner.query<{ id: string }>(
      `select id from memberships where shop_id = $1 and role = 'owner' limit 1`,
      [shopId],
    );
    const caller = shopifyConnectorCaller(shopId, uuidv7(), rows[0]!.id);
    const done = await execute({ db, audit }, ops.reserveStock, {
      caller,
      shopId,
      input: {
        variantId: url.searchParams.get('variantId'),
        quantity: url.searchParams.get('quantity'),
        allowShortage: true,
        purpose: 'external_order',
        externalRef: url.searchParams.get('externalRef'),
      },
      idempotencyKey: uuidv7(),
    });
    return done.result;
  } finally {
    await owner.end();
  }
}

/**
 * Sales channels (ADR 0039): a Shopify store as its last read left it, without Shopify. E2E-SHIRT
 * is on sale at 39.00, E2E-SCARF is not on the online store, one listing matches no Airstock SKU,
 * and two shirts sold yesterday.
 */
async function shopifyChannel(shopId: string): Promise<unknown> {
  const owner = new pg.Client({ connectionString: ownerUrl.toString() });
  await owner.connect();
  const connectionId = uuidv7();
  const domain = demoChannels?.shopify.domain ?? `e2e-${connectionId.slice(-8)}.myshopify.com`;
  try {
    const { rows } = await owner.query<{ id: string }>(
      `select id from memberships where shop_id = $1 and role = 'owner' limit 1`,
      [shopId],
    );
    await owner.query(
      `insert into shopify_connections (shop_id, id, shop_domain, scopes, token_key_id,
         installed_by_membership_id)
       values ($1, $2, $3, $4, 'k1', $5)`,
      [shopId, connectionId, domain, ['read_products', 'read_orders'], rows[0]!.id],
    );
    await owner.query(
      `insert into channel_refreshes (shop_id, channel, connection_id, status, finished_at)
       values ($1, 'shopify', $2, 'done', now())`,
      [shopId, connectionId],
    );
  } finally {
    await owner.end();
  }
  const now = new Date();
  const url = (handle: string) =>
    `https://${domain.replace('.myshopify.com', '')}.example/products/${handle}`;
  await db.transaction({ shopId, userId: null }, async (tx) => {
    await saveListings(
      tx,
      'shopify',
      connectionId,
      demoChannels?.shopify.listings ?? [
        {
          externalId: '101',
          sku: 'E2E-SHIRT',
          title: 'Linen shirt',
          status: 'active',
          price: '39.00',
          compareAtPrice: '49.00',
          currency: 'EUR',
          url: url('linen-shirt'),
        },
        {
          externalId: '102',
          sku: 'E2E-SCARF',
          title: 'Wool scarf',
          status: 'inactive',
          price: '25.00',
          currency: 'EUR',
        },
        {
          externalId: '103',
          sku: 'GIFT-CARD',
          title: 'Gift card',
          status: 'active',
          price: '50.00',
          currency: 'EUR',
          url: url('gift-card'),
        },
      ],
      now,
    );
    await saveSales(
      tx,
      'shopify',
      connectionId,
      demoChannels?.shopify.sales ?? [
        {
          externalLineId: '9001',
          externalOrderId: '5001',
          listingExternalId: '101',
          sku: 'E2E-SHIRT',
          orderedAt: new Date(Date.now() - 86_400_000).toISOString(),
          quantity: 2,
          amount: '70.00',
          currency: 'EUR',
          cancelled: false,
        },
      ],
      now,
    );
    if (demoChannels) {
      await saveFinanceLines(tx, 'shopify', connectionId, demoChannels.shopify.fees, now);
    }
  });
  return { connectionId, domain };
}

const TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.html': 'text/html',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', ORIGIN);
    // Static assets win, as Workers static assets do.
    const file = normalize(join(PUBLIC_DIR, decodeURIComponent(url.pathname)));
    if (file.startsWith(PUBLIC_DIR) && existsSync(file) && statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      createReadStream(file).pipe(res);
      return;
    }
    if (url.pathname === '/__e2e/webhooks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(webhookRequests));
      return;
    }
    // The stock check (D18): `drift` adds an item with stock and corrupts its balance through the
    // owner connection, as a bug would; both actions then run the scheduled check for the shop.
    if (url.pathname === '/__e2e/stock-check') {
      const shopId = url.searchParams.get('shopId') ?? '';
      if (url.searchParams.get('action') === 'drift') await stockDrift(shopId);
      const result = await reconcileShop(db, shopId, 'scheduled');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === '/__e2e/shortage') {
      const result = await shortageOrder(url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === '/__e2e/shopify-channel') {
      const result = await shopifyChannel(url.searchParams.get('shopId') ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === '/__e2e/login') {
      const email = url.searchParams.get('email') ?? `${uuidv7()}@example.test`;
      const wid = `user_${uuidv7()}`;
      const uid = await ensureUser(db, { providerUserId: wid, email, displayName: null });
      const value = await seal(SESSION_SECRET, 'session', {
        uid,
        wid,
        email,
        exp: nowSeconds() + SESSION_TTL_SECONDS,
      });
      res.writeHead(303, {
        location: '/app',
        'set-cookie': cookie(SESSION_COOKIE, value, SESSION_TTL_SECONDS),
        'x-user-id': uid,
      });
      res.end();
      return;
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value);
      else if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const response = await app.fetch(
      new Request(url, {
        method: req.method,
        headers,
        body: hasBody ? await body(req) : undefined,
      }),
    );
    const out: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => {
      if (key !== 'set-cookie') out[key] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(response.status, out);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500);
    res.end('e2e server error');
  }
});

server.listen(PORT, () => console.log(`e2e server on ${ORIGIN}`));
