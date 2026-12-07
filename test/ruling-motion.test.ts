/**
 * Ruling-planet motion: unit tests (work package rulings-motion-live, #147).
 *
 * Every expected value has its source:
 *  - "parity": `calculateChart` (and `calculateEphemeris`) at the same instant, place and ayanamsa. The sampler is a
 *    rebuild of those functions from exported primitives, so the bound is exact equality; 1e-9 degrees is the
 *    stated bound (measured maximum difference: 0).
 *  - "brute force": a second-by-second oracle written here from the definition (lords of
 *    `getPositionLords(longitude)` at every whole second, taken from `calculateEphemeris` and
 *    `calculatePlacidusCusps`, not from the sampler or the walk). Every change found must lie in the one second
 *    where the oracle sees the lord differ, with the same `from` and `to`, and the oracle must see no other.
 *  - "half-open": `calculateRulingPlanetsAt` (i.e. `calculateChart`) at c - 1 ms and at c.
 *  - "day lord": `calculateDayLord`, the function the chart uses; sunrise tolerance 1 s because the forward and the
 *    backward `SearchRiseSet` searches are 0.1 s accurate (the 60 s tolerance of `ruling-planets.test.ts` is
 *    against Swiss Ephemeris and is not needed against itself).
 *  - New Year step: KP-Qt `kpAyanamsa.cpp` formulas as `ayanamsa-defs.ts` has them; kp_straight_line steps by
 *    exactly 50.2388475 arcsec per year (KP-Qt `kRate`), kp_ayanamsa by the leap-year artefact of `kpFracYear`
 *    (evaluated here from `meanAyanamsaKpAyanamsa` at the two civil dates).
 * No tolerance here is looser than the measured error plus the stated margin.
 */
import { describe, expect, it } from 'vitest';
import {
  calculateChart,
  calculateDayLord,
  calculateEphemeris,
  calculateObliquity,
  calculatePlacidusCusps,
  calculateRulingMotionChanges,
  calculateRulingMotionSteps,
  calculateRulingPlanetsAt,
  calculateSiderealTime,
  estimateRulingMotionCrossings,
  getPositionLords,
  PolarLatitudeError,
  RulingMotionLimitError,
  RulingMotionLimits,
} from '../src/engine/index.js';
import type {
  ChartCalculationOptions,
  KPPlanetLord,
  KPPositionLords,
  RulingMotionBody,
  RulingMotionLevel,
  RulingMotionPlace,
  RulingMotionResult,
} from '../src/engine/index.js';
import { AYANAMSA_MODES, meanAyanamsaKpAyanamsa } from '../src/engine/ayanamsa-defs.js';
import type { AyanamsaMode } from '../src/engine/types.js';
import { utcOffsetChangesBetween, utcOffsetSecondsAt } from '../src/core/utc-offset.js';
import app from '../src/index.js';
import { handleRulingPlanetsRequest, parseRulingMotionInstant } from '../src/core/ruling-motion-request.js';

const LEVELS: RulingMotionLevel[] = ['sign', 'star', 'sub', 'sub_sub'];
const LORD_KEY: Record<RulingMotionLevel, 'signLord' | 'starLord' | 'subLord' | 'subSubLord'> = {
  sign: 'signLord',
  star: 'starLord',
  sub: 'subLord',
  sub_sub: 'subSubLord',
};

const opts = (ayanamsa: AyanamsaMode): ChartCalculationOptions => ({
  ayanamsa,
  nodeAgentRuleSet: 'none', // TODO(#23): ENGINE_CONFIG's interim value, not a decision
  rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord', // TODO(#24): same
});

const fixed = (latitude: number, longitude: number, hours: number): RulingMotionPlace => ({
  latitude,
  longitude,
  utcOffsetSecondsAt: () => Math.round(hours * 3600),
});
const iana = (latitude: number, longitude: number, tz: string): RulingMotionPlace => ({
  latitude,
  longitude,
  utcOffsetSecondsAt: (ms) => utcOffsetSecondsAt(tz, ms),
  utcOffsetChangesBetween: (a, b) => utcOffsetChangesBetween(tz, a, b),
});

const KL = fixed(3.139, 101.6869, 8);
const SYDNEY = fixed(-33.8688, 151.2093, 10); // 2005-06-03: AEST, no daylight saving
const NEW_YORK = iana(40.7128, -74.006, 'America/New_York');
const OSLO = fixed(59.9139, 10.7522, 1);
const TROMSO = fixed(69.6492, 18.9553, 1);

const T = (s: string): number => Date.parse(s);

/** The chart at an instant, built the way a route builds it: the local civil fields and the offset. */
function chartAt(place: RulingMotionPlace, ms: number, ayanamsa: AyanamsaMode) {
  const off = place.utcOffsetSecondsAt(ms);
  const d = new Date(ms + off * 1000);
  return calculateChart(
    {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds() + d.getUTCMilliseconds() / 1000,
      utcOffsetHours: off / 3600,
      latitude: place.latitude,
      longitude: place.longitude,
    },
    opts(ayanamsa)
  );
}

function changesIn(r: RulingMotionResult, body: string) {
  return r.rows.flatMap((row) => (row.changed ?? []).filter((c) => c.body === body).map((c) => ({ ms: Date.parse(row.instantUtc), ...c })));
}

