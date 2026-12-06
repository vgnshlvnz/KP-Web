import { describe, it, expect } from 'vitest';
import app from '../src/index.js';
import { calculateChart } from '../src/engine/index.js';
import { buildDashaTree, locateDasha, DASHA_UNIT_MS, type DashaLevel } from '../src/engine/dasha-locate.js';
import { DASHA_YEAR_DAYS, NEAR_BOUNDARY_THRESHOLD_ARCSEC } from '../src/engine/conventions.js';
import { NAKSHATRA_SPAN_DEG } from '../src/engine/kp-lords.js';
import type { ChartCalculationOptions, DateTimeLocation } from '../src/engine/types.js';

/**
 * Independent oracle and KP-Qt reference cases for the four-level Vimshottari tree
 * (work package `dasha-sookshma-locate`, #144, tracking #143).
 *
 * Written by the test author from the DEFINITION, before and apart from `src/engine/dasha-locate.ts`.
 * The oracle below is exact BigInt arithmetic and imports nothing from the engine; it is not a
 * re-implementation of the writer's algorithm (it is a plain scan over closed-form window lengths).
 *
 * Definition (KP-Qt `.claude/skills/kp-rules/SKILL.md` section 4 and 10):
 *  - star lords repeat Ke Ve Su Mo Ma Ra Ju Sa Me from Ashwini, 27 nakshatras of 40/3 degrees;
 *  - dasha years Ke7 Ve20 Su6 Mo10 Ma7 Ra18 Ju16 Sa19 Me17, total 120;
 *  - every period is divided among the nine lords in proportion to years/120, starting from the
 *    period's own lord, in the same cyclic order, at every level.
 * One unit = 1/120^3 year. With Y the lord years, the length in units is
 *   dasha     Yd * 120^3
 *   bhukti    Yd*Yb * 120^2
 *   antara    Yd*Yb*Ya * 120
 *   sookshma  Yd*Yb*Ya*Ys
 * all integers, so no window ever needs rounding.
 *
 * Hand derivation of the Ketu-start case (sequence starting at the Ashwini dasha, Ketu first):
 *  - first window: Ketu, Ketu, Ketu, Ketu = 7*7*7*7 = 2401 units.
 *  - dasha order Ke Ve Su Mo Ma Ra Ju Sa Me, so the last dasha is Mercury. Its bhukti order starts
 *    at Mercury (Me Ke Ve Su Mo Ma Ra Ju Sa), so the last bhukti is Saturn. Its antara order starts
 *    at Saturn (Sa Me Ke Ve Su Mo Ma Ra Ju), so the last antara is Jupiter. Its sookshma order
 *    starts at Jupiter (Ju Sa Me Ke Ve Su Mo Ma Ra), so the last sookshma is Rahu.
 *    Last window: Mercury, Saturn, Jupiter, Rahu = 17*19*16*18 = 93024 units.
 */

// ---------------------------------------------------------------------------
// The oracle (no imports from src/)
// ---------------------------------------------------------------------------

const ORDER = ['Ketu', 'Venus', 'Sun', 'Moon', 'Mars', 'Rahu', 'Jupiter', 'Saturn', 'Mercury'] as const;
type Lord = (typeof ORDER)[number];
const YEARS: Record<Lord, bigint> = {
  Ketu: 7n, Venus: 20n, Sun: 6n, Moon: 10n, Mars: 7n, Rahu: 18n, Jupiter: 16n, Saturn: 19n, Mercury: 17n,
};
const UNITS_PER_YEAR = 120n ** 3n; // 1_728_000
const SEQUENCE_UNITS = 120n * UNITS_PER_YEAR; // 120 years

interface Window {
  lords: [Lord, Lord, Lord, Lord];
  /** Units from the start of the sequence (the start of the first dasha window), half-open [start, end). */
  start: bigint;
  end: bigint;
}

/** Length in units of a period whose chain of lords (outermost first) is `chain`. */
function lengthUnits(chain: readonly Lord[]): bigint {
  let product = 1n;
  for (const l of chain) product *= YEARS[l];
  return product * 120n ** BigInt(4 - chain.length);
}

/** The nine lords in cyclic order starting from `lord`. */
function cycleFrom(lord: Lord): Lord[] {
  const i = ORDER.indexOf(lord);
  return Array.from({ length: 9 }, (_, k) => ORDER[(i + k) % 9]);
}

/** All 6561 sookshma windows of the sequence whose first dasha is `first`, in time order. */
function oracleWindows(first: Lord): Window[] {
  const out: Window[] = [];
  let t = 0n;
  for (const d of cycleFrom(first)) {
    for (const b of cycleFrom(d)) {
      for (const a of cycleFrom(b)) {
        for (const s of cycleFrom(a)) {
          const len = lengthUnits([d, b, a, s]);
          out.push({ lords: [d, b, a, s], start: t, end: t + len });
          t += len;
        }
      }
    }
  }
  return out;
}

const oracleCache = new Map<Lord, Window[]>();
function windowsFor(first: Lord): Window[] {
  let w = oracleCache.get(first);
  if (!w) oracleCache.set(first, (w = oracleWindows(first)));
  return w;
}

/** The sookshma window holding `offset` units from the sequence start, or null outside [0, 120y). */
function oracleAt(first: Lord, offset: bigint): Window | null {
  if (offset < 0n || offset >= SEQUENCE_UNITS) return null;
  const w = windowsFor(first);
  let lo = 0;
  let hi = w.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (w[mid].start <= offset) lo = mid;
    else hi = mid - 1;
  }
  return w[lo];
}

/** Exact binary64 value as a fraction: value = num / 2^shift (num, shift >= 0, value >= 0). */
function exactDouble(x: number): { num: bigint; shift: bigint } {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, x);
  const bits = dv.getBigUint64(0);
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  if (exp === 0) return { num: frac, shift: 1074n };
  const mant = frac | (1n << 52n);
  const e = exp - 1075; // value = mant * 2^e
  return e >= 0 ? { num: mant << BigInt(e), shift: 0n } : { num: mant, shift: BigInt(-e) };
}

