import type { ops } from '@airstock/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ApiError, api, command, type Out } from '../api.ts';
import { Badge, Card, Empty, ErrorNotice, Loading, Notice } from '../components/ui.tsx';
import { useMutation } from '../mutation.ts';
import {
  ago,
  ChannelMark,
  money,
  num,
  percent,
  STATUS,
  type StorefrontOption,
  StorefrontSelect,
  useDebounced,
} from './channels-shared.tsx';

// Profit, orders, and one product across channels (ADR 0040), on the Sales channels page:
// revenue, the channel's fees, refunds, VAT, the cost of the units, and profit per storefront and
// product, in the shop's currency; recent orders; and, for one product, its Amazon listings in
// every marketplace of the seller account, to change price, quantity, shipping template, and
// title, or to list it in another marketplace.

type Profit = Out<typeof ops.getChannelProfit>;
type Numbers = Profit['totals'];
type Orders = Out<typeof ops.listChannelOrders>;
type Order = Orders['orders'][number];
type ChannelProduct = Out<typeof ops.getChannelProduct>;
type Account = ChannelProduct['amazon'][number];
type Market = Account['marketplaces'][number];
type Listing = Market['listings'][number];
type Change = ChannelProduct['changes'][number];

const RESET = 0.005;

function Amount({ value, currency }: { value: number; currency: string }) {
  const v = Math.abs(value) < RESET ? 0 : value;
  return <span className={v < 0 ? 'amount-neg' : undefined}>{money(v, currency)}</span>;
}

/** The columns of a profit row, as money flows: income positive, costs negative. */
const COLUMNS: Array<{
  key: string;
  label: string;
  hint: string;
  value: (n: Numbers) => number;
  brief?: boolean;
}> = [
  {
    key: 'revenue',
    label: 'Revenue',
    hint: 'What buyers paid for items and shipping, VAT included.',
    value: (n) => num(n.revenue),
    brief: true,
  },
  {
    key: 'refunds',
    label: 'Refunds',
    hint: 'Given back to buyers.',
    value: (n) => num(n.refunds),
  },
  {
    key: 'vat',
    label: 'VAT',
    hint: 'VAT in what buyers paid, less the VAT of refunds.',
    value: (n) => -num(n.vat),
  },
  {
    key: 'fees',
    label: 'Fees',
    hint: 'What the channel charged. Amazon fees of orders not settled yet are its estimate.',
    value: (n) => num(n.fees) + num(n.feesEstimated),
    brief: true,
  },
  {
    key: 'other',
    label: 'Other',
    hint: 'Advertising and other channel costs, less reimbursements for lost or damaged stock.',
    value: (n) => num(n.otherCosts) + num(n.reimbursements),
  },
  {
    key: 'cost',
    label: 'Cost',
    hint: 'Cost of the units sold, at their moving average cost.',
    value: (n) => -num(n.cost),
    brief: true,
  },
  {
    key: 'profit',
    label: 'Profit',
    hint: 'Revenue less refunds, VAT, fees, other costs, and cost.',
    value: (n) => num(n.profit),
    brief: true,
  },
];

function hasNumbers(n: Numbers): boolean {
  return n.units > 0 || COLUMNS.some((c) => Math.abs(c.value(n)) >= RESET);
}

/** Amazon breakdown types such as FBAPerUnitFulfillmentFee, readable. */
function typeLabel(type: string): string {
  return type
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replaceAll('_', ' ');
}

// Profit ----------------------------------------------------------------------------------------

