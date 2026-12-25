import { mkdtemp, readFile, writeFile, copyFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import type { OutboxEventRow } from '../src/db/schema.js';
import { MailRefusedError, type Mailer, type MailMessage } from '../src/outbox/mailer.js';
import { OutboxDispatcher } from '../src/outbox/outbox.dispatcher.js';
import { prepareDatabase } from './global-setup.js';
import {
  makeCategory,
  placeOrder,
  signUp,
  startContext,
  type Fixture,
  type Session,
  type TestContext,
} from './helpers.js';

/** Keeps what it was given, and behaves as each test says. */
class RecordingMailer implements Mailer {
  readonly configured = true;
  readonly sent: MailMessage[] = [];
  behave: (message: MailMessage) => Promise<void> = async () => {};

  async send(message: MailMessage): Promise<void> {
    await this.behave(message);
    this.sent.push(message);
  }
  to(email: string): MailMessage[] {
    return this.sent.filter((m) => m.to === email);
  }
}

const mailer = new RecordingMailer();
let ctx: TestContext;
/** A second API process on the same database. */
let other: TestContext;
let admin: Session;
let manager: Session;
let fixture: Fixture;

const dispatcher = (c: TestContext) => c.app.get(OutboxDispatcher, { strict: false });
const eventOf = async (orderId: string, topic: string) => {
  const { rows } = await ctx.pool.query(
    `select * from outbox_events where topic = $1 and payload->>'orderId' = $2`,
    [topic, orderId],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
};
const setEvent = (id: string, change: string) =>
  ctx.pool.query(`update outbox_events set ${change} where id = $1`, [id]);
/** Claims the next event the way a dispatcher does; what happens to it afterwards is up to the test. */
const claim = (c: TestContext) =>
  (dispatcher(c) as unknown as { claim(): Promise<OutboxEventRow> }).claim();
const handle = (c: TestContext, event: OutboxEventRow) =>
  (dispatcher(c) as unknown as { handle(e: OutboxEventRow): Promise<void> }).handle(event);

beforeAll(async () => {
  ctx = await startContext(undefined, { mailer });
  other = await startContext(undefined, { mailer });
  admin = await signUp(ctx, 'admin');
  manager = await signUp(ctx, 'manager');
  fixture = await makeCategory(ctx, manager);
});
afterAll(async () => {
  await other.close();
  await ctx.close();
});
beforeEach(async () => {
  // Whatever earlier tests left behind goes out first, so each test looks at its own events only.
  mailer.behave = async () => {};
  await dispatcher(ctx).drain();
});

describe('order e-mails', () => {
  it('tells the customer once about each step of their order', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    await dispatcher(ctx).drain();
    await ctx
      .http()
      .post(`/api/v1/orders/${order.id}/payments`)
      .set(user.auth)
      .send({ method: 'card' });
    await ctx.http().post(`/api/v1/orders/${order.id}/fulfill`).set(manager.auth);
    await dispatcher(ctx).drain();
    await dispatcher(ctx).drain();
    expect(mailer.to(user.email).map((m) => m.subject)).toEqual([
      `Order ${order.number} received`,
      `Order ${order.number} is paid`,
      `Order ${order.number} is fulfilled`,
    ]);
    const [placed] = mailer.to(user.email);
    expect(placed!.text).toContain('ETB 75.00');
    expect(placed!.text).toContain(`https://shop.example.test/orders/${order.id}`);
    expect(await eventOf(order.id, 'order.placed')).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('tells the customer about a cancelled order', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    await ctx.http().post(`/api/v1/orders/${order.id}/cancel`).set(user.auth);
    await dispatcher(ctx).drain();
    expect(mailer.to(user.email).map((m) => m.subject)).toContain(
      `Order ${order.number} is cancelled`,
    );
  });

  it('sends each event once when two processes work at the same time', async () => {
    const placed = [];
    for (let i = 0; i < 8; i += 1) placed.push(await placeOrder(ctx, manager, fixture));
    mailer.behave = () => new Promise((resolve) => setTimeout(resolve, 15));
    const handled = await Promise.all([dispatcher(ctx).drain(), dispatcher(other).drain()]);
    expect(handled[0]).toBeGreaterThan(0);
    expect(handled[1]).toBeGreaterThan(0);
    for (const { user } of placed) expect(mailer.to(user.email)).toHaveLength(1);
  });
});

describe('a process that dies halfway', () => {
  it('before the e-mail was handed over: the event is tried again and goes out once', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    await claim(ctx); // ... and the process is gone.
    await dispatcher(other).drain();
    expect(mailer.to(user.email)).toHaveLength(0); // still claimed

    const event = await eventOf(order.id, 'order.placed');
    await setEvent(event.id, `locked_until = now() - interval '1 second'`);
    await dispatcher(other).drain();
    expect(mailer.to(user.email)).toHaveLength(1);
    expect(await eventOf(order.id, 'order.placed')).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('while sending: the event is never sent again by itself, and an administrator sees it', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    // The mail server got the message, but the process never hears the answer.
    let reached!: () => void;
    const handedOver = new Promise<void>((resolve) => (reached = resolve));
    mailer.behave = (m) => {
      mailer.sent.push(m);
      reached();
      return new Promise<void>(() => {});
    };
    void handle(ctx, await claim(ctx));
    await handedOver;
    mailer.behave = async () => {};

    const event = await eventOf(order.id, 'order.placed');
    await setEvent(event.id, `locked_until = now() - interval '1 second'`);
    await dispatcher(other).drain();
    await dispatcher(other).drain();
    expect(mailer.to(user.email)).toHaveLength(1);
    expect(await eventOf(order.id, 'order.placed')).toMatchObject({ status: 'uncertain' });

    const list = await ctx
      .http()
      .get('/api/v1/outbox-events?status=attention&limit=100')
      .set(admin.auth);
    expect(list.body.items).toContainEqual(
      expect.objectContaining({ orderNumber: order.number, status: 'uncertain' }),
    );
  });

  it('a slow process that lost its claim does not send a second copy', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    const slow = await claim(ctx);
    await setEvent(String(slow.id), `locked_until = now() - interval '1 second'`);
    await dispatcher(other).drain();
    await handle(ctx, slow);
    expect(mailer.to(user.email)).toHaveLength(1);
    expect(await eventOf(order.id, 'order.placed')).toMatchObject({ status: 'sent', attempts: 2 });
  });
});

describe('a mail server that refuses', () => {
  it('is tried again after a growing pause, and given up on with the reason kept', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    mailer.behave = async () => {
      throw new MailRefusedError('451 try again later');
    };
    const pauses: number[] = [];
    for (let i = 1; i <= 7; i += 1) {
      await dispatcher(ctx).drain();
      const e = await eventOf(order.id, 'order.placed');
      expect(e).toMatchObject({ attempts: i, last_error: '451 try again later' });
      expect(e.status).toBe(i === 7 ? 'failed' : 'pending');
      pauses.push(Math.round((e.next_attempt_at.getTime() - Date.now()) / 1000));
      // Not due yet: another pass leaves it alone.
      await dispatcher(ctx).drain();
      expect((await eventOf(order.id, 'order.placed')).attempts).toBe(i);
      await setEvent(e.id, 'next_attempt_at = now()');
    }
    for (let i = 1; i < 6; i += 1) expect(pauses[i]).toBeGreaterThan(pauses[i - 1]! * 2);

    // Failed is final until an administrator says otherwise.
    mailer.behave = async () => {};
    await dispatcher(ctx).drain();
    expect(mailer.to(user.email)).toHaveLength(0);

    const { id } = await eventOf(order.id, 'order.placed');
    const retried = await ctx.http().post(`/api/v1/outbox-events/${id}/retry`).set(admin.auth);
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ status: 'pending', orderNumber: order.number });
    await dispatcher(ctx).drain();
    expect(mailer.to(user.email)).toHaveLength(1);
    // Sent now, so there is nothing left to decide.
    expect(
      (await ctx.http().post(`/api/v1/outbox-events/${id}/retry`).set(admin.auth)).status,
    ).toBe(409);
    const audit = await ctx.pool.query(
      `select action, actor from audit_log where entity_type = 'outbox-event' and entity_id = $1`,
      [String(id)],
    );
    expect(audit.rows).toEqual([{ action: 'outbox.retried', actor: admin.id }]);
  });

  it('with an unclear answer, the event waits for an administrator, who can close it', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    mailer.behave = async () => {
      throw new Error('connection lost');
    };
    await dispatcher(ctx).drain();
    mailer.behave = async () => {};
    await dispatcher(ctx).drain();
    const event = await eventOf(order.id, 'order.placed');
    expect(event).toMatchObject({ status: 'uncertain', attempts: 1 });
    const closed = await ctx
      .http()
      .post(`/api/v1/outbox-events/${event.id}/dismiss`)
      .set(admin.auth);
    expect(closed.body.status).toBe('dismissed');
    await dispatcher(ctx).drain();
    expect(mailer.to(user.email)).toHaveLength(0);
  });

  it('shows events to administrators only', async () => {
    const customer = await signUp(ctx);
    for (const [who, status] of [
      [customer, 403],
      [manager, 403],
      [admin, 200],
    ] as const) {
      expect((await ctx.http().get('/api/v1/outbox-events').set(who.auth)).status).toBe(status);
    }
    expect((await ctx.http().get('/api/v1/outbox-events')).status).toBe(401);
    expect(
      (await ctx.http().post('/api/v1/outbox-events/999999999/retry').set(admin.auth)).status,
    ).toBe(404);
  });
});

