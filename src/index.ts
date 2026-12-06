/**
 * KP-Web HTTP API: the only entrypoint (`wrangler.jsonc` `main`), on the unified engine in
 * `src/engine`. Work package `entrypoint` (#66).
 *
 * Routes
 *   GET  /api/health           status, engine and the supported ayanamsa ids
 *   GET  /api/ayanamsa         the supported ayanamsas and their value at `?date=`
 *   GET  /api/horary/table     the 1-249 table, `{ success, count, table }`      (UI contract, unchanged)
 *   GET  /api/horary-table     the 1-249 table, bare; `?number=` for one entry
 *   GET  /api/locations        countries with their places (the owner's locations.db), `{ count, countries }`
 *   GET  /api/reference        the Reference page's five sections (nakshatras, dasa periods, planets, signs, house matters)
 *   GET  /api/chart/sample     sample inputs, each with a `locationId`
 *   POST /api/chart/cusps      Placidus cusps, `{ success, data }`                (UI contract, unchanged)
 *   POST /api/chart/calculate  cusps + planets + significators, `{ success, data }` (UI contract, unchanged)
 *   POST /api/calculate        natal chart, `calculateChart`, bare result
 *   POST /api/horary           horary chart, `calculateHoraryChart`, bare result
 *   POST /api/match            KP Dasavidha Porutham, `calculateMatch`, bare result (rules 1,3,4,6,7,8,10 only)
 *   POST /api/lagna-transit    ascendant sign and star ingress times for one local day (`src/routes/transit.ts`)
 *   POST /api/transition-info  lord-stack changes of one body over a window of at most 24 h (`src/routes/transit.ts`)
 *   POST /api/retrograde       retrograde windows of Mercury..Saturn, exact stations (UTC calendar days)
 *   POST /api/eclipses         solar and lunar eclipses in a range of local civil days at `utcOffsetHours`
 *   POST /api/panchang         panchang of one civil date: sunrise, sunset, tithi, nakshatra, yoga, karana, bare result
 *
 * `public/index.html` asks `POST /api/calculate` for the nine sidereal longitudes, then posts those
 * `{ name, longitude }` rows to `POST /api/chart/calculate` and reads `data`: `julianDateUT`,
 * `localSiderealTimeDegrees`, `obliquityTrue`, `nutationInLongitude` (degrees), `ayanamsaValue`,
 * cusp `formatted` / `signName`, planet `formatted` / `signName` / `signIndex` / `house`,
 * `significators.houseWise`, and `chartWheels.southIndian` / `northIndian` as arrays.
 * `/api/calculate` returns that chart bare. `/api/chart/*` wraps it in `{ success, data }`.
 *
 * Place: the three chart routes (and `/api/chart/cusps`) take EITHER `latitude`, `longitude` and `utcOffsetHours`
 * (the existing path) OR `locationId` (a row of `GET /api/locations`). `locationId` together with any of the three
 * is 400, and so is an unknown id. With `locationId` the server resolves the coordinates, the zone and the UTC
 * offset in force at the local date and time (IANA rules through `computeTimezoneOffset`), and the response gains
 * `location: { id, country, place, latitude, longitude, timezone, utcOffsetHours, preIanaReliableCaution }`
 * (top level, next to `data` on `/api/chart/*`). A local time inside a DST gap, or one that occurs twice, is 400:
 * for the second case send `ambiguousTime: "earlier" | "later"` to choose. `hour`, `minute`, `second` must be
 * integers with `locationId`.
 *
 * Errors: invalid input is 400 `{ error }`; `PolarLatitudeError` (horary) is 422; anything else is
 * 500 with a generic message and no stack trace. The `/api/chart/*` routes also carry
 * `success: false`.
 *
 * Open owner decisions, never defaulted in the engine:
 *   - #22 decided (owner, #29): KP New is the UI's default selection; the API requires an explicit ayanamsa.
 *     `ayanamsa` is REQUIRED in every request and validated with `validateAyanamsa` (the supported ids).
 *     Missing or unknown is 400. `DEFAULT_AYANAMSA_SELECTION` is only reported, for the UI to preselect.
 *   - TODO(#23), TODO(#24): the two other engine options are set once, in `ENGINE_CONFIG`.
 */
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  calculateAyanamsa,
  calculateChart,
  calculateHoraryChart,
  calculateKPChart,
  calculateMatch,
  calculatePanchang,
  calculateNutation,
  calculateRetrograde,
  civilToUtc,
  formatDms,
  getHorary249Table,
  getHoraryEntry,
  locateDasha,
  MATCH_RULE4_ORB_DEG,
  MatchingDateOutOfRangeError,
  PolarLatitudeError,
  RulingMotionLimitError,
  searchEclipses,
  toJulianDate,
} from './engine/index.js';
import type {
  AyanamsaMode,
  ChartCalculationOptions,
  DateTimeLocation,
  NodeAgentRuleSet,
  PlanetInput,
  RulingPlanetSet,
} from './engine/index.js';
import { AYANAMSA_LABELS, AYANAMSA_MODES, DEFAULT_AYANAMSA_SELECTION } from './engine/ayanamsa-defs.js';
import { validateAyanamsa } from './core/validation.js';
import { getLocation, listLocationsByCountry, PRE_IANA_RELIABLE_YEAR } from './core/locations.js';
import { AmbiguousLocalTimeError, computeTimezoneOffset, NonexistentLocalTimeError } from './core/timezone.js';
import { LOCATIONS } from './data/locations.js';
import { buildReferenceData } from './core/reference.js';
import { createTransitRoutes } from './routes/transit.js';
import { handleRulingMotionRequest, handleRulingPlanetsRequest } from './core/ruling-motion-request.js';

