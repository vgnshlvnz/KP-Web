/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';
import { app as server, type ServerEnv } from '../src/server.js';
import { isPublicPath } from '../src/auth/gate.js';
import { AYANAMSA_MODES } from '../src/engine/ayanamsa-defs.js';

/**
 * POST /api/dasha/locate (work package `dasha-sookshma-locate`, #144, part of #143).
 * Contract is the issue's "API" section; patterns mirror `test/api.test.ts` (the Hono app) and
 * `test/auth-gate.test.ts` (the Worker entry with the walled garden). The numbers behind the lords
 * are checked against an independent exact oracle in `dasha-locate-reference.test.ts`, not here.
 *
 * Place rows (src/data/locations.ts): Malaysia | Kuala Lumpur 1096 (UTC+8 in 1992), UK | London 642
 * (Europe/London: gap 2026-03-29 01:00-02:00 local, overlap 2025-10-26 01:00-02:00 local).
 * Chart: KL 1992-03-11 06:14 +08:00 (audit.md Appendix A.1, the birth `api.test.ts` uses).
 */

const post = (path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const KL = 1096;
const LONDON = 642;
const BIRTH_COORDS = {
  year: 1992, month: 3, day: 11, hour: 6, minute: 14, second: 0,
  utcOffsetHours: 8, latitude: 3.139, longitude: 101.6869,
};
const BIRTH_LOC = { year: 1992, month: 3, day: 11, hour: 6, minute: 14, second: 0, locationId: KL };
const BIRTH_UTC_MS = Date.UTC(1992, 2, 10, 22, 14, 0);

/** A valid request by coordinates; `over` replaces top-level fields, `target` replaces the target. */
function byCoords(over: Record<string, unknown> = {}) {
  return {
    ayanamsa: 'kp_new',
    ...BIRTH_COORDS,
    target: { year: 2030, month: 6, day: 15, hour: 12, minute: 30, second: 15, utcOffsetHours: 8 },
    ...over,
  };
}
function byLocation(over: Record<string, unknown> = {}) {
  return {
    ayanamsa: 'kp_new',
    ...BIRTH_LOC,
    target: { year: 2030, month: 6, day: 15, hour: 12, minute: 30, second: 15 },
    ...over,
  };
}

const LORDS = ['Ketu', 'Venus', 'Sun', 'Moon', 'Mars', 'Rahu', 'Jupiter', 'Saturn', 'Mercury'];
const LEVELS = ['dasha', 'bhukti', 'antara', 'sookshma'] as const;
const MS_PER_UNIT = (365.2425 * 86_400_000) / 120 ** 3; // 18262.125 ms, exact in binary (146097/8)

describe('POST /api/dasha/locate: validation (every bad input is 400, never 422)', () => {
  it('400 without an ayanamsa, and with an unknown one (no default, no fallback)', async () => {
    const { ayanamsa: _a, ...none } = byCoords();
    void _a;
    expect((await post('/api/dasha/locate', none)).status).toBe(400);
    for (const bad of ['KP_OLD', 'Lahiri', '', 'kp-new', null, 7]) {
      expect((await post('/api/dasha/locate', byCoords({ ayanamsa: bad }))).status, String(bad)).toBe(400);
    }
  });

  it('400 on a non-JSON, array or null body', async () => {
    for (const raw of ['not json', '[]', 'null', '"x"']) {
      const res = await app.request('/api/dasha/locate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw,
      });
      expect(res.status, raw).toBe(400);
    }
  });

  it('400 when the target is missing, not an object, or lacks year, month or day', async () => {
    const { target: _t, ...noTarget } = byCoords();
    void _t;
    expect((await post('/api/dasha/locate', noTarget)).status).toBe(400);
    for (const target of [null, 5, 'x', []]) {
      expect((await post('/api/dasha/locate', byCoords({ target }))).status, JSON.stringify(target)).toBe(400);
    }
    for (const drop of ['year', 'month', 'day']) {
      const target: Record<string, unknown> = { year: 2030, month: 6, day: 15, utcOffsetHours: 8 };
      delete target[drop];
      expect((await post('/api/dasha/locate', byCoords({ target }))).status, drop).toBe(400);
    }
  });

  it('400 on a target that is not a calendar date or not a clock time', async () => {
    const cases: Array<Record<string, unknown>> = [
      { year: 2030, month: 13, day: 1 },
      { year: 2030, month: 0, day: 1 },
      { year: 2030, month: 2, day: 30 },
      { year: 2029, month: 2, day: 29 },
      { year: 2030, month: 6, day: 1.5 },
      { year: 2030.5, month: 6, day: 1 },
      { year: 2030, month: 6, day: 15, hour: 24 },
      { year: 2030, month: 6, day: 15, hour: -1 },
      { year: 2030, month: 6, day: 15, minute: 60 },
      { year: 2030, month: 6, day: 15, second: 60 },
      { year: 2030, month: 6, day: 15, hour: 'noon' },
    ];
    for (const c of cases) {
      const res = await post('/api/dasha/locate', byCoords({ target: { ...c, utcOffsetHours: 8 } }));
      expect(res.status, JSON.stringify(c)).toBe(400);
    }
  });

  it('accepts 29 February in a leap year', async () => {
    const res = await post('/api/dasha/locate', byCoords({ target: { year: 2032, month: 2, day: 29, utcOffsetHours: 8 } }));
    expect(res.status).toBe(200);
  });

  it('400 when the birth is given by coordinates and target.utcOffsetHours is missing (never copied from the birth)', async () => {
    const res = await post('/api/dasha/locate', byCoords({ target: { year: 2030, month: 6, day: 15 } }));
    expect(res.status).toBe(400);
  });

  it('400 when locationId and target.utcOffsetHours are both given', async () => {
    const res = await post(
      '/api/dasha/locate',
      byLocation({ target: { year: 2030, month: 6, day: 15, utcOffsetHours: 8 } })
    );
    expect(res.status).toBe(400);
  });

  it('400 when the birth sends locationId together with latitude, longitude or utcOffsetHours', async () => {
    for (const extra of [{ latitude: 3 }, { longitude: 101 }, { utcOffsetHours: 8 }]) {
      expect((await post('/api/dasha/locate', byLocation(extra))).status, JSON.stringify(extra)).toBe(400);
    }
  });

  it('400 on an unknown locationId, a missing birth field, and a birth that is no calendar date', async () => {
    expect((await post('/api/dasha/locate', byLocation({ locationId: 999999 }))).status).toBe(400);
    const { hour: _h, ...noHour } = byCoords();
    void _h;
    expect((await post('/api/dasha/locate', noHour)).status).toBe(400);
    expect((await post('/api/dasha/locate', byCoords({ month: 2, day: 30 }))).status).toBe(400);
    const { utcOffsetHours: _o, ...noOffset } = byCoords();
    void _o;
    expect((await post('/api/dasha/locate', noOffset)).status).toBe(400);
  });

  it('target.utcOffsetHours: +-24 is the limit (200), beyond it 400', async () => {
    for (const off of [24, -24, 5.5, -3.5, 0]) {
      const target = { year: 2030, month: 6, day: 15, utcOffsetHours: off };
      expect((await post('/api/dasha/locate', byCoords({ target }))).status, String(off)).toBe(200);
    }
    for (const off of [24.5, -24.5, 25, -100, 'abc']) {
      const target = { year: 2030, month: 6, day: 15, utcOffsetHours: off };
      expect((await post('/api/dasha/locate', byCoords({ target }))).status, String(off)).toBe(400);
    }
  });

  it('400 on a birth time inside a DST gap, and in an overlap unless ambiguousTime is given (as /api/calculate)', async () => {
    const gap = { ayanamsa: 'kp_new', locationId: LONDON, year: 2026, month: 3, day: 29, hour: 1, minute: 30, second: 0 };
    const target = { year: 2030, month: 6, day: 15 };
    expect((await post('/api/dasha/locate', { ...gap, target })).status).toBe(400);
    const overlap = { ayanamsa: 'kp_new', locationId: LONDON, year: 2025, month: 10, day: 26, hour: 1, minute: 30, second: 0 };
    expect((await post('/api/dasha/locate', { ...overlap, target })).status).toBe(400);
    const earlier = await post('/api/dasha/locate', { ...overlap, ambiguousTime: 'earlier', target });
    const later = await post('/api/dasha/locate', { ...overlap, ambiguousTime: 'later', target });
    expect(earlier.status).toBe(200);
    expect(later.status).toBe(200);
    // earlier = BST (+1), later = GMT (+0): the birth instants differ by one hour
    const e = (await earlier.json()) as any;
    const l = (await later.json()) as any;
    expect(Date.parse(l.birth.utc) - Date.parse(e.birth.utc)).toBe(3_600_000);
    expect((await post('/api/dasha/locate', { ...overlap, ambiguousTime: 'sometime', target })).status).toBe(400);
  });

  it('target DST: a local time in a gap is 400; an overlap is 400 until target.ambiguousTime picks one', async () => {
    const gap = { year: 2026, month: 3, day: 29, hour: 1, minute: 30 };
    const overlap = { year: 2025, month: 10, day: 26, hour: 1, minute: 30 };
    // the target's zone is the birth place's, so a London birth is needed to get a DST target (Kuala Lumpur has none)
    const london = { ayanamsa: 'kp_new', locationId: LONDON, year: 1992, month: 3, day: 11, hour: 6, minute: 14, second: 0 };
    expect((await post('/api/dasha/locate', { ...london, target: gap })).status).toBe(400);
    expect((await post('/api/dasha/locate', { ...london, target: overlap })).status).toBe(400);
    const earlier = (await (await post('/api/dasha/locate', { ...london, target: { ...overlap, ambiguousTime: 'earlier' } })).json()) as any;
    const later = (await (await post('/api/dasha/locate', { ...london, target: { ...overlap, ambiguousTime: 'later' } })).json()) as any;
    expect(earlier.target.utcOffsetHours).toBe(1);
    expect(later.target.utcOffsetHours).toBe(0);
    expect(Date.parse(later.target.utc) - Date.parse(earlier.target.utc)).toBe(3_600_000);
    // The same London birth, a target at midnight on the gap and overlap dates (no default hour trouble): fine
    for (const day of [{ year: 2026, month: 3, day: 29 }, { year: 2025, month: 10, day: 26 }]) {
      expect((await post('/api/dasha/locate', { ...london, target: day })).status).toBe(200);
    }
  });

  it('with locationId the target offset is the zone offset at the TARGET date, not at birth', async () => {
    const london = { ayanamsa: 'kp_new', locationId: LONDON, year: 1992, month: 1, day: 15, hour: 12, minute: 0, second: 0 };
    const winter = (await (await post('/api/dasha/locate', { ...london, target: { year: 2030, month: 1, day: 15, hour: 12 } })).json()) as any;
    const summer = (await (await post('/api/dasha/locate', { ...london, target: { year: 2030, month: 7, day: 15, hour: 12 } })).json()) as any;
    expect(winter.target.utcOffsetHours).toBe(0);
    expect(summer.target.utcOffsetHours).toBe(1);
    expect(winter.target.utc).toBe('2030-01-15T12:00:00.000Z');
    expect(summer.target.utc).toBe('2030-07-15T11:00:00.000Z');
    expect(winter.target.offsetSource).toBe(summer.target.offsetSource);
    expect(winter.target.offsetSource).not.toBe('request');
  });
});

