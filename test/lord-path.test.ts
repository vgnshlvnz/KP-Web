/**
 * `src/engine/lord-path.ts`: the integer-grid lord path (work package `lagna-transit`, #148).
 *
 * Oracle: an exact BigInt-rational model written for this file. A double is decomposed into its exact binary
 * fraction, the grid position is `floor(lon * 9 * 120^3 + 1/1000)` in exact arithmetic, and every level is a
 * split of the parent cell in the proportions years/120 starting at the parent's lord (kp-rules section 4;
 * KP-Qt `kpconst.cpp` `lordPath`, `docs/kp-fixes.md` RC21). The whole tree (27 x 9^4 = 177,147 deepest cells) is
 * enumerated from it, so the boundaries are the oracle's, not the code's.
 *
 * Second reference: `getPositionLords` (`kp-lords.ts`, doubles) for sign, star, sub and sub-sub away from
 * boundaries. Floating-point `getPositionLords` is not exact ON a boundary (RC21), so it is compared only where
 * the point is more than 1e-7 deg from every edge of the sub-sub cell.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  LORD_CIRCLE_UNITS,
  LORD_GRID_PER_DEG,
  LORD_SIGN_UNITS,
  LORD_SNAP_DEG,
  LORD_STAR_UNITS,
  lordPath,
  lordPathAtUnits,
  lordStackOf,
  longitudeToUnits,
  sameLordStack,
  stackCell,
  unitsToDegrees,
} from '../src/engine/lord-path.js';
import { DASHA_YEARS, getPositionLords, NAKSHATRAS, VIMSHOTTARI_LORDS, ZODIAC_SIGNS } from '../src/engine/kp-lords.js';

// The exhaustive tests walk 177,147 cells and 30,000 random points; allow for a loaded full run.
vi.setConfig({ testTimeout: 60_000 });

// ---------------------------------------------------------------------------
// BigInt oracle
// ---------------------------------------------------------------------------

const GRID = 9n * 120n ** 3n;
const STAR = 120n ** 4n;
const YEARS = VIMSHOTTARI_LORDS.map((l) => BigInt(DASHA_YEARS[l]));

/** Exact binary fraction `num / 2^shift` of a finite non-negative double. */
function exactFraction(x: number): { num: bigint; den: bigint } {
  if (x === 0) return { num: 0n, den: 1n };
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x);
  const hi = buf.getUint32(0);
  const lo = buf.getUint32(4);
  const exp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e: number;
  if (exp === 0) {
    e = -1074;
  } else {
    mant |= 1n << 52n;
    e = exp - 1075;
  }
  return e >= 0 ? { num: mant << BigInt(e), den: 1n } : { num: mant, den: 1n << BigInt(-e) };
}

/** floor(lon * GRID + 1/1000) in exact arithmetic, lon in [0, 360). */
function oracleUnits(lon: number): bigint {
  const { num, den } = exactFraction(lon);
  return (num * GRID * 1000n + den) / (den * 1000n);
}

interface OracleCell {
  start: bigint;
  end: bigint;
  lord: number;
}

/** The sub-division of [start, end) for a parent lord: nine cells in the proportions years/120, from the parent. */
function oracleSplit(start: bigint, end: bigint, parentLord: number): OracleCell[] {
  const out: OracleCell[] = [];
  let at = start;
  for (let j = 0; j < 9; j++) {
    const lord = (parentLord + j) % 9;
    const width = ((end - start) * YEARS[lord]) / 120n;
    out.push({ start: at, end: at + width, lord });
    at += width;
  }
  return out;
}

interface OraclePath {
  star: number;
  lords: number[]; // sub, sub-sub, sub-sub-sub, sub-sub-sub-sub
  cells: OracleCell[]; // the four sub cells
}

