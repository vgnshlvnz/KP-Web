/**
 * Solar and lunar eclipse search over a date range (work package `retro-eclipse`, #146, tracking #143).
 *
 * KP-Qt behaviour reimplemented from specification (no KP-Qt code is copied):
 *  - Eclipse list over a range, solar and lunar, one row per eclipse: `livedata.cpp:1661-1702`;
 *    solar search `EphemerisEngine.cpp:589-641` and `813-837` (`solarEclipsesBetween`, half-open
 *    `[t0, t1)`, step past each found event); lunar search `EphemerisEngine.cpp:659-710` and `839-`
 *    (the lunar mode is marked "Inferred": KP-Qt had no reference screenshot for it).
 *  - Type label "Solar Partial", "Lunar Total", ...: `eclipsesearch.cpp:11-27`.
 *  - Local clock time: UTC plus a FIXED offset, seconds rounded to the nearest, the date rolling
 *    forward or back at midnight: `eclipsesearch.cpp:29-56`. KP-Qt's anchors: `selftest.cpp:240-366`.
 *
 * Behavioural differences from KP-Qt, all deliberate:
 *  1. Search method. KP-Qt takes the minimum apparent Sun-Moon separation (solar) or Moon to
 *     antisolar point separation (lunar) after seeding on the conjunction or opposition. This module
 *     uses astronomy-engine's `SearchGlobalSolarEclipse`/`NextGlobalSolarEclipse` and
 *     `SearchLunarEclipse`/`NextLunarEclipse`, whose `peak` is the NASA definition of greatest
 *     eclipse. The two instants differ by seconds (measured against KP-Qt's screenshot anchors in
 *     `test/eclipses-reference.test.ts`).
 *  2. Hybrid. KP-Qt separates Hybrid (annular-total) from Annular and Total
 *     (`eclipsesearch.cpp:11-27`). astronomy-engine has no Hybrid kind: it reports the kind at the
 *     instant of greatest eclipse (2023-04-20 comes out `total`). Hybrid is therefore NOT
 *     distinguished here (owner question Q3: the astronomy-engine kind is the label).
 *  3. Range. `startDate` and `endDate` are LOCAL civil dates at the fixed `utcOffsetHours`, both
 *     included, as in KP-Qt (`livedata.cpp:1666-1668, 205-209`: start of `startDate` to the end of
 *     `endDate` in the chosen zone). The instant range is the half-open
 *     `[startDate 00:00 local, endDate + 1 day 00:00 local)`, echoed as `range.startUtc` and
 *     `range.endExclusiveUtc`. Offset 0 is a UTC calendar-day range.
 *  4. Output adds `obscuration`, the greatest-eclipse latitude/longitude (total and annular only),
 *     and, when asked, the sidereal Sun and Moon at the peak.
 *  5. Kinds. Non-central umbral eclipses (NASA types A+/-, T+/-) are reported as `partial` because
 *     astronomy-engine does so; borderline lunar events follow astronomy-engine's shadow convention;
 *     Hybrid is reported as the astronomy-engine kind at greatest eclipse. No classifier is added
 *     here (see issue #150).
 *  6. Time. astronomy-engine extrapolates delta-T beyond about 2030, so UTC instants far in the
 *     future carry that uncertainty. Accuracy outside 1901-2100 is not pinned by tests.
 *
 * Caps (this module owns them; `conventions.ts` is not touched):
 *  - `ECLIPSE_MAX_RANGE_YEARS` calendar years: the range end must not be later than the start date
 *    plus 25 calendar years (counted on the local dates). 2000-01-01..2024-12-31 is accepted, 2000-01-01..2025-01-01 is not.
 *  - `ECLIPSE_MAX_ITERATIONS` calls of a search per kind. Reaching it throws; the list is never cut short.
 *  - `SUPPORTED_YEAR_MIN`..`SUPPORTED_YEAR_MAX`: the calendar years the engine is used for. astronomy-engine
 *    states no accuracy bound of its own; 1800..2200 is the span of the work package and is a claim, not a
 *    measurement (only 2000-2030 is measured, in the reference tests).
 *
 * Errors: a problem with the caller's input is a `RangeError` (the API answers 400). A search that
 * does not terminate is a plain `Error` (500).
 */