// ---------------------------------------------------------------------------
describe('utc-offset: the IANA offset at a UTC instant', () => {
  it('America/New_York: -5 h in January, -4 h in July, from the zone rules', () => {
    expect(utcOffsetSecondsAt('America/New_York', T('2026-01-15T12:00:00Z'))).toBe(-5 * 3600);
    expect(utcOffsetSecondsAt('America/New_York', T('2026-07-15T12:00:00Z'))).toBe(-4 * 3600);
  });

  it('changes at the second the rules say: 2026-03-08 07:00:00Z (spring forward), 2026-11-01 06:00:00Z (fall back)', () => {
    // US rule: second Sunday of March 02:00 EST = 07:00Z; first Sunday of November 02:00 EDT = 06:00Z.
    const changes = utcOffsetChangesBetween('America/New_York', T('2026-01-01T00:00:00Z'), T('2027-01-01T00:00:00Z'));
    expect(changes.map((c) => new Date(c).toISOString())).toEqual(['2026-03-08T07:00:00.000Z', '2026-11-01T06:00:00.000Z']);
    expect(utcOffsetSecondsAt('America/New_York', T('2026-03-08T06:59:59Z'))).toBe(-5 * 3600);
    expect(utcOffsetSecondsAt('America/New_York', T('2026-03-08T07:00:00Z'))).toBe(-4 * 3600);
  });

  it('a zone without clock changes has none; an unknown zone is an error, not UTC', () => {
    expect(utcOffsetChangesBetween('Asia/Kolkata', T('2026-01-01T00:00:00Z'), T('2027-01-01T00:00:00Z'))).toEqual([]);
    expect(utcOffsetSecondsAt('Asia/Kolkata', T('2026-06-01T00:00:00Z'))).toBe(19800);
    expect(() => utcOffsetSecondsAt('Not/AZone', 0)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
describe('parity with calculateChart (the sampler is a rebuild from exported primitives)', () => {
  const cases: Array<{ name: string; place: RulingMotionPlace; start: number }> = [
    { name: 'Kuala Lumpur 1992-03-11 (fixed +8)', place: KL, start: T('1992-03-10T22:00:00Z') },
    { name: 'Sydney 2005-06-03 (fixed +10)', place: SYDNEY, start: T('2005-06-02T14:00:00Z') },
    { name: 'New York 2026-06-15 (IANA)', place: NEW_YORK, start: T('2026-06-15T10:00:00Z') },
  ];
  for (const mode of AYANAMSA_MODES) {
    for (const c of cases) {
      it(`${mode}, ${c.name}: Lagna and Moon longitude, lords, day lord and ruling list equal the chart`, () => {
        const r = calculateRulingMotionSteps({ startMs: c.start, endMs: c.start + 6 * 3600e3, stepSeconds: 3600 }, c.place, opts(mode));
        expect(r.rows).toHaveLength(7);
        for (const row of r.rows) {
          const chart = chartAt(c.place, Date.parse(row.instantUtc), mode);
          const moon = chart.planets!.find((p) => p.name === 'Moon')!;
          expect(Math.abs(row.moon.longitudeDeg - moon.longitude)).toBeLessThanOrEqual(1e-9);
          expect(Math.abs(row.lagna!.longitudeDeg - chart.cusps[0].longitude)).toBeLessThanOrEqual(1e-9);
          for (const level of LEVELS) {
            expect(row.moon[LORD_KEY[level]]).toBe(moon[LORD_KEY[level]]);
            expect(row.lagna![LORD_KEY[level]]).toBe(chart.cusps[0][LORD_KEY[level]]);
          }
          expect(row.rulingPlanetsList).toEqual(chart.rulingPlanets!.rulingPlanetsList);
          expect(row.dayLord).toBe(chart.rulingPlanets!.dayLord);
          expect(row.sunriseUtc).toBe(chart.rulingPlanets!.sunriseUtc);
        }
      });
    }
  }

  it('across local New Year (kp_straight_line, kp_ayanamsa), second by second, including DST-zone New York', () => {
    for (const mode of ['kp_straight_line', 'kp_ayanamsa'] as const) {
      for (const [place, newYear] of [
        [KL, T('2027-12-31T16:00:00Z')],
        [NEW_YORK, T('2028-01-01T05:00:00Z')],
      ] as const) {
        const r = calculateRulingMotionSteps({ startMs: newYear - 3000, endMs: newYear + 3000, stepSeconds: 1 }, place, opts(mode));
        for (const row of r.rows) {
          const chart = chartAt(place, Date.parse(row.instantUtc), mode);
          const moon = chart.planets!.find((p) => p.name === 'Moon')!;
          expect(Math.abs(row.moon.longitudeDeg - moon.longitude)).toBeLessThanOrEqual(1e-9);
          expect(Math.abs(row.lagna!.longitudeDeg - chart.cusps[0].longitude)).toBeLessThanOrEqual(1e-9);
        }
      }
    }
  });

  it('calculateRulingPlanetsAt: rulingPlanets deep-equals calculateChart(...).rulingPlanets, at whole and fractional seconds', () => {
    for (const ms of [T('1992-03-10T22:00:00Z'), T('1992-03-10T23:30:12.345Z'), T('1992-03-11T00:00:00.001Z')]) {
      const at = calculateRulingPlanetsAt(new Date(ms), KL, opts('kp_old'));
      const chart = chartAt(KL, ms, 'kp_old');
      expect(at.rulingPlanets).toEqual(chart.rulingPlanets);
      expect(at.lagna.longitudeDeg).toBe(chart.cusps[0].longitude);
      expect(at.moon.longitudeDeg).toBe(chart.planets!.find((p) => p.name === 'Moon')!.longitude);
      expect(at.localTime).toBe(ms === T('1992-03-10T22:00:00Z') ? '1992-03-11T06:00:00.000+08:00' : at.localTime);
    }
  });

  it('IANA offset at the instant: New York either side of spring-forward is the chart of the right civil time', () => {
    const before = calculateRulingPlanetsAt(new Date(T('2026-03-08T06:59:59Z')), NEW_YORK, opts('kp_new'));
    const after = calculateRulingPlanetsAt(new Date(T('2026-03-08T07:00:00Z')), NEW_YORK, opts('kp_new'));
    expect(before.utcOffsetSeconds).toBe(-5 * 3600);
    expect(after.utcOffsetSeconds).toBe(-4 * 3600);
    expect(before.localTime).toBe('2026-03-08T01:59:59.000-05:00');
    expect(after.localTime).toBe('2026-03-08T03:00:00.000-04:00');
    expect(after.rulingPlanets).toEqual(chartAt(NEW_YORK, T('2026-03-08T07:00:00Z'), 'kp_new').rulingPlanets);
  });
});

// ---------------------------------------------------------------------------
describe('brute force: a 1 s oracle over 3 h windows finds exactly the same changes', () => {
  /** Lords of the Lagna and Moon at every whole second of [start, start + seconds], from the definition. */
  function oracle(place: RulingMotionPlace, ayanamsa: AyanamsaMode, start: number, seconds: number) {
    const moon: KPPositionLords[] = [];
    const lagna: KPPositionLords[] = [];
    for (let k = 0; k <= seconds; k++) {
      const ms = start + k * 1000;
      const eph = calculateEphemeris(new Date(ms), { ayanamsa });
      moon.push(getPositionLords(eph.planets.find((p) => p.name === 'Moon')!.siderealLongitude));
      const obl = calculateObliquity(eph.julianDayUt, eph.nutationInObliquityDeg);
      const st = calculateSiderealTime(eph.julianDayUt, place.longitude, eph.nutationInLongitudeDeg, obl.trueObliquity);
      lagna.push(getPositionLords(calculatePlacidusCusps(st.armc, place.latitude, obl.trueObliquity, eph.trueAyanamsaDeg).ascendantSidereal));
    }
    return { moon, lagna };
  }

  function compare(r: RulingMotionResult, body: RulingMotionBody, lords: KPPositionLords[], start: number) {
    const expected: string[] = [];
    for (let k = 1; k < lords.length; k++) {
      for (const level of LEVELS) {
        const a = lords[k - 1][LORD_KEY[level]];
        const b = lords[k][LORD_KEY[level]];
        if (a !== b) expected.push(`${k} ${level} ${a}>${b}`);
      }
    }
    const found = changesIn(r, body).map((c) => `${Math.ceil((c.ms - start) / 1000)} ${c.level} ${c.from}>${c.to}`);
    expect(found.sort()).toEqual(expected.sort());
    return expected.length;
  }

  it('Kuala Lumpur, kp_new, 3 h: Lagna and Moon, all four levels (also exactly one change per oracle second)', () => {
    const start = T('1992-03-10T22:00:00Z');
    const seconds = 3 * 3600;
    const { moon, lagna } = oracle(KL, 'kp_new', start, seconds);
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + seconds * 1000, levels: LEVELS, bodies: ['lagna', 'moon'] }, KL, opts('kp_new'));
    const nMoon = compare(r, 'moon', moon, start);
    const nLagna = compare(r, 'lagna', lagna, start);
    expect(nMoon).toBeGreaterThanOrEqual(5); // non-vacuous: a Moon moves 1.6 deg in 3 h (measured: 8 lord changes)
    expect(nLagna).toBeGreaterThan(200); // the Lagna moves 45 deg in 3 h
  }, 120_000);

  it('Sydney, lahiri (a KP-Qt table mode), 1 h', () => {
    const start = T('2005-06-02T14:00:00Z');
    const { moon, lagna } = oracle(SYDNEY, 'lahiri', start, 3600);
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 3600e3, levels: LEVELS, bodies: ['lagna', 'moon'] }, SYDNEY, opts('lahiri'));
    compare(r, 'moon', moon, start);
    expect(compare(r, 'lagna', lagna, start)).toBeGreaterThan(50);
  }, 120_000);

  it('a single level or a single body walks only its own boundaries', () => {
    const start = T('1992-03-10T22:00:00Z');
    const { moon } = oracle(KL, 'kp_new', start, 3600);
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 3600e3, levels: ['sub'], bodies: ['moon'] }, KL, opts('kp_new'));
    const found = changesIn(r, 'moon');
    expect(found.every((c) => c.level === 'sub')).toBe(true);
    expect(changesIn(r, 'lagna')).toHaveLength(0);
    const expected = [];
    for (let k = 1; k < moon.length; k++) if (moon[k - 1].subLord !== moon[k].subLord) expected.push(k);
    expect(found.map((c) => Math.ceil((c.ms - start) / 1000))).toEqual(expected);
  }, 60_000);
});

