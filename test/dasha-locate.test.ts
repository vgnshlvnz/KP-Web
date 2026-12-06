import { describe, it, expect } from 'vitest';
import {
  buildDashaTree,
  DASHA_LEVELS,
  DASHA_SEQUENCE_UNITS,
  DASHA_UNIT_EIGHTHS,
  DASHA_UNIT_MS,
  DASHA_UNITS_PER_YEAR,
  DASHA_WINDOW_COUNTS,
  locateDasha,
} from '../src/engine/dasha-locate.js';
import type { DashaLevel, DashaTree, DashaWindow } from '../src/engine/dasha-locate.js';
import { calculateVimshottariDasha, getDashaAtBirth } from '../src/engine/dasha.js';
import { DASHA_YEAR_DAYS } from '../src/engine/conventions.js';
import {
  DASHA_YEARS,
  NAKSHATRA_SPAN_DEG,
  TOTAL_DASHA_YEARS,
  VIMSHOTTARI_LORDS,
} from '../src/engine/kp-lords.js';

/**
 * Unit tests of `src/engine/dasha-locate.ts` (the writer's own tests: invariants and agreement with the
 * existing `dasha.ts`). The independent exact-arithmetic oracle and the KP-Qt reference cases are in
 * `dasha-locate-reference.test.ts`, written by someone else.
 *
 * Moon longitudes of the five named cases are the KP Old Moon of `docs/build-fix/audit.md` Appendix A.1-A.5
 * (as already used by `test/dasha.test.ts` CASES): birth instants and longitudes are copied from there.
 */
const CASES: Array<{ id: string; birthUtc: Date; moon: number }> = [
  { id: 'kl1992', birthUtc: new Date('1992-03-10T22:14:00Z'), moon: 42.0295069 },
  { id: 'gw2000', birthUtc: new Date('2000-01-01T12:00:00Z'), moon: 199.5673813 },
  { id: 'chn1950', birthUtc: new Date('1950-06-15T18:29:30Z'), moon: 62.2216636 },
  { id: 'pj2026', birthUtc: new Date('2026-11-21T01:00:00Z'), moon: 346.5658552 },
  { id: 'tromso2010', birthUtc: new Date('2010-12-21T03:00:00Z'), moon: 62.4477699 },
];

const BIRTH = new Date('2001-05-17T04:30:00Z');
const MS_PER_YEAR = DASHA_YEAR_DAYS * 86_400_000;

/** Moon longitudes: 0, every nakshatra start, just under 360, the five cases, and a 200-value grid. */
const LONGITUDES: number[] = [
  0,
  ...Array.from({ length: 27 }, (_, n) => n * NAKSHATRA_SPAN_DEG),
  359.9999999,
  ...CASES.map((c) => c.moon),
  ...Array.from({ length: 200 }, (_, i) => (i * 360) / 200 + 0.137),
];

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32), so the tests do not change between runs. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The window of each level containing the whole-millisecond instant `t`, by linear scan of the built tree. */
function scan(tree: DashaTree, t: number): Record<DashaLevel, DashaWindow> | null {
  const out = {} as Record<DashaLevel, DashaWindow>;
  for (const level of DASHA_LEVELS) {
    const w = tree.windows[level].find((x) => x.startMs <= t && t < x.endMs);
    if (!w) return null;
    out[level] = w;
  }
  return out;
}

describe('units', () => {
  it('one unit is 1/120^3 of a dasha year = 18262.125 ms exactly, 8 units = 146097 ms', () => {
    expect(DASHA_UNITS_PER_YEAR).toBe(1_728_000);
    expect(DASHA_UNIT_MS).toBe(18262.125);
    expect(DASHA_UNIT_EIGHTHS).toBe(146097);
    expect(DASHA_UNIT_MS * DASHA_UNITS_PER_YEAR).toBe(DASHA_YEAR_DAYS * 86_400_000);
    expect(DASHA_SEQUENCE_UNITS).toBe(207_360_000);
  });
});

