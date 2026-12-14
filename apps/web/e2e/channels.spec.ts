import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';

// Sales channels (ADR 0039, ADR 0040): the Channels page with a Shopify store as its last read
// left it, Amazon connected with the seller's own app (a fake Selling Partner API in the e2e
// server), the product table and its filter, profit and orders, changing a listing on Amazon.de
// and listing it on Amazon.pl, the phone layout, and disconnecting.

function api(page: Page, shopId: string) {
  return async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await page.request.fetch(`/api/v1/shops/${shopId}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-airstock-request': '1',
        ...(body === undefined ? {} : { 'idempotency-key': randomUUID() }),
      },
      ...(body === undefined ? {} : { data: body }),
    });
    expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    return (await res.json()) as T;
  };
}

/** Screenshots for a visual review, when E2E_SHOTS names a folder. */
async function shot(page: Page, name: string) {
  if (process.env.E2E_SHOTS) {
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
  }
}

test('Channels: listed, price, and sales per storefront; Amazon connects with the seller’s app', async ({
  page,
}) => {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(m.text());
  });
  page.on('dialog', (d) => d.accept());

  await page.goto('/__e2e/login?email=e2e-channels@example.test');
  await page.getByLabel('Shop name').fill('Channels shop');
  await page.getByRole('button', { name: 'Create shop' }).click();
  await expect(page.getByText('No products yet. Add one to start.')).toBeVisible();
  const shopId = new URL(page.url()).pathname.split('/')[3]!;
  const call = api(page, shopId);
  await call('/items', { name: 'Linen shirt', sku: 'E2E-SHIRT' });
  await call('/items', { name: 'Wool scarf', sku: 'E2E-SCARF' });
  await call('/items', { name: 'Clay mug', sku: 'E2E-MUG' });

  // Nothing connected: one step to connect each channel.
  await page.getByRole('link', { name: 'Channels' }).click();
  await expect(page.getByRole('heading', { name: 'Sales channels' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Connect Shopify' })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Connect Amazon' }).getByLabel('Refresh token'),
  ).toBeVisible();
  await shot(page, 'channels-empty-1440');

  // A Shopify store: one of three products on sale, the scarf listed but not buyable.
  const seeded = await (await page.request.get(`/__e2e/shopify-channel?shopId=${shopId}`)).json();
  await page.reload();
  const shopify = page.getByRole('region', { name: seeded.domain });
  await expect(shopify.getByText('of 3 products on sale')).toBeVisible();
  await expect(shopify.locator('.channel-big strong')).toHaveText('1');
  await expect(shopify.getByText('2 units · €70.00')).toBeVisible();
  await expect(shopify.getByText('1 not buyable')).toBeVisible();

  // Amazon with the seller's own app: wrong credentials are refused before anything is stored.
  const connect = page.getByRole('region', { name: 'Connect Amazon' });
  await connect.getByLabel('Marketplace').selectOption('A1PA6795UKMFR9');
  await connect.getByLabel('Seller ID (Merchant Token)').fill('A2E2ESELLER');
  await connect.getByLabel('LWA client ID').fill('amzn1.application-oa2-client.e2e');
  await connect.getByLabel('LWA client secret').fill('not-it');
  await connect.getByLabel('Refresh token').fill('Atzr|e2e');
  await connect.getByRole('button', { name: 'Connect Amazon' }).click();
  await expect(connect.getByRole('alert')).toContainText('Amazon did not accept these credentials');
  await connect.getByLabel('LWA client secret').fill('e2e-secret');
  await connect.getByRole('button', { name: 'Connect Amazon' }).click();

  const amazon = page.getByRole('region', { name: 'Amazon.de' });
  await expect(amazon.getByText('of 3 products on sale')).toBeVisible();
  await expect(amazon.getByText('4 units · €185.00')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Connect Amazon' })).toHaveCount(0);

  // The table: best sellers first, each storefront's status, price, and sales.
  const shirt = page.getByRole('row', { name: /Linen shirt/ });
  await expect(shirt.getByRole('cell').nth(1)).toContainText('On sale');
  await expect(shirt.getByRole('cell').nth(1)).toContainText('€39.00');
  await expect(shirt.getByRole('cell').nth(1)).toContainText('2 sold · €70.00');
  await expect(shirt.getByRole('cell').nth(2)).toContainText('€42.00');
  await expect(shirt.getByRole('cell').nth(2)).toContainText('3 sold · €126.00');
  await expect(shirt.getByRole('cell').nth(3)).toContainText('1 sold · €44.00');
  await expect(shirt.getByRole('cell').nth(4)).toHaveText('6');
  await expect(page.getByRole('row', { name: /Wool scarf/ })).toContainText('Not buyable');
  await expect(
    page
      .getByRole('row', { name: /Clay mug/ })
      .getByRole('cell')
      .nth(1),
  ).toHaveText('Not listed');
  const panel = (title: string) =>
    page.locator('.panel', { has: page.getByRole('heading', { name: title }) });
  const unmatched = panel('Listed in a channel, not in Airstock');
  await expect(unmatched).toContainText('GIFT-CARD');
  await expect(unmatched).toContainText('AMZ-BUNDLE');
  await shot(page, 'channels-1440');

  // What is not on sale on Amazon.de yet.
  await page.getByLabel('Filter').selectOption({ label: 'Not on sale on Amazon.de' });
  await expect(page.getByRole('row', { name: /Linen shirt/ })).toHaveCount(0);
  await expect(page.getByText('2 products', { exact: true })).toBeVisible();
  await page.getByLabel('Filter').selectOption({ label: 'All products' });

  // Profit: revenue with shipping, Amazon's fees as posted, VAT, per storefront and product.
  await page.getByRole('tab', { name: 'Profit' }).click();
  await expect(page.getByRole('region', { name: 'Revenue' })).toBeVisible();
  const de = panel('By storefront').getByRole('row', { name: /Amazon\.de/ });
  await expect(de).toContainText('€189.90');
  await expect(de).toContainText('at 19.0%');
  await expect(panel('By product').getByRole('row', { name: /Linen shirt/ })).toBeVisible();
  await shot(page, 'channels-profit-1440');

  // Orders: newest first, with the order in Seller Central.
  await page.getByRole('tab', { name: 'Orders' }).click();
  await expect(page.getByRole('link', { name: '302-1' })).toHaveAttribute(
    'href',
    /orders-v3\/order\/302-1$/,
  );
  await expect(page.getByRole('row', { name: /302-2/ })).toContainText('Amazon ships');
  await shot(page, 'channels-orders-1440');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, 'channels-orders-390');
  await page.setViewportSize({ width: 1440, height: 900 });

  // One product: a new price on Amazon.de, and listed on Amazon.pl in złoty.
  await page.getByRole('tab', { name: 'Listings' }).click();
  await page.getByRole('button', { name: 'Linen shirt' }).click();
  const dialog = page.getByRole('dialog', { name: 'Linen shirt' });
  const grid = dialog.locator('.amazon-grid');
  await expect(grid.getByRole('row', { name: /Amazon\.de/ })).toContainText('Standardvorlage');
  await dialog.getByLabel('Price on Amazon.de, EUR').fill('45.00');
  await grid
    .getByRole('row', { name: /Amazon\.pl/ })
    .getByLabel('List here')
    .check();
  await dialog.getByLabel('Price on Amazon.pl, PLN').fill('189');
  await dialog.getByLabel('Quantity on Amazon.pl').fill('3');
  await dialog.getByLabel('Shipping template on Amazon.pl').selectOption({ label: 'InPost' });
  await dialog.getByRole('button', { name: 'Send 2 changes to Amazon' }).click();
  await expect(dialog.getByText('Accepted', { exact: true })).toHaveCount(2);
  await expect(dialog.getByLabel('Price on Amazon.de, EUR')).toHaveValue('45.00');
  await shot(page, 'channels-product-1440');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, 'channels-product-390');
  await grid.scrollIntoViewIfNeeded();
  await shot(page, 'channels-product-grid-390');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });

  // The phone layout: no sideways scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('row', { name: /Linen shirt/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(page, 'channels-390');
  await page.getByRole('tab', { name: 'Profit' }).click();
  await expect(page.getByRole('region', { name: 'Profit' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(page, 'channels-profit-390');
  await page.getByRole('tab', { name: 'Listings' }).click();
  await page.setViewportSize({ width: 1440, height: 900 });

  // Disconnecting removes Amazon's numbers and offers connecting again.
  await panel('Connections').getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByRole('region', { name: 'Amazon.de' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Connect Amazon' })).toBeVisible();

  expect(problems.filter((p) => !/the server responded with a status of 422/.test(p))).toEqual([]);
});
