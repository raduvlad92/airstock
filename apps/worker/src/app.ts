import type { AmazonConfig } from '@airstock/amazon';
import {
  AppError,
  type AuditSink,
  authenticateApiToken,
  type Caller,
  errors,
  type FileAccess,
  type Logger,
  sessionCaller,
  uuidv7,
  type WebhookSecretCipher,
} from '@airstock/core';
import type { Database, DatabaseHooks } from '@airstock/db';
import type { FontLoader } from '@airstock/pdf';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { mountAmazon } from './amazon.ts';
import { mountFileRoutes } from './files.ts';
import { notFoundPage } from './home.ts';
import { type McpAuthConfig, mountMcp } from './mcp.ts';
import { isUploadRequest, type MediaConfig, mountMedia } from './media.ts';
import { mountPurchasingRoutes } from './purchasing.ts';
import { limitKindFor, type RateLimiter, RequestLimits } from './rate-limit.ts';
import { mountRestRoutes } from './rest.ts';
import { type FileStore, mountScanTest } from './scan.ts';
import { type JobMessage, mountShopify, type ShopifyAppConfig } from './shopify.ts';
import { mountWeb, readSession, sameOrigin, type WebConfig } from './web.ts';

export interface AppDeps {
  /** A database handle for one request; the app closes it when the request ends. */
  database(hooks?: DatabaseHooks): Database;
  audit: AuditSink;
  mcp: McpAuthConfig | null;
  /** Sign-in, connect consent, and dashboard pages; off until WorkOS is configured. */
  web: WebConfig | null;
  /** Shopify install, webhooks, and mapping; off until the app credentials are set. */
  shopify?: ShopifyAppConfig | null;
  /** Amazon seller accounts (ADR 0039); off until the token key is set. */
  amazon?: AmazonConfig | null;
  /** The jobs queue, for work a request commits and hands off (a Shopify order, say). */
  jobs?: { send(message: JobMessage, delaySeconds?: number): Promise<void> };
  /**
   * Runs a committed job right after the response, on its own database handle, instead of
   * waiting for the queue to deliver it (seconds). The queued copy is the safety net.
   */
  runJobNow?: (message: JobMessage) => Promise<void>;
  /** Publishes committed outbox rows to the jobs queue now instead of at the next sweep. */
  dispatch?: (db: Database) => Promise<number>;
  /** File storage (R2): scan-test results. */
  files?: FileStore;
  /** Media storage, hashing, and link signing (ADR 0015); media is off when absent. */
  media?: MediaConfig;
  /** Request rate limits per caller (ADR 0011); none when absent. */
  rateLimiter?: RateLimiter;
  /** Loads the PDF fonts (ADR 0019) for purchase order PDFs; the download is off when absent. */
  fonts?: FontLoader;
  /** Encrypts webhook signing secrets (D14); creating a webhook is refused when absent. */
  webhookSecrets?: WebhookSecretCipher | null;
  logger: Logger;
}

/** The app's file store as operations see it (imports and exports read and write files). */
export function fileAccess(deps: Pick<AppDeps, 'files'>): { files?: FileAccess } {
  const files = deps.files;
  if (!files) return {};
  return {
    files: {
      get: (key) => files.get(key),
      put: (key, body, contentType) => files.put(key, body, contentType),
      delete: async (key) => {
        await files.delete?.(key);
      },
    },
  };
}

export type AppEnv = {
  Variables: {
    requestId: string;
    db: Database;
    /** The audit sink for this request, timed for the Server-Timing header. */
    audit: AuditSink;
    caller: Caller;
    /** Set when the request committed outbox events. */
    outboxWritten: boolean;
  };
};

