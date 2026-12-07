/**
 * Sidereal longitude of one body (the ascendant, Sun to Saturn, Rahu, Ketu) at one UTC instant, for the Lagna
 * Transit and Transition Information features (work package `lagna-transit`, #148, part of #143).
 *
 * It is the numeric path of `calculateChart` for one body and nothing else: the same time scale, nutation,
 * obliquity, sidereal time and ayanamsa, so that `siderealLongitudeAt('Asc', t, ...)` equals the chart's cusp 1
 * and `siderealLongitudeAt(planet, t, ...)` equals the chart's planet longitude. (It does not call
 * `calculateEphemeris`, which evaluates nine bodies at three instants.)
 *
 * Conventions (all inherited from the chart, none chosen here):
 * - Ascendant: `asc1(ARMC + 90, latitude, sin eps, cos eps)` with the TRUE obliquity and APPARENT sidereal time
 *   (`calculateSiderealTime` with dPsi), as `calculatePlacidusCusps` does for cusp 1.
 * - Sidereal = tropical minus the TRUE ayanamsa (`calculateAyanamsa(...).trueAyanamsa`). The ayanamsa Julian day
 *   is UT for the six KP-Qt-table modes (`isKpQtTableAyanamsa`, which applies KP-Qt's own delta-T) and TT for
 *   the others; KPSTLA and Nil take no dPsi (`astronomy.ts`). See `ephemeris.ts`.
 * - Planets: `tropicalCoordinates` (astronomy-engine moved to the engine's IAU 2000B nutation) minus the same
 *   ayanamsa. Mean node; Ketu = Rahu + 180 deg. No fitted delta-T: time scales are astronomy-engine's
 *   (Espenak-Meeus), unlike KP-Qt `transitioninfo.cpp` (fitted delta-T and boundary alignment constant
 *   71-92, mean ayanamsa in `longitude` 97-116), which are deliberately not reproduced (#148 owner questions Q2, Q3).
 * - `kp_straight_line` and `kp_ayanamsa` are date-based (KP-Qt `setKpDate`, `lagnatransit.cpp` 178-179 and
 *   `transitioninfo.cpp` 208-210): the caller freezes `civilDate` (local midnight for Lagna Transit, the window
 *   start for Transition Information), so the ayanamsa mean does not step at midnight or New Year inside one
 *   table. The `calculateChart` parity invariant holds for these two modes only when the chart is given the same
 *   `civilDate`; nutation (dPsi) still follows the instant. The freeze is KP-Qt's rule, not an owner decision
 *   (#148 owner question Q7).
 *
 * Time argument: UTC milliseconds since the epoch, fractional allowed (root finding goes below 1 ms). For a
 * whole millisecond the astronomy-engine time is the same value `MakeTime(new Date(ms))` gives.
 */

import * as Astronomy from 'astronomy-engine';
import {
  calculateAyanamsa,
  calculateObliquity,
  calculateSiderealTime,
  cosd,
  normalizeDegrees,
  nutationAtTime,
  sind,
} from './astronomy.js';
import type { KpCivilDate } from './ayanamsa-defs.js';
import { tropicalCoordinates } from './ephemeris.js';
import { isKpQtTableAyanamsa } from './kpqt-precession.js';
import { asc1, isPolarLatitude } from './placidus.js';
import type { AyanamsaMode, PlanetName } from './types.js';

/** The ten bodies of Transition Information, in table order. */
export const TRANSIT_BODIES = [
  'Asc',
  'Sun',
  'Moon',
  'Mars',
  'Mercury',
  'Jupiter',
  'Venus',
  'Saturn',
  'Rahu',
  'Ketu',
] as const;
export type TransitBody = (typeof TRANSIT_BODIES)[number];

export function isTransitBody(value: unknown): value is TransitBody {
  return typeof value === 'string' && (TRANSIT_BODIES as readonly string[]).includes(value);
}

/**
 * UTC epoch milliseconds of a civil clock time at a UTC offset (hours east of Greenwich), rounded to the
 * millisecond. Plain `Date` arithmetic, so that the engine modules need not import `matching.ts` (which would
 * make an import cycle through `index.ts`). Years 0 to 99 are handled (`setUTCFullYear`, not `Date.UTC`).
 */
export function civilToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  utcOffsetHours: number
): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(0, 0, 0, 0);
  return Math.round(d.getTime() + ((hour * 60 + minute) * 60 + second) * 1000 - utcOffsetHours * 3_600_000);
}

/** Julian Day of the J2000.0 epoch. */
const JD_J2000 = 2451545.0;
/** J2000.0 as UTC milliseconds since the epoch (2000-01-01T12:00:00Z). */
const J2000_MS = Date.UTC(2000, 0, 1, 12, 0, 0);
const MS_PER_DAY = 86_400_000;

/** The astronomy-engine time of a UTC instant in (fractional) milliseconds. */
export function astroTimeOfUtcMs(utcMs: number): Astronomy.AstroTime {
  if (!Number.isFinite(utcMs)) throw new RangeError(`UTC instant must be finite, got ${String(utcMs)}`);
  return new Astronomy.AstroTime((utcMs - J2000_MS) / MS_PER_DAY);
}

/** Where the observer is (needed for the ascendant only). */
export interface ObserverPlace {
  /** Degrees, positive north. */
  latitude: number;
  /** Degrees, positive east. */
  longitude: number;
}

export interface BodyLongitudeOptions {
  /** Required, no default (#22 decided). */
  ayanamsa: AyanamsaMode;
  /** The frozen civil date for `kp_straight_line` / `kp_ayanamsa` (ignored by the other modes). */
  civilDate?: KpCivilDate;
}