describe('POST /api/dasha/locate: success shape', () => {
  it('returns the documented fields for a birth by coordinates', async () => {
    const res = await post('/api/dasha/locate', byCoords());
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.ayanamsa).toBe('kp_new');
    expect(Date.parse(json.birth.utc)).toBe(BIRTH_UTC_MS);
    expect(json.birth.location ?? null).toBeNull();
    expect(typeof json.moonSiderealLongitude).toBe('number');
    expect(json.moonSiderealLongitude).toBeGreaterThanOrEqual(0);
    expect(json.moonSiderealLongitude).toBeLessThan(360);
    expect(typeof json.birthStar).toBe('string');
    expect(Date.parse(json.target.utc)).toBe(Date.UTC(2030, 5, 15, 4, 30, 15));
    expect(json.target.utcOffsetHours).toBe(8);
    expect(json.target.offsetSource).toBe('request');
    expect(json.status).toBe('running');
    expect(json.beforeBirth).toBe(false);
    expect(json.sequence.yearDays).toBe(365.2425);
    expect(Array.isArray(json.warnings)).toBe(true);
    expect(json.current).not.toBeNull();
    expect(json.periods).not.toBeNull();
    for (const level of LEVELS) {
      expect(LORDS).toContain(json.current[level]);
      expect(json.periods[level].lord).toBe(json.current[level]);
      expect(Number.isNaN(Date.parse(json.periods[level].startUtc))).toBe(false);
      expect(Number.isNaN(Date.parse(json.periods[level].endUtc))).toBe(false);
    }
    expect(Object.keys(json.periods).sort()).toEqual([...LEVELS].sort());
  });

  it('echoes the resolved place for a birth by locationId, with the offset at birth', async () => {
    const json = (await (await post('/api/dasha/locate', byLocation())).json()) as any;
    expect(json.birth.location.id).toBe(KL);
    expect(json.birth.location.utcOffsetHours).toBe(8);
    expect(Date.parse(json.birth.utc)).toBe(BIRTH_UTC_MS);
    expect(json.target.offsetSource).not.toBe('request');
    expect(json.target.utcOffsetHours).toBe(8); // KL in 2030
  });

  it('birthStar and moonSiderealLongitude equal /api/calculate for the same birth and ayanamsa', async () => {
    for (const ayanamsa of AYANAMSA_MODES.filter((m) => m !== 'nil')) {
      const calc = (await (await post('/api/calculate', { ayanamsa, ...BIRTH_COORDS })).json()) as any;
      const moon = calc.planetPositions.find((p: any) => p.name === 'Moon');
      const loc = (await (await post('/api/dasha/locate', byCoords({ ayanamsa }))).json()) as any;
      expect(loc.ayanamsa).toBe(ayanamsa);
      expect(loc.birthStar, ayanamsa).toBe(calc.dashaBalance.birthStar);
      expect(loc.moonSiderealLongitude, ayanamsa).toBe(moon.siderealLongitude);
    }
  });

  it('the windows nest, contain the target, and have the lengths the lord years give', async () => {
    const json = (await (await post('/api/dasha/locate', byCoords())).json()) as any;
    const t = Date.parse(json.target.utc);
    let outer: { s: number; e: number } | null = null;
    const years = { Ketu: 7, Venus: 20, Sun: 6, Moon: 10, Mars: 7, Rahu: 18, Jupiter: 16, Saturn: 19, Mercury: 17 } as Record<string, number>;
    let product = 1;
    let depth = 0;
    for (const level of LEVELS) {
      const p = json.periods[level];
      const s = Date.parse(p.startUtc);
      const e = Date.parse(p.endUtc);
      expect(s, level).toBeLessThanOrEqual(t);
      expect(e, level).toBeGreaterThan(t); // half-open [start, end)
      if (outer) {
        expect(s, level).toBeGreaterThanOrEqual(outer.s);
        expect(e, level).toBeLessThanOrEqual(outer.e);
      }
      outer = { s, e };
      depth += 1;
      product *= years[p.lord];
      // length in ms = product * 120^(4-depth) units * 18262.125 ms; both ends are whole ms, so allow 1 ms
      const expected = product * 120 ** (4 - depth) * MS_PER_UNIT;
      expect(Math.abs(e - s - expected), level).toBeLessThanOrEqual(1);
    }
    // the sookshma window of the running periods is not longer than its antara
    expect(product).toBeGreaterThan(0);
  });

  it('the sequence spans 120 x 365.2425 days and the target is inside it', async () => {
    const json = (await (await post('/api/dasha/locate', byCoords())).json()) as any;
    const s = Date.parse(json.sequence.startUtc);
    const e = Date.parse(json.sequence.endUtc);
    expect(Math.abs(e - s - 120 * 365.2425 * 86_400_000)).toBeLessThanOrEqual(1);
    const t = Date.parse(json.target.utc);
    expect(t).toBeGreaterThanOrEqual(s);
    expect(t).toBeLessThan(e);
    // the first dasha window starts at or before birth (the balance dasha is the tail of a full one)
    expect(s).toBeLessThanOrEqual(BIRTH_UTC_MS);
  });

  it('a target with only a date is local 00:00 (hour, minute and second default to 0)', async () => {
    const json = (await (await post('/api/dasha/locate', byCoords({ target: { year: 2030, month: 6, day: 15, utcOffsetHours: 8 } }))).json()) as any;
    expect(Date.parse(json.target.utc)).toBe(Date.UTC(2030, 5, 14, 16, 0, 0));
    const same = (await (await post('/api/dasha/locate', byCoords({ target: { year: 2030, month: 6, day: 15, hour: 0, minute: 0, second: 0, utcOffsetHours: 8 } }))).json()) as any;
    expect(same.current).toEqual(json.current);
    expect(same.target.utc).toBe(json.target.utc);
  });

  it('a target before birth is answered from the virtual start of the sequence, with beforeBirth true', async () => {
    const json = (await (await post('/api/dasha/locate', byCoords({ target: { year: 1992, month: 3, day: 11, utcOffsetHours: 8 } }))).json()) as any;
    expect(json.target.utc).toBe('1992-03-10T16:00:00.000Z');
    expect(json.beforeBirth).toBe(true);
    expect(json.status).toBe('running');
    expect(json.current).not.toBeNull();
    const after = (await (await post('/api/dasha/locate', byCoords({ target: { year: 1992, month: 3, day: 11, hour: 8, utcOffsetHours: 8 } }))).json()) as any;
    expect(after.beforeBirth).toBe(false);
    // the birth instant itself is not "before birth"
    const at = (await (await post('/api/dasha/locate', byCoords({ target: { year: 1992, month: 3, day: 11, hour: 6, minute: 14, utcOffsetHours: 8 } }))).json()) as any;
    expect(at.beforeBirth).toBe(false);
  });

  it('a target past the 120-year sequence is 200 with no period (status after_sequence)', async () => {
    const json = (await (await post('/api/dasha/locate', byCoords({ target: { year: 2200, month: 1, day: 1, utcOffsetHours: 8 } }))).json()) as any;
    expect(json.status).toBe('after_sequence');
    expect(json.current).toBeNull();
    expect(json.periods).toBeNull();
  });

  it('the first instant after the sequence is after_sequence, one millisecond before it is running', async () => {
    const base = (await (await post('/api/dasha/locate', byCoords())).json()) as any;
    const end = Date.parse(base.sequence.endUtc);
    const start = Date.parse(base.sequence.startUtc);
    // end is the first instant of the next cycle: [start, end)
    const at = (utcMs: number) => {
      // express the instant with target offset 0 (coordinates path), seconds resolution only: pick whole seconds near the edge
      const d = new Date(utcMs);
      return post('/api/dasha/locate', byCoords({
        target: {
          year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
          hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), utcOffsetHours: 0,
        },
      }));
    };
    // whole-second instants straddling the end: the last whole second inside, and the first whole second at/after
    const lastInside = Math.floor((end - 1) / 1000) * 1000;
    const firstOutside = Math.ceil(end / 1000) * 1000;
    const inside = (await (await at(lastInside)).json()) as any;
    const outside = (await (await at(firstOutside)).json()) as any;
    expect(inside.status).toBe('running');
    expect(outside.status).toBe('after_sequence');
    expect(outside.current).toBeNull();
    // and the start edge
    const firstInside = Math.ceil(start / 1000) * 1000;
    const beforeStart = Math.floor((start - 1) / 1000) * 1000;
    expect(((await (await at(firstInside)).json()) as any).status).toBe('running');
    const pre = (await (await at(beforeStart)).json()) as any;
    expect(pre.status).toBe('before_sequence');
    expect(pre.current).toBeNull();
  });

  it('warnings carry code near_period_boundary only', async () => {
    const json = (await (await post('/api/dasha/locate', byCoords())).json()) as any;
    for (const w of json.warnings) expect(w.code).toBe('near_period_boundary');
  });
});

