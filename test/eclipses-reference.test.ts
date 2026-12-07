import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as Astronomy from 'astronomy-engine';
import app from '../src/index.js';
import { calculateEphemeris, calculateMeanLunarNode } from '../src/engine/ephemeris.js';

/**
 * Eclipse search (work package `retro-eclipse`, #146), checked against sources that are independent of the code:
 *
 * 1. NASA Five Millennium Catalog of Solar Eclipses, column "TD of Greatest Eclipse" (Espenak and Meeus, NASA/TP-2006-214141),
 *    https://eclipse.gsfc.nasa.gov/SEcat5/SE1901-2000.html and https://eclipse.gsfc.nasa.gov/SEcat5/SE2001-2100.html, and the Five
 *    Millennium Canon of Lunar Eclipses (same column) https://eclipse.gsfc.nasa.gov/LEcat5/LE1901-2000.html and
 *    https://eclipse.gsfc.nasa.gov/LEcat5/LE2001-2100.html. Every solar and lunar eclipse of 2000-2030 is in the tables below
 *    (fetched 2026-12-07; the third column is the catalogue's own "Ecl. Type" code). The TD time is compared with the engine's
 *    peak converted to TT with astronomy-engine's clock (TD of the catalogue = TT here), so NASA's rounded Delta-T column is not used.
 *    "Greatest eclipse" is NASA's definition (solar: shaft of the shadow axis closest to the Earth's centre; lunar: the Moon closest to
 *    the axis of the umbra), the same definition astronomy-engine uses.
 * 2. KP-Qt's own anchors, `src/selftest.cpp:291-366` (the screenshot rows of issue #83, UT, tolerance 30 s, the source's own).
 * 3. KP-Qt `src/selftest.cpp:242-287`: 2000 has exactly 4 solar (all partial: Feb 5, Jul 1, Jul 31, Dec 25) and 2 total lunar
 *    (Jan 21, Jul 16) eclipses.
 *
 * Residuals measured over all 70 solar and 71 lunar eclipses of 2000-2030 (engine peak minus NASA TD, TT seconds), the
 * tolerances below are the measured maximum plus a stated margin, never widened afterwards:
 *   solar  max |r| 4.50 s (partial 4.48, total 4.50, annular 3.07, hybrid 2.38)         -> SOLAR_TOL_S = 6   (NASA rounds to 1 s)
 *   lunar  total 4.07 s, partial 7.18 s, penumbral 14.30 s (2002-06-24, shallow, ill-conditioned) -> 6 / 10 / 20
 * The same comparison over 1901-2100 gave 9.03 s (solar) and 14.30 s (lunar); only 2000-2030 is pinned here.
 * KP-Qt anchors vs the engine (UT): +10.79 .. +22.94 s (max 22.94 s on 2026-02-17); astronomy-engine's Delta-T at those dates is
 * 74.6 .. 76.0 s. Part of that spread is the anchors' own source (a screenshot), NASA's TD for 2025-03-29 minus Delta-T is 10:47:21 UT.
 *
 * Kind conventions (owner Q3): a NASA hybrid (H, H3: 2005-04-08, 2013-11-03, 2023-04-20) is reported with astronomy-engine's
 * kind, 'total' in all three; that is asserted below.
 * NOT a convention, a disagreement with the catalogue (issue #150): NASA types A-, A+, T-, T+ (non-central annular/total, "Ecl.
 * Type" key https://eclipse.gsfc.nasa.gov/SEcat5/SEcatkey.html) come back 'partial' from the engine, and two lunar eclipses with
 * umbral magnitude -0.0017 / -0.0031 come back 'partial' where NASA says penumbral. In 2000-2030 only 2014-04-29 (A-) is affected.
 * The 70-row loops below therefore skip the non-central rows, and `it.fails` tests state the NASA kind for all 10 events of
 * 1901-2100; `it.fails` turns red the day the engine agrees with NASA, which is the cue to delete the marker.
 *
 * Range semantics (issue #146 spec, KP-Qt `livedata.cpp:1666-1668`): `startDate` and `endDate` are LOCAL civil dates at the fixed
 * `utcOffsetHours`, both inclusive, i.e. the half-open instant range [startDate 00:00 local, endDate+1 00:00 local). With offset 0
 * this is the UTC day, so the offset-0 searches below are unaffected; the "local date range" tests use other offsets.
 *
 * The tests go through `POST /api/eclipses`, the contract of the package, not through internal exports.
 */

// Loaded full runs must not hit the 5 s default (the file's own requests take well under 1 s each).
vi.setConfig({ testTimeout: 30_000 });

const SOLAR_TOL_S = 6;
const LUNAR_TOTAL_TOL_S = 6;
const LUNAR_PARTIAL_TOL_S = 10;
const LUNAR_PENUMBRAL_TOL_S = 20;
const ANCHOR_TOL_S = 30;
/** Measured 0.139 deg (solar, new moon) and 0.151 deg (lunar, full moon) over 2000-2030; margin 0.1. */
const PHASE_TOL_DEG = 0.25;
/** Measured max Sun-to-mean-node distance at the peak: 16.50 deg (solar), 18.17 deg (lunar); margins 0.5 and 0.8. */
const SOLAR_NODE_TOL_DEG = 17;
const LUNAR_NODE_TOL_DEG = 19;
/** Measured minimum gap between two eclipses of one type: 29.28 d (solar), 29.34 d (lunar). */
const MIN_SAME_TYPE_GAP_DAYS = 29.2;

