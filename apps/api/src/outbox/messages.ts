import type { RefundReason } from '../db/schema.js';

export interface OrderFacts {
  number: string;
  totalMinor: number;
  currency: string;
  firstName: string;
  items: { productName: string; quantity: number; unitPriceMinor: number }[];
  /** The order page in the storefront, or null when the shop's address is not configured. */
  link: string | null;
}

/** What a refund event carries besides the order. */
export interface RefundFacts {
  amountMinor: number;
  currency: string;
  reason: RefundReason;
}

export interface Draft {
  subject: string;
  text: string;
}

export const money = (minor: number, currency: string): string =>
  `${currency} ${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const lines = (facts: OrderFacts): string =>
  [
    ...facts.items.map(
      (i) =>
        `  ${i.quantity} x ${i.productName}: ${money(i.unitPriceMinor * i.quantity, facts.currency)}`,
    ),
    `  Total: ${money(facts.totalMinor, facts.currency)}`,
  ].join('\n');

const letter = (facts: OrderFacts, paragraphs: string[], linkText: string): string =>
  [
    `Hello ${facts.firstName},`,
    ...paragraphs,
    ...(facts.link ? [`${linkText}: ${facts.link}`] : []),
    'Martronics',
  ].join('\n\n');

const WHY_REFUNDED: Record<RefundReason, string> = {
  'order-cancelled': 'but the order was already cancelled',
  'paid-twice': 'but the order was already paid',
  'amount-mismatch': 'but that is not what the order costs, so the order is still unpaid',
};

/** The e-mail a customer gets for an order event, or null when the event has nothing to tell them. */
export function orderEmail(topic: string, facts: OrderFacts, refund?: RefundFacts): Draft | null {
  switch (topic) {
    case 'order.placed':
      return {
        subject: `Order ${facts.number} received`,
        text: letter(
          facts,
          [
            `We received your order ${facts.number}. The items are set aside for you until it is paid or cancelled.`,
            lines(facts),
          ],
          'See the order or pay for it',
        ),
      };
    case 'order.paid':
      return {
        subject: `Order ${facts.number} is paid`,
        text: letter(
          facts,
          [
            `We received your payment of ${money(facts.totalMinor, facts.currency)} for order ${facts.number}. We will tell you when it is fulfilled.`,
            lines(facts),
          ],
          'See the order',
        ),
      };
    case 'order.cancelled':
      return {
        subject: `Order ${facts.number} is cancelled`,
        text: letter(
          facts,
          [
            `Order ${facts.number} was cancelled and nothing is due. If a payment for it still arrives, we will refund it.`,
          ],
          'See the order',
        ),
      };
    case 'order.fulfilled':
      return {
        subject: `Order ${facts.number} is fulfilled`,
        text: letter(
          facts,
          [`Your order ${facts.number} has been fulfilled. Thank you!`, lines(facts)],
          'See the order',
        ),
      };
    case 'payment.refund-required':
      if (!refund) return null;
      return {
        subject: `We will refund a payment for order ${facts.number}`,
        text: letter(
          facts,
          [
            `We received ${money(refund.amountMinor, refund.currency)} for order ${facts.number}, ${WHY_REFUNDED[refund.reason]}. We will send the money back to you and tell you when that is done. You do not need to do anything.`,
          ],
          'See the order',
        ),
      };
    case 'payment.refunded':
      if (!refund) return null;
      return {
        subject: `Your refund for order ${facts.number}`,
        text: letter(
          facts,
          [
            `We refunded ${money(refund.amountMinor, refund.currency)} for order ${facts.number}. It can take a few days before your bank or wallet shows it.`,
          ],
          'See the order',
        ),
      };
    default:
      return null;
  }
}
