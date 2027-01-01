import { pageSchema, paginationQuerySchema, sortQuerySchema } from '@martronics/kit';
import { z } from 'zod';
import {
  ORDER_STATUSES,
  PAYMENT_FAILURES,
  PAYMENT_STATUSES,
  REFUND_REASONS,
  REFUND_STATUSES,
} from '../db/schema.js';

export const idParamsSchema = z.object({ id: z.uuid() });

export const idempotencyHeaderSchema = z.object({
  'idempotency-key': z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Replays the stored response when the same key is sent again'),
});

export const PAYMENT_METHODS = ['card', 'mobile_money', 'bank_transfer'] as const;

export const orderItemSchema = z.object({
  productId: z.uuid(),
  productName: z.string(),
  unitPriceMinor: z.number().int().min(0),
  quantity: z.number().int().min(1),
  lineTotalMinor: z.number().int().min(0),
});

const deliveryText = (max: number) => z.string().trim().min(2).max(max);

/** Who receives the order and where. */
export const deliverySchema = z
  .object({
    name: deliveryText(120),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9][0-9 ()-]{6,22}$/, 'Enter a phone number, for example 0911 234 567')
      .refine((v) => {
        const digits = v.replace(/\D/g, '').length;
        return digits >= 7 && digits <= 15;
      }, 'A phone number has 7 to 15 digits'),
    address: deliveryText(300),
    city: deliveryText(80),
  })
  .strict();
export type Delivery = z.output<typeof deliverySchema>;

export const orderSchema = z.object({
  id: z.uuid(),
  number: z.string(),
  userId: z.uuid(),
  status: z.enum(ORDER_STATUSES),
  totalMinor: z.number().int().min(0),
  currency: z.string(),
  items: z.array(orderItemSchema),
  delivery: z
    .object({ name: z.string(), phone: z.string(), address: z.string(), city: z.string() })
    .nullable()
    .describe('null on orders placed before checkout asked for it'),
  version: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type OrderDto = z.output<typeof orderSchema>;

/** Checkout takes only where to deliver: the order is built from the signed-in user's cart, never from client prices. */
export const checkoutSchema = z.object({ delivery: deliverySchema }).strict();
export type CheckoutInput = z.output<typeof checkoutSchema>;

export const ORDER_SORT_FIELDS = ['createdAt', 'totalMinor'] as const;
export const listOrdersQuerySchema = paginationQuerySchema.extend({
  status: z.enum(ORDER_STATUSES).optional(),
  userId: z.uuid().optional().describe('Staff only; customers always see just their own orders'),
  mine: z
    .enum(['true', 'false'])
    .optional()
    .describe('"true": only the orders the caller placed, also for staff'),
  sort: sortQuerySchema(ORDER_SORT_FIELDS, [{ field: 'createdAt', direction: 'desc' }]),
});
export type ListOrdersQuery = z.output<typeof listOrdersQuerySchema>;
export const orderPageSchema = pageSchema(orderSchema);

/** The amount is not accepted: it is always the order total held by the server. */
export const createPaymentSchema = z.object({ method: z.enum(PAYMENT_METHODS) }).strict();
export type CreatePayment = z.output<typeof createPaymentSchema>;

export const paymentSchema = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  amountMinor: z.number().int().min(0),
  currency: z.string(),
  method: z.string(),
  status: z.enum(PAYMENT_STATUSES),
  failure: z.enum(PAYMENT_FAILURES).nullable(),
  checkoutUrl: z
    .string()
    .nullable()
    .describe('While the payment is pending: the page of the provider where the buyer pays'),
  refund: z
    .object({
      status: z.enum(REFUND_STATUSES),
      amountMinor: z.number().int(),
      currency: z.string(),
    })
    .nullable()
    .describe('Money of this payment that goes back to the buyer'),
  createdAt: z.iso.datetime(),
});
export type PaymentDto = z.output<typeof paymentSchema>;

export const webhookParamsSchema = z.object({
  provider: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
});
export const webhookResultSchema = z.object({ received: z.literal(true) });

export const refundSchema = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  orderNumber: z.string(),
  paymentId: z.uuid(),
  amountMinor: z.number().int().min(1),
  currency: z.string(),
  reason: z.enum(REFUND_REASONS),
  status: z.enum(REFUND_STATUSES),
  failure: z.string().nullable(),
  approvedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type RefundDto = z.output<typeof refundSchema>;
export const refundPageSchema = pageSchema(refundSchema);

export const listRefundsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(REFUND_STATUSES).optional(),
});
export type ListRefundsQuery = z.output<typeof listRefundsQuerySchema>;

export const resolveRefundSchema = z
  .object({
    refunded: z.boolean().describe('True when the money went back, false when it did not'),
    note: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .describe('Where this was looked up; kept in the audit log'),
  })
  .strict();
export type ResolveRefund = z.output<typeof resolveRefundSchema>;
