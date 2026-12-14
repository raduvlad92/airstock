import { AMAZON_MARKETPLACES } from './marketplaces.ts';

// Channel profit (ADR 0040): what each sale earned, from the channel data the refresh jobs store
// (order lines, finance lines, fee estimates) and the cost of stock. Every amount is converted to
// the shop's currency at the European Central Bank's rate of its day.
//
// Per order line:  revenue  = what buyers paid for the items and shipping, tax included
//                  VAT      = the tax the channel reports, else revenue × rate / (1 + rate) with
//                             the storefront's rate (Amazon EU prices include VAT)
//                  cost     = units × the variant's moving average cost (else its default cost)
// Finance lines:   fees, refunds (with their VAT taken back), reimbursements, ads, other; an
//                  order's lines count on the order's day, account lines on their posting day.
// Estimates:       an Amazon order line whose fees are not posted yet takes the listing's fee
//                  estimate per unit.
// profit = revenue + refunds − VAT + fees + estimated fees + reimbursements + other + ads − cost
// (refunds, fees, and ads are negative).

/** Standard VAT rates by marketplace ID, for storefronts without a rate of their own. */
export const DEFAULT_VAT_RATES: Record<string, number> = Object.fromEntries(
  AMAZON_MARKETPLACES.map((m) => [m.id, m.vatRate]),
);

/**
 * The CTEs every profit read starts from. Parameters: $1 the period's start (timestamptz), $2
 * the shop's currency, $3 the default VAT rates (jsonb, by marketplace ID). `facts` has one row
 * per order line, finance line, and fee estimate, with the measures in the shop's currency.
 */
export const PROFIT_CTES = `conn as (
  select 'shopify'::text as channel, s.id as connection_id from shopify_connections s
  where s.status = 'active'
  union all
  select 'amazon', a.id from amazon_connections a where a.status = 'active'),
rates as (
  select channel, connection_id, marketplace_id, vat_rate from channel_storefront_settings
  where vat_rate is not null),
sm as (
  select s.channel, s.connection_id, coalesce(s.marketplace_id, '') as marketplace_id,
    s.external_order_id, s.external_line_id, s.listing_external_id, s.sku, s.sku_normalized,
    s.ordered_at, s.quantity, coalesce(s.amount, 0) + coalesce(s.shipping, 0) as gross,
    s.tax, s.currency, s.order_status, s.fulfillment,
    coalesce(m.variant_id, v.id) as variant_id,
    coalesce(r.vat_rate, ($3::jsonb ->> coalesce(s.marketplace_id, ''))::numeric, 0) as vat_rate
  from channel_sales_lines s
  join conn c on c.channel = s.channel and c.connection_id = s.connection_id
  left join shopify_variant_maps m on s.channel = 'shopify'
    and m.connection_id = s.connection_id and m.shopify_variant_id = s.listing_external_id
  left join variants v on v.sku_normalized = s.sku_normalized
  left join rates r on r.channel = s.channel and r.connection_id = s.connection_id
    and r.marketplace_id = coalesce(s.marketplace_id, '')
  where s.ordered_at >= $1 and not s.cancelled and s.quantity > 0),
fl as (
  select f.channel, f.connection_id,
    coalesce(f.marketplace_id, o.marketplace_id, '') as marketplace_id,
    f.external_order_id, f.kind, f.type, f.amount, f.currency,
    coalesce(o.ordered_at, f.posted_at) as dated_at, v.id as variant_id,
    coalesce(r.vat_rate,
      ($3::jsonb ->> coalesce(f.marketplace_id, o.marketplace_id, ''))::numeric, 0) as vat_rate
  from channel_finance_lines f
  join conn c on c.channel = f.channel and c.connection_id = f.connection_id
  left join lateral (
    select s.ordered_at, coalesce(s.marketplace_id, '') as marketplace_id
    from channel_sales_lines s
    where f.external_order_id is not null and s.channel = f.channel
      and s.connection_id = f.connection_id and s.external_order_id = f.external_order_id
    order by s.ordered_at limit 1) o on true
  left join variants v on v.sku_normalized = f.sku_normalized
  left join rates r on r.channel = f.channel and r.connection_id = f.connection_id
    and r.marketplace_id = coalesce(f.marketplace_id, o.marketplace_id, '')
  where f.kind <> 'charge' and coalesce(o.ordered_at, f.posted_at) >= $1),
est as (
  select sm.channel, sm.connection_id, sm.marketplace_id, sm.external_order_id, sm.variant_id,
    sm.ordered_at, -((l.fee_estimate ->> 'total')::numeric * sm.quantity) as amount,
    l.fee_estimate ->> 'currency' as currency
  from sm
  join channel_listings l on l.channel = sm.channel and l.connection_id = sm.connection_id
    and l.external_id = sm.listing_external_id
  where sm.channel = 'amazon' and l.fee_estimate ? 'total'
    and not exists (
      select 1 from channel_finance_lines f
      where f.channel = sm.channel and f.connection_id = sm.connection_id
        and f.external_order_id = sm.external_order_id and f.kind = 'fee'
        and (f.sku_normalized is null or f.sku_normalized = sm.sku_normalized))),
facts as (
  select sm.channel, sm.connection_id, sm.marketplace_id, sm.external_order_id, sm.variant_id,
    sm.quantity::numeric as units,
    convert_currency(sm.gross, sm.currency, $2, sm.ordered_at::date) as revenue,
    convert_currency(coalesce(sm.tax, sm.gross * sm.vat_rate / (1 + sm.vat_rate)), sm.currency,
      $2, sm.ordered_at::date) as vat,
    0::numeric as refunds, 0::numeric as fees, 0::numeric as fees_estimated,
    0::numeric as reimbursements, 0::numeric as ads, 0::numeric as other,
    sm.quantity * coalesce(vc.average_cost, vc.default_cost) as cogs,
    case when sm.variant_id is not null and coalesce(vc.average_cost, vc.default_cost) is null
      then sm.quantity else 0 end as cost_missing,
    case when sm.currency is not null
      and convert_currency(1, sm.currency, $2, sm.ordered_at::date) is null then 1 else 0 end
      as unconverted
  from sm left join variant_costs vc on vc.variant_id = sm.variant_id
  union all
  select fl.channel, fl.connection_id, fl.marketplace_id, fl.external_order_id, fl.variant_id,
    0, 0,
    case when fl.kind = 'refund' then x.amount * fl.vat_rate / (1 + fl.vat_rate) else 0 end,
    case when fl.kind = 'refund' then x.amount else 0 end,
    case when fl.kind = 'fee' then x.amount else 0 end,
    0,
    case when fl.kind = 'reimbursement' then x.amount else 0 end,
    case when fl.kind = 'ads' then x.amount else 0 end,
    case when fl.kind = 'other' then x.amount else 0 end,
    0, 0, case when x.amount is null then 1 else 0 end
  from fl cross join lateral (
    select convert_currency(fl.amount, fl.currency, $2, fl.dated_at::date) as amount) x
  union all
  select est.channel, est.connection_id, est.marketplace_id, est.external_order_id,
    est.variant_id, 0, 0, 0, 0, 0, y.amount, 0, 0, 0, 0, 0,
    case when y.amount is null then 1 else 0 end
  from est cross join lateral (
    select convert_currency(est.amount, est.currency, $2, est.ordered_at::date) as amount) y)`;