// ---------------------------------------------------------------------------
// Engine configuration: the two decisions that are still open (#23, #24)
// ---------------------------------------------------------------------------

/**
 * The only place the API picks a value for the still-open engine options (#23, #24). `ayanamsa` is NOT here:
 * it always comes from the request (#22 decided: no API default).
 */
const ENGINE_CONFIG: {
  nodeAgentRuleSet: NodeAgentRuleSet;
  rulingPlanetSet: RulingPlanetSet;
} = {
  // TODO(#23): Rahu/Ketu agent rule set. Owner's interim answer is B, "none" (#29, 2026-11-21 10:56).
  nodeAgentRuleSet: 'none',
  // TODO(#24): ruling-planet membership. Owner answer 3 (#29, 2026-11-21 10:45) keeps the 5-entry
  // list: ascendant star and sign, Moon star and sign, day lord.
  rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord',
};

function engineOptions(ayanamsa: AyanamsaMode): ChartCalculationOptions {
  return { ayanamsa, ...ENGINE_CONFIG };
}

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

/** The request is wrong: 400. */
class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

type Body = Record<string, unknown>;

async function readJsonBody(req: { json(): Promise<unknown> }): Promise<Body> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BadRequestError('Invalid JSON body.');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('The request body must be a JSON object.');
  }
  return body as Body;
}

/** The ayanamsa is always the caller's explicit choice (#22 decided: KP New is a UI selection only; no API fallback). */
function requireAyanamsa(body: Body): AyanamsaMode {
  const err = validateAyanamsa(body.ayanamsa);
  if (err) throw new BadRequestError(err);
  return body.ayanamsa as AyanamsaMode;
}

/** A finite number, or a non-empty numeric string (the legacy routes coerced with `Number()`). */
function numberField(body: Body, key: string, missing: number | undefined): number {
  const raw = body[key];
  if (raw === undefined || raw === null) {
    if (missing !== undefined) return missing;
    throw new BadRequestError(`"${key}" is required.`);
  }
  const n = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  if (!Number.isFinite(n)) {
    throw new BadRequestError(`"${key}" must be a finite number, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

/** The place a request resolved through `locationId`, as returned in `location`. */
interface ResolvedLocation {
  id: number;
  country: string;
  place: string | null;
  latitude: number;
  longitude: number;
  timezone: string;
  /** Hours east of Greenwich, in force at the local date and time (exact to the second). */
  utcOffsetHours: number;
  /** True for a birth before 1970, where IANA says its zone data may be incomplete. */
  preIanaReliableCaution: boolean;
}

const PLACE_FIELDS = ['latitude', 'longitude', 'utcOffsetHours'] as const;

/**
 * Civil date, time and place. The place is EITHER `latitude` + `longitude` + `utcOffsetHours` OR `locationId`
 * (never both). `utcOffsetHours` handling is the one difference between the routes on the first form:
 * `'required'` (`/api/calculate` and `/api/horary`): a missing offset is 400, never silently UTC.
 * `'legacy_utc'` (`/api/chart/*`): a missing offset is still stored as 0. The page sends `locationId`.
 */
function parseDateTimeLocation(
  body: Body,
  offset: 'required' | 'legacy_utc'
): { input: DateTimeLocation; location: ResolvedLocation | null } {
  const usesLocation = body.locationId !== undefined;
  if (usesLocation) {
    const clash = PLACE_FIELDS.filter((k) => body[k] !== undefined);
    if (clash.length > 0) {
      throw new BadRequestError(
        `Send either "locationId" or "latitude", "longitude" and "utcOffsetHours", not both (got "locationId" and ${clash.map((k) => `"${k}"`).join(', ')}).`
      );
    }
  }
  const year = numberField(body, 'year', undefined);
  const month = numberField(body, 'month', undefined);
  const day = numberField(body, 'day', undefined);
  const hour = numberField(body, 'hour', undefined);
  const minute = numberField(body, 'minute', undefined);
  const second = numberField(body, 'second', 0);
  const row = usesLocation ? requireLocation(body.locationId) : null;
  const latitude = row ? row.latitude : numberField(body, 'latitude', undefined);
  const longitude = row ? row.longitude : numberField(body, 'longitude', undefined);

  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new BadRequestError('"year", "month" and "day" must be integers.');
  }
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new BadRequestError(`Not a calendar date: ${year}-${month}-${day}.`);
  }
  if (hour < 0 || hour >= 24 || minute < 0 || minute >= 60 || second < 0 || second >= 60) {
    throw new BadRequestError(`Not a clock time: ${hour}:${minute}:${second}.`);
  }

  let utcOffsetHours: number;
  let location: ResolvedLocation | null = null;
  if (row) {
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) {
      throw new BadRequestError('"hour", "minute" and "second" must be integers when "locationId" is used.');
    }
    utcOffsetHours = historicalOffsetHours(body, row.timezone, year, month, day, hour, minute, second);
    location = {
      id: row.id,
      country: row.country,
      place: row.place,
      latitude: row.latitude,
      longitude: row.longitude,
      timezone: row.timezone,
      utcOffsetHours,
      preIanaReliableCaution: year < PRE_IANA_RELIABLE_YEAR,
    };
  } else {
    // TODO(#29 Q10): on `/api/chart/*` a missing offset is still stored as 0 (UT = local clock).
    // Positive `utcOffsetHours` is east of Greenwich: UT = local - offset.
    utcOffsetHours = numberField(body, 'utcOffsetHours', offset === 'legacy_utc' ? 0 : undefined);
  }

  if (latitude < -90 || latitude > 90) {
    throw new BadRequestError(`"latitude" must be between -90 and 90, got ${latitude}.`);
  }
  if (longitude < -180 || longitude > 180) {
    throw new BadRequestError(`"longitude" must be between -180 and 180, got ${longitude}.`);
  }
  if (Math.abs(utcOffsetHours) > 24) {
    throw new BadRequestError(`"utcOffsetHours" must be between -24 and 24, got ${utcOffsetHours}.`);
  }
  return { input: { year, month, day, hour, minute, second, utcOffsetHours, latitude, longitude }, location };
}

