/**
 * Request parsing, validation and response shaping for `POST /api/ruling-planets` and
 * `POST /api/ruling-planets/motion` (work package rulings-motion-live, #147). The routes in `src/index.ts`
 * read the JSON body, require the ayanamsa and call these two functions.
 *
 * Errors: a bad request throws `RangeError` (the app maps it to 400). `PolarLatitudeError` (the Lagna cannot be
 * tracked at this latitude) propagates and is 422. `RulingMotionLimitError` (the walk found more rows than the
 * cap) propagates for the route to answer 422.
 *
 * Place: EITHER `locationId` OR `latitude` + `longitude` + `utcOffsetHours`; both is 400, neither is 400. With
 * `locationId` the UTC offset is the zone's IANA offset at each UTC instant (never a fixed number, so a window that
 * crosses a DST change is right). With coordinates the offset is the fixed `utcOffsetHours`.
 *
 * Instants: ISO-8601 with an explicit offset (`Z` or `+HH:MM`). A string without one is 400, because Node and
 * Workers would read it differently (machine-local time or UTC).
 *
 * TODO(#23), TODO(#24): `rulingPlanetSet` and `nodeAgentRuleSet` are NOT request fields. They come from the
 * `options` the route passes (`ENGINE_CONFIG` in `src/index.ts`) and are echoed in `config`; a request that
 * sends them has no effect.
 */

import {
  calculateRulingMotionChanges,
  calculateRulingMotionSteps,
  calculateRulingPlanetsAt,
  RulingMotionLimits,
  RulingMotionProvisionalListNote,
} from '../engine/ruling-motion.js';
import type {
  RulingMotionBody,
  RulingMotionLevel,
  RulingMotionPlace,
} from '../engine/ruling-motion.js';
import type { ChartCalculationOptions } from '../engine/types.js';
import { getLocation, PRE_IANA_RELIABLE_YEAR } from './locations.js';
import { isValidTimezone } from './timezone.js';
import { utcOffsetChangesBetween, utcOffsetSecondsAt } from './utc-offset.js';

type Body = Record<string, unknown>;

export interface RulingMotionRequestContext {
  /** The engine options for this request: the caller's ayanamsa and `ENGINE_CONFIG`. */
  options: ChartCalculationOptions;
  /** The clock, for "now". A seam for tests. */
  now: () => Date;
}

const PLACE_FIELDS = ['latitude', 'longitude', 'utcOffsetHours'] as const;

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO-8601 instant with an explicit offset: the UTC milliseconds and the offset it was written in.
 * Fractions of a second below a millisecond are dropped.
 */
export function parseRulingMotionInstant(value: unknown, name: string): { ms: number; offsetSeconds: number } {
  if (typeof value !== 'string') {
    throw new RangeError(`"${name}" is required: an ISO-8601 instant with an offset, e.g. 2026-12-07T09:30:00+08:00.`);
  }
  const m = ISO_INSTANT.exec(value.trim());
  if (!m) {
    throw new RangeError(
      `"${name}" must be an ISO-8601 instant with an explicit offset (Z or +HH:MM), e.g. 2026-12-07T09:30:00+08:00; got ${JSON.stringify(value)}.`
    );
  }
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const millis = m[7] === undefined ? 0 : Number(m[7].padEnd(3, '0').slice(0, 3));
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, millis);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new RangeError(`"${name}" is not a real date and time: ${JSON.stringify(value)}.`);
  }
  let offsetSeconds = 0;
  if (m[8] !== 'Z') {
    const sign = m[8][0] === '-' ? -1 : 1;
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) throw new RangeError(`"${name}" has an impossible offset: ${JSON.stringify(value)}.`);
    offsetSeconds = sign * (oh * 3600 + om * 60);
  }
  return { ms: probe.getTime() - offsetSeconds * 1000, offsetSeconds };
}

function numberField(body: Body, key: string): number {
  const raw = body[key];
  if (raw === undefined || raw === null) throw new RangeError(`"${key}" is required.`);
  const n = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new RangeError(`"${key}" must be a finite number, got ${JSON.stringify(raw)}.`);
  return n;
}