// ---------------------------------------------------------------------------
describe('half-open [change, next), additivity and steps against the changes timeline', () => {
  const start = T('1992-03-10T22:00:00Z');

  it('the first millisecond of a new segment: at c - 1 ms the old lord, at c the new one, per calculateChart', () => {
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 1800e3, levels: LEVELS, bodies: ['lagna', 'moon'] }, KL, opts('kp_old'));
    const found = r.rows.flatMap((row) => (row.changed ?? []).map((c) => ({ ms: Date.parse(row.instantUtc), ...c })));
    expect(found.length).toBeGreaterThan(40);
    for (const c of found) {
      if (c.body !== 'lagna' && c.body !== 'moon') continue;
      const before = calculateRulingPlanetsAt(new Date(c.ms - 1), KL, opts('kp_old'));
      const at = calculateRulingPlanetsAt(new Date(c.ms), KL, opts('kp_old'));
      const key = LORD_KEY[c.level!];
      expect(before[c.body][key]).toBe(c.from);
      expect(at[c.body][key]).toBe(c.to);
    }
  }, 60_000);

  it('sign level over a full sidereal day at Kuala Lumpur: 360-degree wrap Pisces to Aries included, each change half-open per calculateChart', () => {
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 25 * 3600e3, levels: ['sign'], bodies: ['lagna'] }, KL, opts('kp_old'));
    const signs = changesIn(r, 'lagna');
    // 25 h of Lagna motion is 376 degrees: 12 or 13 sign boundaries, minus Capricorn/Aquarius (Saturn to Saturn).
    expect(signs.length).toBeGreaterThanOrEqual(11);
    expect(signs.some((c) => c.from === 'Jupiter' && c.to === 'Mars')).toBe(true); // Pisces -> Aries
    expect(signs.every((c) => c.from !== c.to)).toBe(true);
    for (const c of signs) {
      expect(calculateRulingPlanetsAt(new Date(c.ms - 1), KL, opts('kp_old')).lagna.signLord).toBe(c.from);
      expect(calculateRulingPlanetsAt(new Date(c.ms), KL, opts('kp_old')).lagna.signLord).toBe(c.to);
    }
  });

  it('#152: the Lagna sign change at 270 degrees (Jupiter to Saturn) is at 03:45:20.027 +08:00 whatever other levels are requested', () => {
    // Source: KP-Qt @443649f tests/kp-golden/rulingref.json (pyswisseph, SIDM_KRISHNAMURTI): 03:45 asc 269.920100 Jupiter,
    // 03:46 asc 270.159537 Saturn; the instant is the issue's measured value. The Rahu sub 269.22 to 271.22 straddles the
    // sign edge, so a walk that bisected only the finest level's segment end reported 03:45:46.477, 03:50:25.817 or 04:26:29.832.
    const expectedMs = T('1992-03-10T19:45:20.027Z');
    const from = T('1992-03-10T16:00:00Z'); // 1992-03-11T00:00+08:00
    for (const levels of [['sign'], ['sign', 'star', 'sub'], ['sign', 'sub_sub'], LEVELS] as RulingMotionLevel[][]) {
      const r = calculateRulingMotionChanges({ startMs: from, endMs: from + 5 * 3600e3, levels, bodies: ['lagna'] }, KL, opts('kp_old'));
      const change = changesIn(r, 'lagna').find((c) => c.level === 'sign' && c.from === 'Jupiter' && c.to === 'Saturn');
      expect(change, levels.join(',')).toBeDefined();
      expect(Math.abs(change!.ms - expectedMs), levels.join(',')).toBeLessThanOrEqual(1);
    }
  });

  it('level-subset invariance: a change found with one level is found at the same millisecond, from and to, in the four-level run (Lagna 0.3 d, Moon 20 d)', () => {
    for (const [body, days] of [['lagna', 0.3], ['moon', 20]] as const) {
      const a = T('1992-03-10T22:00:00Z');
      const full = calculateRulingMotionChanges({ startMs: a, endMs: a + days * 86400e3, levels: LEVELS, bodies: [body] }, KL, opts('kp_new'));
      const fullKeys = new Set(changesIn(full, body).map((c) => `${c.ms} ${c.level} ${c.from}>${c.to}`));
      for (const level of LEVELS) {
        const single = calculateRulingMotionChanges({ startMs: a, endMs: a + days * 86400e3, levels: [level], bodies: [body] }, KL, opts('kp_new'));
        const found = changesIn(single, body);
        expect(found.length, `${body} ${level}`).toBeGreaterThan(0);
        for (const c of found) expect(fullKeys.has(`${c.ms} ${c.level} ${c.from}>${c.to}`), `${body} ${level} ${JSON.stringify(c)}`).toBe(true);
        // and the other way: the full run holds no change at this level that the single-level run lacks
        const singleKeys = new Set(found.map((c) => `${c.ms} ${c.level} ${c.from}>${c.to}`));
        for (const k of fullKeys) if (k.split(' ')[1] === level) expect(singleKeys.has(k), `${body} ${level} ${k}`).toBe(true);
      }
    }
  }, 60_000);

  it('additivity: [a,m] + [m,b] = [a,b], for an arbitrary m and for an m that is exactly a change instant', () => {
    const a = start;
    const b = start + 2 * 3600e3;
    const opt = { levels: LEVELS, bodies: ['lagna', 'moon'] as RulingMotionBody[] };
    const whole = calculateRulingMotionChanges({ startMs: a, endMs: b, ...opt }, KL, opts('kp_new'));
    const wholeRows = whole.rows.map((x) => JSON.stringify([x.instantUtc, x.changed]));
    const onChange = Date.parse(whole.rows[40].instantUtc);
    for (const m of [a + 1234567, onChange]) {
      const left = calculateRulingMotionChanges({ startMs: a, endMs: m, ...opt }, KL, opts('kp_new'));
      const right = calculateRulingMotionChanges({ startMs: m, endMs: b, ...opt }, KL, opts('kp_new'));
      expect([...left.rows, ...right.rows].map((x) => JSON.stringify([x.instantUtc, x.changed]))).toEqual(wholeRows);
      // The state at m is the state the right window starts from: the new lords if m is a change.
      expect(right.initial.moon).toEqual(calculateRulingPlanetsAt(new Date(m), KL, opts('kp_new')).moon);
    }
  }, 60_000);

  it('steps rows are the changes timeline applied to the initial state (both bodies, four levels, day lord)', () => {
    const end = start + 2 * 3600e3;
    const changes = calculateRulingMotionChanges({ startMs: start, endMs: end, levels: LEVELS, bodies: ['lagna', 'moon'] }, KL, opts('kp_new'));
    const steps = calculateRulingMotionSteps({ startMs: start, endMs: end, stepSeconds: 45 }, KL, opts('kp_new'));
    const events = changes.rows.flatMap((row) => (row.changed ?? []).map((c) => ({ ms: Date.parse(row.instantUtc), ...c })));
    const state = {
      lagna: { ...changes.initial.lagna! },
      moon: { ...changes.initial.moon },
      dayLord: changes.initial.dayLord,
    };
    let next = 0;
    for (const row of steps.rows) {
      const ms = Date.parse(row.instantUtc);
      while (next < events.length && events[next].ms <= ms) {
        const e = events[next++];
        if (e.body === 'day_lord') state.dayLord = e.to as KPPlanetLord | null;
        else if (e.body === 'lagna' || e.body === 'moon') (state[e.body] as Record<string, unknown>)[LORD_KEY[e.level!]] = e.to;
      }
      for (const level of LEVELS) {
        expect(row.moon[LORD_KEY[level]]).toBe(state.moon[LORD_KEY[level]]);
        expect(row.lagna![LORD_KEY[level]]).toBe(state.lagna[LORD_KEY[level]]);
      }
      expect(row.dayLord).toBe(state.dayLord);
    }
    expect(steps.initial).toEqual(steps.rows[0]);
    expect(steps.rows).toHaveLength(2 * 3600 / 45 + 1);
  }, 60_000);

  it('ruling list change flag: derived, true only when the list differs from the previous row', () => {
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 3 * 3600e3, levels: ['sign', 'star', 'sub'], bodies: ['lagna', 'moon'] }, KL, opts('kp_new'));
    let previous = r.initial.rulingPlanetsList!.join(',');
    let flagged = 0;
    for (const row of r.rows) {
      const now = row.rulingPlanetsList!.join(',');
      expect(row.rulingPlanetsListChanged).toBe(now !== previous);
      if (row.rulingPlanetsListChanged) flagged++;
      previous = now;
    }
    expect(flagged).toBeGreaterThan(0);
    expect(flagged).toBeLessThan(r.rows.length); // sub-lord changes alone do not change the list
  });
});

