import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ADMIN, API } from './people.mjs';

const PASSWORD = 'a long customer passphrase';
let product;

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

test.beforeAll(async () => {
  const { accessToken: token } = await api('POST', '/auth/login', { body: ADMIN });
  const category = await api('POST', '/categories', { token, body: { name: 'Phones' } });
  const sub = await api('POST', '/sub-categories', {
    token,
    body: { categoryId: category.id, name: 'Smartphones' },
  });
  product = await api('POST', '/products', {
    token,
    body: {
      name: 'Browser Test Phone',
      description: 'A phone for the browser tests.',
      priceMinor: 120_50,
      stock: 50,
      categoryId: category.id,
      subCategoryId: sub.id,
    },
  });
});

async function signIn(page, { email, password }) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

/** A new customer, signed in, with an order waiting on the payment page. Returns the order's address. */
async function goToPaymentPage(page) {
  const email = `${randomUUID()}@e2e.test`;
  await api('POST', '/auth/register', {
    body: { email, password: PASSWORD, firstName: 'Cora', lastName: 'Customer' },
  });
  await signIn(page, { email, password: PASSWORD });
  await page.goto(`/products/${product.id}`);
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await page.getByRole('link', { name: 'View cart' }).click();
  await page.getByRole('link', { name: 'Checkout' }).click();
  await page.getByLabel('Full name').fill('Test Buyer');
  await page.getByLabel('Phone').fill('0911 000 000');
  await page.getByLabel('Address').fill('Bole, near the library');
  await page.getByLabel('City').fill('Addis Ababa');
  await page.getByRole('button', { name: /^Pay / }).click();
  await expect(page.getByRole('heading', { name: 'Test payment page' })).toBeVisible();
  await expect(page.getByText('ETB 120.50')).toBeVisible();
  const { accessToken: token } = await api('POST', '/auth/login', {
    body: { email, password: PASSWORD },
  });
  const orders = await api('GET', '/orders', { token });
  return { address: `/orders/${orders.items[0].id}`, number: orders.items[0].number };
}

const payment = (page, name) => page.getByRole('button', { name, exact: true }).click();

test('a customer buys a phone and the shop fulfils the order', async ({ page, browser }) => {
  const order = await goToPaymentPage(page);
  await payment(page, 'Pay');
  await expect(page).toHaveURL(new RegExp(`${order.address}\\?pay=return$`));
  await expect(page.getByText('Payment received. Thank you!')).toBeVisible();

  const shop = await (await browser.newContext()).newPage();
  await signIn(shop, ADMIN);
  await shop.goto('/admin/orders?status=paid');
  shop.on('dialog', (dialog) => dialog.accept());
  const row = shop.getByRole('row').filter({ hasText: order.number });
  await row.getByRole('button', { name: 'Mark fulfilled' }).click();
  await expect(row).toHaveCount(0);
  await page.goto(order.address);
  await expect(page.getByText('This order has been fulfilled.')).toBeVisible();
  await shop.context().close();
});

test('the order is confirmed on return when the provider told the shop nothing', async ({
  page,
}) => {
  await goToPaymentPage(page);
  await payment(page, 'Pay, and tell the shop nothing');
  await expect(page.getByText('Payment received. Thank you!')).toBeVisible();
});

test('after a declined payment the customer can try again and pay', async ({ page }) => {
  await goToPaymentPage(page);
  await payment(page, 'Decline');
  await expect(page.getByText('The payment did not go through.')).toBeVisible();
  await expect(page.getByText('Declined by the payment provider')).toBeVisible();
  await page.getByRole('button', { name: 'Pay now' }).click();
  await payment(page, 'Pay');
  await expect(page.getByText('Payment received. Thank you!')).toBeVisible();
});

test('a payment for a cancelled order is refunded once an administrator approves it', async ({
  page,
  context,
  browser,
}) => {
  const order = await goToPaymentPage(page);
  // The customer changes their mind in another tab, then pays on the page that is still open.
  const tab = await context.newPage();
  tab.on('dialog', (dialog) => dialog.accept());
  await tab.goto(order.address);
  await tab.getByRole('button', { name: 'Cancel order' }).click();
  await expect(tab.getByText('Cancelled', { exact: true })).toBeVisible();
  await payment(page, 'Pay');
  await expect(page.getByText(/120\.50 will be refunded to you/)).toBeVisible();

  const shop = await (await browser.newContext()).newPage();
  shop.on('dialog', (dialog) => dialog.accept());
  await signIn(shop, ADMIN);
  await shop.goto('/admin/refunds');
  const row = shop.getByRole('row').filter({ hasText: order.number });
  await expect(row).toContainText('Paid after the order was cancelled');
  await row.getByRole('button', { name: 'Approve refund' }).click();
  await expect(row).toContainText('Refunded');
  await expect(row.getByRole('button')).toHaveCount(0);

  await page.reload();
  await expect(page.getByText(/^Refunded .*120\.50$/)).toBeVisible();
  await shop.context().close();
});
