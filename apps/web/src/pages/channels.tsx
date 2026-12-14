import type { ops } from '@airstock/core';
import { AMAZON_MARKETPLACES, type AmazonMarketplace } from '@airstock/core/marketplaces';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, command, type Out } from '../api.ts';
import {
  Badge,
  Card,
  Empty,
  ErrorNotice,
  Field,
  Loading,
  Notice,
  PageHeader,
  Tabs,
} from '../components/ui.tsx';
import { can, useAppInfo, useShopContext } from '../context.tsx';
import { useMutation } from '../mutation.ts';
import { ChannelProductPanel, OrdersView, ProfitView } from './channel-profit.tsx';
import {
  ago,
  ChannelMark,
  money,
  priceRange,
  RUNNING,
  STATUS,
  type StorefrontOption,
  salesText,
} from './channels-shared.tsx';

// Sales channels (ADR 0039, ADR 0040): for every product, whether each connected storefront (a
// Shopify store, an Amazon marketplace) lists it and buyers can order it, at which price, and
// what it sold; the profit after channel fees, VAT, and cost; the orders; and, per product, its
// Amazon listings in every marketplace to change. Connecting a channel is one step from here.

type Overview = Out<typeof ops.getChannelsOverview>;
type Storefront = Overview['storefronts'][number];
type ProductRow = Overview['products'][number];
type Cell = ProductRow['storefronts'][number];
type AmazonConnections = Out<typeof ops.listAmazonConnections>;

const PERIODS = [7, 30, 60, 90] as const;
const STALE_MS = 15 * 60 * 1000;

type Tab = 'listings' | 'profit' | 'orders';

/** The Amazon marketplace to offer first: the shop's country, else Amazon.de. */
const TIMEZONE_COUNTRY: Record<string, string> = {
  'Europe/London': 'GB',
  'Europe/Dublin': 'IE',
  'Europe/Paris': 'FR',
  'Europe/Madrid': 'ES',
  'Europe/Rome': 'IT',
  'Europe/Amsterdam': 'NL',
  'Europe/Brussels': 'BE',
  'Europe/Stockholm': 'SE',
  'Europe/Warsaw': 'PL',
  'Europe/Istanbul': 'TR',
  'America/Toronto': 'CA',
  'America/Vancouver': 'CA',
  'America/Mexico_City': 'MX',
  'America/Sao_Paulo': 'BR',
  'Asia/Tokyo': 'JP',
  'Asia/Singapore': 'SG',
  'Asia/Kolkata': 'IN',
  'Asia/Dubai': 'AE',
  'Asia/Riyadh': 'SA',
  'Africa/Cairo': 'EG',
};

function defaultMarketplace(timezone: string | undefined): AmazonMarketplace {
  const tz = timezone ?? '';
  const country =
    TIMEZONE_COUNTRY[tz] ??
    (tz.startsWith('America/') ? 'US' : tz.startsWith('Australia/') ? 'AU' : 'DE');
  return AMAZON_MARKETPLACES.find((m) => m.country === country) ?? AMAZON_MARKETPLACES[0]!;
}

// Page ------------------------------------------------------------------------------------------