/** Sums of the measures, for a GROUP BY over `facts`. */
export const PROFIT_SUMS = `sum(units)::int as units, sum(revenue) as revenue, sum(vat) as vat,
  sum(refunds) as refunds, sum(fees) as fees, sum(fees_estimated) as fees_estimated,
  sum(reimbursements) as reimbursements, sum(ads) as ads, sum(other) as other,
  sum(cogs) as cogs, sum(cost_missing)::int as cost_missing, sum(unconverted)::int as unconverted`;

export interface ProfitSumsRow {
  units: number | null;
  revenue: string | null;
  vat: string | null;
  refunds: string | null;
  fees: string | null;
  fees_estimated: string | null;
  reimbursements: string | null;
  ads: string | null;
  other: string | null;
  cogs: string | null;
  cost_missing: number | null;
  unconverted: number | null;
}

export interface ProfitNumbers {
  units: number;
  /** What buyers paid, tax included. */
  revenue: string;
  /** Money given back to buyers (negative). */
  refunds: string;
  /** VAT in what buyers paid, less the VAT of refunds. */
  vat: string;
  /** Fees the channel charged (negative), as posted. */
  fees: string;
  /** Fees of orders the channel has not posted yet, from its estimate (negative). */
  feesEstimated: string;
  /** What the channel paid back for lost or damaged stock and the like. */
  reimbursements: string;
  /** Advertising and other channel costs not tied to a product (negative), on storefronts. */
  otherCosts: string;
  /** Cost of the units sold, at their moving average cost. */
  cost: string;
  profit: string;
  /** Profit as a share of revenue after VAT and refunds; null without such revenue. */
  margin: number | null;
  /** Units sold whose variant has no cost: profit leaves their cost out. */
  unitsWithoutCost: number;
  /** Amounts left out because no exchange rate was known for their currency. */
  unconverted: number;
}

const n = (v: string | number | null | undefined) => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const fixed = (x: number) => (Math.round(x * 100) / 100).toFixed(2);

/** The profit numbers of summed facts. */
export function profitNumbers(row: ProfitSumsRow | undefined): ProfitNumbers {
  const revenue = n(row?.revenue);
  const refunds = n(row?.refunds);
  const vat = n(row?.vat);
  const fees = n(row?.fees);
  const feesEstimated = n(row?.fees_estimated);
  const reimbursements = n(row?.reimbursements);
  const otherCosts = n(row?.ads) + n(row?.other);
  const cost = n(row?.cogs);
  const profit =
    revenue + refunds - vat + fees + feesEstimated + reimbursements + otherCosts - cost;
  const net = revenue + refunds - vat;
  return {
    units: n(row?.units),
    revenue: fixed(revenue),
    refunds: fixed(refunds),
    vat: fixed(vat),
    fees: fixed(fees),
    feesEstimated: fixed(feesEstimated),
    reimbursements: fixed(reimbursements),
    otherCosts: fixed(otherCosts),
    cost: fixed(cost),
    profit: fixed(profit),
    margin: net > 0.005 ? Math.round((profit / net) * 1000) / 1000 : null,
    unitsWithoutCost: n(row?.cost_missing),
    unconverted: n(row?.unconverted),
  };
}
