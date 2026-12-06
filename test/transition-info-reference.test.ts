/// <reference types="node" />
/**
 * Transition Information against independent references (work package `lagna-transit`, #148, part of #143).
 * Everything goes through `POST /api/transition-info` (the public contract). Sources of expected values:
 *
 *  1. VENDOR TABLE: KP-Qt `tests/transition-info/main.cpp` lines 20-38 (the original software's 17 rows: Moon,
 *     KP Straight Line (Adjusted), Kuala Lumpur 3 deg 10' N 101 deg 42' E, UTC+8, 2026-11-21 12:50:52-13:05:52,
 *     geocentric, nutation on). The 17 lord stacks must match exactly and in order. A match of the DISPLAYED second is
 *     unreachable by design (KP-Web's KPSTLA is the owner's formula, #29, not KP-Qt's 15-April fractional year, and
 *     it uses astronomy-engine's Delta T, not KP-Qt's fitted one; both are KP-Qt `transitioninfo.cpp` 72-90 and
 *     `livedata/kpAyanamsa.cpp` 23-77). So the TIMES are checked as: (exact root) - (vendor second) - (shift predicted
 *     inside this test from the two KPSTLA formulas and the two Delta T formulas), within 6 arcsec of Moon motion.
 *  2. EXACT LORD GRID: `test/fixtures/transit-oracle.ts` (BigInt, the double is taken as the exact rational it is;
 *     unit 1/(9 x 120^3) degree), compared with `getPositionLords` at 10 000 seeded random longitudes.
 *  3. ROW COUNT ORACLE: the number of rows over a window is the number of shown-stack boundaries between the
 *     longitude at the start and at the end (no sampling), for forward and for always-retrograde bodies.
 *  4. DENSE SAMPLING (0.05 s steps over 15 min, five and six levels) with the public chart pieces.
 *  5. INVARIANTS from KP-Qt `tests/transition-info/main.cpp` 113-150: times do not go backwards and at least one shown level changes
 *     between consecutive rows, for every ayanamsa x body; plus the stack just before / after every root.
 */
import { describe, expect, it } from 'vitest';
import * as Astronomy from 'astronomy-engine';
import app from '../src/index.js';
import { getPositionLords, VIMSHOTTARI_LORDS } from '../src/engine/kp-lords.js';
import { LORD_GRID_PER_DEG, LORD_SNAP_DEG, lordPath, lordPathAtUnits } from '../src/engine/lord-path.js';
import { AYANAMSA_MODES } from '../src/engine/ayanamsa-defs.js';
import { calculateEphemeris } from '../src/engine/ephemeris.js';
import type { AyanamsaMode } from '../src/engine/types.js';
import {
  ABBREVIATION,
  DASHA_ORDER,
  ascendantAt,
  bodyLongitudeAt,
  exactStack,
  expectedStackChanges,
  exactUnits,
  UNITS_PER_DEGREE,
  boundariesAtOrBelow as boundariesAtOrBelowCount,
  stackBoundaries,
  stackOfUnits,
  fastStack,
  wrap180,
  type BodyName,
  type CivilDate,
  type Lord,
} from './fixtures/transit-oracle.js';

// ---------------------------------------------------------------------------------------------------------
// API helper
// ---------------------------------------------------------------------------------------------------------

interface Row {
  time: string;
  dayOffset: number;
  utc: string | number;
  signLord: string;
  starLord: string;
  subLord: string;
  subSubLord: string;
  subSubSubLord: string;
  subSubSubSubLord?: string;
}
interface TransitionResponse {
  body: string;
  ayanamsa: string;
  startUtc: string | number;
  endUtc: string | number;
  levels: unknown;
  rows: Row[];
  warnings: Array<{ code: string; message?: string }>;
  location?: unknown;
}
interface Place {
  latitude: number;
  longitude: number;
  utcOffsetHours: number;
}
const KL: Place = { latitude: 3 + 10 / 60, longitude: 101 + 42 / 60, utcOffsetHours: 8 };
type Body = 'Asc' | BodyName;
const BODIES: Body[] = ['Asc', 'Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn', 'Rahu', 'Ketu'];

const post = (path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const toMs = (v: string | number): number => (typeof v === 'number' ? v : Date.parse(v));

interface Start {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}
const startMsOf = (s: Start, place: Place) =>
  Date.UTC(s.year, s.month - 1, s.day, s.hour, s.minute, s.second) - place.utcOffsetHours * 3_600_000;

async function transition(
  mode: string,
  body: Body,
  start: Start,
  durationSeconds: number,
  place: Place = KL,
  includeSsss?: boolean
): Promise<TransitionResponse> {
  const res = await post('/api/transition-info', {
    ...start, ...place, ayanamsa: mode, body, durationSeconds,
    ...(includeSsss === undefined ? {} : { includeSsss }),
  });
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text) as TransitionResponse;
}

const stackOfRow = (r: Row, levels: 5 | 6): string[] =>
  [r.signLord, r.starLord, r.subLord, r.subSubLord, r.subSubSubLord, ...(levels === 6 ? [r.subSubSubSubLord!] : [])];
const levelsOf = (r: TransitionResponse): 5 | 6 => (r.rows[0].subSubSubSubLord === undefined ? 5 : 6);
const civilOf = (s: Start): CivilDate => ({ ...s });

/** The oracle longitude of a body or the ascendant at a UTC instant (sidereal degrees). */
function longitudeOf(body: Body, utcMs: number, mode: AyanamsaMode, civil: CivilDate, place: Place): number {
  return body === 'Asc'
    ? ascendantAt(utcMs, place.latitude, place.longitude, mode, civil)
    : bodyLongitudeAt(utcMs, body, mode, civil);
}

const WINDOW: Start = { year: 2026, month: 11, day: 21, hour: 12, minute: 50, second: 52 };

// ---------------------------------------------------------------------------------------------------------
// 2. The exact lord grid itself
// ---------------------------------------------------------------------------------------------------------

