import {
  AmazonApiError,
  type AmazonDeps,
  AmazonNotConnectedError,
  ReportFormatError,
  refreshAmazonChannel,
} from '@airstock/amazon';
import {
  type Channel,
  claimRefresh,
  failRefresh,
  type Logger,
  saveRefreshStep,
} from '@airstock/core';
import type { Database } from '@airstock/db';
import {
  NotConnectedError,
  refreshShopifyChannel,
  ShopifyApiError,
  type SyncDeps,
} from '@airstock/shopify';

// Runs one step of a sales channel refresh (ADR 0039) for the jobs queue. Returns the delay
// before the next step, or null when the run is over (done, failed, or nothing to do).

/** Steps that fail for a passing reason are tried again this many times, then the run fails. */
const MAX_ATTEMPTS = 8;

function readable(error: unknown): { message: string; retry: boolean } {
  if (error instanceof NotConnectedError || error instanceof AmazonNotConnectedError) {
    return {
      message: 'The connection was removed. Connect it again to see its numbers.',
      retry: false,
    };
  }
  if (error instanceof AmazonApiError) {
    return { message: error.message, retry: error.retryable };
  }
  if (error instanceof ShopifyApiError) {
    if (error.status === 401 || error.status === 403) {
      return {
        message: 'Shopify refused access. Connect the store again from Integrations.',
        retry: false,
      };
    }
    return { message: `Shopify: ${error.message}`, retry: error.retryable };
  }
  if (error instanceof ReportFormatError) return { message: error.message, retry: false };
  return { message: String((error as Error)?.message ?? error), retry: true };
}

export async function runChannelRefresh(
  deps: {
    db: Database;
    logger: Logger;
    shopify: SyncDeps | null;
    amazon: AmazonDeps | null;
  },
  shopId: string,
  channel: Channel,
  connectionId: string,
): Promise<number | null> {
  const state = await claimRefresh(deps.db, shopId, channel, connectionId);
  if (!state) return null;
  try {
    let step: { status: 'done' } | { status: 'again'; delaySeconds: number };
    if (channel === 'shopify') {
      if (!deps.shopify) throw new Error('Shopify is not configured on this server.');
      step = await refreshShopifyChannel(deps.shopify, shopId, connectionId, state);
    } else {
      if (!deps.amazon) throw new Error('Amazon is not configured on this server.');
      step = await refreshAmazonChannel(deps.amazon, shopId, connectionId, state);
    }
    return step.status === 'again' ? step.delaySeconds : null;
  } catch (error) {
    const { message, retry } = readable(error);
    deps.logger.error('channel_refresh_failed', {
      shopId,
      channel,
      connectionId,
      attempts: state.attempts,
      error: String(error),
    });
    if (retry && state.attempts < MAX_ATTEMPTS) {
      // Keep the step: the next message continues where this one stopped.
      await saveRefreshStep(deps.db, shopId, channel, connectionId, state.step, { failed: true });
      return Math.min(600, 15 * 2 ** (state.attempts - 1));
    }
    await failRefresh(deps.db, shopId, channel, connectionId, message);
    return null;
  }
}
