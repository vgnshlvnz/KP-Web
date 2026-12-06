/// <reference types="node" />
/**
 * Lagna Transit against independent references (work package `lagna-transit`, #148, part of #143).
 * Everything goes through `POST /api/lagna-transit` (the public contract), so the tests do not depend on how the
 * writer names its engine exports. Expected values and their sources:
 *
 *  1. VENDOR TABLE: KP-Qt `tests/lagna-transit/main.cpp` lines 28-50 (the original software's lagna ingress list,
 *     Kuala Lumpur 3 deg 10' N 101 deg 42' E, UTC+8, 2026-11-21, Fagan/Bradley, 12 signs + 27 stars). The
 *     vendor's own gate, 100 ms per row (`main.cpp` 105, 111-112), is the acceptance bound. The residuals measured on
 *     this implementation are in REGRESSION_PIN_MS below (separately labelled; the 100 ms gate is not replaced).
 *  2. SWISS EPHEMERIS: `test/fixtures/lagna-transit-swe-ingress.json` (pyswisseph 2.10.03, local oracle only;
 *     generator and provenance in `test/fixtures/gen-lagna-swe-ingress.py`): the instants at which the sidereal
 *     Placidus ascendant enters each sign and star, 12 ayanamsas x 5 latitudes (-33.9 to 64.1) x 3 dates.
 *     Per-mode time tolerances are SWE_TOLERANCE_S below: measured maximum plus a stated margin.
 *  3. DENSE SAMPLING (0.05 s steps over 15 min) and a SAMPLED-BISECTION oracle (KP-Qt `lagnatransit.cpp` `bisect` 50-71,
 *     `emitSpan` 73-120, `crossings` 122-149 method, written here from scratch: 2 min steps, halve when the ascendant moves >= 20 deg, bisect), both built
 *     on the public chart pieces through `test/fixtures/transit-oracle.ts`, not on the work package's modules.
 *  4. INVARIANTS from `main.cpp` 143-211: times increase, the sign / star index steps by one, 1 ms before the row
 *     the ascendant has not entered and 1 ms after it has, shared boundaries agree within 2 ms; plus
 *     `calculateChart` cusp 1 at each root.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import app from '../src/index.js';
import { calculateChart } from '../src/engine/index.js';
import { AYANAMSA_MODES } from '../src/engine/ayanamsa-defs.js';
import type { AyanamsaMode } from '../src/engine/types.js';
import * as Astronomy from 'astronomy-engine';
import { calculateAyanamsa, calculateNutation, calculateObliquity, calculateSiderealTime } from '../src/engine/astronomy.js';
import { calculatePlacidusCusps } from '../src/engine/placidus.js';
import { ascendantAt, wrap180, type BodyName, type CivilDate } from './fixtures/transit-oracle.js';
import { ascendantStateAt, planetSiderealLongitudeAt } from '../src/engine/body-longitude.js';

// ---------------------------------------------------------------------------------------------------------
// API helper
// ---------------------------------------------------------------------------------------------------------

interface Entry {
  index: number;
  name: string;
  lord: string;
  utc: string | number;
  localTime: string;
  localMs: number;
}
interface LagnaResponse {
  date: unknown;
  ayanamsa: string;
  dayStartUtc: string | number;
  dayEndUtc: string | number;
  signs: Entry[];
  stars: Entry[];
  warnings: Array<{ code: string; message?: string }>;
  location?: unknown;
}

const post = (path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const toMs = (v: string | number): number => (typeof v === 'number' ? v : Date.parse(v));

interface Place {
  latitude: number;
  longitude: number;
  utcOffsetHours: number;
}
const KL: Place = { latitude: 3 + 10 / 60, longitude: 101 + 42 / 60, utcOffsetHours: 8 };

async function lagna(mode: string, date: [number, number, number], place: Place): Promise<LagnaResponse> {
  const res = await post('/api/lagna-transit', {
    year: date[0], month: date[1], day: date[2], ayanamsa: mode,
    latitude: place.latitude, longitude: place.longitude, utcOffsetHours: place.utcOffsetHours,
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text) as LagnaResponse;
}

const SIGN_SPAN = 30;
const STAR_SPAN = 360 / 27;
const midnightUtcMs = (d: [number, number, number], place: Place) =>
  Date.UTC(d[0], d[1] - 1, d[2]) - place.utcOffsetHours * 3_600_000;
const civilMidnight = (d: [number, number, number]): CivilDate => ({
  year: d[0], month: d[1], day: d[2], hour: 0, minute: 0, second: 0,
});

/** KP-Qt `reached()` (`main.cpp` 135-141): the ascendant is at or past the boundary (within 180 deg ahead of it). */
const reached = (asc: number, target: number) => {
  const ahead = (((target - asc) % 360) + 360) % 360;
  return ahead === 0 || ahead > 180;
};

// ---------------------------------------------------------------------------------------------------------
// 1. Vendor table (KP-Qt tests/lagna-transit/main.cpp 28-50)
// ---------------------------------------------------------------------------------------------------------

const hms = (t: string): number => {
  const m = /^(\d\d):(\d\d):(\d\d)\.(\d\d\d)$/.exec(t)!;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]);
};

