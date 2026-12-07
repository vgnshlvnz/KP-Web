/**
 * Retrograde windows of Mercury, Venus, Mars, Jupiter and Saturn over a date range
 * (work package `retro-eclipse`, #146, tracking #143).
 *
 * KP-Qt behaviour reimplemented from specification (no KP-Qt code is copied):
 *  - `RetroOfPlanets` in `livedata.cpp:1705-1746`: for one year, the planet's longitude speed is read
 *    at UTC noon of each day; a day is retrograde when the speed is negative; runs of retrograde days
 *    become one "first day to last day" row per window, and a window still open on 31 December is
 *    closed at the year end.
 *  - Speed is the sign of the longitude speed of the apparent, true-equinox-of-date longitude, the
 *    same quantity as `isRetrograde` in `ephemeris.ts` (KP-Qt `res[3] < 0`).
 *  - Sun and Moon are never retrograde; the mean node (Rahu/Ketu) is always retrograde and is
 *    excluded, as in KP-Qt; Uranus, Neptune and Pluto are omitted (`INCLUDES_OUTER_PLANETS` is false).
 *
 * Behavioural differences from KP-Qt, all deliberate:
 *  1. EXACT stations. KP-Qt knows only whole days at noon; this module finds the instant the speed
 *     changes sign: it samples the speed every `RETROGRADE_SAMPLE_STEP_DAYS` (2) days and bisects each
 *     sign change down to `RETROGRADE_BISECTION_TOLERANCE_MS` (1 s). The reported station is the
 *     midpoint of the final 1 s bracket (owner question Q1: decided, exact stations).
 *  2. No clipping. A window that opens before the range, or closes after it, keeps its real station
 *     instants: if the planet is retrograde at the range start (or end) the opening (closing) station
 *     is searched up to `RETROGRADE_EDGE_SEARCH_MAX_DAYS` (200) days outside the range, and
 *     `startsBeforeRange` / `endsAfterRange` say so. KP-Qt cut the window at 1 January / 31 December.
 *  3. A planet with no window gets `windows: []`. KP-Qt added one empty "Mercury" row when nothing
 *     was found at all; that is not reproduced.
 *  4. Uranus, Neptune and Pluto were rows in KP-Qt (`retroPlanets`); here they are a 400 with a reason.
 *
 * Station timing is ill-conditioned for slow planets (the speed is nearly flat around zero), so the
 * accuracy of a station is that of the ephemeris, not of the bisection: it is measured against Swiss
 * Ephemeris in `test/retrograde-reference.test.ts`, not assumed.
 *
 * Range: whole UTC calendar days, both included, i.e. the half-open instant range
 * `[startDate 00:00:00Z, endDate + 1 day 00:00:00Z)`. Caps: `RETROGRADE_MAX_RANGE_DAYS` inclusive days;
 * years `SUPPORTED_YEAR_MIN`..`SUPPORTED_YEAR_MAX` (a claim from the work package, see `eclipses.ts`).
 *
 * Errors: caller input is a `RangeError` (HTTP 400). A station that is not found within the search
 * limit, or stations that do not alternate, is a plain `Error` (500): an engine fault, not the caller's.
 */

import * as Astronomy from 'astronomy-engine';
import { INCLUDES_OUTER_PLANETS } from './conventions.js';
import { SUPPORTED_YEAR_MAX, SUPPORTED_YEAR_MIN, parseUtcCalendarDay } from './eclipses.js';
import { tropicalCoordinates } from './ephemeris.js';
import type { PlanetName } from './types.js';

/** The planets that have retrograde windows (KP-Qt's list minus the outer planets), in the order they are returned by default. */
export const RETROGRADE_PLANETS = ['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn'] as const;
export type RetrogradePlanet = (typeof RETROGRADE_PLANETS)[number];

