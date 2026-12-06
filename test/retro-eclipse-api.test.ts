/// <reference types="node" />
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';
import { app as server, type ServerEnv } from '../src/server.js';
import { isPublicPath } from '../src/auth/gate.js';

/**
 * `POST /api/retrograde` and `POST /api/eclipses` (work package `retro-eclipse`, #146): response shapes, request validation, the
 * method contract, the health listing and the walled garden. The numbers are checked in `retrograde-reference.test.ts` and
 * `eclipses-reference.test.ts`; this file is about the HTTP contract of the issue's "API" section.
 *
 * The central-eclipse points are NASA's "Lat." / "Long." columns of the Five Millennium Catalog of Solar Eclipses
 * (https://eclipse.gsfc.nasa.gov/SEcat5/SE2001-2100.html), whole degrees; the tolerance below is the measured maximum plus margin.
 */

vi.setConfig({ testTimeout: 30_000 });

const jsonPost = (path: string, body: unknown, raw?: string) =>
  app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });
const retro = (body: unknown) => jsonPost('/api/retrograde', body);
const ecl = (body: unknown) => jsonPost('/api/eclipses', body);

async function expect400(res: Response, pattern?: RegExp) {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error?: string };
  expect(typeof body.error).toBe('string');
  expect(body.error!.length).toBeGreaterThan(0);
  if (pattern) expect(body.error).toMatch(pattern);
  return body.error!;
}

const NAMES = ['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn'];
const OFFSET = { utcOffsetHours: 0 };

