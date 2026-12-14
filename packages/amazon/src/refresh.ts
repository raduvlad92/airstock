import {
  AMAZON_ORDER_DAYS,
  amazonMarketplace,
  type ChannelListing,
  dropListingsNotSeenSince,
  type FeeEstimate,
  finishRefresh,
  type RefreshState,
  replaceRecordFinanceLines,
  replaceSalesSince,
  saveFeeEstimates,
  saveListings,
  saveRefreshStep,
  saveShippingTemplates,
} from '@airstock/core';
import { type AmazonDeps, connectedAccount } from './connect.ts';
import { financeLinesOf } from './finances.ts';
import { ORDERS_REPORT, salesFromOrdersReport } from './report.ts';
import { AmazonApiError, type ListingItem } from './spapi.ts';

// One Amazon account's refresh (ADR 0039, ADR 0040). The order report is requested first, so
// Amazon prepares it while the rest is read:
//   1. listings, marketplace by marketplace, with fulfillment, quantity, shipping template, issues;
//   2. the shipping templates of each marketplace (at most twice a day);
//   3. finance transactions posted since the last read (fees, refunds, reimbursements);
//   4. Amazon's fee estimate for each listing on sale (when its price changed or daily);
//   5. the order report, which replaces the window's order lines.
// A part Amazon refuses for a missing role (403) is skipped with a warning the page shows; the
// rest still runs. Each step stops after its time budget and continues with the next message.

export type AmazonStep = { status: 'done' } | { status: 'again'; delaySeconds: number };

interface Step {
  runStartedAt?: string;
  reportId?: string | null;
  reportRequestedAt?: string;
  /** The report's first day: lines ordered since are replaced by the report's. */
  salesFrom?: string;
  /** Index into the connection's marketplaces; past the end once listings are read. */
  market?: number;
  pageToken?: string | null;
  /** Restarts a search after Amazon's 1,000-item paging limit. */
  createdAfter?: string | null;
  pagesInWindow?: number;
  templatesMarket?: number;
  financeFrom?: string;
  financeTo?: string;
  financeToken?: string | null;
  financeDone?: boolean;
  estimatesDone?: boolean;
  warnings?: string[];
}

/** searchListingsItems pages through at most 1,000 items: restart the search before that. */
const MAX_PAGES_PER_SEARCH = 45;
/** Give up on a report Amazon has not prepared after this long. */
const REPORT_TIMEOUT_MS = 45 * 60 * 1000;
/** Finance transactions read on the first refresh. */
const FINANCE_FIRST_DAYS = 60;
/** Read again before the last read: transactions posted late, deferred ones changing. */
const FINANCE_OVERLAP_MS = 2 * 24 * 60 * 60 * 1000;
/** Shipping templates are read again after this long. */
const TEMPLATES_TTL = '12 hours';
/** Fee estimates are read again after this long, or when the price changed. */
const ESTIMATE_TTL = '24 hours';
/** The Product Fees API allows one call every two seconds. */
const FEES_PAUSE_MS = 2100;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a role missing on the seller's app keeps Airstock from reading. */
const ROLE_WARNINGS = {
  report:
    'Amazon did not allow the order report. In Solution Provider Portal, give your app the Inventory and Order Tracking role (or Pricing), then authorize it again and reconnect.',
  templates:
    'Amazon did not allow reading shipping templates. Give your app the Product Listing role, then authorize it again and reconnect.',
  finances:
    'Amazon did not allow reading fees and refunds. Give your app the Finance and Accounting role, then authorize it again and reconnect.',
  estimates:
    'Amazon did not allow fee estimates. Give your app the Pricing role, then authorize it again and reconnect.',
};