/** [sign index entered, local time]. Sign order Aries = 0. main.cpp 28-34. */
const VENDOR_SIGNS: Array<[string, number, string]> = [
  ['Leo', 4, '01:00:55.218'], ['Virgo', 5, '02:55:37.828'], ['Libra', 6, '04:48:56.572'],
  ['Scorpio', 7, '06:48:48.430'], ['Sagittarius', 8, '08:57:11.593'], ['Capricorn', 9, '11:05:48.061'],
  ['Aquarius', 10, '13:04:51.730'], ['Pisces', 11, '14:54:31.288'], ['Aries', 0, '16:42:38.685'],
  ['Taurus', 1, '18:38:06.661'], ['Gemini', 2, '20:44:18.598'], ['Cancer', 3, '22:54:04.306'],
];
/** [star, index entered (Aswini = 0), local time]. main.cpp 36-50. */
const VENDOR_STARS: Array<[string, number, string]> = [
  ['Ashlesha', 8, '00:07:29.155'], ['Magha', 9, '01:00:55.220'], ['P.Phalguni', 10, '01:52:37.200'],
  ['U.Phalguni', 11, '02:43:06.825'], ['Hasta', 12, '03:33:07.328'], ['Chitra', 13, '04:23:26.072'],
  ['Swati', 14, '05:14:47.846'], ['Visakha', 15, '06:07:47.843'], ['Anuradha', 16, '07:02:43.033'],
  ['Jyeshta', 17, '07:59:24.024'], ['Moola', 18, '08:57:11.607'], ['P.Ashada', 19, '09:55:03.477'],
  ['U.Ashada', 20, '10:51:52.354'], ['Sravana', 21, '11:46:46.621'], ['Dhanishta', 22, '12:39:23.567'],
  ['Satabhisha', 23, '13:29:50.190'], ['P.Bhadra', 24, '14:18:36.419'], ['U.Bhadra', 25, '15:06:26.132'],
  ['Revati', 26, '15:54:09.858'], ['Aswini', 0, '16:42:38.674'], ['Bharani', 1, '17:32:38.666'],
  ['Krittika', 2, '18:24:43.736'], ['Rohini', 3, '19:19:07.010'], ['Mrigasira', 4, '20:15:32.923'],
  ['Aridra', 5, '21:13:15.889'], ['Punarvasu', 6, '22:11:10.540'], ['Pushyami', 7, '23:08:11.569'],
];

/** The vendor's gate: every row within 100 ms (main.cpp 105, 111-112). This is the acceptance bound. */
const VENDOR_GATE_MS = 100;
/**
 * REGRESSION PIN (not the acceptance bound, which stays 100 ms): the largest |error| in ms measured on this
 * implementation against the vendor table on 2026-12-07 (signs 22 ms, stars 26 ms; mean about +7 ms), plus a 3 ms margin
 * for the millisecond rounding of the root and of the vendor's own three-decimal table. The cause of the 22-26 ms was
 * NOT isolated (docs/lagna-transit.md says the same). It is not solver error (under 1 ms, see SWE_TOLERANCE_S) and it
 * cannot be Delta T: the ascendant comes from UT sidereal time, and a Delta T difference of 17 s moves the TT-based
 * obliquity, nutation and ayanamsa by under 1e-5 arcsec, while 22 ms at about 15 arcsec/s is about 0.33 arcsec.
 */
const REGRESSION_PIN_MS = { signs: 25, stars: 29 };

