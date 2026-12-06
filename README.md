# KP Web — live prototype

A browser version of the KP-Qt desktop app (Krishnamurti Paddhati astrology,
Qt 6 / C++17) running on KP-Qt's own calculation engine, built from the
approved design mock (`/home/y2kpoochi/OpenBot/Shared/kp-web-mock/`).

Status: local only, not published.

## What is live

- **Chart › Overview** — angles, house cusps and planets with sign/star/sub/SS/SSS/SSSS
  lords, from `livedata::build()` (KP-Qt commit 6dde147).
- **Chart › Significators** (all 6 views), **Chart › Dasa** (running chain, tree,
  timeline), **Chart › Aspects / Points / Strength** — the same record sets the
  desktop tabs read.
- **Birth moment card** — Info Window fields from the engine's vars, plus the
  birth-day panchang row (yoga/karana). Hora and sidereal time are not exposed
  by the engine output and were dropped rather than faked.
- **Birth data drawer** — live result table while you type (one `computeChart()`
  per change, like the desktop Birth Entry dialog), GeoNames place search
  (64,054 cities from `data/locations.db`), apply switches the whole chart.
- **Ayanamsa and house-system pickers** — all 10 ayanamsas and 12 house systems
  recompute through the engine (the vendor KP ayanamsas included).
- **Ruling Planets** — recomputes on every change; "Now" snaps to the current
  instant at the chart's place and time zone.
- **Ruling Planets** context-bar label, Animate Chart tables, Lagna Transit and
  Transition Information tables — live for the open chart's cast window.

## What is still static (labelled in the app)

Ruling Planets Motion, Panchang, Eclipse Search, Match Horoscopes, Reports
(print engine not wired — keep out of anything public until the user decides),
Clients (KP-Qt has no catalog storage yet), Reference, Ayanamsa Calculator,
Settings, the Time Chart instant casting, and the Animate Chart clock/run.

## Run it

```sh
# 1. build the engine library (once; needs Qt 6 + cmake)
cd ../../src-kpqt/repo && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
  && cmake --build build -j$(nproc) --target kpreports

# 2. build the server (links libkpreports.so)
cd ../prototypes/kp-web/server && ./build.sh

# 3. start it, then open http://127.0.0.1:8791
./kp-server 8791 /home/y2kpoochi/KP-Qt-latest/build/EPH ../web ../../../src-kpqt/repo/data
```

Arguments: port, ephemeris directory (de440.bsp), web assets, data directory
(locations.db). The server is read-only against the ephemeris and data folders.

## Verified against KP-Qt's own output

For 1985-03-15 06:30 UTC+8, Kuala Lumpur 3.1667 N 101.7 E, Lahiri, Placidus:

- Ascendant **16° 02′ 05″ Aquarius**, MC 19° 27′ 17″ Scorpio,
  ARMC 11° 40′ 44″ Sagittarius, Vertex 4° 07′ 13″ Virgo — exact match.
- All 53 computed record sets byte-identical to the design mock's `natal.json`
  (only the name echo differed); `rp_birth.json` byte-identical.
- Switching to KP Straight Line (Adjusted) moves the Ascendant to
  16° 02′ 46″ Aquarius, as the vendor KP ayanamsa should.

## Layout

- `web/index.html` — the whole app (mock layout + live data layer; `buildD()`
  is the JS port of the mock's `build.py`).
- `server/kp-server.cpp` + `build.sh` — one C++ file: static assets plus
  `POST /api/chart`, `POST /api/preview`, `POST /api/rp`, `GET /api/places`.
  Backend recommendation: keep the C++ core — the engine is C++ and the
  service is a thin wrapper; Python bindings would add a ABI layer for no gain.