/**
 * End-to-end smoke test of the whole stack as people use it: a real PostgreSQL database, the built
 * API, the built web app, and HTTP between them. An administrator stocks the shop, a guest browses
 * it (and search engines are told the right things), a customer buys and pays, the administrator
 * fulfils the order, and every door a customer must not walk through is tried.
 *
 *   DATABASE_URL=postgres://user:pass@host:5432/martronics_smoke node scripts/smoke.mjs
 *
 * Needs a build first. The database name must end in `_smoke`; it is dropped and recreated.
 */
import { randomBytes } from 'node:crypto';
import { startFakeChapa } from './fake-chapa.mjs';
import { startMailCatcher } from './mail-catcher.mjs';
import {
  pg,
  recreateDatabase,
  run,
  scratchDatabase,
  start,
  startWeb,
  stopAll,
  waitFor,
} from './stack.mjs';

const database = scratchDatabase('_smoke');
const { databaseUrl, dbName } = database;

const API_PORT = 3100;
const WEB_PORT = 3101;
const HOSTED_API_PORT = 3102;
const HOSTED_WEB_PORT = 3103;
const CHAPA_PORT = 3104;
const MAIL_PORT = 3105;
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const HOSTED_API = `http://127.0.0.1:${HOSTED_API_PORT}`;
const HOSTED_WEB = `http://127.0.0.1:${HOSTED_WEB_PORT}`;
const ADMIN = { email: 'admin@smoke.test', password: 'a long smoke passphrase' };
const DELIVERY = {
  name: 'Cora Customer',
  phone: '0911 000 000',
  address: 'Bole, near the library',
  city: 'Addis Ababa',
};
const CUSTOMER = { email: 'customer@smoke.test', password: 'another long smoke passphrase' };

let failures = 0;
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  if (!ok) failures += 1;
  process.stdout.write(
    `${ok ? '  ok  ' : ' FAIL '} ${name}${ok || !detail ? '' : `  -> ${detail}`}\n`,
  );
}

