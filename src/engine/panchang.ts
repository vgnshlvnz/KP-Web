/**
 * Panchang for one civil date and place (work package `panchang-rise-set`, #145; tracking #143).
 *
 * What it returns: the Hindu day (sunrise to the next sunrise) of a civil date, with its sunrise,
 * sunset, weekday and every tithi, nakshatra, yoga and karana that is active at any moment of that
 * Hindu day, each with its exact UTC start and end.
 *
 * Reimplemented from the behaviour of KP-Qt (@443649f), not copied. KP-Qt references:
 *  - `src/livedata/livedata.cpp` `panchangTable` 4330-4476: one row per date.
 *  - 4388-4396: sunrise is the first rise after local midnight, sunset the first set after local noon,
 *    the next sunrise the first rise after sunrise + 0.5 d; no sunrise or sunset is an error row
 *    (here: an explicit `sunriseStatus` and empty element lists, never a substituted 06:00).
 *  - 4403: the weekday is that of the civil date (Sunday = 0).
 *  - 4240-4248 `arcIndex`: index = floor(value / width); 4432-4467 `fill`: the element active at
 *    sunrise (start found by searching back from sunrise), then each following boundary up to the
 *    next sunrise. NOT ported: the 6-step cap, the 0.5 s fudge on the end, and the "--" labels.
 *  - 4412-4430 `moonSid`, `sunSid`, `elong`, `yogaLon`: the four quantities. Nakshatra =
 *    sidereal Moon / (360/27); tithi = (Moon - Sun) / 12; yoga = (sidereal Sun + sidereal Moon) /
 *    (360/27); karana = (Moon - Sun) / 6.
 *  - 4226-4232 `karanaLabel`: karana 0 is the fixed Kimstughna, 1 to 56 are the seven movable karanas
 *    repeating (Bava first), 57 to 59 are Shakuni, Chatushpada, Naga.
 *  - 4268-4298 `prepareSid`: for the two KP modes that depend on the civil date, the local civil
 *    date and time of the instant evaluated is passed to the ephemeris (here `civilDate`).
 *  - NOT ported: the Amrita / Siddha / Marana tag (4155-4195): its source is a vendor page and it is
 *    unverified (owner question Q3: omitted). NOT ported: KP-Qt's abbreviated labels (Q2: index
 *    plus the full standard Sanskrit name).
 *  - Sunrise: KP-Qt `upperLimb` (4320) is the Sun's upper limb with refraction, which is
 *    `SUNRISE_DEFINITION` ('upper_limb_refraction'). Here it is `Astronomy.SearchRiseSet`.
 *
 * Rules held here
 *  - The Hindu day runs from sunrise to the next sunrise (not midnight to midnight). An element is
 *    listed if it is active at some instant of the half-open day [sunrise, next sunrise); each item is
 *    half-open [start, end): an element that starts exactly at the next sunrise belongs to the next
 *    day, one that ends exactly at sunrise belongs to the previous day.
 *  - Sidereal longitudes come from `calculateEphemeris` (same frame, nutation and ayanamsa as the
 *    chart). The ayanamsa is a required option with no default (`calculateEphemeris` rejects an
 *    unknown one). Tithi and karana depend only on Moon minus Sun, in which the ayanamsa cancels.
 *  - Polar: when the civil date has no sunrise, or the Hindu day has no next sunrise, the result
 *    carries `sunriseStatus` 'no_sunrise_polar_night' / 'no_sunrise_polar_day', the four element lists
 *    are empty and a `no_sunrise` warning explains it. `dayLord` is the civil date's weekday lord
 *    whenever there is a sunrise (the day lord changes at that sunrise, as in `ruling-planets.ts`) and
 *    null when there is none. TODO(#29 Q8): what a polar day reports beyond the flag is the owner's
 *    decision. In particular a day WITH a sunrise but no next sunrise is currently reported under the
 *    existing `no_sunrise_*` statuses with empty lists, which loses valid data (the sunrise, the
 *    sunset and the running elements up to the day's end are all well defined); the owner can decide
 *    whether it needs its own status or partial lists.
 *  - The UTC offset of the civil date is a caller input (the offset in force at local noon, owner
 *    question Q6). It only fixes where local midnight is, and the local clock strings the caller
 *    builds; it never changes an element boundary or the sunrise instant.
 *
 * Boundaries: each is a root of "quantity minus k * width" (wrapped to +-180 degrees) found with
 * `Astronomy.Search` inside a bracket of about the longest time the element can take to move one
 * width (widened in 6 h steps if the first bracket does not cross), to 0.01 s. Cost is measured, not
 * assumed: see the Done comment on #145.
 *
 * Pure TypeScript apart from `astronomy-engine`; runs in Cloudflare Workers.
 */

