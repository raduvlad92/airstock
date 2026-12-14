import {
  type AmazonMarketplace,
  type AmazonRegion,
  amazonMarketplace,
  type Caller,
  execute,
  ops,
  type PipelineDeps,
} from '@airstock/core';
import type { TokenCipher } from '@airstock/shopify';
import type { AmazonApi, LwaAuth, MarketplaceParticipation } from './spapi.ts';

// Connecting an Amazon seller account (ADR 0039). With Airstock's own developer app the seller
// approves access in Seller Central (website authorization); a seller can instead authorize their
// own private app and give its credentials and refresh token.

export interface AmazonApp {
  /** The app's ID in Solution Provider Portal (amzn1.sp.solution.…). */
  appId: string;
  /** Login with Amazon credentials of the app. */
  clientId: string;
  clientSecret: string;
  /** https://…/amazon/oauth/callback, registered with the app. */
  redirectUri: string;
  /** The app is still a draft: Seller Central authorizes it only with version=beta. */
  beta: boolean;
}

export interface AmazonConfig {
  cipher: TokenCipher;
  /** Airstock's developer app; null when only a seller's own app can connect. */
  app: AmazonApp | null;
  /** Login with Amazon for one developer app (tests pass a fake). */
  lwa(clientId: string, clientSecret: string): LwaAuth;
  /** The Selling Partner API for one account (tests pass a fake). */
  api(input: { region: AmazonRegion; auth: LwaAuth; refreshToken: string }): AmazonApi;
}

export interface AmazonDeps extends PipelineDeps {
  amazon: AmazonConfig;
  /** Publishes committed outbox rows now; the cron sweeper covers anything missed. */
  dispatch?: () => Promise<unknown>;
}

export class AmazonNotConnectedError extends Error {
  constructor() {
    super('This Amazon account is not connected.');
    this.name = 'AmazonNotConnectedError';
  }
}

export function amazonTokenContext(
  shopId: string,
  sellingPartnerId: string,
  kind: 'refresh' | 'client_secret',
): string {
  return `airstock:amazon-token:v1:${shopId}:${sellingPartnerId}:${kind}`;
}

/** Seller Central's consent page for the app, in the marketplace's Seller Central. */
export function consentUrl(input: {
  marketplace: AmazonMarketplace;
  app: AmazonApp;
  state: string;
}): string {
  const url = new URL('/apps/authorize/consent', input.marketplace.sellerCentral);
  url.searchParams.set('application_id', input.app.appId);
  url.searchParams.set('state', input.state);
  url.searchParams.set('redirect_uri', input.app.redirectUri);
  if (input.app.beta) url.searchParams.set('version', 'beta');
  return url.toString();
}

/** The marketplaces to show: those the seller sells in, in the same region as the chosen one. */
export function marketplacesFor(
  home: AmazonMarketplace,
  participations: MarketplaceParticipation[],
): Array<{ id: string; name: string; countryCode: string; currency: string }> {
  const out = participations
    .filter((p) => p.participating)
    .map((p) => ({ p, known: amazonMarketplace(p.id) }))
    .filter(({ known }) => known?.region === home.region)
    .map(({ p, known }) => ({
      id: p.id,
      name: known?.name ?? p.name,
      countryCode: p.countryCode,
      currency: p.currency || known!.currency,
    }));
  if (!out.some((m) => m.id === home.id)) {
    out.unshift({
      id: home.id,
      name: home.name,
      countryCode: home.country,
      currency: home.currency,
    });
  }
  return out.slice(0, 30);
}

/**
 * Stores a connection whose refresh token was just obtained: checks it by listing the seller's
 * marketplaces, encrypts the secrets, and runs amazon.connections.connect as the person.
 */
