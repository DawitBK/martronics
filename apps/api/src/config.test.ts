import { describe, expect, it } from 'vitest';
import { envSchema } from './config.js';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', JWT_SECRET: 'x'.repeat(32) };
const parse = (extra: Record<string, string>) => envSchema.safeParse({ ...base, ...extra });

describe('OIDC_INTERNAL_URL', () => {
  it("is optional: absent keeps today's behaviour", () => {
    const result = parse({});
    expect(result.success).toBe(true);
    expect(result.data?.OIDC_INTERNAL_URL).toBeUndefined();
  });

  it.each([
    'http://sso:7300',
    'https://idp.internal',
    'http://127.0.0.1:7300',
    'http://gateway:8080/idp',
  ])('accepts the absolute http or https address %s', (value) => {
    const result = parse({ OIDC_INTERNAL_URL: value });
    expect(result.success).toBe(true);
    expect(result.data?.OIDC_INTERNAL_URL).toBe(value);
  });

  it.each([
    ['a trailing slash', 'http://sso:7300/'],
    ['another scheme', 'ftp://sso:7300'],
    ['a file address', 'file:///sso'],
    ['a scheme-less host', 'sso:7300'],
    ['a relative path', '/sso'],
    ['an empty value', ''],
  ])('rejects %s', (_label, value) => {
    expect(parse({ OIDC_INTERNAL_URL: value }).success).toBe(false);
  });
});

describe('mail settings', () => {
  const mail = {
    SMTP_URL: 'smtp://localhost:1025',
    MAIL_FROM: 'Shop <shop@example.test>',
    WEB_URL: 'https://shop.example.test/',
  };

  it('are optional, and complete when given', () => {
    expect(parse({}).success).toBe(true);
    expect(parse(mail).data?.WEB_URL).toBe('https://shop.example.test');
  });

  it.each(['MAIL_FROM', 'WEB_URL'] as const)('need %s with SMTP_URL', (name) => {
    const result = parse(Object.fromEntries(Object.entries(mail).filter(([key]) => key !== name)));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([name]);
  });
});

describe('payment settings', () => {
  const chapa = {
    PAYMENT_PROVIDER: 'chapa',
    CHAPA_SECRET_KEY: 'CHASECK_TEST-not-a-real-key',
    CHAPA_WEBHOOK_SECRET: 'not a real webhook secret',
    WEB_URL: 'https://shop.example.test',
  };
  const live = { ...chapa, CHAPA_SECRET_KEY: 'CHASECK-not-a-real-key' };
  const problems = (extra: Record<string, string>) =>
    parse(extra).error?.issues.map((i) => i.path.join('.')) ?? [];

  it('use the test provider unless told otherwise', () => {
    expect(parse({}).data?.PAYMENT_PROVIDER).toBe('test');
    expect(problems(chapa)).toEqual([]);
  });

  it.each(['CHAPA_SECRET_KEY', 'CHAPA_WEBHOOK_SECRET', 'WEB_URL'])('need %s for Chapa', (name) => {
    expect(
      problems(Object.fromEntries(Object.entries(chapa).filter(([key]) => key !== name))),
    ).toEqual([name]);
  });

  it('refuse a live key outside production, even when Chapa is not chosen', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(problems({ ...live, NODE_ENV })).toEqual(['CHAPA_SECRET_KEY']);
      expect(problems({ ...live, NODE_ENV, PAYMENT_PROVIDER: 'test' })).toEqual([
        'CHAPA_SECRET_KEY',
      ]);
    }
    expect(problems({ ...live, NODE_ENV: 'production' })).toEqual([]);
  });

  it('refuse a stand-in for the provider in production', () => {
    const standIn = { ...chapa, CHAPA_API_URL: 'http://127.0.0.1:9999/v1' };
    expect(problems(standIn)).toEqual([]);
    expect(problems({ ...standIn, NODE_ENV: 'production' })).toEqual(['CHAPA_API_URL']);
  });

  it('refuse something that is not a Chapa secret key', () => {
    expect(problems({ ...chapa, CHAPA_SECRET_KEY: 'CHAPUBK_TEST-a-public-key' })).toContain(
      'CHAPA_SECRET_KEY',
    );
  });
});
