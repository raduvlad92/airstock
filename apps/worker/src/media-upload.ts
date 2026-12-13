import {
  type AnyOperation,
  AppError,
  type AuditSink,
  auditEvent,
  authorizeShopCaller,
  type Caller,
  type ExecuteResult,
  errors,
  mediaFiles,
  openUpload,
  ops,
} from '@airstock/core';
import type { Database } from '@airstock/db';
import type { z } from 'zod';
import type { AppDeps } from './app.ts';
import { acceptPart, type EncodedType, mediaDelivery, readAtMost } from './media.ts';

// `manage_media upload` (MCP): pictures by web address, or attached in ChatGPT. MCP tools cannot
// carry a file's bytes, so the Worker downloads each picture and does what the dashboard does in
// the browser (D6, D19): shrink an original larger than the shop keeps, make the 320 px
// thumbnail and the 1,600 px display image. Then it runs the ordinary upload steps (start, the
// three parts with every check, finalize with its links), each authorized and audited as usual.
// Downloads and resizing happen outside any transaction; a picture that fails part-way leaves
// an upload that fails or expires, and the media sweep deletes its files.

const { MEDIA_LIMITS, IMAGE_TYPES, imageSize, sniffType, SIGNATURE_BYTES } = mediaFiles;
type MediaType = mediaFiles.MediaType;

type UploadInput = z.infer<typeof ops.uploadPictures.input>;
type UploadedPicture = z.infer<typeof ops.UploadedPictureOut>;
type FailedPicture = z.infer<typeof ops.FailedPictureOut>;

export interface UploadPicturesResult {
  uploaded: UploadedPicture[];
  failed: FailedPicture[];
}

/** Runs one registry operation for the composite; the MCP handler supplies it. */
export type RunOperation = (
  op: AnyOperation,
  input: Record<string, unknown>,
  idempotencyKey: string,
) => Promise<ExecuteResult>;

export interface UploadContext {
  deps: Pick<AppDeps, 'media' | 'logger'>;
  db: Database;
  audit: AuditSink;
  caller: Caller;
  shopId: string;
  requestId: string;
  run: RunOperation;
}

const DOWNLOAD_TIMEOUT_MS = 20_000;
const USER_AGENT = 'Airstock picture upload (+https://airstock.deletecookies.dev)';

const EXTENSIONS: Record<MediaType, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
};

const refused = (code: string, message: string) => new AppError(422, code, message, 'failed');

/** A picture to upload: where it is, and how to name it and record its source. */
interface Source {
  url: URL;
  /** For the history and the answer: no query string, which may hold a signature. */
  label: string;
  fileName: string | null;
}

/** The address with its query and fragment removed. */
function bare(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function parseAddress(raw: string, publicUrl: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw refused('invalid_url', 'Not a web address. Give a full http or https address.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw refused('invalid_url', 'Only http and https addresses can be downloaded.');
  }
  if (url.username || url.password) {
    throw refused('invalid_url', 'Addresses with a user name or password are not downloaded.');
  }
  const own = publicUrl ? new URL(publicUrl).hostname : null;
  if (url.hostname === 'localhost' || (own && url.hostname === own)) {
    throw refused('invalid_url', 'Give the address of a picture on another site.');
  }
  return url;
}

/** The pictures to upload, in order. Addresses that cannot be used fail on their own. */
function sources(
  input: UploadInput,
  publicUrl: string,
): Array<{ source: Source } | { failed: FailedPicture }> {
  const list: Array<{ source: Source } | { failed: FailedPicture }> = [];
  const urls =
    input.urls === undefined ? [] : Array.isArray(input.urls) ? input.urls : [input.urls];
  for (const raw of urls) {
    try {
      const url = parseAddress(raw, publicUrl);
      list.push({ source: { url, label: bare(url), fileName: null } });
    } catch (error) {
      const e = error as AppError;
      list.push({ failed: { source: raw.slice(0, 300), code: e.code, message: e.message } });
    }
  }
  if (input.file) {
    const label = `Attached file ${input.file.file_name ?? input.file.file_id}`.slice(0, 300);
    try {
      const url = parseAddress(input.file.download_url, publicUrl);
      list.push({ source: { url, label, fileName: input.file.file_name ?? null } });
    } catch (error) {
      const e = error as AppError;
      list.push({ failed: { source: label, code: e.code, message: e.message } });
    }
  }
  return list;
}

/** A file name from the address or the attachment, ending in the extension of its real type. */
function fileNameFor(source: Source, type: MediaType): string {
  let name = source.fileName ?? '';
  if (!name) {
    const last = source.url.pathname.split('/').filter(Boolean).pop() ?? '';
    try {
      name = decodeURIComponent(last);
    } catch {
      name = last;
    }
  }
  // Control characters and path separators become underscores.
  name = Array.from(name, (c) =>
    c.charCodeAt(0) < 32 || c === '\u007f' || '/\\'.includes(c) ? '_' : c,
  )
    .join('')
    .trim()
    .slice(0, 200);
  const stem = name.replace(/\.[A-Za-z0-9]{1,5}$/, '') || 'picture';
  return `${stem}${EXTENSIONS[type]}`;
}

/** Downloads the picture, refusing anything that is not an accepted image or is too large. */
async function download(
  fetcher: NonNullable<NonNullable<AppDeps['media']>['fetch']>,
  url: URL,
): Promise<{ bytes: Uint8Array; type: MediaType }> {
  let res: Response;
  try {
    res = await fetcher(url.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { accept: 'image/*', 'user-agent': USER_AGENT },
    });
  } catch (error) {
    const timedOut = (error as { name?: string }).name === 'TimeoutError';
    throw refused(
      'download_failed',
      timedOut
        ? `The address did not answer within ${DOWNLOAD_TIMEOUT_MS / 1000} seconds.`
        : 'The address could not be reached.',
    );
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw refused('download_failed', `The address answered ${res.status}, not a picture.`);
  }
  const limit = MEDIA_LIMITS.imageBytes;
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) {
    await res.body.cancel().catch(() => {});
    throw refused('file_too_large', `Pictures can be at most ${limit / 1024 / 1024} MB.`);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readAtMost(res.body, limit);
  } catch (error) {
    if (error instanceof AppError) {
      throw refused('file_too_large', `Pictures can be at most ${limit / 1024 / 1024} MB.`);
    }
    throw refused('download_failed', 'The download stopped before the end.');
  }
  const type = sniffType(bytes.subarray(0, SIGNATURE_BYTES));
  if (!type || !(IMAGE_TYPES as readonly string[]).includes(type)) {
    const said = res.headers.get('content-type')?.split(';')[0]?.trim();
    throw refused(
      'not_a_picture',
      `The address did not return a JPEG, PNG, WebP, AVIF, or GIF picture${said ? ` (it returned ${said})` : ''}.`,
    );
  }
  return { bytes, type };
}

