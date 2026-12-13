import { mediaFiles, objectKey } from '@airstock/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerQuery, type SeededShop, seedShop } from '../../../test/helpers.ts';
import { fakeJpeg, fakePng, fakeWebp } from '../../../test/media-fixtures.ts';
import type { EncodedType, PictureImaging } from '../src/media.ts';
import { memoryMediaStore, nodeHasher } from '../src/media-memory.ts';
import { mcpSession } from './mcp-client.ts';
import { apiToken, json, type TestApp, testApp } from './setup.ts';

// manage_media upload (MCP): pictures by web address or attached in ChatGPT, downloaded and
// resized on the server, then stored through the ordinary upload steps and linked.

const KEY = 'test-media-signing-key-0123456789';
const store = memoryMediaStore();

/** Stands in for Cloudflare Images: answers a picture of the size the real one would make. */
const resized: Array<{ maxSide: number; type: EncodedType }> = [];
const imaging: PictureImaging = {
  async resize(bytes, maxSide, type) {
    resized.push({ maxSide, type });
    const from = mediaFiles.sniffType(bytes.subarray(0, 32))!;
    const size = mediaFiles.imageSize(bytes, from)!;
    const fit = mediaFiles.fitWithin(size.width, size.height, maxSide);
    if (type === 'image/webp') return fakeWebp(fit.width, fit.height);
    if (type === 'image/jpeg') return fakeJpeg(fit.width, fit.height);
    return fakePng(fit.width, fit.height);
  },
};

/** The web: addresses the test serves, and every download asked for. */
const web = new Map<string, () => Response>();
const downloads: string[] = [];
const picture = (bytes: Uint8Array, type: string) => () =>
  new Response(bytes, { headers: { 'content-type': type } });

let t: TestApp;
let shop: SeededShop;
let token: string;

beforeAll(async () => {
  t = await testApp({
    media: {
      store,
      hasher: nodeHasher,
      signingKey: KEY,
      publicUrl: 'https://airstock.test',
      imaging,
      fetch: async (url) => {
        downloads.push(url);
        const answer = web.get(url);
        return answer ? answer() : new Response('Not found', { status: 404 });
      },
    },
  });
  shop = await seedShop(t.db, t.sink, 'Picture upload shop');
  token = (await apiToken(t, shop, ['shop:read', 'catalog:read', 'catalog:write'])).token;
});
afterAll(() => t.close());

async function product(name: string): Promise<string> {
  const res = await t.app.request(`/api/v1/shops/${shop.shopId}/items`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    },
    body: JSON.stringify({ name, sku: `${name}-${crypto.randomUUID().slice(0, 6)}` }),
  });
  expect(res.status).toBe(201);
  return (await json(res)).productId as string;
}

const WRITE = ['shop:read', 'catalog:read', 'catalog:write'];

