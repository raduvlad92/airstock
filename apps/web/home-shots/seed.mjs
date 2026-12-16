// Screenshots for the home page (apps/worker/public/assets/home), taken from the real app with a
// fictional demo shop, Linden & Oak: twelve homeware products with pictures, two warehouses,
// suppliers, stock, three low-stock alerts, and a Shopify store and Amazon.de/.fr/.it account
// with 30 days of listings, orders, fees and refunds (demo-channels.mjs).
//
// From apps/web, with PostgreSQL for the e2e server (TEST_DATABASE_URL) and `pnpm build` done:
//   E2E_PORT=4391 E2E_DEMO_CHANNELS=home-shots/demo-channels.mjs node --import tsx e2e/server.ts &
//   node home-shots/scene.mjs                         # fake camera feed: a mug with a barcode
//   node home-shots/seed.mjs 4391                     # seed, connect channels, screenshots
//   node home-shots/share.mjs                         # the 1200x630 link preview
//   node home-shots/check.mjs 4391                    # the home page at 1440 and 390 px, light and dark
// Then encode the ones the page uses (from the repo root, O=apps/web/home-shots/out,
// D=apps/worker/public/assets/home):
//   cwebp -q 82 -sharp_yuv -resize 1920 0 $O/channels.png -o $D/channels-1920.webp
//   cwebp -q 80 -sharp_yuv -resize 1000 0 $O/channels.png -o $D/channels-1000.webp
//   cwebp -q 84 -sharp_yuv -resize 600 0 $O/phone-profit.png -o $D/profit-600.webp
//   cwebp -q 84 -sharp_yuv -crop 548 32 1784 1540 -resize 1600 0 $O/channels-product.png -o $D/product-1600.webp
//   cwebp -q 84 -sharp_yuv -crop 548 32 1784 1540 -resize 900 0 $O/channels-product.png -o $D/product-900.webp
//   cwebp -q 84 -resize 600 0 $O/phone-camera.png -o $D/scan-600.webp
// Usage: node home-shots/seed.mjs <port> [outDir] [seed|channels|shots|all]; ONLY=channels,grid
// limits the shots. The server must start with E2E_DEMO_CHANNELS for the channel data.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const port = process.argv[2] ?? '4391';
const out = process.argv[3] ?? 'home-shots/out';
const mode = process.argv[4] ?? 'all';
const base = `http://localhost:${port}`;
mkdirSync(out, { recursive: true });
const statePath = `${out}/state.json`;

const browser = await chromium.launch();

