import { describe, expect, it } from 'vitest';
import {
  buildReferenceData,
  dasaPeriodsReference,
  nakshatraReference,
  planetReference,
  searchHouseMatters,
  signReference,
} from '../src/core/reference.js';
import { HOUSE_MATTERS, REFERENCE_PLANETS, SIGN_CHARACTERISTICS, STAR_GENDERS } from '../src/data/reference.js';
import { NAKSHATRAS, ZODIAC_SIGNS } from '../src/engine/kp-lords.js';
import app from '../src/index.js';

/**
 * The Reference sections ported from KP-Qt (#137). Expected rows are KP-Qt's captured reference inputs in
 * `docs/reference-{nakshatra-dialog,planets-dialog,signs-dialog,house-matters}.md`, which its own
 * `tests/kp-dialogs` asserts. Star names are this engine's spellings (`NAKSHATRAS`), not KP-Qt's.
 */

const values = (rows: Array<{ label: string; value: string }>) => rows.map((r) => r.value);

describe('Characteristics of Nakshatras', () => {
  it('matches the three rows captured for KP-Qt', () => {
    expect(nakshatraReference(0)).toEqual({
      number: 1, name: 'Ashwini', gender: 'Male',
      longitude: '00° 00´ - 13° 20´', sign: 'Aries 00° 00´ - 13° 20´', lord: 'Ketu',
    });
    expect(nakshatraReference(4)).toEqual({
      number: 5, name: 'Mrigashira', gender: 'Eunuch',
      longitude: '53° 20´ - 66° 40´', sign: 'Taurus 23° 20´ - Gemini 06° 40´', lord: 'Mars',
    });
    expect(nakshatraReference(15)).toEqual({
      number: 16, name: 'Vishakha', gender: 'Female',
      longitude: '200° 00´ - 213° 20´', sign: 'Libra 20° 00´ - Scorpio 03° 20´', lord: 'Jupiter',
    });
  });

  it("has KP-Qt's gender for all 27 stars", () => {
    // docs/reference-nakshatra-dialog.md, in star order.
    const expected = 'M F F F E F M M F F F F M F F F M F E F F M F E M M F'.split(' ');
    const letter = { Male: 'M', Female: 'F', Eunuch: 'E' } as const;
    expect(STAR_GENDERS.map((g) => letter[g])).toEqual(expected);
    expect(STAR_GENDERS).toHaveLength(NAKSHATRAS.length);
  });

  it('closes a span that ends on a sign boundary inside its own sign', () => {
    expect(nakshatraReference(8).sign).toBe('Cancer 16° 40´ - 30° 00´');
    expect(nakshatraReference(8).longitude).toBe('106° 40´ - 120° 00´');
    expect(nakshatraReference(17).sign).toBe('Scorpio 16° 40´ - 30° 00´');
    expect(nakshatraReference(26).sign).toBe('Pisces 16° 40´ - 30° 00´');
    expect(nakshatraReference(26).longitude).toBe('346° 40´ - 360° 00´');
  });

  it('spans are contiguous and each is 13°20′', () => {
    for (let i = 0; i < 27; i++) {
      const [start, end] = nakshatraReference(i).longitude.split(' - ');
      if (i > 0) expect(start).toBe(nakshatraReference(i - 1).longitude.split(' - ')[1]);
      const minutes = (s: string) => Number(s.slice(0, s.indexOf('°'))) * 60 + Number(s.slice(-3, -1));
      expect(minutes(end) - minutes(start)).toBe(800);
    }
  });

  it('rejects an index outside 0..26', () => {
    for (const bad of [-1, 27, 1.5, Number.NaN]) expect(() => nakshatraReference(bad)).toThrow(RangeError);
  });
});

describe('Vimshottari Dasa Periods', () => {
  it('lists the nine lords in dasa order, 120 years in all', () => {
    const { totalYears, periods } = dasaPeriodsReference();
    expect(periods).toEqual([
      { lord: 'Ketu', years: 7 }, { lord: 'Venus', years: 20 }, { lord: 'Sun', years: 6 },
      { lord: 'Moon', years: 10 }, { lord: 'Mars', years: 7 }, { lord: 'Rahu', years: 18 },
      { lord: 'Jupiter', years: 16 }, { lord: 'Saturn', years: 19 }, { lord: 'Mercury', years: 17 },
    ]);
    expect(totalYears).toBe(120);
    expect(periods.reduce((sum, p) => sum + p.years, 0)).toBe(totalYears);
  });
});

