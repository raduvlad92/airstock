import type { ChannelFinanceLine } from '@airstock/core';
import type { Breakdown, FinanceTransaction, Money } from './spapi.ts';

// Amazon's finance transactions (Finances API 2024-06-19) as finance lines (ADR 0040). A
// transaction is an order payment, a refund, a service fee, an adjustment, ... Its items carry
// the SKU and a tree of breakdowns ("Sales" > "Product Charges" > "Principal", "Expenses" >
// "Amazon Fees" > "Commission", ...). Amazon publishes no closed list of breakdown types, so
// lines are classified by the transaction type and the branch they sit in, and unknown ones are
// kept as `other` rather than dropped.

/** Transactions that move money the seller already earned: not profit or loss. */
const MONEY_MOVEMENT =
  /transfer|disbursement|payable|reserve|debtrecovery|debt recovery|loan|payment ?received|failed ?disbursement|charge ?instrument/i;
const ADS = /ads|advertis|sponsored/i;
const REFUND_LIKE = /refund|chargeback|guarantee|a-to-z|atoz|safe-?t ?claim|retrocharge/i;
const SALE_LIKE = /shipment|order|sale/i;
const REIMBURSEMENT_LIKE = /adjustment|reimburs|liquidation|safet|compensat|reversal/i;
const FEE_LIKE =
  /fee|commission|storage|subscription|removal|disposal|inbound|coupon|deal|imaging|commingling|capacity|vine|surcharge|lightning/i;

/** Branches of a breakdown tree holding what buyers paid (versus fees). */
const SALE_BRANCH =
  /^(sales|product ?charges|revenue|principal|principle|shipping|gift ?wrap|promotion|discount|tax|vat|item ?price|charges?)/i;
const FEE_BRANCH = /expense|fee|commission|cost|charge ?back/i;

function leaves(
  breakdowns: Breakdown[],
  path: string[] = [],
): Array<{ path: string[]; amount: Money }> {
  const out: Array<{ path: string[]; amount: Money }> = [];
  for (const b of breakdowns) {
    const here = [...path, b.type];
    if (b.breakdowns.length > 0) out.push(...leaves(b.breakdowns, here));
    else if (b.amount && Number(b.amount.amount) !== 0) out.push({ path: here, amount: b.amount });
  }
  return out;
}

type Kind = ChannelFinanceLine['kind'];

/** What one leaf is, given the transaction it sits in. */
export function classifyLeaf(transactionType: string, path: string[], amount: number): Kind {
  const root = path[0] ?? '';
  const name = path.join(' > ');
  const saleSide = SALE_BRANCH.test(root) && !FEE_BRANCH.test(root);
  if (ADS.test(transactionType)) return 'ads';
  if (REFUND_LIKE.test(transactionType)) return saleSide ? 'refund' : 'fee';
  if (SALE_LIKE.test(transactionType)) {
    if (saleSide) return 'charge';
    if (FEE_BRANCH.test(name)) return 'fee';
    return 'other';
  }
  if (REIMBURSEMENT_LIKE.test(transactionType)) return amount > 0 ? 'reimbursement' : 'other';
  if (FEE_LIKE.test(transactionType) || FEE_BRANCH.test(name)) return 'fee';
  return 'other';
}

/**
 * The finance lines of one transaction, or none for money movements (transfers, reserves) and
 * for the release of a deferred transaction (the deferred one already counts, updated in place).
 */
export function financeLinesOf(t: FinanceTransaction): ChannelFinanceLine[] {
  if (MONEY_MOVEMENT.test(t.transactionType)) return [];
  if (t.relatedIdentifiers.some((r) => r.name === 'DEFERRED_TRANSACTION_ID')) return [];
  const orderId = t.relatedIdentifiers.find((r) => r.name === 'ORDER_ID')?.value ?? null;
  const out: ChannelFinanceLine[] = [];
  const push = (
    index: string,
    sku: string | null,
    quantity: number | null,
    type: string,
    path: string[],
    amount: Money,
  ) => {
    const value = Number(amount.amount);
    if (!Number.isFinite(value) || value === 0) return;
    out.push({
      externalId: `${t.transactionId}/${index}`,
      postedAt: t.postedDate,
      externalOrderId: orderId,
      marketplaceId: t.marketplaceId,
      sku,
      kind: classifyLeaf(t.transactionType, path, value),
      type,
      amount: value.toFixed(4),
      currency: amount.currency,
      quantity,
    });
  };

  const items = t.items.filter((i) => i.breakdowns.length > 0 || i.totalAmount);
  if (items.length > 0) {
    items.forEach((item, i) => {
      const found = leaves(item.breakdowns);
      if (found.length === 0 && item.totalAmount) {
        push(
          `${i}`,
          item.sku,
          item.quantity,
          item.description ?? t.transactionType,
          [t.transactionType],
          item.totalAmount,
        );
        return;
      }
      found.forEach((leaf, j) => {
        push(
          `${i}/${j}`,
          item.sku,
          item.quantity,
          leaf.path.at(-1) ?? t.transactionType,
          leaf.path,
          leaf.amount,
        );
      });
    });
    return out;
  }
  // No items: the transaction's own breakdowns (account fees, ads, adjustments).
  const found = leaves(t.breakdowns);
  if (found.length === 0) {
    if (t.totalAmount) {
      push('t', null, null, t.description ?? t.transactionType, [t.transactionType], t.totalAmount);
    }
    return out;
  }
  found.forEach((leaf, j) => {
    push(`t/${j}`, null, null, leaf.path.at(-1) ?? t.transactionType, leaf.path, leaf.amount);
  });
  return out;
}
