import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BadWebhookError,
  type CheckoutRequest,
  type HostedPaymentProvider,
  type RefundRequest,
  type RefundResult,
  type StartedCheckout,
  type Verification,
} from '../src/orders/payment-provider.js';
import { PaymentsReconciler } from '../src/orders/payments.reconciler.js';
import type { Mailer, MailMessage } from '../src/outbox/mailer.js';
import { OutboxDispatcher } from '../src/outbox/outbox.dispatcher.js';
import {
  DELIVERY,
  makeCategory,
  makeProduct,
  placeOrder as place,
  signUp,
  startContext,
  type Fixture,
  type Session,
  type TestContext,
} from './helpers.js';

const SECRET = 'a scripted webhook secret';
const sign = (raw: string) => createHmac('sha256', SECRET).update(raw).digest('hex');

/** A provider with its own payment page. The tests play the buyer and the provider's staff. */
class ScriptedGateway implements HostedPaymentProvider {
  readonly name = 'scripted-page';
  readonly checkouts: CheckoutRequest[] = [];
  readonly refunds: RefundRequest[] = [];
  readonly answers = new Map<string, Verification>();
  verified = 0;
  down = false;
  pageUrl = (r: CheckoutRequest) => `https://pay.example.test/${r.reference}`;
  onRefund: (r: RefundRequest) => Promise<RefundResult> = async (r) => ({
    status: 'succeeded',
    providerRef: `rf_${r.reference}`,
  });
  onRefundStatus: (ref: string) => Promise<RefundResult> = async (ref) => ({
    status: 'pending',
    providerRef: ref,
  });

  async startCheckout(request: CheckoutRequest): Promise<StartedCheckout> {
    if (this.down) throw new Error('the provider is down');
    this.checkouts.push(request);
    return { checkoutUrl: this.pageUrl(request), providerRef: null };
  }
  readWebhook(raw: string, headers: Record<string, string | string[] | undefined>) {
    if (headers['x-scripted-signature'] !== sign(raw)) throw new BadWebhookError('wrong signature');
    const body = JSON.parse(raw) as { reference?: string };
    return body.reference ? { reference: body.reference } : null;
  }
  async verify({ reference }: { reference: string }): Promise<Verification> {
    this.verified += 1;
    if (this.down) throw new Error('the provider is down');
    return this.answers.get(reference) ?? { status: 'open' };
  }
  async refund(request: RefundRequest): Promise<RefundResult> {
    this.refunds.push(request);
    return this.onRefund(request);
  }
  refundStatus(ref: string): Promise<RefundResult> {
    return this.onRefundStatus(ref);
  }

  /** The buyer pays on the provider's page. */
  buyerPays(reference: string, amountMinor = 7_500, currency = 'ETB') {
    this.answers.set(reference, {
      status: 'paid',
      amountMinor,
      currency,
      providerRef: `ch_${reference}`,
    });
  }
}

class RecordingMailer implements Mailer {
  readonly configured = true;
  readonly sent: MailMessage[] = [];
  async send(message: MailMessage): Promise<void> {
    this.sent.push(message);
  }
}

const gateway = new ScriptedGateway();
const mailer = new RecordingMailer();
let ctx: TestContext;
let admin: Session;
let manager: Session;
let fixture: Fixture;

beforeAll(async () => {
  ctx = await startContext(gateway, { mailer });
  admin = await signUp(ctx, 'admin');
  manager = await signUp(ctx, 'manager');
  fixture = await makeCategory(ctx, manager);
});
afterAll(async () => {
  await ctx.close();
});
beforeEach(() => {
  gateway.down = false;
  gateway.pageUrl = (r) => `https://pay.example.test/${r.reference}`;
  gateway.onRefund = async (r) => ({ status: 'succeeded', providerRef: `rf_${r.reference}` });
  gateway.onRefundStatus = async (ref) => ({ status: 'pending', providerRef: ref });
});

const placeOrder = () => place(ctx, manager, fixture);
const pay = (user: Session, orderId: string) =>
  ctx.http().post(`/api/v1/orders/${orderId}/payments`).set(user.auth).send({ method: 'card' });
const cancel = (user: Session, orderId: string) =>
  ctx.http().post(`/api/v1/orders/${orderId}/cancel`).set(user.auth);
const comeBack = (user: Session, orderId: string) =>
  ctx.http().post(`/api/v1/orders/${orderId}/payments/check`).set(user.auth);