export function ProfitView({
  shopId,
  days,
  fronts,
  manage,
  openProduct,
}: {
  shopId: string;
  days: number;
  fronts: StorefrontOption[];
  manage: boolean;
  openProduct: (productId: string) => void;
}) {
  const [storefront, setStorefront] = useState('');
  const [query, setQuery] = useState('');
  const search = useDebounced(query);
  const [sort, setSort] = useState<'profit' | 'revenue' | 'units' | 'margin' | 'name'>('profit');
  const [limit, setLimit] = useState(100);
  const profit = useQuery({
    queryKey: ['shop', shopId, 'channels', 'profit', { days, storefront, search, sort, limit }],
    queryFn: () =>
      api<Profit>(`/shops/${shopId}/channels/profit`, {
        query: { days, storefront, search, sort, limit },
      }),
    placeholderData: (previous) => previous,
  });
  const data = profit.data;
  const names = new Map(fronts.map((f) => [f.key, f]));

  return (
    <>
      <ErrorNotice error={profit.error} />
      {profit.isPending ? <Loading /> : null}
      {data ? (
        <>
          <ProfitTiles totals={data.totals} currency={data.currency} />
          {data.totals.unitsWithoutCost > 0 ? (
            <Notice>
              {data.totals.unitsWithoutCost} unit{data.totals.unitsWithoutCost === 1 ? '' : 's'}{' '}
              sold {data.totals.unitsWithoutCost === 1 ? 'has' : 'have'} no cost in Airstock, so
              profit leaves {data.totals.unitsWithoutCost === 1 ? 'its' : 'their'} cost out. Add
              costs under Products or receive stock with a cost.
            </Notice>
          ) : null}
          {data.totals.unconverted > 0 ? (
            <Notice>
              {data.totals.unconverted} amount{data.totals.unconverted === 1 ? ' is' : 's are'} left
              out: no exchange rate to {data.currency} is known for{' '}
              {data.totals.unconverted === 1 ? 'its' : 'their'} currency yet.
            </Notice>
          ) : null}
          <Card title="By storefront">
            <StorefrontProfitTable shopId={shopId} data={data} names={names} manage={manage} />
          </Card>
          <Card title="By product">
            <div className="toolbar">
              <input
                className="toolbar-search"
                type="search"
                placeholder="Search products or SKUs"
                aria-label="Search products or SKUs"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <StorefrontSelect value={storefront} onChange={setStorefront} options={fronts} />
              <select
                aria-label="Sort"
                value={sort}
                onChange={(e) => setSort(e.target.value as typeof sort)}
              >
                <option value="profit">Most profit first</option>
                <option value="revenue">Most revenue first</option>
                <option value="units">Most units first</option>
                <option value="margin">Lowest margin first</option>
                <option value="name">Name</option>
              </select>
              <span className="toolbar-count muted">
                {profit.isFetching
                  ? 'Updating…'
                  : `${data.total} product${data.total === 1 ? '' : 's'} sold`}
              </span>
            </div>
            {data.products.length === 0 ? (
              <Empty>
                {search || storefront
                  ? 'No product sold that matches.'
                  : `No sales of Airstock products in the last ${data.days} days.`}
              </Empty>
            ) : (
              <ProductProfitTable data={data} openProduct={openProduct} />
            )}
            {data.products.length < data.total && data.products.length < 500 ? (
              <button
                type="button"
                className="ghost channel-more"
                onClick={() => setLimit((l) => Math.min(500, l + 100))}
              >
                Show more
              </button>
            ) : null}
          </Card>
          <p className="fine profit-explain">
            Revenue is what buyers paid, VAT and shipping included. Fees are what Amazon and Shopify
            charged as they posted them; for Amazon orders not settled yet, Amazon’s fee estimate
            for the listing price stands in. VAT comes from the channel where it reports it, and is
            worked out at the storefront’s VAT rate where it does not (Amazon EU prices include
            VAT). Cost is the moving average cost of the units. Amounts in other currencies are
            converted to {data.currency} at the European Central Bank rate of their day.
          </p>
        </>
      ) : null}
    </>
  );
}

function ProfitTiles({ totals, currency }: { totals: Numbers; currency: string }) {
  const fees = num(totals.fees) + num(totals.feesEstimated);
  const tiles: Array<{ label: string; value: ReactNode; note: string; tone?: string }> = [
    {
      label: 'Revenue',
      value: <Amount value={num(totals.revenue)} currency={currency} />,
      note: `${totals.units} unit${totals.units === 1 ? '' : 's'} · VAT and shipping included`,
    },
    {
      label: 'Channel fees',
      value: <Amount value={fees} currency={currency} />,
      note: num(totals.feesEstimated)
        ? `${money(totals.feesEstimated, currency)} estimated, not posted yet`
        : 'As the channels charged them',
    },
    {
      label: 'VAT and refunds',
      value: <Amount value={num(totals.refunds) - num(totals.vat)} currency={currency} />,
      note: `VAT ${money(-num(totals.vat), currency)} · refunds ${money(totals.refunds, currency)}`,
    },
    {
      label: 'Cost of goods',
      value: <Amount value={-num(totals.cost)} currency={currency} />,
      note: totals.unitsWithoutCost
        ? `${totals.unitsWithoutCost} unit${totals.unitsWithoutCost === 1 ? '' : 's'} without a cost`
        : 'At moving average cost',
    },
    {
      label: 'Profit',
      value: <Amount value={num(totals.profit)} currency={currency} />,
      note: `Margin ${percent(totals.margin)}`,
      tone: num(totals.profit) < 0 ? 'neg' : 'pos',
    },
  ];
  return (
    <div className="profit-tiles">
      {tiles.map((t) => (
        <section key={t.label} className={`profit-tile ${t.tone ?? ''}`} aria-label={t.label}>
          <span className="fine">{t.label}</span>
          <strong>{t.value}</strong>
          <span className="fine">{t.note}</span>
        </section>
      ))}
    </div>
  );
}

function NumberCells({
  numbers,
  currency,
  brief,
  vatCell,
}: {
  numbers: Numbers;
  currency: string;
  brief?: boolean;
  vatCell?: ReactNode;
}) {
  return (
    <>
      <td className="num" data-label="Units">
        {numbers.units}
      </td>
      {COLUMNS.filter((c) => !brief || c.brief).map((c) => (
        <td
          key={c.key}
          className={`num${c.key === 'profit' ? ' profit-cell' : ''}`}
          data-label={c.label}
        >
          <Amount value={c.value(numbers)} currency={currency} />
          {c.key === 'vat' && vatCell ? vatCell : null}
          {c.key === 'cost' && numbers.unitsWithoutCost > 0 ? (
            <span className="fine warn-text">{numbers.unitsWithoutCost} without cost</span>
          ) : null}
        </td>
      ))}
      <td className="num" data-label="Margin">
        {percent(numbers.margin)}
      </td>
    </>
  );
}

