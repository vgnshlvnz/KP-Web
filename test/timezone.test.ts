import { describe, expect, it } from 'vitest';
import {
  AmbiguousLocalTimeError,
  computeTimezoneOffset,
  formatOffsetMinutes,
  isValidTimezone,
  NonexistentLocalTimeError,
} from '../src/core/timezone';

describe('IANA Timezone & UTC Offset Calculator', () => {
  it('validates IANA timezone identifiers accurately', () => {
    expect(isValidTimezone('Asia/Kolkata')).toBe(true);
    expect(isValidTimezone('Asia/Kuala_Lumpur')).toBe(true);
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('Europe/London')).toBe(true);
    expect(isValidTimezone('Invalid/Timezone')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
    expect(isValidTimezone(null as unknown as string)).toBe(false);
  });

  it('formats offset minutes correctly', () => {
    expect(formatOffsetMinutes(330)).toBe('UTC+05:30');
    expect(formatOffsetMinutes(-300)).toBe('UTC-05:00');
    expect(formatOffsetMinutes(0)).toBe('UTC+00:00');
    expect(formatOffsetMinutes(345)).toBe('UTC+05:45'); // Nepal
    expect(formatOffsetMinutes(480)).toBe('UTC+08:00'); // Malaysia
  });

  it('calculates exact UTC date and offset for India Standard Time (no DST)', () => {
    // 15 May 1985 at 14:30:25 IST
    const res = computeTimezoneOffset(1985, 5, 15, 14, 30, 25, 'Asia/Kolkata');
    expect(res.offsetMinutes).toBe(330);
    expect(res.offsetSeconds).toBe(19800);
    expect(res.offsetString).toBe('UTC+05:30');
    expect(res.utcDateTimeString).toBe('1985-05-15T09:00:25.000Z');
    expect(res.isDst).toBe(false);
  });

  it('calculates Malaysia time and handles historical transitions', () => {
    // Current Malaysia: UTC+08:00
    const resModern = computeTimezoneOffset(2024, 7, 15, 14, 30, 25, 'Asia/Kuala_Lumpur');
    expect(resModern.offsetMinutes).toBe(480);
    expect(resModern.offsetString).toBe('UTC+08:00');
    expect(resModern.utcDateTimeString).toBe('2024-07-15T06:30:25.000Z');

    // Historical Malaysia (1980, before 1982 alignment): UTC+07:30
    const resHistorical = computeTimezoneOffset(1980, 6, 15, 12, 0, 0, 'Asia/Kuala_Lumpur');
    expect(resHistorical.offsetMinutes).toBe(450);
    expect(resHistorical.offsetString).toBe('UTC+07:30');
  });

  it('accurately computes Daylight Saving Time (DST) for America/New_York', () => {
    // Winter: Standard Time (EST = UTC-05:00)
    const winter = computeTimezoneOffset(2024, 1, 15, 12, 0, 0, 'America/New_York');
    expect(winter.offsetMinutes).toBe(-300);
    expect(winter.offsetString).toBe('UTC-05:00');
    expect(winter.isDst).toBe(false);

    // Summer: Daylight Saving Time (EDT = UTC-04:00)
    const summer = computeTimezoneOffset(2024, 7, 15, 12, 0, 0, 'America/New_York');
    expect(summer.offsetMinutes).toBe(-240);
    expect(summer.offsetString).toBe('UTC-04:00');
    expect(summer.isDst).toBe(true);
  });

  it('accurately computes British Summer Time (BST) for Europe/London', () => {
    // Winter: GMT (UTC+00:00)
    const winter = computeTimezoneOffset(2024, 1, 15, 12, 0, 0, 'Europe/London');
    expect(winter.offsetMinutes).toBe(0);
    expect(winter.offsetString).toBe('UTC+00:00');
    expect(winter.isDst).toBe(false);

    // Summer: BST (UTC+01:00)
    const summer = computeTimezoneOffset(2024, 7, 15, 12, 0, 0, 'Europe/London');
    expect(summer.offsetMinutes).toBe(60);
    expect(summer.offsetString).toBe('UTC+01:00');
    expect(summer.isDst).toBe(true);
  });

  it('provides a warning for birth years prior to 1970', () => {
    const res = computeTimezoneOffset(1965, 8, 10, 10, 0, 0, 'Asia/Kolkata');
    expect(res.warnings).toBeDefined();
    expect(res.warnings![0]).toContain('before 1970');
  });

  it('rejects nonexistent local time during DST spring-forward transition without guessing', () => {
    // 2024-03-10 at 02:30:00 in New York does not exist (clocks jumped from 01:59:59 to 03:00:00)
    expect(() => computeTimezoneOffset(2024, 3, 10, 2, 30, 0, 'America/New_York')).toThrow(
      'The local time 2024-03-10 02:30:00 does not exist in timezone "America/New_York": ' +
        'the clocks were set forward from UTC-05:00 to UTC-04:00 and skipped it.'
    );
  });

  it('warns on ambiguous local time during DST fall-back transition', () => {
    // 2024-11-03 at 01:30:00 in New York occurs twice
    const res = computeTimezoneOffset(2024, 11, 3, 1, 30, 0, 'America/New_York');
    expect(res.warnings).toBeDefined();
    expect(res.warnings?.some((w) => w.includes('Ambiguous local time'))).toBe(true);
  });

  it('throws an error for unrecognized timezones', () => {
    expect(() => computeTimezoneOffset(1985, 5, 15, 14, 30, 25, 'Invalid/Zone')).toThrow(
      'Invalid or unsupported IANA timezone identifier'
    );
  });
});