/**
 * Moon longitude (a double, taken as exact) to the birth nakshatra index and the EXACT elapsed units of
 * that nakshatra's dasha, as a fraction `elapsedNum / elapsedDen` (nakshatra span taken as exactly 40/3 degrees).
 *   elapsed = (moon - n*40/3) / (40/3) * Y * 120^3 = (3*moon - 40n) * Y * 120^3 / 40
 */
function oracleBirth(moonDeg: number): { nak: number; lord: Lord; elapsedNum: bigint; elapsedDen: bigint } {
  const { num, shift } = exactDouble(moonDeg); // moon = num / 2^shift
  const den = 1n << shift;
  // nak = floor(3*moon/40) = floor(3*num / (40*den))
  const nak = Number((3n * num) / (40n * den));
  const lord = ORDER[nak % 9];
  const elapsedNum = (3n * num - 40n * BigInt(nak) * den) * YEARS[lord] * UNITS_PER_YEAR;
  return { nak, lord, elapsedNum, elapsedDen: 40n * den };
}

/** Floor of the exact elapsed units. */
function oracleElapsedFloor(moonDeg: number): { nak: number; lord: Lord; elapsed: bigint; exactlyOnUnit: boolean } {
  const b = oracleBirth(moonDeg);
  return { nak: b.nak, lord: b.lord, elapsed: b.elapsedNum / b.elapsedDen, exactlyOnUnit: b.elapsedNum % b.elapsedDen === 0n };
}

// ---------------------------------------------------------------------------
// The oracle checked against hand arithmetic
// ---------------------------------------------------------------------------

describe('oracle: hand-derived Ketu-start sequence', () => {
  const w = windowsFor('Ketu');

  it('has 6561 windows covering exactly 120 years', () => {
    expect(w).toHaveLength(6561);
    expect(w[0].start).toBe(0n);
    expect(w[6560].end).toBe(SEQUENCE_UNITS);
    expect(SEQUENCE_UNITS).toBe(207_360_000n);
  });

  it('first window is Ketu-Ketu-Ketu-Ketu = 2401 units', () => {
    expect(w[0].lords).toEqual(['Ketu', 'Ketu', 'Ketu', 'Ketu']);
    expect(w[0].end - w[0].start).toBe(2401n);
    expect(7n * 7n * 7n * 7n).toBe(2401n);
  });

  it('last window is Mercury-Saturn-Jupiter-Rahu = 93024 units', () => {
    expect(w[6560].lords).toEqual(['Mercury', 'Saturn', 'Jupiter', 'Rahu']);
    expect(w[6560].end - w[6560].start).toBe(93_024n);
    expect(17n * 19n * 16n * 18n).toBe(93_024n);
  });

  it('is contiguous and every parent equals the sum of its children', () => {
    for (let i = 1; i < w.length; i++) expect(w[i].start).toBe(w[i - 1].end);
    for (const first of ORDER) {
      const ws = windowsFor(first);
      // dasha totals: sum of the 729 windows of each dasha is Y*120^3
      const totals = new Map<Lord, bigint>();
      for (const x of ws) totals.set(x.lords[0], (totals.get(x.lords[0]) ?? 0n) + (x.end - x.start));
      for (const l of ORDER) expect(totals.get(l)).toBe(YEARS[l] * UNITS_PER_YEAR);
    }
  });

  it('the dasha windows run Ke Ve Su Mo Ma Ra Ju Sa Me with years 7 20 6 10 7 18 16 19 17', () => {
    const seen: Array<[Lord, bigint]> = [];
    for (const x of w) {
      const l = x.lords[0];
      if (seen.length === 0 || seen[seen.length - 1][0] !== l) seen.push([l, 0n]);
      seen[seen.length - 1][1] += x.end - x.start;
    }
    expect(seen.map((s) => s[0])).toEqual([...ORDER]);
    expect(seen.map((s) => s[1] / UNITS_PER_YEAR)).toEqual([7n, 20n, 6n, 10n, 7n, 18n, 16n, 19n, 17n]);
  });

  it('inside each period the children run cyclically from the period own lord (spot checks)', () => {
    // Venus dasha, Sun bhukti, Mars antara: sookshma order starts at Mars
    const venusSunMars = w.filter((x) => x.lords[0] === 'Venus' && x.lords[1] === 'Sun' && x.lords[2] === 'Mars');
    expect(venusSunMars.map((x) => x.lords[3])).toEqual(cycleFrom('Mars'));
    expect(cycleFrom('Mars')).toEqual(['Mars', 'Rahu', 'Jupiter', 'Saturn', 'Mercury', 'Ketu', 'Venus', 'Sun', 'Moon']);
  });

  it('oracleAt uses [start, end): the boundary belongs to the later window', () => {
    expect(oracleAt('Ketu', 0n)!.lords).toEqual(['Ketu', 'Ketu', 'Ketu', 'Ketu']);
    expect(oracleAt('Ketu', 2400n)!.lords).toEqual(['Ketu', 'Ketu', 'Ketu', 'Ketu']);
    expect(oracleAt('Ketu', 2401n)!.lords).toEqual(['Ketu', 'Ketu', 'Ketu', 'Venus']);
    expect(oracleAt('Ketu', SEQUENCE_UNITS - 1n)!.lords).toEqual(['Mercury', 'Saturn', 'Jupiter', 'Rahu']);
    expect(oracleAt('Ketu', SEQUENCE_UNITS)).toBeNull();
    expect(oracleAt('Ketu', -1n)).toBeNull();
  });
});

