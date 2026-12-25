import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ChapaProvider } from './chapa.js';
import { BadWebhookError } from './payment-provider.js';

const webhookSecret = 'not a real webhook secret';
const REFERENCE = '0197b0f0-0000-7000-8000-000000000001';

/** A provider whose HTTP answers are scripted; it keeps the requests. */
function scripted(
  status: number,
  body: unknown,
  secretKey = 'CHASECK_TEST-not-a-real-key',
): { provider: ChapaProvider; requests: { url: string; init: RequestInit }[] } {
  const requests: { url: string; init: RequestInit }[] = [];
  const http = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { provider: new ChapaProvider({ secretKey, webhookSecret }, http), requests };
}

const checkout = {
  reference: REFERENCE,
  amountMinor: 1_205,
  currency: 'ETB',
  method: 'card',
  orderNumber: 'MT-1000',
  customer: { email: 'cora@example.test', firstName: 'Cora', lastName: 'Customer' },
  returnUrl: 'https://shop.example.test/orders/1?pay=return',
};
const paid = {
  status: 'success',
  message: 'Payment details',
  data: {
    tx_ref: REFERENCE,
    reference: 'CH123',
    status: 'success',
    amount: 12.05,
    charge: 0.4,
    currency: 'ETB',
    mode: 'test',
  },
};

describe('starting a checkout', () => {
  it('sends the amount in birr under our reference, and returns the payment page', async () => {
    const { provider, requests } = scripted(200, {
      status: 'success',
      message: 'Hosted Link',
      data: { checkout_url: 'https://checkout.chapa.co/checkout/payment/abc' },
    });
    expect(await provider.startCheckout(checkout)).toEqual({
      checkoutUrl: 'https://checkout.chapa.co/checkout/payment/abc',
      providerRef: null,
    });
    expect(requests[0]!.url).toBe('https://api.chapa.co/v1/transaction/initialize');
    expect(requests[0]!.init.headers).toMatchObject({
      authorization: 'Bearer CHASECK_TEST-not-a-real-key',
    });
    expect(JSON.parse(requests[0]!.init.body as string)).toMatchObject({
      amount: '12.05',
      currency: 'ETB',
      tx_ref: REFERENCE,
      email: 'cora@example.test',
      return_url: checkout.returnUrl,
    });
  });

  it('fails with the reason when Chapa refuses, also when the reason is a list per field', async () => {
    const { provider } = scripted(400, {
      status: 'failed',
      message: { email: ['validation.email'] },
      data: null,
    });
    await expect(provider.startCheckout(checkout)).rejects.toThrow(/400.*validation\.email/);
  });
});

describe('verifying', () => {
  const verify = (status: number, body: unknown, key?: string) =>
    scripted(status, body, key).provider.verify({ reference: REFERENCE });
  const withData = (data: object) => ({ ...paid, data: { ...paid.data, ...data } });

  it('reads the amount in whole santim, whatever way it is written', async () => {
    expect(await verify(200, paid)).toEqual({
      status: 'paid',
      amountMinor: 1_205,
      currency: 'ETB',
      providerRef: 'CH123',
    });
    for (const [amount, minor] of [
      ['75.00', 7_500],
      [75, 7_500],
      ['0.1', 10],
      [1.1, 110],
      ['1234.50', 123_450],
    ] as const) {
      expect(await verify(200, withData({ amount }))).toMatchObject({ amountMinor: minor });
    }
  });

  it('takes "not paid yet" and an unknown payment as open', async () => {
    const unpaid = { message: 'Payment not paid yet', status: null, data: null };
    expect(await verify(404, unpaid)).toEqual({ status: 'open' });
    expect(await verify(200, withData({ status: 'pending' }))).toEqual({ status: 'open' });
  });

  it('knows a failed and a cancelled payment', async () => {
    for (const status of ['failed', 'failed/cancelled', 'cancelled']) {
      expect(await verify(200, withData({ status }))).toMatchObject({ status: 'failed' });
    }
  });

  it.each([
    ['the server is broken', 500, 'oops'],
    ['the key is refused', 401, { status: 'failed', message: 'Invalid API Key', data: null }],
    ['another payment is described', 200, withData({ tx_ref: 'another' })],
    ['the amount is missing', 200, withData({ amount: null })],
    ['the amount has parts of a santim', 200, withData({ amount: '12.056' })],
  ])('never decides when %s', async (_why, status, body) => {
    await expect(verify(status, body)).rejects.toThrow();
  });

  it('does not take play money for a live key', async () => {
    await expect(verify(200, paid, 'CHASECK-not-a-real-key')).rejects.toThrow(/test payment/);
  });
});

