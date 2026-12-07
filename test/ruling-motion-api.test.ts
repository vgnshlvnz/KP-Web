/// <reference types="node" />
/**
 * `POST /api/ruling-planets` and `POST /api/ruling-planets/motion`: gate, request validation, response contract
 * (package rulings-motion-live, #147, tracking #143).
 *
 * Gate: the Worker entry (`src/server.ts`) on an in-memory SQLite database with the committed migration, the same harness as
 * `test/auth-gate.test.ts:80-86` (signed-out `/api/*` is 401 `{ error: 'Sign in required.' }`). Everything else goes straight to
 * the Hono app, as `test/api.test.ts` does.
 *
 * Reference values: KL 1992-03-11 06:14 +08:00 (docs/build-fix/audit.md Appendix A.1, day lord Mars before the 07:21 sunrise,
 * #36). `rulingPlanets` is compared with `calculateChart(...).rulingPlanets` at the same instant (the existing engine, tested
 * against Swiss Ephemeris in `chart-reference.test.ts`), never with the new module.
 *
 * Not tested here, because the spec in #147 does not pin a trigger: the 400 for "offset change under a fixed offset" and the
 * shape of a Moon-only motion request at a polar latitude. Both are listed on the Done comment.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';
import { app as server, type ServerEnv } from '../src/server.js';
import { isPublicPath } from '../src/auth/gate.js';
import { calculateChart } from '../src/engine/index.js';

const NOW_PATH = '/api/ruling-planets';
const MOTION_PATH = '/api/ruling-planets/motion';

// ---------------------------------------------------------------------------
// Harness (same shape as test/auth-gate.test.ts)
// ---------------------------------------------------------------------------

const MIGRATION = readFileSync(fileURLToPath(new URL('../migrations/0001_better_auth.sql', import.meta.url).href), 'utf8');
const SECRET = 'test-secret-0123456789abcdefghijklmnopqrstuvwxyz';
const ORIGIN = 'http://localhost';

interface Sent { to: string; from: string; subject: string; text: string }

function makeEnv(overrides: Partial<ServerEnv> = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(MIGRATION);
  const sent: Sent[] = [];
  const env: ServerEnv = {
    DB: db,
    BETTER_AUTH_SECRET: SECRET,
    AUTH_EMAIL_FROM: 'KP-Web <login@example.test>',
    EMAIL: { send: async (m) => { sent.push(m as Sent); return { messageId: String(sent.length) }; } },
    ASSETS: { fetch: async (req: Request) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
    ...overrides,
  };
  return { env, db, sent };
}

let ip = 0;
function nextIp() { ip += 1; return `198.51.100.${ip % 250}`; }

function serverPost(env: ServerEnv, path: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: ORIGIN, 'cf-connecting-ip': nextIp() };
  if (cookie) headers.cookie = cookie;
  return server.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env);
}

function cookiesFrom(res: Response): string {
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

async function signIn(env: ServerEnv, sent: Sent[], email: string): Promise<string> {
  const send = await serverPost(env, '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
  expect(send.status).toBe(200);
  const code = /\b(\d{6})\b/.exec(sent.filter((m) => m.to === email).at(-1)!.text)![1];
  const res = await serverPost(env, '/api/auth/sign-in/email-otp', { email, otp: code });
  expect(res.status).toBe(200);
  return cookiesFrom(res);
}

const post = async (path: string, body: unknown) => {
  const res = await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { res, status: res.status, json: (await res.json()) as any };
};

// ---------------------------------------------------------------------------
// Fixed inputs
// ---------------------------------------------------------------------------

const KL = { latitude: 3.139, longitude: 101.6869, utcOffsetHours: 8 };
const NOW_BODY = { ayanamsa: 'kp_old', ...KL, at: '1992-03-11T06:14:00+08:00' };
const MOTION_CHANGES = {
  ayanamsa: 'kp_old', ...KL, start: '1992-03-11T06:00:00+08:00', end: '1992-03-11T08:00:00+08:00', mode: 'changes',
};
const MOTION_STEPS = {
  ayanamsa: 'kp_old', ...KL, start: '1992-03-11T06:00:00+08:00', end: '1992-03-11T07:00:00+08:00', mode: 'steps', stepSeconds: 600,
};
const KL_ID = 1096; // Malaysia | Kuala Lumpur, Asia/Kuala_Lumpur
const NYC_ID = 1398; // USA | New York, America/New_York

// The two decisions still open (#23, #24): `ENGINE_CONFIG` in src/index.ts:85-95. Asserting the literal echo documents it.
const CONFIG = { rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord', nodeAgentRuleSet: 'none' };

afterEach(() => { vi.useRealTimers(); });

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

describe('walled garden', () => {
  it('both routes need a login: isPublicPath is false', () => {
    for (const p of [NOW_PATH, MOTION_PATH, NOW_PATH + '/', MOTION_PATH + '/']) expect(isPublicPath(p), p).toBe(false);
  });

  it('signed out: 401 JSON from the Worker entry, and the handler is never reached', async () => {
    const { env } = makeEnv();
    for (const [path, body] of [[NOW_PATH, NOW_BODY], [MOTION_PATH, MOTION_CHANGES]] as const) {
      const res = await serverPost(env, path, body);
      expect(res.status, path).toBe(401);
      expect(await res.json(), path).toEqual({ error: 'Sign in required.' });
    }
  });

  it('signed in: 200 on both, with the explicit ayanamsa the request carried', async () => {
    const { env, sent } = makeEnv();
    const cookie = await signIn(env, sent, 'rp-reader@example.test');
    const now = await serverPost(env, NOW_PATH, NOW_BODY, cookie);
    expect(now.status).toBe(200);
    expect(((await now.json()) as any).ayanamsa).toBe('kp_old');
    const motion = await serverPost(env, MOTION_PATH, MOTION_CHANGES, cookie);
    expect(motion.status).toBe(200);
    expect(((await motion.json()) as any).ayanamsa).toBe('kp_old');
  });
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

describe('GET /api/health', () => {
  it('lists both routes', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    const endpoints = ((await res.json()) as { endpoints: string[] }).endpoints.map((e) => e.replace(/\s+/g, ' '));
    expect(endpoints).toContain('POST /api/ruling-planets');
    expect(endpoints).toContain('POST /api/ruling-planets/motion');
  });
});

// ---------------------------------------------------------------------------
// POST /api/ruling-planets
// ---------------------------------------------------------------------------

function chartAtKl(at: string, ayanamsa = 'kp_old') {
  const ms = Date.parse(at);
  const d = new Date(ms + 8 * 3600000);
  return calculateChart({
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(), utcOffsetHours: 8, latitude: KL.latitude, longitude: KL.longitude,
  }, { ayanamsa, ...CONFIG } as never);
}

describe(`POST ${NOW_PATH}`, () => {
  it('returns the documented shape for an explicit instant, and rulingPlanets deep-equals calculateChart at that instant', async () => {
    const { status, json } = await post(NOW_PATH, NOW_BODY);
    expect(status).toBe(200);
    expect(json.instantSource).toBe('request');
    expect(json.instantUtc).toBe('1992-03-10T22:14:00.000Z');
    expect(json.utcOffsetHours).toBe(8);
    expect(json.localTime).toEqual(expect.stringContaining('1992-03-11'));
    expect(json.ayanamsa).toBe('kp_old');
    expect(json.config).toEqual(CONFIG);
    expect(json.location).toBeUndefined();
    expect(Array.isArray(json.warnings)).toBe(true);
    for (const b of ['lagna', 'moon']) {
      expect(Object.keys(json[b]).sort()).toEqual(['longitudeDeg', 'signLord', 'starLord', 'subLord', 'subSubLord']);
    }
    const chart = chartAtKl('1992-03-10T22:14:00Z');
    expect(json.rulingPlanets).toEqual(chart.rulingPlanets);
    // The day lord is Mars, not the civil weekday Wednesday's Mercury: before the 07:21 sunrise (#36).
    expect(json.rulingPlanets.dayLord).toBe('Mars');
    // Lagna/Moon lords and longitudes are the chart's own (1e-9 degree parity).
    const moon = chart.planetPositions.find((p) => p.name === 'Moon')!;
    expect(Math.abs(json.moon.longitudeDeg - moon.siderealLongitude)).toBeLessThan(1e-9);
    expect(Math.abs(json.lagna.longitudeDeg - chart.ascendant)).toBeLessThan(1e-9);
    expect([json.moon.signLord, json.moon.starLord, json.moon.subLord, json.moon.subSubLord]).toEqual([moon.signLord, moon.starLord, moon.subLord, moon.subSubLord]);
    expect(json.lagna.signLord).toBe(chart.cusps[0].signLord);
    expect(json.lagna.starLord).toBe(chart.cusps[0].starLord);
    expect(json.lagna.subLord).toBe(chart.cusps[0].subLord);
    expect(json.lagna.subSubLord).toBe(chart.cusps[0].subSubLord);
  });

  it('without `at` it uses the server clock (vi.setSystemTime), and says so', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-21T03:00:00.000Z'));
    const { status, json } = await post(NOW_PATH, { ayanamsa: 'kp_new', ...KL });
    expect(status).toBe(200);
    expect(json.instantSource).toBe('server_clock');
    expect(json.instantUtc).toBe('2026-11-21T03:00:00.000Z');
    expect(json.localTime).toMatch(/2026-11-21[T ]11:00:00/);
    const chart = chartAtKl('2026-11-21T03:00:00Z', 'kp_new');
    expect(json.rulingPlanets).toEqual(chart.rulingPlanets);
    // A later clock reading gives a later instant: the route does not cache the clock.
    vi.setSystemTime(new Date('2026-11-21T03:00:07.000Z'));
    expect((await post(NOW_PATH, { ayanamsa: 'kp_new', ...KL })).json.instantUtc).toBe('2026-11-21T03:00:07.000Z');
  });

  it('`at` may carry any explicit offset: +08:00 and Z name the same instant', async () => {
    const a = await post(NOW_PATH, { ...NOW_BODY, at: '1992-03-11T06:14:00+08:00' });
    const b = await post(NOW_PATH, { ...NOW_BODY, at: '1992-03-10T22:14:00Z' });
    expect(a.json.instantUtc).toBe(b.json.instantUtc);
    expect(a.json.lagna).toEqual(b.json.lagna);
  });

  it('with locationId the offset is the IANA offset at that UTC instant (New York: -5 in January, -4 in July)', async () => {
    const winter = await post(NOW_PATH, { ayanamsa: 'kp_new', locationId: NYC_ID, at: '2026-01-15T12:00:00Z' });
    const summer = await post(NOW_PATH, { ayanamsa: 'kp_new', locationId: NYC_ID, at: '2026-07-15T12:00:00Z' });
    expect(winter.status).toBe(200);
    expect(summer.status).toBe(200);
    expect(winter.json.utcOffsetHours).toBe(-5);
    expect(summer.json.utcOffsetHours).toBe(-4);
    expect(winter.json.location).toMatchObject({ id: NYC_ID, timezone: 'America/New_York' });
    expect(winter.json.localTime).toMatch(/2026-01-15[T ]07:00:00/);
    expect(summer.json.localTime).toMatch(/2026-07-15[T ]08:00:00/);
  });

  it('the spring-forward and fall-back days of 2026 take the offset in force at the instant (America/New_York)', async () => {
    const cases: Array<[string, number]> = [
      ['2026-03-08T06:59:59Z', -5], // 01:59:59 EST
      ['2026-03-08T07:00:00Z', -4], // 03:00:00 EDT
      ['2026-11-01T05:59:59Z', -4], // 01:59:59 EDT
      ['2026-11-01T06:00:00Z', -5], // 01:00:00 EST
    ];
    for (const [at, offset] of cases) {
      const { status, json } = await post(NOW_PATH, { ayanamsa: 'kp_new', locationId: NYC_ID, at });
      expect(status, at).toBe(200);
      expect(json.utcOffsetHours, at).toBe(offset);
    }
  });

  it('polar latitude (Tromso, Dec 2026): 200 with no day lord, a no_sunrise warning and a 4-entry list, never a made-up 06:00 sunrise', async () => {
    const { status, json } = await post(NOW_PATH, { ayanamsa: 'kp_old', latitude: 69.6492, longitude: 18.9553, utcOffsetHours: 1, at: '2026-12-21T11:00:00Z' });
    expect(status).toBe(200);
    expect(json.rulingPlanets.dayLord).toBeNull();
    expect(json.rulingPlanets.sunriseUtc).toBeNull();
    expect(json.rulingPlanets.sunriseStatus).toBe('no_sunrise_polar_night');
    expect(json.rulingPlanets.rulingPlanetsList).toHaveLength(4);
    expect(json.warnings.map((w: { code: string }) => w.code)).toContain('no_sunrise');
  });

  it('answers with Cache-Control: no-store', async () => {
    expect((await post(NOW_PATH, NOW_BODY)).res.headers.get('cache-control')).toBe('no-store');
  });

  it('request fields rulingPlanetSet and nodeAgentRuleSet (owner decisions #23, #24) have no effect', async () => {
    const plain = await post(NOW_PATH, NOW_BODY);
    const forced = await post(NOW_PATH, { ...NOW_BODY, rulingPlanetSet: 'nonsense', nodeAgentRuleSet: 'all', node: 'true' });
    expect(forced.status).toBe(200);
    expect(forced.json).toEqual(plain.json);
    expect(plain.json.config).toEqual(CONFIG);
  });

  it('the ayanamsa is required: missing, unknown, wrong case and non-string are 400, never a silent default', async () => {
    const { ayanamsa: _omit, ...without } = NOW_BODY;
    for (const bad of [undefined, 'sidereal', 'Lahiri', 'KP_OLD', '', null, 7]) {
      const body = bad === undefined ? without : { ...NOW_BODY, ayanamsa: bad };
      const r = await post(NOW_PATH, body);
      expect(r.status, String(bad)).toBe(400);
      expect(typeof r.json.error).toBe('string');
    }
  });

  it('the place is locationId XOR latitude/longitude/utcOffsetHours: both, neither, a partial set and a missing offset are 400', async () => {
    const at = '2026-01-15T12:00:00Z';
    const cases: Array<[string, Record<string, unknown>]> = [
      ['both', { ayanamsa: 'kp_old', locationId: KL_ID, ...KL, at }],
      ['locationId and only latitude', { ayanamsa: 'kp_old', locationId: KL_ID, latitude: 3.1, at }],
      ['neither', { ayanamsa: 'kp_old', at }],
      ['missing offset', { ayanamsa: 'kp_old', latitude: KL.latitude, longitude: KL.longitude, at }],
      ['missing longitude', { ayanamsa: 'kp_old', latitude: KL.latitude, utcOffsetHours: 8, at }],
      ['unknown locationId', { ayanamsa: 'kp_old', locationId: 99999999, at }],
      ['non-integer locationId', { ayanamsa: 'kp_old', locationId: 1.5, at }],
      ['latitude out of range', { ayanamsa: 'kp_old', latitude: 91, longitude: 0, utcOffsetHours: 0, at }],
      ['longitude out of range', { ayanamsa: 'kp_old', latitude: 0, longitude: 181, utcOffsetHours: 0, at }],
      ['offset out of range', { ayanamsa: 'kp_old', latitude: 0, longitude: 0, utcOffsetHours: 25, at }],
    ];
    for (const [name, body] of cases) {
      const r = await post(NOW_PATH, body);
      expect(r.status, name).toBe(400);
      expect(typeof r.json.error, name).toBe('string');
    }
  });

  it('a bad `at` is 400: no offset, not a date, not a string, an impossible date', async () => {
    for (const at of ['1992-03-11T06:14:00', '1992-03-11', 'yesterday', 12345, '1992-02-30T00:00:00Z']) {
      const r = await post(NOW_PATH, { ...NOW_BODY, at });
      expect(r.status, String(at)).toBe(400);
    }
  });

  it('bad JSON and a non-object body are 400', async () => {
    const bad = await app.request(NOW_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
    expect(bad.status).toBe(400);
    for (const body of [[], 'x', 5, null]) expect((await post(NOW_PATH, body)).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// POST /api/ruling-planets/motion
// ---------------------------------------------------------------------------

describe(`POST ${MOTION_PATH}`, () => {
  it('changes mode: documented envelope, rows carry the documented fields, config echoed, Cache-Control: no-store', async () => {
    const { res, status, json } = await post(MOTION_PATH, MOTION_CHANGES);
    expect(status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(json.ayanamsa).toBe('kp_old');
    expect(json.config).toEqual(CONFIG);
    expect(json.window).toBeDefined();
    expect(json.limits).toBeDefined();
    expect(Array.isArray(json.warnings)).toBe(true);
    expect(json.initial).toBeDefined();
    expect(json.location).toBeUndefined();
    expect(json.rows.length).toBeGreaterThan(0);
    for (const row of json.rows) {
      for (const k of ['instantUtc', 'localTime', 'lagna', 'moon', 'dayLord', 'sunriseUtc', 'sunriseStatus', 'rulingPlanetsList', 'changed']) {
        expect(row, k).toHaveProperty(k);
      }
      expect(row.changed.length).toBeGreaterThan(0);
      for (const c of row.changed) {
        expect(['lagna', 'moon', 'day_lord', 'ayanamsa_step']).toContain(c.body);
        expect(c).toHaveProperty('level');
        expect(c).toHaveProperty('from');
        expect(c).toHaveProperty('to');
      }
    }
    // 06:00 to 08:00 KL on 1992-03-11 holds the day-lord change at the 07:2x sunrise, from Mars to Mercury, and Lagna lords changing.
    const all = json.rows.flatMap((r: any) => r.changed);
    expect(all.filter((c: any) => c.body === 'day_lord')).toHaveLength(1);
    expect(all.find((c: any) => c.body === 'day_lord')).toMatchObject({ from: 'Mars', to: 'Mercury' });
    expect(all.some((c: any) => c.body === 'lagna')).toBe(true);
    // default levels are sign, star, sub; sub_sub only when asked for
    const levels = new Set(all.filter((c: any) => c.body === 'lagna' || c.body === 'moon').map((c: any) => c.level));
    expect(levels.has('sub')).toBe(true);
    expect(levels.has('sub_sub')).toBe(false);
    const times = json.rows.map((r: any) => Date.parse(r.instantUtc));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(times[0]).toBeGreaterThanOrEqual(Date.parse(MOTION_CHANGES.start));
    expect(times.at(-1)).toBeLessThanOrEqual(Date.parse(MOTION_CHANGES.end));
  });

  it('steps mode: rows at the step, without a changed list', async () => {
    const { status, json } = await post(MOTION_PATH, MOTION_STEPS);
    expect(status).toBe(200);
    const times: number[] = json.rows.map((r: any) => Date.parse(r.instantUtc));
    expect(times).toHaveLength(7);
    times.forEach((t, i) => expect(t).toBe(Date.parse(MOTION_STEPS.start) + i * 600000));
    for (const r of json.rows) expect(r.changed ?? []).toEqual([]);
  });

  it('with locationId the response names the location', async () => {
    const { status, json } = await post(MOTION_PATH, { ...MOTION_STEPS, latitude: undefined, longitude: undefined, utcOffsetHours: undefined, locationId: KL_ID });
    expect(status).toBe(200);
    expect(json.location).toMatchObject({ id: KL_ID, timezone: 'Asia/Kuala_Lumpur' });
  });

  it('request fields rulingPlanetSet and nodeAgentRuleSet (owner decisions #23, #24) have no effect', async () => {
    const plain = await post(MOTION_PATH, MOTION_CHANGES);
    const forced = await post(MOTION_PATH, { ...MOTION_CHANGES, rulingPlanetSet: 'nonsense', nodeAgentRuleSet: 'all' });
    expect(forced.status).toBe(200);
    expect(forced.json).toEqual(plain.json);
    const s1 = await post(MOTION_PATH, MOTION_STEPS);
    const s2 = await post(MOTION_PATH, { ...MOTION_STEPS, rulingPlanetSet: 'x', nodeAgentRuleSet: 'y' });
    expect(s2.json).toEqual(s1.json);
  });

  it('the ayanamsa is required, as for every route that returns sidereal values', async () => {
    const { ayanamsa: _omit, ...without } = MOTION_CHANGES;
    for (const body of [without, { ...MOTION_CHANGES, ayanamsa: 'nonsense' }, { ...MOTION_CHANGES, ayanamsa: 'Lahiri' }]) {
      expect((await post(MOTION_PATH, body)).status).toBe(400);
    }
  });

  it('the place is locationId XOR coordinates with an offset: both and a missing offset are 400', async () => {
    const { latitude: _la, longitude: _lo, utcOffsetHours: _of, ...rest } = MOTION_CHANGES;
    expect((await post(MOTION_PATH, { ...MOTION_CHANGES, locationId: KL_ID })).status).toBe(400);
    expect((await post(MOTION_PATH, { ...rest })).status).toBe(400);
    expect((await post(MOTION_PATH, { ...rest, latitude: 3.1, longitude: 101.7 })).status).toBe(400);
    expect((await post(MOTION_PATH, { ...rest, locationId: 99999999 })).status).toBe(400);
  });

  it('bad windows are 400: end not after start, no explicit offset, not dates, over 31 days', async () => {
    const s = '1992-03-11T06:00:00+08:00';
    const cases: Array<[string, Record<string, unknown>]> = [
      ['end == start', { start: s, end: s }],
      ['end < start', { start: s, end: '1992-03-11T05:00:00+08:00' }],
      ['start without an offset', { start: '1992-03-11T06:00:00' }],
      ['end without an offset', { end: '1992-03-11T08:00:00' }],
      ['start not a date', { start: 'noon' }],
      ['end not a string', { end: 5 }],
      ['start missing', { start: undefined }],
      ['end missing', { end: undefined }],
      ['32 days', { start: '1992-03-01T00:00:00Z', end: '1992-04-02T00:00:00Z' }],
    ];
    for (const [name, patch] of cases) {
      const r = await post(MOTION_PATH, { ...MOTION_CHANGES, ...patch });
      expect(r.status, name).toBe(400);
      expect(typeof r.json.error, name).toBe('string');
    }
    // 31 days exactly is allowed (the window cap), 31 days and one second is not.
    const ok = await post(MOTION_PATH, { ...MOTION_CHANGES, levels: ['sign'], bodies: ['moon'], start: '1992-03-01T00:00:00Z', end: '1992-04-01T00:00:00Z' });
    expect(ok.status).toBe(200);
    const over = await post(MOTION_PATH, { ...MOTION_CHANGES, levels: ['sign'], bodies: ['moon'], start: '1992-03-01T00:00:00Z', end: '1992-04-01T00:00:01Z' });
    expect(over.status).toBe(400);
  });

  it('bad mode, steps and changes options are 400', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['no mode', { mode: undefined }],
      ['unknown mode', { mode: 'both' }],
      ['steps without stepSeconds', { ...MOTION_STEPS, stepSeconds: undefined }],
      ['stepSeconds 0', { ...MOTION_STEPS, stepSeconds: 0 }],
      ['stepSeconds negative', { ...MOTION_STEPS, stepSeconds: -60 }],
      ['stepSeconds fractional', { ...MOTION_STEPS, stepSeconds: 0.5 }],
      ['stepSeconds a string', { ...MOTION_STEPS, stepSeconds: '60' }],
      ['unknown level', { levels: ['sign', 'sookshma'] }],
      ['levels not an array', { levels: 'sign' }],
      ['unknown body', { bodies: ['sun'] }],
    ];
    for (const [name, patch] of cases) {
      const base = name.startsWith('stepSeconds') || name.startsWith('steps') ? MOTION_STEPS : MOTION_CHANGES;
      const r = await post(MOTION_PATH, { ...base, ...patch });
      expect(r.status, name).toBe(400);
    }
  });

  it('the row caps are 400: more than 1000 step rows, and a changes request estimated far above 2000 crossings', async () => {
    // 3601 rows at 1 s over one hour
    const steps = await post(MOTION_PATH, { ...MOTION_STEPS, end: '1992-03-11T07:00:00+08:00', stepSeconds: 1 });
    expect(steps.status).toBe(400);
    // Lagna crosses about 2200 sub-subs a day: two days is about 4400
    const changes = await post(MOTION_PATH, { ...MOTION_CHANGES, levels: ['sub_sub'], start: '1992-03-11T00:00:00+08:00', end: '1992-03-13T00:00:00+08:00' });
    expect(changes.status).toBe(400);
    // Exactly the step cap is accepted: 1000 intervals is 1001 rows only if the end is included, so stay well under it.
    const ok = await post(MOTION_PATH, { ...MOTION_STEPS, end: '1992-03-11T06:10:00+08:00', stepSeconds: 1 });
    expect(ok.status).toBe(200);
  });

  it('Lagna tracking at a polar latitude is 422 (horary precedent), at 66.6 and above; just below it is allowed', async () => {
    for (const latitude of [66.6, 69.6492, 80, -70, -89.9]) {
      const r = await post(MOTION_PATH, { ...MOTION_CHANGES, latitude, utcOffsetHours: 0 });
      expect(r.status, String(latitude)).toBe(422);
      expect(typeof r.json.error).toBe('string');
      const s = await post(MOTION_PATH, { ...MOTION_STEPS, latitude, utcOffsetHours: 0 });
      expect(s.status, `steps ${latitude}`).toBe(422);
    }
    for (const latitude of [66.0, -66.0, 60]) {
      expect((await post(MOTION_PATH, { ...MOTION_STEPS, latitude, utcOffsetHours: 0 })).status, String(latitude)).toBe(200);
    }
  });
});
