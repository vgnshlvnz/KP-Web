"""Trims KP-Qt's tests/kp-golden/panchref.json to the fields test/panchang-reference.test.ts uses (#145).

PROVENANCE
  Source  : KP-Qt tests/kp-golden/panchref.json @ commit 443649f (Swiss Ephemeris sidereal Sun and Moon and the
            nakshatra / yoga / tithi / karana at the KP-Qt app's own Panchang and HoroMatch instants; generated there
            by tests/kp-golden/make_panchref.py).
  Trim    : every chart is kept; per chart only ayanamsa, chart, tropical, days, birth, to; per point only
            date, jd, sun, moon, diff, tithi, karana, nak, yoga, karana_name, edge. Values are copied unchanged.
  Command : python3 -I test/fixtures/kpqt-panchref-trim.py <path to KP-Qt>/tests/kp-golden/panchref.json
            (writes test/fixtures/kpqt-panchref-trimmed.json next to this script).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
POINT = ["date", "jd", "sun", "moon", "diff", "tithi", "karana", "nak", "yoga", "karana_name", "edge"]
CHART = ["ayanamsa", "chart", "tropical"]


def trim_point(p):
    return {k: p[k] for k in POINT if k in p}


def main():
    src = json.load(open(sys.argv[1]))
    charts = []
    for c in src["charts"]:
        t = {k: c[k] for k in CHART}
        t["days"] = [trim_point(p) for p in c["days"]]
        t["birth"] = trim_point(c["birth"])
        t["to"] = trim_point(c["to"])
        charts.append(t)
    out = {
        "_provenance": {
            "source": "KP-Qt tests/kp-golden/panchref.json @ 443649f",
            "trimmedBy": "test/fixtures/kpqt-panchref-trim.py (fields dropped, values unchanged)",
            "command": "python3 -I test/fixtures/kpqt-panchref-trim.py <KP-Qt>/tests/kp-golden/panchref.json",
            "origin": src.get("source"),
        },
        "charts": charts,
    }
    with open(os.path.join(HERE, "kpqt-panchref-trimmed.json"), "w") as f:
        json.dump(out, f, separators=(",", ":"))
        f.write("\n")


if __name__ == "__main__":
    main()
