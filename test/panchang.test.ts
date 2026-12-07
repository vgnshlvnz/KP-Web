/**
 * Unit and internal-consistency tests of `src/engine/panchang.ts` (work package panchang-rise-set, #145).
 * Reference-value tests (Swiss Ephemeris oracle, KP-Qt panchref.json) and the HTTP route are in
 * `panchang-reference.test.ts` and `panchang-api.test.ts`.
 *
 * Every expected value names its source:
 *  - index functions and name tables: the definitions in the issue (#145) and KP-Qt `livedata.cpp`
 *    `karanaLabel` 4226-4232 (karana 0 Kimstughna, 1-56 seven movables repeating, 57-59 fixed); the
 *    traditional placement (Kimstughna in the first half of Shukla Pratipada; Shakuni, Chatushpada
 *    and Naga in the second half of Krishna Chaturdashi and both halves of Amavasya) agrees.
 *  - boundary instants: `calculateEphemeris` (the engine's own ephemeris, 2" tolerance in the issue;
 *    the measured maximum over 59 days x 4 elements is 0.006", so 0.02" is pinned).
 *  - sunrise and sunset: the Sun's upper limb at -34' (astronomy-engine's `SearchRiseSet` definition).
 *    `SearchRiseSet` stops within 0.1 s, which at KL is up to 1.5" of altitude (15"/s at the equator).
 *    Measured max of the top-of-Sun altitude error at the returned instants over 365 days: 0.92"
 *    (sunrise), 1.37" (sunset); pinned 2".
 *  - ruling-planets.ts `calculateDayLord` sunrise: identical (measured difference 0 ms over 120 days).
 *  - `Astronomy.SearchMoonPhase` is NOT the same Sun as the engine's: it has no aberration. The
 *    boundary instants differ by (Sun aberration) / (elongation rate). Measured over 120 days:
 *    -21.19" to -20.18" of elongation (aberration constant 20.4955"); pinned [-22, -19.5].
 */
import { beforeAll, describe, expect, it } from 'vitest';
import * as Astronomy from 'astronomy-engine';
import {
  PANCHANG_NEAR_BOUNDARY_SECONDS,
  YOGA_NAMES,
  calculatePanchang,
  calculateSunriseSunset,
  karanaIndex,
  karanaName,
  nakshatraIndex,
  nakshatraName,
  nakshatraPada,
  tithiIndex,
  tithiName,
  tithiPaksha,
  yogaIndex,
  yogaName,
  type PanchangInput,
  type PanchangItem,
  type PanchangResult,
} from '../src/engine/panchang.js';
import { calculateEphemeris } from '../src/engine/ephemeris.js';
import { calculateDayLord } from '../src/engine/ruling-planets.js';
import { AYANAMSA_MODES } from '../src/engine/ayanamsa-defs.js';
import type { AyanamsaMode } from '../src/engine/types.js';

const KL = { latitude: 3.139, longitude: 101.6869, utcOffsetHours: 8 };
const TROMSO = { latitude: 69.6492, longitude: 18.9553 };
const ELEMENTS = ['tithi', 'nakshatra', 'yoga', 'karana'] as const;
type Element = (typeof ELEMENTS)[number];

const day = (year: number, month: number, d: number, place = KL): PanchangInput => ({ year, month, day: d, ...place });
const ms = (s: string): number => Date.parse(s);

