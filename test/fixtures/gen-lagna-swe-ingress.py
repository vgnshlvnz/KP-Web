"""
Generator for lagna-transit-swe-ingress.json (work package `lagna-transit`, #148, part of #143).

ORACLE ONLY. pyswisseph (Swiss Ephemeris, AGPL) is used locally to produce numbers; it is not a dependency of
KP-Web and nothing here ships in src/. Re-run (from the repo root, offline):

    uv run --offline --with pyswisseph python -I test/fixtures/gen-lagna-swe-ingress.py \
        test/fixtures/lagna-transit-swe-ingress.json

What it records: for one local civil day (local midnight inclusive to next midnight exclusive, fixed UTC offset),
the instants at which the SIDEREAL Placidus ascendant enters each of the 12 signs (k*30 deg) and each of the 27
stars (k*360/27 deg), for every KP-Web ayanamsa mode.

How the sidereal ascendant is formed (independent of KP-Web):
  * the 8 modes that exist in Swiss Ephemeris use `swe.set_sid_mode` + `houses_ex(FLG_SIDEREAL)`:
        kp_old=SIDM_KRISHNAMURTI(5)  kp_new=SIDM_KRISHNAMURTI_VP291(45)  lahiri=1  raman=3
        fagan_bradley=0  yukteshwar=7  jn_bhasin=8  usha_shashi=4
    (KP-Web's lahiri/raman/fagan_bradley/yukteshwar/jn_bhasin/usha_shashi use KP-Qt's own table and are NOT
    Swiss Ephemeris code, so their residuals against this oracle are real, measured model differences.)
  * nil: tropical ascendant (houses_ex without FLG_SIDEREAL).
  * kp_straight_line_adjusted (KPSTLA, owner #29): tropical ascendant minus (jdTT - 1827345.5)/365.25 * 50.2388475/3600, no nutation.
  * kp_straight_line (KP-Qt kpAyanamsa.cpp: (year-291)*50.2388475/3600, civil year of the day) and
    kp_ayanamsa (((t*50.2388475+1350)/3600 + 22 + t*t*0.000111/3600), t = fracYear-1900, fracYear measured from
    15 April): tropical ascendant minus that mean minus the nutation in longitude (SE `ECL_NUT`), i.e. the
    "mean + dPsi" true value. The civil date is frozen at the day's local midnight (KP-Qt `setKpDate` rule).
Crossings are found by scanning at 5 s and bisecting the signed distance to the boundary down to 1e-6 s.
Output times are seconds since the local midnight that starts the day.
"""
import json, sys, math, datetime
import swisseph as swe

EPH = '/home/y2kpoochi/KPAstro/KPAstro/Bin/EPH'
swe.set_ephe_path(EPH)

PLACES = [
    ('Kuala Lumpur', 3.0 + 10.0 / 60.0, 101.0 + 42.0 / 60.0, 8.0),
    ('Delhi', 28.6139, 77.2090, 5.5),
    ('London', 51.5074, -0.1278, 0.0),
    ('Sydney', -33.8688, 151.2093, 11.0),
    ('Reykjavik', 64.1466, -21.9426, 0.0),
]
DATES = [(2026, 11, 21), (2000, 3, 20), (1950, 6, 15)]
SE_MODES = {'kp_old': 5, 'kp_new': 45, 'lahiri': 1, 'raman': 3, 'fagan_bradley': 0, 'yukteshwar': 7,
            'jn_bhasin': 8, 'usha_shashi': 4}
MODES = ['kp_straight_line_adjusted', 'kp_straight_line', 'kp_ayanamsa', 'kp_old', 'kp_new', 'lahiri', 'raman',
         'fagan_bradley', 'yukteshwar', 'jn_bhasin', 'usha_shashi', 'nil']
RATE = 50.2388475


def days_in_year(y):
    leap = (y % 4 == 0) if y < 1582 else (y % 4 == 0 and (y % 100 != 0 or y % 400 == 0))
    return 366 if leap else 365


