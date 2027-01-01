import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClientMessage } from '@stansworld/protocol';
import { frame, hello, lookBytes, makeFixture, type Fixture } from './kit';

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

const reads = () => [fx.clock.wallReads, fx.clock.monoReads];
const used = (action: () => void): number[] => {
  const before = reads();
  action();
  const after = reads();
  return [after[0] - before[0], after[1] - before[1]];
};

describe('F13 every public operation reads each clock exactly once', () => {
  it('connect, disconnected, advance and shutdown', () => {
    const c = fx.character(1, 'Ann');
    let session!: ReturnType<Fixture['connect']>['session'];
    expect(used(() => (session = fx.connect(1).session))).toEqual([1, 1]);
    session.receive(hello(c.id));
    expect(used(() => fx.room.advance(1000))).toEqual([1, 1]);
    expect(used(() => session.disconnected())).toEqual([1, 1]);
    expect(used(() => fx.room.shutdown())).toEqual([1, 1]);
    expect(used(() => fx.room.forget([5]))).toEqual([0, 0]);
  });

  const records: [string, ClientMessage][] = [
    ['MOVE', { type: 'MOVE', x: 9616, z: 19200, heading: 0, state: 1 }],
    ['HEARTBEAT', { type: 'HEARTBEAT' }],
    ['ACTIVE', { type: 'ACTIVE' }],
    ['APPEARANCE (changed look)', { type: 'APPEARANCE', code: lookBytes(2) }],
    ['RENAME (changed name)', { type: 'RENAME', name: 'Anna' }],
    ['PROFILE_REQ', { type: 'PROFILE_REQ', ids: [1] }],
    ['PING', { type: 'PING', t: 5 }],
    ['SLEEP', { type: 'SLEEP' }],
  ];
  for (const [name, message] of records) {
    it(`${name}`, () => {
      const c = fx.character(1, 'Ann', 150, 300);
      const { session } = fx.join(1, c.id);
      expect(used(() => session.receive(frame(message)))).toEqual([1, 1]);
    });
  }

  it('HELLO, and a RENAME plus APPEARANCE in one frame', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.connect(1);
    expect(used(() => session.receive(hello(c.id)))).toEqual([1, 1]);
    expect(
      used(() =>
        session.receive(
          frame({ type: 'RENAME', name: 'Anna' }, { type: 'APPEARANCE', code: lookBytes(3) }),
        ),
      ),
    ).toEqual([1, 1]);
  });

  it('a clock that turns to NaN after its first reading changes the outcome of nothing', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    fx.clock.failAfterReads(1);
    expect(() => session.receive(frame({ type: 'RENAME', name: 'Anna' }))).not.toThrow();
    expect(() => session.receive(frame({ type: 'PING', t: 1 }))).toThrow(/bad clock/);
    fx.clock.failAfterReads(undefined);
    expect(sink.types()).toEqual(['PROFILE']);
    const row = fx.store.getCharacter(c.id)!;
    expect([row.name, row.revision]).toEqual(['Anna', 2]);
  });

  it('an appearance edit on a clock that fails after its first reading is saved once and echoed', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    fx.clock.failAfterReads(1);
    expect(() => session.receive(frame({ type: 'APPEARANCE', code: lookBytes(2) }))).not.toThrow();
    fx.clock.failAfterReads(undefined);
    expect(sink.types()).toEqual(['PROFILE']);
    expect(fx.store.getCharacter(c.id)!.revision).toBe(2);
  });

  it('the room’s sample, not the raw clock, times the edit buckets (room at 10000, raw clock at 0)', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    session.receive(frame({ type: 'RENAME', name: 'Anne' }));
    expect(sink.types()).toEqual(['WELCOME', 'PROFILE', 'REJECT']);
    fx.room.advance(10_000);
    session.receive(frame({ type: 'RENAME', name: 'Anne' }));
    expect(sink.types()).toEqual(['WELCOME', 'PROFILE', 'REJECT', 'PROFILE']);
    expect(fx.store.getCharacter(c.id)!.name).toBe('Anne');
  });
});