export async function completeAmazonConnect(
  deps: AmazonDeps,
  input: {
    caller: Caller;
    shopId: string;
    requestId: string;
    sellingPartnerId: string;
    marketplaceId: string;
    refreshToken: string;
    /** The seller's own app; absent for Airstock's app. */
    ownApp?: { clientId: string; clientSecret: string } | null;
  },
): Promise<{ connectionId: string; marketplaces: number }> {
  const home = amazonMarketplace(input.marketplaceId);
  if (!home) throw new Error('Unknown Amazon marketplace.');
  const app = input.ownApp ?? deps.amazon.app;
  if (!app) throw new Error('No Amazon developer app is configured.');
  const auth = deps.amazon.lwa(app.clientId, app.clientSecret);
  const api = deps.amazon.api({ region: home.region, auth, refreshToken: input.refreshToken });
  const participations = await api.marketplaceParticipations();
  const marketplaces = marketplacesFor(home, participations);
  const { cipher } = deps.amazon;
  const connected = await execute(deps, ops.connectAmazonAccount, {
    caller: input.caller,
    shopId: input.shopId,
    requestId: input.requestId,
    input: {
      sellingPartnerId: input.sellingPartnerId,
      region: home.region,
      homeMarketplaceId: home.id,
      marketplaces,
      tokenKeyId: cipher.keyId,
      refreshTokenCiphertext: await cipher.encrypt(
        input.refreshToken,
        amazonTokenContext(input.shopId, input.sellingPartnerId, 'refresh'),
      ),
      clientId: input.ownApp?.clientId ?? null,
      clientSecretCiphertext: input.ownApp
        ? await cipher.encrypt(
            input.ownApp.clientSecret,
            amazonTokenContext(input.shopId, input.sellingPartnerId, 'client_secret'),
          )
        : null,
    },
  });
  await deps.dispatch?.().catch(() => {});
  return {
    connectionId: (connected.result as { connectionId: string }).connectionId,
    marketplaces: marketplaces.length,
  };
}

export interface ConnectedAccount {
  connectionId: string;
  sellingPartnerId: string;
  region: AmazonRegion;
  marketplaces: Array<{ id: string; name: string; currency: string }>;
  api: AmazonApi;
}

/** The API client for a stored connection (its own app, or Airstock's). */
export async function connectedAccount(
  deps: AmazonDeps,
  shopId: string,
  connectionId: string,
): Promise<ConnectedAccount> {
  const [row] = await deps.db.transaction({ shopId, userId: null, readOnly: true }, (tx) =>
    tx.query<{
      selling_partner_id: string;
      region: AmazonRegion;
      marketplaces: Array<{ id: string; name: string; currency: string }>;
      status: string;
      token_key_id: string;
      refresh_token_ciphertext: string | null;
      client_id: string | null;
      client_secret_ciphertext: string | null;
    }>(
      `select selling_partner_id, region, marketplaces, status, token_key_id,
         refresh_token_ciphertext, client_id, client_secret_ciphertext
       from amazon_connections where id = $1`,
      [connectionId],
    ),
  );
  if (row?.status !== 'active' || !row.refresh_token_ciphertext) {
    throw new AmazonNotConnectedError();
  }
  const { cipher } = deps.amazon;
  if (row.token_key_id !== cipher.keyId) {
    throw new Error(`Amazon token key ${row.token_key_id} is not loaded.`);
  }
  const context = (kind: 'refresh' | 'client_secret') =>
    amazonTokenContext(shopId, row.selling_partner_id, kind);
  let credentials: { clientId: string; clientSecret: string };
  if (row.client_id && row.client_secret_ciphertext) {
    credentials = {
      clientId: row.client_id,
      clientSecret: await cipher.decrypt(row.client_secret_ciphertext, context('client_secret')),
    };
  } else if (deps.amazon.app) {
    credentials = deps.amazon.app;
  } else {
    throw new Error('Airstock’s Amazon app is not configured on this server.');
  }
  const refreshToken = await cipher.decrypt(row.refresh_token_ciphertext, context('refresh'));
  return {
    connectionId,
    sellingPartnerId: row.selling_partner_id,
    region: row.region,
    marketplaces: row.marketplaces,
    api: deps.amazon.api({
      region: row.region,
      auth: deps.amazon.lwa(credentials.clientId, credentials.clientSecret),
      refreshToken,
    }),
  };
}
