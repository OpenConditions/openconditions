---
title: Read a CIFS closure and incident feed
sidebar_label: CIFS
description: Download CIFS v2 as XML or JSON, check why a closure was omitted and understand how OpenConditions reads partner feeds.
---

# Read a CIFS closure and incident feed

Use `GET /cifs.json` or `GET /cifs.xml` for a public snapshot in the Closure and Incident Feed Specification (CIFS) v2 format. Both apply the same rules. This example checks the area around Helsinki on [a local instance](getting-started.md).

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/cifs.json?bbox=24,60,25,61" |
  jq '{timestamp, count: (.incidents | length), first: .incidents[0]}'
curl -fsS -D cifs.headers -o cifs.xml "$base/cifs.xml?bbox=24,60,25,61"
```

An empty `incidents` array or `<incidents>` element is valid. Each request reads its own snapshot, so the results can change between calls. A valid operator token still returns only public incidents. Retain the [matching JSON credits](licensing.md#traffic-exports) alongside `X-Data-License`.

## Select a snapshot

Use the [situation filters](api.md#get-road-events) for area, source, classification or severity. Set `at` to evaluate a particular instant and `horizonDays` to limit future starts. `dedupe=1` [combines compatible reports](situation-deduplication.md) across the entire selection.

Each response is one feed. `cursor`, `limit`, `simplify`, `from` and `to` return HTTP 400. Above 20,000 candidate situations or 32 MiB of serialized UTF-8 output, the server returns HTTP 413 with a JSON error and `Cache-Control: no-store`. Reduce the bounding box or narrow the source or time filters. The candidate limit applies before final licence and format checks.

## Why a closure can be missing

An absent incident does not establish that the road is open. Compare `/situations` with the same filters. For a captured input, use the [feed inspector](feed-inspection.md) to identify omitted fields, incidents and whole situations.

Records [received from a peer](api.md#records-from-peers) are never in this feed, because no instance vouches for using its data in live routing at another. Use the feed of the instance that collects the source.

Check three requirements for `ROAD_CLOSED`.

- A complete, mandatory closure for all vehicles across a road, carriageway, ramp, bridge or tunnel. A closure classification alone or a lane restriction, even `all_lanes_closed`, cannot produce it.
- An explicit start and an active or scheduled effect. A requested or rejected scheduled action does not qualify. If the end is missing, OpenConditions omits `endtime`. [Waze documents a default of 14 days after the start](https://developers.google.com/waze/data-feed/cifs-specification).
- A line with positive length up to 20 km. The exporter rounds coordinates to six decimals before checking distances and distinct vertices. It rejects lines that collapse to one point or loop back to the start.

All incidents need a street name or road reference of at least two Unicode code points and an ID of at least three. The exporter cleans text for XML 1.0, supplies a fallback description when needed and keeps incident IDs unique across the feed. A qualifying `cifs:parent_event` ID appears as `parent_event`. Times use UTC to whole seconds within years 0001 to 9999.

### Geometry and direction

`polyline` uses latitude and longitude pairs. A line with absent direction or explicit `both` exports as `BOTH_DIRECTIONS`. A direction relative to the geometry exports as `ONE_DIRECTION`, reversing the vertices for negative direction. Compass directions, bearings, Alert-C directions and explicit unknowns cannot establish travel order here.

A point can represent an accident, hazard, traffic jam or police alert only with explicit evidence for both directions. The exporter never turns a point into a closure line.

### Timing and lanes

The exporter separates effects by location, direction and effective validity. It withholds situations with uncertain locations, incomplete restriction evidence, vehicle-specific rules, unknown or terminal overall status or suspended timing.

A recurring `schedule` needs daily or weekly windows in the location's time zone, aligned to whole minutes within one day. The duration must agree with the end time if both are present. Exceptions, month or month-day filters, occurrence counts, narrower date bounds and windows across daylight-saving transitions prevent export.

Only one-way incidents with a partial closure can carry `lanes`. The list must cover consecutive general traffic lanes from 1, with both open and closed lanes, consistent totals and compatible impact. Partial counts cannot establish a roadside. Conflicting lane reports in overlapping windows at the same place and direction can withhold the affected incidents, including when one report says all lanes are open.

## Inbound parsing and snapshot authority

When [adding a source](adding-feeds.md), use `format: "cifs"` for XML with an `<incidents>` root or JSON with an `incidents` array. JSON entries may be flat or wrapped in `incident`. Legacy nested `location` fields must agree with flat fields.

By default, absence from a later poll does not withdraw a record. Records have a bounded expiry. A successful HTTP 304 reuses the saved payload and renews freshness. Invalid roots, error responses, conflicting duplicate IDs and invalid type and subtype combinations fail the poll without withdrawing earlier records. Declare a [complete snapshot](adding-feeds.md#updates-and-withdrawals) only after verifying how the provider withdraws incidents.

- A closure keeps its cause, such as construction, and adds a closure effect. Construction alone is a works alert. A missing closure start, invalid time bounds or an ambiguous schedule leaves timing unknown. An invalid closure geometry leaves partial evidence outside [routing](routing.md).
- On an **incoming** line, omitted direction means travel in coordinate order, as does `ONE_DIRECTION`. A one-way point has no travel axis and remains unplaced. The parser normalizes zero-based lane ordering, counts only `LANE` entries and flags contradictions with `lane_impact`. Partial evidence cannot close all lanes.
- The reported source becomes `provenance.informationSource`. Attribution still comes from the catalogue. External IDs preserve the incident and its parent event.

### Schema and crosswalk

The [CIFS mapping](https://github.com/OpenConditions/openconditions/blob/main/packages/model-roads/src/crosswalk/cifs.ts) accepts `HAZARD_ON_ROAD_EMERGENCY_VEHICLE` and `POLICE_WITH_MOBILE_CAMERA` on input only. `CHIT_CHAT` produces no road condition. The exporter writes construction as `HAZARD` with `HAZARD_ON_ROAD_CONSTRUCTION`.

The [XML validation tests](https://github.com/OpenConditions/openconditions/blob/main/packages/publishers/src/__tests__/situation-cifs-schema.test.ts) use the [checksum-pinned official schema](https://github.com/OpenConditions/openconditions/blob/main/packages/conformance/src/standards/cifs-v2.ts). Test the exported incidents with the receiving application before relying on its interpretation.
