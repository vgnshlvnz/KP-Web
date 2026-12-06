/**
 * Independent oracles for the `lagna-transit` work package (#148, part of #143). Test-only: nothing here is
 * imported by src/. They are built from the engine's PUBLIC chart pieces (`calculateEphemeris`,
 * `calculateSiderealTime`, `calculatePlacidusCusps`) and from this file's own tables, never from the
 * work package's modules (`lord-path`, `body-longitude`, `lagna-transit`, `transition-info`).
 */
import { calculateEphemeris } from '../../src/engine/ephemeris.js';
import { calculateSiderealTime } from '../../src/engine/astronomy.js';
import { calculatePlacidusCusps } from '../../src/engine/placidus.js';
import type { AyanamsaMode } from '../../src/engine/types.js';

export interface CivilDate {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The sidereal Placidus ascendant (degrees 0-360) at a UTC instant, exactly as `calculateChart` builds cusp 1. */
export function ascendantAt(
  utcMs: number,
  latitude: number,
  longitude: number,
  mode: AyanamsaMode,
  civilDate: CivilDate
): number {
  const e = calculateEphemeris(new Date(utcMs), { ayanamsa: mode, civilDate });
  const st = calculateSiderealTime(e.julianDayUt, longitude, e.nutationInLongitudeDeg, e.trueObliquityDeg);
  return calculatePlacidusCusps(st.armc, latitude, e.trueObliquityDeg, e.trueAyanamsaDeg).ascendantSidereal;
}

export type BodyName = 'Sun' | 'Moon' | 'Mars' | 'Mercury' | 'Jupiter' | 'Venus' | 'Saturn' | 'Rahu' | 'Ketu';

/** Sidereal longitude of a body, degrees (the engine's own `siderealLongitude`). */
export function bodyLongitudeAt(utcMs: number, body: BodyName, mode: AyanamsaMode, civilDate: CivilDate): number {
  const e = calculateEphemeris(new Date(utcMs), { ayanamsa: mode, civilDate });
  return e.planets.find((p) => p.name === body)!.siderealLongitude;
}

/** Signed difference a - b wrapped into (-180, 180]. */
export function wrap180(d: number): number {
  let x = ((d % 360) + 360) % 360;
  if (x > 180) x -= 360;
  return x;
}

// ---------------------------------------------------------------------------------------------------------
// Exact lord grid. Unit u = 1/(9*120^3) degree = 1/15_552_000 deg, so that every boundary down to the 4th sub
// level is an integer number of units: star 207_360_000, sub 1_728_000*y1, sub-sub 14_400*y1*y2,
// sub-sub-sub 120*y1*y2*y3, sub-sub-sub-sub y1*y2*y3*y4 (y = Vimshottari years of the lord on the path, total 120).
// ---------------------------------------------------------------------------------------------------------

export const UNITS_PER_DEGREE = 15_552_000n;
const STAR_UNITS = 207_360_000n; // 40/3 deg
const SIGN_UNITS = 466_560_000n; // 30 deg
const FULL_CIRCLE_UNITS = 360n * UNITS_PER_DEGREE;
/**
 * Width in units of one cell at sub level k = (product of the Vimshottari years of the lords on the path down to
 * that level) x SUB_UNITS[k]. Check: a sub is years x 1_728_000 (star x years / 120), a sub-sub is
 * y1 x y2 x 14_400, and so on; each level divides its parent by 120.
 */
const SUB_UNITS = [1_728_000n, 14_400n, 120n, 1n];

export const DASHA_ORDER = ['Ketu', 'Venus', 'Sun', 'Moon', 'Mars', 'Rahu', 'Jupiter', 'Saturn', 'Mercury'] as const;
export type Lord = (typeof DASHA_ORDER)[number];
const YEARS: Record<Lord, bigint> = {
  Ketu: 7n, Venus: 20n, Sun: 6n, Moon: 10n, Mars: 7n, Rahu: 18n, Jupiter: 16n, Saturn: 19n, Mercury: 17n,
};
export const SIGN_LORDS: readonly Lord[] = [
  'Mars', 'Venus', 'Mercury', 'Moon', 'Sun', 'Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Saturn', 'Jupiter',
];

/** floor(longitude * 15_552_000) as an exact BigInt: the double is taken as the exact rational it is. */
export function exactUnits(longitudeDeg: number): bigint {
  if (!(longitudeDeg >= 0) || !Number.isFinite(longitudeDeg)) throw new RangeError(`bad longitude ${longitudeDeg}`);
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, longitudeDeg);
  const bits = view.getBigUint64(0);
  const biasedExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const mantissa = biasedExp === 0 ? frac : frac | (1n << 52n);
  const exp = (biasedExp === 0 ? 1 : biasedExp) - 1075; // value = mantissa * 2^exp
  const num = mantissa * UNITS_PER_DEGREE;
  return exp >= 0 ? num << BigInt(exp) : num >> BigInt(-exp);
}

export interface ExactStack {
  signIndex: number;
  starIndex: number;
  /** [sign, star, sub, subSub, subSubSub, subSubSubSub] lords */
  lords: Lord[];
}