/** True ayanamsa, true obliquity and nutation at an instant: what `calculateChart` subtracts and uses. */
export interface TimeFrame {
  utcMs: number;
  time: Astronomy.AstroTime;
  /** Julian Day UT: `time.ut + 2451545`, as `calculateEphemeris`. */
  julianDayUt: number;
  nutationInLongitudeDeg: number;
  nutationInObliquityDeg: number;
  /** Mean ayanamsa + dPsi (or the mean for KPSTLA, 0 for Nil), degrees: subtracted from tropical longitudes. */
  trueAyanamsaDeg: number;
}

export function timeFrameAt(utcMs: number, options: BodyLongitudeOptions): TimeFrame {
  const time = astroTimeOfUtcMs(utcMs);
  const julianDayUt = time.ut + JD_J2000;
  const nut = nutationAtTime(time);
  // The six KP-Qt-table modes take UT (their function applies its own delta-T); the others take TT.
  const ayanamsaJd = isKpQtTableAyanamsa(options.ayanamsa) ? julianDayUt : time.tt + JD_J2000;
  const trueAyanamsaDeg = calculateAyanamsa(
    ayanamsaJd,
    options.ayanamsa,
    nut.dPsi,
    options.civilDate
  ).trueAyanamsa;
  return {
    utcMs,
    time,
    julianDayUt,
    nutationInLongitudeDeg: nut.dPsi,
    nutationInObliquityDeg: nut.dEps,
    trueAyanamsaDeg,
  };
}

export interface AscendantState {
  utcMs: number;
  /** ARMC (local apparent sidereal time), degrees 0-360. */
  armcDeg: number;
  trueObliquityDeg: number;
  trueAyanamsaDeg: number;
  /** Tropical ascendant, true equinox of date, degrees 0-360. */
  tropicalAscendantDeg: number;
  /** `tropicalAscendantDeg` minus the true ayanamsa, degrees 0-360: the chart's cusp 1. */
  siderealAscendantDeg: number;
}

/**
 * The ascendant at an instant, with the pieces `lagna-transit.ts` inverts. Same arithmetic order as
 * `calculateChartWithArmc` and `calculatePlacidusCusps` (cusp 1), so the value is the chart's to the last bit
 * for a whole-millisecond instant.
 */
export function ascendantStateAt(
  utcMs: number,
  place: ObserverPlace,
  options: BodyLongitudeOptions
): AscendantState {
  const frame = timeFrameAt(utcMs, options);
  const obl = calculateObliquity(frame.julianDayUt, frame.nutationInObliquityDeg);
  const st = calculateSiderealTime(
    frame.julianDayUt,
    place.longitude,
    frame.nutationInLongitudeDeg,
    obl.trueObliquity
  );
  // `calculatePlacidusCusps` keeps a latitude of exactly +-90 off the pole by 1e-10.
  let fi = place.latitude;
  if (Math.abs(Math.abs(fi) - 90.0) < 1.0e-10) fi = fi < 0 ? -90.0 + 1.0e-10 : 90.0 - 1.0e-10;
  const tropical = asc1(normalizeDegrees(st.armc) + 90.0, fi, sind(obl.trueObliquity), cosd(obl.trueObliquity));
  return {
    utcMs,
    armcDeg: st.armc,
    trueObliquityDeg: obl.trueObliquity,
    trueAyanamsaDeg: frame.trueAyanamsaDeg,
    tropicalAscendantDeg: tropical,
    siderealAscendantDeg: normalizeDegrees(tropical - frame.trueAyanamsaDeg),
  };
}

/** True obliquity of date at an instant, degrees (what the Placidus polar test uses). */
export function trueObliquityAt(utcMs: number): number {
  const time = astroTimeOfUtcMs(utcMs);
  const julianDayUt = time.ut + JD_J2000;
  return calculateObliquity(julianDayUt, nutationAtTime(time).dEps).trueObliquity;
}

/** `|lat| >= 90 - true obliquity` at an instant: Placidus is undefined (`isPolarLatitude`). */
export function isPolarAt(utcMs: number, latitude: number): boolean {
  return isPolarLatitude(latitude, trueObliquityAt(utcMs));
}

/** Sidereal longitude, degrees 0-360, of a planet, Rahu or Ketu at an instant. */
export function planetSiderealLongitudeAt(
  body: PlanetName,
  utcMs: number,
  options: BodyLongitudeOptions
): number {
  const frame = timeFrameAt(utcMs, options);
  return normalizeDegrees(tropicalCoordinates(body, frame.time).lon - frame.trueAyanamsaDeg);
}

/**
 * Sidereal longitude of any `TransitBody` at an instant. `place` is required for 'Asc' and ignored otherwise.
 */
export function siderealLongitudeAt(
  body: TransitBody,
  utcMs: number,
  options: BodyLongitudeOptions,
  place?: ObserverPlace
): number {
  if (body === 'Asc') {
    if (!place) throw new RangeError('The ascendant needs a place (latitude and longitude).');
    return ascendantStateAt(utcMs, place, options).siderealAscendantDeg;
  }
  return planetSiderealLongitudeAt(body, utcMs, options);
}

/** A closure over `siderealLongitudeAt` for one body (what the stepping code calls repeatedly). */
export function makeSiderealLongitude(
  body: TransitBody,
  options: BodyLongitudeOptions,
  place?: ObserverPlace
): (utcMs: number) => number {
  if (body === 'Asc') {
    if (!place) throw new RangeError('The ascendant needs a place (latitude and longitude).');
    return (utcMs) => ascendantStateAt(utcMs, place, options).siderealAscendantDeg;
  }
  return (utcMs) => planetSiderealLongitudeAt(body, utcMs, options);
}
