/**
 * Unit tests of `body-longitude.ts`, `lagna-transit.ts` and `transition-info.ts` (work package `lagna-transit`, #148).
 * The reference tables, the vendor tables, the SE oracle and the API contract are in
 * `lagna-transit-reference.test.ts`, `transition-info-reference.test.ts` and `transit-api.test.ts`.
 *
 * Oracles here are internal: the chart (`calculateChart`) for the bodies, and dense sampling of the same longitude
 * function for the tables (every shown change found by walking the window in small steps, then compared with the
 * rows the event stepping returned).
 */
import { describe, expect, it, vi } from 'vitest';
import * as Astronomy from 'astronomy-engine';
import { calculateChart } from '../src/engine/index.js';
import { AYANAMSA_MODES } from '../src/engine/ayanamsa-defs.js';
import {
  ascendantStateAt,
  astroTimeOfUtcMs,
  isTransitBody,
  makeSiderealLongitude,
  planetSiderealLongitudeAt,
  siderealLongitudeAt,
  TRANSIT_BODIES,
  type TransitBody,
} from '../src/engine/body-longitude.js';
import {
  calculateLagnaTransit,
  formatLocalMs,
  LAGNA_DAY_MS,
  sampledAscendantCrossings,
} from '../src/engine/lagna-transit.js';
import {
  calculateTransitionInfo,
  ceilLocalSecond,
  formatClock,
  TRANSITION_MAX_EVALS,
  TRANSITION_MAX_ROWS,
  type TransitionInfoInput,
} from '../src/engine/transition-info.js';
import { lordPath, lordStackOf, sameLordStack } from '../src/engine/lord-path.js';
import type { AyanamsaMode, PlanetName } from '../src/engine/types.js';

// Several tests below walk a window in small steps; under a loaded full run they take several seconds. Every test in
// this file gets a generous timeout instead of the 5 s default.
vi.setConfig({ testTimeout: 60_000 });

