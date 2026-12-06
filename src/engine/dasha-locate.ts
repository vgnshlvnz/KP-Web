/**
 * Vimshottari dasha to the 4th level (sookshma) and the Locate-Dasa lookup (work package
 * `dasha-sookshma-locate`, #144, part of #143).
 *
 * `dasha.ts` lists dasha / bhukti / antara in floating-point years from the birth instant. This module
 * is a separate, exact model of the whole 120-year sequence, so that 9 + 81 + 729 + 6561 windows can be
 * built and searched without any rounding drift. It does not touch `dasha.ts`; the two agree on the
 * running dasha, bhukti and antara at birth (`dasha-locate.test.ts` checks it against `getDashaAtBirth`).
 *
 * Behaviour specified by KP-Qt (@443649f, reimplemented here, no code copied):
 * - Four levels, 9 / 81 / 729 / 6561 windows, each parent split in the proportions years/120 starting
 *   with the parent's own lord, lords in Vimshottari order: `src/livedata/livedata.cpp` `buildVim`
 *   lines 500-537 (struct `Vim`, lines 492-498; the sub-division lambda at lines 520-535).
 * - The sequence starts BEFORE birth: the first dasha is the star lord's whole dasha, and its start is
 *   birth minus the part of it the Moon has already used: `livedata.cpp:507-511`
 *   (`t = birthJd - years * fractionOfStarElapsed * daysPerYear`).
 * - Windows are half-open `[from, to)`; an exact boundary belongs to the LATER window; an instant before
 *   the first window or at/after the end of the last one has no window: `windowAt`, `livedata.cpp:541-546`.
 *   `idxAt` (`livedata.cpp:552-556`, "fall back to the last window") is NOT used by Locate Dasa and is not
 *   reproduced.
 * - Locate Dasa: the four lords at a date, and "no period" outside the 120-year sequence:
 *   `locateDasa`, `livedata.cpp:4487-4531` (no-period return at 4526-4527).
 * - The target time defaults to 00:00 local: `src/dialogs/smalldialogs.cpp:466` passes `0.0` as `hourLocal`.
 *   (That default is applied by the API route, not here.)
 * - 9 + 81 + 729 + 6561 windows: `docs/reference-dasa-tab.md`.
 *
 * KP-Web differences (decisions already made, not changed here):
 * - Year length is `DASHA_YEAR_DAYS` = 365.2425 (`conventions.ts`, owner decision #29). KP-Qt passes
 *   `daysPerYear` from the chart settings (`livedata.cpp:3953`, `DBDays`, 365.25 in the product's default
 *   chart). The same Moon longitude therefore gives window dates about 0.2425 / 365.25 of a day per year
 *   of elapsed sequence earlier than KP-Qt's: 120 * (365.25 - 365.2425) = 0.9 day at the far end of the
 *   120 years, about 0.0075 day per year, and nothing at the sequence start. KP-Qt's own boundary dates
 *   are not reproduced here either way (`docs/reference-dasa-tab.md`: unreproducible offsets).
 * - Pre-birth targets are answered from the virtual start (as KP-Qt does) and flagged `beforeBirth`.
 * - The target offset is resolved by the API route at the TARGET date; KP-Qt uses the birth zone.
 *
 * Exact arithmetic. One unit is 1/120^3 of a dasha year. With that unit every window at every level is a
 * whole number of units: a sookshma is `y_dasha * y_bhukti * y_antara * y_sookshma` units, at least
 * 6^4 = 1296 and at most 20^4 = 160000, and the whole sequence is 120 * 120^3 = 207,360,000 units. A unit is
 * `DASHA_YEAR_DAYS * 86400000 / 120^3` = 18262.125 ms. Instants are held as integer EIGHTHS of a
 * millisecond (146097 per unit) so that every boundary is exact in a double; a boundary that falls between
 * two whole milliseconds is reported rounded UP (`ceil`) to the next whole millisecond, which keeps
 * `[startMs, endMs)` exactly equivalent to the exact half-open window for whole-millisecond instants. The
 * only rounding is the origin (see `buildOrigin`): the Moon's elapsed fraction is rounded to 1/8 ms.
 *
 * Constants come from `kp-lords.ts` and `conventions.ts` (read-only here).
 */

