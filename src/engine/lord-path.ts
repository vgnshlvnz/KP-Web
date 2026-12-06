/**
 * Exact KP lord path of a sidereal longitude, on an integer grid (work package `lagna-transit`, #148,
 * part of #143).
 *
 * Behaviour specified by KP-Qt (@443649f, reimplemented here, no code copied):
 * - One lord path per longitude: star plus four sub levels (sub, sub-sub, sub-sub-sub, sub-sub-sub-sub),
 *   each level splitting its parent in the proportions years/120 starting with the parent's own lord, in
 *   Vimshottari order: `src/livedata/kpconst.cpp` `lordPath` (lines 106-139), `kpconst.h` 49-57.
 * - Why an integer grid: `docs/kp-fixes.md` RC21 (lines 1515-1545). The spans are half-open `[from, to)`,
 *   but dividing doubles puts an exact boundary a few ulp low and returns the PREVIOUS lord. In units of
 *   1/(9 * 120^3) degree every boundary of all four sub levels is a whole number, so the lord is chosen by
 *   integer comparison only.
 * - A longitude up to `LORD_SNAP_UNITS` (1e-3 of a unit, 6.4e-11 deg, `kLordSnapDeg`) below a boundary
 *   counts as on it (`kpconst.cpp:110`, `kpconst.h:56-57`).
 *
 * KP-Web difference (not a KP-Qt behaviour): a longitude that snaps up to a whole circle (360.0, or
 * 360 - 1e-12) is Aries / Ashwini / Ketu, as `kp-rules` section 4 says ("a longitude of exactly 360.0 must
 * normalise to 0"). KP-Qt's `lordPath` itself clamps that case to the last unit (Revati, `kpconst.cpp:113-114`);
 * its callers normalise 360.0 to 0 first, so the observable result for 360.0 is the same as here.
 *
 * Grid sizes (all exact in a double, largest `LORD_CIRCLE_UNITS` = 5.6e9):
 * - 1 degree = 9 * 120^3 = 15,552,000 units
 * - one star (13 deg 20 min) = 120^4 = 207,360,000 units
 * - one sign (30 deg) = 466,560,000 units (2.25 stars)
 * - the smallest cell of the fourth sub level (6 * 6 * 6 * 6) = 1296 units = 8.3e-5 deg = 0.3 arcsec.
 *
 * Constants come from `kp-lords.ts` (read-only here).
 */

import { DASHA_YEARS, NAKSHATRAS, VIMSHOTTARI_LORDS, ZODIAC_SIGNS } from './kp-lords.js';
import type { KPPlanetLord } from './types.js';

/** Units per degree: 9 * 120^3. */
export const LORD_GRID_PER_DEG = 9 * 120 * 120 * 120;
/** One star in units: 120^4. */
export const LORD_STAR_UNITS = 120 * 120 * 120 * 120;
/** One sign in units: 30 degrees. */
export const LORD_SIGN_UNITS = 30 * LORD_GRID_PER_DEG;
/** The whole circle in units: 27 stars = 12 signs. */
export const LORD_CIRCLE_UNITS = 27 * LORD_STAR_UNITS;
/** A longitude this many units below a boundary counts as on it. */
export const LORD_SNAP_UNITS = 1e-3;
/** `LORD_SNAP_UNITS` in degrees: about 6.4e-11. */
export const LORD_SNAP_DEG = LORD_SNAP_UNITS / LORD_GRID_PER_DEG;

/** Levels below the star, shallowest first. */
export const LORD_SUB_LEVELS = ['sub', 'sub_sub', 'sub_sub_sub', 'sub_sub_sub_sub'] as const;
export type LordSubLevel = (typeof LORD_SUB_LEVELS)[number];

/** Half-open cell `[startUnits, endUnits)` on the grid. Positions are modulo `LORD_CIRCLE_UNITS`. */
export interface LordCell {
  startUnits: number;
  endUnits: number;
}

export interface LordPath {
  /** Snapped integer position, 0 .. `LORD_CIRCLE_UNITS` - 1. */
  units: number;
  /** 0 = Aries. */
  signIndex: number;
  /** 0 = Ashwini. */
  starIndex: number;
  /** Indexes into `VIMSHOTTARI_LORDS` of the four sub levels: sub, sub-sub, sub-sub-sub, sub-sub-sub-sub. */
  subIndexes: readonly [number, number, number, number];
  /** Cell of the sign containing `units`. */
  signCell: LordCell;
  /** Cell of the star containing `units`. */
  starCell: LordCell;
  /** Cell of each sub level containing `units`, same order as `subIndexes`. */
  subCells: readonly [LordCell, LordCell, LordCell, LordCell];
}

/** `LORD_GRID_PER_DEG`-unit position of a longitude (degrees), snapped and wrapped to 0 .. circle - 1. */
export function longitudeToUnits(longitudeDeg: number): number {
  if (!Number.isFinite(longitudeDeg)) {
    throw new RangeError(`longitude must be a finite number, got ${String(longitudeDeg)}`);
  }
  let l = longitudeDeg % 360;
  if (l < 0) l += 360;
  let u = Math.floor(l * LORD_GRID_PER_DEG + LORD_SNAP_UNITS);
  if (u >= LORD_CIRCLE_UNITS) u -= LORD_CIRCLE_UNITS;
  return u;
}