describe('webhooks', () => {
  const { provider } = scripted(200, {});
  const raw = `{"event":"charge.success", "tx_ref":"${REFERENCE}",  "status":"success"}`;
  const hmac = (text: string) => createHmac('sha256', webhookSecret).update(text).digest('hex');

  it('accept the signature of the exact body', () => {
    expect(provider.readWebhook(raw, { 'x-chapa-signature': hmac(raw) })).toEqual({
      reference: REFERENCE,
    });
    expect(provider.readWebhook('{}', { 'x-chapa-signature': hmac('{}') })).toBeNull();
  });

  it('accept the signature of the same body written out by JSON.stringify', () => {
    const escaped = `{"tx_ref":"${REFERENCE}","url":"https:\\/\\/shop.example.test"}`;
    const rewritten = JSON.stringify(JSON.parse(escaped));
    expect(rewritten).not.toBe(escaped);
    for (const text of [escaped, rewritten]) {
      expect(provider.readWebhook(escaped, { 'x-chapa-signature': hmac(text) })).toEqual({
        reference: REFERENCE,
      });
    }
  });

  it.each([
    ['no signature', {}],
    ['a signature of another body', { 'x-chapa-signature': hmac(`${raw} `) }],
    ['something that is not a signature', { 'x-chapa-signature': 'zz' }],
    // The same for every webhook, so anyone who saw one could forge the next.
    ['only the signature of the secret itself', { 'chapa-signature': hmac(webhookSecret) }],
  ])('refuse %s', (_what, headers) => {
    expect(() => provider.readWebhook(raw, headers)).toThrow(BadWebhookError);
  });
});

describe('refunds', () => {
  const request = {
    reference: 'refund-1',
    paymentReference: REFERENCE,
    providerRef: 'CH123',
    amountMinor: 1_205,
    currency: 'ETB',
    reason: 'order-cancelled',
  };
  const accepted = (status: string) => ({
    status: 'success',
    message: 'Refund initiated',
    data: { ref_id: 'RF1', status },
  });

  it('ask for the received amount under our own reference', async () => {
    const { provider, requests } = scripted(200, accepted('initiated'));
    expect(await provider.refund(request)).toEqual({ status: 'pending', providerRef: 'RF1' });
    expect(requests[0]!.url).toBe(`https://api.chapa.co/v1/refund/${REFERENCE}`);
    expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
      amount: '12.05',
      reason: 'order-cancelled',
      reference: 'refund-1',
    });
  });

  it.each([
    ['initiated', 'pending'],
    ['processing', 'pending'],
    ['refunded', 'succeeded'],
    ['reversed', 'failed'],
  ])('Chapa’s "%s" is %s', async (theirs, ours) => {
    const { provider, requests } = scripted(200, accepted(theirs));
    expect((await provider.refundStatus('RF1')).status).toBe(ours);
    expect(requests[0]!.url).toBe('https://api.chapa.co/v1/refund/RF1/verify');
  });

  it('are failed only on a clear no', async () => {
    const no = scripted(400, { status: 'failed', message: 'Insufficient balance', data: null });
    expect(await no.provider.refund(request)).toEqual({
      status: 'failed',
      reason: 'Insufficient balance',
    });
    for (const [status, body] of [
      [500, 'oops'],
      [429, { message: 'Slow down' }],
      [400, { status: 'failed', message: 'Refund reference has been used before' }],
      [200, 'not json'],
    ] as const) {
      await expect(scripted(status, body).provider.refund(request)).rejects.toThrow();
    }
  });
});
