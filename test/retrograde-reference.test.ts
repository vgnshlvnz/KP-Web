/// <reference types="node" />
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as Astronomy from 'astronomy-engine';
import app from '../src/index.js';
import { calculateEphemeris } from '../src/engine/ephemeris.js';

/**
 * Retrograde windows (work package `retro-eclipse`, #146), checked against two oracles that do not share the code under test.
 *
 * Oracle 1: KP-Qt's own algorithm, re-implemented here and nowhere else (`src/livedata/livedata.cpp:1705-1746`, `RetroOfPlanets`):
 * for every day take the planet's speed at 12:00 UTC (`calculateEphemeris(...).isRetrograde`, the engine's one retrograde
 * definition); a window is the run of consecutive retrograde noons. The exact-station windows must agree with these runs: the
 * same number of windows, and the first and last noon of each run within 1 day of the first noon after the retrograde station
 * and the last noon before the direct station. Run for the 31 years 2000-2030, one `{year}` request per year as KP-Qt does.
 *
 * Oracle 2: Swiss Ephemeris (pyswisseph 2.10.03, `sepl_18.se1`), stations in `fixtures/retro-stations-swe.json`, made by the committed
 * generator `fixtures/gen-retro-stations-swe.py`. Both sides are compared on the TT scale (the fixture is computed on a TT Julian
 * Day, the engine's UTC station is converted with astronomy-engine's clock), so no Delta-T model enters the comparison. The
 * definition is the same on both sides: central-difference speed over +-30 min of the apparent geocentric true-of-date
 * longitude; a station is the sign change of that speed.
 *
 * Measured station differences (engine minus Swiss Ephemeris, seconds of time) over every station of 1800-1809, 1900-2100 and
 * 2190-2199 (the ranges in SWE_RANGES). Station timing is ill-conditioned: the speed is almost flat at a station, so a longitude
 * difference of a few hundredths of an arcsecond between the two ephemerides moves a station by minutes. Typical differences are
 * 100-130 s (median over 1900-2100), the worst a few hundred seconds, with no bias (mean within +-55 s):
 *   Mercury  median 128 s   p99 491 s   max 681 s   (1389 stations compared)
 *   Venus    median 101 s   p99 368 s   max 382 s   ( 275)
 *   Mars     median 115 s   p99 580 s   max 820 s   ( 206)
 *   Jupiter  median  99 s   p99 311 s   max 350 s   ( 405)
 *   Saturn   median 101 s   p99 382 s   max 473 s   ( 425)
 * The tolerances pinned below are those measured maxima plus 15 %, rounded up to 10 s. They are not to be widened. They are real
 * ephemeris differences (astronomy-engine against Swiss Ephemeris), not a defect of the station search: the engine's own speed
 * changes sign within 1 s of every station it reports (invariants below).
 *
 * What was not found: a published table of ecliptic-longitude stations that could be fetched and cited (the AstroPixels pages are
 * right-ascension tables, whose stations differ from longitude stations by days). No uncited dates are asserted.
 */

// A heavily loaded full run must not hit the 5 s default: the noon oracle and the per-planet station comparisons take 1-4 s alone.
vi.setConfig({ testTimeout: 30_000 });

type Name = 'Mercury' | 'Venus' | 'Mars' | 'Jupiter' | 'Saturn';
const NAMES: Name[] = ['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn'];

interface Win {
  retrogradeStationUtc: string;
  directStationUtc: string;
  startsBeforeRange: boolean;
  endsAfterRange: boolean;
  durationDays: number;
}
interface Resp {
  range: { days: number; [k: string]: unknown };
  method: string;
  planets: Array<{ name: Name; windows: Win[] }>;
}