export function ChannelsPage() {
  const { shopId } = useParams({ from: '/shops/$shopId' });
  const search = useSearch({ from: '/shops/$shopId/channels' });
  const context = useShopContext(shopId);
  const queryClient = useQueryClient();
  const [days, setDays] = useState<number>(30);
  const [query, setQuery] = useState('');
  const [notListedOn, setNotListedOn] = useState('');
  const [sort, setSort] = useState<'units' | 'name'>('units');
  const [limit, setLimit] = useState(100);
  const [debounced, setDebounced] = useState('');
  const navigate = useNavigate();
  const tab: Tab = search.tab ?? 'listings';
  const go = (patch: { tab?: Tab; product?: string }, replace = false) =>
    void navigate({
      to: '/shops/$shopId/channels',
      params: { shopId },
      search: (s) => {
        const next = { ...s, ...patch };
        return {
          ...(next.tab && next.tab !== 'listings' ? { tab: next.tab } : {}),
          ...(next.product ? { product: next.product } : {}),
        };
      },
      replace,
    });
  const openProduct = (productId: string) => go({ product: productId });
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const overview = useQuery({
    queryKey: ['shop', shopId, 'channels', { days, debounced, notListedOn, sort, limit }],
    queryFn: () =>
      api<Overview>(`/shops/${shopId}/channels`, {
        query: { days, search: debounced, notListedOn, sort, limit },
      }),
    placeholderData: (previous) => previous,
    refetchInterval: (q) =>
      q.state.data?.storefronts.some((s) => s.refresh && RUNNING.has(s.refresh.status))
        ? 4000
        : false,
  });

  const refresh = useMutation({
    mutationFn: () => command(`/shops/${shopId}/channels/refresh`, {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['shop', shopId, 'channels'] }),
  });

  // Numbers older than a few minutes are read again when the page opens (once per visit).
  const asked = useRef(false);
  const data = overview.data;
  useEffect(() => {
    if (!data || asked.current || data.storefronts.length === 0) return;
    const stale = data.storefronts.some(
      (s) =>
        !s.refresh ||
        (!RUNNING.has(s.refresh.status) &&
          (!s.refresh.finishedAt ||
            Date.now() - new Date(s.refresh.finishedAt).getTime() > STALE_MS)),
    );
    asked.current = true;
    if (stale) refresh.mutate();
  }, [data, refresh]);

  const shopify = data?.storefronts.filter((s) => s.channel === 'shopify') ?? [];
  const amazon = data?.storefronts.filter((s) => s.channel === 'amazon') ?? [];
  const reading = data?.storefronts.some((s) => s.refresh && RUNNING.has(s.refresh.status));
  const manage = can(context.data, 'connections.manage');
  const costs = can(context.data, 'costs.read');
  const fronts: StorefrontOption[] = useMemo(() => {
    const list = data?.storefronts ?? [];
    const stores = list.filter((s) => s.channel === 'shopify').length;
    return list.map((s) => ({
      key: s.key,
      channel: s.channel,
      label: storefrontLabel(s, stores),
    }));
  }, [data]);
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'listings', label: 'Listings' },
    ...(costs ? [{ id: 'profit' as const, label: 'Profit' }] : []),
    { id: 'orders', label: 'Orders' },
  ];

  return (
    <>
      <PageHeader
        title="Sales channels"
        subtitle="Which products each store sells, at which price, and what they sold."
        actions={
          data?.storefronts.length ? (
            <>
              <fieldset className="segmented" aria-label="Sales period">
                {PERIODS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={p === days ? 'on' : ''}
                    aria-pressed={p === days}
                    onClick={() => setDays(p)}
                  >
                    {p} days
                  </button>
                ))}
              </fieldset>
              <button
                type="button"
                className="ghost"
                disabled={refresh.isPending || reading}
                onClick={() => refresh.mutate()}
              >
                {reading ? 'Reading…' : 'Refresh'}
              </button>
            </>
          ) : null
        }
      />
      {search.connected === 'amazon' ? (
        <Notice tone="ok">
          Amazon connected. Airstock is reading your listings and the last 30 days of orders; the
          order report can take a few minutes.
        </Notice>
      ) : null}
      <ErrorNotice error={overview.error ?? refresh.error} />
      {overview.isPending ? <Loading /> : null}
      {data ? (
        <>
          <div className="channel-tiles">
            {shopify.map((s) => (
              <StorefrontTile
                key={s.key}
                storefront={s}
                catalog={data.catalogProducts}
                days={days}
              />
            ))}
            {shopify.length === 0 ? <ConnectShopifyTile shopId={shopId} allowed={manage} /> : null}
            {amazon.map((s) => (
              <StorefrontTile
                key={s.key}
                storefront={s}
                catalog={data.catalogProducts}
                days={days}
              />
            ))}
            {amazon.length === 0 ? (
              <ConnectAmazonTile
                shopId={shopId}
                allowed={manage}
                timezone={context.data?.shop.timezone}
              />
            ) : null}
          </div>
          {data.storefronts.length > 0 ? (
            <div className="channel-tabs">
              <Tabs tabs={tabs} value={tab} onChange={(t) => go({ tab: t }, true)} />
            </div>
          ) : null}
          {data.storefronts.length > 0 && tab === 'listings' ? (
            <ProductsTable
              data={data}
              query={query}
              setQuery={setQuery}
              notListedOn={notListedOn}
              setNotListedOn={setNotListedOn}
              sort={sort}
              setSort={setSort}
              more={() => setLimit((l) => Math.min(500, l + 100))}
              loading={overview.isFetching}
              openProduct={openProduct}
            />
          ) : null}
          {data.storefronts.length > 0 && tab === 'profit' && costs ? (
            <ProfitView
              shopId={shopId}
              days={days}
              fronts={fronts}
              manage={manage}
              openProduct={openProduct}
            />
          ) : null}
          {data.storefronts.length > 0 && tab === 'orders' ? (
            <Card>
              <OrdersView shopId={shopId} days={days} fronts={fronts} openProduct={openProduct} />
            </Card>
          ) : null}
          {data.unmatched.length > 0 && tab === 'listings' ? (
            <UnmatchedListings data={data} />
          ) : null}
          {amazon.length > 0 || shopify.length > 0 ? (
            <Connections shopId={shopId} allowed={manage} timezone={context.data?.shop.timezone} />
          ) : null}
        </>
      ) : null}
      {search.product ? (
        <ChannelProductPanel
          key={search.product}
          shopId={shopId}
          productId={search.product}
          days={days}
          fronts={fronts}
          canEdit={can(context.data, 'catalog.write')}
          onClose={() => go({ product: undefined }, true)}
        />
      ) : null}
    </>
  );
}

