/**
 * UTC offset of an IANA zone at a UTC instant (work package rulings-motion-live, #147).
 *
 * `timezone.ts` answers the other question: the offset for a LOCAL wall-clock time (a birth time), with
 * gap and overlap handling. A ruling-planet "now" or motion window starts from an instant, so the offset
 * is a plain lookup: what the zone's rules say at that UTC instant. Nothing here can be ambiguous.
 *
 * The offset is exact to the second (historical zones such as Local Mean Time have second-level offsets).
 * Pure `Intl`; runs in Workers V8 isolates.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    // Throws RangeError for an unknown zone, which the caller reports as a 400.
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Milliseconds since the epoch of a UTC civil date-time; years 0-99 are not read as 1900-1999. */
function utcMs(year: number, month: number, day: number, h: number, m: number, s: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(h, m, s, 0);
  return d.getTime();
}

/**
 * The zone's UTC offset in seconds (east positive) at the UTC instant `epochMs`. The instant is taken
 * to the whole second below it (offsets change on whole seconds).
 */
export function utcOffsetSecondsAt(timeZone: string, epochMs: number): number {
  if (!Number.isFinite(epochMs)) throw new RangeError(`epochMs must be a finite number, got ${epochMs}`);
  const whole = Math.floor(epochMs / 1000) * 1000;
  const map: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(whole))) {
    if (p.type !== 'literal') map[p.type] = parseInt(p.value, 10);
  }
  const asLocal = utcMs(map.year, map.month, map.day, map.hour, map.minute, map.second);
  return Math.round((asLocal - whole) / 1000);
}

/**
 * The UTC instants in (`startMs`, `endMs`] at which the zone's offset changes: the first whole second at
 * the new offset, in ascending order. The zone is sampled every 6 hours and each change is bisected to the
 * second, so two changes inside one 6-hour sample would be reported as one (no zone has such a pair).
 */
export function utcOffsetChangesBetween(timeZone: string, startMs: number, endMs: number): number[] {
  const STEP = 6 * 3600 * 1000;
  const changes: number[] = [];
  let lo = Math.floor(startMs / 1000) * 1000;
  let offLo = utcOffsetSecondsAt(timeZone, lo);
  while (lo < endMs) {
    const hi = Math.min(lo + STEP, Math.ceil(endMs / 1000) * 1000);
    const offHi = utcOffsetSecondsAt(timeZone, hi);
    if (offHi !== offLo) {
      // Smallest whole second whose offset is not offLo.
      let a = lo; // offset offLo
      let b = hi; // offset differs
      while (b - a > 1000) {
        const mid = a + Math.floor((b - a) / 2000) * 1000;
        if (utcOffsetSecondsAt(timeZone, mid) === offLo) a = mid;
        else b = mid;
      }
      if (b > startMs && b <= endMs) changes.push(b);
    }
    lo = hi;
    offLo = offHi;
  }
  return changes;
}
