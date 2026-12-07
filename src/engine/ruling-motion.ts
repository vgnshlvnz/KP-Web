/**
 * Live ruling planets and ruling-planet motion (work package `rulings-motion-live`, #147, part of #143).
 *
 * Behaviour spec: KP-Qt @443649f `src/livedata/livedata.cpp`; this file is a reimplementation from that
 * behaviour, not a port of its code.
 *  - `rulingPlanetsFull` ~648 and `rulingPlanets` ~938: the Lagna and Moon sign/star/sub/sub-sub lords at an
 *    instant, and the ruling-planet list. Here `calculateRulingPlanetsAt` is `calculateChart` at that instant,
 *    so the list is the one every other KP-Web route returns (`calculateRulingPlanets`).
 *  - `rulingMotionAt` ~1055: lords at a list of instants. Here `calculateRulingMotionSteps`.
 *  - `rulingMotionChanges` ~1078-1150: the instants at which the Lagna lord changes at a level. KP-Qt scans at
 *    fixed steps (2 s for sub-sub, 10 s for sub, ...) and bisects each flip, so it can miss a segment shorter than
 *    its step. Here `calculateRulingMotionChanges` WALKS the boundaries instead: from the current segment it
 *    predicts the crossing of the next boundary from the local speed, brackets it, and bisects on the classifier's
 *    own predicate (the segment `getPositionLords` puts the longitude in) to the millisecond. Nothing is sampled
 *    at a fixed step, so no short segment can be skipped.
 *  - `dayLordOf` ~467: the day lord changes at sunrise. KP-Web keeps its own rule (`calculateDayLord`: upper
 *    limb, civil-date weekday of the most recent sunrise at the place's UTC offset (#154), 48 h look-back);
 *    KP-Qt's disc-centre sunrise is NOT used. Day-lord changes are found by bisecting `calculateDayLord` itself
 *    around each forward `SearchRiseSet` sunrise, so a row's day lord always equals what the chart gives.
 *  - KP-Qt README :164-166 is the "lagna lord changes" checkbox: Lagna only. This module also reports the Moon
 *    and the day lord (superset, Q6 on #147); every row says which `body` changed.
 *
 * Definitions
 *  - A change at instant `c` means the lord is `to` on `[c, next change)` and `from` just before `c`. `c` is the
 *    FIRST millisecond whose segment differs, so the half-open check at c-1 ms / c holds exactly.
 *  - A window `[start, end]` reports the changes with `start < c <= end`. The state at `start` is `initial`.
 *    So `[a, m]` and `[m, b]` together give `[a, b]` exactly, whether or not `m` falls on a change.
 *  - A level's lord "changes" only when the lord PLANET differs across the boundary (Capricorn to Aquarius is
 *    Saturn to Saturn). Raw lord changes (`changed`) are factual and do not depend on the ruling-planet set
 *    (#24); `rulingPlanetsList` is derived from them with `calculateRulingPlanets`, and
 *    `rulingPlanetsListChanged` says whether it differs from the previous row.
 *
 * Positions come from the SAME functions as `calculateChart` (`calculateEphemeris` for the Moon, the Placidus
 * ascendant for the Lagna), rebuilt from the exported primitives so one Moon evaluation does not compute nine
 * bodies. `test/ruling-motion.test.ts` pins exact parity with `calculateChart` so the copy cannot drift.
 *
 * Civil-clock discontinuities. `kp_straight_line` and `kp_ayanamsa` are evaluated on the LOCAL civil date, so
 * the ayanamsa jumps when the local clock does. `kp_straight_line` steps by exactly 50.2388475 arcsec at local
 * New Year. `kp_ayanamsa` is NOT continuous at New Year either, contrary to the planning note on #147: KP-Qt's
 * `kpFracYear` divides by the length of the previous year on both sides of 1 January, so across 1 January 2028
 * the value moves by -0.1377 arcsec and across 1 January 2025 and 2029 by +0.1373 arcsec (leap-year effect, a
 * property of the KP-Qt formula, left as it is). With a `locationId` it also moves by about 0.006 arcsec when a
 * DST change shifts the civil clock one hour. The walk is split at each such instant, the lords just before and
 * just after are compared, and an `ayanamsa_step` entry is added when the mean ayanamsa moves by more than
 * `AYANAMSA_STEP_MIN_ARCSEC`. `kp_straight_line_adjusted` and the other modes do not depend on the civil date.
 *
 * Polar latitudes: the Lagna is not a one-to-one function of the sidereal time inside the polar circle, so
 * tracking it throws `PolarLatitudeError` (|lat| >= 90 - obliquity), as `calculateHoraryChart` does. The "now"
 * view (`calculateRulingPlanetsAt`) is just `calculateChart`, which uses its Porphyry fallback with a
 * `polar_fallback` warning. No sunrise: the day lord is `null` with `sunriseStatus` `no_sunrise_polar_*`.
 *
 * Open owner decisions, never decided here:
 *  - TODO(#24): ruling-planet membership. `options.rulingPlanetSet` goes unchanged to `calculateRulingPlanets` /
 *    `calculateChart`. KP-Qt's list differs (Asc-sub and Moon-sub added, de-duplicated, `rpUnique` ~668); that is
 *    evidence for the owner, not implemented.
 *  - TODO(#23): Rahu/Ketu agents. `options.nodeAgentRuleSet` goes unchanged to `calculateChart`; the motion walk
 *    does not use it. KP-Qt adds node agents to the ruling list (`rpNodeAgents` ~689), a different rule.
 * Pure TypeScript apart from `astronomy-engine`; runs in Cloudflare Workers.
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
import { isAyanamsaMode, unsupportedAyanamsaMessage } from './ayanamsa-defs.js';
import type { KpCivilDate } from './ayanamsa-defs.js';
import { NEAR_BOUNDARY_THRESHOLD_ARCSEC } from './conventions.js';
import { isKpQtTableAyanamsa } from './kpqt-precession.js';
import { getPositionLords, NAKSHATRA_SPAN_DEG, VIMSHOTTARI_LORDS } from './kp-lords.js';
import { asc1, isPolarLatitude, PolarLatitudeError } from './placidus.js';
import { calculateDayLord, calculateRulingPlanets, type DayLordPlace } from './ruling-planets.js';
import { calculateChart } from './index.js';
import type {
  ChartCalculationOptions,
  ChartWarning,
  DateTimeLocation,
  KPPlanetLord,
  RulingPlanets,
  RulingPlanetsWithoutSunrise,
} from './types.js';

// ---------------------------------------------------------------------------
// Limits (provisional, Workers Paid plan; finalised from the #147 benchmark, see the Done comment)
// ---------------------------------------------------------------------------

/**
 * The caps, as one block. They bound the response size and the work, not correctness. Provisional until the
 * owner confirms the plan (Q5 on #147); change them here only.
 */