describe('oracle: Moon longitude to elapsed units', () => {
  it('Moon 0 degrees is the start of the Ketu dasha with nothing elapsed', () => {
    const b = oracleElapsedFloor(0);
    expect([b.nak, b.lord, b.elapsed]).toEqual([0, 'Ketu', 0n]);
  });

  it('half a nakshatra elapsed is half the star lord dasha (Moon 20/3 degrees, Ketu: 7*120^3/2)', () => {
    const b = oracleElapsedFloor(40 / 6); // exactly representable? no: the oracle takes the double as exact
    expect(b.lord).toBe('Ketu');
    // 40/6 as a double is within 1e-15 degree of exact, i.e. within 1e-7 unit of 7*120^3/2
    const exact = (7n * UNITS_PER_YEAR) / 2n;
    expect(b.elapsed === exact || b.elapsed === exact - 1n).toBe(true);
  });

  it('a Moon on a whole number of degrees that divides 40/3 exactly gives an exact integer elapsed (Moon 40 = 3 spans)', () => {
    const b = oracleElapsedFloor(40);
    expect([b.nak, b.lord, b.elapsed, b.exactlyOnUnit]).toEqual([3, 'Moon', 0n, true]);
  });

  it('Moon 359.9999999: last nakshatra (Revati, Mercury), almost all elapsed', () => {
    const b = oracleBirth(359.9999999);
    expect([b.nak, b.lord]).toEqual([26, 'Mercury']);
    const total = YEARS.Mercury * UNITS_PER_YEAR;
    const left = total - b.elapsedNum / b.elapsedDen;
    // 1e-7 degree left of 13.3333 degrees: 1e-7/13.3333*total = 0.3 .. 0.5 units
    expect(left >= 1n && left <= 3n).toBe(true);
  });
});


// ---------------------------------------------------------------------------
// Oracle helpers that turn units into instants (still exact BigInt, still no imports from the module)
// ---------------------------------------------------------------------------

/** 146097 eighths of a millisecond per unit: 365.2425 d * 86_400_000 ms / 120^3 = 18262.125 ms = 146097/8. */
const EIGHTHS_PER_UNIT = 146_097n;
const LEVELS: readonly DashaLevel[] = ['dasha', 'bhukti', 'antara', 'sookshma'];

function ceilDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a > 0n === b > 0n ? q + 1n : q;
}
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

/**
 * Sequence origin in eighths of a ms: birth minus the exact elapsed units of the star lord's dasha, converted at 18262.125 ms
 * per unit and rounded half up to 1/8 ms (1/8 ms is the finest resolution at which every boundary is representable).
 */
function oracleOriginEighths(moonDeg: number, birthMs: number): bigint {
  const b = oracleBirth(moonDeg);
  const num = b.elapsedNum * EIGHTHS_PER_UNIT;
  const rounded = (2n * num + b.elapsedDen) / (2n * b.elapsedDen);
  return BigInt(birthMs) * 8n - rounded;
}

/** First whole millisecond at or after the instant `unit` units after the origin (the start of a [start, end) window in whole ms). */
function oracleMs(origin: bigint, unit: bigint): number {
  return Number(ceilDiv(origin + unit * EIGHTHS_PER_UNIT, 8n));
}

interface LevelWindow { lords: Lord[]; start: bigint; end: bigint }
const levelCache = new Map<string, LevelWindow[]>();
/** The windows of level `depth` (1 = dasha ... 4 = sookshma) of the sequence whose first dasha is `first`. */
function oracleLevel(first: Lord, depth: 1 | 2 | 3 | 4): LevelWindow[] {
  const key = `${first}/${depth}`;
  let out = levelCache.get(key);
  if (out) return out;
  out = [];
  for (const w of windowsFor(first)) {
    const prefix = w.lords.slice(0, depth) as Lord[];
    const last = out[out.length - 1];
    if (last && last.lords.every((l, i) => l === prefix[i])) last.end = w.end;
    else out.push({ lords: prefix, start: w.start, end: w.end });
  }
  levelCache.set(key, out);
  return out;
}

/** Oracle answer for an instant, given the origin (eighths ms). */
function oracleLocate(first: Lord, origin: bigint, targetMs: number) {
  const elapsed = BigInt(targetMs) * 8n - origin;
  if (elapsed < 0n) return { status: 'before_sequence' as const };
  const unit = elapsed / EIGHTHS_PER_UNIT;
  if (unit >= SEQUENCE_UNITS) return { status: 'after_sequence' as const };
  const win = oracleAt(first, unit)!;
  const levels = ([1, 2, 3, 4] as const).map((d) => {
    const list = oracleLevel(first, d);
    let lo = 0;
    let hi = list.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (list[mid].start <= unit) lo = mid;
      else hi = mid - 1;
    }
    return { lord: list[lo].lords[d - 1], startMs: oracleMs(origin, list[lo].start), endMs: oracleMs(origin, list[lo].end) };
  });
  return { status: 'running' as const, lords: win.lords, levels };
}

/** Small deterministic PRNG (mulberry32) so failures reproduce. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MS_PER_DAY = 86_400_000;
const SEQUENCE_MS = 120 * DASHA_YEAR_DAYS * MS_PER_DAY; // 3_786_834_240_000, an integer

// ---------------------------------------------------------------------------
// Moon longitudes under test
// ---------------------------------------------------------------------------

/** KP Old Moon longitudes of `test/dasha.test.ts` CASES (audit.md Appendix A.1-A.5, Swiss Ephemeris 2.10.03). */
const A_CASES: Array<{ id: string; moon: number; dasha: Lord; balanceYears: number }> = [
  { id: 'kl1992', moon: 42.0295069, dasha: 'Moon', balanceYears: 8.47787 },
  { id: 'gw2000', moon: 199.5673813, dasha: 'Rahu', balanceYears: 0.584035 },
  { id: 'chn1950', moon: 62.2216636, dasha: 'Mars', balanceYears: 2.333627 },
  { id: 'pj2026', moon: 346.5658552, dasha: 'Saturn', balanceYears: 0.143656 },
  { id: 'tromso2010', moon: 62.4477699, dasha: 'Mars', balanceYears: 2.214921 },
];
/** A 200-value grid that avoids exact nakshatra edges: 360 * (k + 0.37) / 200.4. */
const GRID: number[] = Array.from({ length: 200 }, (_, k) => (360 * (k + 0.37)) / 200.4);
const BIRTH_MS = Date.UTC(1992, 2, 10, 22, 14, 0);
const BIRTH = new Date(BIRTH_MS);