describe('buildDashaTree invariants over many Moon longitudes', () => {
  /** Every violated invariant of one tree, as a message (plain loops: 234 trees x 7380 windows, so no per-window expect). */
  function violations(lon: number): string[] {
    const bad: string[] = [];
    const tree = buildDashaTree(lon, BIRTH);
    const check = (ok: boolean, msg: string): void => {
      if (!ok && bad.length < 20) bad.push(msg);
    };
    for (const level of DASHA_LEVELS) {
      const w = tree.windows[level];
      // 9 / 81 / 729 / 6561 windows
      check(w.length === DASHA_WINDOW_COUNTS[level], `${level}: ${w.length} windows`);
      // contiguity, in units and in milliseconds, from 0 to the whole sequence
      check(w[0].startUnit === 0 && w[0].startMs === tree.startMs, `${level}: first window does not start the sequence`);
      check(
        w[w.length - 1].endUnit === DASHA_SEQUENCE_UNITS && w[w.length - 1].endMs === tree.endMs,
        `${level}: last window does not end the sequence`
      );
      let sum = 0;
      for (let i = 0; i < w.length; i++) {
        check(w[i].index === i, `${level}[${i}]: index`);
        check(w[i].endUnit > w[i].startUnit, `${level}[${i}]: empty window`);
        if (i > 0) {
          check(w[i].startUnit === w[i - 1].endUnit, `${level}[${i}]: gap or overlap in units`);
          check(w[i].startMs === w[i - 1].endMs, `${level}[${i}]: gap or overlap in ms`);
        }
        sum += w[i].endUnit - w[i].startUnit;
      }
      check(sum === DASHA_SEQUENCE_UNITS, `${level}: lengths sum to ${sum}`);
    }
    // children sum to their parent exactly, in units, and follow the parent's lord in Vimshottari order
    for (let li = 1; li < DASHA_LEVELS.length; li++) {
      const parents = tree.windows[DASHA_LEVELS[li - 1]];
      const kids = tree.windows[DASHA_LEVELS[li]];
      parents.forEach((p, pi) => {
        const first = VIMSHOTTARI_LORDS.indexOf(p.lord);
        let sum = 0;
        for (let k = 0; k < 9; k++) {
          const c = kids[pi * 9 + k];
          sum += c.endUnit - c.startUnit;
          check(c.lord === VIMSHOTTARI_LORDS[(first + k) % 9], `${DASHA_LEVELS[li]}[${pi * 9 + k}]: lord order`);
          check(
            (c.endUnit - c.startUnit) * TOTAL_DASHA_YEARS === (p.endUnit - p.startUnit) * DASHA_YEARS[c.lord],
            `${DASHA_LEVELS[li]}[${pi * 9 + k}]: not parent * years / 120`
          );
        }
        check(kids[pi * 9].startUnit === p.startUnit && kids[pi * 9 + 8].endUnit === p.endUnit, `${p.level}[${pi}]: children span`);
        check(sum === p.endUnit - p.startUnit, `${p.level}[${pi}]: children sum ${sum}`);
      });
    }
    // a sookshma is the product of the four lords' years, in units
    for (const s of tree.windows.sookshma) {
      const d = tree.windows.dasha[Math.floor(s.index / 729)];
      const b = tree.windows.bhukti[Math.floor(s.index / 81)];
      const a = tree.windows.antara[Math.floor(s.index / 9)];
      check(
        s.endUnit - s.startUnit === DASHA_YEARS[d.lord] * DASHA_YEARS[b.lord] * DASHA_YEARS[a.lord] * DASHA_YEARS[s.lord],
        `sookshma[${s.index}]: not the product of the four lords' years`
      );
    }
    // total span: 120 dasha years, to the millisecond
    check(Math.abs(tree.endMs - tree.startMs - TOTAL_DASHA_YEARS * MS_PER_YEAR) < 1, 'total span is not 120 dasha years');
    // the first dasha is the birth star's lord and birth falls inside or at the very start of the sequence
    check(tree.windows.dasha[0].lord === tree.startLord, 'first dasha lord is not the star lord');
    check(tree.startMs <= BIRTH.getTime(), 'sequence starts after birth');
    check(tree.birthUtcMs - tree.startMs <= DASHA_YEARS[tree.startLord] * MS_PER_YEAR, 'birth is past the first dasha');
    return bad;
  }

  it(`${LONGITUDES.length} Moon longitudes: counts, contiguity, children sum to parent, total span`, () => {
    for (const lon of LONGITUDES) expect(violations(lon), `Moon ${lon}`).toEqual([]);
  }, 60_000);
});