// ---- product pictures, drawn as SVG -------------------------------------------------------------
const art = {
  mug: (c) => `<rect x="250" y="300" width="260" height="280" rx="34" fill="${c}"/>
    <path d="M510 360 q110 0 110 100 q0 100 -110 100" fill="none" stroke="${c}" stroke-width="38"/>
    <ellipse cx="380" cy="300" rx="130" ry="26" fill="#000" opacity=".18"/>
    <rect x="250" y="300" width="70" height="280" rx="30" fill="#fff" opacity=".12"/>`,
  towel: (c) => `<rect x="250" y="190" width="300" height="430" rx="14" fill="${c}"/>
    <rect x="250" y="250" width="300" height="22" fill="#fff" opacity=".55"/>
    <rect x="250" y="290" width="300" height="10" fill="#fff" opacity=".45"/>
    <rect x="250" y="540" width="300" height="10" fill="#fff" opacity=".45"/>
    <rect x="250" y="560" width="300" height="22" fill="#fff" opacity=".55"/>
    <path d="M380 190 q20 -60 40 0" fill="none" stroke="#6b5a44" stroke-width="10"/>`,
  board: (c) => `<rect x="180" y="300" width="400" height="230" rx="60" fill="${c}"/>
    <rect x="560" y="385" width="120" height="60" rx="30" fill="${c}"/>
    <circle cx="650" cy="415" r="14" fill="#efe9df"/>
    <path d="M220 360 q150 -20 320 10 M215 420 q160 -10 330 12 M225 480 q140 -12 300 8" stroke="#000" stroke-opacity=".12" stroke-width="6" fill="none"/>`,
  candle: (c) => `<rect x="270" y="290" width="260" height="300" rx="28" fill="${c}"/>
    <rect x="270" y="380" width="260" height="120" fill="#fbf8f2"/>
    <text x="400" y="452" text-anchor="middle" font-family="Georgia,serif" font-size="34" fill="#3d3a35">FIG &amp; CEDAR</text>
    <rect x="395" y="230" width="10" height="60" fill="#3d3a35"/>
    <path d="M400 150 q30 45 0 80 q-30 -35 0 -80" fill="#f3b54a"/>`,
  bottle: (c) => `<rect x="345" y="140" width="110" height="80" rx="10" fill="#2f2b27"/>
    <path d="M330 220 h140 v60 q70 30 70 110 v210 q0 30 -30 30 h-220 q-30 0 -30 -30 v-210 q0 -80 70 -110 z" fill="${c}"/>
    <rect x="290" y="420" width="220" height="140" rx="8" fill="#fbf8f2"/>
    <text x="400" y="480" text-anchor="middle" font-family="Georgia,serif" font-size="30" fill="#3d3a35">EXTRA VIRGIN</text>
    <text x="400" y="520" text-anchor="middle" font-family="Georgia,serif" font-size="22" fill="#6b6862">500 ml</text>`,
  bag: (c) => `<path d="M270 230 h260 l30 380 h-320 z" fill="${c}"/>
    <path d="M270 230 l20 -40 h220 l20 40 z" fill="#000" opacity=".2"/>
    <circle cx="400" cy="420" r="70" fill="#fbf8f2"/>
    <ellipse cx="400" cy="420" rx="22" ry="34" fill="#5a3b26"/>
    <path d="M400 388 q-12 32 0 64" stroke="#fbf8f2" stroke-width="5" fill="none"/>`,
  jar: (c) => `<rect x="300" y="230" width="200" height="60" rx="12" fill="#2f2b27"/>
    <rect x="280" y="290" width="240" height="300" rx="40" fill="${c}"/>
    <rect x="300" y="390" width="200" height="110" rx="8" fill="#fbf8f2"/>
    <text x="400" y="455" text-anchor="middle" font-family="Georgia,serif" font-size="30" fill="#3d3a35">HONEY</text>
    <rect x="290" y="300" width="40" height="270" rx="20" fill="#fff" opacity=".25"/>`,
  bowl: (c) => `<path d="M200 380 h400 q0 210 -200 210 q-200 0 -200 -210 z" fill="${c}"/>
    <ellipse cx="400" cy="380" rx="200" ry="40" fill="#000" opacity=".15"/>
    <rect x="330" y="580" width="140" height="22" rx="10" fill="${c}"/>`,
  planter: (c) => `<path d="M290 360 h220 l-25 230 h-170 z" fill="${c}"/>
    <rect x="270" y="340" width="260" height="44" rx="10" fill="${c}"/>
    <path d="M400 340 q-10 -120 -110 -150 q80 -10 110 120 q20 -140 120 -150 q-90 50 -100 180 z" fill="#4f7a5a"/>
    <path d="M400 340 q40 -90 140 -90 q-80 40 -130 100 z" fill="#3f6a4a"/>`,
  throw: (c) => `<rect x="190" y="250" width="420" height="300" rx="24" fill="${c}"/>
    <path d="M190 330 h420 M190 410 h420 M190 490 h420" stroke="#fff" stroke-opacity=".35" stroke-width="14"/>
    <path d="M290 250 v300 M400 250 v300 M510 250 v300" stroke="#000" stroke-opacity=".1" stroke-width="14"/>
    <path d="M200 550 v30 M230 550 v30 M260 550 v30 M290 550 v30 M320 550 v30 M350 550 v30 M380 550 v30 M410 550 v30 M440 550 v30 M470 550 v30 M500 550 v30 M530 550 v30 M560 550 v30 M590 550 v30" stroke="${c}" stroke-width="8"/>`,
  carafe: (
    c,
  ) => `<path d="M360 170 h80 v120 q110 60 110 190 q0 120 -150 120 q-150 0 -150 -120 q0 -130 110 -190 z" fill="${c}" opacity=".55"/>
    <path d="M260 470 q0 130 140 130 q140 0 140 -130 z" fill="#c9a26a" opacity=".55"/>
    <rect x="350" y="160" width="100" height="22" rx="10" fill="${c}"/>`,
  box: (c) => `<rect x="220" y="320" width="360" height="270" rx="10" fill="${c}"/>
    <rect x="200" y="280" width="400" height="70" rx="10" fill="${c}"/><rect x="200" y="280" width="400" height="70" rx="10" fill="#000" opacity=".12"/>
    <rect x="375" y="280" width="50" height="310" fill="#c0563b"/>
    <path d="M400 280 q-80 -90 -120 -40 q-20 40 120 40 q140 0 120 -40 q-40 -50 -120 40" fill="none" stroke="#c0563b" stroke-width="20"/>`,
};

