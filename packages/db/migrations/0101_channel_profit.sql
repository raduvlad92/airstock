-- Channel profit and Amazon listing edits (ADR 0040), on top of the sales channels overview
-- (0100, ADR 0039): per product and storefront, what buyers paid, what the channel charged
-- (fees, refunds, reimbursements), VAT, the cost of the units, and the profit; and Amazon
-- listings (price, quantity, shipping template, title) changed from Airstock in every
-- marketplace of the seller's account.

-- Order lines: what part is tax, shipping, and the order's state.
alter table channel_sales_lines
  -- The part of `amount` that is tax, when the channel says (0 when its prices exclude tax).
  add column tax numeric(20, 4) check (tax >= 0),
  -- Shipping buyers paid for the line, tax included like `amount`.
  add column shipping numeric(20, 4) check (shipping >= 0),
  -- As the channel names it: Amazon Pending, Unshipped, Shipped, Cancelled; Shopify the
  -- fulfillment status.
  add column order_status text check (length(order_status) <= 50),
  -- channel: fulfilled by the channel (Amazon FBA); merchant: by the seller.
  add column fulfillment text check (fulfillment in ('channel', 'merchant'));
create index channel_sales_lines_order_idx on channel_sales_lines (shop_id, external_order_id);

-- Money the channel booked besides the sale itself: fees, refunds, reimbursements, ads, as the
-- channel's finance records list them (Amazon financial events; Shopify Payments fees, split
-- over the order's lines). Amounts are signed as the channel books them: negative is money the
-- seller pays or gives back.
create table channel_finance_lines (
  shop_id uuid not null references shops (id),
  channel text not null check (channel in ('shopify', 'amazon')),
  connection_id uuid not null,
  -- Built from the record: event kind, order, item, posting time, and type, so a read repeated
  -- over the same time writes the same rows.
  external_id text not null check (length(external_id) between 1 and 500),
  posted_at timestamptz not null,
  -- The order it belongs to; null for account fees (subscription, storage without a SKU, ads).
  external_order_id text check (length(external_order_id) <= 100),
  marketplace_id text check (marketplace_id ~ '^[A-Z0-9]{6,20}$'),
  sku text check (length(sku) <= 255),
  sku_normalized text check (length(sku_normalized) <= 255),
  -- fee: what the channel charged for a sale or the account (a fee it gives back on a refund is
  --   positive); refund: what buyers got back; reimbursement: what the channel paid the seller
  --   for lost or damaged stock and the like; ads: advertising; charge: the sale as the finance
  --   records show it (principal, tax, shipping, promotions), kept for the record and for tax,
  --   never added to profit (the order lines are the sale); other: anything else.
  kind text not null check (kind in ('fee', 'refund', 'reimbursement', 'ads', 'charge', 'other')),
  -- The channel's name for it: Commission, FBAPerUnitFulfillmentFee, Principal, Tax, ...
  type text not null check (length(type) between 1 and 100),
  amount numeric(20, 4) not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  -- Units, where the record says (refunded units).
  quantity integer,
  refreshed_at timestamptz not null,
  primary key (shop_id, channel, connection_id, external_id)
);
create index channel_finance_lines_time_idx on channel_finance_lines (shop_id, posted_at);
create index channel_finance_lines_order_idx on channel_finance_lines (shop_id, external_order_id);

-- Listings: what Amazon says beyond price and status, and what one unit costs in fees there.
alter table channel_listings
  -- Amazon: {productType, condition, fulfillment ('channel' | 'merchant'), quantity,
  -- shippingTemplateId, issues: [{severity, message}], image}.
  add column details jsonb check (details is null or jsonb_typeof(details) = 'object'),
  -- Amazon's fee estimate for one unit at the listing price: {price, currency, total,
  -- fees: [{type, amount}], estimatedAt}. Written by the refresh, kept by listing reads.
  add column fee_estimate jsonb check (fee_estimate is null or jsonb_typeof(fee_estimate) = 'object');

-- Shipping templates a seller set up in Seller Central, per marketplace, as the listing schema
-- names them (Amazon has no API that edits the templates themselves).
create table amazon_shipping_templates (
  shop_id uuid not null references shops (id),
  connection_id uuid not null,
  marketplace_id text not null check (marketplace_id ~ '^[A-Z0-9]{6,20}$'),
  template_id text not null check (length(template_id) between 1 and 200),
  name text not null check (length(name) between 1 and 300),
  refreshed_at timestamptz not null,
  primary key (shop_id, connection_id, marketplace_id, template_id),
  foreign key (shop_id, connection_id) references amazon_connections (shop_id, id)
);