/** `locationId` must be the integer id of a row in `GET /api/locations`. */
function requireLocation(raw: unknown) {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new BadRequestError(`"locationId" must be an integer, got ${JSON.stringify(raw)}.`);
  }
  const row = getLocation(raw);
  if (!row) throw new BadRequestError(`Unknown "locationId": ${raw}. Use an id from GET /api/locations.`);
  return row;
}

/**
 * The UTC offset of `timeZone` at the local wall-clock time, from the IANA rules for that date. A time in a
 * DST gap, or one that occurs twice with no `ambiguousTime` given, is a 400: never resolved silently.
 */
function historicalOffsetHours(
  body: Body,
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number {
  const choice = body.ambiguousTime;
  if (choice !== undefined && choice !== 'earlier' && choice !== 'later') {
    throw new BadRequestError('"ambiguousTime" must be "earlier" or "later" when given.');
  }
  try {
    const r = computeTimezoneOffset(year, month, day, hour, minute, second, timeZone, { ambiguous: choice ?? 'reject' });
    return r.offsetSeconds / 3600;
  } catch (err) {
    if (err instanceof NonexistentLocalTimeError || err instanceof AmbiguousLocalTimeError) {
      throw new BadRequestError(err.message);
    }
    throw err;
  }
}

function parsePlanets(body: Body): PlanetInput[] {
  if (body.planets === undefined) return [];
  if (!Array.isArray(body.planets)) {
    throw new BadRequestError('"planets" must be an array of { name, longitude }.');
  }
  return body.planets.map((p: unknown, i: number) => {
    const q = p as { name?: unknown; longitude?: unknown } | null;
    if (
      q === null ||
      typeof q !== 'object' ||
      typeof q.name !== 'string' ||
      typeof q.longitude !== 'number' ||
      !Number.isFinite(q.longitude)
    ) {
      throw new BadRequestError(`"planets[${i}]" must be { name: string, longitude: number }.`);
    }
    return p as PlanetInput;
  });
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = new Hono();

// Ported from Stack B's worker (same policy: any origin, GET/POST, Content-Type).
app.use(
  '/api/*',
  cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type'] })
);

/** `/api/chart/*` and `/api/horary/table` carry `success`. `/api/calculate` errors are `{ error }`. */
function errorBody(path: string, message: string): Record<string, unknown> {
  return path.startsWith('/api/chart/') || path === '/api/horary/table'
    ? { success: false, error: message }
    : { error: message };
}

app.notFound((c) => c.json(errorBody(c.req.path, `Route not found: ${c.req.path}`), 404));

app.onError((err, c) => {
  if (err instanceof BadRequestError || err instanceof RangeError) {
    return c.json(errorBody(c.req.path, err.message), 400);
  }
  if (err instanceof PolarLatitudeError) {
    return c.json(errorBody(c.req.path, err.message), 422);
  }
  if (err instanceof MatchingDateOutOfRangeError) {
    return c.json(errorBody(c.req.path, err.message), 400);
  }
  // Not the caller's fault. Log it server-side; the response carries no message from the error and no stack.
  console.error('Unhandled error:', err);
  return c.json(errorBody(c.req.path, 'An internal error occurred while processing the request.'), 500);
});

app.get('/api/health', (c) => {
  return c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'KP-Web',
    engine: 'astronomy-engine',
    licensing: 'astronomy-engine is MIT; see THIRD_PARTY_LICENSES.md',
    runtime: 'Cloudflare Workers',
    // #22 decided (owner, #29): KP New is the UI's default selection; the API requires an explicit ayanamsa.
    // `defaultSelection` is for the UI's preselected option only; a request without `ayanamsa` is 400.
    defaultSelection: DEFAULT_AYANAMSA_SELECTION,
    ayanamsas: AYANAMSA_MODES,
    endpoints: [
      'GET  /api/health',
      'GET  /api/ayanamsa',
      'GET  /api/horary/table',
      'GET  /api/horary-table',
      'GET  /api/locations',
      'GET  /api/chart/sample',
      'POST /api/chart/cusps',
      'POST /api/chart/calculate',
      'POST /api/calculate',
      'POST /api/horary',
      'POST /api/ruling-planets',
      'POST /api/ruling-planets/motion',
      'POST /api/match',
      'POST /api/retrograde',
      'POST /api/eclipses',
      'POST /api/panchang',
      'POST /api/dasha/locate',
      'POST /api/lagna-transit',
      'POST /api/transition-info',
    ],
  });
});

