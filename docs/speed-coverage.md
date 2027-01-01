---
title: Read traffic speed and congestion
sidebar_label: Speed and congestion
description: Check measured and estimated speeds, interpret traffic levels and credit the suppliers behind each map layer.
---

# Read traffic speed and congestion

Find a traffic flow source in the [feed directory](https://openconditions.org/feeds/), then check [access](feeds.md) and its latest poll. An incident feed alone won't provide measured speeds. For a station example, see [NDW traffic speed](provider-coverage.md#ndw-traffic-speed).

## Inspect a segment

You need a [road graph](routing.md) covering the area. This example asks for a small box near Rotterdam.

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/segments.geojson?bbox=4.40,51.90,4.52,51.98" |
  jq '.features[0].properties'
```

An empty collection can mean there are no imported roads in the box. If roads have no measurements, check that sensors matched those roads, that the readings are fresh and that all contributing publishers permit public use. A sensor can have a [current reading](api.md#find-facilities-and-readings) without a matching road segment.

If the response contains `"truncated": true`, the box holds more segments than one response carries. Segments with a speed come first. Ask for smaller boxes to get the rest.

Look at the feature geometry as well as the speed. A counter produces a point on the matched road. A measured link follows the part of the road it covers. Several features can share a `segment_id`. Use `from_fraction` and `to_fraction` to distinguish them. They run from 0 to 1 in the direction of travel along the graph line in longitude and latitude. Equal values identify a point.

Where links overlap, the service splits the line at their endpoints and averages readings from the same source only where they overlap. A nearby counter keeps its own reading. Only measurements covering a whole directed way can supply an estimate for a neighbouring way.

### Read weekly profiles

By default the primary derives profiles after the [scheduled road rebuild](configuration.md). Use `GET /segments/profiles.json?coverage=1` for historical speeds on measured stretches. The plain URL returns whole directed ways. The coverage view requires a positive free-flow speed. It adds `from_fraction`, `to_fraction` and `geometry` to partial profiles. The geometry is a list of longitude and latitude pairs in travel order. Match that line to the routing graph before applying the profile. A way ID alone can cover several edges.

If the response is empty, check that the graph is ready and that the primary finished deriving profiles for that graph. Both URLs withhold profiles while the graph is rebuilding or if `SEGMENT_REGIONS` differs from the active graph, including a change to a region's time zone.

Read `hourly` from Sunday at midnight in the region's local time. Each of the 168 entries gives the median speed in km/h for that hour of the week. A null means there were fewer than 20 samples. The service keeps samples and contributor permissions separate for each stretch. A restricted hour withholds that stretch from the public response. When a site moves, the next derivation drops the history before the move and any hour shared by both locations. An hour also drops out if any sample came from a different location or lacks a recorded location. Point counters and reconstructed journey times do not supply historical speeds.

Each sample counts once. For example, one hour with 12 fast readings outweighs two hours with four slow readings each. A change in polling interval can shift the median. Gaps contribute no samples and both occurrences of a repeated local hour count together. The minimum can come from a single day, even if the readings cover only part of an hour.

### Read speeds for routing

```bash
curl -fsS "$base/segments/speed.csv" | sed -n '1,5p'
```

Check for the header `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape`. A row with bounds 0 and 1 covers the whole way in the given direction and has an empty `shape`. For a partial link, `shape` contains longitude and latitude pairs in travel order, separated by semicolons. For example, `5.1225 52.12;5.1275 52.12` gives the endpoints of a straight link.

Match the line to your routing graph and verify the way ID and direction. Skip uncertain matches. The fractions in the feed refer to the OSM way. Use the matched line to find where the measurement starts and ends on each routing edge.

If your router supports partial coverage, use the measured distance to weight the speed and keep the router's usual speed for the remaining distance. Keep the same fallback in gaps between measurements. If your router only accepts whole edges, skip any edge the line doesn't cover completely.

The routing feed omits point readings and estimated speeds. It carries speeds from travel times only if you [opt in](#try-travel-times-for-routing).

If your router builds a lookup from OSM ways to routing edges, include `/segments/speed-ways.csv` alongside the ways in the speed, incident and profile feeds. Look for a single column headed `way_id`. It includes matched links with no usable speed at the moment, so a link can start reporting between index builds. Use the same access token as for speeds and rebuild the lookup when the graph or access scope changes. Only apply a speed from a current speed response.

A header alone means there are no eligible bindings for this scope on a ready graph. Above 250,000 IDs the service returns HTTP 503. In that case build the lookup from the other feeds.

### Why a site can have a speed but no segment

The graph rebuild looks for a road within 35 metres of the sensor. If the site names a road number, the graph must carry a matching reference. A main carriageway and a slip road can share that number, so the matcher also checks the carriageway type when the publisher supplies it.

A compass direction or bearing can distinguish opposite directions on the same road. A station's positive or negative direction along a numbered road doesn't tell you which way OpenStreetMap drew the road. If the direction can't be resolved or two matches are within 5 metres of each other in offset, the site stays off the segment map.

For a measured link, the graph must follow the whole line in one direction. A gap or a crossing at the midpoint isn't enough. Each segment on the matched path gets one contribution from the site. If the publisher changes the site's location or direction, the next speed refresh stops using the changed reading until the [graph rebuild](routing.md#import-a-road-graph) matches it again.

## Find where a feed loses speed coverage

Use the [operator token](configuration.md#http-access) on the ingest host. Keep it out of command arguments and logs. With `OPENCONDITIONS_OPERATOR_TOKEN` set in a private shell, run

```bash
printf 'Authorization: Bearer %s\n' "$OPENCONDITIONS_OPERATOR_TOKEN" |
  curl -fsS -H @- http://127.0.0.1:4100/feeds/status |
  jq '.feeds[] | select(.speedCoverage) | {id, speedCoverage}'
```

Look for one `speedCoverage` object per configured road flow feed. Check `asOf` first. The primary ingest process refreshes speeds every five minutes. A failed count leaves the previous timestamp in place. If no counts appear, check operator access and the ingest log. Without an operator token, the database owner can read the same snapshot with `SELECT source, as_of, counts FROM conditions.speed_coverage ORDER BY source`.

Each station counts once per feed, even if its measurement spans several roads.

| Counts                     | What to check                                                                                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sites`, `withSpeed`       | Compare known stations with those carrying a site speed. Lane readings and declared congestion alone don't supply one.                                                                                      |
| `fresh`, `notFresh`        | A usable speed is finite, nonnegative, unexpired and less than 15 minutes old. A mean ages from the end of its measurement period. Check `notFresh` for the stations lost at this step.                     |
| `matched`, `unmatched`     | Every fresh station either matches a road or has one failure reason in `unmatched`.                                                                                                                         |
| `selected`, `published`    | A selected speed won at least one interval or point. Another source can win on freshness or priority. A drop from selected to published means [public use was withheld](#why-public-values-can-be-missing). |
| `routing`, `publicRouting` | Stations supplying measured links in the operator and public routing feeds respectively. Point counters can supply a map speed but never a routing link.                                                    |

If `withSpeed` exceeds `fresh`, add up the counts in `notFresh`. They should equal the difference. Check `invalid` for missing or unusable values, `expired` for readings past their validity and `stale` for old measurements. A reading up to 30 seconds ahead counts at the refresh time. If you see `future`, compare the publisher's clock and time zone with the ingest host. A station with several reasons and no usable speed counts once under `multiple`.

If `fresh` exceeds `matched`, start with the largest count in `unmatched`.

- For `not_attempted` or `location_changed`, check whether the [graph rebuild](routing.md#import-a-road-graph) has run since the station appeared or moved.
- For `missing_geometry`, `conflicting_location` or `feature_conflict`, compare the station's coordinates, direction and road references across its readings and site record.
- For `ambiguous`, `direction`, `road_reference` or `carriageway`, compare the [site and road](#why-a-site-can-have-a-speed-but-no-segment).
- For `no_nearby_road`, check graph coverage. For `geometry`, check for unusable coordinates or a link too short to establish a heading. For `no_continuous_path`, look for gaps along the link. A `search_limit` means the matcher found too many candidate roads or paths to verify a unique match.

If every speed is missing at once, check the active road graph and the primary ingest log for `segment-speed refresh failed`. Speeds disappear if the graph is still building, the refresh used a different graph or the last completed refresh is at least 15 minutes old. Individual speeds can expire earlier when an input expires.

Request `/segments/speed.csv?coverage=1` to see when each speed expires. Stop using each measured or derived speed by `valid_until_ms`, a Unix timestamp in milliseconds. The last column `speed_sites` identifies the source, refresh time in Unix milliseconds and station numbers. For example, `nl-ndw-flow:1767225600000:1;2` means two stations supplied this speed. Count each number once within that response only. The field stays empty without station evidence.

The router accepts up to 32 MiB of speed CSV and 64 MiB of profile JSON, with at most 65,536 profiles. A clipped path can have at most 2,048 vertices and the speed CSV can contain at most 350,000 vertices in total. If the requested feed exceeds these limits or the profile reader's JSON structure limits, the server returns HTTP 503 with an error message. Treat this as a failed refresh. Keep observing the expiry times of any speeds you already have.

Compare the same refresh and scope with the router's own counts. A short link may cover no complete routing edge.

## Try travel times for routing

**This is experimental and off by default.** A [published travel time](provider-coverage.md#ndw-travel-times) gives the mean speed over a whole route. That can help where only point counters exist, which never reach the routing feed. Whether it improves arrival times is not established. Compare journeys with and without it before you rely on it.

Set `TRAVEL_TIME_ROUTING=true` on primary ingest, select a travel time feed such as `nl-ndw-traveltimes` and restart. You need a [road graph](routing.md#import-a-road-graph) with motorways and trunk roads. New routes are matched to it every five minutes, for up to a minute at a time, so a national feed can take several rounds. The speed refresh after that uses them. Any other value of the setting leaves the feature off.

The Dutch travel time poll starts 62 seconds before each scheduled speed refresh. A poll that finishes late can miss that refresh. Check the feed's last successful poll and the `asOf` time of the speed counts if readings lag.

Speeds from travel times follow measured speeds in `/segments/speed.csv`. The plain CSV keeps the same eight columns. With `?coverage=1`, the deadline for a combined row is the first expiry of any of its parts.

To compare the same refresh with and without the Dutch travel times, remove the rows that name their feed.

```bash
curl -fsS "$base/segments/speed.csv?coverage=1" | tee with.csv |
  grep -v ',nl-ndw-traveltimes:' > without.csv
```

A travel time becomes a routing speed only if

- the route is 100 to 1,000 m long and its line, its matched path and the stated length agree within 10%
- it starts and ends on a main carriageway and follows motorway or trunk road throughout
- the path follows the line as drawn and there is no plausible match in the reverse direction
- at least 90% of the route has data, the coverage score is 50 or more and the timeliness score is 90 or more
- the time is less than 15 minutes old and gives a speed of at most 160 km/h.

At a junction, two paths can differ by a few metres at either end. If several paths are within 5 m of the best offset, the shortest must appear in every candidate with exactly the same directed segments and endpoints. All candidates must meet the road and length checks. Their lengths can differ by at most 10 m and at most 2% of the stated length. Only the shared path can carry the speed, and it drops out if it overlaps another eligible route.

Measured speeds always win. A travel time gives way if any measured link or declared traffic level lies on the same directed way, even beside the route. Travel times never affect the map, weekly profiles, historical averages or neighbouring roads.

For a directed way up to 1,000 m long, the router can use one speed even when a measurement ends partway along it. The readings must come from one feed for the same minute and cover the way from end to end. OpenConditions divides the distance by the sum of the travel times on the parts. With `?coverage=1`, the row lists the number of each contributing route. If a reading disappears or leaves a gap, the remaining parts keep their own speeds and shapes.

For overlapping routes with unique matches, the readings must come from the same feed, measurement period and contributor receipt. Otherwise both drop out.

- Where exactly two neighbours meet, their endpoints and the overlap on the road must be within 1 m. The second route then starts where the first ends.
- For overlaps longer than 5 m, a route must be at least 20% shorter than every competing route. It keeps its own measured extent. For example, a 400 m route can take precedence over a 500 m route. Two 500 m routes both drop out.

The feed leaves out unresolved conflicts and never extends a route to fill a gap.

With the [operator token](configuration.md#http-access), check what became of each route.

```bash
printf 'Authorization: Bearer %s\n' "$OPENCONDITIONS_OPERATOR_TOKEN" |
  curl -fsS -H @- http://127.0.0.1:4100/feeds/status |
  jq '.feeds[] | select(.travelTimeCoverage) | {id, travelTimeCoverage}'
```

The counts are of the last speed refresh. If a later poll withdraws a time, moves the route or lowers a score below the limit, the route leaves the routing feed at once, so the feed can carry fewer routes than `routing`. A newer time that still qualifies changes the speed at the next refresh. If a refresh cannot derive the speeds, the feed carries none until the next one and the counts are missing.

`routes` is the sum of `routing` and all counts in `withheld`. `publicRouting` counts the routes in the public feed. Each withheld route appears once, under the first reason that rules it out.

| Reason                                                                                          | What it means                                                                                      |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `not_permitted`                                                                                 | The source's policy denies building products from its data.                                        |
| `not_attempted`                                                                                 | Not matched yet since the route, the graph or the rules changed. Wait a few rounds.                |
| `missing_length`, `missing_geometry`, `too_short`, `too_long`, `carriageway`, `length_mismatch` | The published definition does not qualify.                                                         |
| `no_nearby_road`, `no_continuous_path`, `ambiguous`, `search_limit`, `geometry`, `direction`    | No single path on the graph fits. Without a graph for the area, most routes have `no_nearby_road`. |
| `road_class`, `matched_length`                                                                  | The path uses other roads or differs in length.                                                    |
| `no_travel_time`, `route_definition`, `method`, `stale`, `future`, `implausible_speed`          | There is no usable time at the moment.                                                             |
| `availability`, `coverage`, `timeliness`                                                        | NDW's score is too low.                                                                            |
| `measured_link`, `overlap`                                                                      | A measurement has priority, or two routes compete.                                                 |

To stop, unset the variable and restart. The rows leave the routing feed at once.

## How congestion is derived

A speed of 40 km/h might be normal for a city street and a queue on a motorway. The service compares the current speed with a free-flow speed for the same site. It uses a publisher's reference speed first, then an estimate from the site's own history, then a nearby OpenStreetMap speed limit if [fallback lookups](configuration.md#roads-and-crowd-reports) are enabled.

The nightly estimate takes the 85th percentile over 28 days of [hourly speed histograms](storage.md#observations). It excludes speeds below 2 km/h from the percentile and sample count. A site needs at least 30 moving samples. Each counts once, with no minimum duration or number of days. When a site moves, the estimate excludes earlier hours and any hour that spans the move. Every sample in an eligible hour must have the site's current location. The service stops using the estimate when the site changes location or fewer than 30 training samples remain in the window. The separate weekly segment profiles describe typical speeds by local time.

A publisher's declared traffic level takes precedence. Otherwise the ratio of measured to free-flow speed gives the level.

| Share of free-flow speed | Level        |
| ------------------------ | ------------ |
| 85% or more              | `free_flow`  |
| 50% to below 85%         | `heavy`      |
| 15% to below 50%         | `queuing`    |
| Below 15%                | `stationary` |

A queuing or stationary level can produce a congestion situation. Segment fusion keeps a declared level for 15 minutes after the site last confirmed it. An unchanged response renews only sites in the last publication. Barcelona TRAMS status 0 clears the previous level at the next fusion.

## Selected display contributors

Credit the inputs behind each field you display. GeoJSON properties with `lineage_version: 1` have three maps. Vector tiles encode them as JSON strings.

| Map                      | Meaning                                                         |
| ------------------------ | --------------------------------------------------------------- |
| `field_sources`          | Canonical display IDs. A catalogue child can credit its parent. |
| `field_contributors`     | Captured publisher names, URLs, terms, attribution and notices. |
| `field_lineage_complete` | Whether every dependency of that field has known credit.        |

For a road line, credit `geometry`. Add `ratio` if the ratio determines the colour, or `los` if a declared level supplies it. Add `confidence` if confidence changes opacity. In a popup, include any other displayed fields such as `speed` and `freeFlow`.

Keep distinct credits even when `sourceId` matches. A mandatory verbatim notice can use its parent's ID and carry the notice as its `name`. When completeness is false, keep known credits and treat the rest as unknown. Do not guess missing suppliers from a collection's source list or today's catalogue.

- `speed` follows the winning measurement's tier and freshness. A propagated estimate retains its donor's speed credit. The target segment supplies its geometry and fallback free-flow speed.
- `ratio` credits both the measured speed and the baseline. A historical baseline carries its [original suppliers](storage.md#historical-attribution). An OpenStreetMap fallback credits OpenStreetMap.
- A declared `los` credits every supplier tied for the worst reported level. A calculated level credits the ratio's suppliers.
- Measured confidence credits the selected speed or, if absent, the tied level suppliers. Estimated confidence credits the donor speed and the geometry used to infer it.

## Why public values can be missing

[Permission to redistribute](licensing.md) depends on every participating native source and upstream licence, including a measurement that lost the selection. GeoJSON and vector tiles can keep public road geometry while omitting the measurements and credits. A public historical profile omits a segment if any bucket lacks permission or evidence.

A fresh acquisition can supply missing credit evidence. A cache replay, status update or HTTP 304 cannot. When a poll combines fresh and held bodies, wait for a fully acquired batch before expecting incomplete credits to change.