describe('engine tree against the oracle: counts, order, lengths, instants (exact)', () => {
  const moons = [0, 359.9999999, ...A_CASES.map((c) => c.moon), ...GRID];

  it('9 / 81 / 729 / 6561 windows with the oracle lords, unit starts and ends, and whole-ms instants, for every Moon', () => {
    const problems: string[] = [];
    let maxOriginDiff = 0n;
    for (const moon of moons) {
      const tree = buildDashaTree(moon, BIRTH);
      const o = oracleBirth(moon);
      if (tree.startLord !== o.lord) problems.push(`moon ${moon}: star lord ${tree.startLord} != ${o.lord}`);
      const origin = BigInt(tree.originEighths);
      const diff = origin - oracleOriginEighths(moon, BIRTH_MS);
      const abs = diff < 0n ? -diff : diff;
      if (abs > maxOriginDiff) maxOriginDiff = abs;
      for (const [i, level] of LEVELS.entries()) {
        const mine = oracleLevel(o.lord, (i + 1) as 1 | 2 | 3 | 4);
        const theirs = tree.windows[level];
        if (theirs.length !== mine.length || theirs.length !== 9 ** (i + 1)) {
          problems.push(`moon ${moon}: ${level} has ${theirs.length} windows, oracle ${mine.length}`);
          continue;
        }
        for (let k = 0; k < mine.length; k++) {
          const a = theirs[k];
          const b = mine[k];
          if (
            a.lord !== b.lords[i] ||
            BigInt(a.startUnit) !== b.start ||
            BigInt(a.endUnit) !== b.end ||
            a.startMs !== oracleMs(origin, b.start) ||
            a.endMs !== oracleMs(origin, b.end)
          ) {
            problems.push(`moon ${moon}: ${level}[${k}] ${a.lord} ${a.startUnit}-${a.endUnit} vs oracle ${b.lords.join('-')} ${b.start}-${b.end}`);
            break;
          }
        }
      }
    }
    // The engine rounds the elapsed fraction of the star dasha to 1/8 ms from a double; the exact value is taken from
    // the double Moon with BigInt. They can differ by at most one rounding step (1/8 ms): the double normalisation of the
    // longitude moves it by <= 2.8e-14 deg = 0.011 eighth of a ms at most, which can flip a round-half-up only.
    console.log(`[dasha-locate oracle] ${moons.length} Moons, max |origin(engine) - origin(oracle)| = ${maxOriginDiff} eighths of a ms`);
    expect(problems.slice(0, 5)).toEqual([]);
    expect(maxOriginDiff <= 1n).toBe(true);
  });

  it('the sequence runs exactly 120 * 365.2425 days from the origin (3_786_834_240_000 ms)', () => {
    for (const moon of [0, 100.1, 359.9999999]) {
      const t = buildDashaTree(moon, BIRTH);
      expect(t.endMs - t.startMs).toBe(SEQUENCE_MS);
      expect(t.windows.sookshma[0].startMs).toBe(t.startMs);
      expect(t.windows.sookshma[6560].endMs).toBe(t.endMs);
      expect(DASHA_UNIT_MS).toBe(18262.125);
      expect(Number(EIGHTHS_PER_UNIT)).toBe(DASHA_UNIT_MS * 8);
    }
  });

  it('the elapsed part of the birth dasha equals the oracle (within rounding to 1/8 ms) and the A.7 balances', () => {
    for (const c of A_CASES) {
      const t = buildDashaTree(c.moon, BIRTH);
      const o = oracleBirth(c.moon);
      expect(t.startLord).toBe(c.dasha);
      const exact = Number(o.elapsedNum) / Number(o.elapsedDen);
      // |engine - exact| <= half of 1/8 ms of rounding, i.e. 0.5/146097 unit, plus the same double slack: 1e-5 unit is generous
      expect(Math.abs(t.elapsedAtBirthUnits - exact)).toBeLessThan(1e-5);
      const balanceYears = (Number(YEARS[c.dasha] * UNITS_PER_YEAR) - t.elapsedAtBirthUnits) / Number(UNITS_PER_YEAR);
      // Appendix A.7 balances are quoted to 1e-6 years (dasha.test.ts TOL_YEARS)
      expect(Math.abs(balanceYears - c.balanceYears), c.id).toBeLessThan(1e-6);
    }
  });
});

