/**
 * Unit tests of the retrograde module (work package `retro-eclipse`, #146): input checks, the planet list,
 * and self-consistency of the window search. Values against Swiss Ephemeris and KP-Qt's daily algorithm
 * are in `test/retrograde-reference.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  RETROGRADE_MAX_RANGE_DAYS,
  calculateRetrograde,
  validateRetrogradePlanets,
} from '../src/engine/retrograde.js';

describe('validateRetrogradePlanets', () => {
  it('defaults to the five and keeps the first of a duplicate', () => {
    expect(validateRetrogradePlanets(undefined)).toEqual(['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn']);
    expect(validateRetrogradePlanets(['Mars', 'Venus', 'Mars'])).toEqual(['Mars', 'Venus']);
  });
  it.each([
    ['Sun', /never retrograde/],
    ['Moon', /never retrograde/],
    ['Rahu', /always retrograde/],
    ['Ketu', /always retrograde/],
    ['Uranus', /outer planets/],
    ['Neptune', /outer planets/],
    ['Pluto', /outer planets/],
    ['Vulcan', /unknown planet/],
  ])('refuses %s with a reason', (name, reason) => {
    expect(() => validateRetrogradePlanets([name])).toThrow(reason);
  });
  it('refuses an empty list and a non-array', () => {
    expect(() => validateRetrogradePlanets([])).toThrow(RangeError);
    expect(() => validateRetrogradePlanets('Mars')).toThrow(RangeError);
    expect(() => validateRetrogradePlanets([5])).toThrow(RangeError);
  });
});

describe('calculateRetrograde input checks', () => {
  it('needs a year or a pair of dates, not both', () => {
    expect(() => calculateRetrograde({})).toThrow(RangeError);
    expect(() => calculateRetrograde({ startDate: '2026-01-01' })).toThrow(RangeError);
    expect(() => calculateRetrograde({ year: 2026, startDate: '2026-01-01', endDate: '2026-02-01' })).toThrow(RangeError);
  });
  it('refuses a year outside 1800-2200 and a non-integer year', () => {
    expect(() => calculateRetrograde({ year: 1799 })).toThrow(RangeError);
    expect(() => calculateRetrograde({ year: 2201 })).toThrow(RangeError);
    expect(() => calculateRetrograde({ year: 2026.5 })).toThrow(RangeError);
  });
  it('allows exactly the cap and refuses one day more', () => {
    expect(RETROGRADE_MAX_RANGE_DAYS).toBe(3660);
    // 2020-01-01 + 3659 days = 2030-01-01 (2020-2029 hold 3653 days; +7 days)
    const ok = calculateRetrograde({ startDate: '2020-01-01', endDate: '2030-01-07', planets: ['Venus'] });
    expect(ok.range.days).toBe(3660);
    expect(() => calculateRetrograde({ startDate: '2020-01-01', endDate: '2030-01-08', planets: ['Venus'] })).toThrow(RangeError);
  });
  it('refuses an inverted range', () => {
    expect(() => calculateRetrograde({ startDate: '2026-02-01', endDate: '2026-01-31' })).toThrow(RangeError);
  });
});

describe('window search self-consistency', () => {
  const year = calculateRetrograde({ year: 2020, planets: ['Mercury'] }).planets[0].windows;

  it('finds Mercury windows that alternate and last about three weeks', () => {
    expect(year.length).toBeGreaterThanOrEqual(3);
    for (const w of year) {
      expect(Date.parse(w.directStationUtc)).toBeGreaterThan(Date.parse(w.retrogradeStationUtc));
      expect(w.durationDays).toBeGreaterThan(18);
      expect(w.durationDays).toBeLessThan(27);
    }
  });

  it('keeps the real stations when the range starts or ends inside a window (no clipping)', () => {
    const w = year[1];
    const r = Date.parse(w.retrogradeStationUtc);
    const d = Date.parse(w.directStationUtc);
    const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const mid = dayOf(r + 5 * 86_400_000);
    // The range opens five days after the retrograde station and closes five days before the direct station.
    const narrow = calculateRetrograde({ startDate: mid, endDate: dayOf(d - 5 * 86_400_000), planets: ['Mercury'] });
    const nw = narrow.planets[0].windows;
    expect(nw).toHaveLength(1);
    expect(nw[0].retrogradeStationUtc).toBe(w.retrogradeStationUtc);
    expect(nw[0].directStationUtc).toBe(w.directStationUtc);
    expect(nw[0].startsBeforeRange).toBe(true);
    expect(nw[0].endsAfterRange).toBe(true);
    // Whole window inside the range: neither flag.
    const whole = calculateRetrograde({ startDate: dayOf(r - 3 * 86_400_000), endDate: dayOf(d + 3 * 86_400_000), planets: ['Mercury'] });
    expect(whole.planets[0].windows).toHaveLength(1);
    expect(whole.planets[0].windows[0].startsBeforeRange).toBe(false);
    expect(whole.planets[0].windows[0].endsAfterRange).toBe(false);
  });

  it('returns an empty list, not a placeholder row, when a planet has no window', () => {
    const r = calculateRetrograde({ startDate: '2020-01-01', endDate: '2020-01-31', planets: ['Mars'] });
    expect(r.planets).toEqual([{ name: 'Mars', windows: [] }]);
  });
});