/** One Shopify store is "Shopify"; several are told apart by their store handle. */
function storefrontLabel(s: Storefront, shopifyStores: number): string {
  if (s.channel !== 'shopify') return s.name;
  return shopifyStores > 1 ? `Shopify ${s.name.replace(/\.myshopify\.com$/, '')}` : 'Shopify';
}

// Storefront tiles ------------------------------------------------------------------------------

function StorefrontTile({
  storefront: s,
  catalog,
  days,
}: {
  storefront: Storefront;
  catalog: number;
  days: number;
}) {
  const t = s.totals;
  const status = s.refresh?.status;
  const firstRead = !s.refresh?.finishedAt;
  return (
    <section className="channel-tile" aria-label={s.name}>
      <header>
        <ChannelMark channel={s.channel} />
        <div>
          <h2>{s.channel === 'shopify' ? 'Shopify' : s.name}</h2>
          <span className="fine">{s.channel === 'shopify' ? s.name : 'Amazon'}</span>
        </div>
      </header>
      {firstRead && status && RUNNING.has(status) ? (
        <p className="channel-reading">Reading listings and orders…</p>
      ) : (
        <>
          <p className="channel-big">
            <strong>{t.productsActive}</strong>
            <span>
              of {catalog} product{catalog === 1 ? '' : 's'} on sale
            </span>
          </p>
          <dl className="channel-facts">
            <dt>Listed</dt>
            <dd>
              {t.productsListed} product{t.productsListed === 1 ? '' : 's'}
              {t.listings !== t.activeListings ? (
                <span className="muted"> · {t.listings - t.activeListings} not buyable</span>
              ) : null}
            </dd>
            <dt>Sold, {days} days</dt>
            <dd>
              {t.units} unit{t.units === 1 ? '' : 's'}
              {t.sales.length ? ` · ${salesText(t.sales)}` : ''}
            </dd>
            {t.unmatchedListings ? (
              <>
                <dt>Not in Airstock</dt>
                <dd>
                  <a href="#unmatched">
                    {t.unmatchedListings} listing{t.unmatchedListings === 1 ? '' : 's'}
                  </a>
                </dd>
              </>
            ) : null}
          </dl>
        </>
      )}
      {s.refresh?.warning && status !== 'failed' ? (
        <p className="fine channel-warning">{s.refresh.warning}</p>
      ) : null}
      <p className={`fine channel-updated${status === 'failed' ? ' failed' : ''}`}>
        {status === 'failed'
          ? (s.refresh?.lastError ?? 'The last read failed.')
          : status && RUNNING.has(status)
            ? 'Reading now…'
            : `Updated ${ago(s.refresh?.finishedAt ?? null)}`}
      </p>
    </section>
  );
}

function ConnectShopifyTile({ shopId, allowed }: { shopId: string; allowed: boolean }) {
  const [domain, setDomain] = useState('');
  const connect = (e: FormEvent) => {
    e.preventDefault();
    const shop = domain.trim().toLowerCase();
    const full = shop.includes('.') ? shop : `${shop}.myshopify.com`;
    window.location.assign(
      `/shopify/install?${new URLSearchParams({ shop_id: shopId, shop: full })}`,
    );
  };
  return (
    <section className="channel-tile connect" aria-label="Connect Shopify">
      <header>
        <ChannelMark channel="shopify" />
        <div>
          <h2>Shopify</h2>
          <span className="fine">Not connected</span>
        </div>
      </header>
      {allowed ? (
        <form onSubmit={connect} className="channel-connect">
          <Field label="Store address">
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="my-store.myshopify.com"
              required
              maxLength={100}
              autoComplete="off"
            />
          </Field>
          <button type="submit">Connect Shopify</button>
          <p className="fine">
            Shopify asks you to approve access, then you come back here. Airstock never reads
            customer names or addresses.
          </p>
        </form>
      ) : (
        <p className="fine">Ask a shop owner or manager to connect Shopify.</p>
      )}
    </section>
  );
}

function MarketplaceSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const groups: Array<[string, typeof AMAZON_MARKETPLACES]> = [
    ['Europe, Middle East, India', AMAZON_MARKETPLACES.filter((m) => m.region === 'eu')],
    ['Americas', AMAZON_MARKETPLACES.filter((m) => m.region === 'na')],
    ['Asia Pacific', AMAZON_MARKETPLACES.filter((m) => m.region === 'fe')],
  ];
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {groups.map(([label, list]) => (
        <optgroup key={label} label={label}>
          {list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

function ConnectAmazonTile({
  shopId,
  allowed,
  timezone,
}: {
  shopId: string;
  allowed: boolean;
  timezone: string | undefined;
}) {
  const { amazon: mode = 'off' } = useAppInfo();
  return (
    <section className="channel-tile connect" aria-label="Connect Amazon">
      <header>
        <ChannelMark channel="amazon" />
        <div>
          <h2>Amazon</h2>
          <span className="fine">Not connected</span>
        </div>
      </header>
      {!allowed ? (
        <p className="fine">Ask a shop owner or manager to connect Amazon.</p>
      ) : mode === 'off' ? (
        <p className="fine">Amazon is not available on this Airstock server yet.</p>
      ) : (
        <ConnectAmazon shopId={shopId} timezone={timezone} />
      )}
    </section>
  );
}

function ConnectAmazon({ shopId, timezone }: { shopId: string; timezone: string | undefined }) {
  const { amazon: mode = 'off' } = useAppInfo();
  const queryClient = useQueryClient();
  const [marketplaceId, setMarketplaceId] = useState(() => defaultMarketplace(timezone).id);
  const [own, setOwn] = useState(mode === 'own');
  const [form, setForm] = useState({
    sellerId: '',
    clientId: '',
    clientSecret: '',
    refreshToken: '',
  });
  const connectOwn = useMutation({
    mutationFn: async () => {
      const res = await fetch('/amazon/connect/own-app', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-airstock-request': '1' },
        body: JSON.stringify({ shopId, marketplaceId, ...form }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new ApiError(
          res.status,
          String(body.code ?? 'http_error'),
          String(body.title ?? 'Amazon was not connected.'),
          body,
        );
      }
      return body;
    },
    onSuccess: () => {
      setForm({ sellerId: '', clientId: '', clientSecret: '', refreshToken: '' });
      return queryClient.invalidateQueries({ queryKey: ['shop', shopId] });
    },
  });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm({ ...form, [key]: e.target.value });
  return (
    <div className="channel-connect">
      <Field label="Marketplace">
        <MarketplaceSelect value={marketplaceId} onChange={setMarketplaceId} />
      </Field>
      {mode === 'app' && !own ? (
        <>
          <button
            type="button"
            onClick={() =>
              window.location.assign(
                `/amazon/connect?${new URLSearchParams({ shop_id: shopId, marketplace: marketplaceId })}`,
              )
            }
          >
            Connect Amazon
          </button>
          <p className="fine">
            Seller Central asks you to approve access, then you come back here. Other marketplaces
            of the same account are added too.{' '}
            <button type="button" className="link-button" onClick={() => setOwn(true)}>
              Use my own developer app
            </button>
          </p>
        </>
      ) : (
        <form
          className="channel-own-app"
          onSubmit={(e) => {
            e.preventDefault();
            connectOwn.mutate();
          }}
        >
          <p className="fine">
            In Seller Central, open Apps and Services → Develop Apps, add an app with the Product
            Listing, Pricing, Inventory and Order Tracking, and Finance and Accounting roles, then
            choose Authorize app and paste the values here. One connection covers every EU
            marketplace of the account.
          </p>
          <Field label="Seller ID (Merchant Token)">
            <input value={form.sellerId} onChange={set('sellerId')} required maxLength={40} />
          </Field>
          <Field label="LWA client ID">
            <input value={form.clientId} onChange={set('clientId')} required maxLength={200} />
          </Field>
          <Field label="LWA client secret">
            <input
              type="password"
              value={form.clientSecret}
              onChange={set('clientSecret')}
              required
              maxLength={500}
              autoComplete="off"
            />
          </Field>
          <Field label="Refresh token">
            <input
              type="password"
              value={form.refreshToken}
              onChange={set('refreshToken')}
              required
              maxLength={4000}
              autoComplete="off"
            />
          </Field>
          <button type="submit" disabled={connectOwn.isPending}>
            {connectOwn.isPending ? 'Checking with Amazon…' : 'Connect Amazon'}
          </button>
          {mode === 'app' ? (
            <button type="button" className="link-button" onClick={() => setOwn(false)}>
              Back to connecting with Amazon
            </button>
          ) : null}
          <ErrorNotice error={connectOwn.error} />
        </form>
      )}
    </div>
  );
}

// Products --------------------------------------------------------------------------------------

function StorefrontCell({ cell }: { cell: Cell | undefined }) {
  if (!cell || cell.listings === 0) {
    if (cell && cell.units > 0) {
      return (
        <div className="channel-cell">
          <span className="muted">Not listed now</span>
          <span className="fine">
            {cell.units} sold{cell.sales.length ? ` · ${salesText(cell.sales)}` : ''}
          </span>
        </div>
      );
    }
    return <span className="muted channel-none">Not listed</span>;
  }
  const status = STATUS[cell.status];
  const price = priceRange(cell);
  return (
    <div className="channel-cell">
      <span className="channel-price">
        <Badge tone={status.tone}>
          <span title={status.hint}>{status.label}</span>
        </Badge>{' '}
        {cell.url ? (
          <a href={cell.url} target="_blank" rel="noreferrer">
            {price}
          </a>
        ) : (
          price
        )}
        {cell.compareAtPrice ? (
          <s className="fine"> {money(cell.compareAtPrice, cell.currency)}</s>
        ) : null}
      </span>
      <span className="fine">
        {cell.units
          ? `${cell.units} sold${cell.sales.length ? ` · ${salesText(cell.sales)}` : ''}`
          : 'No sales'}
        {cell.listings > 1 ? ` · ${cell.activeListings}/${cell.listings} variants on sale` : ''}
      </span>
    </div>
  );
}

function ProductsTable({
  data,
  query,
  setQuery,
  notListedOn,
  setNotListedOn,
  sort,
  setSort,
  more,
  loading,
  openProduct,
}: {
  data: Overview;
  query: string;
  setQuery: (v: string) => void;
  notListedOn: string;
  setNotListedOn: (v: string) => void;
  sort: 'units' | 'name';
  setSort: (v: 'units' | 'name') => void;
  more: () => void;
  loading: boolean;
  openProduct: (productId: string) => void;
}) {
  const fronts = data.storefronts;
  const shopifyStores = fronts.filter((s) => s.channel === 'shopify').length;
  const label = (s: Storefront) => storefrontLabel(s, shopifyStores);
  const thumbnails = data.products.some((p) => p.thumbnail);
  return (
    <Card>
      <div className="toolbar">
        <input
          className="toolbar-search"
          type="search"
          placeholder="Search products or SKUs"
          aria-label="Search products or SKUs"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="Filter"
          value={notListedOn}
          onChange={(e) => setNotListedOn(e.target.value)}
        >
          <option value="">All products</option>
          {fronts.map((s) => (
            <option key={s.key} value={s.key}>
              Not on sale on {label(s)}
            </option>
          ))}
        </select>
        <select
          aria-label="Sort"
          value={sort}
          onChange={(e) => setSort(e.target.value as 'units' | 'name')}
        >
          <option value="units">Best sellers first</option>
          <option value="name">Name</option>
        </select>
        <span className="toolbar-count muted">
          {loading ? 'Updating…' : `${data.total} product${data.total === 1 ? '' : 's'}`}
        </span>
      </div>
      {data.products.length === 0 ? (
        <Empty>
          {query || notListedOn
            ? 'No products match.'
            : 'No products yet. Add products, or import them from Shopify under Integrations.'}
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table channel-table">
            <thead>
              <tr>
                <th>Product</th>
                {fronts.map((s) => (
                  <th key={s.key}>
                    <span className="channel-head">
                      <ChannelMark channel={s.channel} />
                      {label(s)}
                    </span>
                  </th>
                ))}
                <th className="num">Sold, {data.days} d</th>
              </tr>
            </thead>
            <tbody>
              {data.products.map((p) => {
                const cells = new Map(p.storefronts.map((c) => [c.key, c]));
                return (
                  <tr key={p.productId}>
                    <td>
                      <div className="channel-product">
                        {p.thumbnail ? (
                          <img src={p.thumbnail} alt="" width={40} height={40} loading="lazy" />
                        ) : thumbnails ? (
                          <span className="channel-thumb" aria-hidden="true" />
                        ) : null}
                        <span>
                          <button
                            type="button"
                            className="link-button product-open"
                            onClick={() => openProduct(p.productId)}
                          >
                            {p.name}
                          </button>
                          <span className="fine">
                            {p.sku ?? ''}
                            {p.variants > 1 ? ` · ${p.variants} variants` : ''}
                          </span>
                        </span>
                      </div>
                    </td>
                    {fronts.map((s) => (
                      <td key={s.key} data-label={label(s)}>
                        <StorefrontCell cell={cells.get(s.key)} />
                      </td>
                    ))}
                    <td className="num" data-label={`Sold, ${data.days} days`}>
                      {p.units}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data.products.length < data.total && data.products.length < 500 ? (
        <button type="button" className="ghost channel-more" onClick={more}>
          Show more
        </button>
      ) : null}
    </Card>
  );
}

function UnmatchedListings({ data }: { data: Overview }) {
  const names = new Map(data.storefronts.map((s) => [s.key, s]));
  return (
    <Card title="Listed in a channel, not in Airstock">
      <p className="fine" id="unmatched">
        No Airstock variant has these SKUs. Add the product in Airstock with the same SKU, or map
        the Shopify variant under Integrations → Shopify, and it shows above.
      </p>
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Channel</th>
              <th>SKU</th>
              <th>Title</th>
              <th>Status</th>
              <th className="num">Price</th>
              <th className="num">Sold</th>
            </tr>
          </thead>
          <tbody>
            {data.unmatched.map((u) => {
              const s = names.get(u.key);
              return (
                <tr key={`${u.key}/${u.externalId}`}>
                  <td>{s ? (s.channel === 'shopify' ? 'Shopify' : s.name) : '—'}</td>
                  <td className="mono">{u.sku ?? '—'}</td>
                  <td>{u.title ?? '—'}</td>
                  <td>
                    <Badge tone={STATUS[u.status].tone}>{STATUS[u.status].label}</Badge>
                  </td>
                  <td className="num">{money(u.price, u.currency)}</td>
                  <td className="num">{u.units}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// Connections -----------------------------------------------------------------------------------

function Connections({
  shopId,
  allowed,
  timezone,
}: {
  shopId: string;
  allowed: boolean;
  timezone: string | undefined;
}) {
  const { amazon: mode = 'off' } = useAppInfo();
  const queryClient = useQueryClient();
  const accounts = useQuery({
    queryKey: ['shop', shopId, 'amazon'],
    queryFn: () => api<AmazonConnections>(`/shops/${shopId}/amazon/connections`),
  });
  const disconnect = useMutation({
    mutationFn: (connectionId: string) =>
      command(`/shops/${shopId}/amazon/connections/${connectionId}/disconnect`, { connectionId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['shop', shopId] }),
  });
  const [adding, setAdding] = useState(false);
  const active = useMemo(
    () => (accounts.data?.connections ?? []).filter((c) => c.status === 'active'),
    [accounts.data],
  );
  return (
    <Card title="Connections">
      <ul className="channel-connections">
        <li>
          <ChannelMark channel="shopify" />
          <span>Shopify stores: mapping, sync health, and listing products</span>
          <Link to="/shops/$shopId/integrations/shopify" params={{ shopId }}>
            Manage
          </Link>
        </li>
        {active.map((c) => (
          <li key={c.connectionId}>
            <ChannelMark channel="amazon" />
            <span>
              Amazon seller {c.sellingPartnerId}: {c.marketplaces.map((m) => m.name).join(', ')}
              {c.ownApp ? <span className="fine"> (own app)</span> : null}
            </span>
            {allowed ? (
              <button
                type="button"
                className="small danger"
                disabled={disconnect.isPending}
                onClick={() => {
                  if (window.confirm('Disconnect this Amazon account? Its numbers leave Airstock.'))
                    disconnect.mutate(c.connectionId);
                }}
              >
                Disconnect
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      <ErrorNotice error={disconnect.error ?? accounts.error} />
      {allowed && mode !== 'off' && active.length > 0 ? (
        adding ? (
          <ConnectAmazon shopId={shopId} timezone={timezone} />
        ) : (
          <button type="button" className="ghost channel-more" onClick={() => setAdding(true)}>
            Connect another Amazon account
          </button>
        )
      ) : null}
    </Card>
  );
}