function ColumnHeads({ brief }: { brief?: boolean }) {
  return (
    <>
      <th className="num">Units</th>
      {COLUMNS.filter((c) => !brief || c.brief).map((c) => (
        <th key={c.key} className="num" title={c.hint}>
          {c.label}
        </th>
      ))}
      <th className="num">Margin</th>
    </>
  );
}

function StorefrontProfitTable({
  shopId,
  data,
  names,
  manage,
}: {
  shopId: string;
  data: Profit;
  names: Map<string, StorefrontOption>;
  manage: boolean;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const rows = data.storefronts;
  if (rows.length === 0 && !hasNumbers(data.unmatched)) {
    return <Empty>No sales or fees in the last {data.days} days.</Empty>;
  }
  return (
    <div className="table-wrap">
      <table className="table profit-table">
        <thead>
          <tr>
            <th>Storefront</th>
            <ColumnHeads />
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.key}>
              <td>
                <span className="channel-head">
                  <ChannelMark channel={s.channel} />
                  {names.get(s.key)?.label ?? s.name}
                </span>
              </td>
              <NumberCells
                numbers={s}
                currency={data.currency}
                vatCell={
                  editing === s.key ? (
                    <VatRateEditor
                      shopId={shopId}
                      storefront={s.key}
                      rate={s.vatRate}
                      isDefault={s.vatRateIsDefault}
                      done={() => setEditing(null)}
                    />
                  ) : (
                    <span className="fine">
                      {s.channel === 'amazon' ? (
                        <>
                          at {percent(s.vatRate)}
                          {s.vatRateIsDefault ? '' : ' (set)'}
                          {manage ? (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="link-button"
                                onClick={() => setEditing(s.key)}
                              >
                                Change
                              </button>
                            </>
                          ) : null}
                        </>
                      ) : (
                        'as Shopify reports it'
                      )}
                    </span>
                  )
                }
              />
            </tr>
          ))}
          {hasNumbers(data.unmatched) ? (
            <tr className="muted-row">
              <td>Listings not in Airstock</td>
              <NumberCells numbers={data.unmatched} currency={data.currency} />
            </tr>
          ) : null}
        </tbody>
        {rows.length > 1 ? (
          <tfoot>
            <tr className="report-total">
              <td>All storefronts</td>
              <NumberCells numbers={data.totals} currency={data.currency} />
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

function VatRateEditor({
  shopId,
  storefront,
  rate,
  isDefault,
  done,
}: {
  shopId: string;
  storefront: string;
  rate: number;
  isDefault: boolean;
  done: () => void;
}) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(() => String(Math.round(rate * 1000) / 10));
  const save = useMutation({
    mutationFn: (vatRate: number | null) =>
      command(`/shops/${shopId}/channels/settings`, { storefront, vatRate }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['shop', shopId, 'channels'] });
      done();
    },
  });
  const parsed = Number(value.replace(',', '.'));
  const valid = value.trim() !== '' && Number.isFinite(parsed) && parsed >= 0 && parsed <= 50;
  return (
    <form
      className="vat-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) save.mutate(Math.round(parsed * 100) / 10_000);
      }}
    >
      <label>
        <span className="sr-only">VAT rate in percent</span>
        <input
          className="num-input"
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label="VAT rate in percent"
        />
        %
      </label>
      <button type="submit" className="small" disabled={!valid || save.isPending}>
        Save
      </button>
      {!isDefault ? (
        <button
          type="button"
          className="small ghost"
          disabled={save.isPending}
          onClick={() => save.mutate(null)}
        >
          Standard rate
        </button>
      ) : null}
      <button type="button" className="small ghost" onClick={done}>
        Cancel
      </button>
      <ErrorNotice error={save.error} />
    </form>
  );
}

