# Polish kilometre references and Dutch VILD

The original TraFFxml comparison dates from 15 October 2026. The Dutch review was updated on 29 December 2026. Both decisions depend on the identity, redistribution rights and precision of the source data.

## Decision

- **Poland:** preserve GDDKiA's road reference, starting kilometre and reported
  affected length. Geographic recovery remains unproven; do not manufacture a
  line or an ending kilometre from these fields.
- For the **Netherlands**, use the official VILD 6.13.A or 6.14.A point distribution named in each reference. Prefer supplied geometry. Only Method2 points without offsets or secondary locations qualify for the fallback. Mark them `low_res` and preserve the table provenance.
- Coarse locations cannot create routing spans or enter segment-condition publication. GeoJSON retains their canonical location metadata. For current XML support, see the [VILD point fallback](tmc-location-tables.md#dutch-vild-point-fallback).

## Poland: evidence and limits

The [official open-data catalogue](https://api.dane.gov.pl/1.4/datasets/2752)
licenses the traffic data CC0. Resource 38739 links the
[existing GDDKiA XML feed](https://www.archiwum.gddkia.gov.pl/dane/zima_html/utrdane.xml).
A captured publication generated at `2026-10-15T20:38:02+0200` contained:

| Observation                         | Records |
| ----------------------------------- | ------: |
| All records                         |     512 |
| Valid supplied coordinate pairs     |     484 |
| Missing coordinate pairs            |      28 |
| Finite, nonnegative `km` and `dl`   |     512 |
| Positive reported length            |     473 |
| Zero reported length                |      39 |
| Road references containing suffixes |      96 |

Capture SHA-256:
`2894033bb49d799e43ac1e2f04901850edf50f99c83ecc4ada005d61f3391f58`.
These are one publication's observations, not ongoing coverage guarantees.

The adapter preserves the full road reference, including suffixes, in
`location.linear`: `system: kilometre_post`, `authority: GDDKiA`, `from` in
kilometres, and optional `reportedLengthM` in metres. Both dot and comma decimal
notation are accepted; blank, negative, non-finite and malformed values are
refused. Zero remains meaningful. Existing supplied points and source IDs stay
unchanged. `reportedLengthM` is a reported distance, not a coordinate or an
assertion that `to = from + length`.

TraFF's historical milestone table is derived from February 2023 OpenStreetMap
and its implementation is GPL-3.0. Reusing that code is unnecessary, and its
milestone coverage does not establish calibration or accuracy. In a historical
lookup, 475/512 nominal endpoint pairs were available, including 14/28 records
without coordinates; those are lookup counts, **not validated recovered
stretches**. OSM's ODbL obligations would also need a separate distribution
review for a derived milestone database.

An apparently independent GUGiK kilometre service is also OSM-backed, according
to [its official service manual, section 11.1](https://www.geoportal.gov.pl/wp-media/2023/10/PodstawoweUslugiDanychPrzestrzennychDlaSystemowInformatycznychPanstw-ver.-1.12.pdf).
It cannot validate an OSM-derived resolver independently. Fresh Overpass attempts
failed, so no current OSM coverage or accuracy claim is made.

**Gate for geographic recovery:** obtain a dated road-manager calibration or
independent surveyed reference, including road sections, resets and suffix
semantics; establish redistribution rights; then evaluate held-out records with
independent geometry, endpoint error and wrong-road/carriageway rates. Until
then the demonstrated geographic gain is zero. Preserved metadata makes that
future work possible without guessing now.

## Netherlands: exact namespace and active edition

[NDW](https://docs.ndw.nu/en/producten/vild/) activated 6.13.A on 22 October 2025 and 6.14.A on 4 November 2026. The NDW `actueel_beeld.xml` published at `2026-12-29T18:58:00.000768054Z` still contained 287 references to `8 / 6.13 / A` alongside 123 to `8 / 6.14 / A`. The importer pins both archives.

The [Dutch location-reference profile](https://mogin.nl/publicaties/Verkeersinformatie/Locatiereferentie/vigerend/index.html) puts the release and version in the table number and the subversion in a separate field. The reader matches country `8`, table `6.13` or `6.14` and version `A` literally after trimming whitespace. It keeps VILD separate from Dutch RDS-TMC/LCL, ignores TraFF's synthetic country `39` / table `613` convention and never uses road names to match across editions. Canonical TMC metadata retains integer table `6` and the full version, such as `6.14.A`. The separate `location.locationTable` identifies `VILD` and the same edition.

The [dataset-specific government catalogue entry](https://data.overheid.nl/dataset/ada74229-474e-4469-adc8-1ad87ef38c36)
identifies Rijkswaterstaat and CC0; the
[general VILD entry](https://data.overheid.nl/dataset/11626-verkeersinformatie-locatie-database)
also identifies public-domain reuse. This is the official distribution's grant,
independent of historical TraFF copies or licences.

The catalogue entry still describes 6.13.A. For 6.14.A the evidence is [NDW's open data terms](https://docs.ndw.nu/algemeen/data-gebruiksvoorwaarden/), dated 23 October 2026, which place everything NDW offers as open data under CC0 1.0 unless a dataset states otherwise. NDW distributes the archive from its open data portal, and neither the VILD page nor the archive states other terms.

| Edition | Pinned source                            | Archive SHA-256                                                    | Points | Lines | Areas |
| ------- | ---------------------------------------- | ------------------------------------------------------------------ | -----: | ----: | ----: |
| 6.13.A  | <https://opendata.ndw.nu/VILD6.13.A.zip> | `d95f14076fb7eb91822944236ba2e68d96a2f59cb533d891580bce6d140a7f95` |  9,844 | 1,662 |   432 |
| 6.14.A  | <https://opendata.ndw.nu/VILD6.14.A.zip> | `41e0bb9c71dc85f3e855df8976ade33a0d9619578990762240af242f78fb7f43` |  9,862 | 1,666 |   432 |

The main DBF holds these rows and one version header. It contains no coordinates. The importer joins the main `LOC_NR` to `WGS84/vild_point.dbf`, whose rows correspond by position to the point SHP. It checks the archive hash, version header, WGS84/EPSG:4326 projection, dimensions, record alignment, duplicate or missing joins and coordinate ranges. Each snapshot contains every point sorted by code, including border roads outside the Netherlands. The resolver does not interpolate or use lines or areas.

Compared with 6.13.A, edition 6.14.A drops 70 point codes, adds 88 and changes the coordinates of 56. Code 1507 on the A10 moves by about 1.3 km. This is why a code is never looked up in an edition the reference does not name.

Reproduce with Node, the repository's pnpm dependencies and `unzip` installed:

```sh
pnpm exec tsx scripts/gen-vild-table.ts --edition 6.14.A --archive /path/to/VILD6.14.A.zip --out /tmp/vild-nl.json
cmp /tmp/vild-nl.json packages/roads/src/tmc/snapshots/vild-nl-6.14.A.json
```

Use `--edition 6.13.A` with its own archive for the older table. Omit `--archive` to download the pinned URL. A different archive hash fails before extraction. Review identity, activation date, licensing and accuracy for each new release before regeneration and testing.

## Measured gain and precision

The NDW `actueel_beeld.xml` capture published at
`2026-10-15T18:46:00.002131626Z` contained 1,235 records: 1,002 with GML, 224
with explicit points and **nine without geometry**. Its 737 references across
696 records all named `8 / 6.13 / A`. The nine missing-geometry records used
Method2 points without offsets and resolved to four codes:

|  Code | Road | Longitude |   Latitude |
| ----: | ---- | --------: | ---------: |
| 22370 | N2   | 5.7172270 | 50.8408564 |
| 16751 | N57  | 3.8071889 | 51.7063211 |
|  8162 | N200 | 4.7405132 | 52.3863390 |
| 17118 | N61  | 3.8087033 | 51.2960652 |

Full capture SHA-256:
`24bdefdfeebcf17ab4ba62ae14d3ad59e7114fd9c0317d0512e211a03e2463ff`.
The nine original records are retained in
`packages/roads/src/__tests__/fixtures/vild/ndw-method2-points.xml`; their source
IDs and publication time are preserved. The regression test resolves all nine
and verifies their canonical precision and table provenance. The older full
NDW golden fixture independently gains 11 parsed records and one assembled
situation; these are different publications and must not be added together.

A separate comparison against publisher-supplied points comprised only 15
records / 10 distinct codes: median separation **289.64 m**, maximum
**3,372.48 m**. The source pairs are retained alongside the XML fixture in
`publisher-point-comparison.json`. This small diagnostic corpus demonstrates that a VILD coded
point is unsuitable as an exact closure point. It does not validate closure
extent or carriageway. All 453 linear references in the live capture already
had geometry, so enabling coarse line reconstruction had no demonstrated
incremental value.

In the 29 December 2026 publication, six of 427 records had no geometry. All six used Method2 points without offsets. Five named 6.13.A and one, `NLRWS_0005610953_1`, named 6.14.A. Its code 21807 on the N15 lies at longitude 4.0407425, latitude 51.9274205. The fixture `packages/roads/src/__tests__/fixtures/vild/ndw-mixed-editions.xml` retains its situation and one that names 6.13.A. The uncompressed publication's SHA-256 is `8a5144b521f13b774558554cac44de47a0f0ea1e9f65fafc2b9ac94252d5820b`.

The reader accepted all 427 records with both tables and 422 with 6.14.A alone. One lane restriction disappeared and a second situation retained a detour but lost both closures. The five 6.13.A records use two codes whose coordinates happen to agree across the editions. Other references in the same feed include codes that moved or disappeared, but those records supply geometry. Before retiring a table, check recent publications for records that still need it and compare the resulting situations and effects.

Offset-bearing references, secondary locations, Method4 forms, unknown codes,
missing editions and other namespaces remain unresolved. Even empty or
malformed offset/secondary elements prevent the point fallback. Grouped DATEX
records preserve each member's full location context, including uncertainty,
road references, direction and table provenance, even at identical coordinates.

The binder rejects non-exact effective locations, removes stale spans after a
precision change, and hashes precision along with geometry and road/direction
inputs. Publication also checks effective precision, so a stale historical exact
binding cannot leak coarse data into routing before rebind. Exact effect
locations can override a coarse parent and bind independently. Legacy locations
without a precision field retain their previous exact behavior.

## Further work

1. Acquire and independently validate Polish calibration before enabling
   kilometre-to-geometry recovery.
2. Review new VILD editions around activation and keep the editions NDW reports still need.
3. Consider additional VILD reference forms only after measuring unlocated
   records that need them and validating offset, direction and topology rules.
4. Keep coarse observations visible in map/debugging output while requiring
   precise evidence for navigation restrictions and XML interchange.