function picture(kind, color, bg) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800">
    <rect width="800" height="800" fill="${bg}"/>
    <ellipse cx="400" cy="640" rx="250" ry="34" fill="#000" opacity=".08"/>
    ${art[kind](color)}</svg>`;
  return svg;
}

function ean13(n) {
  const body = `20${String(n).padStart(10, '0')}`;
  const sum = [...body].reduce((t, d, i) => t + Number(d) * (i % 2 ? 3 : 1), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

// ---- the catalog --------------------------------------------------------------------------------
const P = (o) => o;
const products = [
  P({
    key: 'mug',
    name: 'Stoneware mug',
    sku: 'MUG-STN',
    price: '18.00',
    family: 'Kitchen',
    tags: ['ceramics', 'bestseller'],
    kind: 'mug',
    color: '#8fa98b',
    bg: '#ece6da',
    variants: { name: 'Glaze', values: ['Sage', 'Sand', 'Charcoal'], pattern: 'MUG-STN-{glaze}' },
    variantColors: ['#8fa98b', '#d6bf98', '#4b4b49'],
    barcode: ean13(4021),
    cost: '6.40',
  }),
  P({
    key: 'bowl',
    name: 'Hand-thrown bowl',
    sku: 'BWL-HT',
    price: '32.00',
    family: 'Kitchen',
    tags: ['ceramics'],
    kind: 'bowl',
    color: '#c98f6b',
    bg: '#efe7dc',
    cost: '11.80',
  }),
  P({
    key: 'towel',
    name: 'Linen tea towel',
    sku: 'TWL-LIN',
    price: '14.00',
    family: 'Textiles',
    tags: ['linen'],
    kind: 'towel',
    color: '#c26a4a',
    bg: '#f0ebe3',
    variants: { name: 'Colour', values: ['Rust', 'Natural'], pattern: 'TWL-LIN-{colour}' },
    variantColors: ['#c26a4a', '#cfc2a8'],
    cost: '4.10',
  }),
  P({
    key: 'board',
    name: 'Oak serving board',
    sku: 'BRD-OAK-L',
    price: '46.00',
    family: 'Kitchen',
    tags: ['wood', 'bestseller'],
    kind: 'board',
    color: '#b98a55',
    bg: '#ece6da',
    cost: '17.50',
  }),
  P({
    key: 'candle',
    name: 'Fig & cedar candle',
    sku: 'CND-FIG',
    price: '24.00',
    family: 'Home fragrance',
    tags: ['gift'],
    kind: 'candle',
    color: '#6f7f6a',
    bg: '#eee7de',
    cost: '7.20',
  }),
  P({
    key: 'oil',
    name: 'Cold-pressed olive oil 500 ml',
    sku: 'OIL-EV-500',
    price: '16.50',
    family: 'Pantry',
    tags: ['food', 'expiry'],
    kind: 'bottle',
    color: '#7d8a3a',
    bg: '#efe9dc',
    lots: true,
    cost: '6.90',
  }),
  P({
    key: 'coffee',
    name: 'Single-origin coffee 1 kg',
    sku: 'COF-ETH-1K',
    price: '29.00',
    family: 'Pantry',
    tags: ['food', 'expiry'],
    kind: 'bag',
    color: '#3f4a44',
    bg: '#ebe5da',
    lots: true,
    cost: '13.20',
  }),
  P({
    key: 'honey',
    name: 'Wildflower honey 250 g',
    sku: 'HNY-WF-250',
    price: '11.00',
    family: 'Pantry',
    tags: ['food', 'expiry'],
    kind: 'jar',
    color: '#e0a23a',
    bg: '#f1ebe1',
    lots: true,
    cost: '4.30',
  }),
  P({
    key: 'planter',
    name: 'Ceramic planter',
    sku: 'PLT-CER-M',
    price: '38.00',
    family: 'Garden',
    tags: ['ceramics'],
    kind: 'planter',
    color: '#d8cbb8',
    bg: '#e6ece4',
    cost: '12.40',
  }),
  P({
    key: 'throw',
    name: 'Merino wool throw',
    sku: 'THR-MER',
    price: '89.00',
    family: 'Textiles',
    tags: ['wool', 'gift'],
    kind: 'throw',
    color: '#a3564a',
    bg: '#eee8df',
    cost: '38.00',
  }),
  P({
    key: 'carafe',
    name: 'Glass carafe 1 l',
    sku: 'CRF-GL-1L',
    price: '27.00',
    family: 'Kitchen',
    tags: ['glass'],
    kind: 'carafe',
    color: '#9fc0c4',
    bg: '#eaeee9',
    cost: '8.80',
  }),
  P({
    key: 'gift',
    name: 'Breakfast gift box',
    sku: 'GFT-BRK',
    price: '54.00',
    family: 'Gifts',
    tags: ['gift', 'bundle'],
    kind: 'box',
    color: '#e8dcc8',
    bg: '#efe6db',
    cost: '0',
  }),
];

async function newContext(viewport, scale, from = browser) {
  const context = await from.newContext({
    viewport,
    deviceScaleFactor: scale,
    colorScheme: 'light',
    bypassCSP: true,
  });
  if (existsSync(`${out}/cookies.json`)) {
    await context.addCookies(JSON.parse(readFileSync(`${out}/cookies.json`, 'utf8')));
  }
  return context;
}

async function api(page, path, body, method) {
  return page.evaluate(
    async ({ path, body, method }) => {
      const res = await fetch(`/api/v1${path}`, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          'x-airstock-request': '1',
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${path}: ${res.status} ${text}`);
      return text ? JSON.parse(text) : {};
    },
    { path, body, method },
  );
}