describe('what is not sent', () => {
  it('keeps working without a mail server, and says that nothing was sent', async () => {
    const quiet = await startContext();
    try {
      const { order } = await placeOrder(quiet, manager, fixture);
      await dispatcher(quiet).drain();
      const event = await eventOf(order.id, 'order.placed');
      expect(event).toMatchObject({
        status: 'skipped',
        last_error: 'No mail server was configured',
      });
      expect(event.processed_at).not.toBeNull();
    } finally {
      await quiet.close();
    }
  });

  it('skips an event that waited too long before its first try', async () => {
    const { user, order } = await placeOrder(ctx, manager, fixture);
    const { id } = await eventOf(order.id, 'order.placed');
    await setEvent(id, `created_at = now() - interval '73 hours'`);
    await dispatcher(ctx).drain();
    expect(mailer.to(user.email)).toHaveLength(0);
    expect(await eventOf(order.id, 'order.placed')).toMatchObject({ status: 'skipped' });
  });

  it('closes everything recorded before order e-mails existed, but keeps the refunds owed (the migrations)', async () => {
    const url = new URL(process.env['DATABASE_URL']!);
    const name = `${url.pathname.slice(1)}_cutoff`;
    await ctx.pool.query(`drop database if exists "${name}"`);
    await ctx.pool.query(`create database "${name}"`);
    url.pathname = `/${name}`;
    const folder = await mkdtemp(path.join(tmpdir(), 'martronics-migrations-'));
    const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      // The database as it was before: only the first three migrations.
      const all = fileURLToPath(new URL('../drizzle', import.meta.url));
      const journal = JSON.parse(await readFile(path.join(all, 'meta/_journal.json'), 'utf8'));
      journal.entries = journal.entries.slice(0, 3);
      await mkdir(path.join(folder, 'meta'));
      await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify(journal));
      for (const { tag } of journal.entries) {
        await copyFile(path.join(all, `${tag}.sql`), path.join(folder, `${tag}.sql`));
      }
      await prepareDatabase(url.toString());
      await migrate(drizzle(pool), { migrationsFolder: folder });
      await pool.query(
        `insert into outbox_events (topic, payload, created_at) values ('order.placed', '{}', now())`,
      );
      // A charge for a cancelled order, from the time when that was only written to the outbox.
      const { rows: owed } = await pool.query(`
        with u as (
          insert into users (email, password_hash, first_name, last_name)
          values ('old@example.test', 'x', 'Old', 'Customer') returning id
        ), o as (
          insert into orders (number, user_id, status, total_minor)
          select 'MT-1', id, 'cancelled', 7500 from u returning id
        ), p as (
          insert into payments (order_id, amount_minor, method, provider, status)
          select id, 7500, 'card', 'test', 'failed' from o returning id, order_id
        )
        insert into outbox_events (topic, payload)
        select 'payment.refund-required', jsonb_build_object('orderId', order_id, 'paymentId', id)
        from p returning payload->>'paymentId' as payment_id`);

      await runMigrations(url.toString());
      await pool.query(`insert into outbox_events (topic, payload) values ('order.paid', '{}')`);
      const { rows } = await pool.query(
        'select topic, status, last_error, processed_at is not null as closed from outbox_events order by id',
      );
      expect(rows).toEqual([
        {
          topic: 'order.placed',
          status: 'skipped',
          last_error: 'Recorded before order e-mails existed',
          closed: true,
        },
        {
          topic: 'payment.refund-required',
          status: 'skipped',
          last_error: 'Recorded before order e-mails existed',
          closed: true,
        },
        { topic: 'order.paid', status: 'pending', last_error: null, closed: false },
      ]);
      const refunds = await pool.query(
        `select r.payment_id, r.amount_minor, r.reason, r.status, p.failure
         from refunds r join payments p on p.id = r.payment_id`,
      );
      expect(refunds.rows).toEqual([
        {
          payment_id: owed[0].payment_id,
          amount_minor: '7500',
          reason: 'order-cancelled',
          status: 'requested',
          failure: 'order-not-payable',
        },
      ]);
    } finally {
      await pool.end();
      await rm(folder, { recursive: true, force: true });
      await ctx.pool.query(`drop database if exists "${name}"`);
    }
  });
});