describe('locateDasha against the oracle at random instants and at every boundary +-1 ms', () => {
  const MOONS = [0, 359.9999999, 7.3, ...A_CASES.map((c) => c.moon), 150.55, 271.01];

  it('random instants from a year before the sequence to a year after it', () => {
    const problems: string[] = [];
    const rand = rng(144);
    let n = 0;
    for (const moon of MOONS) {
      const tree = buildDashaTree(moon, BIRTH);
      const origin = BigInt(tree.originEighths);
      const first = oracleBirth(moon).lord;
      for (let i = 0; i < 1500; i++) {
        const t = Math.floor(tree.startMs - 365 * MS_PER_DAY + rand() * (SEQUENCE_MS + 730 * MS_PER_DAY));
        n += 1;
        const want = oracleLocate(first, origin, t);
        const got = locateDasha(moon, BIRTH, new Date(t));
        if (got.status !== want.status) {
          problems.push(`moon ${moon} t ${t}: status ${got.status} != ${want.status}`);
        } else if (want.status === 'running') {
          const lords = LEVELS.map((l) => got.current![l]);
          if (lords.join() !== want.lords.join()) problems.push(`moon ${moon} t ${t}: ${lords} != ${want.lords}`);
          for (const [d, l] of LEVELS.entries()) {
            const w = got.windows![l];
            if (w.startMs !== want.levels[d].startMs || w.endMs !== want.levels[d].endMs) {
              problems.push(`moon ${moon} t ${t}: ${l} window ${w.startMs}-${w.endMs} != ${want.levels[d].startMs}-${want.levels[d].endMs}`);
            }
          }
        }
        if (got.beforeBirth !== t < BIRTH_MS) problems.push(`moon ${moon} t ${t}: beforeBirth ${got.beforeBirth}`);
      }
    }
    console.log(`[dasha-locate oracle] ${n} random instants compared`);
    expect(problems.slice(0, 5)).toEqual([]);
  });

  it('every dasha, bhukti and antara boundary, and 200 sookshma boundaries, at -1 ms, 0 and +1 ms', () => {
    const problems: string[] = [];
    const rand = rng(7);
    let n = 0;
    for (const moon of MOONS.slice(0, 6)) {
      const tree = buildDashaTree(moon, BIRTH);
      const origin = BigInt(tree.originEighths);
      const first = oracleBirth(moon).lord;
      const bounds: bigint[] = [];
      for (const depth of [1, 2, 3] as const) for (const w of oracleLevel(first, depth)) bounds.push(w.start, w.end);
      const sook = oracleLevel(first, 4);
      for (let i = 0; i < 200; i++) bounds.push(sook[Math.floor(rand() * sook.length)].start);
      bounds.push(0n, SEQUENCE_UNITS);
      for (const unit of bounds) {
        const base = oracleMs(origin, unit); // first whole ms inside the window that starts at `unit`
        for (const t of [base - 1, base, base + 1]) {
          n += 1;
          const want = oracleLocate(first, origin, t);
          const got = locateDasha(moon, BIRTH, new Date(t));
          const lords = got.current ? LEVELS.map((l) => got.current![l]).join() : got.status;
          const expected = want.status === 'running' ? want.lords.join() : want.status;
          if (lords !== expected) problems.push(`moon ${moon} unit ${unit} t ${t - base}: ${lords} != ${expected}`);
        }
      }
    }
    console.log(`[dasha-locate oracle] ${n} boundary instants compared`);
    expect(problems.slice(0, 5)).toEqual([]);
  });

  it('the exact start of the sequence is in the first window; the exact end is "after the sequence" (half-open)', () => {
    for (const moon of MOONS) {
      const t = buildDashaTree(moon, BIRTH);
      const start = locateDasha(moon, BIRTH, new Date(t.startMs));
      expect(start.status).toBe('running');
      expect(LEVELS.map((l) => start.current![l])).toEqual(Array(4).fill(t.startLord));
      expect(locateDasha(moon, BIRTH, new Date(t.startMs - 1)).status).toBe('before_sequence');
      expect(locateDasha(moon, BIRTH, new Date(t.endMs - 1)).status).toBe('running');
      expect(locateDasha(moon, BIRTH, new Date(t.endMs)).status).toBe('after_sequence');
      expect(locateDasha(moon, BIRTH, new Date(t.endMs)).current).toBeNull();
    }
  });
});

describe('hand-derived Ketu-start sequence through the engine (Moon at 0 degrees: Ashwini, nothing elapsed)', () => {
  const tree = buildDashaTree(0, BIRTH);

  it('starts at birth with Ketu-Ketu-Ketu-Ketu of 2401 units and ends with Mercury-Saturn-Jupiter-Rahu of 93024 units', () => {
    expect(tree.startLord).toBe('Ketu');
    expect(tree.elapsedAtBirthUnits).toBe(0);
    expect(tree.startMs).toBe(BIRTH_MS);
    const first = tree.windows.sookshma[0];
    const last = tree.windows.sookshma[6560];
    expect([first.lord, first.endUnit - first.startUnit]).toEqual(['Ketu', 2401]);
    expect(LEVELS.map((l) => tree.windows[l][0].lord)).toEqual(['Ketu', 'Ketu', 'Ketu', 'Ketu']);
    expect(LEVELS.map((l) => tree.windows[l][tree.windows[l].length - 1].lord)).toEqual(['Mercury', 'Saturn', 'Jupiter', 'Rahu']);
    expect(last.endUnit - last.startUnit).toBe(93_024);
    expect(last.endUnit).toBe(207_360_000);
    expect(tree.windows.dasha.map((w) => (w.endUnit - w.startUnit) / 1_728_000)).toEqual([7, 20, 6, 10, 7, 18, 16, 19, 17]);
  });

  it('locateDasha at birth is the first sookshma; one unit before its end is still it; its end is the next window', () => {
    const at = locateDasha(0, BIRTH, BIRTH);
    expect(at.current).toEqual({ dasha: 'Ketu', bhukti: 'Ketu', antara: 'Ketu', sookshma: 'Ketu' });
    expect(at.windows!.sookshma.startMs).toBe(BIRTH_MS);
    // the window ends 2401 units after the origin; the instant is converted exactly (BigInt, ceil to whole ms)
    const endMs = oracleMs(BigInt(tree.originEighths), 2401n);
    expect(at.windows!.sookshma.endMs).toBe(endMs);
    expect(locateDasha(0, BIRTH, new Date(endMs - 1)).current!.sookshma).toBe('Ketu');
    expect(locateDasha(0, BIRTH, new Date(endMs)).current).toEqual({ dasha: 'Ketu', bhukti: 'Ketu', antara: 'Ketu', sookshma: 'Venus' });
  });

  it('the last millisecond of the sequence is Mercury-Saturn-Jupiter-Rahu', () => {
    const t = locateDasha(0, BIRTH, new Date(tree.endMs - 1));
    expect(t.current).toEqual({ dasha: 'Mercury', bhukti: 'Saturn', antara: 'Jupiter', sookshma: 'Rahu' });
  });
});

describe('exact nakshatra boundaries: Moon = n * NAKSHATRA_SPAN_DEG has elapsed exactly 0 (issue #144)', () => {
  // n = 27 is 360 degrees = 0: Ashwini again.
  for (let n = 0; n <= 27; n++) {
    it(`n = ${n}`, () => {
      const moon = n * NAKSHATRA_SPAN_DEG;
      const tree = buildDashaTree(moon, BIRTH);
      expect(tree.startLord).toBe(ORDER[n % 9]);
      expect(tree.elapsedAtBirthUnits).toBe(0);
      expect(tree.startMs).toBe(BIRTH_MS);
      const at = locateDasha(moon, BIRTH, BIRTH);
      const star = ORDER[n % 9];
      expect(at.current).toEqual({ dasha: star, bhukti: star, antara: star, sookshma: star });
    });
  }
});