describe('Characteristics of Planets', () => {
  it('has the 13 rows in KP-Qt order', () => {
    expect(planetReference('Sun').rows.map((r) => r.label)).toEqual([
      'Gender', 'Lord of', 'Friends', 'Enemies', 'Neutral', 'Stars', 'Lord of Day', 'Element', 'Direction',
      'Body Parts', 'Mooltrikona', 'Exaltation', 'Debilitation',
    ]);
  });

  it('matches the three planets captured for KP-Qt', () => {
    expect(values(planetReference('Sun').rows)).toEqual([
      'Male', 'Leo', 'Moon, Mars, Jupiter', 'Saturn, Venus', 'Mercury',
      'Krittika, Uttara Phalguni, Uttara Ashadha', 'Sunday', 'Fire', 'East',
      'Heart, Right eye (Males), Left eye (Females), Mouth, Spleen, Throat, Brain',
      'Leo 0 - 20 deg.', 'Aries 10 deg.', 'Libra 10 deg.',
    ]);
    expect(values(planetReference('Mercury').rows)).toEqual([
      'Male eunuch', 'Gemini, Virgo', 'Sun, Venus', 'Moon', 'Saturn, Mars, Jupiter',
      'Ashlesha, Jyeshtha, Revati', 'Wednesday', 'Earth', 'North',
      'Abdomen, Tongue, Lungs, Bowels, Skin, Arms, Mouth, Hair, Nervous Centre',
      'Virgo 15 - 20 deg.', 'Virgo 15 deg.', 'Pisces 15 deg.',
    ]);
    expect(values(planetReference('Saturn').rows)).toEqual([
      'Female eunuch', 'Capricorn, Aquarius', 'Mercury, Venus', 'Sun, Moon, Mars', 'Jupiter',
      'Pushya, Anuradha, Uttara Bhadrapada', 'Saturday', 'Air', 'West',
      'Ears, Teeth, Feet, Knees, Ribs, Nails',
      'Aquarius 1 - 20 deg.', 'Libra 20 deg.', 'Aries 20 deg.',
    ]);
  });

  it('every planet rules three stars and one weekday; friends, enemies and neutrals cover the other six', () => {
    for (const planet of REFERENCE_PLANETS) {
      const row = Object.fromEntries(planetReference(planet).rows.map((r) => [r.label, r.value]));
      expect(row['Stars'].split(', ')).toHaveLength(3);
      expect(row['Lord of Day'].split(', ')).toHaveLength(1);
      const related = ['Friends', 'Enemies', 'Neutral'].flatMap((k) => (row[k] === 'None' ? [] : row[k].split(', ')));
      expect([...related].sort()).toEqual(REFERENCE_PLANETS.filter((p) => p !== planet).sort());
    }
  });
});

describe('Characteristics of Signs', () => {
  it('has the 16 rows in KP-Qt order', () => {
    expect(signReference(0).rows.map((r) => r.label)).toEqual([
      'Number', 'Lord', 'Odd/Even', 'Gender', 'Positive/Negative', 'Direction', 'Mobility', 'Manner of Rising',
      'Body Parts', 'Colour', 'Stature', 'Element', 'Humour', 'Mute', 'Vocal', 'Fruitful/Barren',
    ]);
  });

  it('matches the three signs captured for KP-Qt', () => {
    expect(values(signReference(0).rows)).toEqual([
      '1', 'Mars', 'Odd', 'Male', 'Positive', 'East', 'Movable', 'Hind First', 'Head', 'Red', 'Short', 'Fire',
      'Bilious', 'No', 'No', 'Barren',
    ]);
    expect(values(signReference(6).rows)).toEqual([
      '7', 'Venus', 'Odd', 'Male', 'Positive', 'West', 'Movable', 'Head First', 'Ovaries, Prostate glands', 'Green',
      'Long', 'Air', 'Mixed', 'No', 'Yes', 'Fruitful',
    ]);
    expect(values(signReference(11).rows)).toEqual([
      '12', 'Jupiter', 'Even', 'Female', 'Negative', 'North', 'Common', 'Both First', 'Feet', 'Pink', 'Short',
      'Water', 'Phlegm', 'Yes', 'No', 'Fruitful',
    ]);
  });

  it('the fixed columns follow the sign cycles', () => {
    expect(SIGN_CHARACTERISTICS).toHaveLength(ZODIAC_SIGNS.length);
    SIGN_CHARACTERISTICS.forEach((c, i) => {
      expect(c.gender).toBe(i % 2 === 0 ? 'Male' : 'Female');
      expect(c.polarity).toBe(i % 2 === 0 ? 'Positive' : 'Negative');
      expect(c.element).toBe(['Fire', 'Earth', 'Air', 'Water'][i % 4]);
      expect(c.direction).toBe(['East', 'South', 'West', 'North'][i % 4]);
      expect(c.mobility).toBe(['Movable', 'Fixed', 'Common'][i % 3]);
    });
  });

  it('rejects an index outside 0..11', () => {
    for (const bad of [-1, 12, 0.5]) expect(() => signReference(bad)).toThrow(RangeError);
  });
});

describe('House Matters', () => {
  it("answers KP-Qt's three reference searches", () => {
    expect(searchHouseMatters('marriage')).toEqual([{ topic: 'Marriage', houses: '2-7-11' }]);
    expect(searchHouseMatters('purchase')).toEqual([
      { topic: 'Purchase of house', houses: '2-4-11 (Fixed sign)' },
      { topic: 'Purchase of car', houses: '2-4-11 (Movable sign)' },
    ]);
    expect(searchHouseMatters('zzz')).toEqual([]);
  });

  it('ignores case and surrounding spaces, and lists all 15 for an empty search', () => {
    expect(searchHouseMatters('  OVERSEAS ')).toEqual([{ topic: 'Overseas travel', houses: '3-9-12' }]);
    expect(searchHouseMatters('')).toHaveLength(15);
    expect(HOUSE_MATTERS).toHaveLength(15);
  });

  it('spells Transfer correctly (KP-Qt keeps "Tranfer")', () => {
    expect(searchHouseMatters('transfer')).toEqual([{ topic: 'Transfer', houses: '3-10-12' }]);
  });
});

describe('GET /api/reference', () => {
  it('returns the five sections', async () => {
    const res = await app.request('/api/reference');
    expect(res.status).toBe(200);
    const body = (await res.json()) as ReturnType<typeof buildReferenceData>;
    expect(body).toEqual(buildReferenceData());
    expect(body.nakshatras).toHaveLength(27);
    expect(body.dasaPeriods.periods).toHaveLength(9);
    expect(body.planets.map((p) => p.name)).toEqual([...REFERENCE_PLANETS]);
    expect(body.signs).toHaveLength(12);
    expect(body.houseMatters).toHaveLength(15);
  });
});
