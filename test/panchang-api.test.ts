/// <reference types="node" />
/**
 * POST /api/panchang (work package `panchang-rise-set`, #145). The engine is tested in `panchang.test.ts` and
 * `panchang-reference.test.ts`; this file is the route: validation, the offset at local noon, DST refusals, the
 * polar answer, health, and the walled garden (401 signed out, 200 signed in).
 *
 * Expected sunrise and element values come from `test/fixtures/panchang-oracle.json` (pyswisseph 2.10.03, generator
 * `test/fixtures/panchang-oracle.py`), with the tolerances pinned in `panchang-reference.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';
import worker, { app as server, type ServerEnv } from '../src/server.js';
import { isPublicPath } from '../src/auth/gate.js';
import { DAY_LORDS } from '../src/engine/ruling-planets.js';

const ORACLE = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/panchang-oracle.json', import.meta.url).href), 'utf8'));
const oracleCase = (id: string): any => ORACLE.cases.find((c: any) => c.id === id);

// Pinned in panchang-reference.test.ts: sunrise below 45 degrees latitude 4 s; element boundaries 12 s.
const SUNRISE_TOL_S = 4;
const BOUNDARY_TOL_S = 12;
const secs = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b)) / 1000;

const KUALA_LUMPUR = 1096; // src/data/locations.ts, Asia/Kuala_Lumpur
const CHENNAI = 919; // Asia/Kolkata
const NEW_YORK = 1398; // America/New_York
const MANILA = 1188; // Asia/Manila: 31 Dec 1844 does not exist (the zone moved across the date line)
const ALASKA = 1368; // America/Anchorage: 19 Oct 1867 happens twice

const post = (body: unknown, path = '/api/panchang') =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const json = async (res: Response): Promise<any> => res.json();

const KL_1992 = { ayanamsa: 'kp_new', locationId: KUALA_LUMPUR, year: 1992, month: 3, day: 11 };
const CHENNAI_2026 = { ayanamsa: 'kp_old', locationId: CHENNAI, year: 2026, month: 12, day: 7 };

describe('POST /api/panchang: samples', () => {
  it('Kuala Lumpur 11 Mar 1992 by locationId: the offset of the day (+8:00; Malaysia moved from +7:30 on 1 Jan 1982), the weekday, sunrise and the elements of the oracle', async () => {
    const res = await post(KL_1992);
    expect(res.status).toBe(200);
    const r = await json(res);
    const o = oracleCase('kl-1992-03-11');

    expect(r.date).toBe('1992-03-11');
    expect(r.utcOffsetHours).toBe(8);
    expect(r.weekday).toBe(3);
    expect(r.weekdayName).toBe('Wednesday');
    expect(r.dayLord).toBe(DAY_LORDS[3]);
    expect(r.ayanamsa).toBe('kp_new');
    expect(r.sunriseDefinition).toBe('upper_limb_refraction');
    expect(r.sunriseStatus).toBe('ok');
    expect(secs(r.sunriseUtc, o.sunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    expect(secs(r.sunsetUtc, o.sunsetUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    expect(secs(r.nextSunriseUtc, o.nextSunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    expect(r.location).toMatchObject({ id: KUALA_LUMPUR });

    for (const el of ['tithi', 'karana', 'nakshatra', 'yoga'] as const) {
      const exp = o.items.kp_new[el];
      expect(r[el].map((x: any) => x.index), el).toEqual(exp.map((x: any) => x.index));
      r[el].forEach((x: any, i: number) => {
        expect(secs(x.startUtc, exp[i].startUtc), `${el} ${i} start`).toBeLessThanOrEqual(BOUNDARY_TOL_S);
        expect(secs(x.endUtc, exp[i].endUtc), `${el} ${i} end`).toBeLessThanOrEqual(BOUNDARY_TOL_S);
        expect(x.startsBeforeSunrise).toBe(exp[i].startsBeforeSunrise);
        expect(typeof x.name).toBe('string');
      });
    }
    // Paksha on tithi items, pada on nakshatra items.
    for (const t of r.tithi) expect(t.paksha).toBe(t.index < 15 ? 'shukla' : 'krishna');
    for (const n of r.nakshatra) expect([1, 2, 3, 4]).toContain(n.pada);
    expect(Array.isArray(r.warnings)).toBe(true);
  });

  it('the offset is the historical one: Kuala Lumpur 15 Jun 1975 is +7:30, and sunrise follows the oracle', async () => {
    const r = await json(await post({ ...KL_1992, year: 1975, month: 6, day: 15 }));
    const o = oracleCase('kl-1975-06-15');
    expect(r.utcOffsetHours).toBe(7.5);
    expect(secs(r.sunriseUtc, o.sunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    for (const el of ['tithi', 'karana', 'nakshatra', 'yoga'] as const) {
      expect(r[el].map((x: any) => x.index), el).toEqual(o.items.kp_new[el].map((x: any) => x.index));
    }
  });

  it('Chennai 7 Dec 2026 by locationId: +5:30, a Monday, sunrise and the elements of the oracle', async () => {
    const res = await post(CHENNAI_2026);
    expect(res.status).toBe(200);
    const r = await json(res);
    const o = oracleCase('chennai-2026-12-07');
    expect(r.utcOffsetHours).toBe(5.5);
    expect(r.weekdayName).toBe('Monday');
    expect(r.dayLord).toBe(DAY_LORDS[1]);
    expect(secs(r.sunriseUtc, o.sunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    for (const el of ['tithi', 'karana', 'nakshatra', 'yoga'] as const) {
      expect(r[el].map((x: any) => x.index), el).toEqual(o.items.kp_old[el].map((x: any) => x.index));
    }
  });

  it('coordinates with utcOffsetHours give the same panchang as locationId, without a `location` field', async () => {
    const byId = await json(await post(CHENNAI_2026));
    const { locationId: _unused, ...rest } = CHENNAI_2026;
    const byCoords = await json(
      await post({ ...rest, latitude: byId.location.latitude, longitude: byId.location.longitude, utcOffsetHours: 5.5 })
    );
    expect(byCoords.location).toBeUndefined();
    const { location: _loc, ...idPart } = byId;
    expect(byCoords).toEqual(idPart);
  });

  it('the response has the documented fields, items carry {index, name, startUtc, endUtc, startsBeforeSunrise}', async () => {
    const r = await json(await post(KL_1992));
    expect(Object.keys(r).sort()).toEqual(
      [
        'date', 'weekday', 'weekdayName', 'dayLord', 'ayanamsa', 'sunriseUtc', 'sunsetUtc', 'nextSunriseUtc',
        'sunriseDefinition', 'sunriseStatus', 'utcOffsetHours', 'location', 'tithi', 'nakshatra', 'yoga', 'karana', 'warnings',
      ].sort()
    );
    expect(Object.keys(r.yoga[0]).sort()).toEqual(['endUtc', 'index', 'name', 'startUtc', 'startsBeforeSunrise']);
    expect(Object.keys(r.tithi[0]).sort()).toEqual(['endUtc', 'index', 'name', 'paksha', 'startUtc', 'startsBeforeSunrise']);
    expect(Object.keys(r.nakshatra[0]).sort()).toEqual(['endUtc', 'index', 'name', 'pada', 'startUtc', 'startsBeforeSunrise']);
  });

  it('a boundary within a minute of sunrise gives a near_boundary warning through the route (Kuala Lumpur 18 Jun 2027)', async () => {
    const r = await json(await post({ ayanamsa: 'kp_new', latitude: 3.139, longitude: 101.6869, utcOffsetHours: 8, year: 2027, month: 6, day: 18 }));
    expect(r.warnings.some((w: any) => w.code === 'near_boundary')).toBe(true);
  });

  it('the offset in force at local noon is used: New York on the two DST-change days of 2024 (-4 h after the spring change, -5 h after the autumn one)', async () => {
    const spring = await json(await post({ ayanamsa: 'kp_new', locationId: NEW_YORK, year: 2024, month: 3, day: 10 }));
    const autumn = await json(await post({ ayanamsa: 'kp_new', locationId: NEW_YORK, year: 2024, month: 11, day: 3 }));
    expect(spring.utcOffsetHours).toBe(-4);
    expect(autumn.utcOffsetHours).toBe(-5);
    expect(secs(spring.sunriseUtc, oracleCase('nyc-2024-03-10').sunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    expect(secs(autumn.sunriseUtc, oracleCase('nyc-2024-11-03').sunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
  });

  it('the leap day exists and 1 January works', async () => {
    const leap = await json(await post({ ...KL_1992, year: 2024, month: 2, day: 29 }));
    expect(leap.date).toBe('2024-02-29');
    expect(leap.weekdayName).toBe('Thursday');
    const ny = await json(await post({ ...KL_1992, year: 2027, month: 1, day: 1 }));
    expect(ny.date).toBe('2027-01-01');
    expect(ny.weekdayName).toBe('Friday');
  });
});

describe('POST /api/panchang: polar days', () => {
  const tromso = (year: number, month: number, day: number, offset: number) => ({
    ayanamsa: 'kp_new', latitude: 69.6492, longitude: 18.9553, utcOffsetHours: offset, year, month, day,
  });

  it('midsummer and midwinter at 69.65 N: 200, the status, null instants, empty lists, no day lord, a no_sunrise warning (TODO(#29 Q8))', async () => {
    for (const [body, status] of [[tromso(2023, 6, 21, 2), 'no_sunrise_polar_day'], [tromso(2023, 12, 21, 1), 'no_sunrise_polar_night']] as const) {
      const res = await post(body);
      expect(res.status, status).toBe(200);
      const r = await json(res);
      expect(r.sunriseStatus).toBe(status);
      expect([r.sunriseUtc, r.sunsetUtc, r.nextSunriseUtc]).toEqual([null, null, null]);
      expect([r.tithi, r.nakshatra, r.yoga, r.karana]).toEqual([[], [], [], []]);
      expect(r.dayLord).toBeNull();
      expect(r.warnings.map((w: any) => w.code)).toContain('no_sunrise');
      // Never a substitute 06:00.
      expect(JSON.stringify(r)).not.toMatch(/T0[0-9]:00:00/);
    }
  });

  it('a polar day still needs an ayanamsa', async () => {
    const { ayanamsa: _a, ...noAyanamsa } = tromso(2023, 6, 21, 2);
    expect((await post(noAyanamsa)).status).toBe(400);
  });
});

describe('POST /api/panchang: 400s', () => {
  const errorOf = async (body: unknown): Promise<string> => {
    const res = await post(body);
    expect(res.status, JSON.stringify(body)).toBe(400);
    return String((await json(res)).error);
  };

  it('a missing ayanamsa is 400 and the message names it (no default, no Lahiri)', async () => {
    const { ayanamsa: _a, ...rest } = KL_1992;
    expect(await errorOf(rest)).toContain('ayanamsa');
  });

  it('an unknown or malformed ayanamsa is 400', async () => {
    for (const ayanamsa of ['lahri', 'KP_NEW', 'true_lahiri', '', 5, null, true, {}]) {
      await errorOf({ ...KL_1992, ayanamsa });
    }
  });

  it('every supported ayanamsa id is accepted', async () => {
    for (const ayanamsa of ['kp_straight_line_adjusted', 'kp_straight_line', 'kp_ayanamsa', 'kp_old', 'kp_new', 'lahiri', 'raman', 'fagan_bradley', 'yukteshwar', 'jn_bhasin', 'usha_shashi', 'nil']) {
      const res = await post({ ...KL_1992, ayanamsa });
      expect(res.status, ayanamsa).toBe(200);
      expect((await json(res)).ayanamsa).toBe(ayanamsa);
    }
  }, 30_000);

  it('locationId together with coordinates or an offset is 400', async () => {
    for (const extra of [{ latitude: 3.1 }, { longitude: 101.7 }, { utcOffsetHours: 8 }, { latitude: 3.1, longitude: 101.7, utcOffsetHours: 8 }]) {
      expect(await errorOf({ ...KL_1992, ...extra })).toContain('locationId');
    }
  });

  it('an unknown or malformed locationId is 400', async () => {
    for (const locationId of [0, 99999, -1, 1.5, '1096', null, true]) await errorOf({ ...KL_1992, locationId });
  });

  it('coordinates without utcOffsetHours are 400 (no silent UTC), as is no place at all', async () => {
    const { locationId: _l, ...rest } = KL_1992;
    expect(await errorOf({ ...rest, latitude: 3.139, longitude: 101.687 })).toContain('utcOffsetHours');
    await errorOf(rest);
    await errorOf({ ...rest, latitude: 91, longitude: 0, utcOffsetHours: 0 });
    await errorOf({ ...rest, latitude: 0, longitude: 181, utcOffsetHours: 0 });
    await errorOf({ ...rest, latitude: 0, longitude: 0, utcOffsetHours: 25 });
  });

  it('a supplied hour, minute or second is 400 (the panchang is for a whole date)', async () => {
    for (const k of ['hour', 'minute', 'second']) {
      expect(await errorOf({ ...KL_1992, [k]: 6 })).toContain(k);
      await errorOf({ ...KL_1992, [k]: 0 });
    }
  });

  it('a date that is not a date is 400', async () => {
    await errorOf({ ...KL_1992, year: 2023, month: 2, day: 29 });
    await errorOf({ ...KL_1992, month: 13 });
    await errorOf({ ...KL_1992, month: 0 });
    await errorOf({ ...KL_1992, day: 0 });
    await errorOf({ ...KL_1992, day: 32 });
    await errorOf({ ...KL_1992, day: 1.5 });
    await errorOf({ ...KL_1992, day: undefined });
    await errorOf({ ...KL_1992, month: null });
  });

  it('a body that is not a JSON object is 400', async () => {
    for (const body of ['not json', '[]', 'null', '12']) {
      const res = await app.request('/api/panchang', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      expect(res.status, body).toBe(400);
    }
  });

  it('a local noon that does not exist (DST gap or a skipped day) is 400: Manila 31 Dec 1844', async () => {
    const msg = await errorOf({ ayanamsa: 'kp_new', locationId: MANILA, year: 1844, month: 12, day: 31 });
    expect(msg).toContain('does not exist');
  });

  it('a local noon that occurs twice (DST overlap) is 400 without ambiguousTime; "earlier" and "later" give the two offsets; anything else is 400', async () => {
    const base = { ayanamsa: 'kp_new', locationId: ALASKA, year: 1867, month: 10, day: 19 };
    expect(await errorOf(base)).toContain('twice');
    const earlier = await json(await post({ ...base, ambiguousTime: 'earlier' }));
    const later = await json(await post({ ...base, ambiguousTime: 'later' }));
    expect(earlier.utcOffsetHours).toBeCloseTo(14.0067, 3);
    expect(later.utcOffsetHours).toBeCloseTo(-9.9933, 3); // UTC-9:59:36, local mean time
    expect(earlier.sunriseUtc).not.toBe(later.sunriseUtc);
    await errorOf({ ...base, ambiguousTime: 'middle' });
  });
});

describe('POST /api/panchang: health and the walled garden', () => {
  it('GET /api/health lists the route', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(JSON.stringify(body)).toContain('POST /api/panchang');
  });

  it('isPublicPath: /api/panchang is not public (signed-in only), nor is any path under it', () => {
    expect(isPublicPath('/api/panchang')).toBe(false);
    expect(isPublicPath('/api/panchang/')).toBe(false);
    expect(isPublicPath('/api/panchang?x=1')).toBe(false);
  });

  // ---- the Worker entry, as in auth-gate.test.ts (in-memory SQLite with the committed migration, fake bindings) ----
  const MIGRATION = readFileSync(fileURLToPath(new URL('../migrations/0001_better_auth.sql', import.meta.url).href), 'utf8');
  const SECRET = 'test-secret-0123456789abcdefghijklmnopqrstuvwxyz';
  const ORIGIN = 'http://localhost';
  interface Sent { to: string; text: string }

  function makeEnv() {
    const db = new DatabaseSync(':memory:');
    db.exec(MIGRATION);
    const sent: Sent[] = [];
    const env: ServerEnv = {
      DB: db,
      BETTER_AUTH_SECRET: SECRET,
      AUTH_EMAIL_FROM: 'KP-Web <login@example.test>',
      EMAIL: { send: async (m) => { sent.push(m as Sent); return { messageId: String(sent.length) }; } },
      ASSETS: { fetch: async (req: Request) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
    };
    return { env, sent };
  }

  let ip = 0;
  const post2 = (env: ServerEnv, path: string, body: unknown, cookie?: string) => {
    ip += 1;
    const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': `203.0.113.${ip % 250}` };
    if (cookie) headers.cookie = cookie;
    return server.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env);
  };
  const cookiesFrom = (res: Response): string => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  it('signed out: 401 JSON "Sign in required."; signed in (email code): 200 with the panchang', async () => {
    const { env, sent } = makeEnv();
    const signedOut = await post2(env, '/api/panchang', KL_1992);
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toEqual({ error: 'Sign in required.' });

    const email = 'panchang@example.test';
    expect((await post2(env, '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
    const code = /\b(\d{6})\b/.exec(sent.filter((m) => m.to === email).at(-1)!.text)![1];
    const signIn = await post2(env, '/api/auth/sign-in/email-otp', { email, otp: code });
    expect(signIn.status).toBe(200);
    const cookie = cookiesFrom(signIn);

    const res = await post2(env, '/api/panchang', KL_1992, cookie);
    expect(res.status).toBe(200);
    const r = (await res.json()) as any;
    expect(r.date).toBe('1992-03-11');
    expect(secs(r.sunriseUtc, oracleCase('kl-1992-03-11').sunriseUtc)).toBeLessThanOrEqual(SUNRISE_TOL_S);
    // The gate does not weaken the 400s.
    expect((await post2(env, '/api/panchang', { ...KL_1992, ayanamsa: undefined }, cookie)).status).toBe(400);
  }, 30_000);

  it('the Worker default export exists (the gate is in front of every /api route)', () => {
    expect(typeof worker.fetch).toBe('function');
  });
});
