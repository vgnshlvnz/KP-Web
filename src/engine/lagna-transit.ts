/**
 * Lagna Transit: the instants, within one local civil day, at which the sidereal ascendant enters each of the
 * 12 signs and each of the 27 stars (work package `lagna-transit`, #148, part of #143).
 *
 * Behaviour specified by KP-Qt (@443649f, reimplemented here, no code copied):
 * - The day is one local civil day, midnight-inclusive to the next midnight-exclusive: `src/lagnatransit.cpp`
 *   `compute` 168-196 (`jd0 = julday(y, m, d, 0, true) - tz / 24`, `jd1 = jd0 + 1`, 181-182) and the
 *   `ms >= 0 && ms < 86400000` test in `emitSpan` (line 110). An entry is at the ascendant crossing of a multiple of 30 deg (signs) or
 *   of 360/27 deg (stars); a boundary near midnight can occur twice in a day, so 13 signs or 28 stars are legal.
 * - Times are rounded to the millisecond (`std::llround` of the day fraction, `lagnatransit.cpp:109`).
 * - Date-based ayanamsa modes (`kp_straight_line`, `kp_ayanamsa`) use the civil date of the day, frozen
 *   (`lagnatransit.cpp:178-179`, `setKpDate`).
 * - KP-Qt finds the crossings by sampling at EVERY latitude: 2 minute steps (`crossings`, `lagnatransit.cpp`
 *   122-149), a step halved where the ascendant moves 20 degrees or more (`emitSpan` 73-120, halving at 83-98), each
 *   crossing bisected to 1e-4 s (`bisect` 50-71).
 * - Polar circle: KP-Qt does NOT produce a table there. `engine.houses` fails, `siderealAsc` reports it (41-46) and
 *   `compute` returns the error "The ascendant could not be computed for this latitude" (188-193). The polar table of
 *   this module is therefore a KP-Web fallback, built on the sampler adapted to backward motion of the ascendant
 *   (see `sampledAscendantCrossings`), with a `polar_fallback` warning (owner question Q4 default). The Q4
 *   alternative, an error (422), is what KP-Qt does.
 *
 * KP-Web differences (decisions already made, not changed here):
 * - Non-polar latitudes are solved by INVERSION, not sampling: each boundary B gives a tropical target
 *   B + true ayanamsa(t), `ascendantToArmc` gives the ARMC that produces it, and the sidereal time is solved for
 *   by fixed-point iteration. A boundary recurs every sidereal day (86164.0905 s), so a boundary found in the
 *   first 235.9 s of the civil day is also found a sidereal day later and both are reported.
 * - True ayanamsa (mean + dPsi, as `calculateChart`), astronomy-engine time scales (no fitted delta-T): see
 *   `body-longitude.ts`. The ascendant is the chart's cusp 1.
 * - The sign and star names are the engine's own (`ZODIAC_SIGNS`, `NAKSHATRAS`); the lord of a sign entry is the
 *   sign lord, the lord of a star entry is the star lord.
 *
 * The caller resolves the UTC offset. A day whose zone offset changes (a DST transition) is not a 24 hour day;
 * the API refuses it (400) rather than returning a 23 or 25 hour day silently.
 */

import { ascendantStateAt, civilToUtcMs, trueObliquityAt, type ObserverPlace } from './body-longitude.js';
import { NAKSHATRAS, ZODIAC_SIGNS } from './kp-lords.js';
import { ascendantToArmc, isPolarLatitude } from './placidus.js';
import { normalizeDegrees } from './astronomy.js';
import type { KpCivilDate } from './ayanamsa-defs.js';
import type { AyanamsaMode, ChartWarning, KPPlanetLord } from './types.js';

/** Milliseconds in the civil day the table covers. */
export const LAGNA_DAY_MS = 86_400_000;
/** One sidereal day in milliseconds: 86164.0905 s (the interval between two crossings of one boundary). */
export const SIDEREAL_DAY_MS = 86_164_090.5;
/** Sampling step of the polar fallback, milliseconds (KP-Qt: two minutes). */
export const POLAR_SAMPLE_STEP_MS = 120_000;
/** The polar fallback halves a sampling step while the ascendant moves at least this many degrees in it. */
export const POLAR_MAX_STEP_TRAVEL_DEG = 20;
/** The polar fallback never halves a step below this many milliseconds (KP-Qt: one second). */
export const POLAR_MIN_STEP_MS = 1000;
/** The polar bisection stops when the bracket is this narrow, milliseconds (KP-Qt: 1e-4 s). */
export const POLAR_BISECT_TOLERANCE_MS = 0.1;