describe('hand-derived Ketu-start case (Moon 0 deg)', () => {
  // kp-rules section 10: Moon 0 deg is the start of Ashwini (Ketu): nothing of the dasha has elapsed, so the
  // sequence starts at birth. First sookshma Ketu-Ketu-Ketu-Ketu is 7^4 = 2401 units. The sequence order is
  // Ketu Venus Sun Moon Mars Rahu Jupiter Saturn Mercury, so the last dasha is Mercury; Mercury's last bhukti
  // is Saturn (Mercury Ketu Venus Sun Moon Mars Rahu Jupiter Saturn), the last antara of Mercury-Saturn is
  // Jupiter (Saturn Mercury Ketu Venus Sun Moon Mars Rahu Jupiter), and the last sookshma of M-S-J is Rahu.
  const tree = buildDashaTree(0, BIRTH);
  it('first window is Ketu-Ketu-Ketu-Ketu, 2401 units, starting at birth', () => {
    expect(tree.startMs).toBe(BIRTH.getTime());
    expect(tree.elapsedAtBirthUnits).toBe(0);
    const [d, b, a, s] = DASHA_LEVELS.map((l) => tree.windows[l][0]);
    expect([d.lord, b.lord, a.lord, s.lord]).toEqual(['Ketu', 'Ketu', 'Ketu', 'Ketu']);
    expect(s.endUnit - s.startUnit).toBe(2401);
    expect(s.startMs).toBe(BIRTH.getTime());
  });
  it('last window is Mercury-Saturn-Jupiter-Rahu, 17*19*16*18 units, ending the sequence', () => {
    const [d, b, a, s] = DASHA_LEVELS.map((l) => tree.windows[l][tree.windows[l].length - 1]);
    expect([d.lord, b.lord, a.lord, s.lord]).toEqual(['Mercury', 'Saturn', 'Jupiter', 'Rahu']);
    expect(s.endUnit - s.startUnit).toBe(17 * 19 * 16 * 18);
    expect(s.endUnit).toBe(DASHA_SEQUENCE_UNITS);
  });
});

describe('locateDasha equals a linear scan of the tree', () => {
  const lons = [0, 42.0295069, 199.5673813, 346.5658552];
  for (const lon of lons) {
    it(`Moon ${lon}: 10,000 random instants`, () => {
      const tree = buildDashaTree(lon, BIRTH);
      const rand = rng(1000 + Math.round(lon));
      const lo = tree.startMs - MS_PER_YEAR;
      const hi = tree.endMs + MS_PER_YEAR;
      for (let i = 0; i < 10_000; i++) {
        const t = Math.floor(lo + rand() * (hi - lo));
        const expected = scan(tree, t);
        const got = locateDasha(lon, BIRTH, new Date(t));
        if (expected === null) {
          expect(got.current).toBeNull();
          expect(got.windows).toBeNull();
          expect(got.status).toBe(t < tree.startMs ? 'before_sequence' : 'after_sequence');
        } else {
          expect(got.status).toBe('running');
          for (const level of DASHA_LEVELS) expect(got.windows![level]).toEqual(expected[level]);
          expect(got.current).toEqual({
            dasha: expected.dasha.lord,
            bhukti: expected.bhukti.lord,
            antara: expected.antara.lord,
            sookshma: expected.sookshma.lord,
          });
        }
      }
    });

    it(`Moon ${lon}: every window boundary, at -1 ms, 0 and +1 ms (half-open: a boundary belongs to the later window)`, () => {
      const tree = buildDashaTree(lon, BIRTH);
      const boundaries = tree.windows.sookshma.map((w) => w.startMs).concat(tree.endMs);
      for (const b of boundaries) {
        for (const d of [-1, 0, 1]) {
          const t = b + d;
          const expected = scan(tree, t);
          const got = locateDasha(lon, BIRTH, new Date(t));
          if (expected === null) {
            expect(got.current).toBeNull();
          } else {
            expect(got.windows!.sookshma).toEqual(expected.sookshma);
            expect(got.windows!.dasha).toEqual(expected.dasha);
            if (d === 0) expect(got.windows!.sookshma.startMs).toBe(b);
            if (d === -1 && b !== tree.startMs) expect(got.windows!.sookshma.endMs).toBeLessThanOrEqual(b);
          }
        }
      }
    });
  }
});

