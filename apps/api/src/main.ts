import 'reflect-metadata';
import { createLogger, parseEnv } from '@martronics/kit';
import { envSchema } from './config.js';
import { createApp, paymentsAreSimulated } from './create-app.js';

const env = parseEnv(envSchema);
const logger = createLogger({ name: 'martronics-api', level: env.LOG_LEVEL });
const app = await createApp(env, { logger });
if (env.NODE_ENV === 'production' && paymentsAreSimulated(env)) {
  logger.warn('payments are simulated: orders become paid without real money');
}
app.enableShutdownHooks();
await app.listen(env.PORT, '0.0.0.0');
logger.info({ port: env.PORT }, 'martronics-api listening');