interface Prepared {
  fileName: string;
  contentType: MediaType;
  original: Uint8Array;
  sha256: string;
  thumbnail: Uint8Array;
  display: Uint8Array;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The original as the shop keeps it and the two derivatives. Like the dashboard (planOriginal):
 * a picture larger than the shop's limit shrinks to it, JPEG and PNG keep their type, WebP and
 * AVIF become WebP; a GIF, which may be animated, is kept as it is.
 */
async function prepare(
  ctx: UploadContext,
  source: Source,
  originalMaxSide: number | null,
): Promise<Prepared> {
  const config = ctx.deps.media!;
  const imaging = config.imaging!;
  const fetched = await download(config.fetch ?? ((u, i) => fetch(u, i)), source.url);
  let original = fetched.bytes;
  let type = fetched.type;
  const size = imageSize(original, type);
  if (!size) throw refused('unreadable_image', 'The picture’s size could not be read.');
  const resize = async (bytes: Uint8Array, maxSide: number, to: EncodedType) => {
    try {
      return await imaging.resize(bytes, maxSide, to);
    } catch (error) {
      ctx.deps.logger.error('picture_resize_failed', {
        requestId: ctx.requestId,
        error: String(error),
      });
      throw refused('unreadable_image', 'The picture could not be read or resized.');
    }
  };
  if (
    originalMaxSide !== null &&
    type !== 'image/gif' &&
    Math.max(size.width, size.height) > originalMaxSide
  ) {
    const to: EncodedType = type === 'image/jpeg' || type === 'image/png' ? type : 'image/webp';
    original = await resize(original, originalMaxSide, to);
    type = to;
  }
  const thumbnail = await resize(original, MEDIA_LIMITS.thumbnail.maxSide, 'image/webp');
  const display = await resize(original, MEDIA_LIMITS.display.maxSide, 'image/webp');
  return {
    fileName: fileNameFor(source, type),
    contentType: type,
    original,
    sha256: await sha256Hex(original),
    thumbnail,
    display,
  };
}

/** The bytes as a stream, as an upload body arrives. */
function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Starts the upload, stores its three parts, and finalizes it with the links asked for. */
async function store(
  ctx: UploadContext,
  source: Source,
  prepared: Prepared,
  input: UploadInput,
  primary: boolean | undefined,
  key: string,
): Promise<UploadedPicture> {
  const started = await ctx.run(
    ops.createUpload,
    {
      fileName: prepared.fileName,
      contentType: prepared.contentType,
      size: prepared.original.byteLength,
      sha256: prepared.sha256,
      source: source.label,
      ...(input.productId ? { productId: input.productId } : {}),
    },
    `${key}:start`,
  );
  const intent = started.result as { intentId: string };
  const parts = [
    ['original', prepared.original, prepared.contentType],
    ['thumbnail', prepared.thumbnail, 'image/webp'],
    ['display', prepared.display, 'image/webp'],
  ] as const;
  for (const [part, bytes, type] of parts) {
    let upload: Awaited<ReturnType<typeof openUpload>>;
    try {
      upload = await openUpload(ctx.db, ctx.caller, ctx.shopId, intent.intentId, part);
    } catch (error) {
      // A retry with the same key after the upload finished: finalize answers as before.
      if (error instanceof AppError && error.code === 'upload_finalized') break;
      throw error;
    }
    await acceptPart(
      ctx.deps,
      ctx.db,
      ctx.caller,
      upload,
      streamOf(bytes),
      bytes.byteLength,
      type as MediaType,
      ctx.requestId,
    );
  }
  const finished = await ctx.run(
    ops.finalizeUpload,
    {
      intentId: intent.intentId,
      ...(input.productId
        ? {
            productId: input.productId,
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
            ...(input.variantIds !== undefined ? { variantIds: input.variantIds } : {}),
            ...(input.role !== undefined ? { role: input.role } : {}),
            ...(input.altText !== undefined ? { altText: input.altText } : {}),
            ...(primary !== undefined ? { primary } : {}),
          }
        : {}),
    },
    `${key}:finalize`,
  );
  const result = finished.result as Omit<UploadedPicture, 'source'>;
  return { source: source.label, media: result.media, links: result.links };
}

/** Records a picture that failed before its upload started, as a refused start would be. */
async function auditFailure(ctx: UploadContext, failed: FailedPicture, error: AppError) {
  try {
    await ctx.audit.send([
      auditEvent(
        {
          shopId: ctx.shopId,
          caller: ctx.caller,
          requestId: ctx.requestId,
          attemptId: null,
          idempotencyKey: null,
        },
        {
          action: ops.createUpload.audit.action,
          phase: 'outcome',
          outcome: 'failed',
          target_type: 'media_upload',
          target_id: null,
          error: { code: error.code, status: error.status },
          context: { source: failed.source },
        },
      ),
    ]);
  } catch (sendError) {
    ctx.deps.logger.error('audit_failure_event_not_recorded', {
      requestId: ctx.requestId,
      error: String(sendError),
    });
  }
}

/**
 * Uploads each picture in order and reports each one. Refusals of the whole call (permission,
 * input, media not set up) throw; a picture that fails is listed under `failed`.
 */
export async function uploadPictures(
  ctx: UploadContext,
  rawInput: Record<string, unknown>,
  idempotencyKey: string | null,
): Promise<UploadPicturesResult> {
  const composite = ops.uploadPictures;
  await authorizeShopCaller(ctx.db, ctx.caller, ctx.shopId, composite);
  const parsed = composite.input.safeParse(rawInput);
  if (!parsed.success) {
    throw errors.validation(
      parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
    );
  }
  const input = parsed.data as UploadInput;
  if (input.urls === undefined && input.file === undefined) {
    throw errors.validation([{ path: 'urls', message: 'Give the pictures’ web addresses.' }]);
  }
  if (!input.productId && (input.scope || input.variantIds || input.role || input.primary)) {
    throw errors.validation([{ path: 'productId', message: 'Name the product to link to.' }]);
  }
  const config = ctx.deps.media;
  if (!config?.imaging || !mediaDelivery(ctx.deps)) {
    throw new AppError(
      503,
      'media_unavailable',
      'Uploading pictures by web address is not set up on this server.',
      'failed',
    );
  }
  const list = sources(input, config.publicUrl);
  if (list.length > ops.PICTURES_PER_UPLOAD) {
    throw errors.validation([
      { path: 'urls', message: `At most ${ops.PICTURES_PER_UPLOAD} pictures per call.` },
    ]);
  }
  const [shop] = await ctx.db.transaction(
    { shopId: ctx.shopId, userId: ctx.caller.userId, readOnly: true },
    (tx) =>
      tx.query<{ original_max_side: number | null }>(
        'select media_original_max_side as original_max_side from shops where id = $1',
        [ctx.shopId],
      ),
  );
  const originalMaxSide = shop?.original_max_side ?? null;
  // Each picture's steps add a suffix to the call's key; a long key is hashed so they stay
  // within the 200-character limit.
  const base = !idempotencyKey
    ? crypto.randomUUID()
    : idempotencyKey.length > 150
      ? await sha256Hex(new TextEncoder().encode(idempotencyKey))
      : idempotencyKey;
  const uploaded: UploadedPicture[] = [];
  const failed: FailedPicture[] = [];
  for (const [index, item] of list.entries()) {
    if ('failed' in item) {
      failed.push(item.failed);
      await auditFailure(ctx, item.failed, refused(item.failed.code, item.failed.message));
      continue;
    }
    // primary applies to the first picture that goes in.
    const primary = uploaded.length === 0 ? input.primary : undefined;
    let started = false;
    try {
      const prepared = await prepare(ctx, item.source, originalMaxSide);
      started = true;
      uploaded.push(await store(ctx, item.source, prepared, input, primary, `${base}:${index}`));
    } catch (error) {
      const e =
        error instanceof AppError
          ? error
          : refused('upload_interrupted', 'The picture could not be uploaded. Try again.');
      if (!(error instanceof AppError)) {
        ctx.deps.logger.error('picture_upload_failed', {
          requestId: ctx.requestId,
          error: String(error),
        });
      }
      const entry = { source: item.source.label, code: e.code, message: e.message };
      failed.push(entry);
      // Once the upload started, its own steps recorded the failure.
      if (!started) await auditFailure(ctx, entry, e);
    }
  }
  return { uploaded, failed };
}
