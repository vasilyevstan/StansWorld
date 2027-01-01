import { describe, expect, it } from 'vitest';
import { readConfig } from './config';
import { HOUR_MS, INACTIVE_TTL_MS } from './expiry';

describe('readConfig', () => {
  it('listens on loopback only unless told otherwise', () => {
    expect(readConfig({})).toMatchObject({ host: '127.0.0.1', port: 3400, webPort: 5400 });
    expect(readConfig({ HOST: '  ', PORT: '' })).toMatchObject({ host: '127.0.0.1', port: 3400 });
  });

  it('takes HOST and PORT from the environment (LAN play is opt-in)', () => {
    expect(readConfig({ HOST: '0.0.0.0', PORT: '4000' })).toMatchObject({
      host: '0.0.0.0',
      port: 4000,
    });
  });

  it('stops startup on a malformed port instead of guessing', () => {
    for (const bad of ['abc', '0', '70000', '12.5', '3400x', '-1']) {
      expect(() => readConfig({ PORT: bad })).toThrow(/PORT must be/);
      expect(() => readConfig({ WEB_PORT: bad })).toThrow(/WEB_PORT must be/);
    }
  });

  it('allows the local web and server origins, plus PUBLIC_APP_URL when given', () => {
    const local = readConfig({ PORT: '3400', WEB_PORT: '5400' }).allowedOrigins;
    expect(local).toEqual(
      expect.arrayContaining(['http://127.0.0.1:5400', 'http://localhost:5400']),
    );
    expect(local).not.toContain('http://evil.example');
    const lan = readConfig({ HOST: '0.0.0.0', PUBLIC_APP_URL: 'http://192.168.1.20:5400/x' });
    expect(lan.allowedOrigins).toContain('http://192.168.1.20:5400');
    expect(() => readConfig({ PUBLIC_APP_URL: 'ftp://x' })).toThrow(/PUBLIC_APP_URL/);
    expect(() => readConfig({ PUBLIC_APP_URL: 'nonsense' })).toThrow(/PUBLIC_APP_URL/);
  });
});

describe('INACTIVE_TTL_MS', () => {
  it('defaults to 7 days when unset', () => {
    expect(readConfig({}).inactiveTtlMs).toBe(INACTIVE_TTL_MS);
    expect(INACTIVE_TTL_MS).toBe(7 * 24 * HOUR_MS);
  });

  it('accepts an override of at least one hour', () => {
    expect(readConfig({ INACTIVE_TTL_MS: String(HOUR_MS) }).inactiveTtlMs).toBe(HOUR_MS);
    expect(readConfig({ INACTIVE_TTL_MS: ` ${2 * HOUR_MS} ` }).inactiveTtlMs).toBe(2 * HOUR_MS);
  });

  it('refuses less than one hour outside tests', () => {
    expect(() => readConfig({ INACTIVE_TTL_MS: String(HOUR_MS - 1) })).toThrow(/at least 1 hour/);
    expect(() => readConfig({ INACTIVE_TTL_MS: '0', NODE_ENV: 'production' })).toThrow(/1 hour/);
  });

  it('allows a short TTL under NODE_ENV=test or the explicit test option', () => {
    expect(readConfig({ INACTIVE_TTL_MS: '5000', NODE_ENV: 'test' }).inactiveTtlMs).toBe(5000);
    expect(readConfig({ INACTIVE_TTL_MS: '5000' }, { allowShortTtl: true }).inactiveTtlMs).toBe(
      5000,
    );
    expect(() => readConfig({ INACTIVE_TTL_MS: '0' }, { allowShortTtl: true })).toThrow(
      /at least 1 ms/,
    );
  });

  it('stops startup on a blank or non-numeric value, even in tests', () => {
    for (const bad of ['', '   ', 'abc', '1e9', '12.5', '-5', '7d', '99999999999999999999']) {
      expect(() => readConfig({ INACTIVE_TTL_MS: bad, NODE_ENV: 'test' })).toThrow(
        /INACTIVE_TTL_MS must be a whole number/,
      );
    }
  });

  it('reads IDLE_SLEEP_MS and GRACE_MS: the defaults when unset, shortened only in tests', () => {
    expect(readConfig({})).toMatchObject({ idleSleepMs: 120_000, graceMs: 15_000 });
    expect(readConfig({ IDLE_SLEEP_MS: '3000', GRACE_MS: '1500', NODE_ENV: 'test' })).toMatchObject(
      { idleSleepMs: 3000, graceMs: 1500 },
    );
    expect(readConfig({ IDLE_SLEEP_MS: ' 7 ' }, { allowTestTimers: true }).idleSleepMs).toBe(7);
    expect(readConfig({ GRACE_MS: '1' }, { allowTestTimers: true }).graceMs).toBe(1);
    // the defaults themselves are the largest accepted values
    expect(
      readConfig({ IDLE_SLEEP_MS: '120000', GRACE_MS: '15000', NODE_ENV: 'test' }),
    ).toMatchObject({ idleSleepMs: 120_000, graceMs: 15_000 });
  });

  it('stops startup when either timer is set outside tests, naming the variable', () => {
    for (const env of [{}, { NODE_ENV: 'production' }, { NODE_ENV: 'development' }]) {
      expect(() => readConfig({ ...env, IDLE_SLEEP_MS: '3000' })).toThrow(/IDLE_SLEEP_MS/);
      expect(() => readConfig({ ...env, GRACE_MS: '1500' })).toThrow(/GRACE_MS/);
      expect(() => readConfig({ ...env, IDLE_SLEEP_MS: '' })).toThrow(/IDLE_SLEEP_MS/);
    }
  });

  it.each([
    ['IDLE_SLEEP_MS', 120_000],
    ['GRACE_MS', 15_000],
  ] as const)(
    'stops startup on a blank, non-numeric, zero, negative, unsafe or too long %s',
    (name, max) => {
      const bad = [
        '',
        '  ',
        'abc',
        '1e3',
        '1.5',
        '0',
        '-5',
        '99999999999999999999',
        String(max + 1),
      ];
      for (const value of bad) {
        expect(() => readConfig({ [name]: value, NODE_ENV: 'test' })).toThrow(
          new RegExp(`${name} must be a whole number`),
        );
        expect(() => readConfig({ [name]: value }, { allowTestTimers: true })).toThrow(
          new RegExp(`${name} must be`),
        );
      }
    },
  );

  it('reads MAX_AWAKE: default 32, 1 to 255, anything else stops startup', () => {
    expect(readConfig({}).maxAwake).toBe(32);
    expect(readConfig({ MAX_AWAKE: '1' }).maxAwake).toBe(1);
    expect(readConfig({ MAX_AWAKE: ' 255 ' }).maxAwake).toBe(255);
    for (const bad of ['', '  ', '0', '256', 'abc', '1.5', '-1', '1e2']) {
      expect(() => readConfig({ MAX_AWAKE: bad })).toThrow(/MAX_AWAKE must be an integer/);
    }
  });
});
