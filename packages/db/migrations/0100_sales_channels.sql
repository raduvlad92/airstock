-- Sales channels overview (ADR 0039): for every Airstock product, whether each connected sales
-- channel lists it, at which price, and what it sold there. Shopify stores connect through
-- shopify_connections; Amazon seller accounts connect here (Selling Partner API). A refresh job
-- reads each channel and stores what it found; the overview joins it to the catalog by the
-- Shopify variant map or the SKU, so a map or SKU changed later shows without a new read.

-- One Amazon seller account in one region (Selling Partner API). The refresh token is an
-- AES-GCM ciphertext (packages/amazon), with the key ID so the key can rotate.
create table amazon_connections (
  shop_id uuid not null references shops (id),
  id uuid not null,
  selling_partner_id text not null check (selling_partner_id ~ '^[A-Z0-9]{6,40}$'),
  region text not null check (region in ('na', 'eu', 'fe')),
  -- The marketplace chosen when connecting; its Seller Central approved the access.
  home_marketplace_id text not null check (home_marketplace_id ~ '^[A-Z0-9]{6,20}$'),
  -- Marketplaces the seller sells in, as the Sellers API lists them:
  -- [{id, name, countryCode, currency, domain}].
  marketplaces jsonb not null default '[]'::jsonb check (jsonb_typeof(marketplaces) = 'array'),
  status text not null default 'active' check (status in ('active', 'disconnected')),
  token_key_id text not null,
  -- Cleared when the account is disconnected.
  refresh_token_ciphertext text,
  -- Set when the seller authorized their own developer app instead of Airstock's.
  client_id text check (length(client_id) <= 200),
  client_secret_ciphertext text,
  connected_by_membership_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  disconnected_at timestamptz,
  version integer not null default 1,
  primary key (shop_id, id),
  foreign key (shop_id, connected_by_membership_id) references memberships (shop_id, id)
);
create unique index amazon_connections_active_idx
  on amazon_connections (shop_id, selling_partner_id, region) where status = 'active';

-- One item a channel lists, as last read: a Shopify variant, or an Amazon SKU in one marketplace.
create table channel_listings (
  shop_id uuid not null references shops (id),
  channel text not null check (channel in ('shopify', 'amazon')),
  connection_id uuid not null,
  -- Shopify: the variant ID. Amazon: the marketplace ID and the seller SKU, joined by a slash.
  external_id text not null check (length(external_id) between 1 and 300),
  -- Amazon's marketplace; null for Shopify.
  marketplace_id text check (marketplace_id ~ '^[A-Z0-9]{6,20}$'),
  -- The Shopify product ID, or the ASIN.
  external_product_id text check (length(external_product_id) <= 100),
  sku text check (length(sku) <= 255),
  -- Normalized as variants.sku_normalized: trimmed, inner whitespace collapsed, upper case.
  sku_normalized text check (length(sku_normalized) <= 255),
  title text check (length(title) <= 1000),
  -- active: buyers can order it. inactive: listed, but buyers cannot order it (Shopify: active but
  -- not on the online store; Amazon: not buyable). draft and archived: the Shopify product status.
  status text not null check (status in ('active', 'inactive', 'draft', 'archived')),
  price numeric(20, 4) check (price >= 0),
  compare_at_price numeric(20, 4) check (compare_at_price >= 0),
  currency text check (currency ~ '^[A-Z]{3}$'),
  url text check (length(url) <= 2000),
  refreshed_at timestamptz not null,
  primary key (shop_id, channel, connection_id, external_id)
);
create index channel_listings_sku_idx on channel_listings (shop_id, sku_normalized);