describe('locateDasha edges', () => {
  const lon = 199.5673813;
  const tree = buildDashaTree(lon, BIRTH);

  it('sequence start and end: first ms in, last ms before the end in, end out', () => {
    expect(locateDasha(lon, BIRTH, new Date(tree.startMs - 1)).status).toBe('before_sequence');
    expect(locateDasha(lon, BIRTH, new Date(tree.startMs)).status).toBe('running');
    expect(locateDasha(lon, BIRTH, new Date(tree.endMs - 1)).status).toBe('running');
    const after = locateDasha(lon, BIRTH, new Date(tree.endMs));
    expect(after.status).toBe('after_sequence');
    expect(after.current).toBeNull();
    expect(after.windows).toBeNull();
    expect(after.warnings).toEqual([]);
    expect(after.beforeBirth).toBe(false);
  });

  it('target before birth but inside the sequence is answered from the virtual start, with beforeBirth', () => {
    const t = new Date(BIRTH.getTime() - 86_400_000);
    const r = locateDasha(lon, BIRTH, t);
    expect(r.beforeBirth).toBe(true);
    expect(r.status).toBe('running');
    expect(r.current).not.toBeNull();
    expect(locateDasha(lon, BIRTH, BIRTH).beforeBirth).toBe(false);
  });

  it('Moon 0: a target before birth is before the sequence', () => {
    const r = locateDasha(0, BIRTH, new Date(BIRTH.getTime() - 1));
    expect(r.beforeBirth).toBe(true);
    expect(r.status).toBe('before_sequence');
    expect(r.current).toBeNull();
  });

  it('Moon 359.9999999 (end of Revati) and Moon 0 are valid and the sequence has all four levels', () => {
    for (const l of [0, 359.9999999]) {
      const r = locateDasha(l, BIRTH, BIRTH);
      expect(r.status).toBe('running');
      expect(Object.keys(r.current!)).toEqual([...DASHA_LEVELS]);
    }
    // Revati: Mercury star, almost the whole Mercury dasha used; the running periods are the LAST of it.
    const r = locateDasha(359.9999999, BIRTH, BIRTH);
    expect(r.current).toEqual({ dasha: 'Mercury', bhukti: 'Saturn', antara: 'Jupiter', sookshma: 'Rahu' });
  });

  it('a longitude is taken modulo 360', () => {
    const t = new Date(BIRTH.getTime() + 123_456_789_000);
    for (const l of [10, 100.5, 359.5]) {
      expect(locateDasha(l + 360, BIRTH, t)).toEqual(locateDasha(l, BIRTH, t));
      expect(locateDasha(l - 360, BIRTH, t)).toEqual(locateDasha(l, BIRTH, t));
    }
  });

  it('rejects a non-finite longitude and an invalid date', () => {
    expect(() => locateDasha(NaN, BIRTH, BIRTH)).toThrow(RangeError);
    expect(() => locateDasha(Infinity, BIRTH, BIRTH)).toThrow(RangeError);
    expect(() => locateDasha(10, new Date(NaN), BIRTH)).toThrow(RangeError);
    expect(() => locateDasha(10, BIRTH, new Date(NaN))).toThrow(RangeError);
    expect(() => buildDashaTree(NaN, BIRTH)).toThrow(RangeError);
  });

  it('sequence in the result is the tree: same start, end and yearDays', () => {
    const r = locateDasha(lon, BIRTH, BIRTH);
    expect(r.sequence).toEqual({ startMs: tree.startMs, endMs: tree.endMs, yearDays: 365.2425 });
    expect(r.birthStar).toBe(tree.birthStar);
  });
});

/**
 * Tolerance for the time left in a period, against dasha.ts (years). Derived: a period end is rounded UP to a whole
 * millisecond (< 1 ms) and the origin is rounded to 1/8 ms, so the bound is 1.125 ms = 3.57e-11 y. Measured max over
 * the 205 longitudes below: 2.54e-11 y (0.8 ms). Pinned at the derived bound; do not widen.
 */
const MAX_END_ERR_YEARS = 1.125 / MS_PER_YEAR;