const post = (body: unknown) =>
  app.request('/api/retrograde', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
async function retro(body: Record<string, unknown>): Promise<Resp> {
  const res = await post(body);
  expect(res.status, JSON.stringify(body)).toBe(200);
  return (await res.json()) as Resp;
}
const windowsOf = (r: Resp, n: Name): Win[] => r.planets.find((p) => p.name === n)!.windows;

const DAY = 86_400_000;
const NOON = 43_200_000;
const ms = (iso: string) => Date.parse(iso);
const dayStart = (iso: string) => Date.parse(iso + 'T00:00:00Z');
/** The first UTC noon at or after t, and the last noon at or before t, as UTC day numbers. */
const firstNoonDay = (t: number) => Math.ceil((t - NOON) / DAY);
const lastNoonDay = (t: number) => Math.floor((t - NOON) / DAY);
/** Julian Day TT of the engine's UTC instant, with astronomy-engine's own Delta-T. */
const jdTt = (utcMs: number) => Astronomy.MakeTime(new Date(utcMs)).tt + 2451545.0;

// ---------------------------------------------------------------------------------------------------------------------
// Oracle 1: daily-noon windows
// ---------------------------------------------------------------------------------------------------------------------

const FIRST_YEAR = 2000;
const LAST_YEAR = 2030;
/** The noon scan starts and ends beyond the compared years so no run is cut by the scan itself. */
const SCAN_FIRST_DAY = Date.UTC(1999, 5, 1) / DAY;
const SCAN_LAST_DAY = Date.UTC(2031, 6, 31) / DAY;
/** Measured: 0 days for every window of 2000-2030. The 1 day is the width of the sampling (the issue's tolerance). */
const NOON_DAY_TOL = 1;

interface Run { first: number; last: number }
const noonRuns: Record<Name, Run[]> = { Mercury: [], Venus: [], Mars: [], Jupiter: [], Saturn: [] };
const nodeAlwaysRetro = { Rahu: true, Ketu: true };
let sunMoonNeverRetro = true;
let noonSamples = 0;

const yearResponses = new Map<number, Resp>();
const union: Record<Name, Win[]> = { Mercury: [], Venus: [], Mars: [], Jupiter: [], Saturn: [] };

beforeAll(async () => {
  const open: Partial<Record<Name, number>> = {};
  for (let day = SCAN_FIRST_DAY; day <= SCAN_LAST_DAY; day++) {
    const eph = calculateEphemeris(new Date(day * DAY + NOON), { ayanamsa: 'kp_new' });
    noonSamples++;
    for (const p of eph.planets) {
      if (p.name === 'Rahu' || p.name === 'Ketu') {
        if (!p.isRetrograde) nodeAlwaysRetro[p.name] = false;
      } else if (p.name === 'Sun' || p.name === 'Moon') {
        if (p.isRetrograde) sunMoonNeverRetro = false;
      } else {
        const n = p.name as Name;
        if (p.isRetrograde && open[n] === undefined) open[n] = day;
        if (!p.isRetrograde && open[n] !== undefined) {
          noonRuns[n].push({ first: open[n]!, last: day - 1 });
          open[n] = undefined;
        }
      }
    }
  }
  for (let y = FIRST_YEAR; y <= LAST_YEAR; y++) {
    const r = await retro({ year: y });
    yearResponses.set(y, r);
    for (const n of NAMES) {
      for (const w of windowsOf(r, n)) {
        if (!union[n].some((u) => u.retrogradeStationUtc === w.retrogradeStationUtc)) union[n].push(w);
      }
    }
  }
  for (const n of NAMES) union[n].sort((a, b) => ms(a.retrogradeStationUtc) - ms(b.retrogradeStationUtc));
}, 300_000);

const inYears = (day: number) => day >= Date.UTC(FIRST_YEAR, 0, 1) / DAY && day <= Date.UTC(LAST_YEAR, 11, 31) / DAY;

describe('oracle 1: the exact stations agree with the KP-Qt daily-noon windows, 2000-2030', () => {
  it('the scan really covered every day and every planet moved both ways', () => {
    expect(noonSamples).toBe(SCAN_LAST_DAY - SCAN_FIRST_DAY + 1);
    for (const n of NAMES) expect(noonRuns[n].length).toBeGreaterThan(10);
  });

  it.each(NAMES)('%s: same number of windows, and first/last retrograde day within 1 day', (n) => {
    const oracle = noonRuns[n].filter((r) => inYears(r.first));
    const engine = union[n].filter((w) => inYears(firstNoonDay(ms(w.retrogradeStationUtc))));
    expect(engine).toHaveLength(oracle.length);
    let worst = 0;
    oracle.forEach((run, i) => {
      const w = engine[i];
      const dStart = firstNoonDay(ms(w.retrogradeStationUtc)) - run.first;
      const dEnd = lastNoonDay(ms(w.directStationUtc)) - run.last;
      worst = Math.max(worst, Math.abs(dStart), Math.abs(dEnd));
      expect(Math.abs(dStart), `${n} window ${i} start ${w.retrogradeStationUtc}`).toBeLessThanOrEqual(NOON_DAY_TOL);
      expect(Math.abs(dEnd), `${n} window ${i} end ${w.directStationUtc}`).toBeLessThanOrEqual(NOON_DAY_TOL);
    });
    // Measured 0 for all five planets; the line documents it and fails if a run is added without a matching window.
    expect(worst).toBeLessThanOrEqual(NOON_DAY_TOL);
  });

  it('the node convention: mean Rahu and Ketu are retrograde on every sampled day, Sun and Moon never are', () => {
    expect(nodeAlwaysRetro).toEqual({ Rahu: true, Ketu: true });
    expect(sunMoonNeverRetro).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Oracle 2: Swiss Ephemeris stations (TT)
// ---------------------------------------------------------------------------------------------------------------------

interface Fixture {
  provenance: { tool: string; eras: number[][] };
  stations: Record<Name, Array<['R' | 'D', number]>>;
}
const FIXTURE = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/retro-stations-swe.json', import.meta.url).href), 'utf8')
) as Fixture;

/**
 * Per planet: measured max |engine - Swiss Ephemeris| in seconds over all ranges below, plus 15 %, rounded up to 10 s.
 * Measured maxima: Mercury 681, Venus 382, Mars 820, Jupiter 350, Saturn 473 (these include the 1800s and 2190s ranges).
 */
const STATION_TOL_S: Record<Name, number> = { Mercury: 790, Venus: 440, Mars: 950, Jupiter: 410, Saturn: 550 };

/** The ranges requested for oracle 2: 1800-1809, every decade 1900-2100 in 10-year requests, 2190-2199 (all under 3660 days). */
const SWE_RANGES: Array<[string, string]> = [['1800-01-01', '1809-12-31']];
for (let y = 1900; y < 2100; y += 10) SWE_RANGES.push([`${y}-01-01`, `${y + 9}-12-31`]);
SWE_RANGES.push(['2100-01-01', '2100-12-31'], ['2190-01-01', '2199-12-31']);

describe('oracle 2: stations against Swiss Ephemeris, compared in TT', () => {
  it('the fixture carries its provenance and is Swiss Ephemeris, TT, alternating R and D', () => {
    expect(FIXTURE.provenance.tool).toMatch(/pyswisseph.*Swiss Ephemeris 2\.10\.03/);
    for (const n of NAMES) {
      const ev = FIXTURE.stations[n];
      expect(ev.length).toBeGreaterThan(100);
      for (let i = 1; i < ev.length; i++) {
        if (ev[i][1] - ev[i - 1][1] < 365) expect(ev[i][0]).not.toBe(ev[i - 1][0]);
      }
    }
  });

  it.each(NAMES)('%s: every Swiss Ephemeris station of 1800-1809, 1900-2100 and 2190-2199 has its engine station, within the measured tolerance', async (n) => {
    let compared = 0;
    let worst = 0;
    for (const [a, b] of SWE_RANGES) {
      const r = await retro({ startDate: a, endDate: b, planets: [n] });
      const lo = jdTt(dayStart(a));
      const hi = jdTt(dayStart(b) + DAY);
      const engine: Array<['R' | 'D', number]> = [];
      for (const w of windowsOf(r, n)) {
        engine.push(['R', jdTt(ms(w.retrogradeStationUtc))], ['D', jdTt(ms(w.directStationUtc))]);
      }
      // Stations within 3 days of either end may be outside the engine's windows or the fixture era; compare the interior.
      const ref = FIXTURE.stations[n].filter(([, jd]) => jd > lo + 3 && jd < hi - 3);
      const interior = engine.filter(([, jd]) => jd > lo + 3 && jd < hi - 3);
      expect(interior.length, `${n} ${a}..${b}: number of stations`).toBe(ref.length);
      for (const [kind, jd] of ref) {
        const same = engine.filter(([k]) => k === kind);
        const best = same.reduce((x, y) => (Math.abs(x[1] - jd) <= Math.abs(y[1] - jd) ? x : y));
        const seconds = Math.abs(best[1] - jd) * 86_400;
        worst = Math.max(worst, seconds);
        expect(seconds, `${n} ${kind} station near JD ${jd.toFixed(4)} (${a}..${b})`).toBeLessThanOrEqual(STATION_TOL_S[n]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(n === 'Mercury' ? 1000 : 150);
    expect(worst).toBeGreaterThan(0); // measured max: Mercury 681, Venus 382, Mars 820, Jupiter 350, Saturn 473 s
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------------------------------------------------

/** Duration bands of the Swiss Ephemeris fixture over 1800-2200 (min, max, days), widened by 0.05 d (the largest station difference is 0.0095 d, twice for one window = 0.019 d). */
const DURATION_BAND: Record<Name, [number, number]> = {
  Mercury: [19.756, 24.228],
  Venus: [40.886, 43.173],
  Mars: [59.926, 81.159],
  Jupiter: [117.468, 123.572],
  Saturn: [133.62, 141.399],
};

const speed = (n: Name, utcMs: number) =>
  calculateEphemeris(new Date(utcMs), { ayanamsa: 'kp_new' }).planets.find((p) => p.name === n)!.speedLongitudeDegPerDay;

describe('invariants of the exact-station windows, 2000-2030', () => {
  it.each(NAMES)('%s: stations alternate and increase, durations are consistent and plausible', (n) => {
    const ws = union[n];
    expect(ws.length).toBeGreaterThan(5);
    const [lo, hi] = DURATION_BAND[n];
    for (let i = 0; i < ws.length; i++) {
      const r = ms(ws[i].retrogradeStationUtc);
      const d = ms(ws[i].directStationUtc);
      expect(d).toBeGreaterThan(r);
      if (i > 0) expect(r).toBeGreaterThan(ms(ws[i - 1].directStationUtc));
      expect(Math.abs(ws[i].durationDays - (d - r) / DAY)).toBeLessThan(1e-6);
      expect(ws[i].durationDays, `${n} ${ws[i].retrogradeStationUtc}`).toBeGreaterThanOrEqual(lo - 0.05);
      expect(ws[i].durationDays, `${n} ${ws[i].retrogradeStationUtc}`).toBeLessThanOrEqual(hi + 0.05);
    }
  });

  it.each(NAMES)('%s: the speed changes sign across each station (+-6 h) and the root is within 1 s', (n) => {
    for (const w of union[n]) {
      const r = ms(w.retrogradeStationUtc);
      const d = ms(w.directStationUtc);
      const H = 6 * 3_600_000;
      expect(speed(n, r - H), `${n} before retrograde station ${w.retrogradeStationUtc}`).toBeGreaterThan(0);
      expect(speed(n, r + H), `${n} after retrograde station`).toBeLessThan(0);
      expect(speed(n, d - H), `${n} before direct station ${w.directStationUtc}`).toBeLessThan(0);
      expect(speed(n, d + H), `${n} after direct station`).toBeGreaterThan(0);
      // bisection to 1 s: the speed has opposite signs 1 s either side of the reported instant
      expect(Math.sign(speed(n, r - 1000)) * Math.sign(speed(n, r + 1000)), `${n} root near ${w.retrogradeStationUtc}`).toBe(-1);
      expect(Math.sign(speed(n, d - 1000)) * Math.sign(speed(n, d + 1000)), `${n} root near ${w.directStationUtc}`).toBe(-1);
    }
  });

  it('typical retrograde durations: Mercury about 20-24 days, Venus about 41-43, Saturn about 134-141', () => {
    const mean = (n: Name) => union[n].reduce((s, w) => s + w.durationDays, 0) / union[n].length;
    expect(mean('Mercury')).toBeGreaterThan(20);
    expect(mean('Mercury')).toBeLessThan(24);
    expect(mean('Venus')).toBeGreaterThan(40);
    expect(mean('Venus')).toBeLessThan(44);
    expect(mean('Saturn')).toBeGreaterThan(134);
    expect(mean('Saturn')).toBeLessThan(141);
  });
});

describe('straddling windows: stations are never clipped; the flags say what the range cut', () => {
  const lo = (y: number) => Date.UTC(y, 0, 1);
  it('every window of every year: the flags equal the comparison of the stations with the range, windows overlap the year, and the year lists exactly the windows that overlap it', () => {
    let straddlers = 0;
    for (let y = FIRST_YEAR; y <= LAST_YEAR; y++) {
      const r = yearResponses.get(y)!;
      expect(r.method).toBe('exact_station');
      expect(r.range.days).toBe((lo(y + 1) - lo(y)) / DAY);
      for (const n of NAMES) {
        const got = windowsOf(r, n);
        for (const w of got) {
          const a = ms(w.retrogradeStationUtc);
          const b = ms(w.directStationUtc);
          expect(w.startsBeforeRange, `${n} ${y} ${w.retrogradeStationUtc}`).toBe(a < lo(y));
          expect(w.endsAfterRange, `${n} ${y} ${w.directStationUtc}`).toBe(b >= lo(y + 1));
          expect(a < lo(y + 1) && b >= lo(y)).toBe(true);
          if (w.startsBeforeRange || w.endsAfterRange) straddlers++;
        }
        const expected = union[n].filter((w) => ms(w.retrogradeStationUtc) < lo(y + 1) && ms(w.directStationUtc) >= lo(y));
        expect(got.map((w) => w.retrogradeStationUtc), `${n} ${y}`).toEqual(expected.map((w) => w.retrogradeStationUtc));
      }
    }
    expect(straddlers).toBeGreaterThan(20); // Mercury, Venus, Mars, Jupiter and Saturn windows cross a New Year often
  });

  it('a window crossing New Year appears in both years with the same stations', () => {
    // Mercury's 2000-2030 windows: take the first one that crosses a 1 January
    const crossing = union.Mercury.find((w) => new Date(ms(w.retrogradeStationUtc)).getUTCFullYear() !== new Date(ms(w.directStationUtc)).getUTCFullYear())!;
    expect(crossing).toBeDefined();
    const y0 = new Date(ms(crossing.retrogradeStationUtc)).getUTCFullYear();
    const first = windowsOf(yearResponses.get(y0)!, 'Mercury').find((w) => w.retrogradeStationUtc === crossing.retrogradeStationUtc)!;
    const second = windowsOf(yearResponses.get(y0 + 1)!, 'Mercury').find((w) => w.retrogradeStationUtc === crossing.retrogradeStationUtc)!;
    expect(first.directStationUtc).toBe(second.directStationUtc);
    expect(first).toMatchObject({ startsBeforeRange: false, endsAfterRange: true });
    expect(second).toMatchObject({ startsBeforeRange: true, endsAfterRange: false });
  });

  it('Mercury 2025: a range that starts and ends inside the retrograde of 2025-03-15 .. 2025-04-07 gets the whole window, both flags set', async () => {
    const r = await retro({ startDate: '2025-03-20', endDate: '2025-04-01', planets: ['Mercury'] });
    const w = windowsOf(r, 'Mercury');
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ startsBeforeRange: true, endsAfterRange: true });
    expect(w[0].retrogradeStationUtc.slice(0, 10)).toBe('2025-03-15');
    expect(w[0].directStationUtc.slice(0, 10)).toBe('2025-04-07');
    // a single day in the middle behaves the same
    const one = await retro({ startDate: '2025-03-25', endDate: '2025-03-25', planets: ['Mercury'] });
    expect(windowsOf(one, 'Mercury')).toHaveLength(1);
  });

  it('Mercury 2025: the range before the window sees the open end, the range after sees the open start, the gap sees none', async () => {
    const before = windowsOf(await retro({ startDate: '2025-03-01', endDate: '2025-03-20', planets: ['Mercury'] }), 'Mercury');
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ startsBeforeRange: false, endsAfterRange: true });
    const after = windowsOf(await retro({ startDate: '2025-04-01', endDate: '2025-04-30', planets: ['Mercury'] }), 'Mercury');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ startsBeforeRange: true, endsAfterRange: false });
    expect(after[0].retrogradeStationUtc).toBe(before[0].retrogradeStationUtc);
    const gap = await retro({ startDate: '2025-04-10', endDate: '2025-07-10', planets: ['Mercury'] });
    expect(windowsOf(gap, 'Mercury')).toEqual([]);
  });

  it('Saturn is retrograde for about 138 days: a one-day range in the middle needs the 200-day search back and forward', async () => {
    // Saturn 2025: retrograde 2025-07-13 .. 2025-11-28 (Swiss Ephemeris fixture, day level)
    const r = await retro({ startDate: '2025-09-10', endDate: '2025-09-10', planets: ['Saturn'] });
    const w = windowsOf(r, 'Saturn');
    expect(w).toHaveLength(1);
    expect(w[0].retrogradeStationUtc.slice(0, 10)).toBe('2025-07-13');
    expect(w[0].directStationUtc.slice(0, 10)).toBe('2025-11-28');
    expect(w[0]).toMatchObject({ startsBeforeRange: true, endsAfterRange: true });
    expect(w[0].durationDays).toBeGreaterThan(133);
  });

  it('a planet with no retrograde in a range has an empty list, not a placeholder row', async () => {
    const r = await retro({ startDate: '2025-04-10', endDate: '2025-04-20' });
    expect(r.planets.map((p) => p.name)).toEqual(NAMES);
    expect(windowsOf(r, 'Mercury')).toEqual([]);
    expect(windowsOf(r, 'Saturn')).toHaveLength(0); // Saturn is direct in April 2025 (retrograde July-November)
    expect(windowsOf(r, 'Venus')).toHaveLength(1); // Venus retrograde 2025-03-02 .. 2025-04-13
  });
});

describe('supported years', () => {
  it('1800: the window open at the start of the first supported year is found by searching back into 1799, at the Swiss Ephemeris station', async () => {
    const r = await retro({ year: 1800, planets: ['Mercury'] });
    const ws = windowsOf(r, 'Mercury');
    expect(ws.length).toBeGreaterThanOrEqual(3);
    // fixture: Mercury's first station in 1800 is a direct station, JD 2378501.6701 TT (1800-01-06)
    expect(FIXTURE.stations.Mercury[0][0]).toBe('D');
    const first = ws[0];
    expect(first.startsBeforeRange).toBe(true);
    expect(Math.abs(jdTt(ms(first.directStationUtc)) - FIXTURE.stations.Mercury[0][1]) * 86_400).toBeLessThanOrEqual(STATION_TOL_S.Mercury);
  });

  it('2200: the last supported year answers for all five planets, stations in order, the last window may end after the range', async () => {
    const r = await retro({ year: 2200 });
    expect(r.planets.map((p) => p.name)).toEqual(NAMES);
    let total = 0;
    for (const n of NAMES) {
      const ws = windowsOf(r, n);
      total += ws.length;
      for (let i = 0; i < ws.length; i++) {
        expect(ms(ws[i].directStationUtc)).toBeGreaterThan(ms(ws[i].retrogradeStationUtc));
        if (i > 0) expect(ms(ws[i].retrogradeStationUtc)).toBeGreaterThan(ms(ws[i - 1].directStationUtc));
      }
    }
    expect(windowsOf(r, 'Mercury').length).toBeGreaterThanOrEqual(3);
    expect(total).toBeGreaterThanOrEqual(5);
  });
});
