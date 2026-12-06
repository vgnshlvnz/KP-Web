# KP-Web

A KP (Krishnamurti Paddhati) astrology web app. This repository starts from research dated **21 November 2026** and tracks the calculation core, product features, and open decisions as GitHub issues.

The product goal is a hosted app that can compute a natal KP chart and a horary (prashna) chart to a standard a practising KP astrologer would trust, then present the tables those astrologers actually read. Ordinary app work (accounts, PDFs, polish) comes after the engine is correct.

## Project goal

Ship a web application that:

- Accepts birth or question data with time to the second and a resolved place and timezone.
- Computes sidereal planetary positions and Placidus house cusps using a chosen ayanamsa. The page preselects KP New. KP Straight Line and KP Ayanamsa (KP-Qt's formulas), KP Straight Line (Adjusted), KP Old, and the Swiss Ephemeris modes are selectable too.
- Derives sign, star, sub, and sub-sub lords for every planet and cusp.
- Shows South and North Indian charts plus KP cusp, planet, significator, ruling-planet, and dasha tables.
- Supports KP horary numbers 1–249, with the lagna fixed at the **start** of the chosen sub.
- Warns when a cuspal sub-lord sits close to a boundary, and treats birth data as personal data under Malaysia's PDPA (and GDPR where applicable).

Feature work is filed as open issues. Labels: `mvp`, `later`, `calc-engine`, `ui`, `horary`, `privacy`, `decision`, `feature`.

## KP calculation fundamentals

These are the rules the engine has to get right. People will judge the app on this layer.

### Sidereal zodiac and ayanamsa

Use a sidereal zodiac with an explicit ayanamsa. Lahiri is never a silent fallback. The UI preselects **KP New**. The selectable list is KP Straight Line (Adjusted), KP Straight Line, KP Ayanamsa, KP Old, KP New, Lahiri, Raman, Fagan-Bradley, Yukteshwar, J.N. Bhasin, Usha-Shashi, and Nil. KP Old and KP New are the two Krishnamurti modes in [Swiss Ephemeris](https://www.astro.com/swisseph/swisseph.pdf). KP sits about 4 to 6 arcminutes from Lahiri. The often-quoted fixed gap of 5′48″ is only an approximation. KP Straight Line and KP Ayanamsa use KP-Qt's closed formulas.

### Placidus house cusps

A planet's house comes from the cusps, not its sign. A planet just before a cusp belongs to the previous house.

### Sub-lords and the 1–249 table

Each of the 27 nakshatras splits into 9 unequal subs sized by the Vimshottari dasha years. That gives 243 subs; six of them cross a sign boundary and are split, which produces the standard [1–249 table](https://kpastrologypro.com/kp-horary-numbers-1-249). Every planet and every cusp needs its sign lord, star lord, sub lord, and sub-sub lord.

### Significators (four levels)

From strongest to weakest:

1. Planets in the star of a house's occupants.
2. The occupants themselves.
3. Planets in the star of the cusp's sign lord.
4. That sign lord.

Rahu and Ketu act as agents for the planets they are tied to. Schools disagree on the exact rules, so the app must document the rule set it ships. See [this explainer](https://astroreads.in/blog/kp-significators-four-levels/). The default Rahu/Ketu rule set is an open decision.

### Ruling planets

The set is the ascendant's star lord and sign lord, the Moon's star lord and sign lord, plus the day lord. The day lord changes at **sunrise**, not midnight. Ruling planets are offered for the birth moment (`POST /api/calculate`) and as a live "now" view (`POST /api/ruling-planets`), and `POST /api/ruling-planets/motion` shows how the Lagna and Moon lords and the day lord change over a window. The exact inclusion rules (for example nodes) are an open decision (#24).

### Vimshottari dasha

Compute dasha, bhukti, and antara from the Moon. Transits are a later confirming layer, not MVP.

### Horary (KP prashna)

The querent picks a number from 1 to 249. The ascendant is fixed at the **start** of that sub (for example, 108 gives 3°00′ Virgo). Work backwards to the sidereal time that puts that degree on the ascendant, build the other Placidus cusps from it, and take the planets from the actual time and place of the question.

One catch: the open-source [kpastro](https://pypi.org/project/kpastro/) library uses the **midpoint** of the sub instead. Do not copy that default without a toggle. Sub-sub horary (1–2193) is a later feature.

## Stack notes

### Ephemeris engine and NASA JPL licensing

To resolve the Swiss Ephemeris AGPL / CHF 700 commercial fee constraint and enable native execution in serverless V8 isolates (Cloudflare Workers) without C++ native addon dependencies (`sweph`/`node-gyp`), the engine uses **NASA JPL Ephemeris** models (DE405 / VSOP87 / NOVAS via `astronomy-engine`) combined with high-precision IAU 2006 precession.

NASA JPL Ephemeris models are works of the United States Government (17 U.S.C. § 105), placed in the public domain and permissively licensed. See [docs/licensing.md](docs/licensing.md) for full architectural rationale and licensing compliance.

The ayanamsas a user can select:

1. **KP Straight Line (Adjusted)** (`kp_straight_line_adjusted`): the owner's JD formula, T × 50.2388475″ / 3600 from 291 CE, with no nutation. This is the UI's first option. It is not KP-Qt's fractional-year form of the same name.
2. **KP Straight Line** (`kp_straight_line`): KP-Qt's formula, (local year − 291) × 50.2388475″ / 3600. The month and the clock are ignored. The chart uses the local civil year.
3. **KP Ayanamsa** (`kp_ayanamsa`): KP-Qt's formula. t is the fractional year counted from 15 April, minus 1900; (t × 50.2388475 + 1350) / 3600 + 22 + t² × 0.000111 / 3600.
4. **KP Old** (`kp_old`, `SE_SIDM_KRISHNAMURTI`): K.S. Krishnamurti's original baseline defined at J1900.0 with $22^\circ 21' 50.0''$ ($22.363889^\circ$). J2000 value: $23.76024004^\circ$ ($23^\circ 45' 36.86''$).
5. **KP New** (`kp_new`, `SE_SIDM_KRISHNAMURTI_VP291`): the Krishnamurti-Senthilathiban revision with zero-ayanamsa epoch at vernal point 291 CE. J2000 value: $23.78036498^\circ$ ($23^\circ 46' 49.31''$). This is the option the page preselects.
6. **Lahiri, Raman, Fagan-Bradley, Yukteshwar, J.N. Bhasin and Usha-Shashi**: KP-Qt's IAU 1976 vernal-point precession and `kAya[]` zero points, not the Swiss Ephemeris 2.10 polynomials.
7. **Nil** (`nil`): tropical, ayanamsa 0, no nutation.

KP Old and KP New match Swiss Ephemeris 2.10.03 to within 0.05 arcseconds on the pinned dates. A request with no ayanamsa is rejected. The page preselects KP New.

## Deploy

The engine is pure TypeScript and runs as a Cloudflare Worker (`wrangler.jsonc`), serving the pages in `public/` as
static assets. Nothing is deployed yet; the step-by-step guide for the first deploy, logs, rollback and limits is
[docs/deploy.md](docs/deploy.md).

```bash
npm ci
npm run typecheck && npm test   # `npm run deploy` runs these first
npm run dev                     # local Worker on http://localhost:8787
npm run deploy                  # publishes to Cloudflare; run it yourself, see docs/deploy.md
```

### Pages

Everything except `/login` and `/match` needs a signed-in user. Sign-in is a 6-digit code sent by email (Better Auth); setup is in `docs/deploy.md` section 12.

- `/login` — sign in with an emailed code. The page says email addresses may be used for marketing later; agreeing is an optional, unticked checkbox.
- `/` — natal chart (cusps, planets, lords, significators, South and North Indian wheels).
- `/match` — KP Dasavidha Porutham (horoscope matching). **Free: no login needed.**
- `/animate` — animated chart over time.
- `/reference` — reference tables: nakshatras, Vimshottari dasa periods, planets, signs and house matters.

### API endpoints

Every chart route needs an explicit `ayanamsa`; there is no default. The three chart routes take either
`latitude`, `longitude` and `utcOffsetHours`, or a `locationId` from `GET /api/locations`. Unknown `/api/*` paths return a
JSON 404. `/api/*` allows any origin (CORS `*`); the API has no cookies or auth.

- `GET /api/health` — status, engine, licensing note, the supported ayanamsa ids and the endpoint list.
- `GET /api/ayanamsa?date=2026-11-21T00:00:00Z` — every supported ayanamsa at that UTC instant.
- `GET /api/horary/table` — the 1–249 table as `{ success, count, table }` (used by the page).
- `GET /api/horary-table` or `GET /api/horary-table?number=108` — the same table, bare, or a single entry.
- `GET /api/locations` — countries with their places (`{ count, countries }`).
- `GET /api/chart/sample` — sample inputs for the page.
- `POST /api/chart/cusps` and `POST /api/chart/calculate` — Placidus cusps, planets, significators and wheels as `{ success, data }` (the page's contract).
- `POST /api/calculate` — the full natal or event chart, bare: planetary positions, Placidus cusps, sign/star/sub/sub-sub lords, 4-level significators, ruling planets, Vimshottari dasha.
- `POST /api/horary` — horary chart for numbers 1–249 with the lagna at the start of the sub (midpoint only behind `useSubMidpoint`), via RAMC inversion.
- `POST /api/ruling-planets` — the Lagna and Moon lords and the ruling-planet list now (server clock) or at `at` (ISO-8601 with an offset); the `rulingPlanets` equal `calculateChart`'s at that instant. Ayanamsa required; place by `locationId` or by `latitude`, `longitude` and `utcOffsetHours`. `Cache-Control: no-store`.
- `POST /api/ruling-planets/motion` — `start` and `end` with an offset, then `mode: "steps"` (`stepSeconds`) or `mode: "changes"` (`levels` of sign, star, sub, sub_sub; `bodies` lagna, moon): every instant at which a lord changes, found by walking the boundaries, plus day-lord changes at sunrise. 400 over the caps (31 days, 1000 step rows, about 2000 changes); 422 for the Lagna at a polar latitude (a Moon-only request is allowed there; the Lagna and `rulingPlanetsList` are then `null`, with the warning `lagna_unavailable_polar`). The ruling list follows the interim `rulingPlanetSet` from `ENGINE_CONFIG` and is not the owner's decision (#23, #24); both responses say so in `note`.
- `POST /api/dasha/locate` — Locate Dasa: the running dasha, bhukti, antara and sookshma lords (and the sookshma window's start and end) at a target date and time, from the birth Moon, 120-year sequence in exact integer units. Needs `ayanamsa`, the birth fields and `target: { year, month, day, hour?, minute?, second?, utcOffsetHours?, ambiguousTime? }` (time defaults to 00:00; with `locationId` the offset is resolved at the target; with coordinates `target.utcOffsetHours` is required). A target outside the sequence is 200 with `current: null`.
- `POST /api/lagna-transit` — Lagna Transit: for one local civil day (`year`, `month`, `day`, place, `ayanamsa`), the instants the sidereal ascendant enters each of the 12 signs and 27 stars, to the millisecond. A day whose zone offset changes (DST) or whose midnight does not exist is 400; inside the polar circle the answer is 200 with a `polar_fallback` warning. See `docs/lagna-transit.md`.
- `POST /api/transition-info` — Transition Information: for one body (`Asc`, `Sun` to `Saturn`, `Rahu`, `Ketu`) over a window of at most 24 hours (the chart fields `year` to `second` are the start, plus `body`, `durationSeconds` 1 to 86400 and optional `includeSsss`), the table of sign, star, sub, sub-sub and sub-sub-sub (optionally sub-sub-sub-sub) lord changes. More than 2000 rows is 400. See `docs/lagna-transit.md`.
- `POST /api/match` — KP Dasavidha Porutham for two charts (rules 1, 3, 4, 6, 7, 8 and 10 only).
- `POST /api/panchang` — panchang of one civil date and place: sunrise, sunset and every tithi, nakshatra, yoga and karana of the Hindu day (sunrise to next sunrise) with exact UTC start and end. `ayanamsa` required; no time of day (the offset at local noon is used); polar days with no sunrise return a flag and empty lists.
- `GET /api/reference` — the five reference sections shown on `/reference`.
- `POST /api/retrograde` (signed in) — retrograde windows of Mercury, Venus, Mars, Jupiter and Saturn. Body: `{ "year": 2026 }` or `{ "startDate": "2026-01-01", "endDate": "2026-12-31" }` (UTC calendar days, both included, at most 3660 days, years 1800-2200), optional `planets`. Stations are exact (found to 1 second from the sign change of the longitude speed) and are not clipped to the range; `startsBeforeRange` / `endsAfterRange` mark windows that straddle it. Sun, Moon, Rahu, Ketu, Uranus, Neptune and Pluto are a 400 with the reason. No ayanamsa is needed.
- `POST /api/eclipses` (signed in) — solar and lunar eclipses in a date range (at most 25 years, years 1800-2200). Body: `{ "startDate", "endDate", "utcOffsetHours" }` (offset required, -14 to 14, fixed; the dates are local civil days at that offset, both included, so `range.startUtc` / `range.endExclusiveUtc` are the UTC instants of local midnight), optional `kinds` (`["solar","lunar"]`) and `includePositions` (adds the Sun and Moon at the peak; then `ayanamsa` is required). The peak is the NASA greatest eclipse from astronomy-engine; `peakLocal` is the peak at the fixed offset, seconds rounded, with the date rolled over at midnight. Hybrid solar eclipses are not distinguished: astronomy-engine's kind is reported (the 20 April 2023 eclipse is `total`). Non-central umbral eclipses (NASA types A+/-, T+/-) are reported as `partial` because astronomy-engine does so, and borderline lunar events follow its shadow convention (issue #150; no classifier is added). With `includePositions`, the sidereal output for `kp_straight_line` and `kp_ayanamsa` depends on `utcOffsetHours`, because those two ayanamsas read the local civil date. astronomy-engine extrapolates delta-T beyond about 2030, so UTC instants far in the future carry that uncertainty; accuracy outside 1901-2100 is not pinned by tests.

### Time and place

Use historical IANA timezone data, a geocoder, and a lookup from coordinates to timezone. Show the user the UTC offset applied, and store their raw input so charts can be recomputed later. IANA warns that its data before 1970 is incomplete ([tzdb theory, 2026b](https://data.iana.org/time-zones/tzdb-2026b/theory.html)).

### Precision

Work to arc-seconds and collect birth time to the second. A cuspal sub-lord can change within about 3 to 9 minutes of birth time, and a sub-sub lord within seconds. Warn users when a cusp sits close to a sub boundary.

### Privacy

Birth data is personal data under Malaysia's [PDPA](https://www.pdp.gov.my/en/faq/). Horary questions often touch health or religion, which can count as sensitive data. Consent, retention, and export/delete need to be in the MVP.

Sign-in (#127) stores the email address, sessions (with no IP address or user agent) and the optional marketing opt-in with its time, in the D1 database `kp-web-auth`. Export and deletion are still open (#14, #17).

## Open / unresolved decisions

These are filed as `decision` issues and should be settled in writing before the related features ship:

1. **Default KP ayanamsa** — decided: the page preselects KP New. The API still requires an explicit ayanamsa. Every id in the list above stays selectable.
2. **Rahu/Ketu significator rule set** — which agent rules to implement, and how to document them.
3. **Ruling-planet rule set** — exact members of the set, including any node or additional-planet rules.
4. **Swiss Ephemeris licence path** — AGPL (source must be offered for the hosted app) vs the Professional licence (CHF 700 / 6 years, Nov 2026 contract).

## Feature scope

### MVP

- Birth data input: time to the second, place search, timezone offset shown, ayanamsa select (KP New preselected; the full list above).
- Ephemeris engine and a recorded licensing decision.
- Placidus house cusps.
- Sub and sub-sub lord computation, including the 1–249 table.
- KP cusp table (sign, star, sub, sub-sub lords).
- Planet table (cuspal house plus lords).
- South and North Indian chart wheels.
- Four-level significators, house-wise and planet-wise, with documented Rahu/Ketu rules.
- Ruling planets for the birth moment and a live "now" view (API done: `/api/ruling-planets`, with a motion window); day lord at sunrise.
- Vimshottari dasha down to antara.
- Horary 1–249: lagna at the start of the sub, RAMC inversion, toggle vs midpoint.
- Timezone and geocoding layer.
- Sub-boundary warnings.
- Privacy and consent (PDPA / GDPR).
- Validation against Jagannatha Hora and KP Star One, especially charts near sub boundaries and split horary numbers such as 23 or 106.

### Later

- PDF reports.
- Accounts and saved charts.
- Transits.
- Birth-time rectification slider.
- Sub-sub horary numbers 1–2193.
- Extra school or rule-set options.

## Reference links

Research pass dated 21 November 2026. Full sourced write-up: [docs/research.md](docs/research.md).

- [Swiss Ephemeris documentation (PDF)](https://www.astro.com/swisseph/swisseph.pdf)
- [Swiss Ephemeris Professional licence pricing](https://www.astro.com/swisseph/swephprice_p.htm)
- [KP horary numbers 1–249](https://kpastrologypro.com/kp-horary-numbers-1-249)
- [Four-level significators explainer](https://astroreads.in/blog/kp-significators-four-levels/)
- [kpastro on PyPI](https://pypi.org/project/kpastro/) (note: default lagna at sub midpoint)
- [IANA tzdb theory (2026b)](https://data.iana.org/time-zones/tzdb-2026b/theory.html)
- [Malaysia PDPA FAQ](https://www.pdp.gov.my/en/faq/)
- Feature benchmarks: [KP Star One](https://www.kpstarone.com/kpstarone-features-new.php), [Jagannatha Hora](http://www.vedicastrologer.org/jh/features.htm)
- Open-source references: [VedicAstro](https://github.com/diliprk/VedicAstro), [kp-astrology](https://github.com/Rituparno-Majumdar/kp-astrology)
