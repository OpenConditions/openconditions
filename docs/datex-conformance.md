---
title: Read a DATEX II situation publication
sidebar_label: DATEX II
description: Fetch every page of public situations, read management records and check the limits of DATEX II v3.7 schema validation.
---

# Read a DATEX II situation publication

`GET /datex2/situations.xml` returns public situations in a DATEX II v3.7 `SituationPublication` inside an Exchange 2020.1 `messageContainer`. This general export uses the base schemas. **It does not conform to a Safety-Related Traffic Information (SRTI) profile.** Check [the validation scope](#what-is-validated) before using it for a National Access Point (NAP).

## Download every page

For example, fetch a small page of Finnish road events from [a local instance](getting-started.md). Choose a [source](feeds.md) available on your server.

```bash
base=http://127.0.0.1:4100
curl -fsS -D datex.headers -o situations.xml \
  "$base/datex2/situations.xml?source=fi-digitraffic-events&limit=2"
cat datex.headers
```

Read the XML in `situations.xml`. If the headers contain `Link: <…>; rel="next"`, request the supplied path and query on the same server. If your proxy strips a path prefix before forwarding, add it back when you request the next page. Continue until the link is absent. A page may contain fewer situations than requested, even zero, because format checks happen after paging.

Use the [situation filters](api.md#get-road-events) and a `limit` from 1 to 5,000 (default 500). For a long download, pass the same `at` on every request to evaluate validity at a fixed instant. The underlying records can still change between pages. [Deduplication](situation-deduplication.md) applies within one page only and is disabled by `simplify`.

A valid operator token still returns the public view. Preserve each page's `X-Data-License` and [matching JSON credits](licensing.md#traffic-exports). The publication creator is `OpenConditions` with country `zz` for a multi-country feed. Use the source credits to identify the original publishers.

## What the export contains

Each `sit:situation` carries the OpenConditions situation ID. Read **all** its `sit:situationRecord` elements. A roadworks situation can have a works record, a lane closure and a speed limit with different locations and times.

- The leading record describes the event or, when no such record exists, the first exportable effect. It can carry severity and the first listed cause if the exporter can map it. A description needs a headline. Additional comments need both fields. Internal and operator comments stay private.
- A matching effect at the same place can share the event record. Further effects have independent records. The exporter keeps an available source record ID where possible. It uses the situation ID for the main record or a derived ID such as `<situation ID>#<effect ID>` for an additional record. Each record's `version` is the situation revision.
- Every record states probability and can name the informant. `unlikely` uses the extension value `improbable`. Unstated probability and unknown management compliance use the extension value `unknown`. Read `operatorActionStatus` and validity before treating a measure as active.
- Plain links to other situations use `relatedSituation`. Typed links such as a detour for another event can lose that relationship. A diversion can carry its description and a line as `alternativeRoute`.

The publication language follows exported headlines and road names, with `mul` for multiple languages and `und` if none are available. Each headline retains its language. A road carries only its first name as plain text. XML 1.0 cannot represent some characters, which the exporter replaces with U+FFFD.

## Interpret restrictions

For a ramp closure, look for `doNotUseEntry` or `doNotUseExit` on a `ReroutingManagement` record. The exporter omits the closure when it cannot distinguish an entry from an exit, including a connector between two highways.

### Timing and delays

An effect uses its own validity, then its phase's, then the situation's. If the start is absent, `overallStartTime` uses the record version time. That can be the source update or retrieval time. Suspended timing is preserved. Unknown, ended or cancelled overall status withholds the situation. Individual effects that have ended or have unknown timing are omitted.

The exporter can represent individual periods, some open-ended periods, daily or weekly recurrences and exceptions through `validPeriod` and `exceptionPeriod`. Times of day use the location's time zone. A different zone, a repeat count, month-day filters, specific excluded dates or a duration inconsistent with the stated times can withhold the whole situation. A bound that cuts an occurrence short can leave the time unknown on import.

A delay supplements its source record or the leading record only when place, timing, lifecycle and vehicle conditions match. It can carry duration, band, description and remaining capacity. Only `AbnormalTraffic` carries queue length. Conflicting delay values for one record leave out the supplement.

### Lanes and vehicles

Read `numberOfLanesRestricted` with the operational count and `originalNumberOfLanes` when present. A restricted lane can still be open. A `laneClosures` record can report that all lanes are open. Check the effect before interpreting the classification.

**A `roadClosed` record can apply only to certain vehicles.** Check `forVehiclesWithCharacteristicsOf`. The exporter supports one vehicle selector with matching conditions. For example, a closure for trucks at least four metres high can carry `lorry` and a height comparison. Conditions can include usage, fuel, Euro emission class, dimensions, axle load and axle count. Gross weight uses `maximumPermitted`, laden weight uses `actual`.

Multiple selectors, exceptions, occupancy or hazardous goods conditions, unsupported values and standalone dimension or hazardous goods rules withhold the whole situation. Incomplete restriction evidence also prevents export. See the [vehicle mapping](https://github.com/OpenConditions/openconditions/blob/main/packages/publishers/src/datex-vehicles.ts) for exact values.

### Locations and directions

A `LineString` becomes a linear location in latitude, longitude order. A point stays a point. Polygons and collections reduce to the first coordinate, so this feed cannot supply their full extent. An effect can have its own location.

A place derived from a [TMC table](tmc-location-tables.md) can travel as an Alert-C reference alone. The receiver needs the corresponding table. Otherwise an uncertain location can withhold the situation. Alert-C references need the table version, coded direction and matching point or linear references. Extents and fractional-metre offsets cannot be exported. A point code on a line can produce an itinerary with the line and point. External codes use `externalReferencing`.

A management record can carry a compass or other supported traffic direction. A point can supply a bearing rounded to whole degrees. Other direction fields may be absent. Compare the [original record and road binding](api.md#get-road-events) before using location or direction for [routing](routing.md).

## What is validated

The [schema tests](https://github.com/OpenConditions/openconditions/blob/main/packages/publishers/src/__tests__/situation-datex-schema.test.ts) check generated examples against [DATEX II v3.7](https://docs.datex2.eu/downloads/modelv37/) and [Exchange 2020.1](https://docs.datex2.eu/exchange-2020/downloads/). The tests fetch [checksum-pinned schemas](https://github.com/OpenConditions/openconditions/blob/main/packages/conformance/src/standards/datex2-v3.ts) separately. A [round-trip test](https://github.com/OpenConditions/openconditions/blob/main/packages/publishers/src/__tests__/datex-roundtrip.test.ts) lists known differences when OpenConditions reads its own exports.

These checks do not certify every live response against a receiver's profile. The general feed includes situations outside SRTI, uses generic classifications where necessary and can emit extension values. A National Access Point can require a specific profile and separate registration. Check the requested profile with the receiver. For an omitted record or field, use the [feed inspector](feed-inspection.md) with the original payload and evaluation time.