import { DASHA_YEAR_DAYS, NEAR_BOUNDARY_THRESHOLD_ARCSEC } from './conventions.js';
import {
  DASHA_YEARS,
  NAKSHATRAS,
  NAKSHATRA_SPAN_DEG,
  TOTAL_DASHA_YEARS,
  VIMSHOTTARI_LORDS,
} from './kp-lords.js';
import type { KPPlanetLord } from './types.js';

export const DASHA_LEVELS = ['dasha', 'bhukti', 'antara', 'sookshma'] as const;
export type DashaLevel = (typeof DASHA_LEVELS)[number];

/** Number of windows at each level: 9, 9^2, 9^3, 9^4. */
export const DASHA_WINDOW_COUNTS: Readonly<Record<DashaLevel, number>> = {
  dasha: 9,
  bhukti: 81,
  antara: 729,
  sookshma: 6561,
};

/** Units per dasha year: 120^3. */
export const DASHA_UNITS_PER_YEAR = TOTAL_DASHA_YEARS ** 3;
/** The whole sequence, in units: 120 years. */
export const DASHA_SEQUENCE_UNITS = TOTAL_DASHA_YEARS * DASHA_UNITS_PER_YEAR;
/** One unit in milliseconds: `DASHA_YEAR_DAYS * 86400000 / 120^3` = 18262.125 exactly (a multiple of 1/8). */
export const DASHA_UNIT_MS = (DASHA_YEAR_DAYS * 86_400_000) / DASHA_UNITS_PER_YEAR;
/** One unit in eighths of a millisecond: 146097 (integer). */
export const DASHA_UNIT_EIGHTHS = DASHA_UNIT_MS * 8;

/** One window: a dasha, bhukti, antara or sookshma. `[startUnit, endUnit)` counts units from the sequence start. */
export interface DashaWindow {
  level: DashaLevel;
  lord: KPPlanetLord;
  /** Position among the windows of this level, 0-based, in time order (0..8, 0..80, 0..728, 0..6560). */
  index: number;
  startUnit: number;
  endUnit: number;
  /** First whole millisecond (UTC epoch) inside the window. */
  startMs: number;
  /** First whole millisecond (UTC epoch) after the window: the next window's `startMs`. */
  endMs: number;
}

export interface DashaTree {
  /** The Moon's sidereal longitude as given, degrees. */
  moonSiderealLon: number;
  birthStar: string;
  /** The first dasha's lord (the lord of the birth star). */
  startLord: KPPlanetLord;
  birthUtcMs: number;
  /** Start of the sequence in eighths of a millisecond since the epoch (an integer). */
  originEighths: number;
  /** Units of the first dasha already elapsed at birth (not an integer: the origin is fixed to 1/8 ms). */
  elapsedAtBirthUnits: number;
  startMs: number;
  endMs: number;
  windows: Record<DashaLevel, DashaWindow[]>;
}

export type DashaLocateStatus = 'running' | 'before_sequence' | 'after_sequence';

/** Raised when `status` is 'running' and the target is within the Moon-equivalent threshold of a boundary. */
export interface DashaLocateWarning {
  code: 'near_period_boundary';
  /** The shallowest level whose current window has a boundary this close to the target. */
  level: DashaLevel;
  boundary: 'start' | 'end';
  /** Distance from the target to that boundary, whole milliseconds, rounded down. */
  distanceMs: number;
  /** The threshold as time: how far the sequence moves if the Moon's longitude moves by the arcsec threshold. */
  thresholdMs: number;
  message: string;
}

export interface DashaLocation {
  status: DashaLocateStatus;
  /** The target is before the birth instant (it may still be inside the sequence). */
  beforeBirth: boolean;
  birthStar: string;
  sequence: { startMs: number; endMs: number; yearDays: number };
  /** The four running lords, or null when the target is outside the 120-year sequence. */
  current: Record<DashaLevel, KPPlanetLord> | null;
  /** The four running windows, or null when the target is outside the sequence. */
  windows: Record<DashaLevel, DashaWindow> | null;
  warnings: DashaLocateWarning[];
}

// ---------------------------------------------------------------------------
// Origin: where the sequence starts
// ---------------------------------------------------------------------------