// ---------------------------------------------------------------------------
describe('day lord changes', () => {
  it('Kuala Lumpur, 3 days: every day-lord change is a sunrise; calculateDayLord agrees 1 s either side and at midpoints', () => {
    const start = T('1992-03-09T00:00:00Z');
    const end = start + 3 * 86400e3;
    const r = calculateRulingMotionChanges({ startMs: start, endMs: end, levels: ['sign'], bodies: ['moon'] }, KL, opts('kp_new'));
    const days = changesIn(r, 'day_lord');
    expect(days).toHaveLength(3);
    const coords = { latitude: KL.latitude, longitude: KL.longitude, utcOffsetHours: 8 };
    for (const [i, d] of days.entries()) {
      expect(calculateDayLord(new Date(d.ms - 1000), coords).dayLord).toBe(d.from);
      const after = calculateDayLord(new Date(d.ms + 1000), coords);
      expect(after.dayLord).toBe(d.to);
      expect(Math.abs(Date.parse(after.sunriseUtc!) - d.ms)).toBeLessThanOrEqual(1000);
      const nextMs = i + 1 < days.length ? days[i + 1].ms : end;
      expect(calculateDayLord(new Date((d.ms + nextMs) / 2), coords).dayLord).toBe(d.to);
    }
    // Wednesday 1992-03-11: Mercury from its sunrise (KP-Qt fixture daylordref and the #36 case: 06:14 is still Tuesday's Mars).
    expect(days.some((d) => d.to === 'Mercury' && Math.abs(d.ms - T('1992-03-10T23:22:00Z')) < 120_000)).toBe(true);
    for (const row of r.rows) expect(row.dayLord).toBe(calculateDayLord(new Date(row.instantUtc), coords).dayLord);
  });

  it('Oslo around the midnight sun: day-lord changes follow calculateDayLord (every row, 1 s either side)', () => {
    const start = T('2026-05-10T00:00:00Z');
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 6 * 86400e3, levels: ['sign'], bodies: ['moon'] }, OSLO, opts('kp_new'));
    const coords = { latitude: OSLO.latitude, longitude: OSLO.longitude, utcOffsetHours: 1 };
    const days = changesIn(r, 'day_lord');
    expect(days).toHaveLength(6);
    for (const d of days) {
      expect(calculateDayLord(new Date(d.ms - 1000), coords).dayLord).toBe(d.from);
      expect(calculateDayLord(new Date(d.ms + 1000), coords).dayLord).toBe(d.to);
    }
  });

  it('Tromso into the polar night: the day lord becomes null 48 h after the last sunrise, with the status calculateDayLord gives', () => {
    const start = T('2026-11-15T00:00:00Z');
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 31 * 86400e3, levels: ['sign'], bodies: ['moon'] }, TROMSO, opts('kp_new'));
    const coords = { latitude: TROMSO.latitude, longitude: TROMSO.longitude, utcOffsetHours: 1 };
    const days = changesIn(r, 'day_lord');
    const toNull = days.filter((d) => d.to === null);
    expect(toNull).toHaveLength(1);
    const gap = toNull[0];
    const lastSunrise = Date.parse(calculateDayLord(new Date(gap.ms - 1000), coords).sunriseUtc!);
    expect(gap.ms - lastSunrise).toBeGreaterThan(48 * 3600e3 - 1000); // the look-back lets go of the sunrise 48 h later
    expect(gap.ms - lastSunrise).toBeLessThan(48 * 3600e3 + 1000);
    const row = r.rows.find((x) => Date.parse(x.instantUtc) === gap.ms)!;
    expect(row.dayLord).toBeNull();
    expect(row.sunriseUtc).toBeNull();
    expect(row.sunriseStatus).toBe(calculateDayLord(new Date(gap.ms), coords).sunriseStatus);
    expect(row.sunriseStatus).toBe('no_sunrise_polar_night');
    // Moon-only tracking at a polar latitude: no Lagna on the row, so no ruling list, and a warning says so.
    expect(row.lagna).toBeNull();
    expect(row.rulingPlanetsList).toBeNull();
    expect(r.warnings.map((w) => w.code)).toContain('lagna_unavailable_polar');
    expect(r.warnings.map((w) => w.code)).not.toContain('lagna_not_tracked'); // that one says the null Lagna is a sample
    expect(r.note).toMatch(/not the owner's decision \(#23, #24\)/);
    // No later change: the sun does not rise again in the window.
    expect(days.filter((d) => d.ms > gap.ms)).toHaveLength(0);
  });

  it('starting inside a gap: the initial state is null with a no_sunrise warning, and the first sunrise is the first change', () => {
    const start = T('2027-01-08T00:00:00Z'); // polar night at Tromso; the sun returns about 15 January
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 12 * 86400e3, levels: ['sign'], bodies: ['moon'] }, TROMSO, opts('kp_new'));
    expect(r.initial.dayLord).toBeNull();
    expect(r.initial.sunriseStatus).toBe('no_sunrise_polar_night');
    expect(r.warnings.map((w) => w.code)).toContain('no_sunrise');
    const days = changesIn(r, 'day_lord');
    expect(days.length).toBeGreaterThan(0);
    expect(days[0].from).toBeNull();
    expect(days[0].to).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('civil-clock steps at local New Year (kp_straight_line, kp_ayanamsa)', () => {
  const newYear = (y: number, place: RulingMotionPlace) => {
    // The first instant whose local civil year is y, by bisection on the place's own offset function.
    let lo = Date.UTC(y, 0, 1) - 30 * 3600e3;
    let hi = Date.UTC(y, 0, 1) + 30 * 3600e3;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (new Date(mid + place.utcOffsetSecondsAt(mid) * 1000).getUTCFullYear() >= y) hi = mid;
      else lo = mid;
    }
    return hi;
  };

  it('kp_straight_line steps by exactly 50.2388475 arcsec at local New Year (KP-Qt kRate), one ayanamsa_step row', () => {
    const t = newYear(2027, KL);
    expect(t).toBe(T('2026-12-31T16:00:00Z'));
    const r = calculateRulingMotionChanges({ startMs: t - 3600e3, endMs: t + 3600e3, levels: ['sign'], bodies: ['moon'] }, KL, opts('kp_straight_line'));
    const steps = changesIn(r, 'ayanamsa_step');
    expect(steps).toHaveLength(1);
    expect(steps[0].ms).toBe(t);
    // Measured |error| 1.3e-11 arcsec (floating point); bound 1e-8 arcsec.
    expect(Math.abs(((steps[0].to as number) - (steps[0].from as number)) * 3600 - 50.2388475)).toBeLessThan(1e-8);
    expect(r.warnings.map((w) => w.code)).toContain('ayanamsa_step');
  });

  it('kp_straight_line_adjusted and kp_new have no step, and no step row', () => {
    const t = newYear(2027, KL);
    for (const mode of ['kp_straight_line_adjusted', 'kp_new', 'lahiri'] as const) {
      const r = calculateRulingMotionChanges({ startMs: t - 3600e3, endMs: t + 3600e3, levels: ['sign'], bodies: ['moon'] }, KL, opts(mode));
      expect(changesIn(r, 'ayanamsa_step')).toHaveLength(0);
      expect(r.warnings.map((w) => w.code)).not.toContain('ayanamsa_step');
    }
  });

  it('kp_ayanamsa is NOT continuous at New Year across a leap year (spec discrepancy with the #147 plan): -0.1377 arcsec at 2028, none at 2027', () => {
    const civil = (y: number, m: number, d: number, h: number, mi: number, s: number) => ({ year: y, month: m, day: d, hour: h, minute: mi, second: s });
    const expected2028 = (meanAyanamsaKpAyanamsa(civil(2028, 1, 1, 0, 0, 0)) - meanAyanamsaKpAyanamsa(civil(2027, 12, 31, 23, 59, 59))) * 3600;
    expect(expected2028).toBeCloseTo(-0.13772, 4);
    const t28 = newYear(2028, KL);
    const r28 = calculateRulingMotionChanges({ startMs: t28 - 3600e3, endMs: t28 + 3600e3, levels: ['sign'], bodies: ['moon'] }, KL, opts('kp_ayanamsa'));
    const s28 = changesIn(r28, 'ayanamsa_step');
    expect(s28).toHaveLength(1);
    expect(((s28[0].to as number) - (s28[0].from as number)) * 3600).toBeCloseTo(expected2028, 9);
    const t27 = newYear(2027, KL);
    const r27 = calculateRulingMotionChanges({ startMs: t27 - 3600e3, endMs: t27 + 3600e3, levels: ['sign'], bodies: ['moon'] }, KL, opts('kp_ayanamsa'));
    expect(changesIn(r27, 'ayanamsa_step')).toHaveLength(0); // 1.6e-6 arcsec per second is a drift, not a step
  });

  it('kp_ayanamsa with a location: the DST shift of the civil clock is an ayanamsa_step of about 0.006 arcsec', () => {
    const t = T('2026-03-08T07:00:00Z');
    const r = calculateRulingMotionChanges({ startMs: t - 3600e3, endMs: t + 3600e3, levels: ['sign'], bodies: ['moon'] }, NEW_YORK, opts('kp_ayanamsa'));
    const steps = changesIn(r, 'ayanamsa_step');
    expect(steps).toHaveLength(1);
    expect(steps[0].ms).toBe(t);
    // One hour of civil clock at 50.2388475 arcsec per year: 3600 s x 1.5919e-6 arcsec/s.
    expect(Math.abs(((steps[0].to as number) - (steps[0].from as number)) * 3600 - 3600 * 50.2388475 / (365.25 * 86400))).toBeLessThan(2e-4);
  });

  it('a lord change CAUSED by the step is in the same row (2030-01-01 00:00 KL: the Moon sub-sub lord Ketu -> Mercury), and a 1 s oracle agrees', () => {
    // Found by scanning KL New Years 2027-2060 for a Moon or Lagna lord that differs across the step (kp_straight_line).
    const t = newYear(2030, KL);
    const start = t - 600e3;
    const r = calculateRulingMotionChanges({ startMs: start, endMs: t + 600e3, levels: LEVELS, bodies: ['moon'] }, KL, opts('kp_straight_line'));
    const row = r.rows.find((x) => Date.parse(x.instantUtc) === t)!;
    expect(row.changed!.map((c) => [c.body, c.level, c.from, c.to])).toEqual([
      ['ayanamsa_step', null, expect.any(Number), expect.any(Number)],
      ['moon', 'sub_sub', 'Ketu', 'Mercury'],
    ]);
    // Oracle: calculateEphemeris at every second with the local civil date of that instant.
    const expected: string[] = [];
    let previous: KPPositionLords | null = null;
    for (let k = 0; k <= 1200; k++) {
      const ms = start + k * 1000;
      const d = new Date(ms + 8 * 3600e3);
      const eph = calculateEphemeris(new Date(ms), {
        ayanamsa: 'kp_straight_line',
        civilDate: { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() },
      });
      const lords = getPositionLords(eph.planets.find((p) => p.name === 'Moon')!.siderealLongitude);
      if (previous) for (const level of LEVELS) if (previous[LORD_KEY[level]] !== lords[LORD_KEY[level]]) expected.push(`${k} ${level} ${previous[LORD_KEY[level]]}>${lords[LORD_KEY[level]]}`);
      previous = lords;
    }
    const found = changesIn(r, 'moon').map((c) => `${Math.ceil((c.ms - start) / 1000)} ${c.level} ${c.from}>${c.to}`);
    expect(found.sort()).toEqual(expected.sort());
    expect(expected).toContain('600 sub_sub Ketu>Mercury');
  });
});

