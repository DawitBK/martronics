import { baseEnvSchema } from '@martronics/kit';
import { z } from 'zod';
import { isChapaTestKey } from './orders/chapa.js';

const settings = baseEnvSchema.extend({
  DATABASE_URL: z
    .string()
    .min(1)
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
  /** HMAC key for access tokens; at least 32 characters so a weak key fails at boot. */
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** Single sign-on: set all three, or none. */
  OIDC_ISSUER: z.url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * Single sign-on, optional: where THIS server reaches the provider (for example http://sso:7300), so server-to-server
   * calls stay off the public internet. An absolute http or https URL without a trailing slash. Browsers keep using OIDC_ISSUER.
   */
  OIDC_INTERNAL_URL: z
    .url({ protocol: /^https?$/, error: 'must be an absolute http or https URL' })
    .refine((value) => !value.endsWith('/'), 'must not end with a slash')
    .optional(),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(3600)
    .default(60 * 60 * 24 * 14),
  /** The public address of the storefront: the links in e-mails, and where buyers return to after paying. */
  WEB_URL: z
    .url({ protocol: /^https?$/, error: 'must be an absolute http or https URL' })
    .transform((value) => value.replace(/\/+$/, ''))
    .optional(),
  /** The mail server, smtp:// or smtps:// with its credentials. Without it no e-mail is sent. */
  SMTP_URL: z
    .string()
    .regex(/^smtps?:\/\//, 'must be an smtp:// or smtps:// URL')
    .optional(),
  /** The sender of every e-mail, for example `Martronics <shop@example.com>`. */
  MAIL_FROM: z.string().min(3).optional(),
  /** How often new order events are looked for, in milliseconds; 0 turns the background loop off. */
  OUTBOX_POLL_MS: z.coerce.number().int().min(0).default(5_000),
  /** An event that waited longer than this before its first try is recorded as skipped, not e-mailed. */
  OUTBOX_MAX_AGE_HOURS: z.coerce.number().int().min(1).default(72),
  /** How often open payments and refunds are looked at in the background, in milliseconds; 0 turns it off. */
  PAYMENT_CHECK_MS: z.coerce.number().int().min(0).default(60_000),
  /** `test` approves every payment without any money; `chapa` needs its two keys and WEB_URL. */
  PAYMENT_PROVIDER: z.enum(['test', 'chapa']).default('test'),
  CHAPA_SECRET_KEY: z
    .string()
    .regex(/^CHASECK(_TEST)?-./, 'must be a Chapa secret key (CHASECK_TEST-... or CHASECK-...)')
    .optional(),
  CHAPA_WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters').optional(),
  /** Development and tests only: a stand-in for Chapa's own address. */
  CHAPA_API_URL: z.url({ protocol: /^https?$/ }).optional(),
});

/** Settings that only make sense together fail at boot when one is missing. */
export const envSchema = settings.superRefine((env, ctx) => {
  const issue = (name: keyof typeof env, message: string) =>
    ctx.addIssue({ code: 'custom', path: [name], message });
  if (env.SMTP_URL) {
    for (const name of ['MAIL_FROM', 'WEB_URL'] as const) {
      if (!env[name]) issue(name, 'is required with SMTP_URL');
    }
  }
  if (env.PAYMENT_PROVIDER === 'chapa') {
    for (const name of ['CHAPA_SECRET_KEY', 'CHAPA_WEBHOOK_SECRET', 'WEB_URL'] as const) {
      if (!env[name]) issue(name, 'is required with PAYMENT_PROVIDER=chapa');
    }
  }
  // Real money only in production, and production only at the real provider.
  if (env.NODE_ENV !== 'production') {
    if (env.CHAPA_SECRET_KEY && !isChapaTestKey(env.CHAPA_SECRET_KEY)) {
      issue('CHAPA_SECRET_KEY', 'a live key is refused outside production');
    }
  } else if (env.CHAPA_API_URL) {
    issue('CHAPA_API_URL', 'is refused in production');
  }
});

export type Env = z.output<typeof envSchema>;
