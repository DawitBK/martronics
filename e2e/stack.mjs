/**
 * Everything the browser tests need, on this machine: a scratch database, the built API and storefront,
 * and a stand-in for the payment provider. Playwright starts it and stops it (playwright.config.ts).
 * The database name in DATABASE_URL must end in `_e2e`; it is dropped and recreated.
 */
import { randomBytes } from 'node:crypto';
import { startFakeChapa } from '../scripts/fake-chapa.mjs';
import {
  recreateDatabase,
  run,
  scratchDatabase,
  start,
  startWeb,
  stopAll,
  waitFor,
} from '../scripts/stack.mjs';
import { ADMIN, API, API_PORT, CHAPA_PORT, WEB, WEB_PORT } from './people.mjs';

const database = scratchDatabase('_e2e');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopAll();
    process.exit(0);
  });
}

await recreateDatabase(database);
const chapa = {
  secretKey: 'CHASECK_TEST-browser-tests-only',
  webhookSecret: randomBytes(16).toString('hex'),
};
const fake = await startFakeChapa({
  ...chapa,
  port: CHAPA_PORT,
  webhookUrl: `${API}/api/v1/payments/webhooks/chapa`,
});
const env = {
  DATABASE_URL: database.databaseUrl,
  JWT_SECRET: randomBytes(32).toString('hex'),
  PORT: String(API_PORT),
  NODE_ENV: 'development',
  LOG_LEVEL: 'warn',
  RATE_LIMIT: 'off',
  WEB_URL: WEB,
  PAYMENT_PROVIDER: 'chapa',
  CHAPA_SECRET_KEY: chapa.secretKey,
  CHAPA_WEBHOOK_SECRET: chapa.webhookSecret,
  CHAPA_API_URL: fake.apiUrl,
};
run('apps/api/dist/db/migrate.js', [], env);
run('apps/api/dist/bootstrap-admin.js', [], {
  ...env,
  ADMIN_EMAIL: ADMIN.email,
  ADMIN_PASSWORD: ADMIN.password,
});
start('api', 'apps/api/dist/main.js', [], env);
await waitFor(`${API}/health/ready`, 'API');
startWeb('web', WEB_PORT, { API_URL: API, SITE_URL: WEB });