// Sample inputs for the UI. These are inputs only: the planet longitudes this list used to carry
// ("verified against Swiss Ephemeris") were invented, were never returned by the route, and are removed.
// Reference longitudes live in docs/build-fix/audit.md Appendix A and test/chart-reference.test.ts.
//
// Each sample names a `locationId` (a row of locations.db) instead of coordinates and an offset. Both samples were
// stated in UTC at Delhi and Chennai; the same instants are kept, written as the local clock time the offset
// +5:30 gives (India Independence 14 Aug 1947 18:30 UTC is 15 Aug 1947 00:00 IST).
const SAMPLE_CHARTS = [
  {
    id: 'india-independence',
    title: 'India Independence (New Delhi)',
    year: 1947,
    month: 8,
    day: 15,
    hour: 0,
    minute: 0,
    second: 0,
    locationId: 916, // India | Delhi
    ayanamsa: 'kp_old' as AyanamsaMode,
  },
  {
    id: 'chennai-sample',
    title: 'Chennai Sample Chart (2026)',
    year: 2026,
    month: 11,
    day: 21,
    hour: 11,
    minute: 55,
    second: 0,
    locationId: 919, // India | Chennai
    ayanamsa: 'kp_old' as AyanamsaMode,
  },
];

app.get('/api/chart/sample', (c) => {
  return c.json({
    samples: SAMPLE_CHARTS.map((s) => ({
      id: s.id,
      title: s.title,
      input: {
        year: s.year,
        month: s.month,
        day: s.day,
        hour: s.hour,
        minute: s.minute,
        second: s.second,
        locationId: s.locationId,
        ayanamsa: s.ayanamsa,
      },
    })),
  });
});

/**
 * The two `/api/chart/*` routes share one implementation (they did before). Both go through
 * `calculateKPChart`, which at polar latitudes returns Porphyry cusps with `isPolarFallback: true`
 * and a `polar_fallback` warning (200). `/api/chart/cusps` therefore never needs the bare-cusp
 * `calculateCuspsFromARMC`, which throws `PolarLatitudeError` because it cannot carry a warning.
 */
async function legacyChart(req: { json(): Promise<unknown> }) {
  const body = await readJsonBody(req);
  const ayanamsa = requireAyanamsa(body); // required, no default (#22 decided: UI preselect only)
  const { input, location } = parseDateTimeLocation(body, 'legacy_utc');
  const planets = parsePlanets(body);
  return { data: calculateKPChart(input, ayanamsa, planets), location };
}

app.post('/api/chart/cusps', async (c) => {
  const { data, location } = await legacyChart(c.req);
  return c.json({ success: true, data, ...(location && { location }) });
});

app.post('/api/chart/calculate', async (c) => {
  const { data, location } = await legacyChart(c.req);
  return c.json({ success: true, data, ...(location && { location }) });
});

/** Every row of the owner's locations.db, grouped by country: the page's Country then Place selects. */
app.get('/api/locations', (c) => {
  return c.json({ count: LOCATIONS.length, countries: listLocationsByCountry() });
});

/** The Reference page's five sections (#137): fixed tables, the same for every request. */
app.get('/api/reference', (c) => {
  return c.json(buildReferenceData());
});

app.get('/api/horary/table', (c) => {
  const table = getHorary249Table();
  return c.json({ success: true, count: table.length, table });
});

// ---- ported from Stack B ---------------------------------------------------

