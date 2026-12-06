/// <reference types="node" />
/**
 * POST /api/lagna-transit and POST /api/transition-info (work package `lagna-transit`, #148, part of #143):
 * the HTTP contract. Contract is the issue's "API" section; patterns mirror `test/dasha-locate-api.test.ts` (the Hono
 * app) and `test/auth-gate.test.ts` (the Worker entry with the walled garden). The numbers behind the rows are
 * checked against independent oracles in `lagna-transit-reference.test.ts` and `transition-info-reference.test.ts`.
 *
 * Place rows (src/data/locations.ts): Malaysia | Kuala Lumpur 1096 (UTC+8), United Kingdom 642 (Europe/London,
 * gap 2026-03-29 01:00-02:00 local), Lebanon | Beirut 1067 (Asia/Beirut, 2026-03-29 00:00 -> 01:00).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';
import { app as server, type ServerEnv } from '../src/server.js';
import { isPublicPath } from '../src/auth/gate.js';
import { AYANAMSA_MODES } from '../src/engine/ayanamsa-defs.js';

const post = (path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const toMs = (v: unknown): number => (typeof v === 'number' ? v : Date.parse(String(v)));

const KL = 1096;
const COORDS = { latitude: 3.1667, longitude: 101.7, utcOffsetHours: 8 };

/** A valid lagna request by coordinates; `over` replaces fields. */
const lagnaBody = (over: Record<string, unknown> = {}) => ({
  year: 2026, month: 11, day: 21, ayanamsa: 'kp_new', ...COORDS, ...over,
});
/** A valid transition request by coordinates. */
const transitionBody = (over: Record<string, unknown> = {}) => ({
  year: 2026, month: 11, day: 21, hour: 12, minute: 50, second: 52,
  ayanamsa: 'kp_new', body: 'Moon', durationSeconds: 900, ...COORDS, ...over,
});
const without = (o: Record<string, unknown>, ...keys: string[]) => {
  const c = { ...o };
  for (const k of keys) delete c[k];
  return c;
};

const BAD_AYANAMSA = ['KP_OLD', 'Lahiri', '', 'kp-new', ' kp_new', null, 7, ['kp_new']];

describe('POST /api/lagna-transit: success shape', () => {
  it('200 with the documented fields, sorted, millisecond-rounded, one local civil day', async () => {
    const res = await post('/api/lagna-transit', lagnaBody({ ayanamsa: 'fagan_bradley' }));
    expect(res.status).toBe(200);
    const j = (await res.json()) as any;
    expect(Object.keys(j).sort()).toEqual(expect.arrayContaining(['ayanamsa', 'date', 'dayEndUtc', 'dayStartUtc', 'signs', 'stars', 'warnings']));
    expect(j.ayanamsa).toBe('fagan_bradley');
    expect(j.date).toBeDefined();
    expect(toMs(j.dayStartUtc)).toBe(Date.UTC(2026, 10, 21) - 8 * 3_600_000);
    expect(toMs(j.dayEndUtc) - toMs(j.dayStartUtc)).toBe(86_400_000);
    expect(j.signs).toHaveLength(12);
    expect(j.stars).toHaveLength(27);
    expect(j.warnings).toEqual([]);
    expect(j.location).toBeUndefined(); // coordinates were sent, not a locationId
    for (const rows of [j.signs, j.stars]) {
      for (const e of rows) {
        expect(Object.keys(e).sort()).toEqual(expect.arrayContaining(['index', 'localMs', 'localTime', 'lord', 'name', 'utc']));
        expect(Number.isInteger(e.index)).toBe(true);
        expect(typeof e.name).toBe('string');
        expect(typeof e.lord).toBe('string');
        expect(Number.isInteger(e.localMs)).toBe(true); // millisecond-rounded
        expect(Number.isInteger(toMs(e.utc))).toBe(true);
        expect(e.localTime).toMatch(/^\d\d:\d\d:\d\d\.\d\d\d$/);
        expect(toMs(e.utc) - toMs(j.dayStartUtc)).toBe(e.localMs);
        expect(e.localMs).toBeGreaterThanOrEqual(0);
        expect(e.localMs).toBeLessThan(86_400_000);
      }
      for (let i = 1; i < rows.length; i++) expect(rows[i].localMs).toBeGreaterThan(rows[i - 1].localMs);
    }
    // sign names and lords
    expect(j.signs.map((e: any) => e.name)).toContain('Leo');
    expect(j.signs.find((e: any) => e.name === 'Leo').lord).toBe('Sun');
    expect(j.stars.find((e: any) => e.index === 0).name).toMatch(/Ashwini|Aswini/i);
  });

  it('by locationId: the place is resolved and returned as `location`; same roots as the coordinates it stands for', async () => {
    const res = await post('/api/lagna-transit', { year: 2026, month: 11, day: 21, ayanamsa: 'kp_new', locationId: KL });
    expect(res.status).toBe(200);
    const j = (await res.json()) as any;
    expect(j.location).toBeDefined();
    expect(j.location.id).toBe(KL);
    expect(toMs(j.dayStartUtc)).toBe(Date.UTC(2026, 10, 21) - 8 * 3_600_000); // Asia/Kuala_Lumpur, +8
    expect(j.signs.length).toBeGreaterThanOrEqual(12);
  });

  it('every ayanamsa is accepted and echoed', async () => {
    for (const mode of AYANAMSA_MODES) {
      const res = await post('/api/lagna-transit', lagnaBody({ ayanamsa: mode }));
      expect(res.status, mode).toBe(200);
      expect(((await res.json()) as any).ayanamsa).toBe(mode);
    }
  });

  it('hour, minute and second in the body do not move the day: the route always works from local midnight', async () => {
    const plain = (await (await post('/api/lagna-transit', lagnaBody())).json()) as any;
    const withClock = (await (await post('/api/lagna-transit', lagnaBody({ hour: 15, minute: 30, second: 7 }))).json()) as any;
    expect(withClock.dayStartUtc).toBe(plain.dayStartUtc);
    expect(withClock.signs).toEqual(plain.signs);
    expect(withClock.stars).toEqual(plain.stars);
  });
});