import * as Astronomy from 'astronomy-engine';
import { SUNRISE_DEFINITION } from './conventions.js';
import { calculateEphemeris } from './ephemeris.js';
import { NAKSHATRAS } from './kp-lords.js';
import { DAY_LORDS } from './ruling-planets.js';
import type { KpCivilDate } from './ayanamsa-defs.js';
import type { AyanamsaMode, KPPlanetLord } from './types.js';

// ---------------------------------------------------------------------------
// Names (Q2: index plus full standard Sanskrit names; spelling to be confirmed by the owner)
// ---------------------------------------------------------------------------

/** Tithi 1 to 14 of a paksha (the 15th is Purnima in the bright half, Amavasya in the dark half). */
const TITHI_BASE_NAMES: readonly string[] = [
  'Pratipada',
  'Dwitiya',
  'Tritiya',
  'Chaturthi',
  'Panchami',
  'Shashthi',
  'Saptami',
  'Ashtami',
  'Navami',
  'Dashami',
  'Ekadashi',
  'Dwadashi',
  'Trayodashi',
  'Chaturdashi',
];

/** The 27 nityayogas, in order from the Sun + Moon longitude 0. */
export const YOGA_NAMES: readonly string[] = [
  'Vishkambha',
  'Priti',
  'Ayushman',
  'Saubhagya',
  'Shobhana',
  'Atiganda',
  'Sukarma',
  'Dhriti',
  'Shula',
  'Ganda',
  'Vriddhi',
  'Dhruva',
  'Vyaghata',
  'Harshana',
  'Vajra',
  'Siddhi',
  'Vyatipata',
  'Variyan',
  'Parigha',
  'Shiva',
  'Siddha',
  'Sadhya',
  'Shubha',
  'Shukla',
  'Brahma',
  'Indra',
  'Vaidhriti',
];

/** The seven movable (chara) karanas, repeating eight times from karana index 1. */
const MOVABLE_KARANA_NAMES: readonly string[] = [
  'Bava',
  'Balava',
  'Kaulava',
  'Taitila',
  'Gara',
  'Vanija',
  'Vishti',
];

const WEEKDAY_NAMES: readonly string[] = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

// ---------------------------------------------------------------------------
// Pure index functions
// ---------------------------------------------------------------------------

/** Degrees of one tithi (12), nakshatra and yoga (360 / 27), karana (6). */
const TITHI_WIDTH_DEG = 12;
const KARANA_WIDTH_DEG = 6;
const STAR_COUNT = 27;

/** Maps any finite angle into [0, 360). */
function norm360(deg: number): number {
  const r = ((deg % 360) + 360) % 360;
  return r >= 360 ? 0 : r;
}

/** Wraps a signed difference into [-180, 180). */
function wrap180(deg: number): number {
  return norm360(deg + 180) - 180;
}

function assertFiniteAngle(name: string, deg: number): void {
  if (typeof deg !== 'number' || !Number.isFinite(deg)) {
    throw new RangeError(`${name} must be a finite number of degrees, got ${String(deg)}`);
  }
}

/** floor(angle / width) for an angle in degrees, `count` slots around the circle, exact at multiples. */
function slotIndex(angleDeg: number, count: number): number {
  // angle * count / 360 rather than angle / (360 / count): 40 * 27 / 360 is exactly 3, but 40 / (360 / 27) is not.
  const i = Math.floor((norm360(angleDeg) * count) / 360);
  return Math.min(count - 1, Math.max(0, i));
}

/** Tithi index 0 to 29 from the Moon minus Sun elongation (0-14 shukla, 15-29 krishna). */
export function tithiIndex(elongationDeg: number): number {
  assertFiniteAngle('elongationDeg', elongationDeg);
  return slotIndex(elongationDeg, 30);
}

/** Karana index 0 to 59 from the Moon minus Sun elongation (half a tithi). */
export function karanaIndex(elongationDeg: number): number {
  assertFiniteAngle('elongationDeg', elongationDeg);
  return slotIndex(elongationDeg, 60);
}