export interface LagnaTransitInput {
  year: number;
  month: number;
  day: number;
  /** Hours east of Greenwich, constant over the whole civil day (the caller refuses a day where it is not). */
  utcOffsetHours: number;
  /** Degrees, positive north. */
  latitude: number;
  /** Degrees, positive east. */
  longitude: number;
  /** Required, no default (#22 decided). */
  ayanamsa: AyanamsaMode;
}

/** One ingress: the ascendant enters sign or star `index` (0 = Aries / Ashwini) at `utcMs`. */
export interface LagnaEntry {
  index: number;
  name: string;
  /** Sign lord for a sign entry, star lord for a star entry. */
  lord: KPPlanetLord;
  /** The instant, UTC epoch milliseconds, rounded to the millisecond. */
  utcMs: number;
  /** Milliseconds after local midnight, 0 .. 86,399,999. */
  localMs: number;
}

export interface LagnaTransitResult {
  ayanamsa: AyanamsaMode;
  dayStartUtcMs: number;
  /** Exclusive: the next local midnight. */
  dayEndUtcMs: number;
  /** Sorted by time, then index. */
  signs: LagnaEntry[];
  stars: LagnaEntry[];
  warnings: ChartWarning[];
  /** 'inversion' (non-polar) or 'sampled' (polar circle). */
  method: 'inversion' | 'sampled';
}