app.get('/api/horary-table', (c) => {
  const numParam = c.req.query('number');
  if (numParam !== undefined) {
    const num = /^\d+$/.test(numParam) ? Number(numParam) : NaN;
    if (!Number.isInteger(num) || num < 1 || num > 249) {
      throw new BadRequestError('"number" must be an integer between 1 and 249.');
    }
    return c.json(getHoraryEntry(num));
  }
  return c.json(getHorary249Table());
});

app.get('/api/ayanamsa', (c) => {
  const dateParam = c.req.query('date');
  let date = new Date();
  if (dateParam !== undefined) {
    date = new Date(dateParam);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestError('Invalid "date". Use ISO format YYYY-MM-DD or YYYY-MM-DDTHH:mm:ssZ.');
    }
  }
  const jd = toJulianDate(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds()
  );
  const dPsi = calculateNutation(jd).dPsi;

  // Every supported mode. `defaultSelection` is the UI's preselected option, not an API fallback
  // (#22 decided, owner, #29: the API still requires an explicit ayanamsa). "mean" is the ayanamsa of the date;
  // "true" adds the nutation in longitude (except KPSTLA and Nil, where true = mean), the value
  // subtracted from tropical longitudes.
  // KP Straight Line and KP Ayanamsa use this UTC civil date. A chart request uses the local
  // civil date instead (KP-Qt evaluates those two on the date the user entered).
  const civil = {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
  const ayanamsas = AYANAMSA_MODES.map((id) => {
    const a = calculateAyanamsa(jd, id, dPsi, civil);
    return {
      id,
      label: AYANAMSA_LABELS[id],
      meanDegrees: a.meanAyanamsa,
      trueDegrees: a.trueAyanamsa,
      meanDms: formatDms(a.meanAyanamsa, true),
    };
  });
  return c.json({
    dateUtc: date.toISOString(),
    julianDay: jd,
    nutationInLongitudeDegrees: dPsi,
    defaultSelection: DEFAULT_AYANAMSA_SELECTION,
    ayanamsas,
  });
});

/**
 * Natal or event chart: `calculateChart`. Flat body, the fields of `DateTimeLocation` plus
 * `ayanamsa`: year, month, day, hour, minute, second (optional, 0), then EITHER utcOffsetHours (REQUIRED, no
 * silent UTC) + latitude + longitude OR `locationId`; ayanamsa (REQUIRED, #22 decided: no API default).
 */
app.post('/api/calculate', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  const { input, location } = parseDateTimeLocation(body, 'required');
  const chart = calculateChart(input, engineOptions(ayanamsa));
  return c.json(location ? { ...chart, location } : chart);
});

/**
 * KP horary chart: `calculateHoraryChart`. Same flat fields as `/api/calculate` for the instant and
 * place of the question (no "now" default: they are required), plus `horaryNumber` (integer 1-249)
 * and the optional boolean `useSubMidpoint` (default false: the lagna is the START of the sub, the
 * KP rule; true is the explicit midpoint toggle). At polar latitudes: 422.
 */
app.post('/api/horary', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  const horaryNumber = body.horaryNumber;
  if (typeof horaryNumber !== 'number' || !Number.isInteger(horaryNumber) || horaryNumber < 1 || horaryNumber > 249) {
    throw new BadRequestError('"horaryNumber" must be an integer between 1 and 249.');
  }
  if (body.useSubMidpoint !== undefined && typeof body.useSubMidpoint !== 'boolean') {
    throw new BadRequestError('"useSubMidpoint" must be a boolean when given.');
  }
  const { input: questionTime, location } = parseDateTimeLocation(body, 'required');
  const result = calculateHoraryChart(
    { questionTime, horaryNumber, useSubMidpoint: body.useSubMidpoint === true },
    engineOptions(ayanamsa)
  );
  return c.json(location ? { ...result, location } : result);
});

/**
 * Ruling planets now, or at `at`: `calculateChart` for that instant, read for the Lagna, the Moon and
 * `rulingPlanets` (`src/core/ruling-motion-request.ts`). Body: `ayanamsa` (required), the place (EITHER `locationId` OR
 * `latitude` + `longitude` + `utcOffsetHours`), and `at` (ISO-8601 with an offset; without it the server clock is used
 * and the response says `instantSource: "server_clock"`). `rulingPlanetSet` and `nodeAgentRuleSet` come from
 * `ENGINE_CONFIG` (TODO(#23), TODO(#24)); they are echoed in `config` and are not request fields. `no-store`: the
 * answer depends on the clock.
 */
app.post('/api/ruling-planets', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  c.header('Cache-Control', 'no-store');
  return c.json(handleRulingPlanetsRequest(body, { options: engineOptions(ayanamsa), now: () => new Date() }));
});

/**
 * How the Lagna and Moon lords at sign, star, sub and sub-sub, and the day lord, change over a window: `start` and
 * `end` (ISO-8601 with an offset), `mode` `"steps"` (`stepSeconds`) or `"changes"` (`levels`, `bodies`). 400 for bad
 * input or a request over the caps; 422 for the Lagna at a polar latitude (`PolarLatitudeError`, as horary) or for
 * more rows than the cap found during the walk.
 */