function oraclePath(units: bigint): OraclePath {
  const star = Number(units / STAR);
  let parent: OracleCell = { start: BigInt(star) * STAR, end: BigInt(star + 1) * STAR, lord: VIMSHOTTARI_LORDS.indexOf(NAKSHATRAS[star].lord) };
  const lords: number[] = [];
  const cells: OracleCell[] = [];
  for (let level = 0; level < 4; level++) {
    const hit = oracleSplit(parent.start, parent.end, parent.lord).find((c) => units >= c.start && units < c.end);
    if (!hit) throw new Error('oracle: no cell');
    lords.push(hit.lord);
    cells.push(hit);
    parent = hit;
  }
  return { star, lords, cells };
}

// A small deterministic generator (the tests must not depend on Math.random).
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------

describe('lord-path grid constants', () => {
  it('has the sizes the module header states', () => {
    expect(LORD_GRID_PER_DEG).toBe(15_552_000);
    expect(LORD_STAR_UNITS).toBe(207_360_000);
    expect(LORD_SIGN_UNITS).toBe(466_560_000);
    expect(LORD_CIRCLE_UNITS).toBe(27 * 207_360_000);
    expect(LORD_CIRCLE_UNITS).toBe(12 * 466_560_000);
    expect(LORD_SNAP_DEG).toBeCloseTo(6.4e-11, 12);
  });

  it('is exact for every boundary of the four sub levels (all 177,147 deepest cells are whole units)', () => {
    let leaves = 0;
    for (let star = 0; star < 27; star++) {
      let level: OracleCell[] = [{ start: BigInt(star) * STAR, end: BigInt(star + 1) * STAR, lord: VIMSHOTTARI_LORDS.indexOf(NAKSHATRAS[star].lord) }];
      for (let depth = 0; depth < 4; depth++) {
        const next: OracleCell[] = [];
        for (const c of level) next.push(...oracleSplit(c.start, c.end, c.lord));
        level = next;
      }
      leaves += level.length;
      // The cells tile the star exactly.
      expect(level[0].start).toBe(BigInt(star) * STAR);
      expect(level[level.length - 1].end).toBe(BigInt(star + 1) * STAR);
    }
    expect(leaves).toBe(27 * 9 ** 4);
  });
});

