"""Generator for test/fixtures/retro-stations-swe.json (retrograde / direct stations from Swiss Ephemeris).

Provenance (recorded into the JSON header as well):
  tool      pyswisseph (Swiss Ephemeris, AGPL) used LOCALLY as a test oracle only. It is NOT a dependency of KP-Web.
  ephemeris Swiss Ephemeris planet file sepl_18.se1 (1800-2400, JPL DE431 based; SWIEPH flag asserted), set_ephe_path to a local copy
  command   SE_EPHE_PATH=<dir with sepl_18.se1/semo_18.se1> uv run --offline --with pyswisseph python -I test/fixtures/gen-retro-stations-swe.py > test/fixtures/retro-stations-swe.json
            The Swiss Ephemeris data files are NOT in this repository, so regenerating needs them; the committed JSON is
            reproducible only with those files (the tests read the JSON and never need pyswisseph or the files).

Definition (the same one KP-Web's isRetrograde uses, see src/engine/ephemeris.ts): the speed of the apparent geocentric
true-of-date tropical ecliptic longitude is the central difference of the longitude over +-30 minutes. A station is the
instant that speed changes sign, found by scanning in 1-day steps and bisecting to under 0.5 s. 'R' = direct -> retrograde
station (speed goes + to -), 'D' = retrograde -> direct station (speed goes - to +).
Time scale: everything is computed on a TERRESTRIAL TIME Julian Day with swe.calc (not calc_ut), so the fixture does not
depend on Swiss Ephemeris' Delta-T model. Each event is [kind, jdTT] with jdTT rounded to 1e-9 d (0.09 ms). The test converts
the engine's UTC station to TT with astronomy-engine's own clock and compares in TT.
Each calc result is checked for the SWIEPH flag, so a silent fall-back to the Moshier ephemeris would abort the run.
Planets: Mercury, Venus, Mars, Jupiter, Saturn.  Eras: Jan 1 of 1800 .. Dec 31 of 1809, 1900 .. 2100, 2190 .. 2199, scanned as Julian Days on the TT scale (the era edges are therefore TT, not UTC; the test compares only stations 3 days inside each requested range).
"""
import json
import os
import sys

import swisseph as swe

EPHE = os.environ.get('SE_EPHE_PATH') or (sys.argv[1] if len(sys.argv) > 1 else None)
if not EPHE:
    raise SystemExit('set SE_EPHE_PATH to the directory holding sepl_18.se1 / semo_18.se1')
swe.set_ephe_path(EPHE)
FLAGS = swe.FLG_SWIEPH
PLANETS = {'Mercury': swe.MERCURY, 'Venus': swe.VENUS, 'Mars': swe.MARS, 'Jupiter': swe.JUPITER, 'Saturn': swe.SATURN}
ERAS = [(1800, 1809), (1900, 2100), (2190, 2199)]
HALF_HOUR = 0.5 / 24.0


def lon(body, jd):
    xx, retflag = swe.calc(jd, body, FLAGS)
    if not (retflag & swe.FLG_SWIEPH):
        raise SystemExit('Swiss Ephemeris files were not used (retflag=%d)' % retflag)
    return xx[0]


def speed(body, jd):
    d = lon(body, jd + HALF_HOUR) - lon(body, jd - HALF_HOUR)
    if d > 180:
        d -= 360
    if d < -180:
        d += 360
    return d * 24.0


def bisect(body, a, b, rising):
    # speed(a) and speed(b) have opposite signs
    while (b - a) * 86400.0 > 0.25:
        m = 0.5 * (a + b)
        if (speed(body, m) > 0) == (speed(body, a) > 0):
            a = m
        else:
            b = m
    return 0.5 * (a + b)




out = {
    'provenance': {
        'tool': 'pyswisseph ' + str(getattr(swe, '__version__', '?')) + ', Swiss Ephemeris ' + str(swe.version),
        'command': 'SE_EPHE_PATH=<dir with sepl_18.se1/semo_18.se1> uv run --offline --with pyswisseph python -I test/fixtures/gen-retro-stations-swe.py',
        'definition': 'central-difference speed of apparent geocentric true-of-date tropical longitude over +-30 min; station = sign change, bisected to <0.5 s; R = direct->retrograde, D = retrograde->direct; times are Julian Day TT (swe.calc), events [kind, jdTT]',
        'eras': ERAS,
        'ephemerisFiles': 'sepl_18.se1 (SWIEPH flag asserted on every call)',
    },
    'stations': {},
}
for name, body in PLANETS.items():
    ev = []
    for y0, y1 in ERAS:
        # scan a little beyond the era so a station straddling the edge is found
        jd = swe.julday(y0, 1, 1, 0.0)
        end = swe.julday(y1 + 1, 1, 1, 0.0)
        prev = speed(body, jd)
        while jd < end:
            nxt = jd + 1.0
            s = speed(body, nxt)
            if (prev > 0) != (s > 0):
                t = bisect(body, jd, nxt, prev > 0)
                ev.append(['R' if prev > 0 else 'D', round(t, 9)])
            prev = s
            jd = nxt
    out['stations'][name] = ev
json.dump(out, sys.stdout, separators=(',', ':'))
sys.stdout.write('\n')
