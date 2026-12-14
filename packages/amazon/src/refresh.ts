import {
  AMAZON_ORDER_DAYS,
  amazonMarketplace,
  type ChannelListing,
  dropListingsNotSeenSince,
  finishRefresh,
  type RefreshState,
  replaceSalesSince,
  saveListings,
  saveRefreshStep,
} from '@airstock/core';
import { type AmazonDeps, connectedAccount } from './connect.ts';
import { ORDERS_REPORT, salesFromOrdersReport } from './report.ts';
import { AmazonApiError, type ListingItem } from './spapi.ts';

// One Amazon account's refresh (ADR 0039): the order report is requested first, so Amazon
// prepares it while the listings are read marketplace by marketplace; then the run waits for the
// report and replaces the window's order lines with it.

export type AmazonStep = { status: 'done' } | { status: 'again'; delaySeconds: number };

interface Step {
  runStartedAt?: string;
  reportId?: string;
  reportRequestedAt?: string;
  /** The report's first day: lines ordered since are replaced by the report's. */
  salesFrom?: string;
  /** Index into the connection's marketplaces; past the end once listings are read. */
  market?: number;
  pageToken?: string | null;
  /** Restarts a search after Amazon's 1,000-item paging limit. */
  createdAfter?: string | null;
  pagesInWindow?: number;
}

/** searchListingsItems pages through at most 1,000 items: restart the search before that. */
const MAX_PAGES_PER_SEARCH = 45;
/** Give up on a report Amazon has not prepared after this long. */
const REPORT_TIMEOUT_MS = 45 * 60 * 1000;

export function listingOfItem(marketplaceId: string, item: ListingItem): ChannelListing {
  const market = amazonMarketplace(marketplaceId);
  return {
    externalId: `${marketplaceId}/${item.sku}`,
    marketplaceId,
    externalProductId: item.asin,
    sku: item.sku,
    title: item.title,
    status: item.statuses.includes('BUYABLE') ? 'active' : 'inactive',
    price: item.price,
    currency: item.currency ?? market?.currency ?? null,
    url: item.asin && market ? `${market.storefront}/dp/${item.asin}` : null,
  };
}

export async function refreshAmazonChannel(
  deps: AmazonDeps,
  shopId: string,
  connectionId: string,
  state: RefreshState,
  { budgetMs = 25_000, now = () => Date.now() } = {},
): Promise<AmazonStep> {
  const started = now();
  const step: Step = { ...(state.step as Step) };
  step.runStartedAt ??= new Date().toISOString();
  const account = await connectedAccount(deps, shopId, connectionId);
  const marketplaceIds = account.marketplaces.map((m) => m.id).slice(0, 25);
  const pause = async (delaySeconds: number): Promise<AmazonStep> => {
    await saveRefreshStep(deps.db, shopId, 'amazon', connectionId, { ...step });
    return { status: 'again', delaySeconds };
  };

  if (!step.reportId) {
    const from = new Date(Date.now() - AMAZON_ORDER_DAYS * 24 * 60 * 60 * 1000);
    step.salesFrom = from.toISOString();
    step.reportId = await account.api.createReport({
      reportType: ORDERS_REPORT,
      marketplaceIds,
      dataStartTime: from.toISOString(),
    });
    step.reportRequestedAt = new Date().toISOString();
    step.market = 0;
    await saveRefreshStep(deps.db, shopId, 'amazon', connectionId, { ...step });
  }

  // Listings, one marketplace at a time.
  while ((step.market ?? 0) < account.marketplaces.length) {
    const marketplaceId = account.marketplaces[step.market ?? 0]!.id;
    const page = await account.api.searchListings(account.sellingPartnerId, marketplaceId, {
      pageToken: step.pageToken ?? null,
      createdAfter: step.createdAfter ?? null,
    });
    const refreshedAt = new Date();
    await deps.db.transaction({ shopId, userId: null }, (tx) =>
      saveListings(
        tx,
        'amazon',
        connectionId,
        page.items.map((item) => listingOfItem(marketplaceId, item)),
        refreshedAt,
      ),
    );
    step.pagesInWindow = (step.pagesInWindow ?? 0) + 1;
    const last = page.items.at(-1);
    if (page.nextToken && step.pagesInWindow >= MAX_PAGES_PER_SEARCH && last?.createdDate) {
      step.pageToken = null;
      step.createdAfter = last.createdDate;
      step.pagesInWindow = 0;
    } else if (page.nextToken) {
      step.pageToken = page.nextToken;
    } else {
      await deps.db.transaction({ shopId, userId: null }, (tx) =>
        dropListingsNotSeenSince(tx, 'amazon', connectionId, new Date(step.runStartedAt!), [
          marketplaceId,
        ]),
      );
      step.market = (step.market ?? 0) + 1;
      step.pageToken = null;
      step.createdAfter = null;
      step.pagesInWindow = 0;
    }
    if (now() - started >= budgetMs) return pause(1);
  }
  // Marketplaces no longer in the account: their listings go.
  await deps.db.transaction({ shopId, userId: null }, (tx) =>
    tx.query(
      `delete from channel_listings where channel = 'amazon' and connection_id = $1
         and not (marketplace_id = any($2::text[]))`,
      [connectionId, marketplaceIds],
    ),
  );

  // The order report.
  const report = await account.api.getReport(step.reportId);
  if (report.status === 'IN_QUEUE' || report.status === 'IN_PROGRESS') {
    if (Date.now() - new Date(step.reportRequestedAt!).getTime() > REPORT_TIMEOUT_MS) {
      throw new AmazonApiError(
        'Amazon did not prepare the order report within 45 minutes. The next refresh tries again.',
        0,
        false,
      );
    }
    return pause(30);
  }
  if (report.status === 'FATAL') {
    throw new AmazonApiError(
      'Amazon could not prepare the order report. The next refresh tries again.',
      0,
      false,
    );
  }
  // CANCELLED: Amazon cancels a report with no data, so no orders in the window.
  const sales =
    report.status === 'DONE' && report.documentId
      ? salesFromOrdersReport(await account.api.getReportDocument(report.documentId))
      : [];
  await deps.db.transaction({ shopId, userId: null }, (tx) =>
    replaceSalesSince(
      tx,
      'amazon',
      connectionId,
      new Date(step.salesFrom!),
      marketplaceIds,
      sales.filter((s) => s.marketplaceId && marketplaceIds.includes(s.marketplaceId)),
      new Date(),
    ),
  );
  await finishRefresh(deps.db, shopId, 'amazon', connectionId);
  return { status: 'done' };
}
