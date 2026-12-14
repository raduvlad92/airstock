import { describe, expect, it } from 'vitest';
import type { ChannelOrder } from '../src/admin.ts';
import { feesOf, salesOf } from '../src/index.ts';

// Shopify orders as channel sales and fees (ADR 0039, ADR 0040): tax only where prices include
// it, and Shopify Payments fees split over the lines by what buyers paid for each.

const order = (over: Partial<ChannelOrder> = {}): ChannelOrder => ({
  orderId: 'gid://shopify/Order/1',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  cancelledAt: null,
  taxesIncluded: true,
  fulfillmentStatus: 'FULFILLED',
  fees: [
    {
      id: 'gid://shopify/TransactionFee/9',
      type: 'payment',
      amount: '3.00',
      currency: 'EUR',
      createdAt: '2026-12-01T10:01:00Z',
    },
  ],
  lines: [
    {
      lineId: 'L1',
      variantId: 'V1',
      sku: 'SHIRT',
      quantity: 2,
      currentQuantity: 1,
      unitPrice: '60.00',
      currency: 'EUR',
      tax: '19.16',
    },
    {
      lineId: 'L2',
      variantId: 'V2',
      sku: 'MUG',
      quantity: 1,
      currentQuantity: 1,
      unitPrice: '30.00',
      currency: 'EUR',
      tax: '4.79',
    },
  ],
  ...over,
});

describe('Shopify channel sales and fees', () => {
  it('keeps the tax of the units still bought where prices include it', () => {
    expect(salesOf(order()).map((s) => [s.externalLineId, s.amount, s.tax, s.orderStatus])).toEqual(
      [
        ['L1', '60.0000', '9.5800', 'FULFILLED'],
        ['L2', '30.0000', '4.7900', 'FULFILLED'],
      ],
    );
    expect(salesOf(order({ taxesIncluded: false })).map((s) => s.tax)).toEqual([
      '0.0000',
      '0.0000',
    ]);
  });

  it('splits Shopify Payments fees over the lines by what buyers paid', () => {
    expect(feesOf(order()).map((f) => [f.externalId, f.sku, f.kind, f.amount])).toEqual([
      ['gid://shopify/Order/1/fee/gid://shopify/TransactionFee/9/L1', 'SHIRT', 'fee', '-2.0000'],
      ['gid://shopify/Order/1/fee/gid://shopify/TransactionFee/9/L2', 'MUG', 'fee', '-1.0000'],
    ]);
    expect(feesOf(order({ fees: [] }))).toEqual([]);
    // Cancelled: nothing paid, so the fee stays on the order.
    expect(feesOf(order({ cancelledAt: '2026-12-02T00:00:00Z' }))).toEqual([
      expect.objectContaining({
        externalId: 'gid://shopify/Order/1/fee/gid://shopify/TransactionFee/9',
        amount: '-3.0000',
      }),
    ]);
  });
});
