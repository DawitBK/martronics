import { describe, expect, it } from 'vitest';
import { orderEmail, type OrderFacts } from './messages.js';

const facts: OrderFacts = {
  number: 'MT-1000',
  totalMinor: 123_450,
  currency: 'ETB',
  firstName: 'Cora',
  items: [
    { productName: 'Phone', quantity: 2, unitPriceMinor: 60_000 },
    { productName: 'Cable', quantity: 1, unitPriceMinor: 3_450 },
  ],
  link: 'https://shop.example.test/orders/1',
};

describe('order e-mails', () => {
  it.each(['order.placed', 'order.paid', 'order.cancelled', 'order.fulfilled'])(
    '%s names the order, the customer and the order page',
    (topic) => {
      const mail = orderEmail(topic, facts)!;
      expect(mail.subject).toContain('MT-1000');
      expect(mail.text).toContain('Hello Cora,');
      expect(mail.text).toContain(facts.link);
    },
  );

  it('writes amounts from integer minor units', () => {
    const { text } = orderEmail('order.placed', facts)!;
    expect(text).toContain('2 x Phone: ETB 1,200.00');
    expect(text).toContain('1 x Cable: ETB 34.50');
    expect(text).toContain('Total: ETB 1,234.50');
  });

  it('leaves the link out when the address of the shop is not known', () => {
    expect(orderEmail('order.paid', { ...facts, link: null })!.text).not.toContain('See the order');
  });

  it('has nothing to say about an event it does not know', () => {
    expect(orderEmail('something.else', facts)).toBeNull();
  });
});