def kp_frac_year(y, m, d):  # local midnight: hour = minute = second = 0
    feb = 29 if days_in_year(y) == 366 else 28
    dim = [31, feb, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    doy = d + sum(dim[:m - 1])
    delta = doy - (31 + feb + 31 + 15)  # 15 April 00:00
    if delta >= 0:
        return y + delta / days_in_year(y)
    return y - (-delta) / days_in_year(y - 1)


def mean_ayanamsa(mode, jd_ut, civil):
    if mode == 'kp_straight_line_adjusted':
        jd_tt = jd_ut + swe.deltat(jd_ut)
        return (jd_tt - 1827345.5) / 365.25 * RATE / 3600.0
    if mode == 'kp_straight_line':
        return (civil[0] - 291) * RATE / 3600.0
    if mode == 'kp_ayanamsa':
        t = kp_frac_year(*civil[:3]) - 1900.0
        return (t * RATE + 1350.0) / 3600.0 + 22.0 + t * t * 0.000111 / 3600.0
    raise ValueError(mode)


def sid_asc(mode, jd_ut, lat, lon, civil):
    if mode in SE_MODES:
        swe.set_sid_mode(SE_MODES[mode])
        cusps, ascmc = swe.houses_ex(jd_ut, lat, lon, b'P', swe.FLG_SIDEREAL)
        return ascmc[0] % 360.0
    cusps, ascmc = swe.houses_ex(jd_ut, lat, lon, b'P', 0)
    trop = ascmc[0]
    if mode == 'nil':
        return trop % 360.0
    mean = mean_ayanamsa(mode, jd_ut, civil)
    if mode == 'kp_straight_line_adjusted':
        return (trop - mean) % 360.0
    dpsi = swe.calc_ut(jd_ut, swe.ECL_NUT)[0][2]
    return (trop - mean - dpsi) % 360.0


def wrap180(x):
    return (x + 180.0) % 360.0 - 180.0


def crossings(mode, jd0, lat, lon, civil):
    """(kind, index, seconds-after-jd0) for every boundary crossed in [0, 86400)."""
    step = 5.0
    n = int(86400 / step)
    out = []
    boundaries = [('sign', k, k * 30.0) for k in range(12)] + [('star', k, k * 360.0 / 27.0) for k in range(27)]
    prev = sid_asc(mode, jd0, lat, lon, civil)
    for i in range(n):
        t0, t1 = i * step, (i + 1) * step
        cur = sid_asc(mode, jd0 + t1 / 86400.0, lat, lon, civil)
        move = wrap180(cur - prev)
        assert 0.0 < move < 90.0, (mode, lat, t1, prev, cur)
        for kind, idx, b in boundaries:
            a0, a1 = wrap180(prev - b), wrap180(cur - b)
            # entered between t0 and t1: ascendant was short of b (negative) and is past it (>= 0)
            if a0 < 0.0 <= a1 and move < 90.0:
                lo, hi = t0, t1
                for _ in range(40):
                    mid = 0.5 * (lo + hi)
                    if wrap180(sid_asc(mode, jd0 + mid / 86400.0, lat, lon, civil) - b) < 0.0:
                        lo = mid
                    else:
                        hi = mid
                out.append((kind, idx, 0.5 * (lo + hi)))
        prev = cur
    return out


def main(path):
    cases = []
    for (y, m, d) in DATES:
        midnight = datetime.datetime(y, m, d, tzinfo=datetime.timezone.utc)
        for pi, (pname, lat, lon, off) in enumerate(PLACES):
            utc_ms0 = midnight.timestamp() * 1000.0 - off * 3600000.0
            jd0 = 2440587.5 + utc_ms0 / 86400000.0
            for mode in MODES:
                cr = crossings(mode, jd0, lat, lon, (y, m, d, 0, 0, 0))
                cases.append({
                    'date': [y, m, d], 'place': pi, 'mode': mode,
                    'signs': [[i, round(s, 4)] for k, i, s in sorted(cr, key=lambda c: c[2]) if k == 'sign'],
                    'stars': [[i, round(s, 4)] for k, i, s in sorted(cr, key=lambda c: c[2]) if k == 'star'],
                })
    doc = {
        'provenance': {
            'tool': 'pyswisseph %s (Swiss Ephemeris %s), oracle only, AGPL, not a dependency' % (swe.__version__, swe.version),
            'command': 'uv run --offline --with pyswisseph python -I test/fixtures/gen-lagna-swe-ingress.py test/fixtures/lagna-transit-swe-ingress.json',
            'ephemeris': 'Moshier/SE built-in for houses (no planets needed); ephe path ' + EPH,
            'units': 'seconds after the local midnight that starts the civil day (UTC offset fixed per place)',
            'places': [{'name': p[0], 'latitude': p[1], 'longitude': p[2], 'utcOffsetHours': p[3]} for p in PLACES],
        },
        'places': [{'name': p[0], 'latitude': p[1], 'longitude': p[2], 'utcOffsetHours': p[3]} for p in PLACES],
        'cases': cases,
    }
    with open(path, 'w') as f:
        json.dump(doc, f, separators=(',', ':'))
        f.write('\n')


main(sys.argv[1])
