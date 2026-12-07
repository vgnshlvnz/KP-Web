/**
 * Ruling-planet motion and "now" routes against KP-Qt's reference fixtures (package rulings-motion-live, #147, tracking #143).
 *
 * Everything here is driven through the two routes, `POST /api/ruling-planets` and `POST /api/ruling-planets/motion`
 * (the spec in #147), through `app.request`. The expected values are never produced by the code under test:
 *
 *   - `kpqt-ruling-kl-1992-sweep.json`   KP-Qt @443649f `tests/kp-golden/rulingref.json`, 1440 one-minute rows, KL 1992-03-11,
 *                                        SE_SIDM_KRISHNAMURTI = KP-Web `kp_old`. Reference: pyswisseph (kp_core.ruling_planets).
 *   - `kpqt-ruling-syd-2005-sweep.json`  same file, Sydney 2005-06-03, `lahiri`. The fixture row `tz_hours: 11` is NOT real daylight
 *                                        time (Sydney is UTC+10 in June); only `jd_ut` is used, with coordinates and the fixed
 *                                        offset +10.
 *   - `kpqt-ruling-boundary.json`        KP-Qt @443649f `tests/kp-golden/ruling_boundary.json` (pyswisseph 2.10.03 Moshier), 74 of 111
 *                                        cases: all 37 `KP Straight Line (Adjusted)` cases are dropped (that generator uses KP-Qt's
 *                                        15 April formula, not the owner's final KPSTLA, #29).
 *   - `kpqt-ruling-daylord.json`         KP-Qt @443649f `tests/kp-golden/daylordref.json` (174 rows, pyswisseph disc-centre sunrise).
 *   - The lord tables are an independent reimplementation of kp-rules section 4 in this file (`lordsAt`), checked against the
 *     fixtures' own lords before it is used for anything else.
 *
 * KP-Qt's ruling LIST (Asc-sub and Moon-sub added, node agents) is the owner's decision #23/#24 and is never asserted here.
 *
 * Measured tolerances (arcsec, never above 30; measured with `calculateChart` at every fixture instant, scratch script, see #147):
 *   KL sweep (kp_old)        Lagna 0.00, Moon 1.66  -> pinned 0.05 and 2.5.  Ayanamsa vs pyswisseph SIDM_KRISHNAMURTI: 0.000".
 *   Sydney sweep (lahiri)    Lagna 0.16, Moon 0.21  -> pinned 0.3 and 0.4.   Ayanamsa vs pyswisseph SIDM_LAHIRI: 0.162" (KP-Qt's IAU 1976
 *                                                     precession against Swiss' IAU 2006 model), constant, hence Lagna 0.16".
 *   ruling_boundary          Lagna 22.60, Moon 19.74 -> pinned 25 and 22. The generator leaves nutation in longitude inside the apparent
 *                                                     longitude (its README), so the fixture sidereal longitude differs from KP-Web's
 *                                                     true-ayanamsa one by -dPsi (up to 18.2"); after adding dPsi back the residual is
 *                                                     Lagna 7.35", Moon 3.71".
 *   disc-centre vs upper-limb sunrise (165 non-polar daylordref rows): max 83 s below 45 degrees latitude, 270 s above 55.
 */
import { describe, expect, it } from 'vitest';
import app from '../src/index.js';
import { calculateChart } from '../src/engine/index.js';
import { calculateDayLord } from '../src/engine/ruling-planets.js';
import klSweep from './fixtures/kpqt-ruling-kl-1992-sweep.json';
import sydSweep from './fixtures/kpqt-ruling-syd-2005-sweep.json';
import boundaryFixture from './fixtures/kpqt-ruling-boundary.json';
import dayLordFixture from './fixtures/kpqt-ruling-daylord.json';

// ---------------------------------------------------------------------------
// Independent KP lord tables (kp-rules section 4)
// ---------------------------------------------------------------------------

const CODE: Record<string, string> = {
  Su: 'Sun', Mo: 'Moon', Ma: 'Mars', Me: 'Mercury', Ju: 'Jupiter', Ve: 'Venus', Sa: 'Saturn', Ra: 'Rahu', Ke: 'Ketu',
};
const VIM: ReadonlyArray<readonly [string, number]> = [
  ['Ketu', 7], ['Venus', 20], ['Sun', 6], ['Moon', 10], ['Mars', 7], ['Rahu', 18], ['Jupiter', 16], ['Saturn', 19], ['Mercury', 17],
];
const SIGN_LORDS = ['Mars', 'Venus', 'Mercury', 'Moon', 'Sun', 'Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Saturn', 'Jupiter'];
const NAK = 360 / 27;
const LEVELS = ['sign', 'star', 'sub', 'sub_sub'] as const;
type Level = (typeof LEVELS)[number];
const levelIndex = (l: Level): number => LEVELS.indexOf(l);

interface Part { start: number; width: number; lord: string; index: number }