/** Longest range, in inclusive UTC calendar days (`endDate - startDate + 1`). */
export const RETROGRADE_MAX_RANGE_DAYS = 3660;
/** Spacing of the speed samples, days. The shortest retrograde window (Mercury, about 20 days) is ten steps. */
export const RETROGRADE_SAMPLE_STEP_DAYS = 2;
/** How far outside the range an opening or closing station is looked for. Saturn's window is about 140 days. */
export const RETROGRADE_EDGE_SEARCH_MAX_DAYS = 200;
/** A station is bracketed to this width, ms; the reported instant is the middle of the bracket. */
export const RETROGRADE_BISECTION_TOLERANCE_MS = 1000;
/** Width of the central difference for the speed: positions at t - 30 min and t + 30 min (as `ephemeris.ts`). */
const SPEED_WINDOW_MS = 3_600_000;

const MS_PER_DAY = 86_400_000;

export interface RetrogradeWindow {
  /** Instant the speed turns negative (direct to retrograde), UTC ISO 8601. */
  retrogradeStationUtc: string;
  /** Instant the speed turns positive again (retrograde to direct), UTC ISO 8601. */
  directStationUtc: string;
  /** The retrograde station is before the range start. */
  startsBeforeRange: boolean;
  /** The direct station is at or after the range end (the start of the day after `endDate`). */
  endsAfterRange: boolean;
  /** Direct minus retrograde station, days. */
  durationDays: number;
}

export interface RetrogradePlanetWindows {
  name: RetrogradePlanet;
  windows: RetrogradeWindow[];
}

export interface RetrogradeOptions {
  /** A calendar year, 1 January to 31 December. Use this OR `startDate` + `endDate`. */
  year?: number;
  startDate?: string;
  endDate?: string;
  /** Default the five. Duplicates are dropped (first position kept); an empty list is an error. */
  planets?: readonly string[];
}

export interface RetrogradeResult {
  range: { startDate: string; endDate: string; startUtc: string; endExclusiveUtc: string; days: number };
  method: 'exact_station';
  planets: RetrogradePlanetWindows[];
}

/** Why a body cannot be asked for, or null when it can. Used for the 400 message. */
function excludedReason(name: string): string | null {
  switch (name) {
    case 'Sun':
    case 'Moon':
      return `${name} is never retrograde`;
    case 'Rahu':
    case 'Ketu':
      return `${name} is the mean node, which is always retrograde, so it has no stations`;
    case 'Uranus':
    case 'Neptune':
    case 'Pluto':
      return `${name} is not supported: the engine omits the outer planets (INCLUDES_OUTER_PLANETS is ${String(INCLUDES_OUTER_PLANETS)})`;
    default:
      return null;
  }
}

/**
 * The planets asked for, checked. `undefined` is the default five.
 * @throws RangeError for a non-array, an empty array, a non-string, an excluded body (with the reason) or an unknown name.
 */
export function validateRetrogradePlanets(planets: unknown): RetrogradePlanet[] {
  if (planets === undefined) return [...RETROGRADE_PLANETS];
  if (!Array.isArray(planets) || planets.length === 0) {
    throw new RangeError(`"planets" must be a non-empty array of: ${RETROGRADE_PLANETS.join(', ')}.`);
  }
  const out: RetrogradePlanet[] = [];
  for (const p of planets) {
    if (typeof p !== 'string') {
      throw new RangeError(`"planets" may hold only names, got ${JSON.stringify(p)}.`);
    }
    if ((RETROGRADE_PLANETS as readonly string[]).includes(p)) {
      if (!out.includes(p as RetrogradePlanet)) out.push(p as RetrogradePlanet);
      continue;
    }
    const reason = excludedReason(p);
    throw new RangeError(
      reason
        ? `"planets": ${reason}. Allowed: ${RETROGRADE_PLANETS.join(', ')}.`
        : `"planets": unknown planet ${JSON.stringify(p)}. Allowed: ${RETROGRADE_PLANETS.join(', ')}.`
    );
  }
  return out;
}

