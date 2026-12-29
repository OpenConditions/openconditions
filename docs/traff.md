# TraFF export and consumer compatibility

`GET /traff.xml` returns one **complete public TraFF 0.8 feed**. Consumers such
as TraFF Viewer read one XML response without following HTTP pagination. A
successful response therefore has no continuation Link and no partial-feed
marker: all matching situations that the emitter can faithfully represent are
included.

Use `bbox=west,south,east,north`, `source`, `kind`, `type`, `subtype`, `domain`,
`origin`, `minSeverity`, `at`, `horizonDays`, `from`/`to`, `simplify` and `dedupe`
like the situation API. The same window validation applies. `dedupe=1` folds
across this complete selection, subject to the conservative
[compatibility rules](situation-deduplication.md). Reports remain unfolded when
`simplify` is requested. Neither `limit` nor `cursor` is accepted (400).
Clients previously following TraFF Link headers must remove their page controls.
The JSON, GeoJSON, JSON-LD and DATEX II endpoints retain their paged contracts.

Only clients that honour a shorter event length should request [`includePartialSpeedLimits=1`](#partial-speed-limits). Leave it off for CoMaps.

## Completeness, bounds and rights

The service reads internal 5,000-record pages inside one read-only
repeatable-read transaction, evaluating all pages at one instant. It accepts
at most **20,000 candidate situations** and **32 MiB of UTF-8 XML**. Candidates
count before licence/projection omissions; effects with their own locations
may produce more than one message per situation.

If either bound is exceeded, the response is **413 JSON**, `Cache-Control:
no-store`, with guidance to narrow the bbox, source or time filters. No XML
bytes have been sent. A full world feed is not guaranteed to fit; use a bounded
area or selected sources. Empty matching selections return an ordinary empty
feed. Database errors fail the request instead of returning a partial document.

This endpoint always uses public scope, including requests carrying an operator
token. Source restrictions, per-record/upstream licence eligibility and reporter
redaction still apply. `X-Data-License` names the licences of the public
selection; `/sources` provides attribution and source terms. Keep that metadata
when distributing a downloaded XML file: TraFF has no feed-level attribution
block in this projection.

## Direction and wire precision

In TraFF 0.8, `ONE_DIRECTION` means traffic travels from `from` to `to`. OpenConditions uses it for [Finnish roadworks](#finnish-roadworks) when the source and the current road graph agree on the route and direction. A location that explicitly applies both ways or has no direction metadata gets `BOTH_DIRECTIONS`, the TraFF default.

The order of coordinates alone cannot establish travel direction. A positive or negative sign can refer to road addresses, Alert-C or OpenLR. An unresolved direction on the situation or any effect withholds the message, as do vehicle-specific restrictions and exceptions. Read `/situations` for the source details.

Effects with their own geometry get separate messages. A `LineString` or `MultiLineString` becomes a `from`/`to` pair when it describes one continuous, open path. Each part must start where the previous part ends. The exporter withholds a message if the path has a gap, returns to an earlier vertex or contains a part with no length. Other exact shapes still use their first coordinate.

TraFF's `LOW_RES` means the location comes from a table of junctions or waypoints. The exporter writes `fuzziness="LOW_RES"` for a table-derived point or continuous line marked `low_res`. An effect with its own geometry must declare its own precision if the parent is coarse. Other approximate coordinates remain ineligible. This leaves routing eligibility unchanged.

The Java `libtraff` reader uses a second-resolution ISO timestamp parser.
Receive/update/expiration/start/end times are normalized to UTC with fractional
seconds truncated on this wire projection. Stored canonical timestamps keep
their original precision. XML escaping remains the XML builder's responsibility.
Characters XML 1.0 cannot carry at all (C0 controls other than tab, line feed and
carriage return, unpaired surrogates, U+FFFE and U+FFFF) are replaced with
U+FFFD in every element text and attribute value, so source text cannot make the
feed malformed.

## Finnish roadworks

One work phase can repeat a speed in its restrictions and in the announcement summary. OpenConditions checks that the phase and announcement agree on the road, direction, time window and any repeated values. The [Digitraffic schema](https://tie.digitraffic.fi/swagger/openapi.json) says `restrictionsLiftable` allows exceptions for abnormal transports. The ordinary speed limit still applies.

Some Finnish road sections arrive out of order. The importer can reorder them when exact endpoints form one open path through every section. It never bridges a gap or chooses between branches.

For a one-way limit, `pos` means increasing road addresses and `neg` means decreasing addresses. Either can require reversing the whole line. The phase and announcement must supply the same single OpenLR line. Its positions, offsets, distances and bearings must agree with the resulting travel order. A point reference cannot establish direction.

The exporter then checks the [graph binding](graph-binding.md) for the current record revision, resolver and graph generation. It needs one exact, continuous path on the stated road, with no competing match. Missing graph coverage, a stale binding or a request with `simplify` leaves the directional message out. The canonical speed remains `partial` and cannot become a routing cap. This check applies only to TraFF.

For bidirectional limits, an OpenLR reference supplied only by the phase could identify a different stretch of road. The importer withholds the speed unless the extra reference is a single [OpenLR geographic point](https://download.tomtom.com/open/banners/openlr-whitepaper_v1.5.pdf#page=55) clearly outside Finland and both records give the same two distinct addresses on one road. In that case the GeoJSON line supplies the endpoints. Vehicle restriction evidence keeps the misplaced point in `source.tokens.rejectedOpenLr` and excludes it from `locationRefs`.

A narrowed lane, a closed lane, temporary lights and alternating traffic have distinct TraFF events. They can accompany a speed limit. Unknown qualifications and conflicting references still block the message. Vehicle dimensions retain their own applicability checks.

If a work zone has a 50 km/h limit all day and intermittent stops from 06:00 to 09:00 UTC, the speed keeps its full window. TraFF carries the stops in a separate `RESTRICTION_INTERMITTENT_CLOSURES` message for those three hours. The importer requires one stop marker and one matching interval wholly inside the phase. The interval describes when short stops may occur. These stops alone never trigger a Valhalla exclusion. The pinned CoMaps reader skips the stop message and reads the speed.

The importer uses [GeoJSON](https://tie.digitraffic.fi/api/traffic-message/v2/roadworks) for the road line, phase references and restriction lengths. In a paired sample from 29 December 2026, [DATEX II 3.7](https://tie.digitraffic.fi/api/traffic-message/v2/roadworks/datex2-3.7.xml) agreed on speeds and time windows but lacked structured speed restriction lengths. Some records with unknown direction had two opposite Alert-C references in XML. The importer leaves the direction unknown.

## Partial speed limits

An 800 m restriction on a 1.6 km work zone can lie anywhere between the endpoints. The canonical `speed_limit` effect carries `partialLength: { value: 800, unit: "m" }` and `normalization: "partial"`. Shared routing cannot use it as a cap. The default TraFF feed withholds the situation.

A reader that handles [TraFF 0.8 section 2.9](https://gitlab.com/traffxml/traff/-/raw/master/TraFF%20Specification.pdf) can request `GET /traff.xml?includePartialSpeedLimits=1`. For example, a 50 km/h limit over those 800 m keeps the work zone endpoints and adds this event.

```xml
<event class="RESTRICTION" type="RESTRICTION_SPEED_LIMIT" speed="50" length="800"/>
```

The option accepts only mandatory limits for all traffic in the stated direction or directions on an exact line. One-way limits still require a graph match. The length must be a whole number of metres from 1 to 65,535 and shorter than the distance between the exported endpoints. A reader could otherwise discard the start and extend the restriction beyond the work zone. Other incomplete restrictions still block export.

Keep `includePartialSpeedLimits` unset or set it to `0` for CoMaps. The pinned reader parses `length`, but [the traffic impact calculation](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_model.cpp#L127-L192) drops it before [the decoder applies the speed to matched segments](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_decoder.cpp#L204-L246).

## Repeated restrictions

Equivalent same-type restrictions share one event. Equivalence compares canonical
fields (including effective validity, compliance and lane scope), excluding IDs
and source provenance; object key order does not matter. Different values that
round to the same wire value are still different restrictions. When same-type
restrictions within one interval differ, the containing message is withheld with `conflicting_effects`
for each implicated effect. The exporter never chooses the first, minimum or
maximum speed limit. This is a conservative OC projection policy: TraFF allows
multiple events, but cannot associate each one with its own lane scope or window.
Read the canonical JSON for the full statements.

Effects with their own geometry continue as separate messages, including when a
conflict withholds the parent message. Delay observations remain the separate
case described below. Existing single-effect field reductions are unchanged.

## Restriction timing

Each message has one start/end interval. Effects at the root location whose
interval differs from the situation are grouped by interval into separate
messages; same-type conflict checks apply within each group. Group IDs are
`<situation id>#<lexicographically first effect id>`, stable against input order.
Effects with their own geometry keep their existing separate messages and IDs.
Equivalent timestamp offsets describe the same interval. Effective validity is
an effect's override, otherwise its phase's validity, otherwise the situation's.
A classification event already represented by an effect does not create a second
restriction with the parent's broader interval or resurrect an ended effect.

The current XML emitters do not serialize recurring `periods` or `exceptions`.
They withhold the whole situation with `unsupported_timing`, pointing to the
actual root/effect/phase rule. This includes overnight and DST-dependent rules;
no finite expansion or continuous approximation is made. TraFF also withholds
suspended timing, since the current mapping cannot express suspension. Unknown
or terminal root lifecycle is withheld; ended/cancelled or unknown individual
effects are omitted with effect diagnostics. Canonical JSON retains these rules.

## Delay durations

Delay effects export `q_duration="hours:minutes"` alongside any queue `length`
in metres. Canonical delay seconds are rounded to the nearest whole minute
(30 seconds rounds upward); the inspector reports `field_precision_reduced`
when that changes the value. A positive delay below 30 seconds is omitted rather
than exported as zero. Invalid, negative or unrepresentably large durations are
also omitted with `field_not_exported`; queue length can still travel. An exact
zero is representable as `0:00`. Canonical records retain their original seconds.

A delay without an exportable duration is told by its description where it has
one: `DELAY_UNCERTAIN_DURATION`, `DELAY_LONG_DELAY` or `DELAY_VERY_LONG_DELAY`.
A duration keeps `DELAY_DELAY`, and a description beside it is reported as
`field_not_exported`, as is a delay band, for which TraFF has no event or
quantifier. Lane controls without a more specific mapping use `RESTRICTION_RESTRICTIONS`. Only a stated closure produces `RESTRICTION_LANE_CLOSED`.

Distinct duration/queue pairs remain separate events within their message;
they are neither summed nor combined across effects. Exact duplicate pairs are
collapsed. Each effect's location, effective validity and applicability govern export as
described above.

The pinned Java reader **accepts but discards `q_duration`**: its deserializing
constructor leaves duration parsing unimplemented. The independent check verifies
the emitted duration attributes with the JDK XML parser, then verifies reader
acceptance and preservation of event count and queue length. It does not claim
that this reader can display the delay duration.

## Event types

Only event types released in TraFF 0.8 are written: the event list entries
whose "Since" column names a version. The list also holds unreleased and
reserved types (bridge and tunnel closures, avalanche risk, several equipment
faults, the carpool-lane and low-emission-zone restrictions); the reference
reader takes those as `INVALID`. Bridge and tunnel closures are therefore
`RESTRICTION_CLOSED`, an HOV restriction is `CARPOOL_LANE_OPERATIONAL`, and a
subtype without a released event takes its type's event (or none). Each event
is written in its class, including the compound `EQUIPMENT_STATUS` class. A
detour is noted only when it is stated to be signed, as
`S_DIVERSION_FOLLOW_DIVERSION_SIGNS`; TraFF 0.8 has no note that a diversion is
merely in operation, so an unsigned detour is reported as `field_not_exported`.
A forecast message carries `forecast="true"`.

## Independent reader checks

The CI `interop` job runs the same XML through Java `libtraff` and the [CoMaps C++ reader](https://codeberg.org/comaps/comaps/src/commit/86d1614f408456c5120a448dc26455dbeadbc8c7/libs/traffxml/traff_model_xml.cpp). Both readers must preserve the direction and endpoint order of a westbound Finnish speed limit. Other fixtures cover out-of-order sections, a misplaced OpenLR point, a separate stop interval, the 100 m length that appears only on request, the exclusion of a vehicle-specific restriction and the precision of a `LOW_RES` line.

CoMaps requires an expiration time, at least two of `from`, `to` and `at`, and an event type it recognizes. It can read a speed limit while skipping the accompanying construction event. Java accepts a single point. CoMaps skips it. The exporter never invents a second point or an expiration time for this reader.

To run the checks locally, install Git, curl, `shasum`, JDK 17+, a C++20 compiler and Boost.Regex (`libboost-regex-dev` on Ubuntu or `brew install boost` on macOS). Set `JAVA_HOME` if Java is outside your path.

```bash
pnpm install --frozen-lockfile
pnpm build
bash scripts/traff-interop/check.sh
```

The script verifies the downloaded CoMaps sources and its pinned pugixml submodule by SHA-256. It compiles the upstream XML and timestamp parsers unchanged. A small header supplies the platform types they need. The test reads external feeds with the offline map cache disabled. It does not exercise map matching, routing, Android transport or the app UI.

The [Java reader](https://gitlab.com/traffxml/libtraff/-/tree/ae6e2ae72c6950949864306d64dabd8091bd0f15) also checks 5,001 distinct messages, empty and withheld feeds, fractional and offset timestamps, future effect intervals, every event type in the crosswalk, effect quantifiers, diversion notes, forecast flags, urgency and escaped road attributes. The script verifies the hashes of Simple XML 2.7.1 and SLF4J API 1.7.12. Upstream Java deprecation warnings and SLF4J's missing binding notice are expected.

The checks use a disposable directory. The regular Node and PostGIS suites need neither reader. See the [TraFF 0.8 specification](https://gitlab.com/traffxml/traff/-/tree/3478924d974563e6318e1e9680413c233692d360) and [TraFF Viewer's single-response URL reader](https://gitlab.com/traffxml/traff-viewer/-/blob/8037388a280f18c5a3dc48ec39a9e2821e70ee09/src/main/java/org/traffxml/viewer/input/StaticSource.java).