/** mulberry32, a seeded PRNG so the 10 000 points are the same on every run. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the exact lord grid oracle (BigInt rationals)', () => {
  it('is self-consistent: the known KP anchors', () => {
    // 0 deg Aries = Mars, Ketu star, Ketu sub, Ketu sub-sub (KP: Ashwini starts with Ketu / Ketu / Ketu)
    expect(exactStack(0).lords.slice(0, 4)).toEqual(['Mars', 'Ketu', 'Ketu', 'Ketu']);
    expect(exactStack(360).lords.slice(0, 4)).toEqual(['Mars', 'Ketu', 'Ketu', 'Ketu']);
    // the largest double below 360 is the last cell of Revati (Mercury star). Children run in Vimshottari order from the
    // parent's own lord, so the last child of Mercury is Saturn (the lord before Mercury), and the last child of Saturn is Jupiter.
    const justBelow = exactStack(359.99999999999994);
    expect(justBelow.lords.slice(0, 4)).toEqual(['Jupiter', 'Mercury', 'Saturn', 'Jupiter']);
    expect(justBelow.signIndex).toBe(11);
    expect(justBelow.starIndex).toBe(26);
    // 13 deg 20 min = Bharani: Venus star, Venus sub starts
    expect(exactStack(40 / 3).lords.slice(0, 4)).toEqual(['Mars', 'Venus', 'Venus', 'Venus']);
    // exactly at the sub boundary 0 deg 46'40" (Ketu sub ends, Venus sub starts)
    expect(exactStack(7 * (40 / 3) / 120).lords[2]).toBe('Venus');
    expect(exactStack(7 * (40 / 3) / 120 - 1e-9).lords[2]).toBe('Ketu');
  });

  it('every shown-stack boundary is an integer number of 1/(9 x 120^3) degree units and there are the expected numbers of them', () => {
    const b5 = stackBoundaries(5);
    const b6 = stackBoundaries(6);
    for (const b of b6) expect(Number.isInteger(b)).toBe(true);
    // 27 stars x 9^3 sub-sub-sub cells; sign boundaries add rows only where they fall inside a cell (the 249-table splits)
    expect(b5.length).toBeGreaterThanOrEqual(27 * 729);
    expect(b5.length).toBeLessThanOrEqual(27 * 729 + 11);
    expect(b6.length).toBeGreaterThanOrEqual(27 * 6561);
    expect(b6.length).toBeLessThanOrEqual(27 * 6561 + 11);
    // stack at the first unit of each boundary differs from the stack one unit earlier
    for (let i = 0; i < b5.length; i += 97) {
      const u = BigInt(b5[i]);
      const here = stackOfUnits(u).lords.slice(0, 5).join();
      const before = stackOfUnits(u - 1n).lords.slice(0, 5).join();
      expect(here, `boundary ${b5[i]}`).not.toBe(before);
    }
    // and nothing changes between two boundaries
    for (let i = 1; i < b5.length; i += 331) {
      const mid = BigInt(Math.floor((b5[i - 1] + b5[i]) / 2));
      expect(stackOfUnits(mid).lords.slice(0, 5).join()).toBe(stackOfUnits(BigInt(b5[i - 1])).lords.slice(0, 5).join());
    }
  });

  it('getPositionLords (sign, star, sub, sub-sub) equals the exact oracle at 10 000 seeded random longitudes', () => {
    const rnd = prng(0x4b50);
    const bad: string[] = [];
    for (let i = 0; i < 10_000; i++) {
      const lon = rnd() * 360;
      const p = getPositionLords(lon);
      const o = exactStack(lon);
      const got = [p.signLord, p.starLord, p.subLord, p.subSubLord].join();
      const want = o.lords.slice(0, 4).join();
      if (got !== want) bad.push(`${lon}: ${got} vs ${want}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('src/engine/lord-path.ts against the exact BigInt oracle (all depths) and getPositionLords', () => {
  const lordsOfPath = (lon: number): string[] => {
    const p = lordPath(lon);
    return [
      ['Mars', 'Venus', 'Mercury', 'Moon', 'Sun', 'Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Saturn', 'Jupiter'][p.signIndex],
      DASHA_ORDER[p.starIndex % 9],
      ...p.subIndexes.map((i) => VIMSHOTTARI_LORDS[i]),
    ];
  };

  it('sign, star and all four sub levels equal the oracle at 10 000 seeded random longitudes; sign..sub-sub equal getPositionLords', () => {
    const rnd = prng(0x4b51);
    const bad: string[] = [];
    for (let i = 0; i < 10_000; i++) {
      const lon = rnd() * 360;
      const o = exactStack(lon);
      const got = lordsOfPath(lon);
      if (got.join() !== o.lords.join()) bad.push(`${lon}: ${got.join()} vs ${o.lords.join()}`);
      const p = lordPath(lon);
      if (p.signIndex !== o.signIndex || p.starIndex !== o.starIndex) bad.push(`${lon}: indexes`);
      const g = getPositionLords(lon);
      if ([g.signLord, g.starLord, g.subLord, g.subSubLord].join() !== got.slice(0, 4).join()) bad.push(`${lon}: getPositionLords`);
    }
    expect(bad).toEqual([]);
  });

  it('cells contain the position, tile without overlap, and their edges are exactly where the oracle stack changes', () => {
    const rnd = prng(0x4b52);
    for (let i = 0; i < 2000; i++) {
      const lon = rnd() * 360;
      const p = lordPath(lon);
      const u = BigInt(p.units);
      p.subCells.forEach((cell, level) => {
        expect(cell.startUnits, `${lon} level ${level}`).toBeLessThanOrEqual(p.units);
        expect(cell.endUnits).toBeGreaterThan(p.units);
        // star lord and the sub levels down to this one (the sign is left out: a sign edge can split a cell)
        const lordsTo = (n: bigint) => stackOfUnits(n).lords.slice(1, 3 + level);
        const want = lordsTo(u);
        expect(lordsTo(BigInt(cell.startUnits))).toEqual(want);
        expect(lordsTo(BigInt(cell.endUnits - 1))).toEqual(want);
        // one unit outside the cell the lord path (to this level) is different
        expect(lordsTo(BigInt(cell.startUnits - 1))).not.toEqual(want);
        expect(lordsTo(BigInt(cell.endUnits))).not.toEqual(want);
      });
    }
  });

  it('every boundary is whole units; a longitude within the snap (6.4e-11 deg) below a boundary is on it, further below is not', () => {
    expect(LORD_SNAP_DEG).toBeCloseTo(6.4e-11, 12);
    const rnd = prng(0x4b53);
    for (let i = 0; i < 500; i++) {
      const lon = rnd() * 360;
      const p = lordPath(lon);
      const cell = p.subCells[3];
      const edgeDeg = cell.endUnits / LORD_GRID_PER_DEG;
      const on = lordPath(edgeDeg - LORD_SNAP_DEG * 0.4);
      expect(on.units, 'inside the snap: on the next cell').toBe(cell.endUnits % (360 * LORD_GRID_PER_DEG));
      const off = lordPath(edgeDeg - LORD_SNAP_DEG * 4);
      expect(off.units, 'beyond the snap: still the cell below').toBe(cell.endUnits - 1);
      // exactly on the edge (the nearest double) is the cell that starts there
      expect(lordPath(edgeDeg).units).toBe(cell.endUnits % (360 * LORD_GRID_PER_DEG));
    }
  });

  it('360 deg and just below wrap to Aries / Aswini / Ketu; negative and above-360 longitudes wrap', () => {
    expect(lordsOfPath(360).slice(0, 4)).toEqual(['Mars', 'Ketu', 'Ketu', 'Ketu']);
    expect(lordsOfPath(360 - 1e-12).slice(0, 4)).toEqual(['Mars', 'Ketu', 'Ketu', 'Ketu']);
    expect(lordsOfPath(-1e-3).slice(0, 2)).toEqual(['Jupiter', 'Mercury']);
    expect(lordsOfPath(720 + 40 / 3).slice(0, 3)).toEqual(['Mars', 'Venus', 'Venus']);
    expect(lordPathAtUnits(-1).starIndex).toBe(26);
  });
});

// ---------------------------------------------------------------------------------------------------------
// 1. Vendor table
// ---------------------------------------------------------------------------------------------------------

/** [12-hour clock text, sign, star, sub, sub-sub, sub-sub-sub], KP-Qt tests/transition-info/main.cpp 20-38. */
const VENDOR_ROWS = [
  '12:50:52 Ju Me Ke Ve Ju',
  '12:51:32 Ju Me Ke Ve Sa',
  '12:53:42 Ju Me Ke Ve Me',
  '12:55:38 Ju Me Ke Ve Ke',
  '12:56:25 Ju Me Ke Su Su',
  '12:56:38 Ju Me Ke Su Mo',
  '12:56:58 Ju Me Ke Su Ma',
  '12:57:12 Ju Me Ke Su Ra',
  '12:57:49 Ju Me Ke Su Ju',
  '12:58:22 Ju Me Ke Su Sa',
  '12:59:00 Ju Me Ke Su Me',
  '12:59:35 Ju Me Ke Su Ke',
  '12:59:50 Ju Me Ke Su Ve',
  '01:00:30 Ju Me Ke Mo Mo',
  '01:01:04 Ju Me Ke Mo Ma',
  '01:01:28 Ju Me Ke Mo Ra',
  '01:02:30 Ju Me Ke Mo Ju',
].map((line) => {
  const [clock, ...ab] = line.split(' ');
  const [h12, m, s] = clock.split(':').map(Number);
  const hour = h12 < 12 ? h12 + 12 : h12; // 12-hour clock without AM/PM; the window is 12:50-13:05
  return { seconds: (hour * 60 + m) * 60 + s, lords: ab.map((a) => ABBREVIATION[a]) };
});