/** Wrapped difference a - b in (-180, 180]. */
function wrapDelta(a: number, b: number): number {
  let d = a - b;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/** Longitude speed, degrees per day, at a UTC instant (central difference, as `calculateEphemeris`). */
function longitudeSpeed(body: PlanetName, ms: number): number {
  const half = SPEED_WINDOW_MS / 2;
  const before = tropicalCoordinates(body, Astronomy.MakeTime(new Date(ms - half)));
  const after = tropicalCoordinates(body, Astronomy.MakeTime(new Date(ms + half)));
  return (wrapDelta(after.lon, before.lon) / SPEED_WINDOW_MS) * MS_PER_DAY;
}

/**
 * The instant in `(lo, hi]` where the retrograde flag changes. `retroAtLo` is the flag at `lo`; the
 * flag at `hi` must be the opposite.
 */
function bisectStation(body: PlanetName, loMs: number, hiMs: number): number {
  const retroAtLo = longitudeSpeed(body, loMs) < 0;
  let lo = loMs;
  let hi = hiMs;
  while (hi - lo > RETROGRADE_BISECTION_TOLERANCE_MS) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (longitudeSpeed(body, mid) < 0 === retroAtLo) lo = mid;
    else hi = mid;
  }
  return Math.round((lo + hi) / 2);
}

interface Station {
  ms: number;
  /** true: direct to retrograde; false: retrograde to direct. */
  toRetrograde: boolean;
}

/**
 * All retrograde windows of one planet that overlap `[startMs, endExclusiveMs)`, stations not clipped.
 * The planet is a window member if it is retrograde at the range start, or if its retrograde station
 * falls inside the range.
 */
export function findRetrogradeWindows(
  planet: RetrogradePlanet,
  startMs: number,
  endExclusiveMs: number
): RetrogradeWindow[] {
  const step = RETROGRADE_SAMPLE_STEP_DAYS * MS_PER_DAY;
  const stations: Station[] = [];

  // Sample grid: start, start + step, ... and the range end as the last sample, so a station in the
  // final partial step is not missed.
  let prevMs = startMs;
  let prevRetro = longitudeSpeed(planet, prevMs) < 0;
  const retroAtStart = prevRetro;
  while (prevMs < endExclusiveMs) {
    const nextMs = Math.min(prevMs + step, endExclusiveMs);
    const nextRetro = longitudeSpeed(planet, nextMs) < 0;
    if (nextRetro !== prevRetro) {
      stations.push({ ms: bisectStation(planet, prevMs, nextMs), toRetrograde: nextRetro });
    }
    prevMs = nextMs;
    prevRetro = nextRetro;
  }
  const retroAtEnd = prevRetro;

  // Retrograde at the range start: the opening station is before it.
  if (retroAtStart) {
    const limit = startMs - RETROGRADE_EDGE_SEARCH_MAX_DAYS * MS_PER_DAY;
    let hi = startMs;
    let found: number | null = null;
    while (hi > limit) {
      const lo = Math.max(hi - step, limit);
      if (longitudeSpeed(planet, lo) >= 0) {
        found = bisectStation(planet, lo, hi);
        break;
      }
      hi = lo;
    }
    if (found === null) {
      throw new Error(
        `${planet}: no retrograde station within ${RETROGRADE_EDGE_SEARCH_MAX_DAYS} days before ${new Date(startMs).toISOString()}.`
      );
    }
    stations.unshift({ ms: found, toRetrograde: true });
  }

  // Retrograde at the range end: the closing station is after it.
  if (retroAtEnd) {
    const limit = endExclusiveMs + RETROGRADE_EDGE_SEARCH_MAX_DAYS * MS_PER_DAY;
    let lo = endExclusiveMs;
    let found: number | null = null;
    while (lo < limit) {
      const hi = Math.min(lo + step, limit);
      if (longitudeSpeed(planet, hi) >= 0) {
        found = bisectStation(planet, lo, hi);
        break;
      }
      lo = hi;
    }
    if (found === null) {
      throw new Error(
        `${planet}: no direct station within ${RETROGRADE_EDGE_SEARCH_MAX_DAYS} days after ${new Date(endExclusiveMs).toISOString()}.`
      );
    }
    stations.push({ ms: found, toRetrograde: false });
  }

  // Pair retrograde and direct stations; they must alternate, starting with a retrograde station.
  const windows: RetrogradeWindow[] = [];
  if (stations.length % 2 !== 0) {
    throw new Error(`${planet}: an odd number of stations (${stations.length}) in the range.`);
  }
  for (let i = 0; i < stations.length; i += 2) {
    const r = stations[i];
    const d = stations[i + 1];
    if (!r.toRetrograde || d.toRetrograde || d.ms <= r.ms) {
      throw new Error(`${planet}: stations do not alternate around ${new Date(r.ms).toISOString()}.`);
    }
    windows.push({
      retrogradeStationUtc: new Date(r.ms).toISOString(),
      directStationUtc: new Date(d.ms).toISOString(),
      startsBeforeRange: r.ms < startMs,
      endsAfterRange: d.ms >= endExclusiveMs,
      durationDays: Math.round(((d.ms - r.ms) / MS_PER_DAY) * 1e6) / 1e6,
    });
  }
  return windows;
}