const paymentsOf = async (user: Session, orderId: string) =>
  (await ctx.http().get(`/api/v1/orders/${orderId}/payments`).set(user.auth)).body;
const statusOf = async (user: Session, orderId: string) =>
  (await ctx.http().get(`/api/v1/orders/${orderId}`).set(user.auth)).body.status;
const webhook = (reference: string, signature?: string, provider = 'scripted-page') => {
  const raw = JSON.stringify({ event: 'something happened', reference, spacing: '  kept  ' });
  return ctx
    .http()
    .post(`/api/v1/payments/webhooks/${provider}`)
    .set('content-type', 'application/json')
    .set('x-scripted-signature', signature ?? sign(raw))
    .send(raw);
};
const topicsOf = async (orderId: string) =>
  (
    await ctx.pool.query(
      `select topic from outbox_events where payload->>'orderId' = $1 order by id`,
      [orderId],
    )
  ).rows.map((r) => r.topic);
const refundOf = async (orderId: string) => {
  const { rows } = await ctx.pool.query('select * from refunds where order_id = $1', [orderId]);
  expect(rows).toHaveLength(1);
  return rows[0];
};
const age = (table: 'payments' | 'refunds', orderId: string, interval: string) =>
  ctx.pool.query(
    `update ${table} set created_at = created_at - $2::interval, checked_at = null
       ${table === 'refunds' ? ', approved_at = approved_at - $2::interval' : ''}
     where order_id = $1`,
    [orderId, interval],
  );
const reconcile = () => ctx.app.get(PaymentsReconciler, { strict: false }).run();
const approve = (id: string, who = admin) =>
  ctx.http().post(`/api/v1/refunds/${id}/approve`).set(who.auth);
const resolve = (id: string, body: object) =>
  ctx.http().post(`/api/v1/refunds/${id}/resolve`).set(admin.auth).send(body);

describe('paying on the page of the provider', () => {
  it('sends the buyer there, and the order is paid only when the provider confirms it', async () => {
    const { user, order } = await placeOrder();
    const started = await pay(user, order.id);
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({
      status: 'pending',
      checkoutUrl: `https://pay.example.test/${started.body.id}`,
    });
    expect(gateway.checkouts.at(-1)).toMatchObject({
      reference: started.body.id,
      amountMinor: 7_500,
      currency: 'ETB',
      orderNumber: order.number,
      customer: { email: user.email },
      returnUrl: `https://shop.example.test/orders/${order.id}?pay=return`,
    });

    // Coming back proves nothing: the provider has not seen any money yet.
    expect((await comeBack(user, order.id)).body[0].status).toBe('pending');
    expect(await statusOf(user, order.id)).toBe('pending_payment');

    gateway.buyerPays(started.body.id);
    expect((await webhook(started.body.id)).status).toBe(200);
    expect(await statusOf(user, order.id)).toBe('paid');
    expect((await paymentsOf(user, order.id))[0]).toMatchObject({
      status: 'succeeded',
      checkoutUrl: null,
      failure: null,
    });
    const audit = await ctx.pool.query(
      `select actor from audit_log where action = 'payment.succeeded' and entity_id = $1`,
      [order.id],
    );
    expect(audit.rows).toEqual([{ actor: 'system:payments' }]);
  });

  it('is confirmed on return when the webhook has not come', async () => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    gateway.buyerPays(body.id);
    expect((await comeBack(user, order.id)).body[0].status).toBe('succeeded');
    expect(await statusOf(user, order.id)).toBe('paid');
  });

  it('counts repeated and simultaneous webhooks once, before and after the buyer returns', async () => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    gateway.buyerPays(body.id);
    const all = await Promise.all([
      webhook(body.id),
      webhook(body.id),
      webhook(body.id),
      comeBack(user, order.id),
    ]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await webhook(body.id)).status).toBe(200);
    expect(await topicsOf(order.id)).toEqual(['order.placed', 'order.paid']);
    expect(
      (await ctx.pool.query('select 1 from refunds where order_id = $1', [order.id])).rowCount,
    ).toBe(0);
  });

  it('goes back to the same page instead of opening a second one', async () => {
    const { user, order } = await placeOrder();
    const first = await pay(user, order.id);
    const again = await pay(user, order.id);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.checkoutUrl).toBe(first.body.checkoutUrl);

    // Paid there meanwhile, then "Pay" once more: the answer is that it is paid.
    gateway.buyerPays(first.body.id);
    await ctx.pool.query('update payments set checked_at = null where order_id = $1', [order.id]);
    expect((await pay(user, order.id)).body).toMatchObject({
      id: first.body.id,
      status: 'succeeded',
    });
  });

  it('starts a new page after the provider declined the first', async () => {
    const { user, order } = await placeOrder();
    const first = await pay(user, order.id);
    gateway.answers.set(first.body.id, { status: 'failed', providerRef: 'ch_no' });
    await webhook(first.body.id);
    expect((await paymentsOf(user, order.id))[0]).toMatchObject({
      status: 'failed',
      failure: 'declined',
    });
    const second = await pay(user, order.id);
    expect(second.body.id).not.toBe(first.body.id);
    expect(second.body.status).toBe('pending');
  });

  it('never opens another person’s payment', async () => {
    const { user, order } = await placeOrder();
    await pay(user, order.id);
    const other = await signUp(ctx);
    const seen = gateway.verified;
    expect((await pay(other, order.id)).status).toBe(404);
    expect((await comeBack(other, order.id)).status).toBe(404);
    // Staff may look, but not pay for a customer.
    expect((await pay(manager, order.id)).status).toBe(404);
    expect(gateway.verified).toBe(seen);
    expect((await comeBack(manager, order.id)).status).toBe(200);
  });

  it('does not bother the provider about an order that costs nothing', async () => {
    const { user, order } = await place(ctx, manager, fixture, { priceMinor: 0 });
    const before = gateway.checkouts.length;
    expect((await pay(user, order.id)).body.status).toBe('succeeded');
    expect(gateway.checkouts).toHaveLength(before);
    expect(await statusOf(user, order.id)).toBe('paid');
  });
});