describe('lordPath against the BigInt oracle', () => {
  it('matches at the start, the middle and 1 unit before the start of every deepest cell (532k probes)', () => {
    interface Leaf {
      start: bigint;
      end: bigint;
      star: number;
      lords: number[];
    }
    const leaves: Leaf[] = [];
    for (let star = 0; star < 27; star++) {
      let level: Leaf[] = [
        { start: BigInt(star) * STAR, end: BigInt(star + 1) * STAR, star, lords: [VIMSHOTTARI_LORDS.indexOf(NAKSHATRAS[star].lord)] },
      ];
      for (let depth = 0; depth < 4; depth++) {
        const next: Leaf[] = [];
        for (const c of level) {
          for (const k of oracleSplit(c.start, c.end, c.lords[c.lords.length - 1])) {
            next.push({ start: k.start, end: k.end, star, lords: [...c.lords, k.lord] });
          }
        }
        level = next;
      }
      leaves.push(...level);
    }
    expect(leaves.length).toBe(27 * 9 ** 4);
    let probes = 0;
    leaves.forEach((leaf, i) => {
      const prevLeaf = leaves[(i + leaves.length - 1) % leaves.length];
      const probe = (u: number, want: Leaf): void => {
        const got = lordPath(unitsToDegrees(u));
        probes++;
        if (got.units !== u || got.starIndex !== want.star || got.subIndexes.some((v, k) => v !== want.lords[k + 1])) {
          throw new Error(`mismatch at units ${u}: got ${got.starIndex} ${got.subIndexes}, want ${want.star} ${want.lords}`);
        }
      };
      const start = Number(leaf.start);
      probe(start, leaf);
      probe(Number((leaf.start + leaf.end) / 2n), leaf);
      probe((start - 1 + LORD_CIRCLE_UNITS) % LORD_CIRCLE_UNITS, prevLeaf);
    });
    expect(probes).toBe(3 * 27 * 9 ** 4);
  });

  it('matches at 30,000 random longitudes, including values above 360 and below 0', () => {
    const rand = rng(20261121);
    let max = 0;
    for (let i = 0; i < 30_000; i++) {
      const lon = rand() * 360;
      const got = lordPath(lon);
      const want = oraclePath(oracleUnits(lon));
      expect(got.units).toBe(Number(oracleUnits(lon)));
      expect(got.starIndex).toBe(want.star);
      expect([...got.subIndexes]).toEqual(want.lords);
      max = Math.max(max, got.units);
    }
    expect(max).toBeLessThan(LORD_CIRCLE_UNITS);
    // 360 wrapped
    for (const [lon, wrapped] of [[360 + 12.5, 12.5], [-10, 350], [720 + 100.25, 100.25], [-360 - 0.75, 359.25]] as const) {
      expect(lordPath(lon).units).toBe(lordPath(wrapped).units);
    }
  });

  it('counts a longitude within the snap tolerance below a boundary as on it, and not one just outside', () => {
    // 249-table style boundaries: sub starts of the first star (Ashwini) and the Aries / Taurus edge.
    const edges = [3.0, 40 / 3, 30, 60, 120, 359.5];
    for (const edge of edges) {
      const on = lordPath(edge);
      expect(lordPath(edge - 6e-11).units).toBe(on.units); // inside the 6.4e-11 snap
      expect(lordPath(edge - 7e-11).units).toBe(on.units - 1); // outside it
      expect(lordPath(edge + 1e-9).units).toBe(on.units);
    }
  });

  it('puts 360.0 and 360 minus a snap in Aries / Ashwini / Ketu, as kp-rules section 4 says', () => {
    for (const lon of [360, 0, 360 - 1e-12, -1e-12]) {
      const p = lordPath(lon);
      expect(p.units).toBe(0);
      expect(p.signIndex).toBe(0);
      expect(p.starIndex).toBe(0);
      expect([...p.subIndexes]).toEqual([0, 0, 0, 0]);
    }
    // 360 - 1e-3 deg is still Revati.
    expect(lordPath(359.999).starIndex).toBe(26);
  });

  it('rejects a non-finite longitude', () => {
    expect(() => lordPath(Number.NaN)).toThrow(RangeError);
    expect(() => longitudeToUnits(Infinity)).toThrow(RangeError);
  });
});

describe('lordPath against getPositionLords (sign, star, sub, sub-sub) away from boundaries', () => {
  it('agrees at 10,000 random longitudes', () => {
    const rand = rng(77);
    let compared = 0;
    for (let i = 0; i < 10_000; i++) {
      const lon = rand() * 360;
      const path = lordPath(lon);
      const ssCell = path.subCells[1];
      const margin = 1e-7 * LORD_GRID_PER_DEG;
      if (path.units - ssCell.startUnits < margin || ssCell.endUnits - path.units < margin) continue;
      const ref = getPositionLords(lon);
      expect(ZODIAC_SIGNS[path.signIndex].name).toBe(ref.signName);
      expect(ZODIAC_SIGNS[path.signIndex].lord).toBe(ref.signLord);
      expect(NAKSHATRAS[path.starIndex].name).toBe(ref.starName);
      expect(VIMSHOTTARI_LORDS[path.subIndexes[0]]).toBe(ref.subLord);
      expect(VIMSHOTTARI_LORDS[path.subIndexes[1]]).toBe(ref.subSubLord);
      compared++;
    }
    expect(compared).toBeGreaterThan(9_900);
  });
});