describe('agreement with dasha.ts', () => {
  const lons = [...CASES.map((c) => c.moon), ...LONGITUDES.slice(30, 230)];
  const births = (i: number): Date => CASES[i % CASES.length].birthUtc;

  it('birth: dasha, bhukti, antara lords and star equal getDashaAtBirth; time left matches', () => {
    let maxErrYears = 0;
    lons.forEach((lon, i) => {
      const birth = births(i);
      const atBirth = getDashaAtBirth(lon);
      const r = locateDasha(lon, birth, birth);
      const tree = buildDashaTree(lon, birth);
      expect(r.birthStar).toBe(atBirth.birthStar);
      expect(tree.startLord).toBe(atBirth.dashaLord);
      // skip the rare longitude that sits within 1e-6 year (32 s) of a period edge: the two models round differently there
      const edge = [atBirth.running.dasha, atBirth.running.bhukti, atBirth.running.antara].some(
        (p) => p.yearsLeft < 1e-6 || p.fullYears - p.yearsLeft < 1e-6
      );
      if (edge) return;
      expect(r.current!.dasha).toBe(atBirth.running.dasha.lord);
      expect(r.current!.bhukti).toBe(atBirth.running.bhukti.lord);
      expect(r.current!.antara).toBe(atBirth.running.antara.lord);
      for (const level of ['dasha', 'bhukti', 'antara'] as const) {
        const left = (r.windows![level].endMs - birth.getTime()) / MS_PER_YEAR;
        maxErrYears = Math.max(maxErrYears, Math.abs(left - atBirth.running[level].yearsLeft));
      }
      // elapsed units at birth: fraction of the star lord's dasha already used
      const elapsedYears = atBirth.running.dasha.fullYears - atBirth.running.dasha.yearsLeft;
      // derived: the origin is rounded to 1/8 ms, so elapsed units are off by at most 0.5/146097 = 3.42e-6 unit = 1.98e-12 y;
      // dasha.ts' own float error is ~1e-15 y; pinned at 2.1e-12 y
      expect(Math.abs(tree.elapsedAtBirthUnits / DASHA_UNITS_PER_YEAR - elapsedYears)).toBeLessThan(2.1e-12);
    });
    expect(maxErrYears).toBeLessThan(MAX_END_ERR_YEARS);
  });

  it('timeline: away from boundaries, the antara at the middle of every dated period is the one dasha.ts lists', () => {
    const picks = [...CASES.map((c, i) => ({ lon: c.moon, birth: c.birthUtc, i })), ...[7.7, 111.1, 250.25, 301.3].map((lon) => ({ lon, birth: BIRTH, i: 0 }))];
    let checked = 0;
    for (const { lon, birth } of picks) {
      const timeline = calculateVimshottariDasha(lon, birth, { numDashas: 9 }).dashaTimeline;
      for (const d of timeline) {
        for (const b of d.subPeriods ?? []) {
          for (const a of b.subPeriods ?? []) {
            const from = Date.parse(`${a.startDate}T00:00:00Z`);
            const to = Date.parse(`${a.endDate}T00:00:00Z`);
            // dates are whole days; use only periods long enough for the middle to be clear of both edges
            if (to - from < 4 * 86_400_000) continue;
            const r = locateDasha(lon, birth, new Date((from + to) / 2));
            expect([r.current!.dasha, r.current!.bhukti, r.current!.antara]).toEqual([d.lord, b.lord, a.lord]);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});

describe('near_period_boundary warning', () => {
  // Bharani (13.3333-26.6667 deg) is a Venus star: the Moon-equivalent threshold is 60/48000 * 20 y = 0.025 y
  // = 9.13 days (derived here, not read from the module).
  const lon = 20;
  const thresholdMs = (60 / 48_000) * 20 * MS_PER_YEAR;
  const tree = buildDashaTree(lon, BIRTH);

  it('no warning in the middle of the longest sookshma window (far from every edge)', () => {
    const longest = tree.windows.sookshma.reduce((a, b) => (b.endUnit - b.startUnit > a.endUnit - a.startUnit ? b : a));
    const mid = Math.floor((longest.startMs + longest.endMs) / 2);
    expect((longest.endMs - longest.startMs) / 2).toBeGreaterThan(thresholdMs);
    expect(locateDasha(lon, BIRTH, new Date(mid)).warnings).toEqual([]);
  });

  it('warns at a dasha start, naming the shallowest level; and 1 ms before a bhukti end', () => {
    const d = tree.windows.dasha[3];
    const atStart = locateDasha(lon, BIRTH, new Date(d.startMs));
    expect(atStart.warnings).toHaveLength(1);
    expect(atStart.warnings[0]).toMatchObject({ code: 'near_period_boundary', level: 'dasha', boundary: 'start' });
    expect(atStart.warnings[0].thresholdMs).toBe(Math.round(thresholdMs));

    const b = tree.windows.bhukti[40];
    const beforeEnd = locateDasha(lon, BIRTH, new Date(b.endMs - 1));
    expect(beforeEnd.warnings[0].code).toBe('near_period_boundary');
    expect(beforeEnd.warnings[0].boundary).toBe('end');
    expect(beforeEnd.warnings[0].distanceMs).toBeLessThanOrEqual(1);
  });

  it('is raised just inside the threshold of a boundary and not just outside it', () => {
    // a window longer than 3 thresholds, so the far edge cannot matter; the near edge is its start
    const w = tree.windows.sookshma.find((x) => x.endMs - x.startMs > 3 * thresholdMs)!;
    const justIn = Math.floor(w.startMs + thresholdMs - 5000);
    const justOut = Math.ceil(w.startMs + thresholdMs + 5000);
    const warned = locateDasha(lon, BIRTH, new Date(justIn)).warnings;
    expect(warned).toHaveLength(1);
    expect(warned[0].boundary).toBe('start');
    expect(locateDasha(lon, BIRTH, new Date(justOut)).warnings).toEqual([]);
  });
});
