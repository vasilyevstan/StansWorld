import { describe, expect, it } from 'vitest';
import { ProfileCache, ProfilePlanner, type Wanted } from './profiles';

const profile = (id: number, revision: number) => ({
  id,
  revision,
  name: `n${id}`,
  appearance: new Uint8Array(24),
});
const want = (from: number, count: number, revision = 1): Wanted[] =>
  Array.from({ length: count }, (_, i) => ({ id: from + i, revision }));

describe('ProfileCache', () => {
  it('lists every cached profile (all), the newest revision of each id', () => {
    const cache = new ProfileCache();
    expect(cache.all()).toEqual([]);
    cache.store(profile(5, 1));
    cache.store(profile(2, 3));
    cache.store(profile(2, 1));
    expect(
      cache
        .all()
        .map((p) => [p.id, p.revision])
        .sort((a, b) => a[0] - b[0]),
    ).toEqual([
      [2, 3],
      [5, 1],
    ]);
  });

  it('keeps the newest revision of an id', () => {
    const cache = new ProfileCache();
    cache.store(profile(1, 3));
    cache.store(profile(1, 2));
    expect(cache.get(1)?.revision).toBe(3);
    cache.store(profile(1, 4));
    expect(cache.get(1)?.revision).toBe(4);
    expect(cache.size).toBe(1);
  });

  it('answers has() for the revision or a newer one only', () => {
    const cache = new ProfileCache();
    cache.store(profile(1, 3));
    expect(cache.has(1, 3)).toBe(true);
    expect(cache.has(1, 2)).toBe(true);
    expect(cache.has(1, 4)).toBe(false);
    expect(cache.has(2, 0)).toBe(false);
  });
});

describe('ProfilePlanner', () => {
  it('asks for nothing when nothing is wanted or everything is cached', () => {
    const cache = new ProfileCache();
    const planner = new ProfilePlanner(cache);
    expect(planner.plan([], 0)).toEqual({ requests: [], retryInMs: undefined });
    cache.store(profile(5, 2));
    expect(planner.plan([{ id: 5, revision: 2 }], 0).requests).toEqual([]);
    expect(planner.plan([{ id: 5, revision: 3 }], 0).requests).toEqual([[5]]);
  });

  it('puts at most 48 ids in a request and lists a repeated id once', () => {
    const planner = new ProfilePlanner(new ProfileCache());
    const { requests } = planner.plan([...want(1, 100), ...want(1, 100)], 0);
    expect(requests.map((r) => r.length)).toEqual([48, 48, 4]);
    expect(new Set(requests.flat()).size).toBe(100);
  });

  it('sends at most 4 requests in any second and says when to come back', () => {
    const planner = new ProfilePlanner(new ProfileCache());
    const first = planner.plan(want(1, 250), 0);
    expect(first.requests).toHaveLength(4);
    expect(first.requests.flat()).toHaveLength(192);
    expect(first.retryInMs).toBe(1000);
    expect(planner.plan(want(1, 250), 999).requests).toEqual([]);
    const later = planner.plan(want(1, 250), 1000);
    expect(later.requests.map((r) => r.length)).toEqual([48, 10]);
    expect(later.requests.flat()[0]).toBe(193);
    expect(later.retryInMs).toBeGreaterThan(0);
  });

  it('counts the window across calls, not per call', () => {
    const planner = new ProfilePlanner(new ProfileCache());
    for (let i = 0; i < 4; i++) {
      expect(planner.plan(want(100 * i + 1, 1), i * 200).requests).toHaveLength(1);
    }
    expect(planner.plan(want(900, 1), 800).requests).toEqual([]);
    expect(planner.plan(want(900, 1), 1000).requests).toHaveLength(1);
  });

  it('never repeats an id that is in flight, until it is answered, expires or the session resets', () => {
    const cache = new ProfileCache();
    const planner = new ProfilePlanner(cache);
    expect(planner.plan(want(1, 2), 0).requests).toEqual([[1, 2]]);
    expect(planner.plan(want(1, 2), 1500).requests).toEqual([]);
    expect(planner.plan(want(1, 3), 1500).requests).toEqual([[3]]);
    expect(planner.plan(want(1, 2), 4999).requests).toEqual([]);
    expect(planner.plan(want(1, 2), 5000).requests).toEqual([[1, 2]]);

    const other = new ProfilePlanner(cache);
    other.plan(want(1, 2), 0);
    other.answered(1);
    expect(other.plan(want(1, 2), 1200).requests).toEqual([[1]]);
    other.reset();
    expect(other.plan(want(1, 2), 1300).requests).toEqual([[1, 2]]);
  });

  it('keeps its request history across a session reset', () => {
    const planner = new ProfilePlanner(new ProfileCache());
    planner.plan(want(1, 192), 0);
    planner.reset();
    expect(planner.plan(want(1, 5), 10).requests).toEqual([]);
  });

  it('tells when an in-flight id would be asked again', () => {
    const planner = new ProfilePlanner(new ProfileCache());
    planner.plan(want(1, 1), 100);
    expect(planner.plan(want(1, 1), 600).retryInMs).toBe(4500);
  });
});
