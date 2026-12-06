/**
 * Transition Information: for one body over a window of at most 24 hours, the table of changes of its KP lord
 * stack: sign, star, sub, sub-sub, sub-sub-sub and, with `includeSsss`, the sub-sub-sub-sub lord (work package
 * `lagna-transit`, #148, part of #143).
 *
 * Behaviour specified by KP-Qt (@443649f, reimplemented here, no code copied):
 * - Bodies: Asc, Sun, Moon, Mars, Mercury, Jupiter, Venus, Saturn, Rahu, Ketu (mean node; Ketu = Rahu + 180):
 *   `src/transitioninfo.cpp` `bodies` 188-193 and `longitude` 97-116.
 * - The first row is the stack at the window start (`transitioninfo.cpp` 236-239). A later row is the stack from
 *   the instant the shown stack changes, at the first whole local second at or after it: shown second =
 *   `ceil(seconds since local midnight - 1e-9)` (`ceilSec` 163-167), kept when it is not after the window end
 *   second (`shown <= endSec`, 303-304); time of day `HH:MM:SS` and a day offset of whole days (`clockOf` 154-161, `makeRow` use 305-306).
 * - A row is dropped only when its time AND every shown lord equal the previous row (`transitioninfo.cpp` 307-312).
 * - Only the shown levels count: a change of the fourth sub lord is not an event without `includeSsss`
 *   (`Lords::sameShown`, 27-35).
 * - Date-based ayanamsa modes (`kp_straight_line`, `kp_ayanamsa`) use the civil date of the window start, frozen
 *   (`transitioninfo.cpp` 208-210, `setKpDate`).
 * - The lords of a longitude come from the exact integer-grid path (`lord-path.ts`, `kp::lordPath`).
 *
 * KP-Web differences (decisions already made, not changed here; see `docs/lagna-transit.md`):
 * - Longitudes are `calculateChart`'s (true ayanamsa, astronomy-engine time scales, no fitted delta-T and no
 *   boundary-alignment constant). KP-Qt subtracts the MEAN ayanamsa for every mode and uses `90.08 + 1.185 * (Y - 2025)`
 *   seconds for delta-T (`transitioninfo.cpp` 71-92, 97-116); neither is reproduced, so times differ from the original
 *   program by seconds (the Moon: tens of seconds) while every lord stack matches.
 * - Event stepping, not fixed-step sampling (KP-Qt `compute` 255-318): from the current cell of the shown stack
 *   (`lord-path.ts` `stackCell`) the next edge in the direction of motion is predicted from the current rate,
 *   bracketed and refined by an Illinois secant search to 1 microsecond; the new cell is read from the grid, not
 *   from the longitude at the root. The step is capped where the rate is about zero (a station) and where it
 *   changes sign. KP-Qt steps this way for every body (a step of a fifth of the shallowest shown cell at the
 *   current speed, 10 ms to 30 s, bisected to 0.1 ms), and for the ascendant inside the polar circle that sampled
 *   method is kept, with a `polar_fallback` warning. KP-Qt itself stops with an error there: `longitude` returns
 *   false when `engine.houses` fails (103) and `compute` answers "The position could not be computed for this place"
 *   (`fail`, 251-256). The polar table is a KP-Web fallback, not KP-Qt behaviour; the Q4 alternative (422) would match
 *   KP-Qt.
 * - The table is refused (RangeError) beyond `TRANSITION_MAX_ROWS` rows or `TRANSITION_MAX_EVALS` longitude
 *   evaluations; no partial table is returned.
 *
 * The caller resolves the UTC offset (constant over the window) and refuses a window across a zone change.
 */

import { civilToUtcMs, makeSiderealLongitude, trueObliquityAt, type TransitBody } from './body-longitude.js';
import {
  LORD_GRID_PER_DEG,
  lordPath,
  lordPathAtUnits,
  lordStackOf,
  sameLordStack,
  stackCell,
  type LordCell,
  type LordDepth,
  type LordStack,
} from './lord-path.js';
import { isPolarLatitude } from './placidus.js';
import type { KpCivilDate } from './ayanamsa-defs.js';
import type { AyanamsaMode, ChartWarning } from './types.js';