/** Nakshatra index 0 (Ashwini) to 26 (Revati) from the sidereal Moon longitude. */
export function nakshatraIndex(siderealMoonDeg: number): number {
  assertFiniteAngle('siderealMoonDeg', siderealMoonDeg);
  return slotIndex(siderealMoonDeg, STAR_COUNT);
}

/** Yoga index 0 (Vishkambha) to 26 (Vaidhriti) from the sidereal Sun and Moon longitudes. */
export function yogaIndex(siderealSunDeg: number, siderealMoonDeg: number): number {
  assertFiniteAngle('siderealSunDeg', siderealSunDeg);
  assertFiniteAngle('siderealMoonDeg', siderealMoonDeg);
  return slotIndex(siderealSunDeg + siderealMoonDeg, STAR_COUNT);
}

/** Pada 1 to 4 of the sidereal Moon longitude (a quarter of a nakshatra, 3 deg 20 min). */
export function nakshatraPada(siderealMoonDeg: number): number {
  assertFiniteAngle('siderealMoonDeg', siderealMoonDeg);
  return slotIndex(siderealMoonDeg, STAR_COUNT * 4) % 4 + 1;
}

export type Paksha = 'shukla' | 'krishna';

export function tithiPaksha(index: number): Paksha {
  return index < 15 ? 'shukla' : 'krishna';
}

export function tithiName(index: number): string {
  assertIndex('tithi', index, 30);
  const n = index % 15;
  if (n === 14) return index < 15 ? 'Purnima' : 'Amavasya';
  return TITHI_BASE_NAMES[n];
}

export function nakshatraName(index: number): string {
  assertIndex('nakshatra', index, STAR_COUNT);
  return NAKSHATRAS[index].name;
}

export function yogaName(index: number): string {
  assertIndex('yoga', index, STAR_COUNT);
  return YOGA_NAMES[index];
}

/** Karana 0 Kimstughna; 1 to 56 the seven movable karanas repeating; 57 Shakuni, 58 Chatushpada, 59 Naga. */
export function karanaName(index: number): string {
  assertIndex('karana', index, 60);
  if (index === 0) return 'Kimstughna';
  if (index <= 56) return MOVABLE_KARANA_NAMES[(index - 1) % 7];
  return ['Shakuni', 'Chatushpada', 'Naga'][index - 57];
}