interface ResolvedPlace {
  place: RulingMotionPlace;
  /** The location row, with `locationId`; `null` for coordinates. */
  row: NonNullable<ReturnType<typeof getLocation>> | null;
  /** Fixed offset in seconds, for coordinates; `null` with `locationId`. */
  fixedOffsetSeconds: number | null;
}

function resolvePlace(body: Body): ResolvedPlace {
  const usesLocation = body.locationId !== undefined;
  const given = PLACE_FIELDS.filter((k) => body[k] !== undefined);
  if (usesLocation) {
    if (given.length > 0) {
      throw new RangeError(
        `Send either "locationId" or "latitude", "longitude" and "utcOffsetHours", not both (got "locationId" and ${given.map((k) => `"${k}"`).join(', ')}).`
      );
    }
    const id = body.locationId;
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      throw new RangeError(`"locationId" must be an integer, got ${JSON.stringify(id)}.`);
    }
    const row = getLocation(id);
    if (!row) throw new RangeError(`Unknown "locationId": ${id}. Use an id from GET /api/locations.`);
    if (!isValidTimezone(row.timezone)) throw new RangeError(`Location ${id} has no usable time zone.`);
    const timezone = row.timezone;
    return {
      row,
      fixedOffsetSeconds: null,
      place: {
        latitude: row.latitude,
        longitude: row.longitude,
        utcOffsetSecondsAt: (ms) => utcOffsetSecondsAt(timezone, ms),
        utcOffsetChangesBetween: (a, b) => utcOffsetChangesBetween(timezone, a, b),
      },
    };
  }
  if (given.length < PLACE_FIELDS.length) {
    const missing = PLACE_FIELDS.filter((k) => body[k] === undefined);
    throw new RangeError(
      given.length === 0
        ? 'Send either "locationId" or "latitude", "longitude" and "utcOffsetHours".'
        : `"${missing.join('", "')}" ${missing.length > 1 ? 'are' : 'is'} required with coordinates (there is no default offset).`
    );
  }
  const latitude = numberField(body, 'latitude');
  const longitude = numberField(body, 'longitude');
  const utcOffsetHours = numberField(body, 'utcOffsetHours');
  if (latitude < -90 || latitude > 90) throw new RangeError(`"latitude" must be between -90 and 90, got ${latitude}.`);
  if (longitude < -180 || longitude > 180) throw new RangeError(`"longitude" must be between -180 and 180, got ${longitude}.`);
  if (Math.abs(utcOffsetHours) > 24) throw new RangeError(`"utcOffsetHours" must be between -24 and 24, got ${utcOffsetHours}.`);
  const fixedOffsetSeconds = Math.round(utcOffsetHours * 3600);
  return {
    row: null,
    fixedOffsetSeconds,
    place: { latitude, longitude, utcOffsetSecondsAt: () => fixedOffsetSeconds },
  };
}

/** `location` as the other place-taking routes return it, with the offset in force at `atMs`. */
function locationEcho(resolved: ResolvedPlace, atMs: number) {
  const row = resolved.row;
  if (!row) return undefined;
  return {
    id: row.id,
    country: row.country,
    place: row.place,
    latitude: row.latitude,
    longitude: row.longitude,
    timezone: row.timezone,
    utcOffsetHours: resolved.place.utcOffsetSecondsAt(atMs) / 3600,
    preIanaReliableCaution: new Date(atMs).getUTCFullYear() < PRE_IANA_RELIABLE_YEAR,
  };
}

/** What the response says about the two open rule decisions: the values in force, never request-controlled. */
function configEcho(options: ChartCalculationOptions) {
  // TODO(#23), TODO(#24): the owner decides; these are `ENGINE_CONFIG` as the route passed it.
  return { rulingPlanetSet: options.rulingPlanetSet, nodeAgentRuleSet: options.nodeAgentRuleSet };
}