/**
 * Historical offsets for `locations-select` (#12): the zone's rules at the date, not its current offset.
 *
 * Sources: the IANA tz database (`asia`, `northamerica`, `europe` and `australasia` files; Zone and Rule lines
 * named per case), checked against `zdump -v` of tzdata 2026e and against this runtime's Intl, which is
 * ICU 78.3 with tz 2026e. The expected values are the tzdb's; none was taken from the code under test.
 */
describe('historical UTC offsets (IANA tz database)', () => {
  const at = (...a: Parameters<typeof computeTimezoneOffset>) => computeTimezoneOffset(...a);

  describe('India (Asia/Kolkata)', () => {
    // tzdb asia: Zone Asia/Kolkata  5:30 - IST 1941 Oct; 5:30 1:00 +0630 1942 May 15; 5:30 - IST 1942 Sep;
    //            5:30 1:00 +0630 1945 Oct 15; 5:30 - IST
    it('+5:30 from 1950 onward and at independence, 15 Aug 1947 00:00', () => {
      expect(at(1950, 1, 1, 0, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(19800);
      expect(at(1985, 5, 15, 14, 30, 0, 'Asia/Kolkata').offsetSeconds).toBe(19800);
      const independence = at(1947, 8, 15, 0, 0, 0, 'Asia/Kolkata');
      expect(independence.offsetString).toBe('UTC+05:30');
      expect(independence.utcDateTimeString).toBe('1947-08-14T18:30:00.000Z');
    });

    it('war time 1941-1945 is +6:30 (1942-05-15 to 1942-09-01 and after 1945-10-15 are +5:30)', () => {
      expect(at(1941, 12, 1, 12, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(23400);
      expect(at(1942, 1, 1, 12, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(23400);
      expect(at(1942, 7, 1, 12, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(19800);
      expect(at(1943, 6, 1, 12, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(23400);
      expect(at(1944, 6, 1, 12, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(23400);
      expect(at(1945, 12, 1, 12, 0, 0, 'Asia/Kolkata').offsetSeconds).toBe(19800);
    });

    it('keeps the offset to the second before 1906 (MMT +5:21:10 = 19270 s)', () => {
      // tzdb asia: 5:21:10 - MMT 1906 Jan 1. The UTC instant must use the exact seconds, not a rounded minute.
      const r = at(1900, 6, 1, 12, 0, 0, 'Asia/Kolkata');
      expect(r.offsetSeconds).toBe(19270);
      expect(r.utcDateTimeString).toBe('1900-06-01T06:38:50.000Z');
    });
  });

  describe('Malaysia', () => {
    // tzdb asia: Zone Asia/Kuala_Lumpur  7:30 - +0730 1981 Dec 31 16:00u; 8:00 - +08
    it('Kuala Lumpur 1980 is +7:30, and +8:00 from 1982-01-01 00:00', () => {
      const y1980 = at(1980, 1, 1, 10, 0, 0, 'Asia/Kuala_Lumpur');
      expect(y1980.offsetString).toBe('UTC+07:30');
      expect(y1980.utcDateTimeString).toBe('1980-01-01T02:30:00.000Z');
      expect(at(1981, 12, 31, 23, 0, 0, 'Asia/Kuala_Lumpur').offsetSeconds).toBe(27000);
      const y1982 = at(1982, 1, 1, 0, 0, 0, 'Asia/Kuala_Lumpur');
      expect(y1982.offsetSeconds).toBe(28800);
      expect(y1982.utcDateTimeString).toBe('1981-12-31T16:00:00.000Z');
      expect(at(2024, 7, 15, 14, 30, 0, 'Asia/Kuala_Lumpur').offsetSeconds).toBe(28800);
    });

    it('Sabah and Sarawak (Asia/Kuching) were already +8 in 1980; Singapore was +7:30 like Malaya', () => {
      expect(at(1980, 6, 1, 12, 0, 0, 'Asia/Kuching').offsetSeconds).toBe(28800);
      expect(at(1980, 6, 1, 12, 0, 0, 'Asia/Singapore').offsetSeconds).toBe(27000);
    });

    /**
     * The whole history (#140). The offsets come from the runtime's time-zone data, so these rows fail if a
     * runtime ships data that differs. Expected values are the tzdb `asia` file's, in seconds east of UTC:
     *
     *   Zone Asia/Singapore (Asia/Kuala_Lumpur links to it since 2022)
     *     6:55:25 LMT/SMT until 1905 Jun 1 | 7:00 until 1933 Jan 1 | 7:20 until 1941 Sep 1 |
     *     7:30 until 1942 Feb 16 | 9:00 until 1945 Sep 12 | 7:30 until 1981 Dec 31 16:00u | 8:00
     *   Zone Asia/Kuching
     *     7:21:20 LMT until 1926 Mar | 7:30 until 1933 | 8:00 with Rule NBorneo until 1942 Feb 16 |
     *     9:00 until 1945 Sep 12 | 8:00
     *   Rule NBorneo 1935-1941: +0:20 from Sep 14 0:00 to Dec 14 0:00
     *
     * Each change is pinned by its last second before and its first valid second after.
     */
    type Row = [label: string, y: number, mo: number, d: number, h: number, mi: number, s: number, offsetSeconds: number, utc: string];
    const H = 3600;

    const PENINSULA: Row[] = [
      ['Singapore Mean Time', 1903, 6, 15, 12, 0, 0, 24925, '1903-06-15T05:04:35.000Z'],
      ['last second of +6:55:25', 1905, 5, 31, 23, 59, 59, 24925, '1905-05-31T17:04:34.000Z'],
      ['first second of +7:00', 1905, 6, 1, 0, 4, 35, 7 * H, '1905-05-31T17:04:35.000Z'],
      ['+7:00', 1920, 6, 15, 12, 0, 0, 7 * H, '1920-06-15T05:00:00.000Z'],
      ['last second of +7:00', 1932, 12, 31, 23, 59, 59, 7 * H, '1932-12-31T16:59:59.000Z'],
      ['first second of +7:20', 1933, 1, 1, 0, 20, 0, 26400, '1932-12-31T17:00:00.000Z'],
      ['+7:20 (1933-1935, 20-minute daylight saving)', 1934, 6, 15, 12, 0, 0, 26400, '1934-06-15T04:40:00.000Z'],
      ['+7:20 (1936-1941, made standard)', 1938, 6, 15, 12, 0, 0, 26400, '1938-06-15T04:40:00.000Z'],
      ['last second of +7:20', 1941, 8, 31, 23, 59, 59, 26400, '1941-08-31T16:39:59.000Z'],
      ['first second of +7:30', 1941, 9, 1, 0, 10, 0, 27000, '1941-08-31T16:40:00.000Z'],
      ['last second before Tokyo time', 1942, 2, 15, 23, 59, 59, 27000, '1942-02-15T16:29:59.000Z'],
      ['first second of +9:00 (Japanese occupation)', 1942, 2, 16, 1, 30, 0, 9 * H, '1942-02-15T16:30:00.000Z'],
      ['+9:00', 1944, 6, 15, 12, 0, 0, 9 * H, '1944-06-15T03:00:00.000Z'],
      ['last unrepeated time on +9:00', 1945, 9, 11, 22, 29, 59, 9 * H, '1945-09-11T13:29:59.000Z'],
      ['first second of 12 Sep 1945, +7:30', 1945, 9, 12, 0, 0, 0, 27000, '1945-09-11T16:30:00.000Z'],
      ['Merdeka, 31 Aug 1957', 1957, 8, 31, 0, 0, 0, 27000, '1957-08-30T16:30:00.000Z'],
      ['Malaysia Day, 16 Sep 1963', 1963, 9, 16, 0, 0, 0, 27000, '1963-09-15T16:30:00.000Z'],
      ['last second of +7:30', 1981, 12, 31, 23, 29, 59, 27000, '1981-12-31T15:59:59.000Z'],
      ['first second of +8:00', 1982, 1, 1, 0, 0, 0, 8 * H, '1981-12-31T16:00:00.000Z'],
      ['+8:00', 1992, 3, 11, 6, 14, 0, 8 * H, '1992-03-10T22:14:00.000Z'],
    ];

    const BORNEO: Row[] = [
      ['Kuching mean time', 1920, 6, 15, 12, 0, 0, 26480, '1920-06-15T04:38:40.000Z'],
      ['last second of +7:21:20', 1926, 2, 28, 23, 59, 59, 26480, '1926-02-28T16:38:39.000Z'],
      ['first second of +7:30', 1926, 3, 1, 0, 8, 40, 27000, '1926-02-28T16:38:40.000Z'],
      ['last second of +7:30', 1932, 12, 31, 23, 59, 59, 27000, '1932-12-31T16:29:59.000Z'],
      ['first second of +8:00', 1933, 1, 1, 0, 30, 0, 8 * H, '1932-12-31T16:30:00.000Z'],
      ['+8:00 before the first 20-minute shift', 1935, 9, 13, 23, 59, 59, 8 * H, '1935-09-13T15:59:59.000Z'],
      ['first second of +8:20, 14 Sep 1935', 1935, 9, 14, 0, 20, 0, 30000, '1935-09-13T16:00:00.000Z'],
      ['+8:20 in October', 1936, 10, 15, 12, 0, 0, 30000, '1936-10-15T03:40:00.000Z'],
      ['back on +8:00, 14 Dec 1936', 1936, 12, 14, 0, 0, 0, 8 * H, '1936-12-13T16:00:00.000Z'],
      ['+8:00 in June between shifts', 1938, 6, 15, 12, 0, 0, 8 * H, '1938-06-15T04:00:00.000Z'],
      ['+8:20, the last shift (1941)', 1941, 10, 15, 12, 0, 0, 30000, '1941-10-15T03:40:00.000Z'],
      ['+8:00 after 14 Dec 1941', 1941, 12, 20, 12, 0, 0, 8 * H, '1941-12-20T04:00:00.000Z'],
      ['no shift in September 1934', 1934, 10, 15, 12, 0, 0, 8 * H, '1934-10-15T04:00:00.000Z'],
      ['last second before Tokyo time', 1942, 2, 15, 23, 59, 59, 8 * H, '1942-02-15T15:59:59.000Z'],
      ['first second of +9:00 (Japanese occupation)', 1942, 2, 16, 1, 0, 0, 9 * H, '1942-02-15T16:00:00.000Z'],
      ['last unrepeated time on +9:00', 1945, 9, 11, 22, 59, 59, 9 * H, '1945-09-11T13:59:59.000Z'],
      ['first second of 12 Sep 1945, +8:00', 1945, 9, 12, 0, 0, 0, 8 * H, '1945-09-11T16:00:00.000Z'],
      ['Malaysia Day, 16 Sep 1963', 1963, 9, 16, 0, 0, 0, 8 * H, '1963-09-15T16:00:00.000Z'],
      ['no change on 31 Dec 1981', 1981, 12, 31, 23, 45, 0, 8 * H, '1981-12-31T15:45:00.000Z'],
      ['+8:00', 1990, 6, 15, 12, 0, 0, 8 * H, '1990-06-15T04:00:00.000Z'],
    ];

    for (const [zone, rows] of [['Asia/Kuala_Lumpur', PENINSULA], ['Asia/Kuching', BORNEO]] as const) {
      it.each(rows)(`${zone}: %s`, (_label, y, mo, d, h, mi, s, offsetSeconds, utc) => {
        const r = at(y, mo, d, h, mi, s, zone, { ambiguous: 'reject' });
        expect(r.offsetSeconds).toBe(offsetSeconds);
        expect(r.utcDateTimeString).toBe(utc);
      });
    }

    it('every forward change skips its clock times: they are refused, with both offsets named', () => {
      const gaps: Array<[zone: string, y: number, mo: number, d: number, h: number, mi: number, s: number, from: string, to: string]> = [
        ['Asia/Kuala_Lumpur', 1905, 6, 1, 0, 2, 0, 'UTC+06:55', 'UTC+07:00'],
        ['Asia/Kuala_Lumpur', 1933, 1, 1, 0, 10, 0, 'UTC+07:00', 'UTC+07:20'],
        ['Asia/Kuala_Lumpur', 1941, 9, 1, 0, 5, 0, 'UTC+07:20', 'UTC+07:30'],
        ['Asia/Kuala_Lumpur', 1942, 2, 16, 0, 45, 0, 'UTC+07:30', 'UTC+09:00'],
        ['Asia/Kuala_Lumpur', 1981, 12, 31, 23, 45, 0, 'UTC+07:30', 'UTC+08:00'],
        ['Asia/Kuching', 1926, 3, 1, 0, 4, 0, 'UTC+07:21', 'UTC+07:30'],
        ['Asia/Kuching', 1933, 1, 1, 0, 15, 0, 'UTC+07:30', 'UTC+08:00'],
        ['Asia/Kuching', 1936, 9, 14, 0, 10, 0, 'UTC+08:00', 'UTC+08:20'],
        ['Asia/Kuching', 1942, 2, 16, 0, 30, 0, 'UTC+08:00', 'UTC+09:00'],
      ];
      for (const [zone, y, mo, d, h, mi, s, from, to] of gaps) {
        const label = `${zone} ${y}-${mo}-${d} ${h}:${mi}`;
        expect(() => at(y, mo, d, h, mi, s, zone), label).toThrow(NonexistentLocalTimeError);
        expect(() => at(y, mo, d, h, mi, s, zone), label).toThrow(
          `does not exist in timezone "${zone}": the clocks were set forward from ${from} to ${to} and skipped it.`
        );
      }
    });

    it('none of these changes is called daylight saving in the message', () => {
      // 1942 and 1982 moved standard time; the message must not say otherwise.
      for (const [y, mo, d, h, mi] of [[1942, 2, 16, 0, 45], [1981, 12, 31, 23, 45]] as const) {
        let message = '';
        try {
          at(y, mo, d, h, mi, 0, 'Asia/Kuala_Lumpur');
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message).not.toBe('');
        expect(message).not.toMatch(/daylight|spring-forward/i);
      }
    });

    it('every backward change repeats its clock times: refused until earlier or later is chosen', () => {
      const overlaps: Array<[zone: string, y: number, mo: number, d: number, h: number, mi: number, earlier: number, later: number]> = [
        // 12 Sep 1945 00:00 Tokyo time became 11 Sep 22:30 (Malaya) and 23:00 (Borneo).
        ['Asia/Kuala_Lumpur', 1945, 9, 11, 23, 0, 9 * H, 27000],
        ['Asia/Kuala_Lumpur', 1945, 9, 11, 22, 30, 9 * H, 27000],
        ['Asia/Kuching', 1945, 9, 11, 23, 30, 9 * H, 8 * H],
        // 14 Dec 00:00 on +8:20 became 13 Dec 23:40 on +8:00, each year 1935-1941.
        ['Asia/Kuching', 1936, 12, 13, 23, 50, 30000, 8 * H],
        ['Asia/Kuching', 1941, 12, 13, 23, 40, 30000, 8 * H],
      ];
      for (const [zone, y, mo, d, h, mi, earlier, later] of overlaps) {
        const label = `${zone} ${y}-${mo}-${d} ${h}:${mi}`;
        let thrown: unknown;
        try {
          at(y, mo, d, h, mi, 0, zone, { ambiguous: 'reject' });
        } catch (e) {
          thrown = e;
        }
        expect(thrown, label).toBeInstanceOf(AmbiguousLocalTimeError);
        expect((thrown as AmbiguousLocalTimeError).offsetsMinutes, label).toEqual([earlier / 60, later / 60]);
        expect(at(y, mo, d, h, mi, 0, zone, { ambiguous: 'earlier' }).offsetSeconds, label).toBe(earlier);
        expect(at(y, mo, d, h, mi, 0, zone, { ambiguous: 'later' }).offsetSeconds, label).toBe(later);
      }
      // With no choice given, the earlier one is used and the warning does not call it daylight saving.
      const silent = at(1945, 9, 11, 23, 0, 0, 'Asia/Kuala_Lumpur');
      expect(silent.offsetSeconds).toBe(9 * H);
      expect(silent.warnings?.[0]).toContain('occurs twice in timezone "Asia/Kuala_Lumpur" because the clocks were set back');
      expect(silent.warnings?.[0]).not.toMatch(/daylight/i);
    });
  });

  describe('daylight saving, in and before 1970', () => {
    it('US: Los Angeles 4 Jul 2024 is -7:00; New York 6 Jan 1974 03:00 is -4:00 (the 1974 energy-crisis DST began that day)', () => {
      // tzdb northamerica: Rule US 1974 only Jan 6 2:00 1:00 D; Rule US 2007 max Mar Sun>=8 2:00 1:00 D
      expect(at(2024, 7, 4, 12, 0, 0, 'America/Los_Angeles').offsetSeconds).toBe(-25200);
      expect(at(1974, 1, 6, 3, 0, 0, 'America/New_York').offsetSeconds).toBe(-14400);
      expect(at(1974, 1, 6, 1, 0, 0, 'America/New_York').offsetSeconds).toBe(-18000);
    });

    it('UK: British Standard Time was +1:00 all year from 1968-10-27 to 1971-10-31', () => {
      // tzdb europe: Zone Europe/London  ... 1:00 - BST 1971 Oct 31 2:00u
      const winter = at(1969, 1, 15, 12, 0, 0, 'Europe/London');
      expect(winter.offsetSeconds).toBe(3600);
      expect(winter.warnings?.some((w) => w.includes('before 1970'))).toBe(true);
    });
  });

  describe('a gap or an overlap is never resolved silently', () => {
    it('Kuala Lumpur 1981-12-31 23:30-23:59 does not exist (clocks went from 23:30 +7:30 to 00:00 +8)', () => {
      expect(() => at(1981, 12, 31, 23, 45, 0, 'Asia/Kuala_Lumpur')).toThrow(NonexistentLocalTimeError);
      expect(() => at(1981, 12, 31, 23, 45, 0, 'Asia/Kuala_Lumpur')).toThrow('does not exist in timezone "Asia/Kuala_Lumpur"');
      // The edges: 23:29:59 exists (+7:30) and 00:00:00 on 1 Jan exists (+8).
      expect(at(1981, 12, 31, 23, 29, 59, 'Asia/Kuala_Lumpur').offsetSeconds).toBe(27000);
      expect(() => at(1981, 12, 31, 23, 30, 0, 'Asia/Kuala_Lumpur')).toThrow(NonexistentLocalTimeError);
    });

    it('New York 2024-03-10 02:30 is in the spring-forward gap (clocks 02:00 to 03:00)', () => {
      expect(() => at(2024, 3, 10, 2, 30, 0, 'America/New_York')).toThrow(NonexistentLocalTimeError);
    });

    it('Samoa skipped the whole of 30 Dec 2011 (Pacific/Apia, -10 to +14)', () => {
      // tzdb australasia: Zone Pacific/Apia  -11:00 WS%sT 2011 Dec 29 24:00; 13:00 WS%sT
      expect(() => at(2011, 12, 30, 12, 0, 0, 'Pacific/Apia')).toThrow(NonexistentLocalTimeError);
      expect(at(2011, 12, 31, 12, 0, 0, 'Pacific/Apia').offsetSeconds).toBe(14 * 3600);
    });

    it('New York 2024-11-03 01:30 occurs twice: reject throws with both offsets, earlier/later choose', () => {
      let err: unknown;
      try {
        at(2024, 11, 3, 1, 30, 0, 'America/New_York', { ambiguous: 'reject' });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AmbiguousLocalTimeError);
      expect((err as AmbiguousLocalTimeError).offsetsMinutes).toEqual([-240, -300]);
      expect((err as Error).message).toContain('occurs twice');

      const earlier = at(2024, 11, 3, 1, 30, 0, 'America/New_York', { ambiguous: 'earlier' });
      expect(earlier.offsetSeconds).toBe(-14400);
      expect(earlier.utcDateTimeString).toBe('2024-11-03T05:30:00.000Z');
      const later = at(2024, 11, 3, 1, 30, 0, 'America/New_York', { ambiguous: 'later' });
      expect(later.offsetSeconds).toBe(-18000);
      expect(later.utcDateTimeString).toBe('2024-11-03T06:30:00.000Z');
      // A choice is still reported.
      expect(later.warnings?.some((w) => w.includes('Ambiguous local time'))).toBe(true);
    });

    it('with no option the earlier time is used and the warning says so (behaviour from before locations-select)', () => {
      const r = at(2024, 11, 3, 1, 30, 0, 'America/New_York');
      expect(r.offsetSeconds).toBe(-14400);
      expect(r.warnings?.some((w) => w.includes('Ambiguous local time') && w.includes('earlier'))).toBe(true);
    });

    it('an overlap that is not an hour: Lord Howe 2024-04-07 01:45 (30 minutes: +11:00 then +10:30)', () => {
      // tzdb australasia: Lord Howe DST is 30 minutes; ends 2024-04-07 02:00 LHDT, back to 01:30 LHST.
      expect(() => at(2024, 4, 7, 1, 45, 0, 'Australia/Lord_Howe', { ambiguous: 'reject' })).toThrow(AmbiguousLocalTimeError);
      expect(at(2024, 4, 7, 1, 45, 0, 'Australia/Lord_Howe', { ambiguous: 'earlier' }).offsetSeconds).toBe(39600);
      expect(at(2024, 4, 7, 1, 45, 0, 'Australia/Lord_Howe', { ambiguous: 'later' }).offsetSeconds).toBe(37800);
    });

    it('times next to a gap or overlap that are not affected give a single offset with no warning', () => {
      const r = at(2024, 11, 3, 3, 0, 0, 'America/New_York', { ambiguous: 'reject' });
      expect(r.offsetSeconds).toBe(-18000);
      expect(r.warnings).toBeUndefined();
    });
  });
});