/** Delta T (TT - UT) in seconds, astronomy-engine's model (what the web engine uses for the Moon). */
const deltaTWeb = (utcMs: number) => {
  const t = Astronomy.MakeTime(new Date(utcMs));
  return (t.tt - t.ut) * 86400;
};
/**
 * KP-Qt's fitted Delta T, `transitioninfo.cpp` 72-90: 90.08 + 1.185 (Y - 2025) s, less the 0.178 s `kBoundaryAlignSec`
 * that aligns the ceiled seconds with the vendor's (the Moon is evaluated at UT + this).
 */
const deltaTKpQt = (utcMs: number) => {
  const year = 2000 + (2440587.5 + utcMs / 86_400_000 - 2451545.0) / 365.25;
  return 90.08 + 1.185 * (year - 2025) - 0.178;
};
/** The owner's KPSTLA (#29): T x 50.2388475" / 3600, T = (JD - 1827345.5) / 365.25 (no nutation). */
const kpstlaOwner = (utcMs: number) => {
  const jdTt = 2440587.5 + (utcMs + deltaTWeb(utcMs) * 1000) / 86_400_000;
  return (((jdTt - 1827345.5) / 365.25) * 50.2388475) / 3600;
};
/**
 * KP-Qt's KPSTLA (`kpAyanamsa.cpp` 23-77, `kpFracYear` 55): (frac - 291) x 50.2388475" / 3600, frac = the civil year plus the days since
 * 15 April 00:00 over the days of that year (the previous year before 15 April), on the LOCAL civil clock.
 */
const kpstlaKpQt = (localCivil: { year: number; month: number; day: number; hour: number; minute: number; second: number }) => {
  const y = localCivil.year;
  const leap = (n: number) => (n % 4 === 0 && (n % 100 !== 0 || n % 400 === 0) ? 366 : 365);
  const clock = Date.UTC(y, localCivil.month - 1, localCivil.day, localCivil.hour, localCivil.minute, localCivil.second);
  const delta = (clock - Date.UTC(y, 3, 15)) / 86_400_000;
  const frac = delta >= 0 ? y + delta / leap(y) : y - -delta / leap(y - 1);
  return (((frac - 291) * 50.2388475) / 3600);
};

/**
 * Residual of the root times against the vendor seconds after the predicted shift, in seconds:
 *   root - vendor second - (KPSTLA shift + Delta T shift).
 * KP-Qt is built so that ceil(its exact time) is the vendor second, i.e. its exact time is in (vendor - 1, vendor].
 * Derivation of the shift (web minus KP-Qt, both for the same Moon boundary):
 *  - the web KPSTLA is larger by dA = web - KP-Qt degrees, so the Moon must go dA further: dA / (Moon rate) seconds later;
 *  - the web evaluates the Moon at UT + DeltaT_web, KP-Qt at UT + DeltaT_KP-Qt, so for the same UT the web Moon is where
 *    KP-Qt's was (DeltaT_KP-Qt - DeltaT_web) seconds earlier, hence the web reaches the boundary that much later.
 */