describe('cells and stacks', () => {
  it('every cell contains the position, nests in its parent, and has the width of the product of years', () => {
    const rand = rng(5);
    for (let i = 0; i < 5_000; i++) {
      const u = Math.floor(rand() * LORD_CIRCLE_UNITS);
      const p = lordPathAtUnits(u);
      expect(p.units).toBe(u);
      expect(p.signCell.startUnits).toBeLessThanOrEqual(u);
      expect(u).toBeLessThan(p.signCell.endUnits);
      expect(p.starCell.endUnits - p.starCell.startUnits).toBe(LORD_STAR_UNITS);
      let parent = p.starCell;
      let widthUnits = LORD_STAR_UNITS;
      p.subCells.forEach((c, level) => {
        expect(c.startUnits).toBeGreaterThanOrEqual(parent.startUnits);
        expect(c.endUnits).toBeLessThanOrEqual(parent.endUnits);
        expect(c.startUnits).toBeLessThanOrEqual(u);
        expect(u).toBeLessThan(c.endUnits);
        widthUnits = (widthUnits / 120) * DASHA_YEARS[VIMSHOTTARI_LORDS[p.subIndexes[level]]];
        expect(c.endUnits - c.startUnits).toBe(widthUnits);
        parent = c;
      });
      const oracle = oraclePath(BigInt(u));
      p.subCells.forEach((c, level) => {
        expect(BigInt(c.startUnits)).toBe(oracle.cells[level].start);
        expect(BigInt(c.endUnits)).toBe(oracle.cells[level].end);
      });
    }
    // The smallest cell of the fourth level is 6^4 units = 0.3 arcsec.
    let smallest = Infinity;
    for (let u = 0; u < LORD_CIRCLE_UNITS; u += 99_991) {
      const c = lordPathAtUnits(u).subCells[3];
      smallest = Math.min(smallest, c.endUnits - c.startUnits);
    }
    expect(smallest).toBeGreaterThanOrEqual(6 ** 4);
  });

  it('stackCell is the deepest shown cell cut at the sign edge; the stack is constant inside it and differs across every edge except a sign-only edge between two signs with one lord', () => {
    const rand = rng(11);
    let signOnlyEdges = 0;
    for (let i = 0; i < 4_000; i++) {
      const u = Math.floor(rand() * LORD_CIRCLE_UNITS);
      for (const depth of [3, 4] as const) {
        const p = lordPathAtUnits(u);
        const cell = stackCell(p, depth);
        const deep = p.subCells[depth - 1];
        expect(cell.startUnits).toBeLessThanOrEqual(u);
        expect(u).toBeLessThan(cell.endUnits);
        const here = lordStackOf(p, depth);
        for (const probe of [cell.startUnits, cell.endUnits - 1]) {
          expect(sameLordStack(lordStackOf(lordPathAtUnits(probe), depth), here)).toBe(true);
        }
        const edges: Array<[number, boolean]> = [
          [cell.startUnits - 1, cell.startUnits === deep.startUnits],
          [cell.endUnits, cell.endUnits === deep.endUnits],
        ];
        for (const [probe, isDeepEdge] of edges) {
          const across = lordStackOf(lordPathAtUnits(probe), depth);
          const same = sameLordStack(across, here);
          if (isDeepEdge) {
            // A deepest-cell edge always changes at least one shown lord.
            expect(same).toBe(false);
          } else {
            signOnlyEdges++;
            // A sign-only edge changes the stack exactly when the two sign lords differ.
            expect(same).toBe(across.signLord === here.signLord);
          }
        }
      }
    }
    expect(signOnlyEdges).toBeGreaterThan(0);
  });

  it('the Capricorn / Aquarius edge (300 deg) is the only sign edge where both signs have one lord; the other 11 change the sign lord', () => {
    for (let s = 0; s < 12; s++) {
      const before = lordStackOf(lordPathAtUnits(s * LORD_SIGN_UNITS - 1), 4);
      const after = lordStackOf(lordPathAtUnits(s * LORD_SIGN_UNITS), 4);
      expect(before.signLord === after.signLord).toBe(s === 10);
    }
  });

  it('names: the stack of 0 deg is Mars / Ketu / Ketu / Ketu / Ketu / Ketu', () => {
    const s = lordStackOf(lordPath(0), 4);
    expect(s).toEqual({
      signLord: 'Mars',
      starLord: 'Ketu',
      subLord: 'Ketu',
      subSubLord: 'Ketu',
      subSubSubLord: 'Ketu',
      subSubSubSubLord: 'Ketu',
    });
    expect(lordStackOf(lordPath(0), 3).subSubSubSubLord).toBeUndefined();
  });
});
