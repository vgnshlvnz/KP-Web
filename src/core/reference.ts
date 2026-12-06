/**
 * The Reference page's five sections (#137), ported from KP-Qt's Reference menu
 * (`src/dialogs/smalldialogs.cpp`): Characteristics of Nakshatra, Vimshottari Dasa Periods,
 * Characteristics of Planets, Characteristics of Signs, House Matters.
 *
 * Fixed strings come from `src/data/reference.ts`. Everything that follows from a KP table is derived
 * from this engine's own tables, so names and lords are the ones the rest of KP-Web shows. KP-Qt's
 * Find House and Midpoint Interpretation are placeholders there and are not ported.
 */
import { DASHA_YEARS, NAKSHATRAS, TOTAL_DASHA_YEARS, VIMSHOTTARI_LORDS, ZODIAC_SIGNS } from '../engine/kp-lords.js';
import { DAY_LORDS } from '../engine/ruling-planets.js';
import {
  HOUSE_MATTERS,
  PLANET_CHARACTERISTICS,
  REFERENCE_PLANETS,
  SIGN_CHARACTERISTICS,
  STAR_GENDERS,
  type HouseMatter,
  type ReferencePlanet,
} from '../data/reference.js';

/** One labelled line of a characteristics table. */
export interface ReferenceRow {
  label: string;
  value: string;
}

export interface NakshatraReference {
  number: number;
  name: string;
  gender: string;
  /** Sidereal span from 0° Aries, e.g. `53° 20´ - 66° 40´`. */
  longitude: string;
  /** The same span within its sign or signs, e.g. `Taurus 23° 20´ - Gemini 06° 40´`. */
  sign: string;
  lord: string;
}

export interface DasaPeriodReference {
  lord: string;
  years: number;
}

export interface PlanetReference {
  name: ReferencePlanet;
  rows: ReferenceRow[];
}

export interface SignReference {
  number: number;
  name: string;
  rows: ReferenceRow[];
}