interface Origin {
  birthStar: string;
  startLord: KPPlanetLord;
  startLordIndex: number;
  birthUtcMs: number;
  originEighths: number;
  elapsedAtBirthUnits: number;
}

function assertInstant(name: string, d: Date): number {
  if (!(d instanceof Date) || !Number.isFinite(d.getTime())) {
    throw new RangeError(`${name} must be a valid Date`);
  }
  return d.getTime();
}

/**
 * The star, its dasha lord, and the sequence start. The Moon has used `fraction` of its nakshatra, so it has
 * used the same fraction of the star lord's dasha, and the sequence started that long before birth.
 * Star index and in-star position use the same expressions as `getDashaAtBirth` (`dasha.ts`).
 */
function buildOrigin(moonSiderealLon: number, birthUtc: Date): Origin {
  if (typeof moonSiderealLon !== 'number' || !Number.isFinite(moonSiderealLon)) {
    throw new RangeError(`moonSiderealLon must be a finite number, got ${String(moonSiderealLon)}`);
  }
  const birthUtcMs = assertInstant('birthUtc', birthUtc);
  // Only wrap a longitude that is outside [0, 360): adding and removing 360 would cost the last bits of an in-range one.
  const lon =
    moonSiderealLon >= 0 && moonSiderealLon < 360 ? moonSiderealLon : ((moonSiderealLon % 360) + 360) % 360;
  const nakIdx = Math.min(Math.floor(lon / NAKSHATRA_SPAN_DEG), 26);
  const nak = NAKSHATRAS[nakIdx];
  const posInNak = lon - nakIdx * NAKSHATRA_SPAN_DEG;
  const fraction = Math.min(1, Math.max(0, posInNak / NAKSHATRA_SPAN_DEG));
  const startLord = nak.lord as KPPlanetLord;
  const dashaUnits = DASHA_YEARS[startLord] * DASHA_UNITS_PER_YEAR;
  const elapsedEighths = Math.round(fraction * dashaUnits * DASHA_UNIT_EIGHTHS);
  return {
    birthStar: nak.name,
    startLord,
    startLordIndex: VIMSHOTTARI_LORDS.indexOf(startLord),
    birthUtcMs,
    originEighths: birthUtcMs * 8 - elapsedEighths,
    elapsedAtBirthUnits: elapsedEighths / DASHA_UNIT_EIGHTHS,
  };
}

/** First whole millisecond at or after `unit` units from the origin. */
function unitToMs(originEighths: number, unit: number): number {
  return Math.ceil((originEighths + unit * DASHA_UNIT_EIGHTHS) / 8);
}

/**
 * Length in units of the child of `parentUnits` with lord `child`: `parentUnits * years / 120`. Integer
 * at every level because a dasha is a multiple of 120^3 / ... (see the header): level lengths are
 * `y*120^3`, `y*y*120^2`, `y*y*y*120`, `y*y*y*y`.
 */
function childUnits(parentUnits: number, child: KPPlanetLord): number {
  const n = parentUnits * DASHA_YEARS[child];
  const length = n / TOTAL_DASHA_YEARS;
  if (!Number.isInteger(length)) {
    throw new Error(`dasha window of ${parentUnits} units does not divide into whole child units`);
  }
  return length;
}

// ---------------------------------------------------------------------------
// The full tree: 9 + 81 + 729 + 6561 windows
// ---------------------------------------------------------------------------

/**
 * Builds every window of the four levels. Each window's start is an exact integer sum of whole-unit lengths,
 * so a window ends exactly where the next begins and the children of a window sum to it with no residue.
 */