function assertIndex(what: string, index: number, count: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new RangeError(`${what} index must be an integer 0 to ${count - 1}, got ${String(index)}`);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The civil date. */
export interface PanchangDate {
  year: number;
  month: number;
  day: number;
}

/** The place, and the UTC offset in force on the civil date (hours east of Greenwich). */
export interface PanchangPlace {
  latitude: number;
  longitude: number;
  utcOffsetHours: number;
}

export type PanchangInput = PanchangDate & PanchangPlace;

export interface PanchangOptions {
  /** Required, no default. */
  ayanamsa: AyanamsaMode;
}

export type PanchangSunriseStatus = 'ok' | 'no_sunrise_polar_night' | 'no_sunrise_polar_day';

/** One element active on the Hindu day. `[startUtc, endUtc)`: half-open, ISO-8601 UTC. */
export interface PanchangItem {
  /** Tithi 0-29, nakshatra 0-26, yoga 0-26, karana 0-59. */
  index: number;
  name: string;
  startUtc: string;
  endUtc: string;
  /** True when the element started before the day's sunrise (it was already running at sunrise). */
  startsBeforeSunrise: boolean;
}

export interface TithiItem extends PanchangItem {
  paksha: Paksha;
}

export interface NakshatraItem extends PanchangItem {
  /**
   * Pada 1 to 4 of the Moon at the later of the item's start and the day's sunrise. For the first
   * item that is the pada at sunrise; for every later item it is 1, because it starts at the
   * nakshatra's edge. TODO: the owner has not said which pada a nakshatra item should carry.
   */
  pada: number;
}

export type PanchangWarningCode = 'near_boundary' | 'no_sunrise';

export interface PanchangWarning {
  code: PanchangWarningCode;
  message: string;
  /** 'tithi' | 'nakshatra' | 'yoga' | 'karana' for `near_boundary`; 'sunrise' for `no_sunrise`. */
  subject: string;
  /** `near_boundary` only: the element boundary and the instant it is close to. */
  boundaryUtc?: string;
  reference?: 'sunrise' | 'next_sunrise';
  /** `near_boundary` only: how far the boundary is from `reference`, seconds (absolute). */
  seconds?: number;
}

export interface PanchangResult {
  /** The civil date, YYYY-MM-DD. */
  date: string;
  /** 0 = Sunday, the weekday of the civil date. */
  weekday: number;
  weekdayName: string;
  /** Lord of the weekday; null only when the civil date has no sunrise (the day lord changes at sunrise). */
  dayLord: KPPlanetLord | null;
  ayanamsa: AyanamsaMode;
  sunriseUtc: string | null;
  sunsetUtc: string | null;
  /** End of the Hindu day. */
  nextSunriseUtc: string | null;
  sunriseDefinition: typeof SUNRISE_DEFINITION;
  sunriseStatus: PanchangSunriseStatus;
  utcOffsetHours: number;
  tithi: TithiItem[];
  nakshatra: NakshatraItem[];
  yoga: PanchangItem[];
  karana: PanchangItem[];
  warnings: PanchangWarning[];
}

/** Sunrise, sunset and the next sunrise of a civil date at a place. Each is null when it does not exist. */
export interface SunriseSunsetResult {
  sunriseStatus: PanchangSunriseStatus;
  sunriseUtc: string | null;
  sunsetUtc: string | null;
  nextSunriseUtc: string | null;
}

/**
 * A boundary closer than this to the sunrise or the next sunrise gets a `near_boundary` warning:
 * a small error in the Moon, the Sun, the ayanamsa or the sunrise could move the element into or out
 * of the day's list. About 5 times the time the Moon takes to cover its own ephemeris error (6 arcsec
 * at 0.55 arcsec/s is 11 s) plus the sunrise error. TODO: threshold not decided by the owner.
 */
export const PANCHANG_NEAR_BOUNDARY_SECONDS = 60;

// ---------------------------------------------------------------------------
// Validation and civil-date helpers
// ---------------------------------------------------------------------------

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

function assertInput(input: PanchangInput): void {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('panchang input must be an object');
  }
  const { year, month, day, latitude, longitude, utcOffsetHours } = input;
  for (const [k, v] of Object.entries({ year, month, day, latitude, longitude, utcOffsetHours })) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new RangeError(`${k} must be a finite number, got ${String(v)}`);
    }
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new RangeError('year, month and day must be integers');
  }
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new RangeError(`Not a calendar date: ${year}-${month}-${day}`);
  }
  if (latitude < -90 || latitude > 90) {
    throw new RangeError(`latitude must be between -90 and 90, got ${latitude}`);
  }
  if (longitude < -180 || longitude > 180) {
    throw new RangeError(`longitude must be between -180 and 180, got ${longitude}`);
  }
  if (Math.abs(utcOffsetHours) > 24) {
    throw new RangeError(`utcOffsetHours must be between -24 and 24, got ${utcOffsetHours}`);
  }
}