export interface ReferenceData {
  nakshatras: NakshatraReference[];
  dasaPeriods: { totalYears: number; periods: DasaPeriodReference[] };
  planets: PlanetReference[];
  signs: SignReference[];
  houseMatters: HouseMatter[];
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** One nakshatra is 13°20' = 800 arcminutes; a sign is 1800. Whole arcminutes keep the spans exact. */
const STAR_ARCMIN = 800;
const SIGN_ARCMIN = 1800;

/** `DD° MM´`, zero-padded to two digits, as KP-Qt's `fmtSpan` prints it. */
function formatArcminutes(arcmin: number): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${pad(Math.floor(arcmin / 60))}° ${pad(arcmin % 60)}´`;
}

/**
 * Gender, span and lord of nakshatra `index` (0 = Ashwini .. 26 = Revati).
 *
 * A span that ends exactly on a sign boundary (Ashlesha, Jyeshtha, Revati) is closed in its own sign:
 * `Cancer 16° 40´ - 30° 00´`, and Revati's longitude ends at `360° 00´`. KP-Qt's formatter wraps those
 * ends into the next sign (`Leo 00° 00´`, `00° 00´`); the captured product rows do not cover them.
 */
export function nakshatraReference(index: number): NakshatraReference {
  if (!Number.isInteger(index) || index < 0 || index >= NAKSHATRAS.length) {
    throw new RangeError('Nakshatra index must be an integer from 0 to 26.');
  }
  const nak = NAKSHATRAS[index];
  const start = index * STAR_ARCMIN;
  const end = start + STAR_ARCMIN;
  const startSign = Math.floor(start / SIGN_ARCMIN);
  // The sign holding the last point of the span, so an end on a boundary stays in the starting sign.
  const endSign = Math.floor((end - 1) / SIGN_ARCMIN);
  const startInSign = formatArcminutes(start - startSign * SIGN_ARCMIN);
  const endInSign = formatArcminutes(end - endSign * SIGN_ARCMIN);
  const sign =
    endSign === startSign
      ? `${ZODIAC_SIGNS[startSign].name} ${startInSign} - ${endInSign}`
      : `${ZODIAC_SIGNS[startSign].name} ${startInSign} - ${ZODIAC_SIGNS[endSign].name} ${endInSign}`;
  return {
    number: nak.number,
    name: nak.name,
    gender: STAR_GENDERS[index],
    longitude: `${formatArcminutes(start)} - ${formatArcminutes(end)}`,
    sign,
    lord: nak.lord,
  };
}

/** The nine Vimshottari lords in dasa order with their years (120 in all). */
export function dasaPeriodsReference(): { totalYears: number; periods: DasaPeriodReference[] } {
  return {
    totalYears: TOTAL_DASHA_YEARS,
    periods: VIMSHOTTARI_LORDS.map((lord) => ({ lord, years: DASHA_YEARS[lord] })),
  };
}

/** The 13 rows of Characteristics of Planets for one of Sun .. Saturn. */
export function planetReference(planet: ReferencePlanet): PlanetReference {
  const c = PLANET_CHARACTERISTICS[planet];
  if (!c) throw new RangeError(`No planet characteristics for "${String(planet)}".`);
  const lordOf = ZODIAC_SIGNS.filter((s) => s.lord === planet).map((s) => s.name);
  const stars = NAKSHATRAS.filter((n) => n.lord === planet).map((n) => n.name);
  const days = WEEKDAYS.filter((_, i) => DAY_LORDS[i] === planet);
  return {
    name: planet,
    rows: [
      { label: 'Gender', value: c.gender },
      { label: 'Lord of', value: lordOf.join(', ') },
      { label: 'Friends', value: c.friends },
      { label: 'Enemies', value: c.enemies },
      { label: 'Neutral', value: c.neutral },
      { label: 'Stars', value: stars.join(', ') },
      { label: 'Lord of Day', value: days.join(', ') },
      { label: 'Element', value: c.element },
      { label: 'Direction', value: c.direction },
      { label: 'Body Parts', value: c.bodyParts },
      { label: 'Mooltrikona', value: c.mooltrikona },
      { label: 'Exaltation', value: c.exaltation },
      { label: 'Debilitation', value: c.debilitation },
    ],
  };
}

/** The 16 rows of Characteristics of Signs for sign `index` (0 = Aries .. 11 = Pisces). */
export function signReference(index: number): SignReference {
  if (!Number.isInteger(index) || index < 0 || index >= ZODIAC_SIGNS.length) {
    throw new RangeError('Sign index must be an integer from 0 to 11.');
  }
  const c = SIGN_CHARACTERISTICS[index];
  return {
    number: index + 1,
    name: ZODIAC_SIGNS[index].name,
    rows: [
      { label: 'Number', value: String(index + 1) },
      { label: 'Lord', value: ZODIAC_SIGNS[index].lord },
      // Aries is the 1st sign, so an even index is an odd sign.
      { label: 'Odd/Even', value: index % 2 === 0 ? 'Odd' : 'Even' },
      { label: 'Gender', value: c.gender },
      { label: 'Positive/Negative', value: c.polarity },
      { label: 'Direction', value: c.direction },
      { label: 'Mobility', value: c.mobility },
      { label: 'Manner of Rising', value: c.rising },
      { label: 'Body Parts', value: c.bodyParts },
      { label: 'Colour', value: c.colour },
      { label: 'Stature', value: c.stature },
      { label: 'Element', value: c.element },
      { label: 'Humour', value: c.humour },
      { label: 'Mute', value: c.mute },
      { label: 'Vocal', value: c.vocal },
      { label: 'Fruitful/Barren', value: c.fruitful },
    ],
  };
}

/**
 * House Matters search: topics containing `query`, ignoring case and surrounding spaces, in table order.
 * An empty query returns the whole table (KP-Qt's dialog shows nothing until something is typed).
 */
export function searchHouseMatters(query: string): HouseMatter[] {
  const q = query.trim().toLowerCase();
  return HOUSE_MATTERS.filter((m) => m.topic.toLowerCase().includes(q)).map((m) => ({ ...m }));
}

/** Everything the Reference page shows, for `GET /api/reference`. */
export function buildReferenceData(): ReferenceData {
  return {
    nakshatras: NAKSHATRAS.map((_, i) => nakshatraReference(i)),
    dasaPeriods: dasaPeriodsReference(),
    planets: REFERENCE_PLANETS.map((p) => planetReference(p)),
    signs: ZODIAC_SIGNS.map((_, i) => signReference(i)),
    houseMatters: searchHouseMatters(''),
  };
}