/** A table longer than this many rows is refused. Measured cost of 2000 rows: `docs/lagna-transit.md`. */
export const TRANSITION_MAX_ROWS = 2000;
/** The most longitude evaluations one table may use (a CPU guard; see `docs/lagna-transit.md`). */
export const TRANSITION_MAX_EVALS = 100_000;
/** Longest window, seconds. */
export const TRANSITION_MAX_DURATION_SECONDS = 86_400;

/** The longest event step, milliseconds (used where the body is at a station and the rate is about zero). */
const STEP_CAP_MS = 300_000;
/** The shortest event step, milliseconds. */
const STEP_MIN_MS = 1e-3;
/** A prediction aims this far past the predicted crossing so the crossing is usually bracketed at once, ms. */
const AIM_PAST_MS = 0.05;
/** Rates below this many degrees per millisecond (about 3.6e-6 deg per hour) count as zero. */
const RATE_ZERO_DEG_PER_MS = 1e-12;
/** The root search stops when the bracket is this narrow, milliseconds (1 microsecond). */
const ROOT_TOLERANCE_MS = 1e-3;
/** ... or when the upper end is within this many degrees past the edge. */
const ROOT_TOLERANCE_DEG = 1e-12;
/** Probe length for the first rate estimate, milliseconds. */
const RATE_PROBE_MS = 1000;
/** Sampled (polar) method: the step bounds, milliseconds, and the bisection tolerance (KP-Qt: 0.01 s, 30 s, 1e-4 s). */
const SAMPLED_STEP_MIN_MS = 10;
const SAMPLED_STEP_MAX_MS = 30_000;
const SAMPLED_BISECT_TOLERANCE_MS = 0.1;

export interface TransitionInfoInput {
  body: TransitBody;
  /** Required, no default (#22 decided). */
  ayanamsa: AyanamsaMode;
  /** Window start, local civil clock. Whole seconds. */
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Hours east of Greenwich, constant over the window (the caller refuses a window across a zone change). */
  utcOffsetHours: number;
  /** Degrees, positive north (used by the ascendant). */
  latitude: number;
  /** Degrees, positive east (used by the ascendant). */
  longitude: number;
  /** Integer seconds, 1 to 86,400. */
  durationSeconds: number;
  /** Show the fourth sub level (sub-sub-sub-sub). Default false. */
  includeSsss?: boolean;
}

export type TransitionLevel = 'sign' | 'star' | 'sub' | 'sub_sub' | 'sub_sub_sub' | 'sub_sub_sub_sub';

export interface TransitionRow extends LordStack {
  /** Whole seconds after the local midnight of the window's start date (can be 86,400 or more on the next date). */
  localSecond: number;
  /** `HH:MM:SS`, the ceiled local second (the start second for the first row). */
  time: string;
  /** Whole days after the start date. */
  dayOffset: number;
  /** The instant the stack changed (exact to the millisecond); the window start for the first row. */
  utcMs: number;
}

export interface TransitionInfoResult {
  body: TransitBody;
  ayanamsa: AyanamsaMode;
  startUtcMs: number;
  endUtcMs: number;
  levels: TransitionLevel[];
  rows: TransitionRow[];
  warnings: ChartWarning[];
  /** 'events' (cell-edge stepping) or 'sampled' (the ascendant at the polar circle). */
  method: 'events' | 'sampled';
  /** Longitude evaluations used (a cost measure, not a result). */
  evaluations: number;
}

const BASE_LEVELS: TransitionLevel[] = ['sign', 'star', 'sub', 'sub_sub', 'sub_sub_sub'];

function wrap180(x: number): number {
  return ((((x + 180) % 360) + 360) % 360) - 180;
}

