import { baseEnvSchema } from '@martronics/kit';
import { z } from 'zod';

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
});

/** Settings that only make sense together fail at boot when one is missing. */
export const envSchema = settings.superRefine((env, ctx) => {
  if (env.SMTP_URL) {
    for (const name of ['MAIL_FROM', 'WEB_URL'] as const) {
      if (!env[name]) {
        ctx.addIssue({ code: 'custom', path: [name], message: 'is required with SMTP_URL' });
      }
    }
  }
});

export type Env = z.output<typeof envSchema>;