describe('near_period_boundary: no false negatives (a Moon error of 60 arcsec must never flip a lord silently)', () => {
  const ARC = NEAR_BOUNDARY_THRESHOLD_ARCSEC / 3600;

  it('whenever moving the Moon by +-60" changes a lord, the warning is present at that level or shallower', () => {
    const rand = rng(60);
    // Moons well inside a nakshatra, so +-60" stays in it (the star lord is fixed; only the sequence start moves)
    const moons = GRID.filter((m) => {
      const pos = m % NAKSHATRA_SPAN_DEG;
      return pos > 0.5 && pos < NAKSHATRA_SPAN_DEG - 0.5;
    }).slice(0, 12);
    const problems: string[] = [];
    let flipped = 0;
    let total = 0;
    for (const moon of moons) {
      const tree = buildDashaTree(moon, BIRTH);
      for (let i = 0; i < 600; i++) {
        // half the instants are near a random boundary (within 12 days), half uniform
        let t: number;
        if (i % 2 === 0) t = Math.floor(tree.startMs + rand() * SEQUENCE_MS);
        else {
          const w = tree.windows[LEVELS[Math.floor(rand() * 3)]];
          const b = w[Math.floor(rand() * w.length)];
          t = Math.floor(b.startMs + (rand() - 0.5) * 24 * MS_PER_DAY);
        }
        const base = locateDasha(moon, BIRTH, new Date(t));
        if (base.status !== 'running') continue;
        total += 1;
        for (const sign of [1, -1]) {
          const moved = locateDasha(moon + sign * ARC, BIRTH, new Date(t));
          if (moved.status !== 'running') continue;
          const changedAt = LEVELS.findIndex((l) => moved.current![l] !== base.current![l]);
          if (changedAt < 0) continue;
          flipped += 1;
          const w = base.warnings.find((x) => x.code === 'near_period_boundary');
          if (!w) problems.push(`moon ${moon} t ${t} sign ${sign}: ${LEVELS[changedAt]} lord changed, no warning`);
          else if (LEVELS.indexOf(w.level) > changedAt) problems.push(`moon ${moon} t ${t}: warning level ${w.level} is deeper than changed ${LEVELS[changedAt]}`);
        }
      }
    }
    console.log(`[dasha-locate warning] ${total} instants, ${flipped} lord flips under +-60", all warned: ${problems.length === 0}`);
    expect(flipped).toBeGreaterThan(50); // the test does exercise flips
    expect(problems.slice(0, 5)).toEqual([]);
  });

  it('one millisecond before a dasha boundary warns at level dasha; the start of the sequence warns too', () => {
    const tree = buildDashaTree(100.1, BIRTH);
    const edge = tree.windows.dasha[3].endMs;
    const before = locateDasha(100.1, BIRTH, new Date(edge - 1));
    expect(before.warnings.map((w) => [w.code, w.level, w.boundary])).toEqual([['near_period_boundary', 'dasha', 'end']]);
    const after = locateDasha(100.1, BIRTH, new Date(edge));
    expect(after.warnings[0].level).toBe('dasha');
    expect(after.warnings[0].boundary).toBe('start');
  });

  it('a target in the middle of the longest dasha-level-clean region is not warned at the dasha level', () => {
    // Middle of a 20-year Venus dasha is 10 years from any dasha boundary: far outside the 2.7 to 9.1 day threshold
    const tree = buildDashaTree(0, BIRTH);
    const venus = tree.windows.dasha[1];
    const mid = Math.floor((venus.startMs + venus.endMs) / 2);
    const r = locateDasha(0, BIRTH, new Date(mid));
    for (const w of r.warnings) expect(w.level).not.toBe('dasha');
  });
});

// ---------------------------------------------------------------------------
// KP-Qt reference cases
// ---------------------------------------------------------------------------

/**
 * Reference: KP-Qt @443649f `tests/kp-golden/dref.json` + `dasa-charts.json` (KPAstro 3.0 captured under Wine; values copied here
 * so the test does not read outside this repository) and `docs/reference-dasa-tab.md` ("Reference inputs").
 * Boundary dates are NOT asserted: the product's boundaries "carry internal offsets the clone cannot match" (same document). Only
 * the planet order, the window lengths and the Locate lords are. The delta of this engine to the product is printed as information.
 */
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const productDay = (s: string): number => {
  const [d, m, y] = s.split('/');
  return Date.UTC(Number(y), MONTHS[m], Number(d));
};

const OPTIONS: ChartCalculationOptions = {
  ayanamsa: 'kp_straight_line_adjusted', // "KP Straight Line (Adjusted)" in dasa-charts.json
  nodeAgentRuleSet: 'none',
  rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord',
};

interface RefChart {
  id: string;
  input: DateTimeLocation;
  dasa: Array<[Lord, string, string]>;
  locate?: { local: { year: number; month: number; day: number }; current: Lord[]; period: string };
}

