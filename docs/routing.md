---
title: Use road conditions for routing
sidebar_label: Routing data
description: Configure a road graph, check coverage and decide which closures and restrictions a router can use.
---

# Use road conditions for routing

A map can show a closure from [`/situations`](api.md#get-road-events) as soon as ingest has a report. A router also needs to know which part of the road it affects, in which direction and for which vehicles. OpenConditions matches reports to a local OpenStreetMap road graph. It doesn't calculate a route.

## Check an existing server

The example covers part of North Rhine-Westphalia, Germany. Use a box inside your server's coverage, in west, south, east, north order.

```bash
base=http://127.0.0.1:4100
box=6.55,51.05,6.70,51.15
curl -fsS "$base/feeds/status" | jq '.graph'
curl -fsS "$base/segments/conditions.json?bbox=$box" |
  jq '{schema_version, complete, count: (.conditions | length), first: .conditions[0]}'
```

Look for a `ready` graph, a generation and the expected regions. **An empty list with `complete: true` can also mean there is no graph.** Check [feed freshness](feeds.md#check-the-result) and look for [binding problems](graph-binding.md#statuses) before interpreting the result.

## Import a road graph

[Declare a database limit](capacity.md#declare-limits) first, for example with `instance preview --limit database=200GB`, and apply it. Without one, ingest builds no road graph.

No regions are selected by default. Choose regions that overlap your road feeds. Selecting a feed or downloading a map in OpenMapX does not configure this graph.

Set `SEGMENT_REGIONS` on primary ingest. This example downloads the German extract from Geofabrik and keeps motorways and ramps. Check [download terms and attribution](https://download.geofabrik.de/) and allow space for the download, temporary extracts and the database. The importer needs `osmium` on its path.

```bash
export SEGMENT_REGIONS='[{"id":"de","bbox":[5.866,47.27,15.042,55.059],"tz":"Europe/Berlin","pbfUrls":["https://download.geofabrik.de/europe/germany-latest.osm.pbf"],"highwayClasses":["motorway","motorway_link"]}]'
```

The list replaces the entire selection. Give each region a unique, unpadded ID, a nonempty WGS84 box and a time zone such as `Europe/Berlin` for local speed profiles. Split a box that crosses the date line. Without `pbfUrls`, the importer sends the box and highway filter to the [configured Overpass servers](feed-credentials.md). Use a suitable extract or your own service for large areas.

| Setting                   | Default                                                        | When to change it                                                                              |
| ------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `SEGMENT_HIGHWAY_CLASSES` | `motorway,motorway_link,trunk,trunk_link,primary,primary_link` | Add classes such as `secondary` for local roads. A region's `highwayClasses` takes precedence. |
| `SEGMENT_REBUILD_CRON`    | `0 4 * * 1`                                                    | Primary ingest runs the rebuild on Monday at 04:00 UTC. Use `off` to stop scheduled rebuilds.  |
| `BIND_ENABLED`            | `true`                                                         | Disable matching and rebinding with `false`.                                                   |
| `BIND_MAX_OFFSET_M`       | `40`                                                           | Search radius in metres. A wider search can pick up parallel roads.                            |
| `BIND_CONCURRENCY`        | `8`                                                            | Number of locations to resolve in parallel per pass.                                           |

Apply the [settings](configuration.md) and restart ingest. **Startup registers the schedule.** For an earlier import, set the cron expression to an upcoming UTC time before restarting. Avoid frequent downloads. Check the log for `segment rebuild`, repeat the status request and restore the usual schedule. An import failure or stale graph generation can keep effects out of the result.

## Apply a condition

`GET /segments/conditions.json` returns version 2 conditions. Omit `bbox` to read across regions. Both this endpoint and the Valhalla endpoint accept `at` as an ISO timestamp. It selects the effects in force at that time, taking account of schedules and their time zones. It can't reconstruct an old graph.

1. Check `complete` and the expected schema. Keep the record ID, effect ID and [credits](licensing.md) with each condition.
2. Check `routing_eligible` and `routing_evidence.reason_codes`. **Never apply a restriction with a reason code.** Evidence can describe an incompletely understood restriction or an unknown vehicle class. Recheck freshness, expiry, validity and the next schedule transition before reusing a result.
3. Match `effect` to the vehicle and journey. A lane restriction may leave other lanes open. Inspect the mandatory or advisory status of a speed limit. A [partial length](traff.md#partial-speed-limits) does not locate the restricted stretch, so it cannot set a routing speed cap.
4. Map each directed `segments` span to your router's edges. Use the span geometry, way ID and direction. See [partial closures and whole-way fallback](graph-binding.md#consumer-limitation-whole-way-fallback).

For a trip that might cross a closure later, request `GET /segments/conditions.json?scheduled=1`. The response keeps active effects in `conditions` and adds `scheduled_closures`, which can be empty. Check both lists at the estimated crossing time, including the start and excluding the end. Use `effect.validity` for recurring periods and exceptions. If an active closure inherits its schedule from the situation, use `planning_validity` for the crossing check. The live effect stays unchanged. Never put the scheduled list in a live closure layer. A planned or approved closure needs a future start. Once that time arrives, check for confirmation from the publisher.

### Valhalla

```bash
curl -fsS "$base/valhalla/exclusions.json?bbox=$box" |
  jq '{exclude_locations, speed_caps, omitted_closures, routing_evidence}'
```

This endpoint requires a box. It includes effects that apply to every car. Only closures covering entire ways in both directions produce avoidance points. Valhalla takes few of them, so there are at most 45, and each closure gets one before any gets a second. `omitted_closures` lists the conditions left without a point in a busy box. A route can still use those roads, so ask for a smaller box. Partial or one-way closures require the directed feed. Mandatory speed limits appear separately as caps per span. A client must implement those caps to use them.

## Check a feed over time

From a [built checkout](development.md) with `DATABASE_URL` pointing to the instance, run `pnpm road-conditions:readiness`. The report counts network attempts separately from local skips. `networkReliabilityReady` requires at least 99% successful validation. `pollSoakReady` also requires a full seven days, a current final validation and no gap longer than the freshness window.

Before applying routing effects, check the graph, [rights](licensing.md), partial snapshots, rejects and the source's binding counts in `/feeds/status`. Reliable polling alone cannot establish that a closure is on the correct carriageway.