/** `HH:MM:SS` of a second of the day (0 .. 86,399). */
export function formatClock(secondOfDay: number): string {
  const s = ((Math.floor(secondOfDay) % 86400) + 86400) % 86400;
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

/** The shown second of an instant: `ceil(seconds since the local midnight - 1e-9)` (`transitioninfo.cpp` `ceilSec`). */
export function ceilLocalSecond(utcMs: number, localMidnightUtcMs: number): number {
  return Math.ceil((utcMs - localMidnightUtcMs) / 1000 - 1e-9);
}

function validateInput(input: TransitionInfoInput): void {
  const nums = {
    year: input.year,
    month: input.month,
    day: input.day,
    hour: input.hour,
    minute: input.minute,
    second: input.second,
    utcOffsetHours: input.utcOffsetHours,
    latitude: input.latitude,
    longitude: input.longitude,
    durationSeconds: input.durationSeconds,
  };
  for (const [k, v] of Object.entries(nums)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new RangeError(`${k} must be a finite number, got ${String(v)}`);
  }
  for (const k of ['year', 'month', 'day', 'hour', 'minute', 'second', 'durationSeconds'] as const) {
    if (!Number.isInteger(nums[k])) throw new RangeError(`${k} must be an integer, got ${nums[k]}`);
  }
  const d = new Date(0);
  d.setUTCFullYear(input.year, input.month - 1, input.day);
  if (d.getUTCFullYear() !== input.year || d.getUTCMonth() !== input.month - 1 || d.getUTCDate() !== input.day) {
    throw new RangeError(`Not a calendar date: ${input.year}-${input.month}-${input.day}`);
  }
  if (input.hour < 0 || input.hour > 23 || input.minute < 0 || input.minute > 59 || input.second < 0 || input.second > 59) {
    throw new RangeError(`Not a clock time: ${input.hour}:${input.minute}:${input.second}`);
  }
  if (input.latitude < -90 || input.latitude > 90) throw new RangeError(`latitude must be between -90 and 90, got ${input.latitude}`);
  if (input.longitude < -180 || input.longitude > 180) {
    throw new RangeError(`longitude must be between -180 and 180, got ${input.longitude}`);
  }
  if (input.durationSeconds < 1 || input.durationSeconds > TRANSITION_MAX_DURATION_SECONDS) {
    throw new RangeError(`durationSeconds must be an integer from 1 to ${TRANSITION_MAX_DURATION_SECONDS}, got ${input.durationSeconds}`);
  }
}

class RowLimitError extends RangeError {}

/** Shared bookkeeping of the two methods: rows, the cap and the evaluation count. */
class TableBuilder {
  readonly rows: TransitionRow[] = [];
  evaluations = 0;
  constructor(
    private readonly midnightUtcMs: number,
    private readonly endSecond: number,
    private readonly depth: LordDepth,
    private readonly describe: string
  ) {}

  /** The remedy sentence: `includeSsss` is only offered when it was set. */
  private remedy(): string {
    return this.depth === 4
      ? 'Shorten the window (durationSeconds) or lower the depth (omit includeSsss).'
      : 'Shorten the window (durationSeconds).';
  }

  countEvaluation(): void {
    if (++this.evaluations > TRANSITION_MAX_EVALS) {
      throw new RangeError(
        `This window needs more than ${TRANSITION_MAX_EVALS} longitude evaluations for ${this.describe}. ` +
          this.remedy()
      );
    }
  }

  push(stack: LordStack, localSecond: number, utcMs: number): void {
    const last = this.rows[this.rows.length - 1];
    if (last && last.localSecond === localSecond && sameLordStack(last, stack)) return;
    if (this.rows.length >= TRANSITION_MAX_ROWS) {
      throw new RowLimitError(
        `This window has more than ${TRANSITION_MAX_ROWS} rows for ${this.describe}. ` + this.remedy()
      );
    }
    this.rows.push({
      ...stack,
      localSecond,
      time: formatClock(localSecond),
      dayOffset: Math.floor(localSecond / 86400),
      utcMs,
    });
  }

  /** The first row: the stack at the window start, shown at the start second. */
  first(stack: LordStack, startSecond: number, startUtcMs: number): void {
    this.push(stack, startSecond, startUtcMs);
  }

  /** A change of stack at the instant `utcMs`; kept only when its shown second is not after the window end second. */
  change(stack: LordStack, utcMs: number): void {
    const shown = ceilLocalSecond(utcMs, this.midnightUtcMs);
    if (shown <= this.endSecond) this.push(stack, shown, utcMs);
  }

  get lordDepth(): LordDepth {
    return this.depth;
  }
}

/** Illinois (modified regula falsi) root of `f` on `[a, b]`, `f(a) < 0 <= f(b)`; returns the UPPER end. */
function solveUpper(f: (x: number) => number, a0: number, b0: number, fa0: number, fb0: number): { x: number; fx: number } {
  let a = a0;
  let b = b0;
  let fa = fa0;
  let fb = fb0;
  let side = 0;
  for (let i = 0; i < 100; i++) {
    if (b - a <= ROOT_TOLERANCE_MS || fb <= ROOT_TOLERANCE_DEG) break;
    let c = (a * fb - b * fa) / (fb - fa);
    if (!(c > a && c < b)) c = 0.5 * (a + b);
    const fc = f(c);
    if (fc < 0) {
      a = c;
      fa = fc;
      if (side === -1) fb *= 0.5;
      side = -1;
    } else {
      b = c;
      fb = fc;
      if (side === 1) fa *= 0.5;
      side = 1;
    }
  }
  return { x: b, fx: fb };
}

/**
 * Event stepping from cell edge to cell edge. `longitudeAt(t)` is the sidereal longitude at the UTC ms `t`.
 */
function runEvents(
  longitudeAt: (utcMs: number) => number,
  startMs: number,
  endMs: number,
  startSecond: number,
  table: TableBuilder
): void {
  const depth = table.lordDepth;
  const L = (t: number): number => {
    table.countEvaluation();
    return longitudeAt(t);
  };

  let t = startMs;
  let Lt = L(t);
  let path = lordPath(Lt);
  let stack = lordStackOf(path, depth);
  let cell: LordCell = stackCell(path, depth);
  table.first(stack, startSecond, startMs);

  // Signed rate, degrees per millisecond, from a short forward probe.
  let rate = wrap180(L(t + RATE_PROBE_MS) - Lt) / RATE_PROBE_MS;

  while (t < endMs) {
    const lo = cell.startUnits / LORD_GRID_PER_DEG;
    const hi = cell.endUnits / LORD_GRID_PER_DEG;
    const mid = 0.5 * (lo + hi);
    const posOf = (lon: number): number => mid + wrap180(lon - mid);
    const p = posOf(Lt);

    let step: number;
    if (Math.abs(rate) < RATE_ZERO_DEG_PER_MS) {
      step = STEP_CAP_MS;
    } else {
      const dist = rate > 0 ? hi - p : p - lo;
      step = Math.min(STEP_CAP_MS, Math.max(STEP_MIN_MS, Math.max(0, dist) / Math.abs(rate) + AIM_PAST_MS));
    }
    const tNext = Math.min(t + step, endMs);
    const Ln = L(tNext);
    const pn = posOf(Ln);

    if (pn >= lo && pn < hi) {
      // Still inside the cell: refresh the rate from the two samples and go on.
      if (tNext - t >= 0.01) rate = (pn - p) / (tNext - t);
      t = tNext;
      Lt = Ln;
      continue;
    }

    // Left the cell: bracket [t, tNext] on the edge that was crossed, refine, and read the new cell from the grid.
    const upward = pn >= hi;
    const edge = upward ? hi : lo;
    const dir = upward ? 1 : -1;
    const f = (x: number): number => dir * (posOf(L(x)) - edge);
    const fLow = Math.min(0, dir * (p - edge));
    const secantRate = (pn - p) / (tNext - t);
    let tr: number;
    if (fLow >= 0) {
      tr = t;
    } else {
      tr = solveUpper(f, t, tNext, fLow, dir * (pn - edge)).x;
    }

    const newUnits = upward ? cell.endUnits : cell.startUnits - 1;
    path = lordPathAtUnits(newUnits);
    const newStack = lordStackOf(path, depth);
    cell = stackCell(path, depth);
    if (!sameLordStack(newStack, stack)) {
      table.change(newStack, Math.round(tr));
      stack = newStack;
    }
    t = tr;
    Lt = L(t);
    if (Math.abs(secantRate) >= RATE_ZERO_DEG_PER_MS || Math.abs(rate) < RATE_ZERO_DEG_PER_MS) rate = secantRate;
  }
}

/** KP-Qt's sampled method (`transitioninfo.cpp` 255-318), used for the ascendant inside the polar circle. */
function runSampled(
  longitudeAt: (utcMs: number) => number,
  startMs: number,
  endMs: number,
  startSecond: number,
  table: TableBuilder
): void {
  const depth = table.lordDepth;
  const L = (t: number): number => {
    table.countEvaluation();
    return longitudeAt(t);
  };
  const stackAt = (lon: number): LordStack => lordStackOf(lordPath(lon), depth);

  // The shallowest shown cell is a star divided by 120/6 once per sub level: the step is a fifth of it at the
  // current speed.
  const minSpanDeg = (360 / 27) * Math.pow(6 / 120, depth);

  let t = startMs;
  let Lt = L(t);
  let prev = stackAt(Lt);
  table.first(prev, startSecond, startMs);

  while (t < endMs - 1e-6) {
    const probe = Math.min(t + 1000, endMs);
    const dt = Math.max(probe - t, 1e-3);
    const speedDegPerMs = Math.max(Math.abs(wrap180(L(probe) - Lt)) / dt, 1e-11);
    const stepMs = Math.min(SAMPLED_STEP_MAX_MS, Math.max(SAMPLED_STEP_MIN_MS, (0.2 * minSpanDeg) / speedDegPerMs));
    const tNext = Math.min(t + stepMs, endMs);
    const LNext = L(tNext);
    const now = stackAt(LNext);
    if (sameLordStack(now, prev)) {
      prev = now;
      t = tNext;
      Lt = LNext;
      continue;
    }
    let lo = t;
    let hi = tNext;
    let hiStack = now;
    for (let i = 0; i < 80 && hi - lo >= SAMPLED_BISECT_TOLERANCE_MS; i++) {
      const midT = 0.5 * (lo + hi);
      const midStack = stackAt(L(midT));
      if (sameLordStack(midStack, prev)) lo = midT;
      else {
        hi = midT;
        hiStack = midStack;
      }
    }
    table.change(hiStack, Math.round(hi));
    prev = hiStack;
    t = hi;
    Lt = L(t);
  }
}

/** Transition Information for one body and window. See the module header. */
export function calculateTransitionInfo(input: TransitionInfoInput): TransitionInfoResult {
  validateInput(input);
  const { body, ayanamsa, utcOffsetHours, latitude, longitude, durationSeconds } = input;
  const depth: LordDepth = input.includeSsss ? 4 : 3;
  const startUtcMs = civilToUtcMs(input.year, input.month, input.day, input.hour, input.minute, input.second, utcOffsetHours);
  const endUtcMs = startUtcMs + durationSeconds * 1000;
  const midnightUtcMs = civilToUtcMs(input.year, input.month, input.day, 0, 0, 0, utcOffsetHours);
  const startSecond = (input.hour * 60 + input.minute) * 60 + input.second;
  const endSecond = startSecond + durationSeconds;
  // KP-Qt freezes the KP date at the window start (`setKpDate`).
  const civilDate: KpCivilDate = {
    year: input.year,
    month: input.month,
    day: input.day,
    hour: input.hour,
    minute: input.minute,
    second: input.second,
  };
  const place = { latitude, longitude };
  const longitudeAt = makeSiderealLongitude(body, { ayanamsa, civilDate }, place);

  const warnings: ChartWarning[] = [];
  const polar =
    body === 'Asc' &&
    (isPolarLatitude(latitude, trueObliquityAt(startUtcMs)) || isPolarLatitude(latitude, trueObliquityAt(endUtcMs)));
  if (polar) {
    const atPole = Math.abs(Math.abs(latitude) - 90) < 1e-10;
    warnings.push({
      code: 'polar_fallback',
      subject: 'ascendant',
      message:
        `Latitude ${latitude} is inside the polar circle (|latitude| >= 90 - true obliquity): Placidus houses are ` +
        'undefined and the ascendant can jump. The rows were found by sampling, so a change inside a jump can be missing or repeated. ' +
        'KP-Qt gives no table here (it stops with an error); this is a KP-Web fallback.' +
        (atPole ? ' At the pole the ascendant is undefined and does not move: the table is only its first row.' : ''),
    });
  }

  const describe = `${body}, ${durationSeconds} s, ${depth === 4 ? 'to the fourth sub level' : 'to the sub-sub-sub level'}`;
  const table = new TableBuilder(midnightUtcMs, endSecond, depth, describe);
  if (polar) runSampled(longitudeAt, startUtcMs, endUtcMs, startSecond, table);
  else runEvents(longitudeAt, startUtcMs, endUtcMs, startSecond, table);

  return {
    body,
    ayanamsa,
    startUtcMs,
    endUtcMs,
    levels: depth === 4 ? [...BASE_LEVELS, 'sub_sub_sub_sub'] : [...BASE_LEVELS],
    rows: table.rows,
    warnings,
    method: polar ? 'sampled' : 'events',
    evaluations: table.evaluations,
  };
}