const REF_CHARTS: RefChart[] = [
  {
    id: 'tc-dasa', // dasa-charts.json: 2026-12-06 07:51:28 +8, lat 3.1667 lon 101.7
    input: { year: 2026, month: 12, day: 6, hour: 7, minute: 51, second: 28, utcOffsetHours: 8, latitude: 3.1667, longitude: 101.7 },
    dasa: [
      ['Rahu', '11/Oct/2009', '11/Oct/2027'],
      ['Jupiter', '11/Oct/2027', '11/Oct/2043'],
      ['Saturn', '11/Oct/2043', '11/Oct/2062'],
      ['Mercury', '11/Oct/2062', '11/Oct/2079'],
      ['Ketu', '11/Oct/2079', '11/Oct/2086'],
      ['Venus', '11/Oct/2086', '11/Oct/2106'],
      ['Sun', '11/Oct/2106', '11/Oct/2112'],
      ['Moon', '11/Oct/2112', '11/Oct/2122'],
      ['Mars', '11/Oct/2122', '11/Oct/2129'],
    ],
    // dref.json: locate date 2026-12-06 -> "Rahu, Mars, Rahu, Moon", period "03/Dec/2026 - 08/Dec/2026"
    locate: { local: { year: 2026, month: 12, day: 6 }, current: ['Rahu', 'Mars', 'Rahu', 'Moon'], period: '03/Dec/2026 - 08/Dec/2026' },
  },
  {
    id: 'pnre-child', // dasa-charts.json: 1987-10-03 22:28:00 +5.5, lat 13.0667 lon 80.2833
    input: { year: 1987, month: 10, day: 3, hour: 22, minute: 28, second: 0, utcOffsetHours: 5.5, latitude: 13.0667, longitude: 80.2833 },
    dasa: [
      ['Mars', '27/Apr/1984', '27/Apr/1991'],
      ['Rahu', '27/Apr/1991', '27/Apr/2009'],
      ['Jupiter', '27/Apr/2009', '27/Apr/2025'],
      ['Saturn', '27/Apr/2025', '27/Apr/2044'],
      ['Mercury', '27/Apr/2044', '27/Apr/2061'],
      ['Ketu', '27/Apr/2061', '27/Apr/2068'],
      ['Venus', '27/Apr/2068', '27/Apr/2088'],
      ['Sun', '27/Apr/2088', '27/Apr/2094'],
      ['Moon', '27/Apr/2094', '27/Apr/2104'],
    ],
  },
];

function birthMsOf(i: DateTimeLocation): number {
  return Date.UTC(i.year, i.month - 1, i.day, i.hour, i.minute, i.second) - (i.utcOffsetHours as number) * 3_600_000;
}
function moonOf(i: DateTimeLocation): number {
  const chart = calculateChart(i, OPTIONS);
  return chart.planetPositions.find((p) => p.name === 'Moon')!.siderealLongitude;
}
const dayStr = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

describe('KP-Qt reference: dasha order and window lengths (dref.json)', () => {
  for (const ref of REF_CHARTS) {
    it(`${ref.id}: nine dashas in the product's order, each a whole number of years long`, () => {
      const birthMs = birthMsOf(ref.input);
      const moon = moonOf(ref.input);
      const tree = buildDashaTree(moon, new Date(birthMs));
      expect(tree.windows.dasha.map((w) => w.lord)).toEqual(ref.dasa.map((r) => r[0]));
      const deltas: string[] = [];
      for (const [i, w] of tree.windows.dasha.entries()) {
        const [lord, from, to] = ref.dasa[i];
        const years = Number(YEARS[lord]);
        // exact: the window is years * 120^3 units
        expect(w.endUnit - w.startUnit).toBe(years * 1_728_000);
        // the product's window is whole calendar years long, and the same number of years as the lord's dasha
        const f = new Date(productDay(from));
        const t = new Date(productDay(to));
        expect(t.getUTCFullYear() - f.getUTCFullYear()).toBe(years);
        // this engine's year is 365.2425 d; the product's whole calendar years differ from that by less than a day
        const engineDays = (w.endMs - w.startMs) / MS_PER_DAY;
        const productDays = (productDay(to) - productDay(from)) / MS_PER_DAY;
        expect(Math.abs(engineDays - productDays), `${ref.id} ${lord}`).toBeLessThan(1);
        deltas.push(`${lord} ${from}->${to}: engine ${dayStr(w.startMs)}->${dayStr(w.endMs)} (start delta ${((w.startMs - productDay(from)) / MS_PER_DAY).toFixed(2)} d)`);
      }
      console.log(`[KP-Qt ${ref.id}] engine Moon ${moon.toFixed(6)} (${tree.birthStar}); product-vs-engine boundaries (information only):\n  ${deltas.join('\n  ')}`);
    });
  }
});