export const RulingMotionLimits = {
  /** Longest window, days. */
  maxWindowDays: 31,
  /** Most rows in `steps` mode. */
  maxStepRows: 1000,
  /** Most rows in `changes` mode (a row is one group of changes within 2 ms). */
  maxChangeRows: 2000,
  /**
   * Most boundary crossings the walk may be asked to make, estimated before the walk from the window and the
   * levels: the number of distinct boundary instants (star and sub boundaries are also sub-sub ones; sign boundaries
   * are a separate set).
   */
  maxEstimatedCrossings: 2000,
  /** Shortest `stepSeconds`. */
  minStepSeconds: 1,
} as const;

/** Changes within this many milliseconds of each other are one row. */
const GROUP_WITHIN_MS = 2;

/** Smallest mean-ayanamsa jump, arcsec, reported as an `ayanamsa_step`. A continuous drift is 1.6e-9 arcsec per ms. */
export const RulingMotionAyanamsaStepMinArcsec = 1e-3;

/** Default `levels` and `bodies` of `calculateRulingMotionChanges` (KP-Qt's checkbox covers the Lagna only). */
export const RulingMotionDefaultLevels: readonly RulingMotionLevel[] = ['sign', 'star', 'sub'];
export const RulingMotionDefaultBodies: readonly RulingMotionBody[] = ['lagna', 'moon'];

/** Raised when the walk meets more crossings or rows than the caps allow after the estimate let it start. */
export class RulingMotionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RulingMotionLimitError';
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RulingMotionLevel = 'sign' | 'star' | 'sub' | 'sub_sub';
export type RulingMotionBody = 'lagna' | 'moon';

const LEVEL_ORDER: readonly RulingMotionLevel[] = ['sign', 'star', 'sub', 'sub_sub'];
const BODY_ORDER: readonly RulingMotionBody[] = ['lagna', 'moon'];

/** The place, with the UTC offset as a function of the instant (fixed for coordinates, IANA for `locationId`). */
export interface RulingMotionPlace {
  latitude: number;
  longitude: number;
  /** Seconds east of UTC at the UTC instant `epochMs`. */
  utcOffsetSecondsAt(epochMs: number): number;
  /**
   * The instants in (`startMs`, `endMs`] at which the offset changes. Omit for a fixed offset. Only used for
   * `kp_ayanamsa`, which reads the local clock time.
   */
  utcOffsetChangesBetween?(startMs: number, endMs: number): number[];
}

export interface RulingMotionLords {
  /** Sidereal longitude, degrees 0-360. */
  longitudeDeg: number;
  signLord: KPPlanetLord;
  starLord: KPPlanetLord;
  subLord: KPPlanetLord;
  subSubLord: KPPlanetLord;
}

export type RulingMotionSunriseStatus = 'ok' | 'no_sunrise_polar_night' | 'no_sunrise_polar_day';

export interface RulingMotionChange {
  body: 'lagna' | 'moon' | 'day_lord' | 'ayanamsa_step';
  /** The lord level; `null` for `day_lord` and `ayanamsa_step`. */
  level: RulingMotionLevel | null;
  /** Planet name, `null` (no day lord), or for `ayanamsa_step` the mean ayanamsa in degrees. */
  from: string | number | null;
  to: string | number | null;
}

export interface RulingMotionState {
  instantUtc: string;
  localTime: string;
  /** `null` only when the Lagna is not tracked and the latitude is polar. */
  lagna: RulingMotionLords | null;
  moon: RulingMotionLords;
  dayLord: KPPlanetLord | null;
  sunriseUtc: string | null;
  sunriseStatus: RulingMotionSunriseStatus;
  /** From `calculateRulingPlanets` (TODO(#24)); `null` when there is no Lagna to take the lords from. */
  rulingPlanetsList: KPPlanetLord[] | null;
}

export interface RulingMotionRow extends RulingMotionState {
  /** `changes` mode only. */
  changed?: RulingMotionChange[];
  /** `changes` mode only: the derived list differs from the previous row's (or from `initial`'s). */
  rulingPlanetsListChanged?: boolean;
}

export interface RulingMotionWarning {
  code: 'no_sunrise' | 'ayanamsa_step' | 'lagna_not_tracked' | 'lagna_unavailable_polar';
  message: string;
}

export interface RulingMotionResult {
  mode: 'steps' | 'changes';
  ayanamsa: ChartCalculationOptions['ayanamsa'];
  window: {
    startUtc: string;
    endUtc: string;
    startLocal: string;
    endLocal: string;
    durationSeconds: number;
  };
  /** `changes` mode: the levels and bodies tracked. */
  levels?: RulingMotionLevel[];
  bodies?: RulingMotionBody[];
  /** `steps` mode. */
  stepSeconds?: number;
  /** `changes` mode: the pre-flight estimate of boundary crossings. */
  estimatedCrossings?: number;
  warnings: RulingMotionWarning[];
  /** The state at `window.startUtc`. In `steps` mode it is `rows[0]`. */
  initial: RulingMotionState;
  rows: RulingMotionRow[];
  note: string;
}