describe('Lagna Transit vs the vendor table (KL 2026-11-21, Fagan-Bradley)', () => {
  it('12 signs and 27 stars, in the vendor order, each within the vendor 100 ms gate', async () => {
    const r = await lagna('fagan_bradley', [2026, 11, 21], KL);
    expect(r.signs).toHaveLength(12);
    expect(r.stars).toHaveLength(27);
    const errs = { signs: [] as number[], stars: [] as number[] };
    VENDOR_SIGNS.forEach(([name, index, t], i) => {
      expect(r.signs[i].index, name).toBe(index);
      expect(r.signs[i].name, name).toBe(name);
      errs.signs.push(r.signs[i].localMs - hms(t));
    });
    VENDOR_STARS.forEach(([name, index, t], i) => {
      expect(r.stars[i].index, name).toBe(index);
      errs.stars.push(r.stars[i].localMs - hms(t));
    });
    for (const kind of ['signs', 'stars'] as const) {
      const max = Math.max(...errs[kind].map(Math.abs));
      expect(max, `${kind} max |err| ms (vendor gate)`).toBeLessThanOrEqual(VENDOR_GATE_MS);
      expect(max, `${kind} max |err| ms (regression pin)`).toBeLessThanOrEqual(REGRESSION_PIN_MS[kind]);
    }
  });

  it('the sign lords of the rows are the zodiac lords, and localTime is localMs formatted HH:MM:SS.mmm', async () => {
    const r = await lagna('fagan_bradley', [2026, 11, 21], KL);
    const lords = ['Mars', 'Venus', 'Mercury', 'Moon', 'Sun', 'Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Saturn', 'Jupiter'];
    for (const e of r.signs) expect(e.lord, e.name).toBe(lords[e.index]);
    for (const e of [...r.signs, ...r.stars]) {
      const h = Math.floor(e.localMs / 3_600_000);
      const m = Math.floor(e.localMs / 60_000) % 60;
      const s = Math.floor(e.localMs / 1000) % 60;
      const ms = e.localMs % 1000;
      const p = (n: number, w = 2) => String(n).padStart(w, '0');
      expect(e.localTime).toBe(`${p(h)}:${p(m)}:${p(s)}.${p(ms, 3)}`);
      expect(toMs(e.utc) - toMs(r.dayStartUtc)).toBe(e.localMs);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// 4. Invariants for every ayanamsa (KP-Qt main.cpp 143-211), plus calculateChart parity
// ---------------------------------------------------------------------------------------------------------

const CHART_OPTIONS = {
  nodeAgentRuleSet: 'none',
  rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord',
} as const;

/** Cusp 1 of the public chart at a local civil clock time (hours may carry a fraction). */
function chartCusp1(mode: AyanamsaMode, d: [number, number, number], localMs: number, place: Place): number {
  const hour = Math.floor(localMs / 3_600_000);
  const minute = Math.floor(localMs / 60_000) % 60;
  const second = (localMs % 60_000) / 1000;
  const chart = calculateChart(
    { year: d[0], month: d[1], day: d[2], hour, minute, second, ...place },
    { ayanamsa: mode, ...CHART_OPTIONS }
  );
  return chart.cusps[0].longitude;
}

describe.each(AYANAMSA_MODES.map((m) => [m]))('Lagna Transit invariants, KL 2026-11-21, %s', (mode) => {
  const D: [number, number, number] = [2026, 11, 21];
  const civil = civilMidnight(D);

  it('times increase and the sign / star index steps by one (with the 11 -> 0 and 26 -> 0 wraps)', async () => {
    const r = await lagna(mode, D, KL);
    expect(r.ayanamsa).toBe(mode);
    expect(r.signs.length).toBeGreaterThanOrEqual(12);
    expect(r.stars.length).toBeGreaterThanOrEqual(27);
    for (const [rows, count] of [[r.signs, 12], [r.stars, 27]] as const) {
      for (let i = 1; i < rows.length; i++) {
        expect(rows[i].localMs, `${mode} row ${i}`).toBeGreaterThan(rows[i - 1].localMs);
        expect(rows[i].index).toBe((rows[i - 1].index + 1) % count);
      }
      expect(rows.some((e) => e.index === 0), 'the 360/0 wrap appears').toBe(true);
      for (const e of rows) {
        expect(e.localMs).toBeGreaterThanOrEqual(0);
        expect(e.localMs).toBeLessThan(86_400_000);
      }
    }
    expect(r.warnings).toEqual([]);
  });

  it('1 ms before a root the ascendant has not entered, 1 ms after it has (public chart pieces)', async () => {
    const r = await lagna(mode, D, KL);
    for (const [rows, span, kind] of [[r.signs, SIGN_SPAN, 'sign'], [r.stars, STAR_SPAN, 'star']] as const) {
      for (const e of rows) {
        const target = e.index * span;
        const t = toMs(e.utc);
        const before = ascendantAt(t - 1, KL.latitude, KL.longitude, mode, civil);
        const after = ascendantAt(t + 1, KL.latitude, KL.longitude, mode, civil);
        expect(reached(before, target), `${mode} ${kind} ${e.name} -1 ms`).toBe(false);
        expect(reached(after, target), `${mode} ${kind} ${e.name} +1 ms`).toBe(true);
      }
    }
  });

  it('the three shared boundaries (Aries/Aswini, Leo/Magha, Sagittarius/Moola) agree within 2 ms', async () => {
    const r = await lagna(mode, D, KL);
    const find = (rows: Entry[], index: number) => rows.filter((e) => e.index === index).map((e) => e.localMs);
    for (const [signIndex, starIndex, label] of [[0, 0, 'Aries/Aswini'], [4, 9, 'Leo/Magha'], [8, 18, 'Sagittarius/Moola']] as const) {
      const a = find(r.signs, signIndex);
      const b = find(r.stars, starIndex);
      expect(a.length, label).toBeGreaterThan(0);
      expect(b.length, label).toBe(a.length);
      a.forEach((x, i) => expect(Math.abs(x - b[i]), `${mode} ${label}`).toBeLessThanOrEqual(2));
    }
  });

  it('cusp 1 of calculateChart at each root is on the boundary (|error| below what 1.5 ms of ascendant motion covers)', async () => {
    const r = await lagna(mode, D, KL);
    // Per-mode allowance in degrees on top of the 1.5 ms of motion. kp_straight_line is constant within a civil day
    // and kp_ayanamsa changes by 50.24"/365.25 d = 3.8e-5 deg per day: calculateChart evaluates it at the clock time
    // of each instant, the lagna module freezes it at local midnight (KP-Qt `setKpDate`, owner Q7), so the two
    // differ by up to that much. Every other mode must agree to the motion of 1.5 ms alone.
    const civilAllowanceDeg = mode === 'kp_ayanamsa' ? 4e-5 : 0;
    for (const [rows, span] of [[r.signs, SIGN_SPAN], [r.stars, STAR_SPAN]] as const) {
      for (const e of rows) {
        const cusp = chartCusp1(mode, D, e.localMs, KL);
        const perMs =
          Math.abs(wrap180(ascendantAt(toMs(e.utc) + 1000, KL.latitude, KL.longitude, mode, civil) -
            ascendantAt(toMs(e.utc), KL.latitude, KL.longitude, mode, civil))) / 1000; // degrees per millisecond
        const err = Math.abs(wrap180(cusp - e.index * span));
        expect(err, `${mode} ${e.name} chart cusp 1 minus boundary (deg)`).toBeLessThanOrEqual(perMs * 1.5 + civilAllowanceDeg);
      }
    }
  });
});

describe('the independent ascendant oracle equals calculateChart cusp 1 (guards the oracle itself)', () => {
  it('to 1e-9 degrees for ten modes; the two civil-date modes differ only by the civil-date freeze', () => {
    const D: [number, number, number] = [2026, 11, 21];
    for (const mode of AYANAMSA_MODES) {
      for (const localMs of [3_600_000, 43_200_000 + 123, 80_000_000 + 7]) {
        const utc = midnightUtcMs(D, KL) + localMs;
        const hour = Math.floor(localMs / 3_600_000);
        const minute = Math.floor(localMs / 60_000) % 60;
        const second = (localMs % 60_000) / 1000;
        const clock: CivilDate = { year: 2026, month: 11, day: 21, hour, minute, second };
        const frozen = civilMidnight(D);
        const cusp = chartCusp1(mode, D, localMs, KL);
        // with the civil date set to the clock itself the oracle IS the chart
        expect(Math.abs(wrap180(ascendantAt(utc, KL.latitude, KL.longitude, mode, clock) - cusp)), `${mode} ${localMs}`).toBeLessThan(1e-9);
        const frozenDiff = Math.abs(wrap180(ascendantAt(utc, KL.latitude, KL.longitude, mode, frozen) - cusp));
        if (mode === 'kp_ayanamsa') expect(frozenDiff).toBeLessThan(4e-5);
        else expect(frozenDiff, `${mode} frozen`).toBeLessThan(1e-9);
      }
    }
  });
});

describe('the work package evaluator (body-longitude.ts) equals calculateChart to 1e-9 degrees', () => {
  const places: Array<Place & { name: string }> = [
    { name: 'KL', ...KL },
    { name: 'Delhi', latitude: 28.6, longitude: 77.2, utcOffsetHours: 5.5 },
    { name: 'Sydney', latitude: -33.9, longitude: 151.2, utcOffsetHours: 10 },
    { name: '66.5 N', latitude: 66.5, longitude: 25, utcOffsetHours: 2 },
    { name: 'Tromso (polar, Porphyry cusp 1 = ascendant)', latitude: 69.6, longitude: 18.9, utcOffsetHours: 1 },
  ];
  it('ascendant = cusp 1 and every planet = the chart planet, 12 ayanamsas x 5 places x 3 instants, with the civil date the chart uses', () => {
    let worstAsc = 0;
    let worstPlanet = 0;
    for (const mode of AYANAMSA_MODES) {
      for (const p of places) {
        for (const [h, m, sec] of [[0, 7, 29.155], [13, 7, 41], [23, 59, 59.5]] as const) {
          const second = sec;
          const chart = calculateChart(
            { year: 2026, month: 11, day: 21, hour: h, minute: m, second, ...p },
            { ayanamsa: mode, ...CHART_OPTIONS }
          );
          const ms = Math.round(Date.UTC(2026, 10, 21, h, m, 0) + second * 1000 - p.utcOffsetHours * 3_600_000);
          const civilDate: CivilDate = { year: 2026, month: 11, day: 21, hour: h, minute: m, second };
          const asc = ascendantStateAt(ms, p, { ayanamsa: mode, civilDate }).siderealAscendantDeg;
          worstAsc = Math.max(worstAsc, Math.abs(wrap180(asc - chart.cusps[0].longitude)));
          for (const planet of chart.planets) {
            const lon = planetSiderealLongitudeAt(planet.name as BodyName, ms, { ayanamsa: mode, civilDate });
            worstPlanet = Math.max(worstPlanet, Math.abs(wrap180(lon - planet.longitude)));
          }
        }
      }
    }
    expect(worstAsc).toBeLessThan(1e-9);
    expect(worstPlanet).toBeLessThan(1e-9);
  });

  it('with the civil date frozen at local midnight: exact for ten modes and KP Straight Line, within 4e-5 deg for KP Ayanamsa', () => {
    // The frozen date is KP-Qt's `setKpDate` rule (issue #148 Q7: not an owner decision, flagged). KP Straight Line only
    // uses the civil YEAR, so freezing changes nothing within a day; KP Ayanamsa uses the fractional year and moves
    // 50.24"/365.25 d = 3.8e-5 deg per day.
    const frozen: CivilDate = { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 };
    for (const mode of AYANAMSA_MODES) {
      const bound = mode === 'kp_ayanamsa' ? 4e-5 : 1e-9;
      const p = KL;
      const chart = calculateChart(
        { year: 2026, month: 11, day: 21, hour: 21, minute: 30, second: 0, ...p },
        { ayanamsa: mode, ...CHART_OPTIONS }
      );
      const ms = Date.UTC(2026, 10, 21, 21, 30, 0) - p.utcOffsetHours * 3_600_000;
      const asc = ascendantStateAt(ms, p, { ayanamsa: mode, civilDate: frozen }).siderealAscendantDeg;
      expect(Math.abs(wrap180(asc - chart.cusps[0].longitude)), `${mode} ascendant`).toBeLessThan(bound);
      for (const planet of chart.planets) {
        const lon = planetSiderealLongitudeAt(planet.name as BodyName, ms, { ayanamsa: mode, civilDate: frozen });
        expect(Math.abs(wrap180(lon - planet.longitude)), `${mode} ${planet.name}`).toBeLessThan(bound);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// 2. Swiss Ephemeris ingress fixture
// ---------------------------------------------------------------------------------------------------------

interface SweCase {
  date: [number, number, number];
  place: number;
  mode: AyanamsaMode;
  signs: Array<[number, number]>;
  stars: Array<[number, number]>;
}
interface SweFixture {
  provenance: { tool: string; command: string };
  places: Array<Place & { name: string }>;
  cases: SweCase[];
}
const SWE = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/lagna-transit-swe-ingress.json', import.meta.url).href), 'utf8')
) as SweFixture;

/**
 * Time tolerance in SECONDS per mode, MEASURED 2026-12-07 over the whole fixture (5 places x 3 dates x 39 ingresses) as the
 * largest |API root - SWE root|, plus a 3 ms margin (1 ms root rounding, 1 ms for the oracle's own rounding to a
 * millisecond, 1 ms solver noise), rounded up. Never widen: a model difference that grows is a finding, not a tolerance.
 *
 * Swiss Ephemeris defines KP Old, KP New and Nil itself, and the generator writes the three KP-formula modes from their
 * formulas, so those six agree to under 1 ms (measured max 0.7 ms). Lahiri, Raman, Fagan-Bradley, Yukteshwar, J.N. Bhasin
 * and Usha-Shashi are KP-Qt's own ayanamsa table (`kpqt-precession.ts`), a different model from Swiss Ephemeris'
 * sidereal modes, so their residual is a measured model difference, not solver error (the comment on each line
 * is the measured maximum in seconds).
 */
const SWE_TOLERANCE_S: Record<AyanamsaMode, number> = {
  kp_straight_line_adjusted: 0.004, // measured 0.0007
  kp_straight_line: 0.004, // 0.0006
  kp_ayanamsa: 0.004, // 0.0007
  kp_old: 0.004, // 0.0006
  kp_new: 0.004, // 0.0007
  nil: 0.004, // 0.0006
  lahiri: 0.031, // 0.0275
  raman: 0.150, // 0.1461
  fagan_bradley: 0.080, // 0.0765
  yukteshwar: 0.049, // 0.0458
  jn_bhasin: 0.049, // 0.0457
  usha_shashi: 0.049, // 0.0459
};

describe('Lagna Transit vs Swiss Ephemeris ascendant ingress instants (fixture, pyswisseph 2.10.03)', () => {
  it('the fixture covers 12 ayanamsas, 5 places and 3 dates, and every case has the 12 signs and 27 stars', () => {
    expect(SWE.cases).toHaveLength(12 * 5 * 3);
    expect(new Set(SWE.cases.map((c) => c.mode))).toEqual(new Set(AYANAMSA_MODES));
    for (const c of SWE.cases) {
      expect(c.signs.length, `${c.mode} ${c.place} ${c.date}`).toBeGreaterThanOrEqual(12);
      expect(c.stars.length).toBeGreaterThanOrEqual(27);
    }
  });

  it('every ingress instant agrees with Swiss Ephemeris within the per-mode pinned tolerance', async () => {
    const worst: Record<string, number> = {};
    for (const c of SWE.cases) {
      const place = SWE.places[c.place];
      const r = await lagna(c.mode, c.date, place);
      const base = toMs(r.dayStartUtc);
      expect(base).toBe(midnightUtcMs(c.date, place));
      for (const [kind, ours, theirs] of [['sign', r.signs, c.signs], ['star', r.stars, c.stars]] as const) {
        expect(ours.length, `${c.mode} ${place.name} ${c.date} ${kind} count`).toBe(theirs.length);
        theirs.forEach(([index, seconds], i) => {
          expect(ours[i].index, `${c.mode} ${place.name} ${kind} ${i}`).toBe(index);
          const err = Math.abs(ours[i].localMs / 1000 - seconds);
          worst[c.mode] = Math.max(worst[c.mode] ?? 0, err);
          expect(err, `${c.mode} ${place.name} ${c.date} ${kind} ${ours[i].name}`).toBeLessThanOrEqual(SWE_TOLERANCE_S[c.mode]);
        });
      }
    }
    // keep the measured maxima visible in the run
    console.info('lagna vs SWE worst |error| by mode (s):', JSON.stringify(worst));
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------
// 3. Dense-sampling oracle (0.05 s steps over 15 min) and sampled-bisection oracle
// ---------------------------------------------------------------------------------------------------------

describe('Lagna Transit vs a dense sampling oracle (0.05 s steps, 15 min windows)', () => {
  const D: [number, number, number] = [2026, 11, 21];
  it.each([
    ['fagan_bradley', 'Leo/Magha (two roots in one window)', 4, 9],
    ['kp_straight_line_adjusted', 'Sagittarius/Moola', 8, 18],
    ['kp_ayanamsa', 'Aries/Aswini (the 360/0 wrap)', 0, 0],
  ] as const)('%s, %s', async (mode, _label, signIndex, starIndex) => {
    const r = await lagna(mode, D, KL);
    const sign = r.signs.find((e) => e.index === signIndex)!;
    const star = r.stars.find((e) => e.index === starIndex)!;
    const centre = Math.round((toMs(sign.utc) + toMs(star.utc)) / 2);
    const start = centre - 450_000;
    const end = centre + 450_000; // 15 min
    const civil = civilMidnight(D);
    const crossings: Array<{ kind: 'sign' | 'star'; index: number; lo: number; hi: number }> = [];
    let prevT = start;
    let prev = ascendantAt(prevT, KL.latitude, KL.longitude, mode, civil);
    for (let t = start + 50; t <= end; t += 50) {
      const cur = ascendantAt(t, KL.latitude, KL.longitude, mode, civil);
      for (const [kind, span, count] of [['sign', SIGN_SPAN, 12], ['star', STAR_SPAN, 27]] as const) {
        const a = Math.floor(prev / span + 1e-12);
        const b = Math.floor(cur / span + 1e-12);
        if (a !== b) crossings.push({ kind, index: b % count, lo: prevT, hi: t });
      }
      prev = cur;
      prevT = t;
    }
    const inWindow = (e: Entry) => toMs(e.utc) >= start && toMs(e.utc) <= end;
    const ours = [
      ...r.signs.filter(inWindow).map((e) => ({ kind: 'sign', index: e.index, t: toMs(e.utc) })),
      ...r.stars.filter(inWindow).map((e) => ({ kind: 'star', index: e.index, t: toMs(e.utc) })),
    ].sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind));
    expect(crossings.length).toBeGreaterThanOrEqual(2);
    expect(ours.length).toBe(crossings.length);
    const sorted = [...crossings].sort((a, b) => a.hi - b.hi || a.kind.localeCompare(b.kind));
    sorted.forEach((c, i) => {
      expect([ours[i].kind, ours[i].index]).toEqual([c.kind, c.index]);
      // The root lies in (lo, hi]; the API rounds to a millisecond, so allow 1 ms either side.
      expect(ours[i].t, `${c.kind} ${c.index}`).toBeGreaterThanOrEqual(c.lo - 1);
      expect(ours[i].t).toBeLessThanOrEqual(c.hi + 1);
    });
  }, 60_000);
});

interface Root {
  kind: 'sign' | 'star';
  index: number;
  ms: number;
}

/**
 * Sampled-bisection oracle, written from the method description in KP-Qt `lagnatransit.cpp` `crossings` 122-149 with `emitSpan` 73-120 and `bisect` 50-71 (every 2 min,
 * halve the step while the ascendant moves 20 deg or more, bisect): every boundary the ascendant reaches between
 * local midnight (inclusive) and the next one, to the millisecond. Non-polar latitudes only (the ascendant is then
 * monotonic).
 */
function sampledRoots(mode: AyanamsaMode, d: [number, number, number], place: Place): Root[] {
  const civil = civilMidnight(d);
  const start = midnightUtcMs(d, place);
  const end = start + 86_400_000;
  const asc = (t: number) => ascendantAt(t, place.latitude, place.longitude, mode, civil);
  const out: Root[] = [];
  let t = start;
  let a = asc(t);
  while (t < end) {
    let step = 120_000;
    let tn = Math.min(t + step, end);
    let an = asc(tn);
    while (wrap180(an - a) >= 20 && step > 2000) {
      step = Math.floor(step / 2);
      tn = Math.min(t + step, end);
      an = asc(tn);
    }
    const move = wrap180(an - a);
    for (const [kind, span, count] of [['sign', SIGN_SPAN, 12], ['star', STAR_SPAN, 27]] as const) {
      for (let k = 0; k < count; k++) {
        const b = k * span;
        const dist = (((b - a) % 360) + 360) % 360;
        if (dist > 0 && dist <= move) {
          let lo = t;
          let hi = tn;
          while (hi - lo > 1) {
            const mid = Math.floor((lo + hi) / 2);
            if (reached(asc(mid), b)) hi = mid;
            else lo = mid;
          }
          if (hi < end) out.push({ kind, index: k, ms: hi });
        }
      }
    }
    t = tn;
    a = an;
  }
  return out.sort((x, y) => x.ms - y.ms || x.kind.localeCompare(y.kind));
}

const TWENTY: Array<[AyanamsaMode, [number, number, number], Place]> = (() => {
  const places: Place[] = [
    KL,
    { latitude: 28.6139, longitude: 77.209, utcOffsetHours: 5.5 },
    { latitude: 51.5074, longitude: -0.1278, utcOffsetHours: 0 },
    { latitude: -33.8688, longitude: 151.2093, utcOffsetHours: 11 },
    { latitude: 64.1466, longitude: -21.9426, utcOffsetHours: 0 },
    { latitude: 66.5, longitude: 25.0, utcOffsetHours: 2 }, // inside the 66.56 limit: Placidus is defined
    { latitude: -60.0, longitude: -58.0, utcOffsetHours: -3 },
  ];
  const out: Array<[AyanamsaMode, [number, number, number], Place]> = [];
  const dates: Array<[number, number, number]> = [[2026, 11, 21], [2026, 3, 20], [2026, 6, 21], [2026, 12, 21]];
  for (let i = 0; i < 20; i++) {
    out.push([AYANAMSA_MODES[(i * 5) % AYANAMSA_MODES.length], dates[i % dates.length], places[i % places.length]]);
  }
  return out;
})();

describe('Lagna Transit vs a sampled-bisection oracle at 20 latitude / ayanamsa / date combinations', () => {
  it('the combinations are distinct and cover every ayanamsa at least once and 7 latitudes', () => {
    expect(new Set(TWENTY.map(([m, d, p]) => `${m}|${d}|${p.latitude}`)).size).toBe(20);
    expect(new Set(TWENTY.map(([m]) => m)).size).toBeGreaterThanOrEqual(4);
    expect(new Set(TWENTY.map(([, , p]) => p.latitude)).size).toBe(7);
  });

  it.each(TWENTY.map((c, i) => [i, ...c] as const))('#%i %s %j %o', async (_i, mode, d, place) => {
    const r = await lagna(mode, d, place);
    const ours: Root[] = [
      ...r.signs.map((e) => ({ kind: 'sign' as const, index: e.index, ms: toMs(e.utc) })),
      ...r.stars.map((e) => ({ kind: 'star' as const, index: e.index, ms: toMs(e.utc) })),
    ].sort((x, y) => x.ms - y.ms || x.kind.localeCompare(y.kind));
    const theirs = sampledRoots(mode, d, place);
    expect(ours.length).toBe(theirs.length);
    ours.forEach((o, i) => {
      expect([o.kind, o.index]).toEqual([theirs[i].kind, theirs[i].index]);
      // both are ms-grid roots of the same function: 1 ms for each rounding, 1 ms solver noise
      expect(Math.abs(o.ms - theirs[i].ms), `${o.kind} ${o.index}`).toBeLessThanOrEqual(2);
    });
    expect(r.warnings).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------------------------------------

describe('Lagna Transit edge cases', () => {
  it('a civil day that starts a moment after a boundary lists that boundary twice (13 signs / 28 stars are legal)', async () => {
    const base = await lagna('fagan_bradley', [2026, 11, 21], KL);
    const leo = toMs(base.signs.find((e) => e.index === 4)!.utc);
    // local midnight 5 ms BEFORE the Leo / Magha instant: the boundary is at localMs about 5 and again one sidereal day later
    const offset = (Date.UTC(2026, 10, 21) - (leo - 5)) / 3_600_000;
    const r = await lagna('fagan_bradley', [2026, 11, 21], { ...KL, utcOffsetHours: offset });
    expect(r.signs.length).toBe(13);
    expect(r.stars.length).toBe(28);
    const leos = r.signs.filter((e) => e.index === 4);
    const maghas = r.stars.filter((e) => e.index === 9);
    expect(leos).toHaveLength(2);
    expect(maghas).toHaveLength(2);
    expect(leos[0].localMs).toBeLessThanOrEqual(8);
    expect(leos[0].localMs).toBeGreaterThanOrEqual(2);
    // one sidereal day (23h 56m 4.0905s) apart, to within the drift of the ayanamsa and nutation over one day
    expect(Math.abs((leos[1].localMs - leos[0].localMs) / 1000 - 86164.0905)).toBeLessThan(0.05);
    expect(Math.abs(leos[0].localMs - maghas[0].localMs)).toBeLessThanOrEqual(2);
    // rows are sorted and the index chain still steps by one
    for (let i = 1; i < r.signs.length; i++) expect(r.signs[i].index).toBe((r.signs[i - 1].index + 1) % 12);
    for (let i = 1; i < r.stars.length; i++) expect(r.stars[i].index).toBe((r.stars[i - 1].index + 1) % 27);
  });

  it('local New Year with kp_straight_line: the year of the civil day is used for the whole day (no jump at midnight)', async () => {
    // KP Straight Line is constant for the civil year. 31 Dec 2026 uses 2026 all day; 1 Jan 2027 uses 2027 all day.
    // Using the wrong year moves the ascendant by 50.24 arcsec = about 3.3 s, so a 1 ms bracket at every root decides it.
    for (const d of [[2026, 12, 31], [2027, 1, 1]] as Array<[number, number, number]>) {
      const r = await lagna('kp_straight_line', d, KL);
      const civil = civilMidnight(d);
      for (const [rows, span] of [[r.signs, SIGN_SPAN], [r.stars, STAR_SPAN]] as const) {
        for (const e of rows) {
          const t = toMs(e.utc);
          const target = e.index * span;
          expect(reached(ascendantAt(t - 1, KL.latitude, KL.longitude, 'kp_straight_line', civil), target), `${d} ${e.name} -1`).toBe(false);
          expect(reached(ascendantAt(t + 1, KL.latitude, KL.longitude, 'kp_straight_line', civil), target), `${d} ${e.name} +1`).toBe(true);
        }
      }
    }
    const a = await lagna('kp_straight_line', [2026, 12, 31], KL);
    const b = await lagna('kp_straight_line', [2027, 1, 1], KL);
    // a day later the same boundary is one sidereal-day-ish later minus the 3 min 56 s drift, plus the year step of 50.24"
    // (about 3.3 s of ascendant motion): Leo on 1 Jan is later than "Leo on 31 Dec + 23h56m04s" by about that.
    const leoA = a.signs.find((e) => e.index === 4)!.localMs;
    const leoB = b.signs.find((e) => e.index === 4)!.localMs;
    const drift = (leoB - leoA) / 1000 + 86400 - 86164.0905; // seconds the 1 Jan Leo is late relative to a sidereal-day step
    expect(Math.abs(drift)).toBeGreaterThan(2); // the year step is visible (about 3.3 s), so the test above is not vacuous
    expect(Math.abs(drift)).toBeLessThan(5);
  });

  it('a DST-transition day is 400 (no silent 23 h or 25 h day); so is a nonexistent local midnight', async () => {
    // Europe/London 2026-03-29: 01:00 -> 02:00 (offset differs between 00:00 and 23:59:59). locationId 642 = United Kingdom.
    const dst = await post('/api/lagna-transit', { year: 2026, month: 3, day: 29, locationId: 642, ayanamsa: 'kp_new' });
    expect(dst.status).toBe(400);
    expect(((await dst.json()) as { error: string }).error).toMatch(/offset|DST|daylight|24|day/i);
    // Asia/Beirut 2026-03-29: clocks go 00:00 -> 01:00, so local midnight does not exist. locationId 1067 = Lebanon | Beirut.
    const gap = await post('/api/lagna-transit', { year: 2026, month: 3, day: 29, locationId: 1067, ayanamsa: 'kp_new' });
    expect(gap.status).toBe(400);
    // the day before and the day after are ordinary 24 h days and work
    for (const day of [28, 30]) {
      const ok = await post('/api/lagna-transit', { year: 2026, month: 3, day, locationId: 642, ayanamsa: 'kp_new' });
      expect(ok.status, `London 2026-03-${day}`).toBe(200);
    }
  });

  it('Tromso (69.65 N, inside the polar circle): 200, a polar_fallback warning, rows sorted in time', async () => {
    const r = await lagna('kp_new', [2026, 11, 21], { latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1 });
    expect(r.warnings.map((w) => w.code)).toContain('polar_fallback');
    const all = [...r.signs, ...r.stars];
    expect(all.length).toBeGreaterThan(0);
    for (const rows of [r.signs, r.stars]) {
      for (let i = 1; i < rows.length; i++) expect(rows[i].localMs).toBeGreaterThanOrEqual(rows[i - 1].localMs);
    }
    for (const e of all) {
      expect(e.localMs).toBeGreaterThanOrEqual(0);
      expect(e.localMs).toBeLessThan(86_400_000);
    }
  });

  it('66.5 N is below the polar limit (90 - obliquity = 66.56): no warning, the full 12 + 27 rows, 1 ms bracket holds', async () => {
    const place: Place = { latitude: 66.5, longitude: 25.0, utcOffsetHours: 2 };
    const r = await lagna('kp_new', [2026, 11, 21], place);
    expect(r.warnings).toEqual([]);
    expect(r.signs.length).toBeGreaterThanOrEqual(12);
    expect(r.stars.length).toBeGreaterThanOrEqual(27);
    const civil = civilMidnight([2026, 11, 21]);
    for (const [rows, span] of [[r.signs, SIGN_SPAN], [r.stars, STAR_SPAN]] as const) {
      for (const e of rows) {
        const t = toMs(e.utc);
        expect(reached(ascendantAt(t - 1, place.latitude, place.longitude, 'kp_new', civil), e.index * span)).toBe(false);
        expect(reached(ascendantAt(t + 1, place.latitude, place.longitude, 'kp_new', civil), e.index * span)).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Inside the polar circle: the signed-arc sampler against a dense 1 s walk of the ascendant
// ---------------------------------------------------------------------------------------------------------

/**
 * The polar ascendant is not monotonic: for part of the day it runs BACKWARD, and near the horizon flips it jumps. The
 * route follows KP-Qt's sampled method (`lagnatransit.cpp` 73-120) with a signed arc (owner-flagged decision in the work
 * package notes): a forward crossing of boundary k enters span k, a backward crossing enters the span below (k - 1), and a
 * step that still moves 20 degrees or more at 1 s is a jump that lists nothing. This oracle walks the ascendant every 1 s
 * with the engine's public pieces (nutation, obliquity, sidereal time, ayanamsa, Placidus cusp 1 with its Porphyry
 * fallback), NOT the work package's evaluator, and counts the crossings both ways.
 */
function polarAscendant(utcMs: number, place: Place, mode: AyanamsaMode): number {
  const time = Astronomy.MakeTime(new Date(utcMs));
  const jdUt = time.ut + 2451545.0;
  const nut = calculateNutation(jdUt);
  const obl = calculateObliquity(jdUt, nut.dEps);
  const st = calculateSiderealTime(jdUt, place.longitude, nut.dPsi, obl.trueObliquity);
  const aya = calculateAyanamsa(time.tt + 2451545.0, mode, nut.dPsi).trueAyanamsa; // kp_new: TT, true ayanamsa
  return calculatePlacidusCusps(st.armc, place.latitude, obl.trueObliquity, aya).ascendantSidereal;
}

interface WalkEvent {
  index: number;
  ms: number;
  backward: boolean;
}

function polarWalk(place: Place, d: [number, number, number], mode: AyanamsaMode, span: number, count: number): WalkEvent[] {
  const start = midnightUtcMs(d, place);
  const out: WalkEvent[] = [];
  let prev = polarAscendant(start, place, mode);
  for (let t = start + 1000; t < start + 86_400_000; t += 1000) {
    const cur = polarAscendant(t, place, mode);
    const arc = wrap180(cur - prev);
    if (Math.abs(arc) < 20) {
      const a = Math.floor(prev / span);
      const b = Math.floor((prev + arc) / span);
      if (b > a) for (let k = a + 1; k <= b; k++) out.push({ index: (((k % count) + count) % count), ms: t, backward: false });
      if (b < a) for (let k = a; k > b; k--) out.push({ index: ((((k - 1) % count) + count) % count), ms: t, backward: true });
    }
    prev = cur;
  }
  return out;
}

describe('Lagna Transit inside the polar circle vs a dense 1 s walk (forward and backward crossings)', () => {
  it('the walk oracle is the same ascendant as the chart pieces used elsewhere', () => {
    const place: Place = { latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1 };
    const civil = civilMidnight([2026, 11, 21]);
    for (const t of [Date.UTC(2026, 10, 21, 3), Date.UTC(2026, 10, 21, 11, 12, 13), Date.UTC(2026, 10, 21, 20, 45)]) {
      expect(Math.abs(wrap180(polarAscendant(t, place, 'kp_new') - ascendantAt(t, place.latitude, place.longitude, 'kp_new', civil)))).toBeLessThan(1e-9);
    }
  });

  it.each([
    ['Tromso 69.65 N', { latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1 }, 8],
    ['80 N', { latitude: 80, longitude: 10, utcOffsetHours: 1 }, 4],
    ['70 S', { latitude: -70, longitude: -60, utcOffsetHours: -3 }, 8],
  ] as Array<[string, Place, number]>)('%s: same entries (count, index, 1 s) as the walk', async (_name, place, expectedSigns) => {
    const D: [number, number, number] = [2026, 11, 21];
    const r = await lagna('kp_new', D, place);
    expect(r.warnings.map((w) => w.code)).toContain('polar_fallback');
    for (const [rows, span, count, kind] of [[r.signs, SIGN_SPAN, 12, 'sign'], [r.stars, STAR_SPAN, 27, 'star']] as const) {
      const walk = polarWalk(place, D, 'kp_new', span, count);
      expect(rows.length, `${kind} count`).toBe(walk.length);
      const base = toMs(r.dayStartUtc);
      const ours = rows.map((e) => ({ index: e.index, ms: toMs(e.utc) }));
      const sortedWalk = [...walk].sort((a, b) => a.ms - b.ms || a.index - b.index);
      ours.sort((a, b) => a.ms - b.ms || a.index - b.index);
      sortedWalk.forEach((w, i) => {
        expect(ours[i].index, `${kind} ${i} index (${w.backward ? 'backward' : 'forward'} crossing)`).toBe(w.index);
        expect(Math.abs(ours[i].ms - w.ms), `${kind} ${i} time`).toBeLessThanOrEqual(1000);
        expect(ours[i].ms).toBeGreaterThanOrEqual(base);
      });
      if (kind === 'sign') {
        expect(walk.length, 'sign entries at this latitude').toBe(expectedSigns);
        expect(walk.filter((w) => w.backward).length, 'a backward crossing exists').toBeGreaterThan(0);
        expect(walk.filter((w) => !w.backward).length).toBe(walk.filter((w) => w.backward).length);
      }
    }
  }, 60_000);
});