/** 00:00 UTC of the calendar date, ms since the epoch (valid for any year, including 0-99). */
function civilDateUtcMs(year: number, month: number, day: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

function dateString(year: number, month: number, day: number): string {
  const p = (n: number, w: number): string => String(n).padStart(w, '0');
  return `${p(year, 4)}-${p(month, 2)}-${p(day, 2)}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// ---------------------------------------------------------------------------
// Sunrise and sunset
// ---------------------------------------------------------------------------

/** Altitude of the Sun's centre at an upper-limb, standard-refraction rise or set: -(16' + 34'). */
const SUNRISE_CENTER_ALTITUDE_DEG = -(16 + 34) / 60;

interface SunTimes {
  sunriseMs: number | null;
  sunsetMs: number | null;
  nextSunriseMs: number | null;
  status: PanchangSunriseStatus;
  /** Set when there is a sunrise but no second one, so the Hindu day has no end. */
  noNextSunrise: boolean;
}

/** Whether the Sun is above the rise/set altitude at its upper culmination at or after `fromMs`. */
function sunUpAtCulmination(observer: Astronomy.Observer, fromMs: number): boolean {
  const transit = Astronomy.SearchHourAngle(Astronomy.Body.Sun, observer, 0, new Date(fromMs));
  const eq = Astronomy.Equator(Astronomy.Body.Sun, transit.time, observer, true, true);
  const hor = Astronomy.Horizon(transit.time, observer, eq.ra, eq.dec); // geometric altitude of the centre
  return hor.altitude > SUNRISE_CENTER_ALTITUDE_DEG;
}

function findSunTimes(input: PanchangInput): SunTimes {
  const observer = new Astronomy.Observer(input.latitude, input.longitude, 0);
  const midnightMs = civilDateUtcMs(input.year, input.month, input.day) - input.utcOffsetHours * MS_PER_HOUR;

  // The sunrise of the civil date: the first rise after local midnight (KP-Qt livedata.cpp 4388-4396).
  // It is found the way `ruling-planets.ts` finds the day lord's sunrise (backward from local noon, 2 d
  // limit) so the two modules return the identical instant: `SearchRiseSet` stops within 0.1 s of the
  // true time, and a forward search from midnight stops at a different point inside that band
  // (measured up to 0.1 s apart over 400 days). A rise found that way before local midnight belongs to
  // the previous civil date (only possible at polar edges); then the forward search decides.
  const noonMs = midnightMs + MS_PER_DAY / 2;
  let rise = Astronomy.SearchRiseSet(Astronomy.Body.Sun, observer, +1, new Date(noonMs), -2);
  if (!rise || rise.date.getTime() < midnightMs || rise.date.getTime() >= midnightMs + MS_PER_DAY) {
    rise = Astronomy.SearchRiseSet(Astronomy.Body.Sun, observer, +1, new Date(midnightMs), 1);
  }
  if (!rise) {
    const up = sunUpAtCulmination(observer, midnightMs);
    return {
      sunriseMs: null,
      sunsetMs: null,
      nextSunriseMs: null,
      status: up ? 'no_sunrise_polar_day' : 'no_sunrise_polar_night',
      noNextSunrise: false,
    };
  }
  const sunriseMs = rise.date.getTime();

  // Next sunrise: first rise after sunrise + 0.5 d. The sunset is between the two risings.
  const next = Astronomy.SearchRiseSet(Astronomy.Body.Sun, observer, +1, new Date(sunriseMs + MS_PER_DAY / 2), 1);
  const set = Astronomy.SearchRiseSet(Astronomy.Body.Sun, observer, -1, new Date(sunriseMs), 2);
  const sunsetMs = set ? set.date.getTime() : null;
  if (!next) {
    const up = sunUpAtCulmination(observer, sunriseMs + MS_PER_DAY / 2);
    return {
      sunriseMs,
      sunsetMs,
      nextSunriseMs: null,
      status: up ? 'no_sunrise_polar_day' : 'no_sunrise_polar_night',
      noNextSunrise: true,
    };
  }
  return { sunriseMs, sunsetMs, nextSunriseMs: next.date.getTime(), status: 'ok', noNextSunrise: false };
}

/**
 * Sunrise, sunset and the next sunrise of the civil date at the place: the Sun's upper limb with
 * standard refraction (`SUNRISE_DEFINITION`), from `Astronomy.SearchRiseSet`. The sunrise is the
 * first one after local midnight (local midnight = 00:00 of the date at `utcOffsetHours`). Needs no
 * ayanamsa: nothing here is sidereal.
 *
 * With no sunrise on the civil date, or no second sunrise to end the Hindu day, the missing
 * instants are null and `sunriseStatus` says whether the Sun stayed up or down.
 * TODO(#29 Q8): what a chart or panchang reports beyond that flag is undecided; 06:00 is never used.
 */
export function calculateSunriseSunset(input: PanchangInput): SunriseSunsetResult {
  assertInput(input);
  const t = findSunTimes(input);
  return {
    sunriseStatus: t.status,
    sunriseUtc: t.sunriseMs === null ? null : iso(t.sunriseMs),
    sunsetUtc: t.sunsetMs === null ? null : iso(t.sunsetMs),
    nextSunriseUtc: t.nextSunriseMs === null ? null : iso(t.nextSunriseMs),
  };
}

// ---------------------------------------------------------------------------
// Element boundaries
// ---------------------------------------------------------------------------

/** Sidereal Sun and Moon longitudes at an instant, degrees 0-360. */
interface SunMoon {
  sun: number;
  moon: number;
}

type ElementKey = 'tithi' | 'nakshatra' | 'yoga' | 'karana';

interface ElementSpec {
  key: ElementKey;
  /** Number of slots around 360 degrees. */
  count: number;
  /** The quantity that moves through the slots, degrees. */
  value: (s: SunMoon) => number;
  /** Index of the slot a quantity is in. */
  indexOf: (s: SunMoon) => number;
  /**
   * Slowest rate the quantity ever advances, degrees per day (a safe lower bound, used only to size
   * the first search bracket: the Moon is never slower than 11.7 deg/d, the Sun never slower than
   * 0.95 deg/d, and Moon minus Sun never slower than 10.2 deg/d).
   */
  minRateDegPerDay: number;
}

const ELEMENTS: readonly ElementSpec[] = [
  {
    key: 'tithi',
    count: 30,
    value: (s) => norm360(s.moon - s.sun),
    indexOf: (s) => tithiIndex(s.moon - s.sun),
    minRateDegPerDay: 10,
  },
  {
    key: 'nakshatra',
    count: STAR_COUNT,
    value: (s) => s.moon,
    indexOf: (s) => nakshatraIndex(s.moon),
    minRateDegPerDay: 11,
  },
  {
    key: 'yoga',
    count: STAR_COUNT,
    value: (s) => norm360(s.sun + s.moon),
    indexOf: (s) => yogaIndex(s.sun, s.moon),
    minRateDegPerDay: 12,
  },
  {
    key: 'karana',
    count: 60,
    value: (s) => norm360(s.moon - s.sun),
    indexOf: (s) => karanaIndex(s.moon - s.sun),
    minRateDegPerDay: 10,
  },
];

/** Search tolerance, seconds. Instants are held to the millisecond. */
const SEARCH_TOLERANCE_SECONDS = 0.01;
/** Steps used when a first bracket does not contain the crossing. */
const BRACKET_STEP_MS = 6 * MS_PER_HOUR;
/** The most extra steps tried (6 h each); the Moon cannot take that long to cross one slot. */
const BRACKET_MAX_STEPS = 12;

/**
 * Sidereal Sun and Moon at any instant, memoised by millisecond so the four elements and every
 * search share each ephemeris call. The local civil date is passed for the two KP modes that need it
 * (KP-Qt `prepareSid`, livedata.cpp 4268-4298).
 */
function makeSampler(ayanamsa: AyanamsaMode, utcOffsetHours: number): (ms: number) => SunMoon {
  const cache = new Map<number, SunMoon>();
  return (ms: number): SunMoon => {
    const hit = cache.get(ms);
    if (hit) return hit;
    const local = new Date(ms + utcOffsetHours * MS_PER_HOUR);
    const civilDate: KpCivilDate = {
      year: local.getUTCFullYear(),
      month: local.getUTCMonth() + 1,
      day: local.getUTCDate(),
      hour: local.getUTCHours(),
      minute: local.getUTCMinutes(),
      second: local.getUTCSeconds(),
    };
    const eph = calculateEphemeris(new Date(ms), { ayanamsa, civilDate });
    const sun = eph.planets.find((p) => p.name === 'Sun');
    const moon = eph.planets.find((p) => p.name === 'Moon');
    if (!sun || !moon) throw new Error('Ephemeris returned no Sun or Moon'); // cannot happen
    const s = { sun: sun.siderealLongitude, moon: moon.siderealLongitude };
    cache.set(ms, s);
    return s;
  };
}

/** Longest time one slot of the element can take to pass, ms, with a 25 % margin. */
function slotSpanMs(spec: ElementSpec): number {
  return Math.ceil(((360 / spec.count / spec.minRateDegPerDay) * 1.25 * MS_PER_DAY));
}

/** Boundary degrees of slot `index` (its start): index * 360 / count, exact at the multiples. */
function slotStartDeg(spec: ElementSpec, index: number): number {
  return ((index % spec.count) * 360) / spec.count;
}

/**
 * The instant in [loMs, hiMs] where `value` crosses `targetDeg` upwards. Requires the difference
 * (wrapped to +-180) to be negative at `loMs` and non-negative at `hiMs`; the caller widens a
 * bracket that fails this.
 */
function crossing(
  sample: (ms: number) => SunMoon,
  spec: ElementSpec,
  targetDeg: number,
  loMs: number,
  hiMs: number
): number {
  const f = (t: Astronomy.AstroTime): number =>
    wrap180(spec.value(sample(t.date.getTime())) - targetDeg);
  const t = Astronomy.Search(f, Astronomy.MakeTime(new Date(loMs)), Astronomy.MakeTime(new Date(hiMs)), {
    dt_tolerance_seconds: SEARCH_TOLERANCE_SECONDS,
    iter_limit: 60,
  });
  if (!t) throw new Error(`panchang: no ${spec.key} boundary at ${targetDeg} deg between ${iso(loMs)} and ${iso(hiMs)}`);
  return t.date.getTime();
}

/** Difference of the quantity from a boundary, wrapped, at an instant. */
function diffAt(sample: (ms: number) => SunMoon, spec: ElementSpec, targetDeg: number, ms: number): number {
  return wrap180(spec.value(sample(ms)) - targetDeg);
}

/**
 * When the element's slot `index` started: the last crossing of its start edge at or before `fromMs`,
 * at which the slot is known to be active.
 */
function slotStart(sample: (ms: number) => SunMoon, spec: ElementSpec, index: number, fromMs: number): number {
  const target = slotStartDeg(spec, index);
  if (diffAt(sample, spec, target, fromMs) < 0) {
    // The slot index was read at `fromMs` from the same value, so this is a rounding tie at the edge.
    return fromMs;
  }
  const span = slotSpanMs(spec);
  let lo = fromMs - span;
  for (let n = 0; diffAt(sample, spec, target, lo) >= 0; n++) {
    if (n >= BRACKET_MAX_STEPS) throw new Error(`panchang: ${spec.key} slot ${index} start not bracketed`);
    lo -= BRACKET_STEP_MS;
  }
  return Math.min(crossing(sample, spec, target, lo, fromMs), fromMs);
}

/** When slot `index + 1` begins, searching forward from `fromMs`, at which slot `index` is active. */
function slotEnd(sample: (ms: number) => SunMoon, spec: ElementSpec, index: number, fromMs: number): number {
  const target = slotStartDeg(spec, index + 1);
  const span = slotSpanMs(spec);
  let hi = fromMs + span;
  for (let n = 0; diffAt(sample, spec, target, hi) < 0; n++) {
    if (n >= BRACKET_MAX_STEPS) throw new Error(`panchang: ${spec.key} slot ${index} end not bracketed`);
    hi += BRACKET_STEP_MS;
  }
  return Math.max(crossing(sample, spec, target, fromMs, hi), fromMs);
}

interface RawItem {
  index: number;
  startMs: number;
  endMs: number;
}

/**
 * Every slot of the element active during [sunriseMs, nextSunriseMs): the one active at sunrise, then
 * each following one, until a slot ends at or after the next sunrise.
 */
function walkElement(
  sample: (ms: number) => SunMoon,
  spec: ElementSpec,
  sunriseMs: number,
  nextSunriseMs: number
): RawItem[] {
  const items: RawItem[] = [];
  let index = spec.indexOf(sample(sunriseMs));
  let startMs = slotStart(sample, spec, index, sunriseMs);
  let cursorMs = sunriseMs;
  // A day cannot hold more than ceil(1.2 d * 14.5 deg/d / 6 deg) + 1 slots of the narrowest element.
  for (let guard = 0; guard < 16; guard++) {
    const endMs = slotEnd(sample, spec, index, cursorMs);
    items.push({ index, startMs, endMs });
    if (endMs >= nextSunriseMs) return items;
    index = (index + 1) % spec.count;
    startMs = endMs;
    cursorMs = endMs;
  }
  throw new Error(`panchang: ${spec.key} walk did not reach the next sunrise`);
}

// ---------------------------------------------------------------------------
// The panchang
// ---------------------------------------------------------------------------

/**
 * Panchang of a civil date at a place, in the given ayanamsa. See the module header for the rules.
 *
 * Throws `RangeError` for an input that is not a real date or place, and for an unknown ayanamsa
 * (no fallback to another ayanamsa).
 */
export function calculatePanchang(input: PanchangInput, options: PanchangOptions): PanchangResult {
  assertInput(input);
  if (options === null || typeof options !== 'object' || options.ayanamsa === undefined || options.ayanamsa === null) {
    throw new TypeError('calculatePanchang: options.ayanamsa is required (no default)');
  }
  const { year, month, day, utcOffsetHours } = input;
  const weekday = new Date(civilDateUtcMs(year, month, day)).getUTCDay(); // 0 = Sunday

  const times = findSunTimes(input);
  const base = {
    date: dateString(year, month, day),
    weekday,
    weekdayName: WEEKDAY_NAMES[weekday],
    ayanamsa: options.ayanamsa,
    sunriseUtc: times.sunriseMs === null ? null : iso(times.sunriseMs),
    sunsetUtc: times.sunsetMs === null ? null : iso(times.sunsetMs),
    nextSunriseUtc: times.nextSunriseMs === null ? null : iso(times.nextSunriseMs),
    sunriseDefinition: SUNRISE_DEFINITION,
    sunriseStatus: times.status,
    utcOffsetHours,
  };

  if (times.sunriseMs === null || times.nextSunriseMs === null) {
    // Polar: the Hindu day has no sunrise at one end. No 06:00 is substituted.
    // Unknown ayanamsa still throws, as for a normal day.
    calculateEphemeris(new Date(civilDateUtcMs(year, month, day)), { ayanamsa: options.ayanamsa });
    const why = times.sunriseMs === null ? 'No sunrise on this civil date' : 'No second sunrise ends this Hindu day';
    return {
      ...base,
      // The weekday lord holds from the sunrise; with no sunrise there is no day lord.
      dayLord: times.sunriseMs === null ? null : DAY_LORDS[weekday],
      tithi: [],
      nakshatra: [],
      yoga: [],
      karana: [],
      warnings: [
        {
          code: 'no_sunrise',
          subject: 'sunrise',
          message:
            `${why} (${times.status}): the Hindu day is undefined, so no tithi, nakshatra, yoga or karana ` +
            `is listed${times.sunriseMs === null ? ' and there is no day lord' : ''}. No substitute sunrise is used.`,
        },
      ],
    };
  }

  const sample = makeSampler(options.ayanamsa, utcOffsetHours);
  const sunriseMs = times.sunriseMs;
  const nextSunriseMs = times.nextSunriseMs;

  const raw = new Map<ElementKey, RawItem[]>();
  for (const spec of ELEMENTS) raw.set(spec.key, walkElement(sample, spec, sunriseMs, nextSunriseMs));

  const toItem = (spec: ElementSpec, r: RawItem, name: (i: number) => string): PanchangItem => ({
    index: r.index,
    name: name(r.index),
    startUtc: iso(r.startMs),
    endUtc: iso(r.endMs),
    startsBeforeSunrise: r.startMs < sunriseMs,
  });
  const items = (key: ElementKey, name: (i: number) => string): PanchangItem[] => {
    const spec = ELEMENTS.find((e) => e.key === key)!;
    return raw.get(key)!.map((r) => toItem(spec, r, name));
  };

  const tithi: TithiItem[] = items('tithi', tithiName).map((it) => ({ ...it, paksha: tithiPaksha(it.index) }));
  const nakshatra: NakshatraItem[] = items('nakshatra', nakshatraName).map((it, i) => {
    // An item that starts inside the day starts at the nakshatra's edge: pada 1 (reading the Moon at
    // the found instant could land a millisecond before the edge and give pada 4 of the previous star).
    const startsInside = raw.get('nakshatra')![i].startMs > sunriseMs;
    return { ...it, pada: startsInside ? 1 : nakshatraPada(sample(sunriseMs).moon) };
  });
  const yoga = items('yoga', yogaName);
  const karana = items('karana', karanaName);

  return {
    ...base,
    dayLord: DAY_LORDS[weekday],
    tithi,
    nakshatra,
    yoga,
    karana,
    warnings: nearBoundaryWarnings({ tithi, nakshatra, yoga, karana }, sunriseMs, nextSunriseMs),
  };
}

/** A `near_boundary` warning for every element boundary within the threshold of the sunrise or next sunrise. */
function nearBoundaryWarnings(
  lists: Record<ElementKey, PanchangItem[]>,
  sunriseMs: number,
  nextSunriseMs: number
): PanchangWarning[] {
  const out: PanchangWarning[] = [];
  const refs: Array<['sunrise' | 'next_sunrise', number]> = [
    ['sunrise', sunriseMs],
    ['next_sunrise', nextSunriseMs],
  ];
  for (const key of ['tithi', 'nakshatra', 'yoga', 'karana'] as const) {
    const seen = new Set<string>();
    for (const item of lists[key]) {
      for (const boundaryUtc of [item.startUtc, item.endUtc]) {
        const boundaryMs = Date.parse(boundaryUtc);
        for (const [reference, refMs] of refs) {
          const seconds = Math.abs(boundaryMs - refMs) / 1000;
          const id = `${boundaryUtc}|${reference}`;
          if (seconds > PANCHANG_NEAR_BOUNDARY_SECONDS || seen.has(id)) continue;
          seen.add(id);
          out.push({
            code: 'near_boundary',
            subject: key,
            boundaryUtc,
            reference,
            seconds,
            message:
              `A ${key} boundary (${boundaryUtc}) is ${seconds.toFixed(1)} s from the ` +
              `${reference === 'sunrise' ? 'sunrise' : 'next sunrise'}; a small error in the Sun, the Moon, ` +
              `the ayanamsa or the sunrise could change which ${key} the day lists.`,
          });
        }
      }
    }
  }
  return out;
}