export function buildDashaTree(moonSiderealLon: number, birthUtc: Date): DashaTree {
  const o = buildOrigin(moonSiderealLon, birthUtc);
  const make = (
    level: DashaLevel,
    lord: KPPlanetLord,
    index: number,
    startUnit: number,
    length: number
  ): DashaWindow => ({
    level,
    lord,
    index,
    startUnit,
    endUnit: startUnit + length,
    startMs: unitToMs(o.originEighths, startUnit),
    endMs: unitToMs(o.originEighths, startUnit + length),
  });

  const windows = { dasha: [], bhukti: [], antara: [], sookshma: [] } as Record<DashaLevel, DashaWindow[]>;
  let start = 0;
  for (let k = 0; k < 9; k++) {
    const lord = VIMSHOTTARI_LORDS[(o.startLordIndex + k) % 9];
    const length = DASHA_YEARS[lord] * DASHA_UNITS_PER_YEAR;
    windows.dasha.push(make('dasha', lord, k, start, length));
    start += length;
  }
  for (let li = 1; li < DASHA_LEVELS.length; li++) {
    const level = DASHA_LEVELS[li];
    for (const parent of windows[DASHA_LEVELS[li - 1]]) {
      const first = VIMSHOTTARI_LORDS.indexOf(parent.lord);
      const parentUnits = parent.endUnit - parent.startUnit;
      let cursor = parent.startUnit;
      for (let k = 0; k < 9; k++) {
        const lord = VIMSHOTTARI_LORDS[(first + k) % 9];
        const length = childUnits(parentUnits, lord);
        windows[level].push(make(level, lord, windows[level].length, cursor, length));
        cursor += length;
      }
    }
  }
  return {
    moonSiderealLon,
    birthStar: o.birthStar,
    startLord: o.startLord,
    birthUtcMs: o.birthUtcMs,
    originEighths: o.originEighths,
    elapsedAtBirthUnits: o.elapsedAtBirthUnits,
    startMs: unitToMs(o.originEighths, 0),
    endMs: unitToMs(o.originEighths, DASHA_SEQUENCE_UNITS),
    windows,
  };
}

// ---------------------------------------------------------------------------
// Locate
// ---------------------------------------------------------------------------

/**
 * The four running windows at `target`, by mixed-radix descent: at each level the remaining units are
 * compared with at most nine whole-unit lengths. No window list is built.
 */
/** `unit` is the whole number of units elapsed since the origin, 0 <= unit < DASHA_SEQUENCE_UNITS. */
function descend(o: Origin, unit: number): Record<DashaLevel, DashaWindow> {
  const result = {} as Record<DashaLevel, DashaWindow>;
  let parentStart = 0;
  let parentUnits = 0;
  let parentLord = null as KPPlanetLord | null;
  let parentIndex = 0;
  for (const level of DASHA_LEVELS) {
    const first: number = parentLord === null ? o.startLordIndex : VIMSHOTTARI_LORDS.indexOf(parentLord);
    let cursor = parentStart;
    let chosen: DashaWindow | null = null;
    for (let k = 0; k < 9; k++) {
      const lord: KPPlanetLord = VIMSHOTTARI_LORDS[(first + k) % 9];
      const length: number =
        parentLord === null ? DASHA_YEARS[lord] * DASHA_UNITS_PER_YEAR : childUnits(parentUnits, lord);
      if (unit < cursor + length) {
        chosen = {
          level,
          lord,
          index: parentIndex * 9 + k,
          startUnit: cursor,
          endUnit: cursor + length,
          startMs: unitToMs(o.originEighths, cursor),
          endMs: unitToMs(o.originEighths, cursor + length),
        };
        break;
      }
      cursor += length;
    }
    if (chosen === null) throw new Error('dasha descent ran past its parent window'); // cannot happen
    result[level] = chosen;
    parentStart = chosen.startUnit;
    parentUnits = chosen.endUnit - chosen.startUnit;
    parentLord = chosen.lord;
    parentIndex = chosen.index;
  }
  return result;
}

/**
 * Locate Dasa: which dasha, bhukti, antara and sookshma run at `targetUtc` for a Moon at
 * `moonSiderealLon` and a birth at `birthUtc`, with the sookshma window's start and end.
 *
 * - Windows are `[start, end)`: an instant exactly on a boundary is in the later window.
 * - Outside the 120-year sequence the answer is `status` 'before_sequence' / 'after_sequence' with no
 *   lords (KP-Qt "no period", `livedata.cpp:4526-4527`); it is not an error.
 * - A target before `birthUtc` but inside the sequence is answered from the virtual start (KP-Qt),
 *   with `beforeBirth: true`.
 * - `warnings` holds `near_period_boundary` when the target is closer to a window boundary than the
 *   Moon-equivalent threshold (see `nearBoundaryWarning`).
 *
 * @param moonSiderealLon Moon's sidereal longitude, degrees. The ayanamsa that produced it is the caller's
 *   business (no default anywhere); this function never picks one.
 */
