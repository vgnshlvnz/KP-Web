#!/usr/bin/env python3
"""Slices KP-Qt's ruling-planet golden fixtures into the slim files in this folder.

Package rulings-motion-live (#147), tracking issue #143.

Source: KP-Qt @443649f, tests/kp-golden/{rulingref.json, ruling_boundary.json, daylordref.json}
(read-only; KP-Qt is the behavioural spec, these files are only data).
Run (stdlib only, no dependencies):

    python3 -I test/fixtures/kpqt-ruling-slice.py /home/y2kpoochi/projects/KP-Qt/tests/kp-golden

Writes, next to this script:
    kpqt-ruling-kl-1992-sweep.json    rulingref.json rows id kl-1992-03-11-HHMM     (1440, columnar)
    kpqt-ruling-syd-2005-sweep.json   rulingref.json rows id syd-2005-06-03-HHMM    (1440, columnar)
    kpqt-ruling-boundary.json         ruling_boundary.json cases, 74 of 111 (columnar-free: one object per case)
    kpqt-ruling-daylord.json          daylordref.json rows                            (174, columnar)

What is kept and what is dropped (and why):
  * Lagna and Moon only: longitude, sign/star/sub/sub-sub lord, and for ruling_boundary the distance to each
    level's nearest edge. The KP-Qt ruling LIST (`unique`, `core_five`, `node_agents`, `ruling_planets`) is
    dropped: it is KP-Qt's own membership (Asc-sub and Moon-sub added, node agents), which is the owner's
    decision #23/#24, not a reference value.
  * Sun/Rahu/Ketu and the 5th Moon level (`moon_subsubsub_lord`) are dropped: the motion API does not track them.
  * ruling_boundary: all 37 `KP Straight Line (Adjusted)` cases are dropped. The generator evaluates KP-Qt's
    15 April formula, not the owner's final KPSTLA (#29).
  * rulingfine.json is NOT sliced. It holds the reference lords at KP-Qt's own app longitudes (no
    longitudes stored), so it is not an independent value for KP-Web longitudes; its lists are KP-Qt's #23/#24 reading.
  * Lord codes stay as in the source (Su Mo Ma Me Ju Ve Sa Ra Ke); a four-lord string is sign,star,sub,sub-sub.
"""
import json
import os
import sys

SOURCE_COMMIT = "443649f"


def lords4(row, body):
    return "".join(row[f"{body}_{lv}_lord"] for lv in ("sign", "star", "sub", "subsub"))


def write(path, doc):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"))
        fh.write("\n")
    print(f"{os.path.basename(path)}: {os.path.getsize(path)} bytes")


def sweep(rows, prefix, out, how):
    sel = [r for r in rows if r["id"].startswith(prefix)]
    assert len(sel) == 1440 and all(not r["skip"] for r in sel), prefix
    first = sel[0]
    for k in ("tz_hours", "lat", "lon", "ayanamsa", "node", "date"):
        assert all(r[k] == first[k] for r in sel), k
    write(out, {
        "_provenance": {
            "source": f"KP-Qt @{SOURCE_COMMIT} tests/kp-golden/rulingref.json (reference: pyswisseph via kp_core.ruling_planets, "
                      "see tests/kp-golden/make_rulingref.py), rows whose id starts with " + prefix,
            "sliced_by": "test/fixtures/kpqt-ruling-slice.py (" + how + ")",
            "columns": "minute-of-day order, 1440 rows. jd_ut: fixture's own instant (use this, not date/time/tz_hours). "
                       "asc/moon: four lord codes sign,star,sub,sub-sub. day_lord: KP-Qt Vedic day lord, disc-centre sunrise.",
            "dropped": "Sun, Rahu, Ketu, moon_subsubsub_lord, core_five, unique, node_agents (KP-Qt ruling-list membership, #23/#24)",
        },
        "meta": {
            "date": first["date"], "lat": first["lat"], "lon": first["lon"],
            "tz_hours_as_in_fixture": first["tz_hours"], "ayanamsa_as_in_fixture": first["ayanamsa"],
            "node": first["node"],
        },
        "id": [r["id"] for r in sel],
        "jd_ut": [r["jd_ut"] for r in sel],
        "asc_lon": [r["asc_lon"] for r in sel],
        "moon_lon": [r["moon_lon"] for r in sel],
        "asc": [lords4(r, "asc") for r in sel],
        "moon": [lords4(r, "moon") for r in sel],
        "day_lord": [r["day_lord"] for r in sel],
    })


