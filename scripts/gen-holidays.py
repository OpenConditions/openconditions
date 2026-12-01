#!/usr/bin/env python3
"""Generate deterministic MIT-licensed offline public-holiday calendar data
for OpenConditions from vacanza/holidays (https://github.com/vacanza/holidays).

Usage:
  uv run --with holidays==0.85 scripts/gen-holidays.py

Outputs:
  - services/ingest/src/pipeline/holidays/calendar-data.json
  - services/ingest/src/pipeline/holidays/NOTICE
"""

from __future__ import annotations

import hashlib
import inspect
import json
import pathlib
import re
import sys
from importlib import metadata

import holidays
from holidays import constants as hconst

ROOT = pathlib.Path(__file__).resolve().parent.parent
FEEDS_DIR = ROOT / "feeds"
OUT_DIR = ROOT / "services" / "ingest" / "src" / "pipeline" / "holidays"
OUT_JSON = OUT_DIR / "calendar-data.json"
OUT_NOTICE = OUT_DIR / "NOTICE"

START_YEAR = 2024
END_YEAR = 2035
# Generate boundary years so observed Dec 31 / Jan 1 shifts are never clipped.
GEN_YEARS = list(range(START_YEAR - 1, END_YEAR + 2))

# Federal / devolved countries where subdivision calendars materially alter traffic.
SUBDIVISION_COUNTRIES = {"AU", "CA", "CH", "DE", "ES", "GB", "US"}

# Jurisdiction-specific traffic holiday category overrides.
# Hong Kong's statutory-only PUBLIC category omits general holidays like Good Friday
# before 2028; PUBLIC + OPTIONAL matches gazetted Hong Kong general holidays.
CATEGORY_OVERRIDES: dict[str, tuple[str, ...]] = {
    "HK": (hconst.PUBLIC, hconst.OPTIONAL),
}


def discover_feed_countries() -> list[str]:
    countries: set[str] = set()
    for path in sorted(FEEDS_DIR.rglob("*.jsonc")):
        m = re.fullmatch(r"([a-z]{2})\.jsonc", path.name, re.IGNORECASE)
        if not m:
            continue
        code = m.group(1).upper()
        if code == "EU":
            continue
        countries.add(code)
    return sorted(countries)


def build_dates(country: str, subdiv: str | None) -> list[str]:
    categories = CATEGORY_OVERRIDES.get(country, (hconst.PUBLIC,))
    cal = holidays.country_holidays(
        country,
        subdiv=subdiv,
        years=GEN_YEARS,
        observed=True,
        categories=categories,
    )
    dates = sorted(
        d.isoformat()
        for d in cal.keys()
        if START_YEAR <= d.year <= END_YEAR
    )
    return dates


def extract_mit_notice(version: str) -> str:
    dist = metadata.distribution("holidays")
    license_text = ""
    for candidate in ("LICENSE", "LICENSE.txt", "licenses/LICENSE"):
        try:
            content = dist.read_text(candidate)
            if content:
                license_text = content.strip()
                break
        except Exception:
            pass
    if not license_text:
        pkg_dir = pathlib.Path(inspect.getfile(holidays)).resolve().parent
        for parent in (pkg_dir, pkg_dir.parent):
            lic = parent / "LICENSE"
            if lic.is_file():
                license_text = lic.read_text("utf-8").strip()
                break
    if not license_text:
        license_text = (
            "MIT License\n\n"
            "Copyright (c) 2017-2026 vacanza/holidays contributors\n\n"
            "Permission is hereby granted, free of charge, to any person obtaining a copy\n"
            "of this software and associated documentation files (the \"Software\"), to deal\n"
            "in the Software without restriction, including without limitation the rights\n"
            "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell\n"
            "copies of the Software, and to permit persons to whom the Software is\n"
            "furnished to do so, subject to the following conditions:\n\n"
            "The above copyright notice and this permission notice shall be included in all\n"
            "copies or substantial portions of the Software.\n\n"
            "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\n"
            "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\n"
            "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n"
            "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\n"
            "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\n"
            "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\n"
            "SOFTWARE."
        )
    return (
        f"Public holiday calendar data in calendar-data.json was generated from\n"
        f"vacanza/holidays ({version}, https://github.com/vacanza/holidays).\n\n"
        f"{license_text}\n"
    )


def main() -> int:
    version = metadata.version("holidays")
    countries = discover_feed_countries()
    supported = holidays.list_supported_countries(include_aliases=False)

    calendars: dict[str, list[str]] = {}
    missing: list[str] = []

    for country in countries:
        if country not in supported:
            missing.append(country)
            continue
        calendars[country] = build_dates(country, None)
        if country in SUBDIVISION_COUNTRIES:
            subdivs = sorted(supported[country])
            for subdiv in subdivs:
                key = f"{country}-{subdiv}"
                calendars[key] = build_dates(country, subdiv)

    if missing:
        print(f"Warning: countries not in vacanza/holidays: {', '.join(missing)}", file=sys.stderr)

    ordered_calendars = {k: calendars[k] for k in sorted(calendars)}
    canonical_payload = json.dumps(
        {
            "yearRange": [START_YEAR, END_YEAR],
            "calendars": ordered_calendars,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    input_hash = hashlib.sha256(canonical_payload).hexdigest()

    output = {
        "upstream": "vacanza/holidays",
        "upstreamVersion": version,
        "license": "MIT",
        "observed": True,
        "yearRange": [START_YEAR, END_YEAR],
        "categoryOverrides": {k: list(v) for k, v in sorted(CATEGORY_OVERRIDES.items())},
        "dataHash": input_hash,
        "calendars": ordered_calendars,
    }

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    OUT_NOTICE.write_text(extract_mit_notice(version), encoding="utf-8")
    print(
        f"Generated {len(ordered_calendars)} calendars ({START_YEAR}-{END_YEAR}) "
        f"from vacanza/holidays {version} -> {OUT_JSON.relative_to(ROOT)} "
        f"({OUT_JSON.stat().st_size:,} bytes)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