describe('webhooks are not believed', () => {
  it('refuses a wrong signature without looking any further', async () => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    gateway.buyerPays(body.id);
    const seen = gateway.verified;
    const res = await webhook(body.id, sign('something else'));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad-webhook');
    expect(gateway.verified).toBe(seen);
    expect(await statusOf(user, order.id)).toBe('pending_payment');
  });

  it('a signed webhook for an unpaid payment does not pay the order', async () => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    expect((await webhook(body.id)).status).toBe(200);
    expect(await statusOf(user, order.id)).toBe('pending_payment');
  });

  it('ignores a payment it does not know, and an unknown provider', async () => {
    expect((await webhook('00000000-0000-4000-8000-000000000000')).status).toBe(200);
    expect((await webhook('not an id at all')).status).toBe(200);
    expect((await webhook('x', undefined, 'someone-else')).status).toBe(404);
  });
});

describe('a provider that is down', () => {
  it('when the payment starts: nothing was charged and the buyer can try again at once', async () => {
    const { user, order } = await placeOrder();
    gateway.down = true;
    const res = await pay(user, order.id);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('payment-provider-error');
    gateway.down = false;
    expect((await pay(user, order.id)).body.status).toBe('pending');
    expect((await paymentsOf(user, order.id)).map((p: { failure: string }) => p.failure)).toEqual([
      'provider-error',
      null,
    ]);
  });

  it('when a payment is checked: the webhook is asked to come again and nothing changes', async () => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    gateway.buyerPays(body.id);
    gateway.down = true;
    expect((await webhook(body.id)).status).toBe(503);
    expect((await comeBack(user, order.id)).body[0].status).toBe('pending');
    gateway.down = false;
    expect((await webhook(body.id)).status).toBe(200);
    expect(await statusOf(user, order.id)).toBe('paid');
  });

  it('refuses a payment page that is not https', async () => {
    const strict = await startContext(gateway, { env: { NODE_ENV: 'production' } });
    try {
      const { user, order } = await place(strict, manager, fixture);
      gateway.pageUrl = () => 'http://pay.example.test/plain';
      const res = await strict
        .http()
        .post(`/api/v1/orders/${order.id}/payments`)
        .set(user.auth)
        .send({ method: 'card' });
      expect(res.status).toBe(502);
    } finally {
      await strict.close();
    }
  });
});

