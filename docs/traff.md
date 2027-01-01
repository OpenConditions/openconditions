---
title: Read a TraFF feed
sidebar_label: TraFF
description: Download a public TraFF 0.8 XML feed or subscribe to changes. Check which directions, restrictions and delays a reader can use.
---

# Read a TraFF feed

Use `GET /traff.xml` for a reader that expects the whole area in one response. This example requests situations around Helsinki from [a local instance](getting-started.md).

```bash
base=http://127.0.0.1:4100
curl -fsS -D traff.headers -o traff.xml "$base/traff.xml?bbox=24,60,25,61"
```

Expect a `<feed>` document with zero or more `<message>` elements. There is no next page. Keep the header and [matching JSON credits](licensing.md#traffic-exports) with the file. TraFF has no attribution block in this export. A valid operator token still returns only public data.

For a reader that polls for updates, use the [subscription protocol](#subscribe-to-changes). For a client that also downloads traffic with a map, use the [CoMaps URL](#download-traffic-for-comaps). Only request [partial speed limits](#partial-speed-limits) on `GET /traff.xml` if your reader respects the length of an event.

## Completeness, bounds and rights

Use the [situation filters](api.md#get-road-events) to narrow the feed by area, source, classification, severity or time. `dedupe=1` [combines compatible reports](situation-deduplication.md) across the entire selection. Asking for `simplify` disables that step.

- **400** means the query is invalid. Remove `limit` and `cursor`. Use either `at` with optional `horizonDays` or a window starting with `from`.
- **413** means the selection exceeded 20,000 candidate situations or the serialized XML exceeded 32 MiB. Candidates count before the final licence and format checks. Reduce `bbox` or add a `source` or time filter. The error is JSON with `Cache-Control: no-store`.

One request reads a consistent snapshot. A database error fails the request. Keep the last successful file separate from failed downloads, and respect its expiry times. An empty successful feed means no messages qualified. Check [the original situations](api.md#get-road-events) with the same filters if you expected a report.

The feed, the CoMaps download and the subscriptions carry only what this instance collected itself. Records [received from a peer](api.md#records-from-peers) are never in them, because no instance vouches for using its data in live routing at another. Use the feed of the instance that collects the source instead. `/situations` lists both.

A crowd report must pass the public licence checks and have `evidence.routingEligible: true`. OpenConditions checks this before combining reports. If a report loses eligibility, subscribers who received it get a cancellation on their next matching poll.

## Download traffic for CoMaps

The [CoMaps download proposal](https://codeberg.org/comaps/comaps/issues/1252) uses one URL for downloads and subscriptions. Give a client that follows this proposal `http://127.0.0.1:4100/traff/comaps.xml` for a server on the same device. Use HTTPS for a remote server.

The download requires a **latitude-first** box in the order `south,west,north,east`. This example requests the same area around Helsinki as the first example. Swapping the numbers can silently select a different region.

```bash
base=http://127.0.0.1:4100
curl -fsS -D traff.headers -o traff.xml "$base/traff/comaps.xml?bbox=60,24,61,25"
```

Expect a complete `<feed>` with the same messages as a new subscription to that box on this URL. Keep the credits with the file. The only other query parameter is the optional [road class filter](#subscribe-to-changes), for example `&min_road_class=PRIMARY`. A download opens no subscription. Retry HTTP 503 later and reduce the area on HTTP 413.

On `/traff/comaps.xml`, downloads and subscriptions omit single points and messages with no event the [pinned reader](#independent-reader-checks) recognises. A construction site with a closure still qualifies. If the closure ends and only the construction notice remains, the subscriber gets a cancellation. Use `/traff.xml` for readers that understand more event types.

Both download URLs give an open-ended message without a source expiry a checkpoint at least an hour ahead. On `/traff.xml` it moves on every quarter of an hour, so an [unchanged answer](api.md#reuse-an-answer) can be HTTP 304 in between. Refresh the file before the checkpoint passes. A snapshot contains no cancellations.

## Subscribe to changes

Use `POST /traff.xml` for a general reader or `POST /traff/comaps.xml` for CoMaps. The URL you subscribe on determines which messages the service sends for that subscription. Keep the subscription ID private. The [CoMaps HTTP client](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_source.cpp) posts [TraFF 0.8 requests](https://gitlab.com/traffxml/traff/-/blob/3478924d974563e6318e1e9680413c233692d360/TraFF%20Subscription%20Management.pdf) to that URL without query parameters. Subscriptions always use public data and omit partial speed limits.

To try the same area around Helsinki, send a UTF-8 XML request. **POST uses latitude first** (`south west north east`, separated by spaces). Only `GET /traff.xml` uses longitude first.

```bash
base=http://127.0.0.1:4100
curl -fsS -D subscription.headers -o subscription.xml "$base/traff.xml" \
  -H 'Content-Type: application/xml' \
  --data-binary '<request operation="SUBSCRIBE"><filter_list><filter bbox="60 24 61 25"/></filter_list></request>'
cat subscription.xml
```

Look for `<response status="OK"` with a `subscription_id`, a timeout in seconds and a complete `<feed>`. Keep the [licence and credit information](licensing.md#traffic-exports) for the messages you use. Copy the ID into the next request.

```bash
id='replace-with-subscription-id'
curl -fsS "$base/traff.xml" -H 'Content-Type: application/xml' \
  --data-binary "<request operation=\"POLL\" subscription_id=\"$id\"/>"
```

Apply each message by its full ID. Replace an earlier version with the same ID. Remove just that ID on `cancellation="true"`. An empty `<feed/>` means nothing changed. Polls renew a one-hour checkpoint during its last half hour.

For subscriptions and CoMaps downloads, compare `update_time` per message ID. The server advances it by one second when successive versions would otherwise tie. A cancellation and a later return of the same ID follow this rule too. Use `start_time` and `end_time` to decide when a restriction applies. A message can stay cached longer to prevent an older version from taking effect again.

Send one request at a time. Use `SUBSCRIPTION_CHANGE` with the ID and a complete replacement `<filter_list>` to change areas. The reply includes newly matching messages and changes in the overlap. Drop messages outside your new area locally. Changing areas doesn't cancel a traffic event.

Each list needs 1 to 128 filters. A message matches if any filter accepts it. Within a filter, the message's bounding box must overlap the requested box and its road must meet `min_road_class` when specified. The classes in descending order are `MOTORWAY`, `TRUNK`, `PRIMARY`, `SECONDARY`, `TERTIARY` and `OTHER`. An unknown road class passes. Omit either attribute to remove that constraint. A west longitude greater than east crosses the date line.

### Keep or recover a subscription

Poll or send `HEARTBEAT` with the ID before 3,600 seconds of inactivity. Send `UNSUBSCRIBE` with the ID when finished. To check for protocol support, send `<request operation="GET_CAPABILITIES"/>`. Version `8` means TraFF 0.8. The HTTP service supports polling only.

Check the XML status even on HTTP 200.

- On `SUBSCRIPTION_UNKNOWN`, subscribe again and replace your local set with the new complete feed. Do the same if you lose a response and may have missed changes.
- On `INVALID`, check the operation, ID and filters. HTTP 413 means the request exceeded 64 KiB. Use `application/xml` or `text/xml` for the request.
- On `SUBSCRIPTION_REJECTED`, try a smaller area or retry later. The same 20,000 candidate and 32 MiB response limits apply. A rejected change leaves the previous filters in place.
- On `INTERNAL_ERROR`, wait before retrying. Keep the last successful data until it expires.

Each API process keeps filters and message history in memory. Route a client's requests to the same process. Restarts and failover discard subscriptions. A process accepts up to 1,024 sessions with a shared 64 MiB history budget. One client can have 32 sessions and, beyond its first, a quarter of that budget. CoMaps downloads and subscriptions share four places for preparing a feed, of which a client has one at a time, and up to 32 MiB for recent versions. The process can drop the shared entry once the clock passes its update time. Each subscription keeps the timestamps of cancelled messages until they expire.

## Direction and wire precision

Locations use latitude then longitude. A line contributes its first and last coordinates as `from` and `to`. For a `MultiLineString`, each part must start where the previous one ends. A gap, a repeated vertex or a part with no length prevents export. Other exact shapes contribute their first coordinate. A message without a usable coordinate is withheld.

TraFF marks a point or continuous line from a junction or waypoint table with `fuzziness="LOW_RES"`. An effect with its own geometry must give its own precision if the parent is coarse. Other approximate locations prevent export. This exception for [table locations](tmc-location-tables.md) does not make them safe for routing. Use [routing outputs](routing.md) if you need road segments.

The exporter writes `BOTH_DIRECTIONS` for a location with no direction or an explicit `both`. For [Finnish roadworks](#finnish-roadworks) with a verified one-way limit, `ONE_DIRECTION` means traffic travels from `from` to `to`. A heading, a reference axis or the order of coordinates alone cannot establish travel order. An explicit but unresolved direction prevents export at that location. An unsupported direction on an effect or its location withholds the entire situation.

Times are UTC to whole seconds. The exporter truncates fractional seconds and keeps years within four digits. Text and attributes replace characters forbidden by XML 1.0 with U+FFFD. Use the original JSON for full precision.

## Restriction timing

A message has one start and end. A restriction uses its own validity, then its phase's, then the situation's. Effects with a different interval form separate messages grouped by start and end instant. An effect with its own geometry gets its own message. A split ID joins the escaped situation ID and the group's first effect ID in sorted order with `#`. Treat it as a message ID.

The exporter withholds a situation with recurring periods, exceptions, suspended timing, an unknown or terminal overall status, unrepresentable location, unresolved restriction evidence or vehicle-specific conditions, including exceptions. These checks can apply even to an effect that has ended. Otherwise, ended effects and effects with unknown timing drop out individually. The parent classification cannot extend an effect's interval.

### Repeated restrictions

Equivalent restrictions of the same event type share one event. Different limits, compliance or lane scope within a group withhold the conflicting message, even if the numeric values round to the same number. Other messages from the situation can remain. The [offline inspector](feed-inspection.md) reports `conflicting_effects`.

### Event types

The exporter uses released [TraFF 0.8 events](https://gitlab.com/traffxml/traff/-/tree/3478924d974563e6318e1e9680413c233692d360). A subtype without a released code can fall back to its type. An unmapped situation with no exportable events produces no message.

Bridge and tunnel closures use `RESTRICTION_CLOSED`. Lane controls without a specific mapping use `RESTRICTION_RESTRICTIONS`. Only a stated lane closure produces `RESTRICTION_LANE_CLOSED`. Only a signed diversion can produce `S_DIVERSION_FOLLOW_DIVERSION_SIGNS`. Forecast messages carry `forecast="true"`.

## Partial speed limits

An 800 m restriction on a 1.6 km work zone can lie anywhere between the endpoints. The canonical `speed_limit` effect carries `partialLength: { value: 800, unit: "m" }` and `normalization: "partial"`. Shared routing cannot use it as a cap. The default TraFF feed withholds the situation.

A reader that handles [TraFF 0.8 section 2.9](https://gitlab.com/traffxml/traff/-/raw/master/TraFF%20Specification.pdf) can request `GET /traff.xml?includePartialSpeedLimits=1`. For example, a 50 km/h limit over those 800 m keeps the work zone endpoints and adds this event.

```xml
<event class="RESTRICTION" type="RESTRICTION_SPEED_LIMIT" speed="50" length="800"/>
```

The option accepts only mandatory limits for all traffic in the stated direction or directions on an exact line. One-way limits still require a graph match. The speed must be a whole number from 1 to 254 km/h. The length must be a whole number of metres from 1 to 65,535 and shorter than the distance between the exported endpoints. A reader could otherwise discard the start and extend the restriction beyond the work zone. Other incomplete restrictions still block export.

Keep `includePartialSpeedLimits` unset or set it to `0` for CoMaps. The pinned reader parses `length`, but [the traffic impact calculation](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_model.cpp#L127-L192) drops it before [the decoder applies the speed to matched segments](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_decoder.cpp#L204-L246).

## Finnish roadworks

A work phase in [Digitraffic GeoJSON](https://tie.digitraffic.fi/api/traffic-message/v2/roadworks) can repeat a speed in its restrictions and in the announcement summary. OpenConditions checks that the phase and announcement agree on the road, direction, time window and any repeated values. The [Digitraffic schema](https://tie.digitraffic.fi/swagger/openapi.json) says `restrictionsLiftable` allows exceptions for abnormal transports. The ordinary speed limit still applies.

Some Finnish road sections arrive out of order. The importer can reorder them when exact endpoints form one open path through every section. It never bridges a gap or chooses between branches.

For a one-way limit, `pos` means increasing road addresses and `neg` means decreasing addresses. Either can require reversing the whole line. The phase and announcement must supply the same single OpenLR line. Its positions, offsets, distances and bearings must agree with the resulting travel order. A point reference cannot establish direction.

The exporter then checks the [graph binding](graph-binding.md) for the current record revision, resolver and graph generation. It needs one exact, continuous path on the stated road, with no competing match. Missing graph coverage, a stale binding or a request with `simplify` leaves the directional message out. The canonical speed remains `partial` and cannot become a routing cap. This check applies only to TraFF.

For bidirectional limits, an OpenLR reference supplied only by the phase could identify a different stretch of road. The importer withholds the speed unless the extra reference is a single [OpenLR geographic point](https://download.tomtom.com/open/banners/openlr-whitepaper_v1.5.pdf#page=55) clearly outside Finland and both records give the same two distinct addresses on one road. In that case the GeoJSON line supplies the endpoints. Vehicle restriction evidence keeps the misplaced point in `source.tokens.rejectedOpenLr` and excludes it from `locationRefs`.

A narrowed lane, a closed lane, temporary lights and alternating traffic have distinct TraFF events. They can accompany a speed limit. Unknown qualifications and conflicting references still block the message. Vehicle dimensions retain their own applicability checks.

If a work zone has a 50 km/h limit all day and intermittent stops from 06:00 to 09:00 UTC, the speed keeps its full window. TraFF carries the stops in a separate `RESTRICTION_INTERMITTENT_CLOSURES` message for those three hours. The importer requires one stop marker and one matching interval wholly inside the phase. The interval describes when short stops may occur. These stops alone never trigger a Valhalla exclusion. The pinned CoMaps reader skips the stop message and reads the speed.

## Delay durations

`q_duration` uses `hours:minutes`. For example, 90 seconds becomes `0:02`. Zero becomes `0:00`. Positive delays below 30 seconds, invalid values and durations outside the supported range lose the duration field. Queue `length` in metres can still appear. Distinct delay and queue pairs stay separate. Do not sum them.

A duration uses `DELAY_DELAY`. Without one, the event can be `DELAY_UNCERTAIN_DURATION`, `DELAY_LONG_DELAY` or `DELAY_VERY_LONG_DELAY`. The export omits delay bands. The inspector reports `field_precision_reduced` for rounding and `field_not_exported` for omitted values.

## Independent reader checks

The pinned [Java libtraff reader](https://gitlab.com/traffxml/libtraff/-/tree/ae6e2ae72c6950949864306d64dabd8091bd0f15) accepts `q_duration` but discards it. If delay length matters to your application, read the attribute directly or use the JSON API.

The [CoMaps reader](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_model_xml.cpp) needs an expiration time, at least two of `from`, `to` and `at`, and a recognized event. It can show a speed limit while skipping a construction event. Java accepts a single point. CoMaps skips it.

To run the [interoperability checks](https://github.com/OpenConditions/openconditions/tree/main/scripts/traff-interop) from a [built checkout](getting-started.md#build-the-service), install Git, curl, `shasum`, JDK 17 or later, a C++20 compiler and Boost.Regex (`libboost-regex-dev` on Ubuntu or `brew install boost` on macOS). Set `JAVA_HOME` if Java is outside your path.

```bash
bash scripts/traff-interop/check.sh
```

The script downloads pinned reader sources and dependencies, verifies checksums and runs generated XML through both parsers. It checks a CoMaps download, the subscription response, an empty poll, a filter change, a cancellation, a returning message and an expired ID. The script compares the CoMaps download with the messages its reader accepts from the full set of event examples. Both readers must preserve the direction and endpoint order of a westbound Finnish speed limit. The script checks duration attributes separately. Check map matching, updates and display in your own reader.
