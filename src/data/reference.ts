/**
 * Fixed tables for the Reference page (#137), ported from KP-Qt's Reference menu
 * (`src/livedata/kpconst.cpp`: `kStarGenders`, `kPlanetChars`, `kSignChars`, `kHouseMatters`).
 * KP-Qt recorded them from the KPAstro 3.0 reference dialogs and its help file.
 *
 * Only what cannot be derived is stored here. Lords, a planet's signs, stars and weekday, and the dasa
 * years come from the engine's own tables in `src/core/reference.ts`.
 */

export type ReferenceGender = 'Male' | 'Female' | 'Eunuch';

/** Gender of each nakshatra, in `NAKSHATRAS` order (Ashwini .. Revati). */
export const STAR_GENDERS: readonly ReferenceGender[] = [
  'Male', 'Female', 'Female', // Ashwini, Bharani, Krittika
  'Female', 'Eunuch', 'Female', // Rohini, Mrigashira, Ardra
  'Male', 'Male', 'Female', // Punarvasu, Pushya, Ashlesha
  'Female', 'Female', 'Female', // Magha, Purva Phalguni, Uttara Phalguni
  'Male', 'Female', 'Female', // Hasta, Chitra, Swati
  'Female', 'Male', 'Female', // Vishakha, Anuradha, Jyeshtha
  'Eunuch', 'Female', 'Female', // Mula, Purva Ashadha, Uttara Ashadha
  'Male', 'Female', 'Eunuch', // Shravana, Dhanishta, Shatabhisha
  'Male', 'Male', 'Female', // Purva Bhadrapada, Uttara Bhadrapada, Revati
];

/** The seven planets the Characteristics of Planets section covers, in KP-Qt's order. */
export const REFERENCE_PLANETS = ['Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn'] as const;
export type ReferencePlanet = (typeof REFERENCE_PLANETS)[number];

export interface PlanetCharacteristics {
  gender: string;
  /** Friends, enemies and neutrals keep KP-Qt's order (Venus: "Saturn, Mercury"). */
  friends: string;
  enemies: string;
  neutral: string;
  element: string;
  direction: string;
  bodyParts: string;
  mooltrikona: string;
  exaltation: string;
  debilitation: string;
}

export const PLANET_CHARACTERISTICS: Readonly<Record<ReferencePlanet, PlanetCharacteristics>> = {
  Sun: {
    gender: 'Male', friends: 'Moon, Mars, Jupiter', enemies: 'Saturn, Venus', neutral: 'Mercury',
    element: 'Fire', direction: 'East',
    bodyParts: 'Heart, Right eye (Males), Left eye (Females), Mouth, Spleen, Throat, Brain',
    mooltrikona: 'Leo 0 - 20 deg.', exaltation: 'Aries 10 deg.', debilitation: 'Libra 10 deg.',
  },
  Moon: {
    gender: 'Female', friends: 'Sun, Mercury', enemies: 'None', neutral: 'Mars, Jupiter, Venus, Saturn',
    element: 'Water', direction: 'North West',
    bodyParts: 'Left eye (Males), Right eye (Females), Breasts, Stomach, Uterus, Food pipe, Ovaries',
    mooltrikona: 'Taurus 3 - 30 deg.', exaltation: 'Taurus 3 deg.', debilitation: 'Scorpio 3 deg.',
  },
  Mars: {
    gender: 'Male', friends: 'Sun, Moon, Jupiter', enemies: 'Mercury', neutral: 'Saturn, Venus',
    element: 'Fire', direction: 'South',
    bodyParts:
      'External sex organs, Muscular system, Left ear, Face, Head, Prostate gland, Groins, Rectum, Testicles, Red bone marrow',
    mooltrikona: 'Aries 0 - 12 deg.', exaltation: 'Capricorn 28 deg.', debilitation: 'Cancer 28 deg.',
  },
  Mercury: {
    gender: 'Male eunuch', friends: 'Sun, Venus', enemies: 'Moon', neutral: 'Saturn, Mars, Jupiter',
    element: 'Earth', direction: 'North',
    bodyParts: 'Abdomen, Tongue, Lungs, Bowels, Skin, Arms, Mouth, Hair, Nervous Centre',
    mooltrikona: 'Virgo 15 - 20 deg.', exaltation: 'Virgo 15 deg.', debilitation: 'Pisces 15 deg.',
  },
  Jupiter: {
    gender: 'Male', friends: 'Sun, Moon, Mars', enemies: 'Mercury, Venus', neutral: 'Saturn',
    element: 'Ether', direction: 'North East',
    bodyParts: 'Liver, Kidney, Thigh, Blood, Arterial System',
    mooltrikona: 'Sagittarius 0 - 10 deg.', exaltation: 'Cancer 5 deg.', debilitation: 'Capricorn 5 deg.',
  },
  Venus: {
    gender: 'Female', friends: 'Saturn, Mercury', enemies: 'Sun, Moon', neutral: 'Mars, Jupiter',
    element: 'Water', direction: 'South East',
    bodyParts: 'Eye, Generative System, Throat, Chin, Cheeks, Kidneys',
    mooltrikona: 'Libra 0 - 15 deg.', exaltation: 'Pisces 27 deg.', debilitation: 'Virgo 27 deg.',
  },
  Saturn: {
    gender: 'Female eunuch', friends: 'Mercury, Venus', enemies: 'Sun, Moon, Mars', neutral: 'Jupiter',
    element: 'Air', direction: 'West',
    bodyParts: 'Ears, Teeth, Feet, Knees, Ribs, Nails',
    mooltrikona: 'Aquarius 1 - 20 deg.', exaltation: 'Libra 20 deg.', debilitation: 'Aries 20 deg.',
  },
};