// ---------------------------------------------------------------------------
describe('polar latitudes', () => {
  const start = T('2026-12-07T00:00:00Z');

  it('Lagna tracking at Tromso (|lat| >= 90 - obliquity) throws PolarLatitudeError, for changes and steps', () => {
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 86400e3, levels: ['sign'] }, TROMSO, opts('kp_new'))).toThrow(PolarLatitudeError);
    expect(() => calculateRulingMotionSteps({ startMs: start, endMs: start + 3600e3, stepSeconds: 60 }, TROMSO, opts('kp_new'))).toThrow(PolarLatitudeError);
  });

  it('the polar limit follows the obliquity: 66.5 is tracked, 66.6 is refused', () => {
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 86400e3, levels: ['sign'] }, fixed(66.5, 10, 1), opts('kp_new'))).not.toThrow();
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 86400e3, levels: ['sign'] }, fixed(66.6, 10, 1), opts('kp_new'))).toThrow(PolarLatitudeError);
  });

  it('the now view at Tromso in December: no day lord, the 4-entry list, a no_sunrise warning and the chart polar_fallback', () => {
    const at = calculateRulingPlanetsAt(new Date(start + 12 * 3600e3), TROMSO, opts('kp_new'));
    expect(at.rulingPlanets.dayLord).toBeNull();
    expect(at.rulingPlanets.sunriseUtc).toBeNull();
    expect(at.rulingPlanets.sunriseStatus).toBe('no_sunrise_polar_night');
    expect(at.rulingPlanets.rulingPlanetsList).toHaveLength(4);
    const codes = at.warnings.map((w) => w.code);
    expect(codes).toContain('no_sunrise');
    expect(codes).toContain('polar_fallback');
    expect(at.rulingPlanets).toEqual(chartAt(TROMSO, start + 12 * 3600e3, 'kp_new').rulingPlanets);
  });

  it('Oslo (59.9 N) is not polar: the Lagna is tracked and equals the chart', () => {
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 86400e3, levels: ['sign', 'star'], bodies: ['lagna'] }, OSLO, opts('kp_new'));
    expect(changesIn(r, 'lagna').length).toBeGreaterThan(30);
    const row = r.rows.find((x) => x.changed!.some((c) => c.body === 'lagna'))!;
    const chart = chartAt(OSLO, Date.parse(row.instantUtc), 'kp_new');
    expect(row.lagna!.starLord).toBe(chart.cusps[0].starLord);
  });
});

