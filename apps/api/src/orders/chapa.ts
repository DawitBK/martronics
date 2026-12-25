import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadWebhookError,
  type CheckoutRequest,
  type HostedPaymentProvider,
  type RefundRequest,
  type RefundResult,
  type StartedCheckout,
  type Verification,
} from './payment-provider.js';

const CHAPA_API = 'https://api.chapa.co/v1';
/** Shorter than the web app waits for the API, so the buyer gets a clear answer. */
const TIMEOUT_MS = 6_000;

const toMajor = (minor: number): string => (minor / 100).toFixed(2);
/** "75", "75.5", 75.5 -> 7550; null for anything that is not a plain amount with at most two decimals. */
function toMinor(major: unknown): number | null {
  const text = String(major ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  if (/[1-9]/.test(fraction.slice(2))) return null;
  return Number(whole) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
}

interface ChapaAnswer {
  status?: string | null;
  message?: unknown;
  data?: Record<string, unknown> | null;
}

export interface ChapaSettings {
  secretKey: string;
  /** The "secret hash" set next to the webhook address in the Chapa dashboard. */
  webhookSecret: string;
  /** Another address than Chapa's own: a stand-in for tests. */
  apiUrl?: string | undefined;
}

export const isChapaTestKey = (key: string): boolean => key.startsWith('CHASECK_TEST-');

/**
 * Chapa (cards, Telebirr, CBE Birr and bank transfer on one payment page), in birr.
 * Written from https://developer.chapa.co (accept payments, verify payments, webhooks, refund).
 */
export class ChapaProvider implements HostedPaymentProvider {
  readonly name = 'chapa';

  constructor(
    private readonly settings: ChapaSettings,
    private readonly http: typeof fetch = fetch,
  ) {}

  async startCheckout(request: CheckoutRequest): Promise<StartedCheckout> {
    const { ok, status, body } = await this.call('POST', '/transaction/initialize', {
      amount: toMajor(request.amountMinor),
      currency: request.currency,
      email: request.customer.email,
      first_name: request.customer.firstName,
      last_name: request.customer.lastName,
      tx_ref: request.reference,
      return_url: request.returnUrl,
      customization: { title: 'Martronics', description: `Order ${request.orderNumber}` },
    });
    const url = body.data?.['checkout_url'];
    if (!ok || body.status !== 'success' || typeof url !== 'string') {
      throw new Error(`Chapa refused the checkout (${status}): ${describe(body)}`);
    }
    return { checkoutUrl: url, providerRef: null };
  }

  /**
   * `x-chapa-signature` is the HMAC of the body. Chapa's documentation computes it over the parsed body
   * written out again, which differs from the bytes that arrived when Chapa escapes a character
   * differently, so both are accepted: neither can be made without the secret.
   *
   * Chapa also sends `chapa-signature`, which signs the secret with itself. It is the same for every
   * webhook and says nothing about this one, so it is not accepted.
   */
  readWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>) {
    const given = headers['x-chapa-signature'];
    if (typeof given !== 'string') throw new BadWebhookError('The signature is missing');
    let event: { tx_ref?: unknown } | null;
    try {
      event = JSON.parse(rawBody) as { tx_ref?: unknown } | null;
    } catch {
      throw new BadWebhookError('The body is not JSON');
    }
    const received = Buffer.from(given, 'hex');
    const signs = (text: string) => {
      const expected = createHmac('sha256', this.settings.webhookSecret).update(text).digest();
      return received.length === expected.length && timingSafeEqual(received, expected);
    };
    if (!signs(rawBody) && !signs(JSON.stringify(event))) {
      throw new BadWebhookError('The signature does not match');
    }
    return typeof event?.tx_ref === 'string' ? { reference: event.tx_ref } : null;
  }

  async verify({ reference }: { reference: string }): Promise<Verification> {
    const { ok, status, body } = await this.call(
      'GET',
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
    // Chapa answers 404 both for "not paid yet" and for a transaction it does not know.
    if (status === 404) return { status: 'open' };
    if (!ok || !body.data) throw new Error(`Chapa did not verify (${status}): ${describe(body)}`);
    const { data } = body;
    if (data['tx_ref'] !== reference) throw new Error('Chapa answered about another payment');
    const providerRef = typeof data['reference'] === 'string' ? data['reference'] : null;
    if (data['status'] === 'success') {
      const amountMinor = toMinor(data['amount']);
      if (amountMinor === null || typeof data['currency'] !== 'string') {
        throw new Error('Chapa did not say how much was paid');
      }
      // Play money never pays a real order.
      if (data['mode'] === 'test' && !isChapaTestKey(this.settings.secretKey)) {
        throw new Error('Chapa reports a test payment for a live key');
      }
      return { status: 'paid', amountMinor, currency: data['currency'], providerRef };
    }
    if (typeof data['status'] === 'string' && /^(failed|cancelled)/.test(data['status'])) {
      return { status: 'failed', providerRef };
    }
    return { status: 'open' };
  }

  async refund(request: RefundRequest): Promise<RefundResult> {
    const { ok, status, body } = await this.call(
      'POST',
      `/refund/${encodeURIComponent(request.paymentReference)}`,
      {
        amount: toMajor(request.amountMinor),
        reason: request.reason,
        reference: request.reference,
      },
    );
    const refundRef = body.data?.['ref_id'];
    if (ok && body.status === 'success' && typeof refundRef === 'string') {
      return refundState(body.data?.['status'], refundRef);
    }
    // A clear no (such as not enough balance). Anything else, a duplicate reference included, stays unclear.
    if (status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429) {
      const reason = describe(body);
      if (!/reference/i.test(reason)) return { status: 'failed', reason };
    }
    throw new Error(`Chapa gave no clear answer to a refund (${status}): ${describe(body)}`);
  }

  async refundStatus(providerRef: string): Promise<RefundResult> {
    const { ok, status, body } = await this.call(
      'GET',
      `/refund/${encodeURIComponent(providerRef)}/verify`,
    );
    if (!ok || !body.data) {
      throw new Error(`Chapa did not show the refund (${status}): ${describe(body)}`);
    }
    return refundState(body.data['status'], providerRef);
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
  ): Promise<{ ok: boolean; status: number; body: ChapaAnswer }> {
    const res = await this.http(`${this.settings.apiUrl ?? CHAPA_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.settings.secretKey}`,
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as ChapaAnswer | null;
    return { ok: res.ok, status: res.status, body: body ?? {} };
  }
}

function refundState(status: unknown, providerRef: string): RefundResult {
  if (status === 'refunded') return { status: 'succeeded', providerRef };
  if (status === 'reversed') {
    return { status: 'failed', reason: 'Chapa could not complete the refund (reversed)' };
  }
  return { status: 'pending', providerRef };
}

/** Chapa's message is a text, or an object with one list per field. */
const describe = (body: ChapaAnswer): string =>
  (typeof body.message === 'string'
    ? body.message
    : JSON.stringify(body.message ?? 'no message')
  ).slice(0, 300);