const KL = { latitude: 3 + 10 / 60, longitude: 101 + 42 / 60, utcOffsetHours: 8 };
const OPTIONS = { nodeAgentRuleSet: 'none', rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord' } as const;

function wrapDiff(a: number, b: number): number {
  return ((((a - b + 180) % 360) + 360) % 360) - 180;
}

describe('body-longitude: the numeric path of calculateChart', () => {
  const places = [
    { latitude: 3.1667, longitude: 101.7, utcOffsetHours: 8 },
    { latitude: 28.6, longitude: 77.2, utcOffsetHours: 5.5 },
    { latitude: -33.9, longitude: 151.2, utcOffsetHours: 10 },
    { latitude: 66.5, longitude: 25, utcOffsetHours: 2 }, // just inside the limit, not polar
    { latitude: 69.6, longitude: 18.9, utcOffsetHours: 1 }, // polar: asc1 is still the chart's cusp 1
  ];

  it('the ascendant equals chart cusp 1 and every planet equals the chart, to 1e-9 deg, for all 12 ayanamsas', () => {
    let maxAsc = 0;
    let maxPlanet = 0;
    for (const mode of AYANAMSA_MODES as AyanamsaMode[]) {
      for (const p of places) {
        const input = { year: 2026, month: 11, day: 21, hour: 13, minute: 7, second: 41, ...p };
        const chart = calculateChart(input, { ayanamsa: mode, ...OPTIONS });
        const ms = Date.UTC(2026, 10, 21, 13, 7, 41) - p.utcOffsetHours * 3_600_000;
        const civilDate = { year: 2026, month: 11, day: 21, hour: 13, minute: 7, second: 41 };
        const asc = ascendantStateAt(ms, p, { ayanamsa: mode, civilDate }).siderealAscendantDeg;
        maxAsc = Math.max(maxAsc, Math.abs(wrapDiff(asc, chart.cusps[0].longitude)));
        for (const planet of chart.planets) {
          const lon = planetSiderealLongitudeAt(planet.name as PlanetName, ms, { ayanamsa: mode, civilDate });
          maxPlanet = Math.max(maxPlanet, Math.abs(wrapDiff(lon, planet.longitude)));
        }
      }
    }
    expect(maxAsc).toBeLessThan(1e-9);
    expect(maxPlanet).toBeLessThan(1e-9);
  });

  it('a whole-millisecond instant has the astronomy-engine time of the Date, and a fractional one lies between', () => {
    const ms = Date.UTC(2026, 10, 21, 5, 0, 0);
    const a = astroTimeOfUtcMs(ms);
    const b = Astronomy.MakeTime(new Date(ms));
    expect(a.ut).toBe(b.ut);
    expect(a.tt).toBe(b.tt);
    expect(astroTimeOfUtcMs(ms + 0.25).ut).toBeGreaterThan(a.ut);
    expect(astroTimeOfUtcMs(ms + 0.25).ut).toBeLessThan(astroTimeOfUtcMs(ms + 1).ut);
  });

  it('the civil date is frozen for kp_straight_line and kp_ayanamsa and ignored by the other modes', () => {
    const ms = Date.UTC(2026, 0, 1, 0, 10, 0);
    // One year apart: kp_straight_line steps at New Year (integer year), kp_ayanamsa follows the fractional year.
    const before = { year: 2025, month: 12, day: 31, hour: 23, minute: 50, second: 0 };
    const after = { year: 2026, month: 12, day: 31, hour: 23, minute: 50, second: 0 };
    for (const mode of ['kp_straight_line', 'kp_ayanamsa'] as AyanamsaMode[]) {
      const a = siderealLongitudeAt('Moon', ms, { ayanamsa: mode, civilDate: before });
      const b = siderealLongitudeAt('Moon', ms, { ayanamsa: mode, civilDate: after });
      expect(Math.abs(wrapDiff(a, b))).toBeGreaterThan(0.005); // the formula steps with the date (about 50 arcsec)
    }
    for (const mode of ['kp_new', 'lahiri', 'kp_straight_line_adjusted', 'nil'] as AyanamsaMode[]) {
      const a = siderealLongitudeAt('Moon', ms, { ayanamsa: mode, civilDate: before });
      const b = siderealLongitudeAt('Moon', ms, { ayanamsa: mode, civilDate: after });
      expect(a).toBe(b);
    }
  });

  it('knows the ten bodies and refuses the rest; the ascendant needs a place', () => {
    expect([...TRANSIT_BODIES]).toEqual(['Asc', 'Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn', 'Rahu', 'Ketu']);
    expect(isTransitBody('Moon')).toBe(true);
    expect(isTransitBody('Pluto')).toBe(false);
    expect(isTransitBody(undefined)).toBe(false);
    expect(() => makeSiderealLongitude('Asc', { ayanamsa: 'kp_new' })).toThrow(RangeError);
    expect(() => siderealLongitudeAt('Asc', 0, { ayanamsa: 'kp_new' })).toThrow(RangeError);
    expect(() => planetSiderealLongitudeAt('Moon', Number.NaN, { ayanamsa: 'kp_new' })).toThrow(RangeError);
    // No silent ayanamsa fallback: an unknown mode throws.
    expect(() => planetSiderealLongitudeAt('Moon', 0, { ayanamsa: 'lahiri2' as AyanamsaMode })).toThrow();
  });

  it('Ketu is Rahu + 180 and both are retrograde', () => {
    const t = Date.UTC(2026, 10, 21, 0, 0, 0);
    const o = { ayanamsa: 'kp_new' as AyanamsaMode };
    const rahu = planetSiderealLongitudeAt('Rahu', t, o);
    const ketu = planetSiderealLongitudeAt('Ketu', t, o);
    expect(Math.abs(wrapDiff(ketu, rahu + 180))).toBeLessThan(1e-9);
    const later = planetSiderealLongitudeAt('Rahu', t + 3_600_000, o);
    expect(wrapDiff(later, rahu)).toBeLessThan(0);
  });
});

describe('formatting helpers', () => {
  it('formatLocalMs and formatClock', () => {
    expect(formatLocalMs(0)).toBe('00:00:00.000');
    expect(formatLocalMs(3_655_223)).toBe('01:00:55.223');
    expect(formatLocalMs(86_399_999)).toBe('23:59:59.999');
    expect(formatClock(0)).toBe('00:00:00');
    expect(formatClock(46_252)).toBe('12:50:52');
    expect(formatClock(86_400 + 61)).toBe('00:01:01'); // the next date: the day offset carries the date
  });

  it('ceilLocalSecond is ceil(seconds - 1e-9): a whole second stays, anything after it moves up', () => {
    const midnight = Date.UTC(2026, 10, 21, 16, 0, 0);
    expect(ceilLocalSecond(midnight + 5_000, midnight)).toBe(5);
    expect(ceilLocalSecond(midnight + 5_000.0004, midnight)).toBe(6);
    expect(ceilLocalSecond(midnight + 4_999.9996, midnight)).toBe(5);
    expect(ceilLocalSecond(midnight - 1, midnight)).toBeCloseTo(0, 9);
  });
});

describe('calculateLagnaTransit', () => {
  const base = { year: 2026, month: 11, day: 21, ...KL, ayanamsa: 'kp_new' as AyanamsaMode };

  it('returns a sorted table whose indexes step by one and whose times lie in the local day', () => {
    const r = calculateLagnaTransit(base);
    expect(r.method).toBe('inversion');
    expect(r.dayEndUtcMs - r.dayStartUtcMs).toBe(LAGNA_DAY_MS);
    expect(r.dayStartUtcMs).toBe(Date.UTC(2026, 10, 20, 16, 0, 0));
    for (const [list, count] of [[r.signs, 12], [r.stars, 27]] as const) {
      expect(list.length).toBeGreaterThanOrEqual(count);
      expect(list.length).toBeLessThanOrEqual(count + 1);
      list.forEach((e, i) => {
        expect(e.utcMs).toBeGreaterThanOrEqual(r.dayStartUtcMs);
        expect(e.utcMs).toBeLessThan(r.dayEndUtcMs);
        expect(e.localMs).toBe(e.utcMs - r.dayStartUtcMs);
        if (i > 0) {
          expect(e.utcMs).toBeGreaterThanOrEqual(list[i - 1].utcMs);
          expect(e.index).toBe((list[i - 1].index + 1) % count);
        }
      });
    }
    expect(r.signs[0].name).toBe('Leo');
    expect(r.signs[0].lord).toBe('Sun');
  });

  it('has the ascendant on the near side 1 ms before an entry and on the far side 1 ms after it', () => {
    const r = calculateLagnaTransit(base);
    const civilDate = { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 };
    for (const e of [...r.signs.slice(0, 4), ...r.stars.slice(0, 4)]) {
      const isSign = r.signs.includes(e);
      const span = isSign ? 30 : 40 / 3;
      const asc = (t: number): number => ascendantStateAt(t, KL, { ayanamsa: 'kp_new', civilDate }).siderealAscendantDeg;
      const boundary = e.index * span;
      expect(wrapDiff(asc(e.utcMs - 1), boundary)).toBeLessThan(0);
      expect(wrapDiff(asc(e.utcMs + 1), boundary)).toBeGreaterThan(0);
    }
  });

  it('reports an entry in the first minutes of the day twice (the 13th sign) when the boundary recurs a sidereal day later', () => {
    // Find the day on which Leo is entered within 235 s after local midnight: scan nearby days.
    let found = 0;
    for (let day = 1; day <= 28 && !found; day++) {
      const r = calculateLagnaTransit({ ...base, day });
      if (r.signs.length === 13 || r.stars.length === 28) found = day;
    }
    expect(found).toBeGreaterThan(0);
    const r = calculateLagnaTransit({ ...base, day: found });
    const twice = r.signs.length === 13 ? r.signs : r.stars;
    const first = twice[0];
    const last = twice[twice.length - 1];
    expect(first.index).toBe(last.index);
    // 86164.0905 s apart.
    expect(Math.abs(last.utcMs - first.utcMs - 86_164_090.5)).toBeLessThan(5_000);
  });

  it('the sampled method (the polar fallback) agrees with the inversion to 1 ms at non-polar latitudes', () => {
    const r = calculateLagnaTransit({ ...base, latitude: 51.5, longitude: -0.1, utcOffsetHours: 0 });
    const hits = sampledAscendantCrossings({
      startMs: r.dayStartUtcMs,
      endMs: r.dayEndUtcMs,
      place: { latitude: 51.5, longitude: -0.1 },
      ayanamsa: 'kp_new',
      civilDate: { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 },
      spanDeg: 30,
      count: 12,
    })
      .map((h) => ({ index: h.index, ms: Math.round(h.ms) }))
      .filter((h) => h.ms >= r.dayStartUtcMs && h.ms < r.dayEndUtcMs)
      .sort((a, b) => a.ms - b.ms);
    expect(hits.length).toBe(r.signs.length);
    hits.forEach((h, i) => {
      expect(h.index).toBe(r.signs[i].index);
      expect(Math.abs(h.ms - r.signs[i].utcMs)).toBeLessThanOrEqual(1);
    });
  });

  it('inside the polar circle: a polar_fallback warning and the sampled method; at 66.5 N it is still the inversion', () => {
    const polar = calculateLagnaTransit({ ...base, latitude: 69.65, longitude: 18.96, utcOffsetHours: 1 });
    expect(polar.method).toBe('sampled');
    expect(polar.warnings.map((w) => w.code)).toEqual(['polar_fallback']);
    expect(polar.signs.length).toBeLessThan(100); // the forward-arc assumption of KP-Qt gave 190,464 here
    const edge = calculateLagnaTransit({ ...base, latitude: 66.5, longitude: 25, utcOffsetHours: 2 });
    expect(edge.method).toBe('inversion');
    expect(edge.warnings).toEqual([]);
  });

  it('at exactly 90 N or 90 S nothing throws: empty tables and a warning that says so', () => {
    for (const latitude of [90, -90]) {
      const r = calculateLagnaTransit({ ...base, latitude });
      expect(r.method).toBe('sampled');
      expect(r.signs).toEqual([]);
      expect(r.stars).toEqual([]);
      expect(r.warnings.map((w) => w.code)).toEqual(['polar_fallback']);
      expect(r.warnings[0].message).toMatch(/the table is empty/);
      expect(r.warnings[0].message).toMatch(/KP-Qt gives no table here/);
    }
    // A polar latitude that is not the pole does not claim an empty table.
    const tromso = calculateLagnaTransit({ ...base, latitude: 69.65, longitude: 18.96, utcOffsetHours: 1 });
    expect(tromso.warnings[0].message).not.toMatch(/table is empty/);
  });

  it('rejects input that is not a day or a place', () => {
    expect(() => calculateLagnaTransit({ ...base, month: 2, day: 30 })).toThrow(RangeError);
    expect(() => calculateLagnaTransit({ ...base, day: 1.5 })).toThrow(RangeError);
    expect(() => calculateLagnaTransit({ ...base, latitude: 91 })).toThrow(RangeError);
    expect(() => calculateLagnaTransit({ ...base, longitude: Number.NaN })).toThrow(RangeError);
    expect(() => calculateLagnaTransit({ ...base, ayanamsa: 'lahiri2' as AyanamsaMode })).toThrow();
  });
});

describe('calculateTransitionInfo', () => {
  const base: TransitionInfoInput = {
    body: 'Moon',
    ayanamsa: 'kp_new',
    year: 2026,
    month: 11,
    day: 21,
    hour: 12,
    minute: 50,
    second: 52,
    ...KL,
    durationSeconds: 900,
  };

  /** Dense oracle: walk the window in `stepMs` steps, listing the intervals in which the shown stack changed. */
  function denseChanges(input: TransitionInfoInput, stepMs: number): { start: number; end: number; stack: ReturnType<typeof lordStackOf> }[] {
    const depth = input.includeSsss ? 4 : 3;
    const civilDate = { year: input.year, month: input.month, day: input.day, hour: input.hour, minute: input.minute, second: input.second };
    const f = makeSiderealLongitude(input.body, { ayanamsa: input.ayanamsa, civilDate }, KL);
    const startMs = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, input.second) - input.utcOffsetHours * 3_600_000;
    const endMs = startMs + input.durationSeconds * 1000;
    let prev = lordStackOf(lordPath(f(startMs)), depth);
    const out: { start: number; end: number; stack: ReturnType<typeof lordStackOf> }[] = [];
    for (let t = startMs + stepMs; t <= endMs + 1e-6; t += stepMs) {
      const s = lordStackOf(lordPath(f(t)), depth);
      if (!sameLordStack(s, prev)) {
        out.push({ start: t - stepMs, end: t, stack: s });
        prev = s;
      }
    }
    return out;
  }

  function expectRowsMatchDense(input: TransitionInfoInput, stepMs: number): number {
    const r = calculateTransitionInfo(input);
    const dense = denseChanges(input, stepMs);
    expect(r.rows.length - 1).toBe(dense.length);
    dense.forEach((d, i) => {
      const row = r.rows[i + 1];
      expect(row.utcMs).toBeGreaterThanOrEqual(d.start - 1);
      expect(row.utcMs).toBeLessThanOrEqual(d.end + 1);
      expect(sameLordStack(row, d.stack)).toBe(true);
    });
    return r.rows.length;
  }

  it('the first row is the stack at the window start, shown at the start second', () => {
    const r = calculateTransitionInfo({ ...base, durationSeconds: 60 });
    const f = makeSiderealLongitude('Moon', { ayanamsa: 'kp_new', civilDate: base }, KL);
    expect(r.rows[0].time).toBe('12:50:52');
    expect(r.rows[0].dayOffset).toBe(0);
    expect(r.rows[0].utcMs).toBe(Date.UTC(2026, 10, 21, 4, 50, 52));
    expect(sameLordStack(r.rows[0], lordStackOf(lordPath(f(r.rows[0].utcMs)), 3))).toBe(true);
    expect(r.levels).toEqual(['sign', 'star', 'sub', 'sub_sub', 'sub_sub_sub']);
    expect(r.method).toBe('events');
  });

  it('matches dense sampling for the Moon (50 ms steps over 15 min), with and without the fourth sub level', () => {
    expect(expectRowsMatchDense({ ...base, includeSsss: false }, 50)).toBeGreaterThan(3);
    expect(expectRowsMatchDense({ ...base, includeSsss: true }, 50)).toBeGreaterThan(20);
  });

  it('matches dense sampling for the ascendant (10 ms steps over 3 min) and for a 24 h Sun window (1 s steps)', () => {
    expect(expectRowsMatchDense({ ...base, body: 'Asc', durationSeconds: 180 }, 10)).toBeGreaterThan(10);
    expect(expectRowsMatchDense({ ...base, body: 'Sun', hour: 0, minute: 0, second: 0, durationSeconds: 86_400 }, 1000)).toBeGreaterThan(30);
  });

  it('matches dense sampling around retrograde stations and for the always-retrograde nodes (24 h, 2 s steps)', () => {
    // Station dates found by scanning the same longitude function (rate sign change), 2026-27.
    const cases: Array<[TransitBody, number, number, number]> = [
      ['Mercury', 2026, 10, 24],
      ['Mercury', 2026, 11, 13],
      ['Venus', 2026, 11, 14],
      ['Mars', 2027, 1, 10],
      ['Rahu', 2026, 11, 21],
      ['Ketu', 2026, 11, 21],
    ];
    for (const [body, year, month, day] of cases) {
      expectRowsMatchDense({ ...base, body, year, month, day, hour: 0, minute: 0, second: 0, durationSeconds: 86_400, includeSsss: true }, 2000);
    }
  });

  it('Rahu and Ketu move backwards: the star index never increases along the table', () => {
    const r = calculateTransitionInfo({ ...base, body: 'Rahu', hour: 0, minute: 0, second: 0, durationSeconds: 86_400, includeSsss: true });
    expect(r.rows.length).toBeGreaterThan(5);
    const f = makeSiderealLongitude('Rahu', { ayanamsa: 'kp_new' });
    let prev = f(r.rows[0].utcMs);
    for (const row of r.rows.slice(1)) {
      const lon = f(row.utcMs);
      expect(wrapDiff(lon, prev)).toBeLessThan(0);
      prev = lon;
    }
  });

  it('Saturn near its station has no change in a day', () => {
    const r = calculateTransitionInfo({ ...base, body: 'Saturn', year: 2026, month: 12, day: 11, hour: 0, minute: 0, second: 0, durationSeconds: 86_400 });
    expect(r.rows).toHaveLength(1);
    expect(r.evaluations).toBeLessThan(400);
  });

  it('times do not decrease, every consecutive pair differs in a shown lord, and a day offset carries past midnight', () => {
    const r = calculateTransitionInfo({ ...base, hour: 23, minute: 59, second: 0, durationSeconds: 3600, body: 'Moon', includeSsss: true });
    expect(r.rows.some((row) => row.dayOffset === 1)).toBe(true);
    r.rows.forEach((row, i) => {
      if (i === 0) return;
      expect(row.localSecond).toBeGreaterThanOrEqual(r.rows[i - 1].localSecond);
      expect(row.localSecond).toBeLessThanOrEqual(23 * 3600 + 59 * 60 + 3600);
      expect(sameLordStack(row, r.rows[i - 1])).toBe(false);
      expect(row.time).toBe(formatClock(row.localSecond));
      expect(row.dayOffset).toBe(Math.floor(row.localSecond / 86_400));
      // The shown second is the ceiling of the exact instant; `utcMs` is that instant rounded to the millisecond,
      // so its own ceiling is the same second or, within half a millisecond of a whole second, one earlier.
      const fromRounded = ceilLocalSecond(row.utcMs, Date.UTC(2026, 10, 21) - 8 * 3_600_000);
      expect(row.localSecond - fromRounded).toBeGreaterThanOrEqual(0);
      expect(row.localSecond - fromRounded).toBeLessThanOrEqual(1);
    });
  });

  it('refuses more than 2000 rows, naming the remedy, and returns no partial table', () => {
    expect(TRANSITION_MAX_ROWS).toBe(2000);
    expect(() => calculateTransitionInfo({ ...base, body: 'Asc', durationSeconds: 3600, includeSsss: true })).toThrow(/more than 2000 rows.*(Shorten|lower)/s);
    expect(() => calculateTransitionInfo({ ...base, body: 'Moon', durationSeconds: 86_400, includeSsss: true })).toThrow(RangeError);
    // Just under the cap works: the Asc at the third sub-sub level for about 2 hours.
    const ok = calculateTransitionInfo({ ...base, body: 'Asc', durationSeconds: 7200 });
    expect(ok.rows.length).toBeGreaterThan(1000);
    expect(ok.rows.length).toBeLessThanOrEqual(TRANSITION_MAX_ROWS);
    expect(ok.evaluations).toBeLessThan(TRANSITION_MAX_EVALS);
  });

  it('inside the polar circle only the ascendant gets the polar_fallback warning and the sampled method', () => {
    const polar = { ...base, latitude: 69.65, longitude: 18.96, utcOffsetHours: 1, durationSeconds: 120 };
    const asc = calculateTransitionInfo({ ...polar, body: 'Asc' });
    expect(asc.method).toBe('sampled');
    expect(asc.warnings.map((w) => w.code)).toEqual(['polar_fallback']);
    const moon = calculateTransitionInfo({ ...polar, body: 'Moon' });
    expect(moon.method).toBe('events');
    expect(moon.warnings).toEqual([]);
    // 66.5 N is not polar.
    expect(calculateTransitionInfo({ ...base, body: 'Asc', latitude: 66.5, longitude: 25, utcOffsetHours: 2, durationSeconds: 60 }).warnings).toEqual([]);
  });

  it('the Pisces / Aries ingress (Revati to Ashwini, 360 to 0) is one row from Mercury star lord to Ketu', () => {
    const lagna = calculateLagnaTransit({ year: 2026, month: 11, day: 21, ...KL, ayanamsa: 'kp_new' });
    const aries = lagna.signs.find((e) => e.index === 0);
    expect(aries).toBeDefined();
    const startSecond = Math.floor((aries!.utcMs - lagna.dayStartUtcMs) / 1000) - 5;
    const r = calculateTransitionInfo({
      ...base,
      body: 'Asc',
      hour: Math.floor(startSecond / 3600),
      minute: Math.floor(startSecond / 60) % 60,
      second: startSecond % 60,
      durationSeconds: 10,
    });
    const crossing = r.rows.find((row) => row.signLord === 'Mars' && row.starLord === 'Ketu');
    const before = r.rows.filter((row) => row.starLord === 'Mercury' && row.signLord === 'Jupiter');
    expect(before.length).toBeGreaterThan(0);
    expect(crossing).toBeDefined();
    expect(Math.abs(crossing!.utcMs - aries!.utcMs)).toBeLessThanOrEqual(1);
  });

  it('a window that starts exactly on a cell edge shows the cell the body is in at the start and then the next', () => {
    const base2 = { ...base, body: 'Asc' as const, durationSeconds: 120 };
    const first = calculateTransitionInfo(base2);
    // Re-start the window at the second of the 3rd change: the first row of the new table is that change's stack.
    const row = first.rows[3];
    const sec = row.localSecond;
    const again = calculateTransitionInfo({ ...base2, hour: Math.floor(sec / 3600), minute: Math.floor(sec / 60) % 60, second: sec % 60 });
    expect(again.rows[0].time).toBe(row.time);
    expect(sameLordStack(again.rows[0], row)).toBe(true);
  });

  it('the cap message offers includeSsss only when it was set', () => {
    const without = () => calculateTransitionInfo({ ...base, body: 'Asc', durationSeconds: 86_400 });
    expect(without).toThrow(/Shorten the window/);
    expect(without).not.toThrow(/includeSsss/);
    expect(() => calculateTransitionInfo({ ...base, body: 'Asc', durationSeconds: 3600, includeSsss: true })).toThrow(/omit includeSsss/);
  });

  it('at the pole the ascendant table is its first row, with the polar warning saying so', () => {
    const r = calculateTransitionInfo({ ...base, body: 'Asc', latitude: 90, durationSeconds: 600 });
    expect(r.method).toBe('sampled');
    expect(r.rows).toHaveLength(1);
    expect(r.warnings[0].message).toMatch(/only its first row/);
  });

  it('rejects input that is not a window', () => {
    expect(() => calculateTransitionInfo({ ...base, durationSeconds: 0 })).toThrow(RangeError);
    expect(() => calculateTransitionInfo({ ...base, durationSeconds: 86_401 })).toThrow(RangeError);
    expect(() => calculateTransitionInfo({ ...base, durationSeconds: 1.5 })).toThrow(RangeError);
    expect(() => calculateTransitionInfo({ ...base, hour: 24 })).toThrow(RangeError);
    expect(() => calculateTransitionInfo({ ...base, second: 1.5 })).toThrow(RangeError);
    expect(() => calculateTransitionInfo({ ...base, month: 2, day: 30 })).toThrow(RangeError);
    expect(() => calculateTransitionInfo({ ...base, ayanamsa: 'lahiri2' as AyanamsaMode })).toThrow();
  });
});