app.post('/api/ruling-planets/motion', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  c.header('Cache-Control', 'no-store');
  try {
    return c.json(handleRulingMotionRequest(body, { options: engineOptions(ayanamsa), now: () => new Date() }));
  } catch (err) {
    if (err instanceof RulingMotionLimitError) return c.json(errorBody(c.req.path, err.message), 422);
    throw err;
  }
});

/** `body[key]` must be a plain JSON object (one of the two people in a matching request). */
function personField(body: Body, key: 'boy' | 'girl'): Body {
  const raw = body[key];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestError(`"${key}" is required and must be an object.`);
  }
  return raw as Body;
}

/** How the checking instant's UTC offset was found, echoed back in `checking.offsetSource`. */
type CheckingOffsetSource = 'girl_location_at_checking_date' | 'request';

/**
 * The checking date and its UTC offset. The instant is 12:00 civil time on the date, in the girl's place as it was
 * on that date (KP-Qt `horomatch.cpp` `match()`: the girl's zone offset at the checking date, not at her birth).
 * - girl by `locationId`: the offset is resolved for her IANA zone at noon on the checking date, with the same
 *   refusals as a birth time (a DST gap, or an overlap with no `ambiguousTime`, is 400). `checkingDate.utcOffsetHours`
 *   alongside it is 400.
 * - girl by `latitude`/`longitude`/`utcOffsetHours`: there is no zone to look up, so `checkingDate.utcOffsetHours`
 *   is required. It is never copied from her birth offset.
 */
function parseCheckingDate(
  body: Body,
  girlLocation: { timezone: string } | null
): { year: number; month: number; day: number; utcOffsetHours: number; offsetSource: CheckingOffsetSource } {
  const raw = body.checkingDate;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestError('"checkingDate" is required and must be an object with year, month and day.');
  }
  const cd = raw as Body;
  const year = numberField(cd, 'year', undefined);
  const month = numberField(cd, 'month', undefined);
  const day = numberField(cd, 'day', undefined);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new BadRequestError('"checkingDate.year", "checkingDate.month" and "checkingDate.day" must be integers.');
  }
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new BadRequestError(`"checkingDate" is not a calendar date: ${year}-${month}-${day}.`);
  }
  if (girlLocation) {
    if (cd.utcOffsetHours !== undefined) {
      throw new BadRequestError(
        'Send "checkingDate.utcOffsetHours" only when the girl is given by latitude, longitude and utcOffsetHours; with "locationId" the offset is resolved for the checking date.'
      );
    }
    const utcOffsetHours = historicalOffsetHours(cd, girlLocation.timezone, year, month, day, 12, 0, 0);
    return { year, month, day, utcOffsetHours, offsetSource: 'girl_location_at_checking_date' };
  }
  if (cd.utcOffsetHours === undefined) {
    throw new BadRequestError(
      '"checkingDate.utcOffsetHours" is required when the girl is given by latitude, longitude and utcOffsetHours (the offset at the checking date is not taken from her birth).'
    );
  }
  const utcOffsetHours = numberField(cd, 'utcOffsetHours', undefined);
  if (Math.abs(utcOffsetHours) > 24) {
    throw new BadRequestError(`"checkingDate.utcOffsetHours" must be between -24 and 24, got ${utcOffsetHours}.`);
  }
  return { year, month, day, utcOffsetHours, offsetSource: 'request' };
}

/** How the target instant's UTC offset was found, echoed back in `target.offsetSource`. */
type TargetOffsetSource = 'birth_location_at_target_time' | 'request';

/**
 * The target instant of `POST /api/dasha/locate`: `target: { year, month, day, hour?, minute?, second?, utcOffsetHours?,
 * ambiguousTime? }`. The date is required; the time defaults to 00:00:00 local (KP-Qt `smalldialogs.cpp:466`).
 * The offset follows `parseCheckingDate`:
 * - birth by `locationId`: the offset is resolved for that zone AT THE TARGET's local time (KP-Qt uses the birth zone;
 *   owner question Q5 default). A DST gap, or an overlap with no `target.ambiguousTime`, is 400 (the top-level
 *   `ambiguousTime` is for the birth only). `target.utcOffsetHours` alongside it is 400.
 * - birth by coordinates: there is no zone, so `target.utcOffsetHours` is required (never copied from the birth).
 */
