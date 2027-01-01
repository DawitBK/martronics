/**
 * A stand-in for Chapa on this machine, for the end-to-end checks: the same requests and answers as in
 * Chapa's documentation, a payment page a person (or a browser test) can use, and signed webhooks.
 * No money, no network. The API accepts it only outside production (CHAPA_API_URL).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const major = (value) => Number(value).toFixed(2);
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function startFakeChapa({ port, secretKey, webhookSecret, webhookUrl }) {
  const address = `http://127.0.0.1:${port}`;
  /** tx_ref -> what was asked for, and what the buyer did. */
  const payments = new Map();
  const refunds = new Map();
  const webhooks = [];

  async function notify(payment) {
    const body = JSON.stringify({
      event: payment.status === 'success' ? 'charge.success' : 'charge.failed/cancelled',
      type: 'API',
      tx_ref: payment.tx_ref,
      reference: payment.reference,
      status: payment.status,
      amount: major(payment.amount),
      currency: payment.currency,
      mode: 'test',
    });
    const signature = createHmac('sha256', webhookSecret).update(body).digest('hex');
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-chapa-signature': signature },
      body,
    });
    webhooks.push({ tx_ref: payment.tx_ref, answer: res.status });
  }

  const page = (payment) => `<!doctype html><html lang="en"><meta charset="utf-8">
    <title>Test payment page</title><h1>Test payment page</h1>
    <p>${escape(payment.customization?.description ?? '')}: <strong>${escape(payment.currency)} ${major(payment.amount)}</strong></p>
    <form method="post">
      <button name="do" value="pay">Pay</button>
      <button name="do" value="pay-silently">Pay, and tell the shop nothing</button>
      <button name="do" value="decline">Decline</button>
    </form>`;

  async function read(req) {
    let text = '';
    for await (const chunk of req) text += chunk;
    return text;
  }

  async function route(req, res) {
    const url = new URL(req.url, address);
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const failed = (status, message) => json(status, { status: 'failed', message, data: null });

    const paying = url.pathname.match(/^\/checkout\/([^/]+)$/);
    if (paying) {
      const payment = payments.get(decodeURIComponent(paying[1]));
      if (!payment) return failed(404, 'Invalid transaction or Transaction not found');
      if (req.method === 'POST') {
        const what = new URLSearchParams(await read(req)).get('do');
        payment.status = what === 'decline' ? 'failed' : 'success';
        if (what !== 'pay-silently') await notify(payment);
        res.writeHead(303, { location: payment.return_url });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(page(payment));
    }

    if (req.headers.authorization !== `Bearer ${secretKey}`) return failed(401, 'Invalid API Key');

    if (req.method === 'POST' && url.pathname === '/v1/transaction/initialize') {
      const body = JSON.parse(await read(req));
      if (payments.has(body.tx_ref)) {
        return failed(400, 'Transaction reference has been used before');
      }
      payments.set(body.tx_ref, { ...body, status: 'pending', reference: `CH${randomUUID()}` });
      return json(200, {
        status: 'success',
        message: 'Hosted Link',
        data: { checkout_url: `${address}/checkout/${encodeURIComponent(body.tx_ref)}` },
      });
    }
    const verify = url.pathname.match(/^\/v1\/transaction\/verify\/([^/]+)$/);
    if (req.method === 'GET' && verify) {
      const payment = payments.get(decodeURIComponent(verify[1]));
      if (!payment) return failed(404, 'Invalid transaction or Transaction not found');
      if (payment.status === 'pending') {
        return json(404, { message: 'Payment not paid yet', status: null, data: null });
      }
      return json(200, {
        status: 'success',
        message: 'Payment details',
        data: {
          tx_ref: payment.tx_ref,
          reference: payment.reference,
          status: payment.status,
          amount: Number(payment.amount),
          currency: payment.currency,
          mode: 'test',
        },
      });
    }
    const refundVerify = url.pathname.match(/^\/v1\/refund\/([^/]+)\/verify$/);
    if (req.method === 'GET' && refundVerify) {
      const refund = refunds.get(refundVerify[1]);
      return refund
        ? json(200, { status: 'success', message: 'Refund verified successfully', data: refund })
        : failed(404, 'Refund not found');
    }
    const refunding = url.pathname.match(/^\/v1\/refund\/([^/]+)$/);
    if (req.method === 'POST' && refunding) {
      const payment = payments.get(decodeURIComponent(refunding[1]));
      const body = JSON.parse(await read(req));
      if (payment?.status !== 'success') return failed(400, 'This payment cannot be refunded');
      if ([...refunds.values()].some((r) => r.payment_reference === payment.reference)) {
        return failed(400, 'This payment was refunded before');
      }
      const refund = {
        ref_id: `RF${randomUUID()}`,
        payment_reference: payment.reference,
        merchant_reference: body.reference,
        amount: Number(body.amount),
        currency: payment.currency,
        status: 'refunded',
      };
      refunds.set(refund.ref_id, refund);
      return json(200, { status: 'success', message: 'Refund initiated', data: refund });
    }
    return failed(404, 'Not found');
  }

  const server = createServer((req, res) => {
    route(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    apiUrl: `${address}/v1`,
    payments,
    refunds,
    webhooks,
    notify,
    close: () => server.close(),
  };
}