describe('date-based ayanamsa modes are frozen at the window start', () => {
  it('a Moon window across local New Year with kp_straight_line has no step at midnight', () => {
    const input: TransitionInfoInput = {
      body: 'Moon',
      ayanamsa: 'kp_straight_line',
      year: 2025,
      month: 12,
      day: 31,
      hour: 23,
      minute: 0,
      second: 0,
      ...KL,
      durationSeconds: 7200,
      includeSsss: true,
    };
    const frozen = calculateTransitionInfo(input);
    const startMs = Date.UTC(2025, 11, 31, 23, 0, 0) - 8 * 3_600_000;
    const f = makeSiderealLongitude('Moon', { ayanamsa: 'kp_straight_line', civilDate: input }, KL);
    // Every row's stack is the stack of the frozen longitude at that instant (and not the unfrozen one).
    for (const row of frozen.rows.slice(1)) {
      expect(sameLordStack(row, lordStackOf(lordPath(f(row.utcMs + 1)), 4))).toBe(true);
      expect(sameLordStack(row, lordStackOf(lordPath(f(row.utcMs - 1)), 4))).toBe(false);
    }
    // After the New Year the unfrozen formula would be about 50 arcsec (100 s of Moon) away.
    const unfrozen = makeSiderealLongitude('Moon', { ayanamsa: 'kp_straight_line', civilDate: { year: 2026, month: 1, day: 1, hour: 0, minute: 30, second: 0 } }, KL);
    const t = startMs + 5000_000;
    expect(Math.abs(wrapDiff(unfrozen(t), f(t)))).toBeGreaterThan(0.005);
  });
});
