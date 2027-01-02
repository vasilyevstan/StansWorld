// Frame times over a sliding window, for the median and the 95th percentile.
export class FrameTimes {
  private readonly values: number[] = [];
  private next = 0;

  constructor(private readonly capacity = 120) {}

  push(ms: number): void {
    if (this.values.length < this.capacity) this.values.push(ms);
    else {
      this.values[this.next] = ms;
      this.next = (this.next + 1) % this.capacity;
    }
  }

  get count(): number {
    return this.values.length;
  }

  // Nearest-rank percentile of what the window holds (0 when it is empty).
  percentile(p: number): number {
    if (this.values.length === 0) return 0;
    const sorted = [...this.values].sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil(p * sorted.length));
    return sorted[rank - 1];
  }

  get median(): number {
    return this.percentile(0.5);
  }

  get p95(): number {
    return this.percentile(0.95);
  }
}
