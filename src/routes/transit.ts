/**
 * `POST /api/lagna-transit` and `POST /api/transition-info` (work package `lagna-transit`, #148, part of #143).
 *
 * The request helpers live in `src/index.ts` (they are not exported there), so they are injected: this module
 * does no body parsing, ayanamsa validation or place resolution of its own, and a request is read exactly as
 * `/api/calculate` reads one. Input errors are thrown as `RangeError` or `BadRequestError`, which the app's
 * `onError` already answers with 400; nothing here touches `onError`.
 *
 * Both routes are signed-in only (no entry in `src/auth/gate.ts`). The ayanamsa is required in the body, no default.
 * The place is EITHER `locationId` OR `latitude` + `longitude` + `utcOffsetHours` (never both).
 *
 * POST /api/lagna-transit
 *   Body: `year`, `month`, `day`, place, `ayanamsa`. The time of day is not a field: the route sets 00:00:00
 *   (any `hour`, `minute`, `second` sent are ignored). With `locationId` the zone offset must be the same at local
 *   00:00:00 and at 23:59:59; otherwise (a DST transition day) it is 400, and so is a local midnight that does not
 *   exist or occurs twice (no `ambiguousTime`). There is never a silent 23 or 25 hour day.
 *   Response: `{ date, ayanamsa, dayStartUtc, dayEndUtc, signs, stars, warnings, location? }`; each entry
 *   `{ index, name, lord, utc, localTime: "HH:MM:SS.mmm", localMs }`, sorted by time. 13 signs or 28 stars are legal
 *   when a boundary falls in the first four minutes of the day; the shared boundaries (Aries / Ashwini, Leo / Magha,
 *   Sagittarius / Mula) appear in both lists. At a polar latitude the answer is 200 with a `polar_fallback` warning.
 *
 * POST /api/transition-info
 *   Body: the chart fields `year` .. `second` = the window START (whole seconds), place, `ayanamsa`, `body` (Asc, Sun,
 *   Moon, Mars, Mercury, Jupiter, Venus, Saturn, Rahu, Ketu), `durationSeconds` (integer 1 to 86,400), and optional
 *   `includeSsss` (boolean, adds the sub-sub-sub-sub lord). With `locationId` the zone offset must be the same at the
 *   window start and end, else 400.
 *   Response: `{ body, ayanamsa, startUtc, endUtc, levels, rows, warnings, location? }`; each row
 *   `{ time: "HH:MM:SS" (ceiled local second), dayOffset, utc, signLord, starLord, subLord, subSubLord, subSubSubLord,
 *   subSubSubSubLord? }`. More than `TRANSITION_MAX_ROWS` rows (or an evaluation budget overrun) is 400 with no partial
 *   table: shorten the window or omit `includeSsss`.
 */
import { Hono } from 'hono';
import { calculateLagnaTransit, formatLocalMs } from '../engine/lagna-transit.js';
import { civilToUtc } from '../engine/matching.js';
import { isTransitBody, TRANSIT_BODIES } from '../engine/body-longitude.js';
import {
  calculateTransitionInfo,
  TRANSITION_MAX_DURATION_SECONDS,
} from '../engine/transition-info.js';
import type { AyanamsaMode, DateTimeLocation } from '../engine/types.js';

type Body = Record<string, unknown>;

/** What the routes need from `src/index.ts`. */
export interface TransitRouteDeps {
  readJsonBody(req: { json(): Promise<unknown> }): Promise<Body>;
  requireAyanamsa(body: Body): AyanamsaMode;
  parseDateTimeLocation(
    body: Body,
    offset: 'required' | 'legacy_utc'
  ): { input: DateTimeLocation; location: { timezone: string } | null };
  BadRequestError: new (message: string) => Error;
}

/** The zone's UTC offset in whole seconds at a UTC instant (the same Intl method as `core/timezone.ts`). */
function zoneOffsetSecondsAt(timeZone: string, utcMs: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  });
  const whole = Math.floor(utcMs / 1000) * 1000;
  const map: Record<string, number> = {};
  for (const p of dtf.formatToParts(new Date(whole))) {
    if (p.type !== 'literal') map[p.type] = parseInt(p.value, 10);
  }
  const asLocal = new Date(0);
  asLocal.setUTCFullYear(map.year, map.month - 1, map.day);
  asLocal.setUTCHours(map.hour, map.minute, map.second, 0);
  return Math.round((asLocal.getTime() - whole) / 1000);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