export interface RulingMotionStepsInput {
  startMs: number;
  endMs: number;
  stepSeconds: number;
}

export interface RulingMotionChangesInput {
  startMs: number;
  endMs: number;
  levels?: readonly RulingMotionLevel[];
  bodies?: readonly RulingMotionBody[];
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

const JD_J2000 = 2451545.0;
const MS_PER_DAY = 86400000;
const SIDEREAL_DAY_DEG = 360.9856; // the Lagna's mean rate, degrees per day
const MOON_MEAN_DEG_PER_DAY = 13.2;

/** Milliseconds of a UTC civil date-time; years 0-99 are not read as 1900-1999. */
function utcMsOf(year: number, month: number, day: number, h: number, mi: number, s: number, ms: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(h, mi, s, ms);
  return d.getTime();
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** `2026-12-07T11:00:00.000+08:00`: the instant on the local clock, with its offset (seconds shown only if not zero). */
export function formatRulingMotionLocalTime(epochMs: number, offsetSeconds: number): string {
  const d = new Date(epochMs + offsetSeconds * 1000);
  const abs = Math.abs(offsetSeconds);
  const hh = Math.floor(abs / 3600);
  const mm = Math.floor((abs % 3600) / 60);
  const ss = abs % 60;
  return (
    `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}` +
    `${offsetSeconds < 0 ? '-' : '+'}${pad(hh)}:${pad(mm)}${ss ? ':' + pad(ss) : ''}`
  );
}

function wrapDelta(a: number, b: number): number {
  let d = a - b;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function assertAyanamsaOption(options: ChartCalculationOptions): void {
  if (options === null || typeof options !== 'object' || !isAyanamsaMode(options.ayanamsa)) {
    // No silent fallback to another mode.
    throw new RangeError(unsupportedAyanamsaMessage(options?.ayanamsa));
  }
}

function assertPlace(place: RulingMotionPlace): void {
  if (!Number.isFinite(place.latitude) || place.latitude < -90 || place.latitude > 90) {
    throw new RangeError(`latitude must be within [-90, 90], got ${place.latitude}`);
  }
  if (!Number.isFinite(place.longitude) || place.longitude < -180 || place.longitude > 180) {
    throw new RangeError(`longitude must be within [-180, 180], got ${place.longitude}`);
  }
}

// ---------------------------------------------------------------------------
// The sampler: Moon and Lagna sidereal longitude at an instant, as `calculateChart` computes them
// ---------------------------------------------------------------------------

interface Sampler {
  moonLon(epochMs: number): number;
  lagnaLon(epochMs: number): number;
  /** Mean ayanamsa, degrees, at the instant (what steps at a civil-clock discontinuity). */
  meanAyanamsaDeg(epochMs: number): number;
}

function makeSampler(options: ChartCalculationOptions, place: RulingMotionPlace): Sampler {
  const mode = options.ayanamsa;
  const usesCivilDate = mode === 'kp_straight_line' || mode === 'kp_ayanamsa';
  const tableMode = isKpQtTableAyanamsa(mode);

  /** The local civil date of the instant, which `calculateChart` passes as `civilDate`. */
  function civilAt(epochMs: number): KpCivilDate | undefined {
    if (!usesCivilDate) return undefined;
    const d = new Date(epochMs + place.utcOffsetSecondsAt(epochMs) * 1000);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }

  /** `calculateEphemeris`: the ayanamsa JD is UT for KP-Qt's table modes and TT for the rest. */
  function ayanamsaAt(time: Astronomy.AstroTime, dPsiDeg: number, epochMs: number) {
    const jd = tableMode ? time.ut + JD_J2000 : time.tt + JD_J2000;
    return calculateAyanamsa(jd, mode, dPsiDeg, civilAt(epochMs));
  }

  return {
    moonLon(epochMs) {
      const time = Astronomy.MakeTime(new Date(epochMs));
      const nut = nutationAtTime(time);
      const trueAyanamsa = ayanamsaAt(time, nut.dPsi, epochMs).trueAyanamsa;
      // `ephemeris.ts` nutationShiftDeg + tropicalCoordinates('Moon') + the sidereal subtraction.
      const shift = nut.dPsi - Astronomy.e_tilt(time).dpsi / 3600.0;
      const tropical = normalizeDegrees(Astronomy.EclipticGeoMoon(time).lon + shift);
      return normalizeDegrees(tropical - trueAyanamsa);
    },
    lagnaLon(epochMs) {
      const time = Astronomy.MakeTime(new Date(epochMs));
      const nut = nutationAtTime(time);
      const trueAyanamsa = ayanamsaAt(time, nut.dPsi, epochMs).trueAyanamsa;
      // `calculateChartWithArmc` + `calculatePlacidusCusps`: cusp 1 is asc1(ARMC + 90) at the true obliquity.
      const jdUT = time.ut + JD_J2000;
      const obl = calculateObliquity(jdUT, nut.dEps);
      const st = calculateSiderealTime(jdUT, place.longitude, nut.dPsi, obl.trueObliquity);
      const th = normalizeDegrees(st.armc);
      let fi = place.latitude;
      if (Math.abs(Math.abs(fi) - 90.0) < 1.0e-10) fi = fi < 0 ? -90.0 + 1.0e-10 : 90.0 - 1.0e-10;
      const ascTropical = asc1(th + 90.0, fi, sind(obl.trueObliquity), cosd(obl.trueObliquity));
      return normalizeDegrees(ascTropical - trueAyanamsa);
    },
    meanAyanamsaDeg(epochMs) {
      const time = Astronomy.MakeTime(new Date(epochMs));
      return ayanamsaAt(time, nutationAtTime(time).dPsi, epochMs).meanAyanamsa;
    },
  };
}

// ---------------------------------------------------------------------------
// Lords and segments
// ---------------------------------------------------------------------------

type Position = ReturnType<typeof lordsAtLongitude>;

const LORD_OPTIONS = { nearBoundaryThresholdArcsec: NEAR_BOUNDARY_THRESHOLD_ARCSEC };

function lordsAtLongitude(lon: number) {
  return getPositionLords(lon, LORD_OPTIONS);
}

function lordAtLevel(p: Position, level: RulingMotionLevel): KPPlanetLord {
  switch (level) {
    case 'sign':
      return p.signLord;
    case 'star':
      return p.starLord;
    case 'sub':
      return p.subLord;
    case 'sub_sub':
      return p.subSubLord;
  }
}

/** Identity of the segment (sign, star, sub or sub-sub) a position is in: what the classifier itself decides. */
function segmentKey(p: Position, level: RulingMotionLevel): number {
  switch (level) {
    case 'sign':
      return p.signIndex;
    case 'star':
      return p.starIndex;
    case 'sub':
      return p.starIndex * 9 + VIMSHOTTARI_LORDS.indexOf(p.subLord);
    case 'sub_sub':
      return (p.starIndex * 9 + VIMSHOTTARI_LORDS.indexOf(p.subLord)) * 9 + VIMSHOTTARI_LORDS.indexOf(p.subSubLord);
  }
}

/**
 * One number that changes exactly when the position leaves its segment at ANY of the requested levels. The four
 * partitions of the zodiac are not nested: stars, subs and sub-subs refine each other, but a sign boundary
 * (every 30 deg) falls inside a star, sub or sub-sub except at every fourth one.
 */
function combinedKey(p: Position, levels: readonly RulingMotionLevel[]): number {
  let key = 0;
  for (const level of levels) key = key * 2187 + segmentKey(p, level); // 2187 = 27 x 9 x 9 > every segment index
  return key;
}

/** Degrees from the position to the end of its segment at the level (the next boundary of that level). */
function degreesToSegmentEnd(p: Position, level: RulingMotionLevel): number {
  switch (level) {
    case 'sign':
      return (p.signIndex + 1) * 30 - p.longitude;
    case 'star':
      return (p.starIndex + 1) * NAKSHATRA_SPAN_DEG - p.longitude;
    case 'sub':
      return p.distanceToSubEndArcsec / 3600;
    case 'sub_sub':
      return p.distanceToSubSubEndArcsec / 3600;
  }
}

/** Degrees to the nearest next boundary of any requested level. */
function degreesToNextBoundary(p: Position, levels: readonly RulingMotionLevel[]): number {
  let nearest = Infinity;
  for (const level of levels) nearest = Math.min(nearest, degreesToSegmentEnd(p, level));
  return nearest;
}

function toLords(p: Position): RulingMotionLords {
  return {
    longitudeDeg: p.longitude,
    signLord: p.signLord,
    starLord: p.starLord,
    subLord: p.subLord,
    subSubLord: p.subSubLord,
  };
}

// ---------------------------------------------------------------------------
// The boundary walk
// ---------------------------------------------------------------------------

interface MotionEvent {
  ms: number;
  body: RulingMotionChange['body'];
  level: RulingMotionLevel | null;
  from: string | number | null;
  to: string | number | null;
}

interface Budget {
  visits: number;
  maxVisits: number;
}

/**
 * Every change at `levels` of the lord of a body whose sidereal longitude `lonAt(ms)` only increases
 * (the Moon, and the Lagna outside the polar circle), for instants `c` with `fromMs < c <= toMs`.
 *
 * From the current position the next boundary is the nearest end of the segment the position is in, over the
 * requested levels (stars, subs and sub-subs refine each other, but sign boundaries are a separate partition). Its
 * crossing is predicted from the local speed, then narrowed with the classifier's own predicate (is the position
 * still in the same segment at every requested level?) until the first millisecond in the new segment is known.
 */
function walkBody(
  body: RulingMotionBody,
  lonAt: (epochMs: number) => number,
  fromMs: number,
  toMs: number,
  levels: readonly RulingMotionLevel[],
  budget: Budget
): MotionEvent[] {
  const out: MotionEvent[] = [];
  const fallbackSpeed = (body === 'lagna' ? SIDEREAL_DAY_DEG : MOON_MEAN_DEG_PER_DAY) / MS_PER_DAY; // deg per ms

  let t = fromMs;
  let lon = lonAt(t);
  let pos = lordsAtLongitude(lon);

  while (t < toMs) {
    const key0 = combinedKey(pos, levels);
    const base = lon;
    const unwrap = (x: number): number => base + wrapDelta(x, base);
    const target = base + degreesToNextBoundary(pos, levels);

    let v = (unwrap(lonAt(t + 1000)) - base) / 1000;
    if (!(v > 0)) v = fallbackSpeed;

    let lo = t; // last instant known to be in the segment
    let uLo = base;
    let hi = Infinity; // first instant known to be in a later segment
    let lonHi = NaN;
    let prevT = t;
    let prevU = base;
    let settled = false; // no change at or before toMs
    for (let iter = 0; hi - lo > 1; iter++) {
      if (iter > 400) throw new Error(`ruling motion: no convergence for ${body} near ${new Date(t).toISOString()}`);
      let g: number;
      if (iter < 12) g = Math.floor(lo + (target - uLo) / v);
      else if (Number.isFinite(hi)) g = lo + Math.floor((hi - lo) / 2);
      else g = lo + 1000 * 2 ** (iter - 12);
      g = Math.max(g, lo + 1);
      if (Number.isFinite(hi)) g = Math.min(g, hi - 1);
      if (g > toMs) g = toMs;
      if (g <= lo) {
        settled = true;
        break;
      }
      const lonG = lonAt(g);
      const uG = unwrap(lonG);
      if (combinedKey(lordsAtLongitude(lonG), levels) === key0) {
        lo = g;
        uLo = uG;
        if (lo >= toMs) {
          settled = true;
          break;
        }
      } else {
        hi = g;
        lonHi = lonG;
      }
      if (g !== prevT) {
        const nv = (uG - prevU) / (g - prevT);
        if (nv > 0) v = nv;
      }
      prevT = g;
      prevU = uG;
    }
    if (settled) break;

    // `hi` is the first millisecond in the new segment.
    const next = lordsAtLongitude(lonHi);
    for (const level of levels) {
      const from = lordAtLevel(pos, level);
      const to = lordAtLevel(next, level);
      if (from !== to) out.push({ ms: hi, body, level, from, to });
    }
    budget.visits += 1;
    if (budget.visits > budget.maxVisits) {
      throw new RulingMotionLimitError(
        `The walk met more than ${budget.maxVisits} boundary crossings; shorten the window or use coarser levels.`
      );
    }
    t = hi;
    lon = lonHi;
    pos = next;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Civil-clock discontinuities (kp_straight_line, kp_ayanamsa)
// ---------------------------------------------------------------------------

/**
 * Instants in (`startMs`, `endMs`] at which the ayanamsa of the mode may jump because the local civil clock
 * does: local New Year (kp_straight_line and kp_ayanamsa) and, for kp_ayanamsa, offset changes (DST).
 */
function civilDiscontinuities(
  mode: ChartCalculationOptions['ayanamsa'],
  place: RulingMotionPlace,
  startMs: number,
  endMs: number
): number[] {
  if (mode !== 'kp_straight_line' && mode !== 'kp_ayanamsa') return [];
  const yearAt = (ms: number): number => new Date(ms + place.utcOffsetSecondsAt(ms) * 1000).getUTCFullYear();
  const found = new Set<number>();
  const lastYear = yearAt(endMs);
  for (let year = yearAt(startMs) + 1; year <= lastYear; year++) {
    const jan1Utc = utcMsOf(year, 1, 1, 0, 0, 0, 0);
    let lo = jan1Utc - 30 * 3600 * 1000; // local civil year is still < year
    let hi = jan1Utc + 30 * 3600 * 1000; // local civil year is >= year
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (yearAt(mid) >= year) hi = mid;
      else lo = mid;
    }
    if (hi > startMs && hi <= endMs) found.add(hi);
  }
  if (mode === 'kp_ayanamsa' && place.utcOffsetChangesBetween) {
    for (const c of place.utcOffsetChangesBetween(startMs, endMs)) found.add(c);
  }
  return [...found].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Day lord changes
// ---------------------------------------------------------------------------

/**
 * Instants `c` in (`startMs`, `endMs`] at which `calculateDayLord` changes its day lord (a sunrise, or the
 * 48-hour look-back letting go of the last sunrise: no day lord until the next one). Candidates are the forward
 * `SearchRiseSet` sunrises and each sunrise + 48 h; each is then bisected on `calculateDayLord` itself, so the
 * answer is the first millisecond at which the function the chart uses gives the new lord.
 */
/** The place with the UTC offset in force at `ms`, as `calculateDayLord` needs it (#154). */
function dayLordPlace(place: RulingMotionPlace, ms: number): DayLordPlace {
  return { latitude: place.latitude, longitude: place.longitude, utcOffsetHours: place.utcOffsetSecondsAt(ms) / 3600 };
}

function dayLordEvents(place: RulingMotionPlace, startMs: number, endMs: number): MotionEvent[] {
  const lordAt = (ms: number): KPPlanetLord | null =>
    calculateDayLord(new Date(ms), dayLordPlace(place, ms)).dayLord;
  const observer = new Astronomy.Observer(place.latitude, place.longitude, 0);

  const seeds: number[] = [];
  let from = startMs - 49 * 3600 * 1000;
  const searchEnd = endMs + 5000;
  while (from < searchEnd) {
    const sunrise = Astronomy.SearchRiseSet(Astronomy.Body.Sun, observer, +1, new Date(from), (searchEnd - from) / MS_PER_DAY);
    if (!sunrise) break;
    const ms = Math.round(sunrise.date.getTime());
    seeds.push(ms, ms + 48 * 3600 * 1000);
    from = ms + 60 * 1000;
  }

  const found = new Set<number>();
  const out: MotionEvent[] = [];
  for (const seed of seeds) {
    const lo0 = Math.max(seed - 2500, startMs);
    const hi0 = Math.min(seed + 2500, endMs);
    if (hi0 <= lo0) continue;
    const before = lordAt(lo0);
    const after = lordAt(hi0);
    if (before === after) continue;
    let lo = lo0; // still `before`
    let hi = hi0; // already different
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (lordAt(mid) === before) lo = mid;
      else hi = mid;
    }
    if (found.has(hi)) continue;
    found.add(hi);
    out.push({ ms: hi, body: 'day_lord', level: null, from: before, to: lordAt(hi) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// State at an instant
// ---------------------------------------------------------------------------

interface StateContext {
  sampler: Sampler;
  place: RulingMotionPlace;
  options: ChartCalculationOptions;
  /** The Lagna can be computed (not inside the polar circle). */
  lagnaAvailable: boolean;
}

function stateAt(ctx: StateContext, epochMs: number): RulingMotionState {
  const date = new Date(epochMs);
  const coordinates = dayLordPlace(ctx.place, epochMs);
  const moon = lordsAtLongitude(ctx.sampler.moonLon(epochMs));
  const lagna = ctx.lagnaAvailable ? lordsAtLongitude(ctx.sampler.lagnaLon(epochMs)) : null;
  const common = {
    instantUtc: date.toISOString(),
    localTime: formatRulingMotionLocalTime(epochMs, ctx.place.utcOffsetSecondsAt(epochMs)),
    moon: toLords(moon),
  };
  if (lagna === null) {
    const day = calculateDayLord(date, coordinates);
    return {
      ...common,
      lagna: null,
      dayLord: day.dayLord,
      sunriseUtc: day.sunriseUtc,
      sunriseStatus: day.sunriseStatus,
      rulingPlanetsList: null,
    };
  }
  // TODO(#24): membership of the list is `options.rulingPlanetSet`; this module never chooses it.
  const rp = calculateRulingPlanets(lagna, moon, date, coordinates, { rulingPlanetSet: ctx.options.rulingPlanetSet });
  return {
    ...common,
    lagna: toLords(lagna),
    dayLord: rp.dayLord,
    sunriseUtc: rp.sunriseUtc,
    sunriseStatus: rp.sunriseStatus,
    rulingPlanetsList: rp.rulingPlanetsList,
  };
}

function windowOf(place: RulingMotionPlace, startMs: number, endMs: number): RulingMotionResult['window'] {
  return {
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
    startLocal: formatRulingMotionLocalTime(startMs, place.utcOffsetSecondsAt(startMs)),
    endLocal: formatRulingMotionLocalTime(endMs, place.utcOffsetSecondsAt(endMs)),
    durationSeconds: (endMs - startMs) / 1000,
  };
}

function trueObliquityAt(epochMs: number): number {
  const time = Astronomy.MakeTime(new Date(epochMs));
  return calculateObliquity(time.ut + JD_J2000, nutationAtTime(time).dEps).trueObliquity;
}

/** Throws `PolarLatitudeError` where the Lagna cannot be tracked (the horary rule, `calculateHoraryChart`). */
function assertLagnaTrackable(place: RulingMotionPlace, startMs: number, endMs: number): void {
  for (const ms of [startMs, endMs]) {
    const obliquity = trueObliquityAt(ms);
    if (isPolarLatitude(place.latitude, obliquity)) {
      throw new PolarLatitudeError(
        `The Lagna cannot be tracked at latitude ${place.latitude}: inside the polar circle ` +
          `(|latitude| >= 90 - obliquity = ${(90 - obliquity).toFixed(2)}) the Ascendant is not a one-to-one function ` +
          'of the sidereal time. Track the Moon only (bodies: ["moon"]).',
        place.latitude,
        obliquity
      );
    }
  }
}

function assertWindow(startMs: number, endMs: number): void {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new RangeError('start and end must be valid instants');
  if (!(endMs > startMs)) throw new RangeError('"end" must be after "start".');
  const days = (endMs - startMs) / MS_PER_DAY;
  if (days > RulingMotionLimits.maxWindowDays) {
    throw new RangeError(
      `The window is ${days.toFixed(2)} days; the longest allowed is ${RulingMotionLimits.maxWindowDays} days.`
    );
  }
}

/** Boundaries per degree of the star/sub/sub-sub partition (stars refine into subs, subs into sub-subs). */
const STAR_FAMILY_DENSITY_PER_DEGREE: Record<'star' | 'sub' | 'sub_sub', number> = {
  star: 27 / 360,
  sub: 243 / 360,
  sub_sub: 2187 / 360,
};
/** The 12 sign boundaries; every fourth one (3 of 12) is also a star boundary. */
const SIGN_DENSITY_PER_DEGREE = 12 / 360;

/**
 * Boundary crossings the walk will make for a window: for each tracked body, the degrees it travels times the
 * number of distinct boundaries per degree over the requested levels. The finest of star, sub and sub-sub holds the
 * coarser two; sign boundaries are added (an overestimate of at most 3 in 12, never an under-count). The day lord's
 * sunrises (one per day, always reported) are added, so the estimate is also the expected number of rows.
 */
export function estimateRulingMotionCrossings(
  windowDays: number,
  bodies: readonly RulingMotionBody[],
  levels: readonly RulingMotionLevel[]
): number {
  const starFamily = levels.filter((l): l is 'star' | 'sub' | 'sub_sub' => l !== 'sign');
  const finestStarFamily = starFamily.length > 0 ? starFamily[starFamily.length - 1] : null;
  const density =
    (levels.includes('sign') ? SIGN_DENSITY_PER_DEGREE : 0) +
    (finestStarFamily ? STAR_FAMILY_DENSITY_PER_DEGREE[finestStarFamily] : 0);
  let total = 0;
  for (const body of bodies) {
    total += windowDays * (body === 'lagna' ? SIDEREAL_DAY_DEG : MOON_MEAN_DEG_PER_DAY) * density;
  }
  // Day-lord changes are always reported: one per sunrise, so about one per day.
  return Math.ceil(total) + Math.ceil(windowDays) + 1;
}

function normalizeLevels(levels: readonly RulingMotionLevel[] | undefined): RulingMotionLevel[] {
  const given = levels ?? RulingMotionDefaultLevels;
  if (!Array.isArray(given) || given.length === 0) throw new RangeError('"levels" must be a non-empty list.');
  for (const l of given) {
    if (!LEVEL_ORDER.includes(l)) throw new RangeError(`Unknown level "${String(l)}"; use sign, star, sub or sub_sub.`);
  }
  return LEVEL_ORDER.filter((l) => given.includes(l));
}

function normalizeBodies(bodies: readonly RulingMotionBody[] | undefined): RulingMotionBody[] {
  const given = bodies ?? RulingMotionDefaultBodies;
  if (!Array.isArray(given) || given.length === 0) throw new RangeError('"bodies" must be a non-empty list.');
  for (const b of given) {
    if (!BODY_ORDER.includes(b)) throw new RangeError(`Unknown body "${String(b)}"; use lagna or moon.`);
  }
  return BODY_ORDER.filter((b) => given.includes(b));
}

/**
 * The same wording on the "now" and the motion responses: the ruling list is provisional (#23, #24). Not a request
 * field; the set comes from `ENGINE_CONFIG`.
 */
export const RulingMotionProvisionalListNote =
  'The ruling-planet list follows the interim rulingPlanetSet from ENGINE_CONFIG (echoed in config) and is not the ' +
  "owner's decision (#23, #24).";

const NOTE =
  'Raw lord changes (changed) are factual and independent of the ruling-planet set (#24); rulingPlanetsList is ' +
  'derived from them. KP-Qt tracks the Lagna only; the Moon and the day lord are reported as well. A change at ' +
  'instant c means the new lord holds from c (inclusive) until the next change. Inside the polar circle only the ' +
  'Moon can be tracked: the Lagna and rulingPlanetsList are then null (warning lagna_unavailable_polar). ' +
  RulingMotionProvisionalListNote;

// ---------------------------------------------------------------------------
// steps mode
// ---------------------------------------------------------------------------

/**
 * The state at `startMs`, `startMs + step`, ... up to `endMs` (KP-Qt `rulingMotionAt`). The Lagna is shown on
 * every row, so a polar latitude is refused (`PolarLatitudeError`).
 */
export function calculateRulingMotionSteps(
  input: RulingMotionStepsInput,
  place: RulingMotionPlace,
  options: ChartCalculationOptions
): RulingMotionResult {
  assertAyanamsaOption(options);
  assertPlace(place);
  const { startMs, endMs, stepSeconds } = input;
  assertWindow(startMs, endMs);
  if (!Number.isInteger(stepSeconds) || stepSeconds < RulingMotionLimits.minStepSeconds) {
    throw new RangeError(`"stepSeconds" must be an integer >= ${RulingMotionLimits.minStepSeconds}.`);
  }
  const count = Math.floor((endMs - startMs) / (stepSeconds * 1000)) + 1;
  if (count > RulingMotionLimits.maxStepRows) {
    throw new RangeError(
      `That step gives ${count} rows; the most allowed is ${RulingMotionLimits.maxStepRows}. Use a larger "stepSeconds" or a shorter window.`
    );
  }
  assertLagnaTrackable(place, startMs, endMs);

  const ctx: StateContext = { sampler: makeSampler(options, place), place, options, lagnaAvailable: true };
  const rows: RulingMotionRow[] = [];
  for (let i = 0; i < count; i++) rows.push(stateAt(ctx, startMs + i * stepSeconds * 1000));
  const initial = rows[0];
  return {
    mode: 'steps',
    ayanamsa: options.ayanamsa,
    window: windowOf(place, startMs, endMs),
    stepSeconds,
    warnings: initialWarnings(initial),
    initial,
    rows,
    note: NOTE,
  };
}

function initialWarnings(initial: RulingMotionState): RulingMotionWarning[] {
  const warnings: RulingMotionWarning[] = [];
  if (initial.dayLord === null) {
    warnings.push({
      code: 'no_sunrise',
      message:
        `No sunrise in the 48 hours before the start of the window (${initial.sunriseStatus}); ` +
        'there is no day lord until the next sunrise.',
    });
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// changes mode
// ---------------------------------------------------------------------------

/**
 * Every change of the Lagna and Moon lords at the requested levels, and of the day lord, in
 * (`startMs`, `endMs`] (KP-Qt `rulingMotionChanges`, extended; see the module header).
 */
export function calculateRulingMotionChanges(
  input: RulingMotionChangesInput,
  place: RulingMotionPlace,
  options: ChartCalculationOptions
): RulingMotionResult {
  assertAyanamsaOption(options);
  assertPlace(place);
  const { startMs, endMs } = input;
  assertWindow(startMs, endMs);
  const levels = normalizeLevels(input.levels);
  const bodies = normalizeBodies(input.bodies);

  const estimatedCrossings = estimateRulingMotionCrossings((endMs - startMs) / MS_PER_DAY, bodies, levels);
  if (estimatedCrossings > RulingMotionLimits.maxEstimatedCrossings) {
    throw new RangeError(
      `That request needs about ${estimatedCrossings} boundary crossings (${bodies.join(' and ')} at ${levels.join(', ')}); ` +
        `the most allowed is ${RulingMotionLimits.maxEstimatedCrossings}. Shorten the window, track one body, or use coarser levels.`
    );
  }
  const trackLagna = bodies.includes('lagna');
  if (trackLagna) assertLagnaTrackable(place, startMs, endMs);
  // Rows show the Lagna's lords (and the ruling list) wherever the Lagna exists, tracked or not.
  const lagnaAvailable =
    trackLagna ||
    (!isPolarLatitude(place.latitude, trueObliquityAt(startMs)) &&
      !isPolarLatitude(place.latitude, trueObliquityAt(endMs)));

  const sampler = makeSampler(options, place);
  const ctx: StateContext = { sampler, place, options, lagnaAvailable };
  const lonAt: Record<RulingMotionBody, (ms: number) => number> = {
    lagna: sampler.lagnaLon,
    moon: sampler.moonLon,
  };
  const budget: Budget = { visits: 0, maxVisits: RulingMotionLimits.maxEstimatedCrossings * 2 };

  // Segments of continuous ayanamsa, cut at the civil-clock discontinuities.
  const splits = civilDiscontinuities(options.ayanamsa, place, startMs, endMs);
  const starts = [startMs, ...splits];
  const ends = [...splits.map((s) => s - 1), endMs];

  const events: MotionEvent[] = [];
  for (const body of bodies) {
    for (let i = 0; i < starts.length; i++) {
      if (ends[i] > starts[i]) events.push(...walkBody(body, lonAt[body], starts[i], ends[i], levels, budget));
    }
  }
  const warnings = initialWarnings(stateAt(ctx, startMs));
  for (const t of splits) {
    for (const body of bodies) {
      const before = lordsAtLongitude(lonAt[body](t - 1));
      const after = lordsAtLongitude(lonAt[body](t));
      for (const level of levels) {
        const from = lordAtLevel(before, level);
        const to = lordAtLevel(after, level);
        if (from !== to) events.push({ ms: t, body, level, from, to });
      }
    }
    const fromMean = sampler.meanAyanamsaDeg(t - 1);
    const toMean = sampler.meanAyanamsaDeg(t);
    if (Math.abs(toMean - fromMean) * 3600 > RulingMotionAyanamsaStepMinArcsec) {
      events.push({ ms: t, body: 'ayanamsa_step', level: null, from: fromMean, to: toMean });
    }
  }
  if (events.some((e) => e.body === 'ayanamsa_step')) {
    warnings.push({
      code: 'ayanamsa_step',
      message:
        `${options.ayanamsa} is read from the local civil clock, so it jumps at local New Year` +
        `${options.ayanamsa === 'kp_ayanamsa' ? ' and, with a location, when its UTC offset changes' : ''}; ` +
        'each jump is an "ayanamsa_step" entry, with any lord change it causes.',
    });
  }
  if (!trackLagna) {
    if (lagnaAvailable) {
      warnings.push({
        code: 'lagna_not_tracked',
        message: 'The Lagna is not in "bodies": its lords on a row are a sample at that instant, not tracked between rows.',
      });
    } else {
      warnings.push({
        code: 'lagna_unavailable_polar',
        message:
          'The latitude is inside the polar circle, where the Lagna is not tracked and is not shown: "lagna" and ' +
          '"rulingPlanetsList" are null on every row. Only the Moon and the day lord are reported.',
      });
    }
  }
  events.push(...dayLordEvents(place, startMs, endMs));
  events.sort((a, b) => a.ms - b.ms);

  // Group changes within 2 ms into one row, at the last of them so that the row's state includes all of them.
  const groups: MotionEvent[][] = [];
  for (const ev of events) {
    const group = groups[groups.length - 1];
    if (group && ev.ms - group[0].ms <= GROUP_WITHIN_MS) group.push(ev);
    else groups.push([ev]);
  }
  if (groups.length > RulingMotionLimits.maxChangeRows) {
    throw new RulingMotionLimitError(
      `Found ${groups.length} rows; the most allowed is ${RulingMotionLimits.maxChangeRows}. Shorten the window or use coarser levels.`
    );
  }

  const initial = stateAt(ctx, startMs);
  let previousList = initial.rulingPlanetsList;
  const bodyRank = { ayanamsa_step: 0, lagna: 1, moon: 2, day_lord: 3 } as const;
  const rows: RulingMotionRow[] = groups.map((group) => {
    const ms = group[group.length - 1].ms;
    const changed = [...group]
      .sort(
        (a, b) =>
          bodyRank[a.body] - bodyRank[b.body] ||
          (a.level ? LEVEL_ORDER.indexOf(a.level) : -1) - (b.level ? LEVEL_ORDER.indexOf(b.level) : -1)
      )
      .map(({ body, level, from, to }) => ({ body, level, from, to }));
    const state = stateAt(ctx, ms);
    const listChanged =
      (state.rulingPlanetsList?.join(',') ?? null) !== (previousList?.join(',') ?? null);
    previousList = state.rulingPlanetsList;
    return { ...state, changed, rulingPlanetsListChanged: listChanged };
  });

  return {
    mode: 'changes',
    ayanamsa: options.ayanamsa,
    window: windowOf(place, startMs, endMs),
    levels,
    bodies,
    estimatedCrossings,
    warnings,
    initial,
    rows,
    note: NOTE,
  };
}

// ---------------------------------------------------------------------------
// "now": the ruling planets at an instant
// ---------------------------------------------------------------------------

export interface RulingMotionNowResult {
  instantUtc: string;
  localTime: string;
  utcOffsetSeconds: number;
  lagna: RulingMotionLords;
  moon: RulingMotionLords;
  /** Identical to `calculateChart(...).rulingPlanets` at the same instant, place and options. */
  rulingPlanets: RulingPlanets | RulingPlanetsWithoutSunrise;
  /** `polar_fallback` and `no_sunrise` as the chart gives them, and `near_sub_boundary` for the Lagna and Moon. */
  warnings: ChartWarning[];
}

/**
 * The ruling planets at a UTC instant and place: `calculateChart` for that instant, read for the Lagna (cusp 1),
 * the Moon and `rulingPlanets`. There is no second implementation to drift from it. At polar latitudes the chart's
 * Porphyry fallback applies and its `polar_fallback` warning is returned. TODO(#24), TODO(#23): both options go to
 * the chart unchanged.
 */
export function calculateRulingPlanetsAt(
  instant: Date,
  place: RulingMotionPlace,
  options: ChartCalculationOptions
): RulingMotionNowResult {
  assertAyanamsaOption(options);
  assertPlace(place);
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) throw new RangeError('instant must be a valid Date');
  const ms = instant.getTime();
  const offsetSeconds = place.utcOffsetSecondsAt(ms);
  const local = new Date(ms + offsetSeconds * 1000);
  const input: DateTimeLocation = {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth() + 1,
    day: local.getUTCDate(),
    hour: local.getUTCHours(),
    minute: local.getUTCMinutes(),
    second: local.getUTCSeconds() + local.getUTCMilliseconds() / 1000,
    utcOffsetHours: offsetSeconds / 3600,
    latitude: place.latitude,
    longitude: place.longitude,
  };
  const chart = calculateChart(input, options);
  const moon = chart.planets?.find((p) => p.name === 'Moon');
  const rulingPlanets = chart.rulingPlanets;
  if (!moon || !rulingPlanets) throw new Error('calculateChart returned no Moon or no ruling planets');
  const cusp1 = chart.cusps[0];
  const lords = (p: {
    longitude: number;
    signLord: KPPlanetLord;
    starLord: KPPlanetLord;
    subLord: KPPlanetLord;
    subSubLord: KPPlanetLord;
  }): RulingMotionLords => ({
    longitudeDeg: p.longitude,
    signLord: p.signLord,
    starLord: p.starLord,
    subLord: p.subLord,
    subSubLord: p.subSubLord,
  });
  const warnings = (chart.warnings ?? []).filter(
    (w) => w.code !== 'near_sub_boundary' || w.subject === 'cusp 1' || w.subject === 'Moon'
  );
  return {
    instantUtc: instant.toISOString(),
    localTime: formatRulingMotionLocalTime(ms, offsetSeconds),
    utcOffsetSeconds: offsetSeconds,
    lagna: lords(cusp1),
    moon: lords(moon),
    rulingPlanets,
    warnings,
  };
}
