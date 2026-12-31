# @openconditions/vehicles

The [vehicles domain](src/descriptor.ts) reads maintenance fleets. Both formats supply `vehicle.position` readings that expire ten minutes after the source report. Check which identity and update rules apply before joining observations.

## Finland

[Digitraffic](src/formats/digitraffic.ts) publishes short-lived tracking IDs. It supplies no persistent machine ID. Each position is an anonymous reading. The next poll replaces the previous set, which can legitimately be empty.

The optional `routes` role adds a `trail` from linked tracking segments in time order. A task change or five silent minutes can break that chain. Ploughing sets `plowUp: false`. Salting and sanding set the spreader state and activity. The source task codes stay in the reading's extras.

## Iowa

[Iowa DOT](src/formats/iowa-avl.ts) reports selected moving trucks. `LABEL` identifies a vehicle within the feed. A label can change and `OBJECTID` identifies only a source row. The feature holds the label and agency. Use its observation for the point, UTC `MODIFIEDDT`, heading, route and speed in km/h.

Documented `ACTIVE_MATERIAL` values can indicate whether the spreader is on. The parser omits blade codes. Missing trucks retain the previous ping's expiry. An empty poll cannot withdraw the fleet or establish that a road received no maintenance.

See [sample provenance](src/__tests__/fixtures/) and [add or fix a feed](../../docs/adding-feeds.md).
