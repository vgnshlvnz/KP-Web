# Lagna Transit and Transition Information

Work package `lagna-transit` (#148, part of #143). Two engine features and their API routes.

| | Lagna Transit | Transition Information |
|---|---|---|
| Question | When does the sidereal ascendant enter each sign and each star, on one local civil day? | When does the KP lord stack of one body change, in a window of at most 24 h? |
| Route | `POST /api/lagna-transit` | `POST /api/transition-info` |
| Engine | `src/engine/lagna-transit.ts` | `src/engine/transition-info.ts` |
| Shared | `src/engine/lord-path.ts` (exact lord path), `src/engine/body-longitude.ts` (one body, the chart's numeric path), `src/routes/transit.ts` | same |
| KP-Qt behaviour | `src/lagnatransit.cpp` (`siderealAsc` 38-48, `bisect` 50-71, `emitSpan` 73-120, `crossings` 122-149, `compute` 168-196); `tests/lagna-transit/main.cpp` | `src/transitioninfo.cpp` (`longitude` 97-116, `bodies` 188-193, `compute` 195-329); `tests/transition-info/main.cpp` |

Both routes are signed-in only (no entry in `src/auth/gate.ts`). The ayanamsa is required in the body, with no default
and no fallback (#22). The place is `locationId` XOR `latitude` + `longitude` + `utcOffsetHours`.

## API

### `POST /api/lagna-transit`

Body: `year`, `month`, `day`, place, `ayanamsa`. The route sets the time to 00:00:00; any `hour`, `minute`, `second`
sent are ignored.

Response: `{ date, ayanamsa, dayStartUtc, dayEndUtc, signs, stars, warnings, location? }`. Each entry is
`{ index, name, lord, utc, localTime: "HH:MM:SS.mmm", localMs }`; `index` is the sign or star entered (0 = Aries or
Ashwini), `lord` is the sign lord or the star lord, times are rounded to the millisecond. Lists are sorted by time.

- The day is local midnight (inclusive) to the next local midnight (exclusive).
- A boundary recurs every sidereal day (86 164.09 s), so one that falls in the first 235.9 s of the day appears twice
  (13 signs or 28 stars are legal). The boundaries Aries / Ashwini, Leo / Magha and Sagittarius / Mula are in both lists.
- With `locationId`, the zone offset must be the same at local 00:00:00 and at 23:59:59, else 400 (a DST transition day is
  not a 24-hour day, and the API never returns a 23- or 25-hour table). A local midnight that does not exist, or occurs
  twice without `ambiguousTime`, is 400 (from `parseDateTimeLocation`).
- Inside the polar circle (`|latitude| >= 90 - true obliquity`): 200, a `polar_fallback` warning, and the sampled method.
  **KP-Qt gives no table there**: `engine.houses` fails, `siderealAsc` reports it (`lagnatransit.cpp` 41-46) and `compute`
  answers "The ascendant could not be computed for this latitude" (168-196, error at 188-193). The polar table is a KP-Web
  fallback built on the signed-arc sampler below; the owner-question Q4 alternative, 422, is what would match KP-Qt. At
  exactly 90 N or 90 S the ascendant is undefined and does not move: the answer is still 200, both lists are empty, and the
  warning says "the table is empty" (no refusal is invented).

### `POST /api/transition-info`

Body: the chart fields `year` to `second` (the window START, whole seconds), place, `ayanamsa`, `body` (`Asc`, `Sun`,
`Moon`, `Mars`, `Mercury`, `Jupiter`, `Venus`, `Saturn`, `Rahu`, `Ketu`), `durationSeconds` (integer 1 to 86 400) and
optional `includeSsss` (boolean).

Response: `{ body, ayanamsa, startUtc, endUtc, levels, rows, warnings, location? }`. Each row is
`{ time: "HH:MM:SS", dayOffset, utc, signLord, starLord, subLord, subSubLord, subSubSubLord, subSubSubSubLord? }`; the
lords are full names (`Mars`, `Ketu`, ...), `subSubSubSubLord` is present only with `includeSsss`.

- The first row is the stack at the window start. A later row is the stack from the instant the shown stack changes, shown
  at the first whole local second at or after that instant: `ceil(seconds since local midnight - 1e-9)`
  (`transitioninfo.cpp` `ceilSec` 163-167). It is kept when that second is not after the window end second. `dayOffset` is whole
  days after the start date; `utc` is the exact instant to the millisecond.
- More than `TRANSITION_MAX_ROWS` (2000) rows is 400 with no partial table, telling the caller to shorten the window or
  lower the depth. A window that needs more than `TRANSITION_MAX_EVALS` (100 000) longitude evaluations is the same 400.
- With `locationId` the zone offset must be the same at the window start and end, else 400. The second must be a whole
  second.
- Only the ascendant has a polar case (it is the only body that depends on the latitude): 200 with `polar_fallback` and the
  sampled method. KP-Qt stops with an error there (`longitude` returns false when `engine.houses` fails, `transitioninfo.cpp:103`,
  and `compute` answers "The position could not be computed for this place", `fail` 251-256), so this is a KP-Web fallback too
  (Q4's 422 would match KP-Qt). At the pole the table is only its first row and the warning says so.

## Algorithms

**Lord path** (`lord-path.ts`). A longitude is held as an integer number of units of 1/(9 x 120^3) degree (15 552 000 units
per degree). One star is 120^4 = 207 360 000 units and every boundary of the sub, sub-sub, sub-sub-sub and sub-sub-sub-sub
levels is a whole number, so a lord is chosen by integer comparison only (KP-Qt `docs/kp-fixes.md` RC21: dividing doubles
returns the previous lord for 182 of the 249 sub starts). A longitude up to 1e-3 unit (6.4e-11 deg) below a boundary
counts as on it. Cells are half-open `[start, end)`. Each level reports its cell, so the next edge is known exactly.

**Body longitude** (`body-longitude.ts`). The numeric path of `calculateChart` for one body, so the ascendant equals the
chart's cusp 1 and a planet equals the chart's planet (to 1e-9 deg, checked for all 12 ayanamsas):
`asc1(ARMC + 90, lat, sin eps, cos eps)` with the true obliquity and apparent sidereal time; planets from
`tropicalCoordinates`; sidereal = tropical minus the TRUE ayanamsa (UT Julian day for the six KP-Qt-table modes, TT for the
rest; KPSTLA and Nil take no dPsi). Mean node, Ketu = Rahu + 180.

**Lagna Transit, non-polar: inversion.** For each of the 12 + 27 boundaries B: the tropical target is B + true ayanamsa(t);
`ascendantToArmc` gives the ARMC that produces it; the sidereal time is solved for by fixed-point iteration (first pass
walks forward from local midnight, a distance within 1e-9 deg of a whole turn counting as zero, so midnight is inclusive;
later passes correct by the signed difference; two or three passes). The next crossing is solved again from one sidereal
day later and kept if it is still in the civil day.

**Lagna Transit, polar: sampled.** KP-Qt's sampler (2-minute steps, a step halved while the ascendant moves 20 degrees or more
in it, each crossing bisected to 0.1 ms; `lagnatransit.cpp` 50-149), which KP-Qt applies at every latitude but fails to complete
at polar ones, with the adaptation described under Decisions.

**Transition Information, events.** From the current cell of the shown stack (deepest shown sub cell cut at the sign edge),
the next edge in the direction of motion is predicted from the current rate and aimed at 0.05 ms past; the step is
evaluated; if the body is still inside, the rate is refreshed from the two samples and it goes on; if it left, the crossing
is bracketed on the edge that was crossed and an Illinois secant search finds it to 1 microsecond (or 1e-12 deg), and the
new cell is read from the grid at the edge, not from the longitude at the root. A row is emitted only when the shown stack
changed (the Capricorn / Aquarius sign edge is the one edge that can leave it unchanged). Where the rate is about zero
(a station, below 3.6e-6 deg per hour) the step is capped at 5 minutes, and the rate sign is re-read after every step.

**Transition Information, polar ascendant: sampled** (`transitioninfo.cpp` 255-318): a step of a fifth of the shallowest
shown cell at the current speed (10 ms to 30 s), bisected to 0.1 ms on a change of the shown stack.

## Decisions and differences from KP-Qt

| Item | KP-Qt | KP-Web (here) | Status |
|---|---|---|---|
| Ayanamsa subtracted in Transition Information | the MEAN ayanamsa for every mode (`transitioninfo.cpp` `longitude` 97-116); Lagna Transit uses mean + dPsi | TRUE (mean + dPsi), as `calculateChart` | Owner question Q2, default taken. Differs by up to ~17 arcsec: ~30 s for the Moon, ~1 s for the ascendant, non-KPSTLA modes |
| Delta-T and time scale | fitted `90.08 + 1.185 (Y - 2025)` s plus a 0.178 s boundary alignment constant (`transitioninfo.cpp` 71-92) | astronomy-engine's Espenak-Meeus (75.6 s at 2026.9) | Not ported, by design (Q3: accept divergence). 16.7 s for the Moon at the vendor date |
| KPSTLA definition | 15-April fractional year | the owner's formula (#29, final) | 22.7 s for the Moon at the vendor date (#29) |
| Vendor-time match | to the displayed second | not reachable | Q3. No test asserts ceiled seconds |
| Polar ascendant sampler | measures a step as the forward arc `norm360(cur - prev)` | measures it as the signed arc in (-180, 180]; a backward crossing of a boundary enters the span below it; a step still moving 20 deg or more at 1 s is a jump and lists nothing | **Flagged for the owner.** Inside the polar circle the ascendant moves backwards for about a sixth of the day (measured at 67, 69.65, 80 N); KP-Qt then counts almost 360 degrees and lists every boundary of the circle once per step: 190 464 sign entries in one day at 69.65 N, 27 s of CPU. Here: 8 signs, 18 stars, 15 ms. Q4 itself (sampled path with a warning) is as decided |
| 360.0 deg | `lordPath` clamps to Revati; its callers normalise 360.0 to 0 first | 360.0 and anything within the snap below it is Aries / Ashwini / Ketu | `kp-rules` section 4 |
| DST-transition day (Lagna Transit) | not handled | 400 | Q5 |
| Window across a zone-offset change (Transition Information) | not handled | 400 | Same reason as Q5, not in the issue |
| Exact-boundary lord conflict between `kp-lords.ts` doubles and the integer grid | n/a | `kp-lords.ts` left alone | Q6. They differ only within ~1e-9 deg of a boundary; `lord-path.test.ts` compares them elsewhere |
| Civil date of `kp_straight_line` / `kp_ayanamsa` | frozen at the day / window start (`setKpDate`) | the same | Q7: **KP-Qt's rule, not an owner decision**. The `calculateChart` parity holds for these two modes only when the chart is given the same civil date |
| `ephemeris.ts` `tropicalCoordinates` exported | n/a | already exported on `build/integration` (retro-eclipse); nothing changed here | Q8: widens the public engine surface through `export *` |
| Names and lords | star names `Aswini`, `P.Phalguni`, ...; abbreviations `Ju`, `Me` | `NAKSHATRAS` / `ZODIAC_SIGNS` names (`Ashwini`, `Purva Phalguni`, ...); full lord names | Entries are matched by `index` |

## Known limits

- A window or day that ends exactly on a zone-offset transition is refused (400): the offset at the last instant is the new one.
- A lagna crossing in the last 0.5 ms before local midnight (it would round to 00:00:00.000) is not reported at that midnight, because
  the solver and KP-Qt's sampler both start at midnight; its recurrence a sidereal day later is reported.
- The shown second is `ceil` of the instant rounded to the millisecond (`utc`), where KP-Qt ceils the exact instant: a root within
  half a millisecond after a whole second can show one second early (about 1 row in 2000). The `utc` field itself is exact to 0.5 ms.
- An event step is capped at 5 minutes where the rate is about zero (a station). A body that crosses a cell edge and returns inside
  one capped step is missed (a cross-and-return); the reviewer's estimate is about 1e-4 per station.
- `zoneOffsetSecondsAt` in `src/routes/transit.ts` repeats the Intl offset lookup of `src/core/timezone.ts` (not exported there): a
  noted follow-up, not changed here.

## Error budget

A time error is the angular error divided by the angular rate. Everything in the first table is the engine's own error in
the longitude; the second table is how large a time error that gives.

### Longitude error of the engine

Source: audit #53 (`CLAUDE.md`, "Accuracy of astronomy-engine vs Swiss Ephemeris 2.10.03", local comparison only) and the
tolerances pinned in `test/*-reference.test.ts`.

| Quantity | Error vs Swiss Ephemeris |
|---|---|
| Mean ayanamsa | 0.0002 arcsec |
| Sun | 0.90 arcsec |
| Moon | 4.37 arcsec (pinned tolerance 6 arcsec) |
| Mercury to Saturn | up to 10.21 arcsec (Saturn 2026) |
| Mean node | 0.23 arcsec |
| Placidus cusp 1 (ascendant) | up to 0.10 arcsec |
| `true - mean` ayanamsa (dPsi), what Q2 changes | up to ~17 arcsec |

### Time error by body

| Body | Mean rate (arcsec per s) | Engine error / rate | Remark |
|---|---|---|---|
| Ascendant | 15.0 (varies about 2x with the sidereal time) | 0.10 / 15 = under 0.01 s | measured against the vendor table: signs 22 ms, stars 26.5 ms, below |
| Moon | 0.549 (13.18 deg/day) | 4.37 / 0.549 = up to ~8 s | |
| Sun | 0.041 | 0.90 / 0.041 = ~22 s | |
| Mars | 0.022 | up to 10.21 / 0.022 = ~8 min | bound, from the group maximum |
| Mercury | 0.042 (varies much more) | up to ~4 min | bound; longer near a station |
| Venus | 0.050 | up to ~3.5 min | bound |
| Jupiter | 0.0035 | up to ~50 min | bound |
| Saturn | 0.0014 | up to ~2 h | bound |
| Rahu, Ketu (mean node) | 0.0022 | 0.23 / 0.0022 = ~100 s | |
| Any body at a station | -> 0 | unbounded | the crossing time of an edge near a station is ill-conditioned |

The same arithmetic gives the effect of the conventions in the previous section on the Moon: dPsi up to 17 / 0.549 = ~31 s;
delta-T 16.7 s; KPSTLA definition 22.7 s.

### What was measured (this package, `build/lagna-transit`, 2026-12-07)

**Lagna vendor table** (`KP-Qt tests/lagna-transit/main.cpp` 29-48: Kuala Lumpur 3.1667 N 101.7 E, UTC+8, 2026-11-21,
Fagan-Bradley; 12 signs and 27 stars): engine minus vendor, signs max 22 ms (Virgo; others -5 to +20), stars max 26 ms
(Jyeshtha; others -21 to +23). The vendor's 100 ms gate holds with about 4x margin. The cause of the residual (an
ayanamsa or sidereal-time difference of about 0.3 arcsec of ascendant) was not isolated.

**Transition vendor table** (`tests/transition-info/main.cpp` 22-39: Moon, KPSTLA, 12:50:52 to 13:05:52): all 17 lord
stacks are exact and in order. The exact root minus the vendor's displayed second is 36.7 to 37.7 s for the 16 changes
(37-38 s once the vendor's own ceiling to the second is allowed for): 22.7 s KPSTLA definition + 16.7 s delta-T - 1.9 s
residual (planner's decomposition, #148).

**Inversion vs sampling:** the sampled method agrees with the inversion to 1 ms (worst 1 ms over 781 entries) at 20 combinations of
latitude (-33.9 to 66.4), ayanamsa and day.

**Tables vs dense sampling:** event stepping returned exactly the changes found by walking the window in 0.05 s (Moon),
0.01 s (ascendant) and 1 to 5 s (Sun, nodes, Mercury, Venus, Mars, Jupiter and Saturn at their stations) steps.

## Cost and the caps

Measured in Node (V8) on the development machine, warm, median of 5 runs, by `performance.now()`. Workers is also V8, but CPU
there is not measured here.

| Quantity | Measured |
|---|---|
| One ascendant evaluation | 3.1 us |
| One Sun evaluation | 6.4 us |
| One Moon evaluation | 12.7 us |
| One Mars, Mercury, Jupiter, Venus or Saturn evaluation | 11 to 15 us |
| One Rahu or Ketu evaluation | 4.4 us |
| `calculateEphemeris` (9 bodies x 3 instants) | 243 us (planner) |
| A whole Lagna Transit day (non-polar), 39 boundaries | about 17 to 22 ms |
| A whole Lagna Transit day at 69.65 N (sampled) | about 15 ms |
| Evaluations per row (event stepping) | 5 to 6 for the Moon and Sun, 10.6 for the ascendant, about 20 for Saturn and the nodes (few rows) |
| Largest legal table, Moon to the fourth sub level: 1999 rows | 24 553 s window, 11 323 evaluations, 154 ms |
| Largest legal table, ascendant to the sub-sub-sub depth: 2000 rows | 8 575 s window (2.4 h), 21 152 evaluations, 71 ms |
| Moon 24 h, sub-sub-sub depth (808 rows) | 62 ms |
| Sun, Mars, Saturn, Rahu 24 h to the fourth sub level (390, 298, 19, 23 rows) | 14, 26, 6, 2 ms |
| Polar ascendant, 1 h, 490 rows (sampled) | 51 379 evaluations, 295 ms |
| Polar ascendant, 24 h to the fourth sub level | hits `TRANSITION_MAX_EVALS`: 630 ms, then 400 |

Caps (exported constants in `transition-info.ts`):

- `TRANSITION_MAX_ROWS = 2000`. The worst legal table costs about 155 ms (Moon) or 70 ms (ascendant). The ascendant reaches
  19.7 thousand rows per day at the sub-sub-sub depth, so it is limited to about 2.4 h; to the fourth sub level, to a few
  minutes.
- `TRANSITION_MAX_EVALS = 100 000`. The largest legitimate table needs about 21 000 (ascendant) or 11 000 (Moon) evaluations,
  so this is 5 to 9 times the real need. It bounds the cost of a window that is expensive without producing rows (a polar
  ascendant, a slow body at a station) to about 0.6 s (polar ascendant, 6 us) to 1.4 s (Moon, 12.7 us).
- `TRANSITION_MAX_DURATION_SECONDS = 86 400`.

Cloudflare's documented CPU limit on Workers Paid is 30 s per request (configurable); `wrangler.jsonc` sets no `limits`,
and the figure was not re-checked online here. The Free plan allows 10 ms (`docs/deploy.md`), which none of these tables
fit in, so both routes need Workers Paid (owner question Q1: paid).

## Tests

- `test/lord-path.test.ts`: BigInt-rational oracle at all four sub levels (532k probes at the start, middle and 1 unit before
  every deepest cell, 30 000 random longitudes), the snap tolerance, the 360 wrap, `getPositionLords` at 10 000 random points
  for sign to sub-sub, cell bounds and the Capricorn / Aquarius edge.
- `test/transit-unit.test.ts`: chart parity for the ascendant and every planet (12 ayanamsas x 5 places), the civil-date freeze,
  dense-sampling oracles, stations, nodes, polar, row cap, validation.
- `test/lagna-transit-reference.test.ts`, `test/transition-info-reference.test.ts`, `test/transit-api.test.ts`: the vendor
  tables, the Swiss Ephemeris oracle fixture and the API contract (written by the test author).