/** The nine Vimshottari parts of [start, start + span), beginning with `firstIdx`; starts are computed from the origin, never summed. */
function nineParts(firstIdx: number, start: number, span: number): Part[] {
  const out: Part[] = [];
  let cum = 0;
  for (let k = 0; k < 9; k++) {
    const [lord, years] = VIM[(firstIdx + k) % 9];
    out.push({ start: start + (span * cum) / 120, width: (span * years) / 120, lord, index: (firstIdx + k) % 9 });
    cum += years;
  }
  return out;
}

function lastWhere<T>(xs: readonly T[], pred: (x: T) => boolean): T | undefined {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i])) return xs[i];
  return undefined;
}

function lordsAt(lonIn: number): [string, string, string, string] {
  const lon = ((lonIn % 360) + 360) % 360;
  const star = Math.min(26, Math.floor(lon / NAK));
  const subs = nineParts(star % 9, star * NAK, NAK);
  const sub = lastWhere(subs, (p) => lon >= p.start) ?? subs[0];
  const sss = nineParts(sub.index, sub.start, sub.width);
  const ss = lastWhere(sss, (p) => lon >= p.start) ?? sss[0];
  return [SIGN_LORDS[Math.floor(lon / 30)], VIM[star % 9][0], sub.lord, ss.lord];
}

function uniqueSorted(xs: number[]): number[] {
  const sorted = [...xs].sort((a, b) => a - b);
  const out: number[] = [];
  for (const e of sorted) if (out.length === 0 || e - out[out.length - 1] > 1e-9) out.push(e);
  return out;
}

/**
 * Edges (degrees) where the lord of level L can change: a sign edge, a star edge, a sub start (a star edge is one) and a sub-sub start
 * (a sub edge is one). A sign edge in the middle of a sub does not change the sub lord, so it is not a sub edge here; this is also
 * the convention of the fixture's `edges_arcsec` (checked below).
 */
const LORD_EDGES: number[][] = (() => {
  const sign: number[] = [];
  const star: number[] = [];
  const sub: number[] = [];
  const subSub: number[] = [];
  for (let s = 0; s < 12; s++) sign.push(s * 30);
  for (let i = 0; i < 27; i++) {
    star.push(i * NAK);
    for (const p of nineParts(i % 9, i * NAK, NAK)) {
      sub.push(p.start);
      for (const q of nineParts(p.index, p.start, p.width)) subSub.push(q.start);
    }
  }
  return [uniqueSorted(sign), uniqueSorted(star), uniqueSorted(sub), uniqueSorted(subSub)];
})();

/** Arcsec from `lon` forward to the next edge of level L, and back to the previous one. */
function edgeDistances(l: Level, lonIn: number): { forward: number; backward: number; forwardEdge: number; backwardEdge: number } {
  const lon = ((lonIn % 360) + 360) % 360;
  const e = LORD_EDGES[levelIndex(l)];
  const fwdEdge = e.find((x) => x > lon + 1e-12) ?? e[0] + 360;
  const backEdge = lastWhere(e, (x) => x <= lon + 1e-12) ?? e[e.length - 1] - 360;
  return { forward: (fwdEdge - lon) * 3600, backward: (lon - backEdge) * 3600, forwardEdge: fwdEdge, backwardEdge: backEdge };
}
const nearestEdgeArcsec = (l: Level, lon: number): number => {
  const d = edgeDistances(l, lon);
  return Math.min(d.forward, d.backward);
};

// ---------------------------------------------------------------------------
// HTTP helpers (only the spec'd request and response shapes of #147)
// ---------------------------------------------------------------------------

interface Place { latitude: number; longitude: number; utcOffsetHours: number }
interface BodyState { longitudeDeg: number; signLord: string; starLord: string; subLord: string; subSubLord: string }
interface Change { body: string; level: string; from: unknown; to: unknown }
interface MotionRow {
  instantUtc: string; lagna: BodyState; moon: BodyState; dayLord: string | null; sunriseUtc: string | null;
  sunriseStatus: string; rulingPlanetsList: string[]; changed?: Change[];
}
interface NowResponse {
  instantUtc: string; instantSource: string; lagna: BodyState; moon: BodyState; warnings: Array<{ code: string }>;
  rulingPlanets: { dayLord: string | null; sunriseUtc: string | null; sunriseStatus: string; rulingPlanetsList: string[] };
}

async function post(path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}
const iso = (ms: number): string => new Date(ms).toISOString();
const lordsOf = (b: BodyState): string[] => [b.signLord, b.starLord, b.subLord, b.subSubLord];
const decode = (s: string): string[] => [0, 2, 4, 6].map((i) => CODE[s.slice(i, i + 2)]);
/** Fixture JD (UT) to a UTC instant in ms, rounded to the second; the residual must be below 20 ms. */
function jdToMs(jd: number): number {
  const exact = (jd - 2440587.5) * 86400000;
  const rounded = Math.round(exact / 1000) * 1000;
  if (Math.abs(exact - rounded) > 20) throw new Error(`jd_ut ${jd} is not on a whole second`);
  return rounded;
}
/** A sunrise JD is not on a whole second: to the millisecond (a double JD has about 0.04 ms resolution). */
const jdToMsExact = (jd: number): number => Math.round((jd - 2440587.5) * 86400000);

