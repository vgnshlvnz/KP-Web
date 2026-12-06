/**
 * Unit tests of the eclipse helpers (work package `retro-eclipse`, #146). Reference values against
 * KP-Qt, NASA and Swiss Ephemeris are in `test/eclipses-reference.test.ts`; these test the input checks and
 * the local-time formatting, whose expected values are stated by the rules in the module header.
 */
import { describe, expect, it } from 'vitest';
import {
  ECLIPSE_MAX_RANGE_YEARS,
  formatLocalWithOffset,
  parseUtcCalendarDay,
  searchEclipses,
} from '../src/engine/eclipses.js';

const base = { startDate: '2025-01-01', endDate: '2025-12-31', utcOffsetHours: 0 };

describe('formatLocalWithOffset', () => {
  // Source: KP-Qt selftest.cpp:333-336, 2025-09-21 19:41 UT at UTC+8 is "22/Sep/2025, 03:41:00 AM".
  it('rolls the date forward past midnight', () => {
    expect(formatLocalWithOffset(Date.UTC(2025, 8, 21, 19, 41, 0), 8)).toBe('2025-09-22T03:41:00+08:00');
  });
  it('rolls the date back before midnight (negative offset)', () => {
    expect(formatLocalWithOffset(Date.UTC(2026, 0, 1, 2, 0, 0), -5)).toBe('2025-12-31T21:00:00-05:00');
  });
  // Rule of eclipsesearch.cpp:41-56: seconds are rounded to the nearest, and 23:59:59.6 rolls to the next day.
  it('rounds seconds to the nearest and rolls at midnight', () => {
    expect(formatLocalWithOffset(Date.UTC(2025, 5, 30, 23, 59, 59, 600), 0)).toBe('2025-07-01T00:00:00+00:00');
    expect(formatLocalWithOffset(Date.UTC(2025, 5, 30, 12, 0, 0, 400), 0)).toBe('2025-06-30T12:00:00+00:00');
  });
  it('writes a fractional offset as hours and minutes', () => {
    expect(formatLocalWithOffset(Date.UTC(2025, 0, 1, 0, 0, 0), 5.75)).toBe('2025-01-01T05:45:00+05:45');
    expect(formatLocalWithOffset(Date.UTC(2025, 0, 1, 0, 0, 0), -3.5)).toBe('2024-12-31T20:30:00-03:30');
  });
});

describe('parseUtcCalendarDay', () => {
  it('reads a real date', () => {
    expect(parseUtcCalendarDay('d', '2024-02-29')).toBe(Date.UTC(2024, 1, 29));
  });
  it.each(['2025-02-29', '2025-13-01', '2025-1-1', '25-01-01', '', '2025-01-01T00:00:00Z', '1799-12-31', '2201-01-01'])(
    'refuses %j',
    (text) => {
      expect(() => parseUtcCalendarDay('d', text)).toThrow(RangeError);
    }
  );
  it('refuses a non-string', () => {
    expect(() => parseUtcCalendarDay('d', 20250101)).toThrow(RangeError);
  });
});

describe('searchEclipses input checks', () => {
  it('requires a finite offset in -14..14', () => {
    expect(() => searchEclipses({ ...base, utcOffsetHours: undefined as unknown as number })).toThrow(RangeError);
    expect(() => searchEclipses({ ...base, utcOffsetHours: NaN })).toThrow(RangeError);
    expect(() => searchEclipses({ ...base, utcOffsetHours: 14.5 })).toThrow(RangeError);
    expect(() => searchEclipses({ ...base, utcOffsetHours: -14.5 })).toThrow(RangeError);
  });
  it('refuses an inverted range and a range over the cap', () => {
    expect(() => searchEclipses({ ...base, startDate: '2025-06-01', endDate: '2025-05-31' })).toThrow(RangeError);
    expect(ECLIPSE_MAX_RANGE_YEARS).toBe(25);
    expect(() => searchEclipses({ ...base, startDate: '2000-01-01', endDate: '2025-01-01' })).toThrow(RangeError);
  });
  it('needs an ayanamsa with includePositions, and an array of known kinds', () => {
    expect(() => searchEclipses({ ...base, includePositions: true })).toThrow(RangeError);
    expect(() => searchEclipses({ ...base, kinds: [] })).toThrow(RangeError);
    expect(() => searchEclipses({ ...base, kinds: ['solar', 'both' as never] })).toThrow(RangeError);
  });
  it('reads the dates as local civil days at the offset (KP-Qt livedata.cpp:1666-1668)', () => {
    // Source: 2025-09-21 19:41 UT is 2025-09-22 03:41 at UTC+8 (KP-Qt selftest.cpp:333-336).
    const at = (d: string, off: number) =>
      searchEclipses({ startDate: d, endDate: d, utcOffsetHours: off, kinds: ['solar'] });
    expect(at('2025-09-22', 8).count).toBe(1);
    expect(at('2025-09-21', 8).count).toBe(0);
    expect(at('2025-09-21', 0).count).toBe(1);
    expect(at('2025-09-22', 0).count).toBe(0);
    const r = at('2025-09-22', 8).range;
    expect(r.startUtc).toBe('2025-09-21T16:00:00.000Z');
    expect(r.endExclusiveUtc).toBe('2025-09-22T16:00:00.000Z');
    expect(r.utcOffsetHours).toBe(8);
  });
  it('includes both ends of the range (the day itself, 2026-08-12 total solar eclipse)', () => {
    // Source: the date of the eclipse is KP-Qt selftest.cpp:291-300 (2026-08-12 17:45:36 UT).
    const r = searchEclipses({ startDate: '2026-08-12', endDate: '2026-08-12', utcOffsetHours: 0, kinds: ['solar'] });
    expect(r.count).toBe(1);
    expect(r.eclipses[0].kind).toBe('total');
    expect(searchEclipses({ startDate: '2026-08-13', endDate: '2026-08-20', utcOffsetHours: 0 }).count).toBe(0);
  });
});