/** Degrees of a whole number of units (not wrapped). */
export function unitsToDegrees(units: number): number {
  return units / LORD_GRID_PER_DEG;
}

const VIM_INDEX_OF_STAR: readonly number[] = NAKSHATRAS.map((n) => VIMSHOTTARI_LORDS.indexOf(n.lord));
const YEARS_BY_INDEX: readonly number[] = VIMSHOTTARI_LORDS.map((l) => DASHA_YEARS[l]);

/** The lord path of the grid position `units` (an integer, wrapped into one circle). */
export function lordPathAtUnits(unitsIn: number): LordPath {
  let units = unitsIn % LORD_CIRCLE_UNITS;
  if (units < 0) units += LORD_CIRCLE_UNITS;

  const signIndex = Math.floor(units / LORD_SIGN_UNITS);
  const starIndex = Math.floor(units / LORD_STAR_UNITS);
  const starStart = starIndex * LORD_STAR_UNITS;

  const subIndexes: number[] = [0, 0, 0, 0];
  const subCells: LordCell[] = [];
  let parentStart = starStart;
  let remainder = units - starStart; // position inside the parent cell
  let unit = LORD_STAR_UNITS / 120; // parent width / 120
  let parentLord = VIM_INDEX_OF_STAR[starIndex];
  for (let level = 0; level < 4; level++) {
    let cum = 0;
    let chosen = parentLord;
    let width = 0;
    for (let j = 0; j < 9; j++) {
      const lord = (parentLord + j) % 9;
      width = YEARS_BY_INDEX[lord] * unit;
      chosen = lord;
      if (remainder < cum + width) break;
      cum += width;
    }
    subIndexes[level] = chosen;
    subCells.push({ startUnits: parentStart + cum, endUnits: parentStart + cum + width });
    parentStart += cum;
    remainder -= cum;
    unit = width / 120;
    parentLord = chosen;
  }

  return {
    units,
    signIndex,
    starIndex,
    subIndexes: subIndexes as unknown as LordPath['subIndexes'],
    signCell: { startUnits: signIndex * LORD_SIGN_UNITS, endUnits: (signIndex + 1) * LORD_SIGN_UNITS },
    starCell: { startUnits: starStart, endUnits: starStart + LORD_STAR_UNITS },
    subCells: subCells as unknown as LordPath['subCells'],
  };
}

/** The lord path of a sidereal longitude in degrees (see the module header for the snap and the 360 rule). */
export function lordPath(longitudeDeg: number): LordPath {
  return lordPathAtUnits(longitudeToUnits(longitudeDeg));
}

/**
 * The lords shown by the Transition Information table at a path: sign, star, sub, sub-sub, sub-sub-sub and,
 * with `includeSsss`, the fourth sub level. Full lord names.
 */
export interface LordStack {
  signLord: KPPlanetLord;
  starLord: KPPlanetLord;
  subLord: KPPlanetLord;
  subSubLord: KPPlanetLord;
  subSubSubLord: KPPlanetLord;
  subSubSubSubLord?: KPPlanetLord;
}

/** Number of sub levels shown: 3 (sub, sub-sub, sub-sub-sub) or 4 (adds sub-sub-sub-sub). */
export type LordDepth = 3 | 4;

export function lordStackOf(path: LordPath, depth: LordDepth): LordStack {
  const stack: LordStack = {
    signLord: ZODIAC_SIGNS[path.signIndex].lord,
    starLord: NAKSHATRAS[path.starIndex].lord,
    subLord: VIMSHOTTARI_LORDS[path.subIndexes[0]],
    subSubLord: VIMSHOTTARI_LORDS[path.subIndexes[1]],
    subSubSubLord: VIMSHOTTARI_LORDS[path.subIndexes[2]],
  };
  if (depth === 4) stack.subSubSubSubLord = VIMSHOTTARI_LORDS[path.subIndexes[3]];
  return stack;
}

/** True when two stacks show the same lords (the optional fourth sub level is compared only when present on both). */
export function sameLordStack(a: LordStack, b: LordStack): boolean {
  return (
    a.signLord === b.signLord &&
    a.starLord === b.starLord &&
    a.subLord === b.subLord &&
    a.subSubLord === b.subSubLord &&
    a.subSubSubLord === b.subSubSubLord &&
    a.subSubSubSubLord === b.subSubSubSubLord
  );
}

/**
 * The cell inside which the whole shown stack is constant: the deepest shown sub cell intersected with the
 * sign cell. Its edges are the only places the shown stack can change. (A sign edge lies inside a sub for the
 * six split subs, so the nearer of the two kinds of edge is the right one.) Across an edge of the deepest sub
 * cell at least one shown lord always changes; across a sign-only edge the stack changes exactly when the two sign
 * lords differ, so the Capricorn / Aquarius edge (both Saturn) is the only sign edge that can leave it unchanged.
 */
export function stackCell(path: LordPath, depth: LordDepth): LordCell {
  const deep = path.subCells[depth - 1];
  return {
    startUnits: Math.max(deep.startUnits, path.signCell.startUnits),
    endUnits: Math.min(deep.endUnits, path.signCell.endUnits),
  };
}
