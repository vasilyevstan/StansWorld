// Runs every step even when one throws (user code reached from a step can), then rethrows the
// first error, the very object.
export function runAll(steps: readonly (() => unknown)[]): void {
  let failed = false;
  let first: unknown;
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      if (!failed) first = error;
      failed = true;
    }
  }
  if (failed) throw first;
}