describe('POST /api/retrograde: 200', () => {
  it('year: method, range and the five planets in the default order, each with a windows array', async () => {
    const res = await retro({ year: 2025 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.method).toBe('exact_station');
    expect(body.range.days).toBe(365);
    expect(body.planets.map((p: any) => p.name)).toEqual(NAMES);
    for (const p of body.planets) expect(Array.isArray(p.windows)).toBe(true);
    const mercury = body.planets[0].windows;
    expect(mercury).toHaveLength(3); // 2025: retrograde from 2025-03-15, 2025-07-18 and 2025-11-09 (the Swiss Ephemeris fixture's stations)
    for (const w of mercury) {
      expect(Object.keys(w).sort()).toEqual(['directStationUtc', 'durationDays', 'endsAfterRange', 'retrogradeStationUtc', 'startsBeforeRange']);
      expect(w.retrogradeStationUtc).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
      expect(w.directStationUtc).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
      expect(typeof w.durationDays).toBe('number');
    }
  });

  it('startDate and endDate (inclusive UTC days): range.days counts both ends', async () => {
    const body = (await (await retro({ startDate: '2024-02-28', endDate: '2024-03-01' })).json()) as any;
    expect(body.range.days).toBe(3); // 28 Feb, 29 Feb (leap day), 1 Mar
  });

  it('a leap year is 366 days', async () => {
    const body = (await (await retro({ year: 2024 })).json()) as any;
    expect(body.range.days).toBe(366);
  });

  it('no ayanamsa is needed or looked at (the result does not depend on it)', async () => {
    const plain = await (await retro({ year: 2025 })).json();
    const withIt = await retro({ year: 2025, ayanamsa: 'kp_new' });
    expect(withIt.status).toBe(200);
    expect(await withIt.json()).toEqual(plain);
  });

  it('planets: a subset in the order given, duplicates dropped', async () => {
    const body = (await (await retro({ year: 2025, planets: ['Saturn', 'Mercury', 'Saturn'] })).json()) as any;
    expect(body.planets.map((p: any) => p.name)).toEqual(['Saturn', 'Mercury']);
  });

  it('exactly 3660 days is allowed', async () => {
    const start = Date.UTC(2000, 0, 1);
    const end = new Date(start + 3659 * 86_400_000).toISOString().slice(0, 10);
    const res = await retro({ startDate: '2000-01-01', endDate: end, planets: ['Mars'] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).range.days).toBe(3660);
  });
});

describe('POST /api/retrograde: 400', () => {
  it('neither year nor a date range', async () => {
    await expect400(await retro({}));
    await expect400(await retro({ planets: ['Mars'] }));
  });
  it('year together with startDate/endDate (it is year XOR a range)', async () => {
    await expect400(await retro({ year: 2025, startDate: '2025-01-01', endDate: '2025-12-31' }));
    await expect400(await retro({ year: 2025, startDate: '2025-01-01' }));
  });
  it('only one of startDate, endDate', async () => {
    await expect400(await retro({ startDate: '2025-01-01' }));
    await expect400(await retro({ endDate: '2025-01-01' }));
  });
  it('an inverted range', async () => {
    await expect400(await retro({ startDate: '2025-06-01', endDate: '2025-05-31' }));
  });
  it('a range over the 3660-day cap (3661 days)', async () => {
    const start = Date.UTC(2000, 0, 1);
    const end = new Date(start + 3660 * 86_400_000).toISOString().slice(0, 10);
    await expect400(await retro({ startDate: '2000-01-01', endDate: end }), /3660|days|range/i);
  });
  it('years outside 1800-2200, a fractional or non-numeric year', async () => {
    await expect400(await retro({ year: 1799 }));
    await expect400(await retro({ year: 2201 }));
    await expect400(await retro({ year: 2025.5 }));
    await expect400(await retro({ year: 'abc' }));
    await expect400(await retro({ year: null }));
  });
  it('dates that are not YYYY-MM-DD calendar days', async () => {
    for (const bad of ['2025-02-30', '2025-13-01', '2025/01/01', '25-01-01', '2025-1-1', '', 'tomorrow', 20250101]) {
      await expect400(await retro({ startDate: bad, endDate: '2025-12-31' }));
    }
  });
  it('a body that is not a JSON object', async () => {
    await expect400(await jsonPost('/api/retrograde', null, 'not json'));
    await expect400(await jsonPost('/api/retrograde', [1, 2]));
    await expect400(await jsonPost('/api/retrograde', null, 'null'));
  });
  it.each([
    ['Sun', /sun/i],
    ['Moon', /moon/i],
    ['Rahu', /rahu/i],
    ['Ketu', /ketu/i],
    ['Uranus', /uranus/i],
    ['Neptune', /neptune/i],
    ['Pluto', /pluto/i],
  ])('excluded body %s is refused with a reason that names it', async (name, pattern) => {
    const message = await expect400(await retro({ year: 2025, planets: ['Mercury', name] }), pattern);
    expect(message.length).toBeGreaterThan(name.length + 10); // a reason, not just the name
  });
  it('the reasons are the KP-Qt ones: nodes always retrograde, Sun and Moon never, outer planets omitted', async () => {
    expect(await expect400(await retro({ year: 2025, planets: ['Rahu'] }))).toMatch(/always retrograde|node/i);
    expect(await expect400(await retro({ year: 2025, planets: ['Sun'] }))).toMatch(/never retrograde/i);
    expect(await expect400(await retro({ year: 2025, planets: ['Pluto'] }))).toMatch(/outer|not supported|omit/i);
  });
  it('an unknown name, an empty list, a non-array, a non-string entry', async () => {
    await expect400(await retro({ year: 2025, planets: ['Chiron'] }));
    await expect400(await retro({ year: 2025, planets: [] }));
    await expect400(await retro({ year: 2025, planets: 'Mercury' }));
    await expect400(await retro({ year: 2025, planets: [1] }));
  });
});

describe('POST /api/eclipses: 200', () => {
  it('shape: count, a sorted list, and the fields of one solar and one lunar eclipse', async () => {
    const res = await ecl({ startDate: '2025-03-01', endDate: '2025-03-31', utcOffsetHours: 8 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.count).toBe(2);
    expect(body.eclipses).toHaveLength(2);
    const [lunar, solar] = body.eclipses;
    expect(lunar).toMatchObject({ type: 'lunar', kind: 'total', label: 'Lunar Total' });
    expect(solar).toMatchObject({ type: 'solar', kind: 'partial', label: 'Solar Partial' });
    for (const e of body.eclipses) {
      expect(e.peakUtc).toMatch(/^2025-03-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(e.peakLocal).toMatch(/^2025-03-\d\dT\d\d:\d\d:\d\d\+08:00$/);
      expect(typeof e.julianDayUt).toBe('number');
      expect(e.sun).toBeUndefined(); // includePositions not asked
      expect(e.moon).toBeUndefined();
    }
    // peakLocal is the same instant 8 h later
    expect(Math.abs(Date.parse(solar.peakLocal) - Date.parse(solar.peakUtc))).toBeLessThanOrEqual(500);
  });

  it('a range with no eclipse: count 0 and an empty list', async () => {
    const body = (await (await ecl({ startDate: '2025-04-01', endDate: '2025-04-30', utcOffsetHours: 0 })).json()) as any;
    expect(body.count).toBe(0);
    expect(body.eclipses).toEqual([]);
  });

  it('central eclipses carry a greatest-eclipse point and an obscuration; total is 1; the point is NASA\'s within the measured tolerance', async () => {
    // [date, NASA lat (+N), NASA long (+E), kind]. NASA SE2001-2100 "Lat." and "Long." columns (whole degrees).
    const NASA: Array<[string, number, number, string]> = [
      ['2017-08-21', 37, -88, 'total'],
      ['2024-04-08', 25, -104, 'total'],
      ['2024-10-02', -22, -114, 'annular'],
      ['2021-06-10', 81, -67, 'annular'],
      ['2019-12-26', 1, 102, 'annular'],
    ];
    for (const [date, lat, lon, kind] of NASA) {
      const body = (await (await ecl({ startDate: date, endDate: date, kinds: ['solar'], utcOffsetHours: 0 })).json()) as any;
      expect(body.count).toBe(1);
      const e = body.eclipses[0];
      expect(e.kind).toBe(kind);
      expect(typeof e.obscuration).toBe('number');
      if (kind === 'total') expect(e.obscuration).toBeCloseTo(1, 9);
      else {
        expect(e.obscuration).toBeGreaterThan(0.85);
        expect(e.obscuration).toBeLessThan(1);
      }
      expect(Math.abs(e.latitude - lat), `${date} latitude ${e.latitude}`).toBeLessThanOrEqual(LATLON_TOL_DEG);
      let dLon = e.longitude - lon;
      dLon = ((dLon + 180) % 360 + 360) % 360 - 180;
      expect(Math.abs(dLon), `${date} longitude ${e.longitude}`).toBeLessThanOrEqual(LATLON_TOL_DEG);
    }
  });

  it('partial solar and all lunar eclipses have no latitude/longitude', async () => {
    const body = (await (await ecl({ startDate: '2025-03-01', endDate: '2025-03-31', utcOffsetHours: 0 })).json()) as any;
    for (const e of body.eclipses) {
      expect(e.latitude).toBeUndefined();
      expect(e.longitude).toBeUndefined();
    }
  });

  it('includePositions with an ayanamsa adds sun and moon with tropical and sidereal longitudes (0..360)', async () => {
    const body = (await (await ecl({ startDate: '2025-03-14', endDate: '2025-03-14', utcOffsetHours: 0, includePositions: true, ayanamsa: 'kp_new' })).json()) as any;
    const e = body.eclipses[0];
    for (const b of [e.sun, e.moon]) {
      expect(b.tropicalLongitude).toBeGreaterThanOrEqual(0);
      expect(b.tropicalLongitude).toBeLessThan(360);
      expect(b.siderealLongitude).toBeGreaterThanOrEqual(0);
      expect(b.siderealLongitude).toBeLessThan(360);
    }
  });

  it('ayanamsa is not needed without includePositions, and offsets at the limits are accepted', async () => {
    for (const utcOffsetHours of [-14, 14, 5.5, -3.75, 0]) {
      const res = await ecl({ startDate: '2025-03-01', endDate: '2025-03-31', utcOffsetHours });
      expect(res.status, String(utcOffsetHours)).toBe(200);
    }
  });

  it('exactly 25 years is allowed', async () => {
    const res = await ecl({ startDate: '2000-01-01', endDate: '2024-12-31', utcOffsetHours: 0, kinds: ['solar'] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).count).toBe(56); // NASA SE1901-2000 / SE2001-2100: 56 solar eclipses 2000-2024
  });
});

/**
 * Measured max |engine - NASA| over the five rows: 0.49 degrees (2024-10-02 longitude; latitudes within 0.29). NASA prints whole
 * degrees, so about 0.5 of this is the catalogue's own rounding. Pinned at 0.75 (measured plus 0.26).
 */
const LATLON_TOL_DEG = 0.75;

describe('POST /api/eclipses: 400', () => {
  const base = { startDate: '2025-01-01', endDate: '2025-12-31', utcOffsetHours: 0 };
  it('utcOffsetHours missing, not finite, not a number, or outside -14..14 (no silent UTC)', async () => {
    const { utcOffsetHours: _omit, ...without } = base;
    expect(await expect400(await ecl(without))).toMatch(/utcOffsetHours/);
    await expect400(await ecl({ ...base, utcOffsetHours: null }));
    await expect400(await ecl({ ...base, utcOffsetHours: 'abc' }));
    await expect400(await ecl({ ...base, utcOffsetHours: 14.01 }));
    await expect400(await ecl({ ...base, utcOffsetHours: -14.5 }));
    await expect400(await ecl({ ...base, utcOffsetHours: 15 }));
    await expect400(await jsonPost('/api/eclipses', null, '{"startDate":"2025-01-01","endDate":"2025-12-31","utcOffsetHours":1e999}'));
  });
  it('missing, malformed or inverted dates', async () => {
    await expect400(await ecl({ endDate: base.endDate, utcOffsetHours: 0 }));
    await expect400(await ecl({ startDate: base.startDate, utcOffsetHours: 0 }));
    await expect400(await ecl({ ...base, startDate: '2025-02-30' }));
    await expect400(await ecl({ ...base, endDate: '31/12/2025' }));
    await expect400(await ecl({ ...base, startDate: '2025-12-31', endDate: '2025-01-01' }));
  });
  it('a range over 25 years', async () => {
    await expect400(await ecl({ startDate: '2000-01-01', endDate: '2025-01-01', utcOffsetHours: 0 }), /25|years|range/i);
    await expect400(await ecl({ startDate: '1800-01-01', endDate: '2100-12-31', utcOffsetHours: 0 }));
  });
  it('years outside the supported 1800-2200', async () => {
    await expect400(await ecl({ startDate: '1799-01-01', endDate: '1800-12-31', utcOffsetHours: 0 }));
    await expect400(await ecl({ startDate: '2200-01-01', endDate: '2201-12-31', utcOffsetHours: 0 }));
  });
  it('kinds: an unknown kind, an empty list, a non-array', async () => {
    await expect400(await ecl({ ...base, kinds: ['planetary'] }));
    await expect400(await ecl({ ...base, kinds: [] }));
    await expect400(await ecl({ ...base, kinds: 'solar' }));
  });
  it('includePositions without an ayanamsa (no default, no fallback)', async () => {
    expect(await expect400(await ecl({ ...base, includePositions: true }))).toMatch(/ayanamsa/i);
  });
  it('includePositions with an unknown ayanamsa (never falls back to Lahiri or KP)', async () => {
    await expect400(await ecl({ ...base, includePositions: true, ayanamsa: 'not_an_ayanamsa' }), /ayanamsa/i);
    await expect400(await ecl({ ...base, includePositions: true, ayanamsa: 123 }));
  });
  it('includePositions that is not a boolean', async () => {
    await expect400(await ecl({ ...base, includePositions: 'yes', ayanamsa: 'kp_new' }));
  });
  it('a body that is not a JSON object', async () => {
    await expect400(await jsonPost('/api/eclipses', null, 'nope'));
    await expect400(await jsonPost('/api/eclipses', []));
  });
});

describe('methods, health and the walled garden', () => {
  it.each(['/api/retrograde', '/api/eclipses'])('GET %s is not served (404 or 405), PUT and DELETE neither', async (path) => {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await app.request(path, { method });
      expect([404, 405], `${method} ${path} -> ${res.status}`).toContain(res.status);
    }
  });

  it('/api/health lists both routes', async () => {
    const body = (await (await app.request('/api/health')).json()) as { endpoints: string[] };
    expect(body.endpoints.filter((e) => /\/api\/retrograde$/.test(e))).toEqual(['POST /api/retrograde']);
    expect(body.endpoints.filter((e) => /\/api\/eclipses$/.test(e))).toEqual(['POST /api/eclipses']);
  });

  it('neither path is public', () => {
    expect(isPublicPath('/api/retrograde')).toBe(false);
    expect(isPublicPath('/api/eclipses')).toBe(false);
    expect(isPublicPath('/api/retrograde/')).toBe(false);
    expect(isPublicPath('/api/eclipses/x')).toBe(false);
  });
});

// --- through the Worker entry (src/server.ts), the way test/auth-gate.test.ts does it -----------------------------------

const MIGRATION = readFileSync(fileURLToPath(new URL('../migrations/0001_better_auth.sql', import.meta.url).href), 'utf8');
const SECRET = 'test-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const ORIGIN = 'http://localhost';

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATION);
  const sent: Array<{ to: string; text: string }> = [];
  const env: ServerEnv = {
    DB: db,
    BETTER_AUTH_SECRET: SECRET,
    AUTH_EMAIL_FROM: 'KP-Web <login@example.test>',
    EMAIL: { send: async (m) => { sent.push(m as { to: string; text: string }); return { messageId: String(sent.length) }; } },
    ASSETS: { fetch: async (req: Request) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
  };
  return { env, sent };
}

let ip = 100;
const nextIp = () => `198.51.100.${(ip++ % 250) + 1}`;

function serverPost(env: ServerEnv, path: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': nextIp() };
  if (cookie) headers.cookie = cookie;
  return server.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env);
}