function parseTargetInstant(
  body: Body,
  birthLocation: { timezone: string } | null
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  utcOffsetHours: number;
  offsetSource: TargetOffsetSource;
  utcMs: number;
} {
  const raw = body.target;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestError('"target" is required and must be an object with year, month and day.');
  }
  const t = raw as Body;
  const year = numberField(t, 'year', undefined);
  const month = numberField(t, 'month', undefined);
  const day = numberField(t, 'day', undefined);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new BadRequestError('"target.year", "target.month" and "target.day" must be integers.');
  }
  if (year < 1 || year > 9999) {
    throw new BadRequestError(`"target.year" must be between 1 and 9999, got ${year}.`);
  }
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new BadRequestError(`"target" is not a calendar date: ${year}-${month}-${day}.`);
  }
  const hour = numberField(t, 'hour', 0);
  const minute = numberField(t, 'minute', 0);
  const second = numberField(t, 'second', 0);
  if (hour < 0 || hour >= 24 || minute < 0 || minute >= 60 || second < 0 || second >= 60) {
    throw new BadRequestError(`"target" is not a clock time: ${hour}:${minute}:${second}.`);
  }
  let utcOffsetHours: number;
  let offsetSource: TargetOffsetSource;
  if (birthLocation) {
    if (t.utcOffsetHours !== undefined) {
      throw new BadRequestError(
        'Send "target.utcOffsetHours" only when the birth is given by latitude, longitude and utcOffsetHours; with "locationId" the offset is resolved for the target date and time.'
      );
    }
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) {
      throw new BadRequestError('"target.hour", "target.minute" and "target.second" must be integers when "locationId" is used.');
    }
    utcOffsetHours = historicalOffsetHours(t, birthLocation.timezone, year, month, day, hour, minute, second);
    offsetSource = 'birth_location_at_target_time';
  } else {
    if (t.utcOffsetHours === undefined) {
      throw new BadRequestError(
        '"target.utcOffsetHours" is required when the birth is given by latitude, longitude and utcOffsetHours (the offset at the target is not taken from the birth).'
      );
    }
    utcOffsetHours = numberField(t, 'utcOffsetHours', undefined);
    offsetSource = 'request';
  }
  if (Math.abs(utcOffsetHours) > 24) {
    throw new BadRequestError(`"target.utcOffsetHours" must be between -24 and 24, got ${utcOffsetHours}.`);
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    utcOffsetHours,
    offsetSource,
    utcMs: civilToUtc(year, month, day, hour, minute, second, utcOffsetHours).getTime(),
  };
}

/**
 * KP Dasavidha Porutham (owner, 2026-11-22: rules 2, 5 and 9 omitted; see `engine/matching.ts`).
 * Body:
 * - `ayanamsa` (required, no default);
 * - `boy` and `girl`, each the same place and time fields as `/api/calculate`: EITHER `locationId` (the coordinates and
 *   the historical UTC offset, exact to the second, are resolved from `src/core/locations.ts`; a DST gap, or an overlap
 *   without `ambiguousTime`, is 400) OR `latitude` + `longitude` + `utcOffsetHours` (never both, no offset is
 *   assumed);
 * - `checkingDate: { year, month, day }`, plus `utcOffsetHours` for a girl given by coordinates (see `parseCheckingDate`).
 * Rule 4's orb is not a request field: it is `MATCH_RULE4_ORB_DEG` (TO BE CONFIRMED by the owner).
 */
app.post('/api/match', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  const { input: boy, location: boyLocation } = parseDateTimeLocation(personField(body, 'boy'), 'required');
  const { input: girl, location: girlLocation } = parseDateTimeLocation(personField(body, 'girl'), 'required');
  const { offsetSource, ...checking } = parseCheckingDate(body, girlLocation);

  const result = calculateMatch({
    ...engineOptions(ayanamsa),
    boy,
    girl,
    checking,
    aspectOrbDeg: MATCH_RULE4_ORB_DEG,
  });
  return c.json({
    ...result,
    boy: { ...result.boy, location: boyLocation },
    girl: { ...result.girl, location: girlLocation },
    checking: { ...checking, offsetSource },
  });
});

/**
 * `POST /api/retrograde` (signed-in, work package `retro-eclipse`, #146): retrograde windows of Mercury, Venus, Mars,
 * Jupiter and Saturn (`calculateRetrograde`). `{ year }` OR `{ startDate, endDate }` (UTC calendar days, inclusive,
 * at most `RETROGRADE_MAX_RANGE_DAYS`), optional `planets`. Stations are exact and not clipped to the range. The
 * result does not depend on the ayanamsa, so none is asked for.
 */
app.post('/api/retrograde', async (c) => {
  const body = await readJsonBody(c.req);
  return c.json(
    calculateRetrograde({
      year: body.year === undefined ? undefined : numberField(body, 'year', undefined),
      startDate: body.startDate as string | undefined,
      endDate: body.endDate as string | undefined,
      planets: body.planets as string[] | undefined,
    })
  );
});

/**
 * `POST /api/eclipses` (signed-in, `retro-eclipse`, #146): solar and lunar eclipses in `[startDate, endDate]` (local
 * civil days at `utcOffsetHours`, at most `ECLIPSE_MAX_RANGE_YEARS` years). `utcOffsetHours` is required (fixed offset for
 * `peakLocal`, no silent UTC). `ayanamsa` is required if and only if `includePositions` is true; a given
 * `ayanamsa` is validated even when it is not needed.
 */
