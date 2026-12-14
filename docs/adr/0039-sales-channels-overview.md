# 0039. Sales channels overview: what each storefront lists, at which price, and what it sold

**Status:** Accepted, 14 December 2026. Builds on [ADR 0033](0033-shopify-mapping-and-onboarding.md) (Shopify connections and variant maps) and [ADR 0038](0038-shopify-listings.md) (listings).

**Summary:** A dashboard page, Channels, shows for every Airstock product, per connected storefront (a Shopify store, or one Amazon marketplace), whether it is listed and buyable, its price, and the units and sales of a period. Listings and order lines are read from each channel by a refresh job into `channel_listings` and `channel_sales_lines`, then matched to Airstock variants by the Shopify variant map or the SKU. Amazon is connected through the Selling Partner API: Seller Central approval of Airstock's app, or a seller's own private app.

## Decision

- **One read model for every channel.** `channel_listings` (one row per channel listing: Shopify variant, or Amazon marketplace and SKU) holds the status (`active` = buyers can order it, `inactive`, `draft`, `archived`), price, compare-at price, currency, and link. `channel_sales_lines` holds order lines with quantity and what buyers paid after discounts, before tax; cancelled lines are kept but not counted. `channel_refreshes` holds each connection's read: status, the step to continue from, the last error, and how far orders were read.
- **Matching.** A listing sells the Airstock variant its Shopify variant map names, else the variant with the same normalized SKU. Listings that match nothing show as "Listed in a channel, not in Airstock", so a seller sees what to add or map.
- **Shopify.** The refresh reads `productVariants` (price, compare-at price, product status, `onlineStoreUrl`) and then orders updated since the last read (60 days the first time, the `read_orders` window), with each line's current quantity and discounted unit price. A variant is on sale when its product is active and published to the online store. No new scopes: the store's existing grant covers both reads.
- **Amazon.** `amazon_connections` holds one seller account per region: the selling partner ID, the marketplaces it sells in (from `getMarketplaceParticipations`, in the region of the marketplace chosen when connecting), and the refresh token encrypted with `AMAZON_TOKEN_KEY` (and, for a seller's own app, its client ID and encrypted secret). The refresh:
  1. asks for the order report `GET_FLAT_FILE_ALL_ORDERS_DATA_BY_ORDER_DATE_GENERAL` for the last 30 days (the most it covers; it needs no restricted role and has no buyer names);
  2. reads listings per marketplace with `searchListingsItems` (summaries and offers; `BUYABLE` means on sale), restarting the search by creation date before Amazon's 1,000-item paging limit;
  3. waits for the report, then replaces the window's order lines with it. A cancelled report means no orders in the window.

  Calls send only a Login with Amazon access token (`x-amz-access-token`); SP-API no longer needs AWS signatures.
- **Connecting Amazon.** With Airstock's developer app configured (`AMAZON_APP_ID`, `AMAZON_LWA_CLIENT_ID`, `AMAZON_LWA_CLIENT_SECRET`), "Connect Amazon" sends the seller to the chosen marketplace's Seller Central consent page with a sealed one-time state; the callback exchanges the code for a refresh token, checks it by listing the marketplaces, and stores the connection (`amazon.connections.connect`, an integration callback run as the person). Without that app, or by choice, a seller pastes their own private app's client ID, secret, and the refresh token from "Authorize app" (self-authorization); Airstock checks them against Amazon before storing anything. Disconnecting clears the tokens and removes the account's listings and order lines.
- **Refresh.** One job (`channels.refresh.run`) runs a connection's read in steps of at most 25 seconds and queues itself again with a delay (30 seconds while Amazon prepares a report). A passing failure (throttling, a server error) keeps the step and retries with backoff up to eight times; a refused account or a failed report ends the run with a readable error, keeping the last numbers. The 30-minute cron queues connections whose numbers are older than three hours, and the page asks for a refresh when its numbers are older than 15 minutes.
- **API and AI.** `channels.overview` (`GET /shops/{shopId}/channels`) and `channels.refresh` are REST operations with `catalog.read`. They are not MCP tools yet: the MCP tool list is over its budget (Phase 2 D16), and the instructions' opening has no room; an AI tool should come by merging with an existing one.

## Why

- Reading the channels into tables, instead of calling them while the page loads, keeps the page fast at any catalog size, works within Amazon's rate limits and report delays, and lets the overview join listings, sales, and the catalog in one query.
- Matching by SKU needs no setup for Amazon and covers Shopify variants that are not mapped for stock sync.
- The order report gives per-SKU sales without the restricted role buyer data needs; the Sales API's order metrics have no SKU breakdown, and Orders API v0 is being retired.

## Revisit when

A seller needs sales older than 30 days on Amazon (keep lines between runs instead of replacing the window), more than about 50,000 listings per marketplace (use the merchant listings report instead of paging), Amazon fees and returns (the settlement and returns reports), or prices changed from Airstock (feeds for Amazon, `productVariantsBulkUpdate` for Shopify).