// ---------------------------------------------------------------------------
describe('limits and options', () => {
  const start = T('1992-03-10T22:00:00Z');

  it('over the caps is a RangeError (400): window, rows, estimated crossings', () => {
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 32 * 86400e3, levels: ['sign'], bodies: ['moon'] }, KL, opts('kp_new'))).toThrow(RangeError);
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start, levels: ['sign'] }, KL, opts('kp_new'))).toThrow(/after/);
    expect(() => calculateRulingMotionSteps({ startMs: start, endMs: start + 1001e3, stepSeconds: 1 }, KL, opts('kp_new'))).toThrow(RangeError);
    expect(() => calculateRulingMotionSteps({ startMs: start, endMs: start + 100e3, stepSeconds: 0 }, KL, opts('kp_new'))).toThrow(RangeError);
    expect(() => calculateRulingMotionSteps({ startMs: start, endMs: start + 100e3, stepSeconds: 1.5 }, KL, opts('kp_new'))).toThrow(RangeError);
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 86400e3, levels: ['sub_sub'] }, KL, opts('kp_new'))).toThrow(/boundary crossings/);
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 3600e3, levels: ['year' as RulingMotionLevel] }, KL, opts('kp_new'))).toThrow(RangeError);
    expect(() => calculateRulingMotionChanges({ startMs: start, endMs: start + 3600e3, bodies: [] }, KL, opts('kp_new'))).toThrow(RangeError);
  });

  it('exactly at the caps is accepted: 1000 step rows, a 31-day Moon window at sign level', () => {
    expect(calculateRulingMotionSteps({ startMs: start, endMs: start + 999e3, stepSeconds: 1 }, KL, opts('kp_new')).rows).toHaveLength(1000);
    const month = calculateRulingMotionChanges({ startMs: start, endMs: start + 31 * 86400e3, levels: ['sign'], bodies: ['moon'] }, KL, opts('kp_new'));
    expect(changesIn(month, 'moon').length).toBeGreaterThanOrEqual(12);
  });

  it('a run that the estimate lets in but that finds more than 2000 rows is a RulingMotionLimitError (422 from the route)', async () => {
    // Moon at sub_sub for 24.5 days from 2026-12-07 (Kuala Lumpur, kp_new): estimate 1991 (under the cap), measured 2015 rows
    // (the Moon is faster than its 13.2 deg/day mean in this window); found by a scan of 24.3 to 24.7 days.
    const s0 = T('2026-12-07T00:00:00Z');
    expect(estimateRulingMotionCrossings(24.5, ['moon'], ['sub_sub'])).toBe(1991);
    expect(() => calculateRulingMotionChanges({ startMs: s0, endMs: s0 + 24.5 * 86400e3, levels: ['sub_sub'], bodies: ['moon'] }, KL, opts('kp_new'))).toThrow(RulingMotionLimitError);
    const res = await app.request('/api/ruling-planets/motion', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ayanamsa: 'kp_new',
        latitude: 3.139,
        longitude: 101.6869,
        utcOffsetHours: 8,
        mode: 'changes',
        start: '2026-12-07T08:00:00+08:00',
        end: '2026-12-31T20:00:00+08:00', // = s0 + 24.5 days
        levels: ['sub_sub'],
        bodies: ['moon'],
      }),
    });
    expect(res.status).toBe(422);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(((await res.json()) as { error: string }).error).toMatch(/most allowed is 2000/);
  }, 60_000);

  it('the estimate counts distinct boundaries over the requested levels, per tracked body', () => {
    const dayLords = 2; // ceil(1 day) + 1 sunrises
    expect(estimateRulingMotionCrossings(1, ['moon'], ['sign'])).toBe(Math.ceil((13.2 * 12) / 360) + dayLords);
    expect(estimateRulingMotionCrossings(1, ['moon'], ['star', 'sub'])).toBe(estimateRulingMotionCrossings(1, ['moon'], ['sub'])); // stars refine into subs
    expect(estimateRulingMotionCrossings(1, ['moon'], ['sign', 'star', 'sub'])).toBe(Math.ceil((13.2 * (12 + 243)) / 360) + dayLords); // sign boundaries are a separate set
    expect(estimateRulingMotionCrossings(1, ['lagna', 'moon'], ['sub'])).toBe(Math.ceil(((360.9856 + 13.2) * 243) / 360) + dayLords);
    // against the walk: a 3-day Moon sub window gives about the estimated number of rows
    const r = calculateRulingMotionChanges({ startMs: start, endMs: start + 3 * 86400e3, levels: ['sub'], bodies: ['moon'] }, KL, opts('kp_new'));
    expect(r.rows.length).toBeGreaterThan(0.7 * r.estimatedCrossings!);
    expect(r.rows.length).toBeLessThan(1.3 * r.estimatedCrossings!);
    expect(RulingMotionLimits.maxWindowDays).toBe(31);
  });

  it('ayanamsa is required: a missing or unknown one is an error, never a fallback', () => {
    for (const bad of [undefined, 'lahiri_typo', null]) {
      expect(() => calculateRulingMotionSteps({ startMs: start, endMs: start + 60e3, stepSeconds: 60 }, KL, { ...opts('kp_new'), ayanamsa: bad as unknown as AyanamsaMode })).toThrow(RangeError);
    }
  });

  it('the ruling-planet set is not chosen here: an unknown set reaches calculateRulingPlanets and throws', () => {
    // TODO(#24): this module has no default for the set; it passes options.rulingPlanetSet through.
    const bad = { ...opts('kp_new'), rulingPlanetSet: 'kp_qt_unique_with_subs' as unknown as ChartCalculationOptions['rulingPlanetSet'] };
    expect(() => calculateRulingMotionSteps({ startMs: start, endMs: start + 60e3, stepSeconds: 60 }, KL, bad)).toThrow(/RulingPlanetSet/);
    expect(() => calculateRulingPlanetsAt(new Date(start), KL, bad)).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe('request parsing (src/core/ruling-motion-request.ts)', () => {
  it('instants need an explicit offset and a real date', () => {
    expect(parseRulingMotionInstant('2026-12-07T09:30:00+08:00', 'at')).toEqual({ ms: T('2026-12-07T01:30:00Z'), offsetSeconds: 28800 });
    expect(parseRulingMotionInstant('2026-12-07T01:30:00.123456Z', 'at')).toEqual({ ms: T('2026-12-07T01:30:00.123Z'), offsetSeconds: 0 });
    expect(parseRulingMotionInstant('2026-12-07T09:30-05:30', 'at').ms).toBe(T('2026-12-07T15:00:00Z'));
    for (const bad of ['2026-12-07T09:30:00', '2026-12-07', '2026-02-30T00:00:00Z', '2026-12-07T24:00:00Z', '2026-12-07T09:30:00+25:00', 'now', 5, undefined, null]) {
      expect(() => parseRulingMotionInstant(bad, 'at')).toThrow(RangeError);
    }
  });

  it('the now handler: server clock vs at, config from the options only, no request field for #23/#24', () => {
    const ctx = { options: opts('kp_new'), now: () => new Date('2026-12-07T01:30:00Z') };
    const base = { latitude: 3.139, longitude: 101.6869, utcOffsetHours: 8 };
    const a = handleRulingPlanetsRequest({ ...base }, ctx);
    expect(a.instantSource).toBe('server_clock');
    expect(a.instantUtc).toBe('2026-12-07T01:30:00.000Z');
    expect(a.localTime).toBe('2026-12-07T09:30:00.000+08:00');
    expect(a.config).toEqual({ rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord', nodeAgentRuleSet: 'none' });
    expect(a.note).toMatch(/interim rulingPlanetSet from ENGINE_CONFIG .* not the owner's decision \(#23, #24\)/); // same wording as the motion note
    const b = handleRulingPlanetsRequest({ ...base, at: '2026-12-07T09:30:00+08:00', rulingPlanetSet: 'anything', nodeAgentRuleSet: 'anything' }, ctx);
    expect(b.instantSource).toBe('request');
    expect(b.config).toEqual(a.config);
    expect(b.rulingPlanets).toEqual(a.rulingPlanets);
    expect(() => handleRulingPlanetsRequest({ ...base, locationId: 1096 }, ctx)).toThrow(/not both/);
    expect(() => handleRulingPlanetsRequest({ latitude: 3, longitude: 101 }, ctx)).toThrow(/utcOffsetHours/);
    expect(() => handleRulingPlanetsRequest({}, ctx)).toThrow(RangeError);
    expect(() => handleRulingPlanetsRequest({ locationId: 999999 }, ctx)).toThrow(/Unknown/);
  });
});