describe('index functions', () => {
  it('tithiIndex: 12-degree slots, 0-14 shukla, 15-29 krishna, wraps at 360', () => {
    expect(tithiIndex(0)).toBe(0);
    expect(tithiIndex(11.999999)).toBe(0);
    expect(tithiIndex(12)).toBe(1);
    expect(tithiIndex(179.999999)).toBe(14);
    expect(tithiIndex(180)).toBe(15);
    expect(tithiIndex(359.999999)).toBe(29);
    expect(tithiIndex(360)).toBe(0);
    expect(tithiIndex(-1)).toBe(29);
    expect(tithiIndex(372)).toBe(1);
  });

  it('karanaIndex: 6-degree slots, 0-59', () => {
    expect(karanaIndex(0)).toBe(0);
    expect(karanaIndex(5.999999)).toBe(0);
    expect(karanaIndex(6)).toBe(1);
    expect(karanaIndex(354)).toBe(59);
    expect(karanaIndex(359.999999)).toBe(59);
    expect(karanaIndex(360)).toBe(0);
    expect(karanaIndex(-0.000001)).toBe(59);
  });

  it('nakshatraIndex: 360/27 slots, exact at multiples, 0-26', () => {
    expect(nakshatraIndex(0)).toBe(0);
    expect(nakshatraIndex(13.333332)).toBe(0);
    expect(nakshatraIndex(13.333334)).toBe(1);
    expect(nakshatraIndex(40)).toBe(3); // exactly 3 * 360/27, not 2 through rounding
    expect(nakshatraIndex(120)).toBe(9);
    expect(nakshatraIndex(359.999999)).toBe(26);
    expect(nakshatraIndex(360)).toBe(0);
    expect(nakshatraIndex(-0.000001)).toBe(26);
    expect(nakshatraIndex(720 + 13.4)).toBe(1);
  });

  it('yogaIndex: slots of the (Sun + Moon) sum, wrapped', () => {
    expect(yogaIndex(0, 0)).toBe(0);
    expect(yogaIndex(100, 80)).toBe(13); // 180 / 13.333 = 13.5
    expect(yogaIndex(200, 200)).toBe(3); // 400 mod 360 = 40
    expect(yogaIndex(359.9, 359.9)).toBe(26); // 719.8 mod 360 = 359.8
    expect(yogaIndex(180, 180)).toBe(0); // 360 wraps to 0
  });

  it('nakshatraPada: four 3 deg 20 min quarters', () => {
    expect(nakshatraPada(0)).toBe(1);
    expect(nakshatraPada(3.3)).toBe(1);
    expect(nakshatraPada(3.34)).toBe(2);
    expect(nakshatraPada(13.3)).toBe(4);
    expect(nakshatraPada(13.34)).toBe(1); // next nakshatra
    expect(nakshatraPada(359.99)).toBe(4);
  });

  it('rejects a non-finite angle', () => {
    expect(() => tithiIndex(NaN)).toThrow(RangeError);
    expect(() => karanaIndex(Infinity)).toThrow(RangeError);
    expect(() => nakshatraIndex(NaN)).toThrow(RangeError);
    expect(() => yogaIndex(1, NaN)).toThrow(RangeError);
  });
});