-- What a channel sold: one row per order line (Shopify) or per order and SKU (Amazon). Totals
-- only; no buyer names or addresses are read or kept.
create table channel_sales_lines (
  shop_id uuid not null references shops (id),
  channel text not null check (channel in ('shopify', 'amazon')),
  connection_id uuid not null,
  -- Shopify: the line item ID. Amazon: the order ID and the seller SKU, joined by a slash.
  external_line_id text not null check (length(external_line_id) between 1 and 400),
  external_order_id text not null check (length(external_order_id) between 1 and 100),
  -- The listing sold, as channel_listings.external_id, when known.
  listing_external_id text check (length(listing_external_id) <= 300),
  marketplace_id text check (marketplace_id ~ '^[A-Z0-9]{6,20}$'),
  sku text check (length(sku) <= 255),
  sku_normalized text check (length(sku_normalized) <= 255),
  ordered_at timestamptz not null,
  -- Units still sold: after edits, refunds of unshipped units, and cancellations.
  quantity integer not null check (quantity >= 0),
  -- What buyers pay for those units after discounts, before tax (null when not known yet, such
  -- as an Amazon order still pending).
  amount numeric(20, 4) check (amount >= 0),
  currency text check (currency ~ '^[A-Z]{3}$'),
  cancelled boolean not null default false,
  refreshed_at timestamptz not null,
  primary key (shop_id, channel, connection_id, external_line_id)
);
create index channel_sales_lines_time_idx on channel_sales_lines (shop_id, ordered_at);

-- One refresh state per connection: queued by a person or the schedule, run by the jobs queue in
-- steps (a page budget, or an Amazon report still being prepared), resumed by the sweep.
create table channel_refreshes (
  shop_id uuid not null references shops (id),
  channel text not null check (channel in ('shopify', 'amazon')),
  connection_id uuid not null,
  -- waiting: a run stopped at a step and continues with the next message (a page budget spent,
  -- an Amazon report not ready yet).
  status text not null default 'queued'
    check (status in ('queued', 'running', 'waiting', 'done', 'failed')),
  -- Where a run stopped: page cursors, Amazon report IDs, the run's start time.
  step jsonb not null default '{}'::jsonb check (jsonb_typeof(step) = 'object'),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  -- When the last run finished; the overview says how fresh its numbers are.
  finished_at timestamptz,
  -- Shopify: orders changed up to this time are read (the next run reads from here).
  orders_read_until timestamptz,
  last_error text check (length(last_error) <= 1000),
  attempts integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (shop_id, channel, connection_id)
);

alter table amazon_connections enable row level security;
alter table channel_listings enable row level security;
alter table channel_sales_lines enable row level security;
alter table channel_refreshes enable row level security;
create policy tenant_isolation on amazon_connections
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
create policy tenant_isolation on channel_listings
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
create policy tenant_isolation on channel_sales_lines
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
create policy tenant_isolation on channel_refreshes
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
grant select, insert, update on amazon_connections to airstock_app;
grant select, insert, update, delete on channel_listings, channel_sales_lines to airstock_app;
grant select, insert, update on channel_refreshes to airstock_app;

-- Refreshes to run, across shops (the sweep): queued or running ones whose job stopped, and
-- connections whose numbers are older than p_stale (the schedule).
create function channel_refreshes_due(p_stale interval, p_limit integer)
  returns table (shop_id uuid, channel text, connection_id uuid)
  language sql stable security definer set search_path = public, pg_temp
as $$
  (select r.shop_id, r.channel, r.connection_id from channel_refreshes r
   where r.status in ('queued', 'running', 'waiting') and r.updated_at <= now() - interval '5 minutes'
   order by r.updated_at limit least(p_limit, 100))
  union
  (select c.shop_id, c.channel, c.connection_id
   from (select s.shop_id, 'shopify'::text as channel, s.id as connection_id
         from shopify_connections s where s.status = 'active'
         union all
         select a.shop_id, 'amazon', a.id from amazon_connections a where a.status = 'active') c
   left join channel_refreshes r
     on r.shop_id = c.shop_id and r.channel = c.channel and r.connection_id = c.connection_id
   where r.shop_id is null
     or (r.status in ('done', 'failed') and r.requested_at <= now() - p_stale)
   order by r.requested_at nulls first limit least(p_limit, 100))
$$;
revoke execute on function channel_refreshes_due(interval, integer) from public;
grant execute on function channel_refreshes_due(interval, integer) to airstock_app;