describe('manage_media upload over MCP', () => {
  it('downloads pictures, shrinks a large one, makes derivatives, and links them in order', async () => {
    const chair = await product('Chair');
    web.set(
      'https://supplier.example/img/chair-front.jpg?sig=secret',
      picture(fakeJpeg(3000, 2000), 'image/jpeg'),
    );
    web.set(
      'https://supplier.example/img/chair%20side.png',
      picture(fakePng(800, 600), 'image/png'),
    );
    const mcp = await mcpSession(t, shop, WRITE);
    const res = await mcp.call('manage_media', {
      action: 'upload',
      urls: [
        'https://supplier.example/img/chair-front.jpg?sig=secret',
        'https://supplier.example/img/chair%20side.png',
      ],
      productId: chair,
      altText: 'Oak chair',
    });
    expect(res.error).toBe(false);
    expect(res.body.failed).toEqual([]);
    const [front, side] = res.body.uploaded;
    // Shrunk to the shop's default limit (2,048 px), still a JPEG.
    expect(front.media).toMatchObject({
      fileName: 'chair-front.jpg',
      contentType: 'image/jpeg',
      width: 2048,
      height: 1365,
    });
    expect(front.media.thumbnail).toMatchObject({ width: 320, height: 213 });
    expect(front.media.display).toMatchObject({ width: 1600, height: 1066 });
    expect(front.links).toEqual([
      expect.objectContaining({ productId: chair, primary: true, altText: 'Oak chair' }),
    ]);
    // Within the limit: kept as it was.
    expect(side.media).toMatchObject({ fileName: 'chair side.png', width: 800, height: 600 });
    expect(side.links[0]).toMatchObject({ primary: false, role: 'detail', position: 1 });
    // The query, which may hold a signature, never reaches the answer or the history.
    expect(front.source).toBe('https://supplier.example/img/chair-front.jpg');
    const [started] = await ownerQuery<{ changes: { source?: string; mediaId: string } }>(
      `select changes from audit_events where shop_id = $1 and action = 'catalog.media.upload_started'
         and outcome = 'succeeded' and changes->>'mediaId' = $2`,
      [shop.shopId, front.media.mediaId],
    );
    expect(started?.changes.source).toBe('https://supplier.example/img/chair-front.jpg');
    const leaked = await ownerQuery(
      `select 1 from audit_events where shop_id = $1 and (changes::text like '%sig=secret%'
         or context::text like '%sig=secret%')`,
      [shop.shopId],
    );
    expect(leaked).toEqual([]);
    expect(JSON.stringify(t.sink.events)).not.toContain('sig=secret');

    for (const part of ['original', 'thumbnail', 'display'] as const) {
      expect(store.objects.has(objectKey(shop.shopId, front.media.mediaId, part))).toBe(true);
    }
    const listed = await mcp.call('manage_media', { action: 'list', productId: chair });
    expect(listed.body.product.links.map((l: { mediaId: string }) => l.mediaId)).toEqual([
      front.media.mediaId,
      side.media.mediaId,
    ]);
    await mcp.close();
  });

  it('lists each address that did not work and uploads the rest', async () => {
    const lamp = await product('Lamp');
    web.set(
      'https://supplier.example/lamp.html',
      () => new Response('<html>Lamp</html>', { headers: { 'content-type': 'text/html' } }),
    );
    web.set('https://supplier.example/lamp.webp', picture(fakeWebp(1200, 1200), 'image/webp'));
    const mcp = await mcpSession(t, shop, WRITE);
    const res = await mcp.call('manage_media', {
      action: 'upload',
      urls: [
        'https://supplier.example/missing.jpg',
        'https://supplier.example/lamp.html',
        'ftp://supplier.example/lamp.jpg',
        'https://airstock.test/media/x',
        'https://supplier.example/lamp.webp',
      ],
      productId: lamp,
    });
    expect(res.error).toBe(false);
    expect(res.body.uploaded).toHaveLength(1);
    expect(res.body.uploaded[0].links[0]).toMatchObject({ primary: true });
    expect(res.body.failed.map((f: { code: string }) => f.code)).toEqual([
      'download_failed',
      'not_a_picture',
      'invalid_url',
      'invalid_url',
    ]);
    expect(res.body.failed[1].message).toContain('text/html');
    expect(downloads).not.toContain('ftp://supplier.example/lamp.jpg');

    // Nothing uploaded: a tool error, with the reasons.
    const none = await mcp.call('manage_media', {
      action: 'upload',
      urls: 'https://supplier.example/missing.jpg',
      productId: lamp,
    });
    expect(none.error).toBe(true);
    expect(none.body.failed[0]).toMatchObject({ code: 'download_failed' });
    await mcp.close();
  });

  it('takes a picture attached in ChatGPT, and says so in the tool list', async () => {
    const vase = await product('Vase');
    web.set('https://files.chatgpt.example/f/abc?token=x', picture(fakePng(640, 480), 'image/png'));
    const mcp = await mcpSession(t, shop, WRITE);
    const { tools } = await mcp.client.listTools();
    const tool = tools.find((x) => x.name === 'manage_media')!;
    expect(tool._meta).toEqual({ 'openai/fileParams': ['file'] });
    const res = await mcp.call('manage_media', {
      action: 'upload',
      file: {
        download_url: 'https://files.chatgpt.example/f/abc?token=x',
        file_id: 'file_123',
        mime_type: 'image/png',
        file_name: 'IMG_0042.PNG',
      },
      productId: vase,
    });
    expect(res.error).toBe(false);
    expect(res.body.uploaded[0]).toMatchObject({
      source: 'Attached file IMG_0042.PNG',
      media: { fileName: 'IMG_0042.png' },
    });
    await mcp.close();
  });

  it('carries out a retried call with the same key once', async () => {
    const stool = await product('Stool');
    web.set('https://supplier.example/stool.jpg', picture(fakeJpeg(1000, 1000), 'image/jpeg'));
    const mcp = await mcpSession(t, shop, WRITE);
    const args = {
      action: 'upload',
      urls: ['https://supplier.example/stool.jpg'],
      productId: stool,
      idempotency_key: 'stool-pictures-1',
    };
    const first = await mcp.call('manage_media', args);
    const again = await mcp.call('manage_media', args);
    expect(again.body.uploaded[0].media.mediaId).toBe(first.body.uploaded[0].media.mediaId);
    const listed = await mcp.call('manage_media', { action: 'list', productId: stool });
    expect(listed.body.product.links).toHaveLength(1);
    // A key at the 200-character limit still leaves room for each step's own key.
    const long = await mcp.call('manage_media', { ...args, idempotency_key: 'k'.repeat(200) });
    expect(long.error).toBe(false);
    await mcp.close();
  });

  it('puts uploaded pictures in a file field (a pictures column) through edit_catalog', async () => {
    const mcp = await mcpSession(t, shop, [...WRITE, 'catalog:schema']);
    const field = await mcp.call('manage_catalog_schema', {
      action: 'create_field',
      key: 'pictures',
      label: 'Pictures',
      type: 'file',
      level: 'product',
      config: { accept: 'images' },
    });
    expect(field.error).toBe(false);
    const desk = await product('Desk');
    web.set('https://supplier.example/desk.jpg', picture(fakeJpeg(900, 600), 'image/jpeg'));
    const up = await mcp.call('manage_media', {
      action: 'upload',
      urls: ['https://supplier.example/desk.jpg'],
    });
    expect(up.body.uploaded[0].links).toEqual([]);
    const mediaId = up.body.uploaded[0].media.mediaId;
    const set = await mcp.call('edit_catalog', {
      action: 'update',
      productId: desk,
      changes: [{ field: 'pictures', expected: null, value: [mediaId] }],
    });
    expect(set.error).toBe(false);
    await mcp.close();
  });

  it('refuses a read-only connection before downloading anything', async () => {
    const before = downloads.length;
    const viewer = await mcpSession(t, shop, ['catalog:read']);
    const res = await viewer.call('manage_media', {
      action: 'upload',
      urls: ['https://supplier.example/stool.jpg'],
    });
    expect(res.error).toBe(true);
    expect(res.body.code).toBe('forbidden');
    expect(downloads.length).toBe(before);
    await viewer.close();
  });

  it('is refused where picture resizing is not set up', async () => {
    const off = await testApp({
      media: { store, hasher: nodeHasher, signingKey: KEY, publicUrl: 'https://airstock.test' },
    });
    try {
      const mcp = await mcpSession(off, shop, WRITE);
      const res = await mcp.call('manage_media', {
        action: 'upload',
        urls: ['https://supplier.example/stool.jpg'],
      });
      expect(res.body.code).toBe('media_unavailable');
      await mcp.close();
    } finally {
      await off.close();
    }
  });
});