export function locateDasha(moonSiderealLon: number, birthUtc: Date, targetUtc: Date): DashaLocation {
  const o = buildOrigin(moonSiderealLon, birthUtc);
  const targetMs = assertInstant('targetUtc', targetUtc);
  const sequence = {
    startMs: unitToMs(o.originEighths, 0),
    endMs: unitToMs(o.originEighths, DASHA_SEQUENCE_UNITS),
    yearDays: DASHA_YEAR_DAYS,
  };
  const beforeBirth = targetMs < o.birthUtcMs;
  const elapsedEighths = targetMs * 8 - o.originEighths;
  const none = (status: DashaLocateStatus): DashaLocation => ({
    status,
    beforeBirth,
    birthStar: o.birthStar,
    sequence,
    current: null,
    windows: null,
    warnings: [],
  });
  if (elapsedEighths < 0) return none('before_sequence');
  // Whole units elapsed, exact: the remainder is taken first so the division is of an exact multiple.
  const remainder = elapsedEighths % DASHA_UNIT_EIGHTHS;
  const unit = (elapsedEighths - remainder) / DASHA_UNIT_EIGHTHS;
  if (unit >= DASHA_SEQUENCE_UNITS) return none('after_sequence');

  const windows = descend(o, unit);
  const current = {
    dasha: windows.dasha.lord,
    bhukti: windows.bhukti.lord,
    antara: windows.antara.lord,
    sookshma: windows.sookshma.lord,
  };
  const warnings = nearBoundaryWarning(o, windows, elapsedEighths);
  return { status: 'running', beforeBirth, birthStar: o.birthStar, sequence, current, windows, warnings };
}

/**
 * The `near_period_boundary` warning. A Moon longitude error of `NEAR_BOUNDARY_THRESHOLD_ARCSEC` (60") moves
 * the whole sequence, because its start is fixed by the Moon's place in the star: one star is
 * 13 deg 20 min = 48000" and stands for the star lord's whole dasha, so 60" is `60/48000 * years` of the
 * birth dasha (0.0075 to 0.025 years, 2.7 to 9.1 days). If the target is closer than that to a boundary, the
 * lord at that level (and every level below it) could be the neighbour's. The shallowest affected level is
 * reported; the deeper ones are affected too. No new constant: the threshold is the one the chart uses for
 * sub boundaries.
 */
function nearBoundaryWarning(
  o: Origin,
  windows: Record<DashaLevel, DashaWindow>,
  elapsedEighths: number
): DashaLocateWarning[] {
  const thresholdEighths =
    (NEAR_BOUNDARY_THRESHOLD_ARCSEC / (NAKSHATRA_SPAN_DEG * 3600)) *
    DASHA_YEARS[o.startLord] *
    DASHA_UNITS_PER_YEAR *
    DASHA_UNIT_EIGHTHS;
  for (const level of DASHA_LEVELS) {
    const w = windows[level];
    const fromStart = elapsedEighths - w.startUnit * DASHA_UNIT_EIGHTHS;
    const toEnd = w.endUnit * DASHA_UNIT_EIGHTHS - elapsedEighths;
    if (fromStart <= thresholdEighths || toEnd <= thresholdEighths) {
      const boundary = fromStart <= toEnd ? 'start' : 'end';
      const distanceMs = Math.floor(Math.min(fromStart, toEnd) / 8);
      const thresholdMs = Math.round(thresholdEighths / 8);
      return [
        {
          code: 'near_period_boundary',
          level,
          boundary,
          distanceMs,
          thresholdMs,
          message:
            `The target is within ${(thresholdMs / 86_400_000).toFixed(2)} days of the ${boundary} of the running ${level}. ` +
            `If the Moon's longitude is off by up to ${NEAR_BOUNDARY_THRESHOLD_ARCSEC} arcsec, the ${level} lord ` +
            `(and every level below it) could be the neighbouring one.`,
        },
      ];
    }
  }
  return [];
}
