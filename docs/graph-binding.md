---
title: Diagnose a road binding
sidebar_label: Road bindings
description: Find out why a reported closure has no usable road span, affects one direction or stays off a route.
---

# Diagnose a road binding

A **binding** matches a reported location to part of a directed OpenStreetMap way. It leaves the original geometry intact. Use [the routing guide](routing.md) to set up a graph or consume the results.

## What is bound

Find the report through [`/situations`](api.md#get-road-events), then request `/situations/{id}` with the full, URL-encoded ID. Check `binding` on the situation and `effectBindings` for the specific restriction. A missing binding is `null`. A decision includes `status`, `confidence`, `directionMode`, `reason` and `boundAt`.

The binder considers live road situations with geometry. Most effects use their situation's location. Three cases need separate bindings.

- The effect has its own location, such as a works phase affecting a shorter stretch. A description without geometry can't establish that stretch.
- Its direction differs from the situation's. A closure may affect just one side of a roadworks site.
- It closes a ramp. The location may include parts of the main carriageway that stay open.

A missing effect-specific match never falls back to the wider situation. The collection, stream and traffic exports don't include these binding details.

## Statuses

| Status           | Meaning                                          | Next check                                                              |
| ---------------- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| `exact`          | Confidence at least 0.9 and ambiguity below 0.8. | Check [routing evidence](routing.md#apply-a-condition) and the vehicle. |
| `likely`         | Confidence at least 0.7 and ambiguity below 0.9. | Check the winning spans and evidence.                                   |
| `ambiguous`      | The path is weak or contested.                   | Inspect parallel roads and `direction_undecided`.                       |
| `unresolved`     | No acceptable path.                              | Look up the reason below.                                               |
| `no_coverage`    | `outside_regions`                                | Compare the location with the configured graph regions.                 |
| `not_applicable` | Area event or polygon geometry.                  | Use the reported location for display.                                  |
| `obsolete`       | An older match needs replacement.                | Check the active generation and queue.                                  |

Only `exact` and `likely` can supply spans to the route feed. Neither establishes that the restriction is current, applies to the vehicle or can be shared.

### Why a match failed

- `no_candidates` or `road_mismatch`. Check the radius, road name and number and the imported highway classes. A nearby motorway does not match an explicitly named side street.
- `no_path` or `low_coverage`. Check that the endpoints are connected in the reported direction and the path follows enough of the line.
- `subgraph_too_large`. The area exceeded 5,000 segments. Inspect the location extent and coordinates.
- `conflicting_direction`. Compare the direction of the effect with the location and geometry.
- `no_slip_road`. Check the junction and the imported `*_link` classes.
- `resolver_error`. Check ingest logs. Work stays queued with a delay starting at 30 seconds and doubling up to an hour.

## `/feeds/status` metrics

For the feed in question, compare `binding.attemptedCurrent` with `activeEvents`. Only a match at the current revision and graph generation counts as current. Look at `reasons` for separate situation and effect counts. Metrics can lag by a minute. If the query fails, ingest logs the failure and can omit the binding fields.

A growing `unattemptedOrObsolete` after a rebuild can indicate a queue that isn't draining. A rise in `noCoverage` points to regions. For a rise in `unresolved` relative to `attemptedCurrent`, check for a change in road class or location format.

## The resolver

The [resolver](https://github.com/OpenConditions/openconditions/tree/main/packages/road-network/src/bind) uses a point directly, samples a line at intervals of at most 25 metres and treats a two-point MultiPoint as endpoints. It scores nearby segments by offset, bearing, road identity and highway class. Road numbers take priority over street names. For example, `A 46` and `A-46` match. A conflicting number excludes the candidate.

The resolver connects samples along directed roads, with a bounded path search between segments. It weighs how well the path fits and how closely a rival competes. `alternative_confidence` is the winning confidence multiplied by ambiguity, or null if there was no rival. A line shorter than 20 metres supplies no usable bearing.

### Direction modes

`single` means the resolver picked one direction. `both` can cover both directions of the same bidirectional way when a point or short line gives no heading. `unknown` means the resolver couldn't decide. It caps confidence at 0.69, below the routing threshold.

A direction is meaningful only on the axis it names. A compass heading can disambiguate carriageways. A negative direction relative to the geometry reverses its order. A positive or negative road reference, Alert-C code or OpenLR axis alone needn't match the coordinate order.

### Stated direction

DATEX II `aligned` and `opposite` refer to normal traffic flow. With a known reference direction the binder can follow or reverse it. Without one, the order of a GML line alone can't identify normal flow. Keep an undecided direction off a route.

### Slip roads

A ramp report can extend along the motorway's acceleration lane. After finding a path, the resolver keeps only spans on `*_link` ways. If the path has none, it tries a closer match on links alone. For a named entry or exit, it can also look up to 150 metres along an unbranched carriageway for a unique joining or departing link. It then uses only the 30 metres nearest the junction, with status at most `likely`. An uncertain ramp match must never close the adjoining motorway.

For a point or endpoint pair that names an entry or exit, highway number and compass direction, check where the link meets the highway. An exit must leave that highway in the reported direction and an entry must join it. The resolver checks the highway heading at the junction because the ramp itself can curve away. A point must identify a single link. A pair of endpoints must trace a connected ramp.

### One-way direction

The importer recognises explicit `oneway=yes`, `true`, `1` and `-1`. `osm_road.geom` keeps OSM node order. A reverse one-way road has `oneway_reversed` and only a `:b` segment, oriented for travel. Ordinary one-way roads have `:f` and bidirectional roads have both. The importer doesn't infer motorway, roundabout or mode-specific rules.

Graph activation checks `way_version: 1` on all retained imports, including regions outside the current selection. Reacquire incompatible data before relying on the graph. See [database compatibility](database-migrations.md) before attempting an upgrade.

## When binding runs

A change to a situation queues work in `conditions.binding_queue` in the same transaction. The scheduler processes up to 500 due situations per drain outside the poll transaction. A matching failure doesn't roll back the source publication.

On boot, ingest checks existing bindings in the background. It reuses results only when inputs, record revision, resolver version and graph generation still match. A resolver version change triggers a full pass. A rebuild marks old bindings obsolete. After activating the graph, ingest forces a fresh pass and removes paths to missing segments.

`record_binding` holds the outcome for a record and effect ID. The empty effect ID means the situation itself. `record_segment` holds ordered spans. The writer replaces the decision and spans together only if the situation and graph still match. Tombstones and removed effects lose their bindings.

## Routing outputs

`/segments/conditions.json` selects effects on a ready graph at the current resolver version. It checks effect validity and schedules, using situation validity when needed. Nothing of a situation that ended, was cancelled or is past its end is selected, even if an effect states a later end of its own. A span missing its underlying segment prevents publication of the whole condition. Use the [version 2 consumer checks](routing.md#apply-a-condition) even for a strong match.

### Consumer limitation: whole-way fallback

`start_fraction` and `end_fraction` refer to the directed segment. Its geometry runs in travel direction, including for `dir: "b"`. A point has equal fractions. The publisher extends the geometry by up to 10 metres on each side so it can return a line.

A way ID alone doesn't place those fractions on a router's edges. Match the geometry and verify both way and direction. If a router falls back to closing every edge of that way in the bound direction, a 200-metre closure on a 4-kilometre way can close the full 4 kilometres. Track these fallbacks. Routers that can close only whole edges also extend the first and last edges of a partial closure.

## Configuration

See [Import a road graph](routing.md#import-a-road-graph) for region selection, the rebuild schedule, search radius and concurrency.

## The evaluation corpus

To reproduce a decision offline in a [built checkout](development.md), run

```bash
pnpm --filter @openconditions/road-network bind:inspect a44-ratingen-schwarzbach-north
```

Compare the chosen path and sample candidates with the verified expectation. You can also pass paths to `event.json` and `spine.json`. The [corpus guide](https://github.com/OpenConditions/openconditions/blob/main/packages/road-network/src/bind/__tests__/corpus/README.md) explains how to capture a case. Keep the verified expectation for a known failure. Remove its `knownResolverBug` marker when the resolver succeeds, then check status accuracy, segment precision and recall and the wrong-direction rate.
