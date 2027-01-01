import { describe, expect, it } from 'vitest';
import { readConfig } from './config';

describe('readConfig', () => {
  it('listens on loopback only unless told otherwise', () => {
    expect(readConfig({})).toEqual({ host: '127.0.0.1', port: 3400 });
    expect(readConfig({ HOST: '  ', PORT: '' })).toEqual({ host: '127.0.0.1', port: 3400 });
  });

  it('takes HOST and PORT from the environment (LAN play is opt-in)', () => {
    expect(readConfig({ HOST: '0.0.0.0', PORT: '4000' })).toEqual({ host: '0.0.0.0', port: 4000 });
  });

  it('stops startup on a malformed port instead of guessing', () => {
    for (const bad of ['abc', '0', '70000', '12.5', '3400x', '-1']) {
      expect(() => readConfig({ PORT: bad })).toThrow(/PORT must be/);
    }
  });
});