import * as Astronomy from 'astronomy-engine';
import { calculateEphemeris } from './ephemeris.js';
import type { AyanamsaMode } from './types.js';

/** Longest eclipse range, in calendar years (see the header for the exact rule). */
export const ECLIPSE_MAX_RANGE_YEARS = 25;

/** Hard stop for the search loop of one kind. 25 years hold at most about 90 eclipses of one kind. */
export const ECLIPSE_MAX_ITERATIONS = 400;

/** First and last calendar year a request may touch (a claim, not a measured accuracy bound). */
export const SUPPORTED_YEAR_MIN = 1800;
export const SUPPORTED_YEAR_MAX = 2200;

/** Largest UTC offset magnitude accepted for `peakLocal` (hours). */
export const ECLIPSE_MAX_UTC_OFFSET_HOURS = 14;

export type EclipseType = 'solar' | 'lunar';
export type EclipseObjectKind = 'partial' | 'annular' | 'total' | 'penumbral';

export interface EclipseBodyPosition {
  tropicalLongitude: number;
  siderealLongitude: number;
}

export interface EclipseEvent {
  type: EclipseType;
  kind: EclipseObjectKind;
  /** "Solar Partial", "Lunar Total", ... (KP-Qt's style, `eclipsesearch.cpp:11-27`). */
  label: string;
  /** Instant of greatest eclipse, UTC, ISO 8601 with milliseconds. */
  peakUtc: string;
  /** The same instant at the fixed offset, seconds rounded, `YYYY-MM-DDTHH:MM:SS+HH:MM`. */
  peakLocal: string;
  julianDayUt: number;
  /** Fraction of the disc covered at the peak. Absent where astronomy-engine gives none (solar partial). */
  obscuration?: number;
  /** Greatest-eclipse point on Earth, degrees. Present for total and annular solar eclipses only. */
  latitude?: number;
  longitude?: number;
  /** Present when `includePositions` is set. */
  sun?: EclipseBodyPosition;
  moon?: EclipseBodyPosition;
}

export interface EclipseSearchOptions {
  /** First local civil day at `utcOffsetHours`, `YYYY-MM-DD`. */
  startDate: string;
  /** Last local civil day (included) at `utcOffsetHours`, `YYYY-MM-DD`. */
  endDate: string;
  /** Hours east of Greenwich for `peakLocal`: finite, -14..14. Required: no silent UTC. */
  utcOffsetHours: number;
  /** Default both. */
  kinds?: readonly EclipseType[];
  /** Add the Sun and Moon positions at the peak. Needs `ayanamsa`. */
  includePositions?: boolean;
  /** Required if and only if `includePositions` is true. No default. */
  ayanamsa?: AyanamsaMode;
}

export interface EclipseSearchResult {
  range: { startDate: string; endDate: string; utcOffsetHours: number; startUtc: string; endExclusiveUtc: string };
  utcOffsetHours: number;
  count: number;
  eclipses: EclipseEvent[];
}

const MS_PER_DAY = 86_400_000;
const JD_J2000 = 2451545.0;

/** Search starts this far before the range start: a peak can fall hours away from the new/full moon the search keys on. */
const SEARCH_LEAD_MS = 2 * MS_PER_DAY;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * `YYYY-MM-DD` as the UTC midnight in ms. A real calendar date inside the supported years only.
 * Shared with the retrograde module so both routes read dates the same way.
 */