describe('name tables', () => {
  it('60 karana names follow KP-Qt karanaLabel: Kimstughna, 8 x 7 movables, Shakuni, Chatushpada, Naga', () => {
    const names = Array.from({ length: 60 }, (_, i) => karanaName(i));
    expect(names[0]).toBe('Kimstughna');
    expect(names.slice(1, 8)).toEqual(['Bava', 'Balava', 'Kaulava', 'Taitila', 'Gara', 'Vanija', 'Vishti']);
    expect(names.slice(50, 57)).toEqual(names.slice(1, 8)); // 7 * 7 + 1 = 50: the eighth cycle
    expect(names.slice(57)).toEqual(['Shakuni', 'Chatushpada', 'Naga']);
    for (const n of ['Bava', 'Balava', 'Kaulava', 'Taitila', 'Gara', 'Vanija', 'Vishti']) {
      expect(names.filter((x) => x === n)).toHaveLength(8);
    }
    for (const n of ['Kimstughna', 'Shakuni', 'Chatushpada', 'Naga']) {
      expect(names.filter((x) => x === n)).toHaveLength(1);
    }
    expect(karanaName(56)).toBe('Vishti');
    expect(karanaName(7)).toBe('Vishti');
    expect(karanaName(8)).toBe('Bava');
  });

  it('30 tithi names: Pratipada to Purnima, then Pratipada to Amavasya', () => {
    expect(Array.from({ length: 30 }, (_, i) => tithiName(i))).toEqual([
      'Pratipada', 'Dwitiya', 'Tritiya', 'Chaturthi', 'Panchami', 'Shashthi', 'Saptami', 'Ashtami',
      'Navami', 'Dashami', 'Ekadashi', 'Dwadashi', 'Trayodashi', 'Chaturdashi', 'Purnima',
      'Pratipada', 'Dwitiya', 'Tritiya', 'Chaturthi', 'Panchami', 'Shashthi', 'Saptami', 'Ashtami',
      'Navami', 'Dashami', 'Ekadashi', 'Dwadashi', 'Trayodashi', 'Chaturdashi', 'Amavasya',
    ]);
    expect(tithiPaksha(14)).toBe('shukla');
    expect(tithiPaksha(15)).toBe('krishna');
  });

  it('27 yoga and 27 nakshatra names, each distinct, first and last as in the standard order', () => {
    expect(YOGA_NAMES).toHaveLength(27);
    expect(new Set(YOGA_NAMES).size).toBe(27);
    expect(yogaName(0)).toBe('Vishkambha');
    expect(yogaName(26)).toBe('Vaidhriti');
    const naks = Array.from({ length: 27 }, (_, i) => nakshatraName(i));
    expect(new Set(naks).size).toBe(27);
    expect(naks[0]).toBe('Ashwini');
    expect(naks[26]).toBe('Revati');
  });

  it('rejects an index out of range', () => {
    expect(() => tithiName(30)).toThrow(RangeError);
    expect(() => karanaName(-1)).toThrow(RangeError);
    expect(() => yogaName(27)).toThrow(RangeError);
    expect(() => nakshatraName(1.5)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// 59 consecutive days at Kuala Lumpur, KP New
// ---------------------------------------------------------------------------

const WINDOW_START = Date.UTC(2026, 0, 1);
const WINDOW_DAYS = 59; // 2026-01-01 .. 2026-02-28
let days: PanchangResult[] = [];

beforeAll(() => {
  days = Array.from({ length: WINDOW_DAYS }, (_, k) => {
    const d = new Date(WINDOW_START + k * 86_400_000);
    return calculatePanchang(day(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()), { ayanamsa: 'kp_new' });
  });
}, 60_000);

describe('structure of a Hindu day (KL, 59 days from 2026-01-01, KP New)', () => {
  it('the result is for the civil date asked, with weekday 0 = Sunday and the weekday lord', () => {
    expect(days).toHaveLength(WINDOW_DAYS);
    expect(days[0].date).toBe('2026-01-01');
    expect(days[0].weekday).toBe(4); // 1 Jan 2026 was a Thursday
    expect(days[0].weekdayName).toBe('Thursday');
    expect(days[0].dayLord).toBe('Jupiter');
    expect(days[0].sunriseDefinition).toBe('upper_limb_refraction');
    expect(days[0].sunriseStatus).toBe('ok');
    expect(days[0].utcOffsetHours).toBe(8);
    expect(days[0].ayanamsa).toBe('kp_new');
    for (const d of days) expect(d.sunriseStatus).toBe('ok');
  });

  it('each list is contiguous, ordered, half-open, covers [sunrise, next sunrise) and has a plausible length', () => {
    const counts: Record<Element, [number, number]> = {
      tithi: [1, 3],
      nakshatra: [1, 3],
      yoga: [1, 3],
      karana: [2, 4],
    };
    for (const d of days) {
      const sunrise = ms(d.sunriseUtc!);
      const next = ms(d.nextSunriseUtc!);
      expect(ms(d.sunsetUtc!)).toBeGreaterThan(sunrise);
      expect(ms(d.sunsetUtc!)).toBeLessThan(next);
      for (const key of ELEMENTS) {
        const items: PanchangItem[] = d[key];
        expect(items.length, `${d.date} ${key}`).toBeGreaterThanOrEqual(counts[key][0]);
        expect(items.length, `${d.date} ${key}`).toBeLessThanOrEqual(counts[key][1]);
        expect(ms(items[0].startUtc)).toBeLessThanOrEqual(sunrise);
        expect(ms(items[items.length - 1].endUtc)).toBeGreaterThanOrEqual(next);
        items.forEach((it, i) => {
          expect(ms(it.endUtc)).toBeGreaterThan(ms(it.startUtc));
          expect(it.startsBeforeSunrise).toBe(ms(it.startUtc) < sunrise);
          if (i > 0) {
            // contiguous: the end of one item is the start of the next, and the later item starts inside the day
            expect(it.startUtc).toBe(items[i - 1].endUtc);
            expect(ms(it.startUtc)).toBeGreaterThanOrEqual(sunrise);
            expect(ms(it.startUtc)).toBeLessThan(next); // half-open: nothing starting at the next sunrise
            expect(it.startsBeforeSunrise).toBe(false);
          }
        });
      }
    }
  });

  it('consecutive indexes advance by one, wrapping Revati to Ashwini, Amavasya to Pratipada, and so on', () => {
    const size: Record<Element, number> = { tithi: 30, nakshatra: 27, yoga: 27, karana: 60 };
    for (const d of days) {
      for (const key of ELEMENTS) {
        d[key].forEach((it, i) => {
          if (i > 0) expect(it.index).toBe((d[key][i - 1].index + 1) % size[key]);
        });
      }
    }
  });

  it('every wrap occurs in the window: nakshatra 26 -> 0, yoga 26 -> 0, tithi 29 -> 0, karana 59 -> 0', () => {
    const wraps = new Set<string>();
    for (const d of days) {
      for (const key of ELEMENTS) {
        d[key].forEach((it, i) => {
          if (i > 0 && it.index === 0) wraps.add(key);
        });
      }
    }
    expect([...wraps].sort()).toEqual(['karana', 'nakshatra', 'tithi', 'yoga']);
    // and the Revati -> Ashwini one has the right names
    const d = days.find((x) => x.nakshatra.some((it, i) => i > 0 && it.index === 0))!;
    const i = d.nakshatra.findIndex((it, k) => k > 0 && it.index === 0);
    expect(d.nakshatra[i - 1].name).toBe('Revati');
    expect(d.nakshatra[i].name).toBe('Ashwini');
  });

  it('kshaya (a tithi that starts and ends between two sunrises) shows as three tithis, the middle one inside the day', () => {
    const kshaya = days.filter((d) => d.tithi.length === 3);
    expect(kshaya.length).toBeGreaterThan(0);
    for (const d of kshaya) {
      const mid = d.tithi[1];
      expect(ms(mid.startUtc)).toBeGreaterThanOrEqual(ms(d.sunriseUtc!));
      expect(ms(mid.endUtc)).toBeLessThan(ms(d.nextSunriseUtc!));
    }
    // 2026-02-01 is one (it is also in the oracle test of the reference file)
    expect(days.find((d) => d.date === '2026-02-01')!.tithi).toHaveLength(3);
  });

  it('vriddhi (the same tithi at two consecutive sunrises) occurs, and then both days start with it', () => {
    const pairs = days.slice(1).filter((d, i) => d.tithi[0].index === days[i].tithi[0].index);
    expect(pairs.length).toBeGreaterThan(0);
  });

  it('day D ends where day D + 1 begins: same sunrise, same running element or a boundary within 0.2 s of it', () => {
    for (let i = 0; i + 1 < days.length; i++) {
      const a = days[i];
      const b = days[i + 1];
      // SearchRiseSet stops within 0.1 s of the true instant: next sunrise of D vs sunrise of D + 1 (measured max 0.04 s)
      expect(Math.abs(ms(a.nextSunriseUtc!) - ms(b.sunriseUtc!)), a.date).toBeLessThanOrEqual(200);
      for (const key of ELEMENTS) {
        const last = a[key][a[key].length - 1];
        const first = b[key][0];
        const closeToSunrise = Math.abs(ms(last.endUtc) - ms(b.sunriseUtc!)) <= 200;
        if (!closeToSunrise) {
          expect(first.index, `${a.date} ${key}`).toBe(last.index);
          // the same boundary found from two searches: within 2 x the 10 ms search tolerance (measured max 14 ms over 365 days)
          expect(Math.abs(ms(first.startUtc) - ms(last.startUtc))).toBeLessThanOrEqual(30);
          expect(Math.abs(ms(first.endUtc) - ms(last.endUtc))).toBeLessThanOrEqual(30);
        }
      }
    }
  });

  it('nakshatra items carry the pada of the Moon at the later of their start and sunrise', () => {
    for (const d of days) {
      d.nakshatra.forEach((it, i) => {
        expect(it.pada).toBeGreaterThanOrEqual(1);
        expect(it.pada).toBeLessThanOrEqual(4);
        if (i > 0) expect(it.pada).toBe(1);
      });
    }
    // the first item's pada is the Moon's pada at sunrise, read from the engine's own ephemeris
    const first = days[0].nakshatra[0];
    const moon = calculateEphemeris(new Date(ms(days[0].sunriseUtc!)), { ayanamsa: 'kp_new' }).planets.find((p) => p.name === 'Moon')!;
    expect(first.pada).toBe(nakshatraPada(moon.siderealLongitude));
  });
});

describe('internal consistency of the boundaries', () => {
  const widthDeg: Record<Element, number> = { tithi: 12, nakshatra: 360 / 27, yoga: 360 / 27, karana: 6 };
  const wrap180 = (x: number): number => (((x + 180) % 360) + 360) % 360 - 180;
  const quantity = (key: Element, sun: number, moon: number): number =>
    key === 'nakshatra' ? moon : key === 'yoga' ? sun + moon : moon - sun;

  it('at every boundary calculateEphemeris shows the quantity within 0.02" of k * width (measured max 0.006")', () => {
    let worst = 0;
    for (const d of days) {
      for (const key of ELEMENTS) {
        for (const it of d[key]) {
          for (const [iso, k] of [[it.startUtc, it.index], [it.endUtc, it.index + 1]] as const) {
            const e = calculateEphemeris(new Date(iso), { ayanamsa: 'kp_new' });
            const sun = e.planets.find((p) => p.name === 'Sun')!.siderealLongitude;
            const moon = e.planets.find((p) => p.name === 'Moon')!.siderealLongitude;
            const err = Math.abs(wrap180(quantity(key, sun, moon) - (k * 360) / (360 / widthDeg[key]))) * 3600;
            worst = Math.max(worst, err);
          }
        }
      }
    }
    expect(worst).toBeLessThan(0.02);
  }, 60_000);

  it('SearchMoonPhase (no Sun aberration) differs from the boundary by Sun aberration / elongation rate: -22" to -19.5"', () => {
    const rates: number[] = [];
    for (const d of days.slice(0, 30)) {
      for (const key of ['tithi', 'karana'] as const) {
        d[key].slice(1).forEach((it) => {
          const t = ms(it.startUtc);
          const target = it.index * widthDeg[key];
          const phase = Astronomy.SearchMoonPhase(target, new Date(t - 6 * 3_600_000), 1)!;
          const elong = (at: number): number => {
            const e = calculateEphemeris(new Date(at), { ayanamsa: 'kp_new' });
            return wrap180(e.planets[1].siderealLongitude - e.planets[0].siderealLongitude);
          };
          const rateArcsecPerS = (wrap180(elong(t + 1000) - elong(t - 1000)) / 2) * 3600;
          rates.push(((t - phase.date.getTime()) / 1000) * rateArcsecPerS);
        });
      }
    }
    expect(rates.length).toBeGreaterThan(40);
    for (const r of rates) {
      expect(r).toBeGreaterThanOrEqual(-22);
      expect(r).toBeLessThanOrEqual(-19.5);
    }
  }, 60_000);

  it('the top of the Sun is at -34 arcmin at sunrise and sunset (within 2"; measured max 1.37", bound 1.5" = 0.1 s search tolerance)', () => {
    const obs = new Astronomy.Observer(KL.latitude, KL.longitude, 0);
    for (const d of days) {
      for (const iso of [d.sunriseUtc!, d.sunsetUtc!]) {
        const t = new Date(iso);
        const eq = Astronomy.Equator(Astronomy.Body.Sun, t, obs, true, true);
        const hor = Astronomy.Horizon(t, obs, eq.ra, eq.dec);
        const radius = (Math.asin(695700 / Astronomy.KM_PER_AU / eq.dist) * 180) / Math.PI;
        expect(Math.abs((hor.altitude + radius + 34 / 60) * 3600)).toBeLessThan(2);
      }
    }
  });

  it('sunrise equals the sunrise ruling-planets.ts finds for the same date and place (identical instant)', () => {
    for (const d of days) {
      const [y, m, dd] = d.date.split('-').map(Number);
      const noonLocal = new Date(Date.UTC(y, m - 1, dd, 12 - KL.utcOffsetHours));
      const lord = calculateDayLord(noonLocal, KL);
      expect(lord.sunriseUtc).toBe(d.sunriseUtc);
      expect(lord.dayLord).toBe(d.dayLord);
    }
  });

  it('calculateSunriseSunset returns the same instants as calculatePanchang and needs no ayanamsa', () => {
    const s = calculateSunriseSunset(day(2026, 1, 1));
    expect(s.sunriseUtc).toBe(days[0].sunriseUtc);
    expect(s.sunsetUtc).toBe(days[0].sunsetUtc);
    expect(s.nextSunriseUtc).toBe(days[0].nextSunriseUtc);
    expect(s.sunriseStatus).toBe('ok');
  });
});

describe('ayanamsa', () => {
  it('every supported ayanamsa works; tithi and karana do not depend on it (measured difference 0 ms; 5 ms allowed)', () => {
    for (const input of [day(2026, 5, 24), day(1992, 3, 11)]) {
      const base = calculatePanchang(input, { ayanamsa: 'kp_new' });
      for (const ayanamsa of AYANAMSA_MODES) {
        const r = calculatePanchang(input, { ayanamsa });
        expect(r.ayanamsa).toBe(ayanamsa);
        expect(r.sunriseUtc).toBe(base.sunriseUtc); // the sunrise is not sidereal
        for (const key of ['tithi', 'karana'] as const) {
          expect(r[key].map((x) => x.index)).toEqual(base[key].map((x) => x.index));
          r[key].forEach((x, i) => {
            expect(Math.abs(ms(x.startUtc) - ms(base[key][i].startUtc))).toBeLessThanOrEqual(5);
            expect(Math.abs(ms(x.endUtc) - ms(base[key][i].endUtc))).toBeLessThanOrEqual(5);
          });
        }
        for (const key of ['nakshatra', 'yoga'] as const) expect(r[key].length).toBeGreaterThan(0);
      }
    }
  }, 30_000);

  it('nakshatra and yoga do depend on the ayanamsa: tropical (nil) is a different star from KP New on 2026-05-24', () => {
    const kp = calculatePanchang(day(2026, 5, 24), { ayanamsa: 'kp_new' });
    const nil = calculatePanchang(day(2026, 5, 24), { ayanamsa: 'nil' });
    expect(nil.nakshatra[0].index).not.toBe(kp.nakshatra[0].index);
  });

  it('there is no fallback: an unknown or missing ayanamsa throws, on a polar day too', () => {
    expect(() => calculatePanchang(day(2026, 5, 24), { ayanamsa: 'lahiri2' as AyanamsaMode })).toThrow();
    expect(() => calculatePanchang(day(2026, 5, 24), { ayanamsa: undefined as unknown as AyanamsaMode })).toThrow(TypeError);
    expect(() => calculatePanchang(day(2026, 5, 24), undefined as never)).toThrow(TypeError);
    expect(() =>
      calculatePanchang({ year: 2026, month: 6, day: 21, ...TROMSO, utcOffsetHours: 2 }, { ayanamsa: 'nope' as AyanamsaMode })
    ).toThrow();
  });
});

describe('input checks', () => {
  const bad: Array<[string, PanchangInput]> = [
    ['Feb 30', day(2026, 2, 30)],
    ['month 13', day(2026, 13, 1)],
    ['non-integer day', day(2026, 1, 1.5)],
    ['latitude 91', { ...day(2026, 1, 1), latitude: 91 }],
    ['longitude 181', { ...day(2026, 1, 1), longitude: 181 }],
    ['offset 25', { ...day(2026, 1, 1), utcOffsetHours: 25 }],
    ['NaN latitude', { ...day(2026, 1, 1), latitude: NaN }],
  ];
  it.each(bad)('%s is a RangeError', (_name, input) => {
    expect(() => calculatePanchang(input, { ayanamsa: 'kp_new' })).toThrow(RangeError);
    expect(() => calculateSunriseSunset(input)).toThrow(RangeError);
  });
});

describe('edge cases', () => {
  it('leap day 2028-02-29 is a Tuesday (Mars); 1 January 2026 and a Sunday give the right weekday and lord', () => {
    const leap = calculatePanchang(day(2028, 2, 29), { ayanamsa: 'kp_new' });
    expect(leap.date).toBe('2028-02-29');
    expect(leap.weekday).toBe(2);
    expect(leap.dayLord).toBe('Mars');
    const sunday = calculatePanchang(day(2026, 11, 22), { ayanamsa: 'kp_new' });
    expect(sunday.weekday).toBe(0); // 21 Nov 2026 is a Saturday
    expect(sunday.weekdayName).toBe('Sunday');
    expect(sunday.dayLord).toBe('Sun');
  });

  it('KL 1992-03-11 is a Wednesday, day lord Mercury, sunrise about 06:20 local (23:2x UTC the day before)', () => {
    const r = calculatePanchang(day(1992, 3, 11), { ayanamsa: 'kp_old' });
    expect(r.dayLord).toBe('Mercury');
    expect(r.sunriseUtc).toMatch(/^1992-03-10T23:2[01]:/); // same window as test/ruling-planets.test.ts for this place
  });

  it('southern hemisphere (Sydney, January): a normal day of about 14 h, in order', () => {
    const r = calculatePanchang(
      { year: 2026, month: 1, day: 15, latitude: -33.8688, longitude: 151.2093, utcOffsetHours: 11 },
      { ayanamsa: 'kp_new' }
    );
    expect(r.sunriseStatus).toBe('ok');
    const lenH = (ms(r.sunsetUtc!) - ms(r.sunriseUtc!)) / 3_600_000;
    expect(lenH).toBeGreaterThan(13.5);
    expect(lenH).toBeLessThan(14.5);
    expect(ms(r.nextSunriseUtc!) - ms(r.sunriseUtc!)).toBeGreaterThan(23.9 * 3_600_000);
    for (const key of ELEMENTS) expect(r[key].length).toBeGreaterThan(0);
  });

  it('a DST-change day: the offset only places local midnight, so the sunrise does not move (within the 0.1 s search tolerance)', () => {
    // Sydney, DST starts 2026-10-04: +10 at midnight, +11 at noon. Both offsets give the same instants.
    const p = { year: 2026, month: 10, day: 4, latitude: -33.8688, longitude: 151.2093 };
    const a = calculatePanchang({ ...p, utcOffsetHours: 11 }, { ayanamsa: 'kp_new' });
    const b = calculatePanchang({ ...p, utcOffsetHours: 10 }, { ayanamsa: 'kp_new' });
    expect(Math.abs(ms(a.sunriseUtc!) - ms(b.sunriseUtc!))).toBeLessThanOrEqual(100);
    for (const key of ELEMENTS) {
      expect(a[key].map((x) => x.index)).toEqual(b[key].map((x) => x.index));
    }
  });

  it('Tromso midsummer: polar day, 200-style result with a flag and empty lists, no 06:00 substituted', () => {
    const r = calculatePanchang({ year: 2026, month: 6, day: 21, ...TROMSO, utcOffsetHours: 2 }, { ayanamsa: 'kp_new' });
    expect(r.sunriseStatus).toBe('no_sunrise_polar_day');
    expect(r.sunriseUtc).toBeNull();
    expect(r.sunsetUtc).toBeNull();
    expect(r.nextSunriseUtc).toBeNull();
    expect(r.dayLord).toBeNull();
    expect(r.weekday).toBe(0); // 21 June 2026 is a Sunday
    for (const key of ELEMENTS) expect(r[key]).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toEqual(['no_sunrise']);
  });

  it('Tromso midwinter: polar night', () => {
    const r = calculatePanchang({ year: 2026, month: 12, day: 21, ...TROMSO, utcOffsetHours: 1 }, { ayanamsa: 'kp_new' });
    expect(r.sunriseStatus).toBe('no_sunrise_polar_night');
    expect(r.sunriseUtc).toBeNull();
    for (const key of ELEMENTS) expect(r[key]).toEqual([]);
    const s = calculateSunriseSunset({ year: 2026, month: 12, day: 21, ...TROMSO, utcOffsetHours: 1 });
    expect(s).toEqual({ sunriseStatus: 'no_sunrise_polar_night', sunriseUtc: null, sunsetUtc: null, nextSunriseUtc: null });
  });

  it('Tromso near the polar edges: the first sunrise of the year is a normal day; the last sunrise before midnight sun has no end', () => {
    const t = (month: number, d: number, off: number) =>
      calculatePanchang({ year: 2026, month, day: d, ...TROMSO, utcOffsetHours: off }, { ayanamsa: 'kp_new' });
    // 2026-01-15 is the first day with a sunrise after the polar night (sunrise 10:29Z, sunset 11:18Z: 50 min)
    const first = t(1, 15, 1);
    expect(first.sunriseStatus).toBe('ok');
    expect((ms(first.sunsetUtc!) - ms(first.sunriseUtc!)) / 60_000).toBeLessThan(60);
    expect(t(1, 14, 1).sunriseStatus).toBe('no_sunrise_polar_night');
    // 2026-05-17 is the last day with a following sunrise; 2026-05-18 has its sunrise (00:52 local) but no second one
    expect(t(5, 17, 2).sunriseStatus).toBe('ok');
    const last = t(5, 18, 2);
    expect(last.sunriseStatus).toBe('no_sunrise_polar_day');
    expect(last.sunriseUtc).not.toBeNull();
    expect(last.nextSunriseUtc).toBeNull();
    // A sunrise exists, so the day lord is the weekday's lord (the day lord changes at sunrise); 18 May 2026 is a Monday.
    expect(last.dayLord).toBe('Moon');
    for (const key of ELEMENTS) expect(last[key]).toEqual([]);
    expect(last.warnings[0].code).toBe('no_sunrise');
  });

  it.each([
    ['2024-05-17 (Friday)', 2024, 5, 17, 2, 'Venus'],
    ['2024-11-26 (Tuesday)', 2024, 11, 26, 1, 'Mars'],
  ] as const)(
    'Tromso %s: a sunrise but no second one keeps the day lord of ruling-planets.ts at sunrise + 1 h (%s); lists stay empty',
    (_n, year, month, d, off, lord) => {
      const r = calculatePanchang({ year, month, day: d, ...TROMSO, utcOffsetHours: off }, { ayanamsa: 'kp_new' });
      expect(r.sunriseUtc).not.toBeNull();
      expect(r.nextSunriseUtc).toBeNull();
      expect(r.sunriseStatus).toMatch(/^no_sunrise_polar_/);
      for (const key of ELEMENTS) expect(r[key]).toEqual([]);
      const rp = calculateDayLord(new Date(ms(r.sunriseUtc!) + 3_600_000), { ...TROMSO, utcOffsetHours: off });
      expect(rp.dayLord).toBe(lord); // source: ruling-planets.ts, the most recent sunrise's weekday
      expect(r.dayLord).toBe(rp.dayLord);
    }
  );

  it('near_boundary: KL 2026-05-24 has a tithi and a karana boundary 40.3 s before the next sunrise', () => {
    const r = calculatePanchang(day(2026, 5, 24), { ayanamsa: 'kp_new' });
    expect(PANCHANG_NEAR_BOUNDARY_SECONDS).toBe(60);
    const subjects = r.warnings.map((w) => w.subject).sort();
    expect(subjects).toEqual(['karana', 'tithi']);
    for (const w of r.warnings) {
      expect(w.code).toBe('near_boundary');
      expect(w.reference).toBe('next_sunrise');
      expect(w.seconds!).toBeGreaterThan(40);
      expect(w.seconds!).toBeLessThan(41);
      expect(Math.abs(ms(w.boundaryUtc!) - ms(r.nextSunriseUtc!)) / 1000).toBeCloseTo(w.seconds!, 3);
      expect(r[w.subject as 'tithi' | 'karana'].some((it) => it.startUtc === w.boundaryUtc || it.endUtc === w.boundaryUtc)).toBe(true);
    }
  });

  it('a typical day has no near_boundary warning', () => {
    expect(days[0].warnings).toEqual([]);
  });
});

describe('cost', () => {
  it('one day takes well under the 100 ms the issue allows (about 20 ms measured; 100 ms is the limit)', () => {
    const t0 = performance.now();
    for (let k = 0; k < 5; k++) calculatePanchang(day(2026, 7, 1 + k), { ayanamsa: 'kp_new' });
    expect((performance.now() - t0) / 5).toBeLessThan(100);
  });
});