/** The six-level lord stack of an integer unit position (0 <= units < full circle; 360 deg wraps to 0). */
export function stackOfUnits(unitsIn: bigint): ExactStack {
  const units = ((unitsIn % FULL_CIRCLE_UNITS) + FULL_CIRCLE_UNITS) % FULL_CIRCLE_UNITS;
  const signIndex = Number(units / SIGN_UNITS);
  const starIndex = Number(units / STAR_UNITS);
  const lords: Lord[] = [SIGN_LORDS[signIndex], DASHA_ORDER[starIndex % 9]];
  let rem = units % STAR_UNITS;
  let lord: Lord = lords[1];
  let product = 1n;
  for (const subUnits of SUB_UNITS) {
    const start = DASHA_ORDER.indexOf(lord);
    let found: Lord | null = null;
    for (let k = 0; k < 9; k++) {
      const cand = DASHA_ORDER[(start + k) % 9];
      const width = product * YEARS[cand] * subUnits;
      if (rem < width) {
        found = cand;
        product *= YEARS[cand];
        break;
      }
      rem -= width;
    }
    if (found === null) throw new Error('lord grid does not tile the cell'); // cannot happen: the widths sum to the parent
    lord = found;
    lords.push(lord);
  }
  return { signIndex, starIndex, lords };
}

/** Longitude into [0, 360). Values already inside are returned unchanged (adding 360 would round the last doubles to 360). */
function wrapLongitude(x: number): number {
  if (x >= 0 && x < 360) return x;
  const w = ((x % 360) + 360) % 360;
  return w >= 360 ? 0 : w;
}

/** Stack of a double longitude (degrees), exact. 360 or more wraps. */
export function exactStack(longitudeDeg: number): ExactStack {
  const wrapped = wrapLongitude(longitudeDeg);
  return stackOfUnits(exactUnits(wrapped));
}

/** Fast (double) variant for the dense samplers; identical away from a boundary by 1e-6 unit. */
export function fastStack(longitudeDeg: number): ExactStack {
  const wrapped = wrapLongitude(longitudeDeg);
  return stackOfUnits(BigInt(Math.floor(wrapped * 15_552_000)));
}

export const ABBREVIATION: Record<string, Lord> = {
  Ke: 'Ketu', Ve: 'Venus', Su: 'Sun', Mo: 'Moon', Ma: 'Mars', Ra: 'Rahu', Ju: 'Jupiter', Sa: 'Saturn', Me: 'Mercury',
};

export const SIGN_NAMES = [
  'Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo', 'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces',
] as const;

// ---------------------------------------------------------------------------------------------------------
// Row-count oracle: how many times the SHOWN lord stack changes while a longitude moves from u0 to u1.
// The shown stack changes exactly at (a) the start of every cell of the deepest shown level and (b) a sign
// boundary where the sign lord changes (all but Capricorn -> Aquarius, both Saturn). No sampling involved.
// ---------------------------------------------------------------------------------------------------------

const boundaryCache = new Map<number, number[]>();

/** Ascending, unique unit positions in [0, 360 deg) where the stack of `depth` shown levels (5 or 6) changes. */
export function stackBoundaries(depth: 5 | 6): number[] {
  const cached = boundaryCache.get(depth);
  if (cached) return cached;
  const subLevels = depth - 2;
  const set = new Set<number>();
  const walk = (level: number, start: bigint, lord: Lord, product: bigint): void => {
    if (level === subLevels) {
      set.add(Number(start));
      return;
    }
    let at = start;
    const first = DASHA_ORDER.indexOf(lord);
    for (let k = 0; k < 9; k++) {
      const cand = DASHA_ORDER[(first + k) % 9];
      walk(level + 1, at, cand, product * YEARS[cand]);
      at += product * YEARS[cand] * SUB_UNITS[level];
    }
  };
  for (let s = 0; s < 27; s++) walk(0, BigInt(s) * STAR_UNITS, DASHA_ORDER[s % 9], 1n);
  for (let k = 0; k < 12; k++) {
    if (SIGN_LORDS[(k + 11) % 12] !== SIGN_LORDS[k]) set.add(Number(BigInt(k) * SIGN_UNITS));
  }
  const sorted = [...set].sort((a, b) => a - b);
  boundaryCache.set(depth, sorted);
  return sorted;
}

/** Number of boundaries at or below `u` (binary search). */
export function boundariesAtOrBelow(bounds: number[], u: number): number {
  let lo = 0;
  let hi = bounds.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bounds[mid] <= u) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Stack changes when the longitude goes from `lon0` to `lon1` degrees (exact doubles) without turning back:
 * forward (increasing longitude, wrapping 360 -> 0 once) or backward (decreasing, wrapping 0 -> 360 once).
 */
export function expectedStackChanges(depth: 5 | 6, lon0: number, lon1: number, forward: boolean): number {
  const bounds = stackBoundaries(depth);
  const total = bounds.length;
  const c0 = boundariesAtOrBelow(bounds, Number(exactUnits(lon0)));
  const c1 = boundariesAtOrBelow(bounds, Number(exactUnits(lon1)));
  if (forward) return lon1 >= lon0 ? c1 - c0 : total - c0 + c1;
  return lon1 <= lon0 ? c0 - c1 : c0 + (total - c1);
}
