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

  it('reads MAX_AWAKE: default 32, 1 to 255, anything else stops startup', () => {
    expect(readConfig({}).maxAwake).toBe(32);
    expect(readConfig({ MAX_AWAKE: '1' }).maxAwake).toBe(1);
    expect(readConfig({ MAX_AWAKE: ' 255 ' }).maxAwake).toBe(255);
    for (const bad of ['', '  ', '0', '256', 'abc', '1.5', '-1', '1e2']) {
      expect(() => readConfig({ MAX_AWAKE: bad })).toThrow(/MAX_AWAKE must be an integer/);
    }
  });
});
