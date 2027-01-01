/** Response shapes the web app reads. The API's OpenAPI document is the source of truth. */
export type Role = 'customer' | 'manager' | 'admin';

export interface Page<T> {
  items: T[];
  page: { limit: number; offset: number; total: number };
}

export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  version: number;
  createdAt: string;
}

export interface Category {
  id: string;
  name: string;
  version: number;
}
export interface SubCategory extends Category {
  categoryId: string;
}

export interface ProductImage {
  id: string;
  url: string;
  position: number;
}
export interface Product {
  id: string;
  name: string;
  description: string;
  priceMinor: number;
  currency: string;
  stock: number;
  status: 'active' | 'archived';
  categoryId: string;
  subCategoryId: string;
  images: ProductImage[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CartItem {
  productId: string;
  name: string;
  unitPriceMinor: number;
  quantity: number;
  lineTotalMinor: number;
  available: number;
}
export interface Cart {
  items: CartItem[];
  totalMinor: number;
  currency: string;
}

export type OrderStatus = 'pending_payment' | 'paid' | 'fulfilled' | 'cancelled';
export interface OrderItem {
  productId: string;
  productName: string;
  unitPriceMinor: number;
  quantity: number;
  lineTotalMinor: number;
}
export interface Delivery {
  name: string;
  phone: string;
  address: string;
  city: string;
}
export interface Order {
  id: string;
  number: string;
  userId: string;
  status: OrderStatus;
  totalMinor: number;
  currency: string;
  items: OrderItem[];
  delivery: Delivery | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}
export interface Payment {
  id: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  method: string;
  status: 'pending' | 'succeeded' | 'failed';
  failure:
    'declined' | 'provider-error' | 'abandoned' | 'amount-mismatch' | 'order-not-payable' | null;
  /** While the payment is pending: the payment provider's page, where the buyer pays. */
  checkoutUrl: string | null;
  refund: { status: RefundStatus; amountMinor: number; currency: string } | null;
  createdAt: string;
}

export type RefundStatus = 'requested' | 'processing' | 'succeeded' | 'failed';
/** Money that goes back to a customer (administrators only). */
export interface Refund {
  id: string;
  orderId: string;
  orderNumber: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  reason: 'order-cancelled' | 'paid-twice' | 'amount-mismatch';
  status: RefundStatus;
  failure: string | null;
  approvedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

/** An order event and whether its e-mail reached the customer (administrators only). */
export interface OutboxEvent {
  id: number;
  topic: string;
  orderId: string | null;
  orderNumber: string | null;
  status: 'pending' | 'sending' | 'sent' | 'skipped' | 'uncertain' | 'failed' | 'dismissed';
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string;
  createdAt: string;
  processedAt: string | null;
}
