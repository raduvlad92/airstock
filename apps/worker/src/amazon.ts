import {
  AmazonApiError,
  type AmazonConfig,
  type AmazonDeps,
  completeAmazonConnect,
  consentUrl,
  httpAmazonApi,
  httpLwaAuth,
} from '@airstock/amazon';
import { AppError, amazonMarketplace, errors, execute, ops, sessionCaller } from '@airstock/core';
import { TokenCipher } from '@airstock/shopify';
import type { Context, Hono } from 'hono';
import { type AppDeps, type AppEnv, problem } from './app.ts';
import type { Env } from './env.ts';
import { messagePage } from './html.ts';
import {
  clearCookie,
  constantTimeEqual,
  cookie,
  nowSeconds,
  readCookie,
  seal,
  unseal,
} from './session.ts';
import { readSession, sameOrigin, type WebConfig } from './web.ts';

// Connecting an Amazon seller account (ADR 0039). The dashboard sends the seller to Seller
// Central of the chosen marketplace to approve Airstock's app; Amazon sends them back here with a
// code that becomes a refresh token. A seller can instead give the credentials of their own
// private app (self-authorization). Either way the account's listings and orders are then read
// by the channel refresh job.

const CONNECT_COOKIE = '__Host-airstock_amazon';
const CONNECT_TTL_SECONDS = 10 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface ConnectFlow {
  state: string;
  shopId: string;
  marketplaceId: string;
  uid: string;
  exp: number;
}

/** Amazon needs the token key and the public URL; Airstock's own app is optional. */
let amazonConfig: Promise<AmazonConfig | null> | null = null;
export function amazonConfigFromEnv(env: Env): Promise<AmazonConfig | null> {
  amazonConfig ??= (async () => {
    if (!env.AMAZON_TOKEN_KEY || !env.PUBLIC_URL) return null;
    const app =
      env.AMAZON_APP_ID && env.AMAZON_LWA_CLIENT_ID && env.AMAZON_LWA_CLIENT_SECRET
        ? {
            appId: env.AMAZON_APP_ID,
            clientId: env.AMAZON_LWA_CLIENT_ID,
            clientSecret: env.AMAZON_LWA_CLIENT_SECRET,
            redirectUri: new URL('/amazon/oauth/callback', env.PUBLIC_URL).href,
            beta: env.AMAZON_APP_BETA === '1',
          }
        : null;
    return {
      cipher: await TokenCipher.fromBase64(env.AMAZON_TOKEN_KEY_ID ?? 'a1', env.AMAZON_TOKEN_KEY),
      app,
      lwa: (clientId, clientSecret) => httpLwaAuth(clientId, clientSecret),
      api: (input) => httpAmazonApi(input),
    };
  })();
  return amazonConfig;
}

/** How the dashboard offers Amazon: Airstock's app, only a seller's own app, or not at all. */
export function amazonMode(config: AmazonConfig | null | undefined): 'app' | 'own' | 'off' {
  if (!config) return 'off';
  return config.app ? 'app' : 'own';
}

function redirect(location: string, cookies: string[] = [], status = 302): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status, headers });
}

const channelsPage = (shopId: string, query: string) => `/app/shops/${shopId}/channels?${query}`;

/** A readable reason for an Amazon failure while connecting. */
function connectFailure(error: unknown): string {
  if (error instanceof AmazonApiError) {
    return error.accessDenied
      ? 'Amazon did not accept these credentials. Check the client ID, client secret, and refresh token, and that the app was authorized for this seller account.'
      : error.message;
  }
  return 'Amazon could not be reached. Try again in a minute.';
}