describe('a buyer who does not come back', () => {
  it('is found by the background check, without webhook or return', async () => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    gateway.buyerPays(body.id);
    await reconcile();
    expect(await statusOf(user, order.id)).toBe('pending_payment'); // too fresh to look at
    await age('payments', order.id, '3 minutes');
    await reconcile();
    expect(await statusOf(user, order.id)).toBe('paid');
  });

  it('and never paid: the payment is given up after a day, and can still arrive later', async () => {
    const { user, order } = await placeOrder();
    const first = await pay(user, order.id);
    await age('payments', order.id, '25 hours');
    await reconcile();
    expect((await paymentsOf(user, order.id))[0]).toMatchObject({
      status: 'failed',
      failure: 'abandoned',
    });
    expect(await statusOf(user, order.id)).toBe('pending_payment');

    // The old page was still open, and the buyer pays there now.
    gateway.buyerPays(first.body.id);
    await age('payments', order.id, '1 hour');
    await reconcile();
    expect(await statusOf(user, order.id)).toBe('paid');
  });
});

describe('money that has to go back', () => {
  it('paid after the order was cancelled: refund, stock stays with the shop', async () => {
    const { user, product, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    await cancel(user, order.id);
    gateway.buyerPays(body.id);
    await webhook(body.id);
    await webhook(body.id);

    expect(await statusOf(user, order.id)).toBe('cancelled');
    expect((await paymentsOf(user, order.id))[0]).toMatchObject({
      status: 'failed',
      failure: 'order-not-payable',
      refund: { status: 'requested', amountMinor: 7_500, currency: 'ETB' },
    });
    expect(await topicsOf(order.id)).toEqual([
      'order.placed',
      'order.cancelled',
      'payment.refund-required',
    ]);
    const fresh = await ctx.http().get(`/api/v1/products/${product.id}`);
    expect(fresh.body.stock).toBe(5);

    // Nothing moves until an administrator says so.
    const refund = await refundOf(order.id);
    expect(gateway.refunds.some((r) => r.paymentReference === body.id)).toBe(false);
    expect((await approve(refund.id, manager)).status).toBe(403);
    expect((await approve(refund.id, user)).status).toBe(403);

    const done = await approve(refund.id);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: 'succeeded', orderNumber: order.number });
    expect(gateway.refunds.filter((r) => r.paymentReference === body.id)).toEqual([
      {
        reference: `${refund.id}-1`,
        paymentReference: body.id,
        providerRef: `ch_${body.id}`,
        amountMinor: 7_500,
        currency: 'ETB',
        reason: 'order-cancelled',
      },
    ]);
    expect((await approve(refund.id)).status).toBe(409);
    expect((await paymentsOf(user, order.id))[0].refund.status).toBe('succeeded');

    await ctx.app.get(OutboxDispatcher, { strict: false }).drain();
    const mails = mailer.sent.filter((m) => m.to === user.email).map((m) => m.subject);
    expect(mails).toEqual([
      `Order ${order.number} received`,
      `Order ${order.number} is cancelled`,
      `We will refund a payment for order ${order.number}`,
      `Your refund for order ${order.number}`,
    ]);
    const audit = await ctx.pool.query(
      `select action, actor from audit_log where entity_id = $1 and action like 'refund.%' order by id`,
      [order.id],
    );
    expect(audit.rows).toEqual([
      { action: 'refund.approved', actor: admin.id },
      { action: 'refund.succeeded', actor: admin.id },
    ]);
  });

  it.each([
    ['too little', 7_499, 'ETB'],
    ['too much', 7_501, 'ETB'],
    ['another currency', 7_500, 'USD'],
  ])('%s: the order stays unpaid and what arrived is refunded', async (_what, amount, currency) => {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    gateway.buyerPays(body.id, amount, currency);
    await webhook(body.id);
    expect(await statusOf(user, order.id)).toBe('pending_payment');
    expect((await paymentsOf(user, order.id))[0]).toMatchObject({
      status: 'failed',
      failure: 'amount-mismatch',
      refund: { status: 'requested', amountMinor: amount, currency },
    });
    expect((await pay(user, order.id)).body.status).toBe('pending');
  });

  it('paid twice, through an old page and a new one: the second payment is refunded', async () => {
    const { user, order } = await placeOrder();
    const first = await pay(user, order.id);
    await age('payments', order.id, '25 hours');
    await reconcile();
    const second = await pay(user, order.id);
    gateway.buyerPays(second.body.id);
    gateway.buyerPays(first.body.id);
    await Promise.all([webhook(second.body.id), webhook(first.body.id)]);
    expect(await statusOf(user, order.id)).toBe('paid');
    const list = await paymentsOf(user, order.id);
    expect(list.map((p: { status: string }) => p.status).sort()).toEqual(['failed', 'succeeded']);
    expect(await refundOf(order.id)).toMatchObject({ reason: 'paid-twice', status: 'requested' });
  });

  it('the last unit cannot be sold to someone else while the buyer is paying', async () => {
    const product = await makeProduct(ctx, manager, fixture, { stock: 1, priceMinor: 7_500 });
    const [buyer, late] = [await signUp(ctx), await signUp(ctx)];
    const order = async (user: Session) => {
      await ctx.http().put(`/api/v1/cart/items/${product.id}`).set(user.auth).send({ quantity: 1 });
      return ctx.http().post('/api/v1/orders').set(user.auth).send({ delivery: DELIVERY });
    };
    // Both have it in the cart; the first to order holds it until paid or cancelled.
    await ctx.http().put(`/api/v1/cart/items/${product.id}`).set(late.auth).send({ quantity: 1 });
    const mine = await order(buyer);
    const { body } = await pay(buyer, mine.body.id);
    expect(
      (await ctx.http().post('/api/v1/orders').set(late.auth).send({ delivery: DELIVERY })).status,
    ).toBe(409);
    gateway.buyerPays(body.id);
    await webhook(body.id);
    expect(await statusOf(buyer, mine.body.id)).toBe('paid');

    // The other way round: cancelled, sold to someone else, then the old payment arrives.
    const again = await makeProduct(ctx, manager, fixture, { stock: 1, priceMinor: 7_500 });
    await ctx.http().put(`/api/v1/cart/items/${again.id}`).set(buyer.auth).send({ quantity: 1 });
    const gone = await ctx
      .http()
      .post('/api/v1/orders')
      .set(buyer.auth)
      .send({ delivery: DELIVERY });
    const slow = await pay(buyer, gone.body.id);
    await cancel(buyer, gone.body.id);
    await ctx.http().delete('/api/v1/cart').set(late.auth);
    await ctx.http().put(`/api/v1/cart/items/${again.id}`).set(late.auth).send({ quantity: 1 });
    expect(
      (await ctx.http().post('/api/v1/orders').set(late.auth).send({ delivery: DELIVERY })).status,
    ).toBe(201);
    gateway.buyerPays(slow.body.id);
    await webhook(slow.body.id);
    expect(await statusOf(buyer, gone.body.id)).toBe('cancelled');
    expect(await refundOf(gone.body.id)).toMatchObject({ reason: 'order-cancelled' });
    expect((await ctx.http().get(`/api/v1/products/${again.id}`)).body.stock).toBe(0);
  });
});