export function fulfillmentOf(item: ListingItem): 'channel' | 'merchant' | null {
  const channels = item.fulfillmentChannels ?? [];
  if (channels.some((c) => c.startsWith('AMAZON'))) return 'channel';
  if (channels.includes('DEFAULT')) return 'merchant';
  return null;
}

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
    details: {
      productType: item.productType ?? null,
      condition: item.condition ?? null,
      fulfillment: fulfillmentOf(item),
      fulfillmentCode:
        (item.fulfillmentChannels ?? []).find((c) => c.startsWith('AMAZON')) ??
        ((item.fulfillmentChannels ?? []).includes('DEFAULT') ? 'DEFAULT' : null),
      quantity: item.quantity ?? null,
      shippingTemplateId: item.shippingTemplateId ?? null,
      issues: item.issues ?? [],
      image: item.image ?? null,
    },
  };
}

/** Runs a part that a missing role may forbid: a refusal becomes a warning. */
async function optional(step: Step, warning: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AmazonApiError && error.accessDenied && error.status === 403) {
      step.warnings = [...new Set([...(step.warnings ?? []), warning])];
      return;
    }
    throw error;
  }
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
  const outOfTime = () => now() - started >= budgetMs;
  const pause = async (delaySeconds: number): Promise<AmazonStep> => {
    await saveRefreshStep(deps.db, shopId, 'amazon', connectionId, { ...step });
    return { status: 'again', delaySeconds };
  };

  if (step.reportId === undefined) {
    const from = new Date(Date.now() - AMAZON_ORDER_DAYS * 24 * 60 * 60 * 1000);
    step.salesFrom = from.toISOString();
    step.reportId = null;
    await optional(step, ROLE_WARNINGS.report, async () => {
      step.reportId = await account.api.createReport({
        reportType: ORDERS_REPORT,
        marketplaceIds,
        dataStartTime: from.toISOString(),
      });
    });
    step.reportRequestedAt = new Date().toISOString();
    step.market = 0;
    await saveRefreshStep(deps.db, shopId, 'amazon', connectionId, { ...step });
  }

  // 1. Listings, one marketplace at a time.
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
    if (outOfTime()) return pause(1);
  }
  // Marketplaces no longer in the account: their listings go.
  await deps.db.transaction({ shopId, userId: null }, (tx) =>
    tx.query(
      `delete from channel_listings where channel = 'amazon' and connection_id = $1
         and not (marketplace_id = any($2::text[]))`,
      [connectionId, marketplaceIds],
    ),
  );

  // 2. Shipping templates, per marketplace, when the last read is old.
  if (step.templatesMarket === undefined) {
    const [fresh] = await deps.db.transaction({ shopId, userId: null, readOnly: true }, (tx) =>
      tx.query<{ fresh: boolean }>(
        `select coalesce(min(refreshed_at) > now() - $2::interval, false) as fresh
         from amazon_shipping_templates where connection_id = $1`,
        [connectionId, TEMPLATES_TTL],
      ),
    );
    step.templatesMarket = fresh?.fresh ? account.marketplaces.length : 0;
  }
  while (step.templatesMarket < account.marketplaces.length) {
    const marketplaceId = account.marketplaces[step.templatesMarket]!.id;
    let refused = false;
    await optional(step, ROLE_WARNINGS.templates, async () => {
      try {
        const templates = await account.api.shippingTemplates(
          account.sellingPartnerId,
          marketplaceId,
        );
        await deps.db.transaction({ shopId, userId: null }, (tx) =>
          saveShippingTemplates(tx, connectionId, marketplaceId, templates, new Date()),
        );
      } catch (error) {
        if (error instanceof AmazonApiError && error.accessDenied) refused = true;
        throw error;
      }
    });
    // Refused once means refused everywhere: skip the other marketplaces.
    step.templatesMarket = refused ? account.marketplaces.length : step.templatesMarket + 1;
    if (outOfTime()) return pause(1);
  }

  // 3. Finance transactions posted since the last read.
  if (!step.financeDone) {
    step.financeFrom ??= new Date(
      state.financesReadUntil
        ? new Date(state.financesReadUntil).getTime() - FINANCE_OVERLAP_MS
        : Date.now() - FINANCE_FIRST_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    // Amazon wants the end at least two minutes in the past.
    step.financeTo ??= new Date(Date.now() - 3 * 60 * 1000).toISOString();
    await optional(step, ROLE_WARNINGS.finances, async () => {
      for (;;) {
        const page = await account.api.listTransactions({
          postedAfter: step.financeFrom!,
          postedBefore: step.financeTo!,
          nextToken: step.financeToken ?? null,
        });
        await deps.db.transaction({ shopId, userId: null }, (tx) =>
          replaceRecordFinanceLines(
            tx,
            'amazon',
            connectionId,
            page.transactions.map((t) => t.transactionId),
            page.transactions.flatMap(financeLinesOf),
            new Date(),
          ),
        );
        step.financeToken = page.nextToken;
        if (!page.nextToken) break;
        // Amazon's page token expires a few minutes after the last call: carry on soon.
        if (outOfTime()) return;
      }
      step.financeDone = true;
    });
    if (step.warnings?.includes(ROLE_WARNINGS.finances)) step.financeDone = true;
    if (!step.financeDone) return pause(1);
  }

  // 4. Fee estimates for listings on sale whose estimate is missing, old, or for another price.
  if (!step.estimatesDone) {
    await optional(step, ROLE_WARNINGS.estimates, async () => {
      let first = true;
      while (!outOfTime()) {
        const due = await deps.db.transaction({ shopId, userId: null, readOnly: true }, (tx) =>
          tx.query<{
            external_id: string;
            marketplace_id: string;
            sku: string;
            price: string;
            currency: string;
            fulfillment: string | null;
          }>(
            `select external_id, marketplace_id, sku, price, currency,
               details ->> 'fulfillment' as fulfillment
             from channel_listings
             where channel = 'amazon' and connection_id = $1 and status = 'active'
               and price > 0 and currency is not null and marketplace_id is not null
               and sku is not null
               and (fee_estimate is null
                 or (fee_estimate ->> 'price')::numeric is distinct from price
                 or (fee_estimate ->> 'estimatedAt')::timestamptz < now() - $2::interval)
             order by external_id limit 20`,
            [connectionId, ESTIMATE_TTL],
          ),
        );
        if (due.length === 0) {
          step.estimatesDone = true;
          return;
        }
        if (!first) await sleep(FEES_PAUSE_MS);
        first = false;
        const results = await account.api.feeEstimates(
          due.map((l) => ({
            marketplaceId: l.marketplace_id,
            sku: l.sku,
            price: l.price,
            currency: l.currency,
            amazonFulfilled: l.fulfillment === 'channel',
          })),
        );
        const estimatedAt = new Date().toISOString();
        await deps.db.transaction({ shopId, userId: null }, (tx) =>
          saveFeeEstimates(
            tx,
            'amazon',
            connectionId,
            due.map((l) => {
              const r = results.find(
                (x) => x.marketplaceId === l.marketplace_id && x.sku === l.sku,
              );
              // A failed estimate is kept with its price and time, so it is not asked again
              // until the price changes or a day passes.
              const estimate:
                | FeeEstimate
                | (Omit<FeeEstimate, 'total' | 'fees'> & { error: string }) =
                r?.ok && r.total
                  ? {
                      price: l.price,
                      currency: r.total.currency,
                      total: r.total.amount,
                      fees: r.fees.map((f) => ({ type: f.type, amount: f.amount.amount })),
                      estimatedAt,
                    }
                  : {
                      price: l.price,
                      currency: l.currency,
                      estimatedAt,
                      error: (r?.error ?? 'No estimate').slice(0, 300),
                    };
              return { externalId: l.external_id, estimate: estimate as FeeEstimate };
            }),
          ),
        );
      }
    });
    if (step.warnings?.includes(ROLE_WARNINGS.estimates)) step.estimatesDone = true;
    if (!step.estimatesDone) return pause(1);
  }

  // 5. The order report.
  if (step.reportId) {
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
  }
  await finishRefresh(deps.db, shopId, 'amazon', connectionId, null, {
    financesReadUntil:
      step.financeDone && !step.warnings?.includes(ROLE_WARNINGS.finances) && step.financeTo
        ? new Date(step.financeTo)
        : null,
    warning: step.warnings?.length ? step.warnings.join(' ') : null,
  });
  return { status: 'done' };
}