async function nowAt(ayanamsa: string, place: Place, atMs: number): Promise<NowResponse> {
  const r = await post('/api/ruling-planets', { ayanamsa, ...place, at: iso(atMs) });
  if (r.status !== 200) throw new Error(`ruling-planets ${r.status} ${JSON.stringify(r.json)}`);
  return r.json as NowResponse;
}

async function motionRows(ayanamsa: string, place: Place, startMs: number, endMs: number, spec: Record<string, unknown>): Promise<MotionRow[]> {
  const r = await post('/api/ruling-planets/motion', { ayanamsa, ...place, start: iso(startMs), end: iso(endMs), ...spec });
  if (r.status !== 200) throw new Error(`motion ${r.status} ${JSON.stringify(r.json).slice(0, 400)}`);
  return r.json.rows as MotionRow[];
}

interface Found { t: number; body: string; level: string; from: unknown; to: unknown }
async function found(ayanamsa: string, place: Place, startMs: number, endMs: number, levels: Level[], bodies: string[] = ['lagna', 'moon']): Promise<Found[]> {
  const rows = await motionRows(ayanamsa, place, startMs, endMs, { mode: 'changes', levels, bodies });
  const out: Found[] = [];
  for (const row of rows) for (const c of row.changed ?? []) out.push({ t: Date.parse(row.instantUtc), body: c.body, level: c.level, from: c.from, to: c.to });
  return out;
}

const OPTS = (ayanamsa: string) => ({ ayanamsa, nodeAgentRuleSet: 'none', rulingPlanetSet: 'asc_star_sign_moon_star_sign_day_lord' }) as never;
interface Snap { lagnaDeg: number; moonDeg: number }
function chartLongitudes(ms: number, tz: number, place: Place, ayanamsa: string): Snap {
  const d = new Date(ms + tz * 3600000);
  const c = calculateChart({
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(), utcOffsetHours: tz, latitude: place.latitude, longitude: place.longitude,
  }, OPTS(ayanamsa));
  return { lagnaDeg: c.ascendant, moonDeg: c.planetPositions.find((p) => p.name === 'Moon')!.siderealLongitude };
}
const arcsecDiff = (a: number, b: number): number => (((a - b + 540) % 360) - 180) * 3600;

// ---------------------------------------------------------------------------
// The independent lord tables must reproduce the fixtures' own lords first
// ---------------------------------------------------------------------------