export interface SignCharacteristics {
  gender: string;
  polarity: string;
  direction: string;
  mobility: string;
  rising: string;
  bodyParts: string;
  colour: string;
  stature: string;
  element: string;
  humour: string;
  mute: string;
  vocal: string;
  fruitful: string;
}

const sign = (
  gender: string, polarity: string, direction: string, mobility: string, rising: string, bodyParts: string,
  colour: string, stature: string, element: string, humour: string, mute: string, vocal: string, fruitful: string
): SignCharacteristics => ({
  gender, polarity, direction, mobility, rising, bodyParts, colour, stature, element, humour, mute, vocal, fruitful,
});

/** One entry per sign, in `ZODIAC_SIGNS` order (Aries .. Pisces). */
export const SIGN_CHARACTERISTICS: readonly SignCharacteristics[] = [
  sign('Male', 'Positive', 'East', 'Movable', 'Hind First', 'Head', 'Red', 'Short', 'Fire', 'Bilious', 'No', 'No', 'Barren'),
  sign('Female', 'Negative', 'South', 'Fixed', 'Hind First', 'Mouth, Throat, Lips', 'White', 'Short', 'Earth', 'Windy', 'No', 'No', 'Fruitful'),
  sign('Male', 'Positive', 'West', 'Common', 'Head First', 'Hands, Shoulders', 'Green', 'Medium', 'Air', 'Mixed', 'No', 'Yes', 'Barren'),
  sign('Female', 'Negative', 'North', 'Movable', 'Hind First', 'Stomach, Kidneys', 'Pink', 'Medium', 'Water', 'Phlegm', 'Yes', 'No', 'Fruitful'),
  sign('Male', 'Positive', 'East', 'Fixed', 'Head First', 'Heart', 'Red', 'Long', 'Fire', 'Bilious', 'No', 'No', 'Barren'),
  sign('Female', 'Negative', 'South', 'Common', 'Head First', 'Lower parts of stomach', 'White', 'Long', 'Earth', 'Windy', 'No', 'No', 'Barren'),
  sign('Male', 'Positive', 'West', 'Movable', 'Head First', 'Ovaries, Prostate glands', 'Green', 'Long', 'Air', 'Mixed', 'No', 'Yes', 'Fruitful'),
  sign('Female', 'Negative', 'North', 'Fixed', 'Head First', 'Private Parts', 'Pink', 'Long', 'Water', 'Phlegm', 'Yes', 'No', 'Fruitful'),
  sign('Male', 'Positive', 'East', 'Common', 'Hind First', 'Thighs, Joints in the leg', 'Red', 'Medium', 'Fire', 'Bilious', 'No', 'No', 'Fruitful'),
  sign('Female', 'Negative', 'South', 'Movable', 'Hind First', 'Knees', 'White', 'Medium', 'Earth', 'Windy', 'No', 'No', 'Fruitful'),
  sign('Male', 'Positive', 'West', 'Fixed', 'Head First', 'Intestines, Parts below knees', 'Green', 'Short', 'Air', 'Mixed', 'No', 'Yes', 'Fruitful'),
  sign('Female', 'Negative', 'North', 'Common', 'Both First', 'Feet', 'Pink', 'Short', 'Water', 'Phlegm', 'Yes', 'No', 'Fruitful'),
];

export interface HouseMatter {
  topic: string;
  /** Houses to check, as KP-Qt prints them, e.g. `2-7-11` or `2-4-11 (Fixed sign)`. */
  houses: string;
}

/**
 * Matter -> houses to check. KP-Qt keeps the source's "Tranfer" misspelling; it is spelled "Transfer"
 * here so a search for "transfer" finds it.
 */
export const HOUSE_MATTERS: readonly HouseMatter[] = [
  { topic: 'School admission', houses: '4-9-11' },
  { topic: 'Success in education', houses: '4-11' },
  { topic: 'Higher studies', houses: '4-9-11' },
  { topic: 'College admission', houses: '4-6-11' },
  { topic: 'Getting a job', houses: '2-6-10' },
  { topic: 'Transfer', houses: '3-10-12' },
  { topic: 'Promotion', houses: '2-6-10-11' },
  { topic: 'Litigation', houses: '6-11' },
  { topic: 'Marriage', houses: '2-7-11' },
  { topic: 'Child birth', houses: '2-5-11' },
  { topic: 'Divorce', houses: '1-6-10' },
  { topic: 'Purchase of house', houses: '2-4-11 (Fixed sign)' },
  { topic: 'Purchase of car', houses: '2-4-11 (Movable sign)' },
  { topic: 'Overseas travel', houses: '3-9-12' },
  { topic: 'Return of missing son', houses: '3-11' },
];