-- Listing changes asked for in Airstock, one per marketplace, sent to Amazon by a job.
create table amazon_listing_changes (
  shop_id uuid not null references shops (id),
  id uuid not null,
  connection_id uuid not null,
  sku text not null check (length(sku) between 1 and 255),
  marketplace_id text not null check (marketplace_id ~ '^[A-Z0-9]{6,20}$'),
  -- update: change an existing listing; offer: list an existing Amazon product (by ASIN) in a
  -- marketplace where the seller does not sell it yet.
  kind text not null check (kind in ('update', 'offer')),
  -- {price, quantity, shippingTemplateId, title, asin, productType, condition, fulfillment}.
  changes jsonb not null check (jsonb_typeof(changes) = 'object'),
  -- queued: waiting for the job; accepted: Amazon took it (it shows in Amazon within about 15
  -- minutes); invalid: Amazon refused it (issues say why); failed: Amazon could not be reached.
  status text not null default 'queued' check (status in ('queued', 'accepted', 'invalid', 'failed')),
  submission_id text check (length(submission_id) <= 200),
  issues jsonb not null default '[]'::jsonb check (jsonb_typeof(issues) = 'array'),
  error text check (length(error) <= 1000),
  attempts integer not null default 0,
  requested_by_membership_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (shop_id, id),
  foreign key (shop_id, connection_id) references amazon_connections (shop_id, id)
);
create index amazon_listing_changes_sku_idx
  on amazon_listing_changes (shop_id, connection_id, sku, created_at desc);

-- Per storefront: the VAT rate taken out of what buyers paid where the channel does not say the
-- tax (Amazon's EU prices include VAT). Unset means the marketplace country's standard rate.
create table channel_storefront_settings (
  shop_id uuid not null references shops (id),
  channel text not null check (channel in ('shopify', 'amazon')),
  connection_id uuid not null,
  -- Empty for Shopify.
  marketplace_id text not null default '',
  vat_rate numeric(6, 4) check (vat_rate >= 0 and vat_rate < 1),
  updated_at timestamptz not null default now(),
  primary key (shop_id, channel, connection_id, marketplace_id)
);

-- Refresh state: how far Amazon's financial events were read, and a note for a part that could
-- not be read (a missing role) while the rest was.
alter table channel_refreshes
  add column finances_read_until timestamptz,
  add column warning text check (length(warning) <= 1000);

alter table channel_finance_lines enable row level security;
alter table amazon_shipping_templates enable row level security;
alter table amazon_listing_changes enable row level security;
alter table channel_storefront_settings enable row level security;
create policy tenant_isolation on channel_finance_lines
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
create policy tenant_isolation on amazon_shipping_templates
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
create policy tenant_isolation on amazon_listing_changes
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
create policy tenant_isolation on channel_storefront_settings
  using (shop_id = app_shop_id()) with check (shop_id = app_shop_id());
grant select, insert, update, delete on channel_finance_lines, amazon_shipping_templates
  to airstock_app;
grant select, insert, update, delete on amazon_listing_changes to airstock_app;
grant select, insert, update, delete on channel_storefront_settings to airstock_app;

-- Euro reference rates of the European Central Bank, one row per currency and day: what one
-- euro buys. The same for every shop, so no row-level security; written only through
-- save_exchange_rates.
create table exchange_rates (
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  on_date date not null,
  per_eur numeric(20, 8) not null check (per_eur > 0),
  primary key (currency, on_date)
);
grant select on exchange_rates to airstock_app;

create function save_exchange_rates(p_rates jsonb) returns integer
  language sql volatile security definer set search_path = public, pg_temp
as $$
  with ins as (
    insert into exchange_rates (currency, on_date, per_eur)
    select r.currency, r.on_date, r.per_eur
    from jsonb_to_recordset(p_rates) as r(currency text, on_date date, per_eur numeric)
    where r.currency ~ '^[A-Z]{3}$' and r.per_eur > 0
    on conflict (currency, on_date) do update set per_eur = excluded.per_eur
    returning 1)
  select count(*)::int from ins
$$;
revoke execute on function save_exchange_rates(jsonb) from public;
grant execute on function save_exchange_rates(jsonb) to airstock_app;

-- An amount in one currency as the other, at the reference rates of the last day on or before
-- p_on (euro rates are 1). Null when a rate is missing.
create function convert_currency(p_amount numeric, p_from text, p_to text, p_on date)
  returns numeric language sql stable
as $$
  select case
    when p_amount is null or p_from is null or p_to is null then null
    when p_from = p_to then p_amount
    else p_amount
      * coalesce((select per_eur from exchange_rates where currency = p_to and on_date <= p_on
                  order by on_date desc limit 1),
                 (select per_eur from exchange_rates where currency = p_to
                  order by on_date limit 1),
                 case when p_to = 'EUR' then 1 end)
      / coalesce((select per_eur from exchange_rates where currency = p_from and on_date <= p_on
                  order by on_date desc limit 1),
                 (select per_eur from exchange_rates where currency = p_from
                  order by on_date limit 1),
                 case when p_from = 'EUR' then 1 end)
  end
$$;
grant execute on function convert_currency(numeric, text, text, date) to airstock_app;