export function mountAmazon(app: Hono<AppEnv>, deps: AppDeps): void {
  const amazon = deps.amazon;
  const web: WebConfig | null = deps.web;
  if (!amazon || !web) return;
  const amazonDeps = (c: Context<AppEnv>): AmazonDeps => ({
    db: c.get('db'),
    audit: c.get('audit'),
    logger: deps.logger,
    amazon,
    dispatch: deps.dispatch ? () => deps.dispatch!(c.get('db')) : undefined,
  });

  /** Refuses early when the person may not connect sales channels in this shop. */
  async function requireManage(c: Context<AppEnv>, uid: string, shopId: string): Promise<void> {
    const context = await execute(amazonDeps(c), ops.getShopContext, {
      caller: sessionCaller(uid),
      shopId,
      input: {},
      requestId: c.get('requestId'),
    });
    const { permissions } = context.result as { permissions: string[] };
    if (!permissions.includes('connections.manage')) {
      throw errors.forbidden('Requires the connections.manage permission.');
    }
  }

  // Starts from the dashboard, for one shop and marketplace. The flow cookie ties Amazon's
  // redirect to this browser and this user.
  app.get('/amazon/connect', async (c) => {
    const session = await readSession(c, web);
    const self = `/amazon/connect?${new URL(c.req.url).searchParams.toString()}`;
    if (!session) return redirect(`/auth/login?return_to=${encodeURIComponent(self)}`);
    const shopId = c.req.query('shop_id') ?? '';
    const marketplace = amazonMarketplace(c.req.query('marketplace') ?? '');
    if (!UUID.test(shopId) || !marketplace) {
      return messagePage('Choose a marketplace', 'Start again from Channels in the dashboard.');
    }
    if (!amazon.app) {
      return messagePage(
        'Connect with your own app',
        'This Airstock server has no Amazon app yet. In Channels, connect with your own developer app.',
      );
    }
    try {
      await requireManage(c, session.uid, shopId);
    } catch (error) {
      if (error instanceof AppError) return messagePage('Not allowed', error.message, error.status);
      throw error;
    }
    const flow: ConnectFlow = {
      state: crypto.randomUUID(),
      shopId,
      marketplaceId: marketplace.id,
      uid: session.uid,
      exp: nowSeconds() + CONNECT_TTL_SECONDS,
    };
    return redirect(consentUrl({ marketplace, app: amazon.app, state: flow.state }), [
      cookie(
        CONNECT_COOKIE,
        await seal(web.sessionSecret, 'amazon-connect', flow),
        CONNECT_TTL_SECONDS,
      ),
    ]);
  });

  app.get('/amazon/oauth/callback', async (c) => {
    const flow = await unseal<ConnectFlow>(
      web.sessionSecret,
      'amazon-connect',
      readCookie(c.req.header('cookie'), CONNECT_COOKIE),
    );
    const session = await readSession(c, web);
    const state = c.req.query('state') ?? '';
    const code = c.req.query('spapi_oauth_code') ?? '';
    const sellingPartnerId = c.req.query('selling_partner_id') ?? '';
    if (
      !flow ||
      !session ||
      flow.uid !== session.uid ||
      !constantTimeEqual(flow.state, state) ||
      !code ||
      !/^[A-Z0-9]{6,40}$/.test(sellingPartnerId) ||
      !amazon.app
    ) {
      return messagePage('Connection expired', 'Start connecting Amazon again from Channels.');
    }
    try {
      const grant = await amazon
        .lwa(amazon.app.clientId, amazon.app.clientSecret)
        .exchangeCode(code, amazon.app.redirectUri);
      if (!grant.refreshToken) throw new AmazonApiError('Amazon sent no refresh token.', 502, true);
      await completeAmazonConnect(amazonDeps(c), {
        caller: sessionCaller(session.uid),
        shopId: flow.shopId,
        requestId: c.get('requestId'),
        sellingPartnerId,
        marketplaceId: flow.marketplaceId,
        refreshToken: grant.refreshToken,
      });
      return redirect(
        channelsPage(flow.shopId, 'connected=amazon'),
        [clearCookie(CONNECT_COOKIE)],
        303,
      );
    } catch (error) {
      if (error instanceof AppError && error.status < 500) {
        return messagePage('Amazon not connected', error.message, error.status);
      }
      deps.logger.error('amazon_connect_failed', { error: String(error) });
      return messagePage('Amazon not connected', connectFailure(error), 502);
    }
  });

  // Self-authorization: the seller's own private app, its credentials, and a refresh token made
  // with "Authorize app" in Seller Central. Checked against Amazon before anything is stored.
  app.post('/amazon/connect/own-app', async (c) => {
    const requestId = c.get('requestId');
    if (c.req.header('x-airstock-request') !== '1' || !sameOrigin(c, web)) {
      return problem(errors.unauthenticated(), requestId);
    }
    const session = await readSession(c, web);
    if (!session) return problem(errors.unauthenticated(), requestId);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (key: string, max: number) => {
      const value = body?.[key];
      return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
        ? value.trim()
        : null;
    };
    const shopId = text('shopId', 36) ?? '';
    const marketplace = amazonMarketplace(text('marketplaceId', 20) ?? '');
    const sellerId = (text('sellerId', 40) ?? '').toUpperCase();
    const clientId = text('clientId', 200);
    const clientSecret = text('clientSecret', 500);
    const refreshToken = text('refreshToken', 4000);
    const issues = [
      !UUID.test(shopId) && { path: 'shopId', message: 'A shop.' },
      !marketplace && { path: 'marketplaceId', message: 'Choose a marketplace.' },
      !/^[A-Z0-9]{6,40}$/.test(sellerId) && {
        path: 'sellerId',
        message: 'Your Seller ID (Merchant Token), as Seller Central shows it under Account Info.',
      },
      !clientId && { path: 'clientId', message: 'The app’s LWA client ID.' },
      !clientSecret && { path: 'clientSecret', message: 'The app’s LWA client secret.' },
      !refreshToken && { path: 'refreshToken', message: 'The refresh token from “Authorize app”.' },
    ].filter((x): x is { path: string; message: string } => Boolean(x));
    if (issues.length > 0) return problem(errors.validation(issues), requestId);
    await requireManage(c, session.uid, shopId);
    try {
      const done = await completeAmazonConnect(amazonDeps(c), {
        caller: sessionCaller(session.uid),
        shopId,
        requestId,
        sellingPartnerId: sellerId,
        marketplaceId: marketplace!.id,
        refreshToken: refreshToken!,
        ownApp: { clientId: clientId!, clientSecret: clientSecret! },
      });
      return c.json(done, 201);
    } catch (error) {
      if (error instanceof AppError) throw error;
      deps.logger.error('amazon_connect_failed', { error: String(error) });
      return problem(
        errors.unprocessable('amazon_connect_failed', connectFailure(error)),
        requestId,
      );
    }
  });
}