describe('POST /api/dasha/locate: the route is signed-in only (Worker entry, walled garden)', () => {
  it('isPublicPath is false for the route', () => {
    expect(isPublicPath('/api/dasha/locate')).toBe(false);
    expect(isPublicPath('/api/dasha/locate/')).toBe(false);
  });

  const MIGRATION = readFileSync(
    fileURLToPath(new URL('../migrations/0001_better_auth.sql', import.meta.url).href),
    'utf8'
  );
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
      EMAIL: { send: async (m) => { sent.push(m as unknown as Sent); return { messageId: String(sent.length) }; } },
      ASSETS: { fetch: async (req: Request) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
    };
    return { env, sent };
  }

  let ip = 100;
  const nextIp = () => `198.51.100.${(ip += 1) % 250}`;
  const postServer = (env: ServerEnv, path: string, body: unknown, cookie?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': nextIp() };
    if (cookie) headers.cookie = cookie;
    return server.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env);
  };

  it('401 JSON without a session, 200 with one; /api/health lists the route and stays public', async () => {
    const { env, sent } = makeEnv();
    const body = byLocation();

    const anon = await postServer(env, '/api/dasha/locate', body);
    expect(anon.status).toBe(401);
    expect(await anon.json()).toEqual({ error: 'Sign in required.' });

    const email = 'locate@example.test';
    expect((await postServer(env, '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
    const code = /\b(\d{6})\b/.exec(sent.filter((m) => m.to === email).at(-1)!.text)![1];
    const login = await postServer(env, '/api/auth/sign-in/email-otp', { email, otp: code });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

    const signedIn = await postServer(env, '/api/dasha/locate', body, cookie);
    expect(signedIn.status).toBe(200);
    const json = (await signedIn.json()) as any;
    expect(json.status).toBe('running');
    expect(json.birth.location.id).toBe(KL);

    // a bad request through the Worker entry is still 400 (not swallowed into a redirect or 401) once signed in
    const bad = await postServer(env, '/api/dasha/locate', { ...body, ayanamsa: undefined }, cookie);
    expect(bad.status).toBe(400);

    const health = await server.request('/api/health', { headers: { 'cf-connecting-ip': nextIp() } }, env);
    expect(health.status).toBe(200);
    expect(((await health.json()) as any).endpoints).toContain('POST /api/dasha/locate');
  });

  it('GET /api/health on the Hono app lists the route', async () => {
    const json = (await (await app.request('/api/health')).json()) as any;
    expect(json.endpoints).toContain('POST /api/dasha/locate');
  });
});