export function createTransitRoutes(deps: TransitRouteDeps): Hono {
  const { readJsonBody, requireAyanamsa, parseDateTimeLocation, BadRequestError } = deps;
  const routes = new Hono();

  routes.post('/lagna-transit', async (c) => {
    const body = await readJsonBody(c.req);
    const ayanamsa = requireAyanamsa(body);
    // The day starts at local midnight: hour, minute and second are not request fields here.
    const { input, location } = parseDateTimeLocation({ ...body, hour: 0, minute: 0, second: 0 }, 'required');
    const utcOffsetHours = input.utcOffsetHours as number;

    if (location) {
      const startMs = civilToUtc(input.year, input.month, input.day, 0, 0, 0, utcOffsetHours).getTime();
      const lastSecondOffset = zoneOffsetSecondsAt(location.timezone, startMs + 86_400_000 - 1000);
      if (lastSecondOffset !== Math.round(utcOffsetHours * 3600)) {
        throw new BadRequestError(
          `The UTC offset of ${location.timezone} changes during ${input.year}-${pad(input.month, 2)}-${pad(input.day, 2)} ` +
            `(${utcOffsetHours} h at 00:00, ${lastSecondOffset / 3600} h at 23:59:59). That day is not 24 hours long, so no ` +
            'Lagna Transit table is returned for it.'
        );
      }
    }

    const result = calculateLagnaTransit({
      year: input.year,
      month: input.month,
      day: input.day,
      utcOffsetHours,
      latitude: input.latitude,
      longitude: input.longitude,
      ayanamsa,
    });
    const entry = (e: (typeof result.signs)[number]): Record<string, unknown> => ({
      index: e.index,
      name: e.name,
      lord: e.lord,
      utc: new Date(e.utcMs).toISOString(),
      localTime: formatLocalMs(e.localMs),
      localMs: e.localMs,
    });
    return c.json({
      date: `${pad(input.year, 4)}-${pad(input.month, 2)}-${pad(input.day, 2)}`,
      ayanamsa,
      dayStartUtc: new Date(result.dayStartUtcMs).toISOString(),
      dayEndUtc: new Date(result.dayEndUtcMs).toISOString(),
      signs: result.signs.map(entry),
      stars: result.stars.map(entry),
      warnings: result.warnings,
      ...(location ? { location } : {}),
    });
  });

  routes.post('/transition-info', async (c) => {
    const body = await readJsonBody(c.req);
    const ayanamsa = requireAyanamsa(body);

    const bodyName = body.body;
    if (!isTransitBody(bodyName)) {
      throw new BadRequestError(`"body" must be one of ${TRANSIT_BODIES.join(', ')}, got ${JSON.stringify(bodyName)}.`);
    }
    const duration = body.durationSeconds;
    if (
      typeof duration !== 'number' ||
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > TRANSITION_MAX_DURATION_SECONDS
    ) {
      throw new BadRequestError(
        `"durationSeconds" must be an integer from 1 to ${TRANSITION_MAX_DURATION_SECONDS}, got ${JSON.stringify(duration)}.`
      );
    }
    const includeSsss = body.includeSsss;
    if (includeSsss !== undefined && typeof includeSsss !== 'boolean') {
      throw new BadRequestError(`"includeSsss" must be true or false when given, got ${JSON.stringify(includeSsss)}.`);
    }

    const { input, location } = parseDateTimeLocation(body, 'required');
    if (!Number.isInteger(input.hour) || !Number.isInteger(input.minute) || !Number.isInteger(input.second)) {
      throw new BadRequestError('"hour", "minute" and "second" must be integers: the window starts on a whole second.');
    }
    const utcOffsetHours = input.utcOffsetHours as number;

    if (location) {
      const startMs = civilToUtc(input.year, input.month, input.day, input.hour, input.minute, input.second, utcOffsetHours).getTime();
      const endOffset = zoneOffsetSecondsAt(location.timezone, startMs + duration * 1000);
      if (endOffset !== Math.round(utcOffsetHours * 3600)) {
        throw new BadRequestError(
          `The UTC offset of ${location.timezone} changes inside the window (${utcOffsetHours} h at the start, ` +
            `${endOffset / 3600} h at the end). Local times in one table would be ambiguous: split the window at the change.`
        );
      }
    }

    const result = calculateTransitionInfo({
      body: bodyName,
      ayanamsa,
      year: input.year,
      month: input.month,
      day: input.day,
      hour: input.hour,
      minute: input.minute,
      second: input.second,
      utcOffsetHours,
      latitude: input.latitude,
      longitude: input.longitude,
      durationSeconds: duration,
      includeSsss: includeSsss === true,
    });
    return c.json({
      body: result.body,
      ayanamsa,
      startUtc: new Date(result.startUtcMs).toISOString(),
      endUtc: new Date(result.endUtcMs).toISOString(),
      levels: result.levels,
      rows: result.rows.map((r) => ({
        time: r.time,
        dayOffset: r.dayOffset,
        utc: new Date(r.utcMs).toISOString(),
        signLord: r.signLord,
        starLord: r.starLord,
        subLord: r.subLord,
        subSubLord: r.subSubLord,
        subSubSubLord: r.subSubSubLord,
        ...(r.subSubSubSubLord !== undefined ? { subSubSubSubLord: r.subSubSubSubLord } : {}),
      })),
      warnings: result.warnings,
      ...(location ? { location } : {}),
    });
  });

  return routes;
}