describe('walled garden through src/server.ts', () => {
  it('signed out: both routes answer 401 JSON and nothing is calculated', async () => {
    const { env } = makeEnv();
    for (const [path, body] of [
      ['/api/retrograde', { year: 2025 }],
      ['/api/eclipses', { startDate: '2025-01-01', endDate: '2025-12-31', utcOffsetHours: 0 }],
    ] as const) {
      const res = await serverPost(env, path, body);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual({ error: 'Sign in required.' });
    }
    // even a request that would be a 400 for a signed-in user is a 401 first
    expect((await serverPost(env, '/api/retrograde', {})).status).toBe(401);
    expect((await serverPost(env, '/api/eclipses', {})).status).toBe(401);
  });

  it('signed out: GET is also refused by the gate (401), not served', async () => {
    const { env } = makeEnv();
    for (const path of ['/api/retrograde', '/api/eclipses']) {
      const res = await server.request(path, { headers: { 'cf-connecting-ip': nextIp() } }, env);
      expect(res.status, path).toBe(401);
    }
  });

  it('signed in: both routes answer 200 with the same bodies as the app', async () => {
    const { env, sent } = makeEnv();
    const email = 'planets@example.test';
    const send = await serverPost(env, '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
    expect(send.status).toBe(200);
    const code = /\b(\d{6})\b/.exec(sent.filter((m) => m.to === email).at(-1)!.text)![1];
    const signedIn = await serverPost(env, '/api/auth/sign-in/email-otp', { email, otp: code });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

    const r = await serverPost(env, '/api/retrograde', { year: 2025, planets: ['Mercury'] }, cookie);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(await (await retro({ year: 2025, planets: ['Mercury'] })).json());

    const e = await serverPost(env, '/api/eclipses', { startDate: '2025-03-01', endDate: '2025-03-31', utcOffsetHours: 0 }, cookie);
    expect(e.status).toBe(200);
    expect(await e.json()).toEqual(await (await ecl({ startDate: '2025-03-01', endDate: '2025-03-31', utcOffsetHours: 0 })).json());
  });
});