function ProductProfitTable({
  data,
  openProduct,
}: {
  data: Profit;
  openProduct: (productId: string) => void;
}) {
  const thumbnails = data.products.some((p) => p.thumbnail);
  return (
    <div className="table-wrap">
      <table className="table profit-table">
        <thead>
          <tr>
            <th>Product</th>
            <ColumnHeads brief />
          </tr>
        </thead>
        <tbody>
          {data.products.map((p) => (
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
                    <span className="fine">{p.sku ?? ''}</span>
                  </span>
                </div>
              </td>
              <NumberCells numbers={p} currency={data.currency} brief />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Orders ----------------------------------------------------------------------------------------

const FULFILLMENT: Record<string, { label: string; hint: string }> = {
  channel: { label: 'Amazon ships', hint: 'Fulfilled by Amazon (FBA).' },
  merchant: { label: 'You ship', hint: 'You ship it yourself.' },
};

export function OrdersView({
  shopId,
  days,
  fronts,
  openProduct,
  productId,
}: {
  shopId: string;
  days: number;
  fronts: StorefrontOption[];
  openProduct?: (productId: string) => void;
  /** Only this product's orders, without the toolbar (the product panel). */
  productId?: string;
}) {
  const [storefront, setStorefront] = useState('');
  const [query, setQuery] = useState('');
  const search = useDebounced(query);
  const [limit, setLimit] = useState(productId ? 10 : 50);
  const orders = useQuery({
    queryKey: [
      'shop',
      shopId,
      'channels',
      'orders',
      { days, storefront, search, limit, productId },
    ],
    queryFn: () =>
      api<Orders>(`/shops/${shopId}/channels/orders`, {
        query: { days, storefront, search, limit, productId },
      }),
    placeholderData: (previous) => previous,
  });
  const data = orders.data;
  const names = new Map(fronts.map((f) => [f.key, f.label]));
  const costs = Boolean(data?.orders.some((o) => o.numbers));
  return (
    <>
      {productId ? null : (
        <div className="toolbar">
          <input
            className="toolbar-search"
            type="search"
            placeholder="Order number or SKU"
            aria-label="Search orders by number or SKU"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <StorefrontSelect value={storefront} onChange={setStorefront} options={fronts} />
          <span className="toolbar-count muted">
            {orders.isFetching
              ? 'Updating…'
              : data
                ? `${data.total} order${data.total === 1 ? '' : 's'}`
                : ''}
          </span>
        </div>
      )}
      <ErrorNotice error={orders.error} />
      {orders.isPending ? <Loading /> : null}
      {data && data.orders.length === 0 ? (
        <Empty>
          {search || storefront ? 'No order matches.' : `No orders in the last ${days} days.`}
        </Empty>
      ) : null}
      {data && data.orders.length > 0 ? (
        <div className="table-wrap">
          <table className="table profit-table orders-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Order</th>
                <th>Items</th>
                <th className="num">Paid</th>
                {costs ? (
                  <>
                    <th className="num" title={COLUMNS[3]!.hint}>
                      Fees
                    </th>
                    <th className="num">Profit</th>
                  </>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {data.orders.map((o) => (
                <OrderRow
                  key={`${o.key}/${o.orderId}`}
                  order={o}
                  storefront={names.get(o.key) ?? o.storefront}
                  currency={data.currency}
                  costs={costs}
                  openProduct={productId ? undefined : openProduct}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {data && data.orders.length < data.total && data.orders.length < 200 ? (
        <button
          type="button"
          className="ghost channel-more"
          onClick={() => setLimit((l) => Math.min(200, l + 50))}
        >
          Show more
        </button>
      ) : null}
    </>
  );
}

function OrderRow({
  order: o,
  storefront,
  currency,
  costs,
  openProduct,
}: {
  order: Order;
  storefront: string;
  currency: string;
  costs: boolean;
  openProduct?: (productId: string) => void;
}) {
  const fulfillment = o.fulfillment ? FULFILLMENT[o.fulfillment] : null;
  return (
    <tr>
      <td data-label="Date">
        {new Date(o.orderedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
        <span className="fine">
          <span className="channel-head">
            <ChannelMark channel={o.channel} />
            {storefront}
          </span>
        </span>
      </td>
      <td data-label="Order">
        {o.url ? (
          <a href={o.url} target="_blank" rel="noreferrer" className="mono">
            {o.orderId}
          </a>
        ) : (
          <span className="mono">{o.orderId}</span>
        )}
        <span className="fine">
          {o.status ?? ''}
          {fulfillment ? (
            <>
              {o.status ? ' · ' : ''}
              <span title={fulfillment.hint}>{fulfillment.label}</span>
            </>
          ) : null}
        </span>
      </td>
      <td data-label="Items">
        <ul className="order-lines">
          {o.lines.map((l, i) => (
            <li key={i}>
              {l.quantity} ×{' '}
              {l.productId && openProduct ? (
                <button
                  type="button"
                  className="link-button"
                  onClick={() => openProduct(l.productId!)}
                >
                  {l.productName ?? l.sku}
                </button>
              ) : (
                (l.productName ?? l.sku ?? 'Item')
              )}
              {l.amount !== null ? (
                <span className="fine"> {money(l.amount, o.orderCurrency)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      </td>
      <td className="num" data-label="Paid">
        {o.paid === null ? <span className="muted">Pending</span> : money(o.paid, o.orderCurrency)}
      </td>
      {costs ? (
        <>
          <td className="num" data-label="Fees">
            {o.numbers ? <Amount value={COLUMNS[3]!.value(o.numbers)} currency={currency} /> : '—'}
            {o.numbers && num(o.numbers.feesEstimated) !== 0 ? (
              <span className="fine">estimated</span>
            ) : null}
          </td>
          <td className="num profit-cell" data-label="Profit">
            {o.numbers ? <Amount value={num(o.numbers.profit)} currency={currency} /> : '—'}
          </td>
        </>
      ) : null}
    </tr>
  );
}

// One product -----------------------------------------------------------------------------------

export function ChannelProductPanel({
  shopId,
  productId,
  days,
  fronts,
  canEdit,
  onClose,
}: {
  shopId: string;
  productId: string;
  days: number;
  fronts: StorefrontOption[];
  canEdit: boolean;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (d && !d.open) d.showModal();
  }, []);
  const product = useQuery({
    queryKey: ['shop', shopId, 'channels', 'product', productId, days],
    queryFn: () =>
      api<ChannelProduct>(`/shops/${shopId}/channels/products/${productId}`, { query: { days } }),
    refetchInterval: (q) =>
      q.state.data?.changes.some((c) => c.status === 'queued') ? 3000 : false,
  });
  const data = product.data;
  const names = new Map(fronts.map((f) => [f.key, f.label]));
  return (
    <dialog
      ref={dialog}
      className="dialog wide channel-panel"
      onClose={onClose}
      aria-labelledby="channel-product-title"
    >
      <header className="channel-panel-head">
        {data?.product.thumbnail ? (
          <img src={data.product.thumbnail} alt="" width={48} height={48} />
        ) : null}
        <div>
          <h2 id="channel-product-title">{data?.product.name ?? 'Product'}</h2>
          <span className="fine">
            {data
              ? data.product.variants
                  .map((v) => v.sku)
                  .filter(Boolean)
                  .join(', ')
              : ''}
            {data ? (
              <>
                {' · '}
                <Link to="/shops/$shopId/products" params={{ shopId }} search={{ item: productId }}>
                  Open in Products
                </Link>
              </>
            ) : null}
          </span>
        </div>
        <button
          type="button"
          className="ghost small"
          onClick={() => dialog.current?.close()}
          aria-label="Close"
        >
          Close
        </button>
      </header>
      <ErrorNotice error={product.error} />
      {product.isPending ? <Loading /> : null}
      {data ? (
        <>
          {data.totals ? (
            <section className="panel-section">
              <h3>Last {days} days, per storefront</h3>
              {data.storefronts.length === 0 ? (
                <p className="muted">No sales or fees in the period.</p>
              ) : (
                <>
                  <div className="table-wrap">
                    <table className="table profit-table">
                      <thead>
                        <tr>
                          <th>Storefront</th>
                          <ColumnHeads />
                        </tr>
                      </thead>
                      <tbody>
                        {data.storefronts.map((s) =>
                          s.numbers ? (
                            <tr key={s.key}>
                              <td>
                                <span className="channel-head">
                                  <ChannelMark channel={s.channel} />
                                  {names.get(s.key) ?? s.name}
                                </span>
                              </td>
                              <NumberCells numbers={s.numbers} currency={data.currency} />
                            </tr>
                          ) : null,
                        )}
                      </tbody>
                      {data.storefronts.length > 1 ? (
                        <tfoot>
                          <tr className="report-total">
                            <td>All storefronts</td>
                            <NumberCells numbers={data.totals} currency={data.currency} />
                          </tr>
                        </tfoot>
                      ) : null}
                    </table>
                  </div>
                  {data.storefronts.some((s) => s.feesByType.length > 0) ? (
                    <details className="fee-types">
                      <summary>Fees and other amounts by type</summary>
                      {data.storefronts
                        .filter((s) => s.feesByType.length > 0)
                        .map((s) => (
                          <div key={s.key}>
                            <h4>{names.get(s.key) ?? s.name}</h4>
                            <dl className="channel-facts">
                              {s.feesByType.map((f) => (
                                <FeeType
                                  key={`${f.kind}/${f.type}`}
                                  type={f.type}
                                  amount={f.amount}
                                  currency={data.currency}
                                />
                              ))}
                            </dl>
                          </div>
                        ))}
                    </details>
                  ) : null}
                </>
              )}
            </section>
          ) : null}
          {data.amazon.map((account) => (
            <AmazonListings
              key={account.connectionId}
              shopId={shopId}
              account={account}
              accounts={data.amazon.length}
              changes={data.changes.filter((c) => c.connectionId === account.connectionId)}
              canEdit={canEdit}
            />
          ))}
          <section className="panel-section">
            <h3>Recent orders</h3>
            <OrdersView shopId={shopId} days={days} fronts={fronts} productId={productId} />
          </section>
        </>
      ) : null}
    </dialog>
  );
}

function FeeType({ type, amount, currency }: { type: string; amount: string; currency: string }) {
  return (
    <>
      <dt>{typeLabel(type)}</dt>
      <dd>
        <Amount value={num(amount)} currency={currency} />
      </dd>
    </>
  );
}

// Amazon listings of one product ----------------------------------------------------------------

function AmazonListings({
  shopId,
  account,
  accounts,
  changes,
  canEdit,
}: {
  shopId: string;
  account: Account;
  accounts: number;
  changes: Change[];
  canEdit: boolean;
}) {
  const skus = [
    ...new Set(account.marketplaces.flatMap((m) => m.listings.map((l) => l.sku))),
  ].sort();
  const templateNames = new Map(
    account.marketplaces.flatMap((m) => m.shippingTemplates.map((t) => [t.id, t.name] as const)),
  );
  const marketNames = new Map(account.marketplaces.map((m) => [m.marketplaceId, m.name]));
  return (
    <section className="panel-section">
      <h3>
        <span className="channel-head">
          <ChannelMark channel="amazon" />
          Amazon{accounts > 1 ? ` seller ${account.sellingPartnerId}` : ''}: listings by marketplace
        </span>
      </h3>
      {skus.length === 0 ? (
        <p className="muted">
          No listing in this Amazon account has this product’s SKUs. List it once in Seller Central
          with the same SKU; then Airstock can change it and offer it in the other marketplaces.
        </p>
      ) : (
        skus.map((sku) => (
          <SkuEditor
            key={sku}
            shopId={shopId}
            connectionId={account.connectionId}
            sku={sku}
            markets={account.marketplaces}
            canEdit={canEdit}
          />
        ))
      )}
      {changes.length > 0 ? (
        <div className="listing-changes">
          <h4>Changes sent from Airstock</h4>
          <ul>
            {changes.map((c) => (
              <ChangeItem
                key={c.changeId}
                change={c}
                market={marketNames.get(c.marketplaceId) ?? c.marketplaceId}
                templates={templateNames}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

const CHANGE_STATUS: Record<Change['status'], { label: string; tone: string }> = {
  queued: { label: 'Sending', tone: 'muted' },
  accepted: { label: 'Accepted', tone: 'ok' },
  invalid: { label: 'Refused', tone: 'error' },
  failed: { label: 'Failed', tone: 'error' },
};

function describeChange(c: Change, templates: Map<string, string>): string {
  const x = c.changes as Record<string, unknown>;
  const currency = typeof x.currency === 'string' ? x.currency : null;
  const price = typeof x.price === 'string' ? money(x.price, currency) : null;
  const parts: string[] = [];
  if (c.kind === 'offer') {
    parts.push(`list at ${price ?? '—'}`);
    if (typeof x.quantity === 'number') parts.push(`${x.quantity} units`);
  } else {
    if (price) parts.push(`price ${price}`);
    if (typeof x.quantity === 'number') parts.push(`quantity ${x.quantity}`);
  }
  if (typeof x.shippingTemplateId === 'string') {
    parts.push(`shipping “${templates.get(x.shippingTemplateId) ?? x.shippingTemplateId}”`);
  }
  if (typeof x.title === 'string') parts.push('title');
  return parts.join(', ');
}

function ChangeItem({
  change: c,
  market,
  templates,
}: {
  change: Change;
  market: string;
  templates: Map<string, string>;
}) {
  const status = CHANGE_STATUS[c.status];
  return (
    <li>
      <Badge tone={status.tone}>{status.label}</Badge>{' '}
      <span>
        {market} · <span className="mono">{c.sku}</span>: {describeChange(c, templates)}
      </span>{' '}
      <span className="fine">{ago(c.createdAt)}</span>
      {c.status === 'accepted' ? (
        <span className="fine"> · Amazon shows it within about 15 minutes</span>
      ) : null}
      {c.error ? <span className="fine error-text"> · {c.error}</span> : null}
      {c.issues.length > 0 ? (
        <ul className="issue-list">
          {c.issues.map((i, n) => (
            <li key={n} className={i.severity === 'ERROR' ? 'error-text' : 'warn-text'}>
              {i.message}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

interface RowEdit {
  list?: boolean;
  price?: string;
  quantity?: string;
  template?: string;
  title?: string;
}

interface MarketplaceChange {
  marketplaceId: string;
  price?: string;
  quantity?: number;
  shippingTemplateId?: string;
  title?: string;
}

/** "24,9" → "24.90"; anything else is sent as typed, for the API to explain. */
function normalizePrice(value: string): string {
  const v = value.trim().replace(',', '.');
  return /^\d+(\.\d+)?$/.test(v) ? Number(v).toFixed(2) : v;
}

function SkuEditor({
  shopId,
  connectionId,
  sku,
  markets,
  canEdit,
}: {
  shopId: string;
  connectionId: string;
  sku: string;
  markets: Market[];
  canEdit: boolean;
}) {
  const queryClient = useQueryClient();
  const [edits, setEdits] = useState<Record<string, RowEdit>>({});
  const [sent, setSent] = useState<string[]>([]);
  const [done, setDone] = useState<number | null>(null);
  const listingIn = (m: Market): Listing | null => m.listings.find((l) => l.sku === sku) ?? null;
  const source = markets.map(listingIn).find((l) => l?.asin) ?? null;
  const sourceFba = source?.fulfillment === 'channel';

  const edit = (marketplaceId: string, patch: RowEdit) => {
    setDone(null);
    setEdits((e) => ({ ...e, [marketplaceId]: { ...e[marketplaceId], ...patch } }));
  };

  const changeOf = (m: Market): MarketplaceChange | null => {
    const e = edits[m.marketplaceId];
    if (!e) return null;
    const l = listingIn(m);
    const out: MarketplaceChange = { marketplaceId: m.marketplaceId };
    if (l) {
      if (e.price?.trim() && normalizePrice(e.price) !== l.price) {
        out.price = normalizePrice(e.price);
      }
      if (
        e.quantity !== undefined &&
        e.quantity.trim() !== '' &&
        e.quantity !== String(l.quantity ?? '')
      ) {
        out.quantity = Number(e.quantity);
      }
      if (e.template && e.template !== (l.shippingTemplateId ?? '')) {
        out.shippingTemplateId = e.template;
      }
      if (e.title?.trim() && e.title.trim() !== (l.title ?? '')) {
        out.title = e.title.trim();
      }
      return Object.keys(out).length > 1 ? out : null;
    }
    if (!e.list) return null;
    if (e.price?.trim()) out.price = normalizePrice(e.price);
    if (!sourceFba && e.quantity?.trim()) out.quantity = Number(e.quantity);
    if (e.template) out.shippingTemplateId = e.template;
    return out;
  };
  const pending = markets.map(changeOf).filter((c): c is MarketplaceChange => c !== null);

  const save = useMutation({
    mutationFn: (marketplaces: MarketplaceChange[]) =>
      command<{ changes: Array<{ changeId: string }> }>(`/shops/${shopId}/amazon/listings`, {
        connectionId,
        sku,
        marketplaces,
      }),
    onMutate: (marketplaces) => setSent(marketplaces.map((m) => m.marketplaceId)),
    onSuccess: async (result) => {
      setEdits({});
      setDone(result.changes.length);
      await queryClient.invalidateQueries({ queryKey: ['shop', shopId, 'channels'] });
    },
  });
  // Field problems from the API, by marketplace (paths such as marketplaces.0.price).
  const rowErrors = new Map<string, string[]>();
  if (save.error instanceof ApiError) {
    for (const [path, message] of Object.entries(save.error.fieldErrors)) {
      const match = /^marketplaces\.(\d+)\./.exec(path);
      const id = match ? sent[Number(match[1])] : undefined;
      if (id) rowErrors.set(id, [...(rowErrors.get(id) ?? []), message]);
    }
  }
  const unplaced = save.error && rowErrors.size === 0 ? save.error : null;

  return (
    <div className="sku-editor">
      <p className="sku-editor-head">
        <span className="mono">{sku}</span>
        {source?.asin ? <span className="fine"> · ASIN {source.asin}</span> : null}
        {source ? (
          <span className="fine">
            {' · '}
            {sourceFba ? 'Amazon ships it (FBA)' : 'You ship it'}
          </span>
        ) : null}
      </p>
      <div className="table-wrap">
        <table className="table amazon-grid">
          <thead>
            <tr>
              <th>Marketplace</th>
              <th>Status</th>
              <th className="num">Price</th>
              <th className="num">Quantity</th>
              <th>Shipping template</th>
              <th className="num" title="Amazon’s fees for one unit at the listing price">
                Amazon fees
              </th>
            </tr>
          </thead>
          <tbody>
            {markets.map((m) => (
              <MarketRow
                key={m.marketplaceId}
                market={m}
                listing={listingIn(m)}
                edit={edits[m.marketplaceId] ?? {}}
                onEdit={(patch) => edit(m.marketplaceId, patch)}
                canEdit={canEdit && !save.isPending}
                canOffer={Boolean(source?.asin)}
                fba={listingIn(m) ? listingIn(m)?.fulfillment === 'channel' : sourceFba}
                changed={pending.some((p) => p.marketplaceId === m.marketplaceId)}
                errors={rowErrors.get(m.marketplaceId) ?? []}
              />
            ))}
          </tbody>
        </table>
      </div>
      {canEdit && markets.some((m) => listingIn(m)) ? (
        <details className="title-editor">
          <summary>Titles</summary>
          {markets.map((m) => {
            const l = listingIn(m);
            if (!l) return null;
            return (
              <label key={m.marketplaceId} className="field">
                <span className="field-label">{m.name}</span>
                <input
                  value={edits[m.marketplaceId]?.title ?? l.title ?? ''}
                  maxLength={200}
                  onChange={(e) => edit(m.marketplaceId, { title: e.target.value })}
                />
              </label>
            );
          })}
        </details>
      ) : null}
      {canEdit ? (
        <div className="sku-editor-actions">
          <button
            type="button"
            disabled={pending.length === 0 || save.isPending}
            onClick={() => save.mutate(pending)}
          >
            {save.isPending
              ? 'Sending…'
              : pending.length
                ? `Send ${pending.length} change${pending.length === 1 ? '' : 's'} to Amazon`
                : 'Send changes to Amazon'}
          </button>
          {pending.length > 0 && !save.isPending ? (
            <button type="button" className="ghost" onClick={() => setEdits({})}>
              Undo
            </button>
          ) : null}
          {done !== null ? (
            <span className="fine ok-text">
              Sent. Amazon checks {done === 1 ? 'it' : 'them'} now; the status shows below.
            </span>
          ) : null}
        </div>
      ) : null}
      <ErrorNotice error={unplaced} />
    </div>
  );
}

function MarketRow({
  market: m,
  listing: l,
  edit: e,
  onEdit,
  canEdit,
  canOffer,
  fba,
  changed,
  errors,
}: {
  market: Market;
  listing: Listing | null;
  edit: RowEdit;
  onEdit: (patch: RowEdit) => void;
  canEdit: boolean;
  canOffer: boolean;
  fba: boolean;
  changed: boolean;
  errors: string[];
}) {
  const open = Boolean(l) || Boolean(e.list);
  const editable = canEdit && open;
  const templateId = e.template ?? l?.shippingTemplateId ?? '';
  const templates = [...m.shippingTemplates];
  if (l?.shippingTemplateId && !templates.some((t) => t.id === l.shippingTemplateId)) {
    templates.push({
      id: l.shippingTemplateId,
      name: l.shippingTemplateName ?? 'Current template',
    });
  }
  const fee = l?.feeEstimate;
  const issues = l?.issues ?? [];
  return (
    <>
      <tr className={`${changed ? 'row-changed' : ''}${open ? '' : ' row-unlisted'}`}>
        <td data-label="Marketplace">
          {l?.url ? (
            <a href={l.url} target="_blank" rel="noreferrer">
              {m.name}
            </a>
          ) : (
            m.name
          )}
          <span className="fine">{m.currency}</span>
        </td>
        <td data-label="Status">
          {l ? (
            <Badge tone={STATUS[l.status].tone}>
              <span title={STATUS[l.status].hint}>{STATUS[l.status].label}</span>
            </Badge>
          ) : canEdit && canOffer ? (
            <label className="list-here">
              <input
                type="checkbox"
                checked={Boolean(e.list)}
                onChange={(ev) => onEdit({ list: ev.target.checked })}
              />
              List here
            </label>
          ) : (
            <span className="muted">Not listed</span>
          )}
        </td>
        <td className="num" data-label="Price">
          {editable ? (
            <input
              className="num-input"
              inputMode="decimal"
              aria-label={`Price on ${m.name}, ${m.currency}`}
              placeholder={m.currency}
              value={e.price ?? l?.price ?? ''}
              onChange={(ev) => onEdit({ price: ev.target.value })}
            />
          ) : l ? (
            money(l.price, l.currency ?? m.currency)
          ) : (
            '—'
          )}
        </td>
        <td className="num" data-label="Quantity">
          {fba ? (
            <span className="muted" title="Amazon ships it (FBA): the stock in its warehouses.">
              FBA
            </span>
          ) : editable ? (
            <input
              className="num-input qty-input"
              type="number"
              min={0}
              step={1}
              aria-label={`Quantity on ${m.name}`}
              value={
                e.quantity ??
                (l?.quantity !== null && l?.quantity !== undefined ? String(l.quantity) : '')
              }
              onChange={(ev) => onEdit({ quantity: ev.target.value })}
            />
          ) : (
            (l?.quantity ?? '—')
          )}
        </td>
        <td data-label="Shipping template">
          {fba ? (
            <span className="muted">Amazon</span>
          ) : editable && templates.length > 0 ? (
            <select
              aria-label={`Shipping template on ${m.name}`}
              value={templateId}
              onChange={(ev) => onEdit({ template: ev.target.value })}
            >
              {!l?.shippingTemplateId ? <option value="">Default template</option> : null}
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            <span className={l?.shippingTemplateName ? undefined : 'muted'}>
              {l?.shippingTemplateName ?? (open ? 'Not read yet' : '—')}
            </span>
          )}
        </td>
        <td className="num" data-label="Amazon fees">
          {fee ? (
            <span
              title={fee.fees
                .map((f) => `${typeLabel(f.type)}: ${money(f.amount, fee.currency)}`)
                .join('\n')}
            >
              {money(fee.total, fee.currency)}
              <span className="fine">
                {num(fee.price) > 0 ? `${percent(num(fee.total) / num(fee.price))} of ` : 'at '}
                {money(fee.price, fee.currency)}
              </span>
            </span>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
      </tr>
      {issues.length > 0 || errors.length > 0 ? (
        <tr className="row-notes">
          <td colSpan={6}>
            <ul className="issue-list">
              {errors.map((message) => (
                <li key={message} className="error-text">
                  {message}
                </li>
              ))}
              {issues.map((i, n) => (
                <li key={n} className={i.severity === 'ERROR' ? 'error-text' : 'warn-text'}>
                  Amazon: {i.message}
                </li>
              ))}
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}