app.post('/api/eclipses', async (c) => {
  const body = await readJsonBody(c.req);
  const utcOffsetHours = numberField(body, 'utcOffsetHours', undefined);
  const includePositions = body.includePositions;
  if (includePositions !== undefined && typeof includePositions !== 'boolean') {
    throw new BadRequestError('"includePositions" must be true or false.');
  }
  const ayanamsa = includePositions === true || body.ayanamsa !== undefined ? requireAyanamsa(body) : undefined;
  return c.json(
    searchEclipses({
      startDate: body.startDate as string,
      endDate: body.endDate as string,
      utcOffsetHours,
      kinds: body.kinds === undefined ? undefined : (body.kinds as Array<'solar' | 'lunar'>),
      includePositions: includePositions === true,
      ayanamsa,
    })
  );
});

/**
 * Panchang of one civil date: `calculatePanchang`. Flat body: `ayanamsa` (REQUIRED, no default), `year`, `month`,
 * `day`, and the place as EITHER `locationId` OR `latitude` + `longitude` + `utcOffsetHours` (never both), plus
 * `ambiguousTime` when `locationId` is used. There is no time of day: the UTC offset is the one in force at local
 * noon of the date (a DST gap or an unchosen overlap at noon is 400, as for a birth time), so `hour`, `minute`
 * and `second` are 400 if sent. Sunrise is the Sun's upper limb with standard refraction; with no sunrise (polar)
 * the answer is 200 with `sunriseStatus` set and the four lists empty (TODO(#29 Q8)). Single date only.
 */
app.post('/api/panchang', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  for (const k of ['hour', 'minute', 'second']) {
    if (body[k] !== undefined) {
      throw new BadRequestError(`"${k}" is not accepted: the panchang is for a whole date (the offset used is the one at local noon).`);
    }
  }
  const { input, location } = parseDateTimeLocation({ ...body, hour: 12, minute: 0, second: 0 }, 'required');
  const result = calculatePanchang(
    {
      year: input.year,
      month: input.month,
      day: input.day,
      latitude: input.latitude,
      longitude: input.longitude,
      utcOffsetHours: input.utcOffsetHours ?? 0,
    },
    { ayanamsa }
  );
  return c.json(location ? { ...result, location } : result);
});

/**
 * Locate Dasa (KP-Qt `livedata.cpp` `locateDasa`): the running dasha, bhukti, antara and sookshma at a target instant
 * and the sookshma window, for the birth Moon. Body: `ayanamsa` (required), the birth fields of `/api/calculate`
 * (`locationId` or latitude/longitude/utcOffsetHours; `ambiguousTime` is for the birth), and `target` (see
 * `parseTargetInstant`). A target outside the 120-year sequence is 200 with `status` and `current: null`.
 */
app.post('/api/dasha/locate', async (c) => {
  const body = await readJsonBody(c.req);
  const ayanamsa = requireAyanamsa(body);
  const { input, location } = parseDateTimeLocation(body, 'required');
  const target = parseTargetInstant(body, location);
  const chart = calculateChart(input, engineOptions(ayanamsa));
  const moon = chart.planets.find((p) => p.name === 'Moon');
  if (!moon) throw new Error('Chart has no Moon'); // cannot happen
  const birthUtcMs = civilToUtc(
    input.year,
    input.month,
    input.day,
    input.hour,
    input.minute,
    input.second,
    input.utcOffsetHours as number
  ).getTime();
  const located = locateDasha(moon.longitude, new Date(birthUtcMs), new Date(target.utcMs));
  const iso = (ms: number): string => new Date(ms).toISOString();
  const periods = located.windows
    ? Object.fromEntries(
        Object.entries(located.windows).map(([level, w]) => [
          level,
          { lord: w.lord, startUtc: iso(w.startMs), endUtc: iso(w.endMs) },
        ])
      )
    : null;
  return c.json({
    ayanamsa,
    birth: { utc: iso(birthUtcMs), ...(location ? { location } : {}) },
    moonSiderealLongitude: moon.longitude,
    birthStar: located.birthStar,
    target: { utc: iso(target.utcMs), utcOffsetHours: target.utcOffsetHours, offsetSource: target.offsetSource },
    status: located.status,
    beforeBirth: located.beforeBirth,
    sequence: {
      startUtc: iso(located.sequence.startMs),
      endUtc: iso(located.sequence.endMs),
      yearDays: located.sequence.yearDays,
    },
    current: located.current,
    periods,
    warnings: located.warnings,
  });
});

// Lagna Transit and Transition Information (#148): the request helpers are injected so `src/routes/transit.ts`
// reads a request exactly as `/api/calculate` does; input errors are RangeError / BadRequestError, answered 400 above.
app.route('/api', createTransitRoutes({ readJsonBody, requireAyanamsa, parseDateTimeLocation, BadRequestError }));

export default app;