export function parseUtcCalendarDay(name: string, text: unknown): number {
  if (typeof text !== 'string') {
    throw new RangeError(`"${name}" must be a string YYYY-MM-DD, got ${JSON.stringify(text)}.`);
  }
  const m = DATE_PATTERN.exec(text);
  if (!m) throw new RangeError(`"${name}" must be a date YYYY-MM-DD, got ${JSON.stringify(text)}.`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(0, 0, 0, 0);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw new RangeError(`"${name}" is not a calendar date: ${text}.`);
  }
  if (year < SUPPORTED_YEAR_MIN || year > SUPPORTED_YEAR_MAX) {
    throw new RangeError(
      `"${name}" is outside the supported years ${SUPPORTED_YEAR_MIN}-${SUPPORTED_YEAR_MAX}: ${text}.`
    );
  }
  return d.getTime();
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/**
 * The instant at a fixed UTC offset: `YYYY-MM-DDTHH:MM:SS+HH:MM`. The seconds are rounded to the nearest
 * (half up), and the date rolls over at midnight, as `eclipsesearch.cpp:41-56` does.
 */
export function formatLocalWithOffset(utcMs: number, utcOffsetHours: number): string {
  const offsetMs = Math.round(utcOffsetHours * 3_600_000);
  const localMs = Math.round((utcMs + offsetMs) / 1000) * 1000;
  const d = new Date(localMs);
  const offsetMinutes = Math.round(offsetMs / 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return (
    `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function kindLabel(type: EclipseType, kind: EclipseObjectKind): string {
  const k = kind.charAt(0).toUpperCase() + kind.slice(1);
  return `${type === 'solar' ? 'Solar' : 'Lunar'} ${k}`;
}

function mapKind(kind: Astronomy.EclipseKind): EclipseObjectKind {
  switch (kind) {
    case Astronomy.EclipseKind.Partial:
      return 'partial';
    case Astronomy.EclipseKind.Annular:
      return 'annular';
    case Astronomy.EclipseKind.Total:
      return 'total';
    case Astronomy.EclipseKind.Penumbral:
      return 'penumbral';
    default:
      throw new Error(`Unknown astronomy-engine eclipse kind: ${String(kind)}`);
  }
}

/** Last day of the window `[start, start + years)` as the exclusive end in ms. */
function addCalendarYears(startMs: number, years: number): number {
  const d = new Date(startMs);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.getTime();
}

function validateOffset(utcOffsetHours: unknown): number {
  if (typeof utcOffsetHours !== 'number' || !Number.isFinite(utcOffsetHours)) {
    throw new RangeError(`"utcOffsetHours" must be a finite number, got ${JSON.stringify(utcOffsetHours)}.`);
  }
  if (Math.abs(utcOffsetHours) > ECLIPSE_MAX_UTC_OFFSET_HOURS) {
    throw new RangeError(
      `"utcOffsetHours" must be between -${ECLIPSE_MAX_UTC_OFFSET_HOURS} and ${ECLIPSE_MAX_UTC_OFFSET_HOURS}, got ${utcOffsetHours}.`
    );
  }
  return utcOffsetHours;
}

/**
 * All eclipses whose greatest-eclipse instant lies in the range, sorted by time (solar before lunar on a tie).
 *
 * @throws RangeError for a bad range, offset, kinds list, or a missing/unknown ayanamsa with `includePositions`.
 */
export function searchEclipses(options: EclipseSearchOptions): EclipseSearchResult {
  const utcOffsetHours = validateOffset(options.utcOffsetHours);
  const offsetMs = Math.round(utcOffsetHours * 3_600_000);
  // The dates are local civil days: midnight local is `offsetMs` earlier than the same clock reading in UTC.
  const startLocalMs = parseUtcCalendarDay('startDate', options.startDate);
  const endDayLocalMs = parseUtcCalendarDay('endDate', options.endDate);
  if (endDayLocalMs < startLocalMs) {
    throw new RangeError(`"endDate" (${options.endDate}) is before "startDate" (${options.startDate}).`);
  }
  const endExclusiveLocalMs = endDayLocalMs + MS_PER_DAY;
  if (endExclusiveLocalMs > addCalendarYears(startLocalMs, ECLIPSE_MAX_RANGE_YEARS)) {
    throw new RangeError(
      `The range is longer than ${ECLIPSE_MAX_RANGE_YEARS} years (${options.startDate} to ${options.endDate}).`
    );
  }
  const startMs = startLocalMs - offsetMs;
  const endExclusiveMs = endExclusiveLocalMs - offsetMs;

  const kinds = options.kinds ?? (['solar', 'lunar'] as const);
  if (!Array.isArray(kinds) || kinds.length === 0) {
    throw new RangeError('"kinds" must be a non-empty array of "solar" and "lunar".');
  }
  for (const k of kinds) {
    if (k !== 'solar' && k !== 'lunar') {
      throw new RangeError(`"kinds" may hold only "solar" and "lunar", got ${JSON.stringify(k)}.`);
    }
  }
  const includePositions = options.includePositions === true;
  if (options.includePositions !== undefined && typeof options.includePositions !== 'boolean') {
    throw new RangeError('"includePositions" must be true or false.');
  }
  if (includePositions && (options.ayanamsa === undefined || options.ayanamsa === null)) {
    // The sidereal longitudes need an ayanamsa; there is no default and no fallback.
    throw new RangeError('"ayanamsa" is required when "includePositions" is true.');
  }

  const events: Array<{ ms: number; event: EclipseEvent }> = [];
  const wantSolar = kinds.includes('solar');
  const wantLunar = kinds.includes('lunar');

  const push = (
    type: EclipseType,
    kind: Astronomy.EclipseKind,
    peak: Astronomy.AstroTime,
    obscuration: number | undefined,
    latitude: number | undefined,
    longitude: number | undefined
  ): void => {
    const ms = peak.date.getTime();
    const mapped = mapKind(kind);
    const event: EclipseEvent = {
      type,
      kind: mapped,
      label: kindLabel(type, mapped),
      peakUtc: peak.date.toISOString(),
      peakLocal: formatLocalWithOffset(ms, utcOffsetHours),
      julianDayUt: peak.ut + JD_J2000,
    };
    if (obscuration !== undefined) event.obscuration = obscuration;
    if (latitude !== undefined) event.latitude = latitude;
    if (longitude !== undefined) event.longitude = longitude;
    events.push({ ms, event });
  };

  const searchStart = new Date(startMs - SEARCH_LEAD_MS);

  if (wantSolar) {
    let info = Astronomy.SearchGlobalSolarEclipse(searchStart);
    let guard = 0;
    for (;;) {
      if (++guard > ECLIPSE_MAX_ITERATIONS) {
        throw new Error(`Solar eclipse search did not finish within ${ECLIPSE_MAX_ITERATIONS} steps.`);
      }
      const ms = info.peak.date.getTime();
      if (ms >= endExclusiveMs) break;
      if (ms >= startMs) push('solar', info.kind, info.peak, info.obscuration, info.latitude, info.longitude);
      info = Astronomy.NextGlobalSolarEclipse(info.peak);
    }
  }
  if (wantLunar) {
    let info = Astronomy.SearchLunarEclipse(searchStart);
    let guard = 0;
    for (;;) {
      if (++guard > ECLIPSE_MAX_ITERATIONS) {
        throw new Error(`Lunar eclipse search did not finish within ${ECLIPSE_MAX_ITERATIONS} steps.`);
      }
      const ms = info.peak.date.getTime();
      if (ms >= endExclusiveMs) break;
      if (ms >= startMs) push('lunar', info.kind, info.peak, info.obscuration, undefined, undefined);
      info = Astronomy.NextLunarEclipse(info.peak);
    }
  }

  // Stable sort: on an identical instant (never happens in practice) solar stays before lunar.
  events.sort((a, b) => a.ms - b.ms);

  if (includePositions) {
    const ayanamsa = options.ayanamsa as AyanamsaMode;
    for (const { ms, event } of events) {
      // KP Straight Line and KP Ayanamsa read a civil date. The local date at the fixed
      // offset is passed, as the chart routes do for a birth; other modes ignore it.
      const local = new Date(Math.round((ms + utcOffsetHours * 3_600_000) / 1000) * 1000);
      const result = calculateEphemeris(new Date(ms), {
        ayanamsa, // throws a plain Error for an unknown mode; the route validates first
        civilDate: {
          year: local.getUTCFullYear(),
          month: local.getUTCMonth() + 1,
          day: local.getUTCDate(),
          hour: local.getUTCHours(),
          minute: local.getUTCMinutes(),
          second: local.getUTCSeconds(),
        },
      });
      const pick = (name: 'Sun' | 'Moon'): EclipseBodyPosition => {
        const p = result.planets.find((x) => x.name === name);
        if (!p) throw new Error(`Ephemeris returned no ${name}`); // cannot happen
        return { tropicalLongitude: p.tropicalLongitude, siderealLongitude: p.siderealLongitude };
      };
      event.sun = pick('Sun');
      event.moon = pick('Moon');
    }
  }

  return {
    range: {
      startDate: options.startDate,
      endDate: options.endDate,
      utcOffsetHours,
      startUtc: new Date(startMs).toISOString(),
      endExclusiveUtc: new Date(endExclusiveMs).toISOString(),
    },
    utcOffsetHours,
    count: events.length,
    eclipses: events.map((e) => e.event),
  };
}