interface Position { tropicalLongitude: number; siderealLongitude: number }
interface Eclipse {
  type: 'solar' | 'lunar';
  kind: 'partial' | 'annular' | 'total' | 'penumbral';
  label: string;
  peakUtc: string;
  peakLocal: string;
  julianDayUt: number;
  obscuration?: number;
  latitude?: number;
  longitude?: number;
  sun?: Position;
  moon?: Position;
}
interface EclipseResponse { count: number; eclipses: Eclipse[]; [k: string]: unknown }

const post = (body: unknown) =>
  app.request('/api/eclipses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

async function search(startDate: string, endDate: string, extra: Record<string, unknown> = {}): Promise<EclipseResponse> {
  const res = await post({ startDate, endDate, utcOffsetHours: 0, ...extra });
  expect(res.status, `${startDate}..${endDate}`).toBe(200);
  return (await res.json()) as EclipseResponse;
}

const J2000_MS = Date.UTC(2000, 0, 1, 12);
/** Days since J2000 on the TT scale for the engine's UTC peak, with astronomy-engine's own Delta-T. */
const engineTt = (e: Eclipse) => Astronomy.MakeTime(new Date(e.peakUtc)).tt;
/** NASA's TD date and time as days since J2000 (TD is read as TT). */
function nasaTt(row: readonly [string, string, string]): number {
  const [y, m, d] = row[0].split('-').map(Number);
  const [hh, mm, ss] = row[1].split(':').map(Number);
  return (Date.UTC(y, m - 1, d, hh, mm, ss) - J2000_MS) / 86_400_000;
}
/** NASA solar types A+, A-, T+, T-: non-central umbral eclipses (#150). */
const NON_CENTRAL = /^[AT][+-]$/;
const wrap180 = (x: number) => ((((x + 180) % 360) + 360) % 360) - 180;

function solarKind(type: string): Eclipse['kind'] {
  // NASA's first character is the class, also for the non-central types A+, A-, T+, T- (key: SEcatkey.html).
  if (type.startsWith('A')) return 'annular';
  if (type.startsWith('T')) return 'total';
  if (type.startsWith('H')) return 'total'; // hybrid: astronomy-engine's kind (owner Q3)
  return 'partial'; // P, Pb, Pe
}
function lunarKind(type: string): Eclipse['kind'] {
  if (type.startsWith('N')) return 'penumbral';
  if (type.startsWith('P')) return 'partial';
  return 'total'; // T, T+, T-
}

/** [UTC calendar date of the greatest eclipse in TD, "TD of Greatest Eclipse", NASA "Ecl. Type"] */
const NASA_SOLAR: ReadonlyArray<readonly [string, string, string]> = [
  ['2000-02-05', '12:50:27', 'P'],
  ['2000-07-01', '19:33:34', 'P'],
  ['2000-07-31', '02:14:08', 'P'],
  ['2000-12-25', '17:35:57', 'P'],
  ['2001-06-21', '12:04:46', 'T'],
  ['2001-12-14', '20:53:01', 'A'],
  ['2002-06-10', '23:45:22', 'A'],
  ['2002-12-04', '07:32:16', 'T'],
  ['2003-05-31', '04:09:22', 'An'],
  ['2003-11-23', '22:50:22', 'T'],
  ['2004-04-19', '13:35:05', 'P'],
  ['2004-10-14', '03:00:23', 'P'],
  ['2005-04-08', '20:36:51', 'H'],
  ['2005-10-03', '10:32:47', 'A'],
  ['2006-03-29', '10:12:23', 'T'],
  ['2006-09-22', '11:41:16', 'A'],
  ['2007-03-19', '02:32:57', 'P'],
  ['2007-09-11', '12:32:24', 'P'],
  ['2008-02-07', '03:56:10', 'A'],
  ['2008-08-01', '10:22:12', 'T'],
  ['2009-01-26', '07:59:45', 'A'],
  ['2009-07-22', '02:36:25', 'T'],
  ['2010-01-15', '07:07:39', 'A'],
  ['2010-07-11', '19:34:38', 'T'],
  ['2011-01-04', '08:51:42', 'P'],
  ['2011-06-01', '21:17:18', 'P'],
  ['2011-07-01', '08:39:30', 'Pb'],
  ['2011-11-25', '06:21:24', 'P'],
  ['2012-05-20', '23:53:54', 'A'],
  ['2012-11-13', '22:12:55', 'T'],
  ['2013-05-10', '00:26:20', 'A'],
  ['2013-11-03', '12:47:36', 'H3'],
  ['2014-04-29', '06:04:33', 'A-'],
  ['2014-10-23', '21:45:39', 'P'],
  ['2015-03-20', '09:46:47', 'T'],
  ['2015-09-13', '06:55:19', 'P'],
  ['2016-03-09', '01:58:19', 'T'],
  ['2016-09-01', '09:08:02', 'A'],
  ['2017-02-26', '14:54:33', 'A'],
  ['2017-08-21', '18:26:40', 'T'],
  ['2018-02-15', '20:52:33', 'P'],
  ['2018-07-13', '03:02:16', 'P'],
  ['2018-08-11', '09:47:28', 'P'],
  ['2019-01-06', '01:42:38', 'P'],
  ['2019-07-02', '19:24:07', 'T'],
  ['2019-12-26', '05:18:53', 'A'],
  ['2020-06-21', '06:41:15', 'Am'],
  ['2020-12-14', '16:14:39', 'T'],
  ['2021-06-10', '10:43:07', 'A'],
  ['2021-12-04', '07:34:38', 'T'],
  ['2022-04-30', '20:42:36', 'P'],
  ['2022-10-25', '11:01:20', 'P'],
  ['2023-04-20', '04:17:56', 'H'],
  ['2023-10-14', '18:00:41', 'A'],
  ['2024-04-08', '18:18:29', 'T'],
  ['2024-10-02', '18:46:13', 'A'],
  ['2025-03-29', '10:48:36', 'P'],
  ['2025-09-21', '19:43:04', 'P'],
  ['2026-02-17', '12:13:06', 'A'],
  ['2026-08-12', '17:47:06', 'T'],
  ['2027-02-06', '16:00:48', 'A'],
  ['2027-08-02', '10:07:50', 'T'],
  ['2028-01-26', '15:08:59', 'A'],
  ['2028-07-22', '02:56:40', 'T'],
  ['2029-01-14', '17:13:48', 'P'],
  ['2029-06-12', '04:06:13', 'P'],
  ['2029-07-11', '15:37:19', 'P'],
  ['2029-12-05', '15:03:58', 'P'],
  ['2030-06-01', '06:29:13', 'A'],
  ['2030-11-25', '06:51:37', 'T'],
];

/** NASA Five Millennium Canon of Lunar Eclipses, same columns. */
const NASA_LUNAR: ReadonlyArray<readonly [string, string, string]> = [
  ['2000-01-21', '04:44:34', 'T'],
  ['2000-07-16', '13:56:39', 'T+'],
  ['2001-01-09', '20:21:40', 'T'],
  ['2001-07-05', '14:56:23', 'P'],
  ['2001-12-30', '10:30:22', 'N'],
  ['2002-05-26', '12:04:26', 'N'],
  ['2002-06-24', '21:28:13', 'N'],
  ['2002-11-20', '01:47:40', 'N'],
  ['2003-05-16', '03:41:13', 'T'],
  ['2003-11-09', '01:19:38', 'T'],
  ['2004-05-04', '20:31:17', 'T'],
  ['2004-10-28', '03:05:11', 'T'],
  ['2005-04-24', '09:55:55', 'N'],
  ['2005-10-17', '12:04:27', 'P'],
  ['2006-03-14', '23:48:34', 'Nx'],
  ['2006-09-07', '18:52:25', 'P'],
  ['2007-03-03', '23:21:59', 'T'],
  ['2007-08-28', '10:38:27', 'T-'],
  ['2008-02-21', '03:27:09', 'T'],
  ['2008-08-16', '21:11:12', 'P'],
  ['2009-02-09', '14:39:22', 'N'],
  ['2009-07-07', '09:39:43', 'N'],
  ['2009-08-06', '00:40:18', 'N'],
  ['2009-12-31', '19:23:46', 'P'],
  ['2010-06-26', '11:39:34', 'P'],
  ['2010-12-21', '08:18:04', 'T'],
  ['2011-06-15', '20:13:43', 'T+'],
  ['2011-12-10', '14:32:56', 'T'],
  ['2012-06-04', '11:04:20', 'P'],
  ['2012-11-28', '14:34:07', 'N'],
  ['2013-04-25', '20:08:38', 'P'],
  ['2013-05-25', '04:11:06', 'Nb'],
  ['2013-10-18', '23:51:25', 'N'],
  ['2014-04-15', '07:46:48', 'T'],
  ['2014-10-08', '10:55:44', 'T'],
  ['2015-04-04', '12:01:24', 'T'],
  ['2015-09-28', '02:48:17', 'T'],
  ['2016-03-23', '11:48:21', 'N'],
  ['2016-09-16', '18:55:27', 'N'],
  ['2017-02-11', '00:45:03', 'N'],
  ['2017-08-07', '18:21:38', 'P'],
  ['2018-01-31', '13:31:00', 'T'],
  ['2018-07-27', '20:22:54', 'T+'],
  ['2019-01-21', '05:13:27', 'T'],
  ['2019-07-16', '21:31:55', 'P'],
  ['2020-01-10', '19:11:11', 'N'],
  ['2020-06-05', '19:26:14', 'N'],
  ['2020-07-05', '04:31:12', 'N'],
  ['2020-11-30', '09:44:01', 'N'],
  ['2021-05-26', '11:19:53', 'T'],
  ['2021-11-19', '09:04:06', 'P'],
  ['2022-05-16', '04:12:42', 'T-'],
  ['2022-11-08', '11:00:22', 'T+'],
  ['2023-05-05', '17:24:05', 'N'],
  ['2023-10-28', '20:15:18', 'P'],
  ['2024-03-25', '07:13:59', 'N'],
  ['2024-09-18', '02:45:25', 'P'],
  ['2025-03-14', '06:59:56', 'T'],
  ['2025-09-07', '18:12:58', 'T'],
  ['2026-03-03', '11:34:52', 'T'],
  ['2026-08-28', '04:14:04', 'P'],
  ['2027-02-20', '23:14:06', 'N'],
  ['2027-07-18', '16:04:09', 'Ne'],
  ['2027-08-17', '07:14:59', 'N'],
  ['2028-01-12', '04:14:13', 'P'],
  ['2028-07-06', '18:20:57', 'P'],
  ['2028-12-31', '16:53:15', 'T'],
  ['2029-06-26', '03:23:22', 'T+'],
  ['2029-12-20', '22:43:12', 'T'],
  ['2030-06-15', '18:34:34', 'P'],
  ['2030-12-09', '22:28:51', 'N'],
];

let solar: Eclipse[] = [];
let lunar: Eclipse[] = [];

beforeAll(async () => {
  // Two requests per kind keep each range well inside the 25-year cap.
  const all: Eclipse[] = [];
  for (const [a, b] of [['2000-01-01', '2014-12-31'], ['2015-01-01', '2030-12-31']]) {
    all.push(...(await search(a, b)).eclipses);
  }
  solar = all.filter((e) => e.type === 'solar');
  lunar = all.filter((e) => e.type === 'lunar');
}, 120_000);

/** The engine event matching a NASA row: nearest in time, and it must be within one day. */
function matchEvent(events: Eclipse[], row: readonly [string, string, string]): Eclipse {
  const t = nasaTt(row);
  const best = events.reduce((a, b) => (Math.abs(engineTt(a) - t) <= Math.abs(engineTt(b) - t) ? a : b));
  expect(Math.abs(engineTt(best) - t), `no engine eclipse near NASA ${row[0]}`).toBeLessThan(1);
  return best;
}

describe('eclipses 2000-2030 against the NASA catalogue (one to one)', () => {
  it('the tables hold the counts the catalogues state: 70 solar and 71 lunar eclipses in 31 years', () => {
    expect(NASA_SOLAR).toHaveLength(70);
    expect(NASA_LUNAR).toHaveLength(71);
  });

  it('solar: same number of events, each NASA eclipse matched, no extra engine eclipse', () => {
    expect(solar).toHaveLength(NASA_SOLAR.length);
    const used = new Set<Eclipse>();
    for (const row of NASA_SOLAR) used.add(matchEvent(solar, row));
    expect(used.size).toBe(NASA_SOLAR.length);
  });

  it('lunar: same number of events, each NASA eclipse matched, no extra engine eclipse', () => {
    expect(lunar).toHaveLength(NASA_LUNAR.length);
    const used = new Set<Eclipse>();
    for (const row of NASA_LUNAR) used.add(matchEvent(lunar, row));
    expect(used.size).toBe(NASA_LUNAR.length);
  });

  it(`solar greatest-eclipse time within ${SOLAR_TOL_S} s of NASA TD (TT), kind from the NASA type`, () => {
    let worst = 0;
    for (const row of NASA_SOLAR) {
      const e = matchEvent(solar, row);
      const residual = (engineTt(e) - nasaTt(row)) * 86_400;
      worst = Math.max(worst, Math.abs(residual));
      expect(Math.abs(residual), `${row[0]} ${row[2]} residual ${residual.toFixed(2)} s`).toBeLessThanOrEqual(SOLAR_TOL_S);
      if (!NON_CENTRAL.test(row[2])) expect(e.kind, `${row[0]} NASA ${row[2]}`).toBe(solarKind(row[2])); // #150 for the others
      expect(e.label).toBe('Solar ' + e.kind[0].toUpperCase() + e.kind.slice(1));
    }
    expect(worst).toBeGreaterThan(0); // the comparison ran
  });

  it('lunar greatest-eclipse time within the per-kind tolerance of NASA TD (TT), kind from the NASA type', () => {
    const tol = { total: LUNAR_TOTAL_TOL_S, partial: LUNAR_PARTIAL_TOL_S, penumbral: LUNAR_PENUMBRAL_TOL_S } as const;
    for (const row of NASA_LUNAR) {
      const e = matchEvent(lunar, row);
      const residual = (engineTt(e) - nasaTt(row)) * 86_400;
      expect(e.kind, `${row[0]} NASA ${row[2]}`).toBe(lunarKind(row[2]));
      expect(Math.abs(residual), `${row[0]} ${row[2]} residual ${residual.toFixed(2)} s`).toBeLessThanOrEqual(
        tol[e.kind as keyof typeof tol]
      );
      expect(e.label).toBe('Lunar ' + e.kind[0].toUpperCase() + e.kind.slice(1));
    }
  });

  it('hybrids (NASA H) are reported with astronomy-engine\'s kind, total (owner Q3)', () => {
    const hybrids = NASA_SOLAR.filter((r) => r[2].startsWith('H'));
    expect(hybrids.map((r) => r[0])).toEqual(['2005-04-08', '2013-11-03', '2023-04-20']);
    for (const r of hybrids) expect(matchEvent(solar, r).kind, r[0]).toBe('total');
  });

  it('the only non-central umbral eclipse of 2000-2030 is 2014-04-29 (NASA A-), skipped in the kind loop above (#150)', () => {
    expect(NASA_SOLAR.filter((r) => NON_CENTRAL.test(r[2])).map((r) => [r[0], r[2]])).toEqual([['2014-04-29', 'A-']]);
  });
});

/**
 * The ten events of issue #150. `it.fails` below passes on ANY throw (a 500, a count of 0), so first state today's behaviour
 * positively, outside `it.fails`: exactly one event in a one-day range, kind 'partial', and a peak within PIN_TOL_S of NASA's TD
 * (TT). Measured residuals of the ten: solar -2.10 .. +1.37 s, lunar -1.00 and +1.65 s; pinned 5 s (measured max 2.10 plus margin).
 * NASA TD times: SE1901-2000 / SE2001-2100 and LE1901-2000 / LE2001-2100, the "TD of Greatest Eclipse" column.
 * For the two lunar events the engine's `partial` is astronomy-engine's umbral shadow convention against NASA's umbral magnitudes
 * -0.0017 (1988-03-03) and -0.0031 (2042-09-29): the Moon misses the umbra by 0.2-0.3 % of its diameter in NASA's model.
 */
const PIN_TOL_S = 5;
const TEN: Array<['solar' | 'lunar', string, string, string, Eclipse['kind']]> = [
  // [type, UTC date, NASA type, NASA TD of greatest eclipse, NASA kind]
  ['solar', '1928-05-19', 'T-', '13:24:20', 'total'],
  ['solar', '1950-03-18', 'A-', '15:32:01', 'annular'],
  ['solar', '1957-04-30', 'A+', '00:05:28', 'annular'],
  ['solar', '1957-10-23', 'T-', '04:54:02', 'total'],
  ['solar', '1967-11-02', 'T-', '05:38:56', 'total'],
  ['solar', '2014-04-29', 'A-', '06:04:33', 'annular'],
  ['solar', '2043-04-09', 'T+', '18:57:49', 'total'],
  ['solar', '2043-10-03', 'A-', '03:01:49', 'annular'],
  ['lunar', '1988-03-03', 'Nx', '16:13:41', 'penumbral'],
  ['lunar', '2042-09-29', 'N', '10:45:47', 'penumbral'],
];

describe('the ten #150 events today: one event, kind partial, time as NASA (positive pins, not it.fails)', () => {
  it.each(TEN)('%s %s (NASA %s %s): count 1, partial, peak within 5 s of NASA TD', async (type, date, _nasaType, td) => {
    const r = await search(date, date, { kinds: [type] });
    expect(r.count).toBe(1);
    const e = r.eclipses[0];
    expect(e.type).toBe(type);
    expect(e.kind).toBe('partial');
    const residual = (engineTt(e) - nasaTt([date, td, ''])) * 86_400;
    expect(Math.abs(residual), `residual ${residual.toFixed(2)} s`).toBeLessThanOrEqual(PIN_TOL_S);
  });
});

/**
 * Known disagreement with the catalogue, issue #150: the NASA kind is the expectation; the engine says 'partial'. Each row is the
 * NASA "Ecl. Type" of SE1901-2000 / SE2001-2100 (solar) or LE1901-2000 / LE2001-2100 (lunar).
 */
describe('KNOWN DISAGREEMENT #150: NASA kind where the engine differs', () => {
  // Only the kind is expected to differ; the positive pins above fail first if the count, type or time ever break.
  it.fails.each(TEN)('%s %s (NASA %s %s) is, per NASA, %s', async (type, date, _nasaType, _td, kind) => {
    const r = await search(date, date, { kinds: [type] });
    expect(r.count).toBe(1);
    expect(r.eclipses[0].kind).toBe(kind);
  });
});

describe('named NASA eclipses (kind and date, written out)', () => {
  const SOLAR_NAMED: Array<[string, Eclipse['kind']]> = [
    ['2017-08-21', 'total'],
    ['2024-04-08', 'total'],
    ['2024-10-02', 'annular'],
    ['2021-06-10', 'annular'],
    ['2019-12-26', 'annular'],
    ['2023-04-20', 'total'], // NASA: hybrid; astronomy-engine's kind (owner Q3)
  ];
  const LUNAR_NAMED: Array<[string, Eclipse['kind']]> = [
    ['2022-11-08', 'total'],
    ['2018-07-27', 'total'],
    ['2019-01-21', 'total'],
    ['2025-03-14', 'total'],
    ['2025-09-07', 'total'],
    ['2026-03-03', 'total'],
    ['2024-03-25', 'penumbral'],
    ['2027-02-20', 'penumbral'],
  ];
  it.each(SOLAR_NAMED)('solar %s is %s', (date, kind) => {
    const hits = solar.filter((e) => e.peakUtc.startsWith(date));
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe(kind);
  });
  it.each(LUNAR_NAMED)('lunar %s is %s', (date, kind) => {
    const hits = lunar.filter((e) => e.peakUtc.startsWith(date));
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe(kind);
  });
});

describe('KP-Qt anchors (selftest.cpp:291-366, UT, tolerance 30 s)', () => {
  const ANCHORS: Array<[string, string, Eclipse['kind']]> = [
    ['2025-03-29', '10:47:04', 'partial'],
    ['2025-09-21', '19:41:37', 'partial'],
    ['2026-02-17', '12:11:31', 'annular'],
    ['2026-08-12', '17:45:36', 'total'],
    ['2027-02-06', '15:59:15', 'annular'],
    ['2027-08-02', '10:06:17', 'total'],
  ];

  it('exactly 6 solar eclipses from 2025-01-01 to 2027-12-31, in this order, and the 2023-04-20 one is a single event', async () => {
    const r = await search('2025-01-01', '2027-12-31', { kinds: ['solar'] });
    expect(r.count).toBe(6);
    expect(r.eclipses.map((e) => e.peakUtc.slice(0, 10))).toEqual(ANCHORS.map((a) => a[0]));
    const april2023 = await search('2023-04-01', '2023-04-30', { kinds: ['solar'] });
    expect(april2023.count).toBe(1);
  });

  it.each(ANCHORS)('%s %s UT (%s) within 30 s; measured +10.79 .. +22.94 s over the six', async (date, time, kind) => {
    const r = await search(date, date, { kinds: ['solar'] });
    expect(r.count).toBe(1);
    const e = r.eclipses[0];
    const residual = (Date.parse(e.peakUtc) - Date.parse(`${date}T${time}Z`)) / 1000;
    expect(Math.abs(residual), `residual ${residual.toFixed(2)} s`).toBeLessThanOrEqual(ANCHOR_TOL_S);
    expect(e.kind).toBe(kind);
  });
});

describe('the year 2000 (selftest.cpp:242-287)', () => {
  it('4 partial solar eclipses (Feb 5, Jul 1, Jul 31, Dec 25) and 2 total lunar (Jan 21, Jul 16)', async () => {
    const r = await search('2000-01-01', '2000-12-31');
    const s = r.eclipses.filter((e) => e.type === 'solar');
    const l = r.eclipses.filter((e) => e.type === 'lunar');
    expect(s.map((e) => e.peakUtc.slice(5, 10))).toEqual(['02-05', '07-01', '07-31', '12-25']);
    expect(s.every((e) => e.kind === 'partial' && e.label === 'Solar Partial')).toBe(true);
    expect(l.map((e) => e.peakUtc.slice(5, 10))).toEqual(['01-21', '07-16']);
    expect(l.every((e) => e.kind === 'total' && e.label === 'Lunar Total')).toBe(true);
    expect(r.count).toBe(6);
  });
});

describe('local time and local date ranges (eclipsesearch.cpp:41-56, livedata.cpp:1666-1668)', () => {
  it('2025-09-21 19:41 UT at UTC+8 is the 22nd, 03:41, seconds rounded; the range is the LOCAL date 2025-09-22', async () => {
    const r = await search('2025-09-22', '2025-09-22', { kinds: ['solar'], utcOffsetHours: 8 });
    expect(r.count).toBe(1);
    expect(r.eclipses[0].peakUtc).toMatch(/^2025-09-21T19:41:4[89]/); // engine peak 19:41:48.9
    expect(r.eclipses[0].peakLocal).toBe('2025-09-22T03:41:49+08:00');
  });

  it('the same eclipse is NOT in the local date 2025-09-21 at UTC+8 (that day ends at 16:00 UT)', async () => {
    const r = await search('2025-09-21', '2025-09-21', { kinds: ['solar'], utcOffsetHours: 8 });
    expect(r.count).toBe(0);
    expect(r.eclipses).toEqual([]);
  });

  it('the range echoes its local dates, offset and the instants it covers: [00:00 local of startDate, 00:00 local after endDate)', async () => {
    const r = await search('2025-09-22', '2025-09-22', { kinds: ['solar'], utcOffsetHours: 8 });
    const range = r.range as { startDate: string; endDate: string; utcOffsetHours?: number; startUtc: string; endExclusiveUtc: string };
    expect(range.startDate).toBe('2025-09-22');
    expect(range.endDate).toBe('2025-09-22');
    expect(range.utcOffsetHours ?? (r as { utcOffsetHours?: number }).utcOffsetHours).toBe(8);
    expect(Date.parse(range.startUtc)).toBe(Date.parse('2025-09-21T16:00:00Z'));
    expect(Date.parse(range.endExclusiveUtc)).toBe(Date.parse('2025-09-22T16:00:00Z'));
  });

  it('a negative offset: 2025-03-29 10:47 UT at -5.5 is 05:17 on the 29th; at -12 it is 22:47 on the 28th, so it belongs to the local 28th only', async () => {
    const a = await search('2025-03-29', '2025-03-29', { kinds: ['solar'], utcOffsetHours: -5.5 });
    expect(a.count).toBe(1);
    expect(a.eclipses[0].peakLocal).toMatch(/^2025-03-29T05:17:\d\d-05:30$/);
    const onThe28th = await search('2025-03-28', '2025-03-28', { kinds: ['solar'], utcOffsetHours: -12 });
    expect(onThe28th.count).toBe(1);
    expect(onThe28th.eclipses[0].peakLocal).toMatch(/^2025-03-28T22:47:\d\d-12:00$/);
    expect((await search('2025-03-29', '2025-03-29', { kinds: ['solar'], utcOffsetHours: -12 })).count).toBe(0);
  });

  /**
   * Boundaries. The peak is placed 0.05 s either side of a local midnight by choosing the offset from the engine's own
   * julianDayUt (the offset is applied to the engine's rounding to a millisecond, 0.5 ms, far inside the 50 ms margin).
   * The range is half-open: the instant of local midnight belongs to the day that starts there, not to the one that ends.
   */
  async function peakOf(date: string): Promise<number> {
    const base = await search(date, date, { kinds: ['solar'] });
    return ((base.eclipses[0].julianDayUt + 0.5) % 1) * 86_400; // seconds since UT midnight
  }
  const count = async (d: string, offset: number) => (await search(d, d, { kinds: ['solar'], utcOffsetHours: offset })).count;

  it('0.05 s after local midnight (positive offset): in the day that starts there, not in the day before', async () => {
    const utcSec = await peakOf('2025-03-29'); // 10:47:25.9 UT
    const offset = (86_400.05 - utcSec) / 3600; // local 2025-03-30 00:00:00.05
    expect(offset).toBeLessThan(14);
    expect(await count('2025-03-30', offset)).toBe(1);
    expect(await count('2025-03-29', offset)).toBe(0);
  });

  it('0.05 s before local midnight (positive offset): in the day that ends there, not in the next; peakLocal rounds to the next day 00:00:00', async () => {
    const utcSec = await peakOf('2025-03-29');
    const offset = (86_399.95 - utcSec) / 3600; // local 2025-03-29 23:59:59.95
    const r = await search('2025-03-29', '2025-03-29', { kinds: ['solar'], utcOffsetHours: offset });
    expect(r.count).toBe(1);
    expect(r.eclipses[0].peakLocal.slice(0, 19)).toBe('2025-03-30T00:00:00'); // seconds round half up, the date rolls (eclipsesearch.cpp:41-56)
    expect(await count('2025-03-30', offset)).toBe(0);
  });

  it('0.05 s either side of local midnight with a NEGATIVE offset (peak at 00:00:00.05 on the 29th, and at 23:59:59.95 on the 28th)', async () => {
    const utcSec = await peakOf('2025-03-29');
    const after = (0.05 - utcSec) / 3600; // local 2025-03-29 00:00:00.05
    expect(after).toBeGreaterThan(-14);
    expect(await count('2025-03-29', after)).toBe(1);
    expect(await count('2025-03-28', after)).toBe(0);
    const before = (-0.05 - utcSec) / 3600; // local 2025-03-28 23:59:59.95
    expect(await count('2025-03-28', before)).toBe(1);
    expect(await count('2025-03-29', before)).toBe(0);
  });

  it('consecutive local-date ranges neither lose nor repeat an eclipse (UTC-9.5, month by month over 2025 = the whole year)', async () => {
    const whole = await search('2025-01-01', '2025-12-31', { utcOffsetHours: -9.5 });
    const ends = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const parts: string[] = [];
    for (let m = 0; m < 12; m++) {
      const mm = String(m + 1).padStart(2, '0');
      const r = await search(`2025-${mm}-01`, `2025-${mm}-${ends[m]}`, { utcOffsetHours: -9.5 });
      parts.push(...r.eclipses.map((e) => e.peakUtc));
    }
    expect(whole.count).toBe(4); // NASA 2025: lunar Mar 14, Sep 7; solar Mar 29, Sep 21
    expect(parts).toEqual(whole.eclipses.map((e) => e.peakUtc));
  });

  it('seconds round to nearest and the date rolls over at midnight: local 23:59:59.8 is next-day 00:00:00, 23:59:59.2 is 23:59:59', async () => {
    const utcSec = await peakOf('2025-03-29');
    for (const [targetSec, expected] of [
      [86_399.8, '2025-03-30T00:00:00'],
      [86_399.2, '2025-03-29T23:59:59'],
    ] as const) {
      const offset = (targetSec - utcSec) / 3600;
      expect(offset).toBeGreaterThan(-14);
      expect(offset).toBeLessThan(14);
      const r = await search('2025-03-29', '2025-03-29', { kinds: ['solar'], utcOffsetHours: offset });
      expect(r.eclipses[0].peakLocal.slice(0, 19)).toBe(expected);
    }
  });
});

describe('invariants over 2000-2030', () => {
  const byDate = (a: Eclipse, b: Eclipse) => Date.parse(a.peakUtc) - Date.parse(b.peakUtc);

  it('sorted, no duplicates, julianDayUt agrees with peakUtc', () => {
    const all = [...solar, ...lunar].sort(byDate);
    for (let i = 1; i < all.length; i++) expect(Date.parse(all[i].peakUtc)).toBeGreaterThan(Date.parse(all[i - 1].peakUtc));
    for (const e of all) {
      const jd = Date.parse(e.peakUtc) / 86_400_000 + 2440587.5;
      expect(Math.abs(e.julianDayUt - jd) * 86_400).toBeLessThan(0.01);
    }
  });

  it('4 to 7 eclipses in every calendar year, and exactly the NASA count for the year', () => {
    for (let y = 2000; y <= 2030; y++) {
      const mine = [...solar, ...lunar].filter((e) => e.peakUtc.startsWith(String(y))).length;
      const nasa = [...NASA_SOLAR, ...NASA_LUNAR].filter((r) => r[0].startsWith(String(y))).length;
      expect(mine, String(y)).toBeGreaterThanOrEqual(4);
      expect(mine, String(y)).toBeLessThanOrEqual(7);
      expect(mine, String(y)).toBe(nasa);
    }
  });

  it(`two eclipses of one type are at least ${MIN_SAME_TYPE_GAP_DAYS} days apart (measured 29.28 solar, 29.34 lunar)`, () => {
    for (const list of [solar, lunar]) {
      for (let i = 1; i < list.length; i++) {
        const gap = (Date.parse(list[i].peakUtc) - Date.parse(list[i - 1].peakUtc)) / 86_400_000;
        expect(gap).toBeGreaterThanOrEqual(MIN_SAME_TYPE_GAP_DAYS);
      }
    }
  });

  it(`a solar peak is within ${PHASE_TOL_DEG} deg of new moon, a lunar peak of full moon`, () => {
    for (const e of solar) {
      const phase = Astronomy.MoonPhase(new Date(e.peakUtc));
      expect(Math.abs(wrap180(phase)), e.peakUtc).toBeLessThanOrEqual(PHASE_TOL_DEG);
    }
    for (const e of lunar) {
      const phase = Astronomy.MoonPhase(new Date(e.peakUtc));
      expect(Math.abs(wrap180(phase - 180)), e.peakUtc).toBeLessThanOrEqual(PHASE_TOL_DEG);
    }
  });

  it('the Sun is near a node at every eclipse (mean node of the engine; solar <= 17 deg, lunar <= 19 deg)', () => {
    const distance = (e: Eclipse) => {
      const t = Astronomy.MakeTime(new Date(e.peakUtc));
      const sun = Astronomy.SunPosition(t).elon;
      const node = calculateMeanLunarNode(t.tt + 2451545.0);
      const d = Math.abs(wrap180(sun - node));
      return Math.min(d, 180 - d);
    };
    for (const e of solar) expect(distance(e), e.peakUtc).toBeLessThanOrEqual(SOLAR_NODE_TOL_DEG);
    for (const e of lunar) expect(distance(e), e.peakUtc).toBeLessThanOrEqual(LUNAR_NODE_TOL_DEG);
  });

  it('the range is inclusive on both calendar days (UTC) and an eclipse-free range is an empty list', async () => {
    // 2024-04-08 total solar eclipse, greatest eclipse 18:17 UTC.
    expect((await search('2024-04-08', '2024-04-08', { kinds: ['solar'] })).count).toBe(1);
    expect((await search('2024-04-07', '2024-04-08', { kinds: ['solar'] })).count).toBe(1);
    expect((await search('2024-04-08', '2024-04-09', { kinds: ['solar'] })).count).toBe(1);
    expect((await search('2024-04-09', '2024-04-30', { kinds: ['solar'] })).count).toBe(0);
    expect((await search('2024-03-01', '2024-04-07', { kinds: ['solar'] })).count).toBe(0);
    const none = await search('2024-04-09', '2024-04-30', { kinds: ['solar'] });
    expect(none.eclipses).toEqual([]);
    // 2024-03-25 penumbral lunar eclipse (07:13 UTC) is the only lunar one in that fortnight
    const lun = await search('2024-03-20', '2024-04-03', { kinds: ['lunar'] });
    expect(lun.eclipses.map((e) => [e.type, e.kind, e.peakUtc.slice(0, 10)])).toEqual([['lunar', 'penumbral', '2024-03-25']]);
  });

  it('`kinds` filters: solar only, lunar only, both by default', async () => {
    const both = await search('2024-01-01', '2024-12-31');
    const s = await search('2024-01-01', '2024-12-31', { kinds: ['solar'] });
    const l = await search('2024-01-01', '2024-12-31', { kinds: ['lunar'] });
    expect(s.eclipses.every((e) => e.type === 'solar')).toBe(true);
    expect(l.eclipses.every((e) => e.type === 'lunar')).toBe(true);
    expect(s.count + l.count).toBe(both.count);
    expect(both.count).toBe(4); // NASA: 2024 has solar Apr 8 and Oct 2, lunar Mar 25 and Sep 18
    expect(both.eclipses.map((e) => e.peakUtc.slice(5, 10))).toEqual(['03-25', '04-08', '09-18', '10-02']);
  });
});

describe('includePositions (opt-in extension)', () => {
  it('without it there are no sun/moon fields', async () => {
    const r = await search('2025-03-14', '2025-03-14');
    expect(r.eclipses[0].sun).toBeUndefined();
    expect(r.eclipses[0].moon).toBeUndefined();
  });

  it('with an ayanamsa: Sun and Moon in conjunction at a solar peak, in opposition at a lunar one, same tropical longitudes for KP Old and KP New', async () => {
    const kpNew = await search('2025-03-01', '2025-03-31', { includePositions: true, ayanamsa: 'kp_new' });
    const kpOld = await search('2025-03-01', '2025-03-31', { includePositions: true, ayanamsa: 'kp_old' });
    expect(kpNew.count).toBe(2); // lunar 2025-03-14, solar 2025-03-29
    for (let i = 0; i < kpNew.count; i++) {
      const a = kpNew.eclipses[i];
      const b = kpOld.eclipses[i];
      expect(a.peakUtc).toBe(b.peakUtc); // the search does not depend on the ayanamsa
      expect(a.sun!.tropicalLongitude).toBeCloseTo(b.sun!.tropicalLongitude, 9);
      expect(a.sun!.siderealLongitude).not.toBe(b.sun!.siderealLongitude);
      const gap = wrap180(a.moon!.siderealLongitude - a.sun!.siderealLongitude);
      if (a.type === 'solar') expect(Math.abs(gap)).toBeLessThanOrEqual(PHASE_TOL_DEG + 0.5);
      else expect(Math.abs(Math.abs(gap) - 180)).toBeLessThanOrEqual(PHASE_TOL_DEG + 0.5);
      // sidereal = tropical - ayanamsa, 24 deg in 2025 (KP New 24.1 deg, KP Old 24.0 deg)
      const aya = wrap180(a.sun!.tropicalLongitude - a.sun!.siderealLongitude);
      expect(aya).toBeGreaterThan(23.5);
      expect(aya).toBeLessThan(24.7);
    }
  });

  it('the Sun and Moon equal the engine ephemeris at the peak instant (same instant, same ayanamsa)', async () => {
    const r = await search('2026-08-12', '2026-08-12', { kinds: ['solar'], includePositions: true, ayanamsa: 'kp_new' });
    const e = r.eclipses[0];
    const eph = calculateEphemeris(new Date(e.peakUtc), { ayanamsa: 'kp_new' });
    const sun = eph.planets.find((p) => p.name === 'Sun')!;
    const moon = eph.planets.find((p) => p.name === 'Moon')!;
    expect(Math.abs(wrap180(e.sun!.siderealLongitude - sun.siderealLongitude))).toBeLessThan(1e-3);
    expect(Math.abs(wrap180(e.moon!.siderealLongitude - moon.siderealLongitude))).toBeLessThan(1e-3);
    expect(Math.abs(wrap180(e.sun!.tropicalLongitude - sun.tropicalLongitude))).toBeLessThan(1e-3);
  });
});