const REGRESSION_PIN_RESIDUAL_S = 2.2;

describe('Transition Information vs the vendor table (Moon, KPSTLA, KL 2026-11-21 12:50:52 + 900 s)', () => {
  it('all 17 lord stacks match exactly and in order, and the rows continue after the 17th', async () => {
    const r = await transition('kp_straight_line_adjusted', 'Moon', WINDOW, 900);
    expect(r.body).toBe('Moon');
    expect(r.ayanamsa).toBe('kp_straight_line_adjusted');
    expect(r.rows.length).toBeGreaterThanOrEqual(17);
    VENDOR_ROWS.forEach((v, i) => {
      expect(stackOfRow(r.rows[i], 5), `row ${i}`).toEqual(v.lords);
    });
    expect(r.rows.length, 'rows continue after 01:02:30').toBeGreaterThan(17);
  });

  it('the first row is the state at the window start; every later root is vendor + predicted shift within 6 arcsec of Moon motion', async () => {
    const r = await transition('kp_straight_line_adjusted', 'Moon', WINDOW, 900);
    const startMs = startMsOf(WINDOW, KL);
    expect(toMs(r.rows[0].utc)).toBe(startMs);
    const midnight = Date.UTC(2026, 10, 21) - KL.utcOffsetHours * 3_600_000;
    const civil = { ...WINDOW };
    const qtAya = kpstlaKpQt(civil);
    const residuals: number[] = [];
    const shifts: number[] = [];
    for (let i = 1; i < VENDOR_ROWS.length; i++) {
      const rootMs = toMs(r.rows[i].utc);
      const rootSec = (rootMs - midnight) / 1000;
      const rate = // Moon rate along the ecliptic, degrees per second, at the root (the ephemeris' own speed)
        calculateEphemeris(new Date(rootMs), { ayanamsa: 'kp_straight_line_adjusted' }).planets.find((p) => p.name === 'Moon')!
          .speedLongitudeDegPerDay / 86400;
      const shiftKpstla = (kpstlaOwner(rootMs) - qtAya) / rate;
      const shiftDeltaT = deltaTKpQt(rootMs) - deltaTWeb(rootMs);
      const residual = rootSec - VENDOR_ROWS[i].seconds - (shiftKpstla + shiftDeltaT);
      residuals.push(residual);
      shifts.push(shiftKpstla + shiftDeltaT);
      // 6 arcsec = the pinned Moon tolerance of ephemeris-reference.test.ts; divided by the Moon's rate
      const tolerance = 6 / 3600 / rate;
      expect(Math.abs(residual), `row ${i} (${VENDOR_ROWS[i].seconds} s): residual ${residual.toFixed(2)} s`).toBeLessThanOrEqual(tolerance);
      // REGRESSION PIN (tighter than the acceptance bound above): measured 2026-12-07 the residuals lie between -1.68 s and
      // -0.69 s (KP-Qt's exact time is in (vendor - 1 s, vendor], the rest is the 0.1-0.2 s ephemeris offset), pin 2.2 s.
      expect(Math.abs(residual), `row ${i} regression pin`).toBeLessThanOrEqual(REGRESSION_PIN_RESIDUAL_S);
    }
    // the predicted shift is what it is claimed to be: tens of seconds, not noise (guards a test that predicts nothing)
    expect(Math.min(...shifts)).toBeGreaterThan(20);
    expect(Math.max(...shifts)).toBeLessThan(60);
    console.info(
      'vendor residuals (s):', residuals.map((x) => x.toFixed(2)).join(' '),
      '| predicted shift (s):', shifts[0].toFixed(2), '..', shifts[shifts.length - 1].toFixed(2)
    );
  });

  it('the displayed time is the local second the root is in, ceiled; day offset and window end are consistent', async () => {
    const r = await transition('kp_straight_line_adjusted', 'Moon', WINDOW, 900);
    const midnight = Date.UTC(2026, 10, 21) - KL.utcOffsetHours * 3_600_000;
    const endSec = (startMsOf(WINDOW, KL) - midnight) / 1000 + 900;
    expect(toMs(r.endUtc) - toMs(r.startUtc)).toBe(900_000);
    for (const row of r.rows) {
      const sec = (toMs(row.utc) - midnight) / 1000;
      const shown = Math.ceil(sec - 1e-9);
      const p = (n: number) => String(n).padStart(2, '0');
      expect(row.time).toBe(`${p(Math.floor(shown / 3600) % 24)}:${p(Math.floor(shown / 60) % 60)}:${p(shown % 60)}`);
      expect(row.dayOffset).toBe(Math.floor(shown / 86400));
      expect(shown).toBeLessThanOrEqual(endSec);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// 5. Invariants: every ayanamsa x every body
// ---------------------------------------------------------------------------------------------------------

const succ = (l: string, by: number) => DASHA_ORDER[(DASHA_ORDER.indexOf(l as Lord) + by + 9) % 9];

/**
 * Sub-lord continuity (Vimshottari from the star lord). Between two consecutive rows, find the first (highest) level
 * whose lord changed. If it is level >= 2 (a sub or deeper) then the lords above are the same cell, whose children run
 * through the Vimshottari order starting from the cell's own lord, so the changed lord must be the next one in that order
 * (forward motion) or the previous one (backward motion), and every deeper lord restarts: the changed lord itself when
 * moving forward, the lord just before it when moving backward (the last child of the new cell, which is the lord
 * before the cell's own in the cycle).
 */
function checkContinuity(prev: string[], cur: string[], forward: boolean, label: string): void {
  const k = cur.findIndex((l, i) => l !== prev[i]);
  expect(k, `${label}: at least one shown lord changes`).toBeGreaterThanOrEqual(0);
  if (k >= 2) {
    expect(cur[k], `${label}: level ${k} steps by one in the Vimshottari order`).toBe(succ(prev[k], forward ? 1 : -1));
  }
  if (k >= 1) {
    for (let j = k + 1; j < cur.length; j++) {
      // a child cell is entered at its first child (the cell's own lord) going forward, at its last (the lord before) going back
      expect(cur[j], `${label}: level ${j} restarts after a change at level ${k}`).toBe(forward ? cur[j - 1] : succ(cur[j - 1], -1));
    }
  }
}

/** Direction of travel of the oracle longitude at an instant: true for increasing longitude. */
const movesForward = (body: Body, t: number, mode: AyanamsaMode, civil: CivilDate, place: Place) =>
  wrap180(longitudeOf(body, t + 500, mode, civil, place) - longitudeOf(body, t - 500, mode, civil, place)) > 0;

/** Check every row of a response against the oracle. `delta` of the shifted evaluations is derived per row. */
function verifyRows(r: TransitionResponse, body: Body, mode: AyanamsaMode, start: Start, place: Place, label: string): void {
  const civil = civilOf(start);
  const levels = levelsOf(r);
  const lordsAt = (t: number) => exactStack(longitudeOf(body, t, mode, civil, place)).lords.slice(0, levels);
  expect(toMs(r.rows[0].utc), `${label}: first row is the start`).toBe(startMsOf(start, place));
  expect(stackOfRow(r.rows[0], levels), `${label}: first row = stack at the start`).toEqual(lordsAt(toMs(r.rows[0].utc)));
  for (let i = 1; i < r.rows.length; i++) {
    const t = toMs(r.rows[i].utc);
    const tPrev = toMs(r.rows[i - 1].utc);
    expect(t, `${label} row ${i}: times do not go backwards`).toBeGreaterThanOrEqual(tPrev);
    const prev = stackOfRow(r.rows[i - 1], levels);
    const cur = stackOfRow(r.rows[i], levels);
    const forward = movesForward(body, t, mode, civil, place);
    checkContinuity(prev, cur, forward, `${label} row ${i}`);
    // stack 1 ms before the root = previous row, 1 ms after = this row. A slow body moves less than the floating-point
    // noise of the ephemeris in 1 ms, so the offset is widened until the body has moved 2e-9 degrees (at most 2 s).
    const per1s = Math.abs(wrap180(longitudeOf(body, t + 500, mode, civil, place) - longitudeOf(body, t - 500, mode, civil, place)));
    const delta = Math.min(2000, Math.max(1, Math.ceil(2e-9 / (per1s / 1000))));
    const nextT = i + 1 < r.rows.length ? toMs(r.rows[i + 1].utc) : Infinity;
    if (t - delta > tPrev && t + delta < nextT) {
      expect(lordsAt(t - delta), `${label} row ${i}: stack ${delta} ms before the root`).toEqual(prev);
      expect(lordsAt(t + delta), `${label} row ${i}: stack ${delta} ms after the root`).toEqual(cur);
    }
  }
}

describe('Transition Information invariants, 15 min window at KL, every ayanamsa x every body', () => {
  it.each(AYANAMSA_MODES.map((m) => [m]))('%s', async (mode) => {
    for (const body of BODIES) {
      const r = await transition(mode, body, WINDOW, 900);
      expect(r.body).toBe(body);
      expect(r.rows.length, `${mode} ${body}`).toBeGreaterThanOrEqual(1);
      verifyRows(r, body, mode, WINDOW, KL, `${mode}/${body}`);
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------
// 3. Row-count oracle over long windows (no sampling)
// ---------------------------------------------------------------------------------------------------------

describe('Transition Information row counts equal the number of shown-stack boundaries crossed', () => {
  const D: Start = { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 };
  it.each([
    ['Moon', 86400, 5],
    ['Sun', 86400, 5],
    ['Mercury', 86400, 5],
    ['Venus', 86400, 5],
    ['Jupiter', 86400, 5],
    ['Saturn', 86400, 5],
    ['Rahu', 86400, 5],
    ['Ketu', 86400, 5],
    ['Asc', 3600, 5],
    ['Moon', 3000, 6],
    ['Rahu', 86400, 6],
  ] as const)('%s, %i s, %i levels', async (body, seconds, levels) => {
    const mode: AyanamsaMode = 'kp_new';
    const r = await transition(mode, body, D, seconds, KL, levels === 6);
    expect(levelsOf(r)).toBe(levels);
    const t0 = startMsOf(D, KL);
    const t1 = t0 + seconds * 1000;
    const lon0 = longitudeOf(body, t0, mode, civilOf(D), KL);
    const lon1 = longitudeOf(body, t1, mode, civilOf(D), KL);
    // The count formula needs a body that does not turn back inside the window (a station is covered by the dense
    // tests below): its direction is the same at the start and at the end, and the nodes are always retrograde.
    const forward = movesForward(body, t0, mode, civilOf(D), KL);
    expect(movesForward(body, t1, mode, civilOf(D), KL), `${body} keeps its direction`).toBe(forward);
    if (body === 'Rahu' || body === 'Ketu') expect(forward).toBe(false);
    const expected = 1 + expectedStackChanges(levels, lon0, lon1, forward);
    expect(r.rows.length, `${body} ${seconds}s`).toBe(expected);
    verifyRows(r, body, mode, D, KL, `${body}/${seconds}`);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------
// 4. Dense sampling oracle
// ---------------------------------------------------------------------------------------------------------

/** Sample the oracle every `stepMs` and list (bracket, new stack) at every change of the first `levels` lords. */
function denseChanges(
  body: Body, mode: AyanamsaMode, start: Start, place: Place, durationMs: number, stepMs: number, levels: 5 | 6
): { first: string[]; changes: Array<{ lo: number; hi: number; stack: string[] }> } {
  const t0 = startMsOf(start, place);
  const civil = civilOf(start);
  const stackAt = (t: number) => fastStack(longitudeOf(body, t, mode, civil, place)).lords.slice(0, levels) as string[];
  let prev = stackAt(t0);
  const first = prev;
  const changes: Array<{ lo: number; hi: number; stack: string[] }> = [];
  for (let t = t0 + stepMs; t <= t0 + durationMs; t += stepMs) {
    const cur = stackAt(t);
    if (cur.join() !== prev.join()) changes.push({ lo: t - stepMs, hi: t, stack: cur });
    prev = cur;
  }
  return { first, changes };
}

function compareDense(r: TransitionResponse, dense: ReturnType<typeof denseChanges>, levels: 5 | 6, label: string): void {
  expect(stackOfRow(r.rows[0], levels), `${label}: first`).toEqual(dense.first);
  expect(r.rows.length - 1, `${label}: number of changes`).toBe(dense.changes.length);
  dense.changes.forEach((c, i) => {
    const row = r.rows[i + 1];
    expect(stackOfRow(row, levels), `${label}: change ${i}`).toEqual(c.stack);
    const t = toMs(row.utc);
    // the root lies in (lo, hi]; the API rounds to a millisecond, so allow 1 ms either side
    expect(t, `${label}: change ${i} root`).toBeGreaterThanOrEqual(c.lo - 1);
    expect(t, `${label}: change ${i} root`).toBeLessThanOrEqual(c.hi + 1);
  });
}

describe('Transition Information vs dense sampling (0.05 s steps over 15 min, five and six levels)', () => {
  it.each([
    ['kp_straight_line_adjusted', 'Moon'],
    ['kp_new', 'Asc'],
    ['lahiri', 'Sun'],
    ['kp_ayanamsa', 'Moon'],
  ] as const)('%s %s', async (mode, body) => {
    const r = await transition(mode, body, WINDOW, 900);
    const dense = denseChanges(body, mode, WINDOW, KL, 900_000, 50, 5);
    compareDense(r, dense, 5, `${mode}/${body}`);
  }, 60_000);

  it('the sixth level (includeSsss) is the same oracle at six levels (the smallest sixth-level cell is 0.55 s of Moon motion)', async () => {
    const mode: AyanamsaMode = 'kp_straight_line_adjusted';
    const r = await transition(mode, 'Moon', WINDOW, 900, KL, true);
    expect(levelsOf(r)).toBe(6);
    const dense = denseChanges('Moon', mode, WINDOW, KL, 900_000, 50, 6);
    expect(dense.changes.length).toBeGreaterThan(40);
    compareDense(r, dense, 6, 'Moon/6 levels');
  }, 60_000);

  it('the 6-level table projected to 5 levels is the 5-level table (same roots)', async () => {
    const five = await transition('kp_new', 'Moon', WINDOW, 900, KL);
    const six = await transition('kp_new', 'Moon', WINDOW, 900, KL, true);
    const projected: Array<{ stack: string; t: number }> = [];
    for (const row of six.rows) {
      const stack = stackOfRow(row, 5).join();
      if (projected.length === 0 || projected[projected.length - 1].stack !== stack) projected.push({ stack, t: toMs(row.utc) });
    }
    expect(projected.length).toBe(five.rows.length);
    five.rows.forEach((row, i) => {
      expect(stackOfRow(row, 5).join()).toBe(projected[i].stack);
      expect(Math.abs(toMs(row.utc) - projected[i].t)).toBeLessThanOrEqual(1);
    });
    expect(six.rows.length).toBeGreaterThan(five.rows.length);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------------------------------------

/** First instant in [from, to] where the sidereal longitude of `body` reaches `target` (increasing), bisected to 1 ms. */
function findLongitude(body: Body, mode: AyanamsaMode, civil: CivilDate, target: number, from: number, to: number): number {
  const step = 600_000;
  let a = from;
  for (let t = from + step; t <= to; t += step) {
    if (wrap180(longitudeOf(body, a, mode, civil, KL) - target) < 0 && wrap180(longitudeOf(body, t, mode, civil, KL) - target) >= 0) {
      let lo = a;
      let hi = t;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (wrap180(longitudeOf(body, mid, mode, civil, KL) - target) < 0) lo = mid;
        else hi = mid;
      }
      return hi;
    }
    a = t;
  }
  throw new Error(`${body} does not reach ${target} in the range`);
}

describe('Transition Information edge cases', () => {
  it('360 -> 0: Revati -> Aswini and Pisces -> Aries (Moon crossing 0 deg sidereal)', async () => {
    const mode: AyanamsaMode = 'kp_new';
    const civil: CivilDate = { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 };
    const cross = findLongitude('Moon', mode, civil, 0, Date.UTC(2026, 10, 21, 12), Date.UTC(2026, 10, 24));
    const startMs = cross - 5 * 60_000;
    const d = new Date(startMs + KL.utcOffsetHours * 3_600_000);
    const start: Start = {
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
    };
    const r = await transition(mode, 'Moon', start, 600);
    const rootIndex = r.rows.findIndex((row, i) => i > 0 && row.signLord === 'Mars' && r.rows[i - 1].signLord === 'Jupiter');
    expect(rootIndex, 'a row where the sign lord goes Jupiter -> Mars').toBeGreaterThan(0);
    const before = stackOfRow(r.rows[rootIndex - 1], 5);
    const after = stackOfRow(r.rows[rootIndex], 5);
    expect(before.slice(0, 2)).toEqual(['Jupiter', 'Mercury']); // Pisces, Revati
    expect(after).toEqual(['Mars', 'Ketu', 'Ketu', 'Ketu', 'Ketu']); // Aries, Aswini, first cell
    expect(Math.abs(toMs(r.rows[rootIndex].utc) - cross)).toBeLessThanOrEqual(2);
    verifyRows(r, 'Moon', mode, start, KL, 'Moon across 0 deg');
    // the rows before the wrap run through the last cells of Revati (Mercury sub ... ), none is skipped
    const dense = denseChanges('Moon', mode, start, KL, 600_000, 50, 5);
    compareDense(r, dense, 5, 'Moon across 0 deg');
  }, 60_000);

  it('a window that starts exactly on a root: no zero-length duplicate, the first row is the stack at the start', async () => {
    const mode: AyanamsaMode = 'kp_straight_line_adjusted';
    const base = await transition(mode, 'Moon', WINDOW, 900);
    const root = toMs(base.rows[5].utc);
    // NOTE: relies on the route accepting a fractional `utcOffsetHours` (it is a float field). If that validation is ever
    // tightened to whole minutes this test must move to another way of landing on a root; that is not an engine regression.
    // The seconds field is a whole number, so put the start ON the root with the UTC offset: the same local clock second
    // as the root's, and an offset (a fraction of an hour) that makes that clock read exactly the root instant.
    const d = new Date(root + KL.utcOffsetHours * 3_600_000);
    const start: Start = {
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
    };
    const place: Place = { ...KL, utcOffsetHours: (Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute, start.second) - root) / 3_600_000 };
    const r = await transition(mode, 'Moon', start, 120, place);
    expect(Math.abs(toMs(r.rows[0].utc) - root)).toBeLessThanOrEqual(1);
    const startMs = toMs(r.rows[0].utc);
    expect(stackOfRow(r.rows[0], 5)).toEqual(exactStack(bodyLongitudeAt(startMs, 'Moon', mode, civilOf(start))).lords.slice(0, 5));
    for (let i = 1; i < r.rows.length; i++) {
      expect(stackOfRow(r.rows[i], 5).join(), `row ${i} differs from the row before`).not.toBe(stackOfRow(r.rows[i - 1], 5).join());
    }
    // the boundary at the start is either the state at the start or, when the start is a hair before it, the next row 1-2 ms later
    const before = exactStack(bodyLongitudeAt(root - 2, 'Moon', mode, civilOf(start))).lords.slice(0, 5);
    const after = exactStack(bodyLongitudeAt(root + 2, 'Moon', mode, civilOf(start))).lords.slice(0, 5);
    expect(before).not.toEqual(after); // the start really is on a boundary
    const first = stackOfRow(r.rows[0], 5);
    if (first.join() === before.join()) expect(toMs(r.rows[1].utc) - startMs).toBeLessThanOrEqual(2);
    else expect(first).toEqual(after);
  });

  it('Saturn can have zero changes: one row, the state at the start', async () => {
    const mode: AyanamsaMode = 'kp_new';
    const start: Start = { year: 2026, month: 11, day: 21, hour: 12, minute: 0, second: 0 };
    const r = await transition(mode, 'Saturn', start, 60);
    expect(r.rows).toHaveLength(1);
    expect(toMs(r.rows[0].utc)).toBe(startMsOf(start, KL));
    expect(r.rows[0].time).toBe('12:00:00');
    expect(r.rows[0].dayOffset).toBe(0);
    const t0 = startMsOf(start, KL);
    const forward = movesForward('Saturn', t0, mode, civilOf(start), KL); // retrograde in Nov 2026: the count is direction aware
    expect(expectedStackChanges(5, longitudeOf('Saturn', t0, mode, civilOf(start), KL),
      longitudeOf('Saturn', t0 + 60_000, mode, civilOf(start), KL), forward)).toBe(0);
  });

  it('Rahu and Ketu are always retrograde and Ketu is Rahu + 180 deg: their rows run backwards through the lord order', async () => {
    const mode: AyanamsaMode = 'kp_new';
    for (const body of ['Rahu', 'Ketu'] as const) {
      const r = await transition(mode, body, { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 }, 86400);
      expect(r.rows.length).toBeGreaterThanOrEqual(2); // 190 arcsec/day over cells of about 66 arcsec
      for (let i = 1; i < r.rows.length; i++) {
        const t = toMs(r.rows[i].utc);
        expect(movesForward(body, t, mode, civilOf(WINDOW), KL), `${body} row ${i}`).toBe(false);
      }
    }
    const rahu = bodyLongitudeAt(Date.UTC(2026, 10, 21), 'Rahu', 'kp_new', civilOf(WINDOW));
    const ketu = bodyLongitudeAt(Date.UTC(2026, 10, 21), 'Ketu', 'kp_new', civilOf(WINDOW));
    expect(Math.abs(wrap180(ketu - rahu - 180))).toBeLessThan(1e-9);
  });

  it('a 24 h Moon window: rows between 600 and 900, at least one shown lord changes each time', async () => {
    const mode: AyanamsaMode = 'kp_new';
    const start: Start = { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 };
    const r = await transition(mode, 'Moon', start, 86400);
    expect(r.rows.length).toBeGreaterThan(600);
    expect(r.rows.length).toBeLessThan(900);
    expect(toMs(r.endUtc) - toMs(r.startUtc)).toBe(86_400_000);
    // the last row's displayed second may be on the next local day
    expect(r.rows[r.rows.length - 1].dayOffset).toBeLessThanOrEqual(1);
  });

  it('local New Year with kp_straight_line: the civil year at the window start is used across midnight', async () => {
    const mode: AyanamsaMode = 'kp_straight_line';
    const start: Start = { year: 2026, month: 12, day: 31, hour: 23, minute: 50, second: 0 };
    const r = await transition(mode, 'Moon', start, 1200); // runs to 00:10 on 1 Jan 2027
    expect(r.rows.length).toBeGreaterThan(5);
    expect(r.rows.some((row) => row.dayOffset === 1)).toBe(true);
    verifyRows(r, 'Moon', mode, start, KL, 'kp_straight_line over New Year'); // oracle frozen at 2026-12-31
    const dense = denseChanges('Moon', mode, start, KL, 1_200_000, 50, 5);
    compareDense(r, dense, 5, 'kp_straight_line over New Year');
    // Using 2027 after midnight would move the Moon boundaries by 50.24"/0.55"/s = about 90 s; the dense comparison above
    // (frozen 2026) would not hold to 1 ms if the module stepped the year at midnight.
  }, 60_000);

  it('Mercury, Mars and Venus at a station: the turn-back is a boundary crossed out and back; rows equal dense sampling over 24 h', async () => {
    const mode: AyanamsaMode = 'kp_new';
    const civilOfMs = (): CivilDate => ({ year: 2026, month: 1, day: 1, hour: 0, minute: 0, second: 0 }); // not used by kp_new
    // Six levels: Mars covers only 0.0015 deg in 12 h at its station, so a fifth-level boundary (0.018 deg apart on average)
    // is rarely within reach, a sixth-level one (0.002 deg) usually is.
    const bounds = stackBoundaries(6);
    const found: Array<{ body: BodyName; ms: number; gapDeg: number }> = [];
    for (const s of [2026, 2027, 2028, 2029].flatMap((y) => stationsInYear(y, ['Mercury', 'Mars', 'Venus']))) {
      // Longitude at the turning point, and the distance to the nearest shown-stack boundary on the side the body came from.
      const lon = bodyLongitudeAt(s.ms, s.body, mode, civilOfMs());
      const wasForward = movesForward(s.body, s.ms - 6 * 3_600_000, mode, civilOfMs(), KL); // direct -> retrograde station: forward before
      const u = Number(exactUnits(lon));
      const idx = boundariesAtOrBelowCount(bounds, u);
      const gapUnits = wasForward ? u - bounds[idx - 1] : bounds[idx % bounds.length] - u; // came from below (max) or above (min)
      const gapDeg = gapUnits / Number(UNITS_PER_DEGREE);
      // the body must get past that boundary within 12 h of the turn on both sides (the turn is a parabola in time)
      const reach = Math.min(
        Math.abs(wrap180(bodyLongitudeAt(s.ms - 12 * 3_600_000, s.body, mode, civilOfMs()) - lon)),
        Math.abs(wrap180(bodyLongitudeAt(s.ms + 12 * 3_600_000, s.body, mode, civilOfMs()) - lon))
      );
      if (gapDeg > 2e-4 && gapDeg < 0.6 * reach && found.filter((f) => f.body === s.body).length < 1) found.push({ ...s, gapDeg });
    }
    expect(new Set(found.map((f) => f.body)), 'a usable station for each of the three planets').toEqual(new Set(['Mercury', 'Mars', 'Venus']));
    for (const s of found) {
      const t0 = s.ms - 12 * 3_600_000;
      const d = new Date(t0 + KL.utcOffsetHours * 3_600_000);
      const start: Start = {
        year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
        hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
      };
      const label = `${s.body} station ${new Date(s.ms).toISOString()} (boundary ${s.gapDeg.toFixed(5)} deg from the turning point)`;
      const r = await transition(mode, s.body, start, 86400, KL, true);
      expect(levelsOf(r)).toBe(6);
      expect(r.rows.length, label).toBeGreaterThanOrEqual(3); // the start state, the crossing out, the crossing back
      verifyRows(r, s.body, mode, start, KL, label);
      const dirs = r.rows.slice(1).map((row) => movesForward(s.body, toMs(row.utc), mode, civilOf(start), KL));
      expect(new Set(dirs).size, `${label}: rows were produced going both ways`).toBe(2);
      const dense = denseChanges(s.body, mode, start, KL, 86_400_000, 10_000, 6);
      for (let i = 2; i < r.rows.length; i++) {
        expect(toMs(r.rows[i].utc) - toMs(r.rows[i - 1].utc), `${label}: rows closer than 3 sampling steps`).toBeGreaterThan(30_000);
      }
      compareDense(r, dense, 6, label);
    }
  }, 120_000);

  it('the row cap: 2000 rows, a longer table is a 400 that says to shorten the window or lower the depth (no partial table)', async () => {
    const day: Start = { year: 2026, month: 11, day: 21, hour: 0, minute: 0, second: 0 };
    const asc = await post('/api/transition-info', { ...day, ...KL, ayanamsa: 'kp_new', body: 'Asc', durationSeconds: 86400 });
    expect(asc.status).toBe(400);
    const j = (await asc.json()) as { error: string; rows?: unknown };
    expect(j.error).toMatch(/2000/);
    expect(j.error).toMatch(/shorten|shorter|lower|depth/i);
    expect(j.rows).toBeUndefined();
    const moon6 = await post('/api/transition-info', { ...day, ...KL, ayanamsa: 'kp_new', body: 'Moon', durationSeconds: 86400, includeSsss: true });
    expect(moon6.status).toBe(400);
    // just under the cap works: an hour of Asc at 5 levels is about 800 rows, 2.4 h at most
    const hour = await transition('kp_new', 'Asc', day, 3600);
    expect(hour.rows.length).toBeGreaterThan(500);
    expect(hour.rows.length).toBeLessThanOrEqual(2000);
  }, 60_000);

  it('Tromso (69.65 N): the ascendant table has a polar_fallback warning; 66.5 N does not', async () => {
    const tromso: Place = { latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1 };
    const r = await transition('kp_new', 'Asc', WINDOW, 900, tromso);
    expect(r.warnings.map((w) => w.code)).toContain('polar_fallback');
    for (let i = 1; i < r.rows.length; i++) expect(toMs(r.rows[i].utc)).toBeGreaterThanOrEqual(toMs(r.rows[i - 1].utc));
    const edge: Place = { latitude: 66.5, longitude: 25.0, utcOffsetHours: 2 };
    const ok = await transition('kp_new', 'Asc', WINDOW, 900, edge);
    expect(ok.warnings.map((w) => w.code)).not.toContain('polar_fallback');
    verifyRows(ok, 'Asc', 'kp_new', WINDOW, edge, 'Asc 66.5 N');
  });
});

/** Dates (UTC ms, to the minute) in `year` where a body's longitude speed changes sign, by a 6 h scan and bisection. */
function stationsInYear(year: number, bodies: BodyName[]): Array<{ body: BodyName; ms: number }> {
  const out: Array<{ body: BodyName; ms: number }> = [];
  const speed = (b: BodyName, t: number) =>
    calculateEphemeris(new Date(t), { ayanamsa: 'kp_new' }).planets.find((p) => p.name === b)!.speedLongitudeDegPerDay;
  for (const body of bodies) {
    let prev = speed(body, Date.UTC(year, 0, 1));
    for (let t = Date.UTC(year, 0, 1) + 6 * 3_600_000 * 4; t < Date.UTC(year + 1, 0, 1); t += 6 * 3_600_000 * 4) {
      const cur = speed(body, t);
      if (prev * cur < 0) {
        let lo = t - 6 * 3_600_000 * 4;
        let hi = t;
        while (hi - lo > 60_000) {
          const mid = (lo + hi) / 2;
          if (speed(body, lo) * speed(body, mid) <= 0) hi = mid;
          else lo = mid;
        }
        out.push({ body, ms: Math.round(hi / 1000) * 1000 });
      }
      prev = cur;
    }
  }
  return out;
}