describe('KP-Qt reference: Locate Dasa lords (tc-dasa, 2026-12-06 local midnight)', () => {
  const ref = REF_CHARTS[0];
  const targetMs = Date.UTC(2026, 11, 6, 0, 0, 0) - 8 * 3_600_000;

  /*
   * What the reference does and does not fix (finding posted on #144):
   *  - dref.json says Locate gives "Rahu, Mars, Rahu, Moon" (four lords) for this chart, as captured from the KPAstro product.
   *  - KP-Qt's own harness (`tests/kp-harness/main.cpp` ~3148-3166, `firstTok(lc) != firstTok(want)`) compares ONLY the
   *    first token, the dasha lord (Rahu), and `docs/reference-dasa-tab.md` records that the product's boundaries "carry
   *    internal offsets the clone cannot match": the product has Rahu starting 11/Oct/2009 for this chart, KP-Qt 29/Aug/2014.
   *    This engine also starts Rahu on 2014-08-29 (17:05 UTC), the same as KP-Qt, and its Moon (195.75506) is 4.0" from
   *    Swiss Ephemeris 2.10.03 (195.75396, local pyswisseph oracle, Moshier flag, ayanamsa taken from this engine). With
   *    the true Moon the running periods are Rahu-Venus-Moon-Rahu, so the product's bhukti/antara/sookshma are not
   *    reachable from the real Moon. They ARE what a Moon taken at wall-clock-as-UT would give only for the dasha lord.
   *  - So: the dasha lord (Rahu) is asserted against the reference; the other three lords are asserted against the oracle;
   *    the product's four lords are printed. Not an engine defect: the Moon agrees with SE and KP-Qt.
   */
  it('dasha lord Rahu as in dref.json (the part KP-Qt asserts); bhukti, antara, sookshma from the oracle', () => {
    const moon = moonOf(ref.input);
    const birthMs = birthMsOf(ref.input);
    const birth = new Date(birthMs);
    const r = locateDasha(moon, birth, new Date(targetMs));
    expect(r.status).toBe('running');
    expect(r.beforeBirth).toBe(true); // 00:00 is 7 h 51 min before the 07:51:28 cast: answered from the virtual start (Q2)
    expect(r.current!.dasha).toBe(ref.locate!.current[0]);

    const origin = oracleOriginEighths(moon, birthMs);
    const want = oracleLocate(oracleBirth(moon).lord, origin, targetMs);
    expect(want.status).toBe('running');
    const lords = LEVELS.map((l) => r.current![l]);
    expect(lords).toEqual((want as { lords: Lord[] }).lords);
    expect(lords).toEqual(['Rahu', 'Venus', 'Moon', 'Rahu']);

    const w = r.windows!.sookshma;
    expect(w.endUnit - w.startUnit).toBe(18 * 20 * 10 * 18); // 64800
    console.log(
      `[KP-Qt tc-dasa locate] engine ${lords.join(', ')}, sookshma ${new Date(w.startMs).toISOString()} -> ${new Date(w.endMs).toISOString()}; ` +
        `product ${ref.locate!.current.join(', ')}, ${ref.locate!.period}. Not asserted: product has Rahu from 2009-10-11, KP-Qt and this engine from 2014-08-29.`
    );
  });

  it('the product sookshma length 22680 units (Rahu-Mars-Rahu-Moon) is what those four lords give in the oracle', () => {
    // Pure arithmetic from the definition: 18*7*18*10. This is the number the issue quotes; it applies to the product's lords only.
    expect(lengthUnits(['Rahu', 'Mars', 'Rahu', 'Moon'])).toBe(22_680n);
    expect(lengthUnits(['Rahu', 'Venus', 'Moon', 'Rahu'])).toBe(64_800n);
  });

  it('with the Swiss Ephemeris Moon (independent of this engine) the lords are the same: Rahu, Venus, Moon, Rahu', () => {
    // Moon sidereal 195.7539636064636 = SE 2.10.03 (MOSEPH) tropical 219.97876201008677 minus this engine's KPSTLA ayanamsa
    // 24.22479840362318 (a Moon 4.0" away from the engine's). Command: `uv run --offline --with pyswisseph python -I se.py`, JD from
    // 2026-12-06 07:51:28 +08:00 = 2026-12-05 23:51:28 UT. Provenance: local oracle only; SE is not a dependency.
    const seMoon = 195.7539636064636;
    const birthMs = birthMsOf(ref.input);
    const r = locateDasha(seMoon, new Date(birthMs), new Date(targetMs));
    expect(LEVELS.map((l) => r.current![l])).toEqual(['Rahu', 'Venus', 'Moon', 'Rahu']);
    const want = oracleLocate('Rahu', oracleOriginEighths(seMoon, birthMs), targetMs);
    expect((want as { lords: Lord[] }).lords).toEqual(['Rahu', 'Venus', 'Moon', 'Rahu']);
  });

  it('through the API route: Rahu dasha lord as in dref.json, the lords of the oracle, window length in units', async () => {
    const res = await app.request('/api/dasha/locate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ayanamsa: 'kp_straight_line_adjusted',
        ...ref.input,
        target: { year: 2026, month: 12, day: 6, utcOffsetHours: 8 },
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.current.dasha).toBe(ref.locate!.current[0]);
    expect(LEVELS.map((l) => json.current[l])).toEqual(['Rahu', 'Venus', 'Moon', 'Rahu']);
    expect(json.beforeBirth).toBe(true);
    const len = Date.parse(json.periods.sookshma.endUtc) - Date.parse(json.periods.sookshma.startUtc);
    expect(Math.abs(len - 64_800 * DASHA_UNIT_MS)).toBeLessThanOrEqual(1);
  });
});

describe('the route against the oracle, end to end', () => {
  const cases = [
    { name: 'tc-dasa', ayanamsa: 'kp_straight_line_adjusted', input: REF_CHARTS[0].input },
    { name: 'pnre-child', ayanamsa: 'kp_straight_line_adjusted', input: REF_CHARTS[1].input },
    { name: 'KL 1992 KP New', ayanamsa: 'kp_new', input: { year: 1992, month: 3, day: 11, hour: 6, minute: 14, second: 0, utcOffsetHours: 8, latitude: 3.139, longitude: 101.6869 } },
    { name: 'KL 1992 Lahiri', ayanamsa: 'lahiri', input: { year: 1992, month: 3, day: 11, hour: 6, minute: 14, second: 0, utcOffsetHours: 8, latitude: 3.139, longitude: 101.6869 } },
  ];
  const targets = [
    { year: 1990, month: 6, day: 1, hour: 3, minute: 30, second: 5 },
    { year: 2000, month: 1, day: 1 },
    { year: 2024, month: 12, day: 31, hour: 23, minute: 59, second: 59 },
    { year: 2035, month: 7, day: 4, hour: 12 },
    { year: 2070, month: 2, day: 28, hour: 6, minute: 15 },
    { year: 2101, month: 11, day: 11, hour: 18 },
  ];

  for (const c of cases) {
    it(`${c.name}: lords and window ends equal the oracle for ${targets.length} targets`, async () => {
      for (const target of targets) {
        const res = await app.request('/api/dasha/locate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ayanamsa: c.ayanamsa, ...c.input, target: { ...target, utcOffsetHours: 8 } }),
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        const birthMs = birthMsOf(c.input);
        expect(Date.parse(json.birth.utc)).toBe(birthMs);
        const moon: number = json.moonSiderealLongitude;
        const origin = oracleOriginEighths(moon, birthMs);
        const first = oracleBirth(moon).lord;
        const t = Date.parse(json.target.utc);
        const want = oracleLocate(first, origin, t);
        expect(json.status).toBe(want.status);
        if (want.status !== 'running') continue;
        expect(LEVELS.map((l) => json.current[l])).toEqual(want.lords);
        for (const [d, l] of LEVELS.entries()) {
          // the engine's origin may differ from the oracle's by one eighth (1/8 ms): the whole-ms instants then differ by at most 1 ms
          expect(Math.abs(Date.parse(json.periods[l].startUtc) - want.levels[d].startMs), `${c.name} ${l} start`).toBeLessThanOrEqual(1);
          expect(Math.abs(Date.parse(json.periods[l].endUtc) - want.levels[d].endMs), `${c.name} ${l} end`).toBeLessThanOrEqual(1);
        }
      }
    });
  }
});