/** `HH:MM:SS.mmm` of a millisecond-of-day (0 .. 86,399,999). */
export function formatLocalMs(localMs: number): string {
  const ms = Math.max(0, Math.round(localMs));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const milli = ms % 1000;
  const p = (n: number, w: number): string => String(n).padStart(w, '0');
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)}.${p(milli, 3)}`;
}

/** The two kinds of boundary: 12 signs of 30 degrees and 27 stars of 360/27 degrees. */
const SPANS = {
  sign: { count: 12, boundaryDeg: (i: number): number => i * 30 },
  star: { count: 27, boundaryDeg: (i: number): number => (i * 40) / 3 },
} as const;

function entryFor(kind: 'sign' | 'star', index: number, utcMs: number, dayStartMs: number): LagnaEntry {
  return {
    index,
    name: kind === 'sign' ? ZODIAC_SIGNS[index].name : NAKSHATRAS[index].name,
    lord: kind === 'sign' ? ZODIAC_SIGNS[index].lord : NAKSHATRAS[index].lord,
    utcMs,
    localMs: utcMs - dayStartMs,
  };
}

function sortEntries(entries: LagnaEntry[]): LagnaEntry[] {
  return entries.sort((a, b) => a.utcMs - b.utcMs || a.index - b.index);
}

function validateInput(input: LagnaTransitInput): void {
  const { year, month, day, utcOffsetHours, latitude, longitude } = input;
  for (const [k, v] of Object.entries({ year, month, day, utcOffsetHours, latitude, longitude })) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new RangeError(`${k} must be a finite number, got ${String(v)}`);
    }
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new RangeError('year, month and day must be integers');
  }
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new RangeError(`Not a calendar date: ${year}-${month}-${day}`);
  }
  if (latitude < -90 || latitude > 90) throw new RangeError(`latitude must be between -90 and 90, got ${latitude}`);
  if (longitude < -180 || longitude > 180) {
    throw new RangeError(`longitude must be between -180 and 180, got ${longitude}`);
  }
}

// ---------------------------------------------------------------------------
// Inversion (non-polar)
// ---------------------------------------------------------------------------

/** Sidereal rate of the ARMC, degrees per millisecond (360.98564736629 deg per mean solar day). */
const ARMC_RATE_DEG_PER_MS = 360.98564736629 / LAGNA_DAY_MS;
/** A fixed-point pass whose ARMC correction is below this many degrees (0.04 ms of sidereal rotation) is final. */
const INVERSION_TOLERANCE_DEG = 1e-8;
const INVERSION_MAX_PASSES = 8;
/** First pass: an ARMC distance this close to a whole turn is the boundary itself (midnight-inclusive). */
const ON_BOUNDARY_DEG = 1e-9;

/**
 * The crossing of the sidereal boundary `boundaryDeg` nearest the guess `fromMs`. With `forwardFromGuess` the
 * first pass walks FORWARD from the guess (0 to 360 degrees of ARMC, a distance within `ON_BOUNDARY_DEG` of a
 * whole turn counting as zero), so the result is the first crossing at or after the guess; later passes
 * correct by the signed difference.
 */
function solveCrossing(
  boundaryDeg: number,
  fromMs: number,
  forwardFromGuess: boolean,
  place: ObserverPlace,
  ayanamsa: AyanamsaMode,
  civilDate: KpCivilDate
): number {
  let t = fromMs;
  for (let pass = 0; pass < INVERSION_MAX_PASSES; pass++) {
    const st = ascendantStateAt(t, place, { ayanamsa, civilDate });
    const targetTropical = normalizeDegrees(boundaryDeg + st.trueAyanamsaDeg);
    const armcTarget = ascendantToArmc(targetTropical, place.latitude, st.trueObliquityDeg);
    let delta = normalizeDegrees(armcTarget - st.armcDeg);
    if (pass === 0 && forwardFromGuess) {
      if (delta > 360 - ON_BOUNDARY_DEG) delta -= 360;
    } else if (delta > 180) {
      delta -= 360;
    }
    t += delta / ARMC_RATE_DEG_PER_MS;
    if (Math.abs(delta) < INVERSION_TOLERANCE_DEG && pass > 0) break;
  }
  return t;
}

/** All crossings of one boundary inside `[dayStartMs, dayEndMs)` (one, or two near midnight), as exact instants. */
function crossingsOfBoundary(
  boundaryDeg: number,
  dayStartMs: number,
  dayEndMs: number,
  place: ObserverPlace,
  ayanamsa: AyanamsaMode,
  civilDate: KpCivilDate
): number[] {
  const out: number[] = [];
  let t = solveCrossing(boundaryDeg, dayStartMs, true, place, ayanamsa, civilDate);
  // A crossing is in the day if it rounds to a millisecond inside it (KP-Qt rounds, then tests).
  while (Math.round(t) < dayEndMs) {
    if (Math.round(t) >= dayStartMs) out.push(t);
    t = solveCrossing(boundaryDeg, t + SIDEREAL_DAY_MS, false, place, ayanamsa, civilDate);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sampling (polar circle) and the sampled oracle
// ---------------------------------------------------------------------------

export interface SampledCrossingsOptions {
  startMs: number;
  endMs: number;
  place: ObserverPlace;
  ayanamsa: AyanamsaMode;
  civilDate: KpCivilDate;
  /** Width of one boundary span in degrees: 30 for signs, 360/27 for stars. */
  spanDeg: number;
  /** Number of spans in the circle: 12 or 27. */
  count: number;
}

/**
 * Crossings of multiples of `spanDeg` by the sidereal ascendant in `[startMs, endMs]`, by sampling (KP-Qt's polar
 * method, `lagnatransit.cpp` 50-149, which KP-Qt applies at every latitude): steps of `POLAR_SAMPLE_STEP_MS`, a step is halved while the ascendant moves
 * `POLAR_MAX_STEP_TRAVEL_DEG` or more in it (down to `POLAR_MIN_STEP_MS`), each crossing is bisected to
 * `POLAR_BISECT_TOLERANCE_MS`. Returns `{ index, ms }` with `index` the span entered and `ms` the exact instant.
 *
 * KP-Web adaptation (flagged on #148): KP-Qt measures the motion of a step as the FORWARD arc `norm360(cur - prev)`,
 * so a step in which the ascendant moves backwards counts as almost 360 degrees and lists every boundary of the
 * circle (measured at 69.65 N: 190,464 sign entries in one day). Inside the polar circle the ascendant does move
 * backwards for about a sixth of the day, so here the motion of a step is the SIGNED arc in (-180, 180]. A backward
 * crossing of a boundary enters the span BELOW it. A step that still moves `POLAR_MAX_STEP_TRAVEL_DEG` or more at the
 * minimum step is a jump of the ascendant, not a crossing of the boundaries it skips over, and lists nothing.
 * At non-polar latitudes the ascendant only moves forward, the two methods agree, and this is the oracle for the
 * inversion.
 */
export function sampledAscendantCrossings(opts: SampledCrossingsOptions): Array<{ index: number; ms: number }> {
  const { startMs, endMs, place, ayanamsa, civilDate, spanDeg, count } = opts;
  const options = { ayanamsa, civilDate };
  const asc = (t: number): number => ascendantStateAt(t, place, options).siderealAscendantDeg;
  const signed = (from: number, to: number): number => ((((to - from + 180) % 360) + 360) % 360) - 180;
  const out: Array<{ index: number; ms: number }> = [];

  /** Bisect `[tLo, tHi]` for the first instant the signed progress from `startAsc` reaches `dist` (forward) or `-dist`. */
  const bisect = (tLo0: number, tHi0: number, startAsc: number, dist: number, forward: boolean): number => {
    let tLo = tLo0;
    let tHi = tHi0;
    for (let i = 0; i < 80 && tHi - tLo >= POLAR_BISECT_TOLERANCE_MS; i++) {
      const mid = 0.5 * (tLo + tHi);
      const moved = signed(startAsc, asc(mid));
      if (forward ? moved >= dist : moved <= -dist) tHi = mid;
      else tLo = mid;
    }
    return 0.5 * (tLo + tHi);
  };

  const span = (t: number, tNext: number, prev: number, cur: number): void => {
    const delta = signed(prev, cur);
    if (delta === 0) return;
    if (Math.abs(delta) >= POLAR_MAX_STEP_TRAVEL_DEG) {
      if (tNext - t > POLAR_MIN_STEP_MS) {
        const midT = 0.5 * (t + tNext);
        const midAsc = asc(midT);
        span(t, midT, prev, midAsc);
        span(midT, tNext, midAsc, cur);
      }
      return; // a jump at the minimum step: no boundary is crossed
    }
    const forward = delta > 0;
    const travel = Math.abs(delta);
    // Distance from `prev` to the first boundary in the direction of motion; a start on a boundary leaves it.
    let dist = forward ? spanDeg - (prev % spanDeg) : prev % spanDeg;
    if (dist < 1e-9) dist = spanDeg;
    while (dist <= travel + 1e-9) {
      const boundary = normalizeDegrees(forward ? prev + dist : prev - dist);
      const multiple = Math.round(boundary / spanDeg);
      const index = forward ? multiple % count : (multiple - 1 + count) % count;
      out.push({ index, ms: bisect(t, tNext, prev, dist, forward) });
      dist += spanDeg;
    }
  };

  let prev = asc(startMs);
  for (let t = startMs; t < endMs - 1e-6; ) {
    const tNext = Math.min(t + POLAR_SAMPLE_STEP_MS, endMs);
    const cur = asc(tNext);
    span(t, tNext, prev, cur);
    prev = cur;
    t = tNext;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The feature
// ---------------------------------------------------------------------------

/** Lagna Transit for one local civil day. See the module header. */
export function calculateLagnaTransit(input: LagnaTransitInput): LagnaTransitResult {
  validateInput(input);
  const { year, month, day, utcOffsetHours, latitude, longitude, ayanamsa } = input;
  const place: ObserverPlace = { latitude, longitude };
  const dayStartMs = civilToUtcMs(year, month, day, 0, 0, 0, utcOffsetHours);
  const dayEndMs = dayStartMs + LAGNA_DAY_MS;
  // KP-Qt freezes the KP date at the day's local midnight (the route passes 0:00:00).
  const civilDate: KpCivilDate = { year, month, day, hour: 0, minute: 0, second: 0 };

  // Polar test at both ends of the day (the true obliquity changes by under a milliarcsecond over a day).
  const polar =
    isPolarLatitude(latitude, trueObliquityAt(dayStartMs)) || isPolarLatitude(latitude, trueObliquityAt(dayEndMs));

  const signs: LagnaEntry[] = [];
  const stars: LagnaEntry[] = [];
  const warnings: ChartWarning[] = [];

  if (polar) {
    const atPole = Math.abs(Math.abs(latitude) - 90) < 1e-10;
    warnings.push({
      code: 'polar_fallback',
      subject: 'ascendant',
      message:
        (atPole
          ? `Latitude ${latitude} is the pole: the ascendant is undefined there (it does not move), so the table is empty: no signs and no stars. `
          : '') +
        `Latitude ${latitude} is inside the polar circle (|latitude| >= 90 - true obliquity): Placidus houses are ` +
        'undefined and the ascendant is not a one-to-one function of the sidereal time. KP-Qt gives no table here (it stops with an error); this one is a KP-Web fallback. The ingress times were found by ' +
        `sampling every ${POLAR_SAMPLE_STEP_MS / 60000} minutes, halving the step where the ascendant jumps ` +
        `${POLAR_MAX_STEP_TRAVEL_DEG} degrees or more, so entries can repeat where the ascendant moves backwards and can be missing where it jumps.`,
    });
    for (const kind of ['sign', 'star'] as const) {
      const spec = SPANS[kind];
      const hits = sampledAscendantCrossings({
        startMs: dayStartMs,
        endMs: dayEndMs,
        place,
        ayanamsa,
        civilDate,
        spanDeg: spec.boundaryDeg(1),
        count: spec.count,
      });
      for (const h of hits) {
        const utcMs = Math.round(h.ms);
        if (utcMs >= dayStartMs && utcMs < dayEndMs) {
          (kind === 'sign' ? signs : stars).push(entryFor(kind, h.index, utcMs, dayStartMs));
        }
      }
    }
  } else {
    for (const kind of ['sign', 'star'] as const) {
      const spec = SPANS[kind];
      for (let i = 0; i < spec.count; i++) {
        for (const t of crossingsOfBoundary(spec.boundaryDeg(i), dayStartMs, dayEndMs, place, ayanamsa, civilDate)) {
          (kind === 'sign' ? signs : stars).push(entryFor(kind, i, Math.round(t), dayStartMs));
        }
      }
    }
  }

  return {
    ayanamsa,
    dayStartUtcMs: dayStartMs,
    dayEndUtcMs: dayEndMs,
    signs: sortEntries(signs),
    stars: sortEntries(stars),
    warnings,
    method: polar ? 'sampled' : 'inversion',
  };
}