export function problem(error: AppError, requestId: string): Response {
  return new Response(JSON.stringify(error.toProblem(requestId)), {
    status: error.status,
    headers: {
      'content-type': 'application/problem+json',
      'x-request-id': requestId,
      ...(error.status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
    },
  });
}

const UPLOAD_PATH = /^\/api\/v1\/shops\/[^/]+\/imports\/[^/]+\/file$/;
const CLIENT_EVENTS_PATH = /^\/api\/v1\/shops\/[^/]+\/activity\/client-events$/;

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();
  const limits = new RequestLimits(deps.rateLimiter, deps.logger);

  app.use('*', async (c, next) => {
    const started = performance.now();
    c.set('requestId', uuidv7());
    // Per-request measurements (plan Section 10): transactions, SQL statements, database time,
    // and awaited queue sends, reported in Server-Timing and one log line.
    const stats = { tx: 0, sql: 0, dbMs: 0, sends: 0, events: 0, queueMs: 0 };
    const db = deps.database({
      onTransactionEnd: (t) => {
        stats.tx++;
        stats.sql += t.statements;
        stats.dbMs += t.durationMs;
      },
    });
    c.set('db', db);
    c.set('audit', {
      async send(events) {
        const t = performance.now();
        try {
          await deps.audit.send(events);
        } finally {
          stats.sends++;
          stats.events += events.length;
          stats.queueMs += performance.now() - t;
        }
      },
    });
    try {
      await next();
    } finally {
      await db.close();
    }
    c.header('x-request-id', c.get('requestId'));
    const ms = (n: number) => n.toFixed(1);
    c.header(
      'server-timing',
      [
        `app;dur=${ms(performance.now() - started)}`,
        `db;dur=${ms(stats.dbMs)};desc="tx ${stats.tx}, sql ${stats.sql}"`,
        `queue;dur=${ms(stats.queueMs)};desc="sends ${stats.sends}, events ${stats.events}"`,
      ].join(', '),
    );
    deps.logger.info?.('request_stats', {
      method: c.req.method,
      route: c.req.routePath,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
      ...stats,
      dbMs: Math.round(stats.dbMs),
      queueMs: Math.round(stats.queueMs),
    });
    // Publish committed outbox events now (a Shopify push, say) instead of at the next cron
    // sweep, after the response, on a handle of its own. The sweep still covers failures.
    if (c.get('outboxWritten') && deps.dispatch) {
      const dispatch = deps.dispatch;
      const publish = (async () => {
        const own = deps.database();
        try {
          await dispatch(own);
        } catch (error) {
          deps.logger.error('outbox_dispatch_failed', { error: String(error) });
        } finally {
          await own.close();
        }
      })();
      try {
        c.executionCtx.waitUntil(publish);
      } catch {
        // No execution context outside Workers (tests): the publish simply runs.
      }
    }
  });

  // 1 MB for every request, except file uploads, which their routes limit themselves.
  const smallBodies = bodyLimit({
    maxSize: 1024 * 1024,
    onError: () =>
      problem(errors.validation([{ path: 'body', message: 'At most 1 MB.' }]), uuidv7()),
  });
  // Import uploads and media uploads stream to storage under their own limits
  // (20 MB CSV; 20 MB images, 50 MB attachments).
  app.use('*', (c, next) =>
    (UPLOAD_PATH.test(c.req.path) && c.req.method === 'PUT') ||
    isUploadRequest(c.req.method, c.req.path)
      ? next()
      : smallBodies(c, next),
  );

  // Only authenticated callers are served (plan P3). A request without a valid credential is
  // answered here, before anything is written to the audit queue.
  app.use('/api/v1/*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    let caller: Caller | null = null;
    if (token) {
      caller = await authenticateApiToken(c.get('db'), token);
    } else if (deps.web && c.req.header('x-airstock-request') === '1' && sameOrigin(c, deps.web)) {
      // The dashboard: a session cookie, plus a custom header that a cross-site page cannot send
      // without a CORS preflight, which Airstock never approves.
      const session = await readSession(c, deps.web);
      if (session) caller = sessionCaller(session.uid);
    }
    if (!caller) return problem(errors.unauthenticated(), c.get('requestId'));
    const kind = limitKindFor(caller);
    const refused =
      (kind ? await limits.check(c, caller, kind, caller.id) : null) ??
      (c.req.method === 'POST' && CLIENT_EVENTS_PATH.test(c.req.path)
        ? await limits.check(c, caller, 'client_events', caller.userId ?? caller.id)
        : null);
    if (refused) return refused;
    c.set('caller', caller);
    await next();
  });

  mountFileRoutes(app, deps);
  mountPurchasingRoutes(app, deps);
  mountRestRoutes(app, deps);
  mountMedia(app, deps);
  mountMcp(app, deps, limits);
  mountWeb(app, deps);
  mountShopify(app, deps);
  mountAmazon(app, deps);
  mountScanTest(app, deps);

  app.notFound((c) => {
    // A person following a bad link gets a page; API clients keep the problem document.
    const page =
      (c.req.method === 'GET' || c.req.method === 'HEAD') &&
      (c.req.header('accept') ?? '').includes('text/html') &&
      !c.req.path.startsWith('/api/');
    if (page) return notFoundPage();
    return problem(errors.notFound('Route'), c.get('requestId') ?? uuidv7());
  });
  app.onError((error, c) => {
    const requestId = c.get('requestId') ?? uuidv7();
    if (error instanceof AppError) return problem(error, requestId);
    deps.logger.error('unhandled_error', { requestId, error: String(error) });
    return problem(errors.internal(), requestId);
  });

  return app;
}