async function api(method, p, { token, body, headers, base = API } = {}) {
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** A person's browser: a cookie jar that follows what the web server sets. */
function browser(initial, web = WEB) {
  const jar = new Map(Object.entries(initial));
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const absorb = (res) => {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  return {
    jar,
    async get(p) {
      const res = await fetch(`${web}${p}`, {
        redirect: 'manual',
        headers: { cookie: cookieHeader() },
      });
      absorb(res);
      return {
        status: res.status,
        location: res.headers.get('location'),
        text: await res.text(),
        res,
      };
    },
    async bff(method, p, body, headers = {}) {
      const res = await fetch(`${web}/bff${p}`, {
        method,
        headers: {
          cookie: cookieHeader(),
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      absorb(res);
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : undefined };
    },
  };
}

const sessionFor = async (creds) => {
  const r = await api('POST', '/auth/login', { body: creds });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};

async function main() {
  process.stdout.write(`Smoke test against ${dbName}\n`);
  await recreateDatabase(database);
  const mail = await startMailCatcher(MAIL_PORT);
  const apiEnv = {
    DATABASE_URL: databaseUrl,
    JWT_SECRET: randomBytes(32).toString('hex'),
    PORT: String(API_PORT),
    NODE_ENV: 'production',
    LOG_LEVEL: 'warn',
    WEB_URL: WEB,
    SMTP_URL: mail.url,
    MAIL_FROM: 'Martronics <shop@smoke.test>',
    OUTBOX_POLL_MS: '200',
  };
  run('apps/api/dist/db/migrate.js', [], apiEnv);
  run('apps/api/dist/bootstrap-admin.js', [], {
    ...apiEnv,
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
  });
  const firstApi = start('api', 'apps/api/dist/main.js', [], apiEnv);
  await waitFor(`${API}/health/ready`, 'API');
  startWeb('web', WEB_PORT, { API_URL: API, SITE_URL: WEB });
  await waitFor(`${WEB}/login`, 'web app');

  // --- the front door: the shop is public, the rest is not
  const guest = browser({});
  const home = await guest.get('/');
  check('the shop front page is public', home.status === 200 && home.text.includes('Martronics'));
  const products0 = await guest.get('/products');
  check('the catalogue is public', products0.status === 200);
  const checkout0 = await guest.get('/checkout');
  check(
    'checkout without a session redirects to sign-in and remembers where to return',
    checkout0.status === 307 && checkout0.location?.includes('/login?next=%2Fcheckout'),
    `${checkout0.status} ${checkout0.location}`,
  );
  const admin0 = await guest.get('/admin/products');
  check('the admin area needs a session', admin0.status === 307, `${admin0.status}`);
  const guestRead = await guest.bff('GET', '/products');
  check('a guest may read the catalogue through the API door', guestRead.status === 200);
  const guestCart = await guest.bff('GET', '/cart');
  check('a guest may not read a cart through the API door', guestCart.status === 401);
  const guestWrite = await guest.bff('POST', '/products', { name: 'x' });
  check('a guest may not write through the API door', guestWrite.status === 401);

  // --- the administrator stocks the shop; only the refresh cookie survives, the proxy renews the rest
  const adminSession = await sessionFor(ADMIN);
  const a = browser({ mt_refresh: adminSession.refreshToken });
  const adminHome = await a.get('/admin/products');
  check(
    'an expired access token is renewed by the proxy',
    adminHome.status === 200 && a.jar.has('mt_access'),
    `${adminHome.status}`,
  );
  const category = await a.bff('POST', '/categories', { name: 'Phones' });
  check('create a category', category.status === 201, JSON.stringify(category.json));
  const sub = await a.bff('POST', '/sub-categories', {
    categoryId: category.json?.id,
    name: 'Smartphones',
  });
  check('create a sub-category', sub.status === 201, JSON.stringify(sub.json));
  const product = await a.bff('POST', '/products', {
    name: 'Smoke Phone <b>X</b>',
    description: 'A phone made for the smoke test.\nSecond line.',
    priceMinor: 120_50,
    stock: 5,
    categoryId: category.json?.id,
    subCategoryId: sub.json?.id,
  });
  check('create a product', product.status === 201, JSON.stringify(product.json));
  const image = await a.bff('POST', `/products/${product.json?.id}/images`, {
    url: 'https://images.example.test/phone.jpg',
    position: 0,
  });
  check('attach an image', image.status === 201, JSON.stringify(image.json));
  for (const p of [
    '/admin/categories',
    '/admin/orders',
    '/admin/users',
    `/admin/products/${product.json?.id}`,
  ]) {
    const r = await a.get(p);
    check(`admin page ${p} renders`, r.status === 200, `${r.status}`);
  }

  // --- the public shop shows it, and search engines are told the right things
  const list = await guest.get('/products');
  check('the product appears in the catalogue', list.text.includes('Smoke Phone'));
  const page = await guest.get(`/products/${product.json?.id}`);
  check('the product page shows the price', page.status === 200 && page.text.includes('120.50'));
  check(
    'the product page carries Product structured data',
    page.text.includes('application/ld+json') && page.text.includes('"@type":"Product"'),
  );
  check('product text is escaped, never injected as markup', !page.text.includes('<b>X</b>'));
  const search = await guest.get('/products?q=Smoke');
  check('search finds the product', search.text.includes('Smoke Phone'));
  const missing = await guest.get('/products/00000000-0000-4000-8000-000000000000');
  check('an unknown product is a 404', missing.status === 404, `${missing.status}`);
  const sitemap = await guest.get('/sitemap.xml');
  check('the sitemap lists the product', sitemap.text.includes(`/products/${product.json?.id}`));
  const robots = await guest.get('/robots.txt');
  check(
    'robots.txt keeps private pages out of search',
    robots.text.includes('Disallow: /admin') && robots.text.includes('Sitemap:'),
  );

  // --- a customer buys it
  const reg = await api('POST', '/auth/register', {
    body: { ...CUSTOMER, firstName: 'Cora', lastName: 'Customer' },
  });
  check('a customer registers', reg.status === 201, JSON.stringify(reg.json));
  const customerSession = await sessionFor(CUSTOMER);
  const c = browser({ mt_refresh: customerSession.refreshToken });
  const put = await c.bff('PUT', `/cart/items/${product.json?.id}`, { quantity: 2 });
  check('put two in the cart', put.status === 200, JSON.stringify(put.json));
  const cartPage = await c.get('/cart');
  check('the cart page renders', cartPage.status === 200);
  const checkoutPage = await c.get('/checkout');
  check(
    'checkout shows the server price',
    checkoutPage.status === 200 && checkoutPage.text.includes('241.00'),
  );
  const key = 'smoke-order-1';
  const o1 = await c.bff('POST', '/orders', { delivery: DELIVERY }, { 'idempotency-key': key });
  const o2 = await c.bff('POST', '/orders', { delivery: DELIVERY }, { 'idempotency-key': key });
  check(
    'checkout places an order from the cart',
    o1.status === 201 && o1.json?.totalMinor === 241_00,
    JSON.stringify(o1.json),
  );
  check('the same idempotency key replays the same order', o2.json?.id === o1.json?.id);
  const pay = await c.bff('POST', `/orders/${o1.json?.id}/payments`, { method: 'card' });
  check(
    'payment succeeds',
    pay.status === 201 && pay.json?.status === 'succeeded',
    JSON.stringify(pay.json),
  );
  const orderPage = await c.get(`/orders/${o1.json?.id}?paid=1`);
  check('the order page confirms payment', orderPage.text.includes('Payment received'));
  const ordersList = await c.get('/orders');
  check('the order is in the history', ordersList.text.includes(o1.json?.number));
  const after = await guest.bff('GET', `/products/${product.json?.id}`);
  check('stock fell from 5 to 3', after.json?.stock === 3, JSON.stringify(after.json?.stock));
  const cartAfter = await c.bff('GET', '/cart');
  check('the cart was emptied by checkout', cartAfter.json?.items?.length === 0);

  // --- what a customer cannot do
  const cAdmin = await c.get('/admin/products');
  check(
    'a customer is sent away from the admin area',
    cAdmin.status === 307 && !cAdmin.location?.includes('/admin'),
    `${cAdmin.status} ${cAdmin.location}`,
  );
  const cWrite = await c.bff('POST', '/products', {
    name: 'x',
    description: 'x',
    priceMinor: 1,
    categoryId: category.json?.id,
    subCategoryId: sub.json?.id,
  });
  check('the API refuses a customer creating a product', cWrite.status === 403, `${cWrite.status}`);
  const cRole = await c.bff('PATCH', `/users/${customerSession.user.id}/role`, { role: 'admin' });
  check('a customer cannot promote themselves', cRole.status === 403, `${cRole.status}`);
  const cOver = await c.bff('PUT', `/cart/items/${product.json?.id}`, { quantity: 9 });
  const cOverOrder = await c.bff(
    'POST',
    '/orders',
    { delivery: DELIVERY },
    { 'idempotency-key': 'smoke-order-2' },
  );
  check(
    'a cart larger than the stock cannot be bought',
    cOver.status !== 200 || cOverOrder.status === 409 || cOverOrder.status === 422,
    `${cOver.status}/${cOverOrder.status}`,
  );

  // --- the administrator fulfils it
  const fulfil = await a.bff('POST', `/orders/${o1.json?.id}/fulfill`, {});
  check(
    'the administrator fulfils the paid order',
    fulfil.status === 200 && fulfil.json?.status === 'fulfilled',
    JSON.stringify(fulfil.json),
  );
  const done = await c.get(`/orders/${o1.json?.id}`);
  check('the customer sees it fulfilled', done.text.includes('fulfilled'));

  // --- the customer heard about it, once each
  const number = o1.json?.number;
  const expected = [
    `Order ${number} received`,
    `Order ${number} is paid`,
    `Order ${number} is fulfilled`,
  ];
  await until(() => mail.to(CUSTOMER.email).length >= 3);
  check(
    'the customer got one e-mail for each step',
    JSON.stringify(mail.to(CUSTOMER.email)) === JSON.stringify(expected),
    JSON.stringify(mail.to(CUSTOMER.email)),
  );
  check(
    'the e-mail leads to the order',
    mail.mails[0]?.text.replace(/=\r\n/g, '').includes(`/orders/${o1.json?.id}`),
  );
  await killedWhileSending({ mail, firstApi, apiEnv, a, c, productId: product.json.id });

  await hostedPayments(apiEnv, product.json.id, mail);
  mail.close();
}

async function until(done, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/** The API is killed after the mail server got an e-mail and before it could answer. */
async function killedWhileSending({ mail, firstApi, apiEnv, a, c, productId }) {
  mail.silent = true;
  await c.bff('PUT', `/cart/items/${productId}`, { quantity: 1 });
  const order = (await c.bff('POST', '/orders', { delivery: DELIVERY })).json;
  const copies = () => mail.mails.filter((m) => m.subject === `Order ${order.number} received`);
  await until(() => copies().length > 0);
  firstApi.kill('SIGKILL');
  await until(() => firstApi.signalCode !== null);
  mail.silent = false;

  // Five minutes later: the claim of the dead process has run out.
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  await db.query(
    `update outbox_events set locked_until = now() - interval '1 second' where status = 'sending'`,
  );
  start('api again', 'apps/api/dist/main.js', [], apiEnv);
  await waitFor(`${API}/health/ready`, 'API after the kill');
  const statusOf = async () =>
    (
      await db.query(
        `select status from outbox_events where topic = 'order.placed' and payload->>'orderId' = $1`,
        [order.id],
      )
    ).rows[0]?.status;
  await until(async () => (await statusOf()) !== 'sending');
  check('an e-mail cut off by a crash is marked uncertain', (await statusOf()) === 'uncertain');
  // The order after it still goes out, so the dispatcher had its chance to repeat the uncertain one.
  await c.bff('POST', `/orders/${order.id}/cancel`, {});
  await until(() => mail.to(CUSTOMER.email).includes(`Order ${order.number} is cancelled`));
  check('and the customer has one copy, not two', copies().length === 1, `${copies().length}`);
  const page = await a.get('/admin/messages');
  check('the administrator sees it waiting', page.text.includes('Uncertain'));
  const events = (await a.bff('GET', '/outbox-events?status=attention')).json;
  const event = events?.items?.find((e) => e.orderId === order.id);
  await a.bff('POST', `/outbox-events/${event?.id}/retry`, {});
  await until(() => copies().length > 1);
  check('and can send it again', copies().length === 2, `${copies().length}`);
  await db.end();
}

/**
 * The same shop with a payment provider that has its own page: a stand-in for Chapa that speaks its
 * protocol. A second API and web server run on the same database, because production refuses a stand-in.
 */
async function hostedPayments(apiEnv, productId, mail) {
  const chapa = {
    secretKey: 'CHASECK_TEST-smoke-only',
    webhookSecret: randomBytes(16).toString('hex'),
  };
  const fake = await startFakeChapa({
    ...chapa,
    port: CHAPA_PORT,
    webhookUrl: `${HOSTED_API}/api/v1/payments/webhooks/chapa`,
  });
  start('hosted api', 'apps/api/dist/main.js', [], {
    ...apiEnv,
    NODE_ENV: 'development',
    PORT: String(HOSTED_API_PORT),
    WEB_URL: HOSTED_WEB,
    PAYMENT_PROVIDER: 'chapa',
    CHAPA_SECRET_KEY: chapa.secretKey,
    CHAPA_WEBHOOK_SECRET: chapa.webhookSecret,
    CHAPA_API_URL: fake.apiUrl,
  });
  startWeb('hosted web', HOSTED_WEB_PORT, { API_URL: HOSTED_API, SITE_URL: HOSTED_WEB });
  await waitFor(`${HOSTED_API}/health/ready`, 'hosted API');
  await waitFor(`${HOSTED_WEB}/login`, 'hosted web app');

  const c = browser({ mt_refresh: (await sessionFor(CUSTOMER)).refreshToken }, HOSTED_WEB);
  const a = browser({ mt_refresh: (await sessionFor(ADMIN)).refreshToken }, HOSTED_WEB);
  await c.get('/orders');
  await a.get('/admin/refunds');
  const order = async () => {
    await c.bff('PUT', `/cart/items/${productId}`, { quantity: 1 });
    const placed = await c.bff('POST', '/orders', { delivery: DELIVERY });
    const started = await c.bff('POST', `/orders/${placed.json.id}/payments`, { method: 'card' });
    return { id: placed.json.id, pageUrl: started.json?.checkoutUrl, started };
  };
  /** What the buyer does on the provider's page; answers with where the provider sends them. */
  const onThePage = async (url, what) => {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ do: what }),
    });
    return res.headers.get('location');
  };
  const statusOf = async (id) => (await c.bff('GET', `/orders/${id}`)).json?.status;

  const first = await order();
  check(
    'paying leads to the page of the provider',
    first.started.status === 201 && first.pageUrl?.startsWith(`http://127.0.0.1:${CHAPA_PORT}/`),
    JSON.stringify(first.started.json),
  );
  const page = await (await fetch(first.pageUrl)).text();
  check('the page shows the price of the shop', page.includes('ETB 120.50'), page);
  const back = await onThePage(first.pageUrl, 'pay');
  check(
    'the buyer returns to the order',
    back === `${HOSTED_WEB}/orders/${first.id}?pay=return`,
    back,
  );
  check(
    'the signed webhook was accepted',
    fake.webhooks.at(-1)?.answer === 200,
    JSON.stringify(fake.webhooks),
  );
  check('and the order is paid', (await statusOf(first.id)) === 'paid');
  const paidPage = await c.get(new URL(back).pathname + new URL(back).search);
  check('the order page says so', paidPage.text.includes('Payment received'));

  const forged = await fetch(`${HOSTED_API}/api/v1/payments/webhooks/chapa`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-chapa-signature': '00' },
    body: JSON.stringify({ tx_ref: first.started.json?.id, status: 'success' }),
  });
  check('a forged webhook is refused', forged.status === 400, `${forged.status}`);

  const quiet = await order();
  await onThePage(quiet.pageUrl, 'pay-silently');
  check(
    'without a webhook the order still waits',
    (await statusOf(quiet.id)) === 'pending_payment',
  );
  await c.bff('POST', `/orders/${quiet.id}/payments/check`, {});
  check('until the returning buyer makes the shop ask', (await statusOf(quiet.id)) === 'paid');

  const late = await order();
  await c.bff('POST', `/orders/${late.id}/cancel`, {});
  await onThePage(late.pageUrl, 'pay');
  check('a payment does not revive a cancelled order', (await statusOf(late.id)) === 'cancelled');
  const promised = await c.get(`/orders/${late.id}`);
  check(
    'the customer reads that the money comes back',
    promised.text.includes('will be refunded to you'),
  );
  const list = await a.get('/admin/refunds');
  check('the administrator sees the refund', list.text.includes('Approve refund'));
  const refund = (await a.bff('GET', '/refunds')).json?.items?.find((r) => r.orderId === late.id);
  const notYet = await c.bff('POST', `/refunds/${refund?.id}/approve`, {});
  check('a customer cannot approve it', notYet.status === 403, `${notYet.status}`);
  await a.bff('POST', `/refunds/${refund?.id}/approve`, {});
  await a.bff('POST', `/refunds/${refund?.id}/approve`, {});
  check('the provider refunded it once', fake.refunds.size === 1, `${fake.refunds.size}`);
  // The provider reports that the refund went through; until then it is on its way.
  const reported = fake.payments.get(late.started.json?.id);
  await fake.notify(reported);
  const refunded = await c.get(`/orders/${late.id}`);
  check('the customer sees it refunded', refunded.text.includes('Refunded'));
  const lateNumber = (await c.bff('GET', `/orders/${late.id}`)).json?.number;
  const aboutLate = () => mail.to(CUSTOMER.email).filter((subject) => subject.includes(lateNumber));
  await until(() => aboutLate().length >= 4);
  check(
    'and got one e-mail for each step, with two servers sending',
    JSON.stringify(aboutLate().sort()) ===
      JSON.stringify(
        [
          `Order ${lateNumber} received`,
          `Order ${lateNumber} is cancelled`,
          `We will refund a payment for order ${lateNumber}`,
          `Your refund for order ${lateNumber}`,
        ].sort(),
      ),
    JSON.stringify(aboutLate()),
  );
  fake.close();
}

try {
  await main();
} catch (e) {
  failures += 1;
  process.stdout.write(`\nSmoke test crashed: ${e.stack ?? e}\n`);
} finally {
  stopAll();
  process.stdout.write(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}
