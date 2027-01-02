import { DEFAULT_TIMINGS, type NetTimings } from '../net';

// Test builds shorten the client's timers through one Vite variable holding a JSON object, for
// example {"activityMs":500,"pingMs":1000,"hiddenSleepMs":3000,"graceMs":8000}. A value is a whole
// number of milliseconds from 1 up to the real timing (a test may shorten, never lengthen).
// `clientTimings` reads it only behind `import.meta.env.DEV && MODE !== 'production'`, which a
// production build replaces by `false`: the variable's name, this parser and every test value are
// dead code there and the bundler drops them (a unit test builds the bundle under several
// NODE_ENV values and looks for them).
export function parseTestTimers(raw: string | undefined): Partial<NetTimings> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('VITE_STANSWORLD_TEST_TIMERS must be a JSON object');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('VITE_STANSWORLD_TEST_TIMERS must be a JSON object');
  }
  const out: Partial<NetTimings> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_TIMINGS, key)) {
      throw new Error(`VITE_STANSWORLD_TEST_TIMERS: unknown timing "${key}"`);
    }
    const max = DEFAULT_TIMINGS[key as keyof NetTimings];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new Error(
        `VITE_STANSWORLD_TEST_TIMERS: ${key} must be a whole number from 1 to ${max}`,
      );
    }
    out[key as keyof NetTimings] = value;
  }
  return out;
}

export function clientTimings(): Partial<NetTimings> | undefined {
  if (!(import.meta.env.DEV && import.meta.env.MODE !== 'production')) return undefined;
  return parseTestTimers(import.meta.env.VITE_STANSWORLD_TEST_TIMERS);
}
