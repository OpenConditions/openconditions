---
title: Interpret SEVAS truck restrictions
description: Read road segment limits in North Rhine-Westphalia and distinguish usable effects from partial source evidence.
---

# Interpret SEVAS truck restrictions

[Select](feeds.md#select-feeds-to-poll) `de-nw-sevas-conditions` to read the SEVAS road segment layer for North Rhine-Westphalia. It needs no credentials or routing service. Query `/situations?source=de-nw-sevas-conditions&limit=1` to see a segment. Each `segment_id` has its own situation, even when several share a restriction ID.

## Meaning and limits

| Source sign         | Effect                                                                  | Limits of the mapping                                                                      |
| ------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 265, maximum height | `dimension_limit` in metres                                             | Can be complete when all supplementary conditions are represented.                         |
| 262, actual mass    | `dimension_limit` on `laden_weight` in kilograms                        | Partial. A single mass loses the distinction between individual vehicles in a combination. |
| 253, truck access   | Prohibition above 3,500 kg permitted gross mass or the stated threshold | Partial. The vehicle selector cannot fully describe tractors and combinations.             |

**An API record alone cannot tell you whether a route is suitable.** OpenConditions keeps partial and unsupported effects readable but blocks them from routing. A complete height restriction still requires a [graph binding](graph-binding.md) and a consumer that supports vehicle dimension limits.

Check `normalization` and `issues` on each effect. Invalid numeric limits produce unsupported effects. Local-access and delivery exceptions use `local_access` and `delivery` selectors. Missing flags or unrecognized supplementary signs can make an otherwise valid limit partial.

Schedules use `Europe/Berlin`. Ordinary daily or weekday daytime intervals can be represented. Working-day or holiday groups, selected weekdays without clock times, overnight intervals, intervals crossing the daylight saving transition hour and conflicting or incomplete schedules remain partial.

The geometry follows source order. `fahrtri` describes travel relative to that order. The parser converts GML latitude and longitude to GeoJSON longitude and latitude. Publisher OpenStreetMap IDs and versions do not establish a match to the current graph.

## Acquisition and withdrawal

The feed requests one complete WFS document every six hours and allows 48 hours of retrieval freshness. The publisher's timestamp lacks a time zone. OpenConditions leaves `sourceUpdatedAt` unset. An accepted HTTP 304 can renew retrieval expiry.

If updates stop, check the 120-second endpoint timeout and the poll budget of 128 MiB and 180 seconds. The parser requires matching totals and at most 100,000 members without a continuation link. Truncation, conflicting segment identities and failed downloads preserve the previous publication. A segment skipped for unusable geometry keeps its previous record.

An accepted complete snapshot can withdraw missing segments, including all segments if the snapshot is empty.

## Rights and source evidence

The [Open.NRW distribution](https://open.nrw/dataset/sevas___daten_zur_navigation_von_lkw_ab_3_5_tonnen_1580828998) lists `DL-DE-ZERO-2.0` for the WFS. The credit is `NRW.Mobidrom / SEVAS`. See the [SEVAS fields](https://sevas.nrw.de/hilfe/export/daten-format/restriktionen), [StVO Annex 2](https://www.gesetze-im-internet.de/stvo_2013/anlage_2.html) and [fixture manifest](https://github.com/OpenConditions/openconditions/blob/main/packages/roads/src/__tests__/fixtures/sevas/manifest.json) for the source definitions and sample provenance.