async function upload(page, shopId, productId, svg, fileName, extra) {
  await page.evaluate(
    async ({ svg, shopId, productId, fileName, extra }) => {
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      await img.decode();
      const draw = (size, type) =>
        new Promise((resolve) => {
          const c = document.createElement('canvas');
          c.width = size;
          c.height = size;
          c.getContext('2d').drawImage(img, 0, 0, size, size);
          c.toBlob(resolve, type, 0.9);
        });
      const original = await draw(1200, 'image/jpeg');
      const thumbnail = await draw(320, 'image/jpeg');
      const display = await draw(800, 'image/jpeg');
      const hash = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', await original.arrayBuffer())),
      )
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      const post = async (path, body) => {
        const res = await fetch(`/api/v1/shops/${shopId}${path}`, {
          method: 'POST',
          headers: {
            'x-airstock-request': '1',
            'content-type': 'application/json',
            'idempotency-key': crypto.randomUUID(),
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text()}`);
        return res.json();
      };
      const intent = await post('/media/uploads', {
        fileName,
        contentType: 'image/jpeg',
        size: original.size,
        sha256: hash,
        productId,
      });
      const blobs = { original, thumbnail, display };
      for (const u of intent.uploads) {
        const target = new URL(u.url, location.origin);
        const res = await fetch(`${target.pathname}${target.search}`, {
          method: 'PUT',
          headers: { 'x-airstock-request': '1', 'content-type': 'image/jpeg' },
          body: blobs[u.part],
        });
        if (!res.ok) throw new Error(`PUT ${u.part} ${res.status} ${await res.text()}`);
      }
      await post(`/media/uploads/${intent.intentId}/finalize`, { productId, ...extra });
    },
    { svg, shopId, productId, fileName, extra },
  );
}

async function seed() {
  const context = await newContext({ width: 1440, height: 900 }, 1);
  const page = await context.newPage();
  await page.goto(`${base}/__e2e/login?email=maria@lindenandoak.example`);
  await page.getByLabel('Shop name').fill('Linden & Oak');
  await page.getByRole('button', { name: 'Create shop' }).click();
  await page.getByRole('grid', { name: 'Products' }).waitFor();
  const shopId = new URL(page.url()).pathname.split('/')[3];
  writeFileSync(`${out}/cookies.json`, JSON.stringify(await context.cookies()));
  const s = (p) => `/shops/${shopId}${p}`;

  // Warehouses and shelves.
  const { warehouses } = await api(page, s('/warehouses'));
  const studio = warehouses[0].warehouseId;
  const wh = await api(page, s(`/warehouses/${studio}`));
  await api(page, s(`/warehouses/${studio}`), {
    expectedVersion: wh.warehouse.version,
    name: 'Bucharest studio',
  });
  const berlinRes = await api(page, s('/warehouses'), {
    name: 'Berlin fulfilment',
    ownership: 'third_party',
    operatorName: 'Spreehafen Logistics',
    timezone: 'Europe/Berlin',
    fulfillmentEligible: true,
  });
  const berlin =
    berlinRes.warehouse?.warehouseId ?? berlinRes.warehouseId ?? berlinRes.warehouse?.id;
  const loc = async (warehouseId, name, code) => {
    const r = await api(page, s('/locations'), {
      warehouseId,
      name,
      code,
      fulfillmentEligible: true,
    });
    return r.location?.locationId ?? r.locationId ?? r.location?.id;
  };
  const L = {
    a1: await loc(studio, 'Shelf A1', 'A1'),
    a2: await loc(studio, 'Shelf A2', 'A2'),
    b1: await loc(studio, 'Shelf B1', 'B1'),
    pantry: await loc(studio, 'Pantry rack', 'P1'),
    ber1: await loc(berlin, 'Aisle 04', 'BER-04'),
    ber2: await loc(berlin, 'Aisle 07', 'BER-07'),
  };

  // Suppliers.
  const sup = async (body) => {
    const r = await api(page, s('/suppliers'), body);
    return r.supplier.id;
  };
  const S = {
    ceramics: await sup({
      name: 'Atelier Horezu Ceramics',
      currency: 'EUR',
      leadTimeDays: 14,
      email: 'orders@horezu.example',
    }),
    pantry: await sup({
      name: 'Kalamata Grove Co-op',
      currency: 'EUR',
      leadTimeDays: 21,
      email: 'sales@kalamata.example',
    }),
    textiles: await sup({
      name: 'Baltic Linen Works',
      currency: 'EUR',
      leadTimeDays: 10,
      email: 'hello@balticlinen.example',
    }),
  };
  const supplierOf = {
    Kitchen: S.ceramics,
    Pantry: S.pantry,
    Textiles: S.textiles,
    'Home fragrance': S.textiles,
    Garden: S.ceramics,
    Gifts: S.ceramics,
  };

  for (const name of [...new Set(products.map((p) => p.family))]) {
    await api(page, s('/catalog/families'), { name });
  }

  const schema = await api(page, s('/catalog/schema'));
  const fieldId = (key) => schema.fields.find((f) => f.key === key).id;
  const brands = { Pantry: 'Kalamata Grove', Garden: 'Horezu Studio' };
  const categories = {
    Kitchen: 'Tableware',
    Textiles: 'Textiles',
    Pantry: 'Food & drink',
    'Home fragrance': 'Home fragrance',
    Garden: 'Plants',
    Gifts: 'Gift sets',
  };
  await api(page, s(`/catalog/fields/${fieldId('brand')}/options`), {
    add: ['Linden & Oak', 'Kalamata Grove', 'Horezu Studio'],
  });
  await api(page, s(`/catalog/fields/${fieldId('category')}/options`), {
    add: [...new Set(Object.values(categories))],
  });

  const variantsByKey = {};
  const productsByKey = {};
  for (const p of products) {
    const created = await api(page, s('/items'), {
      name: p.name,
      sku: p.variants ? `${p.sku}-${p.variants.values[0].toUpperCase().slice(0, 3)}` : p.sku,
      price: p.price,
      status: 'active',
      family: p.family,
      tags: p.tags,
      fields: { brand: brands[p.family] ?? 'Linden & Oak', category: categories[p.family] },
      ...(p.barcode ? { barcode: p.barcode } : {}),
      acknowledgeSimilar: true,
    });
    const productId = created.productId;
    let variantIds = [created.variantId];
    if (p.variants) {
      const g = await api(page, s(`/products/${productId}/variants/generate`), {
        options: [{ name: p.variants.name, values: p.variants.values }],
        skuPattern: p.variants.pattern,
        price: p.price,
        mode: 'create',
      });
      const detail = await api(
        page,
        s(
          `/items/detail?sku=${encodeURIComponent(created.sku ?? `${p.sku}-${p.variants.values[0].toUpperCase().slice(0, 3)}`)}`,
        ),
      ).catch(() => null);
      const vs = detail?.item?.variants;
      // In the order of the option values, matched by SKU (the API's order is not the values' order).
      if (vs) {
        variantIds = p.variants.values.map((value, i) => {
          const sku =
            i === 0 ? created.sku : p.variants.pattern.replace(/\{\w+\}/, value.toUpperCase());
          const found = vs.find((v) => v.sku === sku);
          if (!found) throw new Error(`no variant ${sku} in ${vs.map((v) => v.sku)}`);
          return found.id;
        });
      }
      console.log(p.key, 'variants', variantIds.length, Object.keys(g));
    }
    variantsByKey[p.key] = variantIds;
    productsByKey[p.key] = productId;
    if (p.lots) {
      for (const v of variantIds)
        await api(page, s(`/variants/${v}/stock-settings`), {
          trackingMode: 'lot_expiry',
          sellByMarginDays: 5,
        });
    }
    // Pictures: one for the product, and one per variant when the variants differ in colour.
    if (p.variants && p.variantColors) {
      await upload(
        page,
        shopId,
        productId,
        picture(p.kind, p.variantColors[0], p.bg),
        `${p.key}.jpg`,
        {},
      );
      for (const [i, v] of variantIds.entries()) {
        await upload(
          page,
          shopId,
          productId,
          picture(p.kind, p.variantColors[i], p.bg),
          `${p.key}-${i}.jpg`,
          { scope: 'variants', variantIds: [v] },
        );
      }
    } else {
      await upload(page, shopId, productId, picture(p.kind, p.color, p.bg), `${p.key}.jpg`, {});
    }
    // Supplier item for the first variant.
    for (const [i, v] of variantIds.entries()) {
      await api(page, s('/supplier-items'), {
        supplierId: supplierOf[p.family],
        variantId: v,
        supplierSku: `${p.sku}-S${i + 1}`,
        lastCost: p.cost === '0' ? '20.00' : p.cost,
        preferred: true,
      });
    }
  }

  // Stock.
  const today = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
  const receive = (v, locationId, quantity, unitCost, supplierId, extra = {}) =>
    api(page, s('/receipts'), {
      variantId: v,
      locationId,
      quantity,
      unitCost,
      supplierId,
      reference: 'PO-2026-0412',
      ...extra,
    });
  const V = variantsByKey;
  await receive(V.mug[0], L.a1, '64', '6.40', S.ceramics);
  await receive(V.mug[0], L.ber1, '120', '6.20', S.ceramics);
  await receive(V.mug[1], L.a1, '38', '6.40', S.ceramics);
  await receive(V.mug[1], L.ber1, '90', '6.20', S.ceramics);
  if (V.mug[2]) await receive(V.mug[2], L.a1, '7', '6.40', S.ceramics);
  await receive(V.bowl[0], L.a2, '22', '11.80', S.ceramics);
  await receive(V.towel[0], L.b1, '140', '4.10', S.textiles);
  if (V.towel[1]) await receive(V.towel[1], L.b1, '85', '4.10', S.textiles);
  await receive(V.towel[0], L.ber2, '200', '3.95', S.textiles);
  await receive(V.board[0], L.a2, '18', '17.50', S.ceramics);
  await receive(V.board[0], L.ber2, '40', '17.10', S.ceramics);
  await receive(V.candle[0], L.b1, '56', '7.20', S.textiles);
  await receive(V.oil[0], L.pantry, '48', '6.90', S.pantry, {
    lotCode: 'KG-2611',
    expiresOn: today(240),
  });
  await receive(V.oil[0], L.ber1, '96', '6.70', S.pantry, {
    lotCode: 'KG-2611',
    expiresOn: today(240),
  });
  await receive(V.coffee[0], L.pantry, '24', '13.20', S.pantry, {
    lotCode: 'ETH-4471',
    expiresOn: today(26),
  });
  await receive(V.coffee[0], L.pantry, '30', '13.60', S.pantry, {
    lotCode: 'ETH-4502',
    expiresOn: today(88),
  });
  await receive(V.honey[0], L.pantry, '9', '4.30', S.pantry, {
    lotCode: 'HW-1907',
    expiresOn: today(400),
  });
  await receive(V.planter[0], L.a2, '26', '12.40', S.ceramics);
  await receive(V.throw[0], L.b1, '12', '38.00', S.textiles);
  await receive(V.throw[0], L.ber2, '30', '36.50', S.textiles);
  await receive(V.carafe[0], L.a2, '33', '8.80', S.ceramics);
  await receive(V.gift[0], L.b1, '15', '24.00', S.ceramics);

  // Orders that hold stock.
  const reserve = (v, quantity, ref) =>
    api(page, s('/reservations'), {
      variantId: v,
      quantity,
      purpose: 'external_order',
      externalRef: ref,
      channel: 'shopify',
    }).catch((e) => console.log('reserve', String(e).slice(0, 200)));
  await reserve(V.mug[0], '6', '#1042');
  await reserve(V.mug[1], '2', '#1043');
  await reserve(V.board[0], '3', '#1044');
  await reserve(V.throw[0], '2', '#1045');
  await reserve(V.coffee[0], '4', '#1046');
  await reserve(V.towel[0], '12', '#1047');

  // Reorder rules that leave a few items low.
  const rule = (v, warehouseId, reorderPoint, reorderQuantity, preferredSupplierId) =>
    api(page, s('/reorder-rules'), {
      variantId: v,
      warehouseId,
      reorderPoint,
      reorderQuantity,
      preferredSupplierId,
    }).catch((e) => console.log('rule', String(e).slice(0, 300)));
  if (V.mug[2]) await rule(V.mug[2], studio, '20', '60', S.ceramics);
  await rule(V.honey[0], studio, '24', '48', S.pantry);
  await rule(V.bowl[0], studio, '25', '40', S.ceramics);
  await rule(V.mug[0], studio, '30', '100', S.ceramics);

  writeFileSync(
    statePath,
    JSON.stringify({ shopId, L, S, V, P: productsByKey, studio, berlin }, null, 2),
  );
  console.log('seeded shop', shopId);
  await context.close();
}

// The Shopify store and Amazon.de account from demo-channels.mjs, connected the way a seller
// would: Shopify through the e2e shortcut, Amazon through the dashboard form.
async function channels() {
  const { shopId } = JSON.parse(readFileSync(statePath, 'utf8'));
  const context = await newContext({ width: 1440, height: 900 }, 1);
  const page = await context.newPage();
  const seeded = await (
    await page.request.get(`${base}/__e2e/shopify-channel?shopId=${shopId}`)
  ).json();
  console.log('shopify', seeded.domain);
  await page.goto(`${base}/app/shops/${shopId}/channels`);
  const connect = page.getByRole('region', { name: 'Connect Amazon' });
  await connect.getByLabel('Marketplace').selectOption('A1PA6795UKMFR9');
  await connect.getByLabel('Seller ID (Merchant Token)').fill('A2LINDENOAK');
  await connect.getByLabel('LWA client ID').fill('amzn1.application-oa2-client.demo');
  await connect.getByLabel('LWA client secret').fill('e2e-secret');
  await connect.getByLabel('Refresh token').fill('Atzr|e2e');
  await connect.getByRole('button', { name: 'Connect Amazon' }).click();
  await page.getByRole('region', { name: 'Amazon.de' }).waitFor({ timeout: 30000 });
  await page.getByRole('region', { name: 'Connect Amazon' }).waitFor({ state: 'detached' });
  console.log('amazon connected');
  await context.close();
}

async function shots() {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const { shopId } = state;
  const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
  const specs = [
    { name: 'channels', path: '/channels', w: 1440, h: 900 },
    {
      name: 'channels-profit',
      path: '/channels',
      w: 1440,
      h: 900,
      act: async (page) => page.getByRole('tab', { name: 'Profit' }).click(),
    },
    {
      name: 'channels-orders',
      path: '/channels',
      w: 1440,
      h: 900,
      act: async (page) => page.getByRole('tab', { name: 'Orders' }).click(),
    },
    { name: 'channels-full', path: '/channels', w: 1440, h: 900, full: true },
    {
      name: 'channels-profit-full',
      path: '/channels',
      w: 1440,
      h: 900,
      full: true,
      act: async (page) => page.getByRole('tab', { name: 'Profit' }).click(),
    },
    {
      name: 'channels-product',
      path: '/channels',
      w: 1440,
      h: 900,
      act: async (page) => {
        await page.getByRole('button', { name: 'Stoneware mug' }).click();
        await page.getByRole('dialog', { name: 'Stoneware mug' }).waitFor();
      },
    },
    { name: 'phone-channels', path: '/channels', w: 390, h: 844, scale: 3 },
    {
      name: 'phone-profit',
      path: '/channels',
      w: 390,
      h: 844,
      scale: 3,
      act: async (page) => {
        await page.getByRole('tab', { name: 'Profit' }).click();
        await page.getByRole('region', { name: 'Revenue' }).waitFor();
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(500);
        // The tabs just under the sticky header, with the profit tiles below them.
        await page.getByRole('tab', { name: 'Profit' }).evaluate((el) => {
          el.scrollIntoView({ block: 'start' });
          window.scrollBy(0, -96);
        });
      },
    },
    {
      name: 'phone-orders',
      path: '/channels',
      w: 390,
      h: 844,
      scale: 3,
      act: async (page) => {
        await page.getByRole('tab', { name: 'Orders' }).click();
        await page.getByRole('tab', { name: 'Orders' }).evaluate((el) => {
          el.scrollIntoView({ block: 'start' });
          window.scrollBy(0, -16);
        });
      },
    },
    {
      name: 'phone-product',
      path: '/channels',
      w: 390,
      h: 844,
      scale: 3,
      act: async (page) => {
        await page.getByRole('button', { name: 'Stoneware mug' }).click();
        await page.getByRole('dialog', { name: 'Stoneware mug' }).waitFor();
      },
    },
    { name: 'grid', path: '/products', w: 1440, h: 900 },
    { name: 'grid-panel', path: `/products?item=${state.P.mug}`, w: 1440, h: 900 },
    {
      name: 'gallery',
      path: '/products',
      w: 1440,
      h: 900,
      act: async (page) => page.getByRole('button', { name: 'Gallery' }).click(),
    },
    { name: 'inventory', path: '/inventory', w: 1440, h: 900 },
    { name: 'alerts', path: '/alerts', w: 1440, h: 900 },
    { name: 'purchasing', path: '/purchasing', w: 1440, h: 900 },
    { name: 'phone-scan', path: '', abs: '/app/scan', w: 390, h: 844, scale: 3 },
    {
      name: 'phone-gallery',
      path: '/products',
      w: 390,
      h: 844,
      scale: 3,
      act: async (page) => page.getByRole('button', { name: 'Gallery' }).click(),
    },
    {
      name: 'phone-lookup',
      path: '',
      abs: '/app/scan',
      w: 390,
      h: 844,
      scale: 3,
      act: async (page) => {
        await page.getByPlaceholder('Scan or type a code').fill('MUG-STN-SAG');
        await page.getByRole('button', { name: 'Go' }).click();
      },
    },
    {
      name: 'inventory-stock',
      path: '/inventory',
      w: 1440,
      h: 900,
      act: async (page) => {
        await page.getByLabel('SKU').fill('MUG-STN-SAG');
        await page.getByRole('button', { name: 'Show stock' }).click();
      },
    },
    {
      name: 'phone-camera',
      path: '',
      abs: '/app/scan',
      w: 390,
      h: 844,
      scale: 3,
      camera: true,
      act: async (page) => {
        await page.getByRole('button', { name: 'Start camera' }).click();
        await page.getByText('On hand').first().waitFor({ timeout: 20000 });
        await page.waitForTimeout(500);
      },
    },
    { name: 'phone-panel', path: `/products?item=${state.P.mug}`, w: 390, h: 844, scale: 3 },
  ];
  for (const spec of specs) {
    if (only && !only.includes(spec.name)) continue;
    const camBrowser = spec.camera
      ? await chromium.launch({
          args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            `--use-file-for-fake-video-capture=${process.cwd()}/${out}/scene.mjpeg`,
          ],
        })
      : null;
    const context = await newContext(
      { width: spec.w, height: spec.h },
      spec.scale ?? 2,
      camBrowser ?? browser,
    );
    if (spec.camera) await context.grantPermissions(['camera'], { origin: base });
    const page = await context.newPage();
    await page.goto(`${base}${spec.abs ?? `/app/shops/${shopId}${spec.path}`}`);
    await page.waitForLoadState('networkidle');
    if (spec.act) {
      await spec.act(page);
      await page.waitForLoadState('networkidle');
    }
    await page.addStyleTag({ content: '.env-pill{display:none!important}' });
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${out}/${spec.name}.png`, fullPage: Boolean(spec.full) });
    console.log('shot', spec.name);
    await context.close();
    if (camBrowser) await camBrowser.close();
  }
}

try {
  if (mode === 'seed' || mode === 'all') await seed();
  if (mode === 'channels' || mode === 'seed' || mode === 'all') await channels();
  if (mode === 'shots' || mode === 'all') await shots();
} finally {
  await browser.close();
}