describe('refunds', () => {
  async function requested() {
    const { user, order } = await placeOrder();
    const { body } = await pay(user, order.id);
    await cancel(user, order.id);
    gateway.buyerPays(body.id);
    await webhook(body.id);
    return { user, order, paymentId: body.id as string, refund: await refundOf(order.id) };
  }
  const given = (paymentId: string) =>
    gateway.refunds.filter((r) => r.paymentReference === paymentId);

  it('two administrators at once give it to the provider once', async () => {
    const { paymentId, refund } = await requested();
    const both = await Promise.all([approve(refund.id), approve(refund.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(given(paymentId)).toHaveLength(1);
  });

  it('the database refuses a second refund of one payment', async () => {
    const { order, paymentId } = await requested();
    await expect(
      ctx.pool.query(
        `insert into refunds (payment_id, order_id, amount_minor, currency, reason)
         values ($1, $2, 1, 'ETB', 'paid-twice')`,
        [paymentId, order.id],
      ),
    ).rejects.toThrow(/refunds_payment_uq/);
  });

  it('that take the provider days are followed until they end', async () => {
    const { user, order, refund } = await requested();
    gateway.onRefund = async (r) => ({ status: 'pending', providerRef: `slow_${r.reference}` });
    expect((await approve(refund.id)).body.status).toBe('processing');
    expect((await paymentsOf(user, order.id))[0].refund.status).toBe('processing');
    await age('refunds', order.id, '3 minutes');
    await reconcile();
    expect((await refundOf(order.id)).status).toBe('processing');
    // The provider has it, so nobody can declare it undone and send a second one.
    await age('refunds', order.id, '1 hour');
    const undone = await resolve(refund.id, { refunded: false, note: 'takes too long' });
    expect(undone.body.code).toBe('refund-in-progress');

    gateway.onRefundStatus = async (ref) => ({ status: 'succeeded', providerRef: ref });
    await age('refunds', order.id, '3 minutes');
    await reconcile();
    expect(await refundOf(order.id)).toMatchObject({
      status: 'succeeded',
      provider_ref: `slow_${refund.id}-1`,
    });
    expect((await topicsOf(order.id)).filter((t) => t === 'payment.refunded')).toHaveLength(1);
  });

  it('that the provider ends as not done can be approved again, under a new reference', async () => {
    const { order, paymentId, refund } = await requested();
    gateway.onRefund = async (r) => ({ status: 'pending', providerRef: `rf_${r.reference}` });
    await approve(refund.id);
    gateway.onRefundStatus = async () => ({ status: 'failed', reason: 'the bank sent it back' });
    // This time the webhook of the provider brings the news.
    await webhook(paymentId);
    expect(await refundOf(order.id)).toMatchObject({
      status: 'failed',
      failure: 'the bank sent it back',
    });
    gateway.onRefund = async (r) => ({ status: 'succeeded', providerRef: `rf_${r.reference}` });
    expect((await approve(refund.id)).body.status).toBe('succeeded');
    expect(given(paymentId).map((r) => r.reference)).toEqual([`${refund.id}-1`, `${refund.id}-2`]);
  });

  it('with an unclear answer are not repeated until a person has looked it up', async () => {
    const { order, paymentId, refund } = await requested();
    gateway.onRefund = async () => {
      throw new Error('timeout');
    };
    expect((await approve(refund.id)).body).toMatchObject({
      status: 'processing',
      failure: 'The provider gave no clear answer',
    });
    expect((await approve(refund.id)).status).toBe(409);
    const early = await resolve(refund.id, { refunded: false, note: 'not in the dashboard' });
    expect(early.body.code).toBe('refund-in-progress');

    await age('refunds', order.id, '11 minutes');
    const looked = await resolve(refund.id, { refunded: false, note: 'not in the dashboard' });
    expect(looked.body).toMatchObject({ status: 'failed', failure: 'not in the dashboard' });
    gateway.onRefund = async (r) => ({ status: 'succeeded', providerRef: `rf_${r.reference}` });
    await approve(refund.id);
    // The same reference as before, so a provider that did get the first request refuses this one.
    expect(given(paymentId).map((r) => r.reference)).toEqual([`${refund.id}-1`, `${refund.id}-1`]);
  });

  it('made by hand can be recorded, with a note, and are then closed', async () => {
    const { order, paymentId, refund } = await requested();
    expect((await resolve(refund.id, { refunded: true })).status).toBe(400);
    const done = await resolve(refund.id, { refunded: true, note: 'bank transfer on 4 May' });
    expect(done.body.status).toBe('succeeded');
    expect((await approve(refund.id)).status).toBe(409);
    expect((await resolve(refund.id, { refunded: false, note: 'changed my mind' })).status).toBe(
      409,
    );
    expect(given(paymentId)).toHaveLength(0);
    expect(await topicsOf(order.id)).toContain('payment.refunded');
  });

  it('of a payment taken through another provider are not sent to this one', async () => {
    const { order, paymentId, refund } = await requested();
    await ctx.pool.query(`update payments set provider = 'the-old-one' where id = $1`, [paymentId]);
    const res = await approve(refund.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('refund-by-hand');
    expect((await refundOf(order.id)).status).toBe('requested');
    expect(given(paymentId)).toHaveLength(0);
  });

  it('are listed for administrators only', async () => {
    const { user, refund } = await requested();
    const list = await ctx.http().get('/api/v1/refunds?status=requested&limit=100').set(admin.auth);
    expect(list.body.items.map((r: { id: string }) => r.id)).toContain(refund.id);
    expect((await ctx.http().get('/api/v1/refunds').set(manager.auth)).status).toBe(403);
    expect((await ctx.http().get('/api/v1/refunds').set(user.auth)).status).toBe(403);
    expect((await ctx.http().get('/api/v1/refunds')).status).toBe(401);
  });
});