function pad(n: number, w: number): string {
  return String(n).padStart(w, '0');
}

/**
 * Retrograde windows of the requested planets over a year or a date range.
 * @throws RangeError for any problem with the request.
 */
export function calculateRetrograde(options: RetrogradeOptions): RetrogradeResult {
  const hasYear = options.year !== undefined;
  const hasDates = options.startDate !== undefined || options.endDate !== undefined;
  if (hasYear && hasDates) {
    throw new RangeError('Send either "year" or "startDate" and "endDate", not both.');
  }
  let startDate: string;
  let endDate: string;
  if (hasYear) {
    const y = options.year;
    if (typeof y !== 'number' || !Number.isInteger(y) || y < SUPPORTED_YEAR_MIN || y > SUPPORTED_YEAR_MAX) {
      throw new RangeError(`"year" must be an integer from ${SUPPORTED_YEAR_MIN} to ${SUPPORTED_YEAR_MAX}, got ${JSON.stringify(y)}.`);
    }
    startDate = `${pad(y, 4)}-01-01`;
    endDate = `${pad(y, 4)}-12-31`;
  } else {
    if (options.startDate === undefined || options.endDate === undefined) {
      throw new RangeError('Send "year", or both "startDate" and "endDate".');
    }
    startDate = options.startDate;
    endDate = options.endDate;
  }
  const startMs = parseUtcCalendarDay('startDate', startDate);
  const endDayMs = parseUtcCalendarDay('endDate', endDate);
  if (endDayMs < startMs) {
    throw new RangeError(`"endDate" (${endDate}) is before "startDate" (${startDate}).`);
  }
  const days = Math.round((endDayMs - startMs) / MS_PER_DAY) + 1;
  if (days > RETROGRADE_MAX_RANGE_DAYS) {
    throw new RangeError(`The range is ${days} days; the most allowed is ${RETROGRADE_MAX_RANGE_DAYS} (${startDate} to ${endDate}).`);
  }
  const planets = validateRetrogradePlanets(options.planets);

  const endExclusiveMs = endDayMs + MS_PER_DAY;
  return {
    range: {
      startDate,
      endDate,
      startUtc: new Date(startMs).toISOString(),
      endExclusiveUtc: new Date(endExclusiveMs).toISOString(),
      days,
    },
    method: 'exact_station',
    planets: planets.map((name) => ({ name, windows: findRetrogradeWindows(name, startMs, endExclusiveMs) })),
  };
}