describe('the independent lord tables (kp-rules section 4)', () => {
  it('reproduce every fixture lord that is not within 0.001 arcsec of an edge', () => {
    const bad: string[] = [];
    let checked = 0;
    for (const fx of [klSweep, sydSweep]) {
      for (let i = 0; i < fx.id.length; i++) {
        for (const [name, lon, lords] of [['asc', fx.asc_lon[i], fx.asc[i]], ['moon', fx.moon_lon[i], fx.moon[i]]] as const) {
          const want = decode(lords);
          if (nearestEdgeArcsec('sub_sub', lon) < 0.001) continue;
          checked++;
          if (lordsAt(lon).join() !== want.join()) bad.push(`${fx.id[i]} ${name}`);
        }
      }
    }
    for (const c of boundaryFixture.cases) {
      for (const b of ['Lagna', 'Moon'] as const) {
        const r = c.rows[b];
        if (nearestEdgeArcsec('sub_sub', r.position_deg) < 0.001) continue;
        checked++;
        if (lordsAt(r.position_deg).join() !== [r.sign_lord, r.star_lord, r.sub_lord, r.sub_sub_lord].join()) bad.push(`${c.id} ${b}`);
      }
    }
    expect(bad).toEqual([]);
    expect(checked).toBeGreaterThan(5700);
  });

  it('reproduce the fixture edge distances of ruling_boundary.json at every level', () => {
    const bad: string[] = [];
    for (const c of boundaryFixture.cases) {
      for (const b of ['Lagna', 'Moon'] as const) {
        const r = c.rows[b];
        for (const l of LEVELS) {
          const mine = nearestEdgeArcsec(l, r.position_deg);
          const theirs = (r.edges_arcsec as Record<string, number>)[l];
          if (Math.abs(mine - theirs) > 0.02) bad.push(`${c.id} ${b} ${l}: ${mine.toFixed(2)} vs ${theirs}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Minute sweeps (rulingref.json)
// ---------------------------------------------------------------------------

interface SweepConfig {
  name: string; fx: typeof klSweep; ayanamsa: string; place: Place; tolLagna: number; tolMoon: number;
  /**
   * Rows (per level, both bodies) whose fixture longitude is within the pinned tolerance of that level's edge, and the one-minute
   * intervals touching such a row. Computed from the fixture and the independent lord tables only, so they do not depend on the code.
   */
  expectExempt: Record<Level, number>;
  expectExemptIntervals: Record<Level, number>;
}

function sunriseFromDayLordFixture(fx: typeof klSweep): number {
  const lo = fx.jd_ut[0];
  const hi = fx.jd_ut[fx.jd_ut.length - 1];
  const hits: number[] = [];
  dayLordFixture.id.forEach((_, i) => {
    const sr = dayLordFixture.sunrise_jd_ut[i];
    if (sr !== null && dayLordFixture.lat[i] === fx.meta.lat && dayLordFixture.lon[i] === fx.meta.lon && sr >= lo && sr <= hi) hits.push(sr);
  });
  if (hits.length === 0) throw new Error('no daylordref sunrise for the sweep');
  expect(new Set(hits.map((h) => Math.round(h * 86400))).size, 'one disc-centre sunrise in the sweep').toBe(1);
  return jdToMsExact(hits[0]);
}

const SWEEPS: SweepConfig[] = [
  {
    name: 'KL 1992-03-11, kp_old (SIDM_KRISHNAMURTI)', fx: klSweep, ayanamsa: 'kp_old',
    place: { latitude: klSweep.meta.lat, longitude: klSweep.meta.lon, utcOffsetHours: 8 }, tolLagna: 0.05, tolMoon: 2.5,
    expectExempt: { sign: 0, star: 0, sub: 1, sub_sub: 13 }, expectExemptIntervals: { sign: 0, star: 0, sub: 2, sub_sub: 26 },
  },
  {
    // Fixed +10: Sydney in June is AEST. The fixture's tz_hours 11 is not real daylight time; only jd_ut is used.
    name: 'Sydney 2005-06-03, lahiri', fx: sydSweep, ayanamsa: 'lahiri',
    place: { latitude: sydSweep.meta.lat, longitude: sydSweep.meta.lon, utcOffsetHours: 10 }, tolLagna: 0.3, tolMoon: 0.4,
    expectExempt: { sign: 0, star: 0, sub: 0, sub_sub: 1 }, expectExemptIntervals: { sign: 0, star: 0, sub: 0, sub_sub: 2 },
  },
];

describe.each(SWEEPS)('minute sweep: $name', (cfg) => {
  const { fx } = cfg;
  const n = fx.jd_ut.length;
  const t = fx.jd_ut.map(jdToMs);
  const tol = { lagna: cfg.tolLagna, moon: cfg.tolMoon };
  const fixLords = { lagna: fx.asc.map(decode), moon: fx.moon.map(decode) };
  const fixLon = { lagna: fx.asc_lon, moon: fx.moon_lon };
  const key = (b: 'lagna' | 'moon') => b;
  const bodies = ['lagna', 'moon'] as const;
  const code = (c: string) => CODE[c];

  it('the fixture is 1440 one-minute rows', () => {
    expect(n).toBe(1440);
    for (let i = 1; i < n; i++) expect(t[i] - t[i - 1]).toBe(60000);
  });

  it('steps rows: longitude within the measured tolerance, every lord equal unless the fixture longitude is within that tolerance of the level edge, day lord by sunrise side', async () => {
    const rows = new Map<number, MotionRow>();
    for (const [a, b] of [[0, 720], [720, n - 1]]) {
      for (const r of await motionRows(cfg.ayanamsa, cfg.place, t[a], t[b], { mode: 'steps', stepSeconds: 60 })) {
        const idx = Math.round((Date.parse(r.instantUtc) - t[0]) / 60000);
        expect(Date.parse(r.instantUtc)).toBe(t[idx]);
        rows.set(idx, r);
      }
    }
    expect(rows.size).toBe(n);

    const lonBad: string[] = [];
    const lordBad: string[] = [];
    const exempt = { sign: 0, star: 0, sub: 0, sub_sub: 0 };
    let maxLagna = 0;
    let maxMoon = 0;
    for (let i = 0; i < n; i++) {
      const r = rows.get(i)!;
      for (const b of bodies) {
        const got = r[key(b)];
        const d = Math.abs(arcsecDiff(got.longitudeDeg, fixLon[b][i]));
        if (b === 'lagna') maxLagna = Math.max(maxLagna, d); else maxMoon = Math.max(maxMoon, d);
        if (d > tol[b]) lonBad.push(`${fx.id[i]} ${b} ${d.toFixed(2)}"`);
        LEVELS.forEach((lv, li) => {
          if (nearestEdgeArcsec(lv, fixLon[b][i]) <= tol[b]) { exempt[lv]++; return; }
          if (lordsOf(got)[li] !== fixLords[b][i][li]) lordBad.push(`${fx.id[i]} ${b} ${lv}: ${lordsOf(got)[li]} vs ${fixLords[b][i][li]}`);
        });
      }
    }
    expect(lonBad).toEqual([]);
    expect(lordBad).toEqual([]);
    expect(maxLagna).toBeGreaterThan(0); // the tolerance is measured, not vacuous
    expect(exempt).toEqual(cfg.expectExempt);

    // Day lord: asserted only when the row is on the same side of the fixture's disc-centre sunrise and KP-Web's upper-limb sunrise.
    const sFix = sunriseFromDayLordFixture(fx);
    const sKw = Date.parse(rows.get(n - 1)!.sunriseUtc!);
    expect(Math.abs(sKw - sFix)).toBeLessThan(83100); // measured disc-centre vs upper-limb gap below 45 degrees latitude: 83 s
    expect(sKw).toBeLessThan(sFix); // upper limb rises first
    const dayBad: string[] = [];
    let asserted = 0;
    let skipped = 0;
    for (let i = 0; i < n; i++) {
      if ((t[i] < sFix) !== (t[i] < sKw)) { skipped++; continue; }
      asserted++;
      const r = rows.get(i)!;
      if (r.sunriseStatus !== 'ok' || r.dayLord !== code(fx.day_lord[i])) dayBad.push(`${fx.id[i]} ${r.dayLord} vs ${code(fx.day_lord[i])}`);
    }
    expect(dayBad).toEqual([]);
    // The one minute between the two sunrises (measured: KP-Web's is 53.6 s earlier at KL, 70.2 s at Sydney) is skipped.
    expect({ asserted, skipped }).toEqual({ asserted: n - 1, skipped: 1 });
  }, 120000);

  it('changes mode: each fixture lord transition has a found change in its minute and every found change falls in a minute where the lord differs', async () => {
    // sign/star/sub: one 24 h window. sub_sub: 8 h windows (Lagna crosses ~2200 sub-subs a day; the cap is 2000 rows).
    const windows: Array<{ a: number; b: number; levels: Level[] }> = [{ a: 0, b: n - 1, levels: ['sign', 'star', 'sub'] }];
    for (let a = 0; a < n - 1; a += 480) windows.push({ a, b: Math.min(a + 480, n - 1), levels: ['sub_sub'] });

    const bad: string[] = [];
    const exemptIntervals: Record<string, number> = { sign: 0, star: 0, sub: 0, sub_sub: 0 };
    let transitions = 0;
    // The number of fixture transitions outside exempt intervals, from the fixture alone: the loop below must visit all of them.
    let expectedTransitions = 0;
    for (const b of bodies) {
      for (let i = 0; i < n - 1; i++) {
        LEVELS.forEach((lv, li) => {
          const near = nearestEdgeArcsec(lv, fixLon[b][i]) <= tol[b] || nearestEdgeArcsec(lv, fixLon[b][i + 1]) <= tol[b];
          if (!near && fixLords[b][i][li] !== fixLords[b][i + 1][li]) expectedTransitions++;
        });
      }
    }
    for (const w of windows) {
      const list = await found(cfg.ayanamsa, cfg.place, t[w.a], t[w.b], w.levels);
      for (const b of bodies) {
        for (const lv of w.levels) {
          const li = levelIndex(lv);
          const mine = list.filter((c) => c.body === b && c.level === lv).sort((x, y) => x.t - y.t);
          for (let i = w.a; i < w.b; i++) {
            const inside = mine.filter((c) => c.t > t[i] && c.t <= t[i + 1]);
            const A = fixLords[b][i][li];
            const B = fixLords[b][i + 1][li];
            const near = nearestEdgeArcsec(lv, fixLon[b][i]) <= tol[b] || nearestEdgeArcsec(lv, fixLon[b][i + 1]) <= tol[b];
            if (near) { exemptIntervals[lv]++; continue; }
            const lagnaSubSub = b === 'lagna' && lv === 'sub_sub';
            if (A !== B) {
              transitions++;
              if (inside.length === 0 || (!lagnaSubSub && inside.length !== 1)) { bad.push(`${fx.id[i]} ${b} ${lv} ${A}->${B}: ${inside.length} changes`); continue; }
              if (inside[0].from !== A || inside[inside.length - 1].to !== B) bad.push(`${fx.id[i]} ${b} ${lv}: chain ${String(inside[0].from)}..${String(inside[inside.length - 1].to)} vs ${A}->${B}`);
            } else if (!lagnaSubSub && inside.length !== 0) {
              bad.push(`${fx.id[i]} ${b} ${lv} stays ${A}: ${inside.length} changes`);
            }
          }
        }
      }
    }
    expect(bad).toEqual([]);
    expect(transitions).toBe(expectedTransitions);
    expect(transitions).toBeGreaterThan(1500); // Lagna alone passes ~2400 sub-sub and ~280 sub/star/sign edges in a day
    expect(exemptIntervals).toEqual(cfg.expectExemptIntervals);
  }, 180000);

  it('the day-lord change is at KP-Web sunrise, from and to the fixture day lords', async () => {
    const list = await found(cfg.ayanamsa, cfg.place, t[0], t[n - 1], ['sign']);
    const day = list.filter((c) => c.body === 'day_lord');
    expect(day).toHaveLength(1);
    const rows = await motionRows(cfg.ayanamsa, cfg.place, t[n - 1], t[n - 1] + 60000, { mode: 'steps', stepSeconds: 60 });
    // Measured: the change instant (bisected on the day-lord classifier) and the sunriseUtc (SearchRiseSet searching backward)
    // differ by up to 99 ms (astronomy-engine's rise/set root finder); pinned at 250 ms.
    expect(Math.abs(day[0].t - Date.parse(rows[0].sunriseUtc!))).toBeLessThanOrEqual(250);
    // On the classifier itself, the day lord flips at the change instant (half-open: the new lord at c, the old one 1 ms before).
    const co = { latitude: cfg.place.latitude, longitude: cfg.place.longitude, utcOffsetHours: cfg.place.utcOffsetHours };
    expect(calculateDayLord(new Date(day[0].t - 1), co).dayLord).toBe(CODE[fx.day_lord[0]]);
    expect(calculateDayLord(new Date(day[0].t), co).dayLord).toBe(CODE[fx.day_lord[n - 1]]);
    expect(day[0].from).toBe(CODE[fx.day_lord[0]]);
    expect(day[0].to).toBe(CODE[fx.day_lord[n - 1]]);
  }, 60000);
});

// ---------------------------------------------------------------------------
// ruling_boundary.json (74 cases)
// ---------------------------------------------------------------------------

const BOUNDARY_AYANAMSA: Record<string, string> = { 'KP Straight Line': 'kp_straight_line', 'KP Ayanamsa': 'kp_ayanamsa' };
const TOL_BOUNDARY = { lagna: 25, moon: 22 }; // measured 22.60 and 19.74 (see the header)
const SUNRISE_GAP_GUARD_S = 600; // no fixture sunrise for non-sunrise cases; measured max gap 270 s above 55 degrees, 83 s below 45
const CROSSING_ALLOWANCE_ARCSEC = 30 + 20; // #147: position tolerance 30" plus 20"

type BoundaryCase = (typeof boundaryFixture.cases)[number];
function caseInstant(c: BoundaryCase): number {
  const [y, mo, d] = c.date.split('-').map(Number);
  const [h, mi, s] = c.time.split(':').map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s) - c.tz_hours * 3600000;
}
const casePlace = (c: BoundaryCase): Place => ({ latitude: c.lat, longitude: c.lon, utcOffsetHours: c.tz_hours });
const FULL = (b: string) => (b === 'Lagna' ? 'lagna' : 'moon') as 'lagna' | 'moon';

describe('ruling_boundary.json', () => {
  it('has 74 cases: 37 KP Straight Line and 37 KP Ayanamsa, no Adjusted', () => {
    expect(boundaryFixture.cases).toHaveLength(74);
    expect(boundaryFixture.cases.filter((c) => c.ayanamsa === 'KP Straight Line')).toHaveLength(37);
    expect(boundaryFixture.cases.filter((c) => c.ayanamsa === 'KP Ayanamsa')).toHaveLength(37);
    expect(boundaryFixture.cases.some((c) => c.ayanamsa.includes('Adjusted'))).toBe(false);
  });

  it('Lagna and Moon lords at the case instant are exact, except at levels whose fixture longitude is within the pinned tolerance of the edge', async () => {
    const bad: string[] = [];
    let exempt = 0;
    let n = 0;
    for (const c of boundaryFixture.cases) {
      const ayanamsa = BOUNDARY_AYANAMSA[c.ayanamsa];
      const now = await nowAt(ayanamsa, casePlace(c), caseInstant(c));
      expect(now.instantSource).toBe('request');
      for (const b of ['Lagna', 'Moon'] as const) {
        const fix = c.rows[b];
        const got = now[FULL(b)];
        const tol = TOL_BOUNDARY[FULL(b)];
        const dl = Math.abs(arcsecDiff(got.longitudeDeg, fix.position_deg));
        if (dl > tol) bad.push(`${c.id} ${b} longitude ${dl.toFixed(2)}"`);
        const want = [fix.sign_lord, fix.star_lord, fix.sub_lord, fix.sub_sub_lord];
        LEVELS.forEach((lv, li) => {
          const edge = (fix.edges_arcsec as Record<string, number>)[lv];
          if (edge <= tol) { exempt++; return; }
          n++;
          if (lordsOf(got)[li] !== want[li]) bad.push(`${c.id} ${b} ${lv}: ${lordsOf(got)[li]} vs ${want[li]}`);
        });
      }
    }
    expect(bad).toEqual([]);
    // 74 cases x 2 bodies x 4 levels = 592 lords; 10 are within tolerance of an edge (counted from the fixture's own edges_arcsec).
    expect({ asserted: n, exempt }).toEqual({ asserted: 582, exempt: 10 });
  }, 120000);

  it('every boundary case: one change at about distance/speed when the lord differs across the edge, none when the same lord is on both sides', async () => {
    const bad: string[] = [];
    let withChange = 0;
    let sameLord = 0;
    let cases = 0;
    for (const c of boundaryFixture.cases) {
      const kind = c.boundary.kind;
      const level: Level | null = kind === 'anchor' ? 'sub_sub' : (LEVELS as readonly string[]).includes(kind) ? (kind as Level) : null;
      if (level === null) continue; // sunrise rows are asserted in the sunrise test
      cases++;
      const body = c.boundary.body as 'Lagna' | 'Moon';
      const bn = FULL(body);
      const fixLon = c.rows[body].position_deg;
      const d = c.boundary.distance_arcsec!;
      const ed = edgeDistances(level, fixLon);
      const forward = Math.abs(ed.forward - d) < 0.05;
      if (!forward && Math.abs(ed.backward - d) >= 0.05) { bad.push(`${c.id}: oracle edges ${ed.forward.toFixed(2)}/${ed.backward.toFixed(2)} vs ${d}`); continue; }

      // Lords on each side of the edge from the independent tables.
      const edgeLon = forward ? ed.forwardEdge : ed.backwardEdge;
      const before = lordsAt(edgeLon - 1e-6)[levelIndex(level)];
      const after = lordsAt(edgeLon + 1e-6)[levelIndex(level)];

      const T = caseInstant(c);
      const place = casePlace(c);
      const ayanamsa = BOUNDARY_AYANAMSA[c.ayanamsa];
      const s0 = chartLongitudes(T, c.tz_hours, place, ayanamsa);
      const s1 = chartLongitudes(T + 2000, c.tz_hours, place, ayanamsa);
      const speed = arcsecDiff(bn === 'lagna' ? s1.lagnaDeg : s1.moonDeg, bn === 'lagna' ? s0.lagnaDeg : s0.moonDeg) / 2; // arcsec per second
      expect(speed).toBeGreaterThan(0);
      const lo = (d - CROSSING_ALLOWANCE_ARCSEC) / speed * 1000;
      const hi = (d + CROSSING_ALLOWANCE_ARCSEC) / speed * 1000;
      // Window from T toward the edge only, so no edge on the far side is inside it.
      const start = forward ? T : T - Math.ceil(hi) - 1000;
      const end = forward ? T + Math.ceil(hi) + 1000 : T;
      const list = (await found(ayanamsa, place, start, end, [level], [bn])).filter((x) => x.body === bn && x.level === level);
      if (before === after) {
        sameLord++;
        if (list.length !== 0) bad.push(`${c.id}: ${list.length} changes across a same-lord edge (${before})`);
        continue;
      }
      withChange++;
      if (list.length !== 1) { bad.push(`${c.id}: ${list.length} changes, want 1`); continue; }
      const ch = list[0];
      if (ch.from !== before || ch.to !== after) bad.push(`${c.id}: ${String(ch.from)}->${String(ch.to)} vs ${before}->${after}`);
      const dt = ch.t - T;
      const ok = forward ? dt >= lo - 1 && dt <= hi + 1 : -dt >= lo - 1 && -dt <= hi + 1;
      if (!ok) bad.push(`${c.id}: crossing ${dt} ms from the case instant, expected ${forward ? '' : '-'}[${lo.toFixed(0)}, ${hi.toFixed(0)}] ms`);
    }
    expect(bad).toEqual([]);
    expect(cases).toBe(50); // 74 cases minus 24 sunrise rows (anchor rows count as Lagna sub_sub)
    expect(withChange + sameLord).toBe(cases);
    expect(withChange).toBeGreaterThan(30);
  }, 180000);

  it('sunrise rows (+-180 s from the disc-centre sunrise) and all other cases: day lord asserted only on the same side of both sunrises; skips are counted', async () => {
    const bad: string[] = [];
    let asserted = 0;
    let skipped = 0;
    let guarded = 0;
    for (const c of boundaryFixture.cases) {
      const T = caseInstant(c);
      const place = casePlace(c);
      const ayanamsa = BOUNDARY_AYANAMSA[c.ayanamsa];
      const now = await nowAt(ayanamsa, place, T);
      const later = await nowAt(ayanamsa, place, T + 6 * 3600000);
      const cands = [now.rulingPlanets.sunriseUtc, later.rulingPlanets.sunriseUtc].filter((x): x is string => x !== null).map(Date.parse);
      if (cands.length === 0) { bad.push(`${c.id}: no sunrise`); continue; }
      const wantLord = c.day_lord;
      if (c.boundary.kind.startsWith('sunrise')) {
        const sFix = T - (c.boundary as { distance_seconds: number }).distance_seconds * 1000;
        const sKw = cands.reduce((a, b) => (Math.abs(b - sFix) < Math.abs(a - sFix) ? b : a));
        if ((T < sFix) !== (T < sKw)) { skipped++; continue; }
        asserted++;
      } else {
        const nearest = Math.min(...cands.map((s) => Math.abs(s - T)));
        if (nearest <= SUNRISE_GAP_GUARD_S * 1000) { guarded++; continue; }
        asserted++;
      }
      if (now.rulingPlanets.dayLord !== wantLord) bad.push(`${c.id}: ${now.rulingPlanets.dayLord} vs ${wantLord} (${c.day})`);
    }
    expect(bad).toEqual([]);
    expect(asserted + skipped + guarded).toBe(74);
    // Measured with the engine's own calculateDayLord: all 24 sunrise rows (+-180 s) are on the same side of both sunrises at
    // KL, Delhi and London (the upper-limb sunrise is 1 to 3 minutes earlier), and no other case is within 600 s of a sunrise.
    expect({ asserted, skipped, guarded }).toEqual({ asserted: 74, skipped: 0, guarded: 0 });
  }, 120000);
});

// ---------------------------------------------------------------------------
// daylordref.json (174 rows)
// ---------------------------------------------------------------------------

describe('daylordref.json', () => {
  const f = dayLordFixture;
  const N = f.id.length;

  it('has 174 rows, 9 of them Tromso with no sunrise', () => {
    expect(N).toBe(174);
    expect(f.sunrise_jd_ut.filter((x) => x === null)).toHaveLength(9);
    expect(f.id.filter((x) => x.startsWith('tromso'))).toHaveLength(9);
  });

  it('day lord equals the fixture on the same side of both sunrises; skipped rows are counted', async () => {
    const bad: string[] = [];
    let asserted = 0;
    let skipped = 0;
    const skippedIds: string[] = [];
    for (let i = 0; i < N; i++) {
      if (f.sunrise_jd_ut[i] === null) continue;
      const place: Place = { latitude: f.lat[i], longitude: f.lon[i], utcOffsetHours: f.tz_hours_as_in_fixture[i] };
      const T = jdToMs(f.jd_ut[i]);
      const sFix = jdToMsExact(f.sunrise_jd_ut[i]!);
      const now = await nowAt('kp_old', place, T);
      const around = await nowAt('kp_old', place, sFix + 6 * 3600000);
      const sKw = Date.parse(around.rulingPlanets.sunriseUtc!);
      expect(Math.abs(sKw - sFix) / 1000, f.id[i]).toBeLessThan(f.lat[i] > 55 || f.lat[i] < -55 ? 271 : 84);
      if ((T < sFix) !== (T < sKw)) { skipped++; skippedIds.push(f.id[i]); continue; }
      asserted++;
      if (now.rulingPlanets.sunriseStatus !== 'ok' || now.rulingPlanets.dayLord !== CODE[f.day_lord[i]]) bad.push(`${f.id[i]}: ${now.rulingPlanets.dayLord} vs ${CODE[f.day_lord[i]]}`);
    }
    expect(bad).toEqual([]);
    expect(asserted + skipped).toBe(165);
    // Reykjavik (64.1 N): the upper-limb sunrise is 270 s earlier than the disc-centre one, so the -3 minute rows are already
    // after KP-Web's sunrise. Measured with the engine's calculateDayLord.
    expect(skippedIds.sort()).toEqual(['rkv-1998-12-21-sunrise-3m', 'rkv-2005-06-03-sunrise-3m']);
    expect(skipped).toBe(2);
  }, 120000);

  it('the 9 Tromso rows (no sunrise): KP-Web reports sunriseStatus and no day lord; KP-Qt keeps the civil weekday (a documented difference)', async () => {
    const rows = f.id.map((id, i) => ({ id, i })).filter((r) => r.id.startsWith('tromso'));
    expect(rows).toHaveLength(9);
    for (const { id, i } of rows) {
      // The fixture's own rule: no sunrise, so day_lord is the civil weekday.
      expect(f.day_lord[i], id).toBe(f.civil_day_lord[i]);
      const place: Place = { latitude: f.lat[i], longitude: f.lon[i], utcOffsetHours: 2 };
      const now = await nowAt('kp_old', place, jdToMs(f.jd_ut[i]));
      const june = f.local[i].startsWith('2000-06-21');
      expect(now.rulingPlanets.sunriseStatus, id).toBe(june ? 'no_sunrise_polar_day' : 'no_sunrise_polar_night');
      expect(now.rulingPlanets.dayLord, id).toBeNull();
      expect(now.rulingPlanets.sunriseUtc, id).toBeNull();
      expect(now.rulingPlanets.rulingPlanetsList, id).toHaveLength(4);
      expect(now.warnings.map((w) => w.code), id).toContain('no_sunrise');
      // KP-Web's own day-lord function agrees on the status.
      expect(calculateDayLord(new Date(jdToMs(f.jd_ut[i])), place).sunriseStatus).toBe(june ? 'no_sunrise_polar_day' : 'no_sunrise_polar_night');
    }
  }, 60000);
});
