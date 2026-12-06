"""Generator for test/fixtures/panchang-oracle.json and test/fixtures/panchang-rise-set-oracle.json (#145).

PROVENANCE
  Tool    : pyswisseph (Python binding of Swiss Ephemeris, AGPL) -- used LOCALLY AS A TEST ORACLE ONLY.
            It is not a dependency of KP-Web and nothing in src/ imports it.
  Version : pyswisseph 2.10.3.x / Swiss Ephemeris 2.10.03 (the version is also written into each fixture header).
  Files   : the JPL-based Swiss Ephemeris .se1 files (sepl_18, semo_18), flag FLG_SWIEPH; the script aborts if SE
            fell back to the Moshier model (return flag check below).
  Command : SE_EPHE_PATH=<dir with the .se1 files> uv run --offline --with pyswisseph python -I test/fixtures/panchang-oracle.py
            (run from the repo root; writes the two JSON files next to this script).
  Written independently of src/engine/panchang.ts: nothing here was derived from the code under test.

WHAT IT COMPUTES (all instants are UTC, ISO-8601 with milliseconds)
  Elements, from the sidereal Sun and Moon (swe.calc_ut with FLG_SWIEPH | FLG_SIDEREAL; swe.set_sid_mode
  SIDM_KRISHNAMURTI for kp_old, SIDM_KRISHNAMURTI_VP291 for kp_new; the sidereal longitude includes nutation, the
  same "true ayanamsa" convention as the ephemeris-reference tests):
    nakshatra = floor(sidMoon / (360/27))                       0..26
    yoga      = floor(((sidSun + sidMoon) mod 360) / (360/27))  0..26
    tithi     = floor(((Moon - Sun) mod 360) / 12)              0..29   (0-14 shukla, 15-29 krishna)
    karana    = floor(((Moon - Sun) mod 360) / 6)               0..59
  Boundary instants are found by 1 h sampling and bisection to 1e-9 day (0.09 ms).
  Hindu day = first sunrise at or after local midnight (civil date, UTC offset in force at local noon) to the
  following sunrise (searched from sunrise + 0.5 d).  An element is listed when [start, end) overlaps
  [sunrise, nextSunrise).
  Sunrise / sunset: swe.rise_trans, CALC_RISE / CALC_SET with NO disc flag = upper limb of the Sun, with refraction
  (atpress 1013.25 hPa, attemp 15 C, height 0): the "upper_limb_refraction" definition of conventions.ts.
  NOTE: the planner's brief proposed RISE | BIT_DISC_BOTTOM.  BIT_DISC_BOTTOM is the LOWER limb (sunrise about
  2 min 20 s later at low latitude), which is not KP-Web's definition; the default, flag-free call is the upper limb.
  The measured difference is recorded in the fixture (`discFlagProbe`).
"""
import json
import math
import os
import sys
from datetime import datetime, timezone

import swisseph as swe

HERE = os.path.dirname(os.path.abspath(__file__))
EPHE = os.environ.get("SE_EPHE_PATH")
if not EPHE:
    sys.exit("set SE_EPHE_PATH to the directory with the Swiss Ephemeris .se1 files")
swe.set_ephe_path(EPHE)

NAK = 360.0 / 27.0
UNIX_JD0 = 2440587.5  # JD of 1970-01-01T00:00:00Z
PRESS, TEMP = 1013.25, 15.0

AYANAMSAS = {"kp_old": swe.SIDM_KRISHNAMURTI, "kp_new": swe.SIDM_KRISHNAMURTI_VP291}
WIDTH = {"tithi": 12.0, "karana": 6.0, "nakshatra": NAK, "yoga": NAK}
COUNT = {"tithi": 30, "karana": 60, "nakshatra": 27, "yoga": 27}