def boundary(doc, out):
    keep = [c for c in doc["cases"] if c["ayanamsa"] != "KP Straight Line (Adjusted)"]
    dropped = len(doc["cases"]) - len(keep)
    assert dropped == 37 and len(keep) == 74, (dropped, len(keep))
    cases = []
    for c in keep:
        cases.append({
            "id": c["id"], "date": c["date"], "time": c["time"], "tz_hours": c["tz_hours"],
            "lat": c["lat"], "lon": c["lon"], "location": c["location"], "ayanamsa": c["ayanamsa"],
            "boundary": c["boundary"], "day": c["day"], "day_lord": c["day_lord"],
            "rows": {b: c["rows"][b] for b in ("Lagna", "Moon")},
        })
    write(out, {
        "_provenance": {
            "source": f"KP-Qt @{SOURCE_COMMIT} tests/kp-golden/ruling_boundary.json (generator {doc['generator']} v{doc['generator_version']}, "
                      f"{doc['ephemeris']}; sidereal = Swiss apparent tropical minus the named KP ayanamsa, nutation left inside the apparent longitude)",
            "sliced_by": "test/fixtures/kpqt-ruling-slice.py (drops all 37 'KP Straight Line (Adjusted)' cases, keeps Lagna and Moon rows, "
                         "drops Sun/Rahu/Ketu, the ruling list and moon_star)",
            "position_tolerance_arcsec_in_source": doc["position_tolerance_arcsec"],
            "ambiguous_sunrise_seconds_in_source": doc["ambiguous_sunrise_seconds"],
            "edges_arcsec": "distance from the body's longitude to the NEAREST edge of each level, either side",
            "lords": "full planet names as in the source",
        },
        "case_count": len(cases),
        "cases": cases,
    })


def daylord(rows, out):
    write(out, {
        "_provenance": {
            "source": f"KP-Qt @{SOURCE_COMMIT} tests/kp-golden/daylordref.json (make_daylordref.py: pyswisseph disc-centre sunrise, 1013.25 mbar 10 C)",
            "sliced_by": "test/fixtures/kpqt-ruling-slice.py (all 174 rows, columnar)",
            "columns": "day_lord: Vedic (most recent sunrise's weekday); civil_day_lord: civil weekday of the local date (KP-Qt's other rule); "
                       "sunrise_jd_ut: disc-centre sunrise used for day_lord, null where the Sun does not rise (Tromso); "
                       "polar_failed: the source's chart() failed there (Placidus undefined), day logic only",
        },
        "id": [r["id"] for r in rows],
        "jd_ut": [r["jd_ut"] for r in rows],
        "lat": [r["lat"] for r in rows],
        "lon": [r["lon"] for r in rows],
        "tz_hours_as_in_fixture": [r["tz_hours"] for r in rows],
        "local": [r["date"] + " " + r["time"] for r in rows],
        "day_lord": [r["day_lord"] for r in rows],
        "civil_day_lord": [r["civil_day_lord"] for r in rows],
        "sunrise_jd_ut": [r["sunrise_jd_ut"] for r in rows],
        "polar_failed": ["chart() failed" in r["source"] for r in rows],
    })


def main():
    src = sys.argv[1]
    here = os.path.dirname(os.path.abspath(__file__))
    ref = json.load(open(os.path.join(src, "rulingref.json"), encoding="utf-8"))["rows"]
    sweep(ref, "kl-1992-03-11-", os.path.join(here, "kpqt-ruling-kl-1992-sweep.json"), "KL, ayanamsa 'kp' = SE_SIDM_KRISHNAMURTI")
    sweep(ref, "syd-2005-06-03-", os.path.join(here, "kpqt-ruling-syd-2005-sweep.json"), "Sydney, ayanamsa 'lahiri'")
    boundary(json.load(open(os.path.join(src, "ruling_boundary.json"), encoding="utf-8")),
             os.path.join(here, "kpqt-ruling-boundary.json"))
    daylord(json.load(open(os.path.join(src, "daylordref.json"), encoding="utf-8"))["rows"],
            os.path.join(here, "kpqt-ruling-daylord.json"))


if __name__ == "__main__":
    main()