describe('POST /api/lagna-transit: validation (every bad input is 400)', () => {
  it('400 without an ayanamsa, and with an unknown one (no default, no fallback)', async () => {
    expect((await post('/api/lagna-transit', without(lagnaBody(), 'ayanamsa'))).status).toBe(400);
    for (const bad of BAD_AYANAMSA) {
      expect((await post('/api/lagna-transit', lagnaBody({ ayanamsa: bad }))).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('400 on a non-JSON, array or null body', async () => {
    for (const raw of ['not json', '[]', 'null', '"x"']) {
      const res = await app.request('/api/lagna-transit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
      expect(res.status, raw).toBe(400);
    }
  });

  it('400 on locationId together with coordinates, on an unknown or non-integer locationId, and on a missing place', async () => {
    const withLoc = { year: 2026, month: 11, day: 21, ayanamsa: 'kp_new' };
    expect((await post('/api/lagna-transit', { ...withLoc, locationId: KL, latitude: 3.1 })).status).toBe(400);
    expect((await post('/api/lagna-transit', { ...withLoc, locationId: KL, utcOffsetHours: 8 })).status).toBe(400);
    expect((await post('/api/lagna-transit', { ...withLoc, locationId: KL, ...COORDS })).status).toBe(400);
    expect((await post('/api/lagna-transit', { ...withLoc, locationId: 999_999 })).status).toBe(400);
    expect((await post('/api/lagna-transit', { ...withLoc, locationId: '1096' })).status).toBe(400);
    expect((await post('/api/lagna-transit', { ...withLoc, locationId: 1.5 })).status).toBe(400);
    expect((await post('/api/lagna-transit', withLoc)).status).toBe(400);
    expect((await post('/api/lagna-transit', without(lagnaBody(), 'utcOffsetHours'))).status).toBe(400); // never silently UTC
    expect((await post('/api/lagna-transit', without(lagnaBody(), 'latitude'))).status).toBe(400);
    expect((await post('/api/lagna-transit', lagnaBody({ latitude: 91 }))).status).toBe(400);
    expect((await post('/api/lagna-transit', lagnaBody({ longitude: 181 }))).status).toBe(400);
  });

  it('400 on a date that is not a calendar date', async () => {
    const cases: Array<Record<string, unknown>> = [
      { month: 13 }, { month: 0 }, { month: 2, day: 30 }, { year: 2029, month: 2, day: 29 }, { day: 1.5 }, { year: 2026.5 },
      { day: 'x' }, { year: null },
    ];
    for (const c of cases) {
      expect((await post('/api/lagna-transit', lagnaBody(c))).status, JSON.stringify(c)).toBe(400);
    }
    expect((await post('/api/lagna-transit', lagnaBody({ year: 2028, month: 2, day: 29 }))).status).toBe(200);
  });

  it('400 on a day whose UTC offset changes (DST transition) and on a nonexistent local midnight; the days around work', async () => {
    const dst = await post('/api/lagna-transit', { year: 2026, month: 3, day: 29, locationId: 642, ayanamsa: 'kp_new' });
    expect(dst.status).toBe(400);
    expect(typeof ((await dst.json()) as any).error).toBe('string');
    expect((await post('/api/lagna-transit', { year: 2026, month: 3, day: 29, locationId: 1067, ayanamsa: 'kp_new' })).status).toBe(400);
    expect((await post('/api/lagna-transit', { year: 2026, month: 10, day: 25, locationId: 642, ayanamsa: 'kp_new' })).status).toBe(400); // 25 h day
    expect((await post('/api/lagna-transit', { year: 2026, month: 3, day: 28, locationId: 642, ayanamsa: 'kp_new' })).status).toBe(200);
    expect((await post('/api/lagna-transit', { year: 2026, month: 3, day: 30, locationId: 642, ayanamsa: 'kp_new' })).status).toBe(200);
  });

  it('a polar latitude is a 200 with a polar_fallback warning (Porphyry fallback, as the chart), not an error', async () => {
    const res = await post('/api/lagna-transit', lagnaBody({ latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1 }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).warnings.map((w: any) => w.code)).toContain('polar_fallback');
  });
});

describe('POST /api/transition-info: success shape', () => {
  it('200 with the documented fields; the first row is the state at the window start', async () => {
    const res = await post('/api/transition-info', transitionBody({ ayanamsa: 'kp_straight_line_adjusted' }));
    expect(res.status).toBe(200);
    const j = (await res.json()) as any;
    expect(Object.keys(j).sort()).toEqual(expect.arrayContaining(['ayanamsa', 'body', 'endUtc', 'levels', 'rows', 'startUtc', 'warnings']));
    expect(j.body).toBe('Moon');
    expect(j.ayanamsa).toBe('kp_straight_line_adjusted');
    expect(j.levels).toBeDefined();
    expect(toMs(j.startUtc)).toBe(Date.UTC(2026, 10, 21, 12, 50, 52) - 8 * 3_600_000);
    expect(toMs(j.endUtc) - toMs(j.startUtc)).toBe(900_000);
    expect(j.warnings).toEqual([]);
    expect(j.location).toBeUndefined();
    expect(j.rows.length).toBeGreaterThan(10);
    expect(toMs(j.rows[0].utc)).toBe(toMs(j.startUtc));
    expect(j.rows[0].time).toBe('12:50:52');
    expect(j.rows[0].dayOffset).toBe(0);
    for (const row of j.rows) {
      expect(Object.keys(row).sort()).toEqual(
        ['dayOffset', 'signLord', 'starLord', 'subLord', 'subSubLord', 'subSubSubLord', 'time', 'utc'].sort()
      );
      expect(row.time).toMatch(/^\d\d:\d\d:\d\d$/);
      expect(Number.isInteger(toMs(row.utc))).toBe(true); // exact to the millisecond
      for (const k of ['signLord', 'starLord', 'subLord', 'subSubLord', 'subSubSubLord']) {
        expect(['Ketu', 'Venus', 'Sun', 'Moon', 'Mars', 'Rahu', 'Jupiter', 'Saturn', 'Mercury']).toContain(row[k]);
      }
    }
    for (let i = 1; i < j.rows.length; i++) expect(toMs(j.rows[i].utc)).toBeGreaterThanOrEqual(toMs(j.rows[i - 1].utc));
  });

  it('includeSsss adds the sixth lord to every row and more rows; false or omitted does not', async () => {
    const five = (await (await post('/api/transition-info', transitionBody({ durationSeconds: 120 }))).json()) as any;
    const six = (await (await post('/api/transition-info', transitionBody({ durationSeconds: 120, includeSsss: true }))).json()) as any;
    const off = (await (await post('/api/transition-info', transitionBody({ durationSeconds: 120, includeSsss: false }))).json()) as any;
    expect(five.rows[0].subSubSubSubLord).toBeUndefined();
    expect(off.rows).toEqual(five.rows);
    expect(six.rows.length).toBeGreaterThan(five.rows.length);
    for (const row of six.rows) expect(typeof row.subSubSubSubLord).toBe('string');
    expect(six.levels).not.toEqual(five.levels);
  });

  it('every body is accepted for 60 s, and the row after midnight carries dayOffset 1', async () => {
    for (const body of ['Asc', 'Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn', 'Rahu', 'Ketu']) {
      const res = await post('/api/transition-info', transitionBody({ body, durationSeconds: 60 }));
      expect(res.status, body).toBe(200);
      expect(((await res.json()) as any).body).toBe(body);
    }
    const j = (await (await post('/api/transition-info', transitionBody({ hour: 23, minute: 50, second: 0, durationSeconds: 1200 }))).json()) as any;
    expect(j.rows.some((r: any) => r.dayOffset === 1)).toBe(true);
    expect(j.rows[0].dayOffset).toBe(0);
    for (const r of j.rows.filter((x: any) => x.dayOffset === 1)) expect(r.time < '00:11:00').toBe(true);
  });

  it('by locationId: `location` is returned and the window start uses the offset in force at the start', async () => {
    const res = await post('/api/transition-info', {
      year: 2026, month: 11, day: 21, hour: 12, minute: 50, second: 52, ayanamsa: 'kp_new', body: 'Moon', durationSeconds: 60, locationId: KL,
    });
    expect(res.status).toBe(200);
    const j = (await res.json()) as any;
    expect(j.location.id).toBe(KL);
    expect(toMs(j.startUtc)).toBe(Date.UTC(2026, 10, 21, 4, 50, 52));
  });

  it('a day that is only 23 h long is fine for a short window inside it, and a gap start is 400', async () => {
    const ok = await post('/api/transition-info', {
      year: 2026, month: 3, day: 29, hour: 12, minute: 0, second: 0, ayanamsa: 'kp_new', body: 'Moon', durationSeconds: 300, locationId: 642,
    });
    expect(ok.status).toBe(200);
    const gap = await post('/api/transition-info', {
      year: 2026, month: 3, day: 29, hour: 1, minute: 30, second: 0, ayanamsa: 'kp_new', body: 'Moon', durationSeconds: 300, locationId: 642,
    });
    expect(gap.status).toBe(400);
  });

  it('polar: the Asc table at Tromso is 200 with a polar_fallback warning', async () => {
    const res = await post('/api/transition-info', transitionBody({ body: 'Asc', latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1 }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).warnings.map((w: any) => w.code)).toContain('polar_fallback');
  });
});

describe('POST /api/transition-info: validation (every bad input is 400)', () => {
  it('400 without an ayanamsa, and with an unknown one (no default, no fallback)', async () => {
    expect((await post('/api/transition-info', without(transitionBody(), 'ayanamsa'))).status).toBe(400);
    for (const bad of BAD_AYANAMSA) {
      expect((await post('/api/transition-info', transitionBody({ ayanamsa: bad }))).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('400 on a non-JSON, array or null body', async () => {
    for (const raw of ['not json', '[]', 'null', '"x"']) {
      const res = await app.request('/api/transition-info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
      expect(res.status, raw).toBe(400);
    }
  });

  it('400 on a missing, unknown or wrongly typed body', async () => {
    expect((await post('/api/transition-info', without(transitionBody(), 'body'))).status).toBe(400);
    for (const bad of ['Pluto', 'Uranus', 'Neptune', '', 'moon', 'Ascendant', null, 5, ['Moon']]) {
      expect((await post('/api/transition-info', transitionBody({ body: bad }))).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('400 unless durationSeconds is an integer from 1 to 86400', async () => {
    expect((await post('/api/transition-info', without(transitionBody(), 'durationSeconds'))).status).toBe(400);
    for (const bad of [0, -1, 86_401, 1.5, 1e9, null, 'long', [], NaN]) {
      expect((await post('/api/transition-info', transitionBody({ durationSeconds: bad }))).status, JSON.stringify(bad)).toBe(400);
    }
    for (const good of [1, 86_400]) {
      const res = await post('/api/transition-info', transitionBody({ durationSeconds: good, body: 'Saturn' }));
      expect(res.status, String(good)).toBe(200);
    }
  });

  it('400 on locationId together with coordinates, an unknown locationId, a missing place or offset', async () => {
    const loc = { year: 2026, month: 11, day: 21, hour: 12, minute: 0, second: 0, ayanamsa: 'kp_new', body: 'Moon', durationSeconds: 60 };
    expect((await post('/api/transition-info', { ...loc, locationId: KL, latitude: 3.1 })).status).toBe(400);
    expect((await post('/api/transition-info', { ...loc, locationId: KL, ...COORDS })).status).toBe(400);
    expect((await post('/api/transition-info', { ...loc, locationId: 999_999 })).status).toBe(400);
    expect((await post('/api/transition-info', loc)).status).toBe(400);
    expect((await post('/api/transition-info', without(transitionBody(), 'utcOffsetHours'))).status).toBe(400);
    expect((await post('/api/transition-info', { ...loc, locationId: KL })).status).toBe(200);
  });

  it('400 on a start that is not a calendar date or not a clock time', async () => {
    const cases: Array<Record<string, unknown>> = [
      { month: 13 }, { month: 2, day: 30 }, { hour: 24 }, { hour: -1 }, { minute: 60 }, { second: 60 }, { hour: 'noon' }, { year: 2026.5 },
    ];
    for (const c of cases) {
      expect((await post('/api/transition-info', transitionBody(c))).status, JSON.stringify(c)).toBe(400);
    }
    expect((await post('/api/transition-info', without(transitionBody(), 'hour'))).status).toBe(400);
  });

  it('400 when the table would pass 2000 rows, telling the caller to shorten the window or lower the depth; no partial table', async () => {
    const asc = await post('/api/transition-info', transitionBody({ body: 'Asc', hour: 0, minute: 0, second: 0, durationSeconds: 86_400 }));
    expect(asc.status).toBe(400);
    const j = (await asc.json()) as any;
    expect(typeof j.error).toBe('string');
    expect(j.error).toMatch(/2000/);
    expect(j.error).toMatch(/shorten|shorter|lower|depth/i);
    expect(j.rows).toBeUndefined();
    const moon6 = await post('/api/transition-info', transitionBody({ body: 'Moon', hour: 0, minute: 0, second: 0, durationSeconds: 86_400, includeSsss: true }));
    expect(moon6.status).toBe(400);
    const fits = await post('/api/transition-info', transitionBody({ body: 'Asc', hour: 0, minute: 0, second: 0, durationSeconds: 3600 }));
    expect(fits.status).toBe(200);
    expect(((await fits.json()) as any).rows.length).toBeLessThanOrEqual(2000);
  }, 60_000);
});

describe('both routes are signed-in only (Worker entry, walled garden)', () => {
  it('isPublicPath is false for both routes (with and without a trailing slash)', () => {
    for (const path of ['/api/lagna-transit', '/api/lagna-transit/', '/api/transition-info', '/api/transition-info/']) {
      expect(isPublicPath(path), path).toBe(false);
    }
  });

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
      EMAIL: { send: async (m) => { sent.push(m as unknown as Sent); return { messageId: String(sent.length) }; } },
      ASSETS: { fetch: async (req: Request) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
    };
    return { env, sent };
  }

  let ip = 150;
  const nextIp = () => `198.51.100.${(ip += 1) % 250}`;
  const postServer = (env: ServerEnv, path: string, body: unknown, cookie?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': nextIp() };
    if (cookie) headers.cookie = cookie;
    return server.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env);
  };

  it('401 JSON without a session, 200 with one, 400 stays 400; /api/health lists both routes and stays public', async () => {
    const { env, sent } = makeEnv();
    for (const [path, body] of [['/api/lagna-transit', lagnaBody()], ['/api/transition-info', transitionBody()]] as const) {
      const anon = await postServer(env, path, body);
      expect(anon.status, path).toBe(401);
      expect(await anon.json()).toEqual({ error: 'Sign in required.' });
    }

    const email = 'transit@example.test';
    expect((await postServer(env, '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
    const code = /\b(\d{6})\b/.exec(sent.filter((m) => m.to === email).at(-1)!.text)![1];
    const login = await postServer(env, '/api/auth/sign-in/email-otp', { email, otp: code });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

    const lagna = await postServer(env, '/api/lagna-transit', lagnaBody(), cookie);
    expect(lagna.status).toBe(200);
    expect(((await lagna.json()) as any).signs.length).toBeGreaterThanOrEqual(12);
    const transition = await postServer(env, '/api/transition-info', transitionBody({ durationSeconds: 60 }), cookie);
    expect(transition.status).toBe(200);
    expect(((await transition.json()) as any).rows.length).toBeGreaterThanOrEqual(1);

    // a bad request through the Worker entry is still 400 (not swallowed into a redirect or 401) once signed in
    expect((await postServer(env, '/api/lagna-transit', without(lagnaBody(), 'ayanamsa'), cookie)).status).toBe(400);
    expect((await postServer(env, '/api/transition-info', transitionBody({ durationSeconds: 0 }), cookie)).status).toBe(400);

    const health = await server.request('/api/health', { headers: { 'cf-connecting-ip': nextIp() } }, env);
    expect(health.status).toBe(200);
    const endpoints = ((await health.json()) as any).endpoints as string[];
    expect(endpoints).toContain('POST /api/lagna-transit');
    expect(endpoints).toContain('POST /api/transition-info');
  });

  it('GET /api/health on the Hono app lists both routes', async () => {
    const json = (await (await app.request('/api/health')).json()) as any;
    expect(json.endpoints).toContain('POST /api/lagna-transit');
    expect(json.endpoints).toContain('POST /api/transition-info');
  });
});