/**
 * `POST /api/ruling-planets`: the Lagna and Moon lords and the ruling-planet list at `at` (any ISO-8601 instant
 * with an offset) or, without it, at the server clock. `rulingPlanets` is `calculateChart(...).rulingPlanets` at
 * that instant.
 */
export function handleRulingPlanetsRequest(body: Body, ctx: RulingMotionRequestContext) {
  const resolved = resolvePlace(body);
  let instant: Date;
  let instantSource: 'request' | 'server_clock';
  if (body.at === undefined) {
    instant = ctx.now();
    instantSource = 'server_clock';
  } else {
    instant = new Date(parseRulingMotionInstant(body.at, 'at').ms);
    instantSource = 'request';
  }
  const result = calculateRulingPlanetsAt(instant, resolved.place, ctx.options);
  const location = locationEcho(resolved, instant.getTime());
  return {
    instantUtc: result.instantUtc,
    instantSource,
    localTime: result.localTime,
    utcOffsetHours: result.utcOffsetSeconds / 3600,
    ...(location && { location }),
    ayanamsa: ctx.options.ayanamsa,
    config: configEcho(ctx.options),
    lagna: result.lagna,
    moon: result.moon,
    rulingPlanets: result.rulingPlanets,
    warnings: result.warnings,
    note: RulingMotionProvisionalListNote,
  };
}

function stringList<T extends string>(body: Body, key: string, allowed: readonly T[]): T[] | undefined {
  const raw = body[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((x) => typeof x !== 'string' || !allowed.includes(x as T))) {
    throw new RangeError(`"${key}" must be a non-empty list drawn from ${allowed.join(', ')}.`);
  }
  return raw as T[];
}

/**
 * `POST /api/ruling-planets/motion`: how the Lagna and Moon lords (and the day lord) change over the window
 * `start` to `end`. `mode: "steps"` returns the state every `stepSeconds`; `mode: "changes"` returns every change
 * of the lords at `levels`, for `bodies`, as one row per instant.
 */
export function handleRulingMotionRequest(body: Body, ctx: RulingMotionRequestContext) {
  const resolved = resolvePlace(body);
  const start = parseRulingMotionInstant(body.start, 'start');
  const end = parseRulingMotionInstant(body.end, 'end');
  if (!(end.ms > start.ms)) throw new RangeError('"end" must be after "start".');
  if (resolved.fixedOffsetSeconds !== null && start.offsetSeconds !== end.offsetSeconds) {
    throw new RangeError(
      '"start" and "end" are written with different UTC offsets, but "utcOffsetHours" is one fixed offset. ' +
        'Use "locationId" for a window that crosses a clock change, or write both with the same offset.'
    );
  }
  if (body.mode !== 'steps' && body.mode !== 'changes') {
    throw new RangeError('"mode" must be "steps" or "changes".');
  }

  let result;
  if (body.mode === 'steps') {
    const stepSeconds = body.stepSeconds;
    if (typeof stepSeconds !== 'number' || !Number.isInteger(stepSeconds) || stepSeconds < RulingMotionLimits.minStepSeconds) {
      throw new RangeError(`"stepSeconds" must be an integer >= ${RulingMotionLimits.minStepSeconds}.`);
    }
    result = calculateRulingMotionSteps({ startMs: start.ms, endMs: end.ms, stepSeconds }, resolved.place, ctx.options);
  } else {
    const levels = stringList<RulingMotionLevel>(body, 'levels', ['sign', 'star', 'sub', 'sub_sub']);
    const bodies = stringList<RulingMotionBody>(body, 'bodies', ['lagna', 'moon']);
    result = calculateRulingMotionChanges(
      { startMs: start.ms, endMs: end.ms, levels, bodies },
      resolved.place,
      ctx.options
    );
  }

  const location = locationEcho(resolved, start.ms);
  const { ayanamsa, window, warnings, initial, rows, note, ...modeFields } = result;
  return {
    ...modeFields,
    window,
    ayanamsa,
    config: configEcho(ctx.options),
    ...(location && { location }),
    limits: { ...RulingMotionLimits },
    warnings,
    initial,
    rows,
    note,
  };
}
