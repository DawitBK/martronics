export const PAYMENT_PROVIDER = 'PAYMENT_PROVIDER';

export interface ChargeRequest {
  /** Stable per payment attempt; providers use it to refuse a double charge. */
  reference: string;
  amountMinor: number;
  currency: string;
  method: string;
}

export interface ChargeResult {
  status: 'succeeded' | 'failed';
  providerRef: string;
}

export interface CheckoutRequest extends ChargeRequest {
  /** What the buyer sees on the provider's page. */
  orderNumber: string;
  customer: { email: string; firstName: string; lastName: string };
  /** Where the provider sends the buyer afterwards. Arriving there proves nothing about the payment. */
  returnUrl: string;
}

export interface StartedCheckout {
  /** The provider's page where the buyer pays. */
  checkoutUrl: string;
  /** The provider's own id for the payment, when it has one already. */
  providerRef: string | null;
}

/** What the provider answers when it is asked, server to server, about one payment. */
export type Verification =
  | { status: 'paid'; amountMinor: number; currency: string; providerRef: string | null }
  | { status: 'failed'; providerRef: string | null }
  /** Not paid yet, or not known to the provider: it may still be paid. */
  | { status: 'open' };

export interface RefundRequest {
  /** Stable for one refund, so that the provider can refuse a second request for the same money. */
  reference: string;
  paymentReference: string;
  providerRef: string | null;
  amountMinor: number;
  currency: string;
  reason: string;
}

export type RefundResult =
  | { status: 'succeeded'; providerRef: string }
  /** Accepted; the provider is working on it. */
  | { status: 'pending'; providerRef: string }
  /** Not done, for certain. */
  | { status: 'failed'; reason: string };

/** A webhook that is not signed by the provider. */
export class BadWebhookError extends Error {
  override name = 'BadWebhookError';
}

export interface Refunds {
  /** Throws when the outcome is unknown. */
  refund(request: RefundRequest): Promise<RefundResult>;
  /** The state of a refund that was `pending`, by the provider's own id for it. */
  refundStatus(providerRef: string): Promise<RefundResult>;
}

/** A provider that takes the money in one call. */
export interface DirectPaymentProvider extends Partial<Refunds> {
  readonly name: string;
  charge(request: ChargeRequest): Promise<ChargeResult>;
}

/**
 * A provider with its own payment page (Chapa, Telebirr, Stripe). The buyer goes there and the result
 * comes later. The webhook is only a hint to look: it names a payment, and `verify` then asks the
 * provider itself.
 */
export interface HostedPaymentProvider extends Refunds {
  readonly name: string;
  /** Throws when the buyer cannot pay; nothing was charged then. */
  startCheckout(request: CheckoutRequest): Promise<StartedCheckout>;
  /** The payment a webhook is about, or null when it is about something else. Throws `BadWebhookError`. */
  readWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): { reference: string } | null;
  /** Throws when the provider gave no usable answer. */
  verify(payment: { reference: string; providerRef: string | null }): Promise<Verification>;
}

/**
 * The seam to a real gateway. Orders only ever call this port, so adding a provider means one new
 * class and no change to order logic.
 */
export type PaymentProvider = DirectPaymentProvider | HostedPaymentProvider;

export const isHosted = (provider: PaymentProvider): provider is HostedPaymentProvider =>
  'startCheckout' in provider;

/** Deterministic stand-in used in development and tests: it approves every charge and every refund. */
export class TestPaymentProvider implements DirectPaymentProvider {
  readonly name = 'test';

  async charge(request: ChargeRequest): Promise<ChargeResult> {
    return { status: 'succeeded', providerRef: `test_${request.reference}` };
  }

  async refund(request: RefundRequest): Promise<RefundResult> {
    return { status: 'succeeded', providerRef: `test_refund_${request.reference}` };
  }

  async refundStatus(providerRef: string): Promise<RefundResult> {
    return { status: 'succeeded', providerRef };
  }
}
