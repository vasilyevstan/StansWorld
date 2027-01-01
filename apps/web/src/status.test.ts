import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@stansworld/protocol';
import { describeHealth } from './status';

describe('describeHealth', () => {
  it('reports an online server that speaks our protocol', () => {
    expect(describeHealth({ ok: true, protocolVersion: PROTOCOL_VERSION })).toBe(
      `Server online · protocol v${PROTOCOL_VERSION}`,
    );
  });

  it('tells the player to reload when the server speaks another protocol', () => {
    expect(describeHealth({ ok: true, protocolVersion: PROTOCOL_VERSION + 1 })).toBe(
      'Out of date — reload this page',
    );
  });

  it('treats anything else as unreachable', () => {
    for (const body of [null, undefined, 'ok', 42, {}, { ok: false, protocolVersion: 1 }]) {
      expect(describeHealth(body)).toBe('Server unreachable');
    }
  });
});
