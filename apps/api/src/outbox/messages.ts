export interface OrderFacts {
  number: string;
  totalMinor: number;
  currency: string;
  firstName: string;
  items: { productName: string; quantity: number; unitPriceMinor: number }[];
  /** The order page in the storefront, or null when the shop's address is not configured. */
  link: string | null;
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

/** The e-mail a customer gets for an order event, or null when the event has nothing to tell them. */
export function orderEmail(topic: string, facts: OrderFacts): Draft | null {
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
    default:
      return null;
  }
}
