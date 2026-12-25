import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { applyKit } from '@martronics/kit';
import type { Logger } from 'pino';
import { AppModule } from './app.module.js';
import type { Env } from './config.js';
import { TestPaymentProvider, type PaymentProvider } from './orders/payment-provider.js';
import { NoMailer, type Mailer } from './outbox/mailer.js';

export interface AppOptions {
  logger?: Logger;
  /** Replace the default (approve-everything) payment provider. */
  paymentProvider?: PaymentProvider;
  /** Replace the mailer that the environment asks for. */
  mailer?: Mailer;
}

/** Build the application. Shared by `main.ts` and the integration tests. */
export async function createApp(env: Env, options: AppOptions = {}): Promise<INestApplication> {
  const app = await NestFactory.create(
    AppModule.register(
      env.DATABASE_URL,
      {
        jwtSecret: env.JWT_SECRET,
        accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
        refreshTtlSeconds: env.REFRESH_TOKEN_TTL_SECONDS,
        oidc:
          env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
            ? {
                issuer: env.OIDC_ISSUER,
                clientId: env.OIDC_CLIENT_ID,
                clientSecret: env.OIDC_CLIENT_SECRET,
                internalUrl: env.OIDC_INTERNAL_URL,
              }
            : undefined,
      },
      {
        options: {
          pollMs: env.OUTBOX_POLL_MS,
          maxAgeHours: env.OUTBOX_MAX_AGE_HOURS,
          webUrl: env.WEB_URL,
        },
        mailer: options.mailer ?? new NoMailer(),
      },
      {
        options: {
          webUrl: env.WEB_URL,
          checkMs: env.PAYMENT_CHECK_MS,
          allowHttpCheckout: env.NODE_ENV !== 'production',
        },
        provider: options.paymentProvider ?? new TestPaymentProvider(),
      },
    ),
    // The signature of a payment webhook covers the exact bytes that arrived.
    { rawBody: true, logger: env.NODE_ENV === 'test' ? false : ['error', 'warn'] },
  );
  applyKit(app, options.logger);
  await app.init();
  return app;
}