def iso(jd):
    ms = round((jd - UNIX_JD0) * 86400000.0)
    dt = datetime.fromtimestamp(ms // 1000, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (ms % 1000)


def jd_of(year, month, day, hour=0.0):
    return swe.julday(year, month, day, hour)


def sid_lons(jd, ayanamsa):
    swe.set_sid_mode(AYANAMSAS[ayanamsa])
    flags = swe.FLG_SWIEPH | swe.FLG_SIDEREAL
    sun, rf1 = swe.calc_ut(jd, swe.SUN, flags)
    moon, rf2 = swe.calc_ut(jd, swe.MOON, flags)
    if not (rf1 & swe.FLG_SWIEPH and rf2 & swe.FLG_SWIEPH):
        sys.exit("Swiss Ephemeris fell back to Moshier: .se1 files not found")
    return sun[0] % 360.0, moon[0] % 360.0


def quantity(element, jd, ayanamsa):
    sun, moon = sid_lons(jd, ayanamsa)
    if element == "nakshatra":
        return moon
    if element == "yoga":
        return (sun + moon) % 360.0
    return (moon - sun) % 360.0


def index_at(element, jd, ayanamsa):
    return int(math.floor(quantity(element, jd, ayanamsa) / WIDTH[element])) % COUNT[element]


def boundaries(element, jd_from, jd_to, ayanamsa):
    """[(jd, index_after)] for every boundary crossing in (jd_from, jd_to]."""
    out = []
    step = 1.0 / 24.0
    t = jd_from
    prev = index_at(element, t, ayanamsa)
    while t < jd_to:
        t2 = min(t + step, jd_to)
        cur = index_at(element, t2, ayanamsa)
        if cur != prev:
            lo, hi = t, t2
            while hi - lo > 1e-9:
                mid = 0.5 * (lo + hi)
                if index_at(element, mid, ayanamsa) == prev:
                    lo = mid
                else:
                    hi = mid
            out.append((0.5 * (lo + hi), cur))
            prev = cur
        t = t2
    return out


def rise_set(jd_start, lat, lon, which, disc=0):
    res, tret = swe.rise_trans(jd_start, swe.SUN, which | disc, (lon, lat, 0.0), PRESS, TEMP)
    if res == -2:  # circumpolar: no event in the search window
        return None
    if res < 0:
        sys.exit("rise_trans failed: %r" % (res,))
    return tret[0]


def hindu_day(date, offset_h, lat, lon):
    """Sunrise / sunset / next sunrise for the civil date.  None entries = no sunrise within 24 h of local midnight."""
    y, m, d = date
    midnight = jd_of(y, m, d, 0.0) - offset_h / 24.0
    sunrise = rise_set(midnight, lat, lon, swe.CALC_RISE)
    if sunrise is not None and sunrise >= midnight + 1.0:
        sunrise = None  # SE searched past the civil day: treat as no sunrise that day
    if sunrise is None:
        return midnight, None, None, None
    sunset = rise_set(sunrise, lat, lon, swe.CALC_SET)
    nxt = rise_set(sunrise + 0.5, lat, lon, swe.CALC_RISE)
    return midnight, sunrise, sunset, nxt


def day_items(sunrise, nxt, ayanamsa):
    """Elements overlapping [sunrise, nxt): list of {index,startUtc,endUtc,startsBeforeSunrise} per element."""
    out = {}
    for el in WIDTH:
        lo, hi = sunrise - 3.0, nxt + 3.0
        b = boundaries(el, lo, hi, ayanamsa)
        # segments: (start, end, index); the first segment starts before the window (not needed exactly)
        starts = [lo] + [t for t, _ in b]
        ends = [t for t, _ in b] + [hi]
        idxs = [index_at(el, lo, ayanamsa)] + [i for _, i in b]
        items = []
        for s, e, i in zip(starts, ends, idxs):
            if e > sunrise and s < nxt:
                if s == lo or e == hi:
                    sys.exit("element %s segment reaches the search window edge" % el)
                items.append({"index": i, "startUtc": iso(s), "endUtc": iso(e), "startsBeforeSunrise": s < sunrise})
        out[el] = items
    return out


def case_record(cid, place, date, offset_h, tags):
    lat, lon = place["lat"], place["lon"]
    midnight, sunrise, sunset, nxt = hindu_day(date, offset_h, lat, lon)
    rec = {
        "id": cid,
        "place": place["name"],
        "latitude": lat,
        "longitude": lon,
        "date": "%04d-%02d-%02d" % date,
        "utcOffsetHours": offset_h,
        "tags": tags,
    }
    if sunrise is None:
        # polar: is the Sun above the horizon at local noon?
        noon = jd_of(*date, 12.0) - offset_h / 24.0
        swe.set_sid_mode(swe.SIDM_KRISHNAMURTI)
        alt = swe.azalt(noon, swe.EQU2HOR, (lon, lat, 0.0), PRESS, TEMP,
                        swe.calc_ut(noon, swe.SUN, swe.FLG_SWIEPH | swe.FLG_EQUATORIAL)[0][:3])
        rec["sunriseStatus"] = "no_sunrise_polar_day" if alt[1] > -0.8333 else "no_sunrise_polar_night"
        rec["sunriseUtc"] = rec["sunsetUtc"] = rec["nextSunriseUtc"] = None
        rec["items"] = None
        return rec
    if sunset is None or nxt is None:
        # Sunrise exists but the Sun does not set / rise again within the search: the midnight-sun onset day.
        rec["sunriseStatus"] = "ok"
        rec["sunriseUtc"] = iso(sunrise)
        rec["sunsetUtc"] = iso(sunset) if sunset else None
        rec["nextSunriseUtc"] = iso(nxt) if nxt else None
        rec["items"] = None
        rec["tags"] = rec["tags"] + ["no-sunset-or-next-sunrise"]
        return rec
    rec["sunriseStatus"] = "ok"
    rec["sunriseUtc"], rec["sunsetUtc"], rec["nextSunriseUtc"] = iso(sunrise), iso(sunset), iso(nxt)
    rec["items"] = {a: day_items(sunrise, nxt, a) for a in AYANAMSAS}
    return rec


# ---------------------------------------------------------------------------------------------------------------
PLACES = {
    "KL": {"name": "Kuala Lumpur", "lat": 3.1390, "lon": 101.6869},
    "CHENNAI": {"name": "Chennai", "lat": 13.0827, "lon": 80.2707},
    "NYC": {"name": "New York", "lat": 40.7128, "lon": -74.0060},
    "OSLO": {"name": "Oslo", "lat": 59.9139, "lon": 10.7522},
    "REYKJAVIK": {"name": "Reykjavik", "lat": 64.1466, "lon": -21.9426},
    "TROMSO": {"name": "Tromso", "lat": 69.6492, "lon": 18.9553},
    "SYDNEY": {"name": "Sydney", "lat": -33.8688, "lon": 151.2093},
}

# (case id, place key, (y, m, d), UTC offset in force at local noon, tags)
FIXED_CASES = [
    ("kl-1992-03-11", "KL", (1992, 3, 11), 8.0, ["kl-1992", "mid-latitude-low"]),  # Malaysia has been UTC+8 since 1982-01-01
    ("kl-1975-06-15", "KL", (1975, 6, 15), 7.5, ["kl-1975"]),  # UTC+7:30 until 1981-12-31
    ("kl-2026-12-07", "KL", (2026, 12, 7), 8.0, ["kl-2026"]),
    ("chennai-2026-12-07", "CHENNAI", (2026, 12, 7), 5.5, ["chennai"]),
    ("chennai-1950-06-15", "CHENNAI", (1950, 6, 15), 5.5, ["chennai"]),
    ("kl-2024-02-29", "KL", (2024, 2, 29), 8.0, ["leap-day"]),
    ("kl-2027-01-01", "KL", (2027, 1, 1), 8.0, ["new-year"]),
    ("nyc-2010-07-04", "NYC", (2010, 7, 4), -4.0, ["mid-latitude"]),
    ("nyc-2000-02-29", "NYC", (2000, 2, 29), -5.0, ["leap-day"]),
    ("nyc-2024-03-10", "NYC", (2024, 3, 10), -4.0, ["dst-change-day", "dst-start"]),
    ("nyc-2024-11-03", "NYC", (2024, 11, 3), -5.0, ["dst-change-day", "dst-end"]),
    ("oslo-2005-06-21", "OSLO", (2005, 6, 21), 2.0, ["high-latitude", "midsummer"]),
    ("oslo-2020-12-21", "OSLO", (2020, 12, 21), 1.0, ["high-latitude", "midwinter"]),
    ("oslo-2024-03-31", "OSLO", (2024, 3, 31), 2.0, ["dst-change-day", "dst-start", "high-latitude"]),
    ("reykjavik-2024-06-21", "REYKJAVIK", (2024, 6, 21), 0.0, ["high-latitude", "midsummer"]),
    ("reykjavik-2024-12-21", "REYKJAVIK", (2024, 12, 21), 0.0, ["high-latitude", "midwinter"]),
    ("sydney-2016-01-01", "SYDNEY", (2016, 1, 1), 11.0, ["southern", "new-year"]),
    ("sydney-2024-04-07", "SYDNEY", (2024, 4, 7), 10.0, ["southern", "dst-change-day", "dst-end"]),
    ("sydney-2024-10-06", "SYDNEY", (2024, 10, 6), 11.0, ["southern", "dst-change-day", "dst-start"]),
    ("tromso-2023-06-21", "TROMSO", (2023, 6, 21), 2.0, ["polar", "midsummer"]),
    ("tromso-2023-12-21", "TROMSO", (2023, 12, 21), 1.0, ["polar", "midwinter"]),
]


def scan_kl_special():
    """Find, by scanning KL (offset +8) for 2026-2030, a kshaya tithi day, a vriddhi tithi day, a Revati->Ashwini
    nakshatra wrap day and days where a boundary falls within 25 s of sunrise.  Returns case tuples."""
    place = PLACES["KL"]
    found = {}
    near = []
    prev_first_tithi = None
    d0 = (2026, 1, 1)
    base = jd_of(*d0, 0.0)
    for k in range(0, 1800):
        jd = base + k
        y, m, d, _ = swe.revjul(jd)
        date = (y, m, d)
        midnight, sr, ss, nx = hindu_day(date, 8.0, place["lat"], place["lon"])
        items = day_items(sr, nx, "kp_old")
        tith = items["tithi"]
        # vriddhi: the same tithi is current at two consecutive sunrises (this day's first item = the previous day's first)
        if prev_first_tithi is not None and tith[0]["index"] == prev_first_tithi and "vriddhi" not in found:
            found["vriddhi"] = date
        prev_first_tithi = tith[0]["index"]
        # kshaya: a tithi that begins after sunrise and ends before next sunrise (never active at a sunrise)
        if "kshaya" not in found:
            for it in tith[1:-1]:
                found["kshaya"] = date
                break
        for el in WIDTH:
            if el == "nakshatra" and "wrap" not in found:
                idx = [i["index"] for i in items[el]]
                if 26 in idx and 0 in idx:
                    found["wrap"] = date
            for i in items[el]:
                for key in ("startUtc", "endUtc"):
                    t = (datetime.strptime(i[key], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc).timestamp()
                         / 86400.0 + UNIX_JD0)
                    if abs(t - sr) * 86400.0 < 25.0 and (el, date) not in [(n[0], n[1]) for n in near]:
                        near.append((el, date, (t - sr) * 86400.0))
    cases = []
    if "kshaya" in found:
        cases.append(("kl-kshaya-tithi", "KL", found["kshaya"], 8.0, ["kshaya-tithi"]))
    if "vriddhi" in found:
        cases.append(("kl-vriddhi-tithi", "KL", found["vriddhi"], 8.0, ["vriddhi-tithi"]))
    if "wrap" in found:
        cases.append(("kl-revati-ashwini-wrap", "KL", found["wrap"], 8.0, ["nakshatra-wrap"]))
    near.sort(key=lambda n: abs(n[2]))
    for n, (el, date, dt) in enumerate(near[:3]):
        cases.append(("kl-boundary-at-sunrise-%d-%s" % (n + 1, el), "KL", date, 8.0,
                      ["boundary-at-sunrise", el, "offsetSeconds:%.3f" % dt]))
    return cases


def scan_tromso_edges():
    """First sunrise after the polar night and last sunrise before the polar day, Tromso 2024 (offsets +1 / +2)."""
    p = PLACES["TROMSO"]
    out = []
    prev = None
    for k in range(0, 366):
        jd = jd_of(2024, 1, 1, 0.0) + k
        y, m, d, _ = swe.revjul(jd)
        off = 1.0 if (m < 3 or (m == 3 and d < 31) or m >= 11 or (m == 10 and d >= 27)) else 2.0
        _, sr, _, _ = hindu_day((y, m, d), off, p["lat"], p["lon"])
        has = sr is not None
        if prev is not None and has != prev[0]:
            out.append((prev, (has, (y, m, d), off)))
        prev = (has, (y, m, d), off)
    cases = []
    for before, after in out:
        # keep the day on the "has sunrise" side of every transition
        side = after if after[0] else before
        tag = "near-polar-edge-" + ("sunrise-returns" if after[0] else "sunrise-last")
        cases.append(("tromso-%04d-%02d-%02d" % side[1], "TROMSO", side[1], side[2], ["polar", tag]))
        other = before if after[0] else after
        cases.append(("tromso-%04d-%02d-%02d" % other[1], "TROMSO", other[1], other[2], ["polar", "near-polar-edge-no-sunrise"]))
    return cases


def sweep():
    """Sunrise / sunset sweep for the rise/set tolerance: 11 places x 24 dates, plus the disc-flag probe."""
    places = [
        ("Quito", -0.18, -78.47), ("Kuala Lumpur", 3.139, 101.687), ("Chennai", 13.083, 80.271),
        ("Cairo", 30.044, 31.236), ("New York", 40.713, -74.006), ("Paris", 48.857, 2.352),
        ("Oslo", 59.914, 10.752), ("Reykjavik", 64.147, -21.943), ("Sydney", -33.869, 151.209),
        ("Punta Arenas", -53.164, -70.917), ("Tromso", 69.649, 18.955),
    ]
    dates = [(y, m, 1) for y in (2008, 2026) for m in range(1, 13)]
    rows = []
    for name, lat, lon in places:
        for (y, m, d) in dates:
            # start of search: local mean solar midnight
            start = jd_of(y, m, d, 0.0) - lon / 360.0
            rise = rise_set(start, lat, lon, swe.CALC_RISE)
            if rise is None or rise >= start + 1.0:
                rise = None
            sets = rise_set(start, lat, lon, swe.CALC_SET)
            if sets is None or sets >= start + 1.0:
                sets = None
            rows.append({"place": name, "latitude": lat, "longitude": lon, "searchFromUtc": iso(start),
                         "riseUtc": iso(rise) if rise else None, "setUtc": iso(sets) if sets else None})
    probe_start = jd_of(2026, 12, 7, 0.0) - 8.0 / 24.0
    probe = {}
    for label, disc in (("upper_limb_default", 0), ("lower_limb_BIT_DISC_BOTTOM", swe.BIT_DISC_BOTTOM),
                        ("centre_BIT_DISC_CENTER", swe.BIT_DISC_CENTER)):
        probe[label] = iso(rise_set(probe_start, 3.139, 101.6869, swe.CALC_RISE, disc))
    return rows, probe


def header(kind):
    return {
        "tool": "pyswisseph (Swiss Ephemeris), local test oracle only; never a runtime dependency",
        "swissEphemerisVersion": swe.version,
        "ephemeris": "JPL-derived Swiss Ephemeris .se1 files, FLG_SWIEPH (Moshier fallback aborts the run)",
        "command": "SE_EPHE_PATH=<dir with .se1 files> uv run --offline --with pyswisseph python -I test/fixtures/panchang-oracle.py",
        "generatedFor": "issue #145 (work package panchang-rise-set)",
        "ayanamsaModes": {"kp_old": "SIDM_KRISHNAMURTI", "kp_new": "SIDM_KRISHNAMURTI_VP291"},
        "sunriseDefinition": "swe.rise_trans CALC_RISE / CALC_SET, no disc flag (upper limb), atpress 1013.25, attemp 15, height 0",
        "kind": kind,
    }


def main():
    cases = list(FIXED_CASES)
    cases += scan_kl_special()
    cases += scan_tromso_edges()
    seen = set()
    records = []
    for cid, pk, date, off, tags in cases:
        if cid in seen:
            continue
        seen.add(cid)
        records.append(case_record(cid, PLACES[pk], date, off, tags))
    with open(os.path.join(HERE, "panchang-oracle.json"), "w") as f:
        json.dump({"_provenance": header("hindu-day element boundaries + sunrise/sunset per civil date"),
                   "cases": records}, f, indent=1)
        f.write("\n")
    rows, probe = sweep()
    with open(os.path.join(HERE, "panchang-rise-set-oracle.json"), "w") as f:
        json.dump({"_provenance": header("sunrise/sunset sweep"), "discFlagProbe": {
            "note": "Kuala Lumpur 2026-12-07 sunrise by disc flag; BIT_DISC_BOTTOM is the lower limb",
            "riseUtc": probe}, "rows": rows}, f, indent=1)
        f.write("\n")
    print("cases:", len(records), "sweep rows:", len(rows))


if __name__ == "__main__":
    main()
