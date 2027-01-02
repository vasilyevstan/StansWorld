import { describe, expect, it } from 'vitest';
import { FrameTimes } from './stats';

describe('FrameTimes', () => {
  it('is zero when empty', () => {
    const t = new FrameTimes();
    expect(t.median).toBe(0);
    expect(t.p95).toBe(0);
  });

  it('takes the median and the 95th percentile of the window by nearest rank', () => {
    const t = new FrameTimes(120);
    for (let i = 1; i <= 100; i++) t.push(i);
    expect(t.median).toBe(50);
    expect(t.p95).toBe(95);
  });

  it('drops the oldest values once the window is full', () => {
    const t = new FrameTimes(10);
    for (let i = 0; i < 10; i++) t.push(100);
    for (let i = 0; i < 10; i++) t.push(1);
    expect(t.count).toBe(10);
    expect(t.p95).toBe(1);
  });

  it('is not the mean: one slow frame moves the p95 of a short window, not the median', () => {
    const t = new FrameTimes(120);
    for (let i = 0; i < 19; i++) t.push(10);
    t.push(500);
    expect(t.median).toBe(10);
    expect(t.p95).toBe(10);
    t.push(500);
    expect(t.p95).toBe(500);
  });
});
